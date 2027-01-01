# EbookCraft sidecar

Token-protected local workshop service. The desktop app owns project and task
state; this service extracts PDFs and builds Markdown or plain text (`.txt`)
into EPUB + browser preview.

## Requirements

- Node 22+ and a UV Reader checkout with its `node_modules`, including `jszip`
  (EPUB preview) and `pdfjs-dist` (native text-layer extraction). Default root
  is `D:/projects/uvreader`, override with `QBR_UVREADER_ROOT`.
- For scanned PDFs / MinerU fallback: a running UV Reader engine, and
  `QBR_ENGINE_TOKEN` if the engine requires authorization. `QBR_ENGINE_URL`
  defaults to `http://127.0.0.1:8760`. Markdown builds and native digital-PDF
  extraction do not require Python.
- Optional AI: LLM-first checks and citation linking load UV Reader's
  `apps/desktop/src/main/workshop-ai.js` and `ai-runtime.js` (with
  `@earendil-works/pi-ai` from `apps/desktop/node_modules`). Without those
  modules, or when no `aiConfig` is sent, everything falls back to the
  deterministic rules and citation linker.

## Run

```powershell
$env:EBOOKCRAFT_SIDECAR_TOKEN = "test-token"
$env:EBOOKCRAFT_SIDECAR_PORT = "8798"
$env:QBR_UVREADER_ROOT = "D:\projects\uvreader"
$env:QBR_ENGINE_URL = "http://127.0.0.1:8760"
$env:QBR_ENGINE_TOKEN = "<engine token>"
node sidecar/build-server.mjs
```

The app starts this process automatically on `http://127.0.0.1:8797` with a
random token and passes the `QBR_ENGINE_*` environment through. `EBOOKCRAFT_EXTRACT_MODE`
can force `auto` (default), `native` or `mineru` from the app process. If 8797 is
already taken by another instance, the app picks a free port instead of reusing
a sidecar with an unknown token. Use `EBOOKCRAFT_SIDECAR_AUTOSTART=0` to disable
autostart, or `EBOOKCRAFT_SIDECAR_URL` / `EBOOKCRAFT_SIDECAR_TOKEN` to point at an
existing instance. `EBOOKCRAFT_NODE` selects the Node executable.

## API

Every request requires `Authorization: Bearer <token>`.

```text
GET /v2/health
  { ok, version, capabilities:["build","extract","native-extract","translation","tasks","events","ai-review"],
    engineUrl, engineConfigured, busy, queued, tokenRequired }

POST /v2/ai/review
  { config, markdown, rules? }
  -> { ok, issues:[{ level, title, detail, blockId, quote, offset, line }],
       warnings, stats }
     (any chunk/model/JSON failure returns ok:false so callers fall back to rules)

POST /v2/ai/test
  { config } -> { ok, latency?, error? }

POST /v2/tasks
  { taskId, kind: "build"|"extract"|"tool", outputDir, title, author, language,
    input, aiConfig?, translation?, book? }
  tool: { taskId, kind: "tool", tool, input, aiConfig?, title? }
  -> 202 { id, kind, status, stage, label, ... }
  build.input:   { markdownPath, translation? }   // Markdown or plain-text .txt file
  extract.input: { source, pages?, password?, model?, ocrTier?, extractMode?, mineruSource?, ocrCacheDir?, useOcrCache?, translation? }
                 // source: PDF, EPUB, DOCX, PNG/JPG/GIF/WebP/SVG image,
                 // or Office/HTML/OFD document (via DocVortex/engine)
  translation:   { mode: "none"|"translated"|"stacked"|"side"|"script",
                   target?: "auto"|"en"|"zh"|"de", classical?: boolean,
                   script?: "s"|"t", glossary?: string, lineAlign?: boolean,
                   direction?: "auto"|"zh-en"|"en-zh"|... }
  book:          { cover?: { mode?: "none"|"template"|"auto"|"image",
                             palette?: "warm"|"paper"|"celadon"|"ink",
                             fit?: "contain"|"cover", imagePath?: string,
                             subtitle?: string },
                   styles?: { indent?: 0..4, spacing?: 0..2,
                              headingAlign?: "left"|"center" },
                   identifier?: string, tocTitle?: string,
                   tocDepth?: 1|2|3, dropPrintedToc?: boolean }

GET  /v2/tasks
GET  /v2/tasks/:id
GET  /v2/tasks/:id/events        (text/event-stream, `event: task` snapshots)
POST /v2/tasks/:id/cancel
```

