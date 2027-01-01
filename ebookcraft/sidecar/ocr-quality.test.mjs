import assert from "node:assert/strict";
import test from "node:test";

import {
  autoTierAcceptance,
  evaluateEquation,
  evaluateOcrQuality,
  pickBestAutoTrial,
  selectOcrSamplePages,
} from "./ocr-quality.mjs";

function textBlocks(page, text, count = 1) {
  return Array.from({ length: count }, (_value, index) => ({
    type: "text",
    page_idx: page - 1,
    text: index === 0 ? text : `补充段落${index}：这是一段用于测试的文字内容，用来模拟正常识别出的正文。`,
  }));
}

const CLEAN_TEXT =
  "这是一页用于测试 OCR 质量评估的正文内容，包含足够多的文字，用于判断有效字符比例、文字覆盖率以及版面是否合理。" +
  "The quick brown fox jumps over the lazy dog. 1234567890 正文继续延伸，确保页面不会被判定为文字过少。";

test("clean sampled pages pass the flash tier threshold", () => {
  const content = [
    ...textBlocks(1, CLEAN_TEXT),
    ...textBlocks(2, CLEAN_TEXT),
    ...textBlocks(3, CLEAN_TEXT),
  ];
  const quality = evaluateOcrQuality({ content, pages: [1, 2, 3] });
  assert.equal(quality.grade, "good");
  assert.ok(quality.score >= 88, `score ${quality.score}`);
  assert.equal(quality.metrics.readablePages, 3);
  assert.equal(quality.metrics.emptyEquations, 0);
  assert.equal(autoTierAcceptance("flash", quality).accepted, true);
  assert.deepEqual(quality.reasons, []);
});

test("empty and malformed equation blocks lower structure quality", () => {
  const emptyQuality = evaluateOcrQuality({
    pages: [1],
    content: [
      ...textBlocks(1, CLEAN_TEXT),
      { type: "equation", page_idx: 0, text: "" },
    ],
  });
  assert.equal(emptyQuality.metrics.emptyEquations, 1);
  assert.equal(emptyQuality.metrics.structureScore, 0);
  assert.equal(autoTierAcceptance("flash", emptyQuality).accepted, false);
  assert.equal(autoTierAcceptance("basic", emptyQuality).accepted, false);
  assert.equal(autoTierAcceptance("standard", emptyQuality).accepted, false);
  assert.ok(emptyQuality.reasons.some((reason) => /空公式块/.test(reason)));

  const badFormula = "\\left[ \\int_{a}^{b} \\Psi dx = \\left\\{ \uFFFD?时刻概率 \\right\\} \\right]";
  const badQuality = evaluateOcrQuality({
    pages: [1],
    content: [
      ...textBlocks(1, CLEAN_TEXT),
      { type: "equation", page_idx: 0, text: badFormula },
    ],
  });
  assert.equal(badQuality.metrics.malformedEquations, 1);
  assert.ok(badQuality.metrics.equationQuality < 0.6);
  assert.equal(autoTierAcceptance("basic", badQuality).accepted, false);
  assert.ok(badQuality.reasons.some((reason) => /公式语法异常/.test(reason)));

  const goodFormula =
    "\\boxed{\\int_{a}^{b} \\left| \\Psi(x,t) \\right| \\mathrm{d}x = \\left\\{ \\text{发现粒子的概率} \\right\\}}\\tag{1.3}";
  assert.ok(evaluateEquation(goodFormula).score >= 0.99);
  const goodQuality = evaluateOcrQuality({
    pages: [1],
    content: [
      ...textBlocks(1, CLEAN_TEXT),
      { type: "equation", page_idx: 0, text: goodFormula },
    ],
  });
  assert.equal(goodQuality.metrics.equationQuality, 1);
  assert.equal(autoTierAcceptance("standard", goodQuality).accepted, true);
  assert.equal(autoTierAcceptance("flash", goodQuality).accepted, true);
});

