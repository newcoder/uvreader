import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildQuizLlmPrompt, extractQuizLlmHtml, postprocessQuizLlmHtml } from "../src/main/quiz-llm-page.js";
import { cleanTemmlErrors } from "../src/shared/quiz-html.js";
import { extractQuizManifest } from "../../../packages/reader/src/quiz-manifest.js";
import { QUIZ_LLM_PROMPT } from "../../../packages/reader/src/quiz-llm-prompt.js";
import { QUIZ_LLM_PLAIN_PROMPT } from "../../../packages/reader/src/quiz-llm-prompt-plain.js";
import { registerQuizLlmRunner } from "../src/main/workshop-quiz-llm.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

test("the bundled prompts stay in sync with the prompt documents", () => {
  assert.equal(QUIZ_LLM_PROMPT, fs.readFileSync(new URL("../../../docs/quiz-llm-prompt.txt", import.meta.url), "utf8"));
  assert.equal(QUIZ_LLM_PLAIN_PROMPT, fs.readFileSync(new URL("../../../docs/quiz-llm-plain-prompt.txt", import.meta.url), "utf8"));
  assert.match(QUIZ_LLM_PROMPT, /零、硬约束/);
  assert.match(QUIZ_LLM_PROMPT, /原文零丢失/);
  assert.match(QUIZ_LLM_PROMPT, /重新答题/);
  assert.match(QUIZ_LLM_PROMPT, /答题卡\/导航栏的上部/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /零、硬约束/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /原文零丢失/);
  assert.match(QUIZ_LLM_PROMPT, /几何图形题不得凭空补图/);
  assert.match(QUIZ_LLM_PROMPT, /需结合原图/);
  assert.match(QUIZ_LLM_PROMPT, /答题卡\/题目导航也必须按这些大类分组显示/);
  assert.match(QUIZ_LLM_PROMPT, /不要用数组下标/);
  assert.match(QUIZ_LLM_PROMPT, /题目导航在窄屏和打开 AI 伴学后必须仍然可见/);
  assert.match(QUIZ_LLM_PROMPT, /questions` 只放真正可作答的题目/);
  assert.match(QUIZ_LLM_PROMPT, /input 的 value 与 data-value 相同/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /答题卡\/题目导航也必须按这些大类分组显示/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /input 的 value 与 data-value 相同/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /不要用数组下标/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /题目导航在窄屏和打开 AI 伴学后必须仍然可见/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /普通答题页/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /"grading": "ai"/);
  assert.match(QUIZ_LLM_PROMPT, /固定页面骨架与确定性约束/);
  assert.match(QUIZ_LLM_PROMPT, /id="navGroups"/);
  assert.match(QUIZ_LLM_PROMPT, /manifest 的所有 HTML 字段/);
  assert.match(QUIZ_LLM_PROMPT, /不要用 HTML 实体 `&#92;` 表示反斜杠/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /固定页面骨架与确定性约束/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /id="navGroups"/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /manifest 的所有 HTML 字段/);
  assert.match(QUIZ_LLM_PLAIN_PROMPT, /不要用 HTML 实体 `&#92;` 表示反斜杠/);
  assert.equal(buildQuizLlmPrompt("题目", { plain: true }), QUIZ_LLM_PLAIN_PROMPT.replace("{{MARKDOWN}}", "题目"));
});

test("the LLM page postprocessor converts formulas, formats code and inlines images", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-"));
  fs.writeFileSync(path.join(dir, "pic.png"), PNG);
  const html = `<!doctype html><html><body><main id="paper">
<p>公式 $x^2$</p>
<pre>int main() {
cin >> ①;
int x;
}</pre>
<div id="gen" data-source="generated">答案：A</div>
<img src="pic.png" alt="图">
<script>document.getElementById('resultSummary').innerHTML = 'ok';</script>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html, { baseDir: dir });
  assert.match(result.html, /<math/);
  assert.match(result.html, /int main\(\) \{\n    cin &gt;&gt; <span class="code-blank">①<\/span>;/);
  assert.match(result.html, /data:image\/png;base64,/);
  assert.match(result.html, /data-source="generated"[^>]*hidden/);
  assert.match(result.html, /data-llm-generated-hidden/);
  assert.match(result.html, /cover\.remove\(\)/);
  assert.match(result.html, /id="resultSummary"/);
  assert.match(result.html, /data-quiz-ui-enhance/);
  assert.match(result.html, /重新答题/);
  assert.match(result.html, /function hide\(\)/);
  assert.match(result.html, /data-qbr-quiz-layout/);
  assert.ok(result.stats.math >= 1);
  assert.equal(result.stats.imagesInlined, 1);
  assert.equal(result.stats.generatedHidden, 1);
  assert.equal(result.stats.blankSymbols, 1);
});

test("a plain page drops answers and analysis from both HTML and manifest", () => {
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "测试试卷",
    questions: [{
      id: "q1",
      number: "1.",
      type: "choice",
      stemHtml: "题目",
      options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }],
      answer: "B",
      analysisHtml: "因为乙正确",
    }],
  })}</script></head><body><main id="paper"><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>题目</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">甲</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">乙</span></button><div class="answer-block" hidden data-answer-for="q1"><div class="answer-line"><strong>正确答案：</strong>B</div><div class="analysis"><strong>答案解析：</strong>因为乙正确</div></div><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值。</p></section></main></body></html>`;
  const result = postprocessQuizLlmHtml(html, { plain: true });
  assert.doesNotMatch(result.html, /因为乙正确/);
  assert.doesNotMatch(result.html, /data-answer=/);
  assert.doesNotMatch(result.html, /"answer":/);
  assert.doesNotMatch(result.html, /analysisHtml/);
  assert.match(result.html, /"grading":"ai"/);
  assert.match(result.html, /data-qbr-grading="ai"/);
  assert.equal(result.stats.manifestGrading, "ai");
  assert.deepEqual(result.stats.manifestWarnings, []);
});

