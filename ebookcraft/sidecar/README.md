# EbookCraft sidecar

Token-protected local EPUB build service. The desktop app owns project and task
state; this service only builds a Markdown file and extracts a browser preview.

## Requirements

- Node 22+
- UV Reader checkout with its `node_modules` (default `D:/projects/uvreader`,
  override with `QBR_UVREADER_ROOT`)

## Run

```powershell
$env:EBOOKCRAFT_SIDECAR_TOKEN = "test-token"
$env:EBOOKCRAFT_SIDECAR_PORT = "8798"
$env:QBR_UVREADER_ROOT = "D:\projects\uvreader"
node sidecar/build-server.mjs
```

The app starts this process automatically on `http://127.0.0.1:8797` with a
random token. Use `EBOOKCRAFT_SIDECAR_AUTOSTART=0` to disable that, or
`EBOOKCRAFT_SIDECAR_URL` / `EBOOKCRAFT_SIDECAR_TOKEN` to point at an existing
instance. `EBOOKCRAFT_NODE` selects the Node executable.

## API

Every request requires `Authorization: Bearer <token>`.

```text
GET /v2/health
  { ok, version, capabilities, busy, queued, tokenRequired }

POST /v2/builds
  { taskId, markdownPath, outputDir, title }
  -> 202 { id, status, stage, label, ... }

GET /v2/builds/:id
  -> { status: "queued"|"running"|"done"|"failed"|"canceled",
       stage, label, result, error }

POST /v2/builds/:id/cancel
```

`taskId` is the idempotency key: submitting the same id returns the existing
build. Builds are processed one at a time. `markdownPath` must be an absolute
existing file; `outputDir` must be absolute and is the only directory the
service writes to.

## Output

```text
<outputDir>/build/book.epub
<outputDir>/build/preview/index.html
<outputDir>/build/preview/chapter-*.html
<outputDir>/build/preview/manifest.json
```

The app copies `book.epub` into the version directory. The preview stays in the
project cache; `preview/index.html` is the browser-preview entry point.

No project JSON, task JSON, or secrets are written by this service. A future
version will add SSE events and PDF extraction; the app currently polls
`GET /v2/builds/:id`.
