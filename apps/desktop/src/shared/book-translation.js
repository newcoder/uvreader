// Bilingual book translation helpers. Translation is paragraph/block based:
// the source book stays intact and the translation is rendered beside each
// translatable block. Headings, code, images and tables are kept as source-only
// blocks so that a model response can never silently delete them.
export const BOOK_TRANSLATION_VERSION = 1;
export const BOOK_TRANSLATION_MAX_CHARS = 1_200_000;

export const BOOK_TRANSLATION_DIRECTIONS = Object.freeze([
  { id: "zh-en", source: "zh", target: "en", sourceLabel: "中文", targetLabel: "English" },
  { id: "zh-de", source: "zh", target: "de", sourceLabel: "中文", targetLabel: "Deutsch" },
  { id: "en-zh", source: "en", target: "zh-Hans", sourceLabel: "English", targetLabel: "简体中文" },
  { id: "en-de", source: "en", target: "de", sourceLabel: "English", targetLabel: "Deutsch" },
  {
    id: "de-zh",
    source: "de",
    target: "zh-Hans",
    sourceLabel: "Deutsch",
    targetLabel: "简体中文",
  },
  { id: "de-en", source: "de", target: "en", sourceLabel: "Deutsch", targetLabel: "English" },
  {
    id: "wenyan-zh",
    source: "lzh",
    target: "zh-Hans",
    sourceLabel: "文言文",
    targetLabel: "现代中文",
    style: "把文言文翻译成准确、通顺的现代汉语。保留人名、地名、书名和原意；不要改成注释、评论或学术论文；逐段翻译，不增删。",
  },
]);

export const BOOK_TRANSLATION_MODES = Object.freeze([
  { id: "none", label: "不翻译" },
  { id: "translated", label: "仅译文" },
  { id: "stacked", label: "上下对照" },
  { id: "side", label: "左右对照" },
  { id: "script", label: "简繁转换" },
]);

export function normalizeBookTranslationDirection(value) {
  const id = String(value || "").trim();
  return BOOK_TRANSLATION_DIRECTIONS.some((item) => item.id === id) ? id : "zh-en";
}

export function translationLanguagePair(value) {
  const id = normalizeBookTranslationDirection(value);
  return BOOK_TRANSLATION_DIRECTIONS.find((item) => item.id === id) || BOOK_TRANSLATION_DIRECTIONS[0];
}

// Default file/display suffix for generated books. A translated-only edition
// is named after the target language; bilingual editions use one shared
// label. A no-op translation keeps the original name.
export function normalizeTranslationTarget(value) {
  const target = String(value || "").trim().toLowerCase();
  if (target === "zh-hans" || target === "zh-hant" || target === "zh-cn") return "zh";
  return ["en", "zh", "de"].includes(target) ? target : "";
}

export function translationOutputSuffix({ mode = "none", direction = "zh-en" } = {}) {
  const pair = translationLanguagePair(direction);
  const source = pair.source === "lzh" ? "zh" : pair.source;
  const target = String(pair.target || "").toLowerCase().startsWith("zh") ? "zh" : pair.target;
  if (mode === "stacked" || mode === "side") {
    if (pair.id === "wenyan-zh") return "（文白对照）";
    const pairName = [source, target].sort().join("-");
    if (pairName === "en-zh") return "（中英对照）";
    if (pairName === "de-zh") return "（中德对照）";
    if (pairName === "de-en") return "（英德对照）";
    return `（${pair.sourceLabel}${pair.targetLabel}对照）`;
  }
  if (mode !== "translated") return "";
  if (pair.target === pair.source) return "";
  if (pair.id === "wenyan-zh") return "（白话）";
  if (target === "en") return "（English）";
  if (target === "zh") return "（中文）";
  return `（${pair.targetLabel}）`;
}

// The source language is detected automatically; whether a Chinese source is
// literary Chinese remains a manual choice. `target` empty means the original
// automatic mapping (Chinese→English, English/German→Chinese).
export function directionForSource({ language = "", classical = false, target = "" } = {}) {
  const value = String(language || "").toLowerCase();
  const wanted = normalizeTranslationTarget(target);
  if (classical) {
    if (value !== "zh" || (wanted && wanted !== "zh")) return "";
    return "wenyan-zh";
  }
  const defaultTarget = { zh: "en", en: "zh", de: "zh" }[value] || "";
  const effectiveTarget = wanted || defaultTarget;
  if (!effectiveTarget || effectiveTarget === value) return "";
  return `${value}-${effectiveTarget}`;
}

