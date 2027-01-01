// LLM-first repair for missing body note markers (annotations).
//
// OCR frequently drops small superscript markers, flattens them to plain or
// circled digits, or absorbs them into inline math. This module gives the model
// the notes that still lack a recognized body marker plus nearby body blocks,
// then validates every proposed operation against the exact source block and
// quote. Model/JSON failures return ok:false so the caller keeps the original
// Markdown; deterministic normalization in the build pipeline still runs as a
// fallback.

import { readPromptFile, renderTemplate, uvModuleUrl } from "./prompt-files.mjs";

const {
  CIRCLED_RE,
  inferMissingNoteLabels,
  noteBodyFromParsed,
  noteLabelNumber,
  parseBlockquoteNote,
  parseNoteLabel,
  parsePageComment,
  repairCorruptedNoteLabels,
  toAsciiDigits,
  extractSuperscriptRuns,
} = await import(
  uvModuleUrl("apps", "desktop", "src", "shared", "note-recovery.js")
);

export const MAX_NOTE_REPAIR_CHUNK_CHARS = 14000;
export const MAX_NOTE_REPAIR_CHUNKS = 80;
const MAX_NOTE_TEXT = 1200;
const MAX_BLOCK_TEXT = 1800;
const CONTINUATION_START = /^(?:但是|但|而|而且|并且|因此|所以|这些|那些|这|那|它|他们|她们|其中|不过|然而|又|也|还|即)/;
const NOTE_HEADING_RE = /^(?:[【\[（(]\s*)?(?:注\s*释|注文|注解|脚注|尾注|章注|注|notes?|footnotes?|endnotes?)(?:\s*[】\]）)])?(?:\s*[（(][^）)]{0,20}[)）])?\s*[:：]?\s*$/i;
const NOTE_GROUP_HEADING_RE = /^(?:第\s*[0-9０-９〇零一二三四五六七八九十百]{1,4}\s*[章节篇卷部讲]|(?:chapter|part)\s+[0-9ivxlc]+|前言|序言|自序|后记|尾声|结局|附录|参考书目|参考文献|notes?|endnotes?|footnotes?)(?:\s|$|[:：])/i;
const SKIP_BLOCK_RE = /^(?:#{1,6}\s|```|~~~|\$\$|\\\[|\||!\[|<img\b)/;

function lineRecords(source) {
  const lines = [];
  let offset = 0;
  let index = 0;
  while (offset <= source.length) {
    const newline = source.indexOf("\n", offset);
    const end = newline < 0 ? source.length : newline;
    lines.push({
      index,
      text: source.slice(offset, end),
      start: offset,
      end,
      next: newline < 0 ? source.length : newline + 1,
    });
    if (newline < 0) break;
    offset = newline + 1;
    index += 1;
  }
  return lines;
}

function collapseText(value, limit = 0) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (limit > 0 && text.length > limit) return `${text.slice(0, limit)}…`;
  return text;
}

function trimmedSpan(source, lines) {
  if (!lines.length) return null;
  const start = lines[0].start;
  const end = lines[lines.length - 1].end;
  const raw = source.slice(start, end);
  const lead = raw.length - raw.trimStart().length;
  const trail = raw.length - raw.trimEnd().length;
  const text = raw.slice(lead, raw.length - trail);
  if (!text) return null;
  return { start: start + lead, end: end - trail, text };
}

