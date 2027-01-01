// Reference-free OCR quality evaluation for EbookCraft's auto OCR tier.
//
// A small sample of early pages is OCR'd with candidate tiers. These metrics
// score the resulting MinerU content_list output (prose noise, equation/table
// integrity, fragmentation and text coverage) without targeting any book or
// language. The auto policy then picks the cheapest tier that clears its quality
// bar, escalating only when the sampled output is visibly deficient.

export const OCR_TIER_SEQUENCE = ["flash", "basic", "standard", "advanced"];

// Thresholds are 0-100 component scores (see evaluateOcrQuality). flash is
// intentionally strict: it is chosen only for very clean, simple pages. basic
// is the normal balance point; standard/advanced cover formula-heavy or poor
// scans and only run when cheaper tiers miss their thresholds.
export const OCR_AUTO_THRESHOLDS = {
  flash: { score: 88, structure: 95, coverage: 70, noise: 90, prose: 88 },
  basic: { score: 80, structure: 78, coverage: 65, noise: 85, prose: 80 },
  standard: { score: 70, structure: 55, coverage: 55, noise: 75, prose: 70 },
  advanced: { score: 55, structure: 20, coverage: 35, noise: 55, prose: 55 },
};

export const DEFAULT_AUTO_SAMPLE_PAGES = 3;
export const MAX_AUTO_SAMPLE_PAGES = 8;

const GARBAGE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd\ue000-\uf8ff]/g;
const CJK_OR_KANA_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g;
const LATEX_TEXT_COMMANDS = [
  "text",
  "textrm",
  "textbf",
  "textit",
  "textnormal",
  "mbox",
  "hbox",
  "operatorname",
  "mathrm",
  "mathbf",
  "mathit",
  "mathsf",
  "mathtt",
];
const LATEX_TEXT_RE = new RegExp(
  `\\\\(?:${LATEX_TEXT_COMMANDS.join("|")})\\s*\\{[^{}]*\\}`,
  "g",
);

function clamp(value, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value));
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function nonWhitespaceLength(value) {
  return String(value ?? "").replace(/\s+/g, "").length;
}

function arrayToString(value) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? "")).filter(Boolean).join("\n");
  return String(value ?? "");
}

function listItemsText(value) {
  if (!Array.isArray(value)) return String(value ?? "");
  return value.map((item) => String(item ?? "").replace(/^\s*[-*+]\s*/, "")).join("\n");
}

export function stripInlineMath(text) {
  return String(text ?? "")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\$[^$\n]+\$/g, " ")
    .replace(/\\\([\s\S]*?\\\)/g, " ")
    .replace(/\\\[[\s\S]*?\\\]/g, " ");
}

function latexTextRemoved(text) {
  let value = String(text ?? "");
  for (let index = 0; index < 6; index += 1) {
    const next = value.replace(LATEX_TEXT_RE, " ");
    if (next === value) break;
    value = next;
  }
  return value;
}

export function evaluateEquation(raw) {
  const source = String(raw ?? "").trim();
  if (!source) return { score: 0, issues: ["empty"] };
  const issues = [];
  let score = 1;
  const withoutText = latexTextRemoved(source);
  const cjk = (withoutText.match(CJK_OR_KANA_RE) || []).length;
  if (cjk > 0) {
    score -= Math.min(0.65, 0.25 + cjk * 0.02);
    issues.push("unwrapped-prose");
  }
  const bad = (source.match(GARBAGE_RE) || []).length;
  if (bad > 0) {
    score -= Math.min(0.6, 0.25 + bad * 0.1);
    issues.push("bad-chars");
  }
  const unescaped = source.replace(/\\[{}]/g, "");
  const open = (unescaped.match(/\{/g) || []).length;
  const close = (unescaped.match(/\}/g) || []).length;
  if (open !== close) {
    score -= Math.min(0.4, Math.abs(open - close) * 0.15);
    issues.push("braces");
  }
  const left = (source.match(/\\left(?![A-Za-z])/g) || []).length;
  const right = (source.match(/\\right(?![A-Za-z])/g) || []).length;
  if (left !== right) {
    score -= Math.min(0.3, Math.abs(left - right) * 0.15);
    issues.push("left-right");
  }
  const dollars = (source.match(/\$/g) || []).length;
  if (dollars % 2 === 1) {
    score -= 0.15;
    issues.push("dollars");
  }
  return { score: clamp(score, 0, 1), issues };
}

