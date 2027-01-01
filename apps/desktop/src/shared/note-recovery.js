// Shared note-label, blockquote-note and marker-candidate helpers.
//
// Extracted PDFs lose footnote markers in several ways: the superscript glyph
// disappears, OCR flattens it to a plain digit (including circled numbers such
// as ㉓), or the marker gets absorbed into inline math as a superscript. These
// helpers normalize labels in a language/format-neutral way so the polish
// pipeline, sidecar LLM repair and tests share one parser.

export const CIRCLED_CLASS =
  "\\u2460-\\u2473\\u24EA-\\u24F4\\u2776-\\u2793\\u3251-\\u325F\\u32B1-\\u32BF";
export const CIRCLED_CHAR_RE = new RegExp(`[${CIRCLED_CLASS}]`, "u");
export const CIRCLED_RE = new RegExp(`[${CIRCLED_CLASS}]`, "gu");

const CIRCLED_RANGES = [
  [0x2460, 0x2473, 1], // ①..⑳
  [0x24ea, 0x24ea, 0], // ⓪
  [0x24eb, 0x24f4, 11], // ⓫..⓴
  [0x2776, 0x277f, 1], // ❶..❿
  [0x2780, 0x2789, 1], // ➀..➉
  [0x278a, 0x2793, 1], // ➊..➓
  [0x3251, 0x325f, 21], // ㉑..㉟
  [0x32b1, 0x32bf, 36], // ㊱..㊿
];

const SUPERSCRIPT_DIGITS = {
  "\u2070": "0",
  "\u00b9": "1",
  "\u00b2": "2",
  "\u00b3": "3",
  "\u2074": "4",
  "\u2075": "5",
  "\u2076": "6",
  "\u2077": "7",
  "\u2078": "8",
  "\u2079": "9",
};
const SUPERSCRIPT_RUN_RE = /[\u2070\u00b9\u00b2\u00b3\u2074-\u2079]+/g;

const PLAIN_LABEL_RE = /^([0-9０-９]{1,3})(?![0-9０-９])/;
const NOTE_KEYWORD_LABEL_RE = /^(?:注|註)\s*([0-9０-９]{1,3}|[\u2460-\u2473\u24EA-\u24F4\u2776-\u2793\u3251-\u325F\u32B1-\u32BF])/u;
const BRACKET_LABEL_RE = new RegExp(
  `^([（(〔【〖\\[])\\s*([0-9０-９]{1,3}|[${CIRCLED_CLASS}])\\s*([）)〕】〗\\]])`,
  "u",
);
const LATEX_SUP_LABEL_RE = /^\$\^\s*\{([^{}]*)\}\$/;
const HTML_SUP_LABEL_RE = /^<sup\b[^>]*>([\s\S]*?)<\/sup>/i;
const STAR_LABEL_RE = /^(?:(?:\\?\*){1,3}|＊{1,3}|[†‡])/;
const PAGE_SUFFIX_RE = /[（(]\s*第\s*(\d{1,4})\s*页\s*[)）]\s*$/;
const PAGE_COMMENT_RE = /^<!--\s*page:(\d+)(?:\s+printed:(\d+))?\s*-->$/;

export function toAsciiDigits(value) {
  return String(value ?? "").replace(/[０-９]/g, (digit) =>
    String.fromCharCode(digit.charCodeAt(0) - 0xfee0),
  );
}

export function parseCircledNumber(ch) {
  const text = String(ch ?? "");
  if (!text) return null;
  const cp = text.codePointAt(0);
  for (const [start, end, base] of CIRCLED_RANGES) {
    if (cp >= start && cp <= end) return cp - start + base;
  }
  return null;
}

export function decodeSuperscriptDigits(value) {
  const text = String(value ?? "");
  if (!text) return null;
  let out = "";
  for (const char of text) {
    if (!Object.prototype.hasOwnProperty.call(SUPERSCRIPT_DIGITS, char)) return null;
    out += SUPERSCRIPT_DIGITS[char];
  }
  return out;
}

