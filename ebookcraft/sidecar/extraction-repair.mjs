// LLM-first post-extraction repair for EbookCraft.
//
// The model receives numbered Markdown blocks plus deterministic risk hints
// and returns structured operations. Every operation is verified against the
// exact source block/quote before applied; invalid operations are rejected,
// and any model/JSON failure returns ok:false so callers keep the original
// extraction (deterministic fallback).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildReviewChunks,
  MAX_REVIEW_CHUNKS,
} from "./publish-review.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const promptsDir = path.join(here, "prompts");

// Thinking models spend part of the output budget on reasoning; smaller
// chunks keep prompts small enough to return a reliable JSON answer.
export const MAX_REPAIR_CHUNK_CHARS = 5000;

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

function normalizeForMatch(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function normalizeText(value) {
  return String(value ?? "").normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

function bigramOverlap(a, b) {
  const left = normalizeForMatch(a);
  const right = normalizeForMatch(b);
  if (!left || !right) return 0;
  if (left.includes(right) || right.includes(left)) return 1;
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
  const rightCounts = new Map();
  for (let index = 0; index < right.length - 1; index += 1) {
    const gram = right.slice(index, index + 2);
    if (!rightCounts.has(gram)) rightCounts.set(gram, 0);
    if (counts.has(gram) && rightCounts.get(gram) < counts.get(gram)) {
      rightCounts.set(gram, rightCounts.get(gram) + 1);
      overlap += 1;
    }
  }
  for (let index = 0; index < right.length - 1; index += 1) rightTotal += 1;
  return (2 * overlap) / Math.max(1, leftTotal + rightTotal);
}

function locateInBlock(block, indexInBlock) {
  let remaining = Math.max(0, indexInBlock);
  for (let index = 0; index < block.lines.length; index += 1) {
    const line = block.lines[index];
    const limit = line.text.length;
    if (remaining <= limit || index === block.lines.length - 1) {
      return line.start + Math.min(remaining, limit);
    }
    remaining -= limit + 1;
  }
  return block.lines[0]?.start || 0;
}

function blockSpan(block) {
  const first = block.lines[0];
  const last = block.lines[block.lines.length - 1];
  return {
    start: first?.start || 0,
    end: (last?.start || 0) + (last?.text.length || 0),
  };
}

function stripListMarker(text) {
  return String(text || "")
    .replace(/^\s*(?:[-+*]|\d{1,4}[.、)）])\s+/, "")
    .trim();
}

function validTableMarkdown(markdown) {
  const lines = String(markdown || "").trim().split(/\r?\n/);
  if (lines.length < 3) return false;
  if (!lines.every((line) => /^\s*\|.*\|\s*$/.test(line))) return false;
  if (!/^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(lines[1])) return false;
  const cells = lines.map((line) => line.trim().slice(1, -1).split("|").map((cell) => cell.trim()));
  return cells.every((row) => row.length === cells[0].length) && cells.flat().some(Boolean);
}

function applyOperation(op, block, edits, chunkInfo, warnings) {
  if (!op || typeof op !== "object") return { rejected: true };
  const kind = String(op.op || "").trim();
  const reject = (reason) => {
    if (warnings.length < 20) warnings.push(`已丢弃无效修复操作（${kind}）：${reason}`);
    return { rejected: true };
  };
  const blockText = block.text;
  const quoteOf = () => {
    const quote = typeof op.quote === "string" ? op.quote : "";
    const trimmed = quote.trim();
    let found = quote ? blockText.indexOf(quote) : -1;
    let matched = quote;
    if (found < 0 && trimmed) {
      found = blockText.indexOf(trimmed);
      matched = trimmed;
    }
    return found >= 0 ? { found, matched } : null;
  };

  if (kind === "replace_text") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    if (typeof op.replacement !== "string") return reject("replacement 必须是字符串");
    const replacement = op.replacement;
    if (replacement === hit.matched) return reject("replacement 与原文相同");
    if (!replacement.trim() && /[^\s\u0000-\u001f]/.test(hit.matched)) {
      return reject("不能用空字符串删除正常正文");
    }
    if (replacement.length > hit.matched.length * 4 + 120) return reject("replacement 长度异常");
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement });
    return { rejected: false };
  }

  if (kind === "set_heading") {
    const level = Number(op.level);
    if (!Number.isInteger(level) || level < 1 || level > 6) return reject("level 必须是 1-6");
    const title = String(op.title || "").replace(/\s+/g, " ").trim();
    if (!title || title.length > 160) return reject("标题为空或过长");
    const plainBlock = blockText.replace(/^#{1,6}\s+/, "").trim();
    const similarity = bigramOverlap(plainBlock, title);
    if (similarity < 0.5) return reject("新标题与原文差异过大");
    const span = blockSpan(block);
    edits.push({ start: span.start, end: span.end, replacement: `${"#".repeat(level)} ${title}` });
    return { rejected: false };
  }

  if (kind === "format_list") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    if (!Array.isArray(op.items) || !op.items.length || op.items.length > 80) return reject("items 无效");
    const sourceNorm = normalizeForMatch(hit.matched);
    const items = op.items.map((item) => String(item ?? "").replace(/\s+/g, " ").trim());
    if (items.some((item) => !item || item.length > 500)) return reject("列表项为空或过长");
    let cursor = 0;
    for (const item of items) {
      const normalized = normalizeForMatch(stripListMarker(item));
      if (!normalized || !sourceNorm.includes(normalized)) return reject("列表项内容不在原文中");
      const at = sourceNorm.indexOf(normalized, cursor);
      if (at < 0) return reject("列表项顺序或内容与原文不符");
      cursor = at + normalized.length;
    }
    const ordered = op.ordered === true;
    const replacement = items
      .map((item, index) => `${ordered ? `${index + 1}.` : "-"} ${stripListMarker(item)}`)
      .join("\n");
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement });
    return { rejected: false };
  }

  if (kind === "format_table") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    const markdown = String(op.markdown || "").trim();
    if (!validTableMarkdown(markdown)) return reject("Markdown 表格结构无效");
    const rows = markdown
      .split(/\r?\n/)
      .map((line) => line.trim().slice(1, -1).split("|").map((cell) => cell.trim()))
      .filter((_row, index) => index !== 1);
    const sourceNorm = normalizeForMatch(hit.matched);
    let cursor = 0;
    for (const row of rows) {
      for (const cell of row) {
        const normalized = normalizeForMatch(cell);
        if (!normalized) continue;
        const at = sourceNorm.indexOf(normalized, cursor);
        if (at < 0) return reject("表格单元格内容/顺序与原文不符");
        cursor = at + normalized.length;
      }
    }
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement: markdown });
    return { rejected: false };
  }

  if (kind === "format_formula") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    const latex = String(op.latex || "").trim();
    if (!latex || latex.length > 4000) return reject("latex 为空或过长");
    if (latex.includes("$$")) return reject("latex 不能包含 $$ 定界符");
    const display = op.display === true;
    const replacement = display ? `$$${latex}$$` : `$${latex}$`;
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement });
    return { rejected: false };
  }

  return reject("未知操作类型");
}

