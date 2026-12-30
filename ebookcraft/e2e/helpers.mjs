// Shared helpers for EbookCraft end-to-end tests. They spawn the real sidecar
// process, drive its HTTP API like the desktop app, and inspect produced
// artifacts (EPUB, preview, extracted Markdown, source maps).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const ebookcraftRoot = path.resolve(here, "..");
export const repoRoot = path.resolve(ebookcraftRoot, "..");
export const sidecarPath = path.join(ebookcraftRoot, "sidecar", "build-server.mjs");
export const checkEpubPath = path.join(repoRoot, "apps", "desktop", "scripts", "check-epub.mjs");

export const JSZip = (await import(
  pathToFileURL(path.join(repoRoot, "node_modules", "jszip", "lib", "index.js")).href
)).default;

export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

export function tempDir(prefix = "ebookcraft-e2e-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function freePort() {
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

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export async function startSidecar({ token = "e2e-token-123", env = {}, port = 0, tempRoot = "" } = {}) {
  const actualPort = port || (await freePort());
  const isolatedLocalAppData = path.join(tempRoot || tempDir(), "local-app-data");
  fs.mkdirSync(isolatedLocalAppData, { recursive: true });
  const child = spawn(process.execPath, [sidecarPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_PORT: String(actualPort),
      EBOOKCRAFT_SIDECAR_TOKEN: token,
      QBR_UVREADER_ROOT: repoRoot,
      QBR_ENGINE_URL: "http://127.0.0.1:1",
      QBR_ENGINE_TOKEN: "",
      QBR_ENGINE_PYTHON: "",
      EBOOKCRAFT_PYTHON: "",
      LOCALAPPDATA: isolatedLocalAppData,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`sidecar start timeout\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 20_000);
    const check = () => {
      if (stdout.includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", check);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`sidecar exited early (${code})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });
  child.removeAllListeners("exit");
  const base = `http://127.0.0.1:${actualPort}`;

  async function request(method, pathname, { tokenValue = token, body, raw = false, headers = {}, timeoutMs = 30_000 } = {}) {
    const requestHeaders = { ...headers };
    if (tokenValue) requestHeaders.authorization = `Bearer ${tokenValue}`;
    if (body !== undefined && !raw) requestHeaders["content-type"] = "application/json";
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: requestHeaders,
      ...(body !== undefined ? { body: raw ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* raw text */ }
    return { status: response.status, text, json, headers: response.headers };
  }

  async function waitTask(taskId, { timeoutMs = 30_000, pathPrefix = "/v2/tasks" } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const response = await request("GET", `${pathPrefix}/${taskId}`);
      if (response.status !== 200) {
        throw new Error(`GET task ${taskId} returned ${response.status}: ${response.text}`);
      }
      if (["done", "failed", "canceled"].includes(response.json?.status)) return response.json;
      if (Date.now() > deadline) {
        throw new Error(`task ${taskId} did not finish: ${response.text}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }

  async function stop() {
    if (!child || child.exitCode !== null || child.killed) return;
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return {
    base,
    token,
    child,
    request,
    waitTask,
    stop,
    isolatedLocalAppData,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

export function parseSse(text) {
  return [...String(text || "").matchAll(/event: task\ndata: ([^\n]+)\n\n/g)].map((match) => JSON.parse(match[1]));
}

// Reads an SSE response incrementally until the predicate accepts the list of
// received snapshots or the timeout expires.
export async function readSseUntil(response, predicate, { timeoutMs = 10_000 } = {}) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`SSE timeout; events=${JSON.stringify(events)}`);
      const result = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("SSE read timeout")), remaining)),
      ]);
      if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = /^event: task\ndata: (.+)$/m.exec(frame);
        if (line) {
          const snapshot = JSON.parse(line[1]);
          events.push(snapshot);
          if (predicate(events, snapshot)) return events;
        }
      }
    }
    return events;
  } finally {
    try { await reader.cancel(); } catch { /* stream may have ended */ }
  }
}

export async function openSseSession(base, token, taskId) {
  const response = await fetch(`${base}/v2/tasks/${taskId}/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next({ timeoutMs = 10_000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = buffer.indexOf("\n\n");
        if (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const line = /^event: task\ndata: (.+)$/m.exec(frame);
          if (line) return JSON.parse(line[1]);
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("SSE event timeout");
        const result = await Promise.race([
          reader.read(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("SSE read timeout")), remaining)),
        ]);
        if (result.done) return null;
        buffer += decoder.decode(result.value, { stream: true });
      }
    },
    async close() {
      try { await reader.cancel(); } catch { /* ignore */ }
    },
  };
}

export function messageTextFromBody(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages
    .map((message) => {
      if (typeof message?.content === "string") return message.content;
      if (Array.isArray(message?.content)) {
        return message.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
      }
      return "";
    })
    .join("\n");
}

export async function startMockAi(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
      const entry = { url: req.url, method: req.method, headers: req.headers, body, aborted: false };
      requests.push(entry);
      req.on("aborted", () => { entry.aborted = true; });
      res.on("close", () => { if (!res.writableEnded) entry.aborted = true; });
      let content;
      try {
        content = await handler({ body, request: entry, index: requests.length - 1, res });
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: String(error?.message || error) } }));
        }
        return;
      }
      if (content === null || res.writableEnded) return;
      content = String(content ?? '{"issues":[]}');
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const base = { id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1, model: body.model || "mock" };
        const size = Math.max(1, Math.ceil(content.length / 3));
        for (let index = 0; index < content.length; index += size) {
          res.write(`data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: { content: content.slice(index, index + size) }, finish_reason: null }],
          })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-e2e",
        object: "chat.completion",
        created: 1,
        model: body.model || "mock",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startMockEngine(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { body = {}; }
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(entry);
      const send = (status, value) => {
        if (res.writableEnded) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      try {
        const result = await handler({ method: req.method, url: req.url, body, entry, send });
        if (result !== undefined) send(200, result);
      } catch (error) {
        send(500, { detail: String(error?.message || error) });
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function buildPdfFromObjects(objects) {
  const chunks = [Buffer.from("%PDF-1.4\n", "latin1")];
  let length = chunks[0].length;
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(length);
    const head = Buffer.from(`${index + 1} 0 obj\n`, "latin1");
    const body = Buffer.isBuffer(object) ? object : Buffer.from(object, "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    chunks.push(head, body, tail);
    length += head.length + body.length + tail.length;
  });
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(chunks);
}

export function streamObject(content) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "latin1");
  return Buffer.concat([
    Buffer.from(`<< /Length ${buffer.length} >>\nstream\n`, "latin1"),
    buffer,
    Buffer.from("\nendstream", "latin1"),
  ]);
}

// Three-page digital PDF: title + paragraphs, an embedded RGB image with text,
// and a second chapter page. Used for native extraction + EPUB end-to-end tests.
export function multipagePdf() {
  const page1 = [
    "BT /F1 24 Tf 40 550 Td (Field Guide Title) Tj ET",
    "BT /F1 16 Tf 40 500 Td (Chapter One) Tj ET",
    "BT /F1 11 Tf 40 460 Td (First paragraph line one on page one.) Tj ET",
    "BT /F1 11 Tf 40 444 Td (First paragraph line two continues the text.) Tj ET",
    "BT /F1 11 Tf 40 410 Td (A second paragraph follows on the first page.) Tj ET",
  ].join("\n");
  const page2 = [
    "q 120 0 0 120 50 360 cm /Im0 Do Q",
    "BT /F1 11 Tf 50 320 Td (Caption under the figure on page two.) Tj ET",
    "BT /F1 11 Tf 50 280 Td (Page two paragraph after the picture.) Tj ET",
  ].join("\n");
  const page3 = [
    "BT /F1 16 Tf 40 520 Td (Chapter Two) Tj ET",
    "BT /F1 11 Tf 40 480 Td (Third page body paragraph one.) Tj ET",
    "BT /F1 11 Tf 40 464 Td (Third page body paragraph two.) Tj ET",
  ].join("\n");
  const pixels = Buffer.from([
    255, 0, 0, 0, 255, 0,
    0, 0, 255, 255, 255, 0,
  ]);
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 6 0 R >> /XObject << /Im0 8 0 R >> >> /Contents 9 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 6 0 R >> >> /Contents 10 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    streamObject(page1),
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n`,
        "latin1",
      ),
      pixels,
      Buffer.from("\nendstream", "latin1"),
    ]),
    streamObject(page2),
    streamObject(page3),
  ]);
}