function markerNumbersInText(text) {
  const source = String(text ?? "");
  const numbers = new Set();
  let match;
  const supRe = /<sup\b[^>]*>([\s\S]*?)<\/sup>/gi;
  while ((match = supRe.exec(source))) {
    const number = noteLabelNumber(match[1].replace(/<[^>]+>/g, ""));
    if (number != null) numbers.add(number);
  }
  const latexRe = /\$\^\s*\{([^{}]*)\}\$/g;
  while ((match = latexRe.exec(source))) {
    const number = noteLabelNumber(match[1]);
    if (number != null) numbers.add(number);
  }
  const mask = (value) => "\u0000".repeat(value.length);
  const masked = source
    .replace(/```[\s\S]*?```/g, mask)
    .replace(/`[^`\n]*`/g, mask)
    .replace(/\$\$[\s\S]*?\$\$/g, mask)
    .replace(/\$[^$\n]*\$/g, mask)
    .replace(/<!--[\s\S]*?-->/g, mask)
    .replace(/<[^>]+>/g, mask);
  const bracketRe = /\[(\d{1,3})\s*\]/g;
  while ((match = bracketRe.exec(masked))) numbers.add(Number(match[1]));
  CIRCLED_RE.lastIndex = 0;
  while ((match = CIRCLED_RE.exec(masked))) {
    const number = noteLabelNumber(match[0]);
    if (number != null) numbers.add(number);
  }
  return numbers;
}

function noteGroupKey(value) {
  return String(value || "")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^第\s*[0-9０-９〇零一二三四五六七八九十百]{1,4}\s*[章节篇卷部讲]\s*/, "")
    .replace(/^(?:chapter|part)\s+[0-9ivxlc]+[.、:]?\s*/i, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function isNoteGroupHeading(text) {
  const value = collapseText(text).replace(/^#{1,6}\s*/, "");
  if (!value || value.length > 60) return false;
  if (parseNoteLabel(value, { allowGlued: true })) return false;
  return NOTE_GROUP_HEADING_RE.test(value) || /^第\s*[0-9一二三四五六七八九十百]+\s*章/.test(value);
}

function chapterMatchesGroup(groupTitle, chapterTitle) {
  const key = noteGroupKey(groupTitle);
  const chapterKey = noteGroupKey(chapterTitle);
  if (!key || !chapterKey) return false;
  return key === chapterKey || key.includes(chapterKey) || chapterKey.includes(key);
}

// Parse notes and editable prose blocks with exact source spans. The parser is
// intentionally format-neutral: blockquotes and explicit notes sections are
// both supported, matching the polish pipeline's note detection.
export function buildNoteMarkerRepairContext(markdown) {
  const original = String(markdown ?? "");
  const source = original.replace(/\r\n?/g, "\n");
  const lines = lineRecords(source);
  const consumed = new Array(lines.length).fill(false);
  const notes = [];
  const blocks = [];
  const chapters = [];
  const lineMeta = new Array(lines.length);
  let rawPage = 0;
  let printedPage = 0;
  let chapterIndex = -1;
  let chapterTitle = "";
  let partIndex = 0;
  let inNotesSection = false;
  let notesGroupTitle = "";
  let notesGroupCounter = 0;
  let inFence = false;
  let inDisplayMath = false;

  // Pass 0: page and heading context for every line. Structural classification
  // is kept separate from the content passes so blockquote and paragraph spans
  // share the same chapter/page metadata.
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.text.trim();
    if (/^\s*(```|~~~)/.test(line.text)) {
      inFence = !inFence;
      lineMeta[index] = {
        rawPage,
        printedPage,
        chapterIndex,
        chapterTitle,
        partIndex,
        inNotesSection,
        notesGroupTitle,
        notesGroupCounter,
        skipped: true,
      };
      continue;
    }
    if (inFence) {
      lineMeta[index] = {
        rawPage,
        printedPage,
        chapterIndex,
        chapterTitle,
        partIndex,
        inNotesSection,
        notesGroupTitle,
        notesGroupCounter,
        skipped: true,
      };
      continue;
    }
    if (trimmed === "$$" || trimmed === "\\[" || trimmed === "\\]") {
      if (trimmed === "$$") inDisplayMath = !inDisplayMath;
      else if (trimmed === "\\[") inDisplayMath = true;
      else inDisplayMath = false;
      lineMeta[index] = {
        rawPage,
        printedPage,
        chapterIndex,
        chapterTitle,
        partIndex,
        inNotesSection,
        notesGroupTitle,
        notesGroupCounter,
        skipped: true,
      };
      continue;
    }
    if (inDisplayMath) {
      lineMeta[index] = {
        rawPage,
        printedPage,
        chapterIndex,
        chapterTitle,
        partIndex,
        inNotesSection,
        notesGroupTitle,
        notesGroupCounter,
        skipped: true,
      };
      continue;
    }
    const page = parsePageComment(trimmed);
    if (page) {
      rawPage = page.raw;
      printedPage = page.printed;
      lineMeta[index] = {
        rawPage,
        printedPage,
        chapterIndex,
        chapterTitle,
        partIndex,
        inNotesSection,
        notesGroupTitle,
        notesGroupCounter,
        skipped: true,
      };
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    const plainNoteHeading = !heading && trimmed.length <= 30 && NOTE_HEADING_RE.test(trimmed);
    if (heading || plainNoteHeading) {
      const level = heading ? heading[1].length : 2;
      const title = heading ? heading[2].trim() : trimmed;
      if (level <= 2) {
        if (NOTE_HEADING_RE.test(title)) {
          // Notes sections document the body part that precedes them; the
          // next body chapter after the notes starts a new part.
          inNotesSection = true;
          notesGroupTitle = "";
          notesGroupCounter += 1;
          chapterIndex += 1;
          chapterTitle = title;
          chapters.push({ index: chapterIndex, title, partIndex, notesSection: true });
        } else if (inNotesSection && isNoteGroupHeading(title)) {
          notesGroupTitle = title;
        } else {
          if (inNotesSection) {
            inNotesSection = false;
            partIndex += 1;
          }
          notesGroupTitle = "";
          chapterIndex += 1;
          chapterTitle = title;
          chapters.push({ index: chapterIndex, title, partIndex, notesSection: false });
        }
      }
      lineMeta[index] = {
        rawPage,
        printedPage,
        chapterIndex,
        chapterTitle,
        partIndex,
        inNotesSection,
        notesGroupTitle,
        notesGroupCounter,
        heading: true,
        skipped: true,
      };
      continue;
    }
    lineMeta[index] = {
      rawPage,
      printedPage,
      chapterIndex,
      chapterTitle,
      partIndex,
      inNotesSection,
      notesGroupTitle,
      notesGroupCounter,
    };
  }

  // Blockquote notes consume their whole quote span. They are parsed before
  // ordinary prose paragraphs so the model never sees a note as body text.
  let quoteFence = false;
  let quoteDisplay = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.text.trim();
    if (/^\s*(```|~~~)/.test(line.text)) {
      quoteFence = !quoteFence;
      continue;
    }
    if (quoteFence) continue;
    if (trimmed === "$$" || trimmed === "\\[" || trimmed === "\\]") {
      if (trimmed === "$$") quoteDisplay = !quoteDisplay;
      else if (trimmed === "\\[") quoteDisplay = true;
      else quoteDisplay = false;
      continue;
    }
    if (quoteDisplay) continue;
    if (parsePageComment(trimmed)) continue;
    if (!/^\s*>/.test(line.text)) continue;
    let end = index;
    while (end + 1 < lines.length && /^\s*>/.test(lines[end + 1].text)) end += 1;
    const quoteLines = [];
    for (let cursor = index; cursor <= end; cursor += 1) {
      quoteLines.push(lines[cursor].text);
    }
    const parsed = parseBlockquoteNote(quoteLines.join("\n"));
    if (!parsed) {
      index = end;
      continue;
    }
    for (let cursor = index; cursor <= end; cursor += 1) consumed[cursor] = true;
    const meta = lineMeta[index] || {};
    const parsedLabel = parseNoteLabel(parsed.text, { allowGlued: true });
    const inNotes = Boolean(meta.inNotesSection);
    notes.push({
      kind: "blockquote",
      startLine: index,
      endLine: end,
      sourceStart: lines[index].start,
      sourceEnd: lines[end].end,
      page: parsed.page || meta.rawPage || meta.printedPage || 0,
      rawPage: parsed.page || meta.rawPage || 0,
      label: parsed.label,
      number: parsed.number,
      text: parsed.text,
      body: noteBodyFromParsed(parsed.text, parsedLabel),
      chapterIndex: meta.chapterIndex ?? -1,
      chapterTitle: meta.chapterTitle || "",
      partIndex: meta.partIndex ?? -1,
      sectionKey: inNotes
        ? `notes-${meta.chapterIndex}-${meta.notesGroupCounter}`
        : `inline-${meta.chapterIndex}`,
      sectionType: inNotes ? "notes" : "inline",
      groupTitle: meta.notesGroupTitle || "",
      inNotesSection: inNotes,
    });
    index = end;
  }

  // Second pass: headings, notes-section paragraphs and editable prose blocks.
  let paragraphLines = [];
  let paragraphMeta = null;
  let fence = false;
  let displayMath = false;
  const lastNotesNoteBySection = new Map();
  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    const span = trimmedSpan(source, paragraphLines);
    const meta = paragraphMeta || {};
    paragraphLines = [];
    paragraphMeta = null;
    if (!span) return;
    const text = span.text;
    if (!text.trim()) return;
    if (meta.inNotesSection) {
      const parsedLabel = parseNoteLabel(text, { allowGlued: true });
      const sectionKey = `notes-${meta.chapterIndex}-${meta.notesGroupCounter}`;
      const previous = lastNotesNoteBySection.get(sectionKey) || null;
      if (parsedLabel) {
        const note = {
          kind: "notes-section",
          sourceStart: span.start,
          sourceEnd: span.end,
          page: meta.rawPage || meta.printedPage || 0,
          rawPage: meta.rawPage || 0,
          label: parsedLabel.label,
          number: parsedLabel.number,
          text: collapseText(text, MAX_NOTE_TEXT * 2),
          body: collapseText(noteBodyFromParsed(text, parsedLabel), MAX_NOTE_TEXT * 2),
          chapterIndex: meta.chapterIndex ?? -1,
          chapterTitle: meta.chapterTitle || "",
          partIndex: meta.partIndex ?? -1,
          sectionKey,
          sectionType: "notes",
          groupTitle: meta.notesGroupTitle || "",
          inNotesSection: true,
        };
        notes.push(note);
        lastNotesNoteBySection.set(sectionKey, note);
      } else if (
        previous &&
        !isNoteGroupHeading(text) &&
        (!/[。！？.!?…]["'”’）)]*$/.test(previous.text.trim())
          || CONTINUATION_START.test(text.trim()))
      ) {
        previous.text = `${previous.text} ${collapseText(text)}`.trim();
        previous.body = `${previous.body} ${collapseText(noteBodyFromParsed(text, null))}`.trim();
      } else if (!isNoteGroupHeading(text)) {
        // OCR lost the note number on a citation/annotation paragraph (same
        // rule as polish-markdown). Keep it in the sequence so repair can
        // renumber the whole notes block consistently.
        const note = {
          kind: "notes-section",
          sourceStart: span.start,
          sourceEnd: span.end,
          page: meta.rawPage || meta.printedPage || 0,
          rawPage: meta.rawPage || 0,
          label: "",
          number: null,
          text: collapseText(text, MAX_NOTE_TEXT * 2),
          body: collapseText(noteBodyFromParsed(text, null), MAX_NOTE_TEXT * 2),
          chapterIndex: meta.chapterIndex ?? -1,
          chapterTitle: meta.chapterTitle || "",
          partIndex: meta.partIndex ?? -1,
          sectionKey,
          sectionType: "notes",
          groupTitle: meta.notesGroupTitle || "",
          inNotesSection: true,
        };
        notes.push(note);
        lastNotesNoteBySection.set(sectionKey, note);
      }
      return;
    }
    if (SKIP_BLOCK_RE.test(text)) return;
    const prose = text.replace(/<!--[\s\S]*?-->/g, "").trim();
    if (!prose) return;
    blocks.push({
      sourceStart: span.start,
      sourceEnd: span.end,
      text,
      page: meta.rawPage || meta.printedPage || 0,
      chapterIndex: meta.chapterIndex ?? -1,
      chapterTitle: meta.chapterTitle || "",
      partIndex: meta.partIndex ?? -1,
      inNotesSection: false,
      sectionKey: `inline-${meta.chapterIndex ?? -1}`,
      editable: /[\p{L}\p{N}]/u.test(prose),
    });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.text.trim();
    if (/^\s*(```|~~~)/.test(line.text)) {
      flushParagraph();
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (trimmed === "$$" || trimmed === "\\[" || trimmed === "\\]") {
      flushParagraph();
      if (trimmed === "$$") displayMath = !displayMath;
      else if (trimmed === "\\[") displayMath = true;
      else displayMath = false;
      continue;
    }
    if (displayMath) continue;
    if (parsePageComment(trimmed)) {
      flushParagraph();
      continue;
    }
    if (consumed[index]) {
      flushParagraph();
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed) || lineMeta[index]?.heading) {
      flushParagraph();
      continue;
    }
    if (!trimmed) {
      flushParagraph();
      continue;
    }
    if (!paragraphLines.length) paragraphMeta = lineMeta[index] || {};
    paragraphLines.push(line);
  }
  flushParagraph();

  // Assign ids and infer unlabeled sequence gaps per section. Explicit notes
  // sections share the polish pipeline's OCR label repair so the model is
  // asked for the same consecutive numbers the build will emit; inline page
  // footnotes keep independent numbering.
  const bySection = new Map();
  for (const note of notes) {
    if (!bySection.has(note.sectionKey)) bySection.set(note.sectionKey, []);
    bySection.get(note.sectionKey).push(note);
  }
  for (const group of bySection.values()) {
    const endNotes = group.filter((note) => note.kind !== "blockquote");
    const inlineNotes = group.filter((note) => note.kind === "blockquote");
    if (endNotes.length) {
      if (!repairCorruptedNoteLabels(endNotes)) inferMissingNoteLabels(endNotes);
    }
    if (inlineNotes.length) inferMissingNoteLabels(inlineNotes);
  }
  notes.forEach((note, index) => {
    note.id = `n${index + 1}`;
  });
  blocks.forEach((block, index) => {
    block.id = `b${index + 1}`;
  });

  // Existing markers are keyed by page, chapter and body part so notes whose
  // number only repeats in another part are not mistaken for linked notes.
  const markers = [];
  const markersByPage = new Map();
  const markersByChapter = new Map();
  const markersByPart = new Map();
  for (const block of blocks) {
    const numbers = markerNumbersInText(block.text);
    for (const number of numbers) {
      markers.push({
        blockId: block.id,
        page: block.page,
        chapterIndex: block.chapterIndex,
        partIndex: block.partIndex,
        number,
      });
      if (block.page) {
        if (!markersByPage.has(block.page)) markersByPage.set(block.page, new Set());
        markersByPage.get(block.page).add(number);
      }
      const chapterKey = String(block.chapterIndex);
      if (!markersByChapter.has(chapterKey)) markersByChapter.set(chapterKey, new Set());
      markersByChapter.get(chapterKey).add(number);
      const partKey = String(block.partIndex);
      if (!markersByPart.has(partKey)) markersByPart.set(partKey, new Set());
      markersByPart.get(partKey).add(number);
    }
  }
  const hasPageComments = blocks.some((block) => block.page > 0);
  for (const note of notes) {
    if (note.number == null) {
      note.linked = false;
      continue;
    }
    if (note.sectionType === "notes") {
      const groupChapter = note.groupTitle
        ? chapters.find((chapter) => (
          chapter.partIndex === note.partIndex
          && !chapter.notesSection
          && chapterMatchesGroup(note.groupTitle, chapter.title)
        ))
        : null;
      const chapterSet = groupChapter
        ? markersByChapter.get(String(groupChapter.index))
        : null;
      const partSet = markersByPart.get(String(note.partIndex));
      note.linked = Boolean(
        (chapterSet && chapterSet.has(note.number)) ||
        (!chapterSet && partSet && partSet.has(note.number)),
      );
      continue;
    }
    if (hasPageComments && note.page) {
      const pageSet = markersByPage.get(note.page);
      if (pageSet && pageSet.has(note.number)) {
        note.linked = true;
        continue;
      }
    }
    const chapterSet = markersByChapter.get(String(note.chapterIndex));
    note.linked = Boolean(chapterSet && chapterSet.has(note.number));
  }
  return { source, original, notes, blocks, markers, chapters };
}

