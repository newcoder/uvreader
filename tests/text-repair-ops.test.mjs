import test from "node:test";
import assert from "node:assert/strict";

import { applyOperation, applyRepairEdits } from "../packages/reader/src/text-repair-ops.js";

function makeBlock(text) {
  return {
    id: "b1",
    lines: [{ text, start: 0, line: 1 }],
    text,
  };
}

function runOps(text, operations) {
  const block = makeBlock(text);
  const edits = [];
  const warnings = [];
  const results = operations.map((op) => applyOperation(op, block, edits, warnings));
  const merged = applyRepairEdits(text, edits, { warnings });
  return { block, edits, warnings, results, ...merged };
}

test("replace_text applies exact quotes and rejects unsafe edits", () => {
  const applied = runOps("第一段有错字淂问题。", [
    { op: "replace_text", quote: "错字淂问题", replacement: "错字的问题" },
  ]);
  assert.equal(applied.applied, 1);
  assert.equal(applied.text, "第一段有错字的问题。");
  assert.equal(applied.warnings.length, 0);

  const trimmed = runOps("A前B", [
    { op: "replace_text", quote: " 前 ", replacement: "中" },
  ]);
  // " 前 " is not present; its trimmed form matches and is used.
  assert.equal(trimmed.text, "A中B");

  const rejected = runOps("正常正文。", [
    { op: "replace_text", quote: "原文没有", replacement: "伪造" },
    { op: "replace_text", quote: "正文", replacement: "正文" },
    { op: "replace_text", quote: "正常正文", replacement: "" },
    { op: "replace_text", quote: "正常", replacement: "超长".repeat(100) },
  ]);
  assert.equal(rejected.applied, 0);
  assert.equal(rejected.text, "正常正文。");
  assert.equal(rejected.results.filter((item) => item.rejected).length, 4);
  assert.equal(rejected.warnings.length, 4);
});

test("set_heading requires a close title and valid level", () => {
  const applied = runOps("第1章 起风", [
    { op: "set_heading", level: 2, title: "第1章 起风" },
  ]);
  assert.equal(applied.text, "## 第1章 起风");

  const rejected = runOps("第1章 起风", [
    { op: "set_heading", level: 0, title: "第1章 起风" },
    { op: "set_heading", level: 2, title: "完全编造的另一个标题" },
  ]);
  assert.equal(rejected.applied, 0);
  assert.equal(rejected.text, "第1章 起风");
  assert.equal(rejected.results.every((item) => item.rejected), true);
});

test("format_list requires items in source order", () => {
  const applied = runOps("第一项；第二项", [
    { op: "format_list", quote: "第一项；第二项", ordered: true, items: ["第一项", "第二项"] },
  ]);
  assert.equal(applied.text, "1. 第一项\n2. 第二项");

  const unordered = runOps("甲、乙、丙", [
    { op: "format_list", quote: "甲、乙、丙", ordered: false, items: ["甲", "乙", "丙"] },
  ]);
  assert.equal(unordered.text, "- 甲\n- 乙\n- 丙");

  const rejected = runOps("第一项；第二项", [
    { op: "format_list", quote: "第一项；第二项", items: ["第二项", "第一项"] },
    { op: "format_list", quote: "第一项；第二项", items: ["第一项", "编造"] },
  ]);
  assert.equal(rejected.applied, 0);
  assert.equal(rejected.results.every((item) => item.rejected), true);
});

test("format_table validates markdown structure and source cells", () => {
  const text = "名称 年龄\nAlice 30\nBob 40";
  const markdown = "| 名称 | 年龄 |\n|---|---|\n| Alice | 30 |\n| Bob | 40 |";
  const applied = runOps(text, [{ op: "format_table", quote: text, markdown }]);
  assert.equal(applied.text, markdown);

  const rejected = runOps(text, [
    { op: "format_table", quote: text, markdown: "名称 | 年龄\nAlice | 30" },
    { op: "format_table", quote: text, markdown: "| 名称 | 年龄 |\n|---|---|\n| Alice | 99 |" },
  ]);
  assert.equal(rejected.applied, 0);
  assert.equal(rejected.results.every((item) => item.rejected), true);
});

test("format_formula wraps inline and display latex and rejects invalid input", () => {
  const inline = runOps("公式 √(a^2+b^2) 需要恢复", [
    { op: "format_formula", quote: "√(a^2+b^2)", latex: "\\sqrt{a^2+b^2}", display: false },
  ]);
  assert.equal(inline.text, "公式 $\\sqrt{a^2+b^2}$ 需要恢复");

  const display = runOps("公式 x^2", [
    { op: "format_formula", quote: "x^2", latex: "x^2", display: true },
  ]);
  assert.equal(display.text, "公式 $$x^2$$");

  const rejected = runOps("公式 x^2", [
    { op: "format_formula", quote: "x^2", latex: "" },
    { op: "format_formula", quote: "x^2", latex: "$$x^2$$" },
    { op: "format_formula", quote: "不存在", latex: "x^2" },
  ]);
  assert.equal(rejected.applied, 0);
  assert.equal(rejected.text, "公式 x^2");
  assert.equal(rejected.results.every((item) => item.rejected), true);
});

test("applyOperation rejects unknown operations and malformed input", () => {
  const block = makeBlock("正文");
  const edits = [];
  const warnings = [];
  assert.equal(applyOperation(null, block, edits, warnings).rejected, true);
  assert.equal(applyOperation({ op: "disappear", quote: "正文" }, block, edits, warnings).rejected, true);
  assert.equal(edits.length, 0);
  assert.equal(warnings.length, 1);
});

test("multi-line blocks map quotes to absolute positions", () => {
  const text = "first line\nsecond line";
  const block = {
    id: "b2",
    lines: [
      { text: "first line", start: 0, line: 1 },
      { text: "second line", start: 11, line: 2 },
    ],
    text,
  };
  const edits = [];
  const warnings = [];
  assert.equal(applyOperation({ op: "replace_text", quote: "second", replacement: "2nd" }, block, edits, warnings).rejected, false);
  const merged = applyRepairEdits(text, edits, { warnings });
  assert.equal(merged.text, "first line\n2nd line");
});

test("applyRepairEdits applies non-overlapping edits and drops overlaps", () => {
  const merged = applyRepairEdits("abcdef", [
    { start: 4, end: 6, replacement: "EF" },
    { start: 0, end: 2, replacement: "AB" },
  ]);
  assert.equal(merged.text, "ABcdEF");
  assert.equal(merged.applied, 2);
  assert.equal(merged.rejected, 0);

  const overlap = applyRepairEdits("abcdef", [
    { start: 1, end: 4, replacement: "X" },
    { start: 3, end: 5, replacement: "Y" },
  ]);
  assert.equal(overlap.applied, 1);
  assert.equal(overlap.rejected, 1);
  assert.match(overlap.text, /^aXef$|^abcYf$/);
});
