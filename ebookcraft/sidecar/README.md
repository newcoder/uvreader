# EbookCraft sidecar

Token-protected local workshop service. The desktop app owns project and task
state; this service extracts PDFs and builds Markdown into EPUB + browser
preview.

## Requirements

- Node 22+
- UV Reader checkout with its `node_modules` (default `D:/projects/uvreader`,
  override with `QBR_UVREADER_ROOT`)
- For PDF extraction: a running UV Reader engine, and `QBR_ENGINE_TOKEN` if the
  engine requires authorization. `QBR_ENGINE_URL` defaults to
  `http://127.0.0.1:8760`.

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
random token and passes the `QBR_ENGINE_*` environment through. If 8797 is
already taken by another instance, the app picks a free port instead of reusing
a sidecar with an unknown token. Use `EBOOKCRAFT_SIDECAR_AUTOSTART=0` to disable
autostart, or `EBOOKCRAFT_SIDECAR_URL` / `EBOOKCRAFT_SIDECAR_TOKEN` to point at an
existing instance. `EBOOKCRAFT_NODE` selects the Node executable.

## API

Every request requires `Authorization: Bearer <token>`.

```text
GET /v2/health
  { ok, version, capabilities:["build","extract"], engineUrl,
    engineConfigured, busy, queued, tokenRequired }

POST /v2/builds
  { taskId, markdownPath, outputDir, title, author, language }
  -> 202 { id, kind, status, stage, label, ... }

GET /v2/builds/:id
POST /v2/builds/:id/cancel

POST /v2/extracts
  { taskId, source, outputDir, title, author, language, pages, password, model }
  -> 202 { id, kind:"extract", status, ... }

GET /v2/extracts/:id
POST /v2/extracts/:id/cancel
```

`taskId` is the idempotency key. Jobs are processed one at a time. Absolute
paths are required; `outputDir` is the only writing root. `model` is `vlm`
(default, standard quality) or `pipeline` (fast). PDF passwords are only kept in
memory and passed to the preprocess script via `QBR_PDF_PASSWORD`.

Before extraction, the PDF is copied to `<outputDir>/extract/source.normalized.pdf`
even when no decryption/rotation is needed. This keeps MinerU's local CLI away
from spaces and Unicode in user file names.

## Output

```text
<outputDir>/build/book.epub
<outputDir>/build/preview/index.html
<outputDir>/build/preview/chapter-*.html
<outputDir>/build/preview/manifest.json

<outputDir>/extract/*.md
<outputDir>/extract/mineru/content_list.json
<outputDir>/extract/source-map.json
<outputDir>/extract/mineru/images/*
```

The app copies `book.epub`, image assets and `source-map.json` into the version
directory. The preview stays in the project cache.

No project JSON, task JSON, or secrets are written by this service. The app
currently polls `GET /v2/builds/:id` / `GET /v2/extracts/:id`; SSE is planned.
