import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  appendTranslationSuffix,
  buildBookTranslationMessages,
  directionForSource,
  normalizeBookTranslationDirection,
  normalizeTranslationTarget,
  parseBookTranslationAnswer,
  parseTranslationGlossary,
  scriptOutputSuffix,
  splitTranslationBlocks,
  translationLanguagePair,
  translationOutputSuffix,
} from "../src/shared/book-translation.js";
import { createBookTranslator, translationCacheKey } from "../src/main/book-translate.js";
import { detectBookLanguage, detectSourceLanguage } from "../src/shared/language-detect.js";

function promptBlockIds(request) {
  const prompt = request.messages.map((message) => message.content).join("\n");
  return [...prompt.matchAll(/"id":\s*"([^"]+)"/g)].map((match) => match[1]);
}

function echoTranslationAnswer(request) {
  return JSON.stringify({
    translations: promptBlockIds(request).map((id) => ({ id, text: `译:${id}` })),
  });
}

test("translation directions and response parsing", () => {
  assert.equal(normalizeBookTranslationDirection("en-zh"), "en-zh");
  assert.equal(normalizeBookTranslationDirection("nope"), "zh-en");
  assert.equal(translationLanguagePair("en-zh").target, "zh-Hans");
  const map = parseBookTranslationAnswer(`\`\`\`json
  {"translations":[{"id":"c0-b1","text":"Hello"},{"id":"c0-b2","text":"World"}]}
  \`\`\``, ["c0-b1", "c0-b2"]);
  assert.deepEqual([...map.entries()], [["c0-b1", "Hello"], ["c0-b2", "World"]]);
  assert.equal(parseBookTranslationAnswer('{"c0-b1":"Only"}', ["c0-b1"]).get("c0-b1"), "Only");
  assert.equal(parseBookTranslationAnswer("not json", ["c0-b1"]).size, 0);
});

test("translation parser repairs unescaped quotes and accepts alternate response shapes", () => {
  const ids = ["c3-title", "c3-b1", "c3-b2"];
  // Models can copy a quoted formula into a JSON string without escaping the
  // quotes (the raw response contains `$\\" \\bigotimes \\"$`).
  const malformed = '{"translations":[{"id":"c3-title","text":"2 预备知识"},{"id":"c3-b1","text":"运算 $\\\\" \\\\bigotimes \\\\"$ 和 $\\\\odot$"},{"id":"c3-b2","text":"第二段"}]}';
  const repaired = parseBookTranslationAnswer(malformed, ids);
  assert.equal(repaired.size, 3);
  assert.equal(repaired.get("c3-b1"), '运算 $" \\bigotimes "$ 和 $\\odot$');

  const bareArray = parseBookTranslationAnswer(JSON.stringify([
    { id: "c3-title", text: "预备知识" },
    { id: "c3-b1", translation: "第一段" },
    { blockId: "c3-b2", content: "第二段" },
  ]), ids);
  assert.deepEqual([...bareArray.entries()], [
    ["c3-title", "预备知识"],
    ["c3-b1", "第一段"],
    ["c3-b2", "第二段"],
  ]);

  const mapInside = parseBookTranslationAnswer(JSON.stringify({
    translations: {
      "c3-title": "预备知识",
      "c3-b1": { content: "第一段" },
      "c3-b2": "第二段",
    },
  }), ids);
  assert.equal(mapInside.get("c3-b1"), "第一段");
  assert.equal(mapInside.get("c3-b2"), "第二段");

  const chatty = parseBookTranslationAnswer(
    '以下是译文：\n```json\n{"results":[{"id":"c3-title","text":"预备知识"},{"id":"c3-b1","text":"第一段"},{"id":"c3-b2","text":"第二段"}]}\n```\n请查收。',
    ids,
  );
  assert.equal(chatty.get("c3-b2"), "第二段");

  const rawNewline = parseBookTranslationAnswer('{"translations":[{"id":"c3-title","text":"第一行\n第二行"},{"id":"c3-b1","text":"一"},{"id":"c3-b2","text":"二"}]}', ids);
  assert.equal(rawNewline.get("c3-title"), "第一行\n第二行");

  const positional = parseBookTranslationAnswer('["预备知识","第一段","第二段"]', ids);
  assert.equal(positional.get("c3-b1"), "第一段");
});