export function parseTranslationGlossary(value) {
  const lines = Array.isArray(value) ? value : String(value || "").split(/\r?\n/);
  const seen = new Set();
  const result = [];
  for (const line of lines) {
    let source = "";
    let target = "";
    if (line && typeof line === "object") {
      source = String(line.source || "").trim();
      target = String(line.target || "").trim();
    } else {
      const text = String(line || "").trim();
      if (!text || text.startsWith("#")) continue;
      const match = /^(.+?)\s*(?:=>|→|=|：|:)\s*(.+)$/.exec(text);
      if (!match) continue;
      source = match[1].trim();
      target = match[2].trim();
    }
    source = source.slice(0, 120);
    target = target.slice(0, 120);
    if (!source || !target || seen.has(source)) continue;
    seen.add(source);
    result.push({ source, target });
    if (result.length >= 300) break;
  }
  return result;
}

export function scriptOutputSuffix(script = "t") {
  return script === "s" ? "（简体）" : "（繁體）";
}

export function appendTranslationSuffix(base, suffix) {
  const value = String(base || "").trim();
  const tail = String(suffix || "").trim();
  if (!value || !tail || value.endsWith(tail)) return value;
  return `${value}${tail}`;
}

function cleanText(value) {
  return String(value == null ? "" : value).replace(/\r\n?/g, "\n").trim();
}

function plainBlocks(text) {
  const source = cleanText(text);
  if (!source) return [];
  const parts = source.split(/\n{2,}/);
  const list = parts.length > 1 ? parts : source.split("\n");
  return list.map((item) => item.trim()).filter(Boolean);
}

function markdownBlocks(text) {
  const source = cleanText(text);
  if (!source) return [];
  const lines = source.split("\n");
  const blocks = [];
  let current = [];
  let fence = "";
  const flush = () => {
    const value = current.join("\n").trim();
    if (value) blocks.push(value);
    current = [];
  };
  for (const line of lines) {
    if (fence) {
      current.push(line);
      if (line.trim().startsWith(fence) && line.trim().length >= 3) {
        fence = "";
        flush();
      }
      continue;
    }
    const open = line.match(/^\s*(```+|~~~+)/);
    if (open) {
      flush();
      fence = open[1];
      current.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

function markdownTranslatable(block) {
  const text = String(block || "").trim();
  if (!text) return false;
  // Internal headings are translated together with their following paragraphs;
  // the TOC itself still uses the original chapter titles.
  if (/^(```|~~~)/.test(text)) return false;
  // Markdown tables and raw HTML cannot be translated safely block-by-block.
  // A leading ">" is a block quote, not HTML, and should be translated.
  if (/^\s*\|/.test(text)) return false;
  if (/^\s*<[a-zA-Z!/]/.test(text)) return false;
  // Alt text may contain citation brackets (`Training [13]`), so do not stop
  // the alt group at the first `]`; match up to the real `](url)`.
  if (/!\[[^\n]*?\]\([^)]*\)|<img\b/i.test(text)) return false;
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(text)) return false;
  if (/^\s*(?:\$\$|\\\[)/.test(text)) return false;
  return true;
}

// Returns stable block IDs plus a translatable flag. Blank-line separation is
// preserved for plain text; Markdown fenced code blocks are kept intact even
// when they contain blank lines.
export function splitTranslationBlocks(text, { markdown = false, chapterIndex = 0 } = {}) {
  const values = markdown ? markdownBlocks(text) : plainBlocks(text);
  return values.map((source, index) => ({
    id: `c${chapterIndex}-b${index + 1}`,
    source,
    markdown: Boolean(markdown),
    translatable: markdown ? markdownTranslatable(source) : true,
  }));
}