function evaluateTable(block) {
  const body = String(block?.table_body ?? block?.content ?? "").trim();
  if (!body) return { score: 0, issue: "empty" };
  const rows = (body.match(/<tr\b/gi) || []).length;
  const cells = (body.match(/<t[dh]\b/gi) || []).length;
  if (!rows || !cells) return { score: 0.4, issue: "structure" };
  if ((body.match(GARBAGE_RE) || []).length > 0) {
    return { score: 0.5, issue: "bad-chars" };
  }
  return { score: 1, issue: "" };
}

function proseBlockText(block) {
  if (!block || typeof block !== "object") return "";
  const type = String(block.type || "");
  if (type === "text" || type === "header" || type === "aside_text" || type === "page_footnote" || type === "footer") {
    return String(block.text ?? block.content ?? "");
  }
  if (type === "list") return listItemsText(block.list_items ?? block.content ?? "");
  if (type === "index") return listItemsText(block.list_items ?? "");
  if (type === "code") return String(block.code_body ?? block.text ?? block.content ?? "");
  if (type === "image" || type === "chart") {
    return [
      arrayToString(block.image_caption ?? block.chart_caption),
      arrayToString(block.image_footnote ?? block.chart_footnote),
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (type === "table") {
    return arrayToString(block.table_caption) + "\n" + arrayToString(block.table_footnote);
  }
  return "";
}

function tablePlainText(block) {
  return String(block?.table_body ?? block?.content ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function proseStats(raw) {
  const stripped = stripInlineMath(raw);
  const garbage = (stripped.match(GARBAGE_RE) || []).length;
  const cleaned = stripped.replace(GARBAGE_RE, "");
  const letters = (cleaned.match(/\p{L}/gu) || []).length;
  const numbers = (cleaned.match(/\p{N}/gu) || []).length;
  const symbols = (cleaned.match(/\p{S}/gu) || []).length;
  const measured = letters + numbers + symbols + garbage;
  return {
    rawChars: nonWhitespaceLength(raw),
    textChars: nonWhitespaceLength(cleaned),
    letters,
    numbers,
    symbols,
    garbage,
    measured,
    validRatio: measured > 0 ? (letters + numbers) / measured : 0,
  };
}

function analyzePage(blocks, page) {
  if (!blocks.length) {
    return {
      page,
      missing: true,
      nonText: false,
      score: 0,
      reasons: ["无识别结果"],
      metrics: {
        proseScore: 0,
        noiseScore: 0,
        structureScore: 0,
        coverageScore: 0,
        fragmentationScore: 0,
        equationQuality: 0,
        tableQuality: 0,
        equations: 0,
        emptyEquations: 0,
        malformedEquations: 0,
        tables: 0,
        badTables: 0,
        garbageChars: 0,
        rawChars: 0,
        letters: 0,
        numbers: 0,
        measured: 0,
        textBlocks: 0,
        tinyBlocks: 0,
        headings: 0,
        images: 0,
      },
    };
  }
  const proseParts = [];
  const textBlockLengths = [];
  const equationTexts = [];
  const tableBlocks = [];
  let codeBlocks = 0;
  let imageCount = 0;
  let headings = 0;
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (Number(block.text_level) > 0) headings += 1;
    const type = String(block.type || "");
    if (type === "equation" || type === "interline_equation") {
      equationTexts.push(String(block.text ?? block.content ?? "").trim());
      continue;
    }
    if (type === "table") {
      tableBlocks.push(block);
      const caption = proseBlockText(block);
      if (caption.trim()) proseParts.push(caption);
      continue;
    }
    if (type === "image" || type === "chart") {
      imageCount += 1;
      const caption = proseBlockText(block);
      if (caption.trim()) proseParts.push(caption);
      continue;
    }
    if (type === "code") codeBlocks += 1;
    if (type === "page_number") continue;
    const text = proseBlockText(block);
    if (!text.trim()) continue;
    proseParts.push(text);
    if (type === "text") {
      textBlockLengths.push(nonWhitespaceLength(stripInlineMath(text)));
    }
  }
  const proseRaw = proseParts.filter(Boolean).join("\n");
  const hasEquation = equationTexts.some((text) => text.length > 0);
  const hasReadable =
    proseRaw.trim().length > 0 || hasEquation || tableBlocks.length > 0 || codeBlocks > 0;
  if (!hasReadable) {
    if (imageCount > 0) {
      return {
        page,
        missing: false,
        nonText: true,
        score: 0,
        reasons: [],
        metrics: {
          proseScore: 0,
          noiseScore: 0,
          structureScore: 0,
          coverageScore: 0,
          fragmentationScore: 0,
          equationQuality: 1,
          tableQuality: 1,
          equations: 0,
          emptyEquations: 0,
          malformedEquations: 0,
          tables: 0,
          badTables: 0,
          garbageChars: 0,
          rawChars: 0,
          letters: 0,
          numbers: 0,
          measured: 0,
          textBlocks: 0,
          tinyBlocks: 0,
          headings,
          images: imageCount,
        },
      };
    }
    return {
      page,
      missing: true,
      nonText: false,
      score: 0,
      reasons: ["无识别结果"],
      metrics: {
        proseScore: 0,
        noiseScore: 0,
        structureScore: 0,
        coverageScore: 0,
        fragmentationScore: 0,
        equationQuality: 0,
        tableQuality: 0,
        equations: 0,
        emptyEquations: 0,
        malformedEquations: 0,
        tables: 0,
        badTables: 0,
        garbageChars: 0,
        rawChars: 0,
        letters: 0,
        numbers: 0,
        measured: 0,
        textBlocks: 0,
        tinyBlocks: 0,
        headings,
        images: imageCount,
      },
    };
  }

  const stats = proseStats(proseRaw);
  const proseScore =
    proseRaw.trim() && stats.measured > 0
      ? clamp((stats.validRatio - 0.55) / 0.4, 0, 1) * 100
      : proseRaw.trim()
        ? 0
        : 100;
  const garbageRate = stats.garbage / Math.max(1, stats.rawChars);
  const symbolRate = stats.symbols / Math.max(1, stats.rawChars);
  const noiseScore = clamp(
    100 - Math.min(70, garbageRate * 3500) - Math.max(0, symbolRate - 0.05) * 250,
    0,
    100,
  );

  const equationResults = equationTexts.map(evaluateEquation);
  const equationQuality = equationResults.length
    ? equationResults.reduce((sum, item) => sum + item.score, 0) / equationResults.length
    : 1;
  const emptyEquations = equationResults.filter((item) => item.issues.includes("empty")).length;
  const malformedEquations = equationResults.filter(
    (item) => !item.issues.includes("empty") && item.score < 0.75,
  ).length;
  const tableResults = tableBlocks.map(evaluateTable);
  const tableQuality = tableResults.length
    ? tableResults.reduce((sum, item) => sum + item.score, 0) / tableResults.length
    : 1;
  const badTables = tableResults.filter((item) => item.score < 0.75).length;

  const textBlocks = textBlockLengths.length;
  const tinyBlocks = textBlockLengths.filter((length) => length <= 2).length;
  let fragmentationScore = 100;
  if (textBlocks >= 3) {
    const tinyRatio = tinyBlocks / textBlocks;
    if (tinyRatio > 0.2) fragmentationScore -= Math.min(45, (tinyRatio - 0.2) * 150);
    const avgBlockLength =
      textBlockLengths.reduce((sum, length) => sum + length, 0) / textBlocks;
    if (avgBlockLength < 12) fragmentationScore -= Math.min(25, (12 - avgBlockLength) * 2.5);
  }
  fragmentationScore = clamp(fragmentationScore, 0, 100);

  const structureScore = clamp(100 * equationQuality * tableQuality * (fragmentationScore / 100), 0, 100);
  const contentChars =
    stats.rawChars +
    equationTexts.reduce((sum, text) => sum + nonWhitespaceLength(text), 0) +
    tableBlocks.reduce((sum, block) => sum + tablePlainText(block).length, 0) +
    (codeBlocks ? 1 : 0);
  const coverageScore =
    contentChars > 0 ? clamp(60 + 40 * Math.min(1, contentChars / 120), 0, 100) : 0;
  const score = round1(
    0.25 * proseScore +
      0.25 * noiseScore +
      0.3 * structureScore +
      0.2 * coverageScore,
  );
  const reasons = [];
  if (emptyEquations > 0) reasons.push(`检测到 ${emptyEquations} 个空公式块`);
  if (malformedEquations > 0) reasons.push(`检测到 ${malformedEquations} 个公式语法异常`);
  if (badTables > 0) reasons.push(`检测到 ${badTables} 个异常表格`);
  if (stats.garbage > 0 && garbageRate > 0.002) {
    reasons.push(`检测到 ${stats.garbage} 个乱码/异常字符`);
  }
  if (coverageScore < 70) reasons.push("有效文字量偏少");
  if (fragmentationScore < 75) reasons.push("文本块过度碎片化");
  if (proseScore < 75) reasons.push("正文有效字符比例偏低");
  return {
    page,
    missing: false,
    nonText: false,
    score,
    reasons,
    metrics: {
      proseScore: round1(proseScore),
      noiseScore: round1(noiseScore),
      structureScore: round1(structureScore),
      coverageScore: round1(coverageScore),
      fragmentationScore: round1(fragmentationScore),
      equationQuality: round1(equationQuality * 100) / 100,
      tableQuality: round1(tableQuality * 100) / 100,
      equations: equationTexts.length,
      emptyEquations,
      malformedEquations,
      tables: tableBlocks.length,
      badTables,
      garbageChars: stats.garbage,
      rawChars: stats.rawChars,
      letters: stats.letters,
      numbers: stats.numbers,
      measured: stats.measured,
      textBlocks,
      tinyBlocks,
      headings,
      images: imageCount,
    },
  };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function normalizePages(pages, content) {
  if (Array.isArray(pages) && pages.length) {
    return [
      ...new Set(
        pages
          .map((page) => Number(page))
          .filter((page) => Number.isInteger(page) && page > 0),
      ),
    ].sort((left, right) => left - right);
  }
  const derived = new Set();
  for (const block of Array.isArray(content) ? content : []) {
    const page = Number(block?.page_idx);
    if (Number.isInteger(page) && page >= 0) derived.add(page + 1);
  }
  return [...derived].sort((left, right) => left - right);
}

export function evaluateOcrQuality({ content = [], pages = null } = {}) {
  const requestedPages = normalizePages(pages, content);
  const blocksByPage = new Map();
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== "object") continue;
    const page = Number(block.page_idx) + 1;
    if (!Number.isInteger(page) || page <= 0) continue;
    if (!blocksByPage.has(page)) blocksByPage.set(page, []);
    blocksByPage.get(page).push(block);
  }
  const pageResults = requestedPages.map((page) =>
    analyzePage(blocksByPage.get(page) || [], page),
  );
  const missingPages = pageResults.filter((item) => item.missing).map((item) => item.page);
  const nonTextPages = pageResults.filter((item) => item.nonText).map((item) => item.page);
  const readable = pageResults.filter((item) => !item.missing && !item.nonText);
  const scoreValues = pageResults
    .filter((item) => !item.nonText)
    .map((item) => item.score);
  const score = round1(median(scoreValues));
  const metrics = {
    pagesRequested: requestedPages.length,
    readablePages: readable.length,
    missingPages: missingPages.length,
    nonTextPages: nonTextPages.length,
    textChars: 0,
    rawChars: 0,
    garbageChars: 0,
    letters: 0,
    numbers: 0,
    measured: 0,
    validRatio: 0,
    proseScore: 0,
    noiseScore: 0,
    structureScore: 0,
    coverageScore: 0,
    fragmentationScore: 0,
    equations: 0,
    emptyEquations: 0,
    malformedEquations: 0,
    equationQuality: 1,
    tables: 0,
    badTables: 0,
    tableQuality: 1,
    textBlocks: 0,
    tinyBlocks: 0,
    headings: 0,
    images: 0,
    pageScores: pageResults.map((item) => ({
      page: item.page,
      score: item.score,
      missing: item.missing,
      nonText: item.nonText,
    })),
  };
  if (readable.length) {
    const average = (key) =>
      readable.reduce((sum, item) => sum + Number(item.metrics[key] || 0), 0) /
      readable.length;
    metrics.proseScore = round1(average("proseScore"));
    metrics.noiseScore = round1(average("noiseScore"));
    metrics.structureScore = round1(average("structureScore"));
    metrics.coverageScore = round1(average("coverageScore"));
    metrics.fragmentationScore = round1(average("fragmentationScore"));
    metrics.rawChars = readable.reduce((sum, item) => sum + item.metrics.rawChars, 0);
    metrics.garbageChars = readable.reduce((sum, item) => sum + item.metrics.garbageChars, 0);
    metrics.letters = readable.reduce((sum, item) => sum + item.metrics.letters, 0);
    metrics.numbers = readable.reduce((sum, item) => sum + item.metrics.numbers, 0);
    metrics.measured = readable.reduce((sum, item) => sum + item.metrics.measured, 0);
    metrics.validRatio =
      metrics.measured > 0
        ? Math.round(((metrics.letters + metrics.numbers) / metrics.measured) * 100) / 100
        : 0;
    metrics.equations = readable.reduce((sum, item) => sum + item.metrics.equations, 0);
    metrics.emptyEquations = readable.reduce(
      (sum, item) => sum + item.metrics.emptyEquations,
      0,
    );
    metrics.malformedEquations = readable.reduce(
      (sum, item) => sum + item.metrics.malformedEquations,
      0,
    );
    metrics.equationQuality = metrics.equations
      ? round1(
          (readable.reduce(
            (sum, item) => sum + item.metrics.equationQuality * item.metrics.equations,
            0,
          ) /
            metrics.equations) *
            100,
        ) / 100
      : 1;
    metrics.tables = readable.reduce((sum, item) => sum + item.metrics.tables, 0);
    metrics.badTables = readable.reduce((sum, item) => sum + item.metrics.badTables, 0);
    metrics.tableQuality = metrics.tables
      ? round1(
          (readable.reduce(
            (sum, item) => sum + item.metrics.tableQuality * item.metrics.tables,
            0,
          ) /
            metrics.tables) *
            100,
        ) / 100
      : 1;
    metrics.textBlocks = readable.reduce((sum, item) => sum + item.metrics.textBlocks, 0);
    metrics.tinyBlocks = readable.reduce((sum, item) => sum + item.metrics.tinyBlocks, 0);
    metrics.headings = readable.reduce((sum, item) => sum + item.metrics.headings, 0);
    metrics.images = readable.reduce((sum, item) => sum + item.metrics.images, 0);
    metrics.textChars = metrics.rawChars;
  }
  const reasons = [];
  if (missingPages.length) {
    reasons.push(`第 ${missingPages.slice(0, 6).join("、")} 页没有识别结果`);
  }
  if (metrics.pagesRequested > 0 && readable.length === 0) {
    reasons.push("采样页没有可评估的正文内容");
  }
  if (metrics.emptyEquations > 0) {
    reasons.push(`检测到 ${metrics.emptyEquations} 个空公式块`);
  }
  if (metrics.malformedEquations > 0) {
    reasons.push(`检测到 ${metrics.malformedEquations} 个公式语法异常`);
  }
  if (metrics.badTables > 0) {
    reasons.push(`检测到 ${metrics.badTables} 个异常表格`);
  }
  if (metrics.garbageChars > 0 && metrics.rawChars > 0 && metrics.garbageChars / metrics.rawChars > 0.002) {
    reasons.push(`检测到 ${metrics.garbageChars} 个乱码/异常字符`);
  }
  if (readable.length && metrics.coverageScore < 70) reasons.push("有效文字量偏少");
  if (readable.length && metrics.fragmentationScore < 75) reasons.push("文本块过度碎片化");
  if (readable.length && metrics.proseScore < 75) reasons.push("正文有效字符比例偏低");
  if (readable.length && metrics.noiseScore < 85) reasons.push("正文噪声偏高");
  const grade = score >= 85 ? "good" : score >= 70 ? "fair" : "poor";
  return {
    score,
    grade,
    metrics,
    reasons: [...new Set(reasons)],
    pages: pageResults,
  };
}

export function autoTierAcceptance(tier, quality) {
  const key = String(tier || "").toLowerCase();
  const rule = OCR_AUTO_THRESHOLDS[key];
  if (!rule) return { accepted: false, reasons: [`未知档位：${tier}`] };
  if (!quality || !quality.metrics) {
    return { accepted: false, reasons: ["缺少质量评估结果"] };
  }
  if (!(quality.metrics.readablePages > 0)) {
    return { accepted: false, reasons: ["没有可评估的正文页"] };
  }
  const failed = [];
  const metrics = quality.metrics;
  if (quality.score < rule.score) failed.push(`总分 ${quality.score} < ${rule.score}`);
  for (const [label, value, min] of [
    ["结构", metrics.structureScore, rule.structure],
    ["文字量", metrics.coverageScore, rule.coverage],
    ["噪声", metrics.noiseScore, rule.noise],
    ["正文", metrics.proseScore, rule.prose],
  ]) {
    if (value < min) failed.push(`${label} ${value} < ${min}`);
  }
  return { accepted: failed.length === 0, reasons: failed };
}

export function pickBestAutoTrial(trials = []) {
  const valid = (Array.isArray(trials) ? trials : []).filter(
    (trial) => trial && trial.ok && trial.quality,
  );
  if (!valid.length) return null;
  return valid.sort((left, right) => {
    const scoreDiff = right.quality.score - left.quality.score;
    if (scoreDiff !== 0) return scoreDiff;
    return (
      OCR_TIER_SEQUENCE.indexOf(left.tier) - OCR_TIER_SEQUENCE.indexOf(right.tier)
    );
  })[0];
}

export function selectOcrSamplePages({
  totalPages = 0,
  requestedPages = null,
  maxPages = DEFAULT_AUTO_SAMPLE_PAGES,
} = {}) {
  const limit = Math.max(
    1,
    Math.min(MAX_AUTO_SAMPLE_PAGES, Math.floor(Number(maxPages) || DEFAULT_AUTO_SAMPLE_PAGES)),
  );
  let available = [];
  const explicit = Array.isArray(requestedPages);
  if (explicit) {
    available = [
      ...new Set(
        requestedPages
          .map((page) => Number(page))
          .filter((page) => Number.isInteger(page) && page > 0),
      ),
    ].sort((left, right) => left - right);
  } else {
    const total = Math.floor(Number(totalPages) || 0);
    if (total > 0) available = Array.from({ length: total }, (_value, index) => index + 1);
  }
  if (!available.length) return [];
  const count = Math.min(limit, available.length);
  if (count === available.length) return available;
  let window = available;
  if (!explicit) {
    // Sample an early window: enough to get past cover/title pages while still
    // reflecting the front matter and opening body of the book.
    const total = available.length;
    const windowEnd = Math.min(total, Math.min(30, Math.max(6, Math.ceil(total * 0.12))));
    window = available.slice(0, windowEnd);
  }
  const picks = new Set();
  for (let index = 0; index < count; index += 1) {
    const at =
      count === 1 ? 0 : Math.round((index * (window.length - 1)) / (count - 1));
    picks.add(window[at]);
  }
  return [...picks].sort((left, right) => left - right);
}
