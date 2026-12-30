// End-to-end tests against the real EbookCraft sidecar process.
//
// Unlike the lower-level contract tests, these drive complete product
// journeys through HTTP (the same API the GPUI app uses), validate generated
// EPUB/preview/source-map artifacts on disk, exercise queue/cancel/SSE
// behavior with slow AI/engine backends, and verify legacy routes and
// failure/secret-handling paths.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";

import {
  blankPdf,
  delayedCompressedImagePdf,
  JSZip,
  messageTextFromBody,
  multipagePdf,
  openEpub,
  openSseSession,
  parseSse,
  PNG_1X1,
  readJson,
  readZipText,
  repoRoot,
  runCheckEpub,
  sidecarPath,
  startMockAi,
  startMockEngine,
  startSidecar,
  tempDir,
} from "./helpers.mjs";
import { buildDocxFixture, buildEpubFixture } from "../sidecar/test-fixtures.mjs";

const token = "e2e-sidecar-token";
let tempRoot = "";
let sidecar = null;

async function waitFor(predicate, { timeoutMs = 10_000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

before(async () => {
  tempRoot = tempDir("ebookcraft-e2e-sidecar-");
  sidecar = await startSidecar({ token, tempRoot: path.join(tempRoot, "base-sidecar") });
});

after(async () => {
  await sidecar?.stop();
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* Windows locks */ }
});

test("E2E startup: sidecar exits clearly without a token or UV Reader root", async () => {
  const isolated = path.join(tempRoot, "startup-local-app-data");
  fs.mkdirSync(isolated, { recursive: true });
  const noToken = spawnSync(process.execPath, [sidecarPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_TOKEN: "",
      EBOOKCRAFT_SIDECAR_PORT: "0",
      QBR_UVREADER_ROOT: repoRoot,
      LOCALAPPDATA: isolated,
    },
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  assert.equal(noToken.status, 2);
  assert.match(noToken.stderr, /TOKEN|token/);

  const badRoot = spawnSync(process.execPath, [sidecarPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_TOKEN: "some-token",
      EBOOKCRAFT_SIDECAR_PORT: "0",
      QBR_UVREADER_ROOT: path.join(tempRoot, "missing-root"),
      LOCALAPPDATA: isolated,
    },
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  assert.equal(badRoot.status, 2);
  assert.match(badRoot.stderr, /workshop not found/i);
});

test("E2E API contract: auth, routing, validation, legacy aliases and 404 matrix", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "api-contract");
  fs.mkdirSync(work, { recursive: true });
  const markdown = path.join(work, "book.md");
  fs.writeFileSync(markdown, "# 标题\n\n正文。\n", "utf8");
  const sourceDir = path.join(work, "dir.md");
  fs.mkdirSync(sourceDir);
  const pdfPath = path.join(work, "paper.pdf");
  fs.writeFileSync(pdfPath, multipagePdf());
  const textPath = path.join(work, "notes.txt");
  fs.writeFileSync(textPath, "not a pdf", "utf8");
  const outDir = path.join(work, "out");
  fs.mkdirSync(outDir);

  for (const [method, pathname] of [
    ["GET", "/v2/health"],
    ["GET", "/v2/tasks"],
    ["GET", "/v2/tasks/tsk_missing"],
    ["POST", "/v2/tasks"],
  ]) {
    const noToken = await request(method, pathname, { tokenValue: "" });
    assert.equal(noToken.status, 401, `${method} ${pathname}`);
    const wrong = await request(method, pathname, { tokenValue: "wrong-token" });
    assert.equal(wrong.status, 401, `${method} ${pathname}`);
  }

  assert.equal((await request("GET", "/v2/not-a-route")).status, 404);
  assert.equal((await request("POST", "/v2/health")).status, 404);
  assert.equal((await request("DELETE", "/v2/tasks/whatever")).status, 404);
  assert.equal((await request("POST", "/v2/tasks", { body: "{ not json", raw: true })).status, 400);

  const invalidBodies = [
    [{ kind: "build" }, /outputDir must be absolute/],
    [{ kind: "build", outputDir: "relative" }, /outputDir must be absolute/],
    [{ kind: "build", outputDir: outDir, input: {} }, /markdownPath must be absolute/],
    [{ kind: "build", outputDir: outDir, input: { markdownPath: "relative.md" } }, /markdownPath must be absolute/],
    [{ kind: "build", outputDir: outDir, input: { markdownPath: path.join(work, "missing.md") } }, /markdownPath not found/],
    [{ kind: "build", outputDir: outDir, input: { markdownPath: sourceDir } }, /markdownPath is not a file/],
    [{ kind: "extract", outputDir: outDir, input: {} }, /source must be absolute/],
    [{ kind: "extract", outputDir: outDir, input: { source: "relative.pdf" } }, /source must be absolute/],
    [{ kind: "extract", outputDir: outDir, input: { source: path.join(work, "missing.pdf") } }, /source not found/],
    [{ kind: "extract", outputDir: outDir, input: { source: textPath } }, /source must be a PDF, EPUB, DOCX/],
    [{ kind: "extract", outputDir: outDir, input: { source: pdfPath, extractMode: "magic" } }, /extractMode/],
    [{ kind: "extract", outputDir: outDir, input: { source: pdfPath, mineruSource: "magic" } }, /mineruSource/],
  ];
  let index = 0;
  for (const [body, expected] of invalidBodies) {
    index += 1;
    const payload = { taskId: `tsk_e2e_invalid_${index}`, ...body };
    const response = await request("POST", "/v2/tasks", { body: payload });
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.match(response.json.error || "", expected, JSON.stringify(payload));
  }
  const missingKind = await request("POST", "/v2/tasks", {
    body: { taskId: "tsk_e2e_missing_kind", outputDir: outDir, input: { markdownPath: markdown } },
  });
  assert.equal(missingKind.status, 400);
  assert.match(missingKind.json.error || "", /kind must be extract, build or tool/);

  for (const [taskId, expected] of [
    ["bad id!", /invalid taskId/],
    ["x".repeat(81), /invalid taskId/],
    ["", /invalid taskId/],
  ]) {
    const response = await request("POST", "/v2/tasks", {
      body: { taskId, kind: "build", outputDir: outDir, input: { markdownPath: markdown } },
    });
    assert.equal(response.status, 400);
    assert.match(response.json.error || "", expected);
  }

  // Unknown ids on both the unified and legacy routes.
  for (const pathname of [
    "/v2/tasks/tsk_missing",
    "/v2/tasks/tsk_missing/events",
    "/v2/builds/tsk_missing",
    "/v2/extracts/tsk_missing",
  ]) {
    const response = await request("GET", pathname);
    assert.equal(response.status, 404, pathname);
  }
  for (const pathname of [
    "/v2/tasks/tsk_missing/cancel",
    "/v2/builds/tsk_missing/cancel",
    "/v2/extracts/tsk_missing/cancel",
  ]) {
    const response = await request("POST", pathname);
    assert.equal(response.status, 404, pathname);
  }

  // Legacy build route keeps top-level fields and shares the unified task map.
  const legacyOut = path.join(work, "legacy-build");
  fs.mkdirSync(legacyOut);
  const legacy = await request("POST", "/v2/builds", {
    body: {
      taskId: "tsk_e2e_legacy_build",
      markdownPath: markdown,
      outputDir: legacyOut,
      title: "旧接口书籍",
      author: "旧作者",
      language: "zh-Hans",
    },
  });
  assert.equal(legacy.status, 202);
  assert.equal(legacy.json.kind, "build");
  const legacyDone = await sidecar.waitTask("tsk_e2e_legacy_build", { pathPrefix: "/v2/builds" });
  assert.equal(legacyDone.status, "done", legacyDone.error);
  assert.ok(fs.existsSync(legacyDone.result.epub));
  const unifiedLegacy = await request("GET", "/v2/tasks/tsk_e2e_legacy_build");
  assert.equal(unifiedLegacy.status, 200);
  assert.equal(unifiedLegacy.json.status, "done");
  const legacyList = await request("GET", "/v2/builds");
  assert.equal(legacyList.status, 200);
  assert.ok(legacyList.json.builds.some((task) => task.id === "tsk_e2e_legacy_build"));

  // Legacy extract route validation and native extraction success.
  const legacyExtractOut = path.join(work, "legacy-extract");
  fs.mkdirSync(legacyExtractOut);
  const legacyBad = await request("POST", "/v2/extracts", {
    body: { taskId: "tsk_e2e_legacy_bad", source: pdfPath, outputDir: "relative", extractMode: "auto" },
  });
  assert.equal(legacyBad.status, 400);
  assert.match(legacyBad.json.error, /outputDir/);
  const legacyExtract = await request("POST", "/v2/extracts", {
    body: {
      taskId: "tsk_e2e_legacy_extract",
      source: pdfPath,
      outputDir: legacyExtractOut,
      title: "旧接口提取",
      extractMode: "auto",
    },
  });
  assert.equal(legacyExtract.status, 202);
  const legacyExtractDone = await sidecar.waitTask("tsk_e2e_legacy_extract", { pathPrefix: "/v2/extracts" });
  assert.equal(legacyExtractDone.status, "done", legacyExtractDone.error);
  assert.ok(fs.existsSync(legacyExtractDone.result.markdownPath));
});

test("E2E markdown build: EPUB metadata/assets, preview, check-epub, idempotency, SSE and output isolation", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "markdown-build");
  const sourceDir = path.join(work, "source");
  const outputDir = path.join(work, "output");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const imagePath = path.join(sourceDir, "diagram.png");
  fs.writeFileSync(imagePath, PNG_1X1);
  const markdown = [
    "# 第一章 潮汐",
    "",
    "第一段正文，带有脚注[^1]与 **重点**。",
    "",
    "[^1]: 这是脚注内容。",
    "",
    "![示意图](diagram.png)",
    "",
    "```js",
    "console.log('code');",
    "```",
    "",
    "- 列表一",
    "- 列表二",
    "",
    "| 列一 | 列二 |",
    "| --- | --- |",
    "| 甲 | 乙 |",
    "",
  ].join("\n");
  const markdownPath = path.join(sourceDir, "book.md");
  fs.writeFileSync(markdownPath, markdown, "utf8");
  const body = {
    taskId: "tsk_e2e_build",
    kind: "build",
    outputDir,
    title: "潮汐 & 手记",
    author: "测试作者",
    language: "zh-Hans",
    input: { markdownPath },
  };
  const created = await request("POST", "/v2/tasks", { body });
  assert.equal(created.status, 202);
  assert.equal(created.json.id, "tsk_e2e_build");
  assert.equal(created.json.kind, "build");
  assert.match(created.json.status, /queued|running/);
  assert.equal("outputDir" in created.json, false, "task snapshots do not leak internal input paths");
  assert.equal("password" in created.json, false);

  const duplicate = await request("POST", "/v2/tasks", { body });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.id, created.json.id);
  assert.equal(duplicate.json.createdAt, created.json.createdAt);
  const conflict = await request("POST", "/v2/tasks", {
    body: { taskId: "tsk_e2e_build", kind: "extract", outputDir, input: { source: markdownPath } },
  });
  assert.equal(conflict.status, 409);

  const done = await sidecar.waitTask("tsk_e2e_build");
  assert.equal(done.status, "done", done.error);
  assert.ok(done.result.epub.startsWith(outputDir));
  assert.ok(done.result.previewIndex.startsWith(outputDir));
  assert.ok(fs.existsSync(done.result.epub));
  assert.ok(fs.existsSync(done.result.previewIndex));
  assert.ok(done.result.chapters >= 1);
  assert.ok(done.result.images >= 1);
  assert.equal(done.result.brokenImages, 0);
  assert.equal(fs.readFileSync(markdownPath, "utf8"), markdown, "source Markdown stays untouched");
  assert.equal(fs.readdirSync(sourceDir).sort().join(","), "book.md,diagram.png");

  const checkTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_epub_check",
      kind: "tool",
      tool: "epub-check",
      input: { source: done.result.epub },
    },
  });
  assert.equal(checkTask.status, 202, checkTask.text);
  const checkDone = await sidecar.waitTask("tsk_e2e_epub_check");
  assert.equal(checkDone.status, "done", checkDone.error);
  assert.match(checkDone.result.detail, /通过/);
  assert.ok(fs.existsSync(checkDone.result.outputs.report));

  const sse = await fetch(`${sidecar.base}/v2/tasks/tsk_e2e_build/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const events = parseSse(await sse.text());
  assert.ok(events.length >= 1);
  assert.equal(events.at(-1).status, "done");
  assert.equal(events.at(-1).result.epub, done.result.epub);
  assert.ok((await request("GET", "/v2/tasks")).json.tasks.some((item) => item.id === "tsk_e2e_build"));

  const zip = await openEpub(done.result.epub);
  const container = await readZipText(zip, "META-INF/container.xml");
  const opfPath = /full-path="([^"]+)"/.exec(container)?.[1];
  assert.ok(opfPath, "container.xml points at the OPF");
  const opf = await readZipText(zip, opfPath);
  assert.match(opf, /<dc:title[^>]*>潮汐 &amp; 手记<\/dc:title>/);
  assert.match(opf, /<dc:creator[^>]*>测试作者<\/dc:creator>/);
  assert.match(opf, /<dc:language[^>]*>zh-Hans<\/dc:language>/);
  const names = Object.keys(zip.files);
  const chapterNames = names.filter((name) => /chapter-\d+\.x?html$/i.test(name));
  assert.ok(chapterNames.length >= 1, `expected chapter files: ${names.join(", ")}`);
  const chapterHtml = await readZipText(zip, chapterNames[0]);
  assert.match(chapterHtml, /第一章 潮汐/);
  assert.match(chapterHtml, /第一段正文/);
  assert.match(chapterHtml, /<table>|<table\b/i);
  const epubImages = names.filter((name) => /\/images\/[^/]+\.(png|jpe?g)$/i.test(name));
  assert.ok(epubImages.length >= 1, "image is embedded in EPUB");
  const imageBytes = await zip.file(epubImages[0]).async("nodebuffer");
  assert.deepEqual([...imageBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(names.some((name) => /nav\.xhtml$/i.test(name)) || names.some((name) => /toc\.ncx$/i.test(name)));

  const manifest = readJson(path.join(done.result.previewDir, "manifest.json"));
  assert.equal(manifest.title, "潮汐 & 手记");
  assert.equal(manifest.chapters.length, done.result.chapters);
  const previewChapter = fs.readFileSync(path.join(done.result.previewDir, manifest.chapters[0].file), "utf8");
  assert.match(previewChapter, /data:image\/png;base64,/);
  assert.match(previewChapter, /<style>/);
  const previewIndex = fs.readFileSync(done.result.previewIndex, "utf8");
  assert.match(previewIndex, /潮汐 &amp; 手记/);
  assert.match(previewIndex, /chapter-001\.html/);

  const check = runCheckEpub(done.result.epub);
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  assert.ok(check.report?.ok, JSON.stringify(check.report));
  assert.equal(check.report.unresolved, 0);
  assert.equal(check.report.rawFormulas, 0);
  assert.ok(check.report.chapters >= 1);
  assert.ok(check.report.images >= 1);
});

test("E2E book settings: SVG cover, typography, TOC depth/title and identifier reach the EPUB", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "book-settings");
  const sourceDir = path.join(work, "source");
  const outputDir = path.join(work, "output");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const markdown = [
    "# 第一章 潮汐",
    "",
    "第一段正文。",
    "",
    "## 第一节 清晨",
    "",
    "第二节正文。",
    "",
    "### 细节描写",
    "",
    "深层正文。",
    "",
  ].join("\n");
  const markdownPath = path.join(sourceDir, "book.md");
  fs.writeFileSync(markdownPath, markdown, "utf8");
  const coverImage = path.join(sourceDir, "cover.png");
  fs.writeFileSync(coverImage, PNG_1X1);
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_book_settings",
      kind: "build",
      outputDir,
      title: "排版测试",
      author: "测试作者",
      language: "zh-Hans",
      input: { markdownPath },
      book: {
        cover: {
          mode: "template",
          palette: "ink",
          fit: "cover",
          subtitle: "从书稿到成书",
        },
        styles: { indent: 1, spacing: 0.5, headingAlign: "center" },
        identifier: "urn:isbn:978-7-000-00000-0",
        tocTitle: "阅读目录",
        tocDepth: 2,
        dropPrintedToc: false,
      },
    },
  });
  assert.equal(created.status, 202, created.text);
  const done = await sidecar.waitTask("tsk_e2e_book_settings");
  assert.equal(done.status, "done", done.error);
  const zip = await openEpub(done.result.epub);
  const opf = await readZipText(zip, "OEBPS/content.opf");
  assert.match(opf, /<dc:identifier id="bookid">urn:isbn:978-7-000-00000-0<\/dc:identifier>/);
  assert.match(opf, /<item id="cover-image" href="images\/cover\.svg" media-type="image\/svg\+xml"\/>/);
  const cover = await readZipText(zip, "OEBPS/images/cover.svg");
  assert.match(cover, /fill="#14161a"/);
  assert.match(cover, />排版测试<\/text>/);
  assert.match(cover, />从书稿到成书<\/text>/);
  const coverXhtml = await readZipText(zip, "OEBPS/cover.xhtml");
  assert.match(coverXhtml, /images\/cover\.svg/);
  assert.match(coverXhtml, /object-fit:cover/);
  const css = await readZipText(zip, "OEBPS/styles.css");
  assert.match(css, /p \{ margin: 0 0 0\.5em; text-indent: 1em; \}/);
  assert.match(css, /h1, h2, h3, h4 \{[^}]*text-align: center;/);
  const nav = await readZipText(zip, "OEBPS/nav.xhtml");
  assert.match(nav, /<h1>阅读目录<\/h1>/);
  assert.match(nav, /第一章 潮汐/);
  assert.match(nav, /第一节 清晨/);
  assert.doesNotMatch(nav, /细节描写/);
  const check = runCheckEpub(done.result.epub);
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  assert.ok(check.report?.ok, JSON.stringify(check.report));
  assert.equal(check.report.unresolved, 0);

  // Image cover mode embeds the user's image and honors fit; tocDepth 1 keeps
  // only top-level entries in the reader-facing TOC.
  const imageOut = path.join(work, "image-output");
  fs.mkdirSync(imageOut, { recursive: true });
  const imageCreated = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_book_image_cover",
      kind: "build",
      outputDir: imageOut,
      title: "图片封面",
      language: "zh-Hans",
      input: { markdownPath },
      book: {
        cover: { mode: "image", imagePath: coverImage, fit: "contain" },
        tocDepth: 1,
      },
    },
  });
  assert.equal(imageCreated.status, 202, imageCreated.text);
  const imageDone = await sidecar.waitTask("tsk_e2e_book_image_cover");
  assert.equal(imageDone.status, "done", imageDone.error);
  const imageZip = await openEpub(imageDone.result.epub);
  const imageNames = Object.keys(imageZip.files);
  assert.ok(imageNames.some((name) => /\/images\/cover\.png$/.test(name)), imageNames.join(", "));
  const imageOpf = await readZipText(imageZip, "OEBPS/content.opf");
  assert.match(imageOpf, /href="images\/cover\.png" media-type="image\/png"/);
  const imageCoverXhtml = await readZipText(imageZip, "OEBPS/cover.xhtml");
  assert.match(imageCoverXhtml, /object-fit:contain/);
  const imageNav = await readZipText(imageZip, "OEBPS/nav.xhtml");
  assert.doesNotMatch(imageNav, /第一节 清晨/, "tocDepth 1 keeps only top-level entries");
  const imageCheck = runCheckEpub(imageDone.result.epub);
  assert.equal(imageCheck.status, 0, `${imageCheck.stdout}\n${imageCheck.stderr}`);
});

test("E2E book inputs: EPUB, DOCX and image sources extract to drafts and build valid EPUBs", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "book-inputs");
  const sourceDir = path.join(work, "source");
  fs.mkdirSync(sourceDir, { recursive: true });
  const epubPath = path.join(sourceDir, "source.epub");
  const docxPath = path.join(sourceDir, "source.docx");
  const pngPath = path.join(sourceDir, "page.png");
  fs.writeFileSync(epubPath, await buildEpubFixture(JSZip));
  fs.writeFileSync(docxPath, await buildDocxFixture(JSZip));
  fs.writeFileSync(pngPath, PNG_1X1);
  const cases = [
    {
      id: "tsk_e2e_extract_epub",
      source: epubPath,
      title: "EPUB 导入",
      extractor: "epub",
      snippets: ["# 第一章 起风", "**粗体**", "![示意图](images/epub-001.png)", "# 第二章 归途"],
      expectChapters: [/第一章 起风/],
      image: "image-1.png",
    },
    {
      id: "tsk_e2e_extract_docx",
      source: docxPath,
      title: "DOCX 导入",
      extractor: "docx",
      snippets: ["# 第一章 潮汐", "**粗体**", "1. 第一项", "![示意图](images/docx-001.png)"],
      expectChapters: [/第一章 潮汐/, /第一节 清晨/],
      image: "image-1.png",
    },
    {
      id: "tsk_e2e_extract_image",
      source: pngPath,
      title: "图片书稿",
      extractor: "image",
      snippets: ["# 图片书稿", "![图片书稿](images/image-001.png)"],
      expectChapters: [/图片书稿/],
      image: "image-1.png",
    },
  ];
  for (const item of cases) {
    const outputDir = path.join(work, `out-${item.extractor}`);
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId: item.id,
        kind: "extract",
        outputDir,
        title: item.title,
        author: "测试作者",
        language: "zh-Hans",
        input: { source: item.source },
        book: {
          cover: { mode: "template", palette: "paper" },
          tocTitle: "目录",
          tocDepth: 2,
        },
      },
    });
    assert.equal(created.status, 202, created.text);
    const done = await sidecar.waitTask(item.id);
    assert.equal(done.status, "done", done.error);
    assert.equal(done.result.extractor, item.extractor);
    assert.ok(fs.existsSync(done.result.markdownPath));
    const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
    for (const snippet of item.snippets) {
      assert.ok(
        markdown.includes(snippet),
        `${item.extractor} markdown missing ${snippet}:\n${markdown}`,
      );
    }
    assert.ok(fs.existsSync(done.result.previewIndex));
    assert.ok(fs.existsSync(done.result.epub));
    const epub = await openEpub(done.result.epub);
    const names = Object.keys(epub.files);
    const chapterNames = names.filter((name) => /chapter-\d+\.x?html$/i.test(name));
    const chapterText = (
      await Promise.all(chapterNames.map((name) => readZipText(epub, name)))
    ).join("\n");
    for (const pattern of item.expectChapters) {
      assert.match(chapterText, pattern);
    }
    assert.ok(
      names.some((name) => name.endsWith(`/images/${item.image}`)),
      `${item.extractor} embedded image: ${names.join(", ")}`,
    );
    assert.ok(
      names.some((name) => name.endsWith("/images/cover.svg")),
      "template cover is generated without Electron",
    );
    const check = runCheckEpub(done.result.epub);
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
    assert.ok(check.report?.ok, JSON.stringify(check.report));
    assert.equal(check.report.unresolved, 0);
  }
});

test("E2E Office/HTML extract: DocVortex engine job converts document and builds EPUB", async () => {
  const work = path.join(tempRoot, "engine-document");
  const sourceDir = path.join(work, "source");
  fs.mkdirSync(sourceDir, { recursive: true });
  const htmlPath = path.join(sourceDir, "article.html");
  fs.writeFileSync(
    htmlPath,
    "<!doctype html><html><body><h1>HTML 标题</h1><p>正文段落。</p></body></html>",
    "utf8",
  );
  let convertOut = "";
  const engineToken = "engine-convert-token";
  const engine = await startMockEngine(({ method, url, body, send }) => {
    if (method === "POST" && url === "/v1/jobs") {
      if (body.kind === "convert") {
        convertOut = body.args.out;
        fs.mkdirSync(path.dirname(convertOut), { recursive: true });
        fs.writeFileSync(
          convertOut,
          "# HTML 标题\n\n通过引擎转换的正文。\n",
          "utf8",
        );
      }
      send(200, { jobId: "job-convert-1" });
      return;
    }
    if (method === "GET" && url === "/v1/jobs/job-convert-1") {
      send(200, { status: "done", label: "完成" });
      return;
    }
    if (method === "GET" && url === "/v1/jobs/job-convert-1/result") {
      send(200, { result: { out: convertOut } });
      return;
    }
    send(404, { detail: "not found" });
  });
  const extraSidecar = await startSidecar({
    token: "engine-document-token",
    tempRoot: path.join(work, "sidecar"),
    env: {
      QBR_ENGINE_URL: engine.url,
      QBR_ENGINE_TOKEN: engineToken,
    },
  });
  try {
    const outputDir = path.join(work, "output");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_engine_doc",
        kind: "extract",
        outputDir,
        title: "HTML 文档",
        author: "测试作者",
        language: "zh-Hans",
        input: { source: htmlPath },
      },
    });
    assert.equal(created.status, 202, created.text);
    const done = await extraSidecar.waitTask("tsk_e2e_engine_doc");
    assert.equal(done.status, "done", done.error);
    assert.equal(done.result.extractor, "docvortex");
    const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
    assert.match(markdown, /# HTML 标题/);
    assert.match(markdown, /通过引擎转换的正文。/);
    const convertRequest = engine.requests.find(
      (entry) => entry.method === "POST" && entry.url === "/v1/jobs",
    );
    assert.ok(convertRequest, "engine convert job was submitted");
    assert.equal(convertRequest.body.kind, "convert");
    assert.equal(
      convertRequest.headers.authorization,
      `Bearer ${engineToken}`,
    );
    assert.ok(!JSON.stringify(done).includes(engineToken));
    const epub = await openEpub(done.result.epub);
    const chapterName = Object.keys(epub.files).find((name) =>
      /chapter-001\.xhtml$/i.test(name),
    );
    const chapter = await readZipText(epub, chapterName);
    assert.match(chapter, /HTML 标题/);
    assert.match(chapter, /通过引擎转换的正文。/);
    const check = runCheckEpub(done.result.epub);
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  } finally {
    await extraSidecar.stop();
    await engine.close();
  }
});

test("E2E toolbox: mock engine health, docvortex-convert and component install", async () => {
  const work = path.join(tempRoot, "toolbox-engine");
  const sourceDir = path.join(work, "source");
  fs.mkdirSync(sourceDir, { recursive: true });
  const htmlPath = path.join(sourceDir, "article.html");
  fs.writeFileSync(
    htmlPath,
    "<!doctype html><html><body><h1>工具箱</h1><p>正文。</p></body></html>",
    "utf8",
  );
  const engineToken = "toolbox-engine-token";
  const jobs = new Map();
  let jobCounter = 0;
  let lastOut = "";
  const convertJobs = [];
  const engine = await startMockEngine(({ method, url, body, send }) => {
    if (method === "GET" && url.startsWith("/v1/health")) {
      send(200, {
        engineVersion: "0.9.0",
        capabilities: {
          docvortex: { ok: true, detail: "mock" },
          jobKinds: ["convert", "extract", "layout-pdf", "install-component"],
        },
      });
      return;
    }
    if (method === "POST" && url === "/v1/jobs") {
      const jobId = `job-tool-${++jobCounter}`;
      if (body.kind === "convert") {
        lastOut = body.args.out;
        const stagedDir = path.dirname(body.args.source || "");
        convertJobs.push({
          ...body.args,
          stagedImage:
            body.args.format === "docx" &&
            fs.existsSync(path.join(stagedDir, "images", "pic.png")),
        });
        fs.mkdirSync(path.dirname(lastOut), { recursive: true });
        fs.writeFileSync(lastOut, "# 工具箱标题\n\n由 DocVortex 引擎转换的正文。\n", "utf8");
      }
      jobs.set(jobId, body);
      send(200, { jobId });
      return;
    }
    if (method === "GET" && /^\/v1\/jobs\/[^/]+$/.test(url)) {
      send(200, { status: "done", label: "完成" });
      return;
    }
    if (method === "GET" && /^\/v1\/jobs\/[^/]+\/result$/.test(url)) {
      const jobId = url.split("/")[3];
      const job = jobs.get(jobId) || {};
      if (job.kind === "install-component") {
        send(200, {
          result: { installed: [job.args?.name || "docvortex"], target: "site-packages" },
        });
        return;
      }
      send(200, { result: { out: lastOut, bytes: fs.existsSync(lastOut) ? fs.statSync(lastOut).size : 0 } });
      return;
    }
    send(404, { detail: "not found" });
  });
  const extraSidecar = await startSidecar({
    token: "toolbox-e2e-token",
    tempRoot: path.join(work, "sidecar"),
    env: {
      QBR_ENGINE_URL: engine.url,
      QBR_ENGINE_TOKEN: engineToken,
      EBOOKCRAFT_TOOL_CACHE: path.join(work, "cache"),
    },
  });
  try {
    const health = await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_tool_health",
        kind: "tool",
        title: "检测引擎",
        tool: "engine-health",
        input: {},
      },
    });
    assert.equal(health.status, 202, health.text);
    const healthDone = await extraSidecar.waitTask("tsk_tool_health");
    assert.equal(healthDone.status, "done", healthDone.error);
    assert.match(healthDone.result.output, /0\.9\.0/);
    assert.match(healthDone.result.output, /docvortex/);

    const convert = await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_tool_convert",
        kind: "tool",
        title: "文档互转",
        tool: "docvortex-convert",
        input: {
          source: htmlPath,
          format: "markdown",
          out: path.join(sourceDir, "article.converted.md"),
        },
      },
    });
    assert.equal(convert.status, 202, convert.text);
    const convertDone = await extraSidecar.waitTask("tsk_tool_convert");
    assert.equal(convertDone.status, "done", convertDone.error);
    assert.ok(fs.existsSync(convertDone.result.output));
    assert.match(
      fs.readFileSync(convertDone.result.output, "utf8"),
      /由 DocVortex 引擎转换的正文/,
    );
    assert.ok(!JSON.stringify(convertDone).includes(engineToken));

    const versionDir = path.join(work, "version");
    fs.mkdirSync(path.join(versionDir, "images"), { recursive: true });
    const versionDraft = path.join(versionDir, "draft.md");
    fs.writeFileSync(
      versionDraft,
      "# 导出标题\n\n![插图](images/pic.png)\n\n正文段落。\n",
      "utf8",
    );
    fs.writeFileSync(path.join(versionDir, "images", "pic.png"), "fake-png");
    const exportOut = path.join(work, "exports", "book.docx");
    const exportTask = await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_tool_export",
        kind: "tool",
        title: "导出 DOCX",
        tool: "export-document",
        input: {
          source: versionDraft,
          format: "docx",
          out: exportOut,
        },
      },
    });
    assert.equal(exportTask.status, 202, exportTask.text);
    const exportDone = await extraSidecar.waitTask("tsk_tool_export");
    assert.equal(exportDone.status, "done", exportDone.error);
    assert.equal(exportDone.result.output, exportOut);
    assert.match(exportDone.result.detail, /docx/);
    assert.ok(fs.existsSync(exportOut));
    const exportJob = convertJobs.at(-1);
    assert.equal(exportJob.format, "docx");
    assert.equal(exportJob.out, exportOut);
    assert.ok(exportJob.stagedImage, "export stages version image assets");
    assert.match(exportJob.source, /[\\/]cache[\\/]export[\\/]/);
    assert.ok(
      !fs.existsSync(path.dirname(exportJob.source)),
      "export staging directory is removed after the job",
    );

    const component = await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_tool_component",
        kind: "tool",
        title: "安装 DocVortex",
        tool: "engine-component",
        input: {
          name: "docvortex",
          action: "install",
          settings: { engineUrl: engine.url, engineToken },
        },
      },
    });
    assert.equal(component.status, 202, component.text);
    const componentDone = await extraSidecar.waitTask("tsk_tool_component");
    assert.equal(componentDone.status, "done", componentDone.error);
    assert.deepEqual(componentDone.result.result.installed, ["docvortex"]);
    assert.ok(
      engine.requests.some(
        (entry) =>
          entry.method === "POST" &&
          entry.url === "/v1/jobs" &&
          entry.body.kind === "install-component" &&
          entry.headers.authorization === `Bearer ${engineToken}`,
      ),
    );
  } finally {
    await extraSidecar.stop();
    await engine.close();
  }
});

test("E2E toolbox: quiz/answer page generation uses the AI runtime and extracts Markdown offline", async () => {
  const work = path.join(tempRoot, "toolbox-quiz");
  const sourceDir = path.join(work, "source");
  fs.mkdirSync(sourceDir, { recursive: true });
  const paperPath = path.join(sourceDir, "paper.md");
  const htmlOut = path.join(work, "paper.AI答题页.html");
  fs.writeFileSync(
    paperPath,
    "# 测试试卷\n\n1. 下列哪个是质数？\nA. 4\nB. 5\n答案：B\n",
    "utf8",
  );
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "p1",
    title: "测试试卷",
    questions: [
      {
        id: "q1",
        number: "1",
        type: "choice",
        stemHtml: "下列哪个是质数？",
        options: [
          { key: "A", html: "4" },
          { key: "B", html: "5" },
        ],
        answer: "B",
        analysisHtml: "5 是质数。",
      },
    ],
  };
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>测试试卷</title><script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script></head><body><main id="paper"><h1>测试试卷</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>下列哪个是质数？</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">4</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">5</span></button><div class="solution"><strong>正确答案：</strong>B</div></section><p>这是测试说明文字，确保页面足够长以通过长度要求。</p></main></body></html>`;
  const key = "quiz-tool-secret-key";
  const mock = await startMockAi(() => page);
  try {
    const created = await sidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_tool_quiz",
        kind: "tool",
        title: "AI 答题页",
        tool: "quiz-llm-export",
        input: {
          source: paperPath,
          out: htmlOut,
          plain: false,
        },
        aiConfig: { id: "custom", base: mock.base, model: "mock-quiz", key },
      },
    });
    assert.equal(created.status, 202, created.text);
    const done = await sidecar.waitTask("tsk_tool_quiz");
    assert.equal(done.status, "done", done.error);
    assert.ok(fs.existsSync(htmlOut));
    const html = fs.readFileSync(htmlOut, "utf8");
    assert.match(html, /data-quiz-id="q1"/);
    assert.match(html, /正确答案/);
    assert.match(done.result.detail, /AI 答题页/);
    assert.ok(mock.requests.length >= 1, "AI page generation called the model");
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${key}`);
    assert.ok(!JSON.stringify(done).includes(key));
  } finally {
    await mock.close();
  }
});

test("E2E markdown build converts LaTeX to MathML when the bundled engine Python is available", async (t) => {
  const explicit = process.env.QBR_ENGINE_PYTHON || "";
  const localAppData = process.env.LOCALAPPDATA || "";
  let python = explicit && fs.existsSync(explicit) ? explicit : "";
  if (!python && localAppData) {
    const engineRoot = path.join(localAppData, "UVReader", "engine");
    try {
      const versions = fs.readdirSync(engineRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = path.join(engineRoot, version, "python", "python.exe");
        if (fs.existsSync(candidate)) { python = candidate; break; }
      }
    } catch { /* no bundled engine */ }
  }
  if (!python) {
    t.skip("bundled UV Reader engine Python is not installed");
    return;
  }
  const work = path.join(tempRoot, "formula-build");
  fs.mkdirSync(work, { recursive: true });
  const markdownPath = path.join(work, "math.md");
  fs.writeFileSync(markdownPath, [
    "# 公式测试",
    "",
    "行内公式 $a^2+b^2=c^2$ 位于段落中。",
    "",
    "$$\\frac{1}{2}$$",
    "",
  ].join("\n"), "utf8");
  const outputDir = path.join(work, "out");
  fs.mkdirSync(outputDir);
  const formulaSidecar = await startSidecar({
    token: "formula-e2e-token",
    tempRoot: path.join(work, "sidecar"),
    env: { QBR_ENGINE_PYTHON: python },
  });
  try {
    await formulaSidecar.request("POST", "/v2/tasks", {
      body: { taskId: "tsk_e2e_math", kind: "build", outputDir, title: "公式", input: { markdownPath } },
    });
    const done = await formulaSidecar.waitTask("tsk_e2e_math");
    assert.equal(done.status, "done", done.error);
    const checked = runCheckEpub(done.result.epub);
    assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
    assert.ok(checked.report?.mathml >= 2, JSON.stringify(checked.report));
    assert.equal(checked.report.rawFormulas, 0);
    const mathZip = await openEpub(done.result.epub);
    const mathChapterName = Object.keys(mathZip.files).find((name) => /chapter-001\.xhtml$/i.test(name));
    const chapter = await readZipText(mathZip, mathChapterName);
    assert.match(chapter, /<math/);
    assert.doesNotMatch(chapter, /\$a\^2\+b\^2/);
  } finally {
    await formulaSidecar.stop();
  }
});

test("E2E plain text build: .txt source splits chapters, decodes UTF-16 and embeds in EPUB", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "text-build");
  const sourceDir = path.join(work, "source");
  const outputDir = path.join(work, "output");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const text = [
    "第一章 潮汐",
    "",
    "海面很平静。",
    "",
    "第二章 归航",
    "",
    "船回来了。",
    "",
  ].join("\n");
  const sourcePath = path.join(sourceDir, "novel.txt");
  fs.writeFileSync(
    sourcePath,
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]),
  );
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_text_build",
      kind: "build",
      outputDir,
      title: "文本小说",
      author: "E2E",
      language: "zh-Hans",
      input: { markdownPath: sourcePath },
    },
  });
  assert.equal(created.status, 202);
  const done = await sidecar.waitTask("tsk_e2e_text_build");
  assert.equal(done.status, "done", done.error);
  assert.ok(done.result.chapters >= 2, JSON.stringify(done.result));
  assert.equal(done.result.brokenImages, 0);
  assert.equal(fs.readFileSync(sourcePath).length, 2 + text.length * 2, "source .txt stays untouched");

  const zip = await openEpub(done.result.epub);
  const names = Object.keys(zip.files);
  const chapterNames = names.filter((name) => /chapter-\d+\.x?html$/i.test(name));
  assert.equal(chapterNames.length, 2, `expected two text chapters: ${names.join(", ")}`);
  const first = await readZipText(zip, chapterNames[0]);
  assert.match(first, /第一章 潮汐/);
  assert.match(first, /海面很平静。/);
  const second = await readZipText(zip, chapterNames[1]);
  assert.match(second, /第二章 归航/);
  assert.match(second, /船回来了。/);
  assert.doesNotMatch(first, /\uFFFD|锟斤拷/, "UTF-16 text is not mojibake");

  const manifest = readJson(path.join(done.result.previewDir, "manifest.json"));
  assert.equal(manifest.title, "文本小说");
  assert.ok(manifest.chapters.length >= 2);
  const previewFirst = fs.readFileSync(
    path.join(done.result.previewDir, manifest.chapters[0].file),
    "utf8",
  );
  assert.match(previewFirst, /海面很平静。/);

  const checked = runCheckEpub(done.result.epub);
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
  assert.equal(checked.report?.unresolved, 0);
  assert.ok(checked.report?.chapters >= 2, JSON.stringify(checked.report));

  // The desktop app imports .txt into draft.md; building that Markdown draft
  // must still use plain-text chapter detection instead of one giant chapter.
  const draftDir = path.join(work, "draft-output");
  fs.mkdirSync(draftDir);
  const draftPath = path.join(sourceDir, "draft.md");
  fs.writeFileSync(draftPath, text, "utf8");
  const draftTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_text_draft",
      kind: "build",
      outputDir: draftDir,
      title: "文本草稿",
      input: { markdownPath: draftPath },
    },
  });
  assert.equal(draftTask.status, 202);
  const draftDone = await sidecar.waitTask("tsk_e2e_text_draft");
  assert.equal(draftDone.status, "done", draftDone.error);
  assert.ok(draftDone.result.chapters >= 2, JSON.stringify(draftDone.result));
  const draftZip = await openEpub(draftDone.result.epub);
  const draftChapters = Object.keys(draftZip.files).filter((name) => /chapter-\d+\.x?html$/i.test(name));
  const draftFirst = await readZipText(draftZip, draftChapters[0]);
  const draftSecond = await readZipText(draftZip, draftChapters[1]);
  assert.match(draftFirst, /第一章 潮汐/);
  assert.match(draftSecond, /第二章 归航/);
});

test("E2E translation and bilingual comparison builds reuse workshop translation modes", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "translation");
  const sourceDir = path.join(work, "source");
  fs.mkdirSync(sourceDir, { recursive: true });
  const markdown = [
    "# Chapter One",
    "",
    "Hello world.",
    "",
    "Second paragraph for translation.",
    "",
  ].join("\n");
  const markdownPath = path.join(sourceDir, "story.md");
  fs.writeFileSync(markdownPath, markdown, "utf8");
  const key = "translation-secret-key-123";
  const translateText = (text) => {
    if (text.length > 500) return "LONG-TRANSLATION";
    if (text.includes("Hello world")) return "你好，世界。";
    if (text.includes("Second paragraph")) return "第二段译文。";
    if (text.includes("Chapter One")) return "第一章";
    return `【译】${text}`;
  };
  const mock = await startMockAi(({ body }) => {
    const prompt = messageTextFromBody(body);
    const lines = prompt.split(/\r?\n/);
    const start = lines.findLastIndex((line) => line.trim() === "[");
    let rows = [];
    if (start >= 0) {
      try {
        rows = JSON.parse(lines.slice(start).join("\n").trim());
      } catch {
        rows = [];
      }
    }
    return JSON.stringify({
      translations: rows
        .filter((row) => row && typeof row.id === "string")
        .map((row) => ({ id: row.id, text: translateText(String(row.text || "")) })),
    });
  });
  const outputDir = (name) => {
    const dir = path.join(work, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  try {
    const aiConfig = { id: "custom", base: mock.base, model: "mock-translate", key };
    const invalidCases = [
      [{ mode: "magic" }, /translation\.mode/],
      [{ mode: "stacked", target: "fr" }, /translation\.target/],
      [{ mode: "script", script: "x" }, /translation\.script/],
      [{ mode: "stacked", classical: true, target: "en" }, /classical/],
    ];
    let invalidIndex = 0;
    for (const [translation, expected] of invalidCases) {
      invalidIndex += 1;
      const response = await request("POST", "/v2/tasks", {
        body: {
          taskId: `tsk_e2e_translation_invalid_${invalidIndex}`,
          kind: "build",
          outputDir: outputDir("invalid"),
          title: "校验",
          input: { markdownPath, translation },
        },
      });
      assert.equal(response.status, 400, JSON.stringify(translation));
      assert.match(response.json.error || "", expected);
    }
    const missingAi = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_translation_no_ai",
        kind: "build",
        outputDir: outputDir("no-ai"),
        title: "无 AI",
        input: { markdownPath, translation: { mode: "stacked", target: "zh" } },
      },
    });
    assert.equal(missingAi.status, 400);
    assert.match(missingAi.json.error || "", /AI/);

    // Translation-only edition.
    const translated = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_translated",
        kind: "build",
        outputDir: outputDir("translated"),
        title: "双语测试",
        aiConfig,
        input: {
          markdownPath,
          translation: {
            mode: "translated",
            target: "zh",
            glossary: "Hello=你好",
            lineAlign: false,
          },
        },
      },
    });
    assert.equal(translated.status, 202);
    const translatedDone = await sidecar.waitTask("tsk_e2e_translated");
    assert.equal(translatedDone.status, "done", translatedDone.error);
    assert.equal(translatedDone.result.translation.mode, "translated");
    assert.equal(translatedDone.result.translation.direction, "en-zh");
    assert.equal(translatedDone.result.translation.translatedBlocks, 3);
    assert.match(translatedDone.result.buildDetail, /译文 3 段/);
    assert.ok(!JSON.stringify(translatedDone).includes(key), "translation API key is scrubbed");
    const translatedZip = await openEpub(translatedDone.result.epub);
    const translatedChapter = await readZipText(translatedZip, "OEBPS/chapter-001.xhtml");
    assert.match(translatedChapter, /第一章/);
    assert.match(translatedChapter, /你好，世界。/);
    assert.match(translatedChapter, /第二段译文。/);
    assert.doesNotMatch(translatedChapter, /Hello world\.|Second paragraph/);
    assert.match(await readZipText(translatedZip, "OEBPS/content.opf"), /<dc:language>zh-Hans<\/dc:language>/);
    assert.ok(mock.requests.some((item) => messageTextFromBody(item.body).includes("Hello → 你好")));
    assert.ok(mock.requests.some((item) => messageTextFromBody(item.body).includes("目标语言：简体中文")));
    const translatedCheck = runCheckEpub(translatedDone.result.epub);
    assert.equal(translatedCheck.status, 0, `${translatedCheck.stdout}\n${translatedCheck.stderr}`);

    // Stacked and side-by-side bilingual editions.
    for (const [mode, marker] of [["stacked", /qbr-pair/], ["side", /qbr-pair/]]) {
      const taskId = `tsk_e2e_${mode}`;
      const created = await request("POST", "/v2/tasks", {
        body: {
          taskId,
          kind: "build",
          outputDir: outputDir(mode),
          title: "双语测试",
          // The side build passes config inside translation (UV Reader style)
          // while stacked uses the top-level aiConfig field.
          ...(mode === "side" ? {} : { aiConfig }),
          input: {
            markdownPath,
            translation: {
              mode,
              target: "auto",
              lineAlign: true,
              ...(mode === "side" ? { config: aiConfig } : {}),
            },
          },
        },
      });
      assert.equal(created.status, 202);
      const done = await sidecar.waitTask(taskId);
      assert.equal(done.status, "done", done.error);
      assert.equal(done.result.translation.mode, mode);
      assert.equal(done.result.translation.lineAlign, true);
      assert.match(done.result.buildDetail, /双语 3 段/);
      const zip = await openEpub(done.result.epub);
      const chapter = await readZipText(zip, "OEBPS/chapter-001.xhtml");
      assert.match(chapter, marker);
      assert.match(chapter, /Hello world\./);
      assert.match(chapter, /你好，世界。/);
      if (mode === "side") {
        assert.match(chapter, /<body class="qbr-book-side">/);
      } else {
        assert.match(chapter, /class="qbr-source"/);
        assert.match(chapter, /class="qbr-translation"/);
      }
      const manifest = readJson(path.join(done.result.previewDir, "manifest.json"));
      const preview = fs.readFileSync(path.join(done.result.previewDir, manifest.chapters[0].file), "utf8");
      assert.match(preview, /qbr-pair/);
      assert.match(preview, /你好，世界。/);
      const liveManifest = readJson(path.join(work, mode, "live-preview", taskId, "manifest.json"));
      assert.equal(liveManifest.live, true);
      const livePreview = fs.readFileSync(
        path.join(work, mode, "live-preview", taskId, liveManifest.chapters[0].file),
        "utf8",
      );
      assert.match(livePreview, /qbr-pair/);
      assert.match(livePreview, /你好，世界。/);
      const checked = runCheckEpub(done.result.epub);
      assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
      assert.ok(!JSON.stringify(done).includes(key));
    }
    assert.ok(
      mock.requests.some((item) => messageTextFromBody(item.body).includes("逐行对齐")),
      "lineAlign reaches the translation prompt",
    );

    // Script conversion is local and needs no AI config or key.
    const scriptSource = path.join(sourceDir, "script.md");
    fs.writeFileSync(scriptSource, "# 汉字\n\n汉语 简体字 国家 学习 发展\n", "utf8");
    const script = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_script",
        kind: "build",
        outputDir: outputDir("script"),
        title: "简繁测试",
        input: { markdownPath: scriptSource, translation: { mode: "script", script: "t" } },
      },
    });
    assert.equal(script.status, 202);
    const scriptDone = await sidecar.waitTask("tsk_e2e_script");
    assert.equal(scriptDone.status, "done", scriptDone.error);
    assert.equal(scriptDone.result.script.target, "t");
    assert.match(scriptDone.result.buildDetail, /简繁/);
    const scriptZip = await openEpub(scriptDone.result.epub);
    const scriptChapter = await readZipText(scriptZip, "OEBPS/chapter-001.xhtml");
    assert.match(scriptChapter, /漢語/);
    assert.match(scriptChapter, /學習/);
    const scriptLive = readJson(
      path.join(work, "script", "live-preview", "tsk_e2e_script", "manifest.json"),
    );
    assert.equal(scriptLive.live, true);
    const scriptLiveHtml = fs.readFileSync(
      path.join(work, "script", "live-preview", "tsk_e2e_script", scriptLive.chapters[0].file),
      "utf8",
    );
    assert.match(scriptLiveHtml, /漢語/);
    assert.match(scriptLiveHtml, /學習/);

    // Long book beyond UV Reader's interactive 1.2M-char guard: EbookCraft
    // passes its own larger ceiling and reuses the chunked/cached translator.
    const longSource = path.join(sourceDir, "long-book.md");
    fs.writeFileSync(
      longSource,
      `# Long Chapter\n\n${"长".repeat(1_200_100)}\n`,
      "utf8",
    );
    const longTask = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_long_translation",
        kind: "build",
        outputDir: outputDir("long"),
        title: "长书翻译",
        aiConfig,
        input: {
          markdownPath: longSource,
          translation: { mode: "translated", target: "en" },
        },
      },
    });
    assert.equal(longTask.status, 202);
    const longDone = await sidecar.waitTask("tsk_e2e_long_translation");
    assert.equal(longDone.status, "done", longDone.error);
    assert.equal(longDone.result.translation.mode, "translated");
    assert.equal(longDone.result.translation.translatedBlocks, 2);
    const longZip = await openEpub(longDone.result.epub);
    const longChapter = await readZipText(longZip, "OEBPS/chapter-001.xhtml");
    assert.match(longChapter, /LONG-TRANSLATION/);
    assert.ok(!JSON.stringify(longDone).includes(key));

    // PDF extract + build applies the same translation config on its first build.
    const pdfPath = path.join(sourceDir, "translation.pdf");
    fs.writeFileSync(pdfPath, multipagePdf());
    const extracted = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_translate_extract",
        kind: "extract",
        outputDir: outputDir("extract"),
        title: "提取翻译",
        aiConfig,
        input: {
          source: pdfPath,
          extractMode: "native",
          translation: { mode: "stacked", target: "zh" },
        },
      },
    });
    assert.equal(extracted.status, 202);
    const extractedDone = await sidecar.waitTask("tsk_e2e_translate_extract");
    assert.equal(extractedDone.status, "done", extractedDone.error);
    assert.equal(extractedDone.result.extractor, "native");
    assert.equal(extractedDone.result.translation.mode, "stacked");
    const extractedZip = await openEpub(extractedDone.result.epub);
    const extractedChapters = Object.keys(extractedZip.files)
      .filter((name) => /chapter-\d+\.x?html$/i.test(name))
      .sort();
    const extractedHtml = await Promise.all(
      extractedChapters.map((name) => extractedZip.file(name).async("string")),
    );
    assert.ok(extractedHtml.some((html) => html.includes("qbr-pair")));
    assert.ok(!JSON.stringify(extractedDone).includes(key));
  } finally {
    await mock.close();
  }
});