export function extractSuperscriptRuns(text) {
  const runs = [];
  const source = String(text ?? "");
  SUPERSCRIPT_RUN_RE.lastIndex = 0;
  let match;
  while ((match = SUPERSCRIPT_RUN_RE.exec(source))) {
    const value = decodeSuperscriptDigits(match[0]);
    if (value == null) continue;
    runs.push({ index: match.index, length: match[0].length, raw: match[0], value });
  }
  return runs;
}

function labelNumberFromToken(token) {
  const raw = String(token ?? "").trim();
  if (!raw) return null;
  const compact = toAsciiDigits(raw);
  if (/^\d{1,4}$/.test(compact)) return Number(compact);
  // OCR sometimes spaces multi-digit labels inside superscripts ("1 5").
  if (/^\s*\d(?:\s*\d)*\s*$/.test(compact)) {
    const joined = compact.replace(/\s+/g, "");
    return joined ? Number(joined) : null;
  }
  const first = [...raw][0];
  return first ? parseCircledNumber(first) : null;
}

export function parseNoteLabel(text, { allowGlued = false } = {}) {
  const source = String(text ?? "");
  const trimmed = source.replace(/^[ \t\u3000]+/, "");
  if (!trimmed) return null;
  const finish = (raw, number) => ({
    raw,
    label: raw.trim(),
    number,
    rest: trimmed.slice(raw.length),
  });

  let match = LATEX_SUP_LABEL_RE.exec(trimmed);
  if (match) {
    const number = labelNumberFromToken(match[1]);
    if (number != null) return finish(match[0], number);
  }
  match = HTML_SUP_LABEL_RE.exec(trimmed);
  if (match) {
    const plain = String(match[1] ?? "").replace(/<[^>]+>/g, "").trim();
    const number = labelNumberFromToken(plain);
    if (number != null) return finish(match[0], number);
  }
  match = STAR_LABEL_RE.exec(trimmed);
  if (match) return finish(match[0], null);

  match = BRACKET_LABEL_RE.exec(trimmed);
  if (match) {
    const token = match[2];
    const number = /^[0-9０-９]+$/.test(token)
      ? Number(toAsciiDigits(token))
      : parseCircledNumber(token);
    if (number != null) return finish(match[0], number);
  }
  match = NOTE_KEYWORD_LABEL_RE.exec(trimmed);
  if (match) {
    const token = match[1];
    const number = /^[0-9０-９]+$/.test(token)
      ? Number(toAsciiDigits(token))
      : parseCircledNumber(token);
    if (number != null) return finish(match[0], number);
  }
  const first = [...trimmed][0] || "";
  const circled = parseCircledNumber(first);
  if (circled != null) return finish(first, circled);

  match = PLAIN_LABEL_RE.exec(trimmed);
  if (!match) return null;
  const digits = match[1];
  const next = trimmed.slice(match[0].length, match[0].length + 2);
  const immediate = next[0] || "";
  const after = next[1] || "";
  if (/^[%‰°′″]/.test(immediate)) return null;
  if (immediate === "." && /\d/.test(after)) return null;
  if (/[0-9０-９]/.test(immediate)) return null;
  if (/[A-Za-z/\\]/.test(immediate)) return null;
  const punctuationDelimiter = /[.．、)）:：\]】〕〗]/.test(immediate);
  const whitespaceDelimiter = !immediate || /\s/.test(immediate);
  const gluedDelimiter = allowGlued &&
    (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(immediate)
      || /[（(《“"'‘“〔【〖\[{]/.test(immediate));
  if (!punctuationDelimiter && !whitespaceDelimiter && !gluedDelimiter) return null;
  return finish(digits, Number(toAsciiDigits(digits)));
}

export function noteLabelOf(paragraph) {
  const parsed = parseNoteLabel(paragraph, { allowGlued: false });
  return parsed?.label || "";
}

export function noteSymbolLabel(raw) {
  const value = String(raw ?? "").trim().replace(/^\\+/, "").replace(/＊/g, "*");
  if (/^\*{1,3}$/.test(value)) return value;
  if (value === "†" || value === "‡") return value;
  return "";
}

export function noteLabelNumber(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  const compact = toAsciiDigits(value);
  if (/^\s*\d(?:\s*\d)*\s*$/.test(compact)) {
    const joined = compact.replace(/\s+/g, "");
    return joined ? Number(joined) : null;
  }
  const parsed = parseNoteLabel(value, { allowGlued: true });
  if (parsed?.number != null) return parsed.number;
  if (/^\d{1,4}$/.test(compact)) return Number(compact);
  const first = [...value][0];
  return first ? parseCircledNumber(first) : null;
}

export function stripPageSuffix(text) {
  const source = String(text ?? "");
  const match = PAGE_SUFFIX_RE.exec(source);
  if (!match) return { text: source.trim(), page: 0 };
  return {
    text: source.slice(0, match.index).trim(),
    page: Number(match[1]) || 0,
  };
}

export function parsePageComment(line) {
  const match = PAGE_COMMENT_RE.exec(String(line ?? "").trim());
  if (!match) return null;
  const raw = Number(match[1]) || 0;
  const printed = Number(match[2]) || raw;
  return { raw, printed };
}

export function isBlockquoteParagraph(text) {
  const lines = String(text ?? "").split(/\r?\n/).filter((line) => line.trim());
  return lines.length > 0 && lines.every((line) => /^\s*>/.test(line));
}

// Parse a Markdown blockquote footnote. pdf_tool appends `（第 N 页）` to every
// page footnote; some books keep that suffix, others only keep a circled/numeric
// label. Unlabelled blockquotes with a page suffix are kept so a later sequence
// pass can recover a missing label (e.g. 5, [lost 6], 7).
export function parseBlockquoteNote(paragraph) {
  const source = String(paragraph ?? "");
  if (!isBlockquoteParagraph(source)) return null;
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*>\s?/, "").trim())
    .filter(Boolean);
  const joined = lines.join(" ").trim();
  if (!joined) return null;
  const suffix = stripPageSuffix(joined);
  const clean = suffix.text;
  const parsed = parseNoteLabel(clean, { allowGlued: true });
  const page = suffix.page || 0;
  const hasLabel = Boolean(parsed);
  if (!page && !hasLabel) return null;
  return {
    page,
    label: parsed?.label || "",
    number: parsed?.number ?? null,
    text: clean,
    rest: parsed ? parsed.rest : clean,
    hadLabel: hasLabel,
  };
}

