// LLM-first publish review for EbookCraft drafts.
//
// The app sends Markdown plus deterministic rule findings. The model receives
// numbered blocks and returns JSON issues bound to block ids; every block id,
// quote substring and offset is verified before an issue is accepted. Any
// chunk/model failure makes the whole AI pass fail so the caller can fall back
// to the deterministic core::checks rules.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const promptsDir = path.join(here, "prompts");

export const MAX_REVIEW_CHUNK_CHARS = 12000;
export const MAX_REVIEW_CHUNKS = 24;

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

function cleanText(value, max) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function byteOffsetOf(text, jsIndex) {
  return Buffer.byteLength(text.slice(0, Math.max(0, jsIndex)), "utf8");
}

function blockText(lines) {
  return lines.map((line) => line.text).join("\n");
}

export function splitReviewBlocks(markdown) {
  const source = String(markdown ?? "");
  const lines = [];
  let position = 0;
  let lineNumber = 1;
  while (position <= source.length) {
    if (position === source.length && source.length > 0 && source.endsWith("\n")) break;
    const newline = source.indexOf("\n", position);
    const end = newline < 0 ? source.length : newline;
    let text = source.slice(position, end);
    if (text.endsWith("\r")) text = text.slice(0, -1);
    lines.push({ text, start: position, line: lineNumber });
    if (newline < 0) break;
    position = newline + 1;
    lineNumber += 1;
  }
  const blocks = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    const text = blockText(current);
    if (text.trim()) blocks.push({ lines: current, text });
    current = null;
  };
  for (const line of lines) {
    if (!line.text.trim()) {
      flush();
      continue;
    }
    if (!current) current = [];
    current.push(line);
  }
  flush();
  const filtered = blocks.filter((block) => !/^<!--[\s\S]*-->$/.test(block.text.trim()));
  filtered.forEach((block, index) => {
    block.id = `b${index + 1}`;
  });
  return filtered;
}

function splitLongBlocks(blocks, maxChars) {
  const result = [];
  for (const block of blocks) {
    if (block.text.length <= maxChars) {
      result.push(block);
      continue;
    }
    let current = [];
    let currentLength = 0;
    const flush = () => {
      if (!current.length) return;
      const text = blockText(current);
      if (text.trim()) result.push({ lines: current, text });
      current = [];
      currentLength = 0;
    };
    for (const line of block.lines) {
      const lineLength = line.text.length;
      if (lineLength > maxChars) {
        flush();
        // A single huge line still needs bounded prompt chunks.
        let offset = 0;
        while (offset < lineLength) {
          const end = Math.min(lineLength, offset + maxChars);
          const piece = {
            text: line.text.slice(offset, end),
            start: line.start + offset,
            line: line.line,
          };
          current = [piece];
          flush();
          offset = end;
        }
        continue;
      }
      if (current.length && currentLength + 1 + lineLength > maxChars) flush();
      currentLength += (current.length ? 1 : 0) + lineLength;
      current.push(line);
    }
    flush();
  }
  // Reassign globally unique block ids after splitting.
  result.forEach((block, index) => {
    block.id = `b${index + 1}`;
  });
  return result;
}

export function buildReviewChunks(markdown, {
  maxChunkChars = MAX_REVIEW_CHUNK_CHARS,
  maxChunks = MAX_REVIEW_CHUNKS,
} = {}) {
  const blocks = splitLongBlocks(splitReviewBlocks(markdown), maxChunkChars);
  const chunks = [];
  let current = [];
  let chars = 0;
  let truncated = false;
  const flush = () => {
    if (!current.length) return;
    chunks.push(current);
    current = [];
    chars = 0;
  };
  for (const block of blocks) {
    const added = block.text.length + (current.length ? 2 : 0);
    if (current.length && chars + added > maxChunkChars) {
      flush();
      if (chunks.length >= maxChunks) {
        truncated = true;
        break;
      }
    }
    if (!current.length && chunks.length >= maxChunks) {
      truncated = true;
      break;
    }
    current.push(block);
    chars += added;
  }
  flush();
  return { chunks, totalBlocks: blocks.length, truncated };
}

function locateInBlock(block, indexInBlock) {
  let remaining = Math.max(0, indexInBlock);
  for (let index = 0; index < block.lines.length; index += 1) {
    const line = block.lines[index];
    const limit = line.text.length;
    if (remaining <= limit || index === block.lines.length - 1) {
      return {
        rawIndex: line.start + Math.min(remaining, limit),
        line: line.line,
      };
    }
    remaining -= limit + 1;
  }
  return { rawIndex: 0, line: block.lines[0]?.line || 1 };
}

