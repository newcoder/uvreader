import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

import { extractNativePdf, NativeExtractError, parsePageSpec } from "./native-extract.mjs";
import { extractNativeBook } from "./native-book-extract.mjs";
import { runNavigationRepair } from "./navigation-repair.mjs";
import { buildSourceMap } from "./source-map.mjs";
import { buildDocxFixture, buildEpubFixture, TEST_PNG } from "./test-fixtures.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const serverPath = path.join(here, "build-server.mjs");
const token = "test-token-123";
const JSZip = (
  await import(
    pathToFileURL(path.join(repoRoot, "node_modules", "jszip", "lib", "index.js")).href
  )
).default;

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

function buildPdfFromObjects(objects) {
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
  for (const offset of offsets.slice(1)) {
    xref += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(chunks);
}

function minimalImagePdf() {
  const pixels = Buffer.from([
    255, 0, 0, 0, 255, 0,
    0, 0, 255, 255, 255, 0,
  ]);
  const content = Buffer.from(
    "q 100 0 0 100 50 400 cm /Im0 Do Q\nBT /F1 18 Tf 50 300 Td (Hello image page with a longer caption line) Tj ET\n",
    "latin1",
  );
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 5 0 R >> /XObject << /Im0 6 0 R >> >> /Contents 4 0 R >>",
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
      content,
      Buffer.from("\nendstream", "latin1"),
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n`,
        "latin1",
      ),
      pixels,
      Buffer.from("\nendstream", "latin1"),
    ]),
  ]);
}

function minimalTwoColumnPdf() {
  const left = ["Left column line one.", "Left column line two.", "Left column line three.", "Left column line four."];
  const right = ["Right column line one.", "Right column line two.", "Right column line three.", "Right column line four."];
  const ops = ["BT /F1 18 Tf 120 556 Td (Two Column Title) Tj ET"];
  for (let index = 0; index < 4; index += 1) {
    const y = 500 - index * 16;
    ops.push(`BT /F1 11 Tf 40 ${y} Td (${left[index]}) Tj ET`);
    ops.push(`BT /F1 11 Tf 230 ${y} Td (${right[index]}) Tj ET`);
  }
  const content = Buffer.from(ops.join("\n"), "latin1");
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
      content,
      Buffer.from("\nendstream", "latin1"),
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
}

function minimalRotatedPdf() {
  const content = Buffer.from(
    "BT /F1 16 Tf 40 300 Td (Rotated page text with several words) Tj ET",
    "latin1",
  );
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Rotate 90 /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
      content,
      Buffer.from("\nendstream", "latin1"),
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
}

function decodePng(png) {
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idat = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    }
    offset += length + 12;
  }
  const channels = colorType === 2 ? 3 : 4;
  const stride = width * channels;
  const inflated = zlib.inflateSync(Buffer.concat(idat));
  const pixels = Buffer.alloc(stride * height);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };
  for (let row = 0; row < height; row += 1) {
    const filter = inflated[row * (stride + 1)];
    const source = row * (stride + 1) + 1;
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? pixels[row * stride + index - channels] : 0;
      const above = row > 0 ? pixels[(row - 1) * stride + index] : 0;
      const upperLeft =
        row > 0 && index >= channels ? pixels[(row - 1) * stride + index - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = above;
      else if (filter === 3) predictor = (left + above) >> 1;
      else if (filter === 4) predictor = paeth(left, above, upperLeft);
      pixels[row * stride + index] = (inflated[source + index] + predictor) & 0xff;
    }
  }
  if (channels === 4) return { width, height, raw: pixels };
  const rgba = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    rgba[index * 4] = pixels[index * 3];
    rgba[index * 4 + 1] = pixels[index * 3 + 1];
    rgba[index * 4 + 2] = pixels[index * 3 + 2];
    rgba[index * 4 + 3] = 255;
  }
  return { width, height, raw: rgba };
}

function minimalSparseTextPdf() {
  const content = Buffer.from(
    [
      "BT /F1 12 Tf 40 500 Td (AAAA) Tj ET",
      "BT /F1 12 Tf 40 430 Td (BBBB) Tj ET",
      "BT /F1 12 Tf 40 360 Td (CCCC) Tj ET",
      "BT /F1 12 Tf 40 290 Td (DDDD) Tj ET",
    ].join("\n"),
    "latin1",
  );
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
      content,
      Buffer.from("\nendstream", "latin1"),
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
}

function minimalGarbageHeadingsPdf() {
  const content = Buffer.from(
    [
      "BT /F1 18 Tf 40 540 Td (1. Real Chapter Heading) Tj ET",
      "BT /F1 11 Tf 40 500 Td (This paragraph has enough body text to make the document look like a real page.) Tj ET",
      "BT /F1 18 Tf 40 460 Td (x = y + z) Tj ET",
      "BT /F1 18 Tf 40 430 Td (Wh W) Tj ET",
      "BT /F1 18 Tf 40 400 Td (979.1 join) Tj ET",
      "BT /F1 18 Tf 40 370 Td (HE MeiT.si) Tj ET",
      "BT /F1 18 Tf 40 340 Td (A Study) Tj ET",
      "BT /F1 11 Tf 40 300 Td (More normal body text continues after the equation fragments in this page.) Tj ET",
    ].join("\n"),
    "latin1",
  );
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
      content,
      Buffer.from("\nendstream", "latin1"),
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
}

function minimalFullPageImagePdf(
  bodyText = "Body text on top of a scanned background image page.",
  { width = 2, height = 2, pixels: customPixels = null } = {},
) {
  const pixels = customPixels || Buffer.from([
    10, 20, 30, 40, 50, 60,
    70, 80, 90, 100, 110, 120,
  ]);
  const textOps = bodyText
    .split("\n")
    .map((line, index) => {
      const escaped = line.replace(/([()\\])/g, "\\$1");
      return `BT /F1 11 Tf 30 ${520 - index * 14} Td (${escaped}) Tj ET`;
    })
    .join("\n");
  const content = Buffer.from(
    `q 400 0 0 600 0 0 cm /Im0 Do Q\n${textOps}\n`,
    "latin1",
  );
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 5 0 R >> /XObject << /Im0 6 0 R >> >> /Contents 4 0 R >>",
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, "latin1"),
      content,
      Buffer.from("\nendstream", "latin1"),
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n`,
        "latin1",
      ),
      pixels,
      Buffer.from("\nendstream", "latin1"),
    ]),
  ]);
}

function minimalTextPdf() {
  const content = [
    "BT /F1 24 Tf 40 540 Td (Book Title) Tj ET",
    "BT /F1 16 Tf 40 480 Td (Chapter One) Tj ET",
    "BT /F1 11 Tf 40 440 Td (First paragraph line one.) Tj ET",
    "BT /F1 11 Tf 40 424 Td (First paragraph line two.) Tj ET",
    "BT /F1 11 Tf 40 390 Td (Second paragraph.) Tj ET",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let text = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(text, "latin1"));
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(text, "latin1");
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    text += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, "latin1");
}

function minimalBlankPdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ];
  let text = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(text, "latin1"));
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(text, "latin1");
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    text += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text, "latin1");
}

