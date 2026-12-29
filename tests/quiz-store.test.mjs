import assert from "node:assert/strict";
import test from "node:test";

import { gradeQuizAttempt } from "../packages/reader/src/quiz-grade.js";
import {
  QUIZ_ATTEMPT_SCHEMA,
  QUIZ_PAPER_SCHEMA,
  QUIZ_STORE_SCHEMA,
  createQuizStore,
  quizHash,
  quizManifestHash,
  quizPaperKey,
  quizQuestionKey,
} from "../packages/reader/src/quiz-store.js";

function memoryAdapter() {
  const files = new Map();
  const dirs = new Set();
  return {
    files,
    async exists(path) { return files.has(path) || dirs.has(path); },
    async read(path) { if (!files.has(path)) throw new Error(`missing ${path}`); return files.get(path); },
    async write(path, value) { files.set(path, value); },
    async process(path, update) { files.set(path, String(update(files.get(path) ?? ""))); },
    async mkdir(path) { dirs.add(path); },
    async list(path) {
      const prefix = `${path}/`;
      const names = new Set();
      for (const file of files.keys()) if (file.startsWith(prefix)) {
        const rest = file.slice(prefix.length);
        if (!rest.includes("/")) names.add(rest);
      }
      return [...names];
    },
  };
}

const manifest = {
  schema: "uvreader.quiz-page/v1",
  paperId: "paper-1",
  title: "试卷一",
  questions: [
    { id: "q1", number: "1", type: "choice", stemHtml: "<p>1+1</p>", options: [{ key: "A", html: "1" }, { key: "B", html: "2" }], answer: "B" },
    { id: "q2", number: "2", type: "true_false", stemHtml: "<p>地球是圆的</p>", options: [], answer: "T" },
  ],
};

test("quiz store keeps attempts and drafts without a wrong-question index", async () => {
  const adapter = memoryAdapter();
  const store = createQuizStore({ adapter, root: "reading", now: () => 1000 });
  const paperKey = quizPaperKey({ htmlPath: "paper.html", manifest });
  await store.ensurePaper(paperKey, {
    title: manifest.title,
    htmlPath: "paper.html",
    manifestHash: "hash-1",
  });
  assert.equal(await store.saveDraft(paperKey, { startedAt: 10, answers: { q1: "B" }, manifestHash: "hash-1" }), true);
  assert.equal((await store.loadPaper(paperKey)).paper.draft.answers.q1, "B");
  assert.equal((await store.readIndex()).papers[paperKey].hasDraft, true);
  const graded = gradeQuizAttempt({
    manifest,
    answers: { q1: "A", q2: "T" },
    questionKeys: { q1: quizQuestionKey(manifest.questions[0]), q2: quizQuestionKey(manifest.questions[1]) },
  });
  assert.deepEqual(graded.summary, { total: 2, correct: 1, wrong: 1, unanswered: 0, ungraded: 0, score: 50, gradedTotal: 2 });
  const saved = await store.submitAttempt(paperKey, {
    attemptId: "a1",
    startedAt: 10,
    submittedAt: 2000,
    durationSec: 25,
    manifestHash: "hash-1",
    answers: graded.answers,
    summary: graded.summary,
  });
  assert.equal(saved.draft, null);
  assert.equal(saved.attempts.length, 1);
  assert.equal(saved.wrong, undefined);
  const summary = (await store.readIndex()).papers[paperKey];
  assert.equal(summary.attempts, 1);
  assert.equal(summary.lastScore, 50);
  assert.equal(summary.lastDurationSec, 25);
  assert.equal(summary.lastPageScore, null);
  assert.equal(summary.hasDraft, false);
  assert.equal(await store.updateAttemptResult(paperKey, { attemptId: "a1", pageScore: 9, pageScoreTotal: 50 }), true);
  const updatedSummary = (await store.readIndex()).papers[paperKey];
  assert.equal(updatedSummary.lastPageScore, 9);
  assert.equal(updatedSummary.lastPageScoreTotal, 50);
  const updatedPaper = (await store.loadPaper(paperKey)).paper;
  assert.equal(updatedPaper.attempts[0].pageScore, 9);
  assert.equal(updatedPaper.attempts[0].pageScoreTotal, 50);
  assert.equal(updatedPaper.attempts.length, 1);
});