function blocksForNote(note, context) {
  const blocks = context.blocks.filter((block) => block.editable && !block.inNotesSection);
  if (note.sectionType === "notes") {
    const partBlocks = blocks.filter((block) => block.partIndex === note.partIndex);
    const groupKey = noteGroupKey(note.groupTitle);
    if (groupKey) {
      const matched = partBlocks.filter((block) => {
        const key = noteGroupKey(block.chapterTitle);
        return key && (key === groupKey || key.includes(groupKey) || groupKey.includes(key));
      });
      if (matched.length) return matched;
    }
    return partBlocks.length ? partBlocks : blocks;
  }
  if (note.page > 0) {
    const samePage = blocks.filter(
      (block) => block.page === note.page &&
        (note.chapterIndex == null || note.chapterIndex < 0 || block.chapterIndex === note.chapterIndex),
    );
    if (samePage.length) return samePage;
    const nearby = blocks
      .filter((block) => Math.abs(block.page - note.page) <= 1)
      .sort((left, right) => {
        const leftSame = left.chapterIndex === note.chapterIndex ? 0 : 1;
        const rightSame = right.chapterIndex === note.chapterIndex ? 0 : 1;
        return leftSame - rightSame || Math.abs(left.page - note.page) - Math.abs(right.page - note.page);
      });
    if (nearby.length) return nearby;
  }
  const chapterBlocks = blocks.filter((block) => block.chapterIndex === note.chapterIndex);
  return chapterBlocks.length ? chapterBlocks : blocks;
}