test("a trailing manifest stub cannot override the complete head manifest", () => {
  const full = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "测试试卷",
    questions: [{
      id: "q1",
      number: "1.",
      type: "choice",
      stemHtml: "题目",
      options: [{ key: "A", html: "1" }, { key: "B", html: "2" }],
      answer: "B",
      analysisHtml: "解析",
    }],
  };
  const stub = { schema: "uvreader.quiz-page/v1", paperId: "stub", title: "stub", questions: [{ id: "q1", number: "1.", type: "choice" }] };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(full)}</script></head><body><main id="paper"><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>题目</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button></section><p>这是一段用于验证页面完整性的正文。</p></main></body></html><script type="application/json" id="quiz-manifest">${JSON.stringify(stub)}</script>`;
  const result = postprocessQuizLlmHtml(html);
  assert.equal(result.stats.manifestQuestions, 1);
  assert.deepEqual(result.stats.manifestErrors, []);
  assert.match(result.html, /"stemHtml":"题目"/);
  assert.doesNotMatch(result.html, /"paperId":"stub"/);
});

test("the LLM page postprocessor moves an original analysis left in the question into the solution", () => {
  const html = `<!doctype html><html><body><main id="paper">
<section class="q" id="q6" data-qtype="single">
  <div class="q-head"><span>6. 如图所示，艺术灯悬挂，则（ ）</span></div>
  <div class="options"><label class="opt"><input type="radio">A. 1</label><label class="opt"><input type="radio">B. 2</label></div>
  <p>【详解】AB. 对艺术灯受力分析。</p>
  <p>根据矢量三角形可知，故选 B。</p>
  <div class="solution" data-source="original"><p class="sol-title ans">正确答案</p><p>B</p><p class="sol-title ana">答案解析</p><p>见上文【详解】。</p></div>
</section>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.equal(result.stats.inlineSolutions, 1);
  const question = result.html.slice(result.html.indexOf('class="q"'), result.html.indexOf('class="solution"'));
  const solution = result.html.slice(result.html.indexOf('class="solution"'));
  assert.doesNotMatch(question, /【详解】/, "题干里不能残留解析");
  assert.match(solution, /【详解】对艺术灯|【详解】AB\. 对艺术灯/);
  assert.match(solution, /根据矢量三角形可知/);
  assert.doesNotMatch(solution, /见上文【详解】/, "占位解析已由原文替换");
});

test("a solution already inside its hidden block is left alone", () => {
  const html = `<!doctype html><html><body><main id="paper">
<section class="q" id="q1"><div class="q-head"><span>1. 题目</span></div><div class="solution"><p>【详解】原文解析。</p></div></section>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.equal(result.stats.inlineSolutions, 0);
});

test("the LLM page extractor strips fenced output and surrounding prose", () => {
  assert.match(extractQuizLlmHtml("```html\n<!doctype html><html><body>ok</body></html>\n```"), /^<!doctype html>/);
  assert.match(extractQuizLlmHtml("说明\n<!doctype html><html><body>ok</body></html>"), /<!doctype html>/);
});

test("the LLM page extractor keeps a manifest appended after </html>", () => {
  const page = extractQuizLlmHtml("<!doctype html><html><body>ok</body></html>\n<script id=\"quiz-manifest\">{\"questions\":[]}</script>");
  assert.match(page, /<\/html>/);
  assert.match(page, /id="quiz-manifest"/);
});

test("the LLM page postprocessor restores MathML block layout", () => {
  const html = `<!doctype html><html><head><style>
math[display="block"] { display: block; margin: 12px 0; text-align: center; }
</style></head><body><p><math display="block"><mi>G</mi><mi>e</mi><mo>+</mo><mn>4</mn><mi>F</mi><mi>e</mi><mi>C</mi><msub><mi>l</mi><mn>3</mn></msub></math></p></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  const overrideAt = result.html.indexOf('math[display="block"] { display: block;');
  const guardAt = result.html.indexOf("math, math[display] { display: revert !important;");
  assert.ok(overrideAt >= 0, "the page's own rule is kept");
  assert.ok(guardAt > overrideAt, "the MathML guard comes after the page rule");
});

