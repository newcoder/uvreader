import assert from "node:assert/strict";
import test from "node:test";

import {
  buildNoteMarkerRepairContext,
  runNoteMarkerRepair,
  validateNoteMarkerOperation,
} from "./note-marker-repair.mjs";

const SAMPLE = [
  "<!--page:14 printed:2-->",
  "",
  "更精确地说，",
  "",
  "假定我们确实测量了这个粒子的位置并且发现它在C点4。问题:在测量之前粒子在哪里？",
  "",
  "> 3波函数本身是复数，但是Ψ*Ψ是一个非负值实数。（第 14 页）",
  "",
  "> 4当然，任何测量仪器的精度都是有限的；这里是说在C点附近发现粒子。（第 14 页）",
].join("\n");

test("note repair context parses blockquote notes and only offers missing markers", () => {
  const context = buildNoteMarkerRepairContext(SAMPLE);
  assert.equal(context.notes.length, 2);
  assert.deepEqual(context.notes.map((note) => note.number), [3, 4]);
  assert.equal(context.notes[0].page, 14);
  assert.equal(context.notes[0].linked, false);
  assert.equal(context.blocks.length, 2);
  assert.match(context.blocks[0].text, /更精确地说/);
  assert.match(context.blocks[1].text, /C点4/);

  const linked = buildNoteMarkerRepairContext(
    "<!--page:14-->\n\n正文有标记<sup>3</sup>。\n\n> 3注释。（第 14 页）",
  );
  assert.equal(linked.notes[0].linked, true);
  assert.equal(linked.notes.filter((note) => !note.linked && note.number != null).length, 0);
});

