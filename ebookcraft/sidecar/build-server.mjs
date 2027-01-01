// EbookCraft sidecar: a local, token-protected EPUB build service.
//
// It deliberately does not own project state. The desktop app persists tasks
// and artifacts; this service only builds a Markdown file into EPUB + preview.
//
// Dev run:
//   set EBOOKCRAFT_SIDECAR_TOKEN=...
//   node sidecar/build-server.mjs
//
// The workshop implementation is imported from the UV Reader checkout beside
// this repository, or from QBR_UVREADER_ROOT.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildSourceMap } from "./source-map.mjs";
import { normalizeMineruDocument, wrapMineruEquationBlocks } from "./mineru-cleanup.mjs";
import { extractNativePdf, NativeExtractError } from "./native-extract.mjs";
import { extractNativeBook, SUPPORTED_IMAGE_EXTENSIONS } from "./native-book-extract.mjs";
import {
  autoTierAcceptance,
  DEFAULT_AUTO_SAMPLE_PAGES,
  evaluateOcrQuality,
  OCR_TIER_SEQUENCE,
  pickBestAutoTrial,
  selectOcrSamplePages,
} from "./ocr-quality.mjs";

const sidecarDir = path.dirname(fileURLToPath(import.meta.url));

function resolveUvRoot() {
  const configured = String(process.env.QBR_UVREADER_ROOT || "").trim();
  if (configured) return path.resolve(configured);
  const bundled = path.resolve(sidecarDir, "..", "uvreader");
  if (
    fs.existsSync(
      path.join(bundled, "apps", "desktop", "src", "main", "workshop-epub.js"),
    )
  ) {
    return bundled;
  }
  return path.resolve("D:/projects/uvreader");
}

const uvRoot = resolveUvRoot();
if (!String(process.env.QBR_UVREADER_ROOT || "").trim()) {
  process.env.QBR_UVREADER_ROOT = uvRoot;
}
const workshopPath = path.join(
  uvRoot,
  "apps",
  "desktop",
  "src",
  "main",
  "workshop-epub.js",
);
const jszipPath = path.join(uvRoot, "node_modules", "jszip", "lib", "index.js");

if (!fs.existsSync(workshopPath)) {
  console.error(`workshop not found: ${workshopPath}`);
  console.error("Set QBR_UVREADER_ROOT to the UV Reader checkout.");
  process.exit(2);
}

const { registerEpubRunners } = await import(pathToFileURL(workshopPath).href);
const JSZip = (await import(pathToFileURL(jszipPath).href)).default;
const uvDesktopMain = path.join(uvRoot, "apps", "desktop", "src", "main");
const uvShared = path.join(uvRoot, "apps", "desktop", "src", "shared");
// Same TeX -> MathML converter as the quiz page post-processor, reused for
// live previews so formulas render in GPUI instead of showing raw `$$...$$`.
let liveMathRenderer = null;
try {
  const uvRequire = createRequire(path.join(uvRoot, "package.json"));
  const temml = uvRequire("temml");
  liveMathRenderer = temml?.default || temml || null;
} catch {
  liveMathRenderer = null;
}

function cleanLiveMath(latex) {
  return String(latex || "")
    .replace(/\\tag\{[^}]*\}/g, "")
    .replace(/\\(?:begin|end)\{(?:align\*?|aligned|array|matrix|pmatrix|bmatrix|cases)\}/g, "")
    .replace(/&/g, "")
    .trim();
}

function renderLiveMath(latex, displayMode) {
  const raw = String(latex || "").trim();
  if (!raw) return "";
  const attempt = (tex) => {
    if (!liveMathRenderer) return "";
    try {
      const html = liveMathRenderer.renderToString(tex, {
        displayMode: displayMode === true,
        throwOnError: true,
      });
      return html && !/\btemml-error\b/i.test(html) ? html : "";
    } catch {
      return "";
    }
  };
  const cleaned = cleanLiveMath(raw);
  const rendered = attempt(raw) || (cleaned && cleaned !== raw ? attempt(cleaned) : "");
  if (rendered) return rendered;
  // Never leak raw `$$` delimiters into the reading preview.
  return escapeHtml(cleaned || raw).replace(/\$/g, "");
}
const {
  DOCVORTEX_INPUTS,
} = await import(pathToFileURL(path.join(uvShared, "workshop-formats.js")).href);
const { splitMarkdownChapters, repairOcrQuoteGlyphs } = await import(
  pathToFileURL(path.join(uvShared, "markdown-fix.js")).href
);
const { normalizeReferenceSectionsMarkdown } = await import(
  pathToFileURL(path.join(uvShared, "reference-format.js")).href
);
function normalizeExtractedMarkdown(markdown) {
  return normalizeReferenceSectionsMarkdown(repairOcrQuoteGlyphs(markdown));
}
const tocExtraction = await import(
  pathToFileURL(path.join(uvShared, "toc-extraction.js")).href
);
const {
  IMAGE_INPUTS,
  extractionKind,
} = await import(pathToFileURL(path.join(uvShared, "extract-formats.js")).href);
const { createEngineClient } = await import(
  pathToFileURL(path.join(uvDesktopMain, "engine-client.js")).href
);
const { resolveEngineRoot } = await import(
  pathToFileURL(path.join(uvDesktopMain, "engine-location.js")).href
);
const { engineOcrSettings, pickEngine, readToken } = await import(
  pathToFileURL(path.join(uvDesktopMain, "engine-service.js")).href
);
const { createDocvortex, registerDocvortexRunners } = await import(
  pathToFileURL(path.join(uvDesktopMain, "docvortex.js")).href
);
const {
  extractMarkdown: uvExtractMarkdown,
  parseMineruTocBlocks,
  registerExtractRunners,
} = await import(
  pathToFileURL(path.join(uvDesktopMain, "extract-doc.js")).href
);
const { decodeText } = await import(
  pathToFileURL(path.join(uvShared, "text-encoding.js")).href
);
const { uniqueFile, removeTree } = await import(
  pathToFileURL(path.join(uvDesktopMain, "paths.js")).href
);
const { markdownToHtml } = await import(
  pathToFileURL(path.join(uvDesktopMain, "text-book.js")).href
);
const { createTextLayerReader } = await import(
  pathToFileURL(path.join(uvDesktopMain, "text-layer.js")).href
);
const { createCalibre } = await import(
  pathToFileURL(path.join(uvDesktopMain, "calibre.js")).href
);
const { createPdfOcr, OCR_PROBE_TIMEOUT } = await import(
  pathToFileURL(path.join(uvDesktopMain, "pdf-ocr.js")).href
);
const { registerOcrRunners } = await import(
  pathToFileURL(path.join(uvDesktopMain, "workshop-ocr.js")).href
);
const { createPdfTextReader, createPdfCleaner, registerTextConvertRunner } = await import(
  pathToFileURL(path.join(uvDesktopMain, "pdf-text.js")).href
);
const { createFormulaChain, registerFormulaRunners } = await import(
  pathToFileURL(path.join(uvDesktopMain, "workshop-formula.js")).href
);
const { registerLayoutRunner } = await import(
  pathToFileURL(path.join(uvDesktopMain, "pdf-layout.js")).href
);
const { registerBookRunners } = await import(
  pathToFileURL(path.join(uvDesktopMain, "workshop-book.js")).href
);
const { registerQuestionRunners } = await import(
  pathToFileURL(path.join(uvDesktopMain, "workshop-questions.js")).href
);
const { registerQuizLlmRunner } = await import(
  pathToFileURL(path.join(uvDesktopMain, "workshop-quiz-llm.js")).href
);
const { registerEngineInstallRunner, registerEngineComponentRunner } = await import(
  pathToFileURL(path.join(uvDesktopMain, "engine-install.js")).href
);
// Pure-Node SVG template cover. Keep it optional so an older UV Reader checkout
// can still build books without a cover.
let coverSvg = null;
try {
  const coverTemplatePath = path.join(
    uvRoot,
    "apps",
    "desktop",
    "src",
    "shared",
    "cover-template.js",
  );
  const coverTemplate = await import(pathToFileURL(coverTemplatePath).href);
  if (typeof coverTemplate.coverSvg === "function") coverSvg = coverTemplate.coverSvg;
} catch {
  coverSvg = null;
}
// Import these only after the UV Reader root has been validated: they resolve
// shared prompt/repair modules from QBR_UVREADER_ROOT at import time.
const { runPublishReview } = await import("./publish-review.mjs");
const { buildExtractionHints, runExtractionRepair } = await import("./extraction-repair.mjs");
const { runNavigationRepair } = await import("./navigation-repair.mjs");
const { runStructureRepair } = await import("./structure-repair.mjs");
const { runNoteMarkerRepair } = await import("./note-marker-repair.mjs");

const port = Number(process.env.EBOOKCRAFT_SIDECAR_PORT || 8797);
const token = process.env.EBOOKCRAFT_SIDECAR_TOKEN || "";
const engineRoot = resolveEngineRoot({
  override: process.env.QBR_ENGINE_ROOT || "",
  fallbackRoot: path.join(process.env.LOCALAPPDATA || os.tmpdir(), "EbookCraft", "engine"),
});
const detectedEngine = pickEngine(engineRoot);
const engineUrl = (
  process.env.QBR_ENGINE_URL || "http://127.0.0.1:8760"
).replace(/\/$/, "");
const engineToken =
  process.env.QBR_ENGINE_TOKEN || (detectedEngine ? readToken(detectedEngine.dir) : "");
const engineHeaders = { "content-type": "application/json" };
if (engineToken) engineHeaders.authorization = `Bearer ${engineToken}`;
const engineClient = createEngineClient({
  tokenFallback: () => engineToken,
});
const docvortex = createDocvortex({ engine: engineClient });
const textLayer = createTextLayerReader({ engine: engineClient });
const pdfText = createPdfTextReader({ engine: engineClient });
const pdfCleaner = createPdfCleaner({ engine: engineClient, pdfText });
const formulaChain = createFormulaChain({ engine: engineClient, textLayer });
const calibre = createCalibre();
const toolCacheRoot =
  process.env.EBOOKCRAFT_TOOL_CACHE ||
  path.join(process.env.LOCALAPPDATA || os.tmpdir(), "EbookCraft", "workshop-cache");
const pdfOcr = createPdfOcr({
  cacheRoot: path.join(toolCacheRoot, "ocr-cache"),
  engineSidecar: () => engineOcrSettings(engineRoot),
});
const toolRunners = new Map();
const toolWorkshop = {
  register(kind, runner) {
    toolRunners.set(kind, runner);
    return () => toolRunners.delete(kind);
  },
};
let activeToolLogState = null;
function toolLog(...args) {
  if (!activeToolLogState) return;
  const line = args
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join(" ");
  activeToolLogState.logs.push(line);
  if (activeToolLogState.logs.length > 200) activeToolLogState.logs.shift();
}
toolWorkshop.register("ocr-probe", async ({ payload, signal }) => {
  const result = await pdfOcr.probe(payload?.settings || {}, OCR_PROBE_TIMEOUT);
  if (signal?.aborted) throw new Error("任务已取消");
  if (!result?.ok) throw new Error(String(result?.detail || "OCR 程序不可用"));
  return { output: String(result.detail || "ok"), detail: "OCR 文字层工具" };
});
toolWorkshop.register("engine-health", async ({ payload }) => {
  const result = await engineClient.health(payload?.settings || {});
  if (!result.ok) throw new Error(result.error || "引擎不可用");
  const data = result.data || {};
  const ready = Object.entries(data.capabilities || {})
    .filter(([, value]) => value && value.ok)
    .map(([key]) => key);
  return {
    output: `引擎 ${data.engineVersion || "未知版本"} · ${ready.join(" / ") || "就绪"}`,
    detail: String(data.engineVersion || ""),
  };
});
registerOcrRunners(toolWorkshop, { pdfOcr, vaultRoot: "", log: toolLog });
registerDocvortexRunners(toolWorkshop, {
  docvortex,
  vaultRoot: "",
  cacheRoot: toolCacheRoot,
  pdfText,
  cleaner: pdfCleaner,
  log: toolLog,
});
toolWorkshop.register("export-document", async ({ payload = {}, report, signal }) => {
  const source = path.resolve(String(payload.source || ""));
  if (!source || !fs.existsSync(source) || !fs.statSync(source).isFile()) {
    throw new Error(`导出源文件不存在：${payload.source || ""}`);
  }
  const format = String(payload.format || "docx").toLowerCase();
  if (format !== "docx" && format !== "pdf") {
    throw new Error("导出格式只支持 DOCX 或 PDF");
  }
  const stem = path.basename(source).replace(/\.[^.]+$/, "");
  const out = path.resolve(
    String(payload.out || path.join(path.dirname(source), `${stem}.${format}`)),
  );
  report?.({ label: `导出 ${format.toUpperCase()} · ${path.basename(out)}` });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const stageDir = path.join(
    toolCacheRoot,
    "export",
    `${stem.replace(/[^\w.-]+/g, "_")}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  );
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    // Stage the version draft next to copied image assets so DocVortex resolves
    // relative Markdown images without touching the immutable version folder.
    const stagedSource = path.join(stageDir, `${stem}.md`);
    fs.copyFileSync(source, stagedSource);
    copyToolAssets(path.dirname(source), stageDir);
    const runner = toolRunners.get("docvortex-convert");
    if (!runner) throw new Error("文档转换工具不可用");
    const result = await runner({
      payload: { ...payload, source: stagedSource, format, out },
      report,
      signal,
    });
    if (signal?.aborted) throw new Error("任务已取消");
    if (!fs.existsSync(out)) throw new Error("导出完成但没有找到输出文件");
    return {
      output: out,
      detail: String(result?.detail || `${format.toUpperCase()} · ${path.basename(out)}`),
      ...(result?.via ? { via: result.via } : {}),
    };
  } finally {
    try {
      removeTree(stageDir);
    } catch {
      /* best-effort temp cleanup */
    }
  }
});
toolWorkshop.register("epub-check", async ({ payload = {}, signal }) => {
  const source = path.resolve(String(payload.source || ""));
  if (!source || !fs.existsSync(source) || !fs.statSync(source).isFile()) {
    throw new Error(`EPUB 文件不存在：${payload.source || ""}`);
  }
  if (!/\.epub$/i.test(source)) throw new Error("EPUB 体检需要 .epub 文件");
  if (signal?.aborted) throw new Error("任务已取消");
  const script = path.join(uvRoot, "apps", "desktop", "scripts", "check-epub.mjs");
  if (!fs.existsSync(script)) throw new Error(`找不到 EPUB 体检脚本：${script}`);
  const ran = spawnSync(process.execPath, [script, source, "--json"], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  if (signal?.aborted) throw new Error("任务已取消");
  let report = null;
  try {
    report = JSON.parse(ran.stdout || "");
  } catch {
    /* handled below */
  }
  if (!report) {
    const detail = String(ran.stderr || ran.stdout || `退出码 ${ran.status}`).trim();
    throw new Error(`EPUB 体检失败：${detail.slice(-300)}`);
  }
  const stem = path.basename(source, path.extname(source));
  const reportPath = uniqueFile(path.join(path.dirname(source), `${stem}.check.json`));
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
  const navStats = report.nav?.stats || {};
  const linkStats = report.links?.stats || {};
  const problems = [];
  if (report.unresolved) problems.push(`${report.unresolved} 张图片缺失`);
  if (report.rawFormulas) problems.push(`${report.rawFormulas} 处未渲染公式`);
  for (const problem of (report.nav?.problems || []).slice(0, 3)) {
    problems.push(String(problem));
  }
  for (const problem of (report.links?.problems || []).slice(0, 3)) {
    problems.push(String(problem.detail || problem));
  }
  const ok = report.ok === true;
  const summary =
    `${ok ? "通过" : "需检查"} · ${report.chapters} 章 · ${report.images} 图 · ` +
    `MathML ${report.mathml} · 目录 ${navStats.entries || 0} 项 · 脚注 ${linkStats.notePairs || 0} 对`;
  if (!ok) {
    throw new Error(
      `${summary} · 报告 ${path.basename(reportPath)}` +
        (problems.length ? ` · ${problems.join("；")}` : ""),
    );
  }
  return {
    output: source,
    detail: `${summary} · 报告 ${path.basename(reportPath)}`,
    outputs: { report: reportPath },
  };
});
registerTextConvertRunner(toolWorkshop, {
  docvortex,
  vaultRoot: "",
  cacheRoot: toolCacheRoot,
  pdfText,
  log: toolLog,
});
registerFormulaRunners(toolWorkshop, {
  chain: formulaChain,
  docvortex,
  vaultRoot: "",
  cacheRoot: toolCacheRoot,
  log: toolLog,
});
registerLayoutRunner(toolWorkshop, {
  chain: formulaChain,
  engine: engineClient,
  vaultRoot: "",
  cacheRoot: toolCacheRoot,
  log: toolLog,
});
registerBookRunners(toolWorkshop, {
  calibre,
  vaultRoot: "",
  engine: engineClient,
  log: toolLog,
});
registerExtractRunners(toolWorkshop, {
  docvortex,
  vaultRoot: "",
  cacheRoot: toolCacheRoot,
  pdfText,
  textLayer,
  engine: engineClient,
  log: toolLog,
});
let aiRuntimeInstance = null;
const lazyAiRuntime = {
  async stream(request) {
    const modules = await loadAiModules();
    aiRuntimeInstance = modules.aiRuntime;
    return modules.aiRuntime.stream(request);
  },
  abort(requestId) {
    if (aiRuntimeInstance?.abort) aiRuntimeInstance.abort(requestId);
  },
};
// Question banks and quiz pages rely on formula/reading-order fidelity. Route
// PDFs through UV Reader's pdf_tool/MinerU chain first (same as UV Reader 书坊)
// instead of the simplified native text-layer extractor, which garbles math
// fonts and two-column exam papers.
const extractForQuestionWorkshop = (source, options = {}) =>
  extractForWorkshop(source, { ...options, preferUvPdf: true });
registerQuestionRunners(toolWorkshop, {
  extractMarkdown: extractForQuestionWorkshop,
  docvortex,
  textLayer,
  engine: engineClient,
  aiRuntime: lazyAiRuntime,
  vaultRoot: "",
  cacheRoot: toolCacheRoot,
  log: toolLog,
});
registerQuizLlmRunner(toolWorkshop, {
  extractMarkdown: extractForQuestionWorkshop,
  docvortex,
  textLayer,
  engine: engineClient,
  vaultRoot: "",
  cacheRoot: toolCacheRoot,
  aiRuntime: lazyAiRuntime,
  log: toolLog,
});
toolWorkshop.register("extract-source", async ({ payload = {}, report, signal }) => {
  const source = path.resolve(String(payload.source || ""));
  if (!source || !fs.existsSync(source)) {
    throw new Error(`源文件不存在：${payload.source || ""}`);
  }
  if (!fs.statSync(source).isFile()) throw new Error("请选择一个文件");
  const workDir = path.join(
    toolCacheRoot,
    "extract-tool",
    `${path.basename(source).replace(/[^\w.-]+/g, "_")}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  );
  fs.mkdirSync(workDir, { recursive: true });
  report?.({ label: "提取内容" });
  const extracted = await extractForWorkshop(source, {
    settings: payload.settings || defaultToolSettings(),
    workDir,
    signal,
    refresh: payload.refresh === true,
    log: toolLog,
    report,
  });
  if (signal?.aborted) throw new Error("任务已取消");
  if (!extracted?.ok) throw new Error(String(extracted?.error || "提取失败"));
  const markdown = String(extracted.markdown || "");
  const dir = path.dirname(source);
  const stem = path.basename(source).replace(/\.[^.]+$/, "");
  const mdPath = uniqueFile(path.join(dir, `${stem}.md`));
  const mdName = path.basename(mdPath, path.extname(mdPath));
  const assetDirName = `${mdName}.assets`;
  const assetDir = path.join(dir, assetDirName);
  const images = copyToolAssets(workDir, assetDir);
  const rewritten = images
    ? markdown.split("](images/").join(`](${assetDirName}/images/`)
    : markdown;
  fs.writeFileSync(mdPath, rewritten, "utf8");
  const htmlPath = uniqueFile(path.join(dir, `${stem}.html`));
  const htmlBody = markdownToHtml(rewritten, { renderMath: renderLiveMath });
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(stem)}</title>` +
      `<style>body{max-width:760px;margin:40px auto;padding:0 24px;font:16px/1.75 Georgia,"Songti SC",serif;color:#2b2a26}img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}pre{overflow:auto;background:#f6f3ec;padding:12px}</style>` +
      `</head><body>${htmlBody}</body></html>`,
    "utf8",
  );
  const jsonPath = uniqueFile(path.join(dir, `${stem}.json`));
  const structuredChapters = [];
  let currentChapter = { title: "", level: 0, text: "" };
  for (const line of rewritten.split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (currentChapter.title || currentChapter.text.trim()) {
        currentChapter.text = currentChapter.text.trim();
        structuredChapters.push(currentChapter);
      }
      currentChapter = { title: heading[2].trim(), level: heading[1].length, text: "" };
    } else {
      currentChapter.text += (currentChapter.text ? "\n" : "") + line;
    }
  }
  if (currentChapter.title || currentChapter.text.trim()) {
    currentChapter.text = currentChapter.text.trim();
    structuredChapters.push(currentChapter);
  }
  const auditPath = uniqueFile(path.join(dir, `${stem}.audit.json`));
  const chapters = (rewritten.match(/^#{1,6}\s/gm) || []).length;
  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        schema: "ebookcraft.extract/v1",
        source,
        title: stem,
        chapters: structuredChapters,
        stats: { chars: rewritten.length, headings: chapters, images },
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    auditPath,
    JSON.stringify(
      {
        ok: true,
        engine: "ebookcraft-native",
        source,
        chars: rewritten.length,
        chapters,
        images,
        markdown: path.basename(mdPath),
        html: path.basename(htmlPath),
        json: path.basename(jsonPath),
      },
      null,
      2,
    ),
    "utf8",
  );
  return {
    output: mdPath,
    detail: `Markdown + HTML + JSON · ${chapters} 标题 · ${images} 图片 · ${rewritten.length} 字符`,
    outputs: { md: mdPath, html: htmlPath, json: jsonPath, audit: auditPath },
  };
});
registerEngineInstallRunner(toolWorkshop, { engineRoot, log: toolLog });
registerEngineComponentRunner(toolWorkshop, { engine: engineClient, log: toolLog });
const version = "0.7.0";
// UV Reader's interactive workshop keeps a 1.2M-character guard per translation
// run. EbookCraft supports full-length books by feeding the same chunked,
// cached translator with an explicit larger ceiling.
const EBOOKCRAFT_TRANSLATION_MAX_CHARS = 50_000_000;
if (!token) {
  console.error("EBOOKCRAFT_SIDECAR_TOKEN is required");
  process.exit(2);
}

