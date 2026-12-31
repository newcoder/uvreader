// Long-form bilingual translation runner for the ebook builder. It deliberately
// lives beside the workshop runners instead of inside the reader: the source
// book is translated as a background task, with progress, cancellation and a
// resumable per-chunk cache. The actual EPUB rendering stays in workshop-epub.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  BOOK_TRANSLATION_MAX_CHARS,
  BOOK_TRANSLATION_VERSION,
  buildBookTranslationMessages,
  parseBookTranslationAnswer,
  parseTranslationGlossary,
  splitTranslationBlocks,
  translationLanguagePair,
} from "../shared/book-translation.js";
import { aiFailureText, normalizeAiConfig } from "./workshop-ai.js";

// Larger requests cut round-trip overhead for long books while staying inside
// the answer budget (translation plus JSON plus reasoning headroom). Missing
// or truncated blocks are still retried individually by the loop below, so a
// bad oversized chunk degrades instead of failing hard.
const MAX_BLOCKS_PER_CALL = 40;
const MAX_CHARS_PER_CALL = 16000;
const MAX_ATTEMPTS = 2;
const TRANSLATION_MAX_TOKENS = 24000;
const TRANSLATION_TIMEOUT_MS = 180_000;

function retryableEmptyResult(result, signal) {
  if (!result || result.ok || signal?.aborted) return false;
  const reason = String(result.reason || "");
  if (["cancelled", "auth", "forbidden", "limit", "notconfigured", "timeout"].includes(reason)) return false;
  const message = String(result.message || "").toLowerCase();
  return ["emptyanswer", "empty", "http"].includes(reason)
    || /repetition|emptyanswer|empty answer/.test(message);
}

function packChunks(blocks) {
  const chunks = [];
  let current = [];
  let chars = 0;
  const flush = () => {
    if (current.length) chunks.push(current);
    current = [];
    chars = 0;
  };
  for (const block of blocks) {
    const length = String(block.source || "").length;
    if (current.length && (current.length >= MAX_BLOCKS_PER_CALL || chars + length > MAX_CHARS_PER_CALL)) flush();
    current.push(block);
    chars += length;
  }
  flush();
  return chunks;
}

function cachePath(workRoot, key) {
  return path.join(String(workRoot || ""), "translate", `${key}.json`);
}

function readCached(file, expectedIds) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || value.schemaVersion !== BOOK_TRANSLATION_VERSION || !value.translations) return null;
    const wanted = new Set(expectedIds.map(String));
    const result = new Map();
    for (const [id, text] of Object.entries(value.translations)) {
      const value = String(text || "").trim();
      if (wanted.has(String(id)) && value) result.set(String(id), value);
    }
    return result.size === wanted.size ? result : null;
  } catch {
    return null;
  }
}

function writeCached(file, translations) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const value = {
      schemaVersion: BOOK_TRANSLATION_VERSION,
      updatedAt: Date.now(),
      translations: Object.fromEntries(translations),
    };
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
    fs.renameSync(temp, file);
  } catch {
    // A cache write failure must not invalidate a successful translation.
  }
}

export function translationCacheKey({ blocks = [], direction = "zh-en", model = "", configId = "", base = "", glossary = "", lineAlign = false } = {}) {
  const source = blocks.map((block) => ({
    id: String(block.id || ""),
    text: String(block.source || ""),
  }));
  return crypto.createHash("sha1")
    .update(JSON.stringify({
      version: BOOK_TRANSLATION_VERSION,
      direction,
      model: String(model || ""),
      configId: String(configId || ""),
      base: String(base || ""),
      source,
      glossary: parseTranslationGlossary(glossary),
      lineAlign: lineAlign === true,
    }))
    .digest("hex");
}

