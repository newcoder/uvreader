import assert from "node:assert/strict";
import test from "node:test";

import {
  normalizeMineruDocument,
  wrapMineruEquationBlocks,
} from "./mineru-cleanup.mjs";

test("normalizeMineruDocument wraps exact MinerU equation blocks only", () => {
  const content = [
    { type: "equation", page_idx: 1, text: "\\frac{a}{b}=1" },
    { type: "interline_equation", page_idx: 1, text: "$\\tag{2.1} x^2$" },
    { type: "equation", page_idx: 1, text: "not present in markdown" },
  ];
  const markdown = [
    "<!--page:2-->",
    "",
    "## 2.1 定态",
    "",
    "正文。",
    "",
    "\\frac{a}{b}=1",
    "",
    "$$\\tag{2.1} x^2$$",
    "",
  ].join("\n");
  const { markdown: cleaned, stats } = normalizeMineruDocument(markdown, content);
  assert.equal(stats.equationsWrapped, 1);
  assert.match(cleaned, /\$\$\n\\frac\{a\}\{b\}=1\n\$\$/);
  assert.match(cleaned, /\$\$\\tag\{2\.1\} x\^2\$\$/);
  assert.match(cleaned, /## 2\.1 定态/);
  // Equation already carrying inline dollars + tag is unwrapped to display math.
  const tagged = normalizeMineruDocument("$\\tag{3.5} y=1$", [
    { type: "equation", page_idx: 0, text: "$\\tag{3.5} y=1$" },
  ]);
  assert.equal(tagged.markdown, "$$\n\\tag{3.5} y=1\n$$");
});

test("deterministic cleanup leaves structure and footnotes untouched without AI", () => {
  const markdown = [
    "<!--page:1-->",
    "",
    "## 习题2.1",
    "",
    "> E",
    "",
    "正文。",
    "",
  ].join("\n");
  const { markdown: cleaned, stats } = normalizeMineruDocument(markdown, []);
  assert.equal(cleaned, markdown);
  assert.equal(stats.equationsWrapped, 0);
  assert.equal(wrapMineruEquationBlocks("plain text", []), "plain text");
});
