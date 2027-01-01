import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CITATION_PLAN_SYSTEM_PROMPT, enhanceCitationLinksWithAI } from "../src/main/citation-ai.js";

function freshChapters() {
  return [
    {
      title: "Introduction",
      html: [
        "<h1>Introduction</h1>",
        "<p>Recent work (Smith et al., 2020) and (Jones &amp; Lee, 2019) shows results. Later (Smith et al., 2020) agrees; interval [0,1] stays.</p>",
        '<div class="qbr-translation"><p>近期研究（Smith et al., 2020）表明结果。</p></div>',
      ].join(""),
    },
    {
      title: "References",
      html: [
        "<h1>References</h1>",
        "<p>Smith, J., Doe, A., &amp; Roe, B. (2020). A study. Journal.</p>",
        "<p>Jones, K., &amp; Lee, M. (2019). Another study. Journal.</p>",
      ].join(""),
    },
  ];
}

test("AI citation fallback asks for a strict verified block mapping and applies author-year links", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-citation-ai-"));
  const requests = [];
  let calls = 0;
  const aiRuntime = {
    abort() {},
    async stream(request) {
      calls += 1;
      requests.push(request);
      const payload = JSON.parse(request.messages[1].content);
      const smithRef = payload.referenceBlocks.find((block) => block.text.startsWith("Smith, J."));
      const jonesRef = payload.referenceBlocks.find((block) => block.text.startsWith("Jones, K."));
      const source = payload.bodyBlocks.find((block) => block.text.startsWith("Recent work"));
      const translation = payload.bodyBlocks.find((block) => block.text.startsWith("近期研究"));
      assert.ok(smithRef && jonesRef && source && translation);
      return {
        ok: true,
        answer: [
          "```json",
          JSON.stringify({
            references: [
              { block: smithRef.id, label: "Smith et al., 2020" },
              { block: jonesRef.id, label: "Jones & Lee, 2019" },
            ],
            citations: [
              { block: source.id, marker: "(Smith et al., 2020)", target: smithRef.id },
              { block: source.id, marker: "(Jones & Lee, 2019)", target: jonesRef.id },
              { block: source.id, marker: "2020", target: smithRef.id },
              { block: source.id, marker: "(Not present, 2020)", target: smithRef.id },
              { block: translation.id, marker: "（Smith et al., 2020）", target: smithRef.id },
            ],
          }),
          "```",
        ].join("\n"),
      };
    },
  };
  const chapters = freshChapters();
  const result = await enhanceCitationLinksWithAI({
    chapters,
    referenceIndex: 1,
    aiRuntime,
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
    workRoot,
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 1);
  assert.equal(requests[0].messages[0].content, CITATION_PLAN_SYSTEM_PROMPT);
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /只能使用输入中出现的 block id/);
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /marker 必须是该 block text 中逐字连续出现的子串/);
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /宁可少链接，也不要错链接/);
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /"references":\[\{"block"/);
  const sourceHtml = chapters[0].html;
  assert.match(
    sourceHtml,
    /Recent work <a id="cite-ai-1" class="qbr-citation" href="chapter-002\.xhtml#ref-ai-1">\(Smith et al\., 2020\)<\/a> and <a id="cite-ai-2" class="qbr-citation" href="chapter-002\.xhtml#ref-ai-2">\(Jones &amp; Lee, 2019\)<\/a> shows results\./,
  );
  assert.match(sourceHtml, /Later <a class="qbr-citation" href="chapter-002\.xhtml#ref-ai-1">\(Smith et al\., 2020\)<\/a> agrees/);
  assert.match(sourceHtml, /interval \[0,1\] stays\./);
  assert.ok(!/>2020<\/a>/.test(sourceHtml), "bare years are never linked");
  assert.match(sourceHtml, /近期研究<a class="qbr-citation" href="chapter-002\.xhtml#ref-ai-1">（Smith et al\., 2020）<\/a>表明结果/);
  const refs = chapters[1].html;
  assert.match(refs, /<p id="ref-ai-1">Smith, J\., Doe, A\., &amp; Roe, B\. \(2020\)\. A study\. Journal\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-ai-1" aria-label="返回正文">↩<\/a><\/p>/);
  assert.match(refs, /<p id="ref-ai-2">Jones, K\., &amp; Lee, M\. \(2019\)\. Another study\. Journal\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-ai-2" aria-label="返回正文">↩<\/a><\/p>/);

  const cachedChapters = freshChapters();
  const second = await enhanceCitationLinksWithAI({
    chapters: cachedChapters,
    referenceIndex: 1,
    aiRuntime,
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
    workRoot,
  });
  assert.equal(calls, 1, "same block input is served from the local plan cache");
  assert.equal(second.citations, result.citations);
  assert.equal(cachedChapters[1].html, refs);
});

test("AI citation resolver handles annotated superscripts, multi-target ranges and OCR-corrupted markers", async () => {
  const chapters = [
    {
      title: "Body",
      html: [
        "<p>Sup<sup>1–2</sup> and adjacent [1], [2] plus range [1ś2]. Unit 2.3 µm<sup>2</sup> stays.</p>",
      ].join(""),
    },
    {
      title: "REFERENCES",
      html: [
        '<ol start="1"><li>First reference.</li><li>Second reference.</li><li>Unused reference.</li></ol>',
        "<p>Author biography is not a reference.</p>",
      ].join(""),
    },
  ];
  let requestSeen = null;
  const aiRuntime = {
    abort() {},
    async stream(request) {
      requestSeen = request;
      const payload = JSON.parse(request.messages[1].content);
      const refs = payload.referenceBlocks;
      const first = refs.find((block) => block.text.startsWith("First reference"));
      const second = refs.find((block) => block.text.startsWith("Second reference"));
      const third = refs.find((block) => block.text.startsWith("Unused reference"));
      const body = payload.bodyBlocks.find((block) => block.text.startsWith("Sup"));
      assert.ok(first && second && third && body);
      assert.equal(first.number, 1, "ordered-list reference numbers are passed as structural metadata");
      assert.equal(second.number, 2);
      return {
        ok: true,
        answer: JSON.stringify({
          references: [
            { block: first.id, label: "1" },
            { block: second.id, label: "2" },
            { block: third.id, label: "3" },
          ],
          citations: [
            { block: body.id, marker: "^{1–2}", targets: [first.id, second.id] },
            { block: body.id, marker: "[1]", targets: [first.id] },
            { block: body.id, marker: "[2]", targets: [second.id] },
            { block: body.id, marker: "[1ś2]", targets: [first.id, second.id] },
          ],
        }),
      };
    },
  };
  const result = await enhanceCitationLinksWithAI({
    chapters,
    referenceIndex: 1,
    aiRuntime,
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
  });
  assert.equal(result.ok, true);
  assert.equal(requestSeen.messages[0].content, CITATION_PLAN_SYSTEM_PROMPT);
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /相邻的 \[1\], \[2\] 是两个独立 marker/);
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /targets 数组列出该 marker 引用的所有参考文献 block id/);
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /单位上标/);
  assert.equal(result.referencesIdentified, 3);
  assert.equal(result.references, 2, "only cited reference entries are anchored");
  const html = chapters[0].html;
  assert.match(
    html,
    /Sup<sup><a id="cite-ai-1" class="qbr-citation" href="chapter-002\.xhtml#ref-ai-1">1<\/a>–<a id="cite-ai-2" class="qbr-citation" href="chapter-002\.xhtml#ref-ai-2">2<\/a><\/sup>/,
  );
  assert.match(html, /adjacent <a class="qbr-citation" href="chapter-002\.xhtml#ref-ai-1">\[1\]<\/a>, <a class="qbr-citation" href="chapter-002\.xhtml#ref-ai-2">\[2\]<\/a>/);
  assert.match(html, /range <span class="qbr-citation-group">\[<a class="qbr-citation" href="chapter-002\.xhtml#ref-ai-1">1<\/a>ś<a class="qbr-citation" href="chapter-002\.xhtml#ref-ai-2">2<\/a>\]<\/span>/);
  assert.match(html, /Unit 2\.3 µm<sup>2<\/sup> stays\./, "unit exponent is not linked");
  const refs = chapters[1].html;
  assert.match(refs, /<li id="ref-ai-1">First reference\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-ai-1" aria-label="返回正文">↩<\/a><\/li>/);
  assert.match(refs, /<li id="ref-ai-2">Second reference\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-ai-2" aria-label="返回正文">↩<\/a><\/li>/);
  assert.match(refs, /<li>Unused reference\.<\/li>/, "uncited reference entries are not modified");
  assert.match(refs, /<p>Author biography is not a reference\.<\/p>/);
});

