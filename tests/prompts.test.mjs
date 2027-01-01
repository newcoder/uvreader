import test from "node:test";
import assert from "node:assert/strict";

import { PROMPT_GROUPS, readPrompt } from "../scripts/generate-prompts.mjs";

test("bundled prompt modules stay in sync with prompts/*.txt", async () => {
  for (const group of PROMPT_GROUPS) {
    const imported = await import(new URL(`../${group.target}`, import.meta.url).href);
    for (const prompt of group.prompts) {
      assert.equal(
        imported[prompt.name],
        readPrompt(prompt.file),
        `${group.target} ${prompt.name} must match prompts/${prompt.file}`,
      );
    }
  }
});

test("prompt documents exist and are non-empty", () => {
  const names = new Set();
  for (const group of PROMPT_GROUPS) {
    for (const prompt of group.prompts) {
      assert.equal(names.has(prompt.file), false, `duplicate prompt file mapping: ${prompt.file}`);
      names.add(prompt.file);
      assert.ok(readPrompt(prompt.file).trim().length > 0, `${prompt.file} is empty`);
    }
  }
  assert.ok(names.size >= 25);
});

test("EbookCraft sidecar prompts live in the shared prompts directory", () => {
  for (const file of [
    "publish-review-system.txt",
    "publish-review-user.txt",
    "extraction-repair-system.txt",
    "extraction-repair-user.txt",
    "navigation-repair-system.txt",
    "navigation-repair-user.txt",
    "structure-repair-headings-system.txt",
    "structure-repair-headings-user.txt",
    "structure-repair-headers-system.txt",
    "structure-repair-headers-user.txt",
    "structure-repair-notes-system.txt",
    "structure-repair-notes-user.txt",
    "note-marker-repair-system.txt",
    "note-marker-repair-user.txt",
  ]) {
    assert.ok(readPrompt(file).trim().length > 0, `prompts/${file} is empty`);
  }
});
