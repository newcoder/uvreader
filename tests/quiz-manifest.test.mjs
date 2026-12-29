import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import {
  extractQuizManifest,
  plainQuizManifest,
  quizIdCounts,
  quizLayoutStyle,
  quizManifestGuardScript,
  quizManifestScript,
  quizQuestionParts,
  quizStemTexts,
  repairQuizManifestFromHtml,
  validateQuizManifest,
  validateQuizManifestContent,
} from "../packages/reader/src/quiz-manifest.js";

const manifest = {
  schema: "uvreader.quiz-page/v1",
  paperId: "paper-1",
  title: "Demo",
  questions: [{
    id: "q1",
    number: "1",
    type: "choice",
    stemHtml: "<p>1+1=?</p>",
    options: [{ key: "A", html: "1" }, { key: "B", html: "2" }],
    answer: "B",
    analysisHtml: "<p>1+1=2</p>",
  }],
};

test("quiz manifests round-trip through an HTML script and validate against data ids", () => {
  const html = `<html><head>${quizManifestScript(manifest)}</head><body>
    <section class="q-card" data-quiz-id="q1">
      <button data-quiz-id="q1" data-value="A">A</button>
      <button data-quiz-id="q1" data-value="B">B</button>
    </section></body></html>`;
  const parsed = extractQuizManifest(html);
  assert.deepEqual(parsed, manifest);
  assert.equal(validateQuizManifest(parsed, { html, checkHtml: true }).ok, true);
});

test("quiz manifest validation rejects duplicate ids, missing answers and missing HTML cards", () => {
  const bad = {
    ...manifest,
    questions: [
      manifest.questions[0],
      { ...manifest.questions[0], answer: "" },
    ],
  };
  const result = validateQuizManifest(bad, { html: "<main></main>", checkHtml: true });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("duplicate question id")));
  assert.ok(result.errors.some((error) => error.includes("needs an answer")));
  assert.ok(result.errors.some((error) => error.includes("missing from HTML")));
});

