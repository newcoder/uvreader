import assert from "node:assert/strict";
import test from "node:test";

import { auditEpubLinks, labelSimilarity } from "../src/shared/epub-links-audit.js";

function audit(chapters, nav, extra = {}) {
  return auditEpubLinks({
    documents: chapters.map(([name, html]) => ({ name, html })),
    nav,
    navFile: "OEBPS/nav.xhtml",
    spineFiles: chapters.map(([name]) => name),
    ...extra,
  });
}

test("auditEpubLinks accepts matching TOC targets and reciprocal note links", () => {
  const result = audit(
    [
      [
        "OEBPS/chapter-001.xhtml",
        [
          '<h1 id="c1">第一章 开始</h1>',
          '<p>正文 <a id="fn-cite-1" class="qbr-noteref" epub:type="noteref" href="chapter-002.xhtml#fn-1"><sup>1</sup></a>。</p>',
        ].join("\n"),
      ],
      [
        "OEBPS/chapter-002.xhtml",
        [
          '<h1 id="c2">第二章 结束</h1>',
          '<blockquote id="fn-1"><p><a class="qbr-backlink" epub:type="backlink" href="chapter-001.xhtml#fn-cite-1">[1]</a> 注释内容。</p></blockquote>',
        ].join("\n"),
      ],
    ],
    [
      "<ol>",
      '<li><a href="chapter-001.xhtml#c1">第一章 开始</a></li>',
      '<li><a href="chapter-002.xhtml#c2">第二章 结束</a></li>',
      "</ol>",
    ].join("\n"),
  );
  assert.equal(result.ok, true, JSON.stringify(result.problems));
  assert.equal(result.stats.navResolved, 2);
  assert.equal(result.stats.notePairs, 1);
  assert.equal(result.stats.noterefs, 1);
  assert.equal(result.stats.backlinks, 1);
});

test("auditEpubLinks accepts a backlink note id and detects missing targets", () => {
  const good = audit(
    [
      [
        "OEBPS/chapter-001.xhtml",
        '<h1>第一章</h1><p><a id="marker-1" class="qbr-noteref" href="chapter-002.xhtml#note-1"><sup>[1]</sup></a></p>',
      ],
      [
        "OEBPS/chapter-002.xhtml",
        '<h1>第二章</h1><p><a id="note-1" class="qbr-backlink" href="chapter-001.xhtml#marker-1">[1]</a> 注释</p>',
      ],
    ],
    '<ol><li><a href="chapter-001.xhtml">第一章</a></li><li><a href="chapter-002.xhtml">第二章</a></li></ol>',
  );
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  assert.equal(good.stats.notePairs, 1);

  const missingNote = audit(
    [
      [
        "OEBPS/chapter-001.xhtml",
        '<h1>第一章</h1><p><a id="marker-1" class="qbr-noteref" href="chapter-002.xhtml#note-404"><sup>[1]</sup></a></p>',
      ],
      ["OEBPS/chapter-002.xhtml", "<h1>第二章</h1>"],
    ],
    '<ol><li><a href="chapter-001.xhtml">第一章</a></li></ol>',
  );
  assert.equal(missingNote.ok, false);
  assert.ok(missingNote.problems.some((problem) => problem.type === "noteref-broken"));

  const noBacklink = audit(
    [
      [
        "OEBPS/chapter-001.xhtml",
        '<h1>第一章</h1><p><a id="marker-1" class="qbr-noteref" href="chapter-002.xhtml#note-1"><sup>[1]</sup></a></p>',
      ],
      ["OEBPS/chapter-002.xhtml", '<h1>第二章</h1><p><span id="note-1"></span>注释没有回链</p>'],
    ],
    '<ol><li><a href="chapter-001.xhtml">第一章</a></li></ol>',
  );
  assert.equal(noBacklink.ok, false);
  assert.ok(noBacklink.problems.some((problem) => problem.type === "noteref-without-backlink"));

  const brokenBacklink = audit(
    [
      ["OEBPS/chapter-001.xhtml", "<h1>第一章</h1>"],
      [
        "OEBPS/chapter-002.xhtml",
        '<h1>第二章</h1><p><a id="note-1" class="qbr-backlink" href="chapter-001.xhtml#missing-marker">[1]</a> 注释</p>',
      ],
    ],
    '<ol><li><a href="chapter-001.xhtml">第一章</a></li></ol>',
  );
  assert.equal(brokenBacklink.ok, false);
  assert.ok(brokenBacklink.problems.some((problem) => problem.type === "backlink-broken"));
});

