// LLM-first post-extraction repair for EbookCraft.
//
// The model receives numbered Markdown blocks plus deterministic risk hints
// and returns structured operations. Every operation is verified against the
// exact source block/quote before applied; invalid operations are rejected,
// and any model/JSON failure returns ok:false so callers keep the original
// extraction (deterministic fallback).

import {
  buildReviewChunks,
  MAX_REVIEW_CHUNKS,
} from "./publish-review.mjs";
import { readPromptFile, renderTemplate, uvModuleUrl } from "./prompt-files.mjs";

const { applyOperation, applyRepairEdits } = await import(
  uvModuleUrl("packages", "reader", "src", "text-repair-ops.js")
);

// Thinking models spend part of the output budget on reasoning; smaller
// chunks keep prompts small enough to return a reliable JSON answer.
export const MAX_REPAIR_CHUNK_CHARS = 5000;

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
      const result = applyOperation(op, block, edits, warnings);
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
  const merged = applyRepairEdits(source, edits, { warnings });
  rejected += merged.rejected;
  return {
    ok: true,
    markdown: merged.text,
    changed: merged.applied > 0,
    operations,
    warnings,
    error: "",
    stats: {
      chunks: chunks.length,
      totalBlocks,
      applied: merged.applied,
      rejected,
      rejectedChunks: 0,
      durationMs: Date.now() - started,
    },
  };
}