test("AI-generated pages can keep an objective question without an answer as ungraded", () => {
  const noAnswer = {
    ...manifest,
    questions: [{ ...manifest.questions[0], answer: "" }],
  };
  const result = validateQuizManifest(noAnswer, { allowMissingAnswers: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some((warning) => warning.includes("needs an answer")));
});

test("the browser guard accepts matching content and rejects a stem mismatch", () => {
  const page = (manifestText, stem = "1+1=?") => `<html><head>${quizManifestScript(manifestText)}</head><body>
    <section class="q-card" data-quiz-id="q1">
      <div data-quiz-stem>${stem}</div>
      <button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button>
      <button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button>
    </section>
    <button id="submit">交卷</button>
    ${quizManifestGuardScript()}
  </body></html>`;
  const good = new JSDOM(page(manifest), { runScripts: "dangerously" });
  assert.equal(good.window.__QBR_QUIZ_MANIFEST_CHECK__.ok, true);
  assert.equal(good.window.document.querySelector("[data-quiz-manifest-error]"), null);
  good.window.close();

  const bad = new JSDOM(page(manifest, "完全不同的题干"), { runScripts: "dangerously" });
  assert.equal(bad.window.__QBR_QUIZ_MANIFEST_CHECK__.ok, false);
  assert.ok(bad.window.document.querySelector("[data-quiz-manifest-error]"));
  assert.equal(bad.window.document.getElementById("submit").disabled, false, "content warnings do not block the quiz");
  bad.window.close();
});

test("the browser guard treats a plain fraction manifest as equal to rendered MathML", () => {
  const fractionManifest = {
    ...manifest,
    questions: [{
      ...manifest.questions[0],
      options: [
        { key: "A", html: "1/2" },
        { key: "B", html: "1/4" },
      ],
    }],
  };
  const page = `<html><head>${quizManifestScript(fractionManifest)}</head><body>
    <section class="q-card" data-quiz-id="q1">
      <div data-quiz-stem>1+1=?</div>
      <button data-quiz-id="q1" data-value="A"><span class="opt-text"><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></span></button>
      <button data-quiz-id="q1" data-value="B"><span class="opt-text"><math><mfrac><mn>1</mn><mn>4</mn></mfrac></math></span></button>
    </section>
    ${quizManifestGuardScript()}
  </body></html>`;
  const dom = new JSDOM(page, { runScripts: "dangerously" });
  assert.equal(dom.window.__QBR_QUIZ_MANIFEST_CHECK__.ok, true);
  assert.equal(dom.window.document.querySelector("[data-quiz-manifest-error]"), null);
  dom.window.close();
});

test("the browser guard treats LaTeX manifests and rendered MathML as the same stem", () => {
  const latexManifest = {
    ...manifest,
    questions: [
      {
        id: "q5",
        number: "5",
        type: "choice",
        stemHtml: "已知 {a&lt;sub&gt;n&lt;/sub&gt;} 是公差不为零的等差数列, $a_1=-2$，若 $a_3,a_4,a_6$ 成等比数列,则 $a_{10}=$ ( )",
        options: [{ key: "A", html: "-20" }, { key: "B", html: "-18" }],
        answer: "A",
      },
      {
        id: "q8",
        number: "8",
        type: "choice",
        stemHtml: "设函数 $f\\left(x\\right)=\\sin\\omega x+\\cos\\omega x$ (ω &gt; 0), 若 $f\\left(x+\\pi\\right)=f\\left(x\\right)$ 恒成立, 且f (x) 在 $\\left[0,\\frac{\\pi}{4}\\right]$ 上存在零点, 则ω 的最小值为 ( )",
        options: [{ key: "A", html: "8" }, { key: "B", html: "6" }],
        answer: "A",
      },
      {
        id: "q13",
        number: "13",
        type: "blank",
        stemHtml: "已知 α, β ∈ [0, 2π], 且 $\\sin(\\alpha+\\beta)=\\sin(\\alpha-\\beta),\\cos(\\alpha+\\beta)\\neq\\cos(\\alpha-\\beta)$，写出满足条件的一组 $\\alpha,\\beta$ 的值：α =，β =",
        answer: "α=0, β=π",
      },
    ],
  };
  const page = `<html><head>${quizManifestScript(latexManifest)}</head><body>
    <section class="q-card" data-quiz-id="q5">
      <div data-quiz-stem>已知 {a<sub>n</sub>} 是公差不为零的等差数列, <math><msub><mi>a</mi><mn>1</mn></msub><mo>=</mo><mo>−</mo><mn>2</mn></math>，若 <math><msub><mi>a</mi><mn>3</mn></msub><mo>,</mo><msub><mi>a</mi><mn>4</mn></msub><mo>,</mo><msub><mi>a</mi><mn>6</mn></msub></math> 成等比数列,则 <math><msub><mi>a</mi><mn>10</mn></msub><mo>=</mo></math> ( )</div>
      <button data-quiz-id="q5" data-value="A"><span class="opt-text">-20</span></button>
      <button data-quiz-id="q5" data-value="B"><span class="opt-text">-18</span></button>
    </section>
    <section class="q-card" data-quiz-id="q8">
      <div data-quiz-stem>设函数 <math><mi>f</mi><mo>(</mo><mi>x</mi><mo>)</mo><mo>=</mo><mi>sin</mi><mi>ω</mi><mi>x</mi><mo>+</mo><mi>cos</mi><mi>ω</mi><mi>x</mi></math> (ω &gt; 0), 若 <math><mi>f</mi><mo>(</mo><mi>x</mi><mo>+</mo><mi>π</mi><mo>)</mo><mo>=</mo><mi>f</mi><mo>(</mo><mi>x</mi><mo>)</mo></math> 恒成立, 且f (x) 在 <math><mo>[</mo><mn>0</mn><mo>,</mo><mfrac><mi>π</mi><mn>4</mn></mfrac><mo>]</mo></math> 上存在零点, 则ω 的最小值为 ( )</div>
      <button data-quiz-id="q8" data-value="A"><span class="opt-text">8</span></button>
      <button data-quiz-id="q8" data-value="B"><span class="opt-text">6</span></button>
    </section>
    <section class="q-card" data-quiz-id="q13">
      <div data-quiz-stem>已知 α, β ∈ [0, 2π], 且 <math><mi>sin</mi><mo>(</mo><mi>α</mi><mo>+</mo><mi>β</mi><mo>)</mo><mo>=</mo><mi>sin</mi><mo>(</mo><mi>α</mi><mo>−</mo><mi>β</mi><mo>)</mo><mo>,</mo><mi>cos</mi><mo>(</mo><mi>α</mi><mo>+</mo><mi>β</mi><mo>)</mo><mo>≠</mo><mi>cos</mi><mo>(</mo><mi>α</mi><mo>−</mo><mi>β</mi><mo>)</mo></math>，写出满足条件的一组 <math><mi>α</mi><mo>,</mo><mi>β</mi></math> 的值：α =，β =</div>
    </section>
    ${quizManifestGuardScript()}
  </body></html>`;
  const dom = new JSDOM(page, { runScripts: "dangerously" });
  assert.equal(dom.window.__QBR_QUIZ_MANIFEST_CHECK__.ok, true);
  assert.deepEqual(Array.from(dom.window.__QBR_QUIZ_MANIFEST_CHECK__.errors), []);
  assert.equal(dom.window.document.querySelector("[data-quiz-manifest-error]"), null);
  const previous = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    assert.deepEqual(validateQuizManifestContent(latexManifest, dom.window.document), { ok: true, errors: [] });
  } finally {
    globalThis.document = previous;
    dom.window.close();
  }
});

