// Normalize a bibliography/reference section into one entry per paragraph.
//
// OCR/extraction can return the whole bibliography as one block, or keep one
// entry per line. This module only formats entries that already carry numeric
// labels (`[1]`, `1.`, `(1)`); it never invents references or rewrites entry
// text beyond collapsing wrapped lines and fixing known PDF quote glyphs.
import { repairOcrQuoteGlyphs } from "./markdown-fix.js";
import { isReferenceTitle } from "./reference-links.js";

const REFERENCE_MARKER_RE = /\[\s*(\d{1,4})\s*\]/g;
const REFERENCE_LINE_RE = /^\s*(?:\[\s*(\d{1,4})\s*\]|(\d{1,4})\s*[.)、．]|\(\s*(\d{1,4})\s*\))\s*/;

function collapseEntry(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function parseBracketEntries(text) {
  const matches = [...text.matchAll(REFERENCE_MARKER_RE)];
  if (matches.length < 2) return null;
  const entries = new Map();
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const number = Number(match[1]);
    if (!Number.isInteger(number) || number < 1 || number > 9999) continue;
    const start = match.index + match[0].length;
    const end = index + 1 < matches.length ? matches[index + 1].index : text.length;
    const content = collapseEntry(text.slice(start, end));
    if (!content) continue;
    if (!entries.has(number)) entries.set(number, content);
  }
  if (entries.size < 2) return null;
  return [...entries.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([number, content]) => `[${number}] ${content}`);
}

function parseLineEntries(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const entries = [];
  let current = null;
  for (const line of lines) {
    const match = REFERENCE_LINE_RE.exec(line);
    if (match) {
      if (current) entries.push(current);
      const number = Number(match[1] ?? match[2] ?? match[3]);
      current = { number, text: line.slice(match[0].length).trim() };
    } else if (current) {
      current.text = `${current.text} ${line}`.trim();
    }
  }
  if (current) entries.push(current);
  if (entries.length < 2) return null;
  return entries
    .filter((entry) => Number.isInteger(entry.number) && entry.number > 0)
    .map((entry) => `[${entry.number}] ${collapseEntry(entry.text)}`);
}

function parseParagraphEntries(text) {
  const paragraphs = String(text ?? "")
    .split(/\n{2,}/)
    .map((paragraph) => collapseEntry(paragraph))
    .filter(Boolean);
  if (paragraphs.length < 2) return null;
  const entries = [];
  for (const paragraph of paragraphs) {
    const match = REFERENCE_LINE_RE.exec(paragraph);
    if (!match) return null;
    const number = Number(match[1] ?? match[2] ?? match[3]);
    if (!Number.isInteger(number) || number < 1) return null;
    const content = paragraph.slice(match[0].length);
    // One paragraph holding several numbered entries: let the bracket splitter
    // separate them instead of keeping them merged.
    if (/\[\s*\d{1,4}\s*\]/.test(content)) return null;
    entries.push(`[${number}] ${collapseEntry(content)}`);
  }
  return entries.length >= 2 ? entries : null;
}

export function normalizeReferenceBody(body) {
  const text = repairOcrQuoteGlyphs(String(body ?? ""))
    .replace(/<!--\s*page:[^>]*-->/g, " ")
    .trim();
  if (!text) return "";
  const paragraphEntries = parseParagraphEntries(text);
  if (paragraphEntries?.length) return paragraphEntries.join("\n\n");
  const lineEntries = parseLineEntries(text);
  if (lineEntries?.length) return lineEntries.join("\n\n");
  const bracketEntries = parseBracketEntries(text);
  if (bracketEntries?.length) return bracketEntries.join("\n\n");
  // A single reference (or unnumbered bibliography) still gets its wrapped
  // lines collapsed when it was clearly one paragraph per entry already.
  const paragraphs = String(body ?? "")
    .split(/\n{2,}/)
    .map((paragraph) => collapseEntry(paragraph))
    .filter(Boolean);
  return paragraphs.length >= 2 ? paragraphs.join("\n\n") : collapseEntry(text);
}

export function normalizeReferenceChapterMarkdown(text) {
  const source = repairOcrQuoteGlyphs(String(text ?? ""));
  const lines = source.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => {
    const match = /^(\s*)(#{1,6})\s+(.*)$/.exec(line);
    return Boolean(match) && isReferenceTitle(match[3]);
  });
  if (headingIndex < 0) return normalizeReferenceBody(source);
  const heading = lines[headingIndex];
  const body = lines.slice(headingIndex + 1).join("\n");
  const normalized = normalizeReferenceBody(body);
  return normalized ? `${heading}\n\n${normalized}` : heading;
}

// Normalize every reference heading section in a full Markdown document.
export function normalizeReferenceSectionsMarkdown(markdown) {
  const source = repairOcrQuoteGlyphs(String(markdown ?? ""));
  if (!source) return source;
  const lines = source.split(/\r?\n/);
  const output = [];
  let inFence = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      output.push(line);
      index += 1;
      continue;
    }
    const heading = !inFence ? /^(#{1,6})\s+(.*)$/.exec(line) : null;
    if (!heading || !isReferenceTitle(heading[2])) {
      output.push(line);
      index += 1;
      continue;
    }
    const level = heading[1].length;
    output.push(line);
    index += 1;
    const bodyLines = [];
    while (index < lines.length) {
      if (/^\s*(```|~~~)/.test(lines[index])) break;
      const next = /^(#{1,6})\s+/.exec(lines[index]);
      if (next && next[1].length <= level) break;
      bodyLines.push(lines[index]);
      index += 1;
    }
    const normalized = normalizeReferenceBody(bodyLines.join("\n"));
    if (normalized) output.push("", normalized);
    else if (bodyLines.length) output.push(...bodyLines);
  }
  const trailingNewline = /\r?\n$/.test(source) ? "\n" : "";
  return `${output.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}${trailingNewline}`;
}
