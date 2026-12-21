// LLM-first citation/reference linker for generated EPUB HTML.
//
// When the user has AI configured, this resolver asks the model to identify
// reference entries and the exact citation markers in body blocks, then
// validates every block id, marker substring, target id and reference label
// before changing any HTML. Only verified markers are linked; failures return
// ok:false so the build caller can fall back to the deterministic parser.
//
// Rules/patterns are fallback only: models handle OCR-corrupted ranges,
// missing brackets, citation+figure notes, footnotes, author-year styles and
// mixed layouts that fixed patterns keep missing.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { normalizeAiConfig } from "./workshop-ai.js";

const PLAN_VERSION = 2;
const MAX_REFERENCE_BLOCKS = 220;
const MAX_BODY_CHUNKS = 12;
const MAX_BODY_BLOCKS_PER_CHUNK = 30;
const MAX_BODY_CHARS_PER_CHUNK = 14000;
const HTML_VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const NUMERIC_LABEL_RE = /^\s*[\[(（]?\s*(\d{1,3})\s*[\])）]?\s*$/;

export const CITATION_PLAN_SYSTEM_PROMPT = `你是一名严谨的学术论文“参考文献 + 正文引用”解析器。只输出 JSON，不要 Markdown 代码块，不要解释。

输入说明：
- referenceBlocks[].text 是参考文献章节里的候选文本块；number 是它在列表中的显示编号（如果有）；text 中 ^{...} 表示上标。
- bodyBlocks[].text 是正文纯文本。其中 ^{...} 表示原书里的上标内容（例如 ^{1–5}、^{17,18}、^{2}）；方括号 [1]、[ 1]、[1, 2] 等保持原样。

任务与规则：
1. references：从 referenceBlocks 中找出真正的参考文献条目，排除章节标题、图片说明、作者简介、正文段落等。每种语言/每一对重复条目只列一次，优先选原文列 block（不要同时列原文和译文）。每条填原书编号或作者+年份作为 label（如 "1"、"Smith et al., 2020"）。
2. citations：找出 bodyBlocks 中所有指向这些参考文献的正文引用标注。marker 必须是该 block text 中逐字连续出现的子串，保持 ^{...}、方括号、空格和标点原样，不得翻译、改写、补空格或删标点。
3. 每个独立引用标注必须分别输出：相邻的 [1], [2] 是两个独立 marker（分别输出 "[1]" 与 "[2]"），不要把 "[1], [2]" 合成一条；而一个上标如 ^{1–5} 是一个整体 marker。同一 block 中同一个 marker 只输出一条并合并 targets。
4. targets 数组列出该 marker 引用的所有参考文献 block id：
   - 逗号/顿号/分号并列（如 [1, 2]、[14–16, 22]）要列出每个编号对应的文献 id。
   - 范围（如 [10–13]、^{1–5}、[14–16, 22]）要列出范围内每个编号对应的文献 id（至少首尾不能漏）。
   - targets 不重复 id。
5. 只处理真正的文献引用。普通数字、年份、页码、图表编号、公式变量/区间（如 [0,1]）、单位上标（如 2.3 µm^{2}）、上标符号（如 ^{∗}）都不是引用；尤其当本文以 [N] 方括号引用为主时，单独的 ^{N} 通常是上标脚注而不是文献引用。不确定时直接省略，不要猜，宁可少链接，也不要错链接。
6. 只能使用输入中出现的 block id 与 reference block id；不得编造 id、作者、年份、编号或文字。
7. 输出格式严格为：
{"references":[{"block":"<referenceBlocks 中的 block id>","label":"<编号或作者+年份>"}],"citations":[{"block":"<bodyBlocks 中的 block id>","marker":"<原文逐字标注>","targets":["<reference block id>"]}]}
没有结果时输出 {"references":[],"citations":[]}。`;

