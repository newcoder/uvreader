import assert from "node:assert/strict";
import test from "node:test";

import { cleanChapterTitle, fenceProseCode, isProseFence, joinContinuationLines, joinSplitCodeFences, looksLikeHeadingTitle, looksLikeProseBlock, normalizeDollarMathDelimiters, normalizeOverEscapedLatex, repairOcrMathSymbols, restoreCircledLabels, splitInlineAnswerMarkers, splitMarkdownChapters, stripCodeLineNumbers, unwrapProseFences } from "../src/shared/markdown-fix.js";

test("normalizeDollarMathDelimiters unwraps double-wrapped inline math but keeps display math", () => {
  assert.equal(
    normalizeDollarMathDelimiters(String.raw`photomask $$E ^ { k }$ (@)$ for iteration $k$`),
    String.raw`photomask $E ^ { k }$ (@) for iteration $k$`,
  );
  assert.equal(
    normalizeDollarMathDelimiters("材料 $$A$ x$ 和 $y$。"),
    "材料 $A$ x 和 $y$。",
  );
  assert.equal(normalizeDollarMathDelimiters("$$a + b$$"), "$$a + b$$", "real display math stays");
  assert.equal(normalizeDollarMathDelimiters("$$a$$ text $b$"), "$$a$$ text $b$");
  assert.equal(normalizeDollarMathDelimiters("$x$ and $y$"), "$x$ and $y$");
  assert.equal(normalizeDollarMathDelimiters("$$x = \\$5$$"), "$$x = \\$5$$");
  assert.equal(normalizeDollarMathDelimiters("$$a$ x$\n$$b$ y$"), "$a$ x\n$b$ y", "line boundaries are kept");
});

test("normalizeOverEscapedLatex repairs double-escaped commands but keeps TeX row breaks", () => {
  assert.equal(
    normalizeOverEscapedLatex(String.raw`< \\mathbf { r } \\leq 2`),
    String.raw`< \mathbf { r } \leq 2`,
  );
  assert.equal(
    normalizeOverEscapedLatex(String.raw`\\mathrm { ~ \\bf ~ \\leq r \\leq 1 6 ~ }`),
    String.raw`\mathrm { ~ \bf ~ \leq r \leq 1 6 ~ }`,
  );
  assert.equal(normalizeOverEscapedLatex(String.raw`\mathbf { r } \leq 2`), String.raw`\mathbf { r } \leq 2`);
  assert.equal(normalizeOverEscapedLatex(String.raw`a \\ b`), String.raw`a \\ b`, "line break before a variable stays");
  assert.equal(normalizeOverEscapedLatex(String.raw`a\\bc`), String.raw`a\\bc`, "short letter run is not a command");
  assert.equal(
    normalizeOverEscapedLatex(String.raw`a\\\mathbf{x}`),
    String.raw`a\\\mathbf{x}`,
    "a real row break followed by a command uses three slashes and stays",
  );
});

test("repairOcrMathSymbols normalizes circled labels that latex2mathml cannot render", () => {
  assert.equal(repairOcrMathSymbols("$f ( z ) \\textcircled { \\textcircled { 2 } }$"), "$f ( z ) ②$");
  assert.equal(repairOcrMathSymbols("$\\varepsilon ^ { k } ( \\textcircled{C} )$"), "$\\varepsilon ^ { k } ( Ⓒ )$");
  assert.equal(repairOcrMathSymbols("$\\nabla \\varepsilon ( \\textcircled{d} )$"), "$\\nabla \\varepsilon ( ⓓ )$");
  assert.equal(repairOcrMathSymbols("$z _ { e x p } ( \\textcircled{6} )$"), "$z _ { e x p } ( ⑥ )$");
  assert.equal(repairOcrMathSymbols("$\\textcircled{<}$"), "$\\textcircled{<}$", "not a figure label: leave alone");
  assert.equal(
    restoreCircledLabels("$\\varepsilon ^ { k } ( \\textcircled{C} )$", "εk (⑰)"),
    "$\\varepsilon ^ { k } ( ⑰ )$",
    "text-layer labels win over OCR guesses",
  );
  assert.equal(
    restoreCircledLabels("$\\textcircled{C}$ and $\\textcircled{d}$", "only (⑰) here"),
    "$\\textcircled{C}$ and $\\textcircled{d}$",
    "count mismatch is not patched",
  );
});