const tasks = new Map();
const queue = [];
let running = false;

function isTerminal(status) {
  return status === "done" || status === "failed" || status === "canceled";
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function publicTask(state) {
  const snapshot = {
    id: state.id,
    kind: state.kind || "build",
    status: state.status,
    stage: state.stage,
    label: state.label,
    ...(Number.isFinite(state.progress)
      ? { progress: Math.max(0, Math.min(100, Math.round(state.progress * 10) / 10)) }
      : {}),
    title: state.title,
    createdAt: state.createdAt,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    error: state.error,
    result: state.result,
    logs: state.logs.slice(-20),
  };
  // Defense in depth: never expose a PDF password, AI key or engine token over
  // polling/SSE, even before the task's finally block scrubs and clears state.
  return scrubSecrets(snapshot, [
    ...(state.secretValues || []),
    state.password,
    state.aiConfig?.key,
  ]);
}

// Push the latest snapshot to SSE subscribers and close streams once the task
// reaches a terminal state. Listeners are in-memory only; the app can always
// reconnect or fall back to polling GET /v2/tasks/:id.
function notifyTask(state) {
  if (!state.listeners?.size) return;
  const payload = `event: task\ndata: ${JSON.stringify(publicTask(state))}\n\n`;
  const terminal = isTerminal(state.status);
  for (const listener of [...state.listeners]) {
    try {
      listener.response.write(payload);
    } catch {
      listener.close();
      continue;
    }
    if (terminal) listener.close();
  }
}

function authorized(request) {
  return request.headers.authorization === `Bearer ${token}`;
}

let aiModulesPromise = null;

async function loadAiModules() {
  if (!aiModulesPromise) {
    aiModulesPromise = (async () => {
      const workshopAiPath = path.join(
        uvRoot,
        "apps",
        "desktop",
        "src",
        "main",
        "workshop-ai.js",
      );
      const runtimePath = path.join(
        uvRoot,
        "apps",
        "desktop",
        "src",
        "main",
        "ai-runtime.js",
      );
      if (!fs.existsSync(workshopAiPath) || !fs.existsSync(runtimePath)) {
        throw new Error("找不到 UV Reader AI 运行时（workshop-ai.js / ai-runtime.js）");
      }
      const [workshopAi, runtime] = await Promise.all([
        import(pathToFileURL(workshopAiPath).href),
        import(pathToFileURL(runtimePath).href),
      ]);
      const aiRuntime = runtime.createAiRuntime();
      aiRuntimeInstance = aiRuntime;
      return {
        normalizeAiConfig: workshopAi.normalizeAiConfig,
        parseAiJson: workshopAi.parseAiJson,
        aiFailureText: workshopAi.aiFailureText,
        aiRuntime,
      };
    })();
    aiModulesPromise.catch(() => {
      aiModulesPromise = null;
    });
  }
  return aiModulesPromise;
}

function normalizeAiConfigOrNull(modules, raw) {
  if (!raw || typeof raw !== "object") return null;
  const config = modules.normalizeAiConfig(raw);
  if (!config.id || !config.base || !config.model) return null;
  if (!config.name) config.name = config.id;
  return config;
}

function scrubSecrets(value, secrets) {
  const list = (secrets || []).filter((secret) => typeof secret === "string" && secret.length >= 4);
  if (!list.length) return value;
  const scrub = (text) => list.reduce((result, secret) => result.split(secret).join("***"), text);
  const walk = (item) => {
    if (typeof item === "string") return scrub(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") {
      const output = {};
      for (const [key, child] of Object.entries(item)) output[key] = walk(child);
      return output;
    }
    return item;
  };
  return walk(value);
}

async function streamAiText(ai, { prefix, config, messages, options, signal }) {
  const runtime = ai.modules.aiRuntime;
  const attempt = async (suffix, attemptConfig) => {
    const requestId = `${prefix}-${suffix}`;
    const onAbort = () => runtime.abort(requestId);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    try {
      return await runtime.stream({
        requestId,
        config: attemptConfig,
        messages,
        options,
      });
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }
  };
  let streamed = await attempt("a", config);
  if (!streamed?.ok) {
    const reason = String(streamed?.reason || "");
    const message = String(streamed?.message || "").toLowerCase();
    const retryable =
      signal?.aborted !== true &&
      !["cancelled", "auth", "forbidden", "limit", "notconfigured", "timeout"].includes(reason) &&
      (["emptyanswer", "empty", "http"].includes(reason) ||
        message.includes("repetition") ||
        message.includes("empty"));
    if (retryable) {
      // Thinking models can exhaust the answer budget with reasoning or stop
      // with finish_reason=repetition on long prompts; retry once without
      // reasoning so the structured JSON answer still comes back.
      streamed = await attempt("b", { ...config, thinking: false });
    }
  }
  return streamed;
}

async function runAiReview(body, signal) {
  const modules = await loadAiModules();
  const config = normalizeAiConfigOrNull(modules, body?.config);
  if (!config) {
    const error = new Error("AI 配置不完整（需要 id / base / model）");
    error.statusCode = 400;
    throw error;
  }
  const result = await runPublishReview({
    markdown: String(body?.markdown || ""),
    rules: Array.isArray(body?.rules) ? body.rules : [],
    callModel: async ({ systemPrompt, userPrompt, signal: innerSignal }) => {
      const streamed = await streamAiText(
        { modules },
        {
          prefix: `ebookcraft-review-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          config,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          options: { timeoutMs: 180_000, maxTokens: 12000 },
          signal: innerSignal,
        },
      );
      if (!streamed?.ok) {
        return { ok: false, error: modules.aiFailureText(streamed) };
      }
      return { ok: true, answer: streamed.answer };
    },
    signal,
  });
  return scrubSecrets(result, [config.key]);
}

async function readBody(request, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(new Error(`invalid JSON: ${error.message}`));
      }
    });
    request.on("error", reject);
  });
}

async function engineRequest(pathname, options = {}) {
  const response = await fetch(`${engineUrl}${pathname}`, {
    ...options,
    headers: { ...engineHeaders, ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.detail || `${response.status} ${response.statusText}`);
  }
  return body;
}

function findEnginePython() {
  const explicit =
    process.env.QBR_ENGINE_PYTHON || process.env.EBOOKCRAFT_PYTHON || "";
  if (explicit && fs.existsSync(explicit)) return explicit;
  const local = process.env.LOCALAPPDATA;
  if (!local) return "";
  const base = path.join(local, "UVReader", "engine");
  try {
    const candidates = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(base, entry.name, "python", "python.exe"))
      .filter((file) => fs.existsSync(file))
      .sort((left, right) =>
        right.localeCompare(left, undefined, { numeric: true }),
      );
    return candidates[0] || "";
  } catch {
    return "";
  }
}

function preprocessPdf(state, source, workDir) {
  const python = findEnginePython();
  const script = path.join(sidecarDir, "preprocess_pdf.py");
  if (!python || !fs.existsSync(script)) {
    state.logs.push(
      "[preprocess] python or script unavailable; using original PDF",
    );
    return { path: source, preprocessed: false };
  }
  const normalized = path.join(workDir, "source.normalized.pdf");
  const result = spawnSync(python, [script, source, normalized], {
    env: { ...process.env, QBR_PDF_PASSWORD: state.password || "" },
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`PDF 预检失败:${result.error.message}`);
  }
  const output = String(result.stdout || "").trim();
  let payload = null;
  if (output) {
    try {
      payload = JSON.parse(output.split("\n").pop());
    } catch {
      payload = null;
    }
  }
  if (!payload) {
    const detail = String(result.stderr || "").trim().slice(0, 300);
    throw new Error(`PDF 预检失败${detail ? `:${detail}` : ""}`);
  }
  if (!payload.ok) throw new Error(payload.error || "PDF 预检失败");
  if (!payload.needsPreprocess) {
    // MinerU's local CLI mishandles spaces and some Unicode characters in the
    // input path. Use a stable ASCII path inside the task cache even when the
    // source needs no decryption/rotation.
    try {
      fs.copyFileSync(source, normalized);
      return {
        path: normalized,
        preprocessed: false,
        pages: Number(payload.pages) || 0,
      };
    } catch (error) {
      state.logs.push(`[preprocess] copy failed: ${error.message}`);
      return { path: source, preprocessed: false, pages: Number(payload.pages) || 0 };
    }
  }
  state.logs.push(
    `[preprocess] normalized PDF${payload.encrypted ? " (decrypted)" : ""}${
      payload.rotations?.length
        ? ` rotations=${payload.rotations.join(",")}`
        : ""
    }`,
  );
  return { path: normalized, preprocessed: true, pages: Number(payload.pages) || 0 };
}

function findMarkdown(root) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      return full;
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findMarkdown(path.join(root, entry.name));
    if (found) return found;
  }
  return "";
}

function cleanTitle(markdownPath) {
  const name = path.basename(markdownPath, path.extname(markdownPath)).trim();
  return name || "未命名书稿";
}

function bookSourceKind(source) {
  const ext = path.extname(String(source || "")).slice(1).toLowerCase();
  if (ext === "pdf") return "pdf";
  if (ext === "epub") return "epub";
  if (ext === "docx") return "docx";
  if (ext === "svg") return "image";
  if (IMAGE_INPUTS.includes(ext)) return "image";
  if (DOCVORTEX_INPUTS.includes(ext)) return "document";
  return "";
}

function validateExtractSource(source) {
  const kind = bookSourceKind(source);
  if (!kind) {
    return {
      error: "source must be a PDF, EPUB, DOCX, Office document or image file",
    };
  }
  if (kind === "image") {
    const ext = path.extname(String(source || "")).slice(1).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
      return {
        error: "source image must be a PNG, JPG, GIF, WebP or SVG file",
      };
    }
  }
  return { kind };
}

function docExtractSettings() {
  const python = findEnginePython();
  return {
    engineUrl,
    engineToken,
    ...(python ? { ocrPython: python, docvortexPython: python } : {}),
    docvortexPath: process.env.EBOOKCRAFT_DOCVORTEX || "",
  };
}

function defaultToolSettings() {
  const ocr = engineOcrSettings(engineRoot);
  return {
    ...docExtractSettings(),
    ...(ocr ? { ocrSidecarDir: ocr.ocrSidecarDir, ocrPython: ocr.ocrPython } : {}),
    mineruSource: process.env.EBOOKCRAFT_MINERU_SOURCE || "",
  };
}

function copyToolAssets(fromDir, toDir, rel = "") {
  if (!fs.existsSync(fromDir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(fromDir, entry.name);
    if (entry.isDirectory()) {
      count += copyToolAssets(full, toDir, relPath);
    } else if (entry.isFile() && /\.(?:png|jpe?g|gif|svg|webp|bmp)$/i.test(entry.name)) {
      const target = path.join(toDir, ...relPath.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(full, target);
      count += 1;
    }
  }
  return count;
}

// Markdown extraction for workshop tools: EPUB, DOCX, images and text use the
// pure-Node readers; PDFs default to the fast native text layer (extract-source)
// or opt into UV Reader's pdf_tool/MinerU chain first via preferUvPdf
// (question banks and quiz pages need formula/layout fidelity).
async function extractNativePdfFallback(source, options, workDir, report, log) {
  const signal = options.signal;
  try {
    const native = await extractNativePdf({
      pdfPath: source,
      password: options.password || "",
      uvRoot,
      pages: options.pages || "",
      signal,
      onProgress: ({ index, total }) =>
        report?.({ label: `提取 PDF 文本层 ${index}/${total}` }),
    });
    if (!native.sufficient) {
      log("native pdf extraction insufficient; falling back");
      return null;
    }
    fs.mkdirSync(workDir, { recursive: true });
    const markdownPath = path.join(workDir, "native.md");
    const markdown = normalizeExtractedMarkdown(native.markdown);
    fs.writeFileSync(markdownPath, markdown, "utf8");
    for (const image of native.images || []) {
      const target = path.join(workDir, image.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, image.data);
    }
    return { ok: true, markdown, path: markdownPath };
  } catch (error) {
    if (signal?.aborted) throw new Error("已取消");
    log("native pdf extraction failed", String(error?.message || error));
    return null;
  }
}

async function extractForWorkshop(source, options = {}) {
  const workDir =
    options.workDir ||
    path.join(
      toolCacheRoot,
      "extract",
      `${path.basename(source).replace(/[^\w.-]+/g, "_")}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    );
  const signal = options.signal;
  const log = options.log || (() => {});
  const report = options.report;
  const ext = path.extname(String(source || "")).slice(1).toLowerCase();
  const runUvExtract = () =>
    uvExtractMarkdown(source, {
      kind: options.kind || extractionKind(source) || "",
      settings: options.settings || defaultToolSettings(),
      docvortex,
      workDir,
      signal,
      log,
      textLayer,
      refresh: options.refresh === true,
      engine: engineClient,
      report,
    });
  try {
    if (ext === "md" || ext === "markdown" || ext === "txt") {
      const bytes = fs.readFileSync(source);
      const markdown =
        ext === "txt"
          ? decodeText(bytes)
          : bytes.toString("utf8").replace(/^\uFEFF/, "");
      return { ok: true, markdown, path: source };
    }
    const bookKind =
      ext === "epub"
        ? "epub"
        : ext === "docx"
          ? "docx"
          : SUPPORTED_IMAGE_EXTENSIONS.has(ext)
            ? "image"
            : "";
    if (bookKind) {
      report?.({ label: "读取书稿内容" });
      const extracted = await extractNativeBook({
        source,
        kind: bookKind,
        title: path.basename(source).replace(/\.[^.]+$/, ""),
        JSZip,
        signal,
        log,
      });
      fs.mkdirSync(workDir, { recursive: true });
      const markdownPath = path.join(workDir, "native.md");
      fs.writeFileSync(markdownPath, extracted.markdown, "utf8");
      for (const image of extracted.images || []) {
        const target = path.join(workDir, image.relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, image.data);
      }
      return { ok: true, markdown: extracted.markdown, path: markdownPath };
    }
    if (ext === "pdf") {
      if (options.preferUvPdf === true) {
        let uvResult;
        try {
          uvResult = await runUvExtract();
        } catch (error) {
          if (signal?.aborted) {
            return { ok: false, cancelled: true, error: "任务已取消" };
          }
          uvResult = { ok: false, error: String(error?.message || error) };
        }
        if (uvResult?.ok || signal?.aborted) return uvResult;
        log("uv pdf extraction failed; trying native fallback", String(uvResult?.error || ""));
        const nativeResult = await extractNativePdfFallback(
          source,
          options,
          workDir,
          report,
          log,
        );
        return nativeResult || uvResult;
      }
      const nativeResult = await extractNativePdfFallback(
        source,
        options,
        workDir,
        report,
        log,
      );
      if (nativeResult) return nativeResult;
    }
  } catch (error) {
    if (signal?.aborted) return { ok: false, cancelled: true, error: "任务已取消" };
    log("native extraction failed", String(error?.message || error));
  }
  return runUvExtract();
}

const TRANSLATION_MODES = new Set(["none", "translated", "stacked", "side", "script"]);
const TRANSLATION_DIRECTIONS = new Set([
  "auto",
  "zh-en",
  "zh-de",
  "en-zh",
  "en-de",
  "de-zh",
  "de-en",
  "wenyan-zh",
]);
const TRANSLATION_TARGETS = {
  auto: "auto",
  en: "en",
  zh: "zh",
  "zh-hans": "zh",
  "zh-hant": "zh",
  "zh-cn": "zh",
  de: "de",
};

function normalizeTranslation(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "translation must be an object" };
  }
  const mode = String(raw.mode ?? "none").trim().toLowerCase() || "none";
  if (!TRANSLATION_MODES.has(mode)) {
    return {
      ok: false,
      error: "translation.mode must be none, translated, stacked, side or script",
    };
  }
  if (mode === "none") return { ok: true, value: null };
  const rawTarget = String(raw.target ?? "auto").trim().toLowerCase() || "auto";
  const target = TRANSLATION_TARGETS[rawTarget];
  if (!target) {
    return { ok: false, error: "translation.target must be auto, en, zh or de" };
  }
  const rawScript = String(raw.script ?? "t").trim().toLowerCase() || "t";
  if (!["s", "t"].includes(rawScript)) {
    return { ok: false, error: "translation.script must be s or t" };
  }
  const classical = raw.classical === true;
  if (classical && !["auto", "zh"].includes(target)) {
    return { ok: false, error: "translation.target must be zh for classical text" };
  }
  const direction = String(raw.direction ?? "").trim().toLowerCase();
  if (direction && !TRANSLATION_DIRECTIONS.has(direction)) {
    return { ok: false, error: "translation.direction is not supported" };
  }
  const glossary = typeof raw.glossary === "string" ? raw.glossary.slice(0, 30_000) : "";
  return {
    ok: true,
    value: {
      mode,
      target,
      classical,
      script: rawScript,
      glossary,
      lineAlign: raw.lineAlign === true || raw.line_align === true,
      ...(direction ? { direction } : {}),
    },
  };
}

const COVER_MODES = new Set(["none", "template", "auto", "image"]);
const COVER_PALETTES = new Set(["warm", "paper", "celadon", "ink"]);
const COVER_FITS = new Set(["contain", "cover"]);
const HEADING_ALIGNS = new Set(["left", "center"]);

function defaultBook() {
  return {
    cover: {
      mode: "none",
      palette: "warm",
      fit: "contain",
      imagePath: "",
      subtitle: "",
    },
    styles: { indent: 2, spacing: 0, headingAlign: "left" },
    identifier: "",
    tocTitle: "",
    tocDepth: 3,
    dropPrintedToc: true,
  };
}

function charLength(value) {
  return [...String(value || "")].length;
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(String(value || ""));
}

function normalizeBook(raw) {
  const value = defaultBook();
  if (raw === undefined || raw === null) return { ok: true, value };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "book must be an object" };
  }
  if (raw.cover !== undefined) {
    if (!raw.cover || typeof raw.cover !== "object" || Array.isArray(raw.cover)) {
      return { ok: false, error: "book.cover must be an object" };
    }
    const cover = raw.cover;
    const mode = String(cover.mode ?? "none").trim().toLowerCase() || "none";
    if (!COVER_MODES.has(mode)) {
      return {
        ok: false,
        error: "book.cover.mode must be none, template, auto or image",
      };
    }
    const palette = String(cover.palette ?? "warm").trim().toLowerCase() || "warm";
    if (!COVER_PALETTES.has(palette)) {
      return {
        ok: false,
        error: "book.cover.palette must be warm, paper, celadon or ink",
      };
    }
    const fit = String(cover.fit ?? "contain").trim().toLowerCase() || "contain";
    if (!COVER_FITS.has(fit)) {
      return { ok: false, error: "book.cover.fit must be contain or cover" };
    }
    const subtitle = typeof cover.subtitle === "string" ? cover.subtitle.trim() : "";
    if (charLength(subtitle) > 120) {
      return { ok: false, error: "book.cover.subtitle must be at most 120 characters" };
    }
    if (hasControlChars(subtitle)) {
      return { ok: false, error: "book.cover.subtitle must not contain control characters" };
    }
    const imagePath = typeof cover.imagePath === "string" ? cover.imagePath.trim() : "";
    if (imagePath) {
      if (charLength(imagePath) > 1024) {
        return { ok: false, error: "book.cover.imagePath is too long" };
      }
      if (hasControlChars(imagePath)) {
        return { ok: false, error: "book.cover.imagePath must not contain control characters" };
      }
    }
    if (mode === "image" && !imagePath) {
      return { ok: false, error: "book.cover.imagePath is required for image cover" };
    }
    if (imagePath && !path.isAbsolute(imagePath)) {
      return { ok: false, error: "book.cover.imagePath must be absolute" };
    }
    value.cover = { mode, palette, fit, imagePath, subtitle };
  }
  if (raw.styles !== undefined) {
    if (!raw.styles || typeof raw.styles !== "object" || Array.isArray(raw.styles)) {
      return { ok: false, error: "book.styles must be an object" };
    }
    const styles = raw.styles;
    if (styles.indent !== undefined) {
      if (typeof styles.indent !== "number" || !Number.isFinite(styles.indent) || styles.indent < 0 || styles.indent > 4) {
        return { ok: false, error: "book.styles.indent must be between 0 and 4" };
      }
      value.styles.indent = styles.indent;
    }
    if (styles.spacing !== undefined) {
      if (typeof styles.spacing !== "number" || !Number.isFinite(styles.spacing) || styles.spacing < 0 || styles.spacing > 2) {
        return { ok: false, error: "book.styles.spacing must be between 0 and 2" };
      }
      value.styles.spacing = styles.spacing;
    }
    const headingAlign = String(styles.headingAlign ?? "left").trim().toLowerCase() || "left";
    if (!HEADING_ALIGNS.has(headingAlign)) {
      return { ok: false, error: "book.styles.headingAlign must be left or center" };
    }
    value.styles.headingAlign = headingAlign;
  }
  if (raw.identifier !== undefined) {
    if (typeof raw.identifier !== "string") {
      return { ok: false, error: "book.identifier must be a string" };
    }
    const identifier = raw.identifier.trim();
    if (charLength(identifier) > 200) {
      return { ok: false, error: "book.identifier must be at most 200 characters" };
    }
    if (hasControlChars(identifier)) {
      return { ok: false, error: "book.identifier must not contain control characters" };
    }
    value.identifier = identifier;
  }
  if (raw.tocTitle !== undefined) {
    if (typeof raw.tocTitle !== "string") {
      return { ok: false, error: "book.tocTitle must be a string" };
    }
    const tocTitle = raw.tocTitle.trim();
    if (charLength(tocTitle) > 80) {
      return { ok: false, error: "book.tocTitle must be at most 80 characters" };
    }
    if (hasControlChars(tocTitle)) {
      return { ok: false, error: "book.tocTitle must not contain control characters" };
    }
    value.tocTitle = tocTitle;
  }
  if (raw.tocDepth !== undefined) {
    const tocDepth = raw.tocDepth;
    if (typeof tocDepth !== "number" || !Number.isInteger(tocDepth) || tocDepth < 1 || tocDepth > 3) {
      return { ok: false, error: "book.tocDepth must be 1, 2 or 3" };
    }
    value.tocDepth = tocDepth;
  }
  if (raw.dropPrintedToc !== undefined) {
    if (typeof raw.dropPrintedToc !== "boolean") {
      return { ok: false, error: "book.dropPrintedToc must be a boolean" };
    }
    value.dropPrintedToc = raw.dropPrintedToc;
  }
  return { ok: true, value };
}

function applyTaskBook(state, body, input) {
  const rawBook = input.book ?? body.book;
  const normalized = normalizeBook(rawBook);
  if (!normalized.ok) return normalized.error;
  state.book = normalized.value;
  return "";
}

function applyTaskAiAndTranslation(state, body, input) {
  const rawTranslation = input.translation ?? body.translation;
  const normalized = normalizeTranslation(rawTranslation);
  if (!normalized.ok) return normalized.error;
  state.translation = normalized.value;
  const embeddedConfig =
    rawTranslation && typeof rawTranslation === "object" && !Array.isArray(rawTranslation)
      ? rawTranslation.config
      : null;
  const candidate =
    body.aiConfig && typeof body.aiConfig === "object"
      ? body.aiConfig
      : input.aiConfig && typeof input.aiConfig === "object"
        ? input.aiConfig
        : embeddedConfig && typeof embeddedConfig === "object"
          ? embeddedConfig
          : null;
  state.aiConfig = candidate;
  if (state.translation && state.translation.mode !== "script" && !state.aiConfig) {
    return "翻译/对照需要先配置 AI（aiConfig）";
  }
  return "";
}

function resolveHref(from, href) {
  return path.posix.normalize(
    path.posix.join(from ? path.posix.dirname(from) : "", href),
  );
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function writeLivePreviewFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(temp, content, "utf8");
  try {
    fs.renameSync(temp, file);
  } catch {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* best-effort replace on Windows */
    }
    fs.renameSync(temp, file);
  }
}