// Infer missing labels only when an unlabeled run fills an exact numeric gap
// between surrounding notes (e.g. 5, <unlabeled>, 7 -> 6). Never guess beyond
// the evidence in the surrounding sequence.
export function inferMissingNoteLabels(notes) {
  const list = Array.isArray(notes) ? notes : [];
  let index = 0;
  while (index < list.length) {
    const note = list[index];
    if (!note || note.number != null || String(note.label || "").trim()) {
      index += 1;
      continue;
    }
    const start = index;
    let end = index;
    while (
      end + 1 < list.length &&
      list[end + 1] &&
      list[end + 1].number == null &&
      !String(list[end + 1].label || "").trim()
    ) {
      end += 1;
    }
    let previous = null;
    for (let cursor = start - 1; cursor >= 0; cursor -= 1) {
      if (list[cursor]?.number != null) {
        previous = list[cursor];
        break;
      }
      if (String(list[cursor]?.label || "").trim()) break;
    }
    let next = null;
    for (let cursor = end + 1; cursor < list.length; cursor += 1) {
      if (list[cursor]?.number != null) {
        next = list[cursor];
        break;
      }
      if (String(list[cursor]?.label || "").trim()) break;
    }
    const runLength = end - start + 1;
    let firstNumber = null;
    if (previous && next && next.number - previous.number - 1 === runLength) {
      firstNumber = previous.number + 1;
    } else if (!previous && next && next.number > 1 && next.number - 1 === runLength) {
      firstNumber = 1;
    }
    if (firstNumber != null) {
      for (let offset = 0; offset < runLength; offset += 1) {
        const target = list[start + offset];
        const value = firstNumber + offset;
        target.number = value;
        target.label = String(value);
        target.inferred = true;
      }
    }
    index = end + 1;
  }
  return list;
}