`aiConfig` (`{ id, base, model, key?, name?, ... }`, matching UV Reader's
`normalizeAiConfig`) is optional and memory-only. Build and extract tasks pass
it to UV Reader's `registerEpubRunners`, which enables LLM-first reference and
citation linking in `book-build`; every candidate reference block, marker
substring, target and rendered anchor is validated before HTML is touched, and
the deterministic `reference-links.js` linker remains the no-AI/failure
fallback. The extractor also runs the same build step after producing
Markdown, so `aiConfig` applies there too. Invalid config or request failures
log a fallback notice and never fail the build. API keys are scrubbed from
task logs, errors and results and cleared from in-memory task state when the
task finishes.

`kind: "tool"` tasks run one of the UV Reader workshop tools and share the
same queue / SSE / polling / cancellation flow. `input` is the runner payload
and its `settings` object is merged over sidecar defaults (engine URL/token
auto-detected from the newest installed UV Reader engine when
`QBR_ENGINE_TOKEN` is empty, engine Python, engine pdf_tool, optional
`EBOOKCRAFT_DOCVORTEX`, `EBOOKCRAFT_MINERU_SOURCE`). Available tools:

- `ocr-probe`, `ocr-cache`, `ocr-export` (searchable PDF, `*.uvtext.pdf` next
  to the source by default)
- `docvortex-probe`, `docvortex-convert`, `text-convert`, `formula-probe`,
  `formula-convert`, `layout-convert`
- `calibre-probe`, `ebook-convert` (AZW3/MOBI/KFX), `images-cbz` (CBZ or EPUB),
  `images-pdf`
- `extract-pdf`, `extract-docvortex`, `extract-source` (native-first Markdown +
  HTML + structured JSON + audit + `<stem>.assets/`), `extract-probe`
- `export-document` (version draft + relative image assets staged under the
  tool cache, converted to `docx`/`pdf` through DocVortex/engine, staging
  removed afterwards)
- `epub-check` (runs UV Reader's `check-epub.mjs --json`, writes
  `<stem>.check.json` beside the EPUB, fails with a concise issue summary when
  the audit reports missing images, unrendered formulas, nav or link errors)
- `questions-extract` (LLM-first with rules fallback), `quiz-llm-export`
  (AI 答题页 / 普通答题页 via AI)
- `engine-health`, `engine-install`, `engine-component`

Question/quiz extraction uses the native-first extractor (digital PDF, EPUB,
DOCX, images, MD/TXT offline; Office/HTML/OFD falls back to DocVortex/engine).
Tool results return the runner result (`output`, `detail`, optional `outputs`
/ `result`); engine tokens and AI keys are scrubbed from snapshots/logs/errors.

Extract tasks support more than PDF:
- **EPUB** (`result.extractor: "epub"`): pure-Node spine extraction via
  `native-book-extract.mjs` (chapters, headings, lists, emphasis, links,
  tables, code blocks, embedded images; cover pages skipped when they contain
  only an image). Metadata is returned in the internal extraction result.
- **DOCX** (`"docx"`): pure-Node WordprocessingML extraction (heading styles/
  outline levels, bold/italic, numbered/bulleted lists, tables, hyperlinks,
  embedded images, core title/creator metadata).
- **Images** (`"image"`): PNG/JPG/GIF/WebP/SVG single-image picture-page draft
  (`# title` + image under `images/image-001.<ext>`). BMP/TIFF/JP2 return a
  clear 400 until the OCR batch adds conversion.
- **Office/HTML/OFD** (`"docvortex"`): routed through UV Reader's
  `extractMarkdown` + DocVortex client, preferring the configured
  `QBR_ENGINE_URL` engine convert job and otherwise probing local `docvortex` /
  Python; `EBOOKCRAFT_DOCVORTEX` can point at a custom executable. EPUB/DOCX
  native extraction falls back to this path if native parsing fails.

Every extract task builds an EPUB from the extracted Markdown (with `book`
settings applied) and returns `markdownPath`, `epub`, preview paths and
`extractor`. Non-PDF extraction has no `sourceMapPath` and reports
`stats: { mapped: 0, unmatched: 0 }`. Extracted images are written under the
Markdown directory (`extract/native/images/...` or the DocVortex work dir) and
are copied into the version directory by the app.

