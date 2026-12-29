// 书坊的 LLM 辅助(W2-1):AI 元数据推断 / AI 封面文案。
// 走桌面壳已有的 AI 运行时(与伴读同一套供应商 / 模型 / 密钥,不新增设置项),
// 以任务队列 runner 的形式跑:进度进任务行、取消转发给 AI 运行时、失败只影响这条任务。
// 结果只作为「建议」返回(result;不落盘、不改文件),由面板显式「应用」——可选、可撤销。
import { createAiRuntime } from "./ai-runtime.js";
import fs from "node:fs";
import { applyChapterRule, collectChapterCandidates, describeChapterRule, normalizeChapterRule } from "../shared/chapter-rules.js";
import { decodeText } from "../shared/text-encoding.js";
import { diffParagraphs, guardCleanupBlock, splitCleanupBlocks } from "../shared/text-issues.js";
import path from "node:path";
import { renderPrompt } from "../../../../packages/reader/src/prompt-render.js";
import { applyOperation, applyRepairEdits } from "../../../../packages/reader/src/text-repair-ops.js";
import {
  EXTRACTION_REPAIR_SYSTEM_PROMPT,
  EXTRACTION_REPAIR_USER_PROMPT,
  WORKSHOP_CHAPTER_SYSTEM_PROMPT,
  WORKSHOP_CHAPTER_USER_PROMPT,
  WORKSHOP_COVER_COPY_SYSTEM_PROMPT,
  WORKSHOP_COVER_COPY_USER_PROMPT,
  WORKSHOP_METADATA_SYSTEM_PROMPT,
  WORKSHOP_METADATA_USER_PROMPT,
} from "./prompt-texts.js";

// 提示词要求模型只吐 JSON;解析在 parseAiJson 里容错(围栏、前后废话都能剥掉)。

function trimText(value, max) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

// 元数据:书名 / 作者 / 语言 / 丛书 / 标签。空字段给空串(面板按「只填空的」应用)。
export function normalizeAiMetadata(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  const tags = Array.isArray(data.tags)
    ? data.tags.map((tag) => trimText(tag, 24)).filter(Boolean).slice(0, 5)
    : [];
  return {
    title: trimText(data.title, 80),
    author: trimText(data.author, 60),
    language: trimText(data.language, 12).toLowerCase(),
    series: trimText(data.series, 60),
    tags,
  };
}

// 封面文案:书名 / 副标题 / 系列(与封面模板的三个文案位对应)。
export function normalizeAiCoverCopy(raw) {
  const data = raw && typeof raw === "object" ? raw : {};
  return {
    title: trimText(data.title, 80),
    subtitle: trimText(data.subtitle, 40),
    series: trimText(data.series, 60),
  };
}

export function buildMetadataMessages({ text = "", fileName = "" } = {}) {
  return [
    { role: "system", content: WORKSHOP_METADATA_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(WORKSHOP_METADATA_USER_PROMPT, {
        fileName: fileName || "(未知)",
        text,
      }),
    },
  ];
}

export function buildCoverCopyMessages({ text = "", fileName = "" } = {}) {
  return [
    { role: "system", content: WORKSHOP_COVER_COPY_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(WORKSHOP_COVER_COPY_USER_PROMPT, {
        fileName: fileName || "(未知)",
        text,
      }),
    },
  ];
}