test("malformed dollar delimiters never leave a red Temml parse error", () => {
  const html = `<!doctype html><html><body><main id="paper">
<p>如图, 在四棱锥 P - ABCD$ 中, $P A \\perp 底面 ABCD</p>
<p>正常公式 $x^2$</p>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.doesNotMatch(result.html, /temml-error/);
  assert.doesNotMatch(result.html, /ParseError/);
  assert.match(result.html, /P - ABCD 中, P A/);
  assert.match(result.html, /<math/);
});

test("formulas containing angle brackets are converted without swallowing surrounding math", () => {
  const html = `<!doctype html><html><body><main id="paper">
<p>在 y $< 0$ 区域，垂直 $x O y$ 平面，坐标为 $( 0, \\frac { 2 5 } { 1 2 } r )$ 的点。</p>
<p><code>$x$</code> <pre>$y$</pre> <script>var s = "$z$";</script></p>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.ok(result.stats.math >= 3);
  const outsideProtected = result.html.replace(/<code>[\s\S]*?<\/code>|<pre>[\s\S]*?<\/pre>|<script[\s\S]*?<\/script>/gi, "");
  assert.doesNotMatch(outsideProtected, /\$< 0\$|\$x O y\$|\$\( 0/);
  assert.match(result.html, /<code>\$x\$<\/code>/);
  assert.match(result.html, /<pre>\$y\$<\/pre>/);
  assert.match(result.html, /var s = "\$z\$"/);
});

test("unrepairable mtext formulas fall back to readable HTML", () => {
  const html = `<!doctype html><html><body><main id="paper">
<p><math display="block"><mtext>\\frac{1}{</mtext></math></p>
<p><math display="inline"><mtext>\\frac{1}{</mtext></math></p>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.equal(result.stats.mathFallback, 2);
  assert.ok(result.stats.mathFailed >= 2);
  assert.match(result.html, /<div class="qbr-math-fallback" style="text-align:center">/);
  assert.match(result.html, /<span class="qbr-math-fallback">/);
  assert.doesNotMatch(result.html, /\\frac/);
});

test("image handling inlines present files and leaves unsupported or missing paths intact", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-images-"));
  fs.writeFileSync(path.join(dir, "pic.png"), PNG);
  fs.writeFileSync(path.join(dir, "notes.txt"), "not an image", "utf8");
  try {
    const html = `<!doctype html><html><body><main id="paper">
<img src="pic.png" alt="ok">
<img src="drop.png" alt="drop">
<img src="missing.png" alt="missing">
<img src="notes.txt" alt="bad">
<img src="%E0%A4%A" alt="uri">
<img src="https://example.com/a.png" alt="remote">
</main></body></html>`;
    const result = postprocessQuizLlmHtml(html, { baseDir: dir, dropImages: ["drop.png"] });
    assert.equal(result.stats.imagesInlined, 1);
    assert.equal(result.stats.imagesDropped, 1);
    assert.equal(result.stats.imagesMissing, 3);
    assert.match(result.html, /data:image\/png;base64,/);
    assert.doesNotMatch(result.html, /drop\.png/);
    assert.match(result.html, /src="missing\.png"/);
    assert.match(result.html, /src="notes\.txt"/);
    assert.match(result.html, /src="%E0%A4%A"/);
    assert.match(result.html, /src="https:\/\/example\.com\/a\.png"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unclosed protected tags and comments do not convert math inside them", () => {
  const openScript = postprocessQuizLlmHtml(`<!doctype html><html><body><p>$x^2$</p><script>var s = "$y$";`);
  assert.match(openScript.html, /<math/);
  assert.match(openScript.html, /var s = "\$y\$"/);

  const comment = postprocessQuizLlmHtml(`<!doctype html><html><body><p>$z^2$</p><!-- unclosed $keep$`);
  assert.match(comment.html, /<math/);
  assert.match(comment.html, /<!-- unclosed \$keep\$/);
});

test("the shared cleanup flattens existing Temml error spans", () => {
  const page = `<p><span class="temml-error" style="color:red">P - ABCD$ 中, $P A

ParseError: Can&#x27;t use function &#x27;$&#x27; in math mode</span> 且 PA ⊥ 底面</p>`;
  const cleaned = cleanTemmlErrors(page);
  assert.doesNotMatch(cleaned, /temml-error/);
  assert.doesNotMatch(cleaned, /ParseError/);
  assert.match(cleaned, /P - ABCD 中, P A/);
  assert.match(cleaned, /且 PA ⊥ 底面/);
});

test("existing Temml error spans are flattened to readable text", () => {
  const html = `<!doctype html><html><body><main id="paper">
<p><span class="temml-error" style="color:#b22222">P - ABCD$ 中, $P A

ParseError: Can&#x27;t use function &#x27;$&#x27; in math mode</span> 且 PA ⊥ 底面</p>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.doesNotMatch(result.html, /temml-error/);
  assert.doesNotMatch(result.html, /ParseError/);
  assert.match(result.html, /P - ABCD 中, P A/);
  assert.match(result.html, /且 PA ⊥ 底面/);
});

test("raw OCR LaTeX inside mtext is repaired into readable MathML", () => {
  const html = `<!doctype html><html><body><main id="paper">
<p>钇 <math display="inline"><mtext>90\\ (^{90}39Y)</mtext></math> 玻璃微球</p>
<p><math display="inline"><mtext>^ { 9 0 } 3 9 \\mathrm { Y }</mtext></math></p>
<p><math display="inline"><mtext>\\begin{aligned} 产 \\end{aligned}</mtext></math></p>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.ok(result.stats.mathRepaired >= 2);
  assert.doesNotMatch(result.html, /\\mathrm/);
  assert.doesNotMatch(result.html, /\\begin\{aligned\}/);
  assert.match(result.html, /<msubsup>|<msub>|<msup>/);
  assert.match(result.html, /产/);
});

test("empty manifest entries are repaired from the rendered question cards", () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "测试试卷",
    questions: [
      { id: "q1", number: "1", type: "choice", stemHtml: "", options: [], answer: "A" },
      { id: "q2", number: "2", type: "choice", stemHtml: "", options: [], answer: "B" },
    ],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body><main id="paper">
    <section class="q-card" data-quiz-id="q1"><div data-quiz-stem>第一题题干</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">甲</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">乙</span></button></section>
    <section class="q-card" data-quiz-id="q2"><div data-quiz-stem>第二题题干</div><button data-quiz-id="q2" data-value="A"><span class="opt-text">丙</span></button><button data-quiz-id="q2" data-value="B"><span class="opt-text">丁</span></button></section>
  </main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.equal(result.stats.manifestErrors.length, 0, JSON.stringify(result.stats.manifestErrors));
  assert.ok(result.stats.manifestRepaired >= 4);
  const repaired = extractQuizManifest(result.html);
  assert.match(repaired.questions[0].stemHtml, /第一题题干/);
  assert.equal(repaired.questions[0].options.length, 2);
  assert.equal(repaired.questions[0].options[0].text, "甲");
  assert.match(repaired.questions[1].stemHtml, /第二题题干/);
});

