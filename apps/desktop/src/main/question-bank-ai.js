// LLM-first question-bank parser for extracted exam Markdown.
//
// When AI is configured, the model reads the full extracted Markdown and
// returns structured questions (number/type/stem/options/answer/analysis).
// Every question, option, answer, analysis and source id is checked against
// the extracted Markdown before the bank is accepted; invalid JSON, request
// failures or unverifiable output return ok:false so the caller can fall back
// to the deterministic rules parser.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { QUESTION_BANK_SCHEMA, validateBank } from "../shared/question-bank.js";
import { splitInlineAnswerMarkers } from "../shared/markdown-fix.js";
import { normalizeAiConfig, parseAiJson } from "./workshop-ai.js";

const AI_SCHEMA_VERSION = 3;
const MAX_MARKDOWN_CHARS = 90_000;
const MAX_QUESTIONS = 300;
const MIN_TEXT_COVERAGE = 0.8;
const MIN_ANSWER_COVERAGE = 0.35;
const MIN_ANALYSIS_COVERAGE = 0.5;
const TYPES = new Set([
  "single_choice",
  "multiple_choice",
  "true_false",
  "fill_blank",
  "short_answer",
  "program",
  "calculation",
  "proof",
  "unknown",
]);
const LABELS = "ABCDEFGH";
const IMAGE_RE = /!\[[^\]]*\]\(([^)\s]+)\)/g;
const BLANK_RE = /_{2,}|（\s{2,}）|﹏{2,}/;
const MATH_SYMBOLS = {
  α: "alpha", β: "beta", γ: "gamma", δ: "delta", ε: "epsilon", ζ: "zeta",
  η: "eta", θ: "theta", ι: "iota", κ: "kappa", λ: "lambda", μ: "mu",
  ν: "nu", ξ: "xi", ο: "omicron", π: "pi", ρ: "rho", σ: "sigma",
  τ: "tau", υ: "upsilon", φ: "phi", χ: "chi", ψ: "psi", ω: "omega",
  Γ: "Gamma", Δ: "Delta", Θ: "Theta", Λ: "Lambda", Ξ: "Xi", Π: "Pi",
  Σ: "Sigma", Φ: "Phi", Ψ: "Psi", Ω: "Omega",
  "≤": "le", "≥": "ge", "≠": "ne", "≈": "approx", "×": "times",
  "÷": "div", "±": "pm", "∞": "infty", "√": "sqrt", "→": "to",
  "∈": "in", "∑": "sum", "∫": "int", "∂": "partial", "∇": "nabla",
  "∠": "angle", "⊥": "perp", "∥": "parallel", "°": "deg",
};
const LATEX_FORMAT_COMMANDS = /\\(?:mathrm|mathbf|mathit|mathcal|mathbb|mathfrak|mathsf|mathtt|text|textrm|textbf|textit|textnormal|operatorname|left|right|big|Big|bigg|Bigg|quad|qquad|overbrace|underbrace|widehat|widetilde|overline|underline|vec|hat|bar|tilde|dot|ddot)\b/g;