function multiPageBlankPdf(pageCount) {
  const pageIds = Array.from({ length: pageCount }, (_value, index) => `${3 + index} 0 R`);
  return buildPdfFromObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageIds.join(" ")}] /Count ${pageCount} >>`,
    ...Array.from(
      { length: pageCount },
      () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
    ),
  ]);
}

async function startIsolatedSidecar({ name, mockEnginePort }) {
  const extraPort = await freePort();
  const extraToken = `${name}-token`;
  const extraLocalAppData = path.join(tempRoot, `${name}-local-app-data`);
  fs.mkdirSync(extraLocalAppData, { recursive: true });
  const extraChild = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_PORT: String(extraPort),
      EBOOKCRAFT_SIDECAR_TOKEN: extraToken,
      QBR_UVREADER_ROOT: repoRoot,
      QBR_ENGINE_URL: `http://127.0.0.1:${mockEnginePort}`,
      QBR_ENGINE_TOKEN: "engine-secret-token",
      QBR_ENGINE_PYTHON: "",
      EBOOKCRAFT_PYTHON: "",
      EBOOKCRAFT_MINERU_SOURCE: "local",
      LOCALAPPDATA: extraLocalAppData,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`extra sidecar timeout: ${output}`)), 20_000);
    extraChild.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (output.includes("listening on")) {
        clearTimeout(timer);
        resolve();
      }
    });
    extraChild.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`extra sidecar exited ${code}: ${output}`));
    });
  });
  const baseUrl = `http://127.0.0.1:${extraPort}`;
  return {
    request: async (method, pathname, body) => {
      const response = await fetch(baseUrl + pathname, {
        method,
        headers: {
          authorization: `Bearer ${extraToken}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, json: await response.json() };
    },
    waitTask: async (taskId, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const polled = await fetch(`${baseUrl}/v2/tasks/${taskId}`, {
          headers: { authorization: `Bearer ${extraToken}` },
        });
        const task = await polled.json();
        if (["done", "failed", "canceled"].includes(task.status)) return task;
        if (Date.now() > deadline) {
          throw new Error(`task ${taskId} timeout: ${JSON.stringify(task)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
    },
    close: async () => {
      try {
        extraChild.kill();
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}

function messageTextFromBody(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages
    .map((message) => {
      if (typeof message?.content === "string") return message.content;
      if (Array.isArray(message?.content)) {
        return message.content
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .join("\n");
      }
      return "";
    })
    .join("\n");
}

async function startMockAi(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      const entry = { url: req.url, method: req.method, headers: req.headers, body };
      requests.push(entry);
      let content;
      try {
        content = String(handler({ body, request: entry, index: requests.length - 1 }) ?? '{"issues":[]}');
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(error?.message || error) } }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        const base = {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          created: 1,
          model: body.model || "mock",
        };
        const size = Math.max(1, Math.ceil(content.length / 3));
        for (let index = 0; index < content.length; index += size) {
          res.write(
            `data: ${JSON.stringify({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: { content: content.slice(index, index + size) },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        }
        res.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 1,
          model: body.model || "mock",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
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
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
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

test("source map offsets use UTF-8 bytes for CJK drafts", () => {
  const markdown = "<!--page:1-->\n\n封面标题内容\n\n<!--page:2-->\n\n正文第一段落。\n";
  const map = buildSourceMap({
    markdown,
    content: [
      { type: "text", page_idx: 0, text: "封面标题内容" },
      { type: "text", page_idx: 1, text: "正文第一段落。" },
    ],
  });
  assert.equal(map.offsetEncoding, "utf8");
  const block = map.groups.flatMap((group) => group.blocks).find((item) => item.text === "正文第一段落。");
  assert.ok(block);
  const jsIndex = markdown.indexOf("正文第一段落。");
  assert.equal(block.mdStart, Buffer.byteLength(markdown.slice(0, jsIndex), "utf8"));
  assert.ok(block.mdStart > jsIndex, "UTF-8 byte offsets differ from JS UTF-16 indices for CJK");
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
  assert.ok(health.json.capabilities.includes("native-extract"));
  assert.ok(health.json.capabilities.includes("translation"));
  assert.ok(health.json.capabilities.includes("ai-review"));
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
      taskId: "tsk_bad_extract_mode",
      kind: "extract",
      outputDir: tempRoot,
      input: { source: path.join(tempRoot, "missing.pdf"), extractMode: "magic" },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /extractMode/);

  response = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_bad_ocr_cache_flag",
      kind: "extract",
      outputDir: tempRoot,
      input: {
        source: path.join(tempRoot, "missing.pdf"),
        extractMode: "mineru",
        useOcrCache: "yes",
      },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /useOcrCache/);

  response = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_bad_ocr_tier",
      kind: "extract",
      outputDir: tempRoot,
      input: {
        source: path.join(tempRoot, "missing.pdf"),
        extractMode: "mineru",
        ocrTier: "high",
      },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.json.error, /ocrTier/);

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
  const liveDir = path.join(outputDir, "live-preview", "tsk_build_1");
  const liveManifest = JSON.parse(fs.readFileSync(path.join(liveDir, "manifest.json"), "utf8"));
  assert.equal(liveManifest.live, true);
  assert.ok(liveManifest.chapters.length >= 1);
  const liveChapter = fs.readFileSync(
    path.join(liveDir, liveManifest.chapters[0].file),
    "utf8",
  );
  assert.match(liveChapter, /这是正文第一段/);

  const polled = await request("GET", "/v2/tasks/tsk_build_1");
  assert.equal(polled.status, 200);
  assert.equal(polled.json.status, "done");
  assert.equal(polled.json.result.epub, last.result.epub);

  const list = await request("GET", "/v2/tasks");
  assert.equal(list.status, 200);
  assert.ok(list.json.tasks.some((task) => task.id === "tsk_build_1"));
});

test("build task recovers the printed TOC from source-map content_list", async () => {
  const projectDir = path.join(tempRoot, "toc-project");
  fs.mkdirSync(projectDir, { recursive: true });
  const contentListPath = path.join(projectDir, "content_list.json");
  fs.writeFileSync(
    contentListPath,
    JSON.stringify([
      {
        type: "index",
        page_idx: 13,
        list_items: [
          "- 前言 1",
          "- 第一章 观察者 1",
          "- 第二章 土地 25",
          "- 第三章 寡如 47",
          "- 第四章 争斗",
          "- 第五章 私奔的女人 79",
          "- 结局审判 …107",
          "- 注释…… …115",
          "- 参考书目 …… 139",
        ],
      },
      { type: "index", page_idx: 43, list_items: ["- 每年农历的第二个月 20%"] },
    ]),
    "utf8",
  );
  const markdownPath = path.join(projectDir, "draft.md");
  fs.writeFileSync(
    markdownPath,
    [
      "# 美Ⅰ史景迁著",
      "",
      "# 王氏之死",
      "",
      "## 图书在版编目(CIP)数据",
      "",
      "版权页。",
      "",
      "# 观察者",
      "",
      "第一章",
      "",
      "第一章正文。",
      "",
      "土地",
      "",
      "第二章",
      "",
      "第二章正文。",
      "",
      "## 寡妇",
      "",
      "第三章",
      "",
      "第三章正文。",
      "",
      "# 争斗",
      "",
      "第四章",
      "",
      "第四章正文。",
      "",
      "# 私奔的女人",
      "",
      "第五章",
      "",
      "第五章正文。",
      "",
      "## 审判",
      "",
      "结局",
      "",
      "结局正文。",
      "",
      "## 注释",
      "",
      "注释正文。",
      "",
      "## 参考书目",
      "",
      "参考书目正文。",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(projectDir, "source-map.json"),
    JSON.stringify({
      schemaVersion: 1,
      mode: "page-markers",
      contentListPath,
      markdownPath,
      pages: 164,
    }),
    "utf8",
  );
  const outputDir = path.join(tempRoot, "out-toc");
  fs.mkdirSync(outputDir, { recursive: true });
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_build_toc",
      kind: "build",
      outputDir,
      title: "王氏之死",
      input: { markdownPath },
    },
  });
  assert.equal(created.status, 202, created.text);
  const done = await waitTask("/v2/tasks/tsk_build_toc");
  assert.equal(done.status, "done", `${done.error}\n${(done.logs || []).join("\n")}`);
  assert.match(done.result.buildDetail, /目录来自上游 9 条/);
  assert.ok(
    (done.logs || []).some((line) =>
      /\[build\] toc entries 9 from content_list\.json/.test(line),
    ),
    (done.logs || []).join("\n"),
  );
  const zip = await JSZip.loadAsync(fs.readFileSync(done.result.epub));
  const nav = await zip.file("OEBPS/nav.xhtml").async("string");
  const labels = [...nav.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(labels, [
    "前言",
    "第一章 观察者",
    "第二章 土地",
    "第三章 寡妇",
    "第四章 争斗",
    "第五章 私奔的女人",
    "结局审判",
    "注释",
    "参考书目",
  ]);
  assert.ok(!labels.some((label) => /美Ⅰ|图书在版编目|图版/.test(label)));
  const structure = done.result.toc?.entries || [];
  assert.deepEqual(structure.map((entry) => entry.title), labels);
  assert.ok(structure.every((entry) => Number.isInteger(entry.offset) && entry.offset >= 0));
  assert.ok(structure[1].offset > 0, "chapter offsets point into the draft in UTF-8 bytes");
});

test("build task uses LLM-first printed TOC extraction when AI is configured", async () => {
  const projectDir = path.join(tempRoot, "toc-ai-project");
  fs.mkdirSync(projectDir, { recursive: true });
  const contentListPath = path.join(projectDir, "content_list.json");
  fs.writeFileSync(
    contentListPath,
    JSON.stringify([
      {
        type: "text",
        page_idx: 13,
        text: "目录",
      },
      {
        type: "index",
        page_idx: 13,
        list_items: [
          "- 前言 1",
          "- 第一章 观察者 1",
          "- 第二章 土地 25",
          "- 第三章 寡如 47",
          "- 第四章 争斗",
          "- 第五章 私奔的女人 79",
          "- 结局审判 …107",
          "- 注释…… …115",
          "- 参考书目 …… 139",
        ],
      },
    ]),
    "utf8",
  );
  const markdownPath = path.join(projectDir, "draft.md");
  fs.writeFileSync(
    markdownPath,
    [
      "# 封面",
      "",
      "版权页。",
      "",
      "# 观察者",
      "",
      "第一章",
      "",
      "第一章正文。",
      "",
      "土地",
      "",
      "第二章",
      "",
      "第二章正文。",
      "",
      "## 寡妇",
      "",
      "第三章",
      "",
      "第三章正文。",
      "",
      "# 争斗",
      "",
      "第四章",
      "",
      "第四章正文。",
      "",
      "# 私奔的女人",
      "",
      "第五章",
      "",
      "第五章正文。",
      "",
      "## 审判",
      "",
      "结局",
      "",
      "结局正文。",
      "",
      "## 注释",
      "",
      "注释正文。",
      "",
      "## 参考书目",
      "",
      "参考书目正文。",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(projectDir, "source-map.json"),
    JSON.stringify({
      schemaVersion: 1,
      mode: "page-markers",
      contentListPath,
      markdownPath,
      pages: 164,
    }),
    "utf8",
  );
  const key = "toc-secret-key-xyz";
  const mock = await startMockAi(({ body }) => {
    const text = messageTextFromBody(body);
    if (text.includes("目录页文本如下")) {
      return JSON.stringify({
        entries: [
          { level: 1, title: "前言", page: 1 },
          { level: 1, title: "第一章 观察者", page: 1 },
          { level: 1, title: "第二章 土地", page: 25 },
          { level: 1, title: "第三章 寡妇", page: 47 },
          { level: 1, title: "第四章 争斗", page: null },
          { level: 1, title: "第五章 私奔的女人", page: 79 },
          { level: 1, title: "结局审判", page: 107 },
          { level: 1, title: "注释", page: 115 },
          { level: 1, title: "参考书目", page: 139 },
        ],
      });
    }
    if (text.includes("当前目录 items（JSON")) {
      return JSON.stringify({ patches: [], warnings: [] });
    }
    if (text.includes("待检查与修复文本块")) {
      return JSON.stringify({ operations: [], warnings: [] });
    }
    return JSON.stringify({ issues: [] });
  });
  try {
    const outputDir = path.join(tempRoot, "out-toc-ai");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_build_toc_ai",
        kind: "build",
        outputDir,
        title: "王氏之死",
        aiConfig: { id: "custom", base: mock.base, model: "mock-toc", key },
        input: { markdownPath },
      },
    });
    assert.equal(created.status, 202, created.text);
    const done = await waitTask("/v2/tasks/tsk_build_toc_ai");
    assert.equal(done.status, "done", `${done.error}\n${(done.logs || []).join("\n")}`);
    assert.equal(done.result.aiToc?.used, true);
    assert.equal(done.result.aiToc?.source, "llm");
    assert.ok(
      mock.requests.some((entry) => messageTextFromBody(entry.body).includes("目录页文本如下")),
      "expected a printed TOC extraction request",
    );
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${key}`);
    assert.ok(
      (done.logs || []).some((line) => /\[ai\] toc extraction used/.test(line)),
      (done.logs || []).join("\n"),
    );
    const zip = await JSZip.loadAsync(fs.readFileSync(done.result.epub));
    const nav = await zip.file("OEBPS/nav.xhtml").async("string");
    const labels = [...nav.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map(
      (match) => match[1],
    );
    assert.deepEqual(labels, [
      "前言",
      "第一章 观察者",
      "第二章 土地",
      "第三章 寡妇",
      "第四章 争斗",
      "第五章 私奔的女人",
      "结局审判",
      "注释",
      "参考书目",
    ]);
    assert.deepEqual(
      (done.result.toc?.entries || []).map((entry) => entry.title),
      labels,
    );
    assert.ok(!JSON.stringify(done).includes(key));
  } finally {
    await mock.close();
  }
});

test("book settings validate and reach EPUB cover, styles, TOC and metadata", async () => {
  const markdownPath = path.join(tempRoot, "book-settings.md");
  fs.writeFileSync(
    markdownPath,
    "# 第一章 起风\n\n第一段。\n\n## 第一节 清晨\n\n第二段。\n\n### 细节描写\n\n第三段。\n",
    "utf8",
  );
  const outputDir = path.join(tempRoot, "out-book-settings");
  fs.mkdirSync(outputDir, { recursive: true });
  const base = {
    kind: "build",
    outputDir,
    title: "排版测试",
    author: "测试作者",
    language: "zh-Hans",
    input: { markdownPath },
  };
  const invalidBooks = [
    ["not-an-object", /book must be an object/],
    [{ cover: { mode: "magic" } }, /book\.cover\.mode/],
    [{ cover: { palette: "magic" } }, /book\.cover\.palette/],
    [{ cover: { fit: "magic" } }, /book\.cover\.fit/],
    [{ cover: { mode: "image" } }, /imagePath is required/],
    [{ cover: { mode: "image", imagePath: "relative.png" } }, /imagePath must be absolute/],
    [{ cover: { subtitle: "x".repeat(121) } }, /subtitle/],
    [{ styles: { indent: 5 } }, /styles\.indent/],
    [{ styles: { spacing: -1 } }, /styles\.spacing/],
    [{ styles: { indent: "2" } }, /styles\.indent/],
    [{ styles: { headingAlign: "right" } }, /headingAlign/],
    [{ tocDepth: 4 }, /tocDepth/],
    [{ tocDepth: "2" }, /tocDepth/],
    [{ tocTitle: "目".repeat(81) }, /tocTitle/],
    [{ identifier: "id\nnext" }, /identifier/],
    [{ dropPrintedToc: "yes" }, /dropPrintedToc/],
  ];
  let invalidIndex = 0;
  for (const [book, expected] of invalidBooks) {
    invalidIndex += 1;
    const response = await request("POST", "/v2/tasks", {
      body: { ...base, taskId: `tsk_book_invalid_${invalidIndex}`, book },
    });
    assert.equal(response.status, 400, JSON.stringify(book));
    assert.match(response.json.error || "", expected, JSON.stringify(book));
  }
  const invalidExtract = await request("POST", "/v2/tasks", {
    body: {
      ...base,
      taskId: "tsk_book_invalid_extract",
      kind: "extract",
      input: { source: path.join(tempRoot, "missing.pdf") },
      book: { cover: { mode: "magic" } },
    },
  });
  assert.equal(invalidExtract.status, 400);
  assert.match(invalidExtract.json.error || "", /book\.cover\.mode/);

  const created = await request("POST", "/v2/tasks", {
    body: {
      ...base,
      taskId: "tsk_book_settings",
      book: {
        cover: {
          mode: "template",
          palette: "celadon",
          fit: "cover",
          subtitle: "副标题",
        },
        styles: { indent: 0, spacing: 1, headingAlign: "center" },
        identifier: "urn:isbn:978-7-000-00000-0",
        tocTitle: "阅读目录",
        tocDepth: 2,
        dropPrintedToc: false,
      },
    },
  });
  assert.equal(created.status, 202, created.text);
  const done = await waitTask("/v2/tasks/tsk_book_settings");
  assert.equal(done.status, "done", done.error);
  assert.ok(fs.existsSync(done.result.epub));

  const modulePath = path.join(repoRoot, "node_modules", "jszip", "lib", "index.js");
  const JSZip = (await import(pathToFileURL(modulePath).href)).default;
  const zip = await JSZip.loadAsync(fs.readFileSync(done.result.epub));
  const opf = await zip.file("OEBPS/content.opf").async("string");
  assert.match(opf, /<dc:identifier id="bookid">urn:isbn:978-7-000-00000-0<\/dc:identifier>/);
  assert.match(opf, /<meta name="cover" content="cover-image"\/>/);
  assert.match(opf, /<item id="cover-image" href="images\/cover\.svg" media-type="image\/svg\+xml"\/>/);
  const cover = await zip.file("OEBPS/images/cover.svg").async("string");
  assert.match(cover, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(cover, /fill="#eef3ee"/, "celadon palette background");
  assert.match(cover, />排版测试<\/text>/, "title wrapped in SVG text");
  assert.match(cover, />副标题<\/text>/);
  const coverXhtml = await zip.file("OEBPS/cover.xhtml").async("string");
  assert.match(coverXhtml, /images\/cover\.svg/);
  assert.match(coverXhtml, /object-fit:cover/);
  const css = await zip.file("OEBPS/styles.css").async("string");
  assert.match(css, /p \{ margin: 0 0 1em; text-indent: 0em; \}/);
  assert.match(css, /h1, h2, h3, h4 \{[^}]*text-align: center;/);
  const nav = await zip.file("OEBPS/nav.xhtml").async("string");
  assert.match(nav, /<title>阅读目录<\/title>/);
  assert.match(nav, /<h1>阅读目录<\/h1>/);
  assert.match(nav, /第一章 起风/);
  assert.match(nav, /第一节 清晨/);
  assert.doesNotMatch(nav, /细节描写/);
  const ncx = await zip.file("OEBPS/toc.ncx").async("string");
  assert.match(ncx, /<docTitle><text>排版测试<\/text><\/docTitle>/);
  assert.doesNotMatch(ncx, /细节描写/);

  // extract-triggered builds share the same book settings.
  const extractOut = path.join(tempRoot, "out-book-extract");
  fs.mkdirSync(extractOut, { recursive: true });
  const extractCreated = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_book_extract",
      kind: "extract",
      outputDir: extractOut,
      title: "提取排版",
      author: "测试作者",
      language: "zh-Hans",
      input: {
        source: path.join(repoRoot, "apps", "desktop", "test-fixtures", "cjk.pdf"),
        extractMode: "native",
      },
      book: {
        cover: { mode: "template", palette: "paper" },
        identifier: "urn:test:extract-book",
      },
    },
  });
  assert.equal(extractCreated.status, 202, extractCreated.text);
  const extractDone = await waitTask("/v2/tasks/tsk_book_extract");
  assert.equal(extractDone.status, "done", extractDone.error);
  const extractZip = await JSZip.loadAsync(fs.readFileSync(extractDone.result.epub));
  const extractOpf = await extractZip.file("OEBPS/content.opf").async("string");
  assert.match(extractOpf, /<dc:identifier id="bookid">urn:test:extract-book<\/dc:identifier>/);
  assert.match(extractOpf, /href="images\/cover\.svg"/);
  const paperCover = await extractZip.file("OEBPS/images/cover.svg").async("string");
  assert.match(paperCover, /fill="#f7f6f3"/, "paper palette background");
});

test("native book extraction converts EPUB, DOCX and image fixtures to Markdown + assets", async () => {
  const work = path.join(tempRoot, "native-book-extract");
  fs.mkdirSync(work, { recursive: true });

  const epubPath = path.join(work, "fixture.epub");
  fs.writeFileSync(epubPath, await buildEpubFixture(JSZip));
  const epub = await extractNativeBook({ source: epubPath, kind: "epub", JSZip });
  assert.match(epub.markdown, /^# 第一章 起风/m);
  assert.match(epub.markdown, /\*\*粗体\*\* 和 \*斜体\*/);
  assert.match(epub.markdown, /\[链接\]\(https:\/\/example\.com\)/);
  assert.match(epub.markdown, /- 项目一\n- 项目二/);
  assert.match(epub.markdown, /\| 列一 \| 列二 \|\n\| --- \| --- \|\n\| 甲 \| 乙 \|/);
  assert.match(epub.markdown, /!\[示意图\]\(images\/epub-001\.png\)/);
  assert.match(epub.markdown, /^# 第二章 归途/m);
  assert.match(epub.markdown, /^> 引用一句。$/m);
  assert.match(epub.markdown, /```\nconst x = 1;\n```/);
  assert.ok(!epub.markdown.includes("cover.png"), "cover page/image is skipped");
  assert.equal(epub.images.length, 1);
  assert.equal(epub.images[0].relativePath, "images/epub-001.png");
  assert.deepEqual(epub.images[0].data, TEST_PNG);
  assert.equal(epub.metadata.title, "测试 EPUB");
  assert.equal(epub.metadata.author, "原作者");
  assert.equal(epub.stats.chapters, 2);

  const docxPath = path.join(work, "fixture.docx");
  fs.writeFileSync(docxPath, await buildDocxFixture(JSZip));
  const docx = await extractNativeBook({ source: docxPath, kind: "docx", JSZip });
  assert.match(docx.markdown, /^# 第一章 潮汐/m);
  assert.match(docx.markdown, /\*\*粗体\*\* 和 \*斜体\*/);
  assert.match(docx.markdown, /^1\. 第一项\n2\. 第二项\n  - 子项目$/m);
  assert.match(
    docx.markdown,
    /\| 列一 \| 列二 \|\n\| --- \| --- \|\n\| 甲 \| 乙 \|/,
  );
  assert.match(docx.markdown, /^## 第一节 清晨/m);
  assert.match(docx.markdown, /!\[示意图\]\(images\/docx-001\.png\)/);
  assert.equal(docx.images.length, 1);
  assert.deepEqual(docx.images[0].relativePath, "images/docx-001.png");
  assert.deepEqual(docx.images[0].data, TEST_PNG);
  assert.equal(docx.metadata.title, "测试 DOCX");
  assert.equal(docx.metadata.author, "文档作者");
  assert.equal(docx.stats.images, 1);

  const imagePath = path.join(work, "page.png");
  fs.writeFileSync(imagePath, TEST_PNG);
  const image = await extractNativeBook({ source: imagePath, kind: "image", title: "图片页", JSZip });
  assert.match(image.markdown, /^# 图片页\n\n!\[图片页\]\(images\/image-001\.png\)/);
  assert.equal(image.images[0].relativePath, "images/image-001.png");
  assert.deepEqual(image.images[0].data, TEST_PNG);
  fs.writeFileSync(path.join(work, "page.bmp"), Buffer.from("BM"));
  await assert.rejects(
    () => extractNativeBook({ source: path.join(work, "page.bmp"), kind: "image", JSZip }),
    /暂不支持直接导入/,
  );
});

test("extract tasks accept EPUB, DOCX and image sources and build EPUB output", async () => {
  const work = path.join(tempRoot, "extract-books");
  fs.mkdirSync(work, { recursive: true });
  const epubPath = path.join(work, "source.epub");
  const docxPath = path.join(work, "source.docx");
  const pngPath = path.join(work, "page.png");
  fs.writeFileSync(epubPath, await buildEpubFixture(JSZip));
  fs.writeFileSync(docxPath, await buildDocxFixture(JSZip));
  fs.writeFileSync(pngPath, TEST_PNG);
  const cases = [
    {
      id: "tsk_extract_epub",
      source: epubPath,
      title: "EPUB 导入",
      extractor: "epub",
      snippets: ["# 第一章 起风", "**粗体**", "看图：", "![示意图](images/epub-001.png)"],
      chapter: /第一章 起风/,
      image: "image-1.png",
    },
    {
      id: "tsk_extract_docx",
      source: docxPath,
      title: "DOCX 导入",
      extractor: "docx",
      snippets: ["# 第一章 潮汐", "**粗体**", "1. 第一项", "![示意图](images/docx-001.png)"],
      chapter: /第一章 潮汐/,
      image: "image-1.png",
    },
    {
      id: "tsk_extract_image",
      source: pngPath,
      title: "图片导入",
      extractor: "image",
      snippets: ["# 图片导入", "![图片导入](images/image-001.png)"],
      chapter: /图片导入/,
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
        book: { cover: { mode: "template", palette: "paper" } },
      },
    });
    assert.equal(created.status, 202, created.text);
    const done = await waitTask(`/v2/tasks/${item.id}`);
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
    assert.equal(done.result.sourceMapPath, undefined);
    assert.ok(done.result.epub && fs.existsSync(done.result.epub));
    const zip = await JSZip.loadAsync(fs.readFileSync(done.result.epub));
    const names = Object.keys(zip.files);
    assert.ok(
      names.some((name) => /\/images\/cover\.svg$/.test(name)),
      "template cover applied to extract-triggered build",
    );
    const imageName = names.find((name) => name.endsWith(`/images/${item.image}`));
    assert.ok(imageName, `${item.extractor} image embedded: ${names.join(", ")}`);
    const bytes = await zip.file(imageName).async("nodebuffer");
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const chapterName = names.find((name) => /chapter-001\.xhtml$/.test(name));
    const chapter = await zip.file(chapterName).async("string");
    assert.match(chapter, item.chapter);
  }

  const bmpPath = path.join(work, "scan.bmp");
  fs.writeFileSync(bmpPath, Buffer.from("BM"));
  const badImage = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_extract_bad_image",
      kind: "extract",
      outputDir: work,
      input: { source: bmpPath },
    },
  });
  assert.equal(badImage.status, 400);
  assert.match(badImage.json.error || "", /PNG, JPG, GIF, WebP or SVG/);
});

test("tool tasks run offline workshop tools: image CBZ, native extract-source and question bank", async () => {
  const work = path.join(tempRoot, "tools-offline");
  const sourceDir = path.join(work, "source");
  fs.mkdirSync(sourceDir, { recursive: true });

  const unknown = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_tool_unknown",
      kind: "tool",
      tool: "no-such-tool",
      input: {},
    },
  });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error || "", /unknown tool/);

  const imageA = path.join(work, "comic-a", "01.png");
  const imageB = path.join(work, "comic-a", "02.png");
  fs.mkdirSync(path.dirname(imageA), { recursive: true });
  fs.writeFileSync(imageA, TEST_PNG);
  fs.writeFileSync(imageB, TEST_PNG);
  const cbz = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_tool_cbz",
      kind: "tool",
      title: "图片打包",
      tool: "images-cbz",
      input: { images: [imageA, imageB], format: "cbz" },
    },
  });
  assert.equal(cbz.status, 202, cbz.text);
  const cbzDone = await waitTask("/v2/tasks/tsk_tool_cbz");
  assert.equal(cbzDone.status, "done", cbzDone.error);
  assert.ok(cbzDone.result.output.endsWith(".cbz"));
  assert.ok(fs.existsSync(cbzDone.result.output));
  const cbzZip = await JSZip.loadAsync(fs.readFileSync(cbzDone.result.output));
  assert.deepEqual(
    Object.keys(cbzZip.files).filter((name) => !cbzZip.files[name].dir).sort(),
    ["01.png", "02.png"],
  );

  const docxPath = path.join(sourceDir, "article.docx");
  fs.writeFileSync(docxPath, await buildDocxFixture(JSZip));
  const extractTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_tool_extract",
      kind: "tool",
      title: "内容提取",
      tool: "extract-source",
      input: { source: docxPath },
    },
  });
  assert.equal(extractTask.status, 202, extractTask.text);
  const extractDone = await waitTask("/v2/tasks/tsk_tool_extract");
  assert.equal(extractDone.status, "done", extractDone.error);
  const outputs = extractDone.result.outputs;
  assert.ok(fs.existsSync(outputs.md));
  assert.ok(fs.existsSync(outputs.html));
  assert.ok(fs.existsSync(outputs.json));
  assert.ok(fs.existsSync(outputs.audit));
  const extractedMarkdown = fs.readFileSync(outputs.md, "utf8");
  assert.match(extractedMarkdown, /^# 第一章 潮汐/m);
  assert.match(extractedMarkdown, /article\.assets\/images\/docx-001\.png/);
  assert.ok(fs.existsSync(path.join(sourceDir, "article.assets", "images", "docx-001.png")));
  const extractedHtml = fs.readFileSync(outputs.html, "utf8");
  assert.match(extractedHtml, /<h1[^>]*>第一章 潮汐<\/h1>/);
  const audit = JSON.parse(fs.readFileSync(outputs.audit, "utf8"));
  assert.equal(audit.images, 1);
  const structured = JSON.parse(fs.readFileSync(outputs.json, "utf8"));
  assert.equal(structured.schema, "ebookcraft.extract/v1");
  assert.ok(structured.chapters.some((chapter) => chapter.title === "第一章 潮汐"));

  const paperPath = path.join(sourceDir, "exam.md");
  fs.writeFileSync(
    paperPath,
    [
      "# 选择题",
      "",
      "1. 下列哪个是质数？",
      "A. 4",
      "B. 5",
      "C. 6",
      "D. 8",
      "答案：B",
      "",
    ].join("\n"),
    "utf8",
  );
  const bankTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_tool_questions",
      kind: "tool",
      title: "题库提取",
      tool: "questions-extract",
      input: { source: paperPath },
    },
  });
  assert.equal(bankTask.status, 202, bankTask.text);
  const bankDone = await waitTask("/v2/tasks/tsk_tool_questions");
  assert.equal(bankDone.status, "done", bankDone.error);
  assert.ok(fs.existsSync(bankDone.result.result.bank));
  assert.ok(fs.existsSync(bankDone.result.result.markdown));
  assert.ok(fs.existsSync(bankDone.result.result.audit));
  const bank = JSON.parse(fs.readFileSync(bankDone.result.result.bank, "utf8"));
  assert.equal(bank.stats.questions, 1);
  assert.equal(bank.questions[0].answer, "B");
  assert.match(bankDone.result.detail, /1 题/);
});

