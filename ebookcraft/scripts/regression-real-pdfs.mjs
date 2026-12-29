// End-to-end regression runner for real PDFs:
// PDF -> sidecar extract task (auto/native/MinerU fallback) -> Markdown +
// source-map -> EPUB + browser preview -> EPUB product checks.
//
// The runner starts the real `sidecar/build-server.mjs` on a free local port
// and drives `/v2/tasks` the same way the desktop app does. It never writes
// project state; each case gets its own output directory under `--out`.
//
// Usage (from `ebookcraft/`):
//   node scripts/regression-real-pdfs.mjs <pdf-dir> \
//     [--out <dir>] [--filter <regex>] [--limit N] [--timeout-ms N] \
//     [--json <file>] [--md <file>] [--extract-mode auto|native|mineru]
//
// MinerU fallback needs a reachable UV Reader engine:
//   QBR_ENGINE_URL / QBR_ENGINE_TOKEN (passed through to the sidecar).
//
// Exit code: 0 when all selected PDFs passed, 1 when any failed.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import JSZip from "jszip";

const here = path.dirname(fileURLToPath(import.meta.url));
const ebookcraftRoot = path.resolve(here, "..");
const repoRoot = path.resolve(ebookcraftRoot, "..");
const sidecarPath = path.join(ebookcraftRoot, "sidecar", "build-server.mjs");
const checkEpubPath = path.join(repoRoot, "apps", "desktop", "scripts", "check-epub.mjs");

function parseArgs(argv) {
  const args = {
    dir: "",
    out: path.join(ebookcraftRoot, ".tmp", "pdf-regression"),
    filter: null,
    includeFile: "",
    excludeFile: "",
    expectPasswordFile: "",
    expectFailureFile: "",
    limit: 0,
    timeoutMs: 10 * 60 * 1000,
    json: "",
    md: "",
    extractMode: "auto",
    pages: "",
  };
  const valueFlags = new Map([
    ["--out", "out"],
    ["--filter", "filter"],
    ["--include-file", "includeFile"],
    ["--exclude-file", "excludeFile"],
    ["--expect-password-file", "expectPasswordFile"],
    ["--expect-failure-file", "expectFailureFile"],
    ["--limit", "limit"],
    ["--timeout-ms", "timeoutMs"],
    ["--json", "json"],
    ["--md", "md"],
    ["--extract-mode", "extractMode"],
    ["--pages", "pages"],
  ]);
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (valueFlags.has(arg)) {
      const key = valueFlags.get(arg);
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      index += 1;
      args[key] = ["limit", "timeoutMs"].includes(key) ? Number(value) : value;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`unknown flag: ${arg}`);
    positional.push(arg);
  }
  args.dir = positional[0] || "";
  if (!args.dir) throw new Error("missing <pdf-dir>");
  args.out = path.resolve(args.out);
  args.json = args.json ? path.resolve(args.json) : path.join(args.out, "report.json");
  args.md = args.md ? path.resolve(args.md) : path.join(args.out, "report.md");
  if (!["auto", "native", "mineru"].includes(args.extractMode)) {
    throw new Error(`invalid --extract-mode: ${args.extractMode}`);
  }
  return args;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

