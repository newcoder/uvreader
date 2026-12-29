# EbookCraft sidecar

Token-protected local workshop service. The desktop app owns project and task
state; this service extracts PDFs and builds Markdown into EPUB + browser
preview.

## Requirements

- Node 22+ and a UV Reader checkout with its `node_modules`, including `jszip`
  (EPUB preview) and `pdfjs-dist` (native text-layer extraction). Default root
  is `D:/projects/uvreader`, override with `QBR_UVREADER_ROOT`.
- For scanned PDFs / MinerU fallback: a running UV Reader engine, and
  `QBR_ENGINE_TOKEN` if the engine requires authorization. `QBR_ENGINE_URL`
  defaults to `http://127.0.0.1:8760`. Markdown builds and native digital-PDF
  extraction do not require Python.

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
  { ok, version, capabilities:["build","extract","native-extract","tasks","events"],
    engineUrl, engineConfigured, busy, queued, tokenRequired }

POST /v2/tasks
  { taskId, kind: "build"|"extract", outputDir, title, author, language,
    input }
  -> 202 { id, kind, status, stage, label, ... }
  build.input:   { markdownPath }
  extract.input: { source, pages?, password?, model?, extractMode? }

GET  /v2/tasks
GET  /v2/tasks/:id
GET  /v2/tasks/:id/events        (text/event-stream, `event: task` snapshots)
POST /v2/tasks/:id/cancel
```

`taskId` is the idempotency key. Jobs are processed one at a time. Absolute
paths are required; `outputDir` is the only writing root. `model` is `vlm`
(default, standard quality) or `pipeline` (fast) for MinerU. `extractMode` is:

- `auto` (default): try the native PDF text layer first; if the PDF is encrypted
  it uses `password` in memory; if the text layer is missing/too small (scans),
  fall back to MinerU.
- `native`: require the built-in text-layer extractor and fail clearly when the
  PDF has no usable text layer.
- `mineru`: always submit to the UV Reader engine (previous behavior).

PDF passwords are only kept in memory, never serialized in task responses, and
passed to the preprocess script via `QBR_PDF_PASSWORD` or to pdfjs in memory.
The native extractor emits text/headings/paragraphs, embedded color images
(PNG, skipped when the image covers a full page scan/background), basic
two-column reading order and source-map boxes. Complex layouts, tables, formulas
and scanned OCR still rely on MinerU.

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
```

The contract tests cover auth, `/v2/tasks` validation, idempotency, SSE, legacy
endpoint compatibility, native text-layer extraction (page ranges, headings and
paragraphs, heading-noise filtering for equation fragments, embedded PNG image
export and pixel verification, full-page scan image skipping, two-column reading
order with a spanning title, encrypted PDFs with in-memory passwords, rotated
pages, sparse/broken text-layer fallback, `auto` fallback for image-only PDFs,
explicit `mineru` routing, page-spec/missing-pdfjs helpers) and verify that
extract passwords never appear in task state.

For validation against real local PDFs (not committed to the repository):

```powershell
node scripts/validate-native-pdfs.mjs D:\rayni\Downloads --limit 20 --out .tmp\pdf-check
```

## Output

```text
<outputDir>/build/book.epub
<outputDir>/build/preview/index.html
<outputDir>/build/preview/chapter-*.html
<outputDir>/build/preview/manifest.json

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