test("book translator recovers a chunk with unescaped formula quotes", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-quotes-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return {
        ok: true,
        answer: '{"translations":[{"id":"c0-title","text":"2 预备知识"},{"id":"c0-b1","text":"运算 $\\\\" \\\\bigotimes \\\\"$ 和 $\\\\odot$"}]}',
      };
    },
  };
  try {
    const translator = createBookTranslator({ aiRuntime });
    const result = await translator.translateBook({
      chapters: [{ title: "2 PRELIMINARIES", markdown: true, text: 'Operations $" \\bigotimes "$ and $\\odot$.' }],
      translation: { direction: "en-zh", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
      workRoot,
    });
    assert.equal(result.stats.calls, 1);
    assert.equal(result.chapters[0].translatedTitle, "2 预备知识");
    assert.equal(result.chapters[0].blocks[0].translation, '运算 $" \\bigotimes "$ 和 $\\odot$');
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("translation blocks keep code/tables source-only and preserve paragraph order", () => {
  const blocks = splitTranslationBlocks([
    "# Source heading",
    "",
    "First paragraph.",
    "",
    "- one",
    "- two",
    "",
    "```js",
    "const x = 1;",
    "",
    "console.log(x);",
    "```",
    "",
    "Last paragraph.",
  ].join("\n"), { markdown: true, chapterIndex: 2 });
  assert.deepEqual(blocks.map((block) => block.id), ["c2-b1", "c2-b2", "c2-b3", "c2-b4", "c2-b5"]);
  assert.equal(blocks[0].translatable, true, "internal headings are translated");
  assert.equal(blocks[1].translatable, true);
  assert.equal(blocks[2].translatable, true, "lists can be translated while preserving Markdown");
  assert.equal(blocks[3].translatable, false, "fenced code stays source-only");
  assert.equal(blocks[4].translatable, true);
  assert.match(blocks[3].source, /console\.log/);
});

test("block quotes are translated while Markdown tables and HTML stay source-only", () => {
  const blocks = splitTranslationBlocks([
    "> 学而时习之，不亦说乎？",
    "",
    "| 简体 | 繁體 |",
    "| --- | --- |",
    "| 国家 | 國家 |",
    "",
    "<div>raw html</div>",
  ].join("\n"), { markdown: true });
  assert.equal(blocks[0].translatable, true);
  assert.equal(blocks[1].translatable, false);
  assert.equal(blocks[2].translatable, false);
});

test("image alt text with citation brackets stays source-only and is not sent to the model", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-image-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      const prompt = request.messages.map((message) => message.content).join("\n");
      const ids = [...prompt.matchAll(/"id":\s*"([^"]+)"/g)].map((match) => match[1]);
      return { ok: true, answer: JSON.stringify({ translations: ids.map((id) => ({ id, text: `译:${id}` })) }) };
    },
  };
  try {
    const chapters = [{
      title: "Methods and Materials",
      markdown: true,
      text: [
        "First paragraph.",
        "",
        "![Fig. 1. (a) Training [13] and (b) testing models employed within the study.](mineru/images/page_1_image_6.jpg)",
        "",
        "Second paragraph.",
      ].join("\n"),
    }];
    const translator = createBookTranslator({ aiRuntime });
    const result = await translator.translateBook({
      chapters,
      translation: { direction: "en-zh", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
      workRoot,
    });
    assert.equal(result.stats.calls, 1);
    const prompt = calls[0].messages.map((message) => message.content).join("\n");
    assert.doesNotMatch(prompt, /page_1_image_6\.jpg/, "the image URL must not be sent as translatable text");
    assert.equal(result.chapters[0].blocks[1].translation, "", "the image block stays source-only");
    assert.equal(result.chapters[0].blocks[0].translation, "译:c0-b1");
    assert.equal(result.chapters[0].blocks[2].translation, "译:c0-b3");
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("a missing block is retried alone instead of failing the whole chunk", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-missing-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      const prompt = request.messages.map((message) => message.content).join("\n");
      const ids = [...prompt.matchAll(/"id":\s*"([^"]+)"/g)].map((match) => match[1]);
      const rows = ids
        .map((id) => ({ id, text: `T:${id}` }))
        .filter((row) => (calls.length === 1 ? row.id !== "c0-b2" : true));
      return { ok: true, answer: JSON.stringify({ translations: rows }) };
    },
  };
  try {
    const translator = createBookTranslator({ aiRuntime });
    const result = await translator.translateBook({
      chapters: [{ title: "Chapter", text: "One.\n\nTwo.\n\nThree.", markdown: false }],
      translation: { direction: "zh-en", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
      workRoot,
    });
    assert.equal(result.stats.calls, 2);
    assert.equal(result.chapters[0].blocks[0].translation, "T:c0-b1");
    assert.equal(result.chapters[0].blocks[1].translation, "T:c0-b2");
    assert.equal(result.chapters[0].blocks[2].translation, "T:c0-b3");
    const retryPrompt = calls[1].messages.map((message) => message.content).join("\n");
    assert.match(retryPrompt, /"id": "c0-b2"/);
    assert.doesNotMatch(retryPrompt, /"id": "c0-b1"/, "the retry should only carry the missing block");
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("default translated book names follow the source and target languages", () => {
  assert.equal(translationOutputSuffix({ mode: "translated", direction: "zh-en" }), "（English）");
  assert.equal(translationOutputSuffix({ mode: "translated", direction: "en-zh" }), "（中文）");
  assert.equal(translationOutputSuffix({ mode: "stacked", direction: "zh-en" }), "（中英对照）");
  assert.equal(translationOutputSuffix({ mode: "side", direction: "en-zh" }), "（中英对照）");
  assert.equal(translationOutputSuffix({ mode: "stacked", direction: "wenyan-zh" }), "（文白对照）");
  assert.equal(translationOutputSuffix({ mode: "translated", direction: "wenyan-zh" }), "（白话）");
  assert.equal(translationLanguagePair("wenyan-zh").targetLabel, "现代中文");
  assert.equal(translationOutputSuffix({ mode: "stacked", direction: "de-zh" }), "（中德对照）");
  assert.equal(translationOutputSuffix({ mode: "none" }), "");
  assert.equal(appendTranslationSuffix("Book", "（中文）"), "Book（中文）");
  assert.equal(appendTranslationSuffix("Book（中文）", "（中文）"), "Book（中文）");
  assert.equal(scriptOutputSuffix("t"), "（繁體）");
  assert.equal(scriptOutputSuffix("s"), "（简体）");
  assert.equal(normalizeTranslationTarget("zh-Hans"), "zh");
  assert.equal(normalizeTranslationTarget("auto"), "");
  assert.equal(directionForSource({ language: "zh", target: "de" }), "zh-de");
  assert.equal(directionForSource({ language: "en", target: "de" }), "en-de");
  assert.equal(directionForSource({ language: "de", target: "en" }), "de-en");
  assert.equal(directionForSource({ language: "zh", target: "zh" }), "");
  assert.equal(translationOutputSuffix({ mode: "stacked", direction: "zh-de" }), "（中德对照）");
  assert.equal(translationOutputSuffix({ mode: "stacked", direction: "en-de" }), "（英德对照）");
  assert.equal(translationOutputSuffix({ mode: "translated", direction: "zh-de" }), "（Deutsch）");
  assert.equal(translationOutputSuffix({ mode: "translated", direction: "de-en" }), "（English）");
});

test("glossary terms are normalized, included in the prompt and part of the cache key", () => {
  const glossary = parseTranslationGlossary("道=Dao\n德：De\n# comment\n道=Way\nbad line");
  assert.deepEqual(glossary, [{ source: "道", target: "Dao" }, { source: "德", target: "De" }]);
  const messages = buildBookTranslationMessages({
    blocks: [{ id: "c0-b1", source: "道" }],
    direction: "zh-en",
    glossary,
  });
  const prompt = JSON.stringify(messages);
  assert.match(prompt, /道 → Dao/);
  assert.match(prompt, /德 → De/);
  const base = [{ id: "c0-b1", source: "道" }];
  assert.equal(
    translationCacheKey({ blocks: base, glossary }),
    translationCacheKey({ blocks: base, glossary: "道=Dao\n德=De" }),
  );
  assert.notEqual(
    translationCacheKey({ blocks: base, glossary }),
    translationCacheKey({ blocks: base, glossary: "道=Way\n德=De" }),
  );
});

test("translation helpers cover classical directions, glossary limits and prompt defaults", () => {
  assert.equal(directionForSource({ language: "zh" }), "zh-en");
  assert.equal(directionForSource({ language: "en" }), "en-zh");
  assert.equal(directionForSource({ language: "de" }), "de-zh");
  assert.equal(directionForSource({ language: "fr", target: "en" }), "fr-en");
  assert.equal(directionForSource({ language: "" }), "");
  assert.equal(directionForSource({ language: "zh", classical: true }), "wenyan-zh");
  assert.equal(directionForSource({ language: "zh", classical: true, target: "zh-Hans" }), "wenyan-zh");
  assert.equal(directionForSource({ language: "zh", classical: true, target: "en" }), "");
  assert.equal(directionForSource({ language: "en", classical: true }), "");
  assert.equal(normalizeTranslationTarget("zh-Hant"), "zh");
  assert.equal(normalizeTranslationTarget("zh-CN"), "zh");
  assert.equal(normalizeTranslationTarget("de"), "de");
  assert.equal(normalizeTranslationTarget(" EN "), "en");
  assert.equal(appendTranslationSuffix("", "（中文）"), "");
  assert.equal(appendTranslationSuffix("Book", ""), "Book");

  const objects = parseTranslationGlossary([
    { source: " 道 ", target: " Dao " },
    { source: "道", target: "Way" },
    { source: "", target: "x" },
    { source: "x", target: "" },
    { source: "长".repeat(130), target: "y".repeat(130) },
  ]);
  assert.equal(objects.length, 2);
  assert.deepEqual(objects[0], { source: "道", target: "Dao" });
  assert.equal(objects[1].source.length, 120);
  assert.equal(objects[1].target.length, 120);
  const many = Array.from({ length: 305 }, (_value, index) => `术语${index}=Term${index}`);
  assert.equal(parseTranslationGlossary(many).length, 300);

  const untitled = buildBookTranslationMessages({
    blocks: [{ id: "c0-b1", source: "Hello" }],
    direction: "en-zh",
    lineAlign: true,
    glossary: "not a glossary line",
  });
  assert.match(untitled[1].content, /\(未命名\)/);
  assert.doesNotMatch(untitled[1].content, /章节：/);
  assert.doesNotMatch(untitled[0].content, /术语表/);
  assert.match(untitled[0].content, /逐行对齐/);
});

test("translation block splitting handles empty input, fences, rules and display math", () => {
  assert.deepEqual(splitTranslationBlocks("", { markdown: true }), []);
  assert.deepEqual(splitTranslationBlocks("   \n\n", { markdown: false }), []);
  const plainLines = splitTranslationBlocks("a\nb");
  assert.deepEqual(plainLines.map((block) => block.id), ["c0-b1", "c0-b2"]);
  assert.equal(plainLines.every((block) => block.translatable), true);

  const tilde = splitTranslationBlocks([
    "~~~py",
    "print(1)",
    "",
    "print(2)",
    "~~~",
    "",
    "After.",
    "",
    "---",
    "",
    "$$",
    "x=1",
    "$$",
    "",
    '<img src="x.png">',
    "",
    "```js",
    "const x = 1;",
  ].join("\n"), { markdown: true });
  assert.equal(tilde.length, 6);
  assert.equal(tilde[0].translatable, false);
  assert.match(tilde[0].source, /print\(2\)/);
  assert.equal(tilde[1].translatable, true);
  assert.equal(tilde[1].source, "After.");
  assert.equal(tilde[2].translatable, false, "horizontal rules stay source-only");
  assert.equal(tilde[3].translatable, false, "display math stays source-only");
  assert.equal(tilde[4].translatable, false, "raw HTML images stay source-only");
  assert.equal(tilde[5].translatable, false, "unclosed fences stay source-only");
});

test("translation parser repairs control characters and recovers loose rows", () => {
  const ids = ["c0-b1", "c0-b2"];
  const control = parseBookTranslationAnswer(
    '{"translations":[{"id":"c0-b1","text":"line1\nline2\r\t\u0001 \\"q\\" \\\\"}]}',
    ids,
  );
  assert.equal(control.get("c0-b1"), "line1\nline2\r\t\u0001 \"q\" \\");

  const innerQuotes = parseBookTranslationAnswer(
    '{"translations":[{"id":"c0-b1","text":"he said "hi" now\nnext"}]}',
    ids,
  );
  assert.equal(innerQuotes.get("c0-b1"), "he said \"hi\" now\nnext");

  const evenBackslashes = parseBookTranslationAnswer(
    '{"translations":[{"id":"c0-b1","text":"before\\\\"after\nend"}]}',
    ids,
  );
  assert.equal(evenBackslashes.get("c0-b1"), "before\"after\nend");

  const trailingComma = parseBookTranslationAnswer('{"translations":[{"id":"c0-b1","text":"你好"},]}', ids);
  assert.equal(trailingComma.get("c0-b1"), "你好");

  const proseWithBrace = parseBookTranslationAnswer(
    '说明 {不是 JSON} 然后\n{"translations":[{"id":"c0-b1","text":"第一行\n第二行"}]}',
    ids,
  );
  assert.equal(proseWithBrace.get("c0-b1"), "第一行\n第二行");
});

test("translation parser accepts alternate rows and falls back to loose row harvesting", () => {
  const ids = ["c0-b1", "c0-b2"];
  const pairs = parseBookTranslationAnswer(
    '{"translations":[["c0-b1","你好"],["c0-b2","世界"],["unknown","忽略"]]}',
    ids,
  );
  assert.deepEqual([...pairs.entries()], [["c0-b1", "你好"], ["c0-b2", "世界"]]);

  const single = parseBookTranslationAnswer('{"id":"c0-b1","text":"单条"}', ["c0-b1"]);
  assert.equal(single.get("c0-b1"), "单条");
  assert.equal(parseBookTranslationAnswer('{"translations":{"c0-b1":{"foo":"bar"}}}', ids).size, 0);
  assert.equal(parseBookTranslationAnswer('{"translations":[{"id":"c0-b1","foo":"bar"}]}', ids).size, 0);
  assert.deepEqual([...parseBookTranslationAnswer('["你好",""]', ids).entries()], [["c0-b1", "你好"]]);
  assert.equal(
    parseBookTranslationAnswer('{"output":{"items":[{"id":"c0-b1","text":"嵌套"}]}}', ids).get("c0-b1"),
    "嵌套",
  );

  const looseQuotes = parseBookTranslationAnswer(
    String.raw`loose "id": "c0-b1", "text": "他说 \"你好\"", "note": "x" }`,
    ids,
  );
  assert.equal(looseQuotes.get("c0-b1"), '他说 "你好"');
  const looseInner = parseBookTranslationAnswer(String.raw`loose "id": "c0-b1", "text": "甲, "乙" 丙" }`, ids);
  assert.equal(looseInner.get("c0-b1"), '甲, "乙" 丙');
  assert.equal(parseBookTranslationAnswer('loose "id": "c0-b1", "text": "你好" }', ids).get("c0-b1"), "你好");
  assert.equal(parseBookTranslationAnswer(String.raw`loose "id": "c0-b1", "text": "bad \q escape" }`, ids).size, 0);
  assert.equal(parseBookTranslationAnswer('loose "id": "c0-b1", "text": "没有结尾"', ids).size, 0);
  const escapedId = parseBookTranslationAnswer(
    String.raw`loose "id": "c0-\u0062\u0031", "text": "解码" }, "id": "c0-\q", "text": "坏" }`,
    ids,
  );
  assert.deepEqual([...escapedId.entries()], [["c0-b1", "解码"]]);
});

test("source language detection distinguishes modern Chinese, English, German and classical Chinese", () => {
  assert.equal(detectSourceLanguage("今天我们去图书馆看书。这个周末的天气很好，适合出门。").language, "zh");
  assert.equal(detectSourceLanguage("The weather is good today and we will go to the library together.").language, "en");
  assert.equal(detectSourceLanguage("Der Bibliothekar ist nicht da und wir müssen auf die Straße gehen.").language, "de");
  // Classical Chinese is a manual style choice, not a separate detected language.
  assert.equal(detectSourceLanguage("学而时习之，不亦说乎？有朋自远方来，不亦乐乎？").language, "zh");
});

test("book-level language detection outvotes a large English license chapter", () => {
  const license = "The Project Gutenberg eBook of this ebook is for the use of anyone anywhere in the United States and most other parts of the world at no cost and with almost no restrictions whatsoever. You may copy it, give it away or re-use it under the terms of the Project Gutenberg License included with this ebook or online at www.gutenberg.org.";
  const chapters = [
    { title: "Project Gutenberg License", text: license },
    { title: "第一章", text: "道可道，非常道。名可名，非常名。" },
    { title: "第二章", text: "天下皆知美之为美，斯恶已；皆知善之为善，斯不善已。" },
    { title: "第三章", text: "不尚贤，使民不争；不贵难得之货，使民不为盗。" },
  ];
  assert.equal(detectBookLanguage(chapters).language, "zh");
});

test("translation prompt asks for stable IDs and target language", () => {
  const messages = buildBookTranslationMessages({
    blocks: [{ id: "c0-b1", source: "你好" }],
    direction: "zh-en",
    bookTitle: "测试书",
    chapterTitle: "第一章",
  });
  assert.match(messages[0].content, /中文.*English/);
  assert.match(messages[0].content, /正文引用标注和参考文献编号必须原样保留/);
  assert.match(messages[1].content, /c0-b1/);
  assert.match(messages[1].content, /"translations"/);
  const classical = buildBookTranslationMessages({
    blocks: [{ id: "c0-b1", source: "学而时习之" }],
    direction: "wenyan-zh",
  });
  assert.match(classical[0].content, /文言文/);
  assert.match(classical[0].content, /现代汉语/);
});

test("line alignment translates multiline blocks as stable line jobs", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-lines-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return {
        ok: true,
        answer: JSON.stringify({
          translations: [
            { id: "c0-b1-l1", text: "Hello" },
            { id: "c0-b1-l2", text: "World" },
            { id: "c0-b2", text: "Plain" },
          ],
        }),
      };
    },
  };
  const config = { id: "local", base: "http://127.0.0.1", model: "test", key: "" };
  const translator = createBookTranslator({ aiRuntime });
  const result = await translator.translateBook({
    chapters: [{ title: "", text: "hello\nworld\n\nplain", markdown: true }],
    translation: { direction: "zh-en", config, lineAlign: true },
    workRoot,
  });
  assert.equal(result.chapters[0].blocks[0].translation, "Hello\nWorld");
  assert.equal(result.chapters[0].blocks[1].translation, "Plain");
  assert.match(JSON.stringify(calls[0].messages), /逐行对齐/);
  assert.match(JSON.stringify(calls[0].messages), /c0-b1-l1/);
  compareLineAlignCacheKeys();
});

function compareLineAlignCacheKeys() {
  const blocks = [{ id: "c0-b1", source: "hello\nworld" }];
  assert.notEqual(
    translationCacheKey({ blocks, lineAlign: true }),
    translationCacheKey({ blocks, lineAlign: false }),
  );
}

test("book translator retries an empty thinking response once without reasoning", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-empty-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      if (calls.length === 1) return { ok: false, reason: "emptyanswer", received: true };
      return {
        ok: true,
        answer: JSON.stringify({
          translations: [
            { id: "c0-title", text: "Chapter" },
            { id: "c0-b1", text: "Hello" },
          ],
        }),
      };
    },
    abort: () => true,
  };
  try {
    const config = { id: "local", base: "http://127.0.0.1", model: "test", key: "", thinking: true, supportsThinking: true };
    const translator = createBookTranslator({ aiRuntime });
    const result = await translator.translateBook({
      chapters: [{ title: "Chapter", text: "Hello", markdown: false }],
      translation: { direction: "zh-en", config },
      workRoot,
    });
    assert.equal(result.stats.calls, 2);
    assert.equal(result.chapters[0].translatedTitle, "Chapter");
    assert.equal(result.chapters[0].blocks[0].translation, "Hello");
    assert.equal(calls[0].config.thinking, true);
    assert.equal(calls[1].config.thinking, false);
    assert.equal(calls[0].options.maxTokens, 24000);
    assert.equal(calls[1].options.maxTokens, 24000);
    assert.notEqual(calls[0].requestId, calls[1].requestId);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator retries a repetition transport failure without reasoning", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-repetition-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      if (calls.length === 1) {
        return { ok: false, reason: "http", message: "Provider finish_reason: repetition" };
      }
      return { ok: true, answer: echoTranslationAnswer(request) };
    },
    abort: () => true,
  };
  try {
    const translator = createBookTranslator({ aiRuntime });
    const result = await translator.translateBook({
      chapters: [{ title: "Chapter", text: "Hello", markdown: false }],
      translation: { direction: "zh-en", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "", thinking: true, supportsThinking: true } },
      workRoot,
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].config.thinking, false);
    assert.equal(result.chapters[0].blocks[0].translation, "译:c0-b1");
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator does not switch off reasoning for auth failures", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-auth-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return { ok: false, reason: "auth", message: "401 Unauthorized" };
    },
    abort: () => true,
  };
  try {
    const translator = createBookTranslator({ aiRuntime });
    await assert.rejects(
      () => translator.translateBook({
        chapters: [{ title: "Chapter", text: "Hello", markdown: false }],
        translation: { direction: "zh-en", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "", thinking: true, supportsThinking: true } },
        workRoot,
      }),
      /401/,
    );
    assert.equal(calls.length, 2);
    assert.equal(calls.every((request) => request.requestId.endsWith("-a")), true);
    assert.equal(calls.every((request) => request.config.thinking === true), true);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator packs larger chunks up to 40 blocks and 16000 chars", async () => {
  const cases = [
    {
      name: "block limit",
      paragraphs: Array.from({ length: 41 }, (_value, index) => `P${index + 1} text.`),
      expected: [40, 1],
    },
    {
      name: "char limit",
      paragraphs: Array.from({ length: 6 }, (_value, index) => String.fromCharCode(97 + index).repeat(3000)),
      expected: [5, 1],
    },
  ];
  for (const item of cases) {
    const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-pack-"));
    const chunkIds = [];
    const aiRuntime = {
      async stream(request) {
        const prompt = request.messages.map((message) => message.content).join("\n");
        const lines = prompt.split(/\r?\n/);
        const start = lines.findLastIndex((line) => line.trim() === "[");
        const rows = JSON.parse(lines.slice(start).join("\n").trim());
        chunkIds.push(rows.map((row) => row.id));
        return { ok: true, answer: echoTranslationAnswer(request) };
      },
      abort: () => true,
    };
    try {
      const translator = createBookTranslator({ aiRuntime });
      const result = await translator.translateBook({
        chapters: [{
          title: "",
          markdown: false,
          text: item.paragraphs.join("\n\n"),
        }],
        translation: {
          direction: "zh-en",
          config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" },
        },
        workRoot,
      });
      assert.deepEqual(chunkIds.map((ids) => ids.length), item.expected, item.name);
      assert.equal(result.stats.chunks, item.expected.length);
    } finally {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
  }
});