// OCR frequently misreads circled labels past 9 (or loses them entirely),
// producing duplicate/out-of-order numbers in an endnotes block. When a block
// shows repeated ordering damage, the physical order of its notes is the only
// reliable sequence: renumber that block consecutively. Clean blocks keep their
// printed labels (only a single repeated label or minor OCR issue is left for
// the normal duplicate/label review points).
export function repairCorruptedNoteLabels(notes) {
  const list = Array.isArray(notes) ? notes : [];
  if (list.length < 2) return false;
  const values = list.map((note) =>
    note && note.number != null && Number.isFinite(Number(note.number))
      ? Number(note.number)
      : null,
  );
  const numeric = values.filter((value) => value != null);
  let decreases = 0;
  const seen = new Set();
  let duplicates = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value == null) continue;
    if (index > 0 && values[index - 1] != null && value < values[index - 1]) {
      decreases += 1;
    }
    if (seen.has(value)) duplicates += 1;
    else seen.add(value);
  }
  const missing = values.length - numeric.length;
  const corrupted =
    decreases >= 2 ||
    (duplicates >= 3 && seen.size <= Math.ceil(numeric.length * 0.6)) ||
    (missing >= 3 && missing >= Math.max(3, numeric.length));
  if (!corrupted) return false;
  list.forEach((note, index) => {
    if (!note || typeof note !== "object") return;
    const value = index + 1;
    note.number = value;
    note.label = String(value);
    note.labelRepaired = true;
  });
  return true;
}

export function noteBodyFromParsed(text, parsed = null) {
  const source = String(text ?? "");
  const info = parsed || parseNoteLabel(source, { allowGlued: true });
  const rest = info ? info.rest : source;
  return String(rest ?? "")
    .replace(/^[\s.．、)）〕】〗\]]+/, "")
    .trimStart();
}

