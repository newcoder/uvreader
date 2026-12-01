// 电子书制作质量回归:把真实书里反复出现的结构问题压缩成小样例。
// 这些用例只断言「类级」规则,不依赖整本书或外部 OCR。
import assert from "node:assert/strict";
import test from "node:test";

import { addNavAnchors, chaptersToNavItems } from "../src/main/workshop-epub.js";
import { buildNav, buildNcx } from "../src/main/epub-build.js";
import { auditNav } from "../src/shared/epub-nav-audit.js";
import { normalizeSupMarkup } from "../src/shared/markdown-fix.js";
import { buildPolishMarkdown } from "../src/shared/polish-markdown.js";

function chapterWithNotes(bodyMarkers, notes) {
  return [{
    title: "第一章",
    text: [
      bodyMarkers,
      "",
      "## 注释",
      "",
      notes,
    ].join("\n"),
  }];
}

test("split superscript markers are repaired before note matching", () => {
  assert.equal(normalizeSupMarkup("<sup>[</sup>309<sup>]</sup>"), "<sup>[309]</sup>");
  assert.equal(normalizeSupMarkup("<sup>[</sup><sup>12</sup><sup>]</sup>"), "<sup>[12]</sup>");
  assert.equal(normalizeSupMarkup("<su p>[103]</sup>"), "<sup>[103]</sup>");
  assert.equal(normalizeSupMarkup("<sup>（</sup>7<sup>）</sup>"), "<sup>（7）</sup>");
  // Ordinary superscripts must stay separate: they may be two references.
  assert.equal(normalizeSupMarkup("<sup>1</sup> 与 <sup>2</sup>"), "<sup>1</sup> 与 <sup>2</sup>");
  // A leftover bracket fragment is text, not a superscript note number.
  assert.equal(normalizeSupMarkup("<sup>[</sup>"), "[");
});

test("a split marker still links its note instead of creating review noise", () => {
  const built = buildPolishMarkdown({
    title: "测试书",
    chapters: chapterWithNotes(
      "正文一<sup>[</sup>1<sup>]</sup>,正文二<su p>[2]</sup>。",
      "1、第一条注释。\n\n2、第二条注释。",
    ),
  });
  assert.equal(built.report.summary.notes, 2);
  assert.equal(built.report.summary.unlinkedNotes, 0);
  assert.equal(built.report.summary.needsReview, 0);
  assert.match(built.markdown, /label="1" note=note-001/);
  assert.match(built.markdown, /label="2" note=note-002/);
});

test("a note with no marker stays in review and is never silently dropped", () => {
  const built = buildPolishMarkdown({
    title: "测试书",
    chapters: chapterWithNotes(
      "正文一<sup>1</sup>,正文二<sup>2</sup>。",
      "1、第一条注释。\n\n2、第二条注释。\n\n3、第三条没有正文标记。",
    ),
  });
  assert.equal(built.report.summary.notes, 3);
  assert.equal(built.report.summary.unlinkedNotes, 1);
  assert.equal(built.report.summary.needsReview, 1);
  assert.equal(built.notes.length, 3);
  assert.ok(built.report.points.some((point) => point.kind === "note-unlinked" && point.noteId === "note-003"));
});

test("a printed TOC wrapped in OCR underline is cleaned before it is dropped or kept", () => {
  const built = buildPolishMarkdown({
    title: "测试书",
    chapters: [{
      title: "目录",
      text: "&lt;u&gt;作者像 献词 文前 译本序 第一部 第一章 第二章&lt;/u&gt;",
    }],
  });
  assert.doesNotMatch(built.markdown, /<u>|&lt;u&gt;|<\/u>/);
  assert.match(built.markdown, /作者像 献词 文前 译本序 第一部 第一章 第二章/);
});

test("OCR underline markup is removed but its text survives", () => {
  const built = buildPolishMarkdown({
    title: "测试书",
    chapters: [{ title: "第一章", text: "<u>整段下划线</u>和&lt;u&gt;转义下划线&lt;/u&gt;。正文。" }],
  });
  assert.doesNotMatch(built.markdown, /<u>|&lt;u&gt;|<\/u>/);
  assert.match(built.markdown, /整段下划线和转义下划线。正文。/);
});