// Writes a source-only live preview for normal builds/extractions so the app
// can show pages while the EPUB is still being packaged. Translation/script
// builds keep using UV Reader's bilingual live preview instead.
function writeSourceLivePreview(
  liveDir,
  markdown,
  title,
  { stripImages = false, maxChars = 90_000, page = 0, pages = 0 } = {},
) {
  if (!liveDir || !markdown || !String(markdown).trim()) return false;
  let prepared = String(markdown).replace(/\r\n/g, "\n");
  if (stripImages) prepared = prepared.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  const lines = prepared.split("\n");
  const bookTitle = String(title || "").trim() || "正文";
  let currentHeading = "";
  let current = [];
  const chapters = [];
  let chars = 0;
  const flush = () => {
    const text = current.join("\n").trim();
    if (text) {
      chapters.push({
        heading: currentHeading,
        title: currentHeading || bookTitle,
        text,
      });
    }
    current = [];
    currentHeading = "";
  };
  for (const line of lines) {
    const heading = /^#{1,2}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      currentHeading = heading[1].replace(/[#*`]/g, "").trim() || bookTitle;
      continue;
    }
    current.push(line);
    chars += line.length + 1;
    if (chars >= maxChars || chapters.length >= 6) break;
  }
  flush();
  if (!chapters.length) return false;
  const manifestChapters = [];
  chapters.slice(0, 6).forEach((chapter, index) => {
    const body = markdownToHtml(chapter.text, { renderMath: renderLiveMath });
    const file = `chapter-${String(index + 1).padStart(3, "0")}.html`;
    // Only render a heading when the source actually supplied one; otherwise
    // the book title would repeat as a synthetic header on every live page.
    const headingHtml = chapter.heading
      ? `<h1 class="chapter-title">${escapeHtml(chapter.heading)}</h1>\n`
      : "";
    const html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"/><title>${escapeHtml(chapter.title)}</title></head><body>\n${headingHtml}${body}\n</body></html>\n`;
    writeLivePreviewFileAtomic(path.join(liveDir, file), html);
    manifestChapters.push({ title: chapter.title, file });
  });
  const currentPage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 0;
  const totalPages = Number.isFinite(pages) && pages > 0 ? Math.floor(pages) : 0;
  const manifest = {
    title: String(title || ""),
    live: true,
    updatedAt: new Date().toISOString(),
    ...(currentPage > 0 ? { page: currentPage, pageEnd: currentPage } : {}),
    ...(totalPages > 0 ? { pages: totalPages } : {}),
    chapters: manifestChapters,
  };
  writeLivePreviewFileAtomic(
    path.join(liveDir, "manifest.json"),
    JSON.stringify(manifest, null, 1),
  );
  return true;
}

// Same ceiling as UV Reader's chunked MinerU extraction
// (apps/desktop/src/main/extract-doc.js EXTRACT_TIMEOUT_MS): a 461-page scan
// took ~64 minutes with 200-page chunks on local mineru-kit, and page-sized
// chunks trade a little more per-page overhead for page-by-page previews.
const EXTRACT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const EXTRACT_TIMEOUT_GRACE_MS = 2 * 60 * 1000;

function mineruPageBatch() {
  const raw = Number(process.env.EBOOKCRAFT_MINERU_PAGE_BATCH || 1);
  if (!Number.isFinite(raw)) return 1;
  return Math.max(1, Math.min(50, Math.floor(raw)));
}

const MINERU_TIERS = new Set(["basic", "standard", "advanced", "flash"]);
const MINERU_TIER_OPTIONS = new Set(["auto", ...MINERU_TIERS]);
const MINERU_TIER_MODELS = {
  flash: "pipeline",
  basic: "pipeline",
  standard: "vlm",
  advanced: "vlm",
};

function mineruTierModel(tier) {
  return MINERU_TIER_MODELS[String(tier || "").toLowerCase()] || "vlm";
}

function autoOcrSamplePageLimit() {
  const raw = Number(
    process.env.EBOOKCRAFT_OCR_AUTO_SAMPLE_PAGES || DEFAULT_AUTO_SAMPLE_PAGES,
  );
  if (!Number.isFinite(raw)) return DEFAULT_AUTO_SAMPLE_PAGES;
  return Math.max(1, Math.min(8, Math.floor(raw)));
}

function mineruTier(model, ocrTier = "") {
  // Explicit per-task OCR tier wins; the environment remains a global override
  // for older callers, then model maps to the legacy fast/standard defaults.
  const requested = String(ocrTier || "").trim().toLowerCase();
  if (requested === "auto") return "auto";
  if (MINERU_TIERS.has(requested)) return requested;
  const env = String(process.env.EBOOKCRAFT_MINERU_TIER || "").trim().toLowerCase();
  if (env === "auto") return "auto";
  if (MINERU_TIERS.has(env)) return env;
  // EbookCraft's 快速 quality sends model=pipeline; for local MinerU that maps
  // to the OCR/layout hybrid tier (~3-4x faster than the VLM standard tier).
  return model === "pipeline" ? "basic" : "standard";
}

function ocrCacheDirFor(state, tier) {
  const stat = fs.statSync(state.source);
  const identity = [
    path.resolve(state.source),
    String(stat.size),
    String(Math.round(stat.mtimeMs)),
    "mineru-ocr-v1",
  ].join("\n");
  const sourceKey = crypto.createHash("sha1").update(identity).digest("hex").slice(0, 16);
  const safeTier = /^[a-z0-9_-]+$/i.test(String(tier || "")) ? String(tier) : "standard";
  const base = state.ocrCacheRoot || path.join(path.resolve(state.outputDir), "ocr-cache");
  return path.join(path.resolve(base), sourceKey, safeTier);
}