test("the manifest injection keeps literal dollar sequences and math entities intact", () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p-dollar",
    title: "美元符号测试",
    questions: [{
      id: "q1",
      number: "1.",
      type: "choice",
      section: "选择题",
      score: 6,
      stemHtml: "自由中子 $1 _ { 0 } &#92;mathrm { n } &#92;overline { { &#92;nu } }$ 其中 $$x$$ 和 $& $' $` $1",
      options: [{ key: "A", html: "A. 甲" }, { key: "B", html: "B. 乙" }],
      answer: "A",
      analysisHtml: "<p>解析 $& $$ $1</head></p>",
    }],
  };
  const stem = "自由中子 $1 _ { 0 } &#92;mathrm { n } &#92;overline { { &#92;nu } }$ 其中 $$x$$ 和 $& $' $` $1";
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>美元符号测试</title><style>body{margin:0}</style><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body><main id="paper"><section class="q" data-quiz-id="q1"><div class="q-stem" data-quiz-stem>${stem}</div><div class="options" data-quiz-id="q1"><label class="opt"><input type="radio" name="q1" data-quiz-id="q1" data-value="A" value="A"><span class="opt-text">A. 甲</span></label><label class="opt"><input type="radio" name="q1" data-quiz-id="q1" data-value="B" value="B"><span class="opt-text">B. 乙</span></label></div></section></main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  const match = /<script\b[^>]*\bid\s*=\s*["']quiz-manifest["'][^>]*>([\s\S]*?)<\/script\s*>/i.exec(result.html);
  assert.ok(match, "manifest script must remain a single script tag");
  assert.doesNotMatch(match[1], /data-qbr-quiz-layout|<\/head>/);
  const parsed = JSON.parse(match[1]);
  assert.equal(parsed.questions[0].stemHtml, manifest.questions[0].stemHtml);
  assert.equal(parsed.questions[0].analysisHtml, manifest.questions[0].analysisHtml);
  assert.ok(result.html.indexOf("data-qbr-quiz-layout") > match.index + match[0].length);
  assert.equal(result.stats.manifestErrors.length, 0);
});

test("manifest explanations convert raw TeX to MathML before submit-time rendering", () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p-math",
    title: "物理测试",
    questions: [{
      id: "q1",
      number: "1.",
      type: "choice",
      stemHtml: "题干 $F = ma$",
      options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }],
      answer: "A",
      analysisHtml: "$$U _ {1} = \\frac {1 0 0 \\sqrt {2}}{\\sqrt {2}} V = 1 0 0 V$$<br>【详解】由 $\\frac { U _ { 1 } } { U _ { 3 } } = \\frac { n _ { 1 } } { 1 }$ 得 AC。",
      referenceHtml: "参考 $I _ { m } = \\sqrt { 2 } I _ { 1 }$",
    }],
  };
  const html = `<!doctype html><html><head><meta charset="utf-8"><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body><main id="paper"><section class="q" data-quiz-id="q1"><div class="q-stem" data-quiz-stem>题干 $F = ma$</div><div class="options" data-quiz-id="q1"><label class="opt"><input type="radio" name="q1" data-quiz-id="q1" data-value="A" value="A"><span class="opt-text">甲</span></label><label class="opt"><input type="radio" name="q1" data-quiz-id="q1" data-value="B" value="B"><span class="opt-text">乙</span></label></div></section></main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  const parsed = extractQuizManifest(result.html);
  assert.match(parsed.questions[0].analysisHtml, /<math/);
  assert.doesNotMatch(parsed.questions[0].analysisHtml, /\$/);
  assert.match(parsed.questions[0].analysisHtml, /【详解】/);
  assert.match(parsed.questions[0].referenceHtml, /<math/);
  assert.doesNotMatch(parsed.questions[0].referenceHtml, /\$/);
  assert.ok(result.stats.math >= 4);
  assert.equal(result.stats.manifestErrors.length, 0);
});

test("option inputs get a native value from data-value", () => {
  const html = `<!doctype html><html><body><main id="paper"><input type="radio" name="q1" data-quiz-id="q1" data-value="A"><input type="radio" name="q1" data-quiz-id="q1" data-value="B" value="on"></main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.equal(result.stats.optionValues, 2);
  assert.match(result.html, /data-value="A" value="A"/);
  assert.match(result.html, /data-value="B" value="B"/);
});

