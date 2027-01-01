import assert from "node:assert/strict";
import test from "node:test";

import { linkFootnoteMarkers, linkReferenceCitations } from "../src/shared/reference-links.js";

test("reference matrix: Nature superscripts and ordered reference lists", () => {
  const chapters = [
    {
      title: "Introduction",
      html: [
        "<p><strong>Ada Lovelace</strong><sup>1</sup> and <strong>Alan Turing</strong><sup>2</sup></p>",
        "<p>Body cites<sup>1–3</sup>, later<sup>2,1</sup> and <sup>3</sup>.</p>",
      ].join(""),
    },
    {
      title: "REFERENCES",
      html: "<ol><li>One</li><li>Two</li><li>Three</li></ol>",
    },
  ];
  const stats = linkReferenceCitations(chapters);
  assert.equal(stats.found, true);
  assert.equal(stats.style, "superscript");
  assert.equal(stats.references, 3);
  assert.match(chapters[0].html, /<strong>Ada Lovelace<\/strong><sup>1<\/sup> and <strong>Alan Turing<\/strong><sup>2<\/sup>/);
  assert.match(chapters[0].html, /Body cites<sup><a id="cite-1" class="qbr-citation" href="chapter-002\.xhtml#ref-1">1<\/a>–<a id="cite-3" class="qbr-citation" href="chapter-002\.xhtml#ref-3">3<\/a><\/sup>/);
  assert.equal((chapters[1].html.match(/id="ref-\d+"/g) || []).length, 3);
  assert.equal((chapters[1].html.match(/class="qbr-citation-back"/g) || []).length, 3);
  assert.deepEqual(stats.warnings, []);
});

