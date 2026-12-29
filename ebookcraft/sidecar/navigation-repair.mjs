// LLM-first navigation/TOC repair for EPUB builds.
//
// Receives the generated navigation plan and the chapter list; the model
// returns a complete corrected item list. Every item is validated against real
// chapters (file/anchor exists, reading order is monotonic, no fabricated
// titles, at most 3 entries dropped); any model/JSON/validation failure keeps
// the original items for deterministic fallback.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const promptsDir = path.join(here, "prompts");

function readPromptFile(name) {
  return fs.readFileSync(path.join(promptsDir, name), "utf8").replace(/\r\n?/g, "\n").trim();
}

function renderTemplate(template, values) {
  let text = template;
  for (const [key, value] of Object.entries(values)) {
    text = text.replaceAll(`{{${key}}}`, String(value ?? ""));
  }
  return text;
}

function normalize(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function bigramOverlap(a, b) {
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) return 0;
  if (left === right || left.includes(right) || right.includes(left)) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  const counts = new Map();
  for (let index = 0; index < left.length - 1; index += 1) {
    const gram = left.slice(index, index + 2);
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  let leftTotal = 0;
  let rightTotal = 0;
  let overlap = 0;
  for (const count of counts.values()) leftTotal += count;
  const used = new Map();
  for (let index = 0; index < right.length - 1; index += 1) {
    rightTotal += 1;
    const gram = right.slice(index, index + 2);
    const limit = counts.get(gram) || 0;
    const already = used.get(gram) || 0;
    if (limit && already < limit) {
      used.set(gram, already + 1);
      overlap += 1;
    }
  }
  return (2 * overlap) / Math.max(1, leftTotal + rightTotal);
}

function chapterIndexOf(file) {
  const base = String(file || "").split("#")[0];
  const match = /^chapter-(\d+)\.x?html?$/i.exec(base);
  return match ? Number(match[1]) - 1 : -1;
}

function buildHints(items, chapters) {
  const hints = [];
  const chapterByFile = new Map(chapters.map((chapter) => [chapter.file, chapter]));
  let lastIndex = -1;
  let lastTitle = "";
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const chapterIndex = chapterIndexOf(item.file);
    if (chapterIndex >= 0 && chapterIndex < lastIndex) {
      hints.push({
        kind: "toc-order",
        itemIndex: index,
        title: item.title,
        file: item.file,
        detail: `目录条目位于「${lastTitle}」之后，但指向更早的章节 ${item.file}`,
      });
    }
    const chapter = chapterByFile.get(String(item.file || "").split("#")[0]);
    if (chapter && normalize(item.title) !== normalize(chapter.title)) {
      const similarity = bigramOverlap(item.title, chapter.title);
      if (similarity < 0.9) {
        hints.push({
          kind: "label-mismatch",
          itemIndex: index,
          title: item.title,
          chapterTitle: chapter.title,
          file: item.file,
          detail: similarity < 0.5 ? "目录标题与正文章节标题差异很大" : "目录标题与正文章节标题存在 OCR 异体字/差异",
        });
      }
    }
    if (chapterIndex >= 0) {
      lastIndex = chapterIndex;
      lastTitle = item.title;
    }
  }
  return hints.slice(0, 120);
}

