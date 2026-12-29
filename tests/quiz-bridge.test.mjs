import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { JSDOM } from "jsdom";

const source = fs.readFileSync(new URL("../apps/desktop/src/renderer/quiz-view.js", import.meta.url), "utf8");

function bridgeScript() {
  const repairStart = source.indexOf("const LEGACY_MATH_REPAIR");
  const start = repairStart >= 0 ? repairStart : source.indexOf("function bridgeScript()");
  const end = source.indexOf("export function withHostBridge");
  const factory = source.slice(start, end);
  return vm.runInNewContext(`${factory}\nbridgeScript()`, {});
}

test("the quiz host bridge reads AI-page option controls and submits their answers", async () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "Demo",
    questions: [{
      id: "q1",
      number: "1",
      type: "choice",
      stemHtml: "题目",
      options: [{ key: "A", html: "1" }, { key: "B", html: "2" }],
      answer: "A",
    }],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body>
    <main id="paper"><section class="question" data-quiz-id="q1">
      <div data-quiz-stem>题目</div>
      <label class="option" data-quiz-id="q1" data-value="A"><input type="radio" name="q1" value="A"><span class="opt-text">1</span></label>
      <label class="option" data-quiz-id="q1" data-value="B"><input type="radio" name="q1" value="B"><span class="opt-text">2</span></label>
    </section></main>
    <button id="submit">交卷</button>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const messages = [];
  window.parent.postMessage = (data) => messages.push(data);
  window.eval(bridgeScript().replace(/^<script[^>]*>/, "").replace(/<\/script>\s*$/, ""));

  const option = window.document.querySelector('.option[data-value="A"]');
  option.querySelector("input").checked = true;
  option.click();
  window.document.getElementById("submit").click();
  await new Promise((resolve) => setTimeout(resolve, 220));

  assert.ok(messages.some((message) => message.type === "answer" && message.id === "q1" && message.value === "A"));
  const submitted = messages.find((message) => message.type === "submit");
  assert.ok(submitted);
  assert.equal(submitted.answers.q1, "A");
  window.close();
});