function promptNote(note) {
  return {
    id: note.id,
    label: String(note.number != null ? note.number : note.label || ""),
    page: note.page || 0,
    text: note.body ? collapseText(note.body, MAX_NOTE_TEXT) : collapseText(note.text, MAX_NOTE_TEXT),
    ...(note.groupTitle ? { group: note.groupTitle } : {}),
  };
}

function promptBlock(block) {
  return {
    id: block.id,
    page: block.page || 0,
    text: collapseText(block.text, MAX_BLOCK_TEXT).replace(/…$/, ""),
  };
}

function packChunks(context, candidates, maxChunkChars) {
  const noteById = new Map(context.notes.map((note) => [note.id, note]));
  const chunks = [];
  let currentNotes = [];
  let currentBlocks = new Map();
  const flush = () => {
    if (!currentNotes.length) return;
    chunks.push({
      notes: currentNotes,
      blocks: [...currentBlocks.values()],
    });
    currentNotes = [];
    currentBlocks = new Map();
  };
  for (const note of candidates) {
    const notePrompt = promptNote(noteById.get(note.id));
    const contextBlocks = blocksForNote(note, context)
      .map((block) => promptBlock(block))
      .filter(Boolean);
    // Limit a single note's context to a readable page-sized excerpt.
    const limitedBlocks = contextBlocks.slice(0, 80);
    const nextBlocks = new Map(currentBlocks);
    for (const block of limitedBlocks) {
      if (!nextBlocks.has(block.id)) nextBlocks.set(block.id, block);
    }
    const proposedSize = JSON.stringify([...currentNotes, notePrompt]).length +
      JSON.stringify([...nextBlocks.values()]).length + 2;
    if (currentNotes.length && proposedSize > maxChunkChars) flush();
    const nextForChunk = new Map(currentBlocks);
    for (const block of limitedBlocks) {
      if (!nextForChunk.has(block.id)) nextForChunk.set(block.id, block);
    }
    const singleSize = JSON.stringify([notePrompt]).length +
      JSON.stringify([...nextForChunk.values()]).length + 2;
    if (!currentNotes.length && singleSize > maxChunkChars) {
      // Keep the note and the first blocks that fit.
      const trimmed = [];
      let size = JSON.stringify([notePrompt]).length + 2;
      for (const block of limitedBlocks) {
        const blockSize = JSON.stringify(block).length + 2;
        if (trimmed.length && size + blockSize > maxChunkChars) break;
        trimmed.push(block);
        size += blockSize;
      }
      chunks.push({ notes: [notePrompt], blocks: trimmed });
      continue;
    }
    currentNotes.push(notePrompt);
    currentBlocks = nextForChunk;
    if (proposedSize >= maxChunkChars) flush();
  }
  flush();
  return chunks;
}