function validateIssueList(parsed, blocksById, markdown) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.issues)) {
    return { fatal: "模型返回的 JSON 缺少 issues 数组" };
  }
  const issues = [];
  let rejected = 0;
  for (const raw of parsed.issues) {
    if (!raw || typeof raw !== "object") {
      rejected += 1;
      continue;
    }
    const block = blocksById.get(String(raw.blockId || ""));
    if (!block) {
      rejected += 1;
      continue;
    }
    const title = cleanText(raw.title, 80);
    if (title.length < 2) {
      rejected += 1;
      continue;
    }
    let detail = cleanText(raw.detail, 600) || title;
    const suggestion = cleanText(raw.suggestion, 300);
    if (suggestion) detail = `${detail} 建议：${suggestion}`;
    const level = String(raw.level || "").toLowerCase() === "info" ? "info" : "advice";
    let quote = "";
    let indexInBlock = 0;
    if (typeof raw.quote === "string" && raw.quote.trim()) {
      const rawQuote = raw.quote;
      const trimmedQuote = rawQuote.trim();
      let foundAt = block.text.indexOf(rawQuote);
      let matched = rawQuote;
      if (foundAt < 0) {
        foundAt = block.text.indexOf(trimmedQuote);
        matched = trimmedQuote;
      }
      if (foundAt < 0) {
        rejected += 1;
        continue;
      }
      quote = matched;
      indexInBlock = foundAt;
    }
    const located = locateInBlock(block, indexInBlock);
    issues.push({
      level,
      title,
      detail,
      blockId: block.id,
      quote,
      offset: byteOffsetOf(markdown, located.rawIndex),
      line: located.line,
    });
  }
  return { issues, rejected };
}

export async function runPublishReview({
  markdown = "",
  rules = [],
  callModel,
  maxChunkChars = MAX_REVIEW_CHUNK_CHARS,
  maxChunks = MAX_REVIEW_CHUNKS,
  onProgress,
  signal,
} = {}) {
  const started = Date.now();
  if (typeof callModel !== "function") {
    return { ok: false, error: "AI 运行时不可用", issues: [], warnings: [], stats: { chunks: 0 } };
  }
  const source = String(markdown ?? "");
  const systemPrompt = readPromptFile("publish-review-system.txt");
  const userTemplate = readPromptFile("publish-review-user.txt");
  const { chunks, totalBlocks, truncated } = buildReviewChunks(source, {
    maxChunkChars,
    maxChunks,
  });
  const warnings = [];
  if (truncated) {
    warnings.push(`书稿较长，AI 检查仅覆盖前 ${chunks.length} 个文本块（共 ${totalBlocks} 块）`);
  }
  if (!chunks.length) {
    return {
      ok: true,
      issues: [],
      warnings,
      stats: {
        chunks: 0,
        totalChunks: 0,
        totalBlocks,
        truncated,
        rejected: 0,
        chars: 0,
        durationMs: Date.now() - started,
      },
    };
  }
  const allRules = Array.isArray(rules) ? rules : [];
  const issues = [];
  let rejected = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    if (signal?.aborted) {
      return { ok: false, error: "已取消", issues: [], warnings, stats: { chunks: index } };
    }
    const chunk = chunks[index];
    onProgress?.({ index: index + 1, total: chunks.length });
    const firstLine = chunk[0].lines[0]?.line || 1;
    const lastBlock = chunk[chunk.length - 1];
    const lastLine = lastBlock.lines[lastBlock.lines.length - 1]?.line || firstLine;
    const chunkRules = allRules.filter(
      (rule) => !rule?.line || (rule.line >= firstLine - 2 && rule.line <= lastLine + 2),
    );
    const blocksForPrompt = chunk.map((block) => ({
      id: block.id,
      line: block.lines[0]?.line || 1,
      text: block.text,
    }));
    const userPrompt = renderTemplate(userTemplate, {
      rules: JSON.stringify(chunkRules, null, 1),
      blocks: JSON.stringify(blocksForPrompt, null, 1),
    });
    const response = await callModel({
      systemPrompt,
      userPrompt,
      signal,
    });
    if (!response?.ok) {
      return {
        ok: false,
        error: response?.error || "AI 检查请求失败",
        issues: [],
        warnings,
        stats: { chunks: chunks.length, completed: index },
      };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(response.answer);
    } catch {
      parsed = null;
    }
    if (!parsed) {
      return {
        ok: false,
        error: "AI 检查返回的不是合法 JSON",
        issues: [],
        warnings,
        stats: { chunks: chunks.length, completed: index },
      };
    }
    const blocksById = new Map(chunk.map((block) => [block.id, block]));
    const validated = validateIssueList(parsed, blocksById, source);
    if (validated.fatal) {
      return {
        ok: false,
        error: validated.fatal,
        issues: [],
        warnings,
        stats: { chunks: chunks.length, completed: index },
      };
    }
    rejected += validated.rejected;
    for (const issue of validated.issues) {
      const duplicate = issues.some(
        (existing) => existing.title === issue.title && existing.offset === issue.offset,
      );
      if (!duplicate) issues.push(issue);
    }
  }
  if (rejected > 0) warnings.push(`已丢弃 ${rejected} 条引用无法核验的 AI 建议`);
  return {
    ok: true,
    issues,
    warnings,
    stats: {
      chunks: chunks.length,
      totalChunks: chunks.length,
      totalBlocks,
      truncated,
      rejected,
      chars: source.length,
      durationMs: Date.now() - started,
    },
  };
}