test("E2E native PDF extraction: multipage text/image pipeline, source map, EPUB preview and page range", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "native-extract");
  const sourceDir = path.join(work, "source");
  const outputDir = path.join(work, "output");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const pdfPath = path.join(sourceDir, "field-guide.pdf");
  fs.writeFileSync(pdfPath, multipagePdf());
  const taskId = "tsk_e2e_native";
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId,
      kind: "extract",
      outputDir,
      title: "Field Guide 中文版",
      author: "E2E",
      language: "zh-Hans",
      input: { source: pdfPath, extractMode: "auto" },
    },
  });
  assert.equal(created.status, 202);
  const done = await sidecar.waitTask(taskId);
  assert.equal(done.status, "done", done.error);
  assert.equal(done.result.extractor, "native");
  assert.equal(done.result.pages, 3);
  assert.equal(done.result.nativeStats.pageCount, 3);
  assert.ok(done.result.epub.startsWith(outputDir));
  assert.ok(done.result.previewIndex.startsWith(outputDir));
  assert.ok(done.result.markdownPath.startsWith(outputDir));
  assert.ok(done.result.sourceMapPath.startsWith(outputDir));
  assert.ok(fs.existsSync(done.result.epub));
  assert.ok(fs.existsSync(done.result.previewIndex));

  const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
  assert.match(markdown, /<!--page:1-->/);
  assert.match(markdown, /<!--page:2-->/);
  assert.match(markdown, /<!--page:3-->/);
  assert.match(markdown, /Field Guide Title/);
  assert.match(markdown, /Chapter One/);
  assert.match(markdown, /Caption under the figure/);
  assert.match(markdown, /Third page body paragraph/);
  assert.match(markdown, /!\[[^\]]*\]\([^)]+\.png\)/);
  assert.doesNotMatch(markdown, /file:\/\//);

  const map = readJson(done.result.sourceMapPath);
  assert.equal(map.mode, "page-markers");
  assert.equal(map.pages, 3);
  assert.ok(map.groups.length >= 3);
  assert.ok(map.stats.mapped >= 6, JSON.stringify(map.stats));
  assert.ok(map.stats.coverage > 0.7, JSON.stringify(map.stats));
  for (const group of map.groups) {
    assert.ok(group.page >= 1 && group.page <= 3);
    for (const block of group.blocks) {
      assert.ok(Number.isInteger(block.mdStart));
      assert.ok(block.mdStart >= 0 && block.mdStart < markdown.length);
      assert.equal(block.bbox.length, 4);
      for (const value of block.bbox) assert.ok(value >= 0 && value <= 1000);
      assert.ok(block.score > 0);
    }
  }

  const imageDir = path.join(outputDir, "extract", "native", "images");
  const imageFiles = fs.readdirSync(imageDir).filter((name) => name.endsWith(".png"));
  assert.ok(imageFiles.length >= 1, "extracted embedded image exists");
  const png = fs.readFileSync(path.join(imageDir, imageFiles[0]));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  const check = runCheckEpub(done.result.epub);
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  assert.ok(check.report?.ok, JSON.stringify(check.report));
  assert.equal(check.report.unresolved, 0);
  assert.ok(check.report.images >= 1);

  // Page range: only selected pages appear in Markdown/source map.
  const rangeOut = path.join(work, "range-output");
  fs.mkdirSync(rangeOut);
  const rangeTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_native_range",
      kind: "extract",
      outputDir: rangeOut,
      title: "页码范围",
      input: { source: pdfPath, pages: "2-3", extractMode: "native" },
    },
  });
  assert.equal(rangeTask.status, 202);
  const ranged = await sidecar.waitTask("tsk_e2e_native_range");
  assert.equal(ranged.status, "done", ranged.error);
  assert.equal(ranged.result.extractor, "native");
  const rangedMarkdown = fs.readFileSync(ranged.result.markdownPath, "utf8");
  assert.doesNotMatch(rangedMarkdown, /<!--page:1-->/);
  assert.match(rangedMarkdown, /<!--page:2-->/);
  assert.match(rangedMarkdown, /<!--page:3-->/);
  assert.doesNotMatch(rangedMarkdown, /Field Guide Title/);

  // Failure paths: an image-only PDF fails clearly under native mode and auto
  // mode reports the combined native + MinerU (unreachable engine) failure.
  const blankPath = path.join(sourceDir, "blank.pdf");
  fs.writeFileSync(blankPath, blankPdf());
  const nativeBlank = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_blank_native",
      kind: "extract",
      outputDir: path.join(work, "blank-native"),
      input: { source: blankPath, extractMode: "native" },
    },
  });
  assert.equal(nativeBlank.status, 202);
  const nativeFailed = await sidecar.waitTask("tsk_e2e_blank_native");
  assert.equal(nativeFailed.status, "failed");
  assert.match(nativeFailed.error, /文本层|未检测到/);

  const autoBlank = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_blank_auto",
      kind: "extract",
      outputDir: path.join(work, "blank-auto"),
      input: { source: blankPath, extractMode: "auto", password: "blank-password-secret" },
    },
  });
  assert.equal(autoBlank.status, 202);
  const autoFailed = await sidecar.waitTask("tsk_e2e_blank_auto");
  assert.equal(autoFailed.status, "failed");
  assert.match(autoFailed.error, /文本层|MinerU/);
  assert.ok(!JSON.stringify(autoFailed).includes("blank-password-secret"));
});