test("auditEpubLinks flags wrong TOC targets, warns on OCR variants, and allows figure anchors", () => {
  const wrong = audit(
    [["OEBPS/chapter-001.xhtml", '<h1 id="c1">第一章 开始</h1><p>正文</p>']],
    '<ol><li><a href="chapter-001.xhtml#missing">不存在的锚点</a></li><li><a href="chapter-001.xhtml">完全无关的标题</a></li></ol>',
  );
  assert.equal(wrong.ok, false);
  assert.ok(wrong.problems.some((problem) => problem.type === "nav-anchor-missing"));
  assert.ok(wrong.problems.some((problem) => problem.type === "nav-target-wrong"));

  const order = audit(
    [
      ["OEBPS/chapter-001.xhtml", '<h1>第一章</h1><p>正文</p>'],
      ["OEBPS/chapter-002.xhtml", '<h1>第二章</h1><p>正文</p>'],
    ],
    '<ol><li><a href="chapter-002.xhtml">第二章</a></li><li><a href="chapter-001.xhtml">第一章</a></li></ol>',
  );
  assert.equal(order.ok, false);
  assert.ok(order.problems.some((problem) => problem.type === "nav-order-wrong"));

  const variant = audit(
    [["OEBPS/chapter-001.xhtml", '<h1 id="c1">曹寅之子曹顒</h1><p>正文</p>']],
    '<ol><li><a href="chapter-001.xhtml#c1">曹寅之子曹颙</a></li></ol>',
  );
  assert.equal(variant.ok, true, "异体字差异是人工核对警告，不是断链");
  assert.equal(variant.stats.navLabelWarnings, 1);
  assert.ok(variant.warnings.some((warning) => warning.type === "nav-label-mismatch"));
  assert.ok(labelSimilarity("曹寅之子曹颙", "曹寅之子曹顒") > 0.55);

  const figure = audit(
    [
      [
        "OEBPS/chapter-001.xhtml",
        '<h1>第一章</h1><p><span id="nav-figures"></span><img src="../images/a.jpg" alt="图"/></p>',
      ],
    ],
    '<ol><li><a href="chapter-001.xhtml#nav-figures">图版</a></li></ol>',
  );
  assert.equal(figure.ok, true, JSON.stringify(figure.problems));
});

test("auditEpubLinks detects escaped HTML residue and broken internal links", () => {
  const escaped = audit(
    [
      [
        "OEBPS/chapter-001.xhtml",
        '<h1>第一章</h1><p>公式 $\\sqrt&lt;a id=&quot;marker-1&quot; class=&quot;qbr-noteref&quot;&gt;…</p>',
      ],
    ],
    '<ol><li><a href="chapter-001.xhtml">第一章</a></li></ol>',
  );
  assert.equal(escaped.ok, false);
  assert.ok(escaped.problems.some((problem) => problem.type === "escaped-markup"));

  const plainMath = audit(
    [["OEBPS/chapter-001.xhtml", "<h1>第一章</h1><p>集合 &lt;A,E,R&gt; 与向量 &lt;a,b&gt; 是正文。</p>"]],
    '<ol><li><a href="chapter-001.xhtml">第一章</a></li></ol>',
  );
  assert.equal(plainMath.ok, true, "数学尖括号文本不能误判为 HTML 残留");

  const brokenLink = audit(
    [["OEBPS/chapter-001.xhtml", '<h1>第一章</h1><p><a href="chapter-009.xhtml">坏链接</a></p>']],
    '<ol><li><a href="chapter-001.xhtml">第一章</a></li></ol>',
  );
  assert.equal(brokenLink.ok, false);
  assert.ok(brokenLink.problems.some((problem) => problem.type === "internal-link-broken"));
});