test("book translator reports partial translations as chunks complete", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-live-"));
  const seen = [];
  const paragraphs = Array.from({ length: 41 }, (_value, index) => `Paragraph ${index + 1}.`);
  const translator = createBookTranslator({
    aiRuntime: {
      async stream(request) {
        return { ok: true, answer: echoTranslationAnswer(request) };
      },
      abort: () => true,
    },
  });
  try {
    const result = await translator.translateBook({
      chapters: [{ title: "Chapter", markdown: false, text: paragraphs.join("\n\n") }],
      translation: {
        direction: "zh-en",
        config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" },
      },
      workRoot,
      onChunk: ({ done, total, ids, translations }) => {
        seen.push({
          done,
          total,
          ids: [...ids],
          size: translations.size,
          first: translations.get("c0-title"),
          firstBlock: translations.get("c0-b1"),
          last: translations.get(ids[ids.length - 1]),
        });
      },
    });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].done, 1);
    assert.equal(seen[0].total, 2);
    assert.equal(seen[0].ids.length, 40);
    assert.equal(seen[0].size, 40);
    assert.equal(seen[0].first, "译:c0-title");
    assert.equal(seen[0].firstBlock, "译:c0-b1");
    assert.equal(seen[1].done, 2);
    assert.equal(seen[1].ids.length, 2);
    assert.equal(seen[1].size, 42);
    assert.equal(seen[1].last, "译:c0-b41");
    assert.equal(result.chapters[0].blocks[40].translation, "译:c0-b41");
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator announces chapter starts and tags chunks with the chapter index", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-chapters-"));
  const paragraphs = Array.from({ length: 41 }, (_value, index) => `第一段 ${index + 1}.`);
  const starts = [];
  const chunkChapters = [];
  const translator = createBookTranslator({
    aiRuntime: {
      async stream(request) {
        return { ok: true, answer: echoTranslationAnswer(request) };
      },
      abort: () => true,
    },
  });
  try {
    await translator.translateBook({
      chapters: [
        { index: 0, title: "第一章", markdown: false, text: paragraphs.join("\n\n") },
        { index: 1, title: "第二章", markdown: false, text: "第二章正文。" },
      ],
      translation: {
        direction: "zh-en",
        config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" },
      },
      workRoot,
      onChapterStart: ({ chapterIndex, done, total }) => {
        starts.push({ chapterIndex, done, total });
      },
      onChunk: ({ chapterIndex, done, total }) => {
        chunkChapters.push({ chapterIndex, done, total });
      },
    });
    assert.deepEqual(starts, [
      { chapterIndex: 0, done: 0, total: 3 },
      { chapterIndex: 1, done: 2, total: 3 },
    ]);
    assert.deepEqual(chunkChapters, [
      { chapterIndex: 0, done: 1, total: 3 },
      { chapterIndex: 0, done: 2, total: 3 },
      { chapterIndex: 1, done: 3, total: 3 },
    ]);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator validates runtime, config, size limit and cancellation before calling the model", async () => {
  const missingRuntime = createBookTranslator({ aiRuntime: null });
  await assert.rejects(() => missingRuntime.translateBook({}), /需要桌面 AI 运行时/);

  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return { ok: true, answer: echoTranslationAnswer(request) };
    },
    abort: () => true,
  };
  const translator = createBookTranslator({ aiRuntime });
  await assert.rejects(
    () => translator.translateBook({
      chapters: [{ title: "Chapter", text: "Hello" }],
      translation: { direction: "zh-en", config: { id: "", base: "", model: "" } },
    }),
    /AI 还没配置好/,
  );
  await assert.rejects(
    () => translator.translateBook({
      chapters: [{ title: "Chapter", text: "a".repeat(1_200_001), markdown: false }],
      translation: { direction: "zh-en", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
    }),
    /超过翻译上限/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => translator.translateBook({
      chapters: [{ title: "Chapter", text: "Hello" }],
      translation: { direction: "zh-en", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
      signal: controller.signal,
    }),
    /已取消/,
  );
  assert.equal(calls.length, 0);
});

