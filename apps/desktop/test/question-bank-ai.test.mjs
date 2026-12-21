import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildQuestionBankWithAI, QUESTION_BANK_AI_PROMPT } from "../src/main/question-bank-ai.js";
import { QUESTION_BANK_SCHEMA, validateBank } from "../src/shared/question-bank.js";

const CONFIG = { id: "test", base: "http://local", model: "test-model", key: "" };

function tempDir(prefix = "qbr-question-ai-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("buildQuestionBankWithAI extracts non-standard questions and validates them against the source", async () => {
  const markdown = "# 练习\n\n（1）下列哪种说法正确？\nA. 甲 B. 乙\n\n【答案】A\n";
  const calls = [];
  const aiRuntime = {
    abort() {},
    async stream(request) {
      calls.push(request);
      return {
        ok: true,
        answer: JSON.stringify({
          questions: [{
            number: "1",
            type: "single_choice",
            stem: "下列哪种说法正确？",
            options: [
              { label: "A", text: "甲" },
              { label: "B", text: "乙" },
            ],
            answer: "A",
            analysis: "",
          }],
        }),
      };
    },
  };
  const workRoot = tempDir();
  const result = await buildQuestionBankWithAI({
    markdown,
    source: { file: "练习.md", engine: "local" },
    aiRuntime,
    config: CONFIG,
    workRoot,
  });
  assert.equal(result.ok, true);
  assert.equal(result.cached, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].messages[0].content, QUESTION_BANK_AI_PROMPT);
  assert.match(QUESTION_BANK_AI_PROMPT, /不要自己解题/);
  assert.match(calls[0].messages[1].content, /下列哪种说法正确/);
  assert.equal(result.bank.schema, QUESTION_BANK_SCHEMA);
  assert.equal(result.bank.stats.questions, 1);
  assert.equal(result.bank.stats.by_type.single_choice, 1);
  assert.equal(result.bank.questions[0].id, "q1");
  assert.equal(result.bank.questions[0].number, "1");
  assert.deepEqual(result.bank.questions[0].options.map((option) => option.text), ["甲", "乙"]);
  assert.equal(result.bank.questions[0].answer, "A");
  assert.deepEqual(validateBank(result.bank), []);

  const cached = await buildQuestionBankWithAI({
    markdown,
    source: { file: "练习.md", engine: "local" },
    aiRuntime,
    config: CONFIG,
    workRoot,
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.cached, true);
  assert.equal(calls.length, 1, "a validated plan is reused from the work cache");
});

test("buildQuestionBankWithAI rejects hallucinated or structurally invalid question content", async () => {
  const markdown = "## 选择题\n\n1. C 语言中哪个是关键字？\nA. 甲 B. 乙\n答案:A\n";
  const build = (questions) => buildQuestionBankWithAI({
    markdown,
    aiRuntime: {
      async stream() {
        return { ok: true, answer: JSON.stringify({ questions }) };
      },
    },
    config: CONFIG,
  });

  const hallucinated = await build([{
    number: "1",
    type: "single_choice",
    stem: "模型编造的题目",
    options: [{ label: "A", text: "甲" }, { label: "B", text: "乙" }],
    answer: "A",
  }]);
  assert.equal(hallucinated.ok, false);
  assert.match(hallucinated.warnings.join(" "), /题干与原文不一致/);

  const badAnswer = await build([{
    number: "1",
    type: "single_choice",
    stem: "C 语言中哪个是关键字？",
    options: [{ label: "A", text: "甲" }, { label: "B", text: "乙" }],
    answer: "C",
  }]);
  assert.equal(badAnswer.ok, false);
  assert.match(badAnswer.warnings.join(" "), /答案不在选项中/);

  const tooFewOptions = await build([{
    number: "1",
    type: "single_choice",
    stem: "C 语言中哪个是关键字？",
    options: [{ label: "A", text: "甲" }],
    answer: "A",
  }]);
  assert.equal(tooFewOptions.ok, true, "a real question with missing OCR options is kept with a warning");
  assert.equal(tooFewOptions.bank.stats.questions, 1);
  assert.match(tooFewOptions.warnings.join(" "), /只找到 1 个选项/);

  const emptyOption = await build([{
    number: "1",
    type: "single_choice",
    stem: "C 语言中哪个是关键字？",
    options: [{ label: "A", text: "甲" }, { label: "B", text: "" }],
    answer: "A",
  }]);
  assert.equal(emptyOption.ok, true, "an empty OCR option is ignored without dropping the question");
  assert.equal(emptyOption.bank.questions[0].options.length, 1);
  assert.match(emptyOption.warnings.join(" "), /选项 B 为空/);

  const invalidJson = await buildQuestionBankWithAI({
    markdown,
    aiRuntime: { async stream() { return { ok: true, answer: "not json" }; } },
    config: CONFIG,
  });
  assert.equal(invalidJson.ok, false);
  assert.match(invalidJson.warnings.join(" "), /不是有效 JSON/);

  const requestFailed = await buildQuestionBankWithAI({
    markdown,
    aiRuntime: { async stream() { return { ok: false, reason: "network", message: "offline" }; } },
    config: CONFIG,
  });
  assert.equal(requestFailed.ok, false);
  assert.match(requestFailed.warnings.join(" "), /AI 题库解析失败/);
});

test("buildQuestionBankWithAI accepts grounded reflowed code, moved images and condensed answers", async () => {
  const markdown = [
    "## 选择题",
    "",
    "1. 下面 Python 代码执行后的输出是",
    "",
    "```",
    "n = 10",
    "print(n)",
    "```",
    "",
    "![](mineru/images/demo.png)",
    "A. 10 B. 20",
    "答案:A",
    "解析:因为 n 被赋值为 10，所以输出 10。",
    "",
  ].join("\n");
  const aiRuntime = {
    abort() {},
    async stream() {
      return {
        ok: true,
        answer: JSON.stringify({
          questions: [{
            number: "1",
            type: "single_choice",
            stem: "```\nprint(n)\n```\n\n下面 Python 代码执行后的输出是\n\n![](mineru/images/demo.png)",
            options: [
              { label: "A", text: "10" },
              { label: "B", text: "20" },
            ],
            answer: "10",
            analysis: "n 被赋值为 10，所以输出 10。",
          }],
        }),
      };
    },
  };
  const result = await buildQuestionBankWithAI({
    markdown,
    aiRuntime,
    config: CONFIG,
  });
  assert.equal(result.ok, true, result.warnings.join("；"));
  assert.equal(result.bank.stats.questions, 1);
  assert.equal(result.bank.questions[0].answer, "10");
  assert.deepEqual(result.bank.questions[0].images, [{ src: "mineru/images/demo.png", role: "stem" }]);
});

test("buildQuestionBankWithAI skips oversized input so deterministic parsing can run", async () => {
  let called = false;
  const result = await buildQuestionBankWithAI({
    markdown: "1. 题".repeat(40_000),
    aiRuntime: { async stream() { called = true; return { ok: true, answer: "{}" }; } },
    config: CONFIG,
  });
  assert.equal(result.ok, false);
  assert.equal(called, false);
  assert.match(result.warnings.join(" "), /提取文本过长/);
});