test("native extract reads a digital PDF without engine/python and builds EPUB + source map", async () => {
  const source = path.join(tempRoot, "cjk-native.pdf");
  fs.copyFileSync(
    path.join(repoRoot, "apps", "desktop", "test-fixtures", "cjk.pdf"),
    source,
  );
  const outputDir = path.join(tempRoot, "out-native");
  fs.mkdirSync(outputDir, { recursive: true });
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_cjk",
      kind: "extract",
      outputDir,
      title: "原生提取测试",
      language: "zh-Hans",
      input: { source, extractMode: "native" },
    },
  });
  assert.equal(created.status, 202);

  const done = await waitTask("/v2/tasks/tsk_native_cjk");
  assert.equal(done.status, "done", done.error);
  assert.equal(done.result.extractor, "native");
  assert.ok(done.result.markdownPath && fs.existsSync(done.result.markdownPath));
  assert.ok(done.result.sourceMapPath && fs.existsSync(done.result.sourceMapPath));
  assert.ok(done.result.epub && fs.existsSync(done.result.epub));
  assert.ok(done.result.previewIndex && fs.existsSync(done.result.previewIndex));

  const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
  assert.match(markdown, /<!--page:1-->/);
  assert.match(markdown, /第1页的正文内容/);
  assert.match(markdown, /<!--page:4-->/);
  assert.doesNotMatch(markdown, /2026\/9\/24/);
  assert.doesNotMatch(markdown, /file:\/\//);
  assert.doesNotMatch(markdown, /1\/4/);

  const map = JSON.parse(fs.readFileSync(done.result.sourceMapPath, "utf8"));
  assert.equal(map.mode, "page-markers");
  assert.ok(map.groups.length >= 4);
  assert.ok(map.stats.mapped >= 8);
  assert.ok(map.stats.coverage > 0.8);
  for (const group of map.groups) {
    for (const block of group.blocks) {
      assert.equal(block.bbox.length, 4);
      for (const value of block.bbox) {
        assert.ok(value >= 0 && value <= 1000);
      }
    }
  }
});

test("native extract honors page ranges and auto mode falls back for image-only PDFs", async () => {
  const source = path.join(tempRoot, "cjk-range.pdf");
  fs.copyFileSync(
    path.join(repoRoot, "apps", "desktop", "test-fixtures", "cjk.pdf"),
    source,
  );
  const rangeOut = path.join(tempRoot, "out-native-range");
  fs.mkdirSync(rangeOut, { recursive: true });
  const rangeTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_range",
      kind: "extract",
      outputDir: rangeOut,
      title: "页码范围测试",
      input: { source, pages: "2-3", extractMode: "auto" },
    },
  });
  assert.equal(rangeTask.status, 202);
  const ranged = await waitTask("/v2/tasks/tsk_native_range");
  assert.equal(ranged.status, "done", ranged.error);
  assert.equal(ranged.result.extractor, "native");
  const rangeMarkdown = fs.readFileSync(ranged.result.markdownPath, "utf8");
  assert.match(rangeMarkdown, /<!--page:2-->/);
  assert.match(rangeMarkdown, /<!--page:3-->/);
  assert.doesNotMatch(rangeMarkdown, /<!--page:1-->/);
  assert.doesNotMatch(rangeMarkdown, /<!--page:4-->/);

  const blank = path.join(tempRoot, "blank-image-only.pdf");
  fs.writeFileSync(blank, minimalBlankPdf());
  const blankOut = path.join(tempRoot, "out-native-blank");
  fs.mkdirSync(blankOut, { recursive: true });
  const nativeOnly = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_blank",
      kind: "extract",
      outputDir: blankOut,
      title: "无文本层",
      input: { source: blank, extractMode: "native" },
    },
  });
  assert.equal(nativeOnly.status, 202);
  const nativeBlank = await waitTask("/v2/tasks/tsk_native_blank");
  assert.equal(nativeBlank.status, "failed");
  assert.match(nativeBlank.error, /文本层/);

  const autoTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_auto_blank",
      kind: "extract",
      outputDir: path.join(tempRoot, "out-auto-blank"),
      title: "自动回退",
      input: {
        source: blank,
        extractMode: "auto",
        password: "blank-secret-password",
      },
    },
  });
  assert.equal(autoTask.status, 202);
  const autoBlank = await waitTask("/v2/tasks/tsk_auto_blank");
  assert.equal(autoBlank.status, "failed");
  assert.match(autoBlank.error, /文本层|MinerU/);
  assert.ok(!JSON.stringify(autoBlank).includes("blank-secret-password"));
});

test("native extract detects heading sizes and merges paragraph lines", async () => {
  const source = path.join(tempRoot, "headings.pdf");
  fs.writeFileSync(source, minimalTextPdf());
  const outputDir = path.join(tempRoot, "out-native-headings");
  fs.mkdirSync(outputDir, { recursive: true });
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_headings",
      kind: "extract",
      outputDir,
      title: "标题测试",
      input: { source, extractMode: "native" },
    },
  });
  assert.equal(created.status, 202);
  const done = await waitTask("/v2/tasks/tsk_native_headings");
  assert.equal(done.status, "done", done.error);
  const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
  assert.match(markdown, /^# Book Title$/m);
  assert.match(markdown, /^## Chapter One$/m);
  assert.match(markdown, /First paragraph line one\. First paragraph line two\./);
  assert.match(markdown, /Second paragraph\./);
  assert.equal(done.result.nativeStats.headings, 2);
});

test("native extract exports embedded images and reorders two-column pages", async () => {
  const imagePdf = path.join(tempRoot, "native-image.pdf");
  fs.writeFileSync(imagePdf, minimalImagePdf());
  const imageOut = path.join(tempRoot, "out-native-image");
  fs.mkdirSync(imageOut, { recursive: true });
  const imageTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_image",
      kind: "extract",
      outputDir: imageOut,
      title: "图片测试",
      input: { source: imagePdf, extractMode: "native" },
    },
  });
  assert.equal(imageTask.status, 202);
  const imageDone = await waitTask("/v2/tasks/tsk_native_image");
  assert.equal(imageDone.status, "done", imageDone.error);
  assert.match(
    fs.readFileSync(imageDone.result.markdownPath, "utf8"),
    /!\[图片\]\(images\/page-1-img-1\.png\)/,
  );
  const imagePath = path.join(path.dirname(imageDone.result.markdownPath), "images", "page-1-img-1.png");
  assert.ok(fs.existsSync(imagePath));
  const png = fs.readFileSync(imagePath);
  const decoded = decodePng(png);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  assert.deepEqual(
    [...decoded.raw],
    [
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 255, 255, 0, 255,
    ],
  );
  assert.ok(imageDone.result.images >= 1, "EPUB preview should include the exported image");
  assert.equal(imageDone.result.brokenImages, 0);
  const imageMap = JSON.parse(fs.readFileSync(imageDone.result.sourceMapPath, "utf8"));
  assert.equal(imageMap.stats.images, 1);
  const mappedImage = imageMap.groups
    .flatMap((group) => group.blocks)
    .find((block) => block.kind === "image");
  assert.ok(mappedImage);
  assert.deepEqual(mappedImage.bbox, [125, 167, 375, 333]);

  const columnsPdf = path.join(tempRoot, "native-columns.pdf");
  fs.writeFileSync(columnsPdf, minimalTwoColumnPdf());
  const columnsOut = path.join(tempRoot, "out-native-columns");
  fs.mkdirSync(columnsOut, { recursive: true });
  const columnsTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_columns",
      kind: "extract",
      outputDir: columnsOut,
      title: "分栏测试",
      input: { source: columnsPdf, extractMode: "native" },
    },
  });
  assert.equal(columnsTask.status, 202);
  const columnsDone = await waitTask("/v2/tasks/tsk_native_columns");
  assert.equal(columnsDone.status, "done", columnsDone.error);
  const columnsMarkdown = fs.readFileSync(columnsDone.result.markdownPath, "utf8");
  assert.ok(
    columnsMarkdown.indexOf("# Two Column Title") <
      columnsMarkdown.indexOf("Left column line one."),
    `expected spanning title before columns:\n${columnsMarkdown}`,
  );
  assert.ok(
    columnsMarkdown.indexOf("Left column line four.") <
      columnsMarkdown.indexOf("Right column line one."),
    `expected left column before right column:\n${columnsMarkdown}`,
  );
});

