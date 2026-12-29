import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const serverPath = path.join(here, "build-server.mjs");
const token = "test-token-123";

let child;
let base = "";
let tempRoot = "";
let stderr = "";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function request(method, pathname, { tokenValue = token, body } = {}) {
  const headers = {};
  if (tokenValue) headers.authorization = `Bearer ${tokenValue}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers,
    ...(body !== undefined
      ? { body: typeof body === "string" ? body : JSON.stringify(body) }
      : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Keep raw text for assertions on non-JSON responses.
  }
  return { status: response.status, text, json };
}

async function waitTask(pathname, { timeoutMs = 30_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await request("GET", pathname);
    if (response.status !== 200) {
      throw new Error(`GET ${pathname} returned ${response.status}: ${response.text}`);
    }
    if (["done", "failed", "canceled"].includes(response.json?.status)) {
      return response.json;
    }
    if (Date.now() > deadline) {
      throw new Error(`task ${pathname} did not finish: ${response.text}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

before(async () => {
  const port = await freePort();
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ebookcraft-sidecar-test-"));
  const noEngineLocalAppData = path.join(tempRoot, "local-app-data");
  fs.mkdirSync(noEngineLocalAppData, { recursive: true });
  child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_PORT: String(port),
      EBOOKCRAFT_SIDECAR_TOKEN: token,
      QBR_UVREADER_ROOT: repoRoot,
      QBR_ENGINE_URL: "http://127.0.0.1:1",
      QBR_ENGINE_TOKEN: "",
      QBR_ENGINE_PYTHON: "",
      EBOOKCRAFT_PYTHON: "",
      LOCALAPPDATA: noEngineLocalAppData,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`sidecar start timed out: ${stderr}`));
    }, 20_000);
    const onData = (chunk) => {
      if (String(chunk).includes("listening on")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`sidecar exited with ${code}: ${stderr}`));
    });
  });
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  if (child && !child.killed) {
    try {
      child.kill();
    } catch {
      // Ignore cleanup errors.
    }
  }
  if (tempRoot) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows file locks.
    }
  }
});

test("health requires a bearer token and advertises task + event capabilities", async () => {
  const missing = await request("GET", "/v2/health", { tokenValue: "" });
  assert.equal(missing.status, 401);
  const wrong = await request("GET", "/v2/health", { tokenValue: "wrong-token" });
  assert.equal(wrong.status, 401);

  const health = await request("GET", "/v2/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.tokenRequired, true);
  assert.ok(health.json.capabilities.includes("build"));
  assert.ok(health.json.capabilities.includes("extract"));
  assert.ok(health.json.capabilities.includes("tasks"));
  assert.ok(health.json.capabilities.includes("events"));
});

test("unified /v2/tasks validates ids, kinds, paths and JSON bodies", async () => {
  let response = await request("POST", "/v2/tasks", {
    body: { taskId: "tsk_bad_kind", kind: "nope", outputDir: tempRoot, input: {} },
  });
  assert.equal(response.status, 400);

  response = await request("POST", "/v2/tasks", {
    body: {
      taskId: "bad id!",
      kind: "build",
      outputDir: tempRoot,
      input: { markdownPath: path.join(tempRoot, "book.md") },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /invalid taskId/);

  response = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_relative_build",
      kind: "build",
      outputDir: tempRoot,
      input: { markdownPath: "relative.md" },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /absolute/);

  response = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_relative_extract",
      kind: "extract",
      outputDir: tempRoot,
      input: { source: "relative.pdf" },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /absolute/);

  response = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_missing_source",
      kind: "extract",
      outputDir: tempRoot,
      input: { source: path.join(tempRoot, "missing.pdf") },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /not found/);

  const notPdf = path.join(tempRoot, "not-a-pdf.txt");
  fs.writeFileSync(notPdf, "not a pdf", "utf8");
  response = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_not_pdf",
      kind: "extract",
      outputDir: tempRoot,
      input: { source: notPdf },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /PDF/);

  response = await request("GET", "/v2/tasks/tsk_unknown");
  assert.equal(response.status, 404);
  response = await request("POST", "/v2/tasks/tsk_unknown/cancel");
  assert.equal(response.status, 404);
  response = await request("GET", "/v2/tasks/tsk_unknown/events");
  assert.equal(response.status, 404);

  response = await request("POST", "/v2/tasks", { body: "{ not json" });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /invalid JSON/);
});