test("E2E native extract waits for deferred Flate image objects and embeds them in the EPUB", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "delayed-image");
  const sourceDir = path.join(work, "source");
  const outputDir = path.join(work, "output");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const pdfPath = path.join(sourceDir, "compressed-image.pdf");
  fs.writeFileSync(pdfPath, delayedCompressedImagePdf());
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_e2e_delayed_image",
      kind: "extract",
      outputDir,
      title: "压缩图像",
      input: { source: pdfPath, extractMode: "native" },
    },
  });
  assert.equal(created.status, 202);
  const done = await sidecar.waitTask("tsk_e2e_delayed_image");
  assert.equal(done.status, "done", done.error);
  assert.equal(done.result.extractor, "native");
  assert.equal(done.result.nativeStats.images, 1);
  assert.equal(done.result.stats.images, 1);

  const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
  const imageRef = /!\[[^\]]*\]\(images\/(page-1-img-1\.(png|jpg))\)/.exec(markdown);
  assert.ok(imageRef, "larger extracted images use JPEG (or PNG fallback)");
  const imageName = imageRef[1];
  const imageExt = imageRef[2];
  assert.match(markdown, /Technical Report\./);
  assert.match(markdown, /# Compressed Figure Study/);
  assert.ok(
    markdown.indexOf(imageName) < markdown.indexOf("# Compressed Figure Study"),
    "the image precedes the first heading, as on a real paper's first page",
  );
  const imageFile = path.join(outputDir, "extract", "native", "images", imageName);
  assert.ok(fs.existsSync(imageFile), "extracted image file exists");
  const imageBytes = fs.readFileSync(imageFile);
  if (imageExt === "jpg") {
    assert.deepEqual([...imageBytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  } else {
    assert.deepEqual([...imageBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }
  assert.ok(imageBytes.length > 1000, `expected a real image, got ${imageBytes.length} bytes`);

  const map = readJson(done.result.sourceMapPath);
  assert.equal(map.stats.images, 1);
  const imageBlock = map.groups.flatMap((group) => group.blocks).find((block) => block.kind === "image");
  assert.ok(imageBlock, "source map includes the image block");
  assert.equal(imageBlock.page, 1);
  assert.equal(imageBlock.bbox.length, 4);

  const zip = await openEpub(done.result.epub);
  const names = Object.keys(zip.files);
  const epubImage = names.find((name) =>
    new RegExp(`/images/image-1\\.${imageExt}$`, "i").test(name),
  );
  assert.ok(epubImage, `EPUB embeds the extracted image: ${names.join(", ")}`);
  const embedded = await zip.file(epubImage).async("nodebuffer");
  if (imageExt === "jpg") {
    assert.deepEqual([...embedded.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  } else {
    assert.deepEqual([...embedded.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }
  const chapterName = names.find((name) => /chapter-001\.xhtml$/i.test(name));
  const chapter = await readZipText(zip, chapterName);
  assert.match(chapter, new RegExp(`<img[^>]+src="images/image-1\\.${imageExt}"`));
  assert.match(chapter, /Technical Report\./, "front-matter text before the first heading survives");
  const secondChapter = await readZipText(zip, names.find((name) => /chapter-002\.xhtml$/i.test(name)));
  assert.match(secondChapter, /Compressed Figure Study/);
  const manifest = readJson(path.join(done.result.previewDir, "manifest.json"));
  const previewChapter = fs.readFileSync(
    path.join(done.result.previewDir, manifest.chapters[0].file),
    "utf8",
  );
  assert.match(previewChapter, /data:image\/(?:png|jpeg);base64,/);

  const checked = runCheckEpub(done.result.epub);
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
  assert.equal(checked.report?.unresolved, 0);
  assert.equal(checked.report?.images, 1);
});

test("E2E queue, health, live SSE transitions and cancellation of queued and running AI tasks", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "queue-cancel");
  fs.mkdirSync(work, { recursive: true });
  const markdownPath = path.join(work, "long-book.md");
  fs.writeFileSync(markdownPath, "# 第一章\n\n一段等待 AI 修复的正文。\n", "utf8");
  const outputA = path.join(work, "out-a");
  const outputB = path.join(work, "out-b");
  fs.mkdirSync(outputA);
  fs.mkdirSync(outputB);

  const mock = await startMockAi(async ({ request: aiRequest, res }) => {
    // Hold the first request open until the sidecar aborts it, or timeout.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 15_000);
      res.once("close", () => { clearTimeout(timer); resolve(); });
      res.once("finish", () => { clearTimeout(timer); resolve(); });
    });
    void aiRequest;
    return null;
  });
  try {
    const taskA = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_queue_a",
        kind: "build",
        outputDir: outputA,
        title: "AI 长任务",
        aiConfig: { id: "custom", base: mock.base, model: "slow-model", key: "queue-secret-key" },
        input: { markdownPath },
      },
    });
    assert.equal(taskA.status, 202);
    await waitFor(() => mock.requests.length >= 1, { label: "slow AI request" });
    const busy = await request("GET", "/v2/health");
    assert.equal(busy.json.busy, true);
    assert.equal(busy.json.queued, 0);
    const running = await request("GET", "/v2/tasks/tsk_e2e_queue_a");
    assert.equal(running.json.status, "running");
    assert.ok(!running.text.includes("queue-secret-key"), "AI key never appears in task snapshots");

    const taskB = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_queue_b",
        kind: "build",
        outputDir: outputB,
        title: "排队任务",
        input: { markdownPath },
      },
    });
    assert.equal(taskB.status, 202);
    await waitFor(async () => (await request("GET", "/v2/health")).json.queued === 1, { label: "queued count" });
    const queuedTask = await request("GET", "/v2/tasks/tsk_e2e_queue_b");
    assert.equal(queuedTask.json.status, "queued");

    const sse = await openSseSession(sidecar.base, token, "tsk_e2e_queue_b");
    const first = await sse.next();
    assert.equal(first.id, "tsk_e2e_queue_b");
    assert.equal(first.status, "queued");
    const cancelQueued = await request("POST", "/v2/tasks/tsk_e2e_queue_b/cancel");
    assert.equal(cancelQueued.status, 202);
    assert.equal(cancelQueued.json.status, "canceled");
    const canceledEvent = await sse.next();
    assert.equal(canceledEvent.status, "canceled");
    assert.equal(await sse.next(), null, "terminal SSE stream closes");
    await sse.close();
    assert.equal((await request("GET", "/v2/tasks/tsk_e2e_queue_b")).json.status, "canceled");
    assert.equal(fs.existsSync(path.join(outputB, "build", "book.epub")), false);

    const cancelRunning = await request("POST", "/v2/tasks/tsk_e2e_queue_a/cancel");
    assert.equal(cancelRunning.status, 202);
    assert.equal(cancelRunning.json.stage, "cancelling");
    const canceledA = await sidecar.waitTask("tsk_e2e_queue_a");
    assert.equal(canceledA.status, "canceled");
    assert.ok(!JSON.stringify(canceledA).includes("queue-secret-key"));
    await waitFor(() => mock.requests[0]?.aborted === true, { label: "AI request abort" });
    const idle = await waitFor(async () => {
      const health = await request("GET", "/v2/health");
      return health.json.busy === false && health.json.queued === 0 ? health.json : null;
    }, { label: "idle health" });
    assert.equal(idle.busy, false);
    assert.equal(idle.queued, 0);
  } finally {
    await mock.close();
  }
});