test("garbage characters, fragmented blocks, tables and missing pages are penalized", () => {
  const garbageQuality = evaluateOcrQuality({
    pages: [1],
    content: [
      {
        type: "text",
        page_idx: 0,
        text: "\uFFFD\uFFFD\uFFFD\uFFFD \u0001\u0002 ███ ◇◇◇ abc \uFFFD",
      },
      ...textBlocks(1, CLEAN_TEXT),
    ],
  });
  assert.ok(garbageQuality.metrics.garbageChars >= 5);
  assert.ok(garbageQuality.metrics.noiseScore < 85);
  assert.equal(autoTierAcceptance("basic", garbageQuality).accepted, false);

  const fragmented = [
    ...Array.from({ length: 8 }, (_value, index) => ({
      type: "text",
      page_idx: 0,
      text: String.fromCharCode(97 + index),
    })),
  ];
  const fragmentedQuality = evaluateOcrQuality({
    pages: [1],
    content: fragmented,
  });
  assert.ok(fragmentedQuality.metrics.fragmentationScore < 60);
  assert.equal(autoTierAcceptance("basic", fragmentedQuality).accepted, false);
  assert.ok(fragmentedQuality.reasons.some((reason) => /碎片化/.test(reason)));

  const tableQuality = evaluateOcrQuality({
    pages: [1],
    content: [
      ...textBlocks(1, CLEAN_TEXT),
      { type: "table", page_idx: 0, table_body: "<table></table>" },
    ],
  });
  assert.equal(tableQuality.metrics.badTables, 1);
  assert.ok(tableQuality.metrics.structureScore < 100);

  const missingQuality = evaluateOcrQuality({
    pages: [1, 2, 3],
    content: [...textBlocks(1, CLEAN_TEXT)],
  });
  assert.equal(missingQuality.metrics.missingPages, 2);
  assert.equal(missingQuality.metrics.readablePages, 1);
  assert.equal(missingQuality.score, 0);
  assert.ok(missingQuality.reasons.some((reason) => /没有识别结果/.test(reason)));
});

test("image-only cover pages are excluded from the median score", () => {
  const content = [
    { type: "image", page_idx: 0, img_path: "cover.jpg" },
    ...textBlocks(2, CLEAN_TEXT),
    ...textBlocks(3, CLEAN_TEXT),
  ];
  const quality = evaluateOcrQuality({ content, pages: [1, 2, 3] });
  assert.equal(quality.metrics.nonTextPages, 1);
  assert.equal(quality.metrics.readablePages, 2);
  assert.ok(quality.score >= 88);
  assert.equal(autoTierAcceptance("flash", quality).accepted, true);
});

test("selectOcrSamplePages samples an early window and respects explicit ranges", () => {
  assert.deepEqual(
    selectOcrSamplePages({ totalPages: 300, maxPages: 3 }),
    [1, 16, 30],
  );
  assert.deepEqual(selectOcrSamplePages({ totalPages: 5, maxPages: 3 }), [1, 3, 5]);
  assert.deepEqual(selectOcrSamplePages({ totalPages: 3, maxPages: 3 }), [1, 2, 3]);
  assert.deepEqual(
    selectOcrSamplePages({
      totalPages: 100,
      requestedPages: [10, 11, 12, 13, 14],
      maxPages: 3,
    }),
    [10, 12, 14],
  );
  assert.deepEqual(selectOcrSamplePages({ totalPages: 0, maxPages: 3 }), []);
});

test("auto tier policy picks the cheapest accepted tier and falls back by score", () => {
  const perfect = { score: 100, metrics: { readablePages: 2, structureScore: 100, coverageScore: 100, noiseScore: 100, proseScore: 100 } };
  assert.equal(autoTierAcceptance("flash", perfect).accepted, true);
  const badStructure = {
    score: 85,
    metrics: { ...perfect.metrics, structureScore: 40 },
  };
  const rejected = autoTierAcceptance("basic", badStructure);
  assert.equal(rejected.accepted, false);
  assert.ok(rejected.reasons.some((reason) => /结构/.test(reason)));
  assert.equal(autoTierAcceptance("unknown", perfect).accepted, false);

  const trials = [
    { tier: "flash", ok: true, quality: { score: 70 } },
    { tier: "basic", ok: true, quality: { score: 82 } },
    { tier: "standard", ok: true, quality: { score: 82 } },
    { tier: "advanced", ok: false, error: "failed" },
  ];
  assert.equal(pickBestAutoTrial(trials).tier, "basic");
  assert.equal(pickBestAutoTrial([{ tier: "flash", ok: false }]), null);
});