export const QUESTION_BANK_AI_PROMPT = `你是一名严谨的试卷结构化解析器。输入是 OCR/提取得到的试卷 Markdown；只输出一个 JSON 对象，不要 Markdown 代码围栏，不要解释。

输出格式：
{"questions":[{"number":"卷面题号","type":"single_choice|multiple_choice|true_false|fill_blank|short_answer|program|calculation|proof|unknown","stem":"题干 Markdown 原文","options":[{"label":"A","text":"选项 Markdown 原文"}],"answer":"答案原文，没有就留空","analysis":"解析原文，没有就留空","source_id":"试题编号原文，没有就省略"}]}

规则：
1. 只提取原文中真实存在、可作答的题目。试卷标题、大题/小节标题、题号说明、分数说明、答案区条目、解析标题、纯阅读材料、页眉页脚不是题目，不要放进 questions。
2. 保持原文顺序、原题号和原文文字，不得改写、翻译、总结或编造。number 只写卷面题号（如 "1"、"37"），不带选项标号；同卷不同大题题号重复时照原样保留。
3. stem 是题干 Markdown 原文，去掉题号前缀和 A/B/C/D 选项；保留题干中的换行、公式和 ![alt](path) 图片链接。选项必须拆进 options，label 为 A–H 的大写字母，text 为选项原文（不含 "A." 前缀）；题干和选项挤在同一行时也要拆开；没有选项用空数组 []。
4. type 必须使用给定枚举：一个正确答案用 single_choice，明确多选或答案包含多个选项字母用 multiple_choice，对错/√×/正误用 true_false，下划线或括号空位用 fill_blank，简答/问答/论述用 short_answer，编程/代码用 program，计算用 calculation，证明用 proof，无法判断用 unknown。原文有“单选题/多选题/判断题”等小节标题或每题元数据时优先按原文判断。
5. answer 与 analysis 只依据原文内容填写。answer 可将原文答案或解析中明确给出的分问结论整理成简明答案（多选可写多个字母）；analysis 可把原文解析整理为清晰文本。原文没有提供答案/解析时留空字符串，不要自己解题、不要凭空补写原文没有的结论。
6. 元数据行如“试题编号: xxx”“题型: xxx”“难度: xxx”不属于题干/选项；编号填 source_id，题型用于判断 type 后，不要把元数据写进 stem/options/answer/analysis。
7. 图片链接 ![alt](path)、数学公式 $...$ / $$...$$、行内代码保持原样，不要改路径、不要转义或删除。
8. 同一道题只输出一次；没有可识别题目时输出 {"questions":[]}。`;

function cleanField(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/<!--\s*page:\s*\d+(?:\s+printed:\s*\d+)?\s*-->/gi, "")
    .replace(/<\/?(?:details|summary)(?:\s[^>]*)?>/gi, "")
    .split("\n")
    .filter((line) => !/^\s*(?:image content|IMG_\d+)\s*$/i.test(line))
    .join("\n")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