export function buildBookTranslationMessages({
  blocks = [],
  direction = "zh-en",
  bookTitle = "",
  chapterTitle = "",
  glossary = "",
  lineAlign = false,
} = {}) {
  const pair = translationLanguagePair(direction);
  const rows = blocks.map((block) => ({
    id: String(block.id || ""),
    text: String(block.source || ""),
  }));
  const terms = parseTranslationGlossary(glossary);
  const glossaryText = terms.length
    ? `术语表（原文出现时必须使用对应译名，不得改写）：\n${terms.map((term) => `- ${term.source} → ${term.target}`).join("\n")}`
    : "";
  const lineText = lineAlign
    ? "逐行对齐：每个输入项是一行，只翻译该行；不要合并、拆分或省略行，返回的行数与输入相同。"
    : "";
  return [
    {
      role: "system",
      content: [
        "你是一名专业的文学与学术图书译者。",
        pair.style || `把每一段从${pair.sourceLabel}翻译成${pair.targetLabel}。`,
        "保持段落边界和 Markdown 结构（标题/列表/引用等）；不增删内容，不总结，不解释，不加引号。",
        "JSON 字符串内按标准 JSON 规则转义双引号和换行；公式中的 LaTeX 命令保持原样，不要额外增加反斜杠或重复转义。",
        "正文引用标注和参考文献编号必须原样保留：[1]、[ 2]、[1, 2]、[1–3]、上标数字、作者-年份标注（如 Smith et al., 2020）、文献条目开头的 1. / 1] / [1] 编号、DOI/URL 等不要翻译、删除或改写；不要改变括号、方括号和其中的空格，不要合并或拆分参考文献条目。",
        "专有名词、人名、地名和术语在整本书中保持一致；不确定的专名保留原文并在必要时音译。",
        glossaryText,
        lineText,
        "只输出 JSON，不要 Markdown 代码围栏。",
      ].filter(Boolean).join("\n"),
    },
    {
      role: "user",
      content: [
        `书籍：${String(bookTitle || "(未命名)")}`,
        chapterTitle ? `章节：${chapterTitle}` : "",
        `目标语言：${pair.targetLabel}`,
        "逐段翻译下面的 JSON 数组。每项必须返回相同 id。JSON 形状：{\"translations\":[{\"id\":\"c0-b1\",\"text\":\"译文\"}]}",
        "",
        JSON.stringify(rows, null, 2),
      ].filter(Boolean).join("\n"),
    },
  ];
}

function skipJsonWhitespace(text, index) {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
}

function findStringEnd(text, start) {
  let i = start + 1;
  let escaped = false;
  for (; i < text.length; i += 1) {
    const char = text[i];
    if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (char === '"') return i;
  }
  return -1;
}

function looksLikeNextObjectKey(text, commaIndex) {
  let i = skipJsonWhitespace(text, commaIndex + 1);
  if (text[i] === "}") return true;
  if (text[i] !== '"') return false;
  const end = findStringEnd(text, i);
  if (end < 0) return false;
  i = skipJsonWhitespace(text, end + 1);
  return text[i] === ":";
}

