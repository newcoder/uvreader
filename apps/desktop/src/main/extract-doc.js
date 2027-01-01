// 书坊:内容提取(PDF / Office / OFD / 图片 → 内容)。
// PDF 走 pdf_tool(pdf_to_doc.py:auto/text/vision/mineru/blocks);Office/OFD/HTML/图片走 DocVortex。
// 产物按 §7 命名规则落在源文件旁: `<源名>.md` / `.html` / `.json` / `.audit.json` / `<源名>.assets/`。
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { EXTRACT_MODES, IMAGE_INPUTS, extractionKind } from "../shared/extract-formats.js";
import { textSourceKind } from "../shared/workshop-formats.js";
import { cleanChapterTitle, joinContinuationLines, joinSplitCodeFences, normalizeCjkRadicals, normalizeDollarMathDelimiters, normalizeSupMarkup, repairOcrMathSymbols, repairOcrQuoteGlyphs, splitMarkdownChapters, stripCodeLineNumbers, stripOcrUnderline, unwrapProseFences } from "../shared/markdown-fix.js";
import { normalizeReferenceSectionsMarkdown } from "../shared/reference-format.js";
import { tocKey, tocLevel } from "../shared/printed-toc.js";
import { blocksFromDoc, blocksToMarkdown, cleanFootnoteText } from "./formula-html.js";
import { rewriteHtmlMath } from "./html-math.js";
import { buildTextDoc, createPdfTextReader, writeTextProducts } from "./pdf-text.js";
import { docvortexPython, imageToPdf, imagesToPdf } from "./image-pdf.js";
import { removeTextSourceBridge, writeTextSourceBridge } from "./docvortex.js";
import { removeFile, removeTree } from "./paths.js";
import { mergeBlocksWithTextLayer, restoreMissingReferenceEntries } from "./text-merge.js";
import { createTextLayerReader } from "./text-layer.js";
import { resolveLocalBackend } from "./mineru-local.js";
import { pdfToolArgs, pdfToolScriptCommand, resolveMineruLocalUrl } from "./workshop-formula.js";

export { EXTRACT_MODES, IMAGE_INPUTS, extractionKind };
export { docvortexPython, imageToPdf, imagesToPdf } from "./image-pdf.js";
export { splitMarkdownChapters, stripCodeLineNumbers, unwrapProseFences, joinSplitCodeFences } from "../shared/markdown-fix.js";

function replaceAll(text, from, to) {
  return String(text).split(from).join(to);
}

function uniquePath(target, exists = (candidate) => fs.existsSync(candidate)) {
  if (!exists(target)) return target;
  const ext = path.extname(target);
  const base = target.slice(0, target.length - ext.length);
  let index = 1;
  while (exists(`${base} (${index})${ext}`)) index += 1;
  return `${base} (${index})${ext}`;
}

// MinerU 的 markdown / html 写作器会丢掉 code 块的 caption(实测是正文前半段):
// 用同目录的 Doc JSON 把 caption 补回对应围栏内,再交给 unwrapProseFences 拆回完整段落。
export function patchMarkdownCaptions(markdown, blocks) {
  let out = String(markdown || "");
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (String(block?.type || "") !== "code") continue;
    const caption = String(block.caption || "").trim();
    const content = String(block.content ?? block.code ?? "").trim();
    if (!caption || content.length < 20) continue;
    const anchor = content.split("\n")[0].trim().slice(0, 40);
    if (anchor.length < 20) continue;
    if (out.includes(caption)) continue;
    const index = out.indexOf(anchor);
    if (index < 0) continue;
    out = `${out.slice(0, index)}${caption}\n${out.slice(index)}`;
  }
  return out;
}

// 递归拷贝目录(资产目录合并用;直接 copyFile,不依赖 fs.cpSync 的版本)。
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(source, target);
    else fs.copyFileSync(source, target);
  }
}

// pdf_tool 的产物(<stem>_doc.md / .html / .json / _audit.json + mineru/ 资产)
// → §7 约定(<源名>.md / .html / .json / .audit.json / <源名>.assets/)。
// MinerU 的脚注(`page_footnote`)在转成 Doc JSON 时会被上游丢掉,但它的
// `*_content_list.json` 里还留着。这里把脚注捞回来,附在成品末尾的「注释」一节
// (正文里的 ①② 标记与这里一一对应,不再丢注解)。
export function collectPageFootnotes(workDir) {
  const notes = [];
  const seen = new Set();
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!/_content_list\.json$/i.test(entry.name)) continue;
      let list = [];
      try {
        list = JSON.parse(fs.readFileSync(full, "utf8"));
      } catch {
        continue;
      }
      // 分块目录形如 0001-0200:页码要加上起始偏移(索引从 1 开始)。
      const chunk = path.basename(path.dirname(full)).match(/^(\d+)-(\d+)$/);
      const offset = chunk ? Number(chunk[1]) - 1 : 0;
      for (const block of Array.isArray(list) ? list : []) {
        if (!/(?:page_)?footnote$/i.test(String(block?.type || ""))) continue;
        const text = String(block?.text || "").replace(/\s*\n\s*/g, " ").trim();
        if (!text || seen.has(text)) continue;
        seen.add(text);
        notes.push({ page: (Number(block?.page_idx) || 0) + 1 + offset, text });
      }
    }
  };
  walk(workDir);
  return notes.sort((a, b) => a.page - b.page);
}