test("manifest content validation compares LaTeX stems without a DOM", () => {
  const latexManifest = {
    ...manifest,
    questions: [{
      id: "q1",
      number: "1",
      type: "choice",
      stemHtml: "已知 {a&lt;sub&gt;n&lt;/sub&gt;} 且 $f\\left(x\\right)=\\sin\\omega x$ ( )",
      options: [{ key: "A", html: "1" }, { key: "B", html: "2" }],
      answer: "A",
    }],
  };
  const page = `<html><head>${quizManifestScript(latexManifest)}</head><body>
    <section class="q-card" data-quiz-id="q1">
      <div data-quiz-stem>已知 {a<sub>n</sub>} 且 <math><mi>f</mi><mo>(</mo><mi>x</mi><mo>)</mo><mo>=</mo><mi>sin</mi><mi>ω</mi><mi>x</mi></math> ( )</div>
      <button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button>
      <button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button>
    </section></body></html>`;
  assert.equal(validateQuizManifest(latexManifest, { html: page, checkHtml: true, checkContent: true }).ok, true);
  const badPage = page.replace("已知 {a<sub>n</sub>}", "完全不同的题干");
  const bad = validateQuizManifest(latexManifest, { html: badPage, checkHtml: true, checkContent: true });
  assert.equal(bad.ok, true, "structural validation still passes");
  assert.ok(bad.contentErrors.some((error) => error.includes("question q1 stem text differs from HTML")));
});

test("plain manifests keep questions but drop every answer field", () => {
  const page = plainQuizManifest({
    ...manifest,
    questions: [{
      ...manifest.questions[0],
      answer: "B",
      analysisHtml: "解析",
      referenceHtml: "参考",
    }],
  });
  assert.equal(page.grading, "ai");
  assert.equal("answer" in page.questions[0], false);
  assert.equal("analysisHtml" in page.questions[0], false);
  assert.equal("referenceHtml" in page.questions[0], false);
  const validation = validateQuizManifest(page, { allowMissingAnswers: true, requireAnswers: false });
  assert.equal(validation.ok, true);
  assert.deepEqual(validation.warnings, []);
});

test("manifest extraction prefers a complete head copy over a trailing stub", () => {
  const stub = {
    ...manifest,
    questions: [
      { id: "q1", number: "1", type: "choice" },
      { id: "q2", number: "2", type: "choice" },
    ],
  };
  const page = `<html><head>${quizManifestScript(manifest)}</head><body></body></html>${quizManifestScript(stub)}`;
  const parsed = extractQuizManifest(page);
  assert.equal(parsed.questions.length, 1);
  assert.equal(parsed.questions[0].stemHtml, manifest.questions[0].stemHtml);
  assert.equal(parsed.questions[0].options.length, 2);
});

test("manifest extraction prefers a later filled copy and accepts object question maps", () => {
  const filled = {
    ...manifest,
    questions: [
      manifest.questions[0],
      { ...manifest.questions[0], id: "q2", number: "2" },
    ],
  };
  const empty = { ...manifest, questions: [] };
  const page = `<html><head>${quizManifestScript(empty)}${quizManifestScript(filled)}</head><body></body></html>`;
  assert.equal(extractQuizManifest(page)?.questions?.length, 2);
  const mapped = { ...manifest, questions: { q1: manifest.questions[0] } };
  const mappedPage = `<html><head>${quizManifestScript(mapped)}</head></html>`;
  assert.equal(extractQuizManifest(mappedPage)?.questions?.length, 1);
});