test("numeric nav headings get distinct targets instead of one shared anchor", () => {
  const chapters = [{
    title: "第一章",
    html: "<h1>第一章</h1><p>开头</p><h2>2</h2><p>二</p><h2>3</h2><p>三</p>",
  }];
  const nav = [
    { title: "2", file: "chapter-001.xhtml", level: 2 },
    { title: "3", file: "chapter-001.xhtml", level: 2 },
  ];
  const anchored = addNavAnchors(nav, chapters, { bookTitle: "测试" });
  assert.match(anchored[0].file, /^chapter-001\.xhtml#nav-\d+$/);
  assert.match(anchored[1].file, /^chapter-001\.xhtml#nav-\d+$/);
  assert.notEqual(anchored[0].file, anchored[1].file);
  assert.match(chapters[0].html, /<a id="nav-\d+"><\/a>2<\/h2>/);
  assert.match(chapters[0].html, /<a id="nav-\d+"><\/a>3<\/h2>/);
});

test("auditNav flags sibling entries that share one target", () => {
  const nav = `<nav><ol>
    <li><a href="chapter-001.xhtml#same">甲</a></li>
    <li><a href="chapter-001.xhtml#same">乙</a></li>
  </ol></nav>`;
  const result = auditNav({
    nav,
    ncx: "",
    fileNames: ["OEBPS/chapter-001.xhtml"],
    chapterFiles: ["chapter-001.xhtml"],
  });
  assert.equal(result.stats.duplicateTargets, 1);
  assert.ok(result.problems.some((problem) => problem.includes("同一位置")));
});

test("a parent and its first child may legitimately share a file", () => {
  const nav = `<nav><ol>
    <li><a href="chapter-001.xhtml">第一部</a>
      <ol><li><a href="chapter-001.xhtml">第一章</a></li></ol>
    </li>
  </ol></nav>`;
  const result = auditNav({
    nav,
    ncx: "",
    fileNames: ["OEBPS/chapter-001.xhtml"],
    chapterFiles: ["chapter-001.xhtml"],
  });
  assert.equal(result.stats.duplicateTargets, 0);
});

test("a long excerpt keeps every nav target unique", () => {
  const chapters = Array.from({ length: 200 }, (_value, index) => ({
    title: `第${index + 1}章`,
    html: `<h1>第${index + 1}章</h1><p>正文。</p>`,
  }));
  const items = chaptersToNavItems(chapters);
  const started = Date.now();
  const anchored = addNavAnchors(items, chapters, { bookTitle: "长书" });
  const elapsed = Date.now() - started;
  assert.equal(anchored.length, 200);
  assert.equal(new Set(anchored.map((item) => item.file)).size, 200);
  assert.ok(elapsed < 5000, `200-chapter nav took ${elapsed}ms`);
  const nav = buildNav(anchored, "目录");
  const audit = auditNav({
    nav,
    ncx: "",
    fileNames: ["OEBPS/chapter-001.xhtml"],
    chapterFiles: ["chapter-001.xhtml"],
  });
  assert.equal(audit.stats.duplicateTargets, 0);
});

test("buildNav and NCX drop exact duplicate entries", () => {
  const items = [
    { title: "11", file: "chapter-001.xhtml#nav-06", level: 2 },
    { title: "11", file: "chapter-001.xhtml#nav-06", level: 2 },
    { title: "12", file: "chapter-001.xhtml#nav-10", level: 2 },
  ];
  const nav = buildNav(items, "目录");
  assert.equal((nav.match(/<a /g) || []).length, 2, "the duplicate row should be dropped from nav");
  const ncx = buildNcx(items, { title: "测试书", identifier: "urn:test" });
  assert.equal((ncx.match(/<content /g) || []).length, 2, "nav and NCX must stay in step");
});

test("a long notes block is parsed without dropping or mislinking notes", () => {
  const notes = Array.from({ length: 300 }, (_value, index) => `${index + 1}、第 ${index + 1} 条注释。`).join("\n\n");
  const started = Date.now();
  const built = buildPolishMarkdown({
    title: "测试书",
    chapters: [{ title: "注释", text: notes }],
  });
  const elapsed = Date.now() - started;
  assert.equal(built.report.summary.notes, 300);
  assert.equal(built.report.summary.unlinkedNotes, 300);
  assert.equal(built.notes.length, 300);
  assert.ok(elapsed < 5000, `300-note block took ${elapsed}ms`);
});

test("a generated nav with repaired numeric headings has no duplicate target", () => {
  const chapters = [{
    title: "第一章",
    html: "<h1>第一章</h1><p>开头</p><h2>2</h2><p>二</p><h2>3</h2><p>三</p>",
  }];
  const anchored = addNavAnchors([
    { title: "2", file: "chapter-001.xhtml", level: 2 },
    { title: "3", file: "chapter-001.xhtml", level: 2 },
  ], chapters, { bookTitle: "测试" });
  const nav = buildNav(anchored, "目录");
  const audit = auditNav({
    nav,
    ncx: "",
    fileNames: ["OEBPS/chapter-001.xhtml"],
    chapterFiles: ["chapter-001.xhtml"],
    anchors: { "OEBPS/chapter-001.xhtml": [...chapters[0].html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]) },
  });
  assert.equal(audit.stats.duplicateTargets, 0);
});