export function buildExtractionHints(markdown) {
  const hints = [];
  const lines = String(markdown || "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(line)) {
      hints.push({ line: index + 1, kind: "control-chars", detail: "含异常控制字符" });
    }
    if (line.includes("[No text]")) {
      hints.push({ line: index + 1, kind: "unrecognized", detail: "OCR 未识别文本块" });
    }
    if (line.includes("\ufffd")) {
      hints.push({ line: index + 1, kind: "replacement-char", detail: "含替换字符 �" });
    }
    if (/&lt;(?:sup|sub|a\b)/i.test(line)) {
      hints.push({ line: index + 1, kind: "escaped-html", detail: "含转义 HTML 残留" });
    }
    if (/^\s{0,3}#{1,6}\s/.test(line) && (line.length > 120 || /[=<>{}]/.test(line))) {
      hints.push({ line: index + 1, kind: "suspicious-heading", detail: "标题疑似代码/公式/过长" });
    }
    if (/^\s*[|｜].*[|｜]\s*$/.test(line)) {
      hints.push({ line: index + 1, kind: "pipe-table", detail: "疑似表格文本行" });
    }
    if (/\[[0-9]{1,3}\]/.test(line)) {
      hints.push({ line: index + 1, kind: "bracket-marker", detail: "含方括号编号/注码候选" });
    }
    if (hints.length >= 80) break;
  }
  return hints;
}