test("E2E AI review/test: multi-chunk validation, rule scoping, failure scrubbing and connection probe errors", async () => {
  const { request } = sidecar;
  const longA = `甲${"文".repeat(7000)}`;
  const longB = `乙${"章".repeat(7000)}`;
  const markdown = `${longA}\n\n${longB}\n`;
  const key = "review-secret-key-987";
  let mode = "chunks";
  const mock = await startMockAi(({ body, index }) => {
    const prompt = messageTextFromBody(body);
    if (mode === "provider-error") {
      throw new Error("provider rejected key review-secret-key-987");
    }
    if (mode === "bad-json") return "this is not JSON";
    const ids = [...prompt.matchAll(/"id":\s*"(b\d+)"/g)].map((match) => match[1]);
    const first = ids[0] || "b1";
    const issues = index === 0
      ? [
        { level: "advice", title: "第一块问题", detail: "在第一块", blockId: first, quote: "甲文" },
        { level: "advice", title: "无效引用", detail: "不应出现", blockId: first, quote: "不存在的句子" },
      ]
      : [
        { level: "info", title: "第二块问题", detail: "在第二块", blockId: first, quote: "乙章" },
        { level: "advice", title: "无效块", detail: "不应出现", blockId: "b99", quote: "乙章" },
      ];
    return JSON.stringify({ issues });
  });
  try {
    const config = { id: "custom", base: mock.base, model: "mock-review", key };
    const response = await request("POST", "/v2/ai/review", {
      body: {
        config,
        markdown,
        rules: [
          { line: 2, title: "近处规则", detail: "应该出现在第一块提示里" },
          { line: 400, title: "远处规则", detail: "不应出现在第一块提示里" },
        ],
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true, JSON.stringify(response.json));
    assert.equal(response.json.stats.chunks, 2);
    assert.equal(response.json.stats.totalBlocks, 2);
    assert.equal(response.json.issues.length, 2);
    assert.equal(response.json.stats.rejected, 2);
    assert.ok(response.json.warnings.some((warning) => /2/.test(warning)));
    assert.equal(mock.requests.length, 2);
    const firstPrompt = messageTextFromBody(mock.requests[0].body);
    assert.match(firstPrompt, /近处规则/);
    assert.doesNotMatch(firstPrompt, /远处规则/);
    assert.ok(!response.text.includes(key));
    for (const issue of response.json.issues) {
      assert.ok(issue.offset >= 0 && issue.offset <= Buffer.byteLength(markdown, "utf8"));
      assert.ok(issue.line >= 1);
      assert.ok(markdown.includes(issue.quote), `quote must be exact source text: ${issue.quote}`);
    }

    mode = "bad-json";
    const bad = await request("POST", "/v2/ai/review", { body: { config, markdown: "短文本" } });
    assert.equal(bad.status, 200);
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /JSON/);
    assert.deepEqual(bad.json.issues, []);
    assert.ok(!bad.text.includes(key));

    mode = "provider-error";
    mock.requests.length = 0;
    const failed = await request("POST", "/v2/ai/review", { body: { config, markdown: "短文本" } });
    assert.equal(failed.status, 200);
    assert.equal(failed.json.ok, false);
    assert.ok(!failed.text.includes(key), "provider errors are scrubbed of API keys");

    const invalidConfig = await request("POST", "/v2/ai/review", {
      body: { config: { model: "missing-base" }, markdown: "文本" },
    });
    assert.equal(invalidConfig.status, 400);
    assert.equal(invalidConfig.json.ok, false);

    mode = "chunks";
    const beforeEmpty = mock.requests.length;
    const emptyReview = await request("POST", "/v2/ai/review", {
      body: { config, markdown: "   \n\n  " },
    });
    assert.equal(emptyReview.status, 200);
    assert.equal(emptyReview.json.ok, true);
    assert.equal(emptyReview.json.stats.chunks, 0);
    assert.deepEqual(emptyReview.json.issues, []);
    assert.equal(mock.requests.length, beforeEmpty, "empty Markdown needs no model call");

    // /v2/ai/test with a valid mock probe returns a scrubbed result.
    mode = "chunks";
    const mockTest = await startMockAi(() => "连接成功");
    const testKey = "probe-secret-key-123";
    try {
      const tested = await request("POST", "/v2/ai/test", {
        body: { config: { id: "custom", base: mockTest.base, model: "mock-test", key: testKey } },
      });
      assert.equal(tested.status, 200);
      assert.equal(tested.json.ok, true);
      assert.ok(!tested.text.includes(testKey));
    } finally {
      await mockTest.close();
    }
    mode = "provider-error";
    const rejected = await request("POST", "/v2/ai/test", {
      body: { config: { id: "custom", base: mock.base, model: "mock-test", key } },
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.ok, false);
    assert.ok(!rejected.text.includes(key));
    const missing = await request("POST", "/v2/ai/test", { body: { config: {} } });
    assert.equal(missing.status, 400);
  } finally {
    await mock.close();
  }
});

test("E2E extract task runs LLM extraction repair and keeps the API key out of artifacts/state", async () => {
  const { request } = sidecar;
  const work = path.join(tempRoot, "extract-ai-repair");
  const sourceDir = path.join(work, "source");
  const outputDir = path.join(work, "output");
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const pdfPath = path.join(sourceDir, "paper.pdf");
  fs.writeFileSync(pdfPath, multipagePdf());
  const key = "extract-repair-secret-key";
  let repairRequests = 0;
  const mock = await startMockAi(({ body }) => {
    const prompt = messageTextFromBody(body);
    if (prompt.includes('"operations"') && !prompt.includes("map_references_and_citations")) {
      const blocks = [...prompt.matchAll(/\{\s*"id":\s*"([^"]+)",\s*"line":\s*\d+,\s*"text":\s*("(?:[^"\\]|\\.)*")\s*\}/gs)]
        .map((match) => ({ id: match[1], text: JSON.parse(match[2]) }));
      const target = blocks.find((block) => block.text.includes("First paragraph line one"));
      if (!target) return JSON.stringify({ operations: [], warnings: [] });
      repairRequests += 1;
      return JSON.stringify({
        operations: [{
          op: "replace_text",
          blockId: target.id,
          quote: "First paragraph line one",
          replacement: "第一段第一行",
          reason: "测试修复",
        }],
        warnings: ["人工复核"],
      });
    }
    return JSON.stringify({ issues: [], references: [], citations: [], patches: [] });
  });
  try {
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_extract_ai",
        kind: "extract",
        outputDir,
        title: "AI 修复提取",
        aiConfig: { id: "custom", base: mock.base, model: "mock-repair", key },
        input: { source: pdfPath, extractMode: "native" },
      },
    });
    assert.equal(created.status, 202);
    const done = await sidecar.waitTask("tsk_e2e_extract_ai");
    assert.equal(done.status, "done", done.error);
    assert.equal(done.result.extractor, "native");
    assert.ok(repairRequests >= 1, "extraction repair called the model");
    assert.equal(done.result.aiRepair?.ok, true);
    assert.equal(done.result.aiRepair?.applied, 1);
    const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
    assert.match(markdown, /第一段第一行/);
    assert.ok(!JSON.stringify(done).includes(key));
    assert.ok(done.logs.some((line) => /extraction repair/.test(line)));
    const epub = await openEpub(done.result.epub);
    const chapterNames = Object.keys(epub.files).filter((name) => /chapter-\d+\.x?html$/i.test(name));
    const chapterText = await readZipText(epub, chapterNames[0]);
    assert.match(chapterText, /第一段第一行/);
  } finally {
    await mock.close();
  }
});

