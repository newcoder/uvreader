// Validate native PDF extraction against a local folder of real PDFs.
//
// Usage (from ebookcraft/):
//   node scripts/validate-native-pdfs.mjs <pdf-dir> [--limit N] [--out <dir>]
//
// This is a developer validation helper, not a product feature. Scanned or
// broken-text-layer PDFs are expected to report FALLBACK so the sidecar can
// route them to MinerU.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractNativePdf } from "../sidecar/native-extract.mjs";

const args = process.argv.slice(2);
const dir = args.find((arg) => !arg.startsWith("--") && !Number.isFinite(Number(arg)));
if (!dir) {
  console.error(
    "usage: node scripts/validate-native-pdfs.mjs <pdf-dir> [--limit N] [--out <dir>]",
  );
  process.exit(2);
}
const limitIndex = args.indexOf("--limit");
const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) || 0 : 0;
const outIndex = args.indexOf("--out");
const outDir = outIndex >= 0 ? args[outIndex + 1] : "";
if (outDir) fs.mkdirSync(outDir, { recursive: true });
const uvRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const files = fs
  .readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.pdf$/i.test(entry.name))
  .map((entry) => ({
    name: entry.name,
    path: path.join(dir, entry.name),
    size: fs.statSync(path.join(dir, entry.name)).size,
  }))
  .sort((a, b) => a.size - b.size);
const selected = limit > 0 ? files.slice(0, limit) : files;
let passed = 0;
let fallback = 0;
let failed = 0;
for (const file of selected) {
  const started = Date.now();
  let result = null;
  let error = "";
  try {
    result = await extractNativePdf({ pdfPath: file.path, uvRoot });
  } catch (caught) {
    error = caught?.message || String(caught);
  }
  const ms = Date.now() - started;
  if (error) {
    failed += 1;
    console.log(`FAIL      ${String(ms).padStart(6)}ms  ${file.name} :: ${error}`);
    continue;
  }
  if (result.sufficient) passed += 1;
  else fallback += 1;
  const stats = result.stats;
  console.log(
    `${result.sufficient ? "PASS    " : "FALLBACK"}  ${String(ms).padStart(6)}ms  ` +
      `${String(stats.pageCount).padStart(4)}p  ${String(stats.textChars).padStart(8)}ch  ` +
      `${String(stats.headings).padStart(3)}h  ${String(stats.images).padStart(2)}img  ` +
      `${file.name}`,
  );
  if (outDir && result.sufficient) {
    const base = path.join(outDir, path.basename(file.name, path.extname(file.name)));
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, "native.md"), result.markdown, "utf8");
    fs.writeFileSync(
      path.join(base, "content_list.json"),
      JSON.stringify(result.content, null, 1),
      "utf8",
    );
    for (const image of result.images || []) {
      const target = path.join(base, image.relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, image.data);
    }
  }
}
console.log(
  `\n${selected.length} PDFs: ${passed} native, ${fallback} fallback, ${failed} failed`,
);
process.exit(failed ? 1 : 0);