// 把脚注接到 Markdown 末尾(已有「注释」一节、或该条脚注已经在稿子里,就不重复加)。
// pdf_tool 新版会把脚注直接写进 md(引用块 + 页码),老版本才需要这里兜底。
export function appendFootnotes(markdown, notes) {
  const text = String(markdown || "");
  const list = Array.isArray(notes) ? notes : [];
  if (!list.length || /^#{1,6}\s*注释\s*$/m.test(text)) return text;
  const compact = text.replace(/\s+/g, "");
  const missing = list.filter((note) => {
    const noteText = String(note?.text || "").replace(/\s+/g, "");
    if (!noteText) return false;
    // 拿前 24 个字判断:上游写进 md 时可能补了页码/标点。
    const probe = noteText.slice(0, 24);
    return probe.length < 6 || !compact.includes(probe);
  });
  if (!missing.length) return text;
  const body = missing
    .map((note) => ({ ...note, text: cleanFootnoteText(String(note.text || "").replace(/\s*\n\s*/g, " ").trim()) }))
    .filter((note) => note.text)
    .map((note) => `> ${note.text}`)
    .join("\n\n");
  if (!body) return text;
  return `${text.replace(/\s*$/, "")}\n\n## 注释\n\n${body}\n`;
}

// MinerU keeps a printed contents page as a structured `index` block in
// content_list.json, but pdf_tool's Doc JSON conversion currently drops that
// block type. Read the index blocks directly so a scanned book's own TOC is
// still available as an upstream source. This is generic: root and chunked
// content lists, `index` and `list/sub_type=toc` shapes.
const TOC_BACK_MATTER_RE = /^(?:附录|参考书目|参考文献|索引|后记|译后记|出版说明|致谢|前言|序言|序|结局|尾声|结语|结束语|终章|注释|尾注|脚注|章注)(?=$|[\s:：]|[\u3400-\u9fff])/;
const TOC_CHAPTER_RE = /^(?:第\s*[0-9零〇一二三四五六七八九十百千两]{1,4}\s*[章篇部卷节]|(?:chapter|part)\s+[0-9ivxlc]+)/i;

function mineruContentListFiles(workDir) {
  const mineru = path.join(String(workDir || ""), "mineru");
  const files = [];
  const root = path.join(mineru, "content_list.json");
  if (fs.existsSync(root)) files.push(root);
  const chunks = path.join(mineru, "chunks");
  try {
    for (const entry of fs.readdirSync(chunks, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(chunks, entry.name, "content_list.json");
      if (fs.existsSync(candidate)) files.push(candidate);
    }
  } catch { /* no chunked MinerU output */ }
  return files;
}

function parseMineruTocItem(raw) {
  let line = String(
    typeof raw === "string" ? raw : (raw?.text ?? raw?.title ?? ""),
  ).replace(/^\s*[-*•·?]\s*/, "").trim();
  if (!line) return null;
  let page = 0;
  // OCR printed TOCs often miss the space before the page number or use a
  // single ellipsis (`结局审判 …107`), and some entries lose the page number
  // entirely (`第四章 争斗`). Every list item in an index block is still a TOC
  // entry, so only strip a trailing page when one is actually present.
  const leader = line.match(/^(.*?)\s*(?:[.…·_\-]+\s*)+\s*(\d{1,4})\s*$/);
  if (leader && leader[1].trim()) {
    line = leader[1].trim();
    page = Number(leader[2]) || 0;
  } else {
    const trailing = line.match(/^(.*?)\s+(\d{1,4})\s*$/);
    if (trailing && trailing[1].trim()) {
      line = trailing[1].trim();
      page = Number(trailing[2]) || 0;
    }
  }
  const label = cleanChapterTitle(line).replace(/[\s.…·_\-]+$/, "").trim();
  if (!label) return null;
  const key = tocKey(label);
  if (!key) return null;
  return { label, key, page };
}

function collectMineruIndexBlocks(contents) {
  const indexBlocks = [];
  for (const blocks of Array.isArray(contents) ? contents : []) {
    for (const block of Array.isArray(blocks) ? blocks : []) {
      const type = String(block?.type || "").toLowerCase();
      const subType = String(block?.sub_type || block?.subtype || "").toLowerCase();
      if (type !== "index" && !(type === "list" && /(?:toc|contents|目录)/i.test(subType))) continue;
      const lines = [];
      for (const item of Array.isArray(block?.list_items) ? block.list_items : []) {
        const parsed = parseMineruTocItem(item);
        if (parsed) lines.push(parsed);
      }
      if (lines.length) {
        const pageIdx = Number(block?.page_idx);
        indexBlocks.push({ pageIdx: Number.isFinite(pageIdx) ? pageIdx : NaN, lines });
      }
    }
  }
  return indexBlocks;
}

function mineruTocEntriesFromIndexBlocks(indexBlocks) {
  if (!indexBlocks.length) return [];
  // A book can also have an alphabetical back-of-book index. Keep the earliest
  // consecutive index cluster (the printed contents pages) and ignore later
  // index blocks unless the upstream gives no page positions at all.
  const paged = indexBlocks.filter((block) => Number.isFinite(block.pageIdx));
  let selected = indexBlocks;
  if (paged.length) {
    const sorted = [...paged].sort((left, right) => left.pageIdx - right.pageIdx);
    const clusters = [];
    let current = [];
    for (const block of sorted) {
      if (!current.length || block.pageIdx - current[current.length - 1].pageIdx <= 5) current.push(block);
      else {
        clusters.push(current);
        current = [block];
      }
    }
    if (current.length) clusters.push(current);
    selected = clusters[0] || [];
  }
  const seen = new Set();
  const entries = [];
  for (const item of selected.flatMap((block) => block.lines)) {
    if (!item?.key || seen.has(item.key)) continue;
    seen.add(item.key);
    entries.push({ ...item, level: tocLevel(item.label) });
  }
  if (!entries.length) return [];
  // MinerU's index items are normally flat. Once a chapter-level entry has
  // appeared, unnumbered following entries are its sections; numbered entries
  // keep their own depth. Preface/appendix entries stay top-level.
  let afterChapter = false;
  return entries.map((entry) => {
    const label = String(entry.label || "").trim();
    if (TOC_CHAPTER_RE.test(label)) {
      afterChapter = true;
      return { ...entry, level: 1 };
    }
    if (TOC_BACK_MATTER_RE.test(label)) {
      afterChapter = false;
      return { ...entry, level: 1 };
    }
    return { ...entry, level: afterChapter ? 2 : entry.level || 1 };
  });
}

export function parseMineruTocBlocks(blocks) {
  return mineruTocEntriesFromIndexBlocks(collectMineruIndexBlocks([blocks]));
}

export function collectMineruTocEntries(workDir) {
  const files = mineruContentListFiles(workDir);
  const contents = [];
  for (const file of files) {
    try {
      const blocks = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(blocks)) contents.push(blocks);
    } catch {
      // Ignore unreadable/partial content_list files.
    }
  }
  const all = mineruTocEntriesFromIndexBlocks(collectMineruIndexBlocks(contents));
  if (all.length) return all;
  return [];
}

// 上游(pdf_tool)给的目录条目:Doc JSON 里带 page_role:"toc" 的页 + toc_entries。
// 有上游条目就直接用;只有上游没有 toc_entries 时,才读 MinerU content_list 的 index
// 兜底(上游修好前/旧产物)。不要先合并兜底再按 key 去重,否则同名章/节会被吃掉。
export function collectUpstreamTocEntries(docPath) {
  try {
    if (!docPath || !fs.existsSync(docPath)) return [];
    const doc = JSON.parse(fs.readFileSync(docPath, "utf8"));
    const entries = [];
    for (const page of Array.isArray(doc?.pages) ? doc.pages : []) {
      const list = Array.isArray(page?.toc_entries) ? page.toc_entries : null;
      if (!list) continue;
      for (const item of list) {
        const label = String(item?.title ?? item?.label ?? "").trim();
        if (!label) continue;
        entries.push({
          label,
          key: tocKey(label),
          page: Number(item?.page) || 0,
          // 印刷目录里「结局/注释/参考书目」是正文后的独立部分；即使上游把
          // 它们标成 level 2，也不要挂到上一章下面。
          level: TOC_BACK_MATTER_RE.test(label) ? 1 : (Number(item?.level) > 0 ? Math.min(Number(item.level), 3) : tocLevel(label)),
        });
      }
    }
    // pdf_tool 现在会直接产出页级 toc_entries;它比从 content_list 兜底解析准,
    // 也保留同名章/节。只有旧产物完全没有 toc_entries 时才走 MinerU 兜底。
    const mineruEntries = collectMineruTocEntries(path.dirname(docPath));
    if (entries.length) {
      // 有些扫描书的上游 toc_entries 只有“封面/书名/版权/目录/正文”几条通用项,
      // 真正的章节目录在 MinerU 的 index 块里；这时用 index 兜底。
      const chapterLike = (list) => list.some((entry) => /^第\s*[0-9０-９〇零一二三四五六七八九十百]{1,4}\s*[章节篇卷部讲]|^(?:chapter|part)\s+/i.test(String(entry?.label || "")));
      if (!chapterLike(entries) && chapterLike(mineruEntries) && mineruEntries.length > entries.length) return mineruEntries;
      return entries;
    }
    return mineruEntries;
  } catch {
    return [];
  }
}

// 上游(pdf_tool e0bc735)把「页首被截断的半句」标成 continuation:true 并降级为正文。
// 取出这些块的文字,用来把它们接回上一段(md 里它们现在是独立段落)。
export function collectContinuations(docPath) {
  try {
    if (!docPath || !fs.existsSync(docPath)) return [];
    const doc = JSON.parse(fs.readFileSync(docPath, "utf8"));
    const out = [];
    for (const page of Array.isArray(doc?.pages) ? doc.pages : []) {
      for (const block of Array.isArray(page?.blocks) ? page.blocks : []) {
        const text = String(block?.text ?? "").replace(/\s*\n\s*/g, " ").trim();
        if (block?.continuation === true && text) out.push(text);
      }
    }
    return out;
  } catch {
    return [];
  }
}

// 页眉/页脚图片的块类型不一定一致(同一 logo 可能被标 header 或 image)。
// 用 MinerU 的 middle_json:与任意页 header/footer 的 normalized bbox 高度重合的
// image 块,按家具图丢弃;正常插图不会和页眉框重合。
export function collectHeaderImages(workDir) {
  try {
    const file = path.join(String(workDir || ""), "mineru", "middle_json.json");
    if (!fs.existsSync(file)) return [];
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const pages = Array.isArray(doc?.pages) ? doc.pages : [];
    const furniture = [];
    for (const page of pages) {
      for (const block of Array.isArray(page?.blocks) ? page.blocks : []) {
        if (["header", "footer", "page_number", "page_footnote"].includes(String(block?.type || "")) && Array.isArray(block?.bbox)) {
          furniture.push(block.bbox);
        }
      }
    }
    if (!furniture.length) return [];
    const overlap = (a, b) => {
      const width = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
      const height = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
      const inter = width * height;
      const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
      const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
      return inter / Math.max(1e-9, Math.min(areaA, areaB));
    };
    const out = new Set();
    for (const page of pages) {
      for (const block of Array.isArray(page?.blocks) ? page.blocks : []) {
        if (String(block?.type || "") !== "image" || !Array.isArray(block?.bbox)) continue;
        if (!furniture.some((box) => overlap(block.bbox, box) >= 0.75)) continue;
        const paths = [];
        if (block?.image_path) paths.push(block.image_path);
        for (const item of Array.isArray(block?.content) ? block.content : []) {
          if (item?.image_path) paths.push(item.image_path);
        }
        for (const item of paths) out.add(String(item));
      }
    }
    return [...out];
  } catch {
    return [];
  }
}

// MinerU 4.x 写 zip 时先落到 `.${pdf.stem}` 临时目录。文件名在扩展名前带
// 尾随空格/点（如 `Paper .pdf`）时，Windows 创建目录会吞掉尾随字符，随后
// 写入 `.stem\markdown.md` 就报 FileNotFoundError。过长的文件名还会让
// `.stem\images\page_999_equation_999.jpg` 超过 Windows 260 字符路径上限。
// 给这类源文件复制一份安全的临时副本交给 pdf_tool，产物仍按调用方的目标名字回收。
export function pdfToolInputPlan(source, { outDir = "" } = {}) {
  const base = path.basename(String(source || ""));
  const ext = path.extname(base) || ".pdf";
  const rawStem = base.slice(0, base.length - ext.length);
  let stem = rawStem.replace(/[.\s]+$/u, "") || "source";
  if (outDir) {
    // pdf_tool/MinerU 的临时目录是 <outDir>/mineru/out/.<stem>，里面还会写
    // images/page_999_equation_999.jpg 等文件；给完整路径预留 222 字符预算
    // 后，剩余空间才是 stem 的最大长度（至少保留 16 个字符便于辨认）。
    const tempRoot = path.join(String(outDir), "mineru", "out");
    const maxStem = Math.max(16, 222 - tempRoot.length);
    const chars = Array.from(stem);
    if (chars.length > maxStem) {
      stem = chars.slice(0, maxStem).join("").replace(/[.\s]+$/u, "") || "source";
    }
  }
  return { stem, needsStage: stem !== rawStem };
}

export function stagePdfToolSource(source, stagingDir, plan = pdfToolInputPlan(source)) {
  if (!plan.needsStage) return { source, stem: plan.stem, staged: "" };
  fs.mkdirSync(stagingDir, { recursive: true });
  const ext = path.extname(source) || ".pdf";
  const staged = path.join(stagingDir, `${plan.stem}${ext}`);
  fs.copyFileSync(source, staged);
  return { source: staged, stem: plan.stem, staged };
}

export function adoptPdfToolOutputs(outDir, name, { renameAssets = true, sourceName = name } = {}) {
  const files = {};
  // caption 补全用的块列表(pdf_tool 的 Doc JSON,读不到就算了)。
  let blocks = [];
  try {
    const docPath = path.join(outDir, `${sourceName}_doc.json`);
    if (fs.existsSync(docPath)) blocks = blocksFromDoc(JSON.parse(fs.readFileSync(docPath, "utf8")));
  } catch { blocks = []; }
  const moves = [
    ["_doc.md", "md"],
    ["_doc.html", "html"],
    ["_doc.json", "json"],
    ["_audit.json", "audit"],
  ];
  const assetsFrom = path.join(outDir, "mineru");
  const assetsTo = path.join(outDir, `${name}.assets`);
  let assetPrefix = "mineru/";
  if (renameAssets && fs.existsSync(assetsFrom)) {
    try {
      if (fs.existsSync(assetsTo)) {
        // 同一份源提取过多次:目标 assets 目录已经在了(MinerU 每次的图名是内容哈希,
        // 可能和上次不同),把这次的新图并进去,否则 <源名>.assets/... 的链接会指空。
        copyDir(assetsFrom, assetsTo);
        removeTree(assetsFrom);
      } else {
        fs.renameSync(assetsFrom, assetsTo);
      }
      assetPrefix = `${name}.assets/`;
    } catch { assetPrefix = "mineru/"; }
  }
  for (const [suffix, key] of moves) {
    const from = path.join(outDir, `${sourceName}${suffix}`);
    if (!fs.existsSync(from)) continue;
    const ext = suffix === "_audit.json" ? ".audit.json" : path.extname(suffix);
    const to = uniquePath(path.join(outDir, `${name}${ext}`));
    try { fs.renameSync(from, to); } catch { continue; }
    if (key === "md" || key === "html" || key === "json") {
      try {
        const text = fs.readFileSync(to, "utf8");
        let fixed = replaceAll(text, "mineru/", assetPrefix);
        // 提取工具偶尔把正文段落判成代码块(md 里是无语言围栏),caption 还会被写作器丢掉:
        // 先按 Doc JSON 补回 caption,再把「假代码块」拆回段落,便于阅读与再排版。
        if (key === "md") {
          fixed = patchMarkdownCaptions(fixed, blocks);
          fixed = unwrapProseFences(fixed);
          // MinerU 按页切块:跨页的程序会变成两段围栏,这里并回一段。
          fixed = joinSplitCodeFences(fixed);
          // PDF 页边的行号会被当成代码正文(`22 memset(...)`):合并之后再去掉。
          fixed = stripCodeLineNumbers(fixed);
          // 上游转 Doc JSON 时丢了脚注,从 MinerU 的 content_list 里捞回来。
          fixed = appendFootnotes(fixed, collectPageFootnotes(outDir));
          // R2:上游标了 continuation 的半句接回上一段。
          fixed = joinContinuationLines(fixed, collectContinuations(path.join(outDir, `${sourceName}_doc.json`)));
        }
        if (fixed !== text) fs.writeFileSync(to, fixed, "utf8");
      } catch { /* leave as-is */ }
    }
    files[key] = to;
  }
  return files;
}

// 外部命令执行(spawn 可注入,便于单测)。
export function runExtractCommand(command, args, { cwd, env, signal, timeoutMs = 30 * 60_000, log = () => {}, spawnImpl = spawn } = {}) {  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, { cwd: cwd || undefined, env: env ? { ...process.env, ...env } : undefined, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message || error) });
      return;
    }
    let out = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      try { child.kill(); } catch { /* gone */ }
      finish({ ok: false, cancelled: true, error: "任务已取消" });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish({ ok: false, error: `提取超时（${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk) => { out += chunk; });
    child.stderr?.on("data", (chunk) => { out += chunk; });
    child.on("error", (error) => finish({ ok: false, error: String(error?.message || error) }));
    child.on("close", (code) => {
      if (code !== 0) log("extract command failed", code, out.trim().slice(-200));
      finish({ ok: code === 0, error: code === 0 ? "" : (out.trim().split("\n").filter(Boolean).pop() || `退出码 ${code}`) });
    });
  });
}

// 图片 → 单页 PDF、多图 → PDF 的实现移到 image-pdf.js，供格式转换与内容提取共用。
// 提取产物的复用标记(MinerU 慢且计费):源文件 + 模式 + 模型一致才复用。
// 文本型再多比一个产物版本:提取器行为变了(如新增图的裁剪)就别复用旧产物。
const EXTRACT_VERSION = 2;
// Bump when the text-layer merge behavior changes; old merged.md caches must be
// rebuilt once, otherwise a fix is invisible for files already extracted.
// 2: rebuild after the old parallel-symbol splitter could corrupt words.
// 3: removed speculative missing-parallel-mark insertion from extraction.
// 4: unwrap MinerU double-wrapped inline math delimiters (`$$x$ text$`).
// 5: restore circled figure-step labels inside formulas from the PDF text layer.
// 6: restore numbered reference entries MinerU dropped using the PDF text layer.
// 7: same recovery for bracketed ([N], N]) bibliographies and trailing biographies.
export const MERGE_VERSION = 7;

// Twenty-volume scans (5,000+ pages, 29 MinerU chunks) take far longer than the
// old 30-minute cap. The chunk cache is resumable, so a generous ceiling costs
// nothing while removing the "解析一小时、结果全丢" failure.
export const EXTRACT_TIMEOUT_MS = 4 * 60 * 60_000;

function readMergeVersion(workDir) {
  try {
    return Number(fs.readFileSync(path.join(workDir, "merge-version.txt"), "utf8")) || 0;
  } catch {
    return 0;
  }
}

function writeMergeVersion(workDir) {
  try {
    fs.writeFileSync(path.join(workDir, "merge-version.txt"), String(MERGE_VERSION), "utf8");
  } catch { /* the cache marker is optional */ }
}

export function extractMarkPath(cacheRoot, source) {
  const root = String(cacheRoot || "");
  if (!root) return "";
  const key = crypto.createHash("sha1").update(path.resolve(String(source))).digest("hex").slice(0, 16);
  return path.join(root, "marks", `${key}.json`);
}

export function readExtractMark(cacheRoot, source, { mode, model, stat }) {
  const file = extractMarkPath(cacheRoot, source);
  if (!file || !fs.existsSync(file)) return null;
  try {
    const mark = JSON.parse(fs.readFileSync(file, "utf8"));
    if (mark.mode !== mode || mark.model !== model) return null;
    // 文本型的产物格式随提取器一起演进(如新增图的裁剪):版本对不上就不再复用。
    if (mode === "text" && Number(mark.version || 1) !== EXTRACT_VERSION) return null;
    if (Number(mark.size) !== stat.size || Number(mark.mtimeMs) !== Math.round(stat.mtimeMs)) return null;
    const outputs = mark.outputs || {};
    if (!outputs.md || !Object.values(outputs).every((entry) => fs.existsSync(entry))) return null;
    return outputs;
  } catch {
    return null;
  }
}

export function writeExtractMark(cacheRoot, source, { mode, model, stat, outputs }) {
  const file = extractMarkPath(cacheRoot, source);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      source: path.resolve(String(source)),
      mode,
      model,
      version: EXTRACT_VERSION,
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      outputs,
      at: new Date().toISOString(),
    }, null, 2), "utf8");
  } catch { /* 标记写不了不影响提取 */ }
}

// pdf_tool 的 Doc JSON + PDF 文字层 → 互补后的 Markdown(正文逐字、公式 LaTeX)。
// 拿不到文字层(扫描件 / 没装 PyMuPDF)或定位失败时返回 "",调用方保留 MinerU 产物。
export async function mergePdfMarkdown({ docPath, source, python = "python", workDir = "", signal, textLayer = null, settings = {}, assetPrefix = "", log = () => {} } = {}) {
  if (!textLayer || !docPath || !fs.existsSync(docPath)) return "";
  try {
    const doc = JSON.parse(fs.readFileSync(docPath, "utf8"));
    // 文本型产物(engine=fitz-text)本身就是文字层提取的结果:再合一次只会把它改坏
    // (实测会把「（CSP-J1）」这类全角括号吃掉)。直接跳过,复用原产物。
    if (String(doc?.source?.engine || "") === "fitz-text") {
      log("text layer merge skipped: doc already comes from the text layer");
      return "";
    }
    const blocks = blocksFromDoc(doc);
    const layer = await textLayer.read(source, { python, workDir, signal, settings });
    if (!layer.ok) {
      log("text layer skipped", layer.error);
      return "";
    }
    const markdown = restoreMissingReferenceEntries(
      blocksToMarkdown(mergeBlocksWithTextLayer(blocks, layer.pages, { log })),
      layer.pages,
    );
    return assetPrefix ? markdown.split("mineru/").join(assetPrefix) : markdown;
  } catch (error) {
    log("merged markdown failed", String(error?.message || error));
    return "";
  }
}

// 供向导调用:把任意来源转成 Markdown(中间产物放缓存目录,用户无感)。
export async function extractMarkdown(source, { kind, settings = {}, docvortex, workDir, signal, log = () => {}, spawnImpl = spawn, textLayer = null, refresh = false, engine = null, report = null } = {}) {
  const rawSource = String(source || "");
  let sourceStat = null;
  try { sourceStat = fs.statSync(rawSource); } catch { /* reported below */ }
  if (!sourceStat?.isFile()) {
    // A library folder / empty path is not a book source. Converting a folder
    // with DocVortex produced the confusing "No module named docvortex.__main__".
    return { ok: false, error: `书稿路径不是文件：${rawSource || "(空)"}` };
  }
  // A .pdf is always pdf_tool/MinerU, even if a caller passed a different kind.
  const resolvedKind = /\.pdf$/i.test(rawSource) ? "pdf" : (extractionKind(rawSource) || kind || "");
  log("extract: kind", resolvedKind || "(unknown)", path.basename(rawSource));
  // 提取产物里的「假代码块」(MinerU 把正文段落包进围栏)按段落还原,公式才会渲染。
  const repairMarkdown = (text) => {
    // Kangxi radicals and OCR underline markup first: they break TOC detection
    // ("⽬錄" != "目錄"), note matching and search.
    let cleaned = normalizeCjkRadicals(text);
    cleaned = stripOcrUnderline(cleaned);
    cleaned = normalizeSupMarkup(cleaned);
    cleaned = unwrapProseFences(cleaned);
    cleaned = joinSplitCodeFences(cleaned);
    cleaned = stripCodeLineNumbers(cleaned);
    cleaned = normalizeDollarMathDelimiters(cleaned);
    cleaned = repairOcrMathSymbols(cleaned);
    cleaned = repairOcrQuoteGlyphs(cleaned);
    cleaned = normalizeReferenceSectionsMarkdown(cleaned);
    return cleaned;
  };
  const readMarkdown = (file) => {
    const raw = fs.readFileSync(file, "utf8");
    const cleaned = repairMarkdown(raw);
    if (cleaned !== raw) log("markdown code fences repaired", path.basename(file));
    return cleaned;
  };
  if (resolvedKind === "pdf") {
    const target = pdfToolScriptCommand(settings);
    if (target.error) return { ok: false, error: target.error };
    fs.mkdirSync(workDir, { recursive: true });
    const toolInputPlan = pdfToolInputPlan(source, { outDir: workDir });
    const stem = toolInputPlan.stem;
    const mergedPath = path.join(workDir, "merged.md");
    const docCandidates = [path.join(workDir, `${stem}_doc.json`), path.join(workDir, `${stem}.json`)];
    const extractModeKey = `${String(settings.extractMode || "auto").trim() || "auto"}:${String(settings.mineruSource || "").trim().toLowerCase()}`;
    const extractModeMark = path.join(workDir, "extract-mode.txt");
    let cachedExtractMode = "";
    try {
      cachedExtractMode = fs.readFileSync(extractModeMark, "utf8").trim();
    } catch { /* 老缓存没有解析方式标记 */ }
    const explicitMode = !/^auto:?$/i.test(extractModeKey);
    const modeStale = explicitMode && cachedExtractMode !== extractModeKey;
    if (modeStale) log("extract: parsing mode changed, ignoring cached markdown", `${cachedExtractMode || "(default)"} -> ${extractModeKey}`);
    const fresh = (file) => {
      try {
        return fs.existsSync(file) && fs.statSync(file).mtimeMs >= fs.statSync(source).mtimeMs - 1000;
      } catch {
        return false;
      }
    };
    // 复用:上次提取的合并稿还在缓存目录(且比 PDF 新)就直接用——MinerU 慢且计费。
    // 例外:引擎升级过(版本变了)就不能复用,否则新提取器的修复永远看不到。
    let engineVersion = "";
    if (engine && String(settings.engineUrl || "").trim()) {
      try {
        const health = await engine.health(settings);
        engineVersion = String(health?.data?.engineVersion || "").trim();
      } catch { /* 探测失败不挡提取,退回本机 */ }
    }
    const versionMark = path.join(workDir, "engine-version.txt");
    let cachedVersion = "";
    try {
      cachedVersion = fs.readFileSync(versionMark, "utf8").trim();
    } catch { /* 老缓存没有版本标记 */ }
    const engineStale = Boolean(engine && String(settings.engineUrl || "").trim())
      && (engineVersion ? cachedVersion !== engineVersion : cachedVersion !== "local");
    if (engineStale) log("extract: engine changed, ignoring cached markdown", `${cachedVersion || "(none)"} -> ${engineVersion || "local"}`, engineVersion ? "" : "(health unavailable)");
    const mergeStale = readMergeVersion(workDir) !== MERGE_VERSION;
    if (mergeStale && !refresh) log("extract: merge version changed, rebuilding cached markdown", `${readMergeVersion(workDir)} -> ${MERGE_VERSION}`);
    if (!refresh && !engineStale && !mergeStale && !modeStale && fresh(mergedPath) && docCandidates.some(fresh)) {
      log("extract: reuse cached merged markdown", mergedPath);
      const cachedRaw = fs.readFileSync(mergedPath, "utf8");
      // 老缓存里没有脚注(上游 Doc JSON 丢了这个类型):复用顺手补上,缓存自愈。
      let cachedText = appendFootnotes(cachedRaw, collectPageFootnotes(workDir));
      cachedText = repairMarkdown(cachedText);
      // R2:上游标了 continuation 的半句接回上一段(老缓存里没有标记就什么都不做)。
      cachedText = joinContinuationLines(cachedText, collectContinuations(docCandidates.find(fresh)));
      if (cachedText !== cachedRaw) fs.writeFileSync(mergedPath, cachedText, "utf8");
      return { ok: true, markdown: cachedText, path: mergedPath, tocEntries: collectUpstreamTocEntries(docCandidates.find(fresh)), headerImages: collectHeaderImages(workDir) };
    }
    // refresh = 忽略缓存重新提取:连 Doc JSON 也不复用,真的再跑一次上游。
    const cachedDoc = refresh || engineStale || modeStale ? undefined : docCandidates.find(fresh);
    const stagedInput = cachedDoc ? null : stagePdfToolSource(source, workDir, toolInputPlan);
    const toolSource = stagedInput?.source || source;
    try {
    if (!cachedDoc) {
      // 引擎优先(可独立部署):pdf_tool 与 MinerU 凭据都在引擎侧配置;失败再回退本机 checkout。
      const viaEngine = engine && String(settings.engineUrl || "").trim()
        ? await engine.runJob(settings, "extract", {
          source: toolSource,
          outDir: workDir,
          mode: String(settings.extractMode || "auto"),
          formats: "json,md,html",
          model: String(settings.mineruModel || "").trim() || "vlm",
          mineruSource: ["local", "cloud"].includes(String(settings.mineruSource || "").trim().toLowerCase())
            ? String(settings.mineruSource || "").trim().toLowerCase()
            : "",
          refresh: refresh === true,
          timeoutMs: EXTRACT_TIMEOUT_MS,
        }, { signal, timeoutMs: EXTRACT_TIMEOUT_MS + 120_000, onProgress: (progress) => report?.({ label: progress.label || "书稿引擎解析中…" }) })
        : null;
      if (viaEngine?.ok) {
        log("extract: pdf_tool via engine");
        // 记下这次产物是哪个引擎版本出的;升级后版本对不上就重新提取。
        try {
          fs.writeFileSync(versionMark, engineVersion || "", "utf8");
        } catch { /* 标记写不了不影响提取 */ }
      } else {
        if (viaEngine?.cancelled) return { ok: false, cancelled: true, error: "任务已取消" };
        if (viaEngine?.timedOut) {
          return { ok: false, error: "解析超时：已完成的分块已缓存，重试会从断点继续（当前上限 4 小时）。" };
        }
        if (viaEngine) log("extract: engine failed, falling back to local pdf_tool", viaEngine.error);
        // 交给 pdf_tool 前先去掉页眉页脚 / 页码 / 水印。
        const backend = await resolveLocalBackend(settings);
        const requestedSource = String(settings.mineruSource || "").trim().toLowerCase();
        const args = pdfToolArgs(target.script, {
          source: toolSource,
          outDir: workDir,
          model: String(settings.mineruModel || "").trim() || "vlm",
          mineruSource: backend.wantLocal ? "local" : requestedSource === "cloud" ? "cloud" : "",
        });
        const modeIndex = args.indexOf("--mode");
        if (modeIndex >= 0) args[modeIndex + 1] = String(settings.extractMode || "auto");
        const formatsIndex = args.indexOf("--formats");
        if (formatsIndex >= 0) args[formatsIndex + 1] = "json,md,html";
        else args.push("--formats", "json,md,html");
        if (refresh) args.push("--force");
        const token = String(settings.mineruToken || "").trim()
          || String(process.env.MINERU_API_KEY || process.env.MINERU_TOKEN || "").trim();
        if (requestedSource === "cloud" && !token) {
          return { ok: false, error: "使用云端 MinerU 需要凭据：请先在「设置 → 书坊 → MinerU 凭据」中填写，或改用本地 MinerU。" };
        }
        // MINERU_LOCAL_URL 显式给(可能空):挡掉父进程继承来的死地址。
        const env = { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", MINERU_LOCAL_URL: backend.url };
        if (token) env.MINERU_API_KEY = token;
        if (backend.exe) env.MINERU_LOCAL_CMD = backend.exe;
        const result = await runExtractCommand(target.command, args, {
          cwd: target.cwd,
          env,
          signal,
          log,
          spawnImpl,
          timeoutMs: EXTRACT_TIMEOUT_MS,
        });
        if (!result.ok) return { ok: false, error: result.error };
        // 本机 pdf_tool 产出的缓存:标记 local,引擎探测失败时不再反复重跑。
        try {
          fs.writeFileSync(versionMark, "local", "utf8");
        } catch { /* 标记写不了不影响提取 */ }
      }
    } else {
      log("extract: reuse cached doc json", cachedDoc);
    }
    } finally {
      if (stagedInput?.staged) {
        try { removeFile(stagedInput.staged); } catch { /* temporary copy */ }
      }
    }
    try {
      fs.writeFileSync(extractModeMark, extractModeKey, "utf8");
    } catch { /* 标记写不了不影响提取 */ }
    const files = adoptPdfToolOutputs(workDir, stem, { renameAssets: false });
    const docPath = files.json || cachedDoc;
    if (!files.md && !docPath) return { ok: false, error: "提取完成但没有找到 Markdown 产物" };
    // 文字层互补:正文逐字取 PDF 文字层(补 MinerU 丢的字),公式仍是 LaTeX。
    const merged = docPath ? await mergePdfMarkdown({
      docPath,
      source,
      python: docvortexPython(settings),
      settings,
      workDir,
      signal,
      textLayer,
      log,
    }) : "";
    if (merged) {
      // 脚注在上面两步里都不会出现(上游 Doc JSON 丢了这个类型):写完合并稿再补。
      let withNotes = appendFootnotes(merged, collectPageFootnotes(workDir));
      withNotes = repairMarkdown(withNotes);
      // R2:上游标了 continuation 的半句接回上一段。
      withNotes = joinContinuationLines(withNotes, collectContinuations(docPath));
      fs.writeFileSync(mergedPath, withNotes, "utf8");
      writeMergeVersion(workDir);
      return { ok: true, markdown: withNotes, path: mergedPath, tocEntries: collectUpstreamTocEntries(docPath), headerImages: collectHeaderImages(workDir) };
    }
    if (!files.md) {
      // Products were adopted on an earlier run and only the merge version
      // changed: rebuild from the cached Doc JSON when the text layer is
      // unavailable, so bumping MERGE_VERSION does not break old caches.
      let cached = null;
      try { cached = JSON.parse(fs.readFileSync(docPath, "utf8")); } catch { cached = null; }
      if (!cached) return { ok: false, error: "提取完成但没有找到 Markdown 产物" };
      let extracted = appendFootnotes(blocksToMarkdown(blocksFromDoc(cached)), collectPageFootnotes(workDir));
      extracted = repairMarkdown(extracted);
      extracted = joinContinuationLines(extracted, collectContinuations(docPath));
      if (extracted) fs.writeFileSync(mergedPath, extracted, "utf8");
      writeMergeVersion(workDir);
      return { ok: true, markdown: extracted, path: mergedPath, tocEntries: collectUpstreamTocEntries(docPath), headerImages: collectHeaderImages(workDir) };
    }
    const raw = readMarkdown(files.md);
    // 没有文字层可合并时,也要把这次的结果写回 merged.md:否则下次会命中上一版遗留的合并稿。
    try {
      fs.writeFileSync(mergedPath, raw, "utf8");
      writeMergeVersion(workDir);
    } catch { /* 写不了缓存不影响本次结果 */ }
    return { ok: true, markdown: raw, path: files.md, tocEntries: collectUpstreamTocEntries(docPath), headerImages: collectHeaderImages(workDir) };
  }
  if (!docvortex) return { ok: false, error: "DocVortex 不可用" };
  fs.mkdirSync(workDir, { recursive: true });
  // 图片:先合成单页 PDF 再让 DocVortex 走 OCR(auto 分类不认图片,且它的 convert 只收文档)。
  if (resolvedKind === "image") {
    const pdf = path.join(workDir, "image.pdf");
    const made = await imageToPdf(source, pdf, { python: docvortexPython(settings), signal, log, spawnImpl });
    if (!made.ok) return { ok: false, error: `图片转 PDF 失败：${made.error}（需要 Pillow：pip install pillow）` };
    const out = path.join(workDir, "content.md");
    const result = await docvortex.convert(settings, { source: pdf, format: "markdown", out, parseMode: "ocr", signal });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, markdown: readMarkdown(out), path: out };
  }
  const out = path.join(workDir, "content.md");
  // Markdown / 纯文本 DocVortex 收不了(见 docvortex.js 的 textSourceHtml):先渲染成 HTML。
  let bridge = "";
  try {
    if (textSourceKind(source)) bridge = writeTextSourceBridge(source, { cacheRoot: workDir, log });
    const result = await docvortex.convert(settings, { source: bridge || source, format: "markdown", out, signal });
    if (!result.ok) return { ok: false, error: result.error };
  } finally {
    removeTextSourceBridge(bridge, { log });
  }
  return { ok: true, markdown: readMarkdown(out), path: out };
}

export function registerExtractRunners(workshop, { docvortex, vaultRoot = "", cacheRoot = "", spawnImpl = spawn, textLayer = createTextLayerReader(), pdfText = createPdfTextReader(), engine = null, log = (...args) => console.log(...args) } = {}) {
  const absolute = (raw) => {
    const value = String(raw || "");
    return path.isAbsolute(value) ? value : path.join(vaultRoot, value);
  };

  // 自检:pdf_tool 目录 + DocVortex(+ 是否配置 MinerU 凭据)。
  workshop.register("extract-probe", async ({ payload, signal }) => {
    const settings = payload?.settings || {};
    const target = pdfToolScriptCommand(settings);
    if (target.error) throw new Error(target.error);
    const docvortexResult = await docvortex.probe(settings);
    if (signal.aborted) throw new Error("任务已取消");
    if (!docvortexResult.ok) throw new Error(String(docvortexResult.detail || "DocVortex 不可用"));
    const token = String(settings.mineruToken || "").trim()
      || String(process.env.MINERU_API_KEY || process.env.MINERU_TOKEN || "").trim();
    const localUrl = resolveMineruLocalUrl(settings);
    return {
      output: localUrl ? "pdf_tool + DocVortex + 本地 MinerU" : token ? "pdf_tool + DocVortex + MinerU" : "pdf_tool + DocVortex(PDF 无 MinerU 需文本模型凭据)",
      detail: `pdf_tool · ${path.basename(target.cwd)}`,
    };
  });

  // PDF 提取:文本型走本地确定性提取;其余走 pdf_tool(pdf_to_doc.py)→ 按 §7 改名落回源文件旁。
  workshop.register("extract-pdf", async ({ payload, report, signal }) => {
    const settings = payload?.settings || {};
    const source = absolute(payload?.source);
    if (!fs.existsSync(source)) throw new Error(`源文件不存在：${source}`);
    const mode = String(payload?.mode || "auto");
    const model = String(settings.mineruModel || "").trim() || "vlm";
    // MinerU 的模型是首次使用时才下载(几百 MB~GB),下载期间任务只会停在「解析中」—— 先说清楚。
    if (mode === "mineru") report({ label: "MinerU 解析中(首次用某个模型会先下载,几百 MB~GB;期间会停在这里)" });
    const outDir = path.dirname(source);
    const stem = path.basename(source).replace(/\.[^.]+$/, "");
    const inputPlan = pdfToolInputPlan(source, { outDir });
    const toolStem = inputPlan.stem;
    const stat = fs.statSync(source);
    // 复用:同一份源 + 同样的模式 / 模型已有产物就直接用(MinerU 慢且计费,重跑不再等云端)。
    const cached = readExtractMark(cacheRoot, source, { mode, model, stat });
    // 「忽略缓存重新提取」时跳过复用(上游改了提取行为、脚注/表格修复要用新版跑一遍)。
    if (cached && payload?.refresh !== true) {
      report({ label: "复用已有的提取产物" });
      log("extract: reuse products", cached.md);
      const mergedCache = await mergePdfMarkdown({
        docPath: cached.json,
        source,
        python: docvortexPython(settings),
        settings,
        workDir: outDir,
        signal,
        textLayer,
        log,
        assetPrefix: `${stem}.assets/`,
      });
      if (signal.aborted) throw new Error("任务已取消");
      if (mergedCache) fs.writeFileSync(cached.md, mergedCache, "utf8");
      rewriteHtmlMath(cached.html, { log });
      return { output: cached.md, detail: `Markdown · ${Math.round(fs.statSync(cached.md).size / 1024)} KB`, outputs: cached };
    }
    report({ label: `提取中（${mode}）` });
    // 文本型 PDF:我们自己用 PyMuPDF 确定性提取(先清页眉页脚 / 页码 / 水印,再聚块,
    // 跨页代码块与断句段落合并)——完全本地,不需要 pdf_tool checkout,也不跑 OCR。
    if (mode === "text") {
      report({ label: "本地取文本" });
      const work = path.join(cacheRoot || os.tmpdir(), "pdf-text", `${stem}-${Date.now().toString(36)}`);
      const read = await pdfText.read(source, { python: docvortexPython(settings), workDir: work, signal, engineSettings: settings });
      if (signal.aborted) throw new Error("任务已取消");
      if (!read.ok) throw new Error(`本地取文本失败：${read.error}`);
      const doc = buildTextDoc(read.pages, { source, title: stem, assetPrefix: `${stem}.assets/` });
      if (!doc.pages.length) throw new Error("这份 PDF 没有可提取的文本(扫描件请用「扫描视觉」或「MinerU 云端」)");
      const files = writeTextProducts(doc, {
        outDir,
        stem,
        assets: read.pages.flatMap((page) => (page.figures || []).map((figure) => ({
          name: figure.file,
          path: path.join(work, "assets", String(figure.file || "")),
        }))),
      });
      writeExtractMark(cacheRoot, source, { mode, model, stat, outputs: files });
      return { output: files.md, detail: `Markdown · ${Math.round(fs.statSync(files.md).size / 1024)} KB`, outputs: files };
    }
    // 引擎优先(可独立部署):pdf_tool 与 MinerU 凭据都在引擎侧配置;失败再回退本机 checkout。
    const stagingDir = inputPlan.needsStage ? fs.mkdtempSync(path.join(os.tmpdir(), "qbr-pdf-input-")) : "";
    const stagedInput = stagingDir ? stagePdfToolSource(source, stagingDir, inputPlan) : null;
    const toolSource = stagedInput?.source || source;
    let viaEngine = null;
    try {
    if (engine && String(settings.engineUrl || "").trim()) {
      report({ label: "书稿引擎解析" });
      viaEngine = await engine.runJob(settings, "extract", {
        source: toolSource,
        outDir,
        mode,
        formats: "json,md,html",
        model,
        mineruSource: String(settings.mineruSource || "") === "local" ? "local" : "",
        refresh: payload?.refresh === true,
        timeoutMs: EXTRACT_TIMEOUT_MS,
      }, { signal, timeoutMs: EXTRACT_TIMEOUT_MS + 120_000, onProgress: (progress) => report?.({ label: progress.label || "书稿引擎解析中…" }) });
    }
    if (viaEngine?.ok) {
      log("extract: pdf_tool via engine");
    } else {
      if (viaEngine?.cancelled) throw new Error("任务已取消");
      if (viaEngine?.timedOut) {
        throw new Error("解析超时：已完成的分块已缓存，重试会从断点继续（当前上限 4 小时）。");
      }
      if (viaEngine) log("extract: engine failed, falling back to local pdf_tool", viaEngine.error);
      const target = pdfToolScriptCommand(settings);
      if (target.error) throw new Error(target.error);
      // 交给 pdf_tool 前先去掉页眉页脚 / 页码 / 水印(MinerU 会丢一部分,文本 / vision 模式不会)。
      const args = pdfToolArgs(target.script, { source: toolSource, outDir, model });
      const modeIndex = args.indexOf("--mode");
      if (modeIndex >= 0) args[modeIndex + 1] = mode;
      const formatsIndex = args.indexOf("--formats");
      if (formatsIndex >= 0) args[formatsIndex + 1] = "json,md,html";
      else args.push("--formats", "json,md,html");
      if (payload?.refresh === true) args.push("--force");
      // 凭据 / 本地后端走子进程环境:MINERU_LOCAL_URL 显式给(可能空),挡掉父进程继承来的死地址;
      // PYTHONUTF8/PYTHONIOENCODING 让 pdf_tool(Python)的中文报错按 UTF-8 出来,不在书坊里乱码。
      const token = String(settings.mineruToken || "").trim();
      const backend = await resolveLocalBackend(settings);
      const env = { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", MINERU_LOCAL_URL: backend.url };
      if (token) env.MINERU_API_KEY = token;
      if (backend.exe) env.MINERU_LOCAL_CMD = backend.exe;
      const result = await runExtractCommand(target.command, args, {
        cwd: target.cwd,
        env,
        signal,
        log,
        spawnImpl,
      });
      if (signal.aborted) throw new Error("任务已取消");
      if (!result.ok) throw new Error(String(result.error || "提取失败"));
    }
    } finally {
      if (stagingDir) {
        try { removeTree(stagingDir); } catch { /* temporary input */ }
      }
    }
    const files = adoptPdfToolOutputs(outDir, stem, { sourceName: toolStem });
    if (!files.md) throw new Error("提取完成但没有找到 Markdown 产物");
    // 文字层互补:正文逐字取 PDF 文字层(补 MinerU 丢的字),公式仍是 LaTeX;失败保留 MinerU 的 md。
    report({ label: "文字层校正" });
    const merged = await mergePdfMarkdown({
      docPath: files.json,
      source,
      python: docvortexPython(settings),
      settings,
      workDir: outDir,
      signal,
      textLayer,
      log,
      assetPrefix: `${stem}.assets/`,
    });
    if (signal.aborted) throw new Error("任务已取消");
    if (merged) fs.writeFileSync(files.md, merged, "utf8");
    rewriteHtmlMath(files.html, { log });
    writeExtractMark(cacheRoot, source, { mode, model, stat, outputs: files });
    return { output: files.md, detail: `Markdown · ${Math.round(fs.statSync(files.md).size / 1024)} KB`, outputs: files };
  });

  // 图片 / Office / OFD / HTML / EPUB:DocVortex → Markdown / HTML / 结构化 JSON,落回源文件旁。
  workshop.register("extract-docvortex", async ({ payload, report, signal }) => {
    const settings = payload?.settings || {};
    const source = absolute(payload?.source);
    if (!fs.existsSync(source)) throw new Error(`源文件不存在：${source}`);
    const dir = path.dirname(source);
    const stem = path.basename(source).replace(/\.[^.]+$/, "");
    // 图片:DocVortex 的 convert 只收文档,先把图片合成单页 PDF(临时文件,跑完删掉)再走它的 OCR。
    // Markdown / 纯文本同理:渲染成 HTML 桥(源文件旁的临时文件,跑完删掉)。
    let input = source;
    let tempPdf = "";
    let bridge = "";
    let parseMode = "";
    if (extractionKind(source) === "image") {
      report({ label: "图片转 PDF" });
      tempPdf = path.join(os.tmpdir(), `uvreader-image-${Date.now().toString(36)}.pdf`);
      const made = await imageToPdf(source, tempPdf, { python: docvortexPython(settings), signal, log, spawnImpl });
      if (!made.ok) throw new Error(`图片转 PDF 失败：${made.error}（需要 Pillow：pip install pillow）`);
      input = tempPdf;
      parseMode = "ocr";
    } else if (textSourceKind(source)) {
      report({ label: "渲染成 HTML" });
      bridge = writeTextSourceBridge(source, { cacheRoot, log });
      input = bridge;
    }
    const outputs = {};
    try {
      for (const [format, key] of [["markdown", "md"], ["html", "html"], ["structured_content", "json"]]) {
        report({ label: `提取 ${format}` });
        const out = uniquePath(path.join(dir, `${stem}.${key}`));
        const result = await docvortex.convert(settings, { source: input, format, out, parseMode, signal });
        if (signal.aborted) throw new Error("任务已取消");
        if (!result.ok) {
          if (key === "md") throw new Error(String(result.error || "提取失败"));
          log("extract format skipped", format, result.error);
          continue;
        }
        outputs[key] = out;
      }
    } finally {
      if (tempPdf) {
        try { removeFile(tempPdf); } catch { /* 临时文件,忽略 */ }
      }
      removeTextSourceBridge(bridge, { log });
    }
    if (!outputs.md) throw new Error("提取完成但没有找到 Markdown 产物");
    rewriteHtmlMath(outputs.html, { log });
    return { output: outputs.md, detail: `Markdown · ${Math.round(fs.statSync(outputs.md).size / 1024)} KB`, outputs };
  });

  // 图片 → PDF(格式转换的「图片 → PDF」预设):多张图各占一页,产物落在首图旁边。
  workshop.register("images-pdf", async ({ payload, report, signal }) => {
    const settings = payload?.settings || {};
    const images = (Array.isArray(payload?.images) ? payload.images : [])
      .map(absolute)
      .filter((file) => file && fs.existsSync(file));
    if (!images.length) throw new Error("请先选择图片(PNG / JPG / WebP / BMP / TIFF)");
    const first = images[0];
    const out = uniquePath(payload?.out
      ? absolute(payload.out)
      : path.join(path.dirname(first), `${path.basename(first).replace(/\.[^.]+$/, "")}.pdf`));
    report({ label: `合成 ${images.length} 张图片`, total: images.length });
    log("images → pdf", images.length, "→", out);
    // 引擎优先、失败回退本机(与其它链路同一条规则;配了 engineUrl 才走引擎)。
    if (engine && String(settings.engineUrl || "").trim()) {
      const ran = await engine.runJob(settings, "images-to-pdf", { images, out }, {
        signal,
        onProgress: (item) => report({ label: String(item?.label || `合成 ${images.length} 张图片`), total: images.length }),
      });
      if (ran.ok) {
        report({ done: images.length, total: images.length });
        return { output: String(ran.result?.out || out), detail: `PDF · ${images.length} 页 · ${path.basename(out)}(引擎)` };
      }
      log("engine images-to-pdf failed, falling back to the local script:", ran.error);
    }
    const result = await imagesToPdf(images, out, { python: docvortexPython(settings), signal, log, spawnImpl });
    if (signal.aborted) throw new Error("任务已取消");
    if (!result.ok) throw new Error(String(result.error || "合成 PDF 失败"));
    report({ done: images.length, total: images.length });
    return { output: out, detail: `PDF · ${images.length} 页 · ${path.basename(out)}` };
  });

  return { adoptPdfToolOutputs, splitMarkdownChapters };
}