test("the quiz host bridge prefers the first fully visible question over a partial previous one", async () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "Demo",
    questions: [
      { id: "q1", number: "1", type: "short", stemHtml: "第一题" },
      { id: "q2", number: "2", type: "short", stemHtml: "第二题" },
      { id: "q3", number: "3", type: "short", stemHtml: "第三题" },
    ],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body>
    <main id="paper">
      <section class="q" data-quiz-id="q1"><div data-quiz-stem>第一题</div></section>
      <section class="q" data-quiz-id="q2"><div data-quiz-stem>第二题</div></section>
      <section class="q" data-quiz-id="q3"><div data-quiz-stem>第三题</div></section>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
  const messages = [];
  window.parent.postMessage = (data) => messages.push(data);
  window.eval(bridgeScript().replace(/^<script[^>]*>/, "").replace(/<\/script>\s*$/, ""));
  const cards = window.document.querySelectorAll(".q");
  cards[0].getBoundingClientRect = () => ({ top: -80, bottom: 120, height: 200, left: 0, right: 100, width: 100 });
  cards[1].getBoundingClientRect = () => ({ top: 160, bottom: 400, height: 240, left: 0, right: 100, width: 100 });
  cards[2].getBoundingClientRect = () => ({ top: 800, bottom: 1040, height: 240, left: 0, right: 100, width: 100 });

  window.dispatchEvent(new window.MessageEvent("message", {
    source: window,
    data: { source: "qbr-quiz-host", type: "visible-question", requestId: "r2" },
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const reply = messages.find((message) => message.type === "visible-question" && message.requestId === "r2");
  assert.equal(reply?.id, "q2");
  window.close();
});

test("the quiz host bridge uses the question starting in the viewport when no card is fully visible", async () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "Demo",
    questions: [
      { id: "q1", number: "1", type: "short", stemHtml: "第一题" },
      { id: "q2", number: "2", type: "short", stemHtml: "第二题" },
      { id: "q3", number: "3", type: "short", stemHtml: "第三题" },
    ],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body>
    <main id="paper">
      <section class="q" data-quiz-id="q1"><div data-quiz-stem>第一题</div></section>
      <section class="q" data-quiz-id="q2"><div data-quiz-stem>第二题</div></section>
      <section class="q" data-quiz-id="q3"><div data-quiz-stem>第三题</div></section>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
  const messages = [];
  window.parent.postMessage = (data) => messages.push(data);
  window.eval(bridgeScript().replace(/^<script[^>]*>/, "").replace(/<\/script>\s*$/, ""));
  const cards = window.document.querySelectorAll(".q");
  cards[0].getBoundingClientRect = () => ({ top: -40, bottom: 100, height: 140, left: 0, right: 100, width: 100 });
  cards[1].getBoundingClientRect = () => ({ top: 120, bottom: 1000, height: 880, left: 0, right: 100, width: 100 });
  cards[2].getBoundingClientRect = () => ({ top: 1100, bottom: 1340, height: 240, left: 0, right: 100, width: 100 });

  window.dispatchEvent(new window.MessageEvent("message", {
    source: window,
    data: { source: "qbr-quiz-host", type: "visible-question", requestId: "r3" },
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const reply = messages.find((message) => message.type === "visible-question" && message.requestId === "r3");
  assert.equal(reply?.id, "q2");
  window.close();
});

test("the quiz host bridge gives option inputs a native value from data-value", () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "Demo",
    questions: [{ id: "q1", number: "1", type: "choice", stemHtml: "第一题", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }] }],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body>
    <section class="q" data-quiz-id="q1"><div data-quiz-stem>第一题</div>
      <input type="radio" name="q1" data-quiz-id="q1" data-value="A">
      <input type="radio" name="q1" data-quiz-id="q1" data-value="B">
    </section>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  dom.window.eval(bridgeScript().replace(/^<script[^>]*>/, "").replace(/<\/script>\s*$/, ""));
  const inputs = dom.window.document.querySelectorAll("input[data-value]");
  assert.equal(inputs[0].value, "A");
  assert.equal(inputs[1].value, "B");
  dom.window.close();
});

test("the quiz host bridge restores answers, replays submitted state and handles reset", async () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "Demo",
    questions: [
      { id: "q1", number: "1", type: "choice", stemHtml: "第一题", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "A" },
      { id: "q2", number: "2", type: "short", stemHtml: "第二题" },
    ],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body>
    <main id="paper">
      <section class="q" data-quiz-id="q1"><div data-quiz-stem>第一题</div>
        <label class="opt" data-quiz-id="q1" data-value="A"><input type="radio" name="q1" data-quiz-id="q1" data-value="A" value="A"><span class="opt-text">甲</span></label>
        <label class="opt" data-quiz-id="q1" data-value="B"><input type="radio" name="q1" data-quiz-id="q1" data-value="B" value="B"><span class="opt-text">乙</span></label>
      </section>
      <section class="q" data-quiz-id="q2"><div data-quiz-stem>第二题</div>
        <textarea class="answer-area" data-quiz-id="q2"></textarea>
      </section>
      <button id="submitBtn">交卷</button>
      <button id="resetBtn">重新答题</button>
      <span id="scoreText">8</span><span id="scoreTotal">10</span>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const messages = [];
  window.parent.postMessage = (data) => messages.push(data);
  window.eval(bridgeScript().replace(/^<script[^>]*>/, "").replace(/<\/script>\s*$/, ""));
  window.document.querySelectorAll(".opt").forEach((option) => {
    option.addEventListener("click", () => {
      const input = option.querySelector("input");
      if (input) input.checked = true;
    });
  });

  window.dispatchEvent(new window.MessageEvent("message", {
    source: window,
    data: { source: "qbr-quiz-host", type: "restore", answers: { q1: "A", q2: "保存的回答" }, submitted: false },
  }));
  const firstInput = window.document.querySelector('input[data-value="A"]');
  const textarea = window.document.querySelector("textarea");
  assert.equal(firstInput.checked, true);
  assert.equal(textarea.value, "保存的回答");
  assert.ok(messages.some((message) => message.type === "answer" && message.id === "q2" && message.value === "保存的回答"));

  window.document.getElementById("resetBtn").click();
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.ok(messages.some((message) => message.type === "reset"));

  const before = messages.length;
  window.dispatchEvent(new window.MessageEvent("message", {
    source: window,
    data: { source: "qbr-quiz-host", type: "restore", answers: { q1: "A", q2: "交卷回答" }, submitted: true },
  }));
  await new Promise((resolve) => setTimeout(resolve, 260));
  const result = messages.slice(before).find((message) => message.type === "result");
  assert.ok(result, "submitted restore should replay submit and report the page result");
  assert.equal(result.score, 8);
  assert.equal(result.scoreTotal, 10);
  window.close();
});

