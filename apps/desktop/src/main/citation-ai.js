// Optional LLM fallback for citation/reference linking.
//
// The deterministic linker (shared/reference-links.js) handles standard numeric
// styles offline. Some papers use author-year citations, unusual brackets, or
// reference layouts that no finite pattern set covers. For those cases we ask
// the configured AI model for a strict JSON mapping between existing text
// blocks, then validate every block id and every marker substring before
// inserting any link. The model never edits book text, never invents anchors
// without a real target block, and failures leave the deterministic output
// untouched.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { normalizeAiConfig } from "./workshop-ai.js";

const PLAN_VERSION = 1;
const MAX_REFERENCE_BLOCKS = 160;
const MAX_REFERENCE_TEXT = 320;
const MAX_BODY_BLOCKS_PER_CHUNK = 20;
const MAX_BODY_CHARS_PER_CHUNK = 7000;
const MAX_BODY_BLOCK_TEXT = 1400;
const MAX_CHUNKS = 8;

export const CITATION_PLAN_SYSTEM_PROMPT = `你是电子书参考文献解析器，只负责把正文中的引用标注精确对应到参考文献条目。只输出 JSON，不要 Markdown 代码块，不要解释。

必须遵守：
1. 只能使用输入中出现的 block id，不得编造 id、作者、年份、编号或文字。
2. references 只列出 referenceBlocks 中真正的参考文献条目；不要列章节标题、图片说明、作者简介或正文段落。同一篇文献只列一次，优先选原文列 block 而不是译文列 block。label 填原文编号或作者+年份（如 "1"、"Smith et al., 2020"）。
3. citations 只列出 bodyBlocks 中确实存在的正文引用标注。marker 必须是该 block 文本中逐字连续出现的子串（包括括号/方括号及其中的空格、标点，如 "[1]"、"(Smith et al., 2020)"、"[1, 2]"、"［3］"），不得翻译、改写、补空格或删标点。target 必须是 references 中某一条的 block id。同一标注重复出现可以只列一次。
4. 数学公式、数值区间（如 [0,1]）、单位、页码、图表编号、章节编号、普通年份本身不是引用，不要输出。
5. 不确定 marker 是否在原文中逐字连续出现、或不确定指向哪条文献时，直接省略，不要猜。宁可少链接，也不要错链接。
6. 不输出任何额外字段或解释。

输出格式严格为：
{"references":[{"block":"<reference block id>","label":"<编号或作者年份>"}],"citations":[{"block":"<body block id>","marker":"<原文逐字标注>","target":"<reference block id>"}]}
没有结果时输出：{"references":[],"citations":[]}。`;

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