test("manifest script content cannot break out of its script tag", () => {
  const script = quizManifestScript({
    ...manifest,
    questions: [{ ...manifest.questions[0], stemHtml: "</script><p>still data</p>" }],
  });
  assert.doesNotMatch(script, /<\/script><p>/);
  assert.match(script, /\\u003c\/script>/);
});

test("the quiz layout style restores MathML display after page-level overrides", () => {
  const css = quizLayoutStyle();
  // Some generated pages set math[display="block"] { display:block }, which
  // makes every MathML token its own block (one character per line).
  assert.match(css, /math, math\[display\]\s*\{\s*display:\s*revert\s*!important/);
});

test("validateQuizManifest rejects malformed manifests and reports every structural problem", () => {
  assert.deepEqual(validateQuizManifest(null), {
    ok: false,
    errors: ["manifest must be an object"],
    warnings: [],
    contentErrors: [],
  });
  assert.equal(validateQuizManifest([]).ok, false);
  assert.equal(validateQuizManifest("nope").ok, false);

  const wrongSchema = validateQuizManifest({ ...manifest, schema: "other" });
  assert.equal(wrongSchema.ok, false);
  assert.ok(wrongSchema.errors.some((error) => error.includes("schema must be uvreader.quiz-page/v1")));

  for (const questions of [[], null, "none"]) {
    const empty = validateQuizManifest({ ...manifest, questions });
    assert.equal(empty.ok, false);
    assert.deepEqual(empty.errors, ["questions must be a non-empty array"]);
  }

  const broken = validateQuizManifest({
    ...manifest,
    questions: [
      null,
      { id: "", type: "essay", stemHtml: "" },
      { id: "q-choice", type: "choice", stemHtml: "题干", options: [{ key: "A", html: "甲" }], answer: "" },
    ],
  });
  assert.equal(broken.ok, false);
  assert.ok(broken.errors.includes("question 1 must be an object"));
  assert.ok(broken.errors.includes("question 2 has no id"));
  assert.ok(broken.errors.includes("question 2 has invalid type: essay"));
  assert.ok(broken.errors.includes("question 2 has no stem"));
  assert.ok(broken.errors.includes("question q-choice needs at least two options"));
  assert.ok(broken.errors.includes("question q-choice needs an answer"));

  const missingAnswerWarn = validateQuizManifest(
    { ...manifest, questions: [{ ...manifest.questions[0], answer: "" }] },
    { allowMissingAnswers: true, requireAnswers: true },
  );
  assert.equal(missingAnswerWarn.ok, true);
  assert.ok(missingAnswerWarn.warnings.some((warning) => warning.includes("needs an answer")));

  const noWarn = validateQuizManifest(
    { ...manifest, questions: [{ ...manifest.questions[0], answer: "" }] },
    { allowMissingAnswers: true, requireAnswers: false },
  );
  assert.equal(noWarn.ok, true);
  assert.deepEqual(noWarn.warnings, []);

  const unknownHtmlId = validateQuizManifest(manifest, {
    html: `<section data-quiz-id="q1"></section><section data-quiz-id="q9"></section>`,
    checkHtml: true,
  });
  assert.equal(unknownHtmlId.ok, false);
  assert.ok(unknownHtmlId.errors.includes("HTML contains an unknown question id: q9"));
});

test("quizIdCounts ignores the manifest script and counts quoted data ids", () => {
  const html = `<script id="quiz-manifest">data-quiz-id="q9"</script>
    <div data-quiz-id="q1"></div>
    <div data-quiz-id='q2'></div>
    <div data-quiz-id="q1"></div>
    <div data-quiz-id=""></div>`;
  const counts = quizIdCounts(html);
  assert.equal(counts.get("q1"), 2);
  assert.equal(counts.get("q2"), 1);
  assert.equal(counts.has("q9"), false);
  assert.equal(counts.has(""), false);
});

test("extractQuizManifest skips broken and non-object manifest scripts", () => {
  const broken = `<script id="quiz-manifest">{oops</script>
    <script id="other">{"questions":[]}</script>
    <script id="quiz-manifest">[1,2]</script>
    <script id="quiz-manifest">"text"</script>`;
  assert.equal(extractQuizManifest(broken), null);
  const recovered = `${broken}
    <script id="quiz-manifest">{"questions":[{"id":"q1","type":"short","stemHtml":"题干","answer":"甲"}]}</script>`;
  assert.equal(extractQuizManifest(recovered)?.questions?.[0]?.id, "q1");
  assert.equal(extractQuizManifest(""), null);
});

test("plainQuizManifest leaves non-objects alone and keeps malformed question entries", () => {
  assert.equal(plainQuizManifest(null), null);
  const list = [1, 2];
  assert.equal(plainQuizManifest(list), list);
  const page = plainQuizManifest({
    schema: manifest.schema,
    questions: [null, "raw", { id: "q1", answer: "A", analysisHtml: "x", referenceHtml: "y" }],
  });
  assert.equal(page.grading, "ai");
  assert.equal(page.questions[0], null);
  assert.equal(page.questions[1], "raw");
  assert.equal("answer" in page.questions[2], false);
  assert.equal("analysisHtml" in page.questions[2], false);
  assert.equal("referenceHtml" in page.questions[2], false);
});

test("quizManifestScript escapes script-breaking and line-separator characters", () => {
  const script = quizManifestScript({ ...manifest, title: "a\u2028b\u2029c</script>" });
  assert.match(script, /\\u2028/);
  assert.match(script, /\\u2029/);
  assert.match(script, /\\u003c\/script>/);
  assert.equal(script.includes("\u2028"), false);
  assert.equal(script.includes("\u2029"), false);
});

test("quizStemTexts strips excluded blocks, skips comments and raw-text tags, and reads nested stems", () => {
  const html = `<!doctype html><?xml version="1.0"?><3>
    <div class="q-card" data-quiz-id="q1">
      <!-- <div data-quiz-stem data-quiz-id="ignored">ignored</div> -->
      <script>document.write('<div data-quiz-stem data-quiz-id="ignored2">ignored2</div>');</script>
      <style>.x { color: red; }</style>
      <textarea><div data-quiz-stem data-quiz-id="ignored3">ignored3</div></textarea>
      <div data-quiz-stem>甲<span>子<span>孙</span></span> &#x4e59; &#20004; <span class="options">选<span>项</span></span><span class="solution">解答</span><span class="analysis">解析</span><span class="answer">答案</span><span data-source="generated">生成</span></div>
    </div>
    <section class="q-stem" data-quiz-id="q2">乙 <img src="x.png"> <br/> 丙</section>
    <div data-quiz-stem>没有归属</div>
    <div data-quiz-id="q5"><div data-quiz-stem>前<span class="options">未闭合</div></div>
    <div data-quiz-id="q4"><div data-quiz-stem>未闭合`;
  const stems = quizStemTexts(html);
  assert.equal(stems.get("q1"), "甲子孙 乙 两 ");
  assert.equal(stems.get("q2"), "乙   丙");
  assert.equal(stems.has("ignored"), false);
  assert.equal(stems.has("ignored2"), false);
  assert.equal(stems.has("ignored3"), false);
  assert.equal(stems.get("q4"), undefined);
  assert.equal(stems.get("q5"), "前未闭合");
  assert.equal(quizStemTexts(`<div data-quiz-id="q1"><!-- unclosed`).size, 0);
  assert.equal(quizStemTexts(`<div data-quiz-id="q1"><div data-quiz-stem>ok</div></div><script>var x = 1;`).get("q1"), "ok");
  assert.equal(quizStemTexts(`<div data-quiz-id="q1"><div data-quiz-stem>ok</div></div><script>x</script`).get("q1"), "ok");
  assert.equal(quizStemTexts(`<div data-quiz-id="q1"><div data-quiz-stem>前<span class="options">尾</div></div>`).get("q1"), "前尾");
});

test("quizQuestionParts extracts stems, typed/answered cards, options and defaults", () => {
  const html = `<!doctype html><main>
    <!-- <section data-quiz-id="ignored">...</section> -->
    <script>var x = '<section data-quiz-id="ignored2"></section>';</script>
    <style>.q-stem { color: red; }</style>
    <title>答题页</title>
    <3>
    <button data-value="Z">卡片外</button>
    <section class="q-card" data-quiz-id="q1">
      <div data-quiz-stem>题干<span class="analysis">解析</span></div>
      <button data-value="A"><span class="opt-text">甲</span></button>
      <button data-value="A">重复</button>
      <button data-value="B">乙</button>
      <button data-value="D"></button>
      <button data-quiz-id="q1" data-value="C"><span class="opt-text"></span></button>
    </section>
    <section data-quiz-id="q2" data-type="true_false" data-answer="对">
      <div class="q-stem">判断</div>
    </section>
    <section data-quiz-id="q3" data-type="essay" data-answer="">
      <div data-quiz-stem>填空</div>
    </section>
    <section data-quiz-id="q4" data-type="choice">
      <div data-quiz-stem>再填</div>
      <button data-quiz-id="q4" data-value="A"><span class="opt-text"><b>甲</b></span></button>
      <button data-quiz-id="q4" data-value="B">乙</button>
    </section>
    <section data-quiz-id="q5">
      <div data-quiz-stem>先出现的题干</div>
      <div data-quiz-stem>后出现的题干</div>
    </section>
  </main>`;
  const parts = quizQuestionParts(html);
  assert.equal(parts.size, 5);
  assert.equal(parts.has("ignored"), false);
  assert.equal(parts.has("ignored2"), false);

  const q1 = parts.get("q1");
  assert.equal(q1.stemHtml, "题干");
  assert.equal(q1.stemText, "题干");
  assert.equal(q1.type, "choice");
  assert.deepEqual(q1.options, [
    { key: "A", html: "甲", text: "甲" },
    { key: "B", html: "乙", text: "乙" },
  ]);

  const q2 = parts.get("q2");
  assert.equal(q2.type, "true_false");
  assert.equal(q2.answer, "对");
  assert.equal(q2.stemHtml, "判断");

  const q3 = parts.get("q3");
  assert.equal(q3.type, "short");
  assert.equal(q3.answer, "");

  const q4 = parts.get("q4");
  assert.equal(q4.options[0].html, "<b>甲</b>");
  assert.equal(q4.options[0].text, "甲");

  const q5 = parts.get("q5");
  assert.equal(q5.stemHtml, "先出现的题干");
  assert.equal(q5.type, "short");
});

test("repairQuizManifestFromHtml fills stems, options, types and answers only when missing", () => {
  const html = `<main>
    <section data-quiz-id="q1" data-answer="B">
      <div data-quiz-stem>题干一</div>
      <button data-value="A">甲</button>
      <button data-value="B">乙</button>
    </section>
    <section data-quiz-id="q2">
      <div data-quiz-stem>题干二</div>
    </section>
    <section data-quiz-id="q3" data-type="multi" data-answer="AB">
      <div data-quiz-stem>题干三</div>
      <button data-value="A">甲</button>
      <button data-value="B">乙</button>
    </section>
    <section data-quiz-id="q4">
      <div data-quiz-stem>题干四</div>
      <button data-value="A">甲</button>
      <button data-value="B">乙</button>
    </section>
  </main>`;
  const target = {
    questions: [
      { id: "q1", type: "choice", stemHtml: "", options: [], answer: "" },
      { id: "q2", type: "essay", stemHtml: "已有题干", answer: "已有答案" },
      { id: "q3", type: "multi", stemHtml: "已有三", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "" },
      { id: "q4", type: "choice", stemText: "已有四", options: [], answer: "A" },
      { id: "missing", type: "choice" },
    ],
  };
  const result = repairQuizManifestFromHtml(target, html);
  assert.deepEqual(result, { repaired: 6, questions: 4 });
  assert.equal(target.questions[0].stemHtml, "题干一");
  assert.equal(target.questions[0].options.length, 2);
  assert.equal(target.questions[0].answer, "B");
  assert.equal(target.questions[1].stemHtml, "已有题干");
  assert.equal(target.questions[1].type, "short");
  assert.equal(target.questions[1].answer, "已有答案");
  assert.equal(target.questions[2].answer, "AB");
  assert.equal(target.questions[2].options.length, 2);
  assert.equal(target.questions[3].stemText, "已有四");
  assert.equal(target.questions[3].options.length, 2);
  assert.equal(target.questions[4].stemHtml, undefined);

  assert.deepEqual(repairQuizManifestFromHtml({ questions: null }, html), { repaired: 0, questions: 4 });
  const complete = {
    questions: [
      { id: "q1", type: "choice", stemHtml: "题干一", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "B" },
    ],
  };
  assert.deepEqual(repairQuizManifestFromHtml(complete, html), { repaired: 0, questions: 4 });
});

test("validateQuizManifestContent reports DOM differences and accepts loose LaTeX option matches", () => {
  assert.deepEqual(validateQuizManifestContent({ questions: [{ id: "q1" }] }, null), {
    ok: false,
    errors: ["a parsed document is required"],
  });
  assert.deepEqual(validateQuizManifestContent({ questions: [] }, { querySelectorAll: () => [] }), {
    ok: false,
    errors: ["manifest has no questions"],
  });

  const dom = new JSDOM(`<!doctype html><html><body>
    <section class="q-card" data-quiz-id="q2"><div data-quiz-stem>完全不同的题干</div></section>
    <section class="q-card" data-quiz-id="q3"><div data-quiz-stem>题三</div><button data-quiz-id="q3" data-value="A"><span class="opt-text">甲</span></button></section>
    <section class="q-card" data-quiz-id="q4"><div data-quiz-stem>题四</div><button data-quiz-id="q4" data-value="A"><span class="opt-text">乙</span></button><button data-quiz-id="q4" data-value="B"><span class="opt-text">乙</span></button></section>
    <section class="q-card" data-quiz-id="q5" data-answer="A"><div data-quiz-stem>题五</div></section>
    <section class="q-card" data-quiz-id="q6"><div data-quiz-stem>题六</div><button data-quiz-id="q6" data-value="A"><span class="opt-text"><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></span></button></section>
    <section class="q-card" data-quiz-id="q7"><div data-quiz-stem>题七<span class="answer">隐藏答案</span></div></section>
    <section class="q-card" data-quiz-id="q8"></section>
  </body></html>`);
  const contentManifest = {
    schema: manifest.schema,
    questions: [
      { id: "q1", type: "choice", stemHtml: "题一", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "B" },
      { id: "q2", type: "choice", stemHtml: "题二", options: [], answer: "A" },
      { id: "q3", type: "choice", stemHtml: "题三", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "A" },
      { id: "q4", type: "choice", stemHtml: "题四", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "A" },
      { id: "q5", type: "true_false", stemHtml: "题五", answer: "B" },
      { id: "q6", type: "choice", stemHtml: "题六", options: [{ key: "A", html: "$\\frac{1}{2}$" }], answer: "A" },
      { id: "q7", type: "short", stemHtml: "题七" },
      { id: "q8", type: "short", stemHtml: "题八" },
    ],
  };
  try {
    const result = validateQuizManifestContent(contentManifest, dom.window.document);
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors, [
      "question q1 has no HTML card",
      "question q2 stem text differs from HTML",
      "question q3 option B is missing from HTML",
      "question q4 option A text differs from HTML",
      "question q5 answer differs from HTML",
    ]);
  } finally {
    dom.window.close();
  }
});