test("quiz identity keys are stable for the same source and question content", () => {
  const a = quizQuestionKey(manifest.questions[0]);
  const b = quizQuestionKey({ ...manifest.questions[0], stemHtml: "<p>  1+1 </p>" });
  assert.equal(a, b);
  assert.notEqual(quizPaperKey({ htmlPath: "a.html" }), quizPaperKey({ htmlPath: "b.html" }));
});

test("quiz manifest hashes and paper keys follow their documented fallbacks", () => {
  assert.equal(quizManifestHash(manifest), quizManifestHash(JSON.parse(JSON.stringify(manifest))));
  assert.notEqual(quizManifestHash(manifest), quizManifestHash({ questions: [manifest.questions[0]] }));
  assert.equal(quizManifestHash({}), quizHash("[]"));
  assert.equal(quizManifestHash(), quizHash("[]"));

  assert.equal(quizPaperKey(), `p_${quizHash("quiz")}`);
  assert.equal(
    quizPaperKey({ sourcePath: "/a.pdf", htmlPath: "b.html" }),
    quizPaperKey({ sourcePath: "/a.pdf" }),
    "sourcePath wins over htmlPath",
  );
  assert.equal(
    quizPaperKey({ manifest: { source: { path: "/m.pdf" }, paperId: "id", title: "t" }, htmlPath: "b.html" }),
    quizPaperKey({ manifest: { source: { path: "/m.pdf" } } }),
    "manifest source path is used before htmlPath",
  );
  assert.equal(
    quizPaperKey({ htmlPath: "b.html", manifest: { paperId: "id", title: "t" } }),
    quizPaperKey({ htmlPath: "b.html" }),
  );
  assert.equal(
    quizPaperKey({ manifest: { paperId: "paper-x", title: "t" } }),
    quizPaperKey({ manifest: { paperId: "paper-x" } }),
  );
  assert.equal(
    quizPaperKey({ manifest: { title: "t" } }),
    quizPaperKey({ manifest: { title: "t" } }),
  );
  assert.equal(quizPaperKey({ manifest: { title: "" } }), `p_${quizHash("quiz")}`);

  assert.equal(quizQuestionKey(), `q_${quizHash("||")}`);
  assert.equal(
    quizQuestionKey({ type: "choice", stemText: "题干", options: [{ key: "A", text: "甲" }] }),
    quizQuestionKey({ type: "choice", stemHtml: "<p>题 干</p>", options: [{ key: "A", html: "甲" }] }),
  );
  assert.notEqual(
    quizQuestionKey({ type: "choice", stemHtml: "题干", options: [] }),
    quizQuestionKey({ type: "multi", stemHtml: "题干", options: [] }),
  );
});

test("quiz store blocks writes for a corrupt paper file and reports it without overwriting", async () => {
  const adapter = memoryAdapter();
  const store = createQuizStore({ adapter, root: "reading", now: () => 1000 });
  const paperKey = "p_corrupt";
  const paperPath = `reading/_quiz/papers/${paperKey}.json`;
  adapter.files.set(paperPath, "{broken");

  const loaded = await store.loadPaper(paperKey);
  assert.equal(loaded.status, "unreadable");
  assert.ok(loaded.error);
  await assert.rejects(() => store.ensurePaper(paperKey, { title: "T" }), /答题记录文件损坏/);
  assert.equal(await store.saveDraft(paperKey, { answers: { q1: "A" } }), false);
  assert.equal(await store.clearDraft(paperKey), false);
  await assert.rejects(() => store.submitAttempt(paperKey, { attemptId: "a1" }), /答题记录文件不可用/);
  assert.equal(await store.updateAttemptResult(paperKey, { attemptId: "a1", pageScore: 1 }), false);
  assert.equal(adapter.files.get(paperPath), "{broken", "the damaged paper file is preserved");
  const backups = [...adapter.files.keys()].filter((file) => file.includes(".corrupt-") && file.endsWith(".bak"));
  assert.ok(backups.length >= 1, "a recovery copy is written for the damaged paper");
  assert.equal(adapter.files.get(backups[0]), "{broken");

  const good = await store.ensurePaper("p_good", { title: "好试卷" });
  assert.equal(good.title, "好试卷", "the queue remains usable after failed operations");
});

