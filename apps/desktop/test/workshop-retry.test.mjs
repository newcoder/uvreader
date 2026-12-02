import assert from "node:assert/strict";
import test from "node:test";

import { bookBuildRetrySource, bookBuildRetryTranslationMode } from "../src/shared/workshop-retry.js";

test("a history book-build retries from bookPath when detail is only the title", () => {
  const task = {
    kind: "book-build",
    title: "生成双语对照电子书",
    detail: "Machine Learning Topography Prediction and Optimization in Maskless Grayscale Laser Lithography",
    bookPath: "Spaces/无掩膜光刻研究/books/Machine Learning Topography Prediction and Optimization in Maskless Grayscale Laser Lithography.pdf",
    source: "",
  };
  assert.equal(bookBuildRetrySource(task), task.bookPath);
  assert.deepEqual(bookBuildRetryTranslationMode(task.title), { mode: "stacked" });
});

test("a normal detail path wins and no source is left empty", () => {
  assert.equal(
    bookBuildRetrySource({ detail: "Books/a.pdf · 上下对照", bookPath: "Spaces/x/books/b.pdf" }),
    "Books/a.pdf",
  );
  assert.equal(bookBuildRetrySource({ detail: "普通书名", bookPath: "Books/c.docx" }), "Books/c.docx");
  assert.equal(bookBuildRetrySource({ detail: "普通书名", bookPath: "", source: "" }), "");
});

test("translation mode is recovered from the task title", () => {
  assert.deepEqual(bookBuildRetryTranslationMode("生成左右对照电子书"), { mode: "side" });
  assert.deepEqual(bookBuildRetryTranslationMode("生成译文电子书"), { mode: "translated" });
  assert.deepEqual(bookBuildRetryTranslationMode("生成文白对照电子书"), { mode: "stacked", classical: true });
  assert.deepEqual(bookBuildRetryTranslationMode("生成简体电子书"), { mode: "script", script: "s" });
  assert.deepEqual(bookBuildRetryTranslationMode("生成电子书"), { mode: "none" });
});