// Comparison key for checking that model-extracted text is grounded in the
// source Markdown. It ignores layout/OCR formatting differences (whitespace,
// wrapper tags, HTML/markdown markup, LaTeX font/layout commands and Unicode
// vs command Greek/math symbols) while keeping all letters, digits and Han
// characters. This lets a model legally reorder code/prose or condense an
// answer from the source explanation without letting fabricated content pass.
function comparableText(value) {
  let text = String(value ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<\/?(?:details|summary|u|sup|sub|p|div|span|br|li|ul|ol|table|thead|tbody|tr|td|th|strong|em|b|i|code)\b[^>]*>/gi, "")
    .replace(/\*\*|__|`/g, "");
  for (const [symbol, name] of Object.entries(MATH_SYMBOLS)) text = text.split(symbol).join(name);
  text = text.replace(LATEX_FORMAT_COMMANDS, "");
  return text.replace(/[^\p{Script=Han}a-zA-Z0-9]+/gu, "").toLowerCase();
}

function imagePaths(value) {
  return [...String(value ?? "").matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => match[1]);
}

function trigramSet(key) {
  const set = new Set();
  for (let index = 0; index <= key.length - 3; index += 1) set.add(key.slice(index, index + 3));
  return set;
}

function buildSourceIndex(markdown) {
  const key = comparableText(markdown);
  return {
    key,
    trigrams: trigramSet(key),
    images: new Set(imagePaths(markdown)),
  };
}

function fieldCoverage(value, source) {
  const missingImages = imagePaths(value).filter((src) => !source.images.has(src));
  if (missingImages.length) return { cover: 0, keyLen: 0, missingImages };
  const key = comparableText(value);
  if (!key) return { cover: 1, keyLen: 0, missingImages: [] };
  if (source.key.includes(key)) return { cover: 1, keyLen: key.length, missingImages: [] };
  if (key.length < 4) return { cover: 0, keyLen: key.length, missingImages: [] };
  const seen = new Set();
  let total = 0;
  let hit = 0;
  for (let index = 0; index <= key.length - 3; index += 1) {
    const trigram = key.slice(index, index + 3);
    if (seen.has(trigram)) continue;
    seen.add(trigram);
    total += 1;
    if (source.trigrams.has(trigram)) hit += 1;
  }
  return { cover: total ? hit / total : 0, keyLen: key.length, missingImages: [] };
}

function coverageError(value, source, minCoverage) {
  const result = fieldCoverage(value, source);
  if (result.missingImages.length) return "与原文图片路径不一致";
  if (result.keyLen < 4) return result.cover >= 1 ? "" : "与原文不一致";
  return result.cover >= minCoverage
    ? ""
    : `与原文不一致（原文重合 ${Math.round(result.cover * 100)}%）`;
}

function normalizeNumber(raw) {
  let value = String(raw ?? "").trim().replace(/\r?\n/g, " ");
  if (!value) return "";
  value = value
    .replace(/^第\s*/u, "")
    .replace(/\s*题$/u, "")
    .replace(/^[（(\[【]\s*/u, "")
    .replace(/\s*[）)\]】]$/u, "")
    .replace(/[.、．)）\]】]+$/u, "")
    .trim();
  return value.slice(0, 32);
}

function normalizeOptionLabel(raw) {
  return String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/[.、．)）:：\s]+$/u, "")
    .slice(0, 2);
}

function normalizeType(raw, options, answer, stem) {
  const text = String(raw ?? "").trim();
  const lower = text.toLowerCase();
  if (TYPES.has(lower)) return lower;
  let type = "";
  if (/多选|多项|multiple/i.test(text)) type = "multiple_choice";
  else if (/单选|单项|single/i.test(text)) type = "single_choice";
  else if (/选择|choice/i.test(text)) type = "single_choice";
  else if (/判断|对错|正误|true.?false|boolean/i.test(text)) type = "true_false";
  else if (/填空|fill.?blank|cloze/i.test(text)) type = "fill_blank";
  else if (/编程|程序|代码|program|coding/i.test(text)) type = "program";
  else if (/计算|calculation/i.test(text)) type = "calculation";
  else if (/证明|proof/i.test(text)) type = "proof";
  else if (/简答|问答|解答|论述|short.?answer|essay/i.test(text)) type = "short_answer";
  if (!type) {
    if (options.length) type = answerLetters(answer).length > 1 ? "multiple_choice" : "single_choice";
    else if (BLANK_RE.test(stem)) type = "fill_blank";
    else if (/[（(]\s*[）)]\s*$/.test(stem) || /^(?:对|错|正确|错误|√|×|T|F)$/i.test(answer.trim())) type = "true_false";
    else type = "short_answer";
  }
  if (type === "single_choice" && answerLetters(answer).length > 1) type = "multiple_choice";
  return TYPES.has(type) ? type : "unknown";
}

function answerLetters(answer) {
  const compact = String(answer ?? "").toUpperCase().replace(/[^A-H]/g, "");
  return compact.length >= 1 && compact.length <= LABELS.length ? compact : "";
}

function strictAnswerLetters(answer) {
  const value = String(answer ?? "").trim();
  if (!value || !/^[A-Ha-h](?:[\s,，、;/]*[A-Ha-h])*$/.test(value)) return null;
  return [...new Set(value.toUpperCase().replace(/[^A-H]/g, ""))];
}

function imagesIn(text, role) {
  const out = [];
  for (const match of String(text || "").matchAll(IMAGE_RE)) out.push({ src: match[1], role });
  return out;
}

function normalizeQuestion(raw, source) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "题目不是对象" };
  const number = normalizeNumber(raw.number);
  if (!number) return { error: "缺少题号" };
  const stem = cleanField(raw.stem);
  if (!stem) return { error: `第 ${number} 题缺少题干` };
  const stemError = coverageError(stem, source, MIN_TEXT_COVERAGE);
  if (stemError) return { error: `第 ${number} 题题干${stemError}` };

  const rawOptions = raw.options === undefined || raw.options === null ? [] : raw.options;
  if (!Array.isArray(rawOptions) || rawOptions.length > LABELS.length) {
    return { error: `第 ${number} 题选项格式错误` };
  }
  const warnings = [];
  const options = [];
  const labelsSeen = new Set();
  for (const option of rawOptions) {
    if (!option || typeof option !== "object" || Array.isArray(option)) {
      return { error: `第 ${number} 题选项格式错误` };
    }
    const label = normalizeOptionLabel(option.label);
    if (!/^[A-H]$/.test(label) || labelsSeen.has(label)) {
      return { error: `第 ${number} 题选项标签无效（${label || "空"}）` };
    }
    const text = cleanField(option.text);
    if (!text) {
      warnings.push(`第 ${number} 题选项 ${label} 为空，已忽略`);
      continue;
    }
    const optionError = coverageError(text, source, MIN_TEXT_COVERAGE);
    if (optionError) return { error: `第 ${number} 题选项 ${label}${optionError}` };
    labelsSeen.add(label);
    options.push({ label, text });
  }

  const answer = cleanField(raw.answer);
  let analysis = cleanField(raw.analysis);
  const type = normalizeType(raw.type, options, answer, stem);
  if ((type === "single_choice" || type === "multiple_choice") && options.length < 2) {
    // Broken OCR/extraction can lose options even though the question itself is
    // real. Keep the question (matching the rules parser's warning behaviour)
    // instead of discarding it, and let the bank consumer surface the warning.
    warnings.push(`第 ${number} 题是选择题但只找到 ${options.length} 个选项`);
  }
  if (answer) {
    if (type === "single_choice" || type === "multiple_choice") {
      const letters = strictAnswerLetters(answer);
      if (letters && labelsSeen.size >= 2 && letters.some((letter) => !labelsSeen.has(letter))) {
        return { error: `第 ${number} 题答案不在选项中` };
      }
      if (letters && labelsSeen.size < 2 && letters.some((letter) => !labelsSeen.has(letter))) {
        warnings.push(`第 ${number} 题答案 ${answer} 不在已识别的选项中`);
      }
    }
    const answerError = coverageError(answer, source, MIN_ANSWER_COVERAGE);
    if (answerError) return { error: `第 ${number} 题答案${answerError}` };
  }
  if (analysis) {
    const analysisError = coverageError(analysis, source, MIN_ANALYSIS_COVERAGE);
    if (analysisError) {
      warnings.push(`第 ${number} 题解析${analysisError}，已忽略解析`);
      analysis = "";
    }
  }
  const rawSourceId = raw.source_id ?? raw.metadata?.source_id ?? "";
  let sourceId = cleanField(rawSourceId);
  if (sourceId) {
    const sourceIdError = coverageError(sourceId, source, MIN_TEXT_COVERAGE);
    if (sourceIdError) {
      warnings.push(`第 ${number} 题试题编号${sourceIdError}，已忽略编号`);
      sourceId = "";
    }
  }

  const item = {
    id: "",
    number,
    type,
    stem,
  };
  if (options.length) item.options = options;
  item.answer = answer;
  item.analysis = analysis;
  if (sourceId) item.metadata = { source_id: sourceId };
  const images = [
    ...imagesIn(stem, "stem"),
    ...options.flatMap((option) => imagesIn(option.text, "option")),
    ...imagesIn(analysis, "figure"),
  ];
  if (images.length) item.images = images;
  return { item, warnings };
}

function buildBank(questions, source = {}) {
  const list = (Array.isArray(questions) ? questions : []).map((item, index) => ({
    ...item,
    id: `q${index + 1}`,
  }));
  const byType = {};
  for (const question of list) byType[question.type] = (byType[question.type] || 0) + 1;
  return {
    schema: QUESTION_BANK_SCHEMA,
    source: {
      file: String(source.file || ""),
      pages: null,
      engine: String(source.engine || "rules"),
      extracted_at: String(source.extractedAt || new Date().toISOString()),
    },
    questions: list,
    stats: { questions: list.length, by_type: byType },
  };
}

function cacheFile(workRoot, key) {
  if (!workRoot) return "";
  return path.join(String(workRoot), "questions-ai", `${key}.json`);
}

function readCache(file) {
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || value.schemaVersion !== AI_SCHEMA_VERSION || !Array.isArray(value.questions)) return null;
    return value;
  } catch {
    return null;
  }
}

function writeCache(file, payload) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(temp, file);
  } catch {
    // Cache failures must not break the task.
  }
}

function failureText(result, error) {
  if (error) return String(error?.message || error);
  const reason = String(result?.reason || "");
  const message = String(result?.message || "").trim();
  if (message) return message.slice(0, 160);
  return reason || "AI request failed";
}

export async function buildQuestionBankWithAI({
  markdown = "",
  source = {},
  aiRuntime = null,
  config: rawConfig = null,
  workRoot = "",
  signal = null,
  log = () => {},
} = {}) {
  const empty = { ok: false, bank: null, warnings: [] };
  if (!aiRuntime?.stream) {
    return { ...empty, warnings: ["AI 题库解析不可用：缺少 AI 运行时"] };
  }
  const config = normalizeAiConfig(rawConfig);
  if (!config.id || !config.base || !config.model || (config.needsKey && !config.key)) {
    return { ...empty, warnings: ["AI 题库解析不可用：AI 配置不完整"] };
  }
  const prepared = splitInlineAnswerMarkers(String(markdown ?? ""));
  if (!prepared.trim()) {
    return { ...empty, warnings: ["AI 题库解析跳过：提取文本为空"] };
  }
  if (prepared.length > MAX_MARKDOWN_CHARS) {
    return {
      ...empty,
      warnings: [`AI 题库解析跳过：提取文本过长（${prepared.length} 字 > ${MAX_MARKDOWN_CHARS}）`],
    };
  }

  const key = crypto.createHash("sha1")
    .update(JSON.stringify({
      version: AI_SCHEMA_VERSION,
      model: config.model,
      base: config.base,
      markdown: prepared,
    }))
    .digest("hex");
  const file = cacheFile(workRoot, key);
  const cached = readCache(file);
  if (cached) {
    const bank = buildBank(cached.questions, source);
    return {
      ok: true,
      bank,
      warnings: Array.isArray(cached.warnings) ? cached.warnings : [],
      cached: true,
    };
  }

  const requestId = `questions-ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const onAbort = () => aiRuntime.abort?.(requestId);
  signal?.addEventListener?.("abort", onAbort, { once: true });
  let result;
  try {
    result = await aiRuntime.stream({
      requestId,
      config,
      messages: [
        { role: "system", content: QUESTION_BANK_AI_PROMPT },
        {
          role: "user",
          content: `文件名：${String(source?.file || "(未知)")}\n\n试卷 Markdown：\n${prepared}`,
        },
      ],
      options: { timeoutMs: 360_000, maxTokens: 64000 },
    });
  } catch (error) {
    if (signal?.aborted) throw new Error("任务已取消");
    const warning = `AI 题库解析失败：${failureText(null, error)}`;
    log("questions AI failed", warning);
    return { ...empty, warnings: [warning] };
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
  }
  if (signal?.aborted) throw new Error("任务已取消");
  if (!result?.ok) {
    const warning = `AI 题库解析失败：${failureText(result)}`;
    log("questions AI failed", warning);
    return { ...empty, warnings: [warning] };
  }
  const parsed = parseAiJson(result.answer);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const warning = "AI 题库解析失败：返回的不是有效 JSON";
    log("questions AI rejected", warning);
    return { ...empty, warnings: [warning] };
  }
  if (!Array.isArray(parsed.questions)) {
    const warning = "AI 题库解析失败：JSON 缺少 questions 数组";
    log("questions AI rejected", warning);
    return { ...empty, warnings: [warning] };
  }
  if (parsed.questions.length > MAX_QUESTIONS) {
    const warning = `AI 题库解析跳过：返回题目过多（${parsed.questions.length} > ${MAX_QUESTIONS}）`;
    log("questions AI rejected", warning);
    return { ...empty, warnings: [warning] };
  }

  const sourceIndex = buildSourceIndex(prepared);
  const warnings = [];
  const questions = [];
  for (const raw of parsed.questions) {
    const normalized = normalizeQuestion(raw, sourceIndex);
    if (normalized.error) {
      warnings.push(`AI 题目已跳过：${normalized.error}`);
      continue;
    }
    for (const warning of normalized.warnings || []) warnings.push(`AI 题目提示：${warning}`);
    questions.push(normalized.item);
  }
  if (!questions.length) {
    const warning = warnings.length ? `AI 题库解析失败：${warnings.join("；")}` : "AI 题库解析失败：没有识别出题目";
    log("questions AI rejected", warning);
    return { ...empty, warnings: [warning] };
  }

  const bank = buildBank(questions, source);
  const issues = validateBank(bank);
  if (issues.length) {
    const warning = `AI 题库校验未通过：${issues.slice(0, 3).join("；")}`;
    log("questions AI rejected", warning);
    return { ...empty, warnings: [warning] };
  }
  writeCache(file, {
    schemaVersion: AI_SCHEMA_VERSION,
    questions: bank.questions,
    warnings,
  });
  return { ok: true, bank, warnings, cached: false };
}