function normalizeMarkerComparable(text, number) {
  let value = String(text ?? "");
  const matches = (inner) => noteLabelNumber(inner) === number;
  value = value.replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (whole, inner) => {
    return matches(String(inner ?? "").replace(/<[^>]+>/g, "")) ? "" : whole;
  });
  value = value.replace(/\$\^\s*\{([^{}]*)\}\$/g, (whole, inner) => matches(inner) ? "" : whole);
  value = value.replace(/\^\s*\{\s*([^{}]*?)\s*\}/g, (whole, inner) => matches(inner) ? "" : whole);
  value = value.replace(/[0-9０-９]{1,3}/g, (whole) => {
    const digits = toAsciiDigits(whole);
    return Number(digits) === number ? "" : whole;
  });
  value = value.replace(CIRCLED_RE, (char) => (noteLabelNumber(char) === number ? "" : char));
  for (const run of extractSuperscriptRuns(value)) {
    if (Number(run.value) === number) value = value.replace(run.raw, "");
  }
  return value.replace(/\s+/g, "");
}

function parseModelResponse(response) {
  if (!response?.ok) return { ok: false, error: response?.error || "AI 请求失败" };
  let parsed = null;
  try {
    parsed = JSON.parse(response.answer);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "AI 返回的不是合法 JSON 对象" };
  }
  if (!Array.isArray(parsed.operations)) {
    return { ok: false, error: "AI 返回的 operations 不是数组" };
  }
  return { ok: true, parsed };
}