test("the quiz host bridge shows AI grading results, marks cards and clears them on reset", async () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "Demo",
    questions: [
      { id: "q1", number: "1", type: "choice", stemHtml: "第一题", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }] },
      { id: "q2", number: "2", type: "short", stemHtml: "第二题" },
    ],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body>
    <main id="paper">
      <section class="q" data-quiz-id="q1"><div data-quiz-stem>第一题</div>
        <label class="opt" data-quiz-id="q1" data-value="A"><input type="radio" name="q1" data-quiz-id="q1" data-value="A" value="A"><span class="opt-text">甲</span></label>
      </section>
      <section class="q" data-quiz-id="q2"><div data-quiz-stem>第二题</div></section>
      <button id="submitBtn">交卷</button>
      <button id="resetBtn">重新答题</button>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  window.Element.prototype.scrollIntoView = () => {};
  window.parent.postMessage = () => {};
  window.eval(bridgeScript().replace(/^<script[^>]*>/, "").replace(/<\/script>\s*$/, ""));
  const post = (data) => window.dispatchEvent(new window.MessageEvent("message", {
    source: window,
    data: { source: "qbr-quiz-host", ...data },
  }));

  post({ type: "grade-pending" });
  assert.match(window.document.getElementById("qbr-ai-grade-result").textContent, /AI 判分中/);

  post({
    type: "grade-result",
    result: {
      summary: { score: 50, correct: 1, wrong: 1, unanswered: 0 },
      details: [
        { id: "q1", state: "correct", feedback: "回答正确" },
        { id: "q2", state: "wrong", feedback: "缺少步骤", referenceAnswer: "参考答案" },
      ],
    },
  });
  const panel = window.document.getElementById("qbr-ai-grade-result");
  assert.match(panel.textContent, /50%/);
  assert.match(panel.textContent, /答对 1/);
  const card1 = window.document.querySelector('[data-quiz-id="q1"].q');
  const card2 = window.document.querySelector('[data-quiz-id="q2"].q');
  assert.equal(card1.getAttribute("data-qbr-ai-mark"), "correct");
  assert.equal(card2.getAttribute("data-qbr-ai-mark"), "wrong");
  assert.match(card2.querySelector(".qbr-ai-feedback").textContent, /缺少步骤/);
  assert.match(card2.querySelector(".qbr-ai-feedback").textContent, /参考答案/);

  window.document.getElementById("resetBtn").click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(window.document.getElementById("qbr-ai-grade-result"), null);
  assert.equal(window.document.querySelector("[data-qbr-ai-mark]"), null);
  assert.equal(window.document.querySelectorAll(".qbr-ai-feedback").length, 0);

  const submit = window.document.getElementById("submitBtn");
  submit.disabled = true;
  post({ type: "grade-result", result: { error: "模型超时" } });
  assert.match(window.document.getElementById("qbr-ai-grade-result").textContent, /AI 判分失败：模型超时/);
  assert.equal(submit.disabled, false);
  window.close();
});

test("the quiz host bridge reports the first question visible in the viewport", async () => {
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "Demo",
    questions: [
      { id: "q1", number: "1", type: "short", stemHtml: "第一题" },
      { id: "q2", number: "2", type: "short", stemHtml: "第二题" },
    ],
  };
  const html = `<!doctype html><html><head><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body>
    <main id="paper">
      <section class="q" data-quiz-id="q1"><div data-quiz-stem>第一题</div></section>
      <section class="q" data-quiz-id="q2"><div data-quiz-stem>第二题</div></section>
    </main>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
  const messages = [];
  window.parent.postMessage = (data) => messages.push(data);
  window.eval(bridgeScript().replace(/^<script[^>]*>/, "").replace(/<\/script>\s*$/, ""));
  const cards = window.document.querySelectorAll(".q");
  cards[0].getBoundingClientRect = () => ({ top: -900, bottom: -700, height: 200, left: 0, right: 100, width: 100 });
  cards[1].getBoundingClientRect = () => ({ top: 100, bottom: 300, height: 200, left: 0, right: 100, width: 100 });

  window.dispatchEvent(new window.MessageEvent("message", {
    source: window,
    data: { source: "qbr-quiz-host", type: "visible-question", requestId: "r1" },
  }));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const reply = messages.find((message) => message.type === "visible-question" && message.requestId === "r1");
  assert.equal(reply?.id, "q2");
  window.close();
});