function looksLikeNextArrayValue(text, commaIndex) {
  const i = skipJsonWhitespace(text, commaIndex + 1);
  if (i >= text.length) return false;
  return /["{\[\]\-0-9tfn]/.test(text[i]);
}

function isClosingStringQuote(text, quoteIndex, isKey, container) {
  const nextIndex = skipJsonWhitespace(text, quoteIndex + 1);
  if (nextIndex >= text.length) return true;
  const next = text[nextIndex];
  if (isKey) return next === ":";
  if (next === "}" || next === "]") return true;
  if (next !== ",") return false;
  if (container?.type === "object") return looksLikeNextObjectKey(text, nextIndex);
  return looksLikeNextArrayValue(text, nextIndex);
}

// Models sometimes copy a source quote or LaTeX backslash into a JSON string
// without escaping it (for example `$" \bigotimes "$` becomes `$\\" ...`).
// Repair those strings, unescaped control chars and code fences locally so a
// single malformed quote does not throw away a complete translation chunk.
function repairJsonText(value) {
  const text = String(value == null ? "" : value);
  const stack = [];
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '"') {
      const container = stack[stack.length - 1];
      const isKey = container?.type === "object" && container.expectKey === true;
      out += '"';
      i += 1;
      let closed = false;
      while (i < text.length) {
        const current = text[i];
        if (current === "\\") {
          let count = 0;
          while (text[i + count] === "\\") count += 1;
          if (text[i + count] === '"') {
            const quoteIndex = i + count;
            const closing = count % 2 === 0 && isClosingStringQuote(text, quoteIndex, isKey, container);
            if (closing) {
              out += `${"\\".repeat(count)}"`;
              i = quoteIndex + 1;
              closed = true;
              break;
            }
            if (count % 2 === 1) out += `${"\\".repeat(count)}"`;
            else out += `${"\\".repeat(count === 0 ? 1 : count - 1)}"`;
            i = quoteIndex + 1;
            continue;
          }
          out += "\\".repeat(count);
          i += count;
          continue;
        }
        if (current === '"') {
          if (isClosingStringQuote(text, i, isKey, container)) {
            out += '"';
            i += 1;
            closed = true;
            break;
          }
          out += '\\"';
          i += 1;
          continue;
        }
        if (current === "\n") { out += "\\n"; i += 1; continue; }
        if (current === "\r") { out += "\\r"; i += 1; continue; }
        if (current === "\t") { out += "\\t"; i += 1; continue; }
        if (current < " ") {
          out += `\\u${current.charCodeAt(0).toString(16).padStart(4, "0")}`;
          i += 1;
          continue;
        }
        out += current;
        i += 1;
      }
      if (!closed) return "";
      if (container?.type === "object" && isKey) container.expectKey = false;
      continue;
    }
    if (char === "{") {
      stack.push({ type: "object", expectKey: true });
      out += char;
      i += 1;
      continue;
    }
    if (char === "}") {
      stack.pop();
      out += char;
      i += 1;
      continue;
    }
    if (char === "[") {
      stack.push({ type: "array", expectKey: false });
      out += char;
      i += 1;
      continue;
    }
    if (char === "]") {
      stack.pop();
      out += char;
      i += 1;
      continue;
    }
    if (char === ",") {
      const container = stack[stack.length - 1];
      if (container?.type === "object") container.expectKey = true;
      out += char;
      i += 1;
      continue;
    }
    if (char === ":" && stack.length) {
      const container = stack[stack.length - 1];
      if (container.type === "object") container.expectKey = false;
      out += char;
      i += 1;
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

function parseJsonValue(value) {
  let text = String(value == null ? "" : value).replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  const fence = /```(?:json|JSON)?\s*\n?([\s\S]*?)```/.exec(text);
  if (fence) text = fence[1].trim();
  const candidates = [text];
  const start = text.search(/[\{\[]/);
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Fall through to the tolerant repair below.
    }
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const repaired = repairJsonText(candidate).replace(/,\s*([}\]])/g, "$1");
    if (!repaired) continue;
    try {
      const parsed = JSON.parse(repaired);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Fall through to other candidates or the row scanner in the caller.
    }
  }
  // Reasoning models or chatty wording can precede the JSON object. Try each
  // opening brace/bracket as a possible start before giving up.
  const starts = [];
  const opener = /[\{\[]/g;
  let match;
  while ((match = opener.exec(text)) && starts.length < 24) starts.push(match.index);
  for (const offset of starts.slice(1)) {
    const slice = text.slice(offset);
    const tail = Math.max(slice.lastIndexOf("}"), slice.lastIndexOf("]"));
    if (tail <= 0) continue;
    const candidate = slice.slice(0, tail + 1);
    for (const raw of [candidate, repairJsonText(candidate)]) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      } catch {
        // Keep trying the next candidate.
      }
    }
  }
  return null;
}

function cleanTranslationText(raw) {
  if (typeof raw === "string") return raw.trim();
  if (!raw || typeof raw !== "object") return "";
  for (const key of ["text", "translation", "content", "translated", "target"]) {
    if (typeof raw[key] === "string" && raw[key].trim()) return raw[key].trim();
  }
  return "";
}

function rowId(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "";
  for (const key of ["id", "blockId", "block_id", "key"]) {
    if (row[key] != null && String(row[key]).trim()) return String(row[key]).trim();
  }
  return "";
}

function rowText(row) {
  if (typeof row === "string") return row.trim();
  if (Array.isArray(row) && row.length >= 2) return cleanTranslationText(row[1]);
  if (!row || typeof row !== "object") return "";
  for (const key of ["text", "translation", "content", "translated", "target"]) {
    if (typeof row[key] === "string" && row[key].trim()) return row[key].trim();
  }
  return "";
}

