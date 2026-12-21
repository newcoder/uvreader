// Q3: judge and explain every answered question with the model.
//
// The paper may ship no standard answers at all, so the prompt asks the model
// to solve the question itself in that case and produce an explanation either
// way. Objective questions that do have a standard answer keep the
// deterministic verdict; the model analysis is still attached.
import { renderPrompt } from "./prompt-render.js";
import {
  QUIZ_JUDGE_SOLVE_SYSTEM_PROMPT,
  QUIZ_JUDGE_SOLVE_USER_PROMPT,
  QUIZ_JUDGE_STRUCTURE_SYSTEM_PROMPT,
  QUIZ_JUDGE_STRUCTURE_USER_PROMPT,
} from "./prompt-texts.js";

const TYPE_NAMES = {
  single_choice: "单选题",
  multiple_choice: "多选题",
  true_false: "判断题",
  fill_blank: "填空题",
  short_answer: "简答题",
  program: "程序题",
  calculation: "计算题",
  proof: "证明题",
  unknown: "题目",
};

function optionLines(question) {
  return (question?.options || [])
    .map((option) => `${option.label}. ${option.text}`)
    .join("\n");
}

export function buildSolveMessages(question, { context = "", section = "", knownAnswer = "" } = {}) {
  const parts = [
    `题型：${TYPE_NAMES[question?.type] || "题目"}`,
  ];
  if (section) parts.push(`小节：${section}`);
  parts.push("", "题目：", String(question?.stem || "").trim());
  const options = optionLines(question);
  if (options) parts.push("", "选项：", options);
  if (context) parts.push("", "相关程序/材料：", String(context).trim());
  if (knownAnswer) parts.push("", "已知答案（以此为准）：", String(knownAnswer).trim());
  return [
    { role: "system", content: QUIZ_JUDGE_SOLVE_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(QUIZ_JUDGE_SOLVE_USER_PROMPT, { parts: parts.join("\n") }),
    },
  ];
}

export function normalizeSolve(raw) {
  if (!raw || typeof raw !== "object") return null;
  const answer = String(raw.answer ?? "").trim();
  const analysis = String(raw.analysis ?? "").trim();
  if (!answer && !analysis) return null;
  return { answer, analysis };
}

// 题目边界识别:只输出「真正题干的起始行号」,不生成正文。
export function buildStructureMessages({ numbered = "", candidates = [] } = {}) {
  return [
    { role: "system", content: QUIZ_JUDGE_STRUCTURE_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(QUIZ_JUDGE_STRUCTURE_USER_PROMPT, {
        candidates: candidates.join(", ") || "(无)",
        numbered,
      }),
    },
  ];
}

export function parseStructureStarts(text, { maxLine = 0, candidates = [] } = {}) {
  const raw = parseJudgeJson(text);
  const list = Array.isArray(raw?.starts) ? raw.starts : Array.isArray(raw) ? raw : [];
  const allowed = new Set((candidates || []).map(Number));
  const starts = [];
  for (const value of list) {
    const line = Number(value);
    if (!Number.isInteger(line) || line < 1 || (maxLine && line > maxLine)) continue;
    if (allowed.size && !allowed.has(line)) continue;
    if (!starts.includes(line)) starts.push(line);
  }
  return starts.sort((a, b) => a - b);
}

export function parseJudgeJson(text) {
  let value = String(text ?? "").replace(/^\uFEFF/, "").trim();
  if (!value) return null;
  value = value.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  const start = value.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(value.slice(start, index + 1));
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