// 从模型回答里抠出 JSON:剥掉代码围栏与前后废话,只取第一个成对的花括号块。
export function parseAiJson(answer) {
  let text = String(answer ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  text = text.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export const AI_TASK_SPECS = Object.freeze({
  "ai-metadata": Object.freeze({
    title: "AI 推断元数据",
    maxChars: 8000,
    timeoutMs: 120_000,
    messages: buildMetadataMessages,
    normalize: normalizeAiMetadata,
    summary: (data) => [data.title && `《${data.title}》`, data.author, data.language].filter(Boolean).join(" · ") || "(没有推断出书名)",
    detail: (data) => (data.tags?.length ? `标签:${data.tags.join(" / ")}` : "书名 / 作者"),
  }),
  "ai-cover-copy": Object.freeze({
    title: "AI 封面文案",
    maxChars: 8000,
    timeoutMs: 120_000,
    messages: buildCoverCopyMessages,
    normalize: normalizeAiCoverCopy,
    summary: (data) => [data.title && `《${data.title}》`, data.subtitle].filter(Boolean).join(" · ") || "(没有给出文案)",
    detail: (data) => (data.series ? `系列:${data.series}` : "封面书名 / 副标题"),
  }),
});

// 面板传来的配置就是伴读那份(见 ai-pi.js 的 runtimeConfig):这里只做白名单拷贝,
// 免得把设置里的别的字段带进运行时。
export function normalizeAiConfig(raw) {
  const config = raw && typeof raw === "object" ? raw : {};
  return {
    id: String(config.id || ""),
    name: String(config.name || config.id || ""),
    base: String(config.base || ""),
    model: String(config.model || ""),
    thinking: config.thinking === true,
    supportsThinking: config.supportsThinking === true,
    compat: config.compat && typeof config.compat === "object" ? config.compat : null,
    key: String(config.key || ""),
    needsKey: config.needsKey === true,
  };
}

export function aiFailureText(result = {}) {
  const reason = String(result?.reason || "");
  if (reason === "cancelled") return "已取消";
  if (reason === "nokey") return "AI 还没有密钥:在「设置 → AI 助读」里填好密钥";
  if (reason === "notconfigured") return "AI 还没配置好:先在「设置 → AI 助读」里选供应商与模型";
  if (reason === "emptyanswer") return "AI 只返回了思考过程，没有返回正文；请重试或换用非思考模型";
  const message = String(result?.message || reason || "").trim();
  return `AI 请求失败${message ? `:${message.slice(0, 160)}` : ""}`;
}

export function createAiRunner({ aiRuntime = createAiRuntime(), log = () => {} } = {}) {
  return async function runAiTask(kind, { payload = {}, report = () => {}, signal } = {}) {
    const spec = AI_TASK_SPECS[String(kind || "")];
    if (!spec) throw new Error(`未知的 AI 任务:${kind || "(空)"}`);
    const config = normalizeAiConfig(payload.config);
    if (!config.id || !config.base || !config.model) {
      throw new Error("AI 还没配置好:先在「设置 → AI 助读」里选供应商与模型");
    }
    const text = String(payload.text || "").slice(0, spec.maxChars);
    if (text.trim().length < 20) {
      throw new Error("没有可用的正文:PDF / Office 书稿请先跑一次「内容提取」,或直接选 txt / Markdown 书稿");
    }
    const requestId = `workshop-ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // 取消:任务被取消时把 abort 转发给 AI 运行时(与伴读同一个请求表)。
    // 进来时就已经取消(排队期间被点掉)的,不发请求。
    if (signal?.aborted) throw new Error("已取消");
    const onAbort = () => aiRuntime.abort(requestId);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    report({ label: "AI 请求中…" });
    let result;
    try {
      result = await aiRuntime.stream({
        requestId,
        config,
        messages: spec.messages({ text, fileName: String(payload.fileName || "") }),
        options: { timeoutMs: spec.timeoutMs },
      });
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }
    if (!result?.ok) throw new Error(aiFailureText(result));
    const parsed = parseAiJson(result.answer);
    if (!parsed) throw new Error("AI 返回的不是可用的 JSON(可以重试一次)");
    const data = spec.normalize(parsed);
    log("[workshop-ai]", kind, spec.summary(data));
    return { output: spec.summary(data), detail: spec.detail(data), result: data };
  };
}

export function registerAiRunners(workshop, { aiRuntime = createAiRuntime(), vaultRoot = "", cacheRoot = "", log = () => {} } = {}) {
  const run = createAiRunner({ aiRuntime, log });
  const disposers = Object.keys(AI_TASK_SPECS).map((kind) => workshop.register(kind, (request) => run(kind, request)));
  // AI 分章建议:读源文件、抽候选行,让模型归纳**规则**,本地套回全书并验证(见 shared/chapter-rules.js)。
  const chapters = createChapterRunner({ aiRuntime, readSource: createSourceReader({ vaultRoot }), log });
  disposers.push(workshop.register("ai-chapters", (request) => chapters(request)));
  // AI 清理:本地体检(shared/text-issues.js)由面板负责;这里只做「按块最小修正 + 护栏」。
  const cleanup = createCleanupRunner({ aiRuntime, cacheRoot, log });
  disposers.push(workshop.register("ai-clean", (request) => cleanup(request)));
  return () => disposers.forEach((dispose) => dispose());
}

// ── AI 清理(ai-clean)──────────────────────────────────────────────────
// 与 EbookCraft 提取修复共用 prompts/extraction-repair-*.txt 的严格操作协议:
// 模型只能返回绑定原文 quote 的操作,本地校验应用后再过四道护栏(见 shared/text-issues.js
// 的 guardCleanupBlock),任何一块被判成「改写」或返回无效就保留原文。
// 结果落盘(不把整本书塞进任务状态),只回传摘要与对比样例。

export function buildCleanupMessages(block) {
  const blocks = JSON.stringify([{ id: "b1", line: 1, text: String(block ?? "") }], null, 1);
  return [
    { role: "system", content: EXTRACTION_REPAIR_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(EXTRACTION_REPAIR_USER_PROMPT, { hints: "[]", blocks }),
    },
  ];
}

function applyCleanupAnswer(blockText, answer) {
  const parsed = parseAiJson(answer);
  if (!parsed || !Array.isArray(parsed.operations)) return { ok: false, text: "" };
  const block = {
    id: "b1",
    lines: [{ text: blockText, start: 0, line: 1 }],
    text: blockText,
  };
  const edits = [];
  const warnings = [];
  for (const op of parsed.operations) {
    if (!op || typeof op !== "object") continue;
    applyOperation(op, block, edits, warnings);
  }
  const merged = applyRepairEdits(blockText, edits, { warnings });
  return { ok: true, text: merged.text };
}

export function createCleanupRunner({ aiRuntime = createAiRuntime(), cacheRoot = "", log = () => {} } = {}) {
  return async function runCleanupTask({ payload = {}, report = () => {}, signal } = {}) {
    const config = normalizeAiConfig(payload.config);
    if (!config.id || !config.base || !config.model) {
      throw new Error("AI 还没配置好:先在「设置 → AI 助读」里选供应商与模型");
    }
    const chapters = (Array.isArray(payload.chapters) ? payload.chapters : [])
      .map((chapter) => ({
        index: Number(chapter?.index) || 0,
        title: String(chapter?.title || ""),
        text: String(chapter?.text || ""),
      }))
      .filter((chapter) => chapter.text.trim());
    if (!chapters.length) throw new Error("没有选中要清理的章节");
    const jobs = [];
    for (const chapter of chapters) {
      for (const block of splitCleanupBlocks(chapter.text)) jobs.push({ chapter, block });
    }
    if (!jobs.length) throw new Error("选中的章节里没有正文");
    if (jobs.length > 200) throw new Error(`要清理 ${jobs.length} 块,一次跑不完:先少选几章(建议一次 ≤ 200 块)`);

    const requestBase = `workshop-clean-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const byChapter = new Map();
    let calls = 0;
    let rejected = 0;
    for (let index = 0; index < jobs.length; index += 1) {
      if (signal?.aborted) throw new Error("已取消");
      const job = jobs[index];
      report({ done: index, total: jobs.length, label: `AI 清理 ${index + 1}/${jobs.length} 块` });
      const requestId = `${requestBase}-${index}`;
      const onAbort = () => aiRuntime.abort(requestId);
      signal?.addEventListener?.("abort", onAbort, { once: true });
      let result;
      try {
        result = await aiRuntime.stream({
          requestId,
          config,
          messages: buildCleanupMessages(job.block),
          options: { timeoutMs: 180_000, maxTokens: 12000 },
        });
      } finally {
        signal?.removeEventListener?.("abort", onAbort);
      }
      calls += 1;
      const repaired = result?.ok ? applyCleanupAnswer(job.block, result.answer) : { ok: false, text: "" };
      const cleaned = repaired.ok ? repaired.text : "";
      const guard = cleaned
        ? guardCleanupBlock(job.block, cleaned)
        : { ok: false, reason: result?.ok ? "AI 返回的修复 JSON 无效" : aiFailureText(result) };
      if (!guard.ok) rejected += 1;
      const entry = byChapter.get(job.chapter.index)
        || { index: job.chapter.index, title: job.chapter.title, original: job.chapter.text, blocks: [] };
      entry.blocks.push(guard.ok ? cleaned : job.block);
      byChapter.set(job.chapter.index, entry);
    }
    report({ done: jobs.length, total: jobs.length, label: "整理清理结果…" });

    const chaptersOut = [];
    const samples = [];
    for (const entry of byChapter.values()) {
      const text = entry.blocks.join("\n\n");
      const diff = diffParagraphs(entry.original, text, { max: 20 });
      chaptersOut.push({ index: entry.index, title: entry.title, text, changed: diff.total, chars: text.length });
      for (const change of diff.changes) {
        if (samples.length >= 20) break;
        samples.push({ index: entry.index, title: entry.title, ...change });
      }
    }
    let file = "";
    if (cacheRoot) {
      try {
        const dir = path.join(String(cacheRoot), "ai-clean");
        fs.mkdirSync(dir, { recursive: true });
        file = path.join(dir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.json`);
        fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, chapters: chaptersOut }, null, 2), "utf8");
      } catch (error) {
        log("[workshop-ai] ai-clean result could not be saved", error);
      }
    }
    const changed = chaptersOut.reduce((sum, chapter) => sum + chapter.changed, 0);
    log("[workshop-ai] ai-clean", calls, "calls,", rejected, "rejected,", changed, "changes");
    return {
      output: `清理 ${chaptersOut.length} 章 · 改动 ${changed} 处${rejected ? ` · 丢弃 ${rejected} 块` : ""}`,
      detail: changed ? `${samples[0]?.after || ""}`.slice(0, 40) : "没有需要改的地方",
      result: {
        file,
        calls,
        rejected,
        changed,
        chapters: chaptersOut.map(({ text: _text, ...rest }) => rest),
        samples,
      },
    };
  };
}

// ── AI 分章建议(ai-chapters)────────────────────────────────────────────
// 整本 15MB 的书不可能喂给模型,所以:本地抽「像标题的行」→ 模型只回答规则(封闭集合)→
// 本地套用 + 验证 → 只回传规则与预览(章数 / 前几个 / 末几个标题),正文不进结果。

// 主进程读书稿:txt / md 直接读(按编码解码);PDF / Office 读同目录「内容提取」的 md 产物。
// 书库里的书稿给的是相对路径,这里用 vaultRoot 补成绝对路径。
export function createSourceReader({ fsImpl = fs, vaultRoot = "" } = {}) {
  const resolvePath = (source) => {
    const value = String(source || "").replace(/\\/g, "/");
    if (!value || /^[a-zA-Z]:\//.test(value) || value.startsWith("//")) return value;
    const root = String(vaultRoot || "").replace(/\\/g, "/").replace(/\/+$/, "");
    return root ? `${root}/${value}` : value;
  };
  return async function readSource(source) {
    const target = resolvePath(source);
    if (!target) return "";
    if (/\.(txt|md|markdown)$/i.test(target)) {
      try { return decodeText(fsImpl.readFileSync(target)); } catch { return ""; }
    }
    const sibling = target.replace(/\.[^./\\]+$/, ".md");
    try { return fsImpl.existsSync(sibling) ? decodeText(fsImpl.readFileSync(sibling)) : ""; } catch { return ""; }
  };
}

// 判断风格用的正文片段:开头 + 中间 + 结尾各取一段(卷首说明/目录页常在开头,单看开头会误判)。
export function sourceSample(text, { head = 700, mid = 400, tail = 400 } = {}) {
  const value = String(text ?? "");
  if (value.length <= head + mid + tail) return value;
  const middle = Math.floor(value.length / 2);
  return [value.slice(0, head), value.slice(middle, middle + mid), value.slice(-tail)].join("\n…\n");
}

export function buildChapterMessages({ candidates = [], total = 0, truncated = false, sample = "", fileName = "" } = {}) {
  const list = candidates.map((item) => `${item.no}\t${item.text}`).join("\n");
  return [
    { role: "system", content: WORKSHOP_CHAPTER_SYSTEM_PROMPT },
    {
      role: "user",
      content: renderPrompt(WORKSHOP_CHAPTER_USER_PROMPT, {
        samplingNote: truncated ? `共 ${total} 行,这里是均匀采样。` : `共 ${total} 行,全部列出。`,
        fileName: fileName || "(未知)",
        sample,
        candidates: list,
      }),
    },
  ];
}

export function createChapterRunner({ aiRuntime = createAiRuntime(), readSource = createSourceReader(), log = () => {} } = {}) {
  return async function runChapterTask({ payload = {}, report = () => {}, signal } = {}) {
    const config = normalizeAiConfig(payload.config);
    if (!config.id || !config.base || !config.model) {
      throw new Error("AI 还没配置好:先在「设置 → AI 助读」里选供应商与模型");
    }
    const source = String(payload.source || "");
    if (!source) throw new Error("没有书稿:先选一份书稿");
    report({ label: "读书稿…" });
    const text = await readSource(source);
    if (!text || text.trim().length < 200) {
      throw new Error("读不到书稿正文:PDF / Office 请先跑一次「内容提取」,或直接选 txt / Markdown");
    }
    const candidates = collectChapterCandidates(text);
    if (candidates.total < 2) throw new Error("这本书里没找到像章节标题的行");
    report({ label: "AI 判断章名形态…" });
    if (signal?.aborted) throw new Error("已取消");
    const requestId = `workshop-ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const onAbort = () => aiRuntime.abort(requestId);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    let result;
    try {
      result = await aiRuntime.stream({
        requestId,
        config,
        messages: buildChapterMessages({
          candidates: candidates.lines,
          total: candidates.total,
          truncated: candidates.truncated,
          sample: sourceSample(text),
          fileName: String(payload.fileName || ""),
        }),
        options: { timeoutMs: 120_000 },
      });
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
    }
    if (!result?.ok) throw new Error(aiFailureText(result));
    const parsed = parseAiJson(result.answer);
    const rule = normalizeChapterRule(parsed);
    if (!rule) throw new Error("AI 没给出可用的章名规则(可以重试一次)");
    report({ label: "按规则切章…" });
    const applied = applyChapterRule(text, rule);
    if (applied.error) throw new Error(`按 AI 给的规则切不出章节:${applied.error}`);
    const shape = describeChapterRule(rule);
    log("[workshop-ai] ai-chapters", applied.count, shape);
    return {
      output: `${applied.count} 章 · ${shape}`,
      detail: `${applied.first[0] || ""} … ${applied.last[applied.last.length - 1] || ""}`,
      result: {
        rule,
        count: applied.count,
        first: applied.first,
        last: applied.last,
        candidates: candidates.total,
        truncated: candidates.truncated,
      },
    };
  };
}
