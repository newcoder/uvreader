// LLM-first structure repair for extracted Markdown.
//
// MinerU/pdf_tool can drop chapter-title header blocks, misclassify ordinary
// prose or exercise labels as headings, and tag OCR fragments as page
// footnotes. This module sends compact, language-agnostic candidate views to
// the model (Markdown headings with context, dropped content-list headers, and
// blockquote footnote candidates) and validates every proposed operation
// against the exact source line/candidate before applying anything. Any
// model/JSON failure returns ok:false so callers keep the original Markdown
// (deterministic fallback: equation wrapping only).

import { readPromptFile, renderTemplate } from "./prompt-files.mjs";

export const MAX_STRUCTURE_CHUNK_CHARS = 12000;
export const MAX_STRUCTURE_CHUNKS = 40;

function collapseSpaces(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function normalizeForMatch(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function normalizeKey(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");
}

function bigramOverlap(left, right) {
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
  const used = new Map();
  for (let index = 0; index < right.length - 1; index += 1) {
    const gram = right.slice(index, index + 2);
    rightTotal += 1;
    const limit = counts.get(gram) || 0;
    const already = used.get(gram) || 0;
    if (limit && already < limit) {
      used.set(gram, already + 1);
      overlap += 1;
    }
  }
  for (const count of counts.values()) leftTotal += count;
  return (2 * overlap) / Math.max(1, leftTotal + rightTotal);
}

function similarEnough(source, candidate) {
  const left = normalizeForMatch(source);
  const right = normalizeForMatch(candidate);
  if (!left || !right) return false;
  // Short labels (e.g. letters/numbers) must match exactly; longer titles may
  // contain OCR corrections as long as most content is preserved.
  if (left.length <= 2 || right.length <= 2) return left === right;
  return bigramOverlap(left, right) >= 0.5;
}

function joinInline(head, tail) {
  const left = String(head ?? "").replace(/\s+$/, "");
  const right = String(tail ?? "").trim();
  if (!left) return right;
  if (!right) return left;
  const needSpace =
    /[A-Za-z0-9]$/.test(left) || /^[A-Za-z0-9]/.test(right);
  return `${left}${needSpace ? " " : ""}${right}`;
}

function isFenceLine(line) {
  return /^\s*(?:```+|~~~+)/.test(line);
}

function parsePageMarker(line) {
  const match = /^\s*<!--\s*page:\s*(\d+)\b[\s\S]*?-->\s*$/.exec(line);
  if (!match) return null;
  const page = Number(match[1]);
  return Number.isInteger(page) && page > 0 ? page : null;
}

function parseHeading(line) {
  const match = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
  if (!match) return null;
  const text = match[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
  if (!text) return null;
  return { level: match[1].length, text };
}

function splitSource(markdown) {
  const source = String(markdown ?? "");
  const normalized = source.replace(/\r\n?/g, "\n");
  if (!normalized) return [];
  const trailingNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (trailingNewline) lines.pop();
  return lines;
}

function contextSnippet(lines, index, direction) {
  const parts = [];
  for (
    let cursor = index + direction;
    cursor >= 0 && cursor < lines.length && parts.length < 2;
    cursor += direction
  ) {
    const trimmed = lines[cursor].trim();
    if (!trimmed) continue;
    if (parsePageMarker(lines[cursor]) !== null) {
      if (direction < 0) break;
      continue;
    }
    if (isFenceLine(lines[cursor])) continue;
    parts.push(trimmed.replace(/\s+/g, " ").slice(0, 120));
  }
  if (direction < 0) parts.reverse();
  return parts.join(" / ");
}

function analyzeMarkdown(lines) {
  const headings = [];
  const notes = [];
  const pageMarkers = new Map();
  const linePage = new Array(lines.length).fill(0);
  let fence = false;
  let inDisplayMath = false;
  let page = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (isFenceLine(line)) {
      fence = !fence;
      linePage[index] = page;
      continue;
    }
    if (!fence) {
      const marker = parsePageMarker(line);
      if (marker !== null) {
        page = marker;
        linePage[index] = page;
        if (!pageMarkers.has(page)) pageMarkers.set(page, index);
        continue;
      }
      if (trimmed === "$$" || trimmed === "\\[" || trimmed === "\\]") {
        if (trimmed === "\\]") inDisplayMath = false;
        else inDisplayMath = !inDisplayMath;
        linePage[index] = page;
        continue;
      }
      if (!inDisplayMath) {
        const heading = parseHeading(line);
        if (heading) {
          headings.push({
            id: `h${headings.length + 1}`,
            line: index,
            lineNumber: index + 1,
            level: heading.level,
            text: heading.text,
            page: page || 0,
          });
        }
      }
    }
    linePage[index] = page;
  }
  for (const heading of headings) {
    heading.before = contextSnippet(lines, heading.line, -1);
    heading.after = contextSnippet(lines, heading.line, 1);
  }

  let noteFence = false;
  for (let index = 0; index < lines.length; ) {
    const line = lines[index];
    if (isFenceLine(line)) {
      noteFence = !noteFence;
      index += 1;
      continue;
    }
    if (noteFence || !/^\s*>/.test(line)) {
      index += 1;
      continue;
    }
    const start = index;
    const rawLines = [];
    while (
      index < lines.length &&
      /^\s*>/.test(lines[index]) &&
      !isFenceLine(lines[index])
    ) {
      rawLines.push(lines[index]);
      index += 1;
    }
    const text = collapseSpaces(
      rawLines.map((item) => item.replace(/^\s*>\s?/, "")).join(" "),
    );
    if (!text) continue;
    notes.push({
      id: `n${notes.length + 1}`,
      start,
      end: index,
      lineNumber: start + 1,
      page: linePage[start] || 0,
      text,
    });
  }
  return { headings, notes, pageMarkers };
}

function collectHeaderCandidates(content, lines, pageMarkers, headings) {
  const groups = new Map();
  let order = 0;
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== "object" || block.type !== "header") continue;
    const text = collapseSpaces(block.text);
    if (!text) continue;
    const key = text.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        variants: new Map(),
        pages: [],
        pageSet: new Set(),
        order: order++,
      };
      groups.set(key, group);
    }
    group.variants.set(text, (group.variants.get(text) || 0) + 1);
    const page = Number.isInteger(block.page_idx) ? block.page_idx + 1 : 0;
    if (page > 0 && !group.pageSet.has(page)) {
      group.pageSet.add(page);
      group.pages.push(page);
    }
  }
  const headingKeys = new Set(headings.map((heading) => normalizeKey(heading.text)));
  const list = [...groups.values()].map((group) => {
    const variants = [...group.variants.entries()].sort((left, right) => right[1] - left[1]);
    const text = variants[0][0];
    const pages = [...group.pages].sort((left, right) => left - right);
    const firstPage = pages[0] || 0;
    let pageStart = "";
    if (firstPage && pageMarkers.has(firstPage)) {
      for (
        let cursor = pageMarkers.get(firstPage) + 1;
        cursor < lines.length && pageStart.length < 240;
        cursor += 1
      ) {
        const trimmed = lines[cursor].trim();
        if (!trimmed) continue;
        if (parsePageMarker(lines[cursor]) !== null) break;
        if (isFenceLine(lines[cursor])) continue;
        const snippet = trimmed.replace(/\s+/g, " ").slice(0, 120);
        pageStart = pageStart ? `${pageStart} / ${snippet}` : snippet;
        if (pageStart.length >= 120) break;
      }
    }
    return {
      id: "",
      text,
      pages,
      firstPage,
      lastPage: pages[pages.length - 1] || 0,
      occurrences: [...group.variants.values()].reduce((sum, count) => sum + count, 0),
      alreadyHeading: headingKeys.has(normalizeKey(text)),
      pageStart,
      order: group.order,
    };
  });
  list.sort(
    (left, right) =>
      (left.firstPage || Number.POSITIVE_INFINITY) -
        (right.firstPage || Number.POSITIVE_INFINITY) || left.order - right.order,
  );
  list.forEach((item, index) => {
    item.id = `c${index + 1}`;
  });
  return list;
}

function promptHeader(item) {
  return {
    id: item.id,
    text: item.text,
    firstPage: item.firstPage,
    lastPage: item.lastPage,
    pages: item.pages.slice(0, 8),
    occurrences: item.occurrences,
    alreadyHeading: item.alreadyHeading,
    pageStart: item.pageStart,
  };
}

function packChunks(items, maxChars) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const item of items) {
    const size = JSON.stringify(item).length + 2;
    if (current.length && chars + size > maxChars) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

async function askModel({ callModel, systemPrompt, userPrompt, signal }) {
  let response;
  try {
    response = await callModel({ systemPrompt, userPrompt, signal });
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
  if (!response?.ok) {
    return { ok: false, error: response?.error || "AI 请求失败" };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(response.answer);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "AI 返回的不是合法 JSON 对象" };
  }
  return { ok: true, parsed };
}

function collectWarnings(target, value, limit = 60) {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    const text = String(item ?? "").trim();
    if (text && target.length < limit) target.push(text);
  }
}

function pushWarning(warnings, text, limit = 60) {
  if (text && warnings.length < limit) warnings.push(text);
}

function collapseBlankLines(lines) {
  const out = [];
  let blank = false;
  for (const line of lines) {
    if (!line.trim()) {
      if (out.length && !blank) {
        out.push("");
        blank = true;
      }
      continue;
    }
    out.push(line);
    blank = false;
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out;
}

function safeMergeParagraphLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return false;
  if (
    /^(?:#{1,6}\s|<!--|!\[|\||>|```|~~~|\$\$|\\\[|\\\]|[-+*]\s|\d+\.\s)/.test(
      trimmed,
    )
  ) {
    return false;
  }
  return true;
}

function applyChanges(lines, replacements, insertions) {
  const byStart = new Map();
  for (const replacement of replacements) byStart.set(replacement.start, replacement);
  const out = [];
  for (let index = 0; index < lines.length; ) {
    if (insertions.has(index)) out.push(...insertions.get(index));
    const replacement = byStart.get(index);
    if (replacement) {
      out.push(...replacement.lines);
      index = replacement.end;
      continue;
    }
    out.push(lines[index]);
    index += 1;
  }
  if (insertions.has(lines.length)) out.push(...insertions.get(lines.length));
  return collapseBlankLines(out);
}

export async function runStructureRepair({
  markdown = "",
  content = [],
  callModel,
  signal,
  maxChunkChars = MAX_STRUCTURE_CHUNK_CHARS,
  maxChunks = MAX_STRUCTURE_CHUNKS,
} = {}) {
  const started = Date.now();
  const source = String(markdown ?? "");
  const empty = (overrides = {}) => ({
    ok: false,
    changed: false,
    markdown: source,
    warnings: [],
    error: "",
    stats: {
      durationMs: Date.now() - started,
      headings: 0,
      headerCandidates: 0,
      notes: 0,
      chunks: 0,
      applied: 0,
      rejected: 0,
      headingsChanged: 0,
      headingsInserted: 0,
      notesDropped: 0,
      ...overrides,
    },
  });
  if (typeof callModel !== "function") {
    return { ...empty(), error: "AI 运行时不可用" };
  }
  const lines = splitSource(source);
  if (!lines.length) {
    return { ...empty(), ok: true, markdown: source };
  }
  const analysis = analyzeMarkdown(lines);
  const { headings, notes, pageMarkers } = analysis;
  const headers = collectHeaderCandidates(content, lines, pageMarkers, headings);

  const replacements = [];
  const insertions = new Map();
  const warnings = [];
  let applied = 0;
  let rejected = 0;
  let chunksUsed = 0;
  let headingsChanged = 0;
  let headingsInserted = 0;
  let notesDropped = 0;

  const overlaps = (start, end) =>
    replacements.some((item) => start < item.end && end > item.start);
  const addReplacement = (start, end, nextLines) => {
    if (start < 0 || end > lines.length || start >= end) return false;
    if (overlaps(start, end)) return false;
    replacements.push({ start, end, lines: nextLines });
    return true;
  };
  const reject = (message) => {
    rejected += 1;
    pushWarning(warnings, message);
  };

  // 1. Existing Markdown headings: fix levels/text, demote false headings,
  //    or drop duplicate/noise headings.
  const headingOpsByHeading = new Map();
  if (headings.length) {
    const systemPrompt = readPromptFile("structure-repair-headings-system.txt");
    const userTemplate = readPromptFile("structure-repair-headings-user.txt");
    const outline = headings.map((heading) => ({
      id: heading.id,
      level: heading.level,
      text: heading.text,
    }));
    const chunks = packChunks(
      headings.map((heading) => ({
        id: heading.id,
        line: heading.lineNumber,
        level: heading.level,
        text: heading.text,
        page: heading.page,
        before: heading.before,
        after: heading.after,
      })),
      maxChunkChars,
    );
    if (chunks.length > maxChunks) {
      return {
        ...empty({ headings: headings.length, headerCandidates: headers.length, notes: notes.length }),
        error: `标题候选过多（${chunks.length} 个分段，上限 ${maxChunks}）`,
      };
    }
    for (const chunk of chunks) {
      if (signal?.aborted) return { ...empty(), error: "已取消" };
      chunksUsed += 1;
      const userPrompt = renderTemplate(userTemplate, {
        outline: JSON.stringify(outline, null, 1),
        headings: JSON.stringify(chunk, null, 1),
      });
      const asked = await askModel({ callModel, systemPrompt, userPrompt, signal });
      if (!asked.ok) {
        return {
          ...empty({ chunks: chunksUsed, headings: headings.length, headerCandidates: headers.length, notes: notes.length }),
          warnings,
          error: asked.error,
        };
      }
      const parsed = asked.parsed;
      collectWarnings(warnings, parsed.warnings);
      if (
        parsed.headingOperations !== undefined &&
        !Array.isArray(parsed.headingOperations)
      ) {
        return {
          ...empty({ chunks: chunksUsed, headings: headings.length, headerCandidates: headers.length, notes: notes.length }),
          warnings,
          error: "AI 返回的 headingOperations 不是数组",
        };
      }
      const operations = Array.isArray(parsed.headingOperations)
        ? parsed.headingOperations
        : [];
      const chunkById = new Map(chunk.map((heading) => [heading.id, heading]));
      const seenInChunk = new Set();
      for (const op of operations) {
        if (!op || typeof op !== "object") {
          reject("已丢弃无效标题操作（不是对象）");
          continue;
        }
        const id = String(op.id || "").trim();
        const heading = chunkById.get(id);
        if (!heading) {
          reject(`已丢弃无效标题操作（id 不存在）：${id}`);
          continue;
        }
        if (seenInChunk.has(id)) {
          reject(`已丢弃重复标题操作：${id}`);
          continue;
        }
        const kind = String(op.op || "").trim();
        if (kind === "set_heading") {
          const level = Number(op.level);
          const title = collapseSpaces(op.title);
          if (!Number.isInteger(level) || level < 1 || level > 6) {
            reject(`标题 ${id} 层级无效`);
            continue;
          }
          if (!title || title.length > 160) {
            reject(`标题 ${id} 文字为空或过长`);
            continue;
          }
          if (!similarEnough(heading.text, title)) {
            reject(`标题 ${id} 修改幅度过大`);
            continue;
          }
          if (level === heading.level && title === heading.text) continue;
          const lineIndex = heading.line - 1;
          if (!addReplacement(lineIndex, lineIndex + 1, [`${"#".repeat(level)} ${title}`])) {
            reject(`标题 ${id} 操作位置冲突`);
            continue;
          }
          seenInChunk.add(id);
          headingOpsByHeading.set(id, { kind, level, title });
          applied += 1;
          headingsChanged += 1;
          continue;
        }
        if (kind === "drop_heading") {
          const lineIndex = heading.line - 1;
          if (!addReplacement(lineIndex, lineIndex + 1, [])) {
            reject(`标题 ${id} 操作位置冲突`);
            continue;
          }
          seenInChunk.add(id);
          headingOpsByHeading.set(id, { kind });
          applied += 1;
          headingsChanged += 1;
          continue;
        }
        if (kind === "demote_heading") {
          let title = heading.text;
          if (op.title !== undefined) {
            title = collapseSpaces(op.title);
            if (!title || title.length > 160) {
              reject(`标题 ${id} 还原文字为空或过长`);
              continue;
            }
            if (!similarEnough(heading.text, title)) {
              reject(`标题 ${id} 文字修改幅度过大`);
              continue;
            }
          }
          const mergeRaw = String(op.merge || "none").trim().toLowerCase();
          const merge = mergeRaw === "next" || mergeRaw === "prev" ? mergeRaw : "none";
          const lineIndex = heading.line - 1;
          let start = lineIndex;
          let end = lineIndex + 1;
          let nextLines = [title];
          if (merge === "next") {
            let target = lineIndex + 1;
            while (target < lines.length && !lines[target].trim()) target += 1;
            if (target < lines.length && safeMergeParagraphLine(lines[target])) {
              nextLines = [joinInline(title, lines[target].trim())];
              end = target + 1;
            }
          } else if (merge === "prev") {
            let target = lineIndex - 1;
            while (target >= 0 && !lines[target].trim()) target -= 1;
            if (target >= 0 && safeMergeParagraphLine(lines[target])) {
              nextLines = [joinInline(lines[target].trimEnd(), title)];
              start = target;
            }
          }
          if (!addReplacement(start, end, nextLines)) {
            reject(`标题 ${id} 操作位置冲突`);
            continue;
          }
          seenInChunk.add(id);
          headingOpsByHeading.set(id, { kind, merge, title });
          applied += 1;
          headingsChanged += 1;
          continue;
        }
        reject(`未知标题操作（${kind || "空"}）：${id}`);
      }
    }
  }

  // 2. Content-list header blocks dropped by the Markdown renderer: recover
  //    real structural headings, ignoring running headers/book furniture.
  if (headers.length) {
    const systemPrompt = readPromptFile("structure-repair-headers-system.txt");
    const userTemplate = readPromptFile("structure-repair-headers-user.txt");
    const finalOutline = [];
    for (const heading of headings) {
      const change = headingOpsByHeading.get(heading.id);
      if (!change) {
        finalOutline.push({ level: heading.level, text: heading.text });
      } else if (change.kind === "set_heading") {
        finalOutline.push({ level: change.level, text: change.title });
      }
    }
    const finalHeadingKeys = new Set(
      finalOutline.map((item) => normalizeKey(item.text)),
    );
    const chunks = packChunks(
      headers.map((item) => promptHeader(item)),
      maxChunkChars,
    );
    if (chunks.length > maxChunks) {
      return {
        ...empty({
          chunks: chunksUsed,
          headings: headings.length,
          headerCandidates: headers.length,
          notes: notes.length,
          applied,
          rejected,
          headingsChanged,
        }),
        warnings,
        error: `页眉候选过多（${chunks.length} 个分段，上限 ${maxChunks}）`,
      };
    }
    const insertedKeys = new Set();
    for (const chunk of chunks) {
      if (signal?.aborted) return { ...empty(), error: "已取消" };
      chunksUsed += 1;
      const userPrompt = renderTemplate(userTemplate, {
        outline: JSON.stringify(finalOutline, null, 1),
        candidates: JSON.stringify(chunk, null, 1),
      });
      const asked = await askModel({ callModel, systemPrompt, userPrompt, signal });
      if (!asked.ok) {
        return {
          ...empty({
            chunks: chunksUsed,
            headings: headings.length,
            headerCandidates: headers.length,
            notes: notes.length,
            applied,
            rejected,
            headingsChanged,
          }),
          warnings,
          error: asked.error,
        };
      }
      const parsed = asked.parsed;
      collectWarnings(warnings, parsed.warnings);
      if (parsed.insertions !== undefined && !Array.isArray(parsed.insertions)) {
        return {
          ...empty({
            chunks: chunksUsed,
            headings: headings.length,
            headerCandidates: headers.length,
            notes: notes.length,
            applied,
            rejected,
            headingsChanged,
          }),
          warnings,
          error: "AI 返回的 insertions 不是数组",
        };
      }
      const insertionsList = Array.isArray(parsed.insertions) ? parsed.insertions : [];
      const chunkById = new Map(headers.map((item) => [item.id, item]));
      const chunkIds = new Set(chunk.map((item) => item.id));
      const seenInChunk = new Set();
      for (const op of insertionsList) {
        if (!op || typeof op !== "object") {
          reject("已丢弃无效标题补回操作（不是对象）");
          continue;
        }
        const candidateId = String(op.candidateId || "").trim();
        if (!chunkIds.has(candidateId)) {
          reject(`已丢弃无效标题补回操作（candidateId 不存在）：${candidateId}`);
          continue;
        }
        const candidate = chunkById.get(candidateId);
        if (seenInChunk.has(candidateId)) {
          reject(`已丢弃重复标题补回操作：${candidateId}`);
          continue;
        }
        const level = Number(op.level);
        const title = collapseSpaces(op.title);
        if (!Number.isInteger(level) || level < 1 || level > 6) {
          reject(`补回标题 ${candidateId} 层级无效`);
          continue;
        }
        if (!title || title.length > 160) {
          reject(`补回标题 ${candidateId} 文字为空或过长`);
          continue;
        }
        if (!similarEnough(candidate.text, title)) {
          reject(`补回标题 ${candidateId} 修改幅度过大`);
          continue;
        }
        const page =
          op.page === undefined || op.page === null
            ? candidate.firstPage
            : Number(op.page);
        if (!Number.isInteger(page) || page <= 0) {
          reject(`补回标题 ${candidateId} 页号无效`);
          continue;
        }
        if (!candidate.pages.includes(page)) {
          reject(`补回标题 ${candidateId} 页号不在候选出现页中`);
          continue;
        }
        const markerIndex = pageMarkers.get(page);
        if (markerIndex === undefined) {
          reject(`补回标题 ${candidateId} 缺少第 ${page} 页锚点`);
          continue;
        }
        const key = normalizeKey(title);
        if (finalHeadingKeys.has(key) || insertedKeys.has(key)) {
          reject(`补回标题 ${candidateId} 已存在相同标题`);
          continue;
        }
        let insertIndex = markerIndex + 1;
        while (insertIndex < lines.length) {
          const trimmed = lines[insertIndex].trim();
          if (!trimmed) {
            insertIndex += 1;
            continue;
          }
          if (parsePageMarker(lines[insertIndex]) !== null) {
            insertIndex += 1;
            continue;
          }
          break;
        }
        if (insertIndex >= lines.length) {
          reject(`补回标题 ${candidateId} 页面没有正文锚点`);
          continue;
        }
        if (replacements.some((item) => insertIndex > item.start && insertIndex < item.end)) {
          reject(`补回标题 ${candidateId} 与已有操作冲突`);
          continue;
        }
        const list = insertions.get(insertIndex) || [];
        list.push(`${"#".repeat(level)} ${title}`, "");
        insertions.set(insertIndex, list);
        seenInChunk.add(candidateId);
        insertedKeys.add(key);
        applied += 1;
        headingsInserted += 1;
      }
    }
  }

  // 3. Blockquote footnote candidates: drop entries the model identifies as
  //    formula/OCR/header noise; keep real notes and citations.
  if (notes.length) {
    const systemPrompt = readPromptFile("structure-repair-notes-system.txt");
    const userTemplate = readPromptFile("structure-repair-notes-user.txt");
    const chunks = packChunks(
      notes.map((note) => ({
        id: note.id,
        line: note.lineNumber,
        page: note.page,
        text: note.text.length > 600 ? note.text.slice(0, 600) : note.text,
      })),
      maxChunkChars,
    );
    if (chunks.length > maxChunks) {
      return {
        ...empty({
          chunks: chunksUsed,
          headings: headings.length,
          headerCandidates: headers.length,
          notes: notes.length,
          applied,
          rejected,
          headingsChanged,
          headingsInserted,
        }),
        warnings,
        error: `脚注候选过多（${chunks.length} 个分段，上限 ${maxChunks}）`,
      };
    }
    const droppedIds = new Set();
    for (const chunk of chunks) {
      if (signal?.aborted) return { ...empty(), error: "已取消" };
      chunksUsed += 1;
      const userPrompt = renderTemplate(userTemplate, {
        notes: JSON.stringify(chunk, null, 1),
      });
      const asked = await askModel({ callModel, systemPrompt, userPrompt, signal });
      if (!asked.ok) {
        return {
          ...empty({
            chunks: chunksUsed,
            headings: headings.length,
            headerCandidates: headers.length,
            notes: notes.length,
            applied,
            rejected,
            headingsChanged,
            headingsInserted,
            notesDropped,
          }),
          warnings,
          error: asked.error,
        };
      }
      const parsed = asked.parsed;
      collectWarnings(warnings, parsed.warnings);
      if (parsed.dropFootnotes !== undefined && !Array.isArray(parsed.dropFootnotes)) {
        return {
          ...empty({
            chunks: chunksUsed,
            headings: headings.length,
            headerCandidates: headers.length,
            notes: notes.length,
            applied,
            rejected,
            headingsChanged,
            headingsInserted,
            notesDropped,
          }),
          warnings,
          error: "AI 返回的 dropFootnotes 不是数组",
        };
      }
      const drops = Array.isArray(parsed.dropFootnotes) ? parsed.dropFootnotes : [];
      const chunkById = new Map(chunk.map((note) => [note.id, note]));
      const notesById = new Map(notes.map((note) => [note.id, note]));
      for (const item of drops) {
        if (!item || typeof item !== "object") {
          reject("已丢弃无效脚注删除操作（不是对象）");
          continue;
        }
        const id = String(item.id || "").trim();
        const candidate = chunkById.get(id);
        if (!candidate) {
          reject(`已丢弃无效脚注删除操作（id 不存在）：${id}`);
          continue;
        }
        if (droppedIds.has(id)) continue;
        const quote = collapseSpaces(item.quote);
        const note = notesById.get(id);
        if (!note || !quote || !note.text.includes(quote)) {
          reject(`脚注 ${id} 的 quote 不是原文连续片段`);
          continue;
        }
        if (!addReplacement(note.start, note.end, [])) {
          reject(`脚注 ${id} 操作位置冲突`);
          continue;
        }
        droppedIds.add(id);
        applied += 1;
        notesDropped += 1;
      }
    }
  }

  const nextLines = applyChanges(lines, replacements, insertions);
  const markdownOut = nextLines.length ? `${nextLines.join("\n")}\n` : "";
  const changed = applied > 0 && markdownOut !== source;
  return {
    ok: true,
    changed,
    markdown: changed ? markdownOut : source,
    warnings,
    error: "",
    stats: {
      durationMs: Date.now() - started,
      headings: headings.length,
      headerCandidates: headers.length,
      notes: notes.length,
      chunks: chunksUsed,
      applied,
      rejected,
      headingsChanged,
      headingsInserted,
      notesDropped,
    },
  };
}
