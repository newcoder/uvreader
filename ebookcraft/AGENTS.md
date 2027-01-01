# EbookCraft — agent notes

Formal implementation of EbookCraft, a Windows-first ebook production app.
The runnable prototype lives in `D:\projects\ebookcraft-mvp` and is reference
only; do not copy its `jobs.json` model or its monolithic `main.rs` into this
workspace.

## Commands

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
cargo test -p ebookcraft-core
cargo clippy -p ebookcraft-core --all-targets --all-features -- -D warnings
cargo fmt --all -- --check
```

Use `--offline` when the network is blocked. `tempfile`, `uuid`, `thiserror`,
`serde` and `serde_json` are already in the local cargo cache.

Desktop shell (read-only project list + version/task detail):

```powershell
cargo run --release -p ebookcraft-app
```

> GPUI's debug build can fail to initialize Direct3D on machines without the
> D3D debug layer (`DXGI_ERROR_NOT_FOUND`). Use `--release` to verify the UI;
> `cargo check -p ebookcraft-app` is still fine for logic checks.

`EBOOKCRAFT_WORKSPACE` overrides the default
`%LOCALAPPDATA%\EbookCraft\workspace`. `cargo run -p ebookcraft-core --example
seed_demo -- <dir>` creates developer fixtures; it is not a product feature.

EPUB/PDF sidecar (app starts it automatically):

```powershell
$env:QBR_UVREADER_ROOT = "D:\projects\uvreader"
$env:QBR_ENGINE_URL = "http://127.0.0.1:8760"
$env:QBR_ENGINE_TOKEN = "<engine token>"
$env:EBOOKCRAFT_NODE = "C:\Program Files\nodejs\node.exe"
```

Manual sidecar run for API testing:

```powershell
$env:EBOOKCRAFT_SIDECAR_TOKEN = "test-token"
$env:EBOOKCRAFT_SIDECAR_PORT = "8798"
$env:QBR_ENGINE_TOKEN = "<engine token>"
node sidecar/build-server.mjs
```

`POST /v2/tasks` is the primary API: `{ taskId, kind: "build"|"extract"|"tool",
outputDir, title, input, aiConfig?, translation?, book? }`; `input` carries an
absolute `markdownPath` for build, or an absolute `source` plus optional
`pages`/`password`/`model`/`ocrTier`/`extractMode`/`mineruSource`/`ocrCacheDir`/`useOcrCache` for extract. `kind:
"tool"` submits a one-shot workshop tool: `{ taskId, kind:"tool", tool, input }`
(input is the runner payload; `aiConfig` is passed only for that request). Tool
names mirror UV Reader's registered runners: `ocr-probe`, `ocr-cache`,
`ocr-export`, `docvortex-probe`, `docvortex-convert`, `text-convert`,
`formula-probe`, `formula-convert`, `layout-convert`, `calibre-probe`,
`ebook-convert`, `images-cbz`, `images-pdf`, `extract-pdf`,
`extract-docvortex`, `extract-source` (native-first standalone extraction to
`.md/.html/.json/.audit.json` + `.assets/`), `export-document` (stages the
version draft plus relative image assets under the tool cache and converts to
`docx`/`pdf` through DocVortex/engine, then removes the staging dir),
`epub-check` (wraps UV Reader `apps/desktop/scripts/check-epub.mjs --json`,
writes `<stem>.check.json` beside the EPUB and fails with a concise problem
summary when the audit reports issues), `questions-extract`, `quiz-llm-export`,
`engine-health`, `engine-install`, `engine-component`. Tool
results keep runner `{ output, detail, outputs?, result? }`; engine tokens and
AI keys are scrubbed from task snapshots/logs/results. `EBOOKCRAFT_TOOL_CACHE`
overrides the tool cache dir; `EBOOKCRAFT_DOCVORTEX` sets a local DocVortex
executable. The sidecar auto-detects the newest installed UV Reader engine and
its `token.txt` when `QBR_ENGINE_TOKEN` is empty. Extract
`sources` accept PDF, EPUB, DOCX, single images (PNG/JPG/GIF/WebP/SVG) and
Office/HTML/OFD documents (the latter through DocVortex/engine). Results report
`result.extractor` as `native`/`mineru`/`epub`/`docx`/`image`/`docvortex`;
non-PDF extraction has no `sourceMapPath` and its result `stats` are zeroed.
`EBOOKCRAFT_DOCVORTEX` optionally overrides the local DocVortex executable;
otherwise UV Reader's DocVortex client checks the configured engine first and
then local `docvortex` / `python -m docvortex`.
`book` carries validated presentation settings (`cover` mode/palette/fit/
imagePath/subtitle, `styles` indent/spacing/headingAlign, `identifier`,
`tocTitle`, `tocDepth`, `dropPrintedToc`) and applies to both build tasks and
extract-triggered EPUB builds; template covers are rendered by the sidecar as
SVG (`coverSvg` from UV Reader's `cover-template.js`).
`mineruSource` defaults to empty (engine picks local-first, then cloud token);
`local` / `cloud` forces a backend and `EBOOKCRAFT_MINERU_SOURCE` is the app
environment fallback. Chunked MinerU runs use UV Reader's four-hour ceiling
(`EXTRACT_TIMEOUT_MS` in `extract-doc.js`) as the engine job `timeoutMs` and the
sidecar poll deadline; the app allows 4.5 hours for non-AI extraction (24h for
AI translation) so long local scans are not killed mid-chunk. MinerU requests
`mineruMaxPages` (`EBOOKCRAFT_MINERU_PAGE_BATCH`, default 1 page; engine raises
cloud requests to 10 pages to avoid tiny uploads), forwarded to pdf_tool
`--mineru-max-pages`. For local CLI batches, pdf_tool stages all chunk PDFs and
runs one `mineru-kit parse` directory job in one process, yielding each chunk's
zip/`_done.json` as it finishes so the sidecar refreshes the live preview page
by page instead of waiting for a 200-page chunk. EbookCraft exposes an explicit
「OCR 档位」 selector before starting a new PDF project and on a failed PDF
extract task's retry card: 自动 (`auto`, default for new projects), 极速
(`flash`), 快速 (`basic`), 标准 (`standard`) and 高精度 (`advanced`). The
choice is persisted in `TaskInput.ocr_tier` (camelCase `ocrTier`; omitted when
empty) and `TaskInput.model` is derived (`flash`/`basic` → `pipeline`,
`standard`/`advanced` → `vlm`) for cloud/legacy compatibility. For `auto`,
`sidecar/ocr-quality.mjs` samples early pages (`EBOOKCRAFT_OCR_AUTO_SAMPLE_PAGES`,
default 3) and scores prose validity/noise, equation LaTeX integrity, table
structure, fragmentation and text coverage; the sidecar tries
`flash → basic → standard → advanced` and picks the cheapest tier passing its
threshold, returning `result.autoOcr`. The sidecar forwards the selected
concrete tier as `mineruTier`/`--mineru-tier`; explicit `ocrTier` wins over
`EBOOKCRAFT_MINERU_TIER`, which still overrides the legacy fallback
(`pipeline` → `basic`, `vlm` → `standard`) for old tasks without `ocrTier`.
Selecting a concrete OCR tier (`flash`/`basic`/`standard`/`advanced`) is an
explicit OCR request: even with `extractMode=auto` the sidecar uses MinerU
layout/OCR (page figures are cropped from OCR layout boxes), skipping the
native text-layer path; `auto`/empty `ocrTier` keeps native-first with MinerU
fallback for scans.
Retries copy the saved tier and the failed-task card lets the user change both
tier and cache toggle before retrying. MinerU OCR results are cached per source
file and OCR tier under the project's `cache/ocr/`
(`<project>/cache/ocr/<sourceKey>/<tier>/`, keyed by
source path+size+mtime+`mineru-ocr-v1`); completed page chunks live in
`mineru/chunks/<tag>/_done.json`, so interrupted/canceled tasks resume from the
last finished chunk on retry and different tiers (`flash`/`basic`/`standard`/
`advanced`) have separate cached results. The sidecar mirrors the cached root Markdown,
`content_list` JSON and images into each task's `extract/` for EPUB/source-map
builds. Direct callers can pass `ocrCacheDir` (default
`<outputDir>/ocr-cache`); `EBOOKCRAFT_REFRESH_OCR=1` sends `refresh`/`--force`
to recompute OCR instead of resuming. `useOcrCache` defaults to true: the
new-project form shows a 「使用 OCR 缓存」 toggle before 开始制作 and a failed PDF
extract task's workspace shows the same toggle before 重试. The choice is
persisted in `TaskInput.use_ocr_cache` (default true, omitted in JSON when true
for legacy compatibility) and copied by `Store::retry_task`; when false the
sidecar ignores the shared `ocrCacheDir`, works in task-local
`<outputDir>/ocr-cache` and forces `refresh: true` so all chunks are OCR'd
again. `aiConfig` is in-memory only and
enables LLM-first citation linking in the build step. `POST /v2/ai/review`
runs the LLM-first publish check and `POST /v2/ai/test` probes a connection.
`GET /v2/tasks/:id/events` streams task snapshots over SSE; standard
`GET /v2/tasks/:id` polling remains the fallback. Legacy `/v2/builds` and
`/v2/extracts` routes stay compatible. See `sidecar/README.md`.

Sidecar contract tests (from `ebookcraft/`):

```powershell
node --test sidecar/build-server.test.mjs
```

## Layout

- `crates/ebookcraft-core/` — domain models and workspace storage. No GPUI, no
  WebView, no HTTP, no Node imports. This is the only crate that writes project
  state.
- `sidecar/native-extract.mjs` — PDF text-layer extraction using the UV Reader
  `pdfjs-dist` checkout (page/heading/paragraph heuristics, furniture removal,
  embedded color-image export to PNG, basic two-column reading order, MinerU-shaped
  content list + page-marked Markdown). Full-page images on sparse pages
  (`< 220` raw text characters: illustration plates, title pages whose OCR layer
  is only a header/page number) are kept whole; on dense text pages the
  full-page background is skipped instead of heuristically segmented (figures
  must come from OCR layout crops, not guessed pixel regions). Images above
  320px are encoded as JPEG
  quality 82 through `@napi-rs/canvas` (a `pdfjs-dist` dependency) with an RGB
  adaptive-filter PNG fallback; images are capped at 1400px. Default
  `extractMode=auto` tries native first and falls back to MinerU/engine for scans
  or missing text. Digital PDFs therefore build without Python; complex
  layout/table/formula restoration still falls back to MinerU.
- `sidecar/native-book-extract.mjs` — pure-Node extraction for non-PDF book
  sources: EPUB spine XHTML → Markdown (chapters, headings, lists, emphasis,
  links, tables, code blocks, images; cover pages skipped), DOCX → Markdown
  (heading styles/outline levels, bold/italic, numbered/bulleted lists,
  tables, hyperlinks, embedded images, core metadata), and single-image
  picture-page drafts (images copied under `images/`). It needs only JSZip,
  works offline, and returns `{ markdown, images, metadata, stats }`; the
  sidecar wraps the Markdown/assets into the same `extract/native/` layout used
  by PDF native extraction and falls back to DocVortex if a native EPUB/DOCX
  extraction fails. Other Office/HTML/OFD formats use UV Reader's
  `extractMarkdown` via the shared DocVortex + engine client.
- `sidecar/publish-review.mjs` — LLM-first publish review: splits Markdown into
  numbered blocks/chunks, sends nearby deterministic rules as hints, validates
  every returned `blockId`/exact `quote`, recomputes UTF-8 byte offsets and
  line numbers (CRLF-safe), and returns `ok:false` on any model/JSON failure so
  the app falls back to deterministic checks. Prompt text lives in the shared
  UV Reader `prompts/publish-review-*.txt`, not inline in JS.
- `sidecar/extraction-repair.mjs` — LLM-first post-extraction repair (OCR
  text, note markers, headings, lists, tables, formulas) using validated
  `blockId` + exact `quote` operations from the shared root
  `prompts/extraction-repair-*.txt` (also used by UV Reader's `ai-clean`
  runner) and `packages/reader/src/text-repair-ops.js`;
  runs automatically on extract/build tasks when `aiConfig` is present, keeps
  the original text on model/JSON failure or rejected ops.
- `sidecar/note-marker-repair.mjs` — LLM-first recovery of missing body note
  markers (flattened/circled/superscript OCR loss, markers absorbed into inline
  math) using `prompts/note-marker-repair-*.txt`; sends unlinked notes with
  nearby body blocks, validates note/block ids, unique exact quote,
  note-label match and marker-only replacement via normalized comparison, and
  keeps the original Markdown on any model/JSON failure. Runs after extraction
  repair on PDF extract and build tasks; results are exposed as
  `result.aiNoteMarkers`. Deterministic build-time normalization lives in
  `apps/desktop/src/shared/note-recovery.js` + `polish-markdown.js` (blockquote
  notes with glued labels/page suffix, circled/unicode numbers, flattened
  markers, unlabeled sequence gaps) and remains the no-AI/failure fallback.
- `sidecar/navigation-repair.mjs` — LLM-first TOC/nav repair using the shared
  root `prompts/navigation-repair-*.txt`; validates chapter files/anchors,
  monotonic reading order, no fabricated titles and limited drops; hooked into
  EPUB builds (including polish rebuilds) through `registerEpubRunners`
  `navRepair`, falling back to the deterministic nav plan on any failure.
- `crates/ebookcraft-app/` — GPUI shell. The `D:\projects\ebookcraft-mvp\design\mockup.html`
  screens are implemented: Home (hero/dropzone, recent project cards, active task
  strips), Tasks (status filters, needs-check review, row actions), Running/Done/
  Failed task workspace (resizable source pane with rendered PDF page + bbox or
  Markdown fallback, structure, publish issues, paper book preview with
  live-generation shimmer, page filmstrip), Polish (resizable source/annotations/
  issues/structure, Markdown editor with find/undo/redo/format/link/image buttons
  and status bar, paper book preview via `ui/book_page.rs` with zoom/compare/focus
  highlights/footnotes), Import (file metadata with PDF page count, range/quality;
  `.md`/`.txt` sources import directly into an editable draft; `.txt` decoding
  handles UTF-8/UTF-16/GB18030; translation/bilingual options in the form and an
  editor 翻译 tab persist `Project.translation`; cover/style/TOC options in the
  form and an editor 书籍 tab with a GPUI cover preview persist `Project.book`),
  New-project form accepts PDF, EPUB, DOCX, Office/HTML/OFD, single images,
  `.md`/`.txt` and shows source-specific hints/fields; non-text/non-PDF sources
  create an `Extract` task and sidecar returns an editable Markdown draft
  (images copied into the version dir; snapshots/restores carry image assets
  forward); starting extraction immediately opens the task workspace live
  preview (`open_task_workspace`) while produce polling runs, and 精修 is a
  `toggle_pill` mode switch in both the workspace header (off) and draft header
  (on): entering keeps `task_workspace`, toggling off saves the draft and returns
  to the same task preview (or the project page when opened standalone), Export
  (filename/folder picker, EPUB 3 / PDF / DOCX format cards,
  publish check box; EPUB copies the version EPUB, PDF/DOCX poll the
  `export-document` sidecar tool asynchronously from the version draft and open
  the folder), Tools (「工具」 nav page: 文字层 OCR / 可搜索 PDF /
  文档互转 with 通用·文本型·公式优先·版式重建 / 独立内容提取 / 题库与答题页 /
  图片打包与电子书互转 / 工具链检测、路径保存、引擎安装与 DocVortex 组件管理;
  multi-file batches run as in-memory `tool` jobs polled every 500ms with
  cancel + open-output buttons; AI answer pages require configured AI) and Settings (workspace/export dir, real sidecar
  status check, optional AI provider/model/base/key/thinking settings test and
  manual reload, maintenance details). AI provider/category/model presets mirror
  UV Reader's `packages/reader/src/ai-providers.js` via `src/ai_providers.rs`;
  `src/uvreader_ai.rs` imports `%APPDATA%\uvreader-desktop\data\data.json` and
  decrypts `secrets.json` (DPAPI + Chromium OSCrypt AES-256-GCM) in memory only
  as the initial EbookCraft AI values.
  The polish Issues tab runs LLM-first review when AI is configured (AI issues
  primary, deterministic rules supplement same-line-uncovered findings, with
  running/ready/stale/failed cards and retry); export reuses a fresh AI review
  for the exported Markdown when available, otherwise rules. Task workspace and
  task-center needs-check counts remain deterministic `publish_issues` (AI
  results are not persisted). Also wired: draft editing with 1.8s
  autosave, manual version snapshots, annotation panel, version diff/restore, and
  EPUB build. The source view uses a background hayro PDF page renderer (2x scale,
  5-page LRU cache, cleaned up on close) and overlays every mapped block on the
  current page: the block under the editor cursor is red, other blocks are blue,
  and clicking any box in the polish source page jumps the editor to that block.
  `EBOOKCRAFT_EXTRACT_MODE=auto|native|mineru` overrides the extract mode sent to
  the sidecar; default `auto` uses native text-layer extraction for digital PDFs
  and falls back to the Python MinerU engine for scans.
  `EBOOKCRAFT_AUTO_RETRY_TASK=<taskId>` retries that task once on startup (a
  developer/automation hook; unset in normal use). The polish Structure tab
  also includes 修复标题层级 (normalizes heading jumps outside fences), 导入
  Markdown (replaces the working draft via `apply_editor_text`, auto-saved) and
  另存 Markdown (writes a copy through the native save dialog) and 重算原页映射
  (`reanchor_draft_source_map`: diffs the map's source version draft against the
  working draft line-by-line via core `source_map::reanchor_map`, saves a
  ManualSave snapshot when the current version no longer matches, stores the
  updated map and clears the stale flag). Display formulas in the paper preview
  are laid out by `ui/math.rs` from a LaTeX subset (fractions, roots, scripts,
  accents, symbols, matrices/cases/array grids, aligned rows) or from parsed
  MathML, instead of being flattened to one text line. Tools 「图片与电子书」 also exposes EPUB 体检
  (`epub-check`). Project detail has a two-step 移到回收站 action backed by
  `Store::move_project_to_trash` (`<workspace>/.trash/<prj_id>-<timestamp>/`,
  refusing while a produce/build task for that project is running); Settings →
  维护 shows and opens the trash directory. `publish_issues` in core
  supplies deterministic publish checks (escaped
  headings, unlinked Markdown footnotes, annotation validation). WebView2 preview
  and task pause are not built. Do not add buttons that pretend those paths exist;
  either implement the path or label the state honestly.
- `ui/preview_html.rs` parses the sidecar's generated `preview/chapter-*.html`
  (`.qbr-pair`, `.qbr-source`, `.qbr-translation`, `.qbr-book-side`,
  `.qbr-title-translation`) into `PreviewBlock::BilingualPair` and title
  translation metadata; the task workspace and polish preview load the final
  preview from the succeeded task/version directory and the progressive
  `live-preview/<taskId>/` directory while a task is active (falling back to
  live Markdown when absent or stale). Data-URL images are materialized to temp
  files for GPUI.
- `sidecar/build-server.mjs` — token-protected local service. It extracts PDFs
  through the native extractor or UV Reader engine, caches MinerU OCR chunks
  per source+tier under `ocrCacheDir` so interrupted runs resume (mirroring final
  outputs into the task output dir, or uses a task-local fresh dir when
  `useOcrCache` is false), builds Markdown or plain
  text (`.txt`) → EPUB + browser preview (passing `aiRuntime`/`aiConfig` for
  LLM-first citation linking, workspace translation/comparison: 仅译文,
  上下/左右对照, 文白对照, 简繁转换, and normalized `book` settings for cover/
  styles/TOC to `registerEpubRunners`; its pure-Node `coverRenderer` returns
  SVG template covers), wires UV Reader's DocVortex/text-layer/engine clients
  into `registerEpubRunners` and the extract path, exposes `/v2/ai/review` +
  `/v2/ai/test`, registers the full UV Reader tool runner set on a tool workshop
  map (OCR, DocVortex, text/formula/layout conversion, extract, Calibre/image
  packing, questions/quiz, engine diagnostics/install/components, plus custom
  `extract-source`/`ocr-probe`/`engine-health` wrappers), and never owns project/task state. Every build clears
  `<outputDir>/live-preview/` at start. Translation/script builds get bounded
  live chapters from `registerEpubRunners` (`book-translate.js` `onChunk`);
  normal builds and extractions get a source-only live preview written by the
  sidecar (`writeSourceLivePreview` from the Markdown before packaging, plus
  progressive partial previews during native extraction every 15 pages);
  during MinerU extraction each finished page chunk replaces the live preview
  with that page's content (`writeMineruPageLivePreview`) instead of freezing
  on the opening six chapters, while MinerU labels show the current/completed
  page count (`MinerU · 第 N/M 页`). Page live previews do not inject a synthetic
  book-title heading, and workspace continuation pages with no actual heading
  render no book-title/author header (the shared `BookPage` only renders a
  header when kicker/title/subtitle exist). Live manifests carry
  `page`/`pageEnd`/`pages`; the app syncs `workspace.page`, the rendered source
  page, the live source-text fallback and the bottom filmstrip position to the
  manifest page in real time (native extraction partials also report page/total).
  The app polls
  `<outputDir>/live-preview/<taskId>/manifest.json` while any build/extract task
  is active (including translation mode `None`, where a source-only preview is
  accepted) and refreshes both the task workspace and polish preview. While an
  extract/build task is active the app polls every 500ms, updates `produce`/
  `build` progress from the sidecar's `progress` field and notifies the UI on
  every tick so task-center/workspace elapsed timers and progress bars refresh
  live; clearing a stale live-preview manifest also clears the loaded preview.

This project lives inside the UV Reader repository at `uvreader/ebookcraft/`.
It is a standalone Rust workspace, not part of the root npm build. Run commands
from `uvreader/ebookcraft/`; see `README.md` and `docs/mvp-plan.md`.

## Non-negotiables

- **Atomic writes only.** `Store` uses `tempfile::NamedTempFile` + persist.
  Never add `fs::write` on `project.json`, task files, versions, or the
  workspace marker.
- **Secrets never persist.** PDF passwords and AI API keys may live in memory
  only (task input / per-request `aiConfig`). No `password` or `key` field in
  any serialized project/task struct. `needsPassword` is a boolean hint, not a
  secret. `Project.translation` stores only safe options (mode/target/classical/
  script/glossary/lineAlign); sidecar/workshop translation config carries the AI
  key in memory only and task snapshots/logs scrub it. EbookCraft reads UV
  Reader's encrypted secret read-only into memory when pre-filling AI settings
  and never writes keys or AI settings back to disk.
- **Translation/comparison reuses UV Reader workshop.** `Project.translation`
  maps to the sidecar `translation` payload (modes `translated`/`stacked`/`side`/
  `script`); the sidecar forwards it to `workshop-epub.js` so both build tasks
  and extract-triggered builds share the same bilingual/对照 rendering and
  validation instead of reimplementing it in Rust. UV Reader keeps its
  interactive 1.2M-char default guard; EbookCraft passes an explicit
  `maxChars` ceiling (50M) for long-form books, relies on the shared chunked
  translator (40 blocks / 16000 chars per request; 24000 max output tokens) +
  per-chunk cache, stores cache under `<outputDir>/cache` (version
  build dirs are stable across retries), and allows 24h for AI-translation
  build/extract tasks. Generated bilingual previews are parsed from the built
  preview HTML (`ui/preview_html.rs`) rather than duplicating translation or
  rendering rules in Rust; the shared workshop also writes a bounded live
  preview (`livePreviewDir`, driven by `book-translate.js` `onChunk`, including
  script conversion) that the app polls at `<outputDir>/live-preview/<taskId>`
  while the task is active (task workspace + polish preview). Polish previews
  only use translation while the draft matches the built version's hash, then
  show a stale note and fall back to the live source preview until the next
  build; failures/cancel reset polish previews to the stored final preview.
- **Book presentation reuses UV Reader workshop.** `Project.book` stores safe
  cover/typography/TOC options only (no secrets); it defaults to no cover and is
  omitted from `project.json` when default, so old projects stay unchanged and
  new-project forms opt into the template cover. The sidecar normalizes and
  validates the `book` payload and forwards `cover`/`styles`/`identifier`/
  `tocTitle`/`tocDepth`/`dropPrintedToc` into `workshop-epub.js`; do not
  reimplement cover/CSS/TOC generation in Rust. Template covers must work
  without Electron, so the sidecar uses the shared `coverSvg`.
- **Markdown / TXT import goes through core.** Use
  `Store::import_markdown_project` / `Store::import_text_project` so the working
  draft, snapshot and current-version pointer are created together (and a
  failure removes the partial project). Do not reimplement that sequence in the
  UI. Decode plain-text files (`SourceKind::Text`) with
  `ebookcraft_core::decode_text_bytes`.
- **Non-text sources extract through the sidecar.** `SourceKind::{Pdf,Epub,Docx,Office,Image}`
  create an `Extract` task and become an editable Markdown draft only after the
  sidecar returns `markdownPath` + `epub`; PDF has `source-map.json`, EPUB/DOCX/
  image extraction is pure Node in `native-book-extract.mjs` (no Electron/
  DocVortex), and Office/HTML/OFD fall back to UV Reader's DocVortex/engine path.
  Keep `SourceKind::from_path`/`needs_extraction` as the single source of truth.
  Version snapshots copy image assets from their parent so rebuilt/restored
  versions keep Markdown image references working.
- **Autosave writes the working draft, versions write snapshots.** The editor's
  1.8s autosave calls `Store::write_project_draft`; only an explicit save calls
  `Store::snapshot_project_draft`. Never let autosave create a version.
- **UI tokens live in `ui/theme.rs`.** Screens and components must not add raw
  `rgb(0x...)` values; add a semantic token instead. `main.rs` stays a thin
  entry point; screens live under `app/screens/`. Task workspace, the polish
  workbench (including the shared `ui/book_page.rs` paper preview), export dialog
  and background PDF page rendering (hayro worker + multi-block bbox overlay with
  click-to-source and source-map reanchoring) are implemented; WebView2 preview
  remains to be built.
- **Annotation edits go through `core::annotations`.** Scan, validate, insert,
  delete and renumber must use the core functions so the `<sup>` + HTML comment
  format stays compatible with the workshop. Do not hand-edit marker comments
  from the UI.
- **Restore appends a snapshot.** `Store::restore_version` writes the old text to
  the working draft *and* creates a new ManualSave version; never move
  `currentVersion` backwards or delete history.
- **One app instance per workspace.** The app holds `Store::acquire_lock`
  (OS file lock) for its lifetime; a second instance must show the locked error
  instead of opening the workspace. Retrying a failed/interrupted/canceled task
  uses `Store::retry_task`, which creates a new queued child with `parent` set
  and keeps the old task record untouched.
- **Sidecar is token-protected and stateless.** The app generates a token,
  passes it in the environment, and sends it as a Bearer header. The sidecar
  writes only inside the requested `outputDir` and optional app-provided
  `ocrCacheDir` (plus the tool cache for tool tasks); it must not touch project JSON.
  `book.epub`, image assets and `source-map.json` are copied into the version
  directory by the app, not the sidecar.
- **PDF passwords stay in memory.** They are sent in the local `/v2/tasks`
  extract input, passed to `preprocess_pdf.py` via `QBR_PDF_PASSWORD`, and
  cleared after the task. Never write them to task/project JSON or logs.
- **LLM-first semantic checks.** When AI is configured (Settings inputs or
  `EBOOKCRAFT_AI_ID` / `EBOOKCRAFT_AI_BASE` / `EBOOKCRAFT_AI_MODEL` /
  `EBOOKCRAFT_AI_KEY`, held only in GPUI inputs/memory), publish review and
  reference/citation linking run first. Deterministic
  `core::checks::publish_issues` and UV Reader's `reference-links.js` are
  fallback/supplement only. Validate every model block id, exact quote/marker
  substring, target and anchor before applying anything. AI API keys follow the
  same rule as PDF passwords: never persist or log them; sidecar scrubs them
  from logs/errors/results and clears them after each task/request.
- **IDs own paths.** Project/version/task directory names come from typed IDs
  (`prj_`, `ver_`, `tsk_`) with a restricted alphabet. Never derive a path from
  a user-visible project name.
- **Schema versions are explicit.** Current versions are in
  `crates/ebookcraft-core/src/schema.rs`. Unknown newer schemas must fail
  loudly. Add a `Migration` and a fixture test when bumping a schema.
- **Source maps are derived data.** They mirror the sidecar JSON shape
  (`mdStart`, `page`, `printed`, `bbox` 0–1000). Do not invent a second shape
  in the app.
- **Windows path cleanup.** For user files use the app's `paths` helpers once
  they exist; for workspace-owned files `std::fs` is fine.
- UI copy is Chinese-first. Code comments and identifiers are English.

## Storage invariants

```text
<workspace>/workspace.json                 marker + schema
<workspace>/.trash/<prj_id>-<timestamp>/   projects moved to trash (recover by hand)
<workspace>/toolchain.json                 optional non-secret external tool paths (atomic replace)
<workspace>/projects/<prj_id>/project.json
<workspace>/projects/<prj_id>/cache/ocr/<sourceKey>/<tier>/  resumable MinerU OCR cache
<workspace>/projects/<prj_id>/versions/<ver_id>/{version.json,draft.md,book.epub,source-map.json,toc.json}
<workspace>/projects/<prj_id>/tasks/<tsk_id>.json
<workspace>/projects/<prj_id>/logs/<tsk_id>.jsonl
```

`project.json` is the source of truth for project metadata; there is no separate
workspace index to drift. `list_projects` scans the `projects/` directory and
returns load issues instead of failing the whole list.

## Docs

- `docs/architecture.md` — layers, data flow, sidecar boundary.
- `docs/data-model.md` — JSON shapes, task/version rules.
- `docs/ui-framework.md` — GPUI design tokens, components, page shell, module split.
- `docs/mvp-plan.md` — current MVP scope, phases, risks, decisions.

## Testing

- Sidecar tests (no test framework install needed):
  `node --test sidecar/build-server.test.mjs` (from `ebookcraft/`; currently 29
  contract tests, using a mock OpenAI-compatible SSE server for AI review/extraction
  repair/navigation repair/citation/TOC-extraction paths and a mock engine for cloud MinerU
  layout/source forwarding, page-chunk live previews, explicit `ocrTier`
  selection/validation, OCR cache resume/tier isolation/`useOcrCache:false`
  bypass, and source-map `content_list` printed-TOC recovery (deterministic + LLM-first)
  into the EPUB navigation and project structure) and
  `node --test e2e/sidecar.e2e.test.mjs` (18 full-process E2E tests covering
  startup failures, auth/route/validation/legacy matrices, complete
  Markdown→EPUB/preview/check-epub builds including the `epub-check` tool,
  book cover/styles/TOC/identifier
  settings including SVG + image covers, EPUB/DOCX/image source extraction
  (fixtures in `sidecar/test-fixtures.mjs`), Office/HTML extraction through a
  mock DocVortex engine convert job, toolbox tool tasks (offline image CBZ /
  extract-source / questions, mock engine health + convert + component install +
  export-document staging/cleanup, AI quiz page generation with mock AI),
  plain-text `.txt` chapter splitting
  with UTF-16 decoding, translation-only / stacked / side bilingual builds plus
  local script conversion and extract-time translation with mocked AI, MathML
  (when bundled engine Python is installed), multi-page native PDF extraction
  with source maps/images/page ranges and blank-PDF failures, deferred Flate
  image XObject resolution plus image-bearing front matter surviving EPUB
  assembly, queue/health/live-SSE/cancel behavior, multi-chunk AI review/test
  and secret scrubbing, extract-time AI repair, mocked MinerU
  success/fallback/cancel/error flows, and stateless restart).
  Real-PDF helpers: `node scripts/validate-native-pdfs.mjs <pdf-dir>` (native
  extraction only) and `node scripts/regression-real-pdfs.mjs <pdf-dir> --out
  <dir>` (full sidecar extract → EPUB → preview → `check:epub` validation with
  JSON/Markdown reports and `manualReview` OCR hints; pass
  `--expect-password-file` for known encrypted PDFs, and set
  `EBOOKCRAFT_MINERU_SOURCE=cloud` when local MinerU is slow). `check:epub`
  now also audits TOC target text/order, bidirectional noteref↔backlink note
  links, internal links, duplicate ids and escaped HTML residue; OCR label
  variants stay warnings for manual refinement.
- Rust tests currently total 127 (app 53 + core 45 + integration 29). Run
  `cargo test --workspace --offline`, `cargo clippy --workspace --all-targets
  --all-features --offline -- -D warnings`, `cargo fmt --all -- --check`.
- Integration tests live in `crates/ebookcraft-core/tests/`; `workflow_e2e.rs`
  drives complete Markdown/PDF project lifecycles through the real `Store`
  (annotations, publish checks, source maps, versions/restore/export copy,
  task artifacts, crash recovery/retry and reload persistence). The app crate
  `sidecar::tests` includes client protocol coverage plus a real Node sidecar
  build/extract workflow against a temporary store.
- Always cover: Unicode names/paths, atomic replacement, future schema
  rejection, task transitions and interrupted recovery, source-map sidecar
  shape, Markdown/TXT import (draft + snapshot) and text-encoding decoding,
  `SourceKind` inference/serialization for EPUB/DOCX/Office/image, version
  snapshot image-asset inheritance, heading-level repair, formula layout parsing
  including matrices/cases/array, source-map reanchoring across
  inserted/replaced/deleted lines, page block overlay filtering/rect
  normalization, project trash moves, toolchain manifest persistence/validation,
  sidecar tool protocol, export filename extension switching, project translation settings validation/roundtrip, project book settings
  defaults/validation/roundtrip and request JSON (including extract-triggered
  builds), bilingual preview HTML
  parsing/loading from task artifacts and active `live-preview/<taskId>`
  (including source-only previews for non-translation rebuilds and live
  page/page-total manifest metadata),
  live-preview mid-translation writes, UV Reader AI provider
  presets/config JSON/secret import + migration, version restore/diff, EPUB build
  task persistence, PDF extraction artifacts, publish checks (escaped headings,
  unlinked footnotes, source-page mapping), AI review validation/fallback and
  citation AI key non-leak, and "no password key" serialization.
  Export filename sanitizing, outline offsets, AI issue merge/parsing and
  extract-mode defaults have unit tests in the app crate.
- Do not mock the filesystem; use `tempfile::TempDir` and the real `Store`.

## Prototype references

- `D:\projects\ebookcraft-mvp\src\annotations.rs` — validated annotation
  scanner, already ported to `ebookcraft-core::annotations`; keep the on-disk
  marker format (`<sup>` + `<!-- polish:marker ... -->`) unchanged.
- `D:\projects\ebookcraft-mvp\sidecar\source-map.mjs` — source-map JSON shape.
- `D:\projects\ebookcraft-mvp\sidecar\preprocess_pdf.py` — PDF decrypt/rotate
  preprocessing.
- `D:\projects\ebookcraft-mvp\docs\product-design.md` — product behavior.