test("unrepairable mtext fallback keeps superscripts and subscripts", () => {
  const html = `<!doctype html><html><body><main id="paper">
<p><math display="inline"><mtext>\\frac{1}{x^{2}_{1}</mtext></math></p>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.equal(result.stats.mathFallback, 1);
  assert.match(result.html, /qbr-math-fallback/);
  assert.match(result.html, /<sup>2<\/sup>/);
  assert.match(result.html, /<sub>1<\/sub>/);
  assert.doesNotMatch(result.html, /%%QBRMATHTOKEN/);
});

test("nested protected tags stay untouched and unclosed solution blocks are kept", () => {
  const html = `<!doctype html><html><body><main id="paper">
<p><code>before<code>inner</code>after</code></p>
<p>$x^2$</p>
<section class="q" id="q2"><div class="q-head"><span>1. 题目</span></div><p>【详解】没有闭合的解析。</p><div class="solution"><p>B</p></section>
</main></body></html>`;
  const result = postprocessQuizLlmHtml(html);
  assert.match(result.html, /<math/);
  assert.match(result.html, /before<code>inner<\/code>after/);
  assert.equal(result.stats.inlineSolutions, 0);
  assert.match(result.html, /没有闭合的解析/);
});

function registerQuizRunner({ dir, extractMarkdown = null, aiRuntime = null, log = () => {} } = {}) {
  const runners = new Map();
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      log,
      extractMarkdown: extractMarkdown || (async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") })),
      aiRuntime,
    },
  );
  return runners.get("quiz-llm-export");
}

const COMPLETE_PAGE = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({
  schema: "uvreader.quiz-page/v1",
  paperId: "p1",
  title: "测试试卷",
  questions: [{ id: "q1", number: "1", type: "choice", stemHtml: "题目", options: [{ key: "A", html: "1" }, { key: "B", html: "2" }], answer: "B", analysisHtml: "解析" }],
})}</script></head><body><main id="paper"><h1>测试试卷</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>题目</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button></section><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p></main></body></html>`;

test("the quiz-llm runner rejects missing configuration, runtimes and sources", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-config-"));
  const stream = { stream: async () => ({ ok: true, answer: COMPLETE_PAGE }), abort: () => {} };
  const runner = registerQuizRunner({ dir, aiRuntime: stream });
  try {
    await assert.rejects(() => runner({ payload: {} }), /请先选择文件/);
    await assert.rejects(
      () => runner({ payload: { source: "missing.pdf", config: { id: "p", base: "http://x", model: "m" } } }),
      /找不到文件/,
    );
    fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
    await assert.rejects(() => runner({ payload: { source: "paper.pdf" } }), /AI 答题页需要先配置模型/);
    await assert.rejects(
      () => runner({
        payload: {
          source: "paper.pdf",
          config: { id: "p", base: "http://x", model: "m", needsKey: true, key: "" },
        },
      }),
      /AI 答题页需要先配置模型/,
    );
    const noRuntime = registerQuizRunner({ dir, aiRuntime: null });
    await assert.rejects(
      () => noRuntime({ payload: { source: "paper.pdf", config: { id: "p", base: "http://x", model: "m" } } }),
      /AI 答题页需要先配置模型/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the quiz-llm runner rejects a page that stays incomplete after the automatic retry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-incomplete-"));
  const calls = [];
  const reports = [];
  const logs = [];
  const runner = registerQuizRunner({
    dir,
    log: (...args) => logs.push(args.join(" ")),
    aiRuntime: {
      stream: async (request) => {
        calls.push(request);
        return { ok: true, answer: "<!doctype html><html><body><main>被截断", stopReason: "length" };
      },
      abort: () => {},
    },
  });
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  try {
    await assert.rejects(
      () => runner({
        payload: { source: "paper.pdf", out: "out.html", config: { id: "p", base: "http://x", model: "m" } },
        report: (row) => reports.push(row),
      }),
      /连续 2 次返回的页面不完整/,
    );
    assert.equal(calls.length, 2);
    assert.match(reports.map((row) => row.label).join(" "), /自动重试/);
    assert.ok(logs.some((line) => /incomplete page/.test(line)));
    assert.equal(fs.existsSync(path.join(dir, "out.html")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the quiz-llm runner keeps the first page when manifest regeneration fails, then reports inconsistency", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-manifest-fail-"));
  const malformed = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "测试试卷",
    questions: [{ id: "q1", number: "1", type: "choice", stemHtml: "", options: [], answer: "" }],
  })}</script></head><body><main id="paper"><h1>测试试卷</h1><section class="q-card" data-quiz-id="q1"></section><p>${"这是一段用于验证页面完整性的正文。".repeat(4)}</p></main></body></html>`;
  let calls = 0;
  const logs = [];
  const runner = registerQuizRunner({
    dir,
    log: (...args) => logs.push(args.join(" ")),
    aiRuntime: {
      stream: async () => {
        calls += 1;
        return calls === 1 ? { ok: true, answer: malformed } : { ok: false, message: "provider down" };
      },
      abort: () => {},
    },
  });
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  try {
    await assert.rejects(
      () => runner({ payload: { source: "paper.pdf", out: "out.html", config: { id: "p", base: "http://x", model: "m" } } }),
      /AI 答题页与 quiz-manifest 不一致/,
    );
    assert.equal(calls, 2);
    assert.ok(logs.some((line) => /manifest regeneration failed/.test(line)));
    assert.equal(fs.existsSync(path.join(dir, "out.html")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the quiz-llm runner refuses a page with no manifest and no question cards", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-no-cards-"));
  const emptyPage = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "测试试卷",
    questions: [],
  })}</script></head><body><main id="paper"><h1>测试试卷</h1><p>${"这是一段用于验证页面完整性的正文。".repeat(4)}</p></main></body></html>`;
  let calls = 0;
  const runner = registerQuizRunner({
    dir,
    aiRuntime: {
      stream: async () => {
        calls += 1;
        return { ok: true, answer: emptyPage };
      },
      abort: () => {},
    },
  });
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  try {
    await assert.rejects(
      () => runner({ payload: { source: "paper.pdf", out: "out.html", config: { id: "p", base: "http://x", model: "m" } } }),
      /没有识别出题目/,
    );
    assert.equal(calls, 2, "the missing manifest triggers one regeneration before failing");
    assert.equal(fs.existsSync(path.join(dir, "out.html")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the quiz-llm runner formats durations over a minute", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-timing-"));
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const runner = registerQuizRunner({
    dir,
    extractMarkdown: async () => {
      now = 1000 + 65_000;
      return { ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") };
    },
    aiRuntime: {
      stream: async () => ({ ok: true, answer: COMPLETE_PAGE }),
      abort: () => {},
    },
  });
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  try {
    const result = await runner({
      payload: { source: "paper.pdf", out: "out.html", config: { id: "p", base: "http://x", model: "m" } },
    });
    assert.match(result.detail, /提取 1 分 5 秒 · AI 0 秒/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("aborting the quiz-llm runner cancels the active model request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-abort-"));
  const controller = new AbortController();
  let activeRequestId = "";
  let abortedRequestId = "";
  let resolveStream;
  const runner = registerQuizRunner({
    dir,
    aiRuntime: {
      stream: ({ requestId }) => new Promise((resolve) => {
        activeRequestId = requestId;
        resolveStream = resolve;
        queueMicrotask(() => controller.abort());
      }),
      abort: (requestId) => {
        abortedRequestId = requestId;
        resolveStream({ ok: true, answer: COMPLETE_PAGE });
      },
    },
  });
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  try {
    await assert.rejects(
      () => runner({
        payload: { source: "paper.pdf", out: "out.html", config: { id: "p", base: "http://x", model: "m" } },
        signal: controller.signal,
      }),
      /已取消/,
    );
    assert.match(abortedRequestId, /^quiz-llm-.*-1-1$/);
    assert.equal(abortedRequestId, activeRequestId);
    assert.equal(fs.existsSync(path.join(dir, "out.html")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the quiz-llm runner puts an inline analysis marker on its own prompt line", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-prompt-"));
  const runners = new Map();
  let prompt = "";
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({
        ok: true,
        markdown: "6. 艺术灯悬挂，则（ ）A. 1 B. 2 C. 3 D. 4【详解】AB. 受力分析。",
        path: path.join(dir, "paper.md"),
      }),
      aiRuntime: {
        stream: async ({ messages }) => {
          prompt = messages[0].content;
          return {
            ok: true,
            answer: "<!doctype html><html><head><script type=\"application/json\" id=\"quiz-manifest\">{\"schema\":\"uvreader.quiz-page/v1\",\"paperId\":\"p1\",\"title\":\"测试试卷\",\"questions\":[{\"id\":\"q6\",\"number\":\"6\",\"type\":\"choice\",\"stemHtml\":\"题目\",\"options\":[{\"key\":\"A\",\"html\":\"1\"},{\"key\":\"B\",\"html\":\"2\"}],\"answer\":\"B\",\"analysisHtml\":\"解析\"}]}</script></head><body><main id=\"paper\" data-quiz-id=\"q6\"><h1>测试试卷</h1><p>题目 6 的说明文字，必须完整保留。</p><p>这是一段用于验证页面完整性的正文，包含足够的文字来模拟真实的模型输出。</p><p>再补一段足够长的内容，确保它超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。这段文字只用于测试，不包含任何实际题目或答案。</p></main></body></html>",
          };
        },
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.match(prompt, /D\. 4\n【详解】AB\. 受力分析/);
  assert.doesNotMatch(prompt, /D\. 4【详解】/);
});

test("the quiz-llm runner keeps a page whose objective answer is missing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-missing-answer-"));
  const runners = new Map();
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") }),
      aiRuntime: {
        stream: async () => ({
          ok: true,
          answer: "<!doctype html><html><head><script type=\"application/json\" id=\"quiz-manifest\">{\"schema\":\"uvreader.quiz-page/v1\",\"paperId\":\"p1\",\"title\":\"测试试卷\",\"questions\":[{\"id\":\"q1\",\"number\":\"1\",\"type\":\"choice\",\"stemHtml\":\"题目\",\"options\":[{\"key\":\"A\",\"html\":\"1\"},{\"key\":\"B\",\"html\":\"2\"}],\"answer\":\"\",\"analysisHtml\":\"解析\"}]}</script></head><body><main id=\"paper\" data-quiz-id=\"q1\"><h1>测试试卷</h1><div data-quiz-stem>题目</div><p>这是一段用于验证页面完整性的正文，确保它超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p><button data-quiz-id=\"q1\" data-value=\"A\"><span class=\"opt-text\">1</span></button><button data-quiz-id=\"q1\" data-value=\"B\"><span class=\"opt-text\">2</span></button></main></body></html>",
        }),
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.ok(fs.existsSync(result.output));
  assert.match(result.detail, /1 题未提供答案/);
});

test("the quiz-llm runner writes a page when only the stem content differs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-stem-"));
  const runners = new Map();
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") }),
      aiRuntime: {
        stream: async () => ({
          ok: true,
          answer: "<!doctype html><html><head><script type=\"application/json\" id=\"quiz-manifest\">{\"schema\":\"uvreader.quiz-page/v1\",\"paperId\":\"p1\",\"title\":\"测试试卷\",\"questions\":[{\"id\":\"q1\",\"number\":\"1\",\"type\":\"choice\",\"stemHtml\":\"题目\",\"options\":[{\"key\":\"A\",\"html\":\"1\"},{\"key\":\"B\",\"html\":\"2\"}],\"answer\":\"A\",\"analysisHtml\":\"解析\"}]}</script></head><body><main id=\"paper\"><h1>测试试卷</h1><section class=\"q-card\" data-quiz-id=\"q1\"><div data-quiz-stem>完全不同的题干内容，只会作为内容提示。</div><button data-quiz-id=\"q1\" data-value=\"A\"><span class=\"opt-text\">1</span></button><button data-quiz-id=\"q1\" data-value=\"B\"><span class=\"opt-text\">2</span></button></section><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p></main></body></html>",
        }),
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.ok(fs.existsSync(result.output));
  assert.match(result.detail, /1 题内容提示/);
});

test("the quiz-llm runner regenerates a page whose manifest has no questions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-manifest-"));
  const runners = new Map();
  let calls = 0;
  const shell = (manifest) => `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body><main id="paper"><h1>测试试卷</h1><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p><p>再补一段足够长的内容，确保自动重试后的结果能够写入产物。</p></main></body></html>`;
  const goodPage = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({ schema: "uvreader.quiz-page/v1", paperId: "p1", title: "测试试卷", questions: [{ id: "q1", number: "1", type: "choice", stemHtml: "题目", options: [{ key: "A", html: "1" }, { key: "B", html: "2" }], answer: "B", analysisHtml: "解析" }] })}</script></head><body><main id="paper"><h1>测试试卷</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>题目</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button></section><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p></main></body></html>`;
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") }),
      aiRuntime: {
        stream: async () => {
          calls += 1;
          return {
            ok: true,
            answer: calls === 1
              ? shell({ schema: "uvreader.quiz-page/v1", paperId: "p1", title: "测试试卷", questions: [] })
              : goodPage,
          };
        },
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.equal(calls, 2, "an empty manifest triggers one full regeneration");
  assert.ok(fs.existsSync(result.output));
  assert.match(fs.readFileSync(result.output, "utf8"), /data-quiz-stem/);
});

test("the quiz-llm runner regenerates a page whose manifest entries lack stems or options", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-manifest-structure-"));
  const runners = new Map();
  let calls = 0;
  const malformed = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({
    schema: "uvreader.quiz-page/v1", paperId: "p1", title: "测试试卷",
    questions: [{ id: "q1", number: "1", type: "choice", stemHtml: "", options: [], answer: "" }],
  })}</script></head><body><main id="paper"><h1>测试试卷</h1><section class="q-card" data-quiz-id="q1"></section><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p></main></body></html>`;
  const good = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({
    schema: "uvreader.quiz-page/v1", paperId: "p1", title: "测试试卷",
    questions: [{ id: "q1", number: "1", type: "choice", stemHtml: "题目", options: [{ key: "A", html: "1" }, { key: "B", html: "2" }], answer: "B", analysisHtml: "解析" }],
  })}</script></head><body><main id="paper"><h1>测试试卷</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>题目</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button></section><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p></main></body></html>`;
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") }),
      aiRuntime: {
        stream: async () => {
          calls += 1;
          return { ok: true, answer: calls === 1 ? malformed : good };
        },
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.equal(calls, 2, "structural manifest errors trigger one targeted regeneration");
  assert.ok(fs.existsSync(result.output));
  assert.match(fs.readFileSync(result.output, "utf8"), /data-quiz-stem>题目/);
});

test("the quiz-llm runner keeps a complete page when manifest regeneration fails", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-keep-"));
  const runners = new Map();
  let calls = 0;
  const page = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify({ schema: "uvreader.quiz-page/v1", paperId: "p1", title: "测试试卷", questions: [] })}</script></head><body><main id="paper"><h1>测试试卷</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>题目</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button></section><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p></main></body></html>`;
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") }),
      aiRuntime: {
        stream: async () => {
          calls += 1;
          if (calls > 1) return { ok: false, message: "provider unavailable" };
          return { ok: true, answer: page };
        },
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.equal(calls, 2);
  assert.ok(fs.existsSync(result.output));
  assert.match(result.detail, /缺少评分数据/);
  assert.match(fs.readFileSync(result.output, "utf8"), /data-quiz-id="q1"/);
});