test("native extract handles encrypted PDFs and never leaks passwords", async () => {
  const encrypted = path.join(here, "test-fixtures", "encrypted.pdf");
  assert.ok(fs.existsSync(encrypted), `missing fixture: ${encrypted}`);
  const password = "open-sesame";

  async function extractEncrypted(taskId, input) {
    const outputDir = path.join(tempRoot, `out-${taskId}`);
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId,
        kind: "extract",
        outputDir,
        title: "加密测试",
        input: { source: encrypted, extractMode: "native", ...input },
      },
    });
    assert.equal(created.status, 202);
    return waitTask(`/v2/tasks/${taskId}`);
  }

  const noPassword = await extractEncrypted("tsk_native_no_pass", {});
  assert.equal(noPassword.status, "failed");
  assert.match(noPassword.error, /密码/);

  const wrong = await extractEncrypted("tsk_native_wrong_pass", {
    password: "wrong-password-123",
  });
  assert.equal(wrong.status, "failed");
  assert.match(wrong.error, /密码/);
  assert.ok(!JSON.stringify(wrong).includes("wrong-password-123"));

  const correct = await extractEncrypted("tsk_native_good_pass", { password });
  assert.equal(correct.status, "done", correct.error);
  const markdown = fs.readFileSync(correct.result.markdownPath, "utf8");
  assert.match(markdown, /Encrypted page text/);
  assert.match(markdown, /Second line for native extract/);
  assert.ok(!JSON.stringify(correct).includes(password));

  const autoWrong = await extractEncrypted("tsk_auto_wrong_pass", {
    password: "wrong-auto-password",
    extractMode: "auto",
  });
  assert.equal(autoWrong.status, "failed");
  assert.match(autoWrong.error, /密码/);
  assert.ok(!JSON.stringify(autoWrong).includes("wrong-auto-password"));
});

test("native auto falls back when a broken text layer is sparse", async () => {
  const source = path.join(tempRoot, "sparse-text-layer.pdf");
  fs.writeFileSync(source, minimalSparseTextPdf());
  const outputDir = path.join(tempRoot, "out-sparse-native");
  fs.mkdirSync(outputDir, { recursive: true });
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_sparse_text_layer",
      kind: "extract",
      outputDir,
      title: "稀疏文本层",
      input: { source, extractMode: "auto", password: "sparse-secret" },
    },
  });
  assert.equal(created.status, 202);
  const failed = await waitTask("/v2/tasks/tsk_sparse_text_layer");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /文本层|MinerU/);
  assert.ok(!JSON.stringify(failed).includes("sparse-secret"));
});

test("native extract handles rotated pages with valid source-map boxes", async () => {
  const source = path.join(tempRoot, "rotated.pdf");
  fs.writeFileSync(source, minimalRotatedPdf());
  const outputDir = path.join(tempRoot, "out-native-rotated");
  fs.mkdirSync(outputDir, { recursive: true });
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_rotated",
      kind: "extract",
      outputDir,
      title: "旋转页测试",
      input: { source, extractMode: "native" },
    },
  });
  assert.equal(created.status, 202);
  const done = await waitTask("/v2/tasks/tsk_native_rotated");
  assert.equal(done.status, "done", done.error);
  const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
  assert.match(markdown, /Rotated page text/);
  const map = JSON.parse(fs.readFileSync(done.result.sourceMapPath, "utf8"));
  const blocks = map.groups.flatMap((group) => group.blocks);
  assert.ok(blocks.length >= 1);
  for (const block of blocks) {
    assert.equal(block.bbox.length, 4);
    for (const value of block.bbox) {
      assert.ok(value >= 0 && value <= 1000);
    }
  }
});

test("mineru extract mode remains routed to the engine without leaking passwords", async () => {
  const fakePdf = path.join(tempRoot, "mineru-fake.pdf");
  fs.writeFileSync(fakePdf, "%PDF-1.4\n", "utf8");
  const outputDir = path.join(tempRoot, "out-mineru-fake");
  fs.mkdirSync(outputDir, { recursive: true });
  const secret = "mineru-secret-password";
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_mineru_only",
      kind: "extract",
      outputDir,
      title: "MinerU 路由测试",
      input: { source: fakePdf, extractMode: "mineru", password: secret },
    },
  });
  assert.equal(created.status, 202);
  const failed = await waitTask("/v2/tasks/tsk_mineru_only");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /fetch|engine|失败/i);
  assert.ok(!JSON.stringify(failed).includes(secret));
});

test("explicit OCR tier routes auto extraction through MinerU and normalizes references", async () => {
  const engineJobs = [];
  const mockEngine = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const send = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw || "{}");
        engineJobs.push(body);
        const outDir = body.args.outDir;
        fs.mkdirSync(path.join(outDir, "mineru"), { recursive: true });
        const markdown = [
          "<!--page:1-->",
          "",
          "# Paper Title",
          "",
          "Body cites [1] and [2].",
          "",
          "## REFERENCES",
          "",
          "[1] łFirst paper,ž in Venue, 2020, pp. 1ś2.",
          "",
          "[2] łSecond paper,ž in Venue, 2021, pp. 3ś4.",
        ].join("\n");
        fs.writeFileSync(path.join(outDir, "paper.md"), markdown, "utf8");
        fs.writeFileSync(
          path.join(outDir, "mineru", "content_list.json"),
          JSON.stringify([
            { type: "text", text: "Paper Title", page_idx: 0, bbox: [0, 0, 100, 40] },
            { type: "text", text: "Body cites [1] and [2].", page_idx: 0, bbox: [0, 60, 100, 100] },
            { type: "text", text: "REFERENCES", page_idx: 0, bbox: [0, 120, 100, 160] },
          ]),
          "utf8",
        );
        send({ jobId: "job-ocr-tier" });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/jobs/job-ocr-tier") {
        send({ status: "done", label: "done" });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const sidecar = await startIsolatedSidecar({ name: "ocr-tier-route", mockEnginePort: mockEngine.address().port });
  try {
    const pdfPath = path.join(tempRoot, "ocr-tier-digital.pdf");
    fs.writeFileSync(pdfPath, minimalTextPdf());
    const outputDir = path.join(tempRoot, "out-ocr-tier-digital");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await sidecar.request("POST", "/v2/tasks", {
      taskId: "tsk_ocr_tier_route",
      kind: "extract",
      outputDir,
      title: "OCR 档位路由",
      input: { source: pdfPath, extractMode: "auto", ocrTier: "standard", model: "vlm" },
    });
    assert.equal(created.status, 202);
    const task = await sidecar.waitTask("tsk_ocr_tier_route", 30_000);
    assert.equal(task.status, "done", task.error);
    assert.equal(task.result.extractor, "mineru");
    assert.equal(engineJobs.length, 1);
    assert.equal(engineJobs[0].args.mineruTier, "standard");
    assert.equal(engineJobs[0].args.model, "vlm");
    const markdown = fs.readFileSync(task.result.markdownPath, "utf8");
    assert.match(markdown, /\[1\] “First paper,” in Venue, 2020, pp\. 1–2\./);
    assert.match(markdown, /\n\n\[2\] “Second paper,” in Venue, 2021, pp\. 3–4\./);
    assert.ok(task.logs.some((line) => /OCR 档位 standard/.test(line)));
  } finally {
    await sidecar.close();
    await new Promise((resolve) => mockEngine.close(resolve));
  }
});

test("native extract escapes markdown block syntax in plain PDF text", async () => {
  const content = [
    "BT /F1 24 Tf 40 550 Td (Book Title) Tj ET",
    "BT /F1 11 Tf 40 480 Td (This is a normal paragraph line with enough words.) Tj ET",
    "BT /F1 11 Tf 40 430 Td (# comment starts here) Tj ET",
    "BT /F1 11 Tf 40 380 Td (- bullet looking prose) Tj ET",
    "BT /F1 11 Tf 40 330 Td (1. ordered looking prose) Tj ET",
    "BT /F1 11 Tf 40 280 Td (> quote looking prose) Tj ET",
    "BT /F1 11 Tf 40 230 Td (Another normal paragraph line with enough words.) Tj ET",
  ].join("\n");
  const pdfPath = path.join(tempRoot, "markdown-plain-syntax.pdf");
  fs.writeFileSync(
    pdfPath,
    buildPdfFromObjects([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]),
  );
  const outputDir = path.join(tempRoot, "out-markdown-plain-syntax");
  fs.mkdirSync(outputDir, { recursive: true });
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_plain_markdown_syntax",
      kind: "extract",
      outputDir,
      title: "纯文本语法转义",
      input: { source: pdfPath, extractMode: "native" },
    },
  });
  assert.equal(created.status, 202);
  const done = await waitTask("/v2/tasks/tsk_plain_markdown_syntax");
  assert.equal(done.status, "done", done.error);
  const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
  assert.match(markdown, /^\\# comment starts here$/m);
  assert.match(markdown, /^\\- bullet looking prose$/m);
  assert.match(markdown, /^1\\. ordered looking prose$/m);
  assert.match(markdown, /^\\> quote looking prose$/m);
});

test("native extract helpers validate page specs and report missing pdfjs as fallbackable", async () => {
  assert.deepEqual(parsePageSpec("", 4), [1, 2, 3, 4]);
  assert.deepEqual(parsePageSpec("3,1-2,9", 4), [1, 2, 3]);
  assert.deepEqual(parsePageSpec("4-2", 4), [2, 3, 4]);
  assert.deepEqual(parsePageSpec("x", 3), [1, 2, 3]);
  await assert.rejects(
    () =>
      extractNativePdf({
        pdfPath: path.join(tempRoot, "any.pdf"),
        uvRoot: path.join(tempRoot, "missing-root"),
      }),
    (error) =>
      error instanceof NativeExtractError &&
      error.fallback === true &&
      /pdfjs-dist/.test(error.message),
  );
});

test("native extract filters equation fragments, keeps sparse scan pages and skips dense backgrounds", async () => {
  const garbagePdf = path.join(tempRoot, "garbage-headings.pdf");
  fs.writeFileSync(garbagePdf, minimalGarbageHeadingsPdf());
  const garbageOut = path.join(tempRoot, "out-native-garbage");
  fs.mkdirSync(garbageOut, { recursive: true });
  const created = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_garbage_headings",
      kind: "extract",
      outputDir: garbageOut,
      title: "标题噪声测试",
      input: { source: garbagePdf, extractMode: "native" },
    },
  });
  assert.equal(created.status, 202);
  const done = await waitTask("/v2/tasks/tsk_native_garbage_headings");
  assert.equal(done.status, "done", done.error);
  const markdown = fs.readFileSync(done.result.markdownPath, "utf8");
  assert.match(markdown, /^# 1\. Real Chapter Heading$/m);
  assert.match(markdown, /^# A Study$/m);
  assert.doesNotMatch(markdown, /^#{1,3} .*x = y \+ z/m);
  assert.doesNotMatch(markdown, /^#{1,3} .*Wh W/m);
  assert.doesNotMatch(markdown, /^#{1,3} .*979\.1 join/m);
  assert.doesNotMatch(markdown, /^#{1,3} .*HE MeiT\.si/m);

  const scanPdf = path.join(tempRoot, "full-page-image.pdf");
  fs.writeFileSync(scanPdf, minimalFullPageImagePdf());
  const scanOut = path.join(tempRoot, "out-native-full-image");
  fs.mkdirSync(scanOut, { recursive: true });
  const scanTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_full_image",
      kind: "extract",
      outputDir: scanOut,
      title: "整页插图保留测试",
      input: { source: scanPdf, extractMode: "native" },
    },
  });
  assert.equal(scanTask.status, 202);
  const scanDone = await waitTask("/v2/tasks/tsk_native_full_image");
  assert.equal(scanDone.status, "done", scanDone.error);
  const scanMarkdown = fs.readFileSync(scanDone.result.markdownPath, "utf8");
  assert.match(scanMarkdown, /Body text on top of a scanned background image page\./);
  assert.match(scanMarkdown, /!\[图片\]\(images\/page-1-img-1\.png\)/);
  assert.equal(scanDone.result.nativeStats.images, 1);
  assert.ok(
    fs.existsSync(
      path.join(path.dirname(scanDone.result.markdownPath), "images", "page-1-img-1.png"),
    ),
  );

  const densePdf = path.join(tempRoot, "full-page-background.pdf");
  const denseText = Array.from(
    { length: 5 },
    () => "Dense paragraph on top of a full-page background image.",
  ).join("\n");
  fs.writeFileSync(densePdf, minimalFullPageImagePdf(denseText));
  const denseOut = path.join(tempRoot, "out-native-dense-background");
  fs.mkdirSync(denseOut, { recursive: true });
  const denseTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_dense_background",
      kind: "extract",
      outputDir: denseOut,
      title: "密集文字背景跳过测试",
      input: { source: densePdf, extractMode: "native" },
    },
  });
  assert.equal(denseTask.status, 202);
  const denseDone = await waitTask("/v2/tasks/tsk_native_dense_background");
  assert.equal(denseDone.status, "done", denseDone.error);
  const denseMarkdown = fs.readFileSync(denseDone.result.markdownPath, "utf8");
  assert.match(denseMarkdown, /Dense paragraph on top of a full-page background image\./);
  assert.doesNotMatch(denseMarkdown, /!\[图片\]/);
  assert.equal(denseDone.result.nativeStats.images, 0);

  // A patterned full-page background must never be sliced into guessed
  // illustration crops by the native text-layer path (OCR layout crops figures).
  const patternWidth = 64;
  const patternHeight = 96;
  const patternPixels = Buffer.alloc(patternWidth * patternHeight * 3);
  for (let y = 0; y < patternHeight; y += 1) {
    for (let x = 0; x < patternWidth; x += 1) {
      const value = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0 ? 20 : 240;
      const offset = (y * patternWidth + x) * 3;
      patternPixels[offset] = value;
      patternPixels[offset + 1] = value;
      patternPixels[offset + 2] = value;
    }
  }
  const patternPdf = path.join(tempRoot, "full-page-pattern.pdf");
  fs.writeFileSync(
    patternPdf,
    minimalFullPageImagePdf(denseText, {
      width: patternWidth,
      height: patternHeight,
      pixels: patternPixels,
    }),
  );
  const patternOut = path.join(tempRoot, "out-native-pattern-background");
  fs.mkdirSync(patternOut, { recursive: true });
  const patternTask = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_native_pattern_background",
      kind: "extract",
      outputDir: patternOut,
      title: "图案背景不裁切测试",
      input: { source: patternPdf, extractMode: "native" },
    },
  });
  assert.equal(patternTask.status, 202);
  const patternDone = await waitTask("/v2/tasks/tsk_native_pattern_background");
  assert.equal(patternDone.status, "done", patternDone.error);
  const patternMarkdown = fs.readFileSync(patternDone.result.markdownPath, "utf8");
  assert.match(patternMarkdown, /Dense paragraph on top of a full-page background image\./);
  assert.doesNotMatch(patternMarkdown, /!\[图片\]/);
  assert.equal(patternDone.result.nativeStats.images, 0);
});

