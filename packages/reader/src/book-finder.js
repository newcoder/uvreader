// 搜书助手（Book Finder）: the prompt that turns a fuzzy reading need into a
// concrete book list the sources can be searched for. Kept in Chinese — it is
// model input, not UI copy — while the model writes `reason` in the reader's
// language. Pure module: prompt text, message builder and reply parser.
import { normalizeHanzi } from "./hanzi-normalize.js";
import { renderPrompt } from "./prompt-render.js";
import { BOOK_FINDER_SYSTEM_PROMPT, BOOK_FINDER_USER_PROMPT } from "./prompt-texts.js";

export { BOOK_FINDER_SYSTEM_PROMPT };

export const BOOK_FINDER_MAX = 8;

// Fuzzy reading needs ("推荐几本…", "有什么版本", a long sentence) go through
// the finder; short, concrete queries go straight to the sources as before.
const FINDER_HINTS = /推荐|书单|有什么|有哪些|帮我找|找几本|找一本|主题|入门|类似|整理|拆解|想看|想读|值得读|版本|译本|recommend|books? (about|on|like)|list of|similar to/i;

export function isBookFinderRequest(query) {
  const text = String(query || "").trim();
  if (text.length < 2) return false;
  if (text.length > 24) return true;
  return FINDER_HINTS.test(text);
}

// Source search is fuzzy by nature (Internet Archive matches full text), so a
// version only counts when its title or author actually matches the book the
// AI asked for. Traditional and simplified forms compare as the same words
// (PDF Drive often returns 繁體 titles), and keys drop case, whitespace and
// punctuation.
function bookKey(value) {
  return normalizeHanzi(String(value || "")).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export function bookResultRelevant(book, result) {
  const title = bookKey(book?.title);
  const author = bookKey(book?.author);
  const hitTitle = bookKey(result?.title);
  const hitAuthor = bookKey(result?.author);
  if (!title) return true;
  if (hitTitle && (hitTitle.includes(title) || (hitTitle.length >= 2 && title.includes(hitTitle)))) return true;
  if (author && hitAuthor && (hitAuthor.includes(author) || author.includes(hitAuthor))) return true;
  return false;
}

function cleanField(value, maxLength) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export function buildBookFinderMessages(input, { max = BOOK_FINDER_MAX, language = "" } = {}) {
  const text = String(input ?? "").trim();
  if (!text) return [];
  const limit = Math.max(1, Math.min(12, Math.round(Number(max)) || BOOK_FINDER_MAX));
  const hint = language ? `界面语言：${language}。` : "";
  return [
    { role: "system", content: BOOK_FINDER_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(BOOK_FINDER_USER_PROMPT, {
        query: text,
        limit,
        languageHint: hint,
      }),
    },
  ];
}

// Model replies arrive with fences or a stray sentence now and then; take the
// outermost JSON object, validate each entry and never throw on bad input.
export function parseBookFinderReply(text, { max = BOOK_FINDER_MAX } = {}) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let payload = null;
  try { payload = JSON.parse(raw.slice(start, end + 1)); } catch { return []; }
  const list = Array.isArray(payload?.books) ? payload.books : [];
  const limit = Math.max(1, Math.min(12, Math.round(Number(max)) || BOOK_FINDER_MAX));
  const seen = new Set();
  const books = [];
  for (const item of list) {
    const title = cleanField(item?.title, 200);
    if (!title) continue;
    const author = cleanField(item?.author, 120);
    const key = `${title}\u0000${author}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    books.push({ title, author, publisher: cleanField(item?.publisher, 120), reason: cleanField(item?.reason, 200) });
    if (books.length >= limit) break;
  }
  return books;
}
