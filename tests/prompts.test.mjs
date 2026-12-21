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