test("/v2/ai/review runs LLM-first checks, validates quotes and supports test endpoint", async () => {
  const markdown = "# 标题\n\n第一段正文，用于检查引用。\n\n第二段有错字淂问题。\n";
  let mode = "valid";
  const mock = await startMockAi(() => {
    if (mode === "invalid-json") return "这不是 JSON";
    if (mode === "crlf") {
      return JSON.stringify({
        issues: [
          {
            level: "advice",
            title: "跨行检查",
            detail: "第二行有冲突",
            blockId: "b2",
            quote: "第二行",
          },
        ],
      });
    }
    return JSON.stringify({
      issues: [
        {
          level: "advice",
          title: "疑似错字",
          detail: "“淂”可能是 OCR 错字",
          blockId: "b3",
          quote: "错字淂问题",
          suggestion: "改为“错字的问题”",
        },
        {
          level: "info",
          title: "编造引用",
          detail: "原文不存在的引用不应通过",
          blockId: "b3",
          quote: "原文里不存在",
        },
        {
          level: "advice",
          title: "无效块",
          detail: "无效 blockId 不应通过",
          blockId: "b99",
          quote: "x",
        },
      ],
    });
  });
  try {
    const config = {
      id: "custom",
      base: mock.base,
      model: "mock-review",
      key: "review-secret-key",
    };
    const response = await request("POST", "/v2/ai/review", {
      body: {
        config,
        markdown,
        rules: [{ line: 1, title: "规则提示", detail: "规则" }],
      },
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.issues.length, 1);
    const issue = response.json.issues[0];
    assert.equal(issue.title, "疑似错字");
    assert.match(issue.detail, /建议/);
    assert.equal(issue.line, 5);
    assert.equal(
      issue.offset,
      Buffer.byteLength(markdown.slice(0, markdown.indexOf("错字淂问题")), "utf8"),
    );
    assert.equal(response.json.stats.rejected, 2);
    assert.ok(response.json.warnings.some((warning) => /丢弃 2 条/.test(warning)));
    assert.ok(mock.requests.length >= 1);
    assert.equal(mock.requests[0].headers.authorization, "Bearer review-secret-key");
    assert.ok(mock.requests[0].url.endsWith("/chat/completions"));
    assert.match(messageTextFromBody(mock.requests[0].body), /第二段有错字淂问题/);
    assert.ok(!response.text.includes("review-secret-key"));

    mode = "invalid-json";
    const bad = await request("POST", "/v2/ai/review", { body: { config, markdown } });
    assert.equal(bad.status, 200);
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /JSON/);

    const incomplete = await request("POST", "/v2/ai/review", {
      body: { config: { model: "x" }, markdown },
    });
    assert.equal(incomplete.status, 400);

    mode = "crlf";
    const crlfMarkdown = "# 标题\r\n\r\n第一行\r\n第二行\r\n\r\n结尾\r\n";
    const crlf = await request("POST", "/v2/ai/review", {
      body: { config, markdown: crlfMarkdown },
    });
    assert.equal(crlf.status, 200);
    assert.equal(crlf.json.ok, true);
    assert.equal(crlf.json.issues.length, 1);
    const crlfIssue = crlf.json.issues[0];
    assert.equal(crlfIssue.line, 4);
    assert.equal(
      crlfIssue.offset,
      Buffer.byteLength(crlfMarkdown.slice(0, crlfMarkdown.indexOf("第二行")), "utf8"),
    );
    const crlfPrompt = messageTextFromBody(mock.requests[mock.requests.length - 1].body);
    assert.match(crlfPrompt, /第一行\\n第二行/);
    assert.ok(!crlfPrompt.includes("\r"));

    mode = "valid";
    const tested = await request("POST", "/v2/ai/test", { body: { config } });
    assert.equal(tested.status, 200);
    assert.equal(tested.json.ok, true);
    assert.ok(!tested.text.includes("review-secret-key"));
  } finally {
    await mock.close();
  }
});

test("book build passes aiConfig to LLM-first citation linking without leaking keys", async () => {
  const markdownPath = path.join(tempRoot, "ai-citation-book.md");
  fs.writeFileSync(
    markdownPath,
    "# 第一章\n\n正文引用文献[1]说明这个方法。\n\n# 参考文献\n\n[1] 作者. 书名[M]. 2020.\n",
    "utf8",
  );
  let failCitation = false;
  const mock = await startMockAi(({ body }) => {
    const userText = messageTextFromBody(body);
    let payload = null;
    try {
      payload = JSON.parse(userText);
    } catch {
      payload = null;
    }
    if (payload?.task === "map_references_and_citations") {
      if (failCitation) return "这不是引用计划 JSON";
      const refId = payload.referenceBlocks?.[0]?.id;
      const bodyId = payload.bodyBlocks?.[0]?.id;
      if (refId && bodyId) {
        return JSON.stringify({
          references: [{ block: refId, label: "1" }],
          citations: [{ block: bodyId, marker: "[1]", targets: [refId] }],
        });
      }
      return JSON.stringify({ references: [], citations: [] });
    }
    return JSON.stringify({ issues: [] });
  });
  try {
    const key = "build-secret-key-xyz";
    const outputDir = path.join(tempRoot, "out-ai-build");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_build",
        kind: "build",
        outputDir,
        title: "AI 引用测试",
        author: "测试作者",
        language: "zh-Hans",
        aiConfig: { id: "custom", base: mock.base, model: "mock-build", key },
        input: { markdownPath },
      },
    });
    assert.equal(created.status, 202);
    const done = await waitTask("/v2/tasks/tsk_ai_build");
    assert.equal(done.status, "done", done.error);
    assert.ok(done.result.epub && fs.existsSync(done.result.epub));
    assert.ok(mock.requests.length >= 1, "expected citation AI request");
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${key}`);
    assert.ok(
      mock.requests.some((entry) =>
        messageTextFromBody(entry.body).includes("map_references_and_citations"),
      ),
    );
    assert.ok(
      done.logs.some((line) => /AI reference links/i.test(line)),
      `expected AI reference log: ${done.logs.join(" | ")}`,
    );
    assert.ok(!JSON.stringify(done).includes(key));

    failCitation = true;
    const fallbackDir = path.join(tempRoot, "out-ai-build-fallback");
    fs.mkdirSync(fallbackDir, { recursive: true });
    const fallbackTask = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_build_fallback",
        kind: "build",
        outputDir: fallbackDir,
        title: "AI 回退测试",
        language: "zh-Hans",
        aiConfig: { id: "custom", base: mock.base, model: "mock-build", key },
        input: { markdownPath },
      },
    });
    assert.equal(fallbackTask.status, 202);
    const fallback = await waitTask("/v2/tasks/tsk_ai_build_fallback");
    assert.equal(fallback.status, "done", fallback.error);
    assert.ok(
      fallback.logs.some((line) => /reference links|reference request failed/i.test(line)),
      `expected deterministic fallback log: ${fallback.logs.join(" | ")}`,
    );
    assert.ok(!JSON.stringify(fallback).includes(key));
  } finally {
    await mock.close();
  }
});

test("book build applies verified LLM extraction repairs and falls back safely", async () => {
  const markdownPath = path.join(tempRoot, "ai-repair-book.md");
  const original = [
    "# 第一章",
    "",
    "第一段有错字淂问题。",
    "",
    "第一项；第二项",
    "",
    "公式 \\sqrt[3]{\\mathrm{sgn}} 需要恢复。",
    "",
    "名称 年龄",
    "Alice 30",
    "Bob 40",
    "",
  ].join("\n");
  fs.writeFileSync(markdownPath, original, "utf8");
  let mode = "repair";
  const mock = await startMockAi(({ body }) => {
    const text = messageTextFromBody(body);
    if (text.includes("当前目录 items（JSON")) {
      return JSON.stringify({ patches: [], warnings: [] });
    }
    if (!text.includes("待检查与修复文本块")) {
      return JSON.stringify({ issues: [], references: [], citations: [] });
    }
    if (mode === "bad-json") return "这不是 JSON";
    return JSON.stringify({
      operations: [
        {
          op: "replace_text",
          blockId: "b2",
          quote: "错字淂问题",
          replacement: "错字的问题",
          reason: "OCR 形近字",
        },
        {
          op: "replace_text",
          blockId: "b2",
          quote: "原文里没有的字",
          replacement: "伪造",
        },
        {
          op: "format_list",
          blockId: "b3",
          quote: "第一项；第二项",
          ordered: true,
          items: ["第一项", "第二项"],
        },
        {
          op: "format_formula",
          blockId: "b4",
          quote: "\\sqrt[3]{\\mathrm{sgn}}",
          latex: "\\sqrt[3]{\\mathrm{sgn}}",
          display: false,
        },
        {
          op: "format_table",
          blockId: "b5",
          quote: "名称 年龄\nAlice 30\nBob 40",
          markdown: "| 名称 | 年龄 |\n|---|---|\n| Alice | 30 |\n| Bob | 40 |",
        },
      ],
      warnings: ["人工核对一处疑似异体字"],
    });
  });
  try {
    const key = "repair-secret-key-xyz";
    const outputDir = path.join(tempRoot, "out-ai-repair");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_repair",
        kind: "build",
        outputDir,
        title: "AI 修复测试",
        language: "zh-Hans",
        aiConfig: { id: "custom", base: mock.base, model: "mock-repair", key },
        input: { markdownPath },
      },
    });
    assert.equal(created.status, 202);
    const done = await waitTask("/v2/tasks/tsk_ai_repair");
    assert.equal(done.status, "done", done.error);
    assert.equal(done.result.aiRepair.ok, true);
    assert.equal(done.result.aiRepair.applied, 4);
    assert.equal(done.result.aiRepair.rejected, 1);
    assert.equal(done.result.aiNavRepair.ok, true);
    assert.equal(done.result.aiNavRepair.changed, false);
    assert.ok(done.logs.some((line) => /extraction repair \(build\): applied 4, rejected 1/.test(line)));
    const chapter = fs.readFileSync(path.join(done.result.previewDir, "chapter-001.html"), "utf8");
    assert.match(chapter, /错字的问题/);
    assert.doesNotMatch(chapter, /错字淂问题/);
    assert.doesNotMatch(chapter, /第一项；第二项/);
    assert.match(chapter, /第一项[\s\S]*第二项/);
    assert.match(chapter, /\$\\sqrt\[3\]\{\\mathrm\{sgn\}\}\$/);
    assert.match(chapter, /<table>[\s\S]*Alice[\s\S]*Bob[\s\S]*<\/table>/);
    assert.ok(!JSON.stringify(done).includes(key));
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${key}`);

    // Invalid JSON must not break the build; original extraction text is kept.
    mode = "bad-json";
    const fallbackDir = path.join(tempRoot, "out-ai-repair-fallback");
    fs.mkdirSync(fallbackDir, { recursive: true });
    const fallbackTask = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_repair_fallback",
        kind: "build",
        outputDir: fallbackDir,
        title: "AI 修复回退测试",
        language: "zh-Hans",
        aiConfig: { id: "custom", base: mock.base, model: "mock-repair", key },
        input: { markdownPath },
      },
    });
    assert.equal(fallbackTask.status, 202);
    const fallback = await waitTask("/v2/tasks/tsk_ai_repair_fallback");
    assert.equal(fallback.status, "done", fallback.error);
    assert.equal(fallback.result.aiRepair.ok, false);
    assert.equal(fallback.result.aiRepair.applied, 0);
    assert.ok(fallback.logs.some((line) => /extraction repair skipped/i.test(line)));
    const fallbackChapter = fs.readFileSync(path.join(fallback.result.previewDir, "chapter-001.html"), "utf8");
    assert.match(fallbackChapter, /错字淂问题/);
    assert.ok(!JSON.stringify(fallback).includes(key));
  } finally {
    await mock.close();
  }
});

test("book build applies verified LLM note-marker repair and falls back safely", async () => {
  const markdownPath = path.join(tempRoot, "ai-note-markers.md");
  const original = [
    "<!--page:14 printed:2-->",
    "",
    "更精确地说，",
    "",
    "假定我们确实测量了这个粒子的位置并且发现它在C点4。",
    "",
    "> 3波函数本身是复数。（第 14 页）",
    "",
    "> 4任何测量仪器的精度都是有限的。（第 14 页）",
    "",
    "> 5没有正文标记的注释。（第 14 页）",
    "",
  ].join("\n");
  fs.writeFileSync(markdownPath, original, "utf8");
  let mode = "repair";
  const mock = await startMockAi(({ body }) => {
    const text = messageTextFromBody(body);
    if (text.includes("缺失正文注码的注释")) {
      if (mode === "bad-json") return "这不是 JSON";
      return JSON.stringify({
        operations: [
          {
            op: "insert_marker",
            noteId: "n1",
            blockId: "b1",
            quote: "更精确地说，",
            position: "after",
            reason: "注释 3 对应的句子",
          },
          {
            op: "replace_marker",
            noteId: "n2",
            blockId: "b2",
            quote: "发现它在C点4。",
            replacement: "发现它在C点<sup>4</sup>。",
            reason: "OCR 把上标注码压平成普通数字",
          },
        ],
        warnings: ["n3 暂无位置"],
      });
    }
    if (text.includes("待检查与修复文本块")) {
      return JSON.stringify({ operations: [], warnings: [] });
    }
    if (text.includes("当前目录 items（JSON")) {
      return JSON.stringify({ patches: [], warnings: [] });
    }
    return JSON.stringify({ issues: [], references: [], citations: [] });
  });
  try {
    const key = "note-marker-secret-key";
    const outputDir = path.join(tempRoot, "out-ai-note-markers");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_note_markers",
        kind: "build",
        outputDir,
        title: "注码修复测试",
        language: "zh-Hans",
        aiConfig: { id: "custom", base: mock.base, model: "mock-note-markers", key },
        input: { markdownPath },
      },
    });
    assert.equal(created.status, 202);
    const done = await waitTask("/v2/tasks/tsk_ai_note_markers");
    assert.equal(done.status, "done", done.error);
    assert.equal(done.result.aiNoteMarkers.ok, true);
    assert.equal(done.result.aiNoteMarkers.inserted, 1);
    assert.equal(done.result.aiNoteMarkers.replaced, 1);
    assert.equal(done.result.aiNoteMarkers.rejected, 0);
    assert.equal(done.result.aiNoteMarkers.chunks, 1);
    assert.ok(done.logs.some((line) => /note marker repair \(build\): inserted 1, replaced 1/.test(line)));
    assert.ok(done.logs.some((line) => /AI 修复注释注码/.test(line)) || done.logs.some((line) => /note marker repair/.test(line)));
    const chapter = fs.readFileSync(path.join(done.result.previewDir, "chapter-001.html"), "utf8");
    assert.equal((chapter.match(/class="qbr-noteref"/g) || []).length, 2);
    assert.equal((chapter.match(/class="qbr-backlink"/g) || []).length, 2);
    assert.match(chapter, /<sup>\[3\]<\/sup>/);
    assert.match(chapter, /<sup>\[4\]<\/sup>/);
    assert.doesNotMatch(chapter, /C点4。/);
    assert.ok(!JSON.stringify(done).includes(key));
    assert.ok(mock.requests.some((req) => /缺失正文注码的注释/.test(messageTextFromBody(req.body))));

    mode = "bad-json";
    const fallbackDir = path.join(tempRoot, "out-ai-note-markers-fallback");
    fs.mkdirSync(fallbackDir, { recursive: true });
    const fallbackTask = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_note_markers_fallback",
        kind: "build",
        outputDir: fallbackDir,
        title: "注码修复回退测试",
        language: "zh-Hans",
        aiConfig: { id: "custom", base: mock.base, model: "mock-note-markers", key },
        input: { markdownPath },
      },
    });
    assert.equal(fallbackTask.status, 202);
    const fallback = await waitTask("/v2/tasks/tsk_ai_note_markers_fallback");
    assert.equal(fallback.status, "done", fallback.error);
    assert.equal(fallback.result.aiNoteMarkers.ok, false);
    assert.ok(fallback.logs.some((line) => /note marker repair skipped/i.test(line)));
    const fallbackChapter = fs.readFileSync(path.join(fallback.result.previewDir, "chapter-001.html"), "utf8");
    assert.equal((fallbackChapter.match(/class="qbr-noteref"/g) || []).length, 1);
    assert.match(fallbackChapter, /<sup>\[4\]<\/sup>/);
    assert.ok(!JSON.stringify(fallback).includes(key));
  } finally {
    await mock.close();
  }
});