test("E2E MinerU engine path: auto fallback, progress, source map, cancel DELETE and failures", async () => {
  const work = path.join(tempRoot, "mineru-engine");
  fs.mkdirSync(work, { recursive: true });
  let mode = "success";
  let jobCounter = 0;
  const jobStatus = new Map();
  const markdownContent = [
    "<!--page:1-->",
    "",
    "# 引擎标题",
    "",
    "引擎提取的第一段正文内容。",
    "",
  ].join("\n");
  const engine = await startMockEngine(({ method, url, body, send }) => {
    if (method === "POST" && url === "/v1/jobs") {
      const jobId = `job-e2e-${++jobCounter}`;
      const outDir = body.args.outDir;
      if (mode === "success" || mode === "missing-markdown" || mode === "bad-content-list") {
        fs.mkdirSync(path.join(outDir, "mineru", "images"), { recursive: true });
        if (mode !== "missing-markdown") {
          fs.writeFileSync(path.join(outDir, "result.md"), markdownContent, "utf8");
          fs.writeFileSync(
            path.join(outDir, "mineru", "content_list.json"),
            mode === "bad-content-list" ? "{not json" : JSON.stringify([
              { type: "text", text: "引擎标题", page_idx: 0, bbox: [0, 0, 100, 100] },
              { type: "text", text: "引擎提取的第一段正文内容。", page_idx: 0, bbox: [0, 100, 100, 200] },
              { type: "image", img_path: "mineru/images/fig.png", page_idx: 0, bbox: [0, 200, 100, 300] },
            ]),
            "utf8",
          );
          fs.writeFileSync(path.join(outDir, "mineru", "images", "fig.png"), PNG_1X1);
        }
      }
      if (mode === "fail-job") jobStatus.set(jobId, "failed");
      else if (mode === "cancel-job") jobStatus.set(jobId, "running-forever");
      else jobStatus.set(jobId, "done-after-poll");
      if (mode === "http-error") {
        send(500, { detail: "engine exploded" });
        return;
      }
      send(200, { jobId });
      return;
    }
    if (method === "GET" && url.startsWith("/v1/jobs/")) {
      const jobId = url.split("/").pop();
      const status = jobStatus.get(jobId) || "done";
      if (status === "running-forever") send(200, { status: "running", label: "识别中 1/2" });
      else if (status === "failed") send(200, { status: "failed", error: "engine job failed" });
      else if (status === "done-after-poll") send(200, { status: "done", label: "完成" });
      else send(200, { status });
      return;
    }
    if (method === "DELETE" && url.startsWith("/v1/jobs/")) {
      send(200, { ok: true });
      return;
    }
    send(404, { detail: "not found" });
  });

  const extraSidecar = await startSidecar({
    token: "engine-e2e-token",
    tempRoot: path.join(work, "sidecar"),
    env: {
      QBR_ENGINE_URL: engine.url,
      QBR_ENGINE_TOKEN: "engine-secret-token",
      EBOOKCRAFT_MINERU_SOURCE: "local",
    },
  });
  try {
    const sourceDir = path.join(work, "source");
    fs.mkdirSync(sourceDir);
    const pdfPath = path.join(sourceDir, "scan.pdf");
    fs.writeFileSync(pdfPath, blankPdf());
    const outSuccess = path.join(work, "out-success");
    fs.mkdirSync(outSuccess);
    const created = await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_mineru_success",
        kind: "extract",
        outputDir: outSuccess,
        title: "MinerU 测试",
        input: { source: pdfPath, extractMode: "auto", pages: "1", model: "pipeline" },
      },
    });
    assert.equal(created.status, 202);
    const done = await extraSidecar.waitTask("tsk_e2e_mineru_success");
    assert.equal(done.status, "done", done.error);
    assert.equal(done.result.extractor, "mineru");
    assert.equal(done.result.pages, 1);
    assert.match(done.result.markdownPath, /result\.md$/);
    assert.ok(done.logs.some((line) => /falling back to MinerU/.test(line)));
    assert.ok(fs.existsSync(done.result.sourceMapPath));
    const map = readJson(done.result.sourceMapPath);
    assert.equal(map.mode, "page-markers");
    assert.ok(map.stats.mapped >= 2);
    assert.ok(done.result.epub && fs.existsSync(done.result.epub));
    assert.ok(done.result.previewIndex && fs.existsSync(done.result.previewIndex));
    assert.ok(fs.existsSync(path.join(outSuccess, "extract", "mineru", "images", "fig.png")));
    assert.equal(engine.requests[0].body.kind, "extract");
    assert.equal(engine.requests[0].body.args.model, "pipeline");
    assert.equal(engine.requests[0].body.args.mineruSource, "local");
    assert.equal(engine.requests[0].headers.authorization, "Bearer engine-secret-token");
    const checked = runCheckEpub(done.result.epub);
    assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
    assert.ok(!JSON.stringify(done).includes("engine-secret-token"));

    // A done job with a malformed content_list still produces a usable EPUB
    // instead of throwing away the Markdown.
    mode = "bad-content-list";
    const outBadList = path.join(work, "out-bad-list");
    fs.mkdirSync(outBadList);
    await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_mineru_bad_list",
        kind: "extract",
        outputDir: outBadList,
        input: { source: pdfPath, extractMode: "mineru" },
      },
    });
    const badList = await extraSidecar.waitTask("tsk_e2e_mineru_bad_list");
    assert.equal(badList.status, "done", badList.error);
    assert.equal(badList.result.stats.mapped, 0);
    assert.ok(fs.existsSync(badList.result.epub));

    // Missing Markdown from a successful engine job fails clearly.
    mode = "missing-markdown";
    await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_mineru_no_md",
        kind: "extract",
        outputDir: path.join(work, "out-no-md"),
        input: { source: pdfPath, extractMode: "mineru" },
      },
    });
    const noMd = await extraSidecar.waitTask("tsk_e2e_mineru_no_md");
    assert.equal(noMd.status, "failed");
    assert.match(noMd.error, /没有生成 Markdown/);

    // Engine job failure and HTTP failure both surface actionable errors.
    mode = "fail-job";
    await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_mineru_failed",
        kind: "extract",
        outputDir: path.join(work, "out-failed"),
        input: { source: pdfPath, extractMode: "mineru" },
      },
    });
    const failed = await extraSidecar.waitTask("tsk_e2e_mineru_failed");
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /engine job failed/);

    mode = "http-error";
    await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_mineru_http",
        kind: "extract",
        outputDir: path.join(work, "out-http"),
        input: { source: pdfPath, extractMode: "mineru" },
      },
    });
    const httpFailed = await extraSidecar.waitTask("tsk_e2e_mineru_http");
    assert.equal(httpFailed.status, "failed");
    assert.match(httpFailed.error, /engine exploded/);

    // Cancel a running engine job: sidecar must DELETE the engine job.
    mode = "cancel-job";
    const engineStart = engine.requests.length;
    await extraSidecar.request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_e2e_mineru_cancel",
        kind: "extract",
        outputDir: path.join(work, "out-cancel"),
        input: { source: pdfPath, extractMode: "mineru" },
      },
    });
    await waitFor(
      () => engine.requests.slice(engineStart).some((item) => item.method === "GET" && /\/v1\/jobs\/job-e2e-/.test(item.url)),
      { label: "engine polling" },
    );
    let runningTask = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const polled = await extraSidecar.request("GET", "/v2/tasks/tsk_e2e_mineru_cancel");
      runningTask = polled.json;
      if (typeof runningTask.progress === "number") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(runningTask.status, "running");
    assert.equal(typeof runningTask.progress, "number");
    assert.match(runningTask.label, /MinerU 识别中/);
    const cancel = await extraSidecar.request("POST", "/v2/tasks/tsk_e2e_mineru_cancel/cancel");
    assert.equal(cancel.status, 202);
    const canceled = await extraSidecar.waitTask("tsk_e2e_mineru_cancel");
    assert.equal(canceled.status, "canceled");
    await waitFor(
      () => engine.requests.slice(engineStart).some((item) => item.method === "DELETE"),
      { label: "engine DELETE on cancel" },
    );
  } finally {
    await extraSidecar.stop();
    await engine.close();
  }
});