test("the browser guard reports missing cards, mismatched options and mismatched answers", () => {
  const badManifest = {
    ...manifest,
    questions: [
      manifest.questions[0],
      { ...manifest.questions[0], id: "q2", number: "2" },
    ],
  };
  const page = `<html><head>${quizManifestScript(badManifest)}</head><body>
    <section class="q-card" data-quiz-id="q1" data-answer="A">
      <div data-quiz-stem>1+1=?</div>
      <button data-quiz-id="q1" data-value="A"><span class="opt-text">错</span></button>
    </section>
    ${quizManifestGuardScript()}
  </body></html>`;
  const dom = new JSDOM(page, { runScripts: "dangerously" });
  const check = dom.window.__QBR_QUIZ_MANIFEST_CHECK__;
  assert.equal(check.ok, false);
  assert.deepEqual(Array.from(check.errors), [
    "题目 q1 选项 A 不一致",
    "题目 q1 选项 B 缺失",
    "题目 q1 答案不一致",
    "题目 q2 缺少 HTML 卡片",
  ]);
  assert.ok(dom.window.document.querySelector("[data-quiz-manifest-error]"));
  dom.window.close();

  const unreadable = new JSDOM(`<html><head><script type="application/json" id="quiz-manifest">{oops</script></head><body>${quizManifestGuardScript()}</body></html>`, { runScripts: "dangerously" });
  const box = unreadable.window.document.querySelector("[data-quiz-manifest-error]");
  assert.ok(box);
  assert.match(box.textContent, /无法读取/);
  unreadable.window.close();
});