const OCR_IMAGE_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "png",
  "gif",
  "svg",
  "webp",
  "bmp",
]);

function copyOcrImages(fromDir, toDir, rel = "") {
  let copied = 0;
  if (!fs.existsSync(fromDir)) return copied;
  for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const source = path.join(fromDir, entry.name);
    const target = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      copied += copyOcrImages(source, target, rel ? `${rel}/${entry.name}` : entry.name);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).slice(1).toLowerCase();
    if (!OCR_IMAGE_EXTENSIONS.has(ext)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    copied += 1;
  }
  return copied;
}

// OCR chunks live in a source+tier-stable cache directory so an interrupted
// run resumes from the last completed chunk. Mirror the final Markdown,
// content_list and images back into the task extract dir for the existing
// EPUB/source-map pipeline and task artifacts.
function mirrorMineruOutputs(cacheDir, extractDir) {
  const markdownSource = findMarkdown(cacheDir);
  if (!markdownSource) return "";
  fs.mkdirSync(extractDir, { recursive: true });
  const markdownPath = path.join(extractDir, path.basename(markdownSource));
  fs.copyFileSync(markdownSource, markdownPath);
  const mineruSrc = path.join(cacheDir, "mineru");
  const mineruDst = path.join(extractDir, "mineru");
  if (fs.existsSync(mineruSrc)) {
    fs.mkdirSync(mineruDst, { recursive: true });
    for (const entry of fs.readdirSync(mineruSrc, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (
        /(?:^|_)content_list\.json$/i.test(entry.name) ||
        entry.name.toLowerCase() === "figs.json"
      ) {
        fs.copyFileSync(path.join(mineruSrc, entry.name), path.join(mineruDst, entry.name));
      }
    }
    copyOcrImages(mineruSrc, mineruDst);
  }
  return markdownPath;
}

function parseMineruChunkRange(tag) {
  const match = /^(\d+)-(\d+)$/.exec(String(tag || ""));
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end };
}