test("AI citation resolver links footnote markers structurally after citation overrides", async () => {
  const { linkFootnoteMarkers } = await import("../src/shared/reference-links.js");
  const chapters = [
    {
      title: "Article",
      html: '<p>Text<sup>1</sup>.</p><blockquote><p><sup>1</sup>Footnote body.</p></blockquote>',
    },
  ];
  const result = linkFootnoteMarkers(chapters);
  assert.equal(result.markers, 1);
  assert.match(chapters[0].html, /Text<a id="fn-cite-1" class="qbr-noteref" epub:type="noteref" href="chapter-001\.xhtml#fn-1"><sup>1<\/sup><\/a>/);
  assert.match(chapters[0].html, /<blockquote id="fn-1"><p><sup>1<\/sup>Footnote body\.<a class="qbr-backlink" href="chapter-001\.xhtml#fn-cite-1" aria-label="返回正文">↩<\/a><\/p><\/blockquote>/);
});

test("AI citation fallback rejects conflicting or hallucinated mappings without touching text", async () => {
  const chapters = freshChapters();
  const before = chapters.map((chapter) => chapter.html);
  const aiRuntime = {
    async stream(request) {
      const payload = JSON.parse(request.messages[1].content);
      const smithRef = payload.referenceBlocks.find((block) => block.text.startsWith("Smith, J."));
      const jonesRef = payload.referenceBlocks.find((block) => block.text.startsWith("Jones, K."));
      const source = payload.bodyBlocks.find((block) => block.text.startsWith("Recent work"));
      return {
        ok: true,
        answer: JSON.stringify({
          references: [
            { block: smithRef.id, label: "Smith" },
            { block: jonesRef.id, label: "Jones" },
            { block: "missing-ref", label: "Unknown" },
          ],
          citations: [
            { block: source.id, marker: "(Smith et al., 2020)", target: smithRef.id },
            { block: source.id, marker: "(Smith et al., 2020)", target: jonesRef.id },
            { block: source.id, marker: "(Fake, 2021)", target: smithRef.id },
            { block: "missing-body", marker: "(Smith et al., 2020)", target: smithRef.id },
          ],
        }),
      };
    },
  };
  const result = await enhanceCitationLinksWithAI({
    chapters,
    referenceIndex: 1,
    aiRuntime,
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
  });
  assert.equal(result.ok, false);
  assert.ok(result.warnings.some((warning) => /no verifiable citation markers/i.test(warning)));
  assert.deepEqual(chapters.map((chapter) => chapter.html), before);
});

