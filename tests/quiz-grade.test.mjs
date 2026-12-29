import assert from "node:assert/strict";
import test from "node:test";

import { gradeQuizAttempt } from "../packages/reader/src/quiz-grade.js";
import { quizQuestionKey } from "../packages/reader/src/quiz-store.js";

test("gradeQuizAttempt grades choice, multi, true/false and blank questions", () => {
  const manifest = {
    questions: [
      { id: "q1", type: "choice", stemHtml: "一", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "B" },
      { id: "q2", type: "multi", stemHtml: "二", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }, { key: "C", html: "丙" }], answer: "AC" },
      { id: "q3", type: "multi", stemHtml: "三", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "AB" },
      { id: "q4", type: "true_false", stemHtml: "四", answer: "对" },
      { id: "q5", type: "true_false", stemHtml: "五", answer: "错误" },
      { id: "q6", type: "blank", stemHtml: "六", answer: "4 2" },
      { id: "q7", type: "choice", stemHtml: "七", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "A" },
    ],
  };
  const answers = {
    q1: " b ",
    q2: "CA",
    q3: "A",
    q4: "√",
    q5: "F",
    q6: "4 2",
  };
  const result = gradeQuizAttempt({ manifest, answers });
  assert.deepEqual(result.summary, {
    total: 7,
    correct: 5,
    wrong: 1,
    unanswered: 1,
    ungraded: 0,
    score: 71,
    gradedTotal: 7,
  });
  assert.equal(result.details.find((detail) => detail.id === "q1").state, "correct");
  assert.equal(result.details.find((detail) => detail.id === "q2").state, "correct");
  assert.equal(result.details.find((detail) => detail.id === "q3").state, "wrong");
  assert.equal(result.details.find((detail) => detail.id === "q4").state, "correct");
  assert.equal(result.details.find((detail) => detail.id === "q5").state, "correct");
  assert.equal(result.details.find((detail) => detail.id === "q6").state, "correct");
  const unanswered = result.details.find((detail) => detail.id === "q7");
  assert.equal(unanswered.state, "unanswered");
  assert.equal(result.answers[quizQuestionKey(manifest.questions[0])].state, "correct");
  assert.equal(result.answers[quizQuestionKey(manifest.questions[6])].value, "");
  assert.equal(result.answers[quizQuestionKey(manifest.questions[6])].state, "unanswered");
  assert.equal(unanswered.expected, "A");
});

test("gradeQuizAttempt treats short, program, coding and answerless questions as ungraded", () => {
  const manifest = {
    questions: [
      { id: "q1", type: "short", stemHtml: "简答", answer: "参考答案" },
      { id: "q2", type: "program", stemHtml: "编程", answer: "代码" },
      { id: "q3", type: "coding", stemHtml: "编程二", answer: "代码" },
      { id: "q4", type: "choice", stemHtml: "缺答案", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "" },
    ],
  };
  const result = gradeQuizAttempt({ manifest, answers: { q1: "我的答案", q4: "A" } });
  assert.equal(result.summary.ungraded, 4);
  assert.equal(result.summary.correct, 0);
  assert.equal(result.summary.wrong, 0);
  assert.equal(result.summary.unanswered, 0);
  assert.equal(result.summary.gradedTotal, 0);
  assert.equal(result.summary.score, 0);
  assert.equal(result.details.every((detail) => detail.state === "reference"), true);
});

test("gradeQuizAttempt recognizes truth variants and object-shaped saved answers", () => {
  const cases = [
    ["T", "true"],
    ["TRUE", "1"],
    ["√", "yes"],
    ["正确", "y"],
    ["F", "false"],
    ["×", "0"],
    ["错误", "no"],
    ["x", "n"],
  ];
  const manifest = {
    questions: cases.map((_, index) => ({
      id: `q${index + 1}`,
      type: "true_false",
      stemHtml: `题 ${index + 1}`,
      answer: index < 4 ? "对" : "错",
    })),
  };
  const answers = Object.fromEntries(cases.map(([given], index) => [
    `q${index + 1}`,
    index % 2 === 0 ? { value: given, state: "wrong" } : given,
  ]));
  const result = gradeQuizAttempt({ manifest, answers });
  assert.equal(result.summary.total, cases.length);
  assert.equal(result.summary.correct, cases.length);
  assert.equal(result.summary.wrong, 0);
  assert.equal(result.details.every((detail) => detail.state === "correct"), true);
  assert.equal(result.answers[quizQuestionKey(manifest.questions[0])].value, "T");
});

test("gradeQuizAttempt handles custom truth labels and wrong blank answers", () => {
  const manifest = {
    questions: [
      { id: "q1", type: "true_false", stemHtml: "一", answer: "视情况" },
      { id: "q2", type: "true_false", stemHtml: "二", answer: "对" },
      { id: "q3", type: "blank", stemHtml: "三", answer: "4 2" },
    ],
  };
  const result = gradeQuizAttempt({ manifest, answers: { q1: "视情况", q2: "错", q3: "4 3" } });
  assert.deepEqual(result.summary, {
    total: 3,
    correct: 1,
    wrong: 2,
    unanswered: 0,
    ungraded: 0,
    score: 33,
    gradedTotal: 3,
  });
  assert.deepEqual(
    result.details.map((detail) => detail.state),
    ["correct", "wrong", "wrong"],
  );
  assert.equal(result.answers[quizQuestionKey(manifest.questions[0])].value, "视情况");
});

test("gradeQuizAttempt uses supplied question keys and handles empty manifests", () => {
  const manifest = {
    questions: [
      { id: "q1", type: "choice", stemHtml: "一", options: [{ key: "A", html: "甲" }, { key: "B", html: "乙" }], answer: "A" },
    ],
  };
  const result = gradeQuizAttempt({
    manifest,
    answers: { q1: "B" },
    questionKeys: { q1: "q_custom" },
  });
  assert.deepEqual(Object.keys(result.answers), ["q_custom"]);
  assert.equal(result.answers.q_custom.state, "wrong");
  assert.deepEqual(result.details, [{ id: "q1", questionKey: "q_custom", state: "wrong", expected: "A" }]);

  const empty = gradeQuizAttempt({ manifest: {}, answers: {} });
  assert.deepEqual(empty.answers, {});
  assert.deepEqual(empty.details, []);
  assert.equal(empty.summary.total, 0);
  assert.equal(empty.summary.score, 0);
});
