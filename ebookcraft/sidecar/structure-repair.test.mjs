import assert from "node:assert/strict";
import test from "node:test";

import { runStructureRepair } from "./structure-repair.mjs";

function mockModel(handlers) {
  const prompts = [];
  const callModel = async ({ systemPrompt, userPrompt }) => {
    prompts.push({ systemPrompt, userPrompt });
    if (handlers.headings && systemPrompt.includes("标题候选")) {
      return { ok: true, answer: JSON.stringify(handlers.headings(userPrompt)) };
    }
    if (handlers.headers && systemPrompt.includes("header 块候选")) {
      return { ok: true, answer: JSON.stringify(handlers.headers(userPrompt)) };
    }
    if (handlers.notes && systemPrompt.includes("脚注候选")) {
      return { ok: true, answer: JSON.stringify(handlers.notes(userPrompt)) };
    }
    return { ok: true, answer: JSON.stringify({}) };
  };
  return { callModel, prompts };
}

test("structure repair validates heading, header and footnote operations", async () => {
  const content = [
    { type: "header", page_idx: 0, text: "Book Title" },
    { type: "header", page_idx: 0, text: "Preface" },
    { type: "header", page_idx: 1, text: "Chapter 1 Beginnings" },
    { type: "header", page_idx: 2, text: "Chapter 1 Beginnings" },
  ];
  const markdown = [
    "<!--page:1-->",
    "",
    "## Preface",
    "",
    "Preface paragraph.",
    "",
    "<!--page:2-->",
    "",
    "### 1.1 Intro",
    "",
    "This is a sentence continuation",
    "",
    "<!--page:3-->",
    "",
    "## Wrong Fragment",
    "",
    "continues here.",
    "",
    "> E",
    "",
    "> Real note explaining a term.（第 3 页）",
    "",
    "> 16 S. Chandrasekhar, Astrophys. J. 100, 176, 1944.（第 3 页）",
    "",
    "> x^2 + y^2",
    "",
    "## A",
    "",
    "index entry",
    "",
  ].join("\n");
  const model = mockModel({
    headings: () => ({
      headingOperations: [
        { id: "h1", op: "set_heading", level: 1, title: "Preface", reason: "front matter heading" },
        {
          id: "h2",
          op: "set_heading",
          level: 2,
          title: "Completely Different Nonsense",
          reason: "invalid: fabricated",
        },
        { id: "h3", op: "demote_heading", merge: "next", reason: "sentence fragment" },
        { id: "h4", op: "demote_heading", merge: "none", reason: "index letter" },
      ],
      warnings: ["manual check"],
    }),
    headers: () => ({
      insertions: [
        { candidateId: "c3", level: 1, title: "Chapter 1 Beginnings", page: 2, reason: "missing chapter" },
        { candidateId: "c2", level: 1, title: "Preface", page: 1, reason: "duplicate" },
      ],
      warnings: [],
    }),
    notes: () => ({
      dropFootnotes: [
        { id: "n1", quote: "E", reason: "formula fragment" },
        { id: "n2", quote: "not in the note", reason: "invalid quote" },
        { id: "n4", quote: "x^2 + y^2", reason: "formula fragment" },
      ],
      warnings: [],
    }),
  });
  const result = await runStructureRepair({
    markdown,
    content,
    callModel: model.callModel,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.changed, true);
  assert.match(result.markdown, /^# Preface$/m);
  assert.doesNotMatch(result.markdown, /^## Preface$/m);
  assert.match(
    result.markdown,
    /<!--page:2-->\n\n# Chapter 1 Beginnings\n\n### 1\.1 Intro/,
  );
  assert.match(result.markdown, /^### 1\.1 Intro$/m);
  assert.doesNotMatch(result.markdown, /^#{1,6}\s+Wrong Fragment$/m);
  assert.match(result.markdown, /Wrong Fragment continues here\./);
  assert.doesNotMatch(result.markdown, /^#{1,6}\s+A$/m);
  assert.match(result.markdown, /^A$/m);
  assert.doesNotMatch(result.markdown, /^>\s*E\s*$/m);
  assert.doesNotMatch(result.markdown, /x\^2 \+ y\^2/);
  assert.match(result.markdown, /> Real note explaining a term/);
  assert.match(result.markdown, /> 16 S\. Chandrasekhar/);
  assert.equal(result.stats.headingsInserted, 1);
  assert.equal(result.stats.headingsChanged, 3);
  assert.equal(result.stats.notesDropped, 2);
  assert.equal(result.stats.applied, 6);
  assert.equal(result.stats.rejected, 3);
  assert.ok(result.warnings.some((warning) => /标题 h2 修改幅度过大/.test(warning)));
  assert.ok(result.warnings.some((warning) => /已存在相同标题/.test(warning)));
  assert.ok(result.warnings.some((warning) => /quote 不是原文连续片段/.test(warning)));
  assert.ok(result.warnings.includes("manual check"));
});

test("structure repair leaves source intact when the model fails", async () => {
  const markdown = "<!--page:1-->\n\n## 习题\n\n> E\n\n正文。\n";
  const content = [{ type: "header", page_idx: 0, text: "Chapter 1" }];
  const badJson = await runStructureRepair({
    markdown,
    content,
    callModel: async () => ({ ok: true, answer: "not json" }),
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.markdown, markdown);
  assert.equal(badJson.stats.applied, 0);

  const missing = await runStructureRepair({ markdown, content });
  assert.equal(missing.ok, false);
  assert.equal(missing.markdown, markdown);
});