test("quiz store reports missing papers and keeps the queue usable", async () => {
  const adapter = memoryAdapter();
  const store = createQuizStore({ adapter, root: "reading", now: () => 100 });
  const key = "p_missing";
  assert.deepEqual(await store.loadPaper(key), { status: "missing", paper: null });
  assert.equal(await store.saveDraft(key, { answers: { q1: "A" } }), false);
  assert.equal(await store.clearDraft(key), false);
  await assert.rejects(() => store.submitAttempt(key, { attemptId: "a1" }), /答题记录文件不可用/);
  assert.equal(await store.updateAttemptResult(key, { attemptId: "a1" }), false);
  const paper = await store.ensurePaper(key, { title: "新试卷" });
  assert.equal(paper.title, "新试卷");
  assert.equal(paper.draft, null);
  assert.deepEqual(paper.attempts, []);
});

test("quiz store clears drafts only when one exists and clones saved drafts", async () => {
  const adapter = memoryAdapter();
  const store = createQuizStore({ adapter, root: "reading", now: () => 500 });
  const key = quizPaperKey({ htmlPath: "paper.html", manifest });
  await store.ensurePaper(key, { title: manifest.title, htmlPath: "paper.html", manifestHash: "h" });
  assert.equal(await store.clearDraft(key), false, "no draft yet");
  const draft = { answers: { q1: "A" } };
  await store.saveDraft(key, draft);
  draft.answers.q1 = "B";
  assert.equal((await store.loadPaper(key)).paper.draft.answers.q1, "A");
  assert.equal((await store.readIndex()).papers[key].hasDraft, true);
  assert.equal(await store.clearDraft(key), true);
  assert.equal((await store.loadPaper(key)).paper.draft, null);
  assert.equal((await store.readIndex()).papers[key].hasDraft, false);
  assert.equal(await store.clearDraft(key), false, "second clear is a no-op");
  await store.saveDraft(key, { answers: {} });
  assert.equal((await store.readIndex()).papers[key].hasDraft, false, "an empty draft is not flagged");
  await store.drain();
});

test("quiz store caps attempts, fills defaults and ignores mismatched or invalid result patches", async () => {
  const adapter = memoryAdapter();
  let clock = 1000;
  const store = createQuizStore({ adapter, root: "/reading/", now: () => clock });
  assert.equal(store.root, "reading/_quiz");
  const key = "p_cap";
  const created = await store.ensurePaper(key, {});
  assert.equal(created.title, "答题页");
  assert.equal(created.schema, QUIZ_PAPER_SCHEMA);
  assert.equal(await store.updateAttemptResult(key, { attemptId: "a1" }), false, "no attempts yet");

  const first = await store.submitAttempt(key, {});
  assert.equal(first.attempts.length, 1);
  assert.equal(first.attempts[0].attemptId, `attempt-${(1000).toString(36)}`);
  assert.equal(first.attempts[0].submittedAt, 1000);
  assert.equal(first.attempts[0].schema, QUIZ_ATTEMPT_SCHEMA);

  for (let index = 1; index <= 51; index += 1) {
    clock = 1000 + index;
    await store.submitAttempt(key, { attemptId: `a${index}`, submittedAt: index });
  }
  const loaded = (await store.loadPaper(key)).paper;
  assert.equal(loaded.attempts.length, 50, "attempts are capped at 50");
  assert.equal(loaded.attempts[0].attemptId, "a2");
  assert.equal(loaded.attempts.at(-1).attemptId, "a51");
  const summary = (await store.readIndex()).papers[key];
  assert.equal(summary.attempts, 50);
  assert.equal(summary.lastAttemptAt, 51);

  assert.equal(await store.updateAttemptResult(key, { attemptId: "wrong", pageScore: 5 }), false);
  assert.equal((await store.loadPaper(key)).paper.attempts.at(-1).pageScore, undefined);
  assert.equal(await store.updateAttemptResult(key, { attemptId: "a51", pageScore: "abc", pageScoreTotal: 0 }), true);
  assert.equal((await store.loadPaper(key)).paper.attempts.at(-1).pageScore, undefined);
  assert.equal(await store.updateAttemptResult(key, { attemptId: "a51", pageScore: "", pageScoreTotal: "bad" }), true);
  assert.equal((await store.loadPaper(key)).paper.attempts.at(-1).pageScoreTotal, undefined);
  assert.equal(await store.updateAttemptResult(key, { attemptId: "a51", pageScore: 0, pageScoreTotal: "50" }), true);
  const scored = (await store.loadPaper(key)).paper.attempts.at(-1);
  assert.equal(scored.pageScore, 0);
  assert.equal(scored.pageScoreTotal, 50);
  const scoredSummary = (await store.readIndex()).papers[key];
  assert.equal(scoredSummary.lastPageScore, 0);
  assert.equal(scoredSummary.lastPageScoreTotal, 50);
  assert.equal(await store.updateAttemptResult(key, { attemptId: "a51", pageScoreTotal: -5 }), true);
  assert.equal((await store.loadPaper(key)).paper.attempts.at(-1).pageScoreTotal, 50, "non-positive totals are ignored");

  const legacyKey = "p_no_attempt_id";
  await store.ensurePaper(legacyKey, {});
  const legacyPath = `reading/_quiz/papers/${legacyKey}.json`;
  const legacyRaw = JSON.parse(adapter.files.get(legacyPath));
  legacyRaw.attempts = [{ submittedAt: 5 }];
  adapter.files.set(legacyPath, JSON.stringify(legacyRaw));
  assert.equal(await store.updateAttemptResult(legacyKey, { pageScore: 7 }), true);
  assert.equal((await store.loadPaper(legacyKey)).paper.attempts[0].pageScore, 7);
});