test("build task is idempotent, streams SSE and produces EPUB + preview", async () => {
  const markdownPath = path.join(tempRoot, "task-book.md");
  fs.writeFileSync(
    markdownPath,
    "# 第一章 起风\n\n这是正文第一段。\n\n## 第二章 归途\n\n这是正文第二段。\n",
    "utf8",
  );
  const outputDir = path.join(tempRoot, "out-task");
  fs.mkdirSync(outputDir, { recursive: true });
  const body = {
    taskId: "tsk_build_1",
    kind: "build",
    outputDir,
    title: "任务接口测试",
    author: "测试作者",
    language: "zh-Hans",
    input: { markdownPath },
  };

  const created = await request("POST", "/v2/tasks", { body });
  assert.equal(created.status, 202);
  assert.equal(created.json.id, "tsk_build_1");
  assert.equal(created.json.kind, "build");
  assert.match(created.json.status, /queued|running/);

  const duplicate = await request("POST", "/v2/tasks", { body });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.json.id, "tsk_build_1");
  assert.equal(duplicate.json.createdAt, created.json.createdAt);

  const conflict = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_build_1",
      kind: "extract",
      outputDir,
      input: { source: path.join(tempRoot, "other.pdf") },
    },
  });
  assert.equal(conflict.status, 409);

  const sse = await fetch(`${base}/v2/tasks/tsk_build_1/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get("content-type") || "", /text\/event-stream/);
  const streamText = await sse.text();
  const events = [...streamText.matchAll(/event: task\ndata: (.+)\n/g)].map(
    (match) => JSON.parse(match[1]),
  );
  assert.ok(events.length >= 1, `expected at least one SSE snapshot: ${streamText}`);
  const last = events[events.length - 1];
  assert.equal(last.id, "tsk_build_1");
  assert.equal(last.status, "done");
  assert.ok(last.result?.epub && fs.existsSync(last.result.epub));
  assert.ok(last.result?.previewDir);
  assert.ok(fs.existsSync(path.join(outputDir, "build", "preview", "index.html")));
  assert.ok(last.result.chapters >= 1);

  const polled = await request("GET", "/v2/tasks/tsk_build_1");
  assert.equal(polled.status, 200);
  assert.equal(polled.json.status, "done");
  assert.equal(polled.json.result.epub, last.result.epub);

  const list = await request("GET", "/v2/tasks");
  assert.equal(list.status, 200);
  assert.ok(list.json.tasks.some((task) => task.id === "tsk_build_1"));
});

test("legacy /v2/builds and /v2/extracts stay compatible with the unified map", async () => {
  const markdownPath = path.join(tempRoot, "legacy-book.md");
  fs.writeFileSync(markdownPath, "# 旧接口\n\n正文。\n", "utf8");
  const outputDir = path.join(tempRoot, "out-legacy");
  fs.mkdirSync(outputDir, { recursive: true });

  const created = await request("POST", "/v2/builds", {
    body: {
      taskId: "tsk_legacy_build",
      markdownPath,
      outputDir,
      title: "旧接口测试",
    },
  });
  assert.equal(created.status, 202);
  const done = await waitTask("/v2/builds/tsk_legacy_build");
  assert.equal(done.status, "done");

  const unified = await request("GET", "/v2/tasks/tsk_legacy_build");
  assert.equal(unified.status, 200);
  assert.equal(unified.json.status, "done");

  const secret = "super-secret-pdf-password";
  const fakePdf = path.join(tempRoot, "secret.pdf");
  fs.writeFileSync(fakePdf, "%PDF-1.4\n", "utf8");
  const extractDir = path.join(tempRoot, "out-extract");
  fs.mkdirSync(extractDir, { recursive: true });
  const extract = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_extract_secret",
      kind: "extract",
      outputDir: extractDir,
      title: "加密测试",
      input: { source: fakePdf, password: secret },
    },
  });
  assert.equal(extract.status, 202);
  const failed = await waitTask("/v2/tasks/tsk_extract_secret");
  assert.equal(failed.status, "failed");
  assert.ok(!JSON.stringify(failed).includes(secret), "password must not leak into task state");
  const legacyExtract = await request("GET", "/v2/extracts/tsk_extract_secret");
  assert.equal(legacyExtract.status, 200);
  assert.equal(legacyExtract.json.status, "failed");
  assert.ok(!legacyExtract.text.includes(secret));
});
