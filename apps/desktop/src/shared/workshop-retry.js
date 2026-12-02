// Retry helpers for workshop tasks restored from history. A history entry does
// not keep the original payload (it can contain API keys and full chapter
// arrays), so the renderer has to rebuild the minimum source path from fields
// that are persisted.
const BOOK_EXTENSION_RE = /\.(pdf|docx?|ofd|html?|epub|txt|md|markdown|png|jpe?g|webp|gif|bmp|tiff?|jp2)$/i;

// The old task detail was `<source> · <mode>`, but AI-started tasks use the
// book basename (without extension) as detail. Prefer a real file-shaped detail,
// then the persisted bookPath, then source.
export function bookBuildRetrySource(task = {}) {
  const detail = String(task?.detail || "").split(" · ")[0].trim();
  const bookPath = String(task?.bookPath || "").trim();
  const source = String(task?.source || "").trim();
  for (const candidate of [detail, bookPath, source]) {
    if (BOOK_EXTENSION_RE.test(candidate)) return candidate;
  }
  return "";
}

// AI-started tasks keep the translation mode in the localized task title, not
// in the history payload. Recover the mode so "retry" does not silently turn a
// bilingual build into a normal ebook.
export function bookBuildRetryTranslationMode(title = "") {
  const value = String(title || "");
  if (/文白/.test(value)) return { mode: "stacked", classical: true };
  if (/左右/.test(value)) return { mode: "side" };
  if (/双语|对照/.test(value)) return { mode: "stacked" };
  if (/译文|翻译/.test(value)) return { mode: "translated" };
  if (/简繁|简体|繁体/.test(value)) return { mode: "script", script: /简体/.test(value) ? "s" : "t" };
  return { mode: "none" };
}
