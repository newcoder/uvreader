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
    const syntheticFigure = /#nav-figures$/.test(String(item.file || "")) && /^(图版|插图|图录|地图|plates?|illustrations?)$/i.test(String(item.title || "").trim());
    if (!syntheticFigure && chapter && normalize(item.title) !== normalize(chapter.title)) {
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

function validatePatches(parsed, { items, chapters, anchorsByFile, allowedIndexes }) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.patches)) {
    return { error: "模型返回的 JSON 缺少 patches 数组" };
  }
  const nextItems = items.map((item) => ({ ...item }));
  const patchedIndexes = new Set();
  for (const patch of parsed.patches) {
    if (!patch || typeof patch !== "object") return { error: "目录补丁不是对象" };
    const index = Number(patch.index);
    if (!Number.isInteger(index) || index < 0 || index >= items.length) {
      return { error: `目录补丁 index 无效：${patch.index}` };
    }
    if (allowedIndexes && !allowedIndexes.has(index)) {
      return { error: `目录补丁 index 不在待修复范围内：${index}` };
    }
    if (patchedIndexes.has(index)) return { error: `目录补丁重复 index：${index}` };
    patchedIndexes.add(index);
    if (patch.drop === true) {
      nextItems[index] = null;
      continue;
    }
    const original = items[index];
    nextItems[index] = {
      title: patch.title === undefined ? original.title : String(patch.title),
      file: patch.file === undefined ? original.file : String(patch.file),
      level: patch.level === undefined ? original.level : Number(patch.level),
    };
  }
  return validateItems(nextItems.filter(Boolean), { items, chapters, anchorsByFile });
}

function validateItems(nextItems, { items, chapters, anchorsByFile }) {
  const chapterByFile = new Map(chapters.map((chapter) => [chapter.file, chapter]));
  const originalTitles = new Set(items.map((item) => normalize(item.title)));
  const originalLength = items.length;
  const next = [];
  let lastChapter = -1;
  for (const raw of nextItems) {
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
  if (!hints.length) {
    return {
      ...result({
        original: original.length,
        repaired: original.length,
        hints: 0,
        skipped: "no-hints",
      }),
      ok: true,
    };
  }
  // Focus the model on the hinted regions instead of sending a 400-entry TOC
  // and all chapter titles (which can exceed model limits on long books).
  const focusItemSet = new Set();
  for (const hint of hints) {
    const center = Number.isInteger(hint.itemIndex) ? hint.itemIndex : 0;
    for (let index = Math.max(0, center - 8); index <= Math.min(original.length - 1, center + 8); index += 1) {
      focusItemSet.add(index);
    }
  }
  const focusItemIndexes = [...focusItemSet].sort((a, b) => a - b).slice(0, 100);
  const allowedIndexes = new Set(focusItemIndexes);
  const chapterIndexByFile = new Map(chapterList.map((chapter) => [chapter.file, chapter.index]));
  const focusChapterSet = new Set();
  const addChapterRange = (center, radius) => {
    if (!Number.isFinite(center) || center < 0) return;
    for (let index = Math.max(0, center - radius); index <= Math.min(chapterList.length - 1, center + radius); index += 1) {
      focusChapterSet.add(index);
    }
  };
  for (const hint of hints) {
    if (hint.kind === "label-mismatch" && hint.file) {
      addChapterRange(chapterIndexByFile.get(String(hint.file).split("#")[0]), 2);
    }
    if (hint.kind === "toc-order" && Number.isInteger(hint.itemIndex)) {
      const prev = original[hint.itemIndex - 1];
      const next = original[hint.itemIndex + 1];
      const prevChapter = prev ? chapterIndexOf(prev.file) : -1;
      const nextChapter = next ? chapterIndexOf(next.file) : -1;
      addChapterRange(prevChapter, 6);
      addChapterRange(nextChapter, 6);
      if (prevChapter >= 0 && nextChapter >= prevChapter && nextChapter - prevChapter <= 40) {
        for (let index = prevChapter; index <= nextChapter; index += 1) focusChapterSet.add(index);
      }
    }
  }
  for (const index of allowedIndexes) {
    const item = original[index];
    const hintForItem = hints.some((hint) => hint.itemIndex === index && hint.kind === "toc-order");
    if (hintForItem) continue;
    addChapterRange(chapterIndexOf(item.file), 2);
  }
  const focusChapters = [...focusChapterSet]
    .sort((a, b) => a - b)
    .slice(0, 140)
    .map((index) => chapterList[index])
    .filter(Boolean);
  const focusedItems = focusItemIndexes.map((index) => ({ index, ...original[index] }));
  const userPrompt = renderTemplate(userTemplate, {
    hints: JSON.stringify(hints.slice(0, 40), null, 1),
    items: JSON.stringify(focusedItems, null, 1),
    chapters: JSON.stringify(focusChapters, null, 1),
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
  const validated = validatePatches(parsed, {
    items: original,
    chapters: chapterList,
    anchorsByFile,
    allowedIndexes,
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
      focusedItems: focusedItems.length,
      focusedChapters: focusChapters.length,
    },
  };
}