// Mask code/math/HTML/comments while preserving string length so regex match
// indexes can still slice the original paragraph.
export function maskMarkerSearchText(text) {
  let value = String(text ?? "");
  const mask = (re) => {
    value = value.replace(re, (whole) => "\u0000".repeat(whole.length));
  };
  mask(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi);
  mask(/```[\s\S]*?```/g);
  mask(/`[^`\n]*`/g);
  mask(/\$\$[\s\S]*?\$\$/g);
  mask(/\\\[[\s\S]*?\\\]/g);
  mask(/\\\([\s\S]*?\\\)/g);
  mask(/\$[^$\n]+?\$/g);
  mask(/<!--[\s\S]*?-->/g);
  mask(/<[^>]+>/g);
  return value;
}

const NEXT_UNIT_CHARS = new Set(
  "个只种类项条次年月日时分秒度米克维章节页题图式卷册版号倍位名本片段字形步层级组对双套批份周天岁亿万".split(""),
);
const PREV_REFERENCE_CHARS = new Set("图表式页码题卷册版号".split(""));

export function findMarkerCandidates(text, targetNumbers, { minScore = 2 } = {}) {
  const source = String(text ?? "");
  const targets = targetNumbers instanceof Set
    ? targetNumbers
    : new Set(targetNumbers || []);
  if (!targets.size || !source) return [];
  const masked = maskMarkerSearchText(source);
  const out = [];
  const pushCandidate = (candidate) => {
    if (candidate.score >= minScore) out.push(candidate);
  };
  for (const match of masked.matchAll(/([0-9０-９]{1,3})(?![0-9０-９])/g)) {
    const index = match.index;
    const raw = match[0];
    const value = Number(toAsciiDigits(raw));
    if (!targets.has(value)) continue;
    const prev = masked[index - 1] || "";
    const next = masked[index + raw.length] || "";
    if (/[0-9０-９]/.test(prev)) continue;
    const lineStart = masked.lastIndexOf("\n", index - 1) + 1;
    if (!masked.slice(lineStart, index).trim()) continue;
    if (next === "." && /\d/.test(masked[index + raw.length + 1] || "")) continue;
    if (prev === "." && /\d/.test(masked[index - 2] || "")) continue;
    if (/[A-Za-z%‰°′″]/.test(next)) continue;
    if (/[A-Za-z0-9.+\-/=^_~\\]/.test(prev)) continue;
    const beforeTrimmed = masked.slice(lineStart, index).replace(/\s+$/, "");
    if (beforeTrimmed.endsWith("第")) continue;
    const afterTrimmed = masked.slice(index + raw.length).replace(/^\s+/, "");
    const nextNonSpace = afterTrimmed[0] || "";
    const beforeImmediateSpace = /\s/.test(prev);
    if (beforeImmediateSpace && NEXT_UNIT_CHARS.has(nextNonSpace)) continue;
    // Numeric lists like "0,1,5,20,100" are values, not note markers.
    const before = masked.slice(0, index);
    const after = masked.slice(index + raw.length);
    if (/[0-9]\s*[,，、;；/\-–]\s*$/.test(before) && /^\s*[,，、;；/\-–]\s*[0-9]/.test(after)) {
      continue;
    }
    let score = 0;
    if (/[。！？.!?]/.test(next)) score += 5;
    else if (/[，,、；;：:]/.test(next)) score += 4;
    else if (/[）)\]】》”’"'…—]/.test(next)) score += 3;
    else if (!next) score += 3;
    else if (/\s/.test(next)) score += 2;
    else if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(next)) {
      score += NEXT_UNIT_CHARS.has(next) ? -4 : 2;
    } else if (/[$<(“"《【]/.test(next)) {
      score += 1;
    } else {
      score += 1;
    }
    if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(prev)) score += 1;
    else if (/[）)\]】》”’"']/.test(prev)) score += 2;
    else if (/[，,、；;：:]/.test(prev)) score += 1;
    if (PREV_REFERENCE_CHARS.has(prev)) score -= 2;
    if (NEXT_UNIT_CHARS.has(nextNonSpace)) score -= 3;
    pushCandidate({
      kind: "digit",
      number: value,
      index,
      length: raw.length,
      raw,
      score,
      prev,
      next,
      context: source.slice(Math.max(0, index - 36), index + raw.length + 36),
    });
  }
  for (const run of extractSuperscriptRuns(masked)) {
    const value = Number(run.value);
    if (!targets.has(value)) continue;
    const prev = masked[run.index - 1] || "";
    const next = masked[run.index + run.length] || "";
    if (/[A-Za-z]/.test(prev)) continue;
    let score = 7;
    if (/[。，,.;:!?]/.test(next)) score += 2;
    else if (!next || /\s/.test(next)) score += 1;
    if (/[\u3400-\u9fff]/.test(prev)) score += 1;
    pushCandidate({
      kind: "superscript",
      number: value,
      index: run.index,
      length: run.length,
      raw: run.raw,
      score,
      prev,
      next,
      context: source.slice(Math.max(0, run.index - 36), run.index + run.length + 36),
    });
  }
  out.sort((left, right) => left.index - right.index);
  return out;
}

export function applyCandidateReplacements(text, replacements) {
  const source = String(text ?? "");
  const list = [...(Array.isArray(replacements) ? replacements : [])]
    .filter((item) => item && Number.isInteger(item.index) && item.length > 0)
    .sort((left, right) => right.index - left.index);
  let out = source;
  let lastStart = Number.POSITIVE_INFINITY;
  for (const replacement of list) {
    const end = replacement.index + replacement.length;
    if (end > lastStart) continue;
    out = `${out.slice(0, replacement.index)}<sup>${replacement.label}</sup>${out.slice(end)}`;
    lastStart = replacement.index;
  }
  return out;
}
