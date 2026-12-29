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

test("buildQuestionBankWithAI guards runtime, config, markdown, malformed replies and cache failures", async () => {
  const noRuntime = await buildQuestionBankWithAI({ markdown: "1. 题目", config: CONFIG });
  assert.equal(noRuntime.ok, false);
  assert.match(noRuntime.warnings.join(" "), /缺少 AI 运行时/);

  const unusedRuntime = { async stream() { return { ok: true, answer: "{}" }; } };
  const badConfig = await buildQuestionBankWithAI({ markdown: "1. 题目", aiRuntime: unusedRuntime, config: { id: "", base: "", model: "" } });
  assert.match(badConfig.warnings.join(" "), /AI 配置不完整/);
  const needsKey = await buildQuestionBankWithAI({
    markdown: "1. 题目",
    aiRuntime: unusedRuntime,
    config: { id: "p", base: "b", model: "m", needsKey: true, key: "" },
  });
  assert.match(needsKey.warnings.join(" "), /AI 配置不完整/);
  const empty = await buildQuestionBankWithAI({ markdown: "   ", aiRuntime: unusedRuntime, config: CONFIG });
  assert.match(empty.warnings.join(" "), /提取文本为空/);

  const markdown = "1. 下列说法正确的是？\nA. 甲 B. 乙\n答案:A\n";
  const run = (answer) => buildQuestionBankWithAI({
    markdown,
    aiRuntime: { async stream() { return { ok: true, answer }; } },
    config: CONFIG,
  });
  assert.match((await run("[1,2]")).warnings.join(" "), /不是有效 JSON/);
  assert.match((await run(JSON.stringify({ result: [] }))).warnings.join(" "), /缺少 questions 数组/);
  assert.match(
    (await run(JSON.stringify({ questions: Array.from({ length: 301 }, () => ({ number: "1" })) }))).warnings.join(" "),
    /返回题目过多/,
  );
  assert.match((await run(JSON.stringify({ questions: [] }))).warnings.join(" "), /没有识别出题目/);
  assert.match(
    (await run(JSON.stringify({ questions: [{ number: "", stem: "" }] }))).warnings.join(" "),
    /AI 题目已跳过/,
  );

  const thrown = await buildQuestionBankWithAI({
    markdown,
    aiRuntime: { async stream() { throw new Error("network down"); } },
    config: CONFIG,
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.warnings.join(" "), /network down/);

  const reasonOnly = await buildQuestionBankWithAI({
    markdown,
    aiRuntime: { async stream() { return { ok: false, reason: "timeout" }; } },
    config: CONFIG,
  });
  assert.match(reasonOnly.warnings.join(" "), /timeout/);

  const controller = new AbortController();
  let abortedId = "";
  await assert.rejects(
    () => buildQuestionBankWithAI({
      markdown,
      aiRuntime: {
        abort(id) { abortedId = id; },
        async stream() {
          controller.abort();
          throw new Error("stopped");
        },
      },
      config: CONFIG,
      signal: controller.signal,
    }),
    /任务已取消/,
  );
  assert.match(abortedId, /^questions-ai-/);

  const cacheFile = path.join(os.tmpdir(), `qbr-question-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(cacheFile, "not a directory", "utf8");
  try {
    const okRuntime = {
      async stream() {
        return {
          ok: true,
          answer: JSON.stringify({
            questions: [{
              number: "1",
              type: "single_choice",
              stem: "下列说法正确的是？",
              options: [{ label: "A", text: "甲" }, { label: "B", text: "乙" }],
              answer: "A",
            }],
          }),
        };
      },
    };
    const result = await buildQuestionBankWithAI({ markdown, aiRuntime: okRuntime, config: CONFIG, workRoot: cacheFile });
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
  } finally {
    fs.rmSync(cacheFile, { force: true });
  }
});

test("buildQuestionBankWithAI infers question types and reports option and metadata problems", async () => {
  const markdown = [
    "1. 多项选择题：下列说法正确的是？",
    "A. 甲 B. 乙",
    "答案:AB",
    "2. 未知题型：填写____。",
    "答案:42",
    "3. 未知题型：判断（ ）",
    "答案:对",
    "4. 未知题型：简略说明情况。",
    "答案:简要",
    "5. 原题1 未知题型：请写出过程。",
    "答案:略",
    "6. 单选题：哪个正确？",
    "A. 甲 B. 乙",
    "答案:B",
    "7. 古怪：哪个正确？",
    "A. 甲 B. 乙",
    "答案:AB",
    "8. 古怪：哪个正确？",
    "答案:AAAAAAAAA",
  ].join("\n");
  const build = (questions) => buildQuestionBankWithAI({
    markdown,
    aiRuntime: {
      async stream() {
        return { ok: true, answer: JSON.stringify({ questions }) };
      },
    },
    config: CONFIG,
  });

  const mixed = await build([
    {
      number: "1",
      type: "多项选择题",
      stem: "下列说法正确的是？",
      options: [{ label: "A", text: "甲" }, { label: "B", text: "乙" }],
      answer: "AB",
    },
    { number: "2", type: "未知题型", stem: "填写____。", answer: "42" },
    { number: "3", type: "未知题型", stem: "判断（ ）", answer: "对" },
    { number: "4", type: "未知题型", stem: "简略说明情况。", answer: "简要" },
    {
      number: "5",
      type: "未知题型",
      stem: "请写出过程。",
      answer: "略",
      analysis: "模型编造的解析",
      metadata: { source_id: "原题1" },
    },
    {
      number: "6",
      type: "单选题",
      stem: "哪个正确？",
      options: [{ label: "A", text: "甲" }],
      answer: "B",
    },
    {
      number: "7",
      type: "古怪",
      stem: "哪个正确？",
      options: [{ label: "A", text: "甲" }, { label: "B", text: "乙" }],
      answer: "AB",
    },
    {
      number: "8",
      type: "古怪",
      stem: "哪个正确？",
      options: [{ label: "A", text: "甲" }, { label: "B", text: "乙" }],
      answer: "AAAAAAAAA",
    },
  ]);
  assert.equal(mixed.ok, true, mixed.warnings.join("；"));
  assert.deepEqual(
    mixed.bank.questions.map((question) => question.type),
    ["multiple_choice", "fill_blank", "true_false", "short_answer", "short_answer", "single_choice", "multiple_choice", "single_choice"],
  );
  assert.match(mixed.warnings.join(" "), /答案 B 不在已识别的选项中/);
  assert.match(mixed.warnings.join(" "), /已忽略解析/);
  const withMetadata = mixed.bank.questions[4];
  assert.equal(withMetadata.metadata.source_id, "原题1");
  assert.equal(withMetadata.analysis, "");
  assert.equal(mixed.bank.questions[7].answer, "AAAAAAAAA");

  const invalidOptions = await build([{
    number: "1",
    type: "single_choice",
    stem: "下列说法正确的是？",
    options: "A. 甲",
    answer: "A",
  }]);
  assert.match(invalidOptions.warnings.join(" "), /选项格式错误/);

  const tooManyOptions = await build([{
    number: "1",
    type: "single_choice",
    stem: "下列说法正确的是？",
    options: Array.from({ length: 9 }, (_value, index) => ({ label: "ABCDEFGHI"[index], text: "甲" })),
    answer: "A",
  }]);
  assert.match(tooManyOptions.warnings.join(" "), /选项格式错误/);

  const nullOption = await build([{
    number: "1",
    type: "single_choice",
    stem: "下列说法正确的是？",
    options: [null],
    answer: "A",
  }]);
  assert.match(nullOption.warnings.join(" "), /选项格式错误/);

  const badLabel = await build([{
    number: "1",
    type: "single_choice",
    stem: "下列说法正确的是？",
    options: [{ label: "Z", text: "甲" }, { label: "B", text: "乙" }],
    answer: "A",
  }]);
  assert.match(badLabel.warnings.join(" "), /选项标签无效/);

  const duplicateLabel = await build([{
    number: "1",
    type: "single_choice",
    stem: "下列说法正确的是？",
    options: [{ label: "A", text: "甲" }, { label: "A", text: "乙" }],
    answer: "A",
  }]);
  assert.match(duplicateLabel.warnings.join(" "), /选项标签无效/);

  const badSource = await build([{
    number: "1",
    type: "single_choice",
    stem: "下列说法正确的是？",
    options: [{ label: "A", text: "甲" }, { label: "B", text: "乙" }],
    answer: "A",
    source_id: "凭空编号",
  }]);
  assert.equal(badSource.ok, true);
  assert.match(badSource.warnings.join(" "), /已忽略编号/);
  assert.equal("metadata" in badSource.bank.questions[0], false);
});