export async function runExtractionRepair({
  markdown = "",
  hints = [],
  callModel,
  maxChunkChars = MAX_REPAIR_CHUNK_CHARS,
  maxChunks = MAX_REVIEW_CHUNKS,
  signal,
  onProgress,
} = {}) {
  const started = Date.now();
  const source = String(markdown ?? "");
  const empty = (overrides = {}) => ({
    ok: false,
    markdown: source,
    operations: [],
    warnings: [],
    error: "",
    stats: {
      chunks: 0,
      applied: 0,
      rejected: 0,
      rejectedChunks: 0,
      durationMs: Date.now() - started,
      ...overrides,
    },
  });
  if (typeof callModel !== "function") {
    return { ...empty(), error: "AI 运行时不可用" };
  }
  const systemPrompt = readPromptFile("extraction-repair-system.txt");
  const userTemplate = readPromptFile("extraction-repair-user.txt");
  const { chunks, totalBlocks, truncated } = buildReviewChunks(source, { maxChunkChars, maxChunks });
  if (truncated) {
    return {
      ...empty({ chunks: chunks.length }),
      error: `书稿较长，提取修复仅允许覆盖前 ${maxChunks} 个分段，已放弃自动修复`,
    };
  }
  if (!chunks.length) {
    return { ...empty({ chunks: 0 }), ok: true };
  }
  const allHints = Array.isArray(hints) ? hints : [];
  const edits = [];
  const operations = [];
  const warnings = [];
  let rejected = 0;
  let modelError = "";

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    if (signal?.aborted) {
      return { ...empty({ chunks: chunkIndex }), error: "已取消", warnings };
    }
    const chunk = chunks[chunkIndex];
    onProgress?.({ index: chunkIndex + 1, total: chunks.length });
    const firstLine = chunk[0].lines[0]?.line || 1;
    const lastBlock = chunk[chunk.length - 1];
    const lastLine = lastBlock.lines[lastBlock.lines.length - 1]?.line || firstLine;
    const chunkHints = allHints.filter(
      (hint) => !hint?.line || (hint.line >= firstLine - 2 && hint.line <= lastLine + 2),
    );
    const userPrompt = renderTemplate(userTemplate, {
      hints: JSON.stringify(chunkHints, null, 1),
      blocks: JSON.stringify(
        chunk.map((block) => ({
          id: block.id,
          line: block.lines[0]?.line || 1,
          text: block.text,
        })),
        null,
        1,
      ),
    });
    let response;
    try {
      response = await callModel({ systemPrompt, userPrompt, signal });
    } catch (error) {
      modelError = String(error?.message || error);
      break;
    }
    if (!response?.ok) {
      modelError = response?.error || "AI 请求失败";
      break;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(response.answer);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.operations)) {
      modelError = "AI 修复返回的不是合法 JSON（缺少 operations 数组）";
      break;
    }
    if (Array.isArray(parsed.warnings)) {
      for (const item of parsed.warnings) {
        const text = String(item ?? "").trim();
        if (text && warnings.length < 30) warnings.push(text);
      }
    }
    const blocksById = new Map(chunk.map((block) => [block.id, block]));
    for (const op of parsed.operations) {
      if (!op || typeof op !== "object") {
        rejected += 1;
        continue;
      }
      const block = blocksById.get(String(op.blockId || ""));
      if (!block) {
        rejected += 1;
        if (warnings.length < 30) warnings.push(`已丢弃无效修复操作（blockId 不存在）：${String(op.blockId || "")}`);
        continue;
      }
      const before = edits.length;
      const result = applyOperation(op, block, edits, { chunkIndex }, warnings);
      if (result.rejected) {
        rejected += 1;
        continue;
      }
      if (edits.length > before) operations.push({ ...op, blockId: block.id });
    }
  }

  if (modelError) {
    return {
      ...empty({ chunks: chunks.length, rejected }),
      error: modelError,
      warnings,
    };
  }
  // Sort edits descending and reject overlapping edits deterministically.
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  const accepted = [];
  let lastStart = Infinity;
  for (const edit of edits) {
    if (edit.end > lastStart) {
      rejected += 1;
      if (warnings.length < 30) warnings.push("已丢弃相互重叠的修复操作");
      continue;
    }
    accepted.push(edit);
    lastStart = edit.start;
  }
  let repaired = source;
  for (const edit of accepted) {
    repaired = `${repaired.slice(0, edit.start)}${edit.replacement}${repaired.slice(edit.end)}`;
  }
  return {
    ok: true,
    markdown: repaired,
    changed: accepted.length > 0,
    operations,
    warnings,
    error: "",
    stats: {
      chunks: chunks.length,
      totalBlocks,
      applied: accepted.length,
      rejected,
      rejectedChunks: 0,
      durationMs: Date.now() - started,
    },
  };
}