function blockPlainText(inner) {
  const withoutMath = String(inner ?? "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<math\b[\s\S]*?<\/math>/gi, " ")
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ");
  return decodeEntities(withoutMath.replace(/<\/?[a-zA-Z][^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function extractChapterBlocks(chapter, chapterIndex) {
  const html = String(chapter?.html || "");
  const blocks = [];
  const blockRe = /<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = blockRe.exec(html))) {
    const outer = match[0];
    const inner = match[2];
    const text = blockPlainText(inner);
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

function looksLikeCitationBlock(block) {
  if (!block || block.text.length < 8) return false;
  return /(?:15|16|17|18|19|20)\d{2}/.test(block.text)
    || /[\[［][^\]］\n]{1,84}[\]］]/.test(block.text)
    || /[(（][^()（）\n]{1,120}[(（]?(?:15|16|17|18|19|20)\d{2}[a-z]?[)）]/.test(block.text)
    || /\bet\s+al\b/i.test(block.text)
    || /<sup\b/i.test(block.inner)
    || /[\u00B9\u00B2\u00B3\u2070-\u2079]/.test(block.text);
}

function clip(text, limit) {
  const value = String(text ?? "");
  return value.length > limit ? value.slice(0, limit) : value;
}

function markerLooksLikeCitation(marker) {
  const value = String(marker ?? "").trim();
  if (!value || value.length > 160) return false;
  if (/^\d+$/.test(value)) return false;
  if (/^(?:1[5-9]|20)\d{2}[a-z]?$/i.test(value)) return false;
  if (/[\u00B9\u00B2\u00B3\u2070-\u2079]/.test(value)) return true;
  if (/[\]\)）］]/.test(value) && /[(（\[［]/.test(value)) return true;
  return /\bet\s+al\b/i.test(value) && /(?:15|16|17|18|19|20)\d{2}/.test(value);
}

function parsePlanAnswer(answer) {
  const raw = String(answer ?? "").trim();
  if (!raw) return { plan: null, error: "empty answer" };
  let parsed;
  try {
    parsed = JSON.parse(raw);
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
  if (!Array.isArray(parsed.references) || !Array.isArray(parsed.citations)) {
    return { plan: null, error: "answer must contain references and citations arrays" };
  }
  return {
    plan: {
      references: parsed.references.filter((item) => item && typeof item === "object"),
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
    const length = clip(block.text, MAX_BODY_BLOCK_TEXT).length;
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
    if (!Array.isArray(value.plan.references) || !Array.isArray(value.plan.citations)) return null;
    return value.plan;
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
    // A cache write failure must not break the build.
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
    task: "map_citations_to_references",
    referenceChapterTitle,
    referenceBlocks: referenceBlocks.map((block) => ({
      id: block.id,
      text: clip(block.text, MAX_REFERENCE_TEXT),
    })),
    bodyBlocks: bodyBlocks.map((block) => ({
      id: block.id,
      text: clip(block.text, MAX_BODY_BLOCK_TEXT),
    })),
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
      options: { timeoutMs: 120_000, maxTokens: 4096, thinking: false },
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
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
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
      } else if (!/\/>$/.test(match[0]) && !voidTags.has(tag)) {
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

function openTagOfBlock(block) {
  const index = block.outer.indexOf(">");
  return index >= 0 ? block.outer.slice(0, index + 1) : "";
}

function existingBlockId(block) {
  const match = /\bid\s*=\s*["']([^"']+)["']/i.exec(openTagOfBlock(block));
  return match ? match[1] : "";
}

function withElementId(block, id) {
  const full = block.outer;
  if (existingBlockId(block)) return full;
  const index = full.indexOf(">");
  if (index < 0) return full;
  const open = full.slice(0, index);
  const close = full.slice(index);
  return `${open} id="${id}"${close}`;
}

function appendBacklink(block, link) {
  const closing = `</${block.tag}>`;
  return block.outer.toLowerCase().endsWith(closing)
    ? `${block.outer.slice(0, block.outer.length - closing.length)}${link}${closing}`
    : `${block.outer}${link}`;
}

function applyPlan({ chapters, allBlocksByChapter, referenceIndex, plan, bodyBlockIds, referenceBlockIds }) {
  const warnings = [];
  const refBlocks = allBlocksByChapter[referenceIndex] || [];
  const refById = new Map(refBlocks.map((block) => [block.id, block]));
  const references = new Map();
  const usedIds = new Set();
  for (const block of refBlocks) {
    const id = existingBlockId(block);
    if (id) usedIds.add(id);
  }
  let referenceSequence = 0;
  for (const item of plan.references) {
    const blockId = String(item?.block || "");
    if (!referenceBlockIds.has(blockId) || references.has(blockId)) continue;
    const block = refById.get(blockId);
    if (!block) continue;
    let id = existingBlockId(block);
    if (!id) {
      do {
        referenceSequence += 1;
        id = `ref-ai-${referenceSequence}`;
      } while (usedIds.has(id));
      usedIds.add(id);
    }
    references.set(blockId, {
      id,
      block,
      label: String(item?.label || "").trim().slice(0, 160),
    });
  }
  if (!references.size) return { references: 0, citations: 0, warnings: ["AI did not identify usable reference entries"] };

  const citationsByBlock = new Map();
  const conflicts = new Set();
  for (const item of plan.citations) {
    const blockId = String(item?.block || "");
    if (!bodyBlockIds.has(blockId)) continue;
    const marker = String(item?.marker || "");
    const target = String(item?.target || "");
    if (!markerLooksLikeCitation(marker) || !references.has(target)) continue;
    const blockEntry = bodyBlockIds.get(blockId);
    if (!blockEntry || !blockEntry.text.includes(marker)) continue;
    const mapKey = `${blockId}\u0000${marker}`;
    if (conflicts.has(mapKey)) continue;
    if (!citationsByBlock.has(blockId)) citationsByBlock.set(blockId, new Map());
    const markerMap = citationsByBlock.get(blockId);
    const existing = markerMap.get(marker);
    if (existing && existing !== target) {
      markerMap.delete(marker);
      if (!markerMap.size) citationsByBlock.delete(blockId);
      conflicts.add(mapKey);
      warnings.push("AI returned conflicting targets for the same citation");
      continue;
    }
    markerMap.set(marker, target);
  }
  if (!citationsByBlock.size) return { references: 0, citations: 0, warnings: [...warnings, "AI returned no verifiable citation markers"] };

  const firstCitationByTarget = new Map();
  const modifiedBodyBlocks = new Map();
  let linkedCount = 0;
  let citationSequence = 0;
  const anchorForTarget = (target, chapterIndex) => {
    if (firstCitationByTarget.has(target)) return "";
    citationSequence += 1;
    const id = `cite-ai-${citationSequence}`;
    firstCitationByTarget.set(target, {
      id,
      file: `chapter-${String(chapterIndex + 1).padStart(3, "0")}.xhtml`,
    });
    return id;
  };
  const referenceFile = `chapter-${String(referenceIndex + 1).padStart(3, "0")}.xhtml`;

  for (const [blockId, markerMap] of citationsByBlock) {
    const block = bodyBlockIds.get(blockId);
    const entries = [...markerMap.entries()].map(([marker, target]) => ({
      marker,
      target,
      href: `${referenceFile}#${references.get(target).id}`,
      resolved: false,
    }));
    const chapterModified = mapHtmlTextNodes(block.outer, (rawText) => {
      const plain = decodeEntities(rawText);
      if (!entries.some((entry) => plain.includes(entry.marker))) return rawText;
      let out = "";
      let cursor = 0;
      let index = 0;
      let changed = false;
      while (index < plain.length) {
        let selected = null;
        for (const entry of entries) {
          if (index + entry.marker.length > plain.length) continue;
          if (!plain.startsWith(entry.marker, index)) continue;
          if (!selected || entry.marker.length > selected.marker.length) selected = entry;
        }
        if (!selected) {
          index += 1;
          continue;
        }
        out += escapeHtmlText(plain.slice(cursor, index));
        let anchorId = "";
        if (!selected.resolved) {
          selected.resolved = true;
          const assigned = firstCitationByTarget.has(selected.target) ? "" : anchorForTarget(selected.target, block.chapterIndex);
          if (assigned) anchorId = assigned;
        }
        out += `<a${anchorId ? ` id="${escapeHtmlAttr(anchorId)}"` : ""} class="qbr-citation" href="${escapeHtmlAttr(selected.href)}">${escapeHtmlText(selected.marker)}</a>`;
        linkedCount += 1;
        changed = true;
        index += selected.marker.length;
        cursor = index;
      }
      if (!changed) return rawText;
      out += escapeHtmlText(plain.slice(cursor));
      return out;
    });
    if (chapterModified !== block.outer) {
      modifiedBodyBlocks.set(blockId, { ...block, outer: chapterModified });
    }
  }
  if (!linkedCount) return { references: 0, citations: 0, warnings: ["AI markers did not match text nodes"] };

  const usedTargets = new Set(firstCitationByTarget.keys());
  const modifications = new Map();
  const addModification = (block, outer) => {
    if (!modifications.has(block.chapterIndex)) modifications.set(block.chapterIndex, []);
    modifications.get(block.chapterIndex).push({ ...block, outer });
  };
  for (const modified of modifiedBodyBlocks.values()) addModification(modified, modified.outer);
  for (const target of usedTargets) {
    const reference = references.get(target);
    const citation = firstCitationByTarget.get(target);
    if (!reference || !citation) continue;
    let outer = withElementId(reference.block, reference.id);
    outer = appendBacklink(
      { ...reference.block, outer },
      `<a class="qbr-citation-back" href="${escapeHtmlAttr(`${citation.file}#${citation.id}`)}" aria-label="返回正文">↩</a>`,
    );
    addModification(reference.block, outer);
  }
  for (const [chapterIndex, list] of modifications) {
    const chapter = chapters[chapterIndex];
    if (!chapter) continue;
    let html = String(chapter.html || "");
    list.sort((left, right) => right.start - left.start);
    for (const block of list) {
      html = `${html.slice(0, block.start)}${block.outer}${html.slice(block.end)}`;
    }
    chapter.html = html;
  }
  return { references: usedTargets.size, citations: linkedCount, warnings };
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
  const result = { ok: false, references: 0, citations: 0, warnings: [] };
  const list = Array.isArray(chapters) ? chapters : [];
  if (!aiRuntime?.stream || !Number.isInteger(referenceIndex) || referenceIndex < 0 || referenceIndex >= list.length) {
    return result;
  }
  const config = normalizeAiConfig(rawConfig);
  if (!config.id || !config.base || !config.model) return result;

  const allBlocksByChapter = list.map((chapter, index) => extractChapterBlocks(chapter, index));
  const refBlocks = (allBlocksByChapter[referenceIndex] || []).filter((block) => block.text.length >= 4);
  if (!refBlocks.length) {
    result.warnings.push("AI fallback: no reference blocks found");
    return result;
  }
  if (refBlocks.length > MAX_REFERENCE_BLOCKS) {
    result.warnings.push(`AI fallback skipped: too many reference blocks (${refBlocks.length} > ${MAX_REFERENCE_BLOCKS})`);
    return result;
  }
  const referenceBlockIds = new Set(refBlocks.map((block) => block.id));
  const bodyBlocks = [];
  for (let index = 0; index < allBlocksByChapter.length; index += 1) {
    if (index === referenceIndex) continue;
    for (const block of allBlocksByChapter[index]) {
      if (looksLikeCitationBlock(block)) bodyBlocks.push(block);
    }
  }
  if (!bodyBlocks.length) {
    result.warnings.push("AI fallback: no citation-like body blocks found");
    return result;
  }
  const bodyBlockIds = new Map(bodyBlocks.map((block) => [block.id, block]));
  const chunks = packBodyChunks(bodyBlocks);
  if (chunks.length > MAX_CHUNKS) {
    result.warnings.push(`AI fallback truncated to ${MAX_CHUNKS} chunks (${chunks.length} total)`);
  }
  const selectedChunks = chunks.slice(0, MAX_CHUNKS);
  const referenceTitle = String(list[referenceIndex]?.title || "").replace(/<[^>]+>/g, "").trim();
  const plans = [];
  for (const chunk of selectedChunks) {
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
    } else if (response.error) {
      result.warnings.push(`AI citation request failed: ${response.error}`);
    }
  }
  if (!plans.length) return result;
  const plan = {
    references: plans.flatMap((item) => item.references || []),
    citations: plans.flatMap((item) => item.citations || []),
  };
  const applied = applyPlan({
    chapters: list,
    allBlocksByChapter,
    referenceIndex,
    plan,
    bodyBlockIds,
    referenceBlockIds,
  });
  result.ok = applied.citations > 0;
  result.references = applied.references;
  result.citations = applied.citations;
  result.warnings.push(...applied.warnings);
  return result;
}
