// Prompt files live in the shared UV Reader prompts/ directory so UV Reader
// and EbookCraft read the same source of truth.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const uvRoot = path.resolve(
  process.env.QBR_UVREADER_ROOT || path.resolve(here, "../.."),
);
const promptsDir = path.join(uvRoot, "prompts");

export function readPromptFile(name) {
  return fs
    .readFileSync(path.join(promptsDir, name), "utf8")
    .replace(/\r\n?/g, "\n")
    .trim();
}

export function renderTemplate(template, values) {
  let text = template;
  for (const [key, value] of Object.entries(values)) {
    text = text.replaceAll(`{{${key}}}`, String(value ?? ""));
  }
  return text;
}

export function uvModuleUrl(...segments) {
  return pathToFileURL(path.join(uvRoot, ...segments)).href;
}