function decodeEntities(text) {
  return String(text ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        return whole;
      }
    })
    .replace(/&#(\d+);/g, (whole, dec) => {
      try {
        return String.fromCodePoint(Number(dec));
      } catch {
        return whole;
      }
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function escapeHtmlText(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(text) {
  return escapeHtmlText(text).replace(/"/g, "&quot;");
}

function annotatedTextFromHtml(inner) {
  let value = String(inner ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(math|code|pre|script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ");
  value = value.replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (_whole, supInner) => {
    const content = decodeEntities(String(supInner).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
    return `^{${content}}`;
  });
  return decodeEntities(value.replace(/<\/?[a-zA-Z][^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function extractBlocks(html, chapterIndex) {
  const source = String(html ?? "");
  const blocks = [];
  const re = /<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = re.exec(source))) {
    const outer = match[0];
    const inner = match[2];
    const text = annotatedTextFromHtml(inner);
    if (!text) continue;
    blocks.push({
      id: `c${chapterIndex + 1}-x${blocks.length + 1}`,
      chapterIndex,
      tag: match[1].toLowerCase(),
      start: match.index,
      end: match.index + outer.length,
      outer,
      inner,
      text,
    });
  }
  return blocks;
}

function assignListNumbers(chapterHtml, blocks) {
  const html = String(chapterHtml ?? "");
  const tokenRe = /<ol\b([^>]*)>|<\/ol>|<li\b([^>]*)>/gi;
  const stack = [];
  const numberByStart = new Map();
  let match;
  while ((match = tokenRe.exec(html))) {
    if (/^<ol\b/i.test(match[0])) {
      const start = /\bstart\s*=\s*["']?(\d+)/i.exec(match[1] || "");
      stack.push(start ? Math.max(1, Number(start[1])) : 1);
    } else if (/^<\/ol/i.test(match[0])) {
      stack.pop();
    } else if (stack.length) {
      numberByStart.set(match.index, stack[stack.length - 1]);
      stack[stack.length - 1] += 1;
    }
  }
  return blocks.map((block) => {
    if (block.tag !== "li" || !numberByStart.has(block.start)) return block;
    return { ...block, listNumber: numberByStart.get(block.start) };
  });
}

function referenceNumberFromBlock(block) {
  if (Number.isInteger(block?.listNumber)) return block.listNumber;
  const match = /^(?:[\[(（]\s*(\d{1,3})\s*[\])）]|(\d{1,3})\s*[\]）)、.．])/.exec(String(block?.text || ""));
  return match ? Number(match[1] ?? match[2]) : null;
}

function looksLikeCitationBlock(block) {
  if (!block || block.text.length < 8) return false;
  return /[\[［]\s*\d|\d\s*[\]］]|\^\{[^{}]*\d|(?:15|16|17|18|19|20)\d{2}/.test(block.text)
    || /\bet\s+al\b/i.test(block.text)
    || /<sup\b/i.test(block.inner);
}

function parsePlanAnswer(answer) {
  const raw = String(answer ?? "").trim();
  if (!raw) return { plan: null, error: "empty answer" };
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim());
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return { plan: null, error: "no JSON object in answer" };
    try {
      parsed = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return { plan: null, error: "invalid JSON in answer" };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { plan: null, error: "answer is not an object" };
  if (!Array.isArray(parsed.citations)) return { plan: null, error: "answer must contain a citations array" };
  return {
    plan: {
      references: Array.isArray(parsed.references) ? parsed.references.filter((item) => item && typeof item === "object") : [],
      citations: parsed.citations.filter((item) => item && typeof item === "object"),
    },
    error: "",
  };
}

function packBodyChunks(blocks) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const block of blocks) {
    const length = block.text.length + 40;
    if (current.length && (current.length >= MAX_BODY_BLOCKS_PER_CHUNK || chars + length > MAX_BODY_CHARS_PER_CHUNK)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(block);
    chars += length;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function cacheFile(workRoot, key) {
  if (!workRoot) return "";
  return path.join(String(workRoot), "references-ai", `${key}.json`);
}

function readCache(file) {
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || value.schemaVersion !== PLAN_VERSION || !value.plan) return null;
    if (!Array.isArray(value.plan.citations)) return null;
    return { references: Array.isArray(value.plan.references) ? value.plan.references : [], citations: value.plan.citations };
  } catch {
    return null;
  }
}

function writeCache(file, plan) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ schemaVersion: PLAN_VERSION, plan }, null, 2), "utf8");
    fs.renameSync(temp, file);
  } catch {
    // Cache failures must not break the build.
  }
}

function requestFailureText(result, error) {
  if (error) return String(error?.message || error);
  const reason = String(result?.reason || "");
  const message = String(result?.message || "").trim();
  if (message) return message.slice(0, 160);
  return reason || "AI request failed";
}

async function requestChunkPlan({
  aiRuntime,
  config,
  referenceChapterTitle,
  referenceBlocks,
  bodyBlocks,
  workRoot,
  signal,
  log,
}) {
  const userPayload = {
    task: "map_references_and_citations",
    referenceChapterTitle,
    referenceBlocks: referenceBlocks.map((block) => ({
      id: block.id,
      ...(Number.isInteger(block.listNumber) ? { number: block.listNumber } : {}),
      text: block.text,
    })),
    bodyBlocks: bodyBlocks.map((block) => ({ id: block.id, text: block.text })),
  };
  const key = crypto.createHash("sha1")
    .update(JSON.stringify({
      version: PLAN_VERSION,
      model: String(config.model || ""),
      base: String(config.base || ""),
      payload: userPayload,
    }))
    .digest("hex");
  const file = cacheFile(workRoot, key);
  const cached = readCache(file);
  if (cached) return { ok: true, plan: cached, cached: true };

  if (!aiRuntime?.stream) return { ok: false, error: "AI runtime unavailable" };
  const requestId = `book-citations-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const onAbort = () => aiRuntime.abort?.(requestId);
  signal?.addEventListener?.("abort", onAbort, { once: true });
  let result;
  try {
    result = await aiRuntime.stream({
      requestId,
      config,
      messages: [
        { role: "system", content: CITATION_PLAN_SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify(userPayload) },
      ],
      options: { timeoutMs: 180_000, maxTokens: 8000, thinking: false },
    });
  } catch (error) {
    return { ok: false, error: requestFailureText(null, error) };
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
  }
  if (signal?.aborted) throw new Error("任务已取消");
  if (!result?.ok) return { ok: false, error: requestFailureText(result) };
  const parsed = parsePlanAnswer(result.answer);
  if (!parsed.plan) {
    log("reference AI plan rejected", parsed.error);
    return { ok: false, error: parsed.error };
  }
  writeCache(file, parsed.plan);
  return { ok: true, plan: parsed.plan, cached: false };
}

function mapHtmlTextNodes(html, transform) {
  const skipTags = new Set(["a", "math", "code", "pre", "script", "style", "textarea"]);
  const source = String(html ?? "");
  const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][\w:-]*)\b[^>]*>/g;
  const stack = [];
  const skipped = () => stack.some((name) => skipTags.has(name));
  let out = "";
  let last = 0;
  let match;
  while ((match = tagRe.exec(source))) {
    if (match.index > last) {
      const text = source.slice(last, match.index);
      out += skipped() ? text : transform(text);
    }
    out += match[0];
    const tag = match[1] ? match[1].toLowerCase() : "";
    if (tag) {
      if (match[0].startsWith("</")) {
        const at = stack.lastIndexOf(tag);
        if (at >= 0) stack.length = at;
      } else if (!/\/>$/.test(match[0]) && !HTML_VOID_TAGS.has(tag)) {
        stack.push(tag);
      }
    }
    last = match.index + match[0].length;
  }
  if (last < source.length) {
    const text = source.slice(last);
    out += skipped() ? text : transform(text);
  }
  return out;
}

function existingBlockId(block) {
  const opening = String(block?.outer || "").slice(0, String(block?.outer || "").indexOf(">") + 1);
  const match = /\bid\s*=\s*["']([^"']+)["']/i.exec(opening);
  return match ? match[1] : "";
}

function withElementId(block, id) {
  if (existingBlockId(block)) return block.outer;
  const index = block.outer.indexOf(">");
  if (index < 0) return block.outer;
  return `${block.outer.slice(0, index)} id="${id}"${block.outer.slice(index)}`;
}

function appendBacklink(block, link) {
  const closing = `</${block.tag}>`;
  return block.outer.toLowerCase().endsWith(closing)
    ? `${block.outer.slice(0, block.outer.length - closing.length)}${link}${closing}`
    : `${block.outer}${link}`;
}

function markerLooksLikeCitation(marker) {
  const value = String(marker ?? "").trim();
  if (!value || value.length > 200) return false;
  if (/^\d+$/.test(value)) return false;
  if (/^(?:1[5-9]|20)\d{2}[a-z]?$/i.test(value)) return false;
  if (/[\u00B9\u00B2\u00B3\u2070-\u2079]/.test(value)) return true;
  if (/[\])）］]/.test(value) && /[(\[（［]/.test(value)) return true;
  if (/\bet\s+al\b/i.test(value) && /(?:15|16|17|18|19|20)\d{2}/.test(value)) return true;
  return /^\^\{[^{}]*\d/.test(value);
}

function normalizeMarker(rawMarker, annotatedText) {
  const raw = String(rawMarker ?? "");
  const candidates = [raw, raw.trim(), raw.replace(/\s+/g, " ").trim()].filter(Boolean);
  for (const candidate of candidates) {
    if (annotatedText.includes(candidate)) return candidate;
  }
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact && annotatedText.includes(`^{${compact}}`)) return `^{${compact}}`;
  return "";
}

function linkNumbersInHtml(html, numberToTarget, context) {
  let linked = 0;
  const output = mapHtmlTextNodes(String(html ?? ""), (rawText) => {
    const plain = decodeEntities(rawText);
    if (!/\d/.test(plain)) return rawText;
    let out = "";
    let cursor = 0;
    let changed = false;
    const tokenRe = /(\d{1,3})/g;
    let match;
    while ((match = tokenRe.exec(plain))) {
      const before = match.index > 0 ? plain[match.index - 1] : "";
      const after = plain[match.index + match[0].length] || "";
      if (/\d/.test(before) || /\d/.test(after)) continue;
      const targetId = numberToTarget.get(Number(match[1]));
      if (!targetId) continue;
      out += escapeHtmlText(plain.slice(cursor, match.index));
      const anchor = context.makeAnchor(targetId, match[1]);
      out += anchor.html;
      linked += 1;
      cursor = match.index + match[0].length;
      changed = true;
    }
    if (!changed) return rawText;
    out += escapeHtmlText(plain.slice(cursor));
    return out;
  });
  return { html: output, linked };
}

function linkMarkerInTextNodes(outer, marker, targetIds, context) {
  let linked = 0;
  const output = mapHtmlTextNodes(outer, (rawText) => {
    const plain = decodeEntities(rawText);
    if (!plain.includes(marker)) return rawText;
    let out = "";
    let cursor = 0;
    let index = 0;
    let changed = false;
    while (index <= plain.length - marker.length) {
      const at = plain.indexOf(marker, index);
      if (at < 0) break;
      out += escapeHtmlText(plain.slice(cursor, at));
      if (targetIds.length <= 1) {
        const anchor = context.makeAnchor(targetIds[0], escapeHtmlText(marker));
        out += anchor.html;
        linked += 1;
      } else {
        const numberToTarget = context.numberToTargetFor(targetIds);
        let markerLinked = 0;
        let markerOut = "";
        let cursorIn = 0;
        let token;
        const tokenRe = /(\d{1,3})/g;
        while ((token = tokenRe.exec(marker))) {
          const before = token.index > 0 ? marker[token.index - 1] : "";
          const after = marker[token.index + token[0].length] || "";
          if (/\d/.test(before) || /\d/.test(after)) continue;
          const targetId = numberToTarget.get(Number(token[1]));
          if (!targetId) continue;
          markerOut += escapeHtmlText(marker.slice(cursorIn, token.index));
          markerOut += context.makeAnchor(targetId, token[1]).html;
          markerLinked += 1;
          cursorIn = token.index + token[0].length;
        }
        if (markerLinked) {
          markerOut += escapeHtmlText(marker.slice(cursorIn));
          out += markerOut;
          linked += 1;
        } else {
          const anchor = context.makeAnchor(targetIds[0], escapeHtmlText(marker));
          out += anchor.html;
          linked += 1;
        }
      }
      changed = true;
      cursor = at + marker.length;
      index = cursor;
    }
    if (!changed) return rawText;
    out += escapeHtmlText(plain.slice(cursor));
    return out;
  });
  return { html: output, linked };
}

function linkSupMarker(outer, marker, targetIds, context) {
  const contentMatch = /^\^\{([\s\S]+)\}$/.exec(marker);
  if (!contentMatch) return { html: outer, linked: 0 };
  const expectedContent = decodeEntities(contentMatch[1].replace(/\s+/g, " ").trim());
  const numberToTarget = context.numberToTargetFor(targetIds);
  let changed = false;
  const html = outer.replace(/<sup\b([^>]*)>([\s\S]*?)<\/sup>/gi, (whole, attrs, inner) => {
    if (/<a\b/i.test(inner)) return whole;
    const content = decodeEntities(String(inner).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
    if (content !== expectedContent) return whole;
    const linkedInner = linkNumbersInHtml(inner, numberToTarget, context);
    const nextInner = linkedInner.linked ? linkedInner.html : context.makeAnchor(targetIds[0], inner).html;
    changed = true;
    return `<sup${attrs}>${nextInner}</sup>`;
  });
  return { html, linked: changed ? 1 : 0 };
}

function applyPlan({ chapters, allBlocksByChapter, referenceIndex, plans, bodyBlocksById }) {
  const warnings = [];
  const refBlocks = allBlocksByChapter[referenceIndex] || [];
  const refById = new Map(refBlocks.map((block) => [block.id, block]));
  const references = new Map();
  const usedIds = new Set();
  for (const block of refBlocks) {
    const id = existingBlockId(block);
    if (id) usedIds.add(id);
  }
  let refSequence = 0;
  for (const plan of plans) {
    for (const item of plan.references || []) {
      const blockId = String(item?.block || "");
      if (!refById.has(blockId) || references.has(blockId)) continue;
      const block = refById.get(blockId);
      let anchorId = existingBlockId(block);
      if (!anchorId) {
        do {
          refSequence += 1;
          anchorId = `ref-ai-${refSequence}`;
        } while (usedIds.has(anchorId));
        usedIds.add(anchorId);
      }
      const label = String(item?.label || "").trim().slice(0, 160);
      const numeric = NUMERIC_LABEL_RE.exec(label);
      references.set(blockId, {
        block,
        label,
        number: numeric ? Number(numeric[1]) : referenceNumberFromBlock(block),
        anchorId,
      });
    }
  }
  if (!references.size) {
    return { ok: false, references: 0, referencesIdentified: 0, citations: 0, warnings: ["AI did not identify valid reference entries"] };
  }

  const labelToTarget = new Map();
  for (const [blockId, ref] of references) {
    if (ref.number != null) labelToTarget.set(ref.number, blockId);
    if (ref.label) labelToTarget.set(ref.label, blockId);
  }

  const citationsByBlock = new Map();
  const conflicts = new Set();
  for (const plan of plans) {
    for (const item of plan.citations || []) {
      const blockId = String(item?.block || "");
      const block = bodyBlocksById.get(blockId);
      if (!block) continue;
      const marker = normalizeMarker(item?.marker, block.text);
      if (!marker || !markerLooksLikeCitation(marker)) continue;
      const rawTargets = Array.isArray(item?.targets) ? item.targets : item?.target !== undefined ? [item.target] : [];
      const targetIds = new Set();
      for (const rawTarget of rawTargets) {
        const value = String(rawTarget ?? "").trim();
        if (references.has(value)) {
          targetIds.add(value);
          continue;
        }
        const byLabel = labelToTarget.get(value);
        if (byLabel) targetIds.add(byLabel);
      }
      if (!targetIds.size) continue;
      const key = `${blockId}\u0000${marker}`;
      if (conflicts.has(key)) continue;
      if (!citationsByBlock.has(blockId)) citationsByBlock.set(blockId, new Map());
      const markerMap = citationsByBlock.get(blockId);
      const existing = markerMap.get(marker);
      if (existing) {
        const same = existing.size === targetIds.size && [...existing].every((id) => targetIds.has(id));
        if (!same) {
          markerMap.delete(marker);
          if (!markerMap.size) citationsByBlock.delete(blockId);
          conflicts.add(key);
          warnings.push("AI returned conflicting targets for the same citation");
        }
        continue;
      }
      markerMap.set(marker, targetIds);
    }
  }
  if (!citationsByBlock.size) {
    return { ok: false, references: 0, referencesIdentified: references.size, citations: 0, warnings: [...warnings, "AI returned no verifiable citation markers"] };
  }

  const firstCitationByTarget = new Map();
  let citationSequence = 0;
  let anchorCount = 0;
  const targetChapterFile = (block) => `chapter-${String(block.chapterIndex + 1).padStart(3, "0")}.xhtml`;
  const ensureCitationEntry = (targetId, chapterFile) => {
    if (firstCitationByTarget.has(targetId)) return null;
    citationSequence += 1;
    const entry = { file: chapterFile, id: `cite-ai-${citationSequence}` };
    firstCitationByTarget.set(targetId, entry);
    return entry;
  };
  const modifiedBodyBlocks = new Map();
  for (const [blockId, markerMap] of citationsByBlock) {
    const block = bodyBlocksById.get(blockId);
    if (!block) continue;
    const chapterFile = targetChapterFile(block);
    let outer = block.outer;
    const entries = [...markerMap.entries()];
    for (const [marker, targetIdSet] of entries) {
      const targetIds = [...targetIdSet];
      if (!targetIds.every((id) => references.has(id))) continue;
      const context = {
        numberToTargetFor: (ids) => {
          const map = new Map();
          for (const id of ids) {
            const ref = references.get(id);
            if (ref?.number != null) map.set(ref.number, id);
          }
          return map;
        },
        // Reference hrefs always live in the reference chapter; citation ids
        // live in the current body chapter for backlinks.
        makeAnchor: (targetId, contentHtml) => {
          const ref = references.get(targetId);
          if (!ref) return { html: contentHtml, id: "" };
          const entry = ensureCitationEntry(targetId, chapterFile);
          anchorCount += 1;
          const refFile = `chapter-${String(referenceIndex + 1).padStart(3, "0")}.xhtml`;
          return {
            html: `<a${entry ? ` id="${entry.id}"` : ""} class="qbr-citation" href="${refFile}#${ref.anchorId}">${contentHtml}</a>`,
            id: entry?.id || "",
          };
        },
      };
      const supMatch = /^\^\{[\s\S]+\}$/.test(marker);
      const result = supMatch
        ? linkSupMarker(outer, marker, targetIds, context)
        : linkMarkerInTextNodes(outer, marker, targetIds, context);
      if (!result.linked) {
        warnings.push(`AI marker did not match HTML: ${marker.slice(0, 60)}`);
        continue;
      }
      outer = result.html;
      let base = null;
      for (const targetId of targetIds) {
        if (firstCitationByTarget.has(targetId)) {
          base = firstCitationByTarget.get(targetId);
          break;
        }
      }
      if (base) {
        for (const targetId of targetIds) {
          if (!firstCitationByTarget.has(targetId)) firstCitationByTarget.set(targetId, { ...base });
        }
      }
    }
    if (outer !== block.outer) {
      modifiedBodyBlocks.set(blockId, { ...block, outer });
    }
  }
  if (!anchorCount || !firstCitationByTarget.size) {
    return { ok: false, references: 0, referencesIdentified: references.size, citations: 0, warnings: [...warnings, "AI citations did not match document HTML"] };
  }

  const usedTargets = new Set(firstCitationByTarget.keys());
  const modifications = new Map();
  const addMod = (block, outer) => {
    if (!modifications.has(block.chapterIndex)) modifications.set(block.chapterIndex, []);
    modifications.get(block.chapterIndex).push({ start: block.start, end: block.end, outer });
  };
  for (const block of modifiedBodyBlocks.values()) addMod(block, block.outer);
  for (const targetId of usedTargets) {
    const ref = references.get(targetId);
    const citation = firstCitationByTarget.get(targetId);
    if (!ref || !citation) continue;
    let outer = withElementId(ref.block, ref.anchorId);
    const backlink = `<a class="qbr-citation-back" href="${escapeHtmlAttr(`${citation.file}#${citation.id}`)}" aria-label="返回正文">↩</a>`;
    outer = appendBacklink({ ...ref.block, outer }, backlink);
    addMod(ref.block, outer);
  }
  for (const [chapterIndex, list] of modifications) {
    const chapter = chapters[chapterIndex];
    if (!chapter) continue;
    let html = String(chapter.html || "");
    list.sort((left, right) => right.start - left.start);
    for (const mod of list) {
      html = `${html.slice(0, mod.start)}${mod.outer}${html.slice(mod.end)}`;
    }
    chapter.html = html;
  }
  return {
    ok: true,
    references: usedTargets.size,
    referencesIdentified: references.size,
    citations: anchorCount,
    warnings,
  };
}

export async function enhanceCitationLinksWithAI({
  chapters = [],
  referenceIndex = -1,
  aiRuntime = null,
  config: rawConfig = null,
  workRoot = "",
  signal = null,
  log = () => {},
} = {}) {
  const result = { ok: false, references: 0, referencesIdentified: 0, citations: 0, warnings: [] };
  const list = Array.isArray(chapters) ? chapters : [];
  if (!aiRuntime?.stream || !Number.isInteger(referenceIndex) || referenceIndex < 0 || referenceIndex >= list.length) {
    return result;
  }
  const config = normalizeAiConfig(rawConfig);
  if (!config.id || !config.base || !config.model) return result;

  const allBlocksByChapter = list.map((chapter, index) => (
    assignListNumbers(chapter?.html, extractBlocks(chapter?.html, index))
  ));
  const refBlocks = allBlocksByChapter[referenceIndex] || [];
  if (!refBlocks.length) {
    result.warnings.push("AI reference parsing: no reference blocks found");
    return result;
  }
  if (refBlocks.length > MAX_REFERENCE_BLOCKS) {
    result.warnings.push(`AI reference parsing skipped: too many reference blocks (${refBlocks.length} > ${MAX_REFERENCE_BLOCKS})`);
    return result;
  }
  const bodyCandidates = [];
  for (let index = 0; index < allBlocksByChapter.length; index += 1) {
    if (index === referenceIndex) continue;
    for (const block of allBlocksByChapter[index]) {
      if (looksLikeCitationBlock(block)) bodyCandidates.push(block);
    }
  }
  if (!bodyCandidates.length) {
    result.warnings.push("AI reference parsing: no citation-like body blocks found");
    return result;
  }
  const bodyBlocksById = new Map(bodyCandidates.map((block) => [block.id, block]));
  const chunks = packBodyChunks(bodyCandidates);
  if (chunks.length > MAX_BODY_CHUNKS) {
    result.warnings.push(`AI reference parsing skipped: too many body chunks (${chunks.length} > ${MAX_BODY_CHUNKS})`);
    return result;
  }
  const referenceTitle = String(list[referenceIndex]?.title || "").replace(/<[^>]+>/g, "").trim();
  const plans = [];
  let chunkFailed = false;
  for (const chunk of chunks) {
    if (signal?.aborted) throw new Error("任务已取消");
    const response = await requestChunkPlan({
      aiRuntime,
      config,
      referenceChapterTitle: referenceTitle,
      referenceBlocks: refBlocks,
      bodyBlocks: chunk,
      workRoot,
      signal,
      log,
    });
    if (response.ok && response.plan) {
      plans.push(response.plan);
    } else {
      chunkFailed = true;
      result.warnings.push(`AI reference request failed: ${response.error || "unknown error"}`);
    }
  }
  // Any failed chunk means the AI pass is incomplete; return ok:false so the
  // caller falls back to deterministic linking for the whole book rather than
  // leaving part of it unlinked.
  if (chunkFailed || !plans.length) return result;
  const applied = applyPlan({
    chapters: list,
    allBlocksByChapter,
    referenceIndex,
    plans,
    bodyBlocksById,
  });
  result.ok = applied.ok;
  result.references = applied.references;
  result.referencesIdentified = applied.referencesIdentified;
  result.citations = applied.citations;
  result.warnings.push(...applied.warnings);
  return result;
}