`book` reuses UV Reader's book build presentation settings. Defaults are
`cover.mode: "none"`, palette `warm`, fit `contain`, styles indent `2`,
spacing `0`, heading alignment `left`, TOC depth `3`, `dropPrintedToc: true`,
and empty identifier/TOC title (the workshop picks the language-specific TOC
title and a generated `urn:qbr:...` identifier). `image` cover mode requires an
absolute `imagePath`; `auto` uses the first local Markdown image and otherwise
falls back to the template cover. Template covers are generated by the sidecar
without Electron as 1600×2400 SVG (`coverSvg` from UV Reader's
`cover-template.js`) and embedded as `images/cover.svg` with its palette,
title, subtitle and author. `cover`/`styles`/`identifier`/`tocTitle`/
`tocDepth`/`dropPrintedToc` are passed to `registerEpubRunners` for both build
tasks and extract-triggered EPUB builds; invalid values return 400. Before a
build, the sidecar checks the Markdown's sibling/parent `source-map.json`,
reads its `contentListPath`, and builds page texts from the content list. When
AI is configured it first asks the model to extract the printed TOC pages using
UV Reader's shared `pdf-toc-extraction` prompts/parser (`toc-extraction.js` +
`packages/reader/src/pdf-toc.js`); entries are validated against the source
text, repaired/merged with the deterministic `parseMineruTocBlocks` fallback,
and passed to `book-build` as `tocEntries`. The workshop's printed-TOC chapter
splitter and navigation plan (chapter-number anchoring, OCR title correction,
no front-matter expansion) then run without Python. Version rebuilds work the
same way because `source-map.json` is copied beside the draft. The build result
also returns `toc` (cleaned navigation entries with UTF-8 offsets in the draft);
the app saves it as `toc.json` beside the version so the draft/task Structure
tabs show the cleaned structure and jump to the correct source page/line.

`translation` reuses UV Reader workshop's translation pipeline:
- `translated` outputs translation only; `stacked` (上下对照) and `side`
  (左右对照) emit source/translation pairs; `script` performs local
  simplified/traditional conversion (`s` or `t`) without AI.
- `target` defaults to `auto` (source language is detected); `classical: true`
  generates 文白对照; `glossary` accepts `原文=译文` lines (or arrays in the
  workshop); `lineAlign` translates poetry/short-line blocks line by line.
- AI-backed modes require `aiConfig` (or legacy `translation.config`, kept in
  memory only) and fail clearly when missing; `script` works without AI.
  Invalid mode/target/script/classical combinations are rejected with 400.
- Results include `result.translation` (`mode`, `direction`, labels,
  `translatedBlocks`, `cachedChunks`, `lineAlign`), `result.script` for script
  conversion and a human-readable `result.buildDetail`. The app's
  `aiConfig`/translation API key is never returned in task snapshots or logs.
