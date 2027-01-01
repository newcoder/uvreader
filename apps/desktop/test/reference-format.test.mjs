import assert from "node:assert/strict";
import test from "node:test";

import { repairOcrQuoteGlyphs } from "../src/shared/markdown-fix.js";
import { normalizeReferenceSectionsMarkdown } from "../src/shared/reference-format.js";
import { linkReferenceCitations } from "../src/shared/reference-links.js";
import { buildPolishMarkdown, splitPolishMarkdown, stripPolishComments } from "../src/shared/polish-markdown.js";
import { renderBookCss } from "../src/shared/book-styles.js";
import { markdownToHtml } from "../src/main/text-book.js";

test("reference sections are split into one entry per paragraph and OCR quote glyphs are repaired", () => {
  const raw = [
    "## REFERENCES",
    "",
    "[1] H. Yang, “VLSI mask optimization: From shallow to deep learning,” in ASPDAC, 2020, pp. 434–439.",
    "[2] J. Kuang, “A robust approach for process variation aware mask optimization,” in DATE, 2015, pp. 1591–1594.",
  ].join("\n")
    .replace(/“/g, "ł")
    .replace(/”/g, "ž")
    .replace(/–/g, "ś");
  assert.match(repairOcrQuoteGlyphs(raw), /“VLSI mask optimization: From shallow to deep learning,”/);
  assert.match(repairOcrQuoteGlyphs(raw), /pp\. 434–439/);
  const normalized = normalizeReferenceSectionsMarkdown(raw);
  const paragraphs = normalized.split(/\n{2,}/).filter(Boolean);
  assert.equal(paragraphs[0], "## REFERENCES");
  assert.equal(paragraphs.length, 3);
  assert.match(paragraphs[1], /^\[1\] H\. Yang, “VLSI/);
  assert.match(paragraphs[2], /^\[2\] J\. Kuang, “A robust/);
  assert.doesNotMatch(normalized, /[łžś]/);
});

test("citation papers keep bracket citations intact, format references, and link both directions", () => {
  const chapters = [
    {
      title: "1 INTRODUCTION",
      text: "First [1], multi [2, 3], range [1–3], and missing [9].",
    },
    {
      title: "REFERENCES",
      text: [
        "[1] A. Author, łPaper one,ž in Venue, 2020, pp. 1ś2.",
        "",
        "[2] B. Author, łPaper two,ž in Venue, 2021, pp. 3ś4.",
        "",
        "[3] C. Author, łPaper three,ž in Venue, 2022, pp. 5ś6.",
      ].join("\n"),
    },
  ];
  const { markdown, markers, notes } = buildPolishMarkdown({ title: "Paper", chapters });
  assert.equal(markers.length, 0, "bracket citations are not note markers");
  assert.equal(notes.length, 0);
  assert.match(markdown, /First \[1\], multi \[2, 3\], range \[1–3\]/);
  assert.doesNotMatch(markdown, /<sup>1<\/sup>/);
  assert.match(markdown, /^\[1\] A\. Author, “Paper one,” in Venue, 2020, pp\. 1–2\.$/m);
  assert.match(markdown, /^\[2\] B\. Author/m);

  const split = splitPolishMarkdown(markdown, { chapterTitles: chapters.map((chapter) => chapter.title) });
  const htmlChapters = split.chapters.map((chapter) => ({
    title: chapter.title,
    html: markdownToHtml(stripPolishComments(chapter.text), {}),
  }));
  const stats = linkReferenceCitations(htmlChapters);
  assert.equal(stats.references, 3);
  assert.equal(stats.citations, 5);
  const body = htmlChapters[0].html;
  assert.match(body, /First <a id="cite-1" class="qbr-citation" href="chapter-002\.xhtml#ref-1">\[1\]<\/a>/);
  assert.match(body, /multi <span class="qbr-citation-group">\[<a id="cite-2" class="qbr-citation" href="chapter-002\.xhtml#ref-2">2<\/a>, <a id="cite-3" class="qbr-citation" href="chapter-002\.xhtml#ref-3">3<\/a>\]<\/span>/);
  assert.match(body, /missing \[9\]/);
  const refs = htmlChapters[1].html;
  assert.match(refs, /<p id="ref-1">\[1\] A\. Author[\s\S]*qbr-citation-back[\s\S]*<\/p>/);
  assert.match(refs, /<p id="ref-2">\[2\] B\. Author/);
  assert.match(refs, /<p id="ref-3">\[3\] C\. Author/);
  assert.equal((refs.match(/qbr-citation-back/g) || []).length, 3);

  const css = renderBookCss({});
  assert.match(css, /a\.qbr-citation, a\.qbr-citation-back, \.qbr-citation-group \{ color: #1d4ed8;/);
});