function collectTranslationRows(value, wantedIds, wanted, result, depth = 0) {
  if (!value || typeof value !== "object" || depth > 4) return;
  if (Array.isArray(value)) {
    if (value.length && value.length === wantedIds.length && value.every((item) => typeof item === "string")) {
      value.forEach((item, index) => {
        const text = item.trim();
        if (text) result.set(String(wantedIds[index]), text);
      });
      return;
    }
    for (const item of value) {
      const id = rowId(item);
      if (id && wanted.has(id)) {
        const text = rowText(item);
        if (text) result.set(id, text);
        continue;
      }
      if (Array.isArray(item)) {
        const arrayId = String(item[0] ?? "").trim();
        if (wanted.has(arrayId)) {
          const text = rowText(item);
          if (text) result.set(arrayId, text);
        }
        continue;
      }
      if (item && typeof item === "object") {
        collectTranslationRows(item, wantedIds, wanted, result, depth + 1);
      }
    }
    return;
  }
  const ownId = rowId(value);
  if (ownId && wanted.has(ownId)) {
    const text = rowText(value);
    if (text) result.set(ownId, text);
    return;
  }
  for (const key of ["translations", "results", "blocks", "items", "rows", "data", "output"]) {
    if (key in value && value[key] && value[key] !== value) {
      collectTranslationRows(value[key], wantedIds, wanted, result, depth + 1);
    }
  }
  for (const [key, raw] of Object.entries(value)) {
    if (!wanted.has(String(key))) continue;
    const text = cleanTranslationText(raw);
    if (text) result.set(String(key), text);
  }
}

function decodeLooseJsonString(raw) {
  const repaired = repairJsonText(`{"v":"${raw}"}`);
  if (!repaired) return "";
  try {
    const parsed = JSON.parse(repaired);
    return typeof parsed?.v === "string" ? parsed.v : "";
  } catch {
    return "";
  }
}

// Last-resort extraction for a response that is still not valid JSON after
// string repair (for example an object missing a closing brace). It scans
// `"id": "...", "text": "..."` rows directly so one syntax slip in the final
// punctuation does not lose every translation.
function harvestLooseTranslationRows(answer, wanted, result) {
  const text = String(answer == null ? "" : answer);
  const idRe = /"(?:id|blockId|block_id|key)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let match;
  while ((match = idRe.exec(text))) {
    let id = match[1];
    try {
      id = JSON.parse(`"${match[1]}"`);
    } catch {
      // Keep the raw id.
    }
    id = String(id || "").trim();
    if (!wanted.has(id)) continue;
    const afterId = match.index + match[0].length;
    const tail = text.slice(afterId, afterId + 220);
    const field = /^\s*,\s*"(?:text|translation|content|translated|target)"\s*:\s*"/.exec(tail);
    if (!field) continue;
    const valueStart = afterId + field[0].length;
    let i = valueStart;
    let end = -1;
    while (i < text.length) {
      const char = text[i];
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === '"') {
        const next = skipJsonWhitespace(text, i + 1);
        if (text[next] === "}") {
          end = i;
          break;
        }
        if (text[next] === ",") {
          let j = skipJsonWhitespace(text, next + 1);
          if (text[j] === '"') {
            const keyEnd = findStringEnd(text, j);
            if (keyEnd > 0 && text[skipJsonWhitespace(text, keyEnd + 1)] === ":") {
              end = i;
              break;
            }
          }
        }
      }
      i += 1;
    }
    if (end < 0) continue;
    const decoded = decodeLooseJsonString(text.slice(valueStart, end)).trim();
    if (decoded) result.set(id, decoded);
    idRe.lastIndex = Math.max(idRe.lastIndex, end + 1);
  }
}

// Accepts the documented {translations:[...]} shape, a plain top-level array,
// a {blockId: text} map, and responses with unescaped quotes/newlines inside
// strings. Missing IDs are returned as an error by the caller.
export function parseBookTranslationAnswer(answer, expectedIds = []) {
  const wantedIds = (Array.isArray(expectedIds) ? expectedIds : []).map(String);
  const wanted = new Set(wantedIds);
  const result = new Map();
  const data = parseJsonValue(answer);
  if (data) collectTranslationRows(data, wantedIds, wanted, result);
  if (!result.size) harvestLooseTranslationRows(answer, wanted, result);
  return result;
}