- Translation applies to both `build` tasks and the EPUB build performed after
  an `extract` task, so PDF projects can be translated on their first build.
  EbookCraft passes the shared workshop translator an explicit `maxChars`
  ceiling (50M instead of the interactive workshop's 1.2M guard) and keeps
  workshop/translation cache under `<outputDir>/cache` (outside the wiped
  `build/` directory), so long books are translated in cached chunks and
  retries resume completed chunks. The shared translator packs up to 40 blocks
  / 16000 chars per request (24000 max output tokens) and retries missing blocks
  individually. The app allows 24h for AI-translation tasks and shows the
  translator's `翻译 i/N 块` progress labels.
- While translating (or after local script conversion), the sidecar clears
  `<outputDir>/live-preview/` at build start and passes
  `livePreviewDir = <outputDir>/live-preview/<taskId>` into UV Reader's
  `registerEpubRunners`. `book-translate.js` reports each completed chunk via
  `onChunk`, and the workshop rewrites bounded opening chapters
  (`manifest.json` + `chapter-*.html`, same `qbr-pair` / `qbr-book-side`
  markup) so the app's task workspace and polish preview can update live.
  Final `build/preview/` still replaces it when the EPUB build completes.

LLM-first extraction/navigation repair runs automatically when `aiConfig` is
present:
- **Extraction repair** (`extraction-repair.mjs` + shared root
  `prompts/extraction-repair-*.txt`, also used by UV Reader's `ai-clean`)
  receives numbered Markdown blocks and rule hints (control chars, `[No text]`,
  escaped HTML, suspicious headings, pipe tables, bracket markers). The model
  may fix OCR text, note markers, headings, lists, tables and formulas only
  through strict operations (`replace_text`, `set_heading`, `format_list`,
  `format_table`, `format_formula`) bound to an exact `blockId` + `quote`.
  Invalid ops are rejected; any model/JSON failure keeps the original
  extraction (deterministic fallback). The app passes `aiConfig` on extract and
  build tasks, so PDF extraction and draft builds both use it.
- **Note marker repair** (`note-marker-repair.mjs` + `prompts/note-marker-repair-*.txt`)
  recovers body note superscripts lost by OCR (dropped glyphs, flattened digits,
  circled numbers such as ㉓, or markers absorbed into inline math). It sends
  unlinked notes with nearby body blocks, validates `noteId`/`blockId`, unique
  exact quote, matching `label` and marker-only replacement, and keeps the
  original text on any failure; results surface as `result.aiNoteMarkers`. The
  build polish pipeline additionally normalizes blockquote/page-suffix notes and
  flattened/Unicode-superscript markers deterministically when AI is absent or
  misses a note, feeding the existing bidirectional `qbr-noteref`/`qbr-backlink`
  EPUB links.
- **Navigation/TOC repair** (`navigation-repair.mjs` + shared root
  `prompts/navigation-repair-*.txt`) runs inside the EPUB build before nav
  anchors are added. It receives generated nav items and the chapter list;
  the model returns corrected items validated for existing chapter files (and
  optional anchors), monotonic reading order, no fabricated titles and at most
  three dropped entries. On failure the deterministic nav plan is kept.
- Results include `result.aiRepair` / `result.aiNavRepair` summaries and log
  lines (`[ai] extraction repair ...`, `[ai] navigation repair ...`); secrets
  are scrubbed from logs, errors and results.

`/v2/ai/review` is the LLM-first publish check. It splits Markdown into
numbered blocks (at most 24 chunks of 12,000 characters; truncation is reported
in `warnings`), sends nearby deterministic rule findings as hints, and accepts
an issue only when its `blockId` exists in the chunk and its `quote` is an
exact substring of that block; UTF-8 byte `offset` and 1-based `line` are
recomputed from the source text before returning. Malformed answers or any
chunk failure return `ok:false` with no partial issue list. `/v2/ai/test` runs
a real connection probe through pi-ai and returns `{ ok, latency }` or an error
message, with secrets scrubbed.

`taskId` is the idempotency key. Jobs are processed one at a time. Absolute
paths are required; `outputDir` is the task output root and optional
`ocrCacheDir` is the shared OCR cache root (tool tasks also write in the tool
cache). `model` is `vlm` (default, standard quality) or `pipeline` (fast) for
MinerU. `extractMode` is:

- `auto` (default): try the native PDF text layer first; if the PDF is encrypted
  it uses `password` in memory; if the text layer is missing/too small (scans),
  fall back to MinerU.
- `native`: require the built-in text-layer extractor and fail clearly when the
  PDF has no usable text layer.
- `mineru`: always submit to the UV Reader engine (previous behavior).

`mineruSource` is optional: empty (default) lets the engine choose local-first
and fall back to its configured cloud token, while `local` or `cloud` forces a
backend. The same value can be supplied with `EBOOKCRAFT_MINERU_SOURCE` (the app
passes that environment variable through to the sidecar). The sidecar accepts
both local `mineru/content_list.json` and cloud `<id>_content_list.json`
layouts, and reports `result.extractor` as `native` or `mineru`.

For local MinerU, `ocrTier` selects the OCR tier directly: `flash` (fastest),
`basic` (OCR/layout hybrid), `standard` (VLM) or `advanced` (highest
quality/slowest). `auto` (the app's default for new projects) samples a few
early pages (`EBOOKCRAFT_OCR_AUTO_SAMPLE_PAGES`, default 3) and evaluates the
quality of each candidate result before choosing a tier. The reference-free
evaluator scores prose validity/noise, formula LaTeX integrity, table
structure, fragmentation and text coverage, then tries `flash → basic →
standard → advanced` and stops at the cheapest tier clearing its threshold
(`result.autoOcr` reports the selected tier, sample pages and trial scores).
Sampled chunks stay in the per-tier OCR cache and are reused by the main run
when page batching is 1; any other non-empty value returns 400. Priority is
explicit `ocrTier`, then `EBOOKCRAFT_MINERU_TIER`, then the legacy model mapping
(`pipeline` → `basic`, `vlm` → `standard`). Requests use `mineruMaxPages`
(`EBOOKCRAFT_MINERU_PAGE_BATCH`, default 1 page) so each finished page chunk
refreshes the live preview, and a 4-hour timeout. Page preview manifests include
`page`/`pageEnd`/`pages` and the HTML body omits a synthetic book-title heading
(so the app can sync the source page and filmstrip without repeating the book
title); native extraction partial previews also report `page`/`pages`.

MinerU OCR results are cached per source file and OCR tier under
`ocrCacheDir/<sha1(source path + size + mtime + version)>/<tier>/`; direct
callers that omit `ocrCacheDir` get `<outputDir>/ocr-cache`. Completed page
chunks (`mineru/chunks/<tag>/_done.json`) are reused when an interrupted or
canceled task is retried, so only unfinished chunks are OCR'd, and all four
tiers (`flash`/`basic`/`standard`/`advanced`) never share cached results. The sidecar mirrors the
cached root Markdown, `content_list` JSON and images into `<outputDir>/extract/`
for the existing EPUB/source-map pipeline. `useOcrCache` defaults to true; set
it to false to ignore the shared cache for this run (the sidecar uses a
task-local `<outputDir>/ocr-cache` work dir and sends `refresh: true`/`--force`
so every page is OCR'd again; the input must be a boolean). Set
`EBOOKCRAFT_REFRESH_OCR=1` to force `refresh: true` (`--force`) while still
using the shared cache location.

PDF passwords are only kept in memory, never serialized in task responses, and
passed to the preprocess script via `QBR_PDF_PASSWORD` or to pdfjs in memory.
The native extractor emits text/headings/paragraphs, embedded color images
(PNG, skipped when the image covers a full page scan/background, and waiting
for PDF.js to finish asynchronously decoding named image XObjects such as
Flate-compressed images before export), basic two-column reading order and
source-map boxes. Image/front-matter pages before the first heading are kept
in the EPUB instead of being dropped as title pages. Plain text that begins with
Markdown block syntax (for example code comments starting with `#`) is escaped
so it stays a paragraph. EPUB builds use the bundled engine Python for
`latex2mathml` when available, so display/inline math is rendered into MathML
instead of leaking raw LaTeX. Complex layouts, tables, formulas and scanned OCR
still rely on MinerU.

The legacy `POST/GET /v2/builds` and `POST/GET /v2/extracts` routes (including
`/:id/cancel`) remain available for compatibility; they share the same task map
and SSE listeners. New callers should use `/v2/tasks`.

SSE streams send the current snapshot immediately, then an `event: task` update
whenever stage/label/status changes, with `: ping` heartbeats. The stream ends
after the terminal `done` / `failed` / `canceled` snapshot. Clients should still
keep polling `GET /v2/tasks/:id` as a fallback if the stream drops.

Before extraction, the PDF is copied to `<outputDir>/extract/source.normalized.pdf`
even when no decryption/rotation is needed. This keeps MinerU's local CLI away
from spaces and Unicode in user file names.

## Tests

From the `ebookcraft/` directory:

```powershell
node --test sidecar/build-server.test.mjs
node --test e2e/sidecar.e2e.test.mjs
```

The full-process E2E tests (18) spawn the real sidecar and cover startup
failures, auth/routing/validation/legacy matrices, complete Markdown builds
with EPUB/preview/check-epub verification, book presentation settings (SVG and
image covers, styles, TOC title/depth, identifier), EPUB/DOCX/image source
extraction to drafts + EPUBs, Office/HTML conversion through a mocked DocVortex
engine convert job, toolbox tool tasks (mock engine health/convert/component
install and AI quiz page generation), plain-text `.txt` builds
with UTF-16 decoding and chapter splitting, translation-only / stacked / side
bilingual builds plus local script conversion, progressive live-preview
artifacts and extract-time translation with mocked AI and key scrubbing,
MathML conversion when the bundled engine
Python is present, multi-page native PDF extraction/source maps/page ranges,
deferred Flate-compressed image XObjects and leading image pages through EPUB
embedding, queue/health/live-SSE/cancellation, multi-chunk AI review/test and
secret scrubbing, extract-time AI repair, mocked MinerU fallback/progress/
cancel/errors and stateless restarts.

The contract tests (29) cover auth, `/v2/tasks` validation (including health
capabilities and `book` settings validation/effects for build + extract),
idempotency, SSE, source-map `content_list` printed-TOC recovery for clean EPUB
navigation plus LLM-first TOC extraction (validated/merged entries, structure
offsets and key scrubbing) and UTF-8 byte offsets in generated source maps,
native EPUB/DOCX/image extraction fixtures and extract-task
outputs, offline tool tasks (image CBZ packaging, native extract-source
md/html/json/audit + assets, question bank extraction),
legacy endpoint compatibility, native text-layer extraction (page ranges,
headings and paragraphs, heading-noise filtering for equation fragments,
embedded PNG image export and pixel verification, full-page scan image
skipping, two-column reading order with a spanning title, encrypted PDFs with
in-memory passwords, rotated pages, sparse/broken text-layer fallback, `auto`
fallback for image-only PDFs, explicit `mineru` routing, page-spec/missing-pdfjs
helpers), LLM-first publish review and connection test with a mock
OpenAI-compatible SSE server (invalid block ids/quotes rejected, CRLF offsets
correct, JSON/HTTP failures fall back), build citation AI with key non-leak
and deterministic fallback, LLM-first extraction repair (verified block/quote
ops applied to EPUB, invalid ops rejected, JSON failure keeps original text)
and navigation repair (TOC retargeting/OCR title validation, wrong-order and
fabricated titles rejected with fallback), cloud MinerU output layout with
`EBOOKCRAFT_MINERU_SOURCE` forwarding, live page-chunk preview updates, and
OCR cache resume after cancellation with separate fast/standard tier caches,
plus `useOcrCache: false` bypassing the shared cache. They also verify that
extract passwords,
engine tokens and AI keys never appear in task state or responses.

For validation against real local PDFs (not committed to the repository):

```powershell
# Native-only extraction helper
node scripts/validate-native-pdfs.mjs D:\rayni\Downloads --limit 20 --out .tmp\pdf-check

# Full extract -> EPUB -> preview -> check:epub regression runner
$env:QBR_ENGINE_URL = "http://127.0.0.1:8760"
$env:QBR_ENGINE_TOKEN = "<engine token>"
$env:EBOOKCRAFT_MINERU_SOURCE = "cloud"   # optional: force cloud MinerU for scans
node scripts/regression-real-pdfs.mjs D:\rayni\Downloads --out .tmp\pdf-regression
```

`regression-real-pdfs.mjs` starts its own token-protected sidecar, drives
`/v2/tasks` like the app, validates Markdown, source-map structure, preview
assets and `check:epub` on every EPUB, supports `--filter`, `--include-file`,
`--exclude-file`, `--pages`, `--extract-mode`, `--expect-password-file` and
`--expect-failure-file`, and writes JSON + Markdown reports. It also records
manual-refinement hints (`manualReview`) for `[No text]` blocks, abnormal
control characters, replacement characters, escaped HTML residue, pages with
no source-map blocks and low source-map coverage. Outputs stay under `--out`
(large; not committed).

`check-epub.mjs` (UV Reader `apps/desktop/scripts/check-epub.mjs`) additionally
runs the link audit in `apps/desktop/src/shared/epub-links-audit.js`:
- every TOC entry must resolve to a file/anchor whose target text matches the
  label, and TOC order must not jump back to an earlier chapter;
- every inline note marker (`qbr-noteref` / `epub:type="noteref"`) must point
  to an existing note with a reciprocal `qbr-backlink`, and every backlink must
  resolve back to a real noteref (bidirectional annotation/note check);
- internal links must resolve, duplicate ids and escaped HTML residue are
  errors; OCR label variants (e.g. 曹颙/曹顒, missing γ) are reported as
  manual-review warnings.

## Output

```text
<outputDir>/build/book.epub
<outputDir>/build/preview/index.html
<outputDir>/build/preview/chapter-*.html
<outputDir>/build/preview/manifest.json
<outputDir>/live-preview/<taskId>/manifest.json
<outputDir>/live-preview/<taskId>/chapter-*.html

<outputDir>/extract/*.md
<outputDir>/extract/mineru/content_list.json
<outputDir>/extract/native/native.md
<outputDir>/extract/native/content_list.json
<outputDir>/extract/native/images/*
<outputDir>/extract/source-map.json
<outputDir>/extract/mineru/images/*
```

The app copies `book.epub`, image assets and `source-map.json` into the version
directory. The preview stays in the project cache.

No project JSON, task JSON, or secrets are written by this service. The app
currently polls `GET /v2/tasks/:id`; SSE is available for a future streaming
client.