test("the quiz-llm runner writes a self-contained page", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-run-"));
  fs.writeFileSync(path.join(dir, "pic.png"), PNG);
  const runners = new Map();
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({
        ok: true,
        markdown: "题目 $x^2$\n\n![图](pic.png)",
        path: path.join(dir, "paper.md"),
      }),
      aiRuntime: {
        stream: async () => ({
          ok: true,
          answer: "<!doctype html><html><head><script type=\"application/json\" id=\"quiz-manifest\">{\"schema\":\"uvreader.quiz-page/v1\",\"paperId\":\"p1\",\"title\":\"测试试卷\",\"questions\":[{\"id\":\"q1\",\"number\":\"1\",\"type\":\"choice\",\"stemHtml\":\"题目\",\"options\":[{\"key\":\"A\",\"html\":\"1\"},{\"key\":\"B\",\"html\":\"2\"}],\"answer\":\"B\",\"analysisHtml\":\"解析\"}]}</script></head><body><main id=\"paper\" data-quiz-id=\"q1\"><h1>测试试卷</h1><p>题目 $x^2$ 的说明文字，必须完整保留。</p><p>这是一段用于验证页面完整性的正文。</p><p>再补一段足够长的内容，确保它超过应用端的最小完整性阈值，模拟真实模型返回的完整页面。</p><img src=\"pic.png\"></main></body></html>",
        }),
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.ok(fs.existsSync(result.output));
  assert.match(result.detail, /提取 \d+ 秒 · AI \d+ 秒/);
  const html = fs.readFileSync(result.output, "utf8");
  assert.match(html, /<math/);
  assert.match(html, /data:image\/png;base64,/);
});