test("note repair applies validated insert_marker and replace_marker operations", async () => {
  const context = buildNoteMarkerRepairContext(SAMPLE);
  const note3 = context.notes.find((note) => note.number === 3);
  const note4 = context.notes.find((note) => note.number === 4);
  const bodyBlock = context.blocks.find((block) => block.text.includes("更精确地说"));
  const flatBlock = context.blocks.find((block) => block.text.includes("C点4"));
  let calls = 0;
  const result = await runNoteMarkerRepair({
    markdown: SAMPLE,
    callModel: async () => {
      calls += 1;
      return {
        ok: true,
        answer: JSON.stringify({
          operations: [
            {
              op: "insert_marker",
              noteId: note3.id,
              blockId: bodyBlock.id,
              quote: "更精确地说，",
              position: "after",
              reason: "note 3 belongs after the sentence",
            },
            {
              op: "replace_marker",
              noteId: note4.id,
              blockId: flatBlock.id,
              quote: "发现它在C点4。",
              replacement: "发现它在C点<sup>4</sup>。",
              reason: "OCR flattened the superscript marker",
            },
          ],
          warnings: [],
        }),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.changed, true);
  assert.equal(result.stats.inserted, 1);
  assert.equal(result.stats.replaced, 1);
  assert.match(result.markdown, /更精确地说，<sup>3<\/sup>/);
  assert.match(result.markdown, /发现它在C点<sup>4<\/sup>。/);
  assert.deepEqual(result.warnings, []);

  let secondCalls = 0;
  const again = await runNoteMarkerRepair({
    markdown: result.markdown,
    callModel: async () => {
      secondCalls += 1;
      return { ok: true, answer: '{"operations":[]}' };
    },
  });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(secondCalls, 0, "notes with a recognized marker are skipped");
  assert.equal(again.stats.candidates, 0);
});

test("note repair accepts a marker moved out of inline math and circled labels", async () => {
  const mathSample = [
    "<!--page:39 printed:27-->",
    "",
    "其有效劲度系数是 $k = V ^ { \\prime \\prime } ( x _ { 0 } ) ^ { 1 6 }$ 。",
    "",
    "> 16注意极小点条件。（第 39 页）",
  ].join("\n");
  const mathContext = buildNoteMarkerRepairContext(mathSample);
  const note16 = mathContext.notes[0];
  const block = mathContext.blocks[0];
  const mathResult = await runNoteMarkerRepair({
    markdown: mathSample,
    callModel: async () => ({
      ok: true,
      answer: JSON.stringify({
        operations: [{
          op: "replace_marker",
          noteId: note16.id,
          blockId: block.id,
          quote: "$k = V ^ { \\prime \\prime } ( x _ { 0 } ) ^ { 1 6 }$",
          replacement: "$k = V ^ { \\prime \\prime } ( x _ { 0 } )$<sup>16</sup>",
          reason: "OCR absorbed the marker into the exponent",
        }],
        warnings: [],
      }),
    }),
  });
  assert.equal(mathResult.ok, true, mathResult.error);
  assert.equal(mathResult.stats.replaced, 1);
  assert.match(mathResult.markdown, /\)\$<sup>16<\/sup>/);
  assert.doesNotMatch(mathResult.markdown, /\^ \{ 1 6 \}/);
  assert.match(mathResult.markdown, /\^ \{ \\prime \\prime \} \( x _ \{ 0 \} \)\$/);

  const circledSample = [
    "<!--page:20 printed:7-->",
    "",
    "正文给出一个明确结论。",
    "",
    "> ㉓带圈编号的注释。（第 20 页）",
  ].join("\n");
  const circledContext = buildNoteMarkerRepairContext(circledSample);
  assert.equal(circledContext.notes[0].number, 23);
  const circledResult = await runNoteMarkerRepair({
    markdown: circledSample,
    callModel: async () => ({
      ok: true,
      answer: JSON.stringify({
        operations: [{
          op: "insert_marker",
          noteId: circledContext.notes[0].id,
          blockId: circledContext.blocks[0].id,
          quote: "明确结论。",
          position: "after",
        }],
        warnings: [],
      }),
    }),
  });
  assert.equal(circledResult.ok, true, circledResult.error);
  assert.equal(circledResult.stats.inserted, 1);
  assert.match(circledResult.markdown, /明确结论。<sup>23<\/sup>/);
});

test("note repair rejects invalid quotes, prose rewrites and wrong labels", async () => {
  const context = buildNoteMarkerRepairContext(SAMPLE);
  const note3 = context.notes.find((note) => note.number === 3);
  const note4 = context.notes.find((note) => note.number === 4);
  const block = context.blocks.find((item) => item.text.includes("C点4"));
  const result = await runNoteMarkerRepair({
    markdown: SAMPLE,
    callModel: async () => ({
      ok: true,
      answer: JSON.stringify({
        operations: [
          {
            op: "insert_marker",
            noteId: note3.id,
            blockId: context.blocks.find((item) => item.text.includes("更精确地说")).id,
            quote: "原文里不存在的引文",
            position: "after",
          },
          {
            op: "replace_marker",
            noteId: note4.id,
            blockId: block.id,
            quote: "发现它在C点4。",
            replacement: "发现它在C点<sup>4</sup>。并且改写了正文。",
          },
          {
            op: "replace_marker",
            noteId: note4.id,
            blockId: block.id,
            quote: "发现它在C点4。",
            replacement: "发现它在C点<sup>99</sup>。",
          },
        ],
        warnings: ["keep original"],
      }),
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(result.stats.rejected, 3);
  assert.equal(result.markdown, SAMPLE);
  assert.equal(result.warnings.length >= 3, true);

  const rejected = validateNoteMarkerOperation({
    op: { op: "replace_marker", quote: "发现它在C点4。", replacement: "发现它在C点<sup>4</sup>。" },
    note: { ...note4 },
    block: { ...block },
    usedNotes: new Set(),
    edits: [],
  });
  assert.equal(Boolean(rejected.edit), true);
  const badLabel = validateNoteMarkerOperation({
    op: { op: "replace_marker", quote: "发现它在C点4。", replacement: "发现它在C点<sup>3</sup>。" },
    note: { ...note4 },
    block: { ...block },
    usedNotes: new Set(),
    edits: [],
  });
  assert.match(badLabel.reject, /编号与注文不一致|修改了注码以外/);
});

test("note repair keeps the source intact on invalid model JSON or transport failure", async () => {
  const context = buildNoteMarkerRepairContext(SAMPLE);
  assert.equal(context.notes.length, 2);
  const bad = await runNoteMarkerRepair({
    markdown: SAMPLE,
    callModel: async () => ({ ok: true, answer: "not json" }),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.markdown, SAMPLE);
  assert.match(bad.error, /合法 JSON/);

  const failed = await runNoteMarkerRepair({
    markdown: SAMPLE,
    callModel: async () => ({ ok: false, error: "network down" }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.markdown, SAMPLE);
  assert.match(failed.error, /network down/);
});

test("note repair scopes endnotes to the preceding body part and uses repaired OCR labels", async () => {
  const markdown = [
    "# 第一部分",
    "",
    "第一部分正文有一个标记<sup>1</sup>。",
    "",
    "注释:",
    "",
    "① 第一部分注文。",
    "",
    "# 第二部分",
    "",
    "第二部分正文有一个标记<sup>4</sup>。",
    "",
    "第二部分另一句没有标记。",
    "",
    "注释:",
    "",
    "① 注文一。",
    "",
    "④ 注文二。",
    "",
    "③ 注文三。",
    "",
    "② 注文四。",
    "",
    "① 注文五。",
  ].join("\n");
  const context = buildNoteMarkerRepairContext(markdown);
  const part2 = context.notes.filter((note) => note.partIndex === 1);
  assert.deepEqual(part2.map((note) => note.number), [1, 2, 3, 4, 5]);
  assert.deepEqual(part2.map((note) => note.labelRepaired), [true, true, true, true, true]);
  assert.equal(part2.find((note) => note.number === 4).linked, true);
  assert.equal(part2.find((note) => note.number === 3).linked, false);
  const note3 = part2.find((note) => note.number === 3);
  const quote = "第二部分另一句没有标记。";
  const block = context.blocks.find((item) => item.text.includes(quote));
  assert.ok(block);

  const result = await runNoteMarkerRepair({
    markdown,
    callModel: async ({ userPrompt }) => {
      assert.match(userPrompt, /第二部分另一句没有标记/);
      assert.doesNotMatch(userPrompt, /第一部分正文有一个标记/);
      return {
        ok: true,
        answer: JSON.stringify({
          operations: [{
            op: "insert_marker",
            noteId: note3.id,
            blockId: block.id,
            quote,
            position: "after",
          }],
          warnings: [],
        }),
      };
    },
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.stats.candidates, 4);
  assert.equal(result.stats.applied, 1);
  assert.match(result.markdown, /第二部分另一句没有标记。<sup>3<\/sup>/);
  assert.match(result.markdown, /第一部分正文有一个标记<sup>1<\/sup>/);
});

test("note repair reads back-of-book notes sections and matches group chapters", async () => {
  const markdown = [
    "## 第一章 观察者",
    "",
    "这里有一个没有注码的句子。",
    "",
    "## 第二章 土地",
    "",
    "另一章正文。",
    "",
    "## 注释",
    "",
    "## 第一章 观察者",
    "",
    "1、第一章的注文。",
  ].join("\n");
  const context = buildNoteMarkerRepairContext(markdown);
  assert.equal(context.notes.length, 1);
  assert.equal(context.notes[0].number, 1);
  assert.equal(context.notes[0].groupTitle, "第一章 观察者");
  assert.equal(context.notes[0].linked, false);
  const result = await runNoteMarkerRepair({
    markdown,
    callModel: async ({ userPrompt }) => {
      assert.match(userPrompt, /第一章的注文/);
      assert.match(userPrompt, /没有注码的句子/);
      assert.doesNotMatch(userPrompt, /另一章正文/);
      return {
        ok: true,
        answer: JSON.stringify({
          operations: [{
            op: "insert_marker",
            noteId: context.notes[0].id,
            blockId: context.blocks[0].id,
            quote: "这里有一个没有注码的句子。",
            position: "after",
          }],
          warnings: [],
        }),
      };
    },
  });
  assert.equal(result.ok, true, result.error);
  assert.match(result.markdown, /这里有一个没有注码的句子。<sup>1<\/sup>/);
});
