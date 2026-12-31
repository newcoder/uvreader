import assert from "node:assert/strict";
import test from "node:test";

import { normalizeBareDisplayMath, splitMarkdownChapters } from "../apps/desktop/src/shared/markdown-fix.js";
import { collectMathFromMarkdown, markdownToHtml } from "../apps/desktop/src/main/text-book.js";

const MEAN_FORMULA =
  "\\frac{(14)+(15)+3(16)+2(22)+2(24)+5(25)}{14}=\\frac{294}{14}=21.";
const EXPECTATION_FORMULA =
  "\\langle j \\rangle = { \\frac { \\sum j N ( j ) } { N } } = \\sum _ { j = 0 } ^ { \\infty } j P ( j ) .";

test("bare MinerU display equations are wrapped and rendered as display math", () => {
  const markdown = [
    MEAN_FORMULA,
    "",
    "普遍地，j的平均值（我们将写做〈j〉）是",
    "",
    EXPECTATION_FORMULA,
  ].join("\n");
  const normalized = normalizeBareDisplayMath(markdown);
  assert.equal((normalized.match(/\$\$/g) || []).length, 4);
  assert.match(normalized, new RegExp(`\\$\\$\\n${MEAN_FORMULA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\$\\$`));
  assert.match(normalized, /普遍地，j的平均值/);

  const calls = [];
  const html = markdownToHtml(markdown, {
    renderMath: (latex, display) => {
      calls.push({ latex, display });
      return `<math data-display="${display}"></math>`;
    },
  });
  assert.deepEqual(calls, [
    { latex: MEAN_FORMULA, display: true },
    { latex: EXPECTATION_FORMULA, display: true },
  ]);
  assert.equal((html.match(/<math\b/g) || []).length, 2);
  assert.doesNotMatch(html, /\\frac|\\langle/);
  assert.match(html, /普遍地，j的平均值/);
});

test("collectMathFromMarkdown includes bare display equations", () => {
  const formulas = collectMathFromMarkdown(`${MEAN_FORMULA}\n\n${EXPECTATION_FORMULA}\n`);
  assert.deepEqual(formulas, [MEAN_FORMULA, EXPECTATION_FORMULA]);
});

test("normalizeBareDisplayMath wraps minus and bra-ket equations", () => {
  const markdown = [
    "- E_{1} = \\frac{\\hbar}{2m_{e}a^{2}} = 13.605   7    eV",
    "",
    "| \\Psi ( x , t ) | ^ { 2 } = | \\psi ( x ) | ^ { 2 }",
  ].join("\n");
  const normalized = normalizeBareDisplayMath(markdown);
  assert.equal((normalized.match(/\$\$/g) || []).length, 4);
  assert.match(normalized, /\$\$\n- E_\{1\}/);
  assert.match(normalized, /\$\$\n\| \\Psi/);
});

test("normalizeBareDisplayMath unwraps inline dollars in tagged equation blocks", () => {
  const markdown =
    "幺正矩阵: $\\pmb { U } ^ { \\dagger } = \\pmb { U } ^ { - 1 } .$\\tag{A.59}";
  const normalized = normalizeBareDisplayMath(markdown);
  assert.match(
    normalized,
    /^\$\$\n幺正矩阵: \\pmb \{ U \} \^ \{ \\dagger \} = \\pmb \{ U \} \^ \{ - 1 \} \.\\tag\{A\.59\}\n\$\$$/,
  );
  assert.doesNotMatch(normalized.replace(/\$\$/g, ""), /\$/);
});

test("splitMarkdownChapters keeps structural title-only chapters and unmerged index", () => {
  const markdown = [
    "前言内容",
    "",
    "# 第1部分 理论",
    "",
    "## 第1章 波函数",
    "",
    "### 1.1 薛定谔方程",
    "",
    "正文。",
    "",
    "# 索引",
    "",
    "21cm 线，21-centimeter line，6.5节",
  ].join("\n");
  const chapters = splitMarkdownChapters(markdown);
  assert.deepEqual(
    chapters.map((chapter) => chapter.title),
    ["", "第1部分 理论", "第1章 波函数", "1.1 薛定谔方程", "索引"],
  );
  assert.equal(chapters[1].text, "");
  assert.equal(chapters[2].text, "");
});

test("normalizeBareDisplayMath leaves prose, lists, tables, code and delimited math alone", () => {
  const markdown = [
    "这是普通文本，包含公式 \\frac{a}{b} 的说明。",
    "",
    "- 普通列表项 \\frac{a}{b}",
    "",
    "The formula is \\frac{a}{b} = 1 and the result is twenty one.",
    "",
    "| a | b |",
    "| --- | --- |",
    "| 1 | 2 |",
    "",
    "```",
    "\\frac{a}{b}=1",
    "```",
    "",
    "$$",
    "\\frac{a}{b}",
    "$$",
  ].join("\n");
  assert.equal(normalizeBareDisplayMath(markdown), markdown);
});
