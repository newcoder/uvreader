// LLM-first printed-TOC extraction shared by the workshop build and
// EbookCraft's sidecar. Reuses the reader's pure PDF TOC prompt/parsers
// (packages/reader/src/pdf-toc.js): the model turns the printed contents page
// into structured entries; deterministic parsers only validate/repair and act
// as the no-AI/failure fallback.
import {
  buildTocExtractionMessages,
  cleanTocLine,
  parseTocText,
  repairTocTitles,
  tocCandidates,
  tocPageRanges,
} from "../../../../packages/reader/src/pdf-toc.js";
import { titleSimilarity, tocKey } from "./printed-toc.js";

function stripBullet(value) {
  return String(value || "").replace(/^\s*[-*•·]\s*/, "");
}

function normalizeTitle(value) {
  return cleanTocLine(stripBullet(value))
    .replace(/[/／.…·:：\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function normalizePage(value) {
  const page = Math.round(Number(value));
  return Number.isFinite(page) && page > 0 ? page : 0;
}

export function normalizeTocEntry(item) {
  const title = normalizeTitle(item?.label ?? item?.title ?? "");
  if (!title) return null;
  const rawLevel = Math.round(Number(item?.level));
  return {
    label: title,
    key: tocKey(title),
    page: normalizePage(item?.page),
    level: Number.isFinite(rawLevel) ? Math.min(3, Math.max(1, rawLevel)) : 1,
  };
}

export function normalizeTocEntries(items) {
  const out = [];
  const seen = new Set();
  let previousLevel = 1;
  for (const item of Array.isArray(items) ? items : []) {
    const entry = normalizeTocEntry(item);
    if (!entry || !entry.key || seen.has(entry.key)) continue;
    entry.level = Math.min(entry.level, previousLevel + 1);
    previousLevel = entry.level;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

// Group MinerU/native content_list blocks into page texts for TOC detection
// and LLM extraction. `page_idx` is 0-based; exposed page numbers are 1-based.
export function contentListPages(blocks) {
  const pages = new Map();
  const pageOf = (index) => {
    const pageIdx = Number(index);
    const key = Number.isFinite(pageIdx) && pageIdx >= 0 ? Math.floor(pageIdx) : 0;
    if (!pages.has(key)) pages.set(key, { page: key + 1, lines: [], hasIndex: false });
    return pages.get(key);
  };
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== "object") continue;
    const type = String(block.type || "").toLowerCase();
    if (["header", "footer", "page_number", "aside_text", "image", "table"].includes(type)) continue;
    const page = pageOf(block.page_idx);
    if (type === "index" || (type === "list" && /(?:toc|contents|目录)/i.test(String(block.sub_type || block.subtype || "")))) {
      const items = [];
      for (const item of Array.isArray(block.list_items) ? block.list_items : []) {
        const line = stripBullet(typeof item === "string" ? item : (item?.text ?? item?.title ?? "")).trim();
        if (line) items.push(line);
      }
      if (items.length) {
        page.hasIndex = true;
        page.lines.push(...items);
      }
      continue;
    }
    if (type === "list") {
      for (const item of Array.isArray(block.list_items) ? block.list_items : []) {
        const line = stripBullet(typeof item === "string" ? item : (item?.text ?? item?.title ?? "")).trim();
        if (line) page.lines.push(line);
      }
      continue;
    }
    for (const line of String(block.text || "").split(/\r?\n/)) {
      if (line.trim()) page.lines.push(line.trim());
    }
  }
  return [...pages.values()]
    .map((page) => ({ page: page.page, text: page.lines.join("\n"), hasIndex: page.hasIndex }))
    .filter((page) => page.text.trim() || page.hasIndex)
    .sort((left, right) => left.page - right.page);
}

// Pick the printed-contents pages. A structured MinerU index block is the
// strongest signal; otherwise rank page text with the reader's tocCandidates
// and keep the whole contiguous range (not just the best single page).
export function selectTocPages(pages, { maxPages = 16 } = {}) {
  const list = Array.isArray(pages) ? pages : [];
  if (!list.length) return [];
  const candidates = tocCandidates(list);
  const scoreByPage = new Map(candidates.map((item) => [item.page, item.score]));
  const isChapterLine = (line) => /^第\s*[0-9０-９〇零一二三四五六七八九十百千两]{1,4}\s*[章篇部卷节]|^(?:chapter|part)\s+/i.test(line);
  const indexPages = list
    .filter((page) => page.hasIndex && Number(page.page) > 0)
    .map((page) => {
      const lines = String(page.text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const chapterLines = lines.filter(isChapterLine).length;
      return {
        page,
        score: (scoreByPage.get(Number(page.page)) || 0) + chapterLines * 10,
      };
    });
  // MinerU also emits `index` for tables/in-body lists. Pick the cluster that
  // looks most like a printed contents run instead of trusting every index.
  const clusters = [];
  for (const item of indexPages.sort((left, right) => Number(left.page.page) - Number(right.page.page))) {
    const last = clusters[clusters.length - 1];
    if (last && Number(item.page.page) - last[last.length - 1].page.page <= 5) last.push(item);
    else clusters.push([item]);
  }
  clusters.sort((left, right) => {
    const leftScore = left.reduce((sum, item) => sum + item.score, 0);
    const rightScore = right.reduce((sum, item) => sum + item.score, 0);
    return rightScore - leftScore || Number(left[0].page.page) - Number(right[0].page.page);
  });
  const chosenCluster = clusters[0] || [];
  const indexPageNumbers = chosenCluster.map((item) => Number(item.page.page));
  const ranges = tocPageRanges(candidates).sort(
    (left, right) => right.score - left.score || right.count - left.count || left.from - right.from,
  );
  const picked = new Map(chosenCluster.map((item) => [Number(item.page.page), item.page]));
  const best = ranges[0];
  if (best) {
    // Only merge the scored range when it overlaps the chosen index block(s)
    // or no index block was found; otherwise it is likely a back-of-book index.
    const overlapsIndex = !indexPageNumbers.length || indexPageNumbers.some((page) => (
      page >= best.from - 2 && page <= best.to + 2
    ));
    if (overlapsIndex) {
      for (const page of list) {
        const number = Number(page.page);
        if (number >= best.from && number <= best.to && candidates.some((item) => item.page === number)) {
          picked.set(number, page);
        }
      }
    }
  }
  return [...picked.values()]
    .sort((left, right) => Number(left.page) - Number(right.page))
    .slice(0, maxPages)
    .map((page) => ({ page: Number(page.page), text: String(page.text || "") }));
}

// Deterministic fallback for generic printed TOC text (when MinerU did not
// provide an `index` block).
export function entriesFromTocPages(pages) {
  const out = [];
  for (const page of Array.isArray(pages) ? pages : []) {
    for (const item of parseTocText(page?.text || "")) {
      out.push({
        label: item.title,
        key: tocKey(item.title),
        page: normalizePage(item.page),
        level: Number(item.level) || 1,
      });
    }
  }
  return normalizeTocEntries(out);
}

function extractJsonObject(answer) {
  let text = String(answer || "").replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  text = text.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, index + 1));
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// The reader's strict parser drops entries without a page number; navigation
// still needs a printed-TOC entry like 第四章 when OCR missed its page, so keep
// page=0 here and let deterministic entries fill the number.
export function parseTocLlmAnswer(answer, { max = 400 } = {}) {
  const payload = extractJsonObject(answer);
  const list = Array.isArray(payload?.entries) ? payload.entries : [];
  const out = [];
  for (const item of list) {
    const title = normalizeTitle(item?.title ?? "");
    if (!title) continue;
    const level = Math.min(3, Math.max(1, Math.round(Number(item?.level)) || 1));
    out.push({
      title,
      level,
      page: normalizePage(item?.page),
      page2: normalizePage(item?.page2) || null,
    });
    if (out.length >= max) break;
  }
  return out;
}

function normalizedChars(value) {
  return String(value || "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

// Drop model hallucinations that have little support in the supplied TOC text.
// Small OCR corrections still pass (e.g. 寡如 -> 寡妇 shares most characters).
function sourceSupport(title, sourceChars) {
  if (!sourceChars) return 1;
  const chars = Array.from(normalizedChars(title));
  if (!chars.length) return 0;
  let matched = 0;
  for (const char of chars) if (sourceChars.includes(char)) matched += 1;
  return matched / chars.length;
}

export function mergeTocEntries(primary = [], fallback = []) {
  const first = normalizeTocEntries(primary);
  const second = normalizeTocEntries(fallback);
  if (!first.length) return second;
  if (!second.length) return first;
  const sameEntry = (left, right) => {
    if (left.key && right.key && left.key === right.key) return true;
    return titleSimilarity(left.label, right.label) >= 0.5;
  };
  const matchedFallback = new Set();
  const merged = first.map((entry) => {
    const matchIndex = second.findIndex((fallbackEntry, fallbackIndex) => (
      !matchedFallback.has(fallbackIndex) && sameEntry(entry, fallbackEntry)
    ));
    if (matchIndex < 0) return entry;
    matchedFallback.add(matchIndex);
    const fallbackEntry = second[matchIndex];
    return {
      ...entry,
      page: entry.page || fallbackEntry.page,
      level: entry.level || fallbackEntry.level,
    };
  });
  // Insert deterministic-only entries next to the surrounding fallback order so
  // an OCR miss (for example a missing page number) is never dropped.
  for (let fallbackIndex = 0; fallbackIndex < second.length; fallbackIndex += 1) {
    if (matchedFallback.has(fallbackIndex)) continue;
    const entry = second[fallbackIndex];
    let insertAt = merged.length;
    for (let next = fallbackIndex + 1; next < second.length; next += 1) {
      if (!matchedFallback.has(next)) continue;
      const primaryIndex = first.findIndex((item) => sameEntry(item, second[next]));
      if (primaryIndex >= 0) {
        const targetIndex = merged.findIndex((item) => sameEntry(item, first[primaryIndex]));
        if (targetIndex >= 0) insertAt = targetIndex;
        break;
      }
    }
    merged.splice(insertAt, 0, entry);
  }
  return normalizeTocEntries(merged);
}

export async function extractTocEntriesWithAI({
  pages = [],
  fallbackEntries = [],
  callModel = null,
  signal = null,
  totalPages = 0,
  log = () => {},
  batchSize = 6,
} = {}) {
  const fallback = normalizeTocEntries(fallbackEntries);
  const candidates = (Array.isArray(pages) ? pages : [])
    .map((page) => ({ page: Number(page?.page) || 0, text: String(page?.text || "") }))
    .filter((page) => page.page > 0 && page.text.trim());
  const summary = {
    ok: false,
    used: false,
    pages: candidates.map((page) => page.page),
    extracted: 0,
    kept: fallback.length,
    dropped: 0,
    warnings: [],
  };
  if (!candidates.length || typeof callModel !== "function") {
    return { entries: fallback, ai: summary, source: fallback.length ? "rules" : "" };
  }
  const raw = [];
  for (let start = 0; start < candidates.length; start += batchSize) {
    const batch = candidates.slice(start, start + batchSize);
    const messages = buildTocExtractionMessages(batch);
    if (!messages.length) continue;
    let response;
    try {
      response = await callModel({ messages, signal });
    } catch (error) {
      response = { ok: false, error: String(error?.message || error) };
    }
    if (!response?.ok) {
      summary.warnings.push(String(response?.error || "AI TOC extraction failed"));
      continue;
    }
    raw.push(...parseTocLlmAnswer(response.answer));
  }
  summary.extracted = raw.length;
  if (!raw.length) {
    summary.kept = fallback.length;
    return { entries: fallback, ai: summary, source: fallback.length ? "rules" : "" };
  }
  const repaired = repairTocTitles(
    raw,
    fallback.map((entry) => ({ title: entry.label, page: entry.page })),
  );
  const sourceChars = normalizedChars(candidates.map((page) => page.text).join("\n"));
  const grounded = [];
  let dropped = 0;
  for (const item of repaired) {
    if (sourceSupport(item.title, sourceChars) < 0.5) {
      dropped += 1;
      continue;
    }
    const page = normalizePage(item.page);
    if (totalPages > 0 && page > totalPages) {
      summary.warnings.push(`TOC 页码超出范围：${item.title} → ${page}`);
    }
    grounded.push({
      label: item.title,
      key: tocKey(item.title),
      page,
      level: Math.min(3, Math.max(1, Math.round(Number(item.level)) || 1)),
    });
  }
  const normalized = normalizeTocEntries(grounded);
  summary.dropped = dropped;
  summary.kept = normalized.length;
  summary.ok = normalized.length > 0;
  summary.used = summary.ok;
  if (summary.ok) {
    const entries = mergeTocEntries(normalized, fallback);
    summary.kept = entries.length;
    log("toc extraction", "llm", entries.length, "entries from", candidates.length, "pages");
    return { entries, ai: summary, source: "llm" };
  }
  return { entries: fallback, ai: summary, source: fallback.length ? "rules" : "" };
}