test("reference matrix: IEEE brackets, paragraph entries, multi-refs, ranges and fullwidth brackets", () => {
  const chapters = [
    {
      title: "I. INTRODUCTION",
      html: [
        "<p>Single [1], spaced [ 2], list [1, 3], range [2–4], cross [1]–[4], fullwidth ［3］.</p>",
        "<p>Math <math><mtext>[1]</mtext></math>, code <code>[1]</code>, existing <a href=\"x\">[1]</a>, interval [0,1], missing [9].</p>",
      ].join(""),
    },
    {
      title: "REFERENCES",
      html: [
        "<p>1] One.</p>",
        '<div class="qbr-translation"><p>1] 一。</p></div>',
        "<p>[2] Two.</p>",
        "<p>3] Three.</p>",
        '<div class="qbr-translation"><p>3] 三。</p></div>',
        "<p>4. Four.</p>",
        "<p>Author biography starts here.</p>",
      ].join(""),
    },
  ];
  const stats = linkReferenceCitations(chapters);
  assert.equal(stats.references, 4);
  assert.equal(stats.style, "bracket");
  assert.equal(stats.citations, 9);
  const body = chapters[0].html;
  assert.match(body, /Single <a id="cite-1" class="qbr-citation" href="chapter-002\.xhtml#ref-1">\[1\]<\/a>, spaced <a id="cite-2" class="qbr-citation" href="chapter-002\.xhtml#ref-2">\[ 2\]<\/a>/);
  assert.match(body, /list <span class="qbr-citation-group">\[<a class="qbr-citation" href="chapter-002\.xhtml#ref-1">1<\/a>, <a id="cite-3" class="qbr-citation" href="chapter-002\.xhtml#ref-3">3<\/a>\]<\/span>/);
  assert.match(body, /range <span class="qbr-citation-group">\[<a class="qbr-citation" href="chapter-002\.xhtml#ref-2">2<\/a>–<a id="cite-4" class="qbr-citation" href="chapter-002\.xhtml#ref-4">4<\/a>\]<\/span>/);
  assert.match(body, /cross <span class="qbr-citation-group"><a class="qbr-citation" href="chapter-002\.xhtml#ref-1">\[1\]<\/a>–<a class="qbr-citation" href="chapter-002\.xhtml#ref-4">\[4\]<\/a><\/span>/);
  assert.match(body, /fullwidth <a class="qbr-citation" href="chapter-002\.xhtml#ref-3">［3］<\/a>/);
  assert.match(body, /Math <math><mtext>\[1\]<\/mtext><\/math>, code <code>\[1\]<\/code>, existing <a href="x">\[1\]<\/a>, interval \[0,1\], missing \[9\]\./);
  const refs = chapters[1].html;
  assert.match(refs, /<p id="ref-1">1\] One\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-1" aria-label="返回正文">↩<\/a><\/p>/);
  assert.match(refs, /<p id="ref-2">\[2\] Two\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-2" aria-label="返回正文">↩<\/a><\/p>/);
  assert.match(refs, /<p id="ref-4">4\. Four\./);
  assert.doesNotMatch(refs, /<p[^>]*id="ref-[^"]*">[^<]*One[\s\S]*id="ref-1"/);
  assert.match(refs, /<p>Author biography starts here\.<\/p>/);
});

test("reference matrix: legacy one-item <ol> lists get sequential numbers and ids", () => {
  const chapters = [
    { title: "Body", html: "<p>See<sup>1</sup> and<sup>2</sup>.</p>" },
    {
      title: "Bibliography",
      html: '<ol><li>One</li></ol><ol><li>Two</li></ol><ol><li>Three</li></ol>',
    },
  ];
  const stats = linkReferenceCitations(chapters);
  assert.equal(stats.references, 3);
  assert.match(chapters[1].html, /<ol><li id="ref-1">One/);
  assert.match(chapters[1].html, /<ol start="2"><li id="ref-2">Two/);
  assert.match(chapters[1].html, /<ol start="3"><li id="ref-3">Three/);
  assert.match(chapters[0].html, /href="chapter-002\.xhtml#ref-2"/);
});

test("reference matrix: superscript citations with paragraph-style references", () => {
  const chapters = [
    { title: "Paper", html: "<p>Claim<sup>1</sup> and<sup>2,3</sup>.</p>" },
    { title: "References and Notes", html: "<p>1. First.</p><p>(2) Second.</p><p>［3］ Third.</p>" },
  ];
  const stats = linkReferenceCitations(chapters);
  assert.equal(stats.references, 3);
  assert.equal(stats.style, "superscript");
  assert.match(chapters[0].html, /<sup><a id="cite-1" class="qbr-citation" href="chapter-002\.xhtml#ref-1">1<\/a><\/sup>/);
  assert.match(chapters[0].html, /<sup><a id="cite-2" class="qbr-citation" href="chapter-002\.xhtml#ref-2">2<\/a>,<a id="cite-3" class="qbr-citation" href="chapter-002\.xhtml#ref-3">3<\/a><\/sup>/);
  assert.equal((chapters[1].html.match(/id="ref-\d+"/g) || []).length, 3);
});

test("reference matrix: footnotes and missing note definitions", () => {
  const chapters = [
    {
      title: "Article",
      html: [
        "<p>Citation [1]. Text with note<sup>1</sup>, missing<sup>2</sup>, other<sup>3</sup>.</p>",
        "<blockquote><p><sup>1</sup>First footnote.</p></blockquote>",
        '<div class="qbr-translation"><blockquote><p><sup>1</sup>第一条脚注。</p></blockquote></div>',
        "<blockquote><p><sup>3</sup>Third footnote.</p></blockquote>",
      ].join(""),
    },
    { title: "REFERENCES", html: "<p>1] Ref one.</p>" },
  ];
  const stats = linkReferenceCitations(chapters);
  assert.equal(stats.style, "bracket");
  assert.equal(stats.footnotes, 2);
  const html = chapters[0].html;
  assert.match(html, /Citation <a id="cite-1" class="qbr-citation" href="chapter-002\.xhtml#ref-1">\[1\]<\/a>\./);
  assert.match(html, /note<a id="fn-cite-1" class="qbr-noteref" epub:type="noteref" href="chapter-001\.xhtml#fn-1"><sup>1<\/sup><\/a>, missing<sup>2<\/sup>, other<a id="fn-cite-3" class="qbr-noteref" epub:type="noteref" href="chapter-001\.xhtml#fn-3"><sup>3<\/sup><\/a>\./);
  assert.match(html, /<blockquote id="fn-1"><p><sup>1<\/sup>First footnote\.<a class="qbr-backlink" href="chapter-001\.xhtml#fn-cite-1" aria-label="返回正文">↩<\/a><\/p><\/blockquote>/);
  assert.match(html, /<blockquote id="fn-3"><p><sup>3<\/sup>Third footnote\.<a class="qbr-backlink" href="chapter-001\.xhtml#fn-cite-3" aria-label="返回正文">↩<\/a><\/p><\/blockquote>/);
  assert.match(html, /<blockquote><p><sup>1<\/sup>第一条脚注。<\/p><\/blockquote>/);
});

test("footnote linker supports circled labels such as ㉓", () => {
  const chapters = [{
    title: "Chapter",
    html: [
      "<p>Body claim<sup>㉓</sup>.</p>",
      "<blockquote><p><sup>㉓</sup>Circled note text.</p></blockquote>",
    ].join(""),
  }];
  const stats = linkFootnoteMarkers(chapters);
  assert.equal(stats.footnotes, 1);
  assert.equal(stats.markers, 1);
  assert.match(chapters[0].html, /class="qbr-noteref" epub:type="noteref" href="chapter-001\.xhtml#fn-23"><sup>㉓<\/sup><\/a>/);
  assert.match(chapters[0].html, /<blockquote id="fn-23"><p><sup>㉓<\/sup>Circled note text\.<a class="qbr-backlink"[^>]*>↩<\/a><\/p><\/blockquote>/);
});

test("reference matrix: missing reference chapter and unrecognized list report diagnostics", () => {
  const noRefs = linkReferenceCitations([{ title: "Chapter", html: "<p>[1]</p>" }]);
  assert.equal(noRefs.found, false);
  assert.equal(noRefs.warnings.length, 0);

  const unknown = linkReferenceCitations([
    { title: "Chapter", html: "<p>[1]</p>" },
    { title: "References", html: "<p>Unnumbered bibliography text.</p>" },
  ]);
  assert.equal(unknown.found, true);
  assert.equal(unknown.references, 0);
  assert.deepEqual(unknown.warnings, ["reference-list-unrecognized"]);

  const noCitations = linkReferenceCitations([
    { title: "Chapter", html: "<p>No citations here.</p>" },
    { title: "References", html: "<p>1] One.</p>" },
  ]);
  assert.equal(noCitations.references, 1);
  assert.ok(noCitations.warnings.includes("no inline citations were linked"));
});

test("reference matrix: linking is idempotent and leaves existing anchors alone", () => {
  const chapters = [
    { title: "Body", html: "<p>Cite [1] and <a class=\"qbr-citation\" href=\"chapter-002.xhtml#ref-1\">[1]</a>.</p>" },
    { title: "References", html: "<p>1] One.</p>" },
  ];
  linkReferenceCitations(chapters);
  const once = chapters[0].html;
  assert.match(once, /Cite <a id="cite-1" class="qbr-citation" href="chapter-002\.xhtml#ref-1">\[1\]<\/a> and <a class="qbr-citation" href="chapter-002\.xhtml#ref-1">\[1\]<\/a>\./);
  linkReferenceCitations(chapters);
  assert.equal(chapters[0].html, once);
  assert.equal((chapters[1].html.match(/id="ref-1"/g) || []).length, 1);
  assert.equal((chapters[1].html.match(/class="qbr-citation-back"/g) || []).length, 1);
});