test("book translator accepts an explicit maxChars override for long books", async () => {
  const calls = [];
  const answer = JSON.stringify({ translations: [{ id: "c0-b1", text: "译文" }] });
  const translator = createBookTranslator({
    aiRuntime: {
      async stream(request) {
        calls.push(request);
        return { ok: true, answer };
      },
      abort: () => true,
    },
  });
  const config = { id: "local", base: "http://127.0.0.1", model: "test", key: "" };
  await assert.rejects(
    () => translator.translateBook({
      chapters: [{ title: "", markdown: false, text: "abcdef" }],
      translation: { direction: "zh-en", maxChars: 3, config },
    }),
    /上限 3 字/,
  );
  assert.equal(calls.length, 0, "limit rejection happens before model calls");

  const longText = "a".repeat(1_200_001);
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-max-"));
  try {
    const result = await translator.translateBook({
      chapters: [{ title: "", markdown: false, text: longText }],
      translation: { direction: "zh-en", maxChars: 2_000_000, config },
      workRoot,
    });
    assert.equal(calls.length, 1);
    assert.equal(result.stats.chars, longText.length);
    assert.equal(result.chapters[0].blocks[0].translation, "译文");
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator returns immediately when all blocks are source-only", async () => {
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return { ok: true, answer: echoTranslationAnswer(request) };
    },
    abort: () => true,
  };
  const translator = createBookTranslator({ aiRuntime });
  const result = await translator.translateBook({
    chapters: [{ title: "", markdown: true, text: "```js\nconst x = 1;\n```" }],
    translation: { direction: "en-zh", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
    workRoot: "",
  });
  assert.equal(calls.length, 0);
  assert.equal(result.stats.chunks, 0);
  assert.equal(result.stats.calls, 0);
  assert.equal(result.chapters[0].blocks[0].source, "```js\nconst x = 1;\n```");
  assert.equal(result.chapters[0].blocks[0].translation, undefined);
});