test("book build applies verified LLM structure repair and falls back safely", async () => {
  const projectDir = path.join(tempRoot, "ai-structure-project");
  fs.mkdirSync(projectDir, { recursive: true });
  const contentListPath = path.join(projectDir, "content_list.json");
  fs.writeFileSync(
    contentListPath,
    JSON.stringify([
      { type: "header", page_idx: 1, text: "Chapter 1" },
      { type: "text", page_idx: 1, text: "Body first." },
    ]),
    "utf8",
  );
  const markdownPath = path.join(projectDir, "draft.md");
  const original = [
    "<!--page:1-->",
    "",
    "# Front",
    "",
    "Front body.",
    "",
    "> E",
    "",
    "> Real footnote explanation.（第 1 页）",
    "",
    "<!--page:2-->",
    "",
    "# 1.1 Intro",
    "",
    "Body first.",
    "",
  ].join("\n");
  fs.writeFileSync(markdownPath, original, "utf8");
  fs.writeFileSync(
    path.join(projectDir, "source-map.json"),
    JSON.stringify({
      schemaVersion: 1,
      mode: "page-markers",
      contentListPath,
      markdownPath,
      pages: 2,
    }),
    "utf8",
  );
  let mode = "repair";
  const mock = await startMockAi(({ body }) => {
    const text = messageTextFromBody(body);
    if (text.includes("待检查标题候选")) {
      if (mode === "bad-json") return "这不是 JSON";
      return JSON.stringify({
        headingOperations: [
          { id: "h2", op: "set_heading", level: 2, title: "1.1 Intro", reason: "section heading" },
        ],
        warnings: [],
      });
    }
    if (text.includes("被丢弃的 header 候选")) {
      return JSON.stringify({
        insertions: [
          { candidateId: "c1", level: 1, title: "Chapter 1", page: 2, reason: "missing chapter" },
        ],
        warnings: [],
      });
    }
    if (text.includes("候选脚注（JSON")) {
      return JSON.stringify({
        dropFootnotes: [{ id: "n1", quote: "E", reason: "formula fragment" }],
        warnings: [],
      });
    }
    if (text.includes("待检查与修复文本块")) {
      return JSON.stringify({ operations: [], warnings: [] });
    }
    return JSON.stringify({ issues: [], patches: [], references: [], citations: [] });
  });
  try {
    const key = "structure-secret-key";
    const outputDir = path.join(tempRoot, "out-ai-structure");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_structure",
        kind: "build",
        outputDir,
        title: "AI 结构测试",
        aiConfig: { id: "custom", base: mock.base, model: "mock-structure", key },
        input: { markdownPath },
      },
    });
    assert.equal(created.status, 202, created.text);
    const done = await waitTask("/v2/tasks/tsk_ai_structure");
    assert.equal(done.status, "done", `${done.error}\n${(done.logs || []).join("\n")}`);
    assert.equal(done.result.aiStructureRepair?.ok, true);
    assert.equal(done.result.aiStructureRepair?.applied, 3);
    assert.equal(done.result.aiStructureRepair?.headingsChanged, 1);
    assert.equal(done.result.aiStructureRepair?.headingsInserted, 1);
    assert.equal(done.result.aiStructureRepair?.notesDropped, 1);
    assert.ok(
      done.logs.some((line) => /structure repair \(build\): changed headings 1, inserted headings 1, dropped notes 1/.test(line)),
      (done.logs || []).join("\n"),
    );
    const previewFiles = fs
      .readdirSync(done.result.previewDir)
      .filter((name) => /^chapter-\d+\.html$/.test(name))
      .sort();
    const previewText = previewFiles
      .map((name) => fs.readFileSync(path.join(done.result.previewDir, name), "utf8"))
      .join("\n");
    assert.match(previewText, /Chapter 1/);
    assert.match(previewText, /1\.1 Intro/);
    assert.match(previewText, /Body first\./);
    assert.doesNotMatch(previewText, /<blockquote>\s*<p>E<\/p>/);
    assert.match(previewText, /Real footnote explanation/);
    assert.ok(mock.requests.some((entry) => entry.headers.authorization === `Bearer ${key}`));
    assert.ok(!JSON.stringify(done).includes(key));

    mode = "bad-json";
    const fallbackDir = path.join(tempRoot, "out-ai-structure-fallback");
    fs.mkdirSync(fallbackDir, { recursive: true });
    const fallbackCreated = await request("POST", "/v2/tasks", {
      body: {
        taskId: "tsk_ai_structure_fallback",
        kind: "build",
        outputDir: fallbackDir,
        title: "AI 结构回退测试",
        aiConfig: { id: "custom", base: mock.base, model: "mock-structure", key },
        input: { markdownPath },
      },
    });
    assert.equal(fallbackCreated.status, 202);
    const fallback = await waitTask("/v2/tasks/tsk_ai_structure_fallback");
    assert.equal(fallback.status, "done", `${fallback.error}\n${(fallback.logs || []).join("\n")}`);
    assert.equal(fallback.result.aiStructureRepair?.ok, false);
    assert.equal(fallback.result.aiStructureRepair?.applied, 0);
    assert.ok(fallback.logs.some((line) => /structure repair skipped/i.test(line)));
    const fallbackFiles = fs
      .readdirSync(fallback.result.previewDir)
      .filter((name) => /^chapter-\d+\.html$/.test(name))
      .sort();
    const fallbackText = fallbackFiles
      .map((name) => fs.readFileSync(path.join(fallback.result.previewDir, name), "utf8"))
      .join("\n");
    assert.match(fallbackText, /1\.1 Intro/);
    assert.doesNotMatch(fallbackText, /<h1 class="chapter-title">Chapter 1<\/h1>/);
    assert.ok(!JSON.stringify(fallback).includes(key));
  } finally {
    await mock.close();
  }
});