export function blankPdf() {
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ]);
}

// A digital page whose embedded RGB image is Flate-compressed. PDF.js decodes
// such image XObjects asynchronously after returning the operator list, which
// used to cause the native extractor to see no image at all.
export function delayedCompressedImagePdf() {
  const width = 2348;
  const height = 486;
  const pixels = Buffer.alloc(width * height * 3);
  for (let index = 0; index < pixels.length; index += 1) {
    pixels[index] = (index * 31 + (index >> 9)) & 255;
  }
  const packed = zlib.deflateSync(pixels, { level: 1 });
  const content = [
    "q 400 0 0 120 50 420 cm /Im0 Do Q",
    "BT /F1 11 Tf 50 370 Td (Technical Report.) Tj ET",
    "BT /F1 16 Tf 50 330 Td (Compressed Figure Study) Tj ET",
    "BT /F1 11 Tf 50 300 Td (A page with one large compressed image and enough text for native extraction quality checks.) Tj ET",
    "BT /F1 11 Tf 50 280 Td (More body text so the native extractor treats this page as digital.) Tj ET",
  ].join("\n");
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 700] /Resources << /Font << /F1 5 0 R >> /XObject << /Im0 6 0 R >> >> /Contents 4 0 R >>",
    streamObject(content),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`,
        "latin1",
      ),
      packed,
      Buffer.from("\nendstream", "latin1"),
    ]),
  ]);
}

export async function openEpub(file) {
  return JSZip.loadAsync(fs.readFileSync(file));
}

export async function readZipText(zip, name) {
  const entry = zip.file(name);
  assert.ok(entry, `EPUB is missing ${name}`);
  return entry.async("string");
}

export function runCheckEpub(epubPath) {
  const result = spawnSync(process.execPath, [checkEpubPath, epubPath, "--json"], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  let report = null;
  try { report = JSON.parse(result.stdout); } catch { /* keep null */ }
  return { status: result.status, report, stdout: result.stdout, stderr: result.stderr };
}