export function createBookTranslator({ aiRuntime = null, log = () => {} } = {}) {
  async function streamTranslation({ requestId, config, messages, options, signal, onAttempt }) {
    const attempt = async (suffix, attemptConfig) => {
      const id = `${requestId}-${suffix}`;
      const onAbort = () => aiRuntime.abort(id);
      signal?.addEventListener?.("abort", onAbort, { once: true });
      try {
        onAttempt?.();
        return await aiRuntime.stream({
          requestId: id,
          config: attemptConfig,
          messages,
          options,
        });
      } finally {
        signal?.removeEventListener?.("abort", onAbort);
      }
    };
    const first = await attempt("a", config);
    if (!retryableEmptyResult(first, signal)) return first;
    // Thinking models can spend the whole answer budget on hidden reasoning
    // and return an empty answer. Retry once with reasoning off so the
    // translation still comes back from the same provider/model.
    return attempt("b", { ...config, thinking: false });
  }

  async function translateBook({ chapters = [], translation = {}, workRoot = "", signal = null, report = () => {}, onChunk = null, onChapterStart = null } = {}) {
    if (!aiRuntime?.stream) throw new Error("翻译需要桌面 AI 运行时");
    const config = normalizeAiConfig(translation.config);
    if (!config.id || !config.base || !config.model) {
      throw new Error("AI 还没配置好：先在「设置 → AI 助读」里选供应商与模型");
    }
    const direction = translationLanguagePair(translation.direction);
    const glossary = parseTranslationGlossary(translation.glossary);
    const lineAlign = translation.lineAlign === true;
    const chapterBlocks = (Array.isArray(chapters) ? chapters : []).map((chapter, index) => ({
      index,
      title: String(chapter?.title || ""),
      markdown: Boolean(chapter?.markdown),
      source: String(chapter?.text || ""),
      blocks: splitTranslationBlocks(chapter?.text || "", {
        markdown: Boolean(chapter?.markdown),
        chapterIndex: index,
      }),
    }));
    const titleJob = (chapter) => (chapter.title.trim()
      ? {
        id: `c${chapter.index}-title`,
        source: chapter.title,
        markdown: false,
        translatable: true,
        kind: "title",
      }
      : null);
    const lineJobs = (block) => {
      if (!lineAlign) return null;
      const lines = String(block.source || "").split("\n");
      if (lines.length < 2) return null;
      const jobs = lines.map((line, index) => ({
        id: `${block.id}-l${index + 1}`,
        source: line.trim(),
        markdown: false,
        translatable: true,
        kind: "line",
        blockId: block.id,
        lineIndex: index,
      })).filter((job) => job.source);
      return jobs.length ? jobs : null;
    };
    for (const chapter of chapterBlocks) {
      for (const block of chapter.blocks) {
        block.lineAligned = Boolean(lineJobs(block));
      }
    }
    const jobsForBlock = (block) => lineJobs(block) || [block];
    const allJobs = chapterBlocks.flatMap((chapter) => [
      ...(titleJob(chapter) ? [titleJob(chapter)] : []),
      ...chapter.blocks.filter((block) => block.translatable).flatMap(jobsForBlock),
    ]);
    const chars = allJobs.reduce((sum, block) => sum + String(block.source || "").length, 0);
    // The interactive workshop keeps the 1.2M guard so an accidental click
    // cannot start thousands of calls. Long-form callers (EbookCraft) can pass
    // an explicit higher ceiling; chunking and per-chunk caching already scale
    // with book length.
    const requestedMax = Number(translation.maxChars);
    const maxChars = Number.isFinite(requestedMax) && requestedMax > 0
      ? requestedMax
      : BOOK_TRANSLATION_MAX_CHARS;
    if (chars > maxChars) {
      throw new Error(`正文约 ${chars.toLocaleString()} 字，超过翻译上限 ${maxChars.toLocaleString()} 字；请先拆分书稿`);
    }
    if (!allJobs.length) {
      return {
        chapters: chapterBlocks.map((chapter) => ({
          index: chapter.index,
          title: chapter.title,
          translatedTitle: "",
          blocks: chapter.blocks,
        })),
        stats: {
          chunks: 0,
          cachedChunks: 0,
          calls: 0,
          translatedBlocks: 0,
          chars,
          direction: direction.id,
        },
      };
    }

    const cachedFile = (chunk) => cachePath(workRoot, translationCacheKey({
      blocks: chunk,
      direction: direction.id,
      model: config.model,
      configId: config.id,
      base: config.base,
      glossary,
      lineAlign,
    }));
    const chunkPlans = [];
    for (const chapter of chapterBlocks) {
      const title = titleJob(chapter);
      const jobs = [
        ...(title ? [title] : []),
        ...chapter.blocks.filter((block) => block.translatable).flatMap(jobsForBlock),
      ];
      for (const chunk of packChunks(jobs)) {
        chunkPlans.push({ chapter, chunk, file: cachedFile(chunk) });
      }
    }

    const translations = new Map();
    let cachedChunks = 0;
    let calls = 0;
    const total = chunkPlans.length;
    let lastChapterIndex = null;
    for (const [index, plan] of chunkPlans.entries()) {
      if (signal?.aborted) throw new Error("已取消");
      if (plan.chapter.index !== lastChapterIndex) {
        lastChapterIndex = plan.chapter.index;
        if (typeof onChapterStart === "function") {
          try {
            onChapterStart({
              done: index,
              total,
              chapterIndex: plan.chapter.index,
              chapterTitle: plan.chapter.title,
              translations,
            });
          } catch {
            // Live preview updates are best-effort and must never fail a run.
          }
        }
      }
      const ids = plan.chunk.map((block) => String(block.id));
      let translated = readCached(plan.file, ids);
      if (translated) {
        cachedChunks += 1;
      } else {
        let lastError = null;
        // A model can omit one block even when the other five are fine (the
        // classic case is an image alt text or a very short line). Retry only
        // the missing IDs instead of re-sending the whole chunk; this turns a
        // "5/6 missing" hard failure into one small follow-up call.
        let pending = plan.chunk;
        const collected = new Map();
        for (let attempt = 0; attempt < MAX_ATTEMPTS && pending.length; attempt += 1) {
          if (signal?.aborted) throw new Error("已取消");
          const requestId = `book-translate-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}-${index}-${attempt}`;
          report({
            done: index,
            total,
            label: `翻译 ${index + 1}/${total} 块 · ${plan.chapter.title || "正文"}`,
          });
          const result = await streamTranslation({
            requestId,
            config,
            messages: buildBookTranslationMessages({
              blocks: pending,
              direction: direction.id,
              bookTitle: translation.bookTitle || "",
              chapterTitle: plan.chapter.title,
              glossary,
              lineAlign,
            }),
            options: { timeoutMs: TRANSLATION_TIMEOUT_MS, maxTokens: TRANSLATION_MAX_TOKENS },
            signal,
            onAttempt: () => { calls += 1; },
          });
          if (!result?.ok) {
            lastError = new Error(aiFailureText(result));
            continue;
          }
          const parsed = parseBookTranslationAnswer(result.answer, pending.map((block) => String(block.id)));
          for (const [id, text] of parsed) collected.set(String(id), text);
          if (collected.size === ids.length) {
            translated = collected;
            writeCached(plan.file, translated);
            break;
          }
          lastError = new Error(`AI 返回缺少译文（${collected.size}/${ids.length} 段）`);
          pending = plan.chunk.filter((block) => !collected.has(String(block.id)));
        }
        if (!translated) throw lastError || new Error("AI 没有返回完整译文");
      }
      for (const [id, text] of translated) translations.set(String(id), text);
      if (typeof onChunk === "function") {
        try {
          onChunk({
            done: index + 1,
            total,
            ids,
            translations,
            chapterIndex: plan.chapter.index,
            chapterTitle: plan.chapter.title,
          });
        } catch {
          // Live preview updates are best-effort and must never fail a run.
        }
      }
      report({
        done: index + 1,
        total,
        label: `翻译 ${index + 1}/${total} 块 · ${plan.chapter.title || "正文"}`,
      });
    }

    const output = chapterBlocks.map((chapter) => ({
      index: chapter.index,
      title: chapter.title,
      translatedTitle: translations.get(`c${chapter.index}-title`) || "",
      blocks: chapter.blocks.map((block) => {
        if (!block.lineAligned) {
          return {
            ...block,
            translation: translations.get(String(block.id)) || "",
          };
        }
        const lines = String(block.source || "").split("\n");
        return {
          ...block,
          translation: lines.map((_line, index) => (
            translations.get(`${block.id}-l${index + 1}`) || ""
          )).join("\n"),
        };
      }),
    }));
    const translatedBlocks = chapterBlocks.reduce(
      (sum, chapter) => sum + chapter.blocks.filter((block) => block.translatable).length + (titleJob(chapter) ? 1 : 0),
      0,
    );
    const stats = {
      chunks: total,
      cachedChunks,
      calls,
      translatedBlocks,
      chars,
      direction: direction.id,
    };
    log("[book-translate]", stats);
    return { chapters: output, stats };
  }

  return { translateBook };
}