function mineruChunkMarkdown(dir) {
  const stack = [dir];
  while (stack.length) {
    const current = stack.shift();
    let children = [];
    try {
      children = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    const markdown = children.find(
      (entry) => entry.isFile() && entry.name.toLowerCase() === "full.md",
    );
    if (markdown) return path.join(current, markdown.name);
    const anyMarkdown = children.find(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"),
    );
    if (anyMarkdown) return path.join(current, anyMarkdown.name);
    for (const child of children) {
      if (child.isDirectory()) stack.push(path.join(current, child.name));
    }
  }
  return "";
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function mineruChunkContentList(dir) {
  const direct = path.join(dir, "content_list.json");
  if (fs.existsSync(direct)) return readJsonFile(direct);
  const stack = [dir];
  while (stack.length) {
    const current = stack.shift();
    let children = [];
    try {
      children = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    const found = children.find(
      (entry) => entry.isFile() && /(?:^|_)content_list\.json$/i.test(entry.name),
    );
    if (found) return readJsonFile(path.join(current, found.name));
    for (const child of children) {
      if (child.isDirectory()) stack.push(path.join(current, child.name));
    }
  }
  return null;
}

function mineruChunkPartial(extractDir, cache = null) {
  const chunksDir = path.join(extractDir, "mineru", "chunks");
  if (!fs.existsSync(chunksDir)) {
    return { markdown: "", done: 0, donePages: 0, active: null, latest: null };
  }
  const entries = fs
    .readdirSync(chunksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .sort();
  const memo = cache instanceof Map ? cache : null;
  const parts = [];
  const texts = new Map();
  let done = 0;
  let donePages = 0;
  let active = null;
  let latestDone = null;
  for (const tag of entries) {
    const dir = path.join(chunksDir, tag);
    const range = parseMineruChunkRange(tag);
    const isDone = fs.existsSync(path.join(dir, "_done.json"));
    if (isDone) {
      done += 1;
      if (range) {
        donePages += range.end - range.start + 1;
        latestDone = { ...range, tag };
      }
    } else if (!active && range) {
      active = { ...range, tag };
    }
    if (!isDone) continue;
    let text = memo?.get(tag);
    if (text === undefined) {
      const found = mineruChunkMarkdown(dir);
      if (!found) continue;
      try {
        text = wrapMineruEquationBlocks(
          fs.readFileSync(found, "utf8"),
          mineruChunkContentList(dir),
        );
        memo?.set(tag, text);
      } catch {
        /* partial file may be mid-write */
        continue;
      }
    }
    texts.set(tag, text);
    if (text) parts.push(text);
  }
  const latest = latestDone
    ? { ...latestDone, markdown: texts.get(latestDone.tag) || "" }
    : null;
  return { markdown: parts.join("\n\n"), done, donePages, active, latest };
}

// During a page-by-page MinerU run, refresh the preview with the page that
// just finished instead of only the opening six chapters (which stabilizes
// after the first few pages and makes the preview look frozen).
function writeMineruPageLivePreview(liveDir, markdown, title, pageInfo, totalPages) {
  if (!liveDir) return false;
  const prepared = String(markdown || "")
    .replace(/\r\n/g, "\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .trim();
  const body = prepared
    ? markdownToHtml(prepared, { renderMath: renderLiveMath })
    : "<p>本页主要是图片或版式，完成后可在成书中查看。</p>";
  const pageRange =
    pageInfo && Number.isFinite(pageInfo.start)
      ? pageInfo.start === pageInfo.end
        ? `第 ${pageInfo.start}${totalPages ? `/${totalPages}` : ""} 页`
        : `第 ${pageInfo.start}-${pageInfo.end} 页`
      : "正文";
  const html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8"/><title>${escapeHtml(title || pageRange)}</title></head><body>\n${body}\n</body></html>\n`;
  writeLivePreviewFileAtomic(path.join(liveDir, "chapter-001.html"), html);
  writeLivePreviewFileAtomic(
    path.join(liveDir, "manifest.json"),
    JSON.stringify(
      {
        title: String(title || ""),
        live: true,
        updatedAt: new Date().toISOString(),
        page: pageInfo?.start || 0,
        pageEnd: pageInfo?.end || 0,
        pages: totalPages || 0,
        chapters: [{ title: pageRange, file: "chapter-001.html" }],
      },
      null,
      1,
    ),
  );
  return true;
}

async function extractEpubPreview(epubPath, previewDir, title) {
  fs.mkdirSync(previewDir, { recursive: true });
  const zip = await JSZip.loadAsync(fs.readFileSync(epubPath));
  const container = await zip.file("META-INF/container.xml").async("string");
  const opfPath = /full-path="([^"]+)"/.exec(container)?.[1];
  if (!opfPath) throw new Error("EPUB 缺少 OPF");
  const opf = await zip.file(opfPath).async("string");
  const baseDir = path.posix.dirname(opfPath).replace(/^\.$/, "");
  const manifest = new Map();
  for (const match of opf.matchAll(/<item\b[^>]*>/gi)) {
    const tag = match[0];
    const id = /\bid="([^"]+)"/i.exec(tag)?.[1];
    const href = /\bhref="([^"]+)"/i.exec(tag)?.[1];
    const media = /\bmedia-type="([^"]+)"/i.exec(tag)?.[1] || "";
    if (id && href) {
      manifest.set(id, {
        href: path.posix.normalize(path.posix.join(baseDir, href)),
        media,
      });
    }
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/gi)]
    .map((match) => manifest.get(match[1]))
    .filter((item) => item && /xhtml|html/i.test(item.media));
  const css = (
    await Promise.all(
      [...manifest.values()]
        .filter((item) => item.media === "text/css" && zip.file(item.href))
        .map((item) => zip.file(item.href).async("string")),
    )
  ).join("\n");
  const mime = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
  };
  const cache = new Map();
  async function dataUrl(from, href) {
    const target = resolveHref(from, href);
    if (cache.has(target)) return cache.get(target);
    const file = zip.file(target) || zip.file(decodeURIComponent(target));
    if (!file) return "";
    const buffer = await file.async("nodebuffer");
    const value = `data:${mime[path.posix.extname(target).toLowerCase()] || "application/octet-stream"};base64,${buffer.toString("base64")}`;
    cache.set(target, value);
    return value;
  }
  const chapters = [];
  let images = 0;
  let brokenImages = 0;
  for (const item of spine) {
    if (/nav\.x?html?$/i.test(item.href)) continue;
    let html = await zip.file(item.href).async("string");
    html = html
      .replace(/<script\b[\s\S]*?<\/script>/gi, "")
      .replace(/<link\b[^>]*rel=["'][^"']*stylesheet[^"']*["'][^>]*>/gi, "");
    for (const match of [
      ...html.matchAll(/\b(?:src|xlink:href)=["']([^"']+)["']/gi),
    ]) {
      const href = match[1];
      if (/^(?:data:|https?:|file:|#)/i.test(href)) continue;
      const url = await dataUrl(item.href, href);
      if (url) {
        images += 1;
        html = html.split(match[0]).join(match[0].replace(href, url));
      } else {
        brokenImages += 1;
      }
    }
    const chapterTitle =
      /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ||
      /<h1[^>]*>([\s\S]*?)<\/h1>/i
        .exec(html)?.[1]
        ?.replace(/<[^>]+>/g, "")
        .trim() ||
      `第 ${chapters.length + 1} 章`;
    html = html.replace(
      /<head[^>]*>/i,
      `<head><style>${css}\nhtml,body{margin:0;padding:0}body{padding:24px 32px}</style>`,
    );
    const file = `chapter-${String(chapters.length + 1).padStart(3, "0")}.html`;
    fs.writeFileSync(path.join(previewDir, file), html, "utf8");
    chapters.push({ title: chapterTitle.replace(/\s+/g, " "), file });
  }
  fs.writeFileSync(
    path.join(previewDir, "manifest.json"),
    JSON.stringify({ title, chapters }, null, 1),
    "utf8",
  );
  const warnings = chapters
    .filter((chapter) => /\\\*|\\\[|\\\]/.test(chapter.title))
    .map((chapter) => `章节标题含 Markdown 转义:${chapter.title}`);
  const links = chapters
    .map(
      (chapter) =>
        `<li><a href="${escapeHtml(chapter.file)}">${escapeHtml(chapter.title)}</a></li>`,
    )
    .join("");
  fs.writeFileSync(
    path.join(previewDir, "index.html"),
    `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
      `<style>body{font:16px/1.7 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 24px;color:#2b2a26}li{margin:8px 0}a{color:#2f6b4f}</style>` +
      `</head><body><h1>${escapeHtml(title)}</h1><ol>${links}</ol></body></html>`,
    "utf8",
  );
  return { chapters, images, brokenImages, warnings };
}

async function resolveAiForState(state) {
  if (state.aiResolved !== undefined) return state.aiResolved;
  if (!state.aiConfig || typeof state.aiConfig !== "object") {
    state.aiResolved = null;
    return null;
  }
  try {
    const modules = await loadAiModules();
    const config = normalizeAiConfigOrNull(modules, state.aiConfig);
    if (!config) {
      state.logs.push("[ai] AI 配置不完整，使用规则回退");
      state.aiResolved = null;
      return null;
    }
    state.aiResolved = { modules, config };
    return state.aiResolved;
  } catch (error) {
    state.logs.push(
      `[ai] AI 运行时不可用，使用规则回退：${scrubSecrets(
        String(error?.message || error),
        [state.aiConfig?.key],
      )}`,
    );
    state.aiResolved = null;
    return null;
  }
}

async function repairExtractionText(state, markdown, { sourceKind = "build" } = {}) {
  const ai = await resolveAiForState(state);
  if (!ai) return { markdown, summary: null };
  const key = state.aiConfig?.key;
  state.stage = "repairing";
  state.label = "AI 修复提取文本";
  notifyTask(state);
  const result = await runExtractionRepair({
    markdown,
    hints: buildExtractionHints(markdown),
    signal: state.controller?.signal,
    callModel: async ({ systemPrompt, userPrompt, signal }) => {
      const streamed = await streamAiText(ai, {
        prefix: `ebookcraft-repair-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        config: ai.config,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        // Thinking models can spend several thousand tokens on reasoning
        // before the JSON answer; 3200 caused empty answers on long prompts.
        options: { timeoutMs: 180_000, maxTokens: 12000 },
        signal,
      });
      if (!streamed?.ok) {
        return { ok: false, error: ai.modules.aiFailureText(streamed) };
      }
      return { ok: true, answer: streamed.answer };
    },
  });
  if (!result.ok) {
    const error = scrubSecrets(String(result.error || "unknown"), [key]);
    state.logs.push(`[ai] extraction repair skipped: ${error}`);
    return {
      markdown,
      summary: { ok: false, applied: 0, rejected: 0, error },
    };
  }
  if (result.stats.applied > 0 || result.stats.rejected > 0) {
    state.logs.push(
      `[ai] extraction repair (${sourceKind}): applied ${result.stats.applied}, rejected ${result.stats.rejected}, chunks ${result.stats.chunks}`,
    );
  }
  return {
    markdown: result.markdown,
    summary: {
      ok: true,
      applied: result.stats.applied,
      rejected: result.stats.rejected,
      chunks: result.stats.chunks,
      warnings: (result.warnings || []).slice(0, 10).map((warning) =>
        scrubSecrets(String(warning), [key]),
      ),
    },
  };
}

function hasStructureCandidates(content) {
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        block &&
        typeof block === "object" &&
        (block.type === "header" || block.type === "page_footnote"),
    )
  );
}

// Locate the content_list.json a Markdown draft was extracted from via its
// source-map.json (or the conventional extract folders). Returns parsed blocks
// so LLM-first structure repair can inspect dropped headers/footnote blocks.
function readContentListForMarkdown(markdownPath) {
  if (!markdownPath) return { content: [], contentListPath: "" };
  const baseDir = path.dirname(path.resolve(markdownPath));
  const candidates = [];
  for (const mapPath of [
    path.join(baseDir, "source-map.json"),
    path.join(path.dirname(baseDir), "source-map.json"),
  ]) {
    if (!fs.existsSync(mapPath)) continue;
    let map;
    try {
      map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
    } catch {
      continue;
    }
    const rawContentList = String(map?.contentListPath || "").trim();
    if (!rawContentList) continue;
    const contentListPath = path.isAbsolute(rawContentList)
      ? rawContentList
      : path.resolve(path.dirname(mapPath), rawContentList);
    if (fs.existsSync(contentListPath)) candidates.push(contentListPath);
  }
  if (!candidates.length) {
    for (const candidate of [
      path.join(baseDir, "mineru", "content_list.json"),
      path.join(baseDir, "native", "content_list.json"),
    ]) {
      if (fs.existsSync(candidate)) candidates.push(candidate);
    }
  }
  for (const contentListPath of candidates) {
    try {
      const content = JSON.parse(fs.readFileSync(contentListPath, "utf8"));
      if (Array.isArray(content)) return { content, contentListPath };
    } catch {
      // Ignore malformed candidate and try the next path.
    }
  }
  return { content: [], contentListPath: "" };
}

async function repairNoteMarkersForState(state, markdown, { sourceKind = "build" } = {}) {
  const ai = await resolveAiForState(state);
  if (!ai) return { markdown, summary: null };
  const key = state.aiConfig?.key;
  state.stage = "repairing";
  state.label = "AI 修复注释注码";
  notifyTask(state);
  const result = await runNoteMarkerRepair({
    markdown,
    signal: state.controller?.signal,
    callModel: async ({ systemPrompt, userPrompt, signal }) => {
      const streamed = await streamAiText(ai, {
        prefix: `ebookcraft-note-markers-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        config: ai.config,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        options: { timeoutMs: 180_000, maxTokens: 12000 },
        signal,
      });
      if (!streamed?.ok) {
        return { ok: false, error: ai.modules.aiFailureText(streamed) };
      }
      return { ok: true, answer: streamed.answer };
    },
  });
  if (!result.ok) {
    const error = scrubSecrets(String(result.error || "unknown"), [key]);
    state.logs.push(`[ai] note marker repair skipped: ${error}`);
    return {
      markdown,
      summary: {
        ok: false,
        applied: 0,
        inserted: 0,
        replaced: 0,
        rejected: result.stats?.rejected || 0,
        chunks: result.stats?.chunks || 0,
        error,
      },
    };
  }
  const stats = result.stats || {};
  if (stats.candidates > 0) {
    state.logs.push(
      `[ai] note marker repair (${sourceKind}): inserted ${stats.inserted || 0}, replaced ${stats.replaced || 0}, rejected ${stats.rejected || 0}, chunks ${stats.chunks || 0}`,
    );
  }
  return {
    markdown: result.markdown,
    summary:
      stats.candidates > 0 || stats.applied > 0 || stats.rejected > 0
        ? {
            ok: true,
            applied: stats.applied || 0,
            inserted: stats.inserted || 0,
            replaced: stats.replaced || 0,
            rejected: stats.rejected || 0,
            chunks: stats.chunks || 0,
            warnings: (result.warnings || []).slice(0, 10).map((warning) =>
              scrubSecrets(String(warning), [key]),
            ),
          }
        : null,
  };
}

async function repairStructureForState(
  state,
  markdown,
  content,
  { sourceKind = "mineru" } = {},
) {
  const ai = await resolveAiForState(state);
  if (!ai) return { markdown, summary: null };
  if (!Array.isArray(content) || !content.length) {
    return { markdown, summary: null };
  }
  const key = state.aiConfig?.key;
  state.stage = "repairing";
  state.label = "AI 修复提取结构";
  notifyTask(state);
  const result = await runStructureRepair({
    markdown,
    content,
    signal: state.controller?.signal,
    callModel: async ({ systemPrompt, userPrompt, signal }) => {
      const streamed = await streamAiText(ai, {
        prefix: `ebookcraft-structure-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        config: ai.config,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        options: { timeoutMs: 180_000, maxTokens: 12000 },
        signal,
      });
      if (!streamed?.ok) {
        return { ok: false, error: ai.modules.aiFailureText(streamed) };
      }
      return { ok: true, answer: streamed.answer };
    },
  });
  if (!result.ok) {
    const error = scrubSecrets(String(result.error || "unknown"), [key]);
    state.logs.push(`[ai] structure repair skipped: ${error}`);
    return {
      markdown,
      summary: {
        ok: false,
        applied: 0,
        rejected: 0,
        error,
      },
    };
  }
  const stats = result.stats || {};
  if (stats.applied > 0 || stats.rejected > 0) {
    state.logs.push(
      `[ai] structure repair (${sourceKind}): changed headings ${stats.headingsChanged || 0}, inserted headings ${stats.headingsInserted || 0}, dropped notes ${stats.notesDropped || 0}, rejected ${stats.rejected || 0}, chunks ${stats.chunks || 0}`,
    );
  }
  return {
    markdown: result.markdown,
    summary: {
      ok: true,
      applied: stats.applied || 0,
      rejected: stats.rejected || 0,
      chunks: stats.chunks || 0,
      headingsChanged: stats.headingsChanged || 0,
      headingsInserted: stats.headingsInserted || 0,
      notesDropped: stats.notesDropped || 0,
      warnings: (result.warnings || []).slice(0, 10).map((warning) =>
        scrubSecrets(String(warning), [key]),
      ),
    },
  };
}

// Recover the printed TOC context for a Markdown draft. Source maps record
// the content_list.json the draft came from, so version builds and
// extraction-triggered builds can both read the book's own TOC pages without
// running Python. The `index` block parser is the deterministic fallback; the
// LLM-first extraction step uses the same page texts.
function collectTocContextForMarkdown(markdownPath) {
  const empty = { entries: [], pages: [], selectedPages: [], source: "", totalPages: 0 };
  if (!markdownPath) return empty;
  const baseDir = path.dirname(path.resolve(markdownPath));
  const mapCandidates = [
    path.join(baseDir, "source-map.json"),
    path.join(path.dirname(baseDir), "source-map.json"),
  ];
  const contentListCandidates = [];
  let totalPages = 0;
  for (const mapPath of mapCandidates) {
    if (!fs.existsSync(mapPath)) continue;
    let map;
    try {
      map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
    } catch {
      continue;
    }
    if (!totalPages) totalPages = Number(map?.pages) || 0;
    const rawContentList = String(map?.contentListPath || "").trim();
    if (!rawContentList) continue;
    const contentListPath = path.isAbsolute(rawContentList)
      ? rawContentList
      : path.resolve(path.dirname(mapPath), rawContentList);
    if (fs.existsSync(contentListPath)) contentListCandidates.push(contentListPath);
  }
  if (!contentListCandidates.length) {
    for (const candidate of [
      path.join(baseDir, "mineru", "content_list.json"),
      path.join(baseDir, "native", "content_list.json"),
    ]) {
      if (fs.existsSync(candidate)) contentListCandidates.push(candidate);
    }
  }
  for (const contentListPath of contentListCandidates) {
    let blocks;
    try {
      blocks = JSON.parse(fs.readFileSync(contentListPath, "utf8"));
    } catch {
      continue;
    }
    if (!Array.isArray(blocks)) continue;
    const pages = tocExtraction.contentListPages(blocks);
    const selectedPages = tocExtraction.selectTocPages(pages);
    let entries = parseMineruTocBlocks(blocks);
    if (!entries.length && selectedPages.length) {
      entries = tocExtraction.entriesFromTocPages(selectedPages);
    }
    if (!totalPages) {
      totalPages = Math.max(0, ...pages.map((page) => Number(page.page) || 0));
    }
    if (entries.length || selectedPages.length) {
      return {
        entries,
        pages,
        selectedPages,
        source: contentListPath,
        totalPages,
      };
    }
  }
  return { ...empty, totalPages };
}

async function resolveTocForBuild(state, ai, context) {
  const baseline = Array.isArray(context?.entries) ? context.entries : [];
  const pages = Array.isArray(context?.selectedPages) ? context.selectedPages : [];
  if (!ai || !pages.length || !tocExtraction?.extractTocEntriesWithAI) return baseline;
  const key = state.aiConfig?.key;
  let result;
  try {
    result = await tocExtraction.extractTocEntriesWithAI({
      pages,
      fallbackEntries: baseline,
      totalPages: context.totalPages || 0,
      signal: state.controller?.signal,
      callModel: async ({ messages, signal }) => {
        const streamed = await streamAiText(ai, {
          prefix: `ebookcraft-toc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          config: ai.config,
          messages,
          options: { timeoutMs: 180_000, maxTokens: 12000 },
          signal,
        });
        if (!streamed?.ok) {
          return { ok: false, error: ai.modules.aiFailureText(streamed) };
        }
        return { ok: true, answer: streamed.answer };
      },
    });
  } catch (error) {
    state.logs.push(
      `[ai] toc extraction fallback: ${scrubSecrets(String(error?.message || error), [key])}`,
    );
    return baseline;
  }
  const summary = result.ai || {};
  state.aiToc = {
    ok: summary.ok === true,
    used: summary.used === true,
    pages: summary.pages || [],
    extracted: summary.extracted || 0,
    kept: summary.kept || 0,
    dropped: summary.dropped || 0,
    source: result.source || "",
    warnings: (summary.warnings || []).slice(0, 6).map((item) =>
      scrubSecrets(String(item), [key]),
    ),
  };
  if (state.aiToc.used) {
    state.logs.push(
      `[ai] toc extraction used: ${result.entries.length} entries from ${pages.map((page) => page.page).join(",")}`,
    );
  } else if (state.aiToc.extracted || state.aiToc.warnings.length) {
    state.logs.push(
      `[ai] toc extraction fallback: ${state.aiToc.warnings[0] || "empty answer"}`,
    );
  }
  return Array.isArray(result.entries) && result.entries.length ? result.entries : baseline;
}

// Prefer an explicit three-level heading tree (h1/h2/h3 hierarchy) over a
// shallower printed-TOC parse when the headings cover at least as many titled
// entries as the TOC. This compares only structural depth/count and stays
// language-agnostic; explicit AI-extracted TOCs are always kept.
function preferStructuredHeadingOutline(markdown, tocEntries, bookTitle = "") {
  if (!Array.isArray(tocEntries) || tocEntries.length < 3) return false;
  let chapters = [];
  try {
    chapters = splitMarkdownChapters(String(markdown || ""), { bookTitle });
  } catch {
    return false;
  }
  if (!chapters.length) return false;
  const headingLevels = new Set();
  let titled = 0;
  for (const chapter of chapters) {
    if (!String(chapter?.title || "").trim()) continue;
    titled += 1;
    headingLevels.add(Math.min(3, Math.max(1, Number(chapter.level) || 1)));
  }
  if (titled < tocEntries.length) return false;
  if (!headingLevels.has(1) || !headingLevels.has(2) || !headingLevels.has(3)) {
    return false;
  }
  const tocDepths = new Set(
    tocEntries.map((entry) => Math.min(3, Math.max(1, Number(entry?.level) || 1))),
  );
  const tocDepth = tocDepths.size ? Math.max(...tocDepths) : 0;
  return 3 > tocDepth;
}

async function runBuild(state) {
  const outputDir = path.resolve(state.outputDir);
  const workDir = path.join(outputDir, "build");
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  const tocContext = collectTocContextForMarkdown(state.markdownPath);
  // Keep workshop caches (especially translation chunks) outside the wiped
  // build directory so retries and long jobs resume from completed chunks.
  const cacheRoot = path.join(outputDir, "cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const epubOut = path.join(workDir, "book.epub");
  const previewDir = path.join(workDir, "preview");
  // Progressive preview for the running task. Cleared per build and scoped by
  // task id so a queued retry can never show a stale live-preview directory.
  const livePreviewRoot = path.join(outputDir, "live-preview");
  fs.rmSync(livePreviewRoot, { recursive: true, force: true });
  const livePreviewDir = path.join(livePreviewRoot, state.id);
  const wantsTranslation = Boolean(
    state.translation && state.translation.mode !== "none",
  );
  const writeBuildSourcePreview = () => {
    if (wantsTranslation || !state.markdownPath || !fs.existsSync(state.markdownPath)) {
      return;
    }
    try {
      writeSourceLivePreview(
        livePreviewDir,
        fs.readFileSync(state.markdownPath, "utf8"),
        state.title || "",
        { stripImages: state.kind !== "build" },
      );
    } catch (error) {
      state.logs.push(`[live-preview] ${String(error?.message || error)}`);
    }
  };
  writeBuildSourcePreview();
  const ai = await resolveAiForState(state);
  const needsTranslationAi = Boolean(
    state.translation && state.translation.mode !== "script",
  );
  if (needsTranslationAi && !ai) {
    throw new Error("翻译/对照需要可用的 AI 连接：请先在设置里填写服务地址和模型");
  }
  let sourcePath = state.markdownPath;
  let offsetSourcePath = "";
  let repairSummary = null;
  let noteMarkerSummary = null;
  let structureSummary = null;
  if (state.kind === "build") {
    const original = fs.readFileSync(state.markdownPath, "utf8");
    let working = original;
    const contentInfo = readContentListForMarkdown(state.markdownPath);
    if (ai && hasStructureCandidates(contentInfo.content)) {
      const structured = await repairStructureForState(
        state,
        working,
        contentInfo.content,
        { sourceKind: "build" },
      );
      structureSummary = structured.summary;
      working = structured.markdown;
    }
    const repaired = await repairExtractionText(state, working, { sourceKind: "build" });
    repairSummary = repaired.summary;
    working = repaired.markdown;
    const noteRepair = await repairNoteMarkersForState(state, working, { sourceKind: "build" });
    noteMarkerSummary = noteRepair.summary;
    working = noteRepair.markdown;
    if (working !== original) {
      sourcePath = path.join(workDir, "source.repaired.md");
      fs.writeFileSync(sourcePath, working, "utf8");
      offsetSourcePath = state.markdownPath;
      const previous = state.markdownPath;
      state.markdownPath = sourcePath;
      writeBuildSourcePreview();
      state.markdownPath = previous;
    }
  }
  let tocEntries = await resolveTocForBuild(state, ai, tocContext);
  if (tocEntries.length) {
    const sourceName = path.basename(String(tocContext.source || "")) || "rules";
    const aiSuffix = state.aiToc?.used ? " (AI)" : "";
    const decisionSource =
      sourcePath && fs.existsSync(sourcePath)
        ? fs.readFileSync(sourcePath, "utf8")
        : "";
    if (
      !state.aiToc?.used &&
      preferStructuredHeadingOutline(decisionSource, tocEntries, state.title || "")
    ) {
      state.logs.push(
        `[build] using structured headings (ignored ${tocEntries.length} context toc entries from ${sourceName})`,
      );
      tocEntries = [];
    } else {
      state.logs.push(
        `[build] toc entries ${tocEntries.length} from ${sourceName}${aiSuffix}`,
      );
    }
  }
  const mathPython = findEnginePython();
  const registrations = new Map();
  const workshop = {
    register: (kind, runner) => registrations.set(kind, runner),
  };
  const navRepair = ai
    ? async ({ items, chapters }) => {
        const key = state.aiConfig?.key;
        const result = await runNavigationRepair({
          items,
          chapters,
          signal: state.controller?.signal,
          callModel: async ({ systemPrompt, userPrompt, signal }) => {
            const streamed = await streamAiText(ai, {
              prefix: `ebookcraft-nav-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
              config: ai.config,
              messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userPrompt },
              ],
              options: { timeoutMs: 180_000, maxTokens: 12000 },
              signal,
            });
            if (!streamed?.ok) {
              return { ok: false, error: ai.modules.aiFailureText(streamed) };
            }
            return { ok: true, answer: streamed.answer };
          },
        });
        state.aiNavRepair = {
          ok: result.ok,
          changed: result.changed,
          error: result.error
            ? scrubSecrets(String(result.error), [key])
            : "",
          warnings: (result.warnings || []).slice(0, 10).map((item) =>
            scrubSecrets(String(item), [key]),
          ),
          stats: result.stats,
        };
        if (!result.ok) {
          state.logs.push(
            `[ai] navigation repair skipped: ${scrubSecrets(String(result.error || "unknown"), [key])}`,
          );
          return items;
        }
        if (result.changed) {
          state.logs.push(
            `[ai] navigation repair applied: ${result.stats.original} -> ${result.stats.repaired} entries, hints ${result.stats.hints}`,
          );
        }
        return result.items;
      }
    : null;
  const coverRenderer = coverSvg
    ? {
        render: async (options = {}) => {
          try {
            return {
              ok: true,
              data: Buffer.from(coverSvg(options), "utf8"),
              mediaType: "image/svg+xml",
            };
          } catch (error) {
            return { ok: false, error: String(error?.message || error) };
          }
        },
      }
    : null;
  registerEpubRunners(workshop, {
    vaultRoot: path.join(workDir, "vault"),
    cacheRoot,
    coverRenderer,
    docvortex,
    textLayer,
    engine: engineClient,
    aiRuntime: ai?.modules.aiRuntime || null,
    navRepair,
    livePreviewDir,
    log: (line) => {
      state.logs.push(
        scrubSecrets(String(line), [state.password, state.aiConfig?.key]),
      );
      if (state.logs.length > 200) state.logs.shift();
    },
  });
  const runner = registrations.get("book-build");
  if (!runner) throw new Error("书坊没有注册 book-build runner");

  state.stage = "building";
  state.label = "构建 EPUB";
  const buildProgressBase = state.kind === "build" ? 5 : 78;
  const buildProgressSpan = state.kind === "build" ? 87 : 16;
  if (!Number.isFinite(state.progress) || state.progress < buildProgressBase) {
    state.progress = buildProgressBase;
  }
  notifyTask(state);
  const translationPayload = state.translation
    ? {
        ...state.translation,
        ...(needsTranslationAi
          ? { config: ai.config, maxChars: EBOOKCRAFT_TRANSLATION_MAX_CHARS }
          : {}),
        bookTitle: state.title,
      }
    : null;
  const book = state.book || defaultBook();
  const result = await runner({
    payload: {
      source: sourcePath,
      ...(offsetSourcePath ? { offsetSourcePath } : {}),
      out: epubOut,
      title: state.title,
      author: state.author || "",
      language: state.language || "zh-Hans",
      identifier: book.identifier,
      // The bundled engine Python carries latex2mathml; the PATH `python`
      // often does not, which would leave raw LaTeX in the EPUB.
      settings: {
        ...docExtractSettings(),
        ...(mathPython ? { ocrPython: mathPython } : {}),
        ...(state.mineruSource ? { mineruSource: state.mineruSource } : {}),
      },
      styles: book.styles,
      tocTitle: book.tocTitle,
      tocDepth: book.tocDepth,
      dropPrintedToc: book.dropPrintedToc,
      ...(tocEntries.length ? { tocEntries } : {}),
      cover: book.cover,
      ...(ai ? { aiConfig: ai.config } : {}),
      ...(translationPayload ? { translation: translationPayload } : {}),
    },
    report: (progress) => {
      const next = String(progress?.label || "构建 EPUB");
      let changed = false;
      if (state.label !== next) {
        state.label = next;
        changed = true;
      }
      const done = Number(progress?.done);
      const total = Number(progress?.total);
      if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
        const ratio = Math.min(1, Math.max(0, done / total));
        const nextProgress = Math.round((buildProgressBase + ratio * buildProgressSpan) * 10) / 10;
        if (state.progress !== nextProgress) {
          state.progress = nextProgress;
          changed = true;
        }
      }
      if (changed) notifyTask(state);
    },
    signal: state.controller.signal,
  });
  if (state.controller.signal.aborted) throw new Error("已取消");
  if (!fs.existsSync(epubOut)) throw new Error("书坊没有生成 EPUB");

  state.stage = "previewing";
  state.label = "生成预览";
  state.progress = Math.max(Number(state.progress) || 0, 96);
  notifyTask(state);
  const preview = await extractEpubPreview(epubOut, previewDir, state.title);
  state.result = {
    epub: epubOut,
    previewDir,
    previewIndex: path.join(previewDir, "index.html"),
    chapters: preview.chapters.length,
    images: preview.images,
    brokenImages: preview.brokenImages,
    warnings: preview.warnings,
    buildDetail: result?.detail || "",
    ...(result?.result?.translation ? { translation: result.result.translation } : {}),
    ...(result?.result?.script ? { script: result.result.script } : {}),
    ...(result?.result?.toc ? { toc: result.result.toc } : {}),
    ...(structureSummary ? { aiStructureRepair: structureSummary } : {}),
    ...(repairSummary ? { aiRepair: repairSummary } : {}),
    ...(noteMarkerSummary ? { aiNoteMarkers: noteMarkerSummary } : {}),
    ...(state.aiToc ? { aiToc: state.aiToc } : {}),
    ...(state.aiNavRepair ? { aiNavRepair: state.aiNavRepair } : {}),
  };
}

async function finishNativeExtract(state, extractDir, native) {
  const nativeDir = path.join(extractDir, "native");
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(nativeDir, { recursive: true });
  const markdownPath = path.join(nativeDir, "native.md");
  const contentListPath = path.join(nativeDir, "content_list.json");
  const repaired = await repairExtractionText(state, native.markdown, { sourceKind: "native" });
  native.markdown = normalizeExtractedMarkdown(repaired.markdown);
  fs.writeFileSync(markdownPath, native.markdown, "utf8");
  fs.writeFileSync(contentListPath, JSON.stringify(native.content, null, 1), "utf8");
  for (const image of native.images || []) {
    const target = path.join(nativeDir, image.relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, image.data);
  }
  const sourceMap = buildSourceMap({
    markdown: native.markdown,
    content: native.content,
    pdfPath: state.source,
    contentListPath,
    markdownPath,
  });
  const sourceMapPath = path.join(extractDir, "source-map.json");
  fs.writeFileSync(sourceMapPath, JSON.stringify(sourceMap, null, 1), "utf8");
  state.logs.push(
    `[extract:native] ${native.stats.pageCount} pages, ${native.stats.blocks} blocks, ${native.stats.textChars} chars, ${native.stats.headings} headings, ${native.stats.images} images`,
  );
  state.markdownPath = markdownPath;
  await runBuild(state);
  state.result = {
    ...state.result,
    markdownPath,
    contentListPath,
    sourceMapPath,
    pdfPath: state.source,
    pages: sourceMap.pages,
    stats: sourceMap.stats,
    extractor: "native",
    nativeStats: native.stats,
    ...(repaired.summary ? { aiRepair: repaired.summary } : {}),
  };
}

async function finishBookExtract(
  state,
  extractDir,
  { markdown, markdownPath = "", images = [], stats = {}, extractor = "native", warnings = [] } = {},
) {
  const repaired = await repairExtractionText(state, markdown, {
    sourceKind: extractor,
  });
  const processedMarkdown = normalizeExtractedMarkdown(repaired.markdown);
  let targetPath = markdownPath;
  if (targetPath) {
    if (processedMarkdown !== markdown) {
      fs.writeFileSync(targetPath, processedMarkdown, "utf8");
    }
  } else {
    const nativeDir = path.join(extractDir, "native");
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(nativeDir, "images"), { recursive: true });
    targetPath = path.join(nativeDir, "native.md");
    fs.writeFileSync(targetPath, processedMarkdown, "utf8");
    for (const image of images || []) {
      const target = path.join(nativeDir, image.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, image.data);
    }
  }
  state.logs.push(
    `[extract:${extractor}] ${stats.chapters || 0} chapters, ${stats.images || 0} images, ${processedMarkdown.length} chars`,
  );
  for (const warning of warnings || []) state.logs.push(`[extract:${extractor}] ${warning}`);
  state.markdownPath = targetPath;
  await runBuild(state);
  const buildWarnings = Array.isArray(state.result?.warnings) ? state.result.warnings : [];
  state.result = {
    ...state.result,
    markdownPath: targetPath,
    stats: { mapped: 0, unmatched: 0 },
    extractor,
    nativeStats: stats,
    warnings: [...buildWarnings, ...(warnings || [])].slice(0, 20),
    ...(repaired.summary ? { aiRepair: repaired.summary } : {}),
  };
}

async function runBookExtract(state, extractDir, kind) {
  const initialLabel =
    kind === "epub"
      ? "解析 EPUB"
      : kind === "docx"
        ? "解析 DOCX"
        : kind === "image"
          ? "导入图片"
          : "提取文档内容";
  state.stage = "extracting";
  state.label = initialLabel;
  notifyTask(state);
  const progress = (report) => {
    if (report?.label) {
      const next = String(report.label);
      if (state.label !== next) {
        state.label = next;
        notifyTask(state);
      }
    }
  };
  if (kind === "image") {
    const extracted = await extractNativeBook({
      source: state.source,
      kind,
      title: state.title,
      JSZip,
      signal: state.controller?.signal,
      log: (line) => state.logs.push(String(line)),
    });
    await finishBookExtract(state, extractDir, {
      ...extracted,
      extractor: "image",
    });
    return;
  }
  if (kind === "epub" || kind === "docx") {
    try {
      const extracted = await extractNativeBook({
        source: state.source,
        kind,
        title: state.title,
        JSZip,
        signal: state.controller?.signal,
        log: (line) => state.logs.push(String(line)),
      });
      await finishBookExtract(state, extractDir, {
        ...extracted,
        extractor: kind,
      });
      return;
    } catch (error) {
      if (state.controller?.signal.aborted) throw new Error("已取消");
      state.logs.push(
        `[extract:${kind}] native extraction failed: ${String(error?.message || error)}; trying DocVortex`,
      );
    }
  }
  // Other Office/HTML/OFD formats (and EPUB/DOCX fallback) go through UV
  // Reader's DocVortex extraction, which prefers the configured engine.
  fs.rmSync(extractDir, { recursive: true, force: true });
  const workDir = path.join(extractDir, "docvortex");
  fs.mkdirSync(workDir, { recursive: true });
  const extracted = await uvExtractMarkdown(state.source, {
    kind: extractionKind(state.source) || "document",
    settings: docExtractSettings(),
    docvortex,
    workDir,
    signal: state.controller?.signal,
    log: (line) => state.logs.push(String(line)),
    textLayer,
    refresh: true,
    engine: engineClient,
    report: progress,
  });
  if (state.controller?.signal.aborted) throw new Error("已取消");
  if (!extracted.ok) {
    throw new Error(
      kind === "document"
        ? `当前格式需要 DocVortex 或书坊引擎：${extracted.error || "内容提取失败"}`
        : String(extracted.error || "内容提取失败"),
    );
  }
  const markdownPath =
    extracted.path && fs.existsSync(extracted.path)
      ? extracted.path
      : path.join(workDir, "content.md");
  await finishBookExtract(state, extractDir, {
    markdown: extracted.markdown || fs.readFileSync(markdownPath, "utf8"),
    markdownPath,
    images: [],
    stats: {
      chapters: (String(extracted.markdown || "").match(/^#{1,6}\s/gm) || []).length,
      images: 0,
      chars: String(extracted.markdown || "").length,
    },
    extractor: "docvortex",
  });
}

async function runExtract(state) {
  const extractDir = path.join(path.resolve(state.outputDir), "extract");
  const sourceKind = state.sourceKind || bookSourceKind(state.source);
  if (sourceKind && sourceKind !== "pdf") {
    await runBookExtract(state, extractDir, sourceKind);
    return;
  }
  const mode = state.extractMode || "auto";
  let fallbackReason = "";
  // Choosing a concrete OCR tier is an explicit request for OCR layout/images
  // (MinerU). It must not silently fall through to the native text-layer path,
  // which cannot crop page figures reliably.
  const explicitOcrTier = ["flash", "basic", "standard", "advanced"].includes(
    String(state.ocrTier || "").trim().toLowerCase(),
  );
  const useMineruOcr = mode === "mineru" || (mode === "auto" && explicitOcrTier);
  if (mode === "auto" && explicitOcrTier) {
    state.logs.push(
      `[extract] OCR 档位 ${state.ocrTier}：跳过原生文本层，使用 MinerU OCR 进行版面分析与页面图片裁切`,
    );
  }

  if (!useMineruOcr) {
    try {
      state.stage = "extracting";
      state.label = "解析 PDF 文本层";
      notifyTask(state);
      const extractLiveDir = path.join(
        path.resolve(state.outputDir),
        "live-preview",
        state.id,
      );
      const native = await extractNativePdf({
        pdfPath: state.source,
        password: state.password || "",
        uvRoot,
        pages: state.pages || "",
        signal: state.controller?.signal,
        onProgress: ({ index, total }) => {
          const label = `解析 PDF 文本层 ${index}/${total}`;
          const ratio = total > 0 ? Math.min(1, index / total) : 0;
          state.progress = Math.round((8 + ratio * 62) * 10) / 10;
          if (state.label !== label) {
            state.label = label;
            notifyTask(state);
          }
        },
        onPartial: ({ markdown, pages: donePages, total }) => {
          if (state.translation) return;
          try {
            writeSourceLivePreview(extractLiveDir, markdown, state.title || "", {
              stripImages: true,
              maxChars: 60_000,
              page: donePages,
              pages: total,
            });
          } catch (error) {
            state.logs.push(`[live-preview] ${String(error?.message || error)}`);
          }
        },
      });
      if (state.cancelRequested || state.controller?.signal.aborted) {
        throw new NativeExtractError("已取消", { code: "canceled" });
      }
      if (native.sufficient) {
        await finishNativeExtract(state, extractDir, native);
        return;
      }
      fallbackReason = `文本层内容不足或不可靠（${native.stats.pagesWithText}/${native.stats.selectedPages} 页，${native.stats.textChars} 字，平均 ${native.stats.avgCharsPerBlock} 字/块），可能是扫描件或缺字文本层`;
      if (mode === "native") {
        throw new NativeExtractError(`PDF 未检测到可用文本层：${fallbackReason}`, {
          code: "insufficient",
          fallback: true,
        });
      }
      state.logs.push(`[extract:native] ${fallbackReason}; falling back to MinerU`);
    } catch (error) {
      if (error?.code === "canceled") throw error;
      if (mode === "native" || !(error instanceof NativeExtractError) || !error.fallback) {
        throw error;
      }
      fallbackReason = error.message || String(error);
      state.logs.push(`[extract:native] ${fallbackReason}; falling back to MinerU`);
    }
  }

  try {
    await runExtractMineru(state);
  } catch (error) {
    if (fallbackReason) {
      throw new Error(
        `PDF 无法使用原生文本层解析（${fallbackReason}），回退 MinerU 也失败：${error?.message || error}`,
      );
    }
    throw error;
  }
}

const MINERU_TIER_LABELS = {
  flash: "极速档",
  basic: "快速档",
  standard: "标准档",
  advanced: "高精度档",
};
const MINERU_FALLBACK_TIERS = ["standard", "flash"];
const MAX_SKIPPED_MINERU_CHUNKS = 20;

function mineruTierLabel(tier) {
  const key = String(tier || "").toLowerCase();
  return MINERU_TIER_LABELS[key] ? `${MINERU_TIER_LABELS[key]}（${key}）` : key;
}

function mineruFallbackTiers(tier) {
  const current = String(tier || "").toLowerCase();
  return MINERU_FALLBACK_TIERS.filter((candidate) => candidate !== current);
}

function mineruShortError(error) {
  return String(error || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function requestedPageNumbers(spec, totalPages) {
  const total = Math.max(0, Number(totalPages) || 0);
  const wanted = new Set();
  const text = String(spec || "").trim();
  if (text) {
    const normalized = text.replace(/\s*[-–—~]\s*/g, "-");
    for (const raw of normalized.split(/[,，、\s]+/)) {
      if (!raw) continue;
      const range = /^(\d+)(?:-(\d+))?$/.exec(raw);
      if (!range) continue;
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : start;
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const low = Math.max(1, Math.min(start, end));
      const high = total ? Math.min(total, Math.max(start, end)) : Math.max(start, end);
      for (let page = low; page <= high; page += 1) wanted.add(page);
    }
  }
  if (!wanted.size && total > 0) {
    for (let page = 1; page <= total; page += 1) wanted.add(page);
  }
  return wanted;
}

function mineruPagesSpec(pages) {
  const sorted = [...new Set(pages)].sort((left, right) => left - right);
  const parts = [];
  for (let index = 0; index < sorted.length; ) {
    let end = index;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end += 1;
    parts.push(
      index === end ? String(sorted[index]) : `${sorted[index]}-${sorted[end]}`,
    );
    index = end + 1;
  }
  return parts.join(",");
}

function mineruChunkPages(chunk, wantedPages, totalPages) {
  const pages = [];
  for (let page = chunk.start; page <= chunk.end; page += 1) {
    if (totalPages > 0 && page > totalPages) break;
    if (!wantedPages?.size || wantedPages.has(page)) pages.push(page);
  }
  return pages;
}

function mineruChunkMarkerPath(cacheDir, tag) {
  return path.join(cacheDir, "mineru", "chunks", tag, "_done.json");
}

function mineruChunkMarkerDone(cacheDir, tag, expectedPages, explicitPages) {
  const marker = mineruChunkMarkerPath(cacheDir, tag);
  if (!fs.existsSync(marker)) return false;
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(marker, "utf8"));
  } catch {
    return false;
  }
  if (!meta || typeof meta !== "object") return false;
  if (Array.isArray(meta.page_list)) {
    if (!expectedPages?.length) return false;
    if (meta.page_list.length !== expectedPages.length) return false;
    return expectedPages.every((page, index) => Number(meta.page_list[index]) === page);
  }
  // pdf_tool treats a marker without page_list as reusable only for a full
  // document run; partial page requests require an exact page_list match.
  return !explicitPages;
}

function nextPendingMineruChunk(
  cacheDir,
  { wantedPages = null, totalPages = 0, pageBatch = 1, explicitPages = false } = {},
) {
  const chunksRoot = path.join(cacheDir, "mineru", "chunks");
  if (totalPages > 0) {
    const size = Math.max(1, Math.floor(Number(pageBatch) || 1));
    for (let start = 1; start <= totalPages; start += size) {
      const end = Math.min(totalPages, start + size - 1);
      const tag = `${String(start).padStart(4, "0")}-${String(end).padStart(4, "0")}`;
      const pages = mineruChunkPages({ start, end }, wantedPages, totalPages);
      if (!pages.length) continue;
      const dir = path.join(chunksRoot, tag);
      if (!fs.existsSync(dir)) continue;
      if (mineruChunkMarkerDone(cacheDir, tag, pages, explicitPages)) continue;
      return { start, end, tag, pages };
    }
    return null;
  }
  let entries = [];
  try {
    entries = fs
      .readdirSync(chunksRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return null;
  }
  for (const tag of entries) {
    const range = parseMineruChunkRange(tag);
    if (!range) continue;
    const pages = mineruChunkPages(range, wantedPages, 0);
    if (!pages.length) continue;
    if (mineruChunkMarkerDone(cacheDir, tag, pages, explicitPages)) continue;
    return { ...range, tag, pages };
  }
  return null;
}

function removeIncompleteMineruChunk(cacheDir, chunk) {
  if (fs.existsSync(mineruChunkMarkerPath(cacheDir, chunk.tag))) return;
  fs.rmSync(path.join(cacheDir, "mineru", "chunks", chunk.tag), {
    recursive: true,
    force: true,
  });
}

function markSkippedMineruChunk(cacheDir, chunk) {
  const cdir = path.join(cacheDir, "mineru", "chunks", chunk.tag);
  fs.rmSync(cdir, { recursive: true, force: true });
  fs.mkdirSync(cdir, { recursive: true });
  const contentList = path.join(cdir, "content_list.json");
  fs.writeFileSync(contentList, "[]", "utf8");
  const pageList = Array.isArray(chunk.pages) && chunk.pages.length
    ? chunk.pages
    : Array.from(
        { length: chunk.end - chunk.start + 1 },
        (_value, index) => chunk.start + index,
      );
  fs.writeFileSync(
    path.join(cdir, "_done.json"),
    JSON.stringify(
      {
        content_list: contentList,
        origin: null,
        start: chunk.start,
        end: chunk.end,
        page_list: pageList,
      },
      null,
      1,
    ),
    "utf8",
  );
}

async function runExtractMineru(state) {
  const outputDir = path.resolve(state.outputDir);
  const extractDir = path.join(outputDir, "extract");
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  // Drop the sparse native-text preview written before the MinerU fallback;
  // otherwise the workspace keeps showing an almost empty preview until chunk 1 ends.
  const liveDir = path.join(outputDir, "live-preview", state.id);
  fs.rmSync(liveDir, { recursive: true, force: true });

  state.stage = "preprocessing";
  state.label = "检查 PDF（加密/旋转）";
  state.progress = 4;
  notifyTask(state);
  const normalized = preprocessPdf(state, state.source, extractDir);

  const useOcrCache = state.useOcrCache !== false;
  const requestedTier = mineruTier(state.model, state.ocrTier);
  const refresh = !useOcrCache || process.env.EBOOKCRAFT_REFRESH_OCR === "1";
  const pageBatch = mineruPageBatch();
  const started = Date.now();
  const deadline = started + EXTRACT_TIMEOUT_MS + EXTRACT_TIMEOUT_GRACE_MS;
  const explicitPages = Boolean(String(state.pages || "").trim());
  const fullDocument = !explicitPages;
  const documentPages = Number.isFinite(Number(normalized.pages))
    ? Number(normalized.pages)
    : 0;
  const totalPages = fullDocument ? documentPages : 0;
  const wantedPages = requestedPageNumbers(state.pages, documentPages);
  const cacheDirForTier = (targetTier) => {
    if (useOcrCache) return ocrCacheDirFor(state, targetTier);
    if (requestedTier === "auto") return path.join(outputDir, "ocr-cache", targetTier);
    return path.join(outputDir, "ocr-cache");
  };
  let tier = requestedTier === "auto" ? "basic" : requestedTier;
  let cacheDir = requestedTier === "auto" ? "" : cacheDirForTier(tier);
  if (cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
    state.logs.push(
      useOcrCache
        ? `[extract] MinerU OCR 缓存：${cacheDir}`
        : "[extract] 未使用 OCR 缓存：本次重新识别",
    );
  }
  state.stage = "extracting";
  state.label = "MinerU 识别中";
  state.progress = 8;
  notifyTask(state);
  const chunkMarkdownCache = new Map();
  let partial = { markdown: "", done: 0, donePages: 0, active: null, latest: null };
  let lastLivePreviewKey = "";
  let lastPartialTick = 0;
  const mineruSkipped = [];

  const submitEngineJob = async ({ pages, jobTier, forceRefresh, outDir = cacheDir }) => {
    const jobModel =
      requestedTier === "auto" ? mineruTierModel(jobTier) : state.model || "vlm";
    const submitted = await engineRequest("/v1/jobs", {
      method: "POST",
      body: JSON.stringify({
        kind: "extract",
        args: {
          source: normalized.path,
          outDir,
          mode: "mineru",
          formats: "json,md,html",
          model: jobModel,
          ...(state.mineruSource ? { mineruSource: state.mineruSource } : {}),
          pages,
          mineruMaxPages: pageBatch,
          mineruTier: jobTier,
          refresh: forceRefresh,
          timeoutMs: EXTRACT_TIMEOUT_MS,
        },
      }),
    });
    state.engineJobId = submitted.jobId || "";
    return state.engineJobId;
  };

  const cancelEngineJob = async (jobId) => {
    if (!jobId) return;
    await engineRequest(`/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: "DELETE",
    }).catch(() => {});
  };

  const refreshPartialPreview = () => {
    if (!cacheDir) return;
    const tick = Date.now();
    if (lastPartialTick && tick - lastPartialTick < 500) return;
    lastPartialTick = tick;
    partial = mineruChunkPartial(cacheDir, chunkMarkdownCache);
    if (!state.translation && partial.latest) {
      const key = `${partial.latest.tag}:${partial.latest.markdown}`;
      if (key !== lastLivePreviewKey) {
        lastLivePreviewKey = key;
        try {
          writeMineruPageLivePreview(
            liveDir,
            partial.latest.markdown,
            state.title || "",
            partial.latest,
            totalPages,
          );
        } catch (error) {
          state.logs.push(`[live-preview] ${String(error?.message || error)}`);
        }
      }
    }
  };

  const computeProgress = (rescueLabel = "") => {
    const donePages = Math.min(partial.donePages, totalPages);
    let label = rescueLabel ? `MinerU · ${rescueLabel}` : "MinerU";
    if (totalPages > 0) {
      if (partial.active) {
        if (partial.active.start === partial.active.end) {
          label += ` · 第 ${partial.active.start}/${totalPages} 页`;
        } else {
          label += ` · 第 ${partial.active.start}-${Math.min(partial.active.end, totalPages)} 页`;
          if (partial.donePages > 0) {
            label += ` · 已完成 ${donePages}/${totalPages} 页`;
          }
        }
      } else if (partial.donePages > 0) {
        label += ` · 已完成 ${donePages}/${totalPages} 页`;
      }
    } else {
      if (partial.active) {
        label += ` · 第 ${partial.active.start}-${partial.active.end} 页`;
      }
      if (partial.done > 0) {
        label += ` · 已完成 ${partial.done} 块`;
      }
    }
    let progress = 8;
    if (totalPages > 0) {
      progress = 8 + Math.min(1, partial.donePages / totalPages) * 62;
    } else if (partial.done > 0) {
      progress = Math.min(70, 12 + partial.done * 18);
    }
    progress = Math.round(progress * 10) / 10;
    return { label, progress };
  };

  const applyProgress = (rescueLabel = "") => {
    const { label, progress } = computeProgress(rescueLabel);
    let changed = false;
    if (state.label !== label) {
      state.label = label;
      changed = true;
    }
    if (state.progress !== progress) {
      state.progress = progress;
      changed = true;
    }
    if (changed) notifyTask(state);
  };

  const pollEngineJob = async (jobId, { rescueLabel = "" } = {}) => {
    for (;;) {
      if (state.cancelRequested) {
        await cancelEngineJob(jobId);
        throw new Error("已取消");
      }
      if (Date.now() > deadline) {
        await cancelEngineJob(jobId);
        throw new Error("MinerU 识别超时（4 小时）");
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      const status = await engineRequest(
        `/v1/jobs/${encodeURIComponent(jobId)}`,
      );
      refreshPartialPreview();
      applyProgress(rescueLabel);
      if (status.status === "done") return status;
      if (status.status === "cancelled") throw new Error("已取消");
      if (status.status === "error" || status.status === "failed") return status;
    }
  };

  if (requestedTier === "auto") {
    const sampleLimit = autoOcrSamplePageLimit();
    const sampleRequested = explicitPages
      ? [...wantedPages].sort((left, right) => left - right)
      : null;
    const samplePages = selectOcrSamplePages({
      totalPages: documentPages,
      requestedPages: sampleRequested,
      maxPages: sampleLimit,
    });
    if (!samplePages.length) {
      tier = "basic";
      cacheDir = cacheDirForTier(tier);
      fs.mkdirSync(cacheDir, { recursive: true });
      state.autoOcr = {
        requested: "auto",
        selected: tier,
        samplePages: [],
        trials: [],
        reason: "无法确定可采样页数，使用快速档",
      };
      state.logs.push("[extract] OCR 自动档位：无法确定可采样页数，使用快速档（basic）");
      state.logs.push(
        useOcrCache
          ? `[extract] MinerU OCR 缓存：${cacheDir}`
          : "[extract] 未使用 OCR 缓存：本次重新识别",
      );
    } else {
      state.logs.push(
        `[extract] OCR 自动档位：采样第 ${samplePages.join("、")} 页，依次尝试 ${OCR_TIER_SEQUENCE.join(" → ")}`,
      );
      const sampleDirForTier = (candidate) =>
        pageBatch === 1
          ? cacheDirForTier(candidate)
          : path.join(outputDir, "ocr-cache-auto-sample", candidate);
      const trials = [];
      let selected = "";
      let selectedReason = "";
      let lastError = "";
      for (const candidate of OCR_TIER_SEQUENCE) {
        if (state.cancelRequested) throw new Error("已取消");
        if (Date.now() > deadline) throw new Error("MinerU 识别超时（4 小时）");
        const sampleDir = sampleDirForTier(candidate);
        fs.mkdirSync(sampleDir, { recursive: true });
        cacheDir = sampleDir;
        const sampleStarted = Date.now();
        let status = null;
        let sampleError = "";
        try {
          await submitEngineJob({
            pages: mineruPagesSpec(samplePages),
            jobTier: candidate,
            forceRefresh: refresh,
            outDir: sampleDir,
          });
          status = await pollEngineJob(state.engineJobId, {
            rescueLabel: `自动采样 · ${mineruTierLabel(candidate)}`,
          });
          if (status.status !== "done") {
            sampleError = mineruShortError(status.error || "采样任务失败");
          }
        } catch (error) {
          if (state.cancelRequested) throw error;
          sampleError = mineruShortError(error?.message || error);
        }
        const durationMs = Date.now() - sampleStarted;
        let quality = null;
        if (status?.status === "done") {
          const sampleContent =
            readJsonFile(path.join(sampleDir, "mineru", "content_list.json")) || [];
          quality = evaluateOcrQuality({
            content: Array.isArray(sampleContent) ? sampleContent : [],
            pages: samplePages,
          });
        }
        const trial = {
          tier: candidate,
          ok: status?.status === "done",
          score: quality ? quality.score : null,
          grade: quality ? quality.grade : "",
          reasons: quality ? quality.reasons.slice(0, 5) : [],
          durationMs,
          error: sampleError,
          quality,
        };
        trials.push(trial);
        if (!trial.ok) {
          lastError = sampleError || "采样失败";
          state.logs.push(
            `[extract] OCR 自动采样 ${mineruTierLabel(candidate)} 失败：${sampleError}`,
          );
          continue;
        }
        const qualityLabel =
          quality.grade === "good" ? "良好" : quality.grade === "fair" ? "一般" : "较差";
        const reasonText = quality.reasons.length
          ? ` · ${quality.reasons.slice(0, 3).join("；")}`
          : "";
        state.logs.push(
          `[extract] OCR 自动采样 ${mineruTierLabel(candidate)}：质量分 ${quality.score.toFixed(1)}（${qualityLabel}）${reasonText} · ${(durationMs / 1000).toFixed(1)}s`,
        );
        const decision = autoTierAcceptance(candidate, quality);
        if (decision.accepted) {
          selected = candidate;
          selectedReason = `质量分 ${quality.score.toFixed(1)} 达到阈值`;
          break;
        }
        state.logs.push(
          `[extract] OCR 自动档位：${mineruTierLabel(candidate)}未达阈值（${decision.reasons.join("；")}）`,
        );
      }
      if (!selected) {
        const best = pickBestAutoTrial(trials);
        if (best) {
          selected = best.tier;
          selectedReason = `所有档位未达阈值，选择采样质量最高的档位（${best.quality.score.toFixed(1)} 分）`;
        } else {
          throw new Error(lastError || "OCR 自动档位采样失败");
        }
      }
      tier = selected;
      cacheDir = cacheDirForTier(tier);
      fs.mkdirSync(cacheDir, { recursive: true });
      const summaryTrials = trials.map(({ quality, ...trial }) => ({
        ...trial,
        metrics: quality
          ? {
              proseScore: quality.metrics.proseScore,
              noiseScore: quality.metrics.noiseScore,
              structureScore: quality.metrics.structureScore,
              coverageScore: quality.metrics.coverageScore,
              equations: quality.metrics.equations,
              tables: quality.metrics.tables,
              garbageChars: quality.metrics.garbageChars,
            }
          : null,
      }));
      state.autoOcr = {
        requested: "auto",
        selected: tier,
        samplePages,
        trials: summaryTrials,
        reason: selectedReason,
      };
      const chosenTrial = trials.find((trial) => trial.tier === tier);
      state.logs.push(
        `[extract] OCR 自动档位：选择${mineruTierLabel(tier)}（采样质量 ${
          chosenTrial?.quality ? chosenTrial.quality.score.toFixed(1) : "未知"
        } 分，${selectedReason}）`,
      );
      state.logs.push(
        useOcrCache
          ? `[extract] MinerU OCR 缓存：${cacheDir}`
          : "[extract] 未使用 OCR 缓存：本次重新识别",
      );
      partial = { markdown: "", done: 0, donePages: 0, active: null, latest: null };
      chunkMarkdownCache.clear();
      state.label = "MinerU 识别中";
      state.progress = 8;
      notifyTask(state);
    }
  }

  await submitEngineJob({
    pages: state.pages || "",
    jobTier: tier,
    forceRefresh: refresh,
  });
  let finalStatus = await pollEngineJob(state.engineJobId);
  const recoveredChunks = new Set();
  const skippedChunks = new Set();
  while (finalStatus.status !== "done") {
    const failure = String(finalStatus.error || "PDF 识别失败");
    const pendingChunk = nextPendingMineruChunk(cacheDir, {
      wantedPages,
      totalPages: documentPages,
      pageBatch,
      explicitPages,
    });
    if (!pendingChunk) throw new Error(failure);
    if (recoveredChunks.has(pendingChunk.tag) || skippedChunks.has(pendingChunk.tag)) {
      throw new Error(`${failure}（未完成的页块仍无法恢复）`);
    }
    const pageLabel =
      pendingChunk.start === pendingChunk.end
        ? `第 ${pendingChunk.start} 页`
        : `第 ${pendingChunk.start}-${pendingChunk.end} 页`;
    let rescued = false;
    let lastError = failure;
    for (const fallbackTier of mineruFallbackTiers(tier)) {
      if (state.cancelRequested) throw new Error("已取消");
      if (Date.now() > deadline) throw new Error("MinerU 识别超时（4 小时）");
      state.logs.push(
        `[extract] ${pageLabel}使用${mineruTierLabel(tier)}识别失败：${mineruShortError(lastError)}；改用${mineruTierLabel(fallbackTier)}重试`,
      );
      removeIncompleteMineruChunk(cacheDir, pendingChunk);
      const fallbackJobId = await submitEngineJob({
        pages: mineruPagesSpec(pendingChunk.pages),
        jobTier: fallbackTier,
        forceRefresh: false,
      });
      const fallbackStatus = await pollEngineJob(fallbackJobId, {
        rescueLabel: `${pageLabel}改用${mineruTierLabel(fallbackTier)}重试`,
      });
      if (fallbackStatus.status === "done") {
        if (
          mineruChunkMarkerDone(
            cacheDir,
            pendingChunk.tag,
            pendingChunk.pages,
            true,
          )
        ) {
          rescued = true;
          state.logs.push(
            `[extract] ${pageLabel}已用${mineruTierLabel(fallbackTier)}补齐`,
          );
          break;
        }
        lastError = `${mineruTierLabel(fallbackTier)}未生成完成标记`;
        continue;
      }
      lastError = String(fallbackStatus.error || failure);
    }
    if (rescued) {
      recoveredChunks.add(pendingChunk.tag);
    } else {
      if (mineruSkipped.length >= MAX_SKIPPED_MINERU_CHUNKS) {
        throw new Error(
          `${failure}（已跳过 ${mineruSkipped.length} 个页块，停止自动恢复）`,
        );
      }
      const warning = `MinerU ${pageLabel}所有档位均识别失败，已跳过：${mineruShortError(lastError)}`;
      state.logs.push(`[extract] ${warning}`);
      removeIncompleteMineruChunk(cacheDir, pendingChunk);
      markSkippedMineruChunk(cacheDir, pendingChunk);
      mineruSkipped.push(warning);
      skippedChunks.add(pendingChunk.tag);
    }
    // Resume the main job with the original tier/cache so completed chunks
    // (including rescued ones) are skipped and the remaining pages continue.
    await submitEngineJob({
      pages: state.pages || "",
      jobTier: tier,
      forceRefresh: false,
    });
    finalStatus = await pollEngineJob(state.engineJobId);
  }
  state.progress = 72;

  const markdownPath = mirrorMineruOutputs(cacheDir, extractDir);
  if (!markdownPath) throw new Error("MinerU 没有生成 Markdown");
  let markdown = fs.readFileSync(markdownPath, "utf8");
  const normalizedMarkdown = normalizeExtractedMarkdown(markdown);
  if (normalizedMarkdown !== markdown) {
    markdown = normalizedMarkdown;
    fs.writeFileSync(markdownPath, markdown, "utf8");
  }
  const mineruDir = path.join(extractDir, "mineru");
  const candidates = [path.join(mineruDir, "content_list.json")];
  try {
    // Cloud MinerU keeps the upload id in the filename, e.g.
    // `<uuid>_content_list.json`; local CLI writes `content_list.json`.
    const named = fs
      .readdirSync(mineruDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && /(?:^|_)content_list\.json$/i.test(entry.name),
      )
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
    for (const name of named) candidates.push(path.join(mineruDir, name));
  } catch {
    // Directory may not exist for older layouts.
  }
  try {
    for (const entry of fs.readdirSync(path.join(mineruDir, "chunks"), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory()) {
        candidates.push(
          path.join(mineruDir, "chunks", entry.name, "content_list.json"),
        );
      }
    }
  } catch {
    // Older extraction layouts only have the root content_list.json.
  }
  const contentListPath = candidates.find((file) => fs.existsSync(file)) || "";
  let content = [];
  if (contentListPath) {
    try {
      content = JSON.parse(fs.readFileSync(contentListPath, "utf8"));
    } catch {
      content = [];
    }
  }
  const cleaned = normalizeMineruDocument(markdown, content);
  if (cleaned.markdown !== markdown) {
    markdown = cleaned.markdown;
    fs.writeFileSync(markdownPath, markdown, "utf8");
  }
  if (cleaned.stats.equationsWrapped > 0) {
    state.logs.push(
      `[extract] wrapped ${cleaned.stats.equationsWrapped} display equation blocks`,
    );
  }
  const structured = await repairStructureForState(state, markdown, content, {
    sourceKind: "mineru",
  });
  if (structured.markdown !== markdown) {
    markdown = structured.markdown;
    fs.writeFileSync(markdownPath, markdown, "utf8");
  }
  const repaired = await repairExtractionText(state, markdown, { sourceKind: "mineru" });
  if (repaired.markdown !== markdown) {
    markdown = repaired.markdown;
    fs.writeFileSync(markdownPath, markdown, "utf8");
  }
  const noteRepaired = await repairNoteMarkersForState(state, markdown, {
    sourceKind: "mineru",
  });
  if (noteRepaired.markdown !== markdown) {
    markdown = noteRepaired.markdown;
    fs.writeFileSync(markdownPath, markdown, "utf8");
  }
  const sourceMap = buildSourceMap({
    markdown,
    content,
    pdfPath: normalized.path,
    contentListPath,
    markdownPath,
  });
  const sourceMapPath = path.join(extractDir, "source-map.json");
  fs.writeFileSync(sourceMapPath, JSON.stringify(sourceMap, null, 1), "utf8");
  state.logs.push(
    `[extract] ${sourceMap.pages} pages, ${sourceMap.stats.mapped} mapped blocks`,
  );

  state.markdownPath = markdownPath;
  await runBuild(state);
  const buildWarnings = Array.isArray(state.result?.warnings)
    ? state.result.warnings
    : [];
  state.result = {
    ...state.result,
    markdownPath,
    contentListPath,
    sourceMapPath,
    pdfPath: normalized.path,
    pages: sourceMap.pages,
    stats: sourceMap.stats,
    extractor: "mineru",
    warnings: [...buildWarnings, ...mineruSkipped].slice(0, 20),
    ...(state.autoOcr ? { autoOcr: state.autoOcr } : {}),
    ...(structured.summary ? { aiStructureRepair: structured.summary } : {}),
    ...(repaired.summary ? { aiRepair: repaired.summary } : {}),
    ...(noteRepaired.summary ? { aiNoteMarkers: noteRepaired.summary } : {}),
  };
}

async function runTool(state) {
  const runner = toolRunners.get(state.tool);
  if (!runner) throw new Error(`未知书坊工具：${state.tool}`);
  const input =
    state.toolPayload && typeof state.toolPayload === "object" && !Array.isArray(state.toolPayload)
      ? state.toolPayload
      : {};
  const settings = {
    ...defaultToolSettings(),
    ...(input.settings && typeof input.settings === "object" && !Array.isArray(input.settings)
      ? input.settings
      : {}),
  };
  const payload = { ...input, settings };
  if (state.aiConfig) {
    if (!payload.config) payload.config = state.aiConfig;
    if (!payload.aiConfig) payload.aiConfig = state.aiConfig;
  }
  activeToolLogState = state;
  try {
    const result = await runner({
      payload,
      report: (progress) => {
        const next = String(progress?.label || progress?.detail || "").trim();
        if (next && state.label !== next) {
          state.label = next;
          notifyTask(state);
        }
      },
      signal: state.controller?.signal,
    });
    if (state.controller?.signal.aborted) throw new Error("已取消");
    state.result = result || {};
  } finally {
    activeToolLogState = null;
  }
}

async function processQueue() {
  if (running) return;
  const state = queue.shift();
  if (!state) return;
  running = true;
  state.status = "running";
  if (state.kind === "extract") {
    state.stage = "preprocessing";
    state.label = "检查 PDF";
  } else if (state.kind === "tool") {
    state.stage = "running";
    state.label = state.toolTitle || "执行工具";
  } else {
    state.stage = "building";
    state.label = "构建 EPUB";
  }
  state.startedAt = Date.now();
  state.controller = new AbortController();
  notifyTask(state);
  try {
    if (state.kind === "extract") {
      await runExtract(state);
    } else if (state.kind === "tool") {
      await runTool(state);
    } else {
      await runBuild(state);
    }
    if (state.cancelRequested) {
      state.status = "canceled";
      state.stage = "canceled";
      state.label = "已取消";
    } else {
      state.status = "done";
      state.stage = "done";
      state.label = "已完成";
      state.progress = 100;
    }
  } catch (error) {
    if (state.cancelRequested) {
      state.status = "canceled";
      state.stage = "canceled";
      state.label = "已取消";
    } else {
      state.status = "failed";
      state.stage = "failed";
      state.label = "失败";
      state.error = String(error?.message || error);
    }
  } finally {
    const secrets = [
      ...(state.secretValues || []),
      state.password,
      state.aiConfig?.key,
    ].filter((value) => typeof value === "string" && value.length > 0);
    if (secrets.length) {
      state.logs = scrubSecrets(state.logs, secrets);
      if (state.error) state.error = scrubSecrets(state.error, secrets);
      if (state.result) state.result = scrubSecrets(state.result, secrets);
    }
    state.password = "";
    state.aiConfig = null;
    state.secretValues = [];
    state.finishedAt = Date.now();
    running = false;
    notifyTask(state);
    setImmediate(processQueue);
  }
}

function cancelBuild(state) {
  state.cancelRequested = true;
  state.controller?.abort();
  if (state.status === "queued") {
    const index = queue.indexOf(state);
    if (index >= 0) queue.splice(index, 1);
    state.status = "canceled";
    state.stage = "canceled";
    state.label = "已取消";
    state.finishedAt = Date.now();
    notifyTask(state);
  } else if (state.status === "running") {
    state.stage = "cancelling";
    state.label = "取消中";
    notifyTask(state);
  }
}

function validTaskId(id) {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id);
}

function taskInput(body, nested) {
  if (!nested) return {};
  return body.input && typeof body.input === "object" && !Array.isArray(body.input)
    ? body.input
    : {};
}

function taskBase(id, kind, body, input) {
  return {
    id,
    kind,
    outputDir: String(body.outputDir ?? input.outputDir ?? "").trim(),
    title: String(body.title ?? input.title ?? "").trim(),
    author: String(body.author ?? input.author ?? "").trim(),
    language: String(body.language ?? input.language ?? "zh-Hans").trim() || "zh-Hans",
    status: "queued",
    stage: "queued",
    label: "排队中",
    createdAt: Date.now(),
    startedAt: 0,
    finishedAt: 0,
    error: "",
    result: null,
    logs: [],
    listeners: new Set(),
    controller: null,
    cancelRequested: false,
  };
}

function existingTask(id, kind, response) {
  const existing = tasks.get(id);
  if (!existing) return false;
  if (kind && existing.kind !== kind) {
    json(response, 409, { error: "taskId already exists with another kind" });
    return true;
  }
  json(response, 200, publicTask(existing));
  return true;
}

function submitBuildTask(body, response, nested) {
  const input = taskInput(body, nested);
  const id = String(body.taskId || "").trim();
  if (!validTaskId(id)) {
    json(response, 400, { error: "invalid taskId" });
    return;
  }
  if (existingTask(id, "build", response)) return;
  const state = taskBase(id, "build", body, input);
  const translationError = applyTaskAiAndTranslation(state, body, input);
  if (translationError) {
    json(response, 400, { error: translationError });
    return;
  }
  const bookError = applyTaskBook(state, body, input);
  if (bookError) {
    json(response, 400, { error: bookError });
    return;
  }
  const markdownPath = String(input.markdownPath ?? body.markdownPath ?? "").trim();
  if (!state.outputDir || !path.isAbsolute(state.outputDir)) {
    json(response, 400, { error: "outputDir must be absolute" });
    return;
  }
  if (!markdownPath || !path.isAbsolute(markdownPath)) {
    json(response, 400, { error: "markdownPath must be absolute" });
    return;
  }
  state.title = state.title || cleanTitle(markdownPath);
  let stat;
  try {
    stat = fs.statSync(markdownPath);
  } catch {
    json(response, 400, { error: "markdownPath not found" });
    return;
  }
  if (!stat.isFile()) {
    json(response, 400, { error: "markdownPath is not a file" });
    return;
  }
  state.markdownPath = markdownPath;
  tasks.set(id, state);
  queue.push(state);
  setImmediate(processQueue);
  json(response, 202, publicTask(state));
}

function submitToolTask(body, response, nested) {
  const input = taskInput(body, nested);
  const id = String(body.taskId || "").trim();
  if (!validTaskId(id)) {
    json(response, 400, { error: "invalid taskId" });
    return;
  }
  if (existingTask(id, "tool", response)) return;
  const tool = String(body.tool || input.tool || "").trim();
  if (!tool || !toolRunners.has(tool)) {
    json(response, 400, { error: "unknown tool" });
    return;
  }
  const state = taskBase(id, "tool", body, input);
  const rawConfig = body.aiConfig ?? input.aiConfig ?? null;
  state.aiConfig =
    rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig)
      ? rawConfig
      : null;
  const rawSettings =
    input.settings && typeof input.settings === "object" && !Array.isArray(input.settings)
      ? input.settings
      : {};
  state.secretValues = [
    rawConfig?.key,
    rawSettings.engineToken,
    rawSettings.mineruToken,
    input.password,
  ].filter((value) => typeof value === "string" && value.length > 0);
  state.tool = tool;
  state.toolTitle = String(body.title || input.title || tool).trim() || tool;
  state.toolPayload = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  tasks.set(id, state);
  queue.push(state);
  setImmediate(processQueue);
  json(response, 202, publicTask(state));
}

function submitExtractTask(body, response, nested) {
  const input = taskInput(body, nested);
  const id = String(body.taskId || "").trim();
  if (!validTaskId(id)) {
    json(response, 400, { error: "invalid taskId" });
    return;
  }
  if (existingTask(id, "extract", response)) return;
  const state = taskBase(id, "extract", body, input);
  const translationError = applyTaskAiAndTranslation(state, body, input);
  if (translationError) {
    json(response, 400, { error: translationError });
    return;
  }
  const bookError = applyTaskBook(state, body, input);
  if (bookError) {
    json(response, 400, { error: bookError });
    return;
  }
  const source = String(input.source ?? body.source ?? "").trim();
  if (!state.outputDir || !path.isAbsolute(state.outputDir)) {
    json(response, 400, { error: "outputDir must be absolute" });
    return;
  }
  if (!source || !path.isAbsolute(source)) {
    json(response, 400, { error: "source must be absolute" });
    return;
  }
  const extractMode = String(input.extractMode ?? body.extractMode ?? "auto")
    .trim()
    .toLowerCase();
  if (!["auto", "native", "mineru"].includes(extractMode)) {
    json(response, 400, {
      error: "extractMode must be auto, native or mineru",
    });
    return;
  }
  const mineruSource = String(
    input.mineruSource ??
      body.mineruSource ??
      process.env.EBOOKCRAFT_MINERU_SOURCE ??
      "",
  )
    .trim()
    .toLowerCase();
  if (mineruSource && !["local", "cloud"].includes(mineruSource)) {
    json(response, 400, {
      error: "mineruSource must be empty, local or cloud",
    });
    return;
  }
  state.mineruSource = mineruSource;
  const ocrTier = String(input.ocrTier ?? body.ocrTier ?? "").trim().toLowerCase();
  if (ocrTier && !MINERU_TIER_OPTIONS.has(ocrTier)) {
    json(response, 400, {
      error: "ocrTier must be empty, auto, flash, basic, standard or advanced",
    });
    return;
  }
  state.ocrTier = ocrTier;
  const ocrCacheDir = String(input.ocrCacheDir ?? body.ocrCacheDir ?? "").trim();
  if (ocrCacheDir && !path.isAbsolute(ocrCacheDir)) {
    json(response, 400, { error: "ocrCacheDir must be absolute" });
    return;
  }
  state.ocrCacheRoot = ocrCacheDir;
  const useOcrCache = input.useOcrCache ?? body.useOcrCache;
  if (useOcrCache !== undefined && typeof useOcrCache !== "boolean") {
    json(response, 400, { error: "useOcrCache must be a boolean" });
    return;
  }
  state.useOcrCache = useOcrCache !== false;
  state.title = state.title || cleanTitle(source);
  let stat;
  try {
    stat = fs.statSync(source);
  } catch {
    json(response, 400, { error: "source not found" });
    return;
  }
  const sourceCheck = validateExtractSource(source);
  if (!stat.isFile() || sourceCheck.error) {
    json(response, 400, {
      error: stat.isFile()
        ? sourceCheck.error
        : "source must be a PDF, EPUB, DOCX, Office document or image file",
    });
    return;
  }
  state.sourceKind = sourceCheck.kind;
  state.source = source;
  state.pages = String(input.pages ?? body.pages ?? "");
  state.password = String(input.password ?? body.password ?? "");
  state.model = (input.model ?? body.model) === "pipeline" ? "pipeline" : "vlm";
  state.extractMode = extractMode;
  state.engineJobId = "";
  tasks.set(id, state);
  queue.push(state);
  setImmediate(processQueue);
  json(response, 202, publicTask(state));
}

function streamTaskEvents(request, response, state) {
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  response.write(`event: task\ndata: ${JSON.stringify(publicTask(state))}\n\n`);
  if (isTerminal(state.status)) {
    response.end();
    return;
  }
  let heartbeat = null;
  const cleanup = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    state.listeners.delete(listener);
  };
  const listener = {
    response,
    close: () => {
      cleanup();
      try {
        if (!response.writableEnded) response.end();
      } catch {
        // Client already disconnected.
      }
    },
  };
  state.listeners.add(listener);
  heartbeat = setInterval(() => {
    try {
      response.write(": ping\n\n");
    } catch {
      listener.close();
    }
  }, 15_000);
  response.on("close", cleanup);
  response.on("error", () => listener.close());
  request.on("aborted", () => listener.close());
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (!authorized(request)) {
      json(response, 401, { error: "unauthorized" });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v2/health") {
      json(response, 200, {
        ok: true,
        version,
        capabilities: [
          "build",
          "extract",
          "native-extract",
          "translation",
          "tasks",
          "events",
          "ai-review",
          "tools",
        ],
        engineUrl,
        engineConfigured: Boolean(engineToken),
        busy: running,
        queued: queue.length,
        tokenRequired: true,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v2/ai/review") {
      const body = await readBody(request, 12_000_000);
      const controller = new AbortController();
      request.once("aborted", () => controller.abort());
      response.once("close", () => {
        if (!response.writableEnded) controller.abort();
      });
      try {
        const result = await runAiReview(body, controller.signal);
        json(response, 200, result);
      } catch (error) {
        const status = Number(error?.statusCode) || 503;
        json(response, status, {
          ok: false,
          error: scrubSecrets(String(error?.message || error), [body?.config?.key]),
        });
      }
      return;
    }

    if (request.method === "POST" && url.pathname === "/v2/ai/test") {
      const body = await readBody(request);
      try {
        const modules = await loadAiModules();
        const config = normalizeAiConfigOrNull(modules, body?.config);
        if (!config) {
          json(response, 400, {
            ok: false,
            error: "AI 配置不完整（需要 id / base / model）",
          });
          return;
        }
        const result = await modules.aiRuntime.test(config);
        json(response, 200, scrubSecrets(result, [config.key]));
      } catch (error) {
        json(response, 503, {
          ok: false,
          error: scrubSecrets(String(error?.message || error), [body?.config?.key]),
        });
      }
      return;
    }

    if (request.method === "POST" && url.pathname === "/v2/tasks") {
      const body = await readBody(request);
      const kind = String(body.kind || "").trim();
      if (kind === "build") {
        submitBuildTask(body, response, true);
        return;
      }
      if (kind === "extract") {
        submitExtractTask(body, response, true);
        return;
      }
      if (kind === "tool") {
        submitToolTask(body, response, true);
        return;
      }
      json(response, 400, { error: "kind must be extract, build or tool" });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v2/tasks") {
      json(response, 200, {
        tasks: [...tasks.values()].map(publicTask),
      });
      return;
    }

    const taskEvents = /^\/v2\/tasks\/([A-Za-z0-9_-]+)\/events$/.exec(
      url.pathname,
    );
    if (taskEvents && request.method === "GET") {
      const state = tasks.get(taskEvents[1]);
      if (!state) {
        json(response, 404, { error: "task not found" });
        return;
      }
      streamTaskEvents(request, response, state);
      return;
    }

    const taskMatch = /^\/v2\/tasks\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (taskMatch && request.method === "GET") {
      const state = tasks.get(taskMatch[1]);
      if (!state) {
        json(response, 404, { error: "task not found" });
        return;
      }
      json(response, 200, publicTask(state));
      return;
    }

    const taskCancel = /^\/v2\/tasks\/([A-Za-z0-9_-]+)\/cancel$/.exec(
      url.pathname,
    );
    if (taskCancel && request.method === "POST") {
      const state = tasks.get(taskCancel[1]);
      if (!state) {
        json(response, 404, { error: "task not found" });
        return;
      }
      cancelBuild(state);
      json(response, 202, publicTask(state));
      return;
    }

    // Legacy endpoints stay available while other callers migrate to
    // /v2/tasks. They share the same task map and SSE listeners.
    if (request.method === "GET" && url.pathname === "/v2/builds") {
      json(response, 200, {
        builds: [...tasks.values()].map(publicTask),
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v2/builds") {
      const body = await readBody(request);
      submitBuildTask(body, response, false);
      return;
    }

    if (request.method === "POST" && url.pathname === "/v2/extracts") {
      const body = await readBody(request);
      submitExtractTask(body, response, false);
      return;
    }

    const match = /^\/v2\/builds\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (match && request.method === "GET") {
      const state = tasks.get(match[1]);
      if (!state) {
        json(response, 404, { error: "build not found" });
        return;
      }
      json(response, 200, publicTask(state));
      return;
    }

    const cancel = /^\/v2\/builds\/([A-Za-z0-9_-]+)\/cancel$/.exec(
      url.pathname,
    );
    if (cancel && request.method === "POST") {
      const state = tasks.get(cancel[1]);
      if (!state) {
        json(response, 404, { error: "build not found" });
        return;
      }
      cancelBuild(state);
      json(response, 202, publicTask(state));
      return;
    }

    const extractMatch = /^\/v2\/extracts\/([A-Za-z0-9_-]+)$/.exec(
      url.pathname,
    );
    if (extractMatch && request.method === "GET") {
      const state = tasks.get(extractMatch[1]);
      if (!state) {
        json(response, 404, { error: "extract not found" });
        return;
      }
      json(response, 200, publicTask(state));
      return;
    }

    const extractCancel = /^\/v2\/extracts\/([A-Za-z0-9_-]+)\/cancel$/.exec(
      url.pathname,
    );
    if (extractCancel && request.method === "POST") {
      const state = tasks.get(extractCancel[1]);
      if (!state) {
        json(response, 404, { error: "extract not found" });
        return;
      }
      cancelBuild(state);
      json(response, 202, publicTask(state));
      return;
    }

    json(response, 404, { error: "not found" });
  } catch (error) {
    const message = String(error?.message || error);
    const status = /invalid JSON|request too large/.test(message) ? 400 : 500;
    json(response, status, { error: message });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`ebookcraft-sidecar ${version} listening on http://127.0.0.1:${port}`);
});