test("book translator keeps a successful result when the cache cannot be written", async () => {
  const cacheFile = path.join(os.tmpdir(), `qbr-translate-cache-file-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(cacheFile, "not a directory", "utf8");
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return { ok: true, answer: echoTranslationAnswer(request) };
    },
    abort: () => true,
  };
  try {
    const translator = createBookTranslator({ aiRuntime });
    const result = await translator.translateBook({
      chapters: [{ title: "Chapter", text: "Hello", markdown: false }],
      translation: { direction: "zh-en", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
      workRoot: cacheFile,
    });
    assert.equal(calls.length, 1);
    assert.equal(result.chapters[0].blocks[0].translation, "译:c0-b1");
  } finally {
    fs.rmSync(cacheFile, { force: true });
  }
});

test("book translator resumes from the cached first chunk after a later chunk fails", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-resume-fail-"));
  const config = { id: "local", base: "http://127.0.0.1", model: "test", key: "" };
  const paragraphs = Array.from({ length: 41 }, (_value, index) => `Paragraph ${index + 1} text.`);
  const chapters = [{ title: "Chapter", text: paragraphs.join("\n\n"), markdown: false }];
  let firstCalls = 0;
  const firstRuntime = {
    async stream(request) {
      firstCalls += 1;
      if (firstCalls === 1) return { ok: true, answer: echoTranslationAnswer(request) };
      return { ok: false, reason: "auth", message: "401 Unauthorized" };
    },
    abort: () => true,
  };
  try {
    const first = createBookTranslator({ aiRuntime: firstRuntime });
    await assert.rejects(
      () => first.translateBook({ chapters, translation: { direction: "zh-en", config }, workRoot }),
      /401/,
    );
    assert.equal(firstCalls, 3, "first chunk succeeds; second chunk retries twice and fails");
    const secondCalls = [];
    const secondRuntime = {
      async stream(request) {
        secondCalls.push(request);
        return { ok: true, answer: echoTranslationAnswer(request) };
      },
      abort: () => true,
    };
    const second = createBookTranslator({ aiRuntime: secondRuntime });
    const resumed = await second.translateBook({ chapters, translation: { direction: "zh-en", config }, workRoot });
    assert.equal(resumed.stats.cachedChunks, 1);
    assert.equal(resumed.stats.calls, 1);
    assert.equal(secondCalls.length, 1);
    assert.equal(resumed.chapters[0].translatedTitle, "译:c0-title");
    assert.equal(resumed.chapters[0].blocks.every((block) => block.translation === `译:${block.id}`), true);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator reports a readable error when both attempts return no text", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-empty2-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return { ok: false, reason: "emptyanswer", received: true };
    },
    abort: () => true,
  };
  try {
    const translator = createBookTranslator({ aiRuntime });
    await assert.rejects(
      () => translator.translateBook({
        chapters: [{ title: "Chapter", text: "Hello", markdown: false }],
        translation: { direction: "zh-en", config: { id: "local", base: "http://127.0.0.1", model: "test", key: "" } },
        workRoot,
      }),
      /思考过程.*正文/,
    );
    assert.equal(calls.length, 4);
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});

test("book translator caches chunks and resumes without another model call", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-translate-"));
  const calls = [];
  const aiRuntime = {
    async stream(request) {
      calls.push(request);
      return {
        ok: true,
        answer: JSON.stringify({
          translations: [
            { id: "c0-title", text: "Chapter" },
            { id: "c0-b1", text: "Hello" },
            { id: "c0-b2", text: "World" },
          ],
        }),
      };
    },
  };
  const config = { id: "local", base: "http://127.0.0.1", model: "test", key: "" };
  const translation = { direction: "zh-en", config, bookTitle: "T", glossary: "你好=Hello" };
  const chapters = [{ title: "Chapter", text: "你好\n\n世界", markdown: false }];
  const translator = createBookTranslator({ aiRuntime });
  const first = await translator.translateBook({ chapters, translation, workRoot });
  assert.equal(first.stats.calls, 1);
  assert.equal(first.chapters[0].translatedTitle, "Chapter");
  assert.equal(first.chapters[0].blocks[0].translation, "Hello");
  assert.equal(first.chapters[0].blocks[1].translation, "World");
  assert.match(JSON.stringify(calls[0].messages), /你好 → Hello/);
  assert.match(translationCacheKey({ blocks: [{ id: "c0-b1", source: "你好" }], direction: "zh-en", model: "test", configId: "local", base: "http://local" }), /^[a-f0-9]{40}$/);
  const second = await translator.translateBook({ chapters, translation, workRoot });
  assert.equal(second.stats.calls, 0);
  assert.equal(calls.length, 1);
  fs.rmSync(workRoot, { recursive: true, force: true });
});