export function validateNoteMarkerOperation({
  op,
  note,
  block,
  usedNotes,
  edits,
}) {
  if (!op || typeof op !== "object" || Array.isArray(op)) {
    return { reject: "已丢弃无效注码修复操作（不是对象）" };
  }
  if (!note) return { reject: "已丢弃无效注码修复操作（noteId 不存在）" };
  if (!block) return { reject: "已丢弃无效注码修复操作（blockId 不存在或不可编辑）" };
  if (note.number == null) return { reject: "已丢弃无效注码修复操作（注文没有可验证编号）" };
  if (usedNotes.has(note.id)) return { reject: `已丢弃重复注码修复操作：${note.id}` };
  const number = Number(note.number);
  const label = String(number);
  const kind = String(op.op || "").trim();
  const quote = String(op.quote ?? "");
  if (!quote.trim()) return { reject: "已丢弃注码修复操作（quote 为空）" };
  if (kind !== "insert_marker" && kind !== "replace_marker") {
    return { reject: `未知注码修复操作（${kind || "空"}）：${note.id}` };
  }
  const localIndex = block.text.indexOf(quote);
  if (localIndex < 0) return { reject: `注码操作 ${note.id} 的 quote 不是原文连续片段` };
  if (block.text.indexOf(quote, localIndex + 1) >= 0) {
    return { reject: `注码操作 ${note.id} 的 quote 出现多次，无法安全定位` };
  }
  if (kind === "insert_marker") {
    const position = String(op.position || "after").trim().toLowerCase();
    if (position !== "before" && position !== "after") {
      return { reject: `注码操作 ${note.id} 的 position 无效` };
    }
    const token = `<sup>${label}</sup>`;
    const insertion = position === "before" ? `${token}${quote}` : `${quote}${token}`;
    const start = block.sourceStart + localIndex;
    const end = start + quote.length;
    if (edits.some((edit) => start <= edit.end && end >= edit.start)) {
      return { reject: `注码操作 ${note.id} 与已有操作位置冲突` };
    }
    return {
      edit: {
        start,
        end,
        replacement: insertion,
        noteId: note.id,
        kind,
        label,
      },
      noteId: note.id,
    };
  }
  const replacement = String(op.replacement ?? "");
  if (!replacement.trim()) {
    return { reject: `注码操作 ${note.id} 的 replacement 为空` };
  }
  const supTokens = [...replacement.matchAll(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi)];
  if (supTokens.length !== 1) {
    return { reject: `注码操作 ${note.id} 必须且只能包含一个 <sup>${label}</sup>` };
  }
  if (noteLabelNumber(supTokens[0][1].replace(/<[^>]+>/g, "")) !== number) {
    return { reject: `注码操作 ${note.id} 的 <sup> 编号与注文不一致` };
  }
  const before = normalizeMarkerComparable(quote, number);
  const after = normalizeMarkerComparable(replacement, number);
  if (before !== after) {
    return { reject: `注码操作 ${note.id} 修改了注码以外的正文` };
  }
  const start = block.sourceStart + localIndex;
  const end = start + quote.length;
  if (edits.some((edit) => start <= edit.end && end >= edit.start)) {
    return { reject: `注码操作 ${note.id} 与已有操作位置冲突` };
  }
  return {
    edit: {
      start,
      end,
      replacement,
      noteId: note.id,
      kind,
      label,
    },
    noteId: note.id,
  };
}