function validateItems(parsed, { items, chapters, anchorsByFile }) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
    return { error: "模型返回的 JSON 缺少 items 数组" };
  }
  const chapterByFile = new Map(chapters.map((chapter) => [chapter.file, chapter]));
  const originalTitles = new Set(items.map((item) => normalize(item.title)));
  const originalLength = items.length;
  const next = [];
  let lastChapter = -1;
  for (const raw of parsed.items) {
    if (!raw || typeof raw !== "object") return { error: "目录条目不是对象" };
    const title = String(raw.title || "").replace(/\s+/g, " ").trim();
    if (!title || title.length > 160) return { error: "目录标题为空或过长" };
    const level = Number(raw.level);
    if (!Number.isInteger(level) || level < 1 || level > 3) return { error: "目录层级必须在 1-3" };
    const file = String(raw.file || "").trim();
    const [baseFile, anchor = ""] = file.split("#");
    const chapter = chapterByFile.get(baseFile);
    if (!chapter) return { error: `目录指向不存在的章节文件：${file}` };
    if (anchor) {
      const anchorSet = anchorsByFile.get(baseFile);
      if (!anchorSet || !anchorSet.has(anchor)) return { error: `目录锚点不存在：${file}` };
    }
    const chapterIndex = chapterIndexOf(baseFile);
    if (chapterIndex < lastChapter) return { error: `目录顺序倒退：${title} -> ${file}` };
    lastChapter = chapterIndex;
    const knownTitle = originalTitles.has(normalize(title));
    if (!knownTitle) {
      const toChapter = bigramOverlap(title, chapter.title);
      const toOriginal = Math.max(0, ...items.map((item) => bigramOverlap(title, item.title)));
      if (toChapter < 0.35 && toOriginal < 0.35) {
        return { error: `目录标题疑似编造：${title}` };
      }
    }
    next.push({ title, file, level });
  }
  if (!next.length) return { error: "目录不能为空" };
  if (next.length > originalLength) return { error: "目录不能增加条目" };
  if (originalLength - next.length > 3) return { error: "一次最多删除 3 条目录" };
  return { items: next };
}

export async function runNavigationRepair({
  items = [],
  chapters = [],
  callModel,
  signal,
} = {}) {
  const started = Date.now();
  const original = (Array.isArray(items) ? items : []).map((item) => ({
    title: String(item?.title || ""),
    file: String(item?.file || ""),
    level: Number(item?.level) || 1,
  }));
  const result = (overrides = {}) => ({
    ok: false,
    changed: false,
    items: original,
    warnings: [],
    error: "",
    stats: { durationMs: Date.now() - started, ...overrides },
  });
  if (typeof callModel !== "function") return { ...result(), error: "AI 运行时不可用" };
  if (!original.length || !Array.isArray(chapters) || !chapters.length) {
    return { ...result({ items: original.length, chapters: Array.isArray(chapters) ? chapters.length : 0 }), ok: true };
  }
  const chapterList = chapters.map((chapter, index) => ({
    index,
    file: chapter.file || chapter.fileName || `chapter-${String(index + 1).padStart(3, "0")}.xhtml`,
    title: String(chapter.title || ""),
  }));
  const anchorsByFile = new Map();
  for (const chapter of chapters) {
    const file = chapter.file || chapter.fileName;
    if (!file) continue;
    const ids = new Set();
    const html = String(chapter.html || "");
    for (const match of html.matchAll(/\bid\s*=\s*"([^"]+)"/g)) ids.add(match[1]);
    anchorsByFile.set(file, ids);
  }
  const systemPrompt = readPromptFile("navigation-repair-system.txt");
  const userTemplate = readPromptFile("navigation-repair-user.txt");
  const hints = buildHints(original, chapterList);
  const userPrompt = renderTemplate(userTemplate, {
    hints: JSON.stringify(hints, null, 1),
    items: JSON.stringify(original, null, 1),
    chapters: JSON.stringify(chapterList, null, 1),
  });
  let response;
  try {
    response = await callModel({ systemPrompt, userPrompt, signal });
  } catch (error) {
    return { ...result(), error: String(error?.message || error) };
  }
  if (!response?.ok) {
    return { ...result(), error: response?.error || "AI 请求失败" };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(response.answer);
  } catch {
    parsed = null;
  }
  if (!parsed) return { ...result(), error: "AI 返回的不是合法 JSON" };
  const validated = validateItems(parsed, {
    items: original,
    chapters: chapterList,
    anchorsByFile,
  });
  if (validated.error) return { ...result(), error: validated.error };
  const warnings = Array.isArray(parsed.warnings)
    ? parsed.warnings.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 20)
    : [];
  const changed = JSON.stringify(validated.items) !== JSON.stringify(original);
  return {
    ok: true,
    changed,
    items: validated.items,
    warnings,
    error: "",
    stats: {
      durationMs: Date.now() - started,
      original: original.length,
      repaired: validated.items.length,
      hints: hints.length,
    },
  };
}