test("the quiz-llm runner writes a plain page without answers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-plain-"));
  const runners = new Map();
  let prompt = "";
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      extractMarkdown: async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") }),
      aiRuntime: {
        stream: async ({ messages }) => {
          prompt = messages.at(-1).content;
          return {
            ok: true,
            answer: "<!doctype html><html><head><script type=\"application/json\" id=\"quiz-manifest\">{\"schema\":\"uvreader.quiz-page/v1\",\"paperId\":\"p1\",\"title\":\"测试试卷\",\"questions\":[{\"id\":\"q1\",\"number\":\"1\",\"type\":\"choice\",\"stemHtml\":\"题目\",\"options\":[{\"key\":\"A\",\"html\":\"1\"},{\"key\":\"B\",\"html\":\"2\"}],\"answer\":\"B\",\"analysisHtml\":\"解析\"}]}</script></head><body><main id=\"paper\"><h1>测试试卷</h1><section class=\"q-card\" data-quiz-id=\"q1\"><div data-quiz-stem>题目</div><button data-quiz-id=\"q1\" data-value=\"A\"><span class=\"opt-text\">1</span></button><button data-quiz-id=\"q1\" data-value=\"B\"><span class=\"opt-text\">2</span></button><div class=\"solution\">正确答案：B</div></section><p>这是一段用于验证页面完整性的正文，确保整页超过应用端的最小完整性阈值。</p></main></body></html>",
          };
        },
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.普通答题页.html", plain: true, config: { id: "p", base: "http://x", model: "m" } },
    report: () => {},
    signal: new AbortController().signal,
  });
  assert.match(prompt, /普通答题页生成器/);
  assert.match(result.detail, /普通答题页/);
  const html = fs.readFileSync(result.output, "utf8");
  assert.match(html, /"grading":"ai"/);
  assert.doesNotMatch(html, /"answer":/);
  assert.doesNotMatch(html, /正确答案：B/);
});