test("AI citation fallback handles invalid JSON and request failures without breaking the build", async () => {
  const chapters = freshChapters();
  const before = chapters.map((chapter) => chapter.html);
  const invalid = await enhanceCitationLinksWithAI({
    chapters,
    referenceIndex: 1,
    aiRuntime: { stream: async () => ({ ok: true, answer: "this is not JSON" }) },
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.warnings.some((warning) => /invalid JSON|no JSON/i.test(warning)));
  assert.deepEqual(chapters.map((chapter) => chapter.html), before);

  const failed = await enhanceCitationLinksWithAI({
    chapters,
    referenceIndex: 1,
    aiRuntime: { stream: async () => ({ ok: false, reason: "network", message: "offline" }) },
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
  });
  assert.equal(failed.ok, false);
  assert.ok(failed.warnings.some((warning) => /request failed/i.test(warning)));
  assert.deepEqual(chapters.map((chapter) => chapter.html), before);
});

test("AI citation resolver handles parenthesized reference numbers for multi-target superscripts", async () => {
  const chapters = [
    { title: "Body", html: "<p>Result<sup>1–2</sup> is cited.</p>" },
    {
      title: "References",
      html: "<p>(1) First reference.</p><p>(2) Second reference.</p>",
    },
  ];
  const aiRuntime = {
    abort() {},
    async stream(request) {
      const payload = JSON.parse(request.messages[1].content);
      const first = payload.referenceBlocks.find((block) => block.text.startsWith("(1) First"));
      const second = payload.referenceBlocks.find((block) => block.text.startsWith("(2) Second"));
      const body = payload.bodyBlocks.find((block) => block.text.startsWith("Result"));
      assert.ok(first && second && body);
      assert.match(body.text, /\^\{1–2\}/);
      return {
        ok: true,
        answer: JSON.stringify({
          references: [
            { block: first.id, label: "(1)" },
            { block: second.id, label: "(2)" },
          ],
          citations: [{ block: body.id, marker: "^{1–2}", targets: [first.id, second.id] }],
        }),
      };
    },
  };
  const result = await enhanceCitationLinksWithAI({
    chapters,
    referenceIndex: 1,
    aiRuntime,
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
  });
  assert.equal(result.ok, true);
  assert.match(
    chapters[0].html,
    /Result<sup><a id="cite-ai-1" class="qbr-citation" href="chapter-002\.xhtml#ref-ai-1">1<\/a>–<a id="cite-ai-2" class="qbr-citation" href="chapter-002\.xhtml#ref-ai-2">2<\/a><\/sup> is cited\./,
  );
  assert.match(chapters[1].html, /<p id="ref-ai-1">\(1\) First reference\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-ai-1" aria-label="返回正文">↩<\/a><\/p>/);
  assert.match(chapters[1].html, /<p id="ref-ai-2">\(2\) Second reference\.<a class="qbr-citation-back" href="chapter-001\.xhtml#cite-ai-2" aria-label="返回正文">↩<\/a><\/p>/);
});

test("AI citation resolver rejects partial plans when any chunk request fails", async () => {
  const paragraphs = Array.from({ length: 35 }, (_value, index) => (
    `<p>Block ${index + 1} cites [1].</p>`
  )).join("");
  const chapters = [
    { title: "Body", html: paragraphs },
    { title: "References", html: "<p>1] First reference.</p>" },
  ];
  const before = chapters.map((chapter) => chapter.html);
  let calls = 0;
  const aiRuntime = {
    abort() {},
    async stream(request) {
      calls += 1;
      const payload = JSON.parse(request.messages[1].content);
      const refBlock = payload.referenceBlocks.find((block) => block.text.startsWith("1] First"));
      if (calls === 2) return { ok: false, reason: "network", message: "offline" };
      const bodyBlock = payload.bodyBlocks.find((block) => block.text.startsWith("Block 1 "));
      assert.ok(refBlock && bodyBlock);
      return {
        ok: true,
        answer: JSON.stringify({
          references: [{ block: refBlock.id, label: "1" }],
          citations: [{ block: bodyBlock.id, marker: "[1]", targets: [refBlock.id] }],
        }),
      };
    },
  };
  const result = await enhanceCitationLinksWithAI({
    chapters,
    referenceIndex: 1,
    aiRuntime,
    config: { id: "test", base: "http://local", model: "test-model", key: "" },
  });
  assert.equal(calls, 2, "a 35-block body spans two chunks");
  assert.equal(result.ok, false);
  assert.ok(result.warnings.some((warning) => /request failed/i.test(warning)));
  assert.deepEqual(chapters.map((chapter) => chapter.html), before, "partial AI plans are not applied");
});