test("navigation repair validates proposed TOC patches and rejects wrong order or fabricated titles", async () => {
  const items = [
    { title: "曹寅之子曹颙", file: "chapter-001.xhtml", level: 1 },
    { title: "习题", file: "chapter-003.xhtml", level: 1 },
    { title: "2.21 给出波函数", file: "chapter-002.xhtml", level: 1 },
  ];
  const chapters = [
    { title: "曹寅之子曹顒", file: "chapter-001.xhtml", html: '<h1 id="c1">曹寅之子曹顒</h1>' },
    { title: "2.21 给出波函数", file: "chapter-002.xhtml", html: '<h1 id="c2">2.21 给出波函数</h1>' },
    { title: "习题", file: "chapter-003.xhtml", html: '<h1 id="c3">习题</h1>' },
  ];
  const repaired = await runNavigationRepair({
    items,
    chapters,
    callModel: async ({ userPrompt }) => {
      assert.match(userPrompt, /toc-order/);
      assert.match(userPrompt, /label-mismatch/);
      assert.match(userPrompt, /"index": 0/);
      return {
        ok: true,
        answer: JSON.stringify({
          patches: [
            { index: 0, title: "曹寅之子曹顒", reason: "OCR 异体字" },
            { index: 1, drop: true, reason: "无法匹配" },
          ],
          warnings: ["人工核对目录"],
        }),
      };
    },
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.changed, true);
  assert.deepEqual(repaired.items.map((item) => item.file), [
    "chapter-001.xhtml",
    "chapter-002.xhtml",
  ]);
  assert.equal(repaired.items[0].title, "曹寅之子曹顒");
  assert.deepEqual(repaired.warnings, ["人工核对目录"]);

  const wrongOrder = await runNavigationRepair({
    items,
    chapters,
    callModel: async () => ({
      ok: true,
      answer: JSON.stringify({ patches: [] }),
    }),
  });
  // Original items are already out of order; an empty patch set must be rejected.
  assert.equal(wrongOrder.ok, false);
  assert.match(wrongOrder.error, /顺序倒退/);

  const fabricated = await runNavigationRepair({
    items,
    chapters,
    callModel: async () => ({
      ok: true,
      answer: JSON.stringify({
        patches: [
          { index: 0, title: "完全编造的章节" },
          { index: 1, drop: true },
          { index: 2, drop: true },
        ],
      }),
    }),
  });
  assert.equal(fabricated.ok, false);
  assert.match(fabricated.error, /疑似编造|最多删除|顺序倒退/);

  const badJson = await runNavigationRepair({
    items,
    chapters,
    callModel: async () => ({ ok: true, answer: "不是 JSON" }),
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.items.length, 3);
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

test("mineru cloud output layout is discovered and EBOOKCRAFT_MINERU_SOURCE is forwarded", async () => {
  const invalid = await request("POST", "/v2/tasks", {
    body: {
      taskId: "tsk_bad_mineru_source",
      kind: "extract",
      outputDir: path.join(tempRoot, "out-bad-mineru-source"),
      title: "bad source",
      input: { source: path.join(tempRoot, "missing.pdf"), mineruSource: "bogus" },
    },
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.json.error, /mineruSource/);

  const engineJobs = [];
  const mockEngine = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const send = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw || "{}");
        engineJobs.push({ headers: req.headers, body });
        const outDir = body.args.outDir;
        fs.mkdirSync(path.join(outDir, "mineru"), { recursive: true });
        fs.writeFileSync(
          path.join(outDir, "cloud_doc.md"),
          "<!--page:1-->\n\n# 云端标题\n\n正文第一段。\n\n正文第二段。\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(outDir, "mineru", "abc123_content_list.json"),
          JSON.stringify([
            { type: "text", text: "云端标题", page_idx: 0, bbox: [0, 0, 100, 100] },
            { type: "text", text: "正文第一段。", page_idx: 0, bbox: [0, 100, 100, 200] },
            { type: "text", text: "正文第二段。", page_idx: 0, bbox: [0, 200, 100, 300] },
          ]),
          "utf8",
        );
        send({ jobId: "job-cloud-1" });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/jobs/job-cloud-1") {
        send({ status: "done", label: "done" });
        return;
      }
      if (req.method === "DELETE" && req.url === "/v1/jobs/job-cloud-1") {
        send({ ok: true });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const enginePort = mockEngine.address().port;

  const extraPort = await freePort();
  const extraToken = "extra-token";
  const extraLocalAppData = path.join(tempRoot, "extra-local-app-data");
  fs.mkdirSync(extraLocalAppData, { recursive: true });
  const extraChild = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_PORT: String(extraPort),
      EBOOKCRAFT_SIDECAR_TOKEN: extraToken,
      QBR_UVREADER_ROOT: repoRoot,
      QBR_ENGINE_URL: `http://127.0.0.1:${enginePort}`,
      QBR_ENGINE_TOKEN: "engine-secret-token",
      QBR_ENGINE_PYTHON: "",
      EBOOKCRAFT_PYTHON: "",
      EBOOKCRAFT_MINERU_SOURCE: "cloud",
      LOCALAPPDATA: extraLocalAppData,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let extraOutput = "";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`extra sidecar timeout: ${extraOutput}`)), 20_000);
      extraChild.stdout.on("data", (chunk) => {
        extraOutput += String(chunk);
        if (extraOutput.includes("listening on")) {
          clearTimeout(timer);
          resolve();
        }
      });
      extraChild.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`extra sidecar exited ${code}: ${extraOutput}`));
      });
    });
    const extraBase = `http://127.0.0.1:${extraPort}`;
    const extraFetch = async (method, pathname, body) => {
      const response = await fetch(extraBase + pathname, {
        method,
        headers: {
          authorization: `Bearer ${extraToken}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, json: await response.json() };
    };
    const pdfPath = path.join(tempRoot, "cloud.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.4\n", "utf8");
    const outputDir = path.join(tempRoot, "out-cloud-mineru");
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await extraFetch("POST", "/v2/tasks", {
      taskId: "tsk_cloud_mineru",
      kind: "extract",
      outputDir,
      title: "云端输出测试",
      input: { source: pdfPath, extractMode: "mineru" },
    });
    assert.equal(created.status, 202);
    let task = null;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const polled = await extraFetch("GET", "/v2/tasks/tsk_cloud_mineru");
      task = polled.json;
      if (["done", "failed", "canceled"].includes(task.status)) break;
      if (Date.now() > deadline) throw new Error(`cloud task timeout: ${JSON.stringify(task)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(task.status, "done", task.error);
    assert.equal(task.result.extractor, "mineru");
    assert.match(task.result.contentListPath, /abc123_content_list\.json$/);
    const map = JSON.parse(fs.readFileSync(task.result.sourceMapPath, "utf8"));
    assert.ok(map.stats.mapped >= 3, `expected mapped blocks: ${JSON.stringify(map.stats)}`);
    assert.equal(map.stats.coverage, 1);
    assert.ok(engineJobs.length >= 1);
    assert.equal(engineJobs[0].headers.authorization, "Bearer engine-secret-token");
    assert.equal(engineJobs[0].body.args.mineruSource, "cloud");
    assert.equal(engineJobs[0].body.args.timeoutMs, 4 * 60 * 60 * 1000);
    assert.equal(engineJobs[0].body.args.mineruMaxPages, 1);
    assert.equal(engineJobs[0].body.args.mineruTier, "standard");
    assert.ok(!JSON.stringify(task).includes("engine-secret-token"));
  } finally {
    try {
      extraChild.kill();
    } catch {
      // Ignore cleanup errors.
    }
    await new Promise((resolve) => mockEngine.close(resolve));
  }
});

test("MinerU page chunks refresh the live preview with the latest finished page", async () => {
  let outDir = "";
  let page2Ready = false;
  let page2Written = false;
  let finish = false;
  let pageJobArgs = null;
  const mockEngine = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const send = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw || "{}");
        pageJobArgs = body.args;
        outDir = body.args.outDir;
        const chunkDir = path.join(outDir, "mineru", "chunks", "0001-0001");
        fs.mkdirSync(chunkDir, { recursive: true });
        fs.writeFileSync(
          path.join(chunkDir, "markdown.md"),
          "# 第一页\n\n第一页正文。\n\n$$\n\\Psi(x,t)=\\sum_{n=1}^{\\infty} c_n \\psi_n(x)\\tag{2.17}\n$$\n\n行内 $E_{n} t / \\hbar$ 结束。\n",
          "utf8",
        );
        fs.writeFileSync(path.join(chunkDir, "_done.json"), "{}", "utf8");
        send({ jobId: "job-page-preview" });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/jobs/job-page-preview") {
        if (page2Ready && !page2Written) {
          page2Written = true;
          const chunkDir = path.join(outDir, "mineru", "chunks", "0002-0002");
          fs.mkdirSync(chunkDir, { recursive: true });
          fs.writeFileSync(path.join(chunkDir, "markdown.md"), "# 第二页\n\n第二页正文。\n", "utf8");
          fs.writeFileSync(path.join(chunkDir, "_done.json"), "{}", "utf8");
        }
        if (finish) {
          fs.writeFileSync(
            path.join(outDir, "result_pages.md"),
            "# 第一页\n\n第一页正文。\n\n# 第二页\n\n第二页正文。\n",
            "utf8",
          );
          fs.mkdirSync(path.join(outDir, "mineru"), { recursive: true });
          fs.writeFileSync(
            path.join(outDir, "mineru", "content_list.json"),
            JSON.stringify([
              { type: "text", text: "第一页正文。", page_idx: 0, bbox: [0, 100, 100, 200] },
              { type: "text", text: "第二页正文。", page_idx: 1, bbox: [0, 100, 100, 200] },
            ]),
            "utf8",
          );
          send({ status: "done", label: "done" });
          return;
        }
        send({ status: "running", label: "识别中" });
        return;
      }
      if (req.method === "DELETE" && req.url === "/v1/jobs/job-page-preview") {
        send({ ok: true });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const enginePort = mockEngine.address().port;
  const extraPort = await freePort();
  const extraToken = "page-preview-token";
  const extraLocalAppData = path.join(tempRoot, "page-preview-local-app-data");
  fs.mkdirSync(extraLocalAppData, { recursive: true });
  const extraChild = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_PORT: String(extraPort),
      EBOOKCRAFT_SIDECAR_TOKEN: extraToken,
      QBR_UVREADER_ROOT: repoRoot,
      QBR_ENGINE_URL: `http://127.0.0.1:${enginePort}`,
      QBR_ENGINE_TOKEN: "engine-secret-token",
      QBR_ENGINE_PYTHON: "",
      EBOOKCRAFT_PYTHON: "",
      EBOOKCRAFT_MINERU_SOURCE: "local",
      LOCALAPPDATA: extraLocalAppData,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let extraOutput = "";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`extra sidecar timeout: ${extraOutput}`)), 20_000);
      extraChild.stdout.on("data", (chunk) => {
        extraOutput += String(chunk);
        if (extraOutput.includes("listening on")) {
          clearTimeout(timer);
          resolve();
        }
      });
      extraChild.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`extra sidecar exited ${code}: ${extraOutput}`));
      });
    });
    const extraBase = `http://127.0.0.1:${extraPort}`;
    const extraFetch = async (method, pathname, body) => {
      const response = await fetch(extraBase + pathname, {
        method,
        headers: {
          authorization: `Bearer ${extraToken}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, json: await response.json() };
    };
    const pdfPath = path.join(tempRoot, "page-preview.pdf");
    fs.writeFileSync(pdfPath, minimalBlankPdf());
    const outputDir = path.join(tempRoot, "out-page-preview");
    fs.mkdirSync(outputDir, { recursive: true });
    const liveDir = path.join(outputDir, "live-preview", "tsk_page_preview");
    const chapterFile = path.join(liveDir, "chapter-001.html");
    const created = await extraFetch("POST", "/v2/tasks", {
      taskId: "tsk_page_preview",
      kind: "extract",
      outputDir,
      title: "逐页预览测试",
      input: { source: pdfPath, extractMode: "mineru", model: "pipeline" },
    });
    assert.equal(created.status, 202);
    const waitForHtml = async (needle) => {
      const deadline = Date.now() + 12_000;
      for (;;) {
        if (fs.existsSync(chapterFile)) {
          const html = fs.readFileSync(chapterFile, "utf8");
          if (html.includes(needle)) return html;
        }
        if (Date.now() > deadline) {
          throw new Error(`live preview missing ${needle}; task=${JSON.stringify((await extraFetch("GET", "/v2/tasks/tsk_page_preview")).json)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    };
    const first = await waitForHtml("第一页正文");
    assert.match(first, /<math\b/);
    assert.doesNotMatch(first, /\$\$/);
    assert.doesNotMatch(first, /<em>/);
    assert.doesNotMatch(first, /chapter-title/);
    assert.doesNotMatch(first, /<body>[\s\S]*逐页预览测试/);
    assert.doesNotMatch(first, /第二页正文/);
    const firstManifest = JSON.parse(
      fs.readFileSync(path.join(liveDir, "manifest.json"), "utf8"),
    );
    assert.equal(firstManifest.page, 1);
    assert.equal(firstManifest.pageEnd, 1);
    page2Ready = true;
    const second = await waitForHtml("第二页正文");
    assert.doesNotMatch(second, /第一页正文/);
    assert.doesNotMatch(second, /chapter-title/);
    const secondManifest = JSON.parse(
      fs.readFileSync(path.join(liveDir, "manifest.json"), "utf8"),
    );
    assert.equal(secondManifest.page, 2);
    assert.equal(secondManifest.pageEnd, 2);
    finish = true;
    const deadline = Date.now() + 20_000;
    let task = null;
    for (;;) {
      task = (await extraFetch("GET", "/v2/tasks/tsk_page_preview")).json;
      if (["done", "failed", "canceled"].includes(task.status)) break;
      if (Date.now() > deadline) throw new Error(`page preview task timeout: ${JSON.stringify(task)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(task.status, "done", task.error);
    assert.equal(task.result.extractor, "mineru");
    assert.equal(pageJobArgs.mineruTier, "basic");
    assert.ok(!JSON.stringify(task).includes("engine-secret-token"));
  } finally {
    try {
      extraChild.kill();
    } catch {
      // Ignore cleanup errors.
    }
    await new Promise((resolve) => mockEngine.close(resolve));
  }
});

test("OCR cache resumes interrupted MinerU runs, separates tiers and can be disabled", async () => {
  const jobs = [];
  let jobSeq = 0;
  const mockEngine = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const send = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw || "{}");
        const id = `job-cache-${++jobSeq}`;
        const outDir = body.args.outDir;
        jobs.push({
          id,
          outDir,
          tier: body.args.mineruTier,
          refresh: body.args.refresh,
          model: body.args.model,
        });
        const tag = `${String(jobSeq).padStart(4, "0")}-${String(jobSeq).padStart(4, "0")}`;
        const chunkDir = path.join(outDir, "mineru", "chunks", tag);
        fs.mkdirSync(chunkDir, { recursive: true });
        fs.writeFileSync(path.join(chunkDir, "markdown.md"), `# 第${jobSeq}页\n\n缓存正文${jobSeq}。\n`, "utf8");
        fs.writeFileSync(path.join(chunkDir, "_done.json"), "{}", "utf8");
        fs.writeFileSync(path.join(outDir, "scan_doc.md"), "# 缓存标题\n\n缓存正文。\n", "utf8");
        fs.mkdirSync(path.join(outDir, "mineru"), { recursive: true });
        fs.writeFileSync(
          path.join(outDir, "mineru", "content_list.json"),
          JSON.stringify([{ type: "text", text: "缓存正文。", page_idx: 0, bbox: [0, 0, 100, 100] }]),
          "utf8",
        );
        send({ jobId: id });
        return;
      }
      if (req.method === "GET" && req.url.startsWith("/v1/jobs/")) {
        const id = req.url.split("/").pop();
        send(id === "job-cache-1" ? { status: "running", label: "识别中" } : { status: "done", label: "done" });
        return;
      }
      if (req.method === "DELETE" && req.url.startsWith("/v1/jobs/")) {
        send({ ok: true });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const enginePort = mockEngine.address().port;
  const extraPort = await freePort();
  const extraToken = "cache-token";
  const extraLocalAppData = path.join(tempRoot, "cache-local-app-data");
  fs.mkdirSync(extraLocalAppData, { recursive: true });
  const extraChild = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      EBOOKCRAFT_SIDECAR_PORT: String(extraPort),
      EBOOKCRAFT_SIDECAR_TOKEN: extraToken,
      QBR_UVREADER_ROOT: repoRoot,
      QBR_ENGINE_URL: `http://127.0.0.1:${enginePort}`,
      QBR_ENGINE_TOKEN: "engine-secret-token",
      QBR_ENGINE_PYTHON: "",
      EBOOKCRAFT_PYTHON: "",
      EBOOKCRAFT_MINERU_SOURCE: "local",
      LOCALAPPDATA: extraLocalAppData,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let extraOutput = "";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`extra sidecar timeout: ${extraOutput}`)), 20_000);
      extraChild.stdout.on("data", (chunk) => {
        extraOutput += String(chunk);
        if (extraOutput.includes("listening on")) {
          clearTimeout(timer);
          resolve();
        }
      });
      extraChild.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`extra sidecar exited ${code}: ${extraOutput}`));
      });
    });
    const extraBase = `http://127.0.0.1:${extraPort}`;
    const extraFetch = async (method, pathname, body) => {
      const response = await fetch(extraBase + pathname, {
        method,
        headers: {
          authorization: `Bearer ${extraToken}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, json: await response.json() };
    };
    const waitTaskStatus = async (taskId, statuses, timeoutMs = 12_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const polled = await extraFetch("GET", `/v2/tasks/${taskId}`);
        if (statuses.includes(polled.json.status)) return polled.json;
        if (Date.now() > deadline) throw new Error(`task ${taskId} timeout: ${JSON.stringify(polled.json)}`);
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
    };
    const pdfPath = path.join(tempRoot, "cache-scan.pdf");
    fs.writeFileSync(pdfPath, minimalBlankPdf());
    const cacheRoot = path.join(tempRoot, "project-ocr-cache");
    const runExtract = async (taskId, model, outputName, extraInput = {}) => {
      const outputDir = path.join(tempRoot, outputName);
      fs.mkdirSync(outputDir, { recursive: true });
      const created = await extraFetch("POST", "/v2/tasks", {
        taskId,
        kind: "extract",
        outputDir,
        title: "缓存测试",
        input: {
          source: pdfPath,
          extractMode: "mineru",
          model,
          ocrCacheDir: cacheRoot,
          ...extraInput,
        },
      });
      assert.equal(created.status, 202);
      return outputDir;
    };

    await runExtract("tsk_cache_1", "pipeline", "out-cache-1");
    const deadline = Date.now() + 10_000;
    while (!jobs.length) {
      if (Date.now() > deadline) throw new Error("engine job 1 not submitted");
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    const canceled = await extraFetch("POST", "/v2/tasks/tsk_cache_1/cancel");
    assert.equal(canceled.status, 202);
    await waitTaskStatus("tsk_cache_1", ["canceled"]);
    const basicDir = jobs[0].outDir;
    assert.equal(jobs[0].tier, "basic");
    assert.equal(jobs[0].refresh, false);
    assert.match(basicDir, /[\\/]basic$/);
    assert.ok(fs.existsSync(path.join(basicDir, "mineru", "chunks", "0001-0001", "_done.json")));

    await runExtract("tsk_cache_2", "pipeline", "out-cache-2");
    const second = await waitTaskStatus("tsk_cache_2", ["done", "failed", "canceled"], 20_000);
    assert.equal(second.status, "done", second.error);
    assert.equal(jobs[1].outDir, basicDir, "retry should reuse the same source+tier cache dir");
    assert.equal(jobs[1].refresh, false);
    assert.match(fs.readFileSync(second.result.markdownPath, "utf8"), /缓存正文/);
    assert.ok(fs.existsSync(path.join(basicDir, "mineru", "chunks", "0001-0001", "_done.json")));
    assert.ok(fs.existsSync(path.join(basicDir, "mineru", "chunks", "0002-0002", "_done.json")));

    await runExtract("tsk_cache_3", "vlm", "out-cache-3");
    const third = await waitTaskStatus("tsk_cache_3", ["done", "failed", "canceled"], 20_000);
    assert.equal(third.status, "done", third.error);
    assert.equal(jobs[2].tier, "standard");
    assert.notEqual(jobs[2].outDir, basicDir);
    assert.match(jobs[2].outDir, /[\\/]standard$/);
    assert.ok(!fs.existsSync(path.join(jobs[2].outDir, "mineru", "chunks", "0001-0001")));

    const basicMarker = path.join(basicDir, "mineru", "chunks", "0001-0001", "_done.json");
    const basicMarkerMtime = fs.statSync(basicMarker).mtimeMs;
    const out4 = await runExtract("tsk_cache_4", "pipeline", "out-cache-4", {
      useOcrCache: false,
    });
    const fourth = await waitTaskStatus("tsk_cache_4", ["done", "failed", "canceled"], 20_000);
    assert.equal(fourth.status, "done", fourth.error);
    assert.equal(jobs[3].tier, "basic");
    assert.equal(jobs[3].refresh, true);
    assert.equal(path.resolve(jobs[3].outDir), path.resolve(out4, "ocr-cache"));
    assert.ok(fourth.logs.some((line) => line.includes("未使用 OCR 缓存")));
    assert.equal(fs.statSync(basicMarker).mtimeMs, basicMarkerMtime);
    assert.ok(fs.existsSync(path.join(basicDir, "mineru", "chunks", "0002-0002", "_done.json")));

    const out5 = await runExtract("tsk_cache_5", "vlm", "out-cache-5", {
      ocrTier: "flash",
    });
    const fifth = await waitTaskStatus("tsk_cache_5", ["done", "failed", "canceled"], 20_000);
    assert.equal(fifth.status, "done", fifth.error);
    assert.equal(jobs[4].tier, "flash");
    assert.match(jobs[4].outDir, /[\\/]flash$/);
    assert.notEqual(jobs[4].outDir, basicDir);
    assert.notEqual(path.resolve(jobs[4].outDir), path.resolve(out5, "ocr-cache"));
  } finally {
    try {
      extraChild.kill();
    } catch {
      // Ignore cleanup errors.
    }
    await new Promise((resolve) => mockEngine.close(resolve));
  }
});

test("OCR auto tier samples pages, escalates by quality and reuses the selected sample cache", async () => {
  const jobs = [];
  const seenByOutDir = new Map();
  let mode = "flash-clean";
  const cleanText = (page) =>
    `第 ${page} 页正文：这是一段用于质量评估的正常识别文字，包含足够多的有效字符，用于判断自动档位是否满足要求。`;
  const sampleContent = (tier) => {
    if (mode === "flash-clean") {
      return [1, 2, 3].flatMap((page) => [
        { type: "text", text: cleanText(page), page_idx: page - 1, bbox: [0, 0, 100, 100] },
      ]);
    }
    const equation = (page) => {
      if (tier === "flash") return "";
      if (tier === "basic") {
        return "\\left[ \\int_{a}^{b} \\Psi dx = \\left\\{ \uFFFD?时刻概率 \\right\\} \\right]";
      }
      return "\\boxed{\\int_{a}^{b} \\left| \\Psi \\right| \\mathrm{d}x = \\left\\{ \\text{概率} \\right\\}}\\tag{1.1}";
    };
    return [1, 2, 3].flatMap((page) => [
      { type: "text", text: cleanText(page), page_idx: page - 1, bbox: [0, 0, 100, 100] },
      { type: "equation", text: equation(page), page_idx: page - 1, bbox: [0, 100, 100, 200] },
    ]);
  };
  const writeFinal = (outDir) => {
    fs.mkdirSync(path.join(outDir, "mineru"), { recursive: true });
    fs.writeFileSync(
      path.join(outDir, "source_doc.md"),
      [1, 2, 3]
        .map((page) => `<!--page:${page}-->\n\n# 第${page}页\n\n${cleanText(page)}。\n`)
        .join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(outDir, "mineru", "content_list.json"),
      JSON.stringify(
        [1, 2, 3].map((page) => ({
          type: "text",
          text: `${cleanText(page)}。`,
          page_idx: page - 1,
          bbox: [0, 0, 100, 100],
        })),
      ),
      "utf8",
    );
  };
  const mockEngine = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const send = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw || "{}");
        const args = body.args || {};
        const outDir = args.outDir;
        const key = `${outDir}|${args.mineruTier}`;
        const seen = (seenByOutDir.get(key) || 0) + 1;
        seenByOutDir.set(key, seen);
        const id = `job-auto-${jobs.length + 1}`;
        const sample = seen === 1 && args.pages !== "";
        jobs.push({
          id,
          tier: args.mineruTier,
          model: args.model,
          pages: args.pages,
          refresh: args.refresh,
          outDir,
          sample,
        });
        if (sample) {
          fs.mkdirSync(path.join(outDir, "mineru"), { recursive: true });
          fs.writeFileSync(
            path.join(outDir, "mineru", "content_list.json"),
            JSON.stringify(sampleContent(args.mineruTier)),
            "utf8",
          );
        } else {
          writeFinal(outDir);
        }
        send({ jobId: id });
        return;
      }
      if (req.method === "GET" && req.url.startsWith("/v1/jobs/")) {
        send({ status: "done" });
        return;
      }
      if (req.method === "DELETE" && req.url.startsWith("/v1/jobs/")) {
        send({ ok: true });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const sidecar = await startIsolatedSidecar({
    name: "auto-ocr",
    mockEnginePort: mockEngine.address().port,
  });
  try {
    const pdfPath = path.join(tempRoot, "auto-ocr.pdf");
    fs.writeFileSync(pdfPath, multiPageBlankPdf(3));
    const runAuto = async (taskId, taskMode) => {
      mode = taskMode;
      const outputDir = path.join(tempRoot, `out-${taskId}`);
      fs.mkdirSync(outputDir, { recursive: true });
      const created = await sidecar.request("POST", "/v2/tasks", {
        taskId,
        kind: "extract",
        outputDir,
        title: "自动档位测试",
        input: {
          source: pdfPath,
          pages: "1-3",
          extractMode: "mineru",
          ocrTier: "auto",
        },
      });
      assert.equal(created.status, 202, created.json?.error || "");
      return sidecar.waitTask(taskId);
    };

    const flashTask = await runAuto("tsk_auto_flash", "flash-clean");
    assert.equal(flashTask.status, "done", flashTask.error);
    assert.equal(flashTask.result.extractor, "mineru");
    assert.equal(flashTask.result.autoOcr?.selected, "flash");
    assert.deepEqual(flashTask.result.autoOcr?.samplePages, [1, 2, 3]);
    assert.equal(flashTask.result.autoOcr?.trials.length, 1);
    assert.equal(flashTask.result.autoOcr?.trials[0].tier, "flash");
    assert.equal(flashTask.result.autoOcr?.trials[0].ok, true);
    assert.ok(flashTask.result.autoOcr?.trials[0].score >= 88);
    assert.deepEqual(
      jobs.slice(0, 2).map((job) => [job.tier, job.model, job.sample]),
      [
        ["flash", "pipeline", true],
        ["flash", "pipeline", false],
      ],
    );
    assert.equal(jobs[0].outDir, jobs[1].outDir, "selected sample cache is reused by the main run");
    assert.ok(flashTask.logs.some((line) => /OCR 自动档位：选择极速档（flash）/.test(line)));

    const beforeEscalate = jobs.length;
    const standardTask = await runAuto("tsk_auto_standard", "escalate");
    assert.equal(standardTask.status, "done", standardTask.error);
    assert.equal(standardTask.result.autoOcr?.selected, "standard");
    assert.equal(standardTask.result.autoOcr?.trials.length, 3);
    assert.deepEqual(
      standardTask.result.autoOcr?.trials.map((trial) => trial.tier),
      ["flash", "basic", "standard"],
    );
    assert.deepEqual(
      jobs.slice(beforeEscalate).map((job) => [job.tier, job.model, job.sample]),
      [
        ["flash", "pipeline", true],
        ["basic", "pipeline", true],
        ["standard", "vlm", true],
        ["standard", "vlm", false],
      ],
    );
    assert.ok(
      standardTask.logs.some((line) => /OCR 自动采样 极速档（flash）：质量分/.test(line)),
    );
    assert.ok(
      standardTask.logs.some((line) => /极速档（flash）未达阈值/.test(line)),
    );
    assert.ok(
      standardTask.logs.some((line) => /OCR 自动档位：选择标准档（standard）/.test(line)),
    );
    assert.ok(!JSON.stringify(standardTask).includes("engine-secret-token"));
  } finally {
    await sidecar.close();
    await new Promise((resolve) => mockEngine.close(resolve));
  }
});