test("stripCodeLineNumbers removes PDF margin numbers only when they are sequential", () => {
  const numbered = "```\n22 memset(cnt, 0, sizeof(cnt));\n23 for (int i = 0; i < n; ++i)\n24   cnt[i] += 1;\n```\n";
  const cleaned = stripCodeLineNumbers(numbered);
  assert.match(cleaned, /memset/);
  assert.doesNotMatch(cleaned, /^22 /m, "行号要剥掉");
  assert.match(cleaned, /^for \(int i/m, "代码本身保持原样");

  // 代码里本来就有数字:不乱动
  const plain = "```\nint a[10];\nfor (int i = 0; i < 10; ++i) {\n  a[i] = i * 2;\n}\n```\n";
  assert.equal(stripCodeLineNumbers(plain), plain);

  // 只有两行带号:太少,可能是代码,不动
  const two = "```\na 1\nb 2\n```\n";
  assert.equal(stripCodeLineNumbers(two), two);

  // 不连续的号(22 / 24 / 26):允许 1–3 的小跳号(空行的行号常被提取器漏掉),
  // 但跳太远就当成代码本身,不动。
  const gaps = "```\n22 x\n24 y\n26 z\n```\n";
  assert.doesNotMatch(stripCodeLineNumbers(gaps), /^22 /m, "22,24,26 是页边行号(空行号漏了),要剥");

  // 真实形状:前半代码 + 后半页边行号(跳号)
  const real = "```\nint main() {\n  f();\n22 memset(cnt, 0, sizeof(cnt));\n23 for (int i = 0; i < n; ++i)\n25 for (int i = 0; i < maxs; ++i)\n26   cnt[i] += 1;\n```\n";
  const stripped = stripCodeLineNumbers(real);
  assert.doesNotMatch(stripped, /^\s*2[2-6] /m);
  assert.match(stripped, /^memset/m);

  const padded = "```\n#include <iostream>\n03\nint n;\n```\n";
  assert.doesNotMatch(stripCodeLineNumbers(padded), /^\s*03\s*$/m, "带前导 0 的孤立页码也要剥");
});

test("prose code paragraphs are fenced again", () => {
  const md = [
    "参考程序：",
    "",
    "#include &lt;iostream&gt;",
    "",
    "using namespace std;",
    "",
    "int main() {",
    "",
    "int n;",
    "",
    "return 0;",
    "",
    "}",
    "",
    "考生得分：90",
  ].join("\n");
  const fenced = fenceProseCode(md);
  assert.match(fenced, /```\n#include &lt;iostream&gt;\nusing namespace std;\nint main\(\) \{\nint n;\nreturn 0;\n\}\n```/);
  assert.match(fenced, /考生得分：90/);
  assert.equal((fenced.match(/```/g) || []).length, 2, "只生成一对围栏");
});

test("a program split across pages merges first, then loses its line numbers", () => {
  const md = "```\nint main() {\n  f();\n  // 记录\n```\n\n```\n22 memset(cnt, 0, sizeof(cnt));\n23 for (int i = 0; i < n; ++i)\n24   g();\n```\n";
  const merged = stripCodeLineNumbers(joinSplitCodeFences(md));
  assert.equal((merged.match(/```/g) || []).length, 2, "两段并成一段(只剩一对围栏)");
  assert.doesNotMatch(merged, /^22 /m);
  assert.match(merged, /memset/);
});

test("a program split across a page break is joined back into one fence", () => {
  const md = [
    "```",
    "#include <cstdio>",
    "const int maxs = 1010;",
    "```",
    "",
    "```",
    "22 memset(cnt, 0, sizeof(cnt));",
    "23 for (int i = 0; i < n; ++i)",
    "```",
    "",
    "1）①处应填（ ）",
  ].join("\n");
  const joined = joinSplitCodeFences(md);
  assert.equal((joined.match(/```/g) || []).length, 2, "只剩一对围栏");
  assert.match(joined, /const int maxs = 1010;\n22 memset/);
  assert.match(joined, /23 for \(int i = 0; i < n; \+\+i\)\n```/);
});

test("a program split across a page marker is joined even when the second part starts mid-statement", () => {
  const md = [
    "```",
    "int main() {",
    "  g();",
    "```",
    "",
    "<!--page:8-->",
    "",
    "```",
    "g[i * k] = g[i] * k + d[i];",
    "39",
    "int main()",
    "43",
    "int x;",
    "```",
  ].join("\n");
  const joined = joinSplitCodeFences(md);
  assert.equal((joined.match(/```/g) || []).length, 2, "页标记两侧的围栏并成一段");
  assert.doesNotMatch(joined, /<!--page:8-->/);
  const cleaned = stripCodeLineNumbers(joined);
  assert.doesNotMatch(cleaned, /^\s*39\s*$/m);
  assert.doesNotMatch(cleaned, /^\s*43\s*$/m);
  assert.match(cleaned, /g\[i \* k\] = g\[i\] \* k \+ d\[i\];\n+int main\(\)/);
});

test("adjacent fences with only a blank line are merged when the second continues mid-statement", () => {
  const md = ["```", "int f() {", "  return 1;", "```", "", "```", "int g() {", "  return 2;", "}", "```"].join("\n");
  const joined = joinSplitCodeFences(md);
  assert.equal((joined.match(/```/g) || []).length, 2, "两个连续的围栏并成一段");
  assert.match(joined, /return 1;\nint g\(\)/);
  const distinct = ["```", "int main() {}", "```", "", "```", "#include <iostream>", "int main() {}", "```"].join("\n");
  assert.equal(joinSplitCodeFences(distinct), distinct, "上一段已收尾、下一段重新 include 时保持分开");
});

test("fences separated by text, or with discontinuous numbering, stay split", () => {
  const withLabel = ["```", "01 int main() {", "```", "", "（2）下面是另一个程序", "", "```", "05 int x;", "```"].join("\n");
  assert.equal(joinSplitCodeFences(withLabel), withLabel, "中间有文字不合并");
  const wrongNumber = ["```", "10 int a;", "```", "", "```", "30 int b;", "```"].join("\n");
  assert.equal(joinSplitCodeFences(wrongNumber), wrongNumber, "行号不连续不合并");
  const typed = ["```cpp", "int a;", "```", "", "```", "12 int b;", "```"].join("\n");
  assert.equal(joinSplitCodeFences(typed), typed, "带语言标记的围栏不动");
});

test("a listing spanning three pages joins across both breaks", () => {
  const md = ["```", "05 int x;", "```", "", "```", "06 int y;", "```", "", "```", "07 int z;", "```"].join("\n");
  const joined = joinSplitCodeFences(md);
  assert.equal((joined.match(/```/g) || []).length, 2);
  assert.match(joined, /05 int x;\n06 int y;\n07 int z;/);
});

test("prose without formulas is still rescued, formulas inside it are not counted as code", () => {
  // 1.DUL+paper.pdf 第 5 页:另一段被误判成 code 的正文(没有公式)。
  const body = "75 μm and 100 μm, respectively. The measured transmission spectra of the bend waveguides with the radii of 75 μm, 100 μm, 125 μm, 150 μm, and 175 μm are given in Fig. 5(c). The transmission spectra were normalized with respect to a straight waveguide with similar length so as to exclude the effects.";
  assert.equal(looksLikeProseBlock(body), true);
  assert.ok(!unwrapProseFences(["```", body, "```"].join("\n")).includes("```"));
  const withMath = "After soft baking at $6 5 ~ ^ { \\circ } \\mathrm { C }$ for 5 min the thickness was measured to be 2.1 µm and the sample was hard-baked afterwards.";
  assert.equal(looksLikeProseBlock(withMath), true, "LaTeX inside $…$ does not look like code");
  assert.equal(looksLikeProseBlock("\\frac{a}{b} &= c \\\\ d"), false, "unwrapped LaTeX stays code");
  assert.equal(looksLikeProseBlock("function x() { return 1; }"), false);
  assert.equal(looksLikeProseBlock("npm test -- --watch"), false, "short snippets stay code");
});

test("a question stem with options is prose, not code", () => {
  const question = "9. 在一定条件下, 某模型训练 N 个单位的数据量需要的时间 $T=k\\log_2 N$ (单位: h)。已知训练数据量 N 从 10<sup>6</sup> 增加到 10<sup>9</sup> 时, 训练时间增加 20 h; 当训练数据量增加时, 训练时间增加 ( ) (A) 2 h (B) 4 h (C) 20 h (D) 40 h";
  assert.equal(looksLikeProseBlock(question), true);
});

test("a fenced prose paragraph with formulas is unwrapped", () => {
  const markdown = [
    "上一段。",
    "",
    "```",
    "After soft baking at $6 5 ~ ^ { \\circ } \\mathrm { C }$ for 5 min the thickness was",
    "measured to be 2.1 µm. Then the samples were hard-baked for a further 30 min.",
    "```",
    "",
    "下一段。",
  ].join("\n");
  const fixed = unwrapProseFences(markdown);
  assert.ok(!fixed.includes("```"), "the fake fence is gone");
  assert.match(fixed, /After soft baking at \$6 5 ~ \^ \{ \\circ \} \\mathrm \{ C \}\$/);
  assert.equal(isProseFence("", "After soft baking at $65$ for 5 min, the thickness was measured."), true);
});

test("real code fences are kept", () => {
  const language = ["```js", "const a = 1;", "console.log(a);", "```"].join("\n");
  assert.equal(unwrapProseFences(language), language, "a language tag means real code");
  const untagged = ["```", "function sum(a, b) {", "  return a + b;", "}", "```"].join("\n");
  assert.equal(unwrapProseFences(untagged), untagged, "code-looking bodies stay fenced");
  const short = ["```", "npm test", "```"].join("\n");
  assert.equal(unwrapProseFences(short), short, "short blocks stay fenced");
  const indented = ["```", "    indented code", "    more code here for the block to be long enough", "```"].join("\n");
  assert.equal(unwrapProseFences(indented), indented, "indented code stays fenced");
});

test("unclosed prose fences are unwrapped and the rest of the text survives", () => {
  const markdown = ["正文一。", "", "```", "这是一段被围栏吞掉的正文。它以句号结尾,而且足够长,足够到应该被拆回普通段落继续排版。"].join("\n");
  const fixed = unwrapProseFences(markdown);
  assert.ok(!fixed.includes("```"), "an unclosed prose fence is still unwrapped");
  assert.match(fixed, /这是一段被围栏吞掉的正文/);
  assert.ok(fixed.startsWith("正文一。"), "the earlier text is untouched");
  assert.equal(unwrapProseFences("没有围栏的文本。"), "没有围栏的文本。");
});

test("cleanChapterTitle strips footnote markers and inline noise", () => {
  assert.equal(cleanChapterTitle("集合论的一种公理化 $^{①}$"), "集合论的一种公理化 ①");
  assert.equal(cleanChapterTitle("论大规模计算机器的原理 $^{①②}$"), "论大规模计算机器的原理 ①②");
  assert.equal(cleanChapterTitle("**重点** `代码` 与 \\alpha"), "重点 代码 与");
  assert.equal(cleanChapterTitle("曹寅好友張純修家世生平考\\*"), "曹寅好友張純修家世生平考*");
  assert.equal(cleanChapterTitle("  "), "");
});

test("splitMarkdownChapters merges repeated running heads and the book title", () => {
  const md = [
    "# THE ROLE OF MATHEMATICS",
    "",
    "# THE ROLE OF MATHEMATICS",
    "",
    "正文甲。",
    "",
    "# 读读大师",
    "",
    "序言。",
    "",
    "# 读读大师",
    "",
    "序言二。",
    "",
    "# 独立一章",
    "",
    "正文乙。",
  ].join("\n");
  const chapters = splitMarkdownChapters(md, { bookTitle: "THE ROLE OF MATHEMATICS" });
  // 书名标题被并掉后,它下面的正文成了一章「无题」(运行时按「第 N 章」命名,面板里可删)。
  assert.deepEqual(chapters.map((chapter) => chapter.title), ["", "读读大师", "独立一章"], "连续重名与书名标题都并掉");
  assert.match(chapters[0].text, /正文甲。/);
  assert.match(chapters[1].text, /序言二。/, "重复标题下的正文并进上一章");
});

test("splitMarkdownChapters keeps a genuinely repeated section title with content", () => {
  const md = ["# 参考文献", "", "甲。", "", "# 参考文献", "", "乙。"].join("\n");
  const chapters = splitMarkdownChapters(md);
  assert.equal(chapters.length, 1, "连续重名会并成一章(由面板的删除按钮处理)");
});

test("splitMarkdownChapters keeps a title-only chapter when the toc asks for it", () => {
  // 《数学在科学和社会中的作用》:「形式主义的数学基础 ① (1931)」后面紧跟「I」,
  // 中间没有正文 → 空章被丢掉 → 目录条目找不到落点(实测跳到「III」)。目录点名的
  // 标题(keepTitle)要保留成章,就是它的标题页。
  const markdown = [
    "# 形式主义的数学基础 $^{①}$ (1931)",
    "# I",
    "第一节的正文。",
    "# 别的标题",
  ].join("\n");
  const plain = splitMarkdownChapters(markdown);
  assert.deepEqual(plain.map((chapter) => chapter.title), ["I"], "默认仍然丢掉空章(末尾那个没正文的标题也一样)");
  const kept = splitMarkdownChapters(markdown, { keepTitle: (title) => title.startsWith("形式主义的数学基础") });
  assert.deepEqual(kept.map((chapter) => chapter.title), ["形式主义的数学基础 ① (1931)", "I"]);
  assert.equal(kept[0].text, "", "标题页没有正文,但要留在章节表里当落点");
  const levels = splitMarkdownChapters("# 第一章 光学简史\n正文一\n## 1.1 开场白\n正文二", {});
  assert.deepEqual(levels.map((chapter) => chapter.level), [1, 2], "标题层级带出来(h1 → 1、h2 → 2)");
});

test("looksLikeHeadingTitle rejects sentence fragments", () => {
  assert.equal(looksLikeHeadingTitle("的努力？"), false, "句尾被截断的碎片");
  assert.equal(looksLikeHeadingTitle("真的吗？"), false, "很短且以句末标点结尾");
  assert.equal(looksLikeHeadingTitle("与此相反，"), false, "以逗号结尾");
  assert.equal(looksLikeHeadingTitle("he efforts of the committee"), false, "纯英文小写开头");
  assert.equal(looksLikeHeadingTitle("我们能在技术条件下劫后余生吗？"), true, "书名式长标点句仍然是标题");
  assert.equal(looksLikeHeadingTitle("§ 1 有关集合论公理化的基本原则"), true);
  assert.equal(looksLikeHeadingTitle("1. 导引公理"), true);
  assert.equal(looksLikeHeadingTitle("iPhone 使用指南"), true, "含中文的英文开头标题保留");
  assert.equal(looksLikeHeadingTitle(""), false);
});

test("a fragment at the top of a page stays in the text instead of becoming a chapter", () => {
  const md = ["# 第一章 绪论", "", "光线的传播遵从", "### 的努力？", "惠更斯原理。", "", "# 第二章 波动", "", "正文。"].join("\n");
  const chapters = splitMarkdownChapters(md);
  assert.deepEqual(chapters.map((chapter) => chapter.title), ["第一章 绪论", "第二章 波动"]);
  assert.match(chapters[0].text, /遵从\s*的努力？/, "碎片留在正文里(接到上一行)");
  assert.ok(!chapters[0].text.includes("###"), "井号去掉,不再当标题");
});

test("splitInlineAnswerMarkers separates an analysis marker glued to the last option", () => {
  const md = "6.如图所示，一盏艺术灯悬挂，则（ ）A. 大于 B. 小于 C. 不变 D. 无法确定【详解】AB.对艺术灯受力分析。\n\n根据矢量三角形可知，故选B。";
  const split = splitInlineAnswerMarkers(md);
  assert.match(split, /D\. 无法确定\n【详解】AB\./);
  assert.doesNotMatch(split, /无法确定【详解】/);
  assert.equal(split.replace(/\n/g, ""), md.replace(/\n/g, ""), "只插换行，不改原文");
  assert.equal(splitInlineAnswerMarkers("```\nprintf(\"【详解】\");\n```\n"), "```\nprintf(\"【详解】\");\n```\n", "代码围栏里的标记不动");
});

test("joinContinuationLines puts an upstream continuation back into the sentence", () => {
  const md = ["什么样的考虑支配和指引着他", "", "的努力？", "", "那么, 就让我们看一看。"].join("\n");
  const joined = joinContinuationLines(md, ["的努力？"]);
  assert.match(joined, /指引着他的努力？/, "半句接回上一句");
  assert.ok(!/^的努力？$/m.test(joined), "独立那行不再留着");
  assert.match(joined, /那么, 就让我们看一看。/);
  assert.equal(joinContinuationLines(md, []), md, "没有标记时原样返回");
  const english = joinContinuationLines(["the crystal surface was", "", "flat and clean"].join("\n"), ["flat and clean"]);
  assert.match(english, /was flat and clean/, "拉丁文字之间补空格");
  const guarded = joinContinuationLines(["![插图](a.jpg)", "", "flat and clean"].join("\n"), ["flat and clean"]);
  assert.match(guarded, /\n\nflat and clean/, "上一行是图片时不往上粘");
  const question = joinContinuationLines(["4）若输入 n 等于 1，输出（）。A. 1 B. 2 C. 3 D. 4", "", "5）若输入 n 等于 2，输出（）。A. 1 B. 2 C. 3 D. 4"].join("\n"), ["5）若输入 n 等于 2，输出（）。A. 1 B. 2 C. 3 D. 4"]);
  assert.match(question, /\n\n5）若输入/, "新题号即使被标 continuation 也另起一行");
  const afterPage = joinContinuationLines(["4）上一题", "", "<!--page:6-->", "", "5）下一题（）"].join("\n"), ["5）下一题（）"]);
  assert.match(afterPage, /<!--page:6-->\n\n5）下一题/, "页标记后的新题不粘到页标记上");
});

test("chapter title cleanup rejoins letter-spaced headings without touching parallel marks", () => {
  assert.equal(cleanChapterTitle("AB ST RA CT"), "ABSTRACT");
  assert.equal(cleanChapterTitle("1 IN TR OD UC TI ON"), "1 INTRODUCTION");
  assert.equal(cleanChapterTitle("AB∥CD∥EF"), "AB∥CD∥EF", "parallel marks are never guessed away either");
});

test("repairOcrMathSymbols restores the circled dot misread by MinerU", () => {
  assert.equal(
    repairOcrMathSymbols("$`` \\textcircled { < } ^ { \\mathfrak { H } } ]$"),
    "$\\odot$",
  );
  assert.equal(
    repairOcrMathSymbols("operations ``\\textcircled<H] as"),
    "operations " + String.fromCodePoint(0x2299) + " as",
  );
});