function applyTextEdits(source, edits) {
  const list = [...edits].sort((left, right) => right.start - left.start || right.end - left.end);
  let output = source;
  let cursor = source.length;
  for (const edit of list) {
    if (edit.end > cursor) continue;
    output = `${output.slice(0, edit.start)}${edit.replacement}${output.slice(edit.end)}`;
    cursor = edit.start;
  }
  return output;
}

export async function runNoteMarkerRepair({
  markdown = "",
  callModel,
  signal,
  maxChunkChars = MAX_NOTE_REPAIR_CHUNK_CHARS,
  maxChunks = MAX_NOTE_REPAIR_CHUNKS,
} = {}) {
  const started = Date.now();
  const original = String(markdown ?? "");
  const context = buildNoteMarkerRepairContext(original);
  const candidates = context.notes.filter((note) => !note.linked && note.number != null);
  const empty = (overrides = {}) => ({
    ok: false,
    changed: false,
    markdown: original,
    warnings: [],
    error: "",
    stats: {
      notes: context.notes.length,
      blocks: context.blocks.length,
      candidates: candidates.length,
      chunks: 0,
      applied: 0,
      inserted: 0,
      replaced: 0,
      rejected: 0,
      durationMs: Date.now() - started,
      ...overrides,
    },
  });
  if (!candidates.length) {
    return {
      ...empty(),
      ok: true,
      error: "",
      stats: { ...empty().stats, durationMs: Date.now() - started },
    };
  }
  if (typeof callModel !== "function") {
    return { ...empty(), error: "AI 运行时不可用" };
  }
  const chunks = packChunks(context, candidates, maxChunkChars);
  if (chunks.length > maxChunks) {
    return { ...empty(), error: `缺失注码候选过多（${chunks.length} 个分段，上限 ${maxChunks}）` };
  }
  const systemPrompt = readPromptFile("note-marker-repair-system.txt");
  const userTemplate = readPromptFile("note-marker-repair-user.txt");
  const noteById = new Map(context.notes.map((note) => [note.id, note]));
  const blockById = new Map(context.blocks.map((block) => [block.id, block]));
  const edits = [];
  const usedNotes = new Set();
  const warnings = [];
  let applied = 0;
  let inserted = 0;
  let replaced = 0;
  let rejected = 0;
  let chunksUsed = 0;

  for (const chunk of chunks) {
    if (signal?.aborted) return { ...empty({ chunks: chunksUsed }), warnings, error: "已取消" };
    chunksUsed += 1;
    const chunkNoteIds = new Set(chunk.notes.map((note) => note.id));
    const chunkBlockIds = new Set(chunk.blocks.map((block) => block.id));
    const chunkNotes = chunk.notes.map((note) => noteById.get(note.id)).filter(Boolean);
    const chunkBlocks = chunk.blocks.map((block) => blockById.get(block.id)).filter(Boolean);
    const userPrompt = renderTemplate(userTemplate, {
      notes: JSON.stringify(chunkNotes.map(promptNote), null, 1),
      blocks: JSON.stringify(chunkBlocks.map(promptBlock), null, 1),
    });
    let response;
    try {
      response = await callModel({ systemPrompt, userPrompt, signal });
    } catch (error) {
      return { ...empty({ chunks: chunksUsed, applied, rejected }), warnings, error: String(error?.message || error) };
    }
    const parsed = parseModelResponse(response);
    if (!parsed.ok) {
      return {
        ...empty({ chunks: chunksUsed, applied, inserted, replaced, rejected }),
        warnings,
        error: parsed.error,
      };
    }
    if (Array.isArray(parsed.parsed.warnings)) {
      for (const item of parsed.parsed.warnings) {
        const text = String(item ?? "").trim();
        if (text && warnings.length < 30) warnings.push(text);
      }
    }
    for (const op of parsed.parsed.operations) {
      const note = noteById.get(String(op?.noteId || "").trim());
      const block = blockById.get(String(op?.blockId || "").trim());
      if (
        (note && !chunkNoteIds.has(note.id)) ||
        (block && !chunkBlockIds.has(block.id)) ||
        (block && !block.editable)
      ) {
        rejected += 1;
        if (warnings.length < 30) {
          warnings.push(`已丢弃超出当前分段或不可编辑的注码操作：${String(op?.noteId || "")} -> ${String(op?.blockId || "")}`);
        }
        continue;
      }
      const result = validateNoteMarkerOperation({
        op,
        note,
        block,
        usedNotes,
        edits,
      });
      if (result.reject) {
        rejected += 1;
        if (warnings.length < 30) warnings.push(result.reject);
        continue;
      }
      usedNotes.add(result.noteId);
      edits.push(result.edit);
      applied += 1;
      if (result.edit.kind === "insert_marker") inserted += 1;
      else replaced += 1;
    }
  }

  const output = applyTextEdits(context.source, edits);
  const changed = output !== context.source;
  return {
    ok: true,
    changed,
    markdown: changed ? output : original,
    warnings,
    error: "",
    stats: {
      notes: context.notes.length,
      blocks: context.blocks.length,
      candidates: candidates.length,
      chunks: chunksUsed,
      applied,
      inserted,
      replaced,
      rejected,
      durationMs: Date.now() - started,
    },
  };
}
