// Small, dependency-free prompt/parser for AI library tagging. The library UI
// supplies the allowed vocabulary; the model may only return those tags.
import { renderPrompt } from "./prompt-render.js";
import { LIBRARY_AUTO_TAG_SYSTEM_PROMPT, LIBRARY_AUTO_TAG_USER_PROMPT } from "./prompt-texts.js";

export function normalizeAutoTagVocabulary(tags = []) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(tags) ? tags : []) {
    const tag = String(value || "").trim().slice(0, 40);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= 80) break;
  }
  return result;
}

export function buildAutoTagMessages({ book = {}, allowedTags = [], existingTags = [] } = {}) {
  const vocabulary = normalizeAutoTagVocabulary(allowedTags);
  const existing = normalizeAutoTagVocabulary(existingTags);
  const title = String(book.title || book.basename || book.name || "").trim();
  const author = String(book.author || "").trim();
  const description = String(book.description || "").trim().slice(0, 800);
  const subjects = String(book.subjects || "").trim();
  const excerpt = String(book.excerpt || "").trim().slice(0, 800);
  const existingLabel = existing.length ? existing.join(" / ") : "无";
  const userContent = renderPrompt(LIBRARY_AUTO_TAG_USER_PROMPT, {
    title: title || String(book.basename || book.name || ""),
    authorLine: author ? `作者：${author}` : "",
    format: String(book.extension || "").toUpperCase(),
    subjectsLine: subjects ? `主题：${subjects}` : "",
    descriptionLine: description ? `简介：${description}` : "",
    excerptLine: excerpt ? `开头摘录：${excerpt}` : "",
    existingTags: existingLabel,
    vocabulary: vocabulary.map((tag) => `- ${tag}`).join("\n"),
    responseRule: '请返回：{"tags":["标签1","标签2"]}。不要重复已有标签；优先选择最能区分主题的标签。',
  });
  return [
    { role: "system", content: LIBRARY_AUTO_TAG_SYSTEM_PROMPT },
    {
      role: "user",
      content: userContent.split("\n").filter((line) => line.trim() !== "").join("\n"),
    },
  ];
}

function extractJsonObject(text) {
  const value = String(text || "").replace(/^\uFEFF/, "").trim();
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

export function parseAutoTagAnswer(answer, allowedTags = []) {
  const data = extractJsonObject(answer);
  if (!data || data.tags == null) return [];
  const allowed = new Set(normalizeAutoTagVocabulary(allowedTags));
  const result = [];
  for (const value of Array.isArray(data.tags) ? data.tags : [data.tags]) {
    const tag = String(value || "").trim().replace(/^#+/, "").trim();
    if (!allowed.has(tag) || result.includes(tag)) continue;
    result.push(tag);
    if (result.length >= 3) break;
  }
  return result;
}
