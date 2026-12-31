import assert from "node:assert/strict";
import test from "node:test";

import {
  contentListPages,
  entriesFromTocPages,
  extractTocEntriesWithAI,
  mergeTocEntries,
  parseTocLlmAnswer,
  selectTocPages,
} from "../src/shared/toc-extraction.js";
import { parseMineruTocBlocks } from "../src/main/extract-doc.js";

const SAMPLE_BLOCKS = [
  { type: "text", page_idx: 13, text: "目录" },
  {
    type: "index",
    page_idx: 13,
    list_items: [
      "- 前言 1",
      "- 第一章 观察者 1",
      "- 第二章 土地 25",
      "- 第三章 寡如 47",
      "- 第四章 争斗",
      "- 第五章 私奔的女人 79",
      "- 结局审判 …107",
      "- 注释…… …115",
      "- 参考书目 …… 139",
    ],
  },
  {
    type: "index",
    page_idx: 43,
    list_items: ["- 每年农历的第二个月 20%", "- 第三个月 10%"],
  },
  { type: "text", page_idx: 43, text: "因为农民总是不可能一次付清全年的税款" },
];

const SAMPLE_PAGES = [
  { page: 1, text: "目录\n前言 1\n第一章 观察者 1\n第二章 土地 25\n第三章 寡如 47" },
];

function llmEntries() {
  return [
    { level: 1, title: "前言", page: 1 },
    { level: 1, title: "第一章 观察者", page: 1 },
    { level: 1, title: "第二章 土地", page: 25 },
    { level: 1, title: "第三章 寡妇", page: 47 },
    { level: 1, title: "第四章 争斗", page: null },
    { level: 1, title: "第五章 私奔的女人", page: 79 },
    { level: 1, title: "结局审判", page: 107 },
    { level: 1, title: "注释", page: 115 },
    { level: 1, title: "参考书目", page: 139 },
  ];
}

test("contentListPages groups OCR blocks and selectTocPages picks the printed contents run", () => {
  const pages = contentListPages(SAMPLE_BLOCKS);
  assert.deepEqual(pages.map((page) => page.page), [14, 44]);
  assert.equal(pages[0].hasIndex, true);
  assert.match(pages[0].text, /^目录\n前言 1/m);
  const selected = selectTocPages(pages);
  assert.deepEqual(selected.map((page) => page.page), [14], "table-like index on page 44 is not the TOC");
});

test("entriesFromTocPages is the deterministic fallback for generic TOC text", () => {
  const entries = entriesFromTocPages(SAMPLE_PAGES);
  assert.ok(entries.length >= 4);
  assert.equal(entries[0].label, "前言");
  assert.equal(entries[1].label, "第一章 观察者");
});

test("parseTocLlmAnswer keeps entries without a printed page and rejects empty titles", () => {
  const parsed = parseTocLlmAnswer(
    '```json\n{"entries":[{"level":1,"title":"第四章 争斗","page":null},{"title":"","page":2}]}\n```',
  );
  assert.deepEqual(parsed, [
    { title: "第四章 争斗", level: 1, page: 0, page2: null },
  ]);
});

test("LLM-first TOC extraction prefers model entries and merges missing print rows", async () => {
  const fallback = parseMineruTocBlocks(SAMPLE_BLOCKS);
  assert.equal(fallback.length, 9);
  let seenMessages = null;
  const result = await extractTocEntriesWithAI({
    pages: [{ page: 14, text: "目录\n" + SAMPLE_BLOCKS[1].list_items.join("\n") }],
    fallbackEntries: fallback,
    callModel: async ({ messages }) => {
      seenMessages = messages;
      return { ok: true, answer: JSON.stringify({ entries: llmEntries() }) };
    },
  });
  assert.equal(result.source, "llm");
  assert.equal(result.ai.ok, true);
  const prompt = seenMessages.map((message) => String(message.content)).join("\n");
  assert.match(prompt, /目录页文本如下/);
  assert.match(prompt, /第三章 寡如 47/);
  assert.deepEqual(result.entries.map((entry) => entry.label), [
    "前言",
    "第一章 观察者",
    "第二章 土地",
    "第三章 寡妇",
    "第四章 争斗",
    "第五章 私奔的女人",
    "结局审判",
    "注释",
    "参考书目",
  ]);
  assert.equal(result.entries[3].page, 47);
  assert.equal(result.entries[4].page, 0, "missing page merged from deterministic entry stays 0");
});

test("LLM-first TOC extraction drops hallucinated entries and falls back on failure", async () => {
  const fallback = parseMineruTocBlocks(SAMPLE_BLOCKS);
  const hallucinated = await extractTocEntriesWithAI({
    pages: [{ page: 14, text: "目录\n前言 1\n第一章 观察者 1" }],
    fallbackEntries: fallback,
    callModel: async () => ({
      ok: true,
      answer: JSON.stringify({
        entries: [
          { level: 1, title: "前言", page: 1 },
          { level: 1, title: "完全不存在的章节标题", page: 200 },
        ],
      }),
    }),
  });
  assert.equal(hallucinated.source, "llm");
  assert.ok(!hallucinated.entries.some((entry) => entry.label.includes("不存在")));
  assert.equal(hallucinated.entries.length, fallback.length, "deterministic rows are merged back");

  const failed = await extractTocEntriesWithAI({
    pages: [{ page: 14, text: "目录\n前言 1" }],
    fallbackEntries: fallback,
    callModel: async () => ({ ok: false, error: "offline" }),
  });
  assert.equal(failed.source, "rules");
  assert.equal(failed.ai.ok, false);
  assert.equal(failed.entries.length, fallback.length);
});

test("mergeTocEntries keeps deterministic rows missing from the model answer", () => {
  const merged = mergeTocEntries(
    [{ title: "第一章 观察者", page: 1, level: 1 }, { title: "参考书目", page: 139, level: 1 }],
    [
      { label: "前言", page: 1, level: 1 },
      { label: "第一章 观察者", page: 1, level: 1 },
      { label: "第四章 争斗", page: 0, level: 1 },
      { label: "参考书目", page: 139, level: 1 },
    ],
  );
  assert.deepEqual(merged.map((entry) => entry.label), [
    "前言",
    "第一章 观察者",
    "第四章 争斗",
    "参考书目",
  ]);
});