async function startSidecar() {
  const port = await freePort();
  const token = `regression-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const child = spawn(process.execPath, [sidecarPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_PORT: String(port),
      EBOOKCRAFT_SIDECAR_TOKEN: token,
      QBR_UVREADER_ROOT: process.env.QBR_UVREADER_ROOT || repoRoot,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`sidecar start timeout\n${stdout}\n${stderr}`));
    }, 30_000);
    const check = () => {
      if (stdout.includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`sidecar exited early (${code})\n${stdout}\n${stderr}`));
    });
  });
  child.removeAllListeners("exit");
  const base = `http://127.0.0.1:${port}`;

  async function api(method, pathname, body) {
    let response;
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        response = await fetch(base + pathname, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        lastError = null;
        break;
      } catch (error) {
        // Keep-alive sockets can be closed by the server between polls;
        // retry only idempotent GETs / connection errors, not task creation.
        lastError = error;
        if (method !== "GET" && attempt > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    if (!response) throw lastError || new Error("fetch failed");
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!response.ok) {
      const error = new Error(
        `${method} ${pathname} -> ${response.status}: ${json?.error || text.slice(0, 300)}`,
      );
      error.status = response.status;
      error.body = json;
      throw error;
    }
    return json;
  }

  return {
    base,
    token,
    child,
    api,
    async stop() {
      if (child.exitCode !== null || child.killed) return;
      child.kill();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore cleanup errors.
          }
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    stderr: () => stderr,
  };
}

async function waitTask(api, taskId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const task = await api("GET", `/v2/tasks/${encodeURIComponent(taskId)}`);
    if (["done", "failed", "canceled"].includes(task.status)) return task;
    if (Date.now() > deadline) {
      const error = new Error(`task timeout after ${timeoutMs}ms (stage=${task.stage}, label=${task.label})`);
      error.timeoutTask = task;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function validateSourceMap(map, markdownBytes) {
  const errors = [];
  const warnings = [];
  if (!map || typeof map !== "object") {
    return { errors: ["source-map 不是 JSON 对象"], warnings };
  }
  if (map.schemaVersion !== undefined && map.schemaVersion > 1) {
    errors.push(`source-map schema 版本过高：${map.schemaVersion}`);
  }
  if (!Array.isArray(map.groups)) {
    errors.push("source-map 缺少 groups 数组");
    return { errors, warnings };
  }
  if (!map.groups.length) warnings.push("源页映射为空");
  if (!(map.pages > 0)) warnings.push("源页映射没有页数");
  const stats = map.stats || {};
  const coverage = Number(stats.coverage);
  if (!Number.isFinite(coverage) || coverage < 0 || coverage > 1) {
    errors.push(`coverage 超出 0-1：${stats.coverage}`);
  }
  if (Number(stats.mdBlocks) > 0 && Number(stats.mapped) > Number(stats.mdBlocks)) {
    warnings.push(`mapped ${stats.mapped} > mdBlocks ${stats.mdBlocks}`);
  }
  let lastStart = 0;
  let hasStart = false;
  for (let groupIndex = 0; groupIndex < map.groups.length; groupIndex += 1) {
    const group = map.groups[groupIndex];
    if (!group || !(group.page > 0)) errors.push(`第 ${groupIndex + 1} 组页码为 0`);
    const blocks = Array.isArray(group?.blocks) ? group.blocks : [];
    if (!blocks.length) warnings.push(`第 ${group?.page ?? groupIndex + 1} 页没有文本块`);
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex];
      if (!(block.page > 0)) errors.push(`第 ${group?.page ?? 0} 页第 ${blockIndex + 1} 块页码为 0`);
      if (!Number.isInteger(block.mdStart) || block.mdStart < 0) {
        errors.push(`第 ${group?.page ?? 0} 页第 ${blockIndex + 1} 块 mdStart 无效：${block.mdStart}`);
      } else {
        if (block.mdStart > markdownBytes) {
          errors.push(`第 ${group?.page ?? 0} 页第 ${blockIndex + 1} 块 mdStart 超出 Markdown 长度`);
        }
        if (hasStart && block.mdStart < lastStart) {
          errors.push(`Markdown 偏移倒退：pages ${group?.page} block ${blockIndex + 1}`);
        }
        lastStart = Math.max(lastStart, block.mdStart);
        hasStart = true;
      }
      if (block.mdEnd !== undefined && block.mdEnd !== null && block.mdEnd <= block.mdStart) {
        errors.push(`第 ${group?.page ?? 0} 页第 ${blockIndex + 1} 块 mdEnd 不大于 mdStart`);
      }
      if (block.bbox !== undefined && block.bbox !== null) {
        const b = block.bbox;
        if (
          !Array.isArray(b) ||
          b.length !== 4 ||
          b.some((value) => !Number.isFinite(value)) ||
          b[0] < 0 ||
          b[1] < 0 ||
          b[2] > 1000 ||
          b[3] > 1000 ||
          b[0] > b[2] ||
          b[1] > b[3]
        ) {
          warnings.push(`第 ${group?.page ?? 0} 页第 ${blockIndex + 1} 块 bbox 无效`);
        }
      }
      if (!Number.isFinite(block.score) || block.score < 0 || block.score > 1) {
        warnings.push(`第 ${group?.page ?? 0} 页第 ${blockIndex + 1} 块 score 超出 0-1`);
      }
    }
  }
  return { errors, warnings };
}

async function validateEpub(epubPath) {
  const errors = [];
  const info = {};
  let zip;
  try {
    zip = await JSZip.loadAsync(fs.readFileSync(epubPath));
  } catch (error) {
    return { errors: [`EPUB 无法解压：${error.message}`], info };
  }
  const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
  info.files = names.length;
  const mimetype = zip.file("mimetype") ? await zip.file("mimetype").async("string") : "";
  if (mimetype.trim() !== "application/epub+zip") {
    errors.push(`mimetype 无效：${JSON.stringify(mimetype.slice(0, 40))}`);
  }
  const container = zip.file("META-INF/container.xml")
    ? await zip.file("META-INF/container.xml").async("string")
    : "";
  const opfPath = /full-path="([^"]+)"/.exec(container)?.[1];
  if (!opfPath) {
    errors.push("缺少 META-INF/container.xml 或 OPF 路径");
  } else {
    const opf = zip.file(opfPath) ? await zip.file(opfPath).async("string") : "";
    if (!opf) errors.push(`缺少 OPF：${opfPath}`);
    info.opf = opfPath;
    info.title = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf)?.[1]?.trim() || "";
    info.language = /<dc:language[^>]*>([\s\S]*?)<\/dc:language>/i.exec(opf)?.[1]?.trim() || "";
    const manifestItems = [...opf.matchAll(/<item\b[^>]*>/gi)];
    const spineItems = [...opf.matchAll(/<itemref\b[^>]*>/gi)];
    info.manifest = manifestItems.length;
    info.spine = spineItems.length;
    if (!manifestItems.length) errors.push("OPF manifest 为空");
    if (!spineItems.length) errors.push("OPF spine 为空");
    const hrefs = manifestItems
      .map((match) => /\bhref="([^"]+)"/i.exec(match[0])?.[1])
      .filter(Boolean);
    info.xhtml = hrefs.filter((href) => /\.x?html?$/i.test(href)).length;
    info.images = hrefs.filter((href) => /\.(png|jpe?g|gif|webp|svg)$/i.test(href)).length;
    if (!info.xhtml) errors.push("OPF manifest 没有 XHTML 内容");
    if (!hrefs.some((href) => /nav\.x?html$/i.test(href))) errors.push("OPF manifest 缺少 nav");
  }
  const check = spawnSync(process.execPath, [checkEpubPath, epubPath, "--json"], {
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  let report = null;
  try {
    report = JSON.parse(check.stdout || "{}");
  } catch {
    report = null;
  }
  info.checkEpub = report;
  if (check.status !== 0 || !report?.ok) {
    const reasons = [];
    if (report) {
      if (report.unresolved) reasons.push(`unresolved images=${report.unresolved}`);
      if (report.rawFormulas) reasons.push(`raw formulas=${report.rawFormulas}`);
      if (report.nav && report.nav.ok === false) {
        reasons.push(`nav: ${(report.nav.problems || []).slice(0, 3).join("; ")}`);
      }
      if (report.links && report.links.ok === false) {
        reasons.push(
          `links: ${(report.links.problems || []).slice(0, 3).map((item) => item.detail).join("; ")}`,
        );
      }
      if (!reasons.length) reasons.push("check-epub returned not ok");
    } else {
      reasons.push(`check-epub failed: ${String(check.stderr || check.stdout || "").slice(0, 300)}`);
    }
    errors.push(`EPUB 产品检查未通过：${reasons.join(" | ")}`);
  }
  return { errors, info };
}

function validateMarkdown(markdown, markdownPath) {
  const errors = [];
  const warnings = [];
  if (!markdown.trim()) {
    errors.push("Markdown 为空");
    return { errors, warnings, info: {} };
  }
  const baseDir = path.dirname(markdownPath);
  const imageRefs = [...markdown.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(
    (match) => match[1],
  );
  const missing = [];
  for (const ref of imageRefs) {
    if (/^https?:\/\//i.test(ref) || ref.startsWith("data:")) continue;
    const clean = decodeURIComponent(ref.split("#")[0]);
    const target = path.resolve(baseDir, clean);
    if (!fs.existsSync(target)) missing.push(ref);
  }
  if (missing.length) {
    errors.push(`Markdown 图片引用缺失 ${missing.length} 个：${missing.slice(0, 3).join(", ")}`);
  }
  const pageMarkers = (markdown.match(/<!--page:\d+/g) || []).length;
  const headings = (markdown.match(/^#{1,6}\s+/gm) || []).length;
  const chars = [...markdown].filter((ch) => !/\s/.test(ch)).length;
  return {
    errors,
    warnings,
    info: {
      markdownBytes: Buffer.byteLength(markdown, "utf8"),
      markdownChars: chars,
      headings,
      pageMarkers,
      imageRefs: imageRefs.length,
    },
  };
}

function assessOcrRisk(markdown, map) {
  const hints = [];
  const noText = (markdown.match(/\[No text\]/g) || []).length;
  const controls = (markdown.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g) || []).length;
  const replacement = (markdown.match(/\ufffd/g) || []).length;
  const residues = (markdown.match(/&lt;(?:sup|sub|a\b)/gi) || []).length;
  if (noText) hints.push(`OCR 未能识别 ${noText} 个文本块（[No text]）`);
  if (controls) hints.push(`提取文本含 ${controls} 个异常控制字符（可能文本层/OCR 噪声）`);
  if (replacement) hints.push(`提取文本含 ${replacement} 个替换字符（�）`);
  if (residues) hints.push(`正文含 ${residues} 处转义 HTML 残留`);
  if (map && map.pages > 0) {
    const mappedPages = new Set((map.groups || []).map((group) => group.page)).size;
    if (mappedPages < map.pages) {
      hints.push(`有 ${map.pages - mappedPages} 页没有源页文本块（空白页/OCR 漏页，需人工核对）`);
    }
    const coverage = Number(map.stats?.coverage);
    if (Number.isFinite(coverage) && coverage < 0.85) {
      hints.push(`源页映射覆盖率 ${(coverage * 100).toFixed(0)}%（OCR 对齐不完整，需人工核对）`);
    }
  }
  return { hints, counts: { noText, controls, replacement, residues } };
}

function validatePreview(task, outputDir) {
  const errors = [];
  const result = task.result || {};
  const previewIndex = result.previewIndex || "";
  const previewDir = result.previewDir || "";
  if (!previewIndex || !fs.existsSync(previewIndex)) errors.push("预览 index.html 不存在");
  if (!previewDir || !fs.existsSync(previewDir)) errors.push("预览目录不存在");
  if (result.brokenImages) errors.push(`预览存在 ${result.brokenImages} 个断图`);
  if (!(result.chapters > 0)) errors.push(`预览章节数为 ${result.chapters}`);
  if (result.warnings?.length) {
    // Warnings are reported separately; they do not fail the build.
  }
  const manifestPath = previewDir ? path.join(previewDir, "manifest.json") : "";
  if (manifestPath && !fs.existsSync(manifestPath)) errors.push("预览 manifest.json 不存在");
  if (previewDir && fs.existsSync(previewDir)) {
    const chapterFiles = fs
      .readdirSync(previewDir)
      .filter((name) => /^chapter-\d+\.html$/i.test(name));
    if (!chapterFiles.length) errors.push("预览目录没有 chapter-*.html");
  }
  void outputDir;
  return errors;
}

async function validateCase(task, outputDir) {
  const checks = [];
  const failures = [];
  const add = (name, ok, detail = "") => {
    checks.push({ name, ok, detail });
    if (!ok) failures.push(detail ? `${name}: ${detail}` : name);
  };

  add("task done", task.status === "done", task.error || `status=${task.status}`);
  const result = task.result || {};
  if (task.status !== "done") {
    return {
      ok: false,
      checks,
      failures,
      extractor: task.logs?.some((line) => /falling back to MinerU/i.test(line))
        ? "mineru"
        : result.extractor || "unknown",
    };
  }

  const epub = result.epub || "";
  const markdownPath = result.markdownPath || "";
  const sourceMapPath = result.sourceMapPath || "";
  const previewIndex = result.previewIndex || "";
  add("epub exists", Boolean(epub) && fs.existsSync(epub), epub);
  add("markdown exists", Boolean(markdownPath) && fs.existsSync(markdownPath), markdownPath);
  add("source-map exists", Boolean(sourceMapPath) && fs.existsSync(sourceMapPath), sourceMapPath);
  add("preview exists", Boolean(previewIndex) && fs.existsSync(previewIndex), previewIndex);
  add("pdf copy exists", Boolean(result.pdfPath) && fs.existsSync(result.pdfPath), result.pdfPath || "");

  let markdownInfo = {};
  let markdown = "";
  if (markdownPath && fs.existsSync(markdownPath)) {
    markdown = fs.readFileSync(markdownPath, "utf8");
    const validation = validateMarkdown(markdown, markdownPath);
    markdownInfo = validation.info;
    add("markdown content", validation.errors.length === 0, validation.errors.join("; "));
  }

  let sourceMapInfo = {};
  const sourceMapWarnings = [];
  let sourceMap = null;
  if (sourceMapPath && fs.existsSync(sourceMapPath)) {
    let map = null;
    try {
      map = JSON.parse(fs.readFileSync(sourceMapPath, "utf8"));
      sourceMap = map;
    } catch (error) {
      add("source-map json", false, error.message);
    }
    if (map) {
      const validation = validateSourceMap(map, Buffer.byteLength(markdown, "utf8"));
      sourceMapInfo = {
        pages: map.pages,
        groups: map.groups?.length || 0,
        mapped: map.stats?.mapped,
        mdBlocks: map.stats?.mdBlocks,
        unmatched: map.stats?.unmatched,
        coverage: map.stats?.coverage,
        images: map.stats?.images,
        tables: map.stats?.tables,
        mode: map.mode,
      };
      sourceMapWarnings.push(...validation.warnings);
      add(
        "source-map structure",
        validation.errors.length === 0,
        validation.errors.slice(0, 3).join("; "),
      );
      if (result.pages && map.pages && result.pages !== map.pages) {
        add("source-map pages match", false, `result=${result.pages} map=${map.pages}`);
      }
    }
  }

  const previewErrors = validatePreview(task, outputDir);
  add("preview assets", previewErrors.length === 0, previewErrors.join("; "));

  let epubInfo = {};
  if (epub && fs.existsSync(epub)) {
    const epubValidation = await validateEpub(epub);
    epubInfo = epubValidation.info;
    add("epub product check", epubValidation.errors.length === 0, epubValidation.errors.join(" | "));
  }

  const extractor =
    result.extractor ||
    (result.markdownPath && /[\\/]native[\\/]/.test(result.markdownPath) ? "native" : "mineru");
  const manualReview = assessOcrRisk(markdown, sourceMap);

  return {
    ok: failures.length === 0,
    checks,
    failures,
    manualReview,
    extractor,
    pages: result.pages ?? sourceMapInfo.pages ?? result.nativeStats?.pageCount ?? null,
    nativeStats: result.nativeStats || null,
    sourceMap: sourceMapInfo,
    markdown: markdownInfo,
    epub: {
      bytes: epub ? fileSize(epub) : 0,
      chapters: result.chapters ?? null,
      images: result.images ?? null,
      brokenImages: result.brokenImages ?? null,
      warnings: result.warnings || [],
      ...epubInfo,
    },
    sourceMapWarnings,
  };
}

function renderMarkdownReport(report) {
  const lines = [];
  lines.push("# EbookCraft PDF 回归测试报告");
  lines.push("");
  lines.push(`- 时间：${report.startedAt}`);
  lines.push(`- PDF 目录：\`${report.pdfDir}\``);
  lines.push(`- 提取模式：\`${report.extractMode}\`${report.pages ? `，页码范围：\`${report.pages}\`` : ""}`);
  lines.push(
    `- 结果：${report.summary.passed}/${report.summary.total} 通过，${report.summary.failed} 失败，${report.summary.fallback} 回退 MinerU`,
  );
  lines.push(`- 总耗时：${(report.durationMs / 1000).toFixed(1)}s`);
  lines.push("");
  lines.push("| # | 文件 | 结果 | 提取 | 页数 | 字符 | 标题 | 图片 | EPUB | 章节 | 耗时 |");
  lines.push("|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const row of report.cases) {
    const name = row.name.replace(/\|/g, "\\|");
    lines.push(
      `| ${row.index} | ${name} | ${row.ok ? "PASS" : "FAIL"} | ${row.extractor || "-"}${row.expectedPassword ? "（预期密码拒绝）" : row.expectedFailure ? "（预期失败）" : ""} | ` +
        `${row.pages ?? "-"} | ${row.markdown?.markdownChars ?? "-"} | ${row.markdown?.headings ?? "-"} | ` +
        `${row.epub?.images ?? "-"} | ${row.epub?.bytes ? `${(row.epub.bytes / 1048576).toFixed(2)}MB` : "-"} | ` +
        `${row.epub?.chapters ?? "-"} | ${(row.ms / 1000).toFixed(1)}s |`,
    );
  }
  lines.push("");
  const manualRows = report.cases.filter((row) => row.manualReview?.hints?.length);
  if (manualRows.length) {
    lines.push("## 人工精修提示（OCR/映射风险）");
    lines.push("");
    for (const row of manualRows) {
      lines.push(`- ${row.index}. ${row.name}: ${row.manualReview.hints.join("；")}`);
    }
    lines.push("");
  }
  if (report.failures.length) {
    lines.push("## 失败明细");
    lines.push("");
    for (const failure of report.failures) {
      lines.push(`### ${failure.index}. ${failure.name}`);
      lines.push("");
      for (const item of failure.failures) lines.push(`- ${item}`);
      if (failure.logs?.length) {
        lines.push("");
        lines.push("日志尾部：");
        lines.push("```");
        lines.push(...failure.logs.slice(-8));
        lines.push("```");
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.dir)) throw new Error(`PDF directory not found: ${args.dir}`);
  let files = fs
    .readdirSync(args.dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.pdf$/i.test(entry.name))
    .map((entry) => {
      const filePath = path.join(args.dir, entry.name);
      return { name: entry.name, path: filePath, size: fileSize(filePath) };
    });
  if (args.filter) {
    const pattern = new RegExp(args.filter, "i");
    files = files.filter((file) => pattern.test(file.name));
  }
  if (args.includeFile) {
    const included = new Set(
      fs
        .readFileSync(path.resolve(args.includeFile), "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    files = files.filter((file) => included.has(file.name));
  }
  if (args.excludeFile) {
    const excluded = new Set(
      fs
        .readFileSync(path.resolve(args.excludeFile), "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    files = files.filter((file) => !excluded.has(file.name));
  }
  const readNameSet = (file) =>
    file
      ? new Set(
          fs
            .readFileSync(path.resolve(file), "utf8")
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean),
        )
      : new Set();
  const expectPasswordNames = readNameSet(args.expectPasswordFile);
  const expectFailureNames = readNameSet(args.expectFailureFile);
  files.sort((left, right) => left.size - right.size || left.name.localeCompare(right.name));
  if (args.limit > 0) files = files.slice(0, args.limit);
  fs.mkdirSync(args.out, { recursive: true });

  const sidecar = await startSidecar();
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const cases = [];
  const failures = [];
  const buildReport = () => ({
    startedAt,
    durationMs: Date.now() - started,
    pdfDir: args.dir,
    extractMode: args.extractMode,
    pages: args.pages || "",
    summary: {
      total: cases.length,
      passed: cases.filter((row) => row.ok).length,
      failed: cases.filter((row) => !row.ok).length,
      fallback: cases.filter((row) => row.extractor === "mineru").length,
      native: cases.filter((row) => row.extractor === "native").length,
    },
    cases,
    failures,
  });
  const writeReports = () => {
    const report = buildReport();
    fs.writeFileSync(args.json, JSON.stringify(report, null, 1), "utf8");
    fs.writeFileSync(args.md, renderMarkdownReport(report), "utf8");
    return report;
  };
  try {
    console.log(
      `[regression] sidecar ${sidecar.base}; engine=${process.env.QBR_ENGINE_URL || "default"}; ` +
        `engineToken=${process.env.QBR_ENGINE_TOKEN ? "set" : "unset"}; files=${files.length}`,
    );
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const caseId = `case-${String(index + 1).padStart(3, "0")}`;
      const outputDir = path.join(args.out, caseId);
      fs.rmSync(outputDir, { recursive: true, force: true });
      fs.mkdirSync(outputDir, { recursive: true });
      const taskId = `tsk_regression_${index + 1}_${Date.now().toString(36)}`;
      const title = file.name.replace(/\.pdf$/i, "").slice(0, 120) || "未命名书稿";
      const caseStarted = Date.now();
      let task = null;
      let validation = null;
      let thrown = null;
      try {
        await sidecar.api("POST", "/v2/tasks", {
          taskId,
          kind: "extract",
          outputDir,
          title,
          author: "回归测试",
          language: "zh-Hans",
          input: {
            source: file.path,
            extractMode: args.extractMode,
            model: "vlm",
            ...(args.pages ? { pages: args.pages } : {}),
          },
        });
        task = await waitTask(sidecar.api, taskId, args.timeoutMs);
        validation = await validateCase(task, outputDir);
      } catch (error) {
        thrown = error;
        if (error.timeoutTask) task = error.timeoutTask;
        // Stop the sidecar task so the single-concurrency queue can move on
        // and any engine job is canceled instead of leaking in the background.
        try {
          await sidecar.api("POST", `/v2/tasks/${encodeURIComponent(taskId)}/cancel`);
        } catch {
          // Task may not have been created or the sidecar may be gone.
        }
        validation = {
          ok: false,
          checks: [],
          failures: [error.message],
          extractor:
            task?.logs?.some((line) => /falling back to MinerU/i.test(line)) ? "mineru" : null,
        };
      }
      const ms = Date.now() - caseStarted;
      const expectPassword = expectPasswordNames.has(file.name);
      const expectFailure = expectFailureNames.has(file.name);
      const passwordRejected =
        task?.status === "failed" && /密码|password/i.test(String(task.error || ""));
      const expectedPasswordPass = expectPassword && passwordRejected;
      const expectedFailurePass =
        expectFailure && task?.status === "failed" && Boolean(String(task.error || "").trim());
      if (expectPassword && !expectedPasswordPass) {
        validation = {
          ...validation,
          ok: false,
          failures: [
            ...(validation?.failures || []),
            "expected encrypted PDF to be rejected with a password prompt",
          ],
        };
      } else if (expectFailure && !expectedFailurePass) {
        validation = {
          ...validation,
          ok: false,
          failures: [
            ...(validation?.failures || []),
            "expected this task to fail with a clear error",
          ],
        };
      } else if (expectedPasswordPass || expectedFailurePass) {
        validation = {
          ...validation,
          ok: true,
          failures: [],
          checks: [
            ...(validation?.checks || []),
            {
              name: expectedPasswordPass ? "encrypted PDF rejected" : "expected failure",
              ok: true,
              detail: task.error || "",
            },
          ],
        };
      }
      const expected = expectPassword ? expectedPasswordPass : expectFailure ? expectedFailurePass : null;
      const row = {
        index: index + 1,
        name: file.name,
        sizeMB: Number((file.size / 1048576).toFixed(2)),
        status: task?.status || "error",
        ok: expected === null ? Boolean(validation?.ok) : expected,
        expectedPassword: expectPassword,
        expectedFailure: expectFailure,
        ms,
        ...validation,
        error: task?.error || thrown?.message || null,
        logs: task?.logs || [],
        result: task?.result
          ? {
              extractor: task.result.extractor || null,
              markdownPath: task.result.markdownPath || null,
              sourceMapPath: task.result.sourceMapPath || null,
              epub: task.result.epub || null,
              pages: task.result.pages || null,
              chapters: task.result.chapters || null,
              images: task.result.images || null,
              brokenImages: task.result.brokenImages || null,
              warnings: task.result.warnings || [],
              nativeStats: task.result.nativeStats || null,
            }
          : null,
      };
      cases.push(row);
      if (!row.ok) failures.push(row);
      writeReports();
      const status = row.ok
        ? expectedPasswordPass
          ? "PASS(密码拒绝)"
          : expectedFailurePass
            ? "PASS(预期失败)"
            : "PASS"
        : "FAIL";
      console.log(
        `[${index + 1}/${files.length}] ${status} ${String((ms / 1000).toFixed(1)).padStart(6)}s ` +
          `${row.extractor || "-"} ${row.pages ?? "-"}p ${row.markdown?.markdownChars ?? "-"}ch ` +
          `${row.epub?.bytes ? (row.epub.bytes / 1048576).toFixed(2) + "MB" : "-"} ` +
          `${file.name}${row.ok ? "" : " :: " + row.failures.join(" | ")}`,
      );
    }
  } finally {
    await sidecar.stop();
  }

  const report = writeReports();
  console.log(
    `[regression] ${report.summary.passed}/${report.summary.total} passed, ` +
      `${report.summary.failed} failed, ${report.summary.fallback} MinerU fallback; ` +
      `report: ${args.json}`,
  );
  process.exitCode = report.summary.failed ? 1 : 0;
}

main().catch((error) => {
  console.error(`[regression] fatal: ${error?.stack || error}`);
  process.exit(1);
});