async function runMineruRescueScenario({ name, taskId, allowStandard }) {
  const jobs = [];
  let mainRuns = 0;
  let cacheRoot = "";
  const writeChunk = (outDir, tag, page, markdown) => {
    const chunkDir = path.join(outDir, "mineru", "chunks", tag);
    fs.mkdirSync(chunkDir, { recursive: true });
    fs.writeFileSync(path.join(chunkDir, "markdown.md"), markdown, "utf8");
    fs.writeFileSync(
      path.join(chunkDir, "_done.json"),
      JSON.stringify({
        content_list: path.join(chunkDir, "content_list.json"),
        origin: null,
        start: page,
        end: page,
        page_list: [page],
      }),
      "utf8",
    );
  };
  const mockEngine = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const send = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw || "{}");
        const args = body.args || {};
        const id = `job-rescue-${jobs.length + 1}`;
        const job = {
          id,
          tier: args.mineruTier,
          pages: args.pages,
          refresh: args.refresh,
          maxPages: args.mineruMaxPages,
          outDir: args.outDir,
          status: "done",
          error: "",
        };
        jobs.push(job);
        cacheRoot = args.outDir;
        if (job.tier === "basic" && job.pages === "") {
          mainRuns += 1;
          if (mainRuns === 1) {
            writeChunk(cacheRoot, "0001-0001", 1, "# 第一页\n\n第一页正文。\n");
            const pendingDir = path.join(cacheRoot, "mineru", "chunks", "0002-0002");
            fs.mkdirSync(pendingDir, { recursive: true });
            fs.writeFileSync(path.join(pendingDir, "chunk.pdf"), "%PDF-1.4\n", "utf8");
            job.status = "failed";
            job.error = "mineru 退出码 1：0002-0002.pdf 失败: Unsupported warp settings";
          } else {
            writeChunk(cacheRoot, "0003-0003", 3, "# 第三页\n\n第三页正文。\n");
            const included = allowStandard
              ? [
                  ["第一页", "第一页正文。", 0],
                  ["第二页", "第二页正文。", 1],
                  ["第三页", "第三页正文。", 2],
                ]
              : [
                  ["第一页", "第一页正文。", 0],
                  ["第三页", "第三页正文。", 2],
                ];
            fs.writeFileSync(
              path.join(cacheRoot, "source_doc.md"),
              included
                .map(([heading, text]) => `# ${heading}\n\n${text}\n`)
                .join("\n"),
              "utf8",
            );
            fs.mkdirSync(path.join(cacheRoot, "mineru"), { recursive: true });
            fs.writeFileSync(
              path.join(cacheRoot, "mineru", "content_list.json"),
              JSON.stringify(
                included.map(([, text, pageIndex]) => ({
                  type: "text",
                  text,
                  page_idx: pageIndex,
                  bbox: [0, 0, 100, 100],
                })),
              ),
              "utf8",
            );
          }
        } else if (job.tier === "standard" && job.pages === "2") {
          if (allowStandard) {
            writeChunk(cacheRoot, "0002-0002", 2, "# 第二页\n\n第二页正文。\n");
          } else {
            job.status = "failed";
            job.error = "standard tier failed";
          }
        } else if (job.tier === "flash" && job.pages === "2") {
          job.status = "failed";
          job.error = "flash tier failed";
        } else {
          job.status = "failed";
          job.error = `unexpected job tier=${job.tier} pages=${job.pages}`;
        }
        send({ jobId: id });
        return;
      }
      if (req.method === "GET" && req.url.startsWith("/v1/jobs/")) {
        const id = req.url.split("/").pop();
        const job = jobs.find((item) => item.id === id);
        send(
          job?.status === "failed"
            ? { status: "failed", error: job.error }
            : { status: "done" },
        );
        return;
      }
      if (req.method === "DELETE" && req.url.startsWith("/v1/jobs/")) {
        send({ ok: true });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const sidecar = await startIsolatedSidecar({
    name,
    mockEnginePort: mockEngine.address().port,
  });
  try {
    const pdfPath = path.join(tempRoot, `${name}.pdf`);
    fs.writeFileSync(pdfPath, multiPageBlankPdf(3));
    const outputDir = path.join(tempRoot, `out-${name}`);
    fs.mkdirSync(outputDir, { recursive: true });
    const created = await sidecar.request("POST", "/v2/tasks", {
      taskId,
      kind: "extract",
      outputDir,
      title: "降级重试测试",
      input: { source: pdfPath, extractMode: "mineru", model: "pipeline" },
    });
    assert.equal(created.status, 202);
    const task = await sidecar.waitTask(taskId);
    return { task, jobs, cacheRoot };
  } finally {
    await sidecar.close();
    await new Promise((resolve) => mockEngine.close(resolve));
  }
}

test("MinerU failed page chunks retry with standard tier and resume the main run", async () => {
  const { task, jobs, cacheRoot } = await runMineruRescueScenario({
    name: "rescue-success",
    taskId: "tsk_rescue_success",
    allowStandard: true,
  });
  assert.equal(task.status, "done", task.error);
  assert.equal(task.result.extractor, "mineru");
  assert.equal(jobs.length, 3);
  assert.equal(jobs[0].tier, "basic");
  assert.equal(jobs[0].pages, "");
  assert.equal(jobs[0].refresh, false);
  assert.equal(jobs[1].tier, "standard");
  assert.equal(jobs[1].pages, "2");
  assert.equal(jobs[1].maxPages, 1);
  assert.equal(jobs[1].refresh, false);
  assert.equal(jobs[1].outDir, cacheRoot);
  assert.equal(jobs[2].tier, "basic");
  assert.equal(jobs[2].pages, "");
  assert.equal(jobs[2].refresh, false);
  assert.match(fs.readFileSync(task.result.markdownPath, "utf8"), /第二页正文/);
  assert.ok(fs.existsSync(task.result.epub));
  assert.ok(task.logs.some((line) => line.includes("改用标准档")));
  assert.equal(task.result.warnings.length, 0);
  assert.ok(!JSON.stringify(task).includes("engine-secret-token"));
});

test("MinerU skips a page chunk only after all fallback tiers fail", async () => {
  const { task, jobs, cacheRoot } = await runMineruRescueScenario({
    name: "rescue-skip",
    taskId: "tsk_rescue_skip",
    allowStandard: false,
  });
  assert.equal(task.status, "done", task.error);
  assert.equal(task.result.extractor, "mineru");
  assert.equal(jobs.length, 4);
  assert.deepEqual(
    jobs.map((job) => job.tier),
    ["basic", "standard", "flash", "basic"],
  );
  assert.equal(jobs[1].pages, "2");
  assert.equal(jobs[2].pages, "2");
  assert.equal(jobs[3].pages, "");
  assert.equal(jobs[3].refresh, false);
  const marker = JSON.parse(
    fs.readFileSync(
      path.join(cacheRoot, "mineru", "chunks", "0002-0002", "_done.json"),
      "utf8",
    ),
  );
  assert.deepEqual(marker.page_list, [2]);
  assert.equal(task.result.warnings.length, 1);
  assert.match(task.result.warnings[0], /第 2 页/);
  assert.match(task.result.warnings[0], /跳过/);
  const markdown = fs.readFileSync(task.result.markdownPath, "utf8");
  assert.match(markdown, /第一页正文/);
  assert.match(markdown, /第三页正文/);
  assert.doesNotMatch(markdown, /第二页正文/);
  assert.ok(fs.existsSync(task.result.epub));
});

test("MinerU wraps bare equation blocks for live preview and final markdown", async () => {
  const equation =
    "\\frac{(14)+(15)+3(16)+2(22)+2(24)+5(25)}{14}=\\frac{294}{14}=21.";
  let outDir = "";
  let finish = false;
  let jobId = "";
  const bareMarkdown = `# 标题\n\n${equation}\n\n正文段落。\n`;
  const contentList = [
    { type: "heading", text: "标题", level: 1, page_idx: 0 },
    { type: "equation", text: equation, page_idx: 0 },
    { type: "text", text: "正文段落。", page_idx: 0 },
  ];
  const mockEngine = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const send = (value) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/v1/jobs") {
        const body = JSON.parse(raw || "{}");
        outDir = body.args.outDir;
        jobId = "job-math-wrap";
        const chunkDir = path.join(outDir, "mineru", "chunks", "0001-0001");
        fs.mkdirSync(chunkDir, { recursive: true });
        fs.writeFileSync(path.join(chunkDir, "markdown.md"), bareMarkdown, "utf8");
        fs.writeFileSync(
          path.join(chunkDir, "content_list.json"),
          JSON.stringify(contentList),
          "utf8",
        );
        fs.writeFileSync(path.join(chunkDir, "_done.json"), "{}", "utf8");
        send({ jobId });
        return;
      }
      if (req.method === "GET" && req.url === `/v1/jobs/${jobId}`) {
        if (!finish) {
          send({ status: "running", label: "running" });
          return;
        }
        fs.writeFileSync(path.join(outDir, "scan_doc.md"), bareMarkdown, "utf8");
        fs.mkdirSync(path.join(outDir, "mineru"), { recursive: true });
        fs.writeFileSync(
          path.join(outDir, "mineru", "content_list.json"),
          JSON.stringify(contentList),
          "utf8",
        );
        send({ status: "done", label: "done" });
        return;
      }
      if (req.method === "DELETE" && req.url.startsWith("/v1/jobs/")) {
        send({ ok: true });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => mockEngine.listen(0, "127.0.0.1", resolve));
  const sidecar = await startIsolatedSidecar({
    name: "math-wrap",
    mockEnginePort: mockEngine.address().port,
  });
  try {
    const pdfPath = path.join(tempRoot, "math-wrap.pdf");
    fs.writeFileSync(pdfPath, minimalBlankPdf());
    const outputDir = path.join(tempRoot, "out-math-wrap");
    fs.mkdirSync(outputDir, { recursive: true });
    const liveFile = path.join(
      outputDir,
      "live-preview",
      "tsk_math_wrap",
      "chapter-001.html",
    );
    const created = await sidecar.request("POST", "/v2/tasks", {
      taskId: "tsk_math_wrap",
      kind: "extract",
      outputDir,
      title: "公式包裹测试",
      input: { source: pdfPath, extractMode: "mineru", model: "pipeline" },
    });
    assert.equal(created.status, 202);
    const deadline = Date.now() + 12_000;
    let liveHtml = "";
    for (;;) {
      if (fs.existsSync(liveFile)) {
        liveHtml = fs.readFileSync(liveFile, "utf8");
        if (liveHtml.includes("<math")) break;
      }
      if (Date.now() > deadline) {
        throw new Error(`math live preview timeout: ${liveHtml}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(liveHtml, /<math\b/);
    assert.doesNotMatch(liveHtml, /\$\$|\\frac/);
    finish = true;
    const task = await sidecar.waitTask("tsk_math_wrap");
    assert.equal(task.status, "done", task.error);
    const markdown = fs.readFileSync(task.result.markdownPath, "utf8");
    assert.match(markdown, /\$\$\n\\frac\{\(14\)/);
    assert.ok(fs.existsSync(task.result.epub));
  } finally {
    await sidecar.close();
    await new Promise((resolve) => mockEngine.close(resolve));
  }
});