test("E2E stateless sidecar restart: outputs persist while in-memory task state resets", async () => {
  const work = path.join(tempRoot, "restart");
  fs.mkdirSync(work, { recursive: true });
  const markdownPath = path.join(work, "book.md");
  fs.writeFileSync(markdownPath, "# 重启测试\n\n正文。\n", "utf8");
  const outputDir = path.join(work, "out");
  fs.mkdirSync(outputDir);
  const first = await startSidecar({ token: "restart-token", tempRoot: path.join(work, "s1") });
  let epubPath = "";
  try {
    await first.request("POST", "/v2/tasks", {
      body: { taskId: "tsk_e2e_restart", kind: "build", outputDir, input: { markdownPath } },
    });
    const done = await first.waitTask("tsk_e2e_restart");
    assert.equal(done.status, "done", done.error);
    epubPath = done.result.epub;
    assert.ok(fs.existsSync(epubPath));
  } finally {
    await first.stop();
  }
  const port = Number(new URL(first.base).port);
  const second = await startSidecar({ token: "restart-token", port, tempRoot: path.join(work, "s2") });
  try {
    const health = await second.request("GET", "/v2/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.busy, false);
    assert.equal((await second.request("GET", "/v2/tasks/tsk_e2e_restart")).status, 404);
    assert.equal((await second.request("GET", "/v2/tasks")).json.tasks.length, 0);
    assert.ok(fs.existsSync(epubPath), "previous build artifact stays on disk");
    const rebuilt = await second.request("POST", "/v2/tasks", {
      body: { taskId: "tsk_e2e_restart", kind: "build", outputDir, input: { markdownPath } },
    });
    assert.equal(rebuilt.status, 202);
    const done = await second.waitTask("tsk_e2e_restart");
    assert.equal(done.status, "done", done.error);
  } finally {
    await second.stop();
  }
});