test("an incomplete AI page is retried once automatically", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-quiz-llm-retry-"));
  const runners = new Map();
  const reports = [];
  const logs = [];
  let calls = 0;
  const complete = "<!doctype html><html><head><script type=\"application/json\" id=\"quiz-manifest\">{\"schema\":\"uvreader.quiz-page/v1\",\"paperId\":\"p1\",\"title\":\"测试试卷\",\"questions\":[{\"id\":\"q1\",\"number\":\"1\",\"type\":\"choice\",\"stemHtml\":\"题目\",\"options\":[{\"key\":\"A\",\"html\":\"1\"},{\"key\":\"B\",\"html\":\"2\"}],\"answer\":\"B\",\"analysisHtml\":\"解析\"}]}</script></head><body><main id=\"paper\" data-quiz-id=\"q1\"><h1>测试试卷</h1><p>这是一段用于验证页面完整性的正文，确保它超过应用端的最小完整性阈值。</p><p>再补一段足够长的内容，模拟真实模型返回的完整页面。</p></main></body></html>";
  registerQuizLlmRunner(
    { register: (kind, runner) => runners.set(kind, runner) },
    {
      vaultRoot: dir,
      log: (...args) => logs.push(args.join(" ")),
      extractMarkdown: async () => ({ ok: true, markdown: "1. 题目", path: path.join(dir, "paper.md") }),
      aiRuntime: {
        stream: async () => {
          calls += 1;
          return calls === 1
            ? { ok: true, answer: "<!doctype html><html><body><main>被截断", stopReason: "length" }
            : { ok: true, answer: complete, stopReason: "stop" };
        },
        abort: () => {},
      },
    },
  );
  fs.writeFileSync(path.join(dir, "paper.pdf"), "x");
  const result = await runners.get("quiz-llm-export")({
    payload: { source: "paper.pdf", out: "paper.AI.html", config: { id: "p", base: "http://x", model: "m" } },
    report: (row) => reports.push(row),
    signal: new AbortController().signal,
  });
  assert.equal(calls, 2, "the runner retries once after an incomplete page");
  assert.ok(fs.existsSync(result.output));
  assert.match(reports.map((row) => row.label).join(" "), /自动重试/);
  assert.ok(logs.some((line) => /incomplete page/.test(line)));
});