test("quiz store preserves metadata, drops legacy fields and normalizes damaged index data", async () => {
  const adapter = memoryAdapter();
  const store = createQuizStore({ adapter, root: "reading", now: () => 1000 });
  const key = "p_meta";
  const created = await store.ensurePaper(key, {
    title: "旧标题",
    htmlPath: "a.html",
    manifestHash: "h1",
    source: { path: "s.pdf" },
  });
  assert.equal(created.title, "旧标题");
  assert.deepEqual(created.source, { path: "s.pdf" });
  assert.equal(created.htmlPath, "a.html");
  assert.equal(created.manifestHash, "h1");

  const refreshed = await store.ensurePaper(key, { title: "新标题" });
  assert.equal(refreshed.title, "新标题");
  assert.equal(refreshed.htmlPath, "a.html", "omitted meta keeps the stored htmlPath");
  assert.equal(refreshed.manifestHash, "h1", "omitted meta keeps the stored manifestHash");
  assert.deepEqual(refreshed.source, { path: "s.pdf" }, "omitted meta keeps the stored source");
  const indexSummary = (await store.readIndex()).papers[key];
  assert.equal(indexSummary.sourcePath, "s.pdf");
  assert.equal(indexSummary.htmlPath, "a.html");

  const file = `reading/_quiz/papers/${key}.json`;
  const raw = JSON.parse(adapter.files.get(file));
  raw.wrong = { q1: 1 };
  raw.questions = [manifest.questions[0]];
  raw.draft = { answers: { q1: "A" } };
  adapter.files.set(file, JSON.stringify(raw));
  const cleaned = await store.ensurePaper(key, {});
  assert.equal("wrong" in cleaned, false);
  assert.equal("questions" in cleaned, false);
  assert.equal(cleaned.draft.answers.q1, "A");
  assert.equal((await store.readIndex()).papers[key].hasDraft, true);
  const savedRaw = JSON.parse(adapter.files.get(file));
  assert.equal("wrong" in savedRaw, false);
  assert.equal("questions" in savedRaw, false);

  adapter.files.set(store.indexPath, JSON.stringify({ schema: "old", updatedAt: "77", papers: { [key]: { title: "T" } } }));
  const normalized = await store.readIndex();
  assert.equal(normalized.schema, QUIZ_STORE_SCHEMA);
  assert.equal(normalized.updatedAt, 77);
  assert.equal(normalized.papers[key].title, "T");
  for (const broken of [JSON.stringify({ papers: null }), "[]", "{broken"]) {
    adapter.files.set(store.indexPath, broken);
    assert.deepEqual(await store.readIndex(), { schema: QUIZ_STORE_SCHEMA, updatedAt: 0, papers: {} });
  }
});
