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
  assert.match(CITATION_PLAN_SYSTEM_PROMPT, /marker 必须是该 block 文本中逐字连续出现的子串/);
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
