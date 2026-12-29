// End-to-end checks for the desktop shell. EPUB: open, page turn, select text in
// the book iframe, highlight from the popup, verify the store and reading note.
// PDF: open, select text in the pdf.js text layer, highlight, verify the store.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import JSZip from "jszip";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { _electron as electron } from "playwright-core";
import { postprocessQuizLlmHtml } from "../src/main/quiz-llm-page.js";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const repoRoot = path.resolve(appRoot, "../..");
const book = path.resolve(process.argv[2] || path.join(repoRoot, "assets/starter-books/11.epub"));
// Searchable Chinese page, printed from a small zh-CN HTML page with Chrome's
// --print-to-pdf; used by the pinned-pinyin check on fixed-layout pages.
const cjkPdf = path.join(appRoot, "test-fixtures/cjk.pdf");
const appPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error?.message || String(error);
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
}

function writeMinimalPdf(file) {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
  ];
  const stream = "BT /F1 24 Tf 72 700 Td (Hello PDF highlight test) Tj ET";
  objects.push(`4 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`);
  objects.push("5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
  let output = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(output.length);
    output += object;
  }
  const xref = output.length;
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    output += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  fs.writeFileSync(file, output, "latin1");
}

// Three pages with embedded text: a cover, a TOC page carrying an ASCII dual
// row (exercises/answers) and the body page the exercises live on.
function writeTocFixturePdf(file) {
  const stream = (text) => `BT /F1 18 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 9 0 R >> >> >>\nendobj\n",
  ];
  const pushStream = (text) => {
    const body = stream(text);
    objects.push(`${objects.length + 1} 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`);
  };
  const page = (contents) => objects.push(`${objects.length + 1} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contents} 0 R /Resources << /Font << /F1 9 0 R >> >> >>\nendobj\n`);
  pushStream("Cover");
  page(objects.length + 2);
  pushStream("Unit One Calculations .... 1/3");
  page(objects.length + 2);
  pushStream("Unit One Calculations");
  objects.push("9 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
  let output = "%PDF-1.4\n";
  const offsets = [0];
  for (const object of objects) {
    offsets.push(output.length);
    output += object;
  }
  const xref = output.length;
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    output += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  fs.writeFileSync(file, output, "latin1");
}

// Generated TOC persistence: save → reload the app with the same profile → the
// reader prefers the saved list and expands a dual row into 试题/解答 entries;
// clearing it removes the file and the navigation falls back to the outline.
async function runTocScenario() {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-toc-"));
  const fixture = path.join(fixtureDir, "toc.pdf");
  writeTocFixturePdf(fixture);
  const first = await launch(fixture);
  let userData = first.userData;
  try {
    await first.page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(first.page), 30_000);
    const saved = await first.page.evaluate(async () => {
      const view = window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]?.view;
      const file = view?.file;
      if (!file) return null;
      const stat = file.stat || {};
      const stamp = Number.isFinite(stat.mtime) || Number.isFinite(stat.size) ? `${stat.mtime || 0}:${stat.size || 0}` : "";
      const ok = await window.__qbrPlugin.saveGeneratedToc(file.path, {
        stamp,
        entries: [
          { title: "Unit One Calculations", level: 1, page: 1, page2: 3 },
          { title: "Preface", level: 1, page: null, page2: null },
        ],
      });
      const loaded = await window.__qbrPlugin.loadGeneratedToc(file.path, stamp);
      return { ok, stamp, entries: loaded?.entries?.length || 0 };
    });
    if (!saved?.ok || saved.entries !== 2) throw new Error(`generated TOC did not persist: ${JSON.stringify(saved)}`);
    console.log("toc: saved", saved.entries, "entries (stamp", saved.stamp || "none", ")");
  } finally {
    await first.app.close().catch(() => {});
  }
  const second = await launch(fixture, { userData });
  try {
    await second.page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(second.page), 30_000);
    const items = await waitFor("generated TOC applied", () => second.page.evaluate(() => {
      const view = window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]?.view;
      const toc = view?.tocItems || [];
      const exercises = toc.find((item) => (item.label || "").includes("试题"));
      const answers = toc.find((item) => (item.label || "").includes("解答"));
      return exercises && answers ? JSON.stringify({ exercises: exercises.page, answers: answers.page, count: toc.length }) : "";
    }), 20_000);
    const parsed = JSON.parse(items);
    if (parsed.exercises !== 1 || parsed.answers !== 3) throw new Error(`unexpected TOC targets: ${items}`);
    console.log("toc: generated navigation", items);
    const cleared = await second.page.evaluate(async () => {
      const view = window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]?.view;
      const file = view?.file;
      await window.__qbrPlugin.clearGeneratedToc(file.path);
      const stat = file.stat || {};
      const stamp = Number.isFinite(stat.mtime) || Number.isFinite(stat.size) ? `${stat.mtime || 0}:${stat.size || 0}` : "";
      return window.__qbrPlugin.loadGeneratedToc(file.path, stamp);
    });
    if (cleared !== null) throw new Error("clearing the generated TOC did not remove it");
    console.log("toc: cleared back to the original outline");
  } finally {
    await second.app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}

async function launch(target, options = {}) {
  const userData = options.userData || fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-"));
  options.seed?.(userData);
  const app = await electron.launch({
    executablePath: require("electron"),
    args: [".", target],
    cwd: appRoot,
    env: { ...process.env, QBR_USER_DATA: userData, QBR_ENGINE_ROOT: path.join(userData, "engine-root") },
  });
  const page = await app.firstWindow();
  page.on("console", (message) => {
    const text = message.text();
    if (/UV Reader:/.test(text)) console.log("[console]", text.slice(0, 180));
  });
  return { app, page, userData };
}

// Conversations live one file per chat under the book's folder; the host's
// legacy data/chat directory still holds conversations without a book.
function allStoredChats(userData) {
  const chats = [];
  const readingRoot = path.join(userData, "library", "plugin", "reading");
  try {
    const index = JSON.parse(fs.readFileSync(path.join(readingRoot, "index.json"), "utf8"));
    for (const entry of Object.values(index?.books || {})) {
      const dir = path.join(readingRoot, entry.folder, "chats");
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const payload = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
          if (payload?.data?.id) chats.push(payload.data);
        } catch { /* skip a damaged chat file */ }
      }
    }
  } catch { /* no per-book index yet */ }
  const legacyDir = path.join(userData, "data", "chat");
  if (fs.existsSync(legacyDir)) {
    for (const name of fs.readdirSync(legacyDir)) {
      if (!name.endsWith(".json") || name === "index.json") continue;
      try {
        const chat = JSON.parse(fs.readFileSync(path.join(legacyDir, name), "utf8"));
        if (chat?.id) chats.push(chat);
      } catch { /* skip unreadable chat files */ }
    }
  }
  return chats;
}

function readStoredChats(userData, bookKey) {
  const legacy = allStoredChats(userData).filter((chat) => (chat.bookPath || "") === bookKey);
  if (legacy.length) return legacy;
  return allStoredChats(userData).filter((chat) => !chat.bookPath);
}

// Find the user turn that carried an attachment.
function chatTurnWithAttachment(userData) {
  for (const chat of allStoredChats(userData)) {
    const turn = (chat.turns || []).find((item) => item.role === "user" && Array.isArray(item.attachments) && item.attachments.length);
    if (turn) return turn;
  }
  return null;
}

// Every stored turn across all chat files.
function storedChatTurns(userData) {
  return allStoredChats(userData).flatMap((chat) => chat.turns || []);
}

function startMockAi(options = {}) {
  const state = {
    requests: 0,
    auth: "",
    // Capability probes read these live, so a scenario can flip them between
    // checks without restarting the server.
    vision: options.vision !== false,
    tools: options.tools !== false,
    probeDigit: options.probeDigit || "7",
    sawImage: false,
    sawTools: false,
    imageRequests: 0,
    lastUserText: "",
    webSearchCalled: false,
  };
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      state.requests += 1;
      state.auth = request.headers.authorization || "";
      let payload = {};
      try {
        payload = JSON.parse(body || "{}");
      } catch {}
      const cors = { "Access-Control-Allow-Origin": "*" };
      const hasImage = Array.isArray(payload.messages) && payload.messages.some(
        (message) => Array.isArray(message?.content)
          && message.content.some((part) => part?.type === "image_url"),
      );
      const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
      const lastMessage = Array.isArray(payload.messages) ? payload.messages.at(-1) : null;
      const lastRole = String(lastMessage?.role || "");
      const lastText = typeof lastMessage?.content === "string" ? lastMessage.content : "";
      // A real chat with tools: the reader marks the message, the mock asks for
      // a search, and the round after the tool result answers.
      const wantsTool = hasTools && lastRole === "user" && lastText.includes("工具") && !lastText.includes("probe_number");
      const wantsWebSearch = hasTools && lastRole === "user" && lastText.includes("WEB SEARCH") && !lastText.includes("probe_number");
      const afterTool = hasTools && lastRole === "tool";
      if (lastRole === "user" && lastText) state.lastUserText = lastText;
      if (hasImage) { state.sawImage = true; state.imageRequests += 1; }
      if (hasTools) state.sawTools = true;
      if (hasImage && !state.vision) {
        response.writeHead(400, { ...cors, "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "this model does not support image input" } }));
        return;
      }
      if (hasTools && !state.tools) {
        response.writeHead(400, { ...cors, "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "tools are not supported by this endpoint" } }));
        return;
      }
      // pi collects even `completeSimple` through the streaming API, so the
      // probe answers must be delivered as SSE.
      const sse = (events, { streamed = false } = {}) => {
        response.writeHead(200, { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        const write = (data) => response.write(`data: ${JSON.stringify(data)}\n\n`);
        if (streamed) {
          let index = 0;
          const timer = setInterval(() => {
            if (index < events.length) write(events[index++]);
            else {
              clearInterval(timer);
              response.write("data: [DONE]\n\n");
              response.end();
            }
          }, 30);
          return;
        }
        for (const event of events) write(event);
        response.write("data: [DONE]\n\n");
        response.end();
      };
      const json = (body) => {
        response.writeHead(200, { ...cors, "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
      };
      // Only the message that itself carries an image gets the digit; an image
      // sitting in history must not hijack a later text turn.
      const lastHasImage = Array.isArray(lastMessage?.content)
        && lastMessage.content.some((part) => part?.type === "image_url");
      if (lastHasImage && !payload.stream) {
        json({ choices: [{ message: { content: state.probeDigit } }] });
        return;
      }
      if (lastHasImage) {
        sse([{ choices: [{ delta: { content: state.probeDigit } }] }]);
        return;
      }
      if (wantsWebSearch) {
        state.webSearchCalled = true;
        sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_web_search", type: "function", function: { name: "web_search", arguments: "" } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ query: "DeepSeek V4" }) } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]);
        return;
      }
      if (wantsTool) {
        sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_search", type: "function", function: { name: "search_book", arguments: "" } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ query: "Alice" }) } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]);
        return;
      }
      if (afterTool) {
        sse([{ choices: [{ delta: { content: state.webSearchCalled ? "MOCK WEB SEARCH ANSWER" : "MOCK TOOL ANSWER" } }] }]);
        return;
      }
      // The probe asks for probe_number by name; the tool loop scenario marks
      // its own message instead.
      const probeRequest = hasTools && lastText.includes("probe_number");
      if (probeRequest && !payload.stream) {
        json({
          choices: [{
            message: {
              content: "",
              tool_calls: [{ id: "call_probe", type: "function", function: { name: "probe_number", arguments: JSON.stringify({ n: 7 }) } }],
            },
          }],
        });
        return;
      }
      if (probeRequest) {
        sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_probe", type: "function", function: { name: "probe_number", arguments: "" } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ n: 7 }) } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]);
        return;
      }
      // Workshop AI cleanup shares EbookCraft's extraction-repair JSON protocol.
      if (lastText.includes("待检查与修复文本块")) {
        const content = JSON.stringify({
          operations: [{
            op: "replace_text",
            blockId: "b1",
            quote: "错字淂问题",
            replacement: "错字的问题",
            reason: "OCR 形近字",
          }],
          warnings: [],
        });
        if (payload.stream) {
          sse([{ choices: [{ delta: { content } }] }]);
        } else {
          json({ choices: [{ message: { content } }] });
        }
        return;
      }
      if (payload.stream) {
        // A marked message streams a LaTeX answer so the desktop can prove it
        // typesets formulas instead of showing raw TeX.
        const chunks = lastText.includes("MATH QUESTION")
          ? ["答案：", "前面已证 $\\mathrm{Re}(f,g) \\leq \\frac{1}{2}$。"]
          : ["MOCK ", "STREAM ", "ANSWER"];
        sse(chunks.map((content) => ({ choices: [{ delta: { content } }] })), { streamed: true });
      } else {
        json({ choices: [{ message: { content: "MOCK CONNECTION OK" } }] });
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port }));
  });
}

function startMockWebSearch() {
  const state = { requests: 0, auth: "", path: "", body: null };
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      state.requests += 1;
      state.auth = request.headers.authorization || "";
      state.path = request.url || "";
      try { state.body = JSON.parse(body || "{}"); } catch { state.body = null; }
      const cors = { "Access-Control-Allow-Origin": "*" };
      if (request.url === "/v1/tools/search") {
        response.writeHead(200, { ...cors, "Content-Type": "application/json" });
        response.end(JSON.stringify({
          results: [{
            title: "DeepSeek V4 搜索测试",
            url: "https://example.com/deepseek-v4",
            snippet: "测试摘要",
            summary: "这是 DeepSeek Search 的 E2E 测试结果。",
            site_name: "Example",
            date: "2026-01-01",
            authority: 3,
            rerank_score: 2.5,
          }],
        }));
        return;
      }
      response.writeHead(404, { ...cors, "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "not found" } }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port }));
  });
}

function readerReady(page) {
  return page.evaluate(() => {
    const view = window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]?.view;
    return Boolean(view?.engine?.currentLocation?.() || view?.pager?.total > 0);
  });
}

// Books opened from outside the library are copied into the vault by the shell,
// so the reader's book key is the vault-relative path, not the launched path.
async function currentBookKey(page) {
  return await waitFor("book key", () => page.evaluate(() => {
    const view = window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]?.view;
    return view?.file?.path || "";
  }), 20_000);
}

// Highlights now live in per-book folders (with the legacy global file as the
// archived fallback), so read whichever layout is authoritative.
function readStoredHighlights(userData, bookKey) {
  const pluginDir = path.join(userData, "library", "plugin");
  try {
    const index = JSON.parse(fs.readFileSync(path.join(pluginDir, "reading", "index.json"), "utf8"));
    const folder = index?.books?.[bookKey]?.folder;
    if (folder) {
      const file = path.join(pluginDir, "reading", folder, "highlights.json");
      if (fs.existsSync(file)) {
        const payload = JSON.parse(fs.readFileSync(file, "utf8"));
        if (Array.isArray(payload?.data)) return payload.data;
      }
    }
  } catch { /* fall through to the legacy files */ }
  for (const name of ["reading-highlights.json", "reading-highlights.legacy.json"]) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(pluginDir, name), "utf8"));
      if (Array.isArray(data?.[bookKey])) return data[bookKey];
    } catch { /* try the next file */ }
  }
  return null;
}

function readStoredMarks(userData, bookKey) {
  const pluginDir = path.join(userData, "library", "plugin");
  try {
    const index = JSON.parse(fs.readFileSync(path.join(pluginDir, "reading", "index.json"), "utf8"));
    const folder = index?.books?.[bookKey]?.folder;
    if (folder) {
      const file = path.join(pluginDir, "reading", folder, "marks.json");
      if (fs.existsSync(file)) {
        const payload = JSON.parse(fs.readFileSync(file, "utf8"));
        if (Array.isArray(payload?.data)) return payload.data;
      }
    }
  } catch { /* fall through to the legacy settings copy */ }
  return null;
}

function readStoredDraft(userData, bookKey) {
  const pluginDir = path.join(userData, "library", "plugin");
  try {
    const index = JSON.parse(fs.readFileSync(path.join(pluginDir, "reading", "index.json"), "utf8"));
    const folder = index?.books?.[bookKey]?.folder;
    if (folder) {
      const file = path.join(pluginDir, "reading", folder, "drafts.json");
      if (fs.existsSync(file)) {
        const payload = JSON.parse(fs.readFileSync(file, "utf8"));
        return payload?.data?.text ? payload.data : null;
      }
    }
  } catch { /* fall through to the legacy file */ }
  try {
    const legacy = JSON.parse(fs.readFileSync(path.join(pluginDir, "ai-drafts.json"), "utf8"));
    return legacy?.[bookKey]?.text ? legacy[bookKey] : null;
  } catch {
    return null;
  }
}

async function highlightFromPopup(page, userData, bookKey, expected) {
  await waitFor("highlight popup", () => page.evaluate(() => {
    const view = window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]?.view;
    return view?.hlPopup?.classList.contains("qiaomu-reader-hl-popup-on") ? "on" : "";
  }), 15_000);
  // One click highlights with the current colour; the palette is the held /
  // ArrowDown path and is exercised by its own step.
  await page.click(".qiaomu-reader-hl-highlight");
  const stored = await waitFor("stored highlight", () => {
    const list = readStoredHighlights(userData, bookKey);
    return list?.length ? list : "";
  });
  if (expected.cfi !== undefined) {
    if (expected.cfi) {
      if (!stored[0].cfi) throw new Error("expected a CFI highlight");
    } else if (stored[0].cfi) {
      throw new Error("expected a block-anchored highlight");
    }
  }
  return stored[0];
}

// Selects a visible passage inside the book iframe and waits for the highlight
// popup, returning the selected text.
async function selectPassage(page) {
  return waitFor("highlightable selection", async () => {
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      try {
        const text = await frame.evaluate(() => {
          const frameRect = document.defaultView?.frameElement?.getBoundingClientRect();
          if (!frameRect || frameRect.width < 50 || frameRect.height < 50) return "";
          const nodes = [...document.querySelectorAll("p, h1, h2, h3, blockquote, li")].filter((el) => {
            const length = el.textContent.trim().length;
            if (length <= 30 || length >= 400) return false;
            const rect = el.getBoundingClientRect();
            const inViewport = rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
            return rect.width > 0 && rect.height > 0 && inViewport;
          });
          const el = nodes[0];
          if (!el) return "";
          const range = document.createRange();
          range.selectNodeContents(el);
          const selection = document.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
          el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
          return selection.toString().replace(/\s+/g, " ").trim();
        });
        if (!text) continue;
        await sleep(300);
        const popupOn = await page.evaluate(() => {
          const view = window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]?.view;
          return view?.hlPopup?.classList.contains("qiaomu-reader-hl-popup-on");
        });
        if (popupOn) return text;
      } catch {}
    }
    return "";
  }, 25_000);
}

function clickTopButton(page, label) {
  return page.evaluate((text) => {
    const buttons = [...document.querySelectorAll(".qiaomu-reader-top .qiaomu-reader-ibtn")];
    const target = buttons.find((button) => {
      const labelEl = document.getElementById(button.getAttribute("aria-labelledby") || "");
      return (labelEl?.textContent || "").includes(text);
    });
    target?.click();
    return Boolean(target);
  }, label);
}

async function wheelInBook(page, deltaY) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const sent = await frame.evaluate((delta) => {
        const frameRect = document.defaultView?.frameElement?.getBoundingClientRect();
        if (!frameRect || frameRect.width < 50 || frameRect.height < 50) return false;
        const x = document.documentElement.clientWidth / 2;
        const y = document.documentElement.clientHeight / 2;
        const target = document.elementFromPoint(x, y) || document.body;
        target.dispatchEvent(new WheelEvent("wheel", { deltaY: delta, bubbles: true, cancelable: true }));
        return true;
      }, deltaY);
      if (sent) return true;
    } catch {}
  }
  return false;
}

async function runEbookScenario() {
  const { app, page, userData } = await launch(book);
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    const bookKey = await currentBookKey(page);
    console.log("epub: reader ready");

    // Toolbar: reading actions only — no note or reset-timer buttons — and the
    // search button last with its own box that searches on Enter.
    const tray = await page.evaluate(() => {
      // Quiet UI turns aria-label into a hidden sibling referenced by
      // aria-labelledby, so read the accessible name from either.
      const nameOf = (el) => {
        const id = el.getAttribute("aria-labelledby");
        const label = id ? el.ownerDocument.getElementById(id) : null;
        return (label?.textContent || el.getAttribute("aria-label") || "").trim();
      };
      const top = document.querySelector(".qiaomu-reader-top");
      const buttons = [...top.querySelectorAll(".qiaomu-reader-ibtn")];
      const right = top.querySelector(".qiaomu-reader-top-right");
      // Quiet UI appends hidden label spans inside the tray; skip them.
      const groups = [...(right?.children || [])].filter((el) => !el.classList.contains("qiaomu-reader-a11y-label"));
      return {
        labels: buttons.map(nameOf),
        lastCls: String(groups.at(-1)?.className || ""),
        hasBox: Boolean(top.querySelector(".qiaomu-reader-top-find")),
        boxBeforeSearch: (() => {
          const box = top.querySelector(".qiaomu-reader-top-find");
          const next = box?.nextElementSibling;
          return Boolean(next && next.classList.contains("qiaomu-reader-ibtn"));
        })(),
      };
    });
    if (!tray.labels.includes("本书阅读笔记")) throw new Error("the reading-note button is missing from the tray");
    if (tray.labels.includes("重置计时器")) throw new Error("the reset-timer button is still in the tray");
    if (!tray.hasBox) throw new Error("the toolbar search box is missing");
    if (!tray.boxBeforeSearch) throw new Error("the search button should follow its box");
    if (!/qiaomu-reader-pdf-zoom-control/.test(tray.lastCls)) {
      throw new Error(`the PDF zoom control should be the last toolbar group: ${JSON.stringify(tray)}`);
    }
    await page.fill(".qiaomu-reader-top-find", "Alice");
    await page.press(".qiaomu-reader-top-find", "Enter");
    const toolbarHits = await waitFor("toolbar search results", () => page.evaluate(() => {
      const panel = document.querySelector(".qiaomu-reader-find-panel");
      const items = document.querySelectorAll(".qiaomu-reader-find-item").length;
      return panel?.classList.contains("qiaomu-reader-panel-open") && items > 0 ? String(items) : "";
    }), 20_000);
    // The results card hangs below the toolbar, directly under the search box.
    const findCard = await page.evaluate(() => {
      const panel = document.querySelector(".qiaomu-reader-find-panel");
      const top = document.querySelector(".qiaomu-reader-top");
      const box = document.querySelector(".qiaomu-reader-top-find");
      if (!panel || !top || !box) return null;
      const card = panel.getBoundingClientRect();
      const bar = top.getBoundingClientRect();
      const input = box.getBoundingClientRect();
      return {
        below: Math.round(card.top - bar.bottom),
        leftGap: Math.round(card.left - input.left),
        width: Math.round(card.width),
      };
    });
    if (!findCard || findCard.below < -6 || findCard.below > 12) {
      throw new Error(`the search panel should hang right under the toolbar: ${JSON.stringify(findCard)}`);
    }
    if (Math.abs(findCard.leftGap) > 14) {
      throw new Error(`the search panel should hang under the search box: ${JSON.stringify(findCard)}`);
    }
    console.log("epub: toolbar search from the box found", toolbarHits, "results; card", JSON.stringify(findCard));
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.closePanel?.());

    const locationOf = () => page.evaluate(() => JSON.stringify(
      window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.engine.currentLocation(),
    ));
    const before = await locationOf();
    await page.click(".qiaomu-reader-area", { position: { x: 24, y: 24 } });
    const after = await waitFor("page turn", async () => {
      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press("ArrowRight");
      await sleep(500);
      const current = await locationOf();
      return current !== before ? current : "";
    }, 15_000);
    console.log("epub: page turn ok", after.slice(0, 80));

    const beforeWheel = await locationOf();
    const afterWheel = await waitFor("wheel page turn", async () => {
      await wheelInBook(page, 160);
      await sleep(700);
      const current = await locationOf();
      return current !== beforeWheel ? current : "";
    }, 15_000);
    console.log("epub: wheel page turn ok", afterWheel.slice(0, 80));

    assert.equal(await clickTopButton(page, "阅读设置"), true);
    await page.waitForSelector(".modal-container.mod-open .modal-close-button", { timeout: 10_000 });
    await page.click(".modal-container.mod-open .modal-close-button");
    await waitFor("settings modal closed", () => page.evaluate(() => !document.querySelector(".modal-container.mod-open")), 8_000);
    console.log("epub: reading settings modal opens and closes");

    assert.equal(await clickTopButton(page, "适合页面"), true);
    await waitFor("fit page applied", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const pressed = view?.fitBtn?.getAttribute("aria-pressed");
      const marked = view?.contentEl?.classList.contains("qiaomu-reader-fit-page");
      return view?.plugin?.settings?.fitPage === true && pressed === "true" && marked ? "ok" : "";
    }), 10_000);
    console.log("epub: fit page toggles the reader layout");

    assert.equal(await clickTopButton(page, "目录"), true);
    await page.waitForSelector(".qbr-toc-panel", { timeout: 15_000 });
    const tocItems = await waitFor("toc panel on the left", () => page.evaluate(() => {
      const reader = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const toc = window.__qbrApp.workspace.getLeavesOfType("qbr-toc")[0]?.view;
      const items = toc?.contentEl?.querySelectorAll(".qbr-toc-item").length || 0;
      const readerVisible = Boolean(reader && !reader.containerEl.hidden);
      const tocVisible = Boolean(toc && !toc.containerEl.hidden && !window.__qbrApp.workspace.leftSplit.collapsed);
      return readerVisible && tocVisible && items ? String(items) : "";
    }), 15_000);
    console.log("epub: toc panel opens on the left", tocItems, "items");
    await waitFor("toc button pressed", () => page.evaluate(() => {
      const btn = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.tocBtn;
      return btn?.classList.contains("qiaomu-reader-ibtn-on") && btn?.getAttribute("aria-expanded") === "true" ? "ok" : "";
    }), 8_000);
    const tocPressedStyle = await page.evaluate(() => {
      const btn = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.tocBtn;
      if (!btn) return null;
      const style = getComputedStyle(btn);
      return { background: style.backgroundColor, shadow: style.boxShadow, color: style.color };
    });
    if (!tocPressedStyle || tocPressedStyle.background === "rgba(0, 0, 0, 0)" || tocPressedStyle.shadow === "none") {
      throw new Error(`the pressed TOC button should paint a pressed state: ${JSON.stringify(tocPressedStyle)}`);
    }
    console.log("epub: toc button pressed style", JSON.stringify(tocPressedStyle));
    const tocHeader = await page.evaluate(() => {
      const head = document.querySelector(".qbr-toc-panel .qbr-panel-head");
      const title = head?.querySelector(".qbr-panel-title");
      const close = head?.querySelector(".qbr-panel-actions button svg");
      return { title: title?.textContent || "", iconClose: Boolean(close) };
    });
    if (tocHeader.title !== "目录") throw new Error(`unexpected contents title: ${tocHeader.title}`);
    if (!tocHeader.iconClose) throw new Error("the toc close control must be an icon button");
    await page.evaluate(() => {
      const toc = window.__qbrApp.workspace.getLeavesOfType("qbr-toc")[0];
      toc?.view?.contentEl?.querySelector(".qbr-panel-actions button")?.click();
    });
    await waitFor("toc panel closed", () => page.evaluate(() => !window.__qbrApp.workspace.getLeavesOfType("qbr-toc").length), 8_000);
    await waitFor("toc button released", () => page.evaluate(() => {
      const btn = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.tocBtn;
      return btn && !btn.classList.contains("qiaomu-reader-ibtn-on") && btn.getAttribute("aria-expanded") === "false" ? "ok" : "";
    }), 8_000);

    // The book note left the tray: the book's own menus (library card, mobile
    // overflow) open it, and it still opens beside the reader.
    await page.evaluate(async () => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      const plugin = view.plugin;
      const note = await plugin.createBookNote(view.file, view.file.basename, "notes");
      await plugin.app.vault.modify(note, "# 阅读笔记\n\nE2E-NOTE-BODY");
      await plugin.app.qbrDesktopOpenNote?.(note, plugin);
    });
    await page.waitForSelector(".qbr-note-panel", { timeout: 15_000 });
    const notePanel = await waitFor("note panel beside the reader", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const note = window.__qbrApp.workspace.getLeavesOfType("qbr-note")[0]?.view;
      const body = note?.contentEl?.querySelector(".qbr-note-body");
      if (!view || view.containerEl.hidden || !note || note.containerEl.hidden || !body) return "";
      if (body.querySelector(".qbr-note-empty")) return "";
      return (body.textContent || "").includes("E2E-NOTE-BODY") ? body.textContent.length : "";
    }), 15_000);
    console.log("epub: note panel opens beside the reader", notePanel, "chars");
    await page.evaluate(() => {
      const note = window.__qbrApp.workspace.getLeavesOfType("qbr-note")[0];
      note?.view?.contentEl?.querySelector(".qbr-note-actions button:last-child")?.click();
    });
    await waitFor("note panel closed", () => page.evaluate(() => !window.__qbrApp.workspace.getLeavesOfType("qbr-note").length), 8_000);

    // The main tray owns the reading-note entry now. Reopening must render the
    // existing file immediately, not the empty placeholder until refresh.
    const noteButtonReady = await page.evaluate(() => {
      const top = document.querySelector(".qiaomu-reader-top");
      const nameOf = (el) => {
        const id = el.getAttribute("aria-labelledby");
        const label = id ? el.ownerDocument.getElementById(id) : null;
        return (label?.textContent || el.getAttribute("aria-label") || "").trim();
      };
      const buttons = [...top.querySelectorAll(".qiaomu-reader-ibtn")];
      const labels = buttons.map(nameOf);
      const button = buttons.find((el) => nameOf(el).includes("阅读笔记"));
      button?.click();
      return { found: Boolean(button), labels };
    });
    if (!noteButtonReady.found) {
      throw new Error(`the reading-note tray button is missing: ${JSON.stringify(noteButtonReady.labels)}`);
    }
    await page.waitForSelector(".qbr-note-panel", { timeout: 15_000 });
    const noteReopened = await waitFor("note panel reopened with content", () => page.evaluate(() => {
      const note = window.__qbrApp.workspace.getLeavesOfType("qbr-note")[0]?.view;
      const body = note?.contentEl?.querySelector(".qbr-note-body");
      if (!body || body.querySelector(".qbr-note-empty")) return "";
      return (body.textContent || "").includes("E2E-NOTE-BODY") ? "ok" : "";
    }), 15_000);
    console.log("epub: reading-note tray button reopened", noteReopened);
    const editStarted = await page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-note-actions button")]
        .find((item) => item.textContent === "编辑");
      button?.click();
      return Boolean(button);
    });
    if (!editStarted) throw new Error("the note editor entry is missing");
    await page.waitForSelector(".qbr-note-editor", { timeout: 10_000 });
    await page.evaluate(() => {
      const editor = document.querySelector(".qbr-note-editor");
      editor.value = `${editor.value}\n\nEDITOR-MARKER`;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await waitFor("note autosaved", () => page.evaluate(
      () => document.querySelector(".qbr-note-save-status")?.textContent === "已保存" ? "ok" : ""), 10_000);
    await page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-note-actions button")]
        .find((item) => item.textContent === "预览");
      button?.click();
    });
    const previewed = await waitFor("note preview after editing", () => page.evaluate(
      () => (document.querySelector(".qbr-note-body")?.textContent || "").includes("EDITOR-MARKER") ? "ok" : ""), 10_000);
    console.log("epub: note editor autosaved and previewed", previewed);
    await page.evaluate(() => {
      const note = window.__qbrApp.workspace.getLeavesOfType("qbr-note")[0];
      note?.view?.contentEl?.querySelector(".qbr-note-actions button:last-child")?.click();
    });
    await waitFor("note panel closed again", () => page.evaluate(() => !window.__qbrApp.workspace.getLeavesOfType("qbr-note").length), 8_000);

    // A standalone note is linked from the reading note with [[...]]. In the
    // desktop app that link must open the standalone note in the note panel.
    const standalone = await page.evaluate(async () => {
      const plugin = window.__qbrPlugin;
      const reader = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const notePath = plugin.settings.bookNoteLinks?.[reader?.file?.path] || "";
      const note = plugin.app.vault.getAbstractFileByPath(notePath);
      if (!note) return { error: `book note is missing: ${notePath}` };
      const target = await plugin.app.vault.create("notes/Standalone.md", "# Standalone\n\nSTANDALONE-BODY");
      await plugin.app.vault.process(note, (text) => `${text.replace(/\s*$/, "")}\n\n- [[${target.basename}]]\n`);
      await plugin.app.qbrDesktopOpenNote?.(note, plugin);
      return { note: note.path, target: target.path };
    });
    if (standalone.error) throw new Error(standalone.error);
    await page.waitForSelector("a.qbr-wikilink[data-wikilink='Standalone']", { timeout: 15_000 });
    await page.click("a.qbr-wikilink[data-wikilink='Standalone']");
    const standaloneOpened = await waitFor("standalone note opened from wikilink", () => page.evaluate(() => {
      const note = window.__qbrApp.workspace.getLeavesOfType("qbr-note")[0]?.view;
      const body = note?.contentEl?.querySelector(".qbr-note-body");
      if (!body || body.querySelector(".qbr-note-empty")) return "";
      return (body.textContent || "").includes("STANDALONE-BODY") ? body.textContent.length : "";
    }), 15_000);
    console.log("epub: standalone wikilink opened", standaloneOpened, "chars", standalone.target);
    await page.evaluate(() => {
      const note = window.__qbrApp.workspace.getLeavesOfType("qbr-note")[0];
      note?.view?.contentEl?.querySelector(".qbr-note-actions button:last-child")?.click();
    });
    await waitFor("standalone note closed", () => page.evaluate(() => !window.__qbrApp.workspace.getLeavesOfType("qbr-note").length), 8_000);

    const selected = await selectPassage(page);
    console.log("epub: selected", selected.slice(0, 40));

    // The palette opens from the highlight button (ArrowDown or a held press);
    // a missing port leaves the trigger dead and this step times out. Swatches
    // carry no repeated colour names.
    await page.focus(".qiaomu-reader-hl-highlight");
    await page.keyboard.press("ArrowDown");
    const colorOptions = await waitFor("highlight color dropdown", () => page.evaluate(() => {
      const options = [...document.querySelectorAll(".qiaomu-reader-color-dropdown .qiaomu-reader-color-option")];
      if (options.length < 3) return "";
      const swatches = options.map((option) => option.querySelector(".qiaomu-reader-color-swatch")?.getAttribute("style") || "");
      const unlabeled = options.filter((option) => !option.textContent.trim()).length;
      return swatches.every(Boolean) && unlabeled === options.length ? swatches : "";
    }), 8_000);
    const checked = await page.evaluate(() => [...document.querySelectorAll(".qiaomu-reader-color-dropdown .qiaomu-reader-color-option")].filter((option) => option.getAttribute("aria-checked") === "true").length);
    if (checked !== 1) throw new Error(`expected exactly one checked color, saw ${checked}`);
    await page.keyboard.press("Escape");
    await waitFor("color dropdown closed", () => page.evaluate(() => !document.querySelector(".qiaomu-reader-color-dropdown")), 5_000);
    console.log("epub: highlight swatch palette ready", colorOptions.length, "swatches");

    const stored = await highlightFromPopup(page, userData, bookKey, { cfi: true });
    console.log("epub: highlight stored", stored.id, stored.color);

    // Reading-position bookmarks follow their book's folder too.
    await page.evaluate(() => {
      const plugin = window.__qbrPlugin;
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      const cfi = view.engine?.currentLocation()?.cfi;
      if (!cfi) return;
      plugin.settings.locationMarks = [...(plugin.settings.locationMarks || []), {
        id: "e2e-location-mark", bookPath: view.file.path, title: "E2E 位置", excerpt: "", anchor: { cfi },
      }];
    });
    await page.evaluate(() => window.__qbrPlugin.saveLocationMarks());
    const marks = await waitFor("bookmark stored in the book folder", () => readStoredMarks(userData, bookKey) || "", 10_000);
    if (!marks.some((mark) => mark.id === "e2e-location-mark")) {
      throw new Error(`the bookmark did not reach the book folder: ${JSON.stringify(marks).slice(0, 160)}`);
    }
    console.log("epub: bookmark stored in the book folder");

    // The undo toast must follow the passage, not sit at the page bottom.
    const placedToast = await waitFor("placed highlight toast", () => page.evaluate(() => {
      const el = document.querySelector(".qiaomu-reader-selection-feedback");
      return el?.style.top && el.style.bottom === "auto" ? el.style.top : "";
    }), 8_000);
    console.log("epub: undo toast follows the passage", placedToast);
    if (!(await tapTextInFrames(page, selected.slice(0, 6)))) throw new Error("could not tap the page to dismiss the toast");
    await waitFor("toast dismissed by tapping the page", () => page.evaluate(
      () => !document.querySelector(".qiaomu-reader-selection-feedback")), 8_000);
    console.log("epub: tapping the page dismissed the undo toast");

    // Clicking a stored highlight reopens its toolbar: the engine emits
    // show-annotation and the view routes it back into the highlight popup.
    // The selection is text-level on purpose — an element-content range
    // collapses into a CFI without client rects, which the overlay cannot
    // hit-test.
    const clickText = await waitFor("text-level selection", async () => {
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
          const text = await frame.evaluate(() => {
            const frameRect = document.defaultView?.frameElement?.getBoundingClientRect();
            if (!frameRect || frameRect.width < 50 || frameRect.height < 50) return "";
            const el = [...document.querySelectorAll("p")].find((node) => {
              const rect = node.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight
                && node.textContent.trim().length > 40;
            });
            if (!el) return "";
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            const node = walker.nextNode();
            if (!node) return "";
            const range = document.createRange();
            range.setStart(node, 0);
            range.setEnd(node, Math.min(14, node.textContent.length));
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
            node.parentElement.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
            return selection.toString().replace(/\s+/g, " ").trim();
          });
          if (text) { await sleep(300); return text; }
        } catch {}
      }
      return "";
    }, 15_000);
    await waitFor("highlight popup for the click test", () => page.evaluate(
      () => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.hlPopup?.classList.contains("qiaomu-reader-hl-popup-on")), 10_000);
    await page.click(".qiaomu-reader-hl-highlight");
    const clickNeedle = clickText.slice(0, 6);
    const clickedHl = await waitFor("click-test highlight stored", () => page.evaluate((needle) => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      const hit = view.plugin.getHighlights(view.file.path).find((hl) => hl.cfi && hl.text?.includes(needle));
      return hit ? { id: hit.id } : "";
    }, clickNeedle), 10_000);
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view._hideHlPopup());
    await clearSelectionInFrames(page);
    if (!(await clickTextInFrames(page, clickNeedle))) throw new Error("could not click the stored highlight");
    await waitFor("highlight toolbar reopened", () => page.evaluate((id) => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      return view._editHlId === id && view.hlPopup.classList.contains("qiaomu-reader-hl-popup-on");
    }, clickedHl.id), 10_000);
    console.log("epub: clicking the highlight reopened its toolbar");

    // The reopened highlight also offers the undo toast again: undo removes it,
    // and the follow-up toast puts it back.
    const undoToast = await waitFor("undo toast for the clicked highlight", () => page.evaluate(() => {
      const el = document.querySelector(".qiaomu-reader-selection-feedback");
      return el?.style.top ? el.textContent : "";
    }), 8_000);
    await page.click(".qiaomu-reader-selection-feedback button");
    await waitFor("highlight removed by the undo toast", () => page.evaluate((id) => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      return view.plugin.getHighlights(view.file.path).every((hl) => hl.id !== id);
    }, clickedHl.id), 8_000);
    await page.click(".qiaomu-reader-selection-feedback button");
    await waitFor("highlight restored by the second undo", () => page.evaluate((id) => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      return view.plugin.getHighlights(view.file.path).some((hl) => hl.id === id);
    }, clickedHl.id), 8_000);
    console.log("epub: the undo toast removed and restored the highlight", undoToast.slice(0, 8));
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view._hideHlPopup());

    // The highlights list docks beside the pages and its divider drags.
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.togglePanel("highlights"));
    const dock = await waitFor("docked highlights panel", () => page.evaluate(() => {
      const body = document.querySelector(".qiaomu-reader-body");
      const panel = document.querySelector(".qiaomu-reader-hl-dock");
      if (!body?.classList.contains("qiaomu-reader-hl-open") || !panel) return "";
      return { width: Math.round(panel.getBoundingClientRect().width), items: document.querySelectorAll(".qiaomu-reader-hl-item").length };
    }), 10_000);
    if (dock.items < 1) throw new Error("the docked list should hold the stored highlight");
    const handle = await page.evaluate(() => {
      const rect = document.querySelector(".qiaomu-reader-splitter-hl").getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + 60 };
    });
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(handle.x - 20, handle.y, { steps: 4 });
    // With the button still held the divider follows the pointer and the reader
    // holds its reflow (no blur veil, no re-pagination frame by frame).
    const dragging = await waitFor("divider following the held pointer", () => page.evaluate((before) => {
      const html = document.documentElement;
      const panel = document.querySelector(".qiaomu-reader-hl-dock");
      const width = panel ? Math.round(panel.getBoundingClientRect().width) : 0;
      if (!html.classList.contains("qbr-split-dragging") || width < before + 8) return "";
      if (document.querySelector(".qiaomu-reader-relayouting")) return "";
      return String(width);
    }, dock.width), 5_000);
    console.log("epub: divider followed the held pointer to", dragging, "px with the reflow held");
    await page.mouse.move(handle.x - 40, handle.y, { steps: 6 });
    await page.mouse.up();
    await waitFor("divider drag released", () => page.evaluate(
      () => !document.documentElement.classList.contains("qbr-split-dragging")), 5_000);
    const widened = await waitFor("wider highlights dock", () => page.evaluate((before) => {
      const panel = document.querySelector(".qiaomu-reader-hl-dock");
      const width = panel ? Math.round(panel.getBoundingClientRect().width) : 0;
      return width > before + 20 ? String(width) : "";
    }, dock.width), 8_000);
    console.log("epub: docked highlights panel", dock.items, "items, width", dock.width, "->", widened);
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.togglePanel("highlights"));

    // A search hit in a section that was not rendered when the search ran must
    // still be outlined after the reader jumps to it.
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.findBtn?.click());
    await page.waitForSelector(".qiaomu-reader-toc-find-input", { timeout: 10_000 });
    await page.fill(".qiaomu-reader-toc-find-input", "Alice");
    const resultCount = await waitFor("search results", () => page.evaluate(
      () => document.querySelectorAll(".qiaomu-reader-find-item").length), 20_000);
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".qiaomu-reader-find-item")];
      rows[rows.length - 1]?.click();
    });
    // The overlay is hit-tested across the visible page: the current location
    // range covers the whole spread, not just the match.
    const outlined = await waitFor("outlined search hit", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      const entry = view.engine.contents().find(({ doc, overlayer }) => doc && overlayer);
      const range = view.engine.currentLocation()?.range;
      if (!entry || !range) return "";
      const rect = range.getBoundingClientRect();
      for (let y = rect.top + 4; y < rect.bottom; y += 16) {
        for (let x = rect.left + 4; x < rect.right; x += 16) {
          const [key] = entry.overlayer.hitTest({ x, y });
          if (String(key).startsWith("foliate-search:")) return key;
        }
      }
      return "";
    }), 15_000);
    if (!String(outlined).startsWith("foliate-search:")) throw new Error(`the search hit is not outlined: ${outlined}`);
    console.log("epub: search hit outlined after jumping", resultCount, "results");
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.findBtn?.click());

    const notePath = path.join(userData, "library", "notes", `${path.basename(book, path.extname(book))}.md`);
    const needle = selected.slice(0, 12);
    const note = await waitFor("reading note", () => {
      if (!fs.existsSync(notePath)) return "";
      const text = fs.readFileSync(notePath, "utf8");
      return text.includes(needle) ? text : "";
    }, 20_000);
    if (!/时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(note)) {
      throw new Error(`the reading note has no timestamp: ${note.slice(0, 240)}`);
    }
    if (!note.includes("来源：[[") || !note.includes("手动输入")) {
      throw new Error(`the reading note has no source/origin: ${note.slice(0, 240)}`);
    }
    console.log("epub: note updated", note.length, "bytes", "with time/source/origin");

    const beforeLibrary = await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.file?.path || "");
    await page.evaluate(() => {
      document.querySelector(".qiaomu-reader-top .qiaomu-reader-ibtn")?.click();
    });
    await page.waitForSelector(".qiaomu-reader-lib-card", { timeout: 15_000 });
    const cards = await page.evaluate(() => document.querySelectorAll(".qiaomu-reader-lib-card").length);
    await page.evaluate((previous) => {
      // The launched book was copied into the library and sorts first (most
      // recently read), so pick the first card for a different book. Card
      // titles show the basename without the extension.
      const name = String(previous).split("/").pop().replace(/\.[^.]+$/, "");
      const cards = [...document.querySelectorAll(".qiaomu-reader-lib-card")];
      const titleOf = (card) => card.querySelector(".qiaomu-reader-lib-book-title")?.textContent || "";
      const target = cards.find((card) => titleOf(card) !== name) || cards[1] || cards[0];
      target?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    }, beforeLibrary);
    const libraryBook = await waitFor("reader switched from the library", () => page.evaluate((previous) => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const library = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader-library")[0]?.view;
      const ready = Boolean(view && !view.containerEl.hidden && (view.engine?.currentLocation?.() || view.pager?.total));
      const libraryHidden = !library || library.containerEl.hidden;
      const path = view?.file?.path || "";
      return ready && libraryHidden && path && path !== previous ? path : "";
    }, beforeLibrary), 30_000);
    console.log("epub: library card opens the reader", cards, "cards ->", libraryBook);
    const expectedTitle = libraryBook.split("/").pop().replace(/\.[^.]+$/, "");
    const windowTitle = await waitFor("window title follows the book", () => page.evaluate((expected) => (
      document.title.includes(expected) ? document.title : ""
    ), expectedTitle), 10_000);
    console.log("epub: window title follows the book:", windowTitle);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// Close the app after a highlight and reopen it: the traces folder must have
// been created on open, and the highlight plus the reading position must come
// back from the per-book files (regression for the refresh that used to wipe
// the in-memory maps on every book open).
async function runRestartScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-restart-"));
  let bookKey = "";
  const readingRoot = path.join(userData, "library", "plugin", "reading");
  try {
    const { app, page } = await launch(book, { userData });
    try {
      await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
      await waitFor("reader ready", () => readerReady(page), 30_000);
      bookKey = await currentBookKey(page);
      const folder = await waitFor("reading folder created on open", () => {
        const indexFile = path.join(readingRoot, "index.json");
        if (!fs.existsSync(indexFile)) return "";
        const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
        const name = index?.books?.[bookKey]?.folder;
        if (!name || !fs.existsSync(path.join(readingRoot, name, "book.json"))) return "";
        return name;
      }, 20_000);
      console.log("restart: reading folder created on open:", folder);

      const locationOf = () => page.evaluate(() => JSON.stringify(
        window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.engine.currentLocation(),
      ));
      const beforeTurn = await locationOf();
      await page.click(".qiaomu-reader-area", { position: { x: 24, y: 24 } });
      await waitFor("page turn", async () => {
        await page.evaluate(() => document.activeElement?.blur?.());
        await page.keyboard.press("ArrowRight");
        await sleep(500);
        return (await locationOf()) !== beforeTurn ? "turned" : "";
      }, 15_000);

      const selected = await selectPassage(page);
      if (!selected) throw new Error("restart: no highlightable passage");
      const stored = await highlightFromPopup(page, userData, bookKey, { cfi: true });
      console.log("restart: highlight stored", stored.id);
      await sleep(500);
    } finally {
      await app.close().catch(() => {});
    }

    const onDisk = readStoredHighlights(userData, bookKey) || [];
    if (onDisk.length !== 1) throw new Error(`restart: expected 1 highlight on disk, saw ${onDisk.length}`);
    const cfi = onDisk[0].cfi;

    const { app: app2, page: page2 } = await launch(book, { userData });
    try {
      await page2.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
      await waitFor("reader ready", () => readerReady(page2), 30_000);
      // Let the open pipeline (refresh + render) settle before asserting, so a
      // refresh that wipes the in-memory maps cannot slip past the check.
      await sleep(1500);
      const restored = await waitFor("highlight restored after restart", () => page2.evaluate((key) => {
        const list = window.__qbrPlugin.getHighlights(key);
        return list.length ? { count: list.length, id: list[0]?.id || "" } : null;
      }, bookKey), 20_000);
      if (restored.count !== 1 || restored.id !== onDisk[0].id) {
        throw new Error(`restart: highlight lost after restart: ${JSON.stringify(restored)}`);
      }
      const painted = await waitFor("highlight applied to the book", () => page2.evaluate((range) => {
        const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
        return view?.engine?.highlightAt?.(range)?.id || "";
      }, cfi), 20_000);
      const progress = await page2.evaluate((key) => window.__qbrPlugin.getProgress(key), bookKey);
      if (!progress || !(Number(progress.pct) > 0)) {
        throw new Error(`restart: reading position not restored: ${JSON.stringify(progress)}`);
      }
      console.log("restart: restored", restored.id, "painted", painted, "progress", Math.round(progress.pct * 100) + "%");
    } finally {
      await app2.close().catch(() => {});
    }
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// Reading projects: the traces move into the project folder, identity and
// bookmarks stay with the book, and deleting the project brings everything back.
async function runProjectsScenario() {
  let bookKey = "";
  const { app, page, userData } = await launch(book);
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    bookKey = await currentBookKey(page);
    await page.evaluate((key) => window.__qbrPlugin.addHighlight(key, {
      id: "project-hl", color: "yellow", text: "项目测试划线", cfi: "epubcfi(/6/2!/4/2,/1:0,/1:6)", created: Date.now(),
    }), bookKey);
    const before = await waitFor("highlight in the book folder", () => readStoredHighlights(userData, bookKey), 15_000);
    if (!before.some((hl) => hl.id === "project-hl")) throw new Error("the highlight did not reach the book folder");

    const created = await page.evaluate(() => window.__qbrPlugin.createReadingProject("E2E 项目"));
    if (created !== "E2E 项目") throw new Error(`unexpected project name: ${created}`);
    const moved = await page.evaluate((key) => window.__qbrPlugin.moveBookToReadingProject(key, "E2E 项目"), bookKey);
    if (!moved?.moved) throw new Error(`the move reported nothing: ${JSON.stringify(moved)}`);

    const readingRoot = path.join(userData, "library", "plugin", "reading");
    const index = JSON.parse(fs.readFileSync(path.join(readingRoot, "index.json"), "utf8"));
    const folder = index.books[bookKey]?.folder;
    if (!folder) throw new Error("the index lost the book");
    const projectDir = path.join(readingRoot, "_projects", "E2E 项目", folder);
    if (!fs.existsSync(path.join(projectDir, "highlights.json"))) throw new Error("highlights did not move into the project");
    if (!fs.existsSync(path.join(readingRoot, folder, "book.json"))) throw new Error("book.json left the book folder");
    const project = JSON.parse(fs.readFileSync(path.join(readingRoot, "_projects", "E2E 项目", "project.json"), "utf8"));
    if (project.books[0]?.path !== bookKey) throw new Error(`project.json does not list the book: ${JSON.stringify(project.books)}`);
    const inMemory = await page.evaluate((key) => window.__qbrPlugin.getHighlights(key).length, bookKey);
    if (inMemory !== before.length) throw new Error(`the reader lost highlights after the move: ${inMemory} vs ${before.length}`);
    console.log("projects: traces moved into the project, identity stayed", folder);

    // The home page shows the project and opens the manager.
    await page.evaluate(async () => {
      const leaf = window.__qbrApp.workspace.getLeaf(true);
      await leaf.setViewState({ type: "qbr-home", active: true });
    });
    await page.waitForSelector(".qbr-home-view", { timeout: 15_000 });
    const card = await waitFor("project card on the home page", () => page.evaluate(() => {
      const cards = [...document.querySelectorAll(".qbr-home-card")];
      return cards.some((item) => item.textContent.includes("E2E 项目")) ? "found" : "";
    }), 15_000);
    if (card !== "found") throw new Error("the home page did not list the project");
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll(".qbr-home-actions button")];
      buttons.find((button) => button.textContent.includes("阅读项目"))?.click();
    });
    await page.waitForSelector(".qiaomu-reader-projects-modal", { timeout: 15_000 });
    console.log("projects: home page lists the project and the manager opens");

    // Deleting the project moves the traces back and removes the folder.
    const result = await page.evaluate(() => window.__qbrPlugin.deleteReadingProject("E2E 项目"));
    if (result.failed.length) throw new Error(`delete reported failures: ${JSON.stringify(result.failed)}`);
    if (!fs.existsSync(path.join(readingRoot, folder, "highlights.json"))) throw new Error("highlights did not move back");
    if (fs.existsSync(path.join(readingRoot, "_projects", "E2E 项目", "project.json"))) throw new Error("the project folder survived the delete");
    const restored = readStoredHighlights(userData, bookKey) || [];
    if (!restored.some((hl) => hl.id === "project-hl")) throw new Error("the highlight was lost in the round trip");
    console.log("projects: deleting the project moved everything back");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// Scanned PDF → a generated searchable copy: the reader reports progress,
// records the copy in book.json and reads from it on the next open. Uses the
// real pdf_tool sidecar; skipped when it is not installed.
async function runOcrScenario() {
  const sidecarDir = process.env.QBR_OCR_SIDECAR || "D:\\projects\\auto_chat";
  const scanSource = path.join(sidecarDir, "pdf_tool", "pdfs", "small_ocr.pdf");
  if (!fs.existsSync(path.join(sidecarDir, "pdf_tool", "reader", "server.py")) || !fs.existsSync(scanSource)) {
    console.log("ocr: skipped — no pdf_tool sidecar at", sidecarDir);
    return;
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-ocr-"));
  const booksDir = path.join(userData, "library", "Books");
  fs.mkdirSync(booksDir, { recursive: true });
  // A non-ASCII name on purpose: the sidecar's stdio must stay UTF-8 end to end.
  const scanPath = path.join(booksDir, "扫描件测试.pdf");
  fs.copyFileSync(scanSource, scanPath);
  const cacheDir = path.join(userData, "ocr-cache");
  const { app, page } = await launch(scanPath, {
    userData,
    seed: (dir) => {
      process.env.PDF_TOOL_OCR_CACHE = cacheDir;
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          ocrScannedPdf: true,
          ocrSidecarDir: sidecarDir,
          ocrPython: process.env.QBR_OCR_PYTHON || "python",
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    const shown = await waitFor("ocr progress bar", () => page.evaluate(() => {
      const el = document.querySelector(".qiaomu-reader-ocr-bar");
      return el ? (el.querySelector(".qiaomu-reader-ocr-text")?.textContent || "bar") : "";
    }), 40_000);
    console.log("ocr: progress bar shown:", shown.slice(0, 30));
    const progress = await waitFor("ocr progress", () => page.evaluate(() => {
      const text = document.querySelector(".qiaomu-reader-ocr-bar .qiaomu-reader-ocr-text")?.textContent || "";
      return /\d+\s*\/\s*\d+/.test(text) ? text : "";
    }), 120_000);
    console.log("ocr: progress", progress);
    // The first generated page lands in the loaded document's text (search /
    // selection) while the reader stays usable; no reopen or file switch.
    const firstPageText = await waitFor("first generated page text", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const pages = view?._pdfLazy?._pageText || [];
      return pages.some((text) => String(text).trim().length > 4) ? "ready" : "";
    }), 180_000);
    console.log("ocr:", firstPageText, "— reader usable, first page text visible");
    if (!(await readerReady(page))) throw new Error("the reader stopped working during OCR");

    // The page on screen must carry the generated text layer (this is what
    // selection and highlights use); a cached, already-painted page has to be
    // repainted when its text arrives.
    const painted = await waitFor("visible page text layer", () => page.evaluate(() => {
      const layers = [...document.querySelectorAll(".qiaomu-reader-pdf-text-layer")];
      const filled = layers.find((layer) => (layer.textContent || "").trim().length > 4);
      return filled ? filled.textContent.trim().slice(0, 16) : "";
    }), 180_000);
    console.log("ocr: visible page text layer:", painted);

    // The find panel must reach the generated text too (this is how the user
    // confirms search and the next-match jump on a scanned book).
    const fingerprint = fs.readdirSync(cacheDir).find((name) => name.startsWith("sha1-"));
    const params = fingerprint ? fs.readdirSync(path.join(cacheDir, fingerprint)).find((name) => name.startsWith("rapid_")) : "";
    let word = "";
    if (fingerprint && params) {
      const cached = JSON.parse(fs.readFileSync(path.join(cacheDir, fingerprint, params, "page_0001.json"), "utf8"));
      word = String(cached.lines?.[0]?.[0] || "").trim().slice(0, 4);
    }
    if (word) {
      await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.findBtn?.click());
      await page.waitForSelector(".qiaomu-reader-toc-find-input", { timeout: 10_000 });
      await page.fill(".qiaomu-reader-toc-find-input", word);
      const found = await waitFor("find panel hit on generated text", () => page.evaluate(() => {
        const rows = document.querySelectorAll(".qiaomu-reader-find-item").length;
        const info = document.querySelector(".qiaomu-reader-find-info")?.textContent || "";
        return rows ? `${rows} hits · ${info}` : "";
      }), 30_000);
      console.log("ocr: find panel", found.slice(0, 40), "for", word);
      await page.evaluate(() => document.querySelector(".qiaomu-reader-find-controls button:nth-child(2)")?.click());
      const stepped = await page.evaluate(() => document.querySelector(".qiaomu-reader-find-info")?.textContent || "");
      console.log("ocr: after next —", stepped.slice(0, 24));
    }

    await waitFor("text layer ready", () => page.evaluate(() => (
      document.querySelector(".qiaomu-reader-ocr-bar")?.dataset.kind === "ready" ? "ready" : ""
    )), 900_000);
    const done = await page.evaluate(() => document.querySelector(".qiaomu-reader-ocr-bar .qiaomu-reader-ocr-text")?.textContent || "");
    console.log("ocr: all pages done —", done.slice(0, 30));
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

async function runPdfScenario() {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-pdf-"));
  const fixture = path.join(fixtureDir, "sample.pdf");
  writeMinimalPdf(fixture);
  const { app, page, userData } = await launch(fixture);
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("pdf ready", () => readerReady(page), 30_000);
    const bookKey = await currentBookKey(page);
    console.log("pdf: reader ready");

    // The page bitmap is sized from the on-screen box and the device pixel
    // ratio (with a small supersample), and text pages use lossless PNG.
    const raster = await waitFor("pdf high-resolution page raster", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const img = view?.pager?.flow?.querySelector('img.qiaomu-reader-pdf-lazy[data-loaded="1"]');
      if (!img || !img.naturalWidth) return null;
      const rect = img.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const density = img.naturalWidth / Math.max(1, rect.width);
      if (!rect.width || density < dpr * 1.3) return null;
      return {
        width: img.naturalWidth,
        css: Math.round(rect.width),
        base: Math.round(Number.parseFloat(img.style.width) || 0),
        zoom: view.pdfZoom,
        area: view.areaEl?.clientWidth || 0,
        dpr,
        density: Number(density.toFixed(2)),
        format: img.getAttribute("data-pdf-raster-format") || "",
      };
    }), 20_000);
    if (raster.format !== "png") throw new Error(`a text PDF page should use lossless PNG: ${JSON.stringify(raster)}`);
    console.log("pdf: page raster", raster.width + "px", "for", raster.css + "css", "@", raster.dpr + "x", raster.format,
      `(base ${raster.base}px, zoom ${raster.zoom}, area ${raster.area}px)`);

    // Zooming to the maximum must request a sharper bitmap instead of
    // stretching the old one. Several steps are needed because the first paint
    // may already be denser than the current box.
    for (let step = 0; step < 8; step += 1) {
      await page.evaluate(() => {
        const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
        view?.pdfZoomInEl?.click();
      });
      await sleep(80);
    }
    const zoomedRaster = await waitFor("pdf zoom re-rasterises the page", () => page.evaluate((before) => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const img = view?.pager?.flow?.querySelector('img.qiaomu-reader-pdf-lazy[data-loaded="1"]');
      if (!img || !img.naturalWidth || img.naturalWidth <= before) return null;
      const rect = img.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const density = img.naturalWidth / Math.max(1, rect.width);
      return density >= dpr * 1.3 ? img.naturalWidth : null;
    }, raster.width), 20_000);
    console.log("pdf: zoom re-raster", raster.width + "px ->", zoomedRaster + "px");

    // The selection popup follows the debounced selection check; retry the
    // whole step instead of assuming the first dispatch always lands.
    const selected = await waitFor("pdf selection with popup", async () => {
      const text = await page.evaluate(() => {
        const spans = [...document.querySelectorAll(".qiaomu-reader-pdf-text-layer span")]
          .filter((span) => span.textContent.trim().length > 3);
        const el = spans[0];
        if (!el) return "";
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = document.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
        el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
        return selection.toString().trim();
      });
      if (!text) return "";
      await sleep(250);
      const open = await page.evaluate(() => window.__qbrApp?.workspace?.getLeavesOfType("qiaomu-reader")[0]
        ?.view?.hlPopup?.classList.contains("qiaomu-reader-hl-popup-on") || false);
      return open ? text : "";
    }, 20_000);
    console.log("pdf: selected", selected.slice(0, 40));

    const stored = await highlightFromPopup(page, userData, bookKey, { cfi: false });
    console.log("pdf: highlight stored", stored.id, stored.color);

    // The fit toggle fills the reading slot (the zoom menu's old separate fit
    // width is gone), so the page covers essentially the whole column.
    assert.equal(await clickTopButton(page, "适合页面"), true);
    const fitShare = await waitFor("pdf fit page fills the width", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const page = view?.pager?.currentPdfPageElement?.();
      const figure = page?.querySelector(".qiaomu-reader-pdf-native-page");
      const width = Number.parseFloat(figure?.style.getPropertyValue("--qiaomu-reader-pdf-fit-width"));
      const slot = page?.clientWidth || 0;
      if (view?.plugin?.settings?.fitPage !== true || !width || !slot) return "";
      const share = (width * view.pdfZoom) / slot;
      return share > 0.97 && share < 1.01 ? String(Math.round(share * 100)) : "";
    }), 10_000);
    console.log("pdf: fit page fills the slot width", fitShare, "%");

    // A divider drag holds the PDF reflow while the pointer moves and lands it
    // once the button is released.
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.togglePanel("highlights"));
    await waitFor("pdf dock open", () => page.evaluate(
      () => document.querySelector(".qiaomu-reader-body")?.classList.contains("qiaomu-reader-hl-open")), 10_000);
    const handle = await page.evaluate(() => {
      const rect = document.querySelector(".qiaomu-reader-splitter-hl").getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + 60 };
    });
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(handle.x - 30, handle.y, { steps: 5 });
    const held = await waitFor("pdf reflow held during the drag", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      const laidOut = view.pager.builtWidth || 0;
      if (!document.documentElement.classList.contains("qbr-split-dragging")) return "";
      if (document.querySelector(".qiaomu-reader-relayouting")) return "";
      return laidOut && Math.abs(view.areaEl.clientWidth - laidOut) > 8 ? String(laidOut) : "";
    }), 8_000);
    await page.mouse.move(handle.x - 60, handle.y, { steps: 6 });
    await page.mouse.up();
    const landed = await waitFor("pdf reflow landed after the drag", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      const laidOut = view.pager.builtWidth || 0;
      if (document.documentElement.classList.contains("qbr-split-dragging")) return "";
      if (document.querySelector(".qiaomu-reader-relayouting")) return "";
      return laidOut && Math.abs(view.areaEl.clientWidth - laidOut) < 8 ? String(laidOut) : "";
    }), 20_000);
    console.log("pdf: divider drag held the reflow at", held, "px and landed at", landed, "px");
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.togglePanel("highlights"));
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}

// Pinned pinyin on a fixed-layout page: block-anchored, painted in the flow,
// restored after a restart.
async function runCjkPdfPinScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-cjk-"));
  const start = () => electron.launch({
    executablePath: require("electron"),
    args: [".", cjkPdf],
    cwd: appRoot,
    env: { ...process.env, QBR_USER_DATA: userData, QBR_ENGINE_ROOT: path.join(userData, "engine-root") },
  });
  const selectHan = (page) => page.evaluate(() => {
    const spans = [...document.querySelectorAll(".qiaomu-reader-pdf-text-layer span")];
    for (const span of spans) {
      const node = span.firstChild;
      if (!node || node.nodeType !== Node.TEXT_NODE) continue;
      const text = node.textContent || "";
      const at = [...text].findIndex((char) => /[\u4e00-\u9fff]/u.test(char));
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
      span.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
      return text.slice(at, at + 1);
    }
    return "";
  });
  const pinState = (page) => page.evaluate(() => {
    const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
    const span = document.querySelector(".qiaomu-reader-flow-pin");
    return {
      pins: view.plugin.getPins(view.file.path).map((pin) => ({ id: pin.id, block: pin.block, text: pin.text, pinyin: pin.pinyin })),
      span: span ? { py: span.getAttribute("data-py"), text: span.textContent } : null,
    };
  });

  const app = await start();
  let page = await app.firstWindow();
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("cjk pdf ready", () => readerReady(page), 30_000);
    // The text layer of the first spread is drawn a moment after the pager.
    const char = await waitFor("Han character in the CJK text layer", async () => (await selectHan(page)) || "", 20_000);
    const labelled = await waitFor("pinyin chip for the pdf selection", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      const chip = document.querySelector(".qiaomu-reader-py-chip");
      if (!chip) return "";
      return {
        label: chip.tagName === "BUTTON" ? chip.querySelector(".qiaomu-reader-py-pinyin")?.textContent || "" : "",
        tag: chip.tagName,
        pending: view._pendingSel?.text || "",
        block: view._pendingSel?.block,
      };
    }), 15_000);
    const labelledText = labelled.label || "";
    if (!labelledText) throw new Error(`unexpected reading chip: ${JSON.stringify(labelled)}`);
    await page.click(".qiaomu-reader-py-chip");
    const painted = await waitFor("pinned reading in the flow", () => pinState(page), 15_000);
    assert.ok(Number.isInteger(painted.pins[0]?.block), "a fixed-layout pin carries a block anchor");
    assert.equal(painted.span?.py, labelledText);
    await page.click(".qiaomu-reader-flow-pin");
    const card = await waitFor("pin card for the flow pin", () => page.evaluate(
      () => document.querySelector(".qiaomu-reader-pin-popup-on")?.textContent || ""), 10_000);
    if (!card.includes("移除注音")) throw new Error(`unexpected pin card: ${card}`);
    console.log("pdf: pinned reading painted and opens its card", char, labelledText);
    await app.close();
    fs.rmSync(`${userData}/Cache`, { recursive: true, force: true });

    const again = await start();
    page = await again.firstWindow();
    try {
      await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
      await waitFor("cjk pdf reopened", () => readerReady(page), 30_000);
      const restored = await waitFor("pin restored after restart", async () => {
        const state = await pinState(page);
        return state.pins.length ? state : "";
      }, 15_000);
      assert.equal(restored.pins.length, 1, "the pin survived the restart");
      const painted = await waitFor("reading painted again", async () => {
        const state = await pinState(page);
        return state.span ? state : "";
      }, 10_000).catch(() => restored);
      assert.equal(painted.span?.py, labelledText, `the reading is painted again: ${JSON.stringify(painted)}`);
      console.log("pdf: pinned reading restored after a restart");

      // A highlight entry in the docked list jumps to its page even when that
      // page has not been rendered yet.
      // The text layer of a digital PDF arrives in the background (page by
      // page), so wait for page 4's text instead of assuming it is already in
      // the flow - a one-shot lookup raced the text pass.
      await waitFor("page 4 text in the flow", () => page.evaluate(() => {
        const flow = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.pager.flow;
        return [...flow.querySelectorAll("p,h1,h2,h3,h4,.qiaomu-reader-pdf-text-layer")]
          .some((el) => el.textContent.includes("第4页的正文内容"));
      }), 30_000);
      const jumped = await page.evaluate(async () => {
        const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
        const flow = view.pager.flow;
        const blocks = [...flow.querySelectorAll("p,h1,h2,h3,h4,.qiaomu-reader-pdf-text-layer")];
        const needle = "第4页的正文内容";
        const index = blocks.findIndex((el) => el.textContent.includes(needle));
        if (index < 0) return { error: "no late block" };
        const full = blocks[index].textContent;
        const at = full.indexOf(needle);
        view.plugin.addHighlight(view.file.path, {
          id: "e2e-late", color: "yellow", text: needle, block: index, occ: 0,
          pre: full.slice(Math.max(0, at - 24), at), post: full.slice(at + needle.length, at + needle.length + 24), created: Date.now(),
        });
        view._renderFlowHighlights();
        const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        // Diagnostics for the failure message: if the flow dropped page 4's text
        // layer while the click was in flight, the anchor has nothing to match.
        const liveCount = (countAll) => {
          const live = [...view.pager.flow.querySelectorAll("p,h1,h2,h3,h4,.qiaomu-reader-pdf-text-layer")];
          return countAll ? live.length : live.filter((el) => el.textContent.includes(needle)).length;
        };
        const clickEntry = () => items[items.length - 1]?.click();
        const before = view.pager.currentPdfPageNumber();
        view.togglePanel("highlights");
        await settle(500);
        const items = [...document.querySelectorAll(".qiaomu-reader-hl-item")];
        const entry = items[items.length - 1]?.querySelector(".qiaomu-reader-hl-text");
        const entryText = entry?.textContent || "";
        clickEntry();
        // Under load the first click can land before the reader is ready, so poll
        // for the page change and click once more rather than trusting one sleep.
        let after = view.pager.currentPdfPageNumber();
        for (let attempt = 0; attempt < 25 && after === before; attempt += 1) {
          await settle(200);
          after = view.pager.currentPdfPageNumber();
          if (after === before && attempt === 14) clickEntry();
        }
        return { before, after, items: items.length, entryText, needleLive: liveCount(), flowBlocks: liveCount(true) };
      });
      if (jumped.error) throw new Error(jumped.error);
      if (!/^\[第 4 页\]/.test(jumped.entryText)) throw new Error(`the entry has no page prefix: ${jumped.entryText}`);
      if (jumped.after === jumped.before) throw new Error(`the highlight did not jump: ${JSON.stringify(jumped)}`);
      console.log("pdf: highlight entry jumped to page", jumped.after);

      // A page illustration opens the zoomable viewer; its toolbar carries the
      // zoom controls and the AI attach action, and Escape closes it.
      await page.evaluate(() => {
        const img = document.querySelector(".qiaomu-reader-pdf-lazy[src]");
        img?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      const viewer = await waitFor("image viewer", () => page.evaluate(() => {
        const layer = document.querySelector(".qiaomu-reader-lightbox");
        if (!layer) return "";
        return JSON.stringify({
          buttons: [...layer.querySelectorAll(".qiaomu-reader-lightbox-btn")].map((b) => b.textContent),
          zoom: layer.dataset.zoom || "",
        });
      }), 10_000);
      if (!viewer.includes("AI")) throw new Error(`the image viewer has no AI attach action: ${viewer}`);
      const zoomed = await page.evaluate(async () => {
        const layer = document.querySelector(".qiaomu-reader-lightbox");
        const before = Number(layer.dataset.zoom) || 0;
        [...layer.querySelectorAll(".qiaomu-reader-lightbox-btn")].find((b) => b.textContent === "＋")?.click();
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { before, after: Number(layer.dataset.zoom) || 0 };
      });
      if (!(zoomed.after > zoomed.before)) throw new Error(`the viewer did not zoom: ${JSON.stringify(zoomed)}`);
      await page.keyboard.press("Escape");
      await sleep(300);
      const viewerClosed = await page.evaluate(() => !document.querySelector(".qiaomu-reader-lightbox"));
      if (!viewerClosed) throw new Error("Escape did not close the image viewer");
      console.log("pdf: page image opens the zoomable viewer", viewer);
    } finally {
      await again.close().catch(() => {});
    }
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

async function runAiScenario() {
  const mock = await startMockAi();
  const base = `http://127.0.0.1:${mock.port}/v1`;
  let bookKey = "";
  const { app, page, userData } = await launch(book, {
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          aiProvider: "custom",
          aiBases: { custom: base },
          aiModels: { custom: "mock-model" },
          aiEnabled: false,
          aiNeedsVerification: false,
          aiCompanionVisible: true,
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    bookKey = await currentBookKey(page);
    if (!(await page.$(".qiaomu-reader-companion-setup"))) {
      await page.evaluate(async () => {
        try {
          await window.__qbrPlugin.openAiChat();
        } catch {}
      });
    }
    await waitFor("companion setup", async () => Boolean(await page.$(".qiaomu-reader-companion-start")), 20_000);
    console.log("ai: setup panel ready");

    await page.click(".qiaomu-reader-companion-start");
    await page.waitForSelector(".qiaomu-reader-ai-input", { timeout: 20_000 });
    console.log("ai: connection test passed, composer ready");

    await page.fill(".qiaomu-reader-ai-input", "MOCK QUESTION");
    await page.press(".qiaomu-reader-ai-input", "Enter");
    await waitFor("streamed answer", () => page.evaluate(() => {
      const bubbles = [...document.querySelectorAll(".qiaomu-reader-ai-msg-ai")];
      return bubbles.some((bubble) => bubble.textContent.includes("MOCK STREAM ANSWER")) ? "yes" : "";
    }), 20_000);
    console.log("ai: answer streamed");

    // LaTeX in an answer is typeset (KaTeX), not shown as raw dollar code.
    await page.fill(".qiaomu-reader-ai-input", "MATH QUESTION");
    await page.press(".qiaomu-reader-ai-input", "Enter");
    await waitFor("math answer", () => page.evaluate(() => {
      const bubbles = [...document.querySelectorAll(".qiaomu-reader-ai-msg-ai")];
      const bubble = bubbles.find((entry) => entry.textContent.includes("答案"));
      return bubble?.querySelector(".katex math") ? "yes" : "";
    }), 25_000);
    const mathInfo = await page.evaluate(() => {
      const math = document.querySelector(".qiaomu-reader-ai-msg-ai .katex math");
      return {
        tag: math?.tagName || "",
        tex: math?.querySelector('annotation[encoding="application/x-tex"]')?.textContent || "",
      };
    });
    if (mathInfo.tag.toLowerCase() !== "math" || !/frac/.test(mathInfo.tex)) {
      throw new Error(`the formula did not typeset: ${JSON.stringify(mathInfo)}`);
    }
    console.log("ai: latex formula rendered", mathInfo.tex.slice(0, 30));

    const record = await waitFor("chat stored in the book folder", () => (
      readStoredChats(userData, bookKey).find((chat) => (
        chat.turns?.some((turn) => String(turn.content).includes("MOCK STREAM ANSWER"))
      )) || ""
    ), 20_000);
    if (mock.state.requests < 2) throw new Error(`expected a connection test and a chat request, saw ${mock.state.requests}`);
    console.log("ai: chat persisted", record.id, `(${mock.state.requests} requests)`);

    // Selecting English text asks the configured service for a translation and
    // shows it in the reading chip.
    const selected = await waitFor("english selection", async () => {
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try {
          const text = await frame.evaluate(() => {
            const frameRect = document.defaultView?.frameElement?.getBoundingClientRect();
            if (!frameRect || frameRect.width < 50 || frameRect.height < 50) return "";
            const el = [...document.querySelectorAll("p")].find((node) => {
              const length = node.textContent.trim().length;
              if (length <= 30 || length >= 400) return false;
              const rect = node.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
            });
            if (!el) return "";
            const range = document.createRange();
            range.selectNodeContents(el);
            const selection = document.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            document.dispatchEvent(new Event("selectionchange", { bubbles: true }));
            el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
            return selection.toString().replace(/\s+/g, " ").trim();
          });
          if (text) return text;
        } catch {}
      }
      return "";
    }, 20_000);
    const translated = await waitFor("selection translation", () => page.evaluate(() => {
      const chip = document.querySelector(".qiaomu-reader-py-chip");
      const gloss = chip?.querySelector(".qiaomu-reader-py-gloss")?.textContent || "";
      return gloss.includes("MOCK STREAM ANSWER") ? gloss : "";
    }), 20_000);
    console.log("ai: selection translated", selected.slice(0, 18), "->", translated.slice(0, 24));

    // Unsent composer text belongs to the book and lands in its folder.
    await page.evaluate(() => {
      const input = document.querySelector(".qiaomu-reader-ai-composer .qiaomu-reader-ai-input");
      if (!input) return;
      input.value = "DRAFT-MARKER-42";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const draft = await waitFor("draft stored in the book folder", () => readStoredDraft(userData, bookKey), 15_000);
    console.log("ai: draft stored in the book folder", draft.text.slice(0, 24));

    // The toolbar AI button is a toggle: it closes an open companion, opens it
    // again and keeps its pressed state in sync with the sidebar.
    const aiButtonState = () => page.evaluate(() => {
      const button = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.aiBtn;
      return {
        open: window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat").length > 0,
        pressed: Boolean(button?.classList.contains("qiaomu-reader-ibtn-on")),
        expanded: button?.getAttribute("aria-expanded") || "",
      };
    });
    const beforeToggle = await aiButtonState();
    if (!beforeToggle.open || !beforeToggle.pressed || beforeToggle.expanded !== "true") {
      throw new Error(`the AI button should be pressed while the companion is open: ${JSON.stringify(beforeToggle)}`);
    }
    await page.evaluate(() => {
      window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.aiBtn?.click();
    });
    await waitFor("ai button closes the companion", async () => {
      const state = await aiButtonState();
      return !state.open && !state.pressed && state.expanded === "false" ? "closed" : "";
    }, 10_000);
    await page.evaluate(() => {
      window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.aiBtn?.click();
    });
    await waitFor("ai button reopens the companion", async () => {
      const state = await aiButtonState();
      return state.open && state.pressed && state.expanded === "true" ? "open" : "";
    }, 15_000);
    console.log("ai: toolbar button toggles the companion with a pressed state");

    // Leaving the reader (the back button opens the library) closes the
    // companion sidebar while keeping the saved preference.
    const companion = await page.evaluate(
      () => window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat").length);
    if (!companion) throw new Error("the companion should be open before the route change");
    await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      view?.contentEl?.querySelector(".qiaomu-reader-top .qiaomu-reader-ibtn")?.click();
    });
    await waitFor("companion closed on leaving the reader", () => page.evaluate(() => {
      const leaves = window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat");
      return leaves.length === 0 && window.__qbrPlugin.settings.aiCompanionVisible !== false ? "closed" : "";
    }), 10_000);
    console.log("ai: companion closed on leaving the reader, preference kept");

    // Conversations belong to the book: after a restart the panel lists the
    // stored copy even though the host history file no longer holds it.
    await app.close().catch(() => {});
    const second = await launch(book, { userData });
    try {
      await second.page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
      await waitFor("reader ready", () => readerReady(second.page), 30_000);
      const restored = await waitFor("chat restored after restart", () => second.page.evaluate((id) => {
        const chat = (window.__qbrPlugin.settings.aiChatHistory || []).find((item) => item.id === id);
        return chat && JSON.stringify(chat.turns || []).includes("MOCK STREAM ANSWER") ? chat.id : "";
      }, record.id), 20_000);
      console.log("ai: chat restored after restart", restored);

      await second.page.evaluate(async () => {
        if (!document.querySelector(".qiaomu-reader-ai-input")) await window.__qbrPlugin.openAiChat?.();
      });
      await waitFor("composer after restart", () => second.page.evaluate(
        () => Boolean(document.querySelector(".qiaomu-reader-ai-composer .qiaomu-reader-ai-input"))), 20_000);
      const draftBack = await waitFor("draft restored after restart", () => second.page.evaluate(
        () => document.querySelector(".qiaomu-reader-ai-composer .qiaomu-reader-ai-input")?.value || "",
      ).then((value) => (value.includes("DRAFT-MARKER-42") ? value : "")), 20_000);
      console.log("ai: draft restored after restart", draftBack.slice(0, 24));
    } finally {
      await second.app.close().catch(() => {});
    }
  } finally {
    await app.close().catch(() => {});
    mock.server.close();
  }
}

// The AI settings state what the endpoint proved it can do: one minimal probe
// per capability, remembered per provider/base/model, with the manual override
// as the only way to contradict the result.
async function runCapabilityScenario() {
  const mock = await startMockAi({ probeDigit: "4" });
  const base = `http://127.0.0.1:${mock.port}/v1`;
  const { app, page, userData } = await launch(book, {
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          aiProvider: "custom",
          aiBases: { custom: base },
          aiModels: { custom: "mock-vision-model" },
          aiEnabled: true,
          aiNeedsVerification: false,
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    // Render the AI settings group and pin the probe digit so the mock can
    // answer it without reading pixels.
    const painted = await page.evaluate(() => {
      Math.random = () => 0.4;
      const plugin = window.__qbrPlugin;
      const host = document.createElement("div");
      host.id = "e2e-ai-settings";
      document.body.appendChild(host);
      const redraw = () => {
        host.replaceChildren();
        plugin.settingsTab._groupAi(host, redraw, {});
      };
      plugin.settingsTab._groupAi(host, redraw, {});
      return [...host.querySelectorAll(".setting-item")].map((row) => row.querySelector(".setting-item-name")?.textContent || "");
    });
    if (!painted.includes("图片识别") || !painted.includes("工具调用")) {
      throw new Error(`capability rows are missing: ${JSON.stringify(painted)}`);
    }
    const clickCapability = (name) => page.evaluate((label) => {
      const row = [...document.querySelectorAll("#e2e-ai-settings .setting-item")]
        .find((item) => item.querySelector(".setting-item-name")?.textContent === label);
      const button = row?.querySelector("button");
      if (!button) return false;
      button.click();
      return true;
    }, name);
    const capabilityRow = (name) => page.evaluate((label) => {
      const row = [...document.querySelectorAll("#e2e-ai-settings .setting-item")]
        .find((item) => item.querySelector(".setting-item-name")?.textContent === label);
      return { desc: row?.querySelector(".setting-item-description")?.textContent || "", button: row?.querySelector("button")?.textContent || "" };
    }, name);

    if (!(await clickCapability("图片识别"))) throw new Error("the image capability check is missing");
    const imageState = await waitFor("image support detected", async () => {
      const row = await capabilityRow("图片识别");
      return row.desc.includes("已支持") ? row : "";
    }, 20_000);
    if (!mock.state.sawImage) throw new Error("the probe did not send an image part");
    const afterImage = await page.evaluate(() => window.__qbrPlugin.settings.aiCapabilities);
    const key = Object.keys(afterImage)[0] || "";
    if (afterImage[key]?.image?.state !== "yes") throw new Error(`image capability not remembered: ${JSON.stringify(afterImage)}`);
    console.log("capability: image probe proved support", `(${imageState.button})`, "key", key);

    // The same endpoint can refuse a tools array; the probe reports it and the
    // remembered fact flips to "not supported".
    mock.state.tools = false;
    if (!(await clickCapability("工具调用"))) throw new Error("the tools capability check is missing");
    const toolsState = await waitFor("tools refusal detected", async () => {
      const row = await capabilityRow("工具调用");
      return row.desc.includes("当前模型不支持") ? row : "";
    }, 20_000);
    const afterTools = await page.evaluate(() => window.__qbrPlugin.settings.aiCapabilities);
    if (afterTools[key]?.tools?.state !== "no") throw new Error(`tools capability not remembered: ${JSON.stringify(afterTools)}`);
    console.log("capability: tools probe reported", toolsState.desc);

    // Re-checking after the endpoint starts accepting tools flips it back.
    mock.state.tools = true;
    if (!(await clickCapability("工具调用"))) throw new Error("the tools re-check is missing");
    await waitFor("tools support re-checked", async () => {
      const row = await capabilityRow("工具调用");
      return row.desc.includes("已支持") ? row : "";
    }, 20_000);
    const persisted = JSON.parse(fs.readFileSync(path.join(userData, "data", "data.json"), "utf8")).settings.aiCapabilities;
    if (persisted[key]?.tools?.state !== "yes") throw new Error(`re-checked capability not persisted: ${JSON.stringify(persisted)}`);
    console.log("capability: re-check persisted", JSON.stringify(persisted[key]));

    // A manual override wins over any detection result and repaints the row.
    // The name appears twice (the state row and the advanced override row), so
    // pick the row that actually carries the dropdown.
    const overrideSelect = (name) => page.evaluate((label) => {
      const rows = [...document.querySelectorAll("#e2e-ai-settings .setting-item")]
        .filter((item) => item.querySelector(".setting-item-name")?.textContent === label);
      const select = rows.map((item) => item.querySelector("select")).find(Boolean);
      if (!select) return false;
      select.value = "no";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }, name);
    if (!(await overrideSelect("图片识别"))) throw new Error("the capability override is missing from the advanced section");
    await sleep(300);
    const forced = await capabilityRow("图片识别");
    const forcedSettings = await page.evaluate(() => ({ mode: window.__qbrPlugin.settings.aiVisionMode, saved: window.__qbrPlugin.settings.aiCapabilities }));
    if (forcedSettings.mode !== "no") throw new Error(`the override was not stored: ${JSON.stringify(forcedSettings)}`);
    if (!forced.desc.includes("当前模型不支持")) throw new Error(`the override did not repaint the row as: ${JSON.stringify(forced)}`);
    console.log("capability: manual override repainted the row as", forced.desc);
    // Back to automatic so the image turn below uses the detected capability.
    await page.evaluate(async () => {
      window.__qbrPlugin.settings.aiVisionMode = "auto";
      await window.__qbrPlugin.saveAll();
    });

    // An image turn: paste a PNG, see the chip, send it with no typed text, and
    // find the image part in the request plus the stored turn on disk.
    await page.evaluate(async () => {
      try { await window.__qbrPlugin.openAiChat(); } catch {}
    });
    await page.waitForSelector(".qiaomu-reader-ai-input", { timeout: 20_000 });
    const pasted = await page.evaluate(async () => {
      const input = document.querySelector(".qiaomu-reader-ai-input");
      if (!input) return "no composer";
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 48;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 96, 48);
      ctx.fillStyle = "#111111";
      ctx.font = "600 34px sans-serif";
      ctx.fillText("4", 34, 38);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      const file = new File([blob], "figure.png", { type: "image/png" });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      return "pasted";
    });
    if (pasted !== "pasted") throw new Error(`paste failed: ${pasted}`);
    const chip = await waitFor("attachment chip", () => page.evaluate(() => {
      const chip = document.querySelector(".qiaomu-reader-ai-attach-chip");
      return chip ? chip.querySelector(".qiaomu-reader-ai-attach-name")?.textContent || "chip" : "";
    }), 20_000);
    const imagesBefore = mock.state.imageRequests;
    await page.click(".qiaomu-reader-ai-send");
    const answer = await waitFor("image turn answered", () => page.evaluate(() => {
      const bubbles = [...document.querySelectorAll(".qiaomu-reader-ai-msg-ai")];
      return bubbles.some((bubble) => bubble.textContent.trim() === "4") ? "4" : "";
    }), 20_000);
    if (mock.state.imageRequests <= imagesBefore) throw new Error("the sent turn did not carry the image part");
    const cleared = await waitFor("composer cleared after sending", () => page.evaluate(
      () => (document.querySelector(".qiaomu-reader-ai-attach-slot")?.textContent || "").trim() === "" ? "cleared" : ""), 10_000);
    const storedTurn = await waitFor("stored attachment metadata", () => {
      const turn = chatTurnWithAttachment(userData);
      return turn?.attachments?.[0]?.file ? turn : "";
    }, 15_000);
    if (storedTurn.attachments[0].data) {
      throw new Error(`the stored attachment kept bytes: ${JSON.stringify(storedTurn.attachments[0]).slice(0, 160)}`);
    }
    const savedFile = path.join(userData, "library", storedTurn.attachments[0].file);
    if (!fs.existsSync(savedFile)) throw new Error(`the attachment file is missing: ${savedFile}`);
    if (!/^plugin\/reading\/.+\/attachments\//.test(storedTurn.attachments[0].file.replace(/\\/g, "/"))) {
      throw new Error(`the attachment did not land in the book folder: ${storedTurn.attachments[0].file}`);
    }
    console.log("attachment:", chip, "sent with the image part and stored at", storedTurn.attachments[0].file, "->", answer, cleared);

    // Screenshot: drag a box over the reading area. Esc cancels first, then a
    // real drag attaches the captured region as an image.
    const clickAttachItem = (label) => page.evaluate((text) => {
      const items = [...document.querySelectorAll(".qiaomu-reader-ai-attach-menu .qiaomu-reader-ai-attach-item")];
      const item = items.find((el) => el.textContent.trim() === text);
      if (!item) return [...items].map((el) => el.textContent.trim()).join("|");
      item.click();
      return "clicked";
    }, label);
    await page.click(".qiaomu-reader-ai-attach");
    const menu = await page.evaluate(() => [...document.querySelectorAll(".qiaomu-reader-ai-attach-menu .qiaomu-reader-ai-attach-item")]
      .map((el) => el.textContent.trim()));
    if (!menu.includes("截图")) throw new Error(`the screenshot entry is missing: ${JSON.stringify(menu)}`);
    await clickAttachItem("截图");
    await waitFor("screenshot overlay", () => page.evaluate(
      () => Boolean(document.querySelector(".qiaomu-reader-shot"))), 8_000);
    await page.keyboard.press("Escape");
    await waitFor("screenshot overlay cancelled", () => page.evaluate(
      () => !document.querySelector(".qiaomu-reader-shot")), 8_000);
    const chipsBefore = await page.evaluate(
      () => document.querySelectorAll(".qiaomu-reader-ai-attach-slot .qiaomu-reader-ai-attach-chip").length);

    await page.click(".qiaomu-reader-ai-attach");
    await clickAttachItem("截图");
    await waitFor("screenshot overlay again", () => page.evaluate(
      () => Boolean(document.querySelector(".qiaomu-reader-shot"))), 8_000);
    const area = await page.evaluate(() => {
      const rect = document.querySelector(".qiaomu-reader-area").getBoundingClientRect();
      return { x: rect.left, y: rect.top };
    });
    await page.mouse.move(area.x + 40, area.y + 60);
    await page.mouse.down();
    await page.mouse.move(area.x + 300, area.y + 220, { steps: 8 });
    await page.mouse.up();
    const shotChip = await waitFor("screenshot chip", () => page.evaluate(() => {
      const chips = [...document.querySelectorAll(".qiaomu-reader-ai-attach-slot .qiaomu-reader-ai-attach-chip")];
      const chip = chips.find((el) => /截图|Screenshot/.test(el.querySelector(".qiaomu-reader-ai-attach-name")?.textContent || ""));
      return chip ? chip.querySelector(".qiaomu-reader-ai-attach-name").textContent : "";
    }), 15_000);
    const shot = await page.evaluate(() => {
      const leaf = window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat")[0];
      const list = leaf?.view?.attachments || [];
      const entry = list.find((item) => item.source === "shot");
      return entry ? { source: entry.source, width: entry.width, height: entry.height, bytes: entry.bytes, file: entry.file } : null;
    });
    if (!shot) throw new Error("the screenshot attachment is missing from the composer");
    if (shot.width < 200 || shot.width > 900 || shot.height < 120 || shot.height > 600) {
      throw new Error(`the captured region has the wrong size: ${JSON.stringify(shot)}`);
    }
    if (shot.file && !fs.existsSync(path.join(userData, "library", shot.file))) {
      throw new Error(`the screenshot file is missing: ${shot.file}`);
    }
    if (chipsBefore !== 0) throw new Error(`Esc should have cancelled without attachments, saw ${chipsBefore}`);
    console.log("screenshot:", shotChip, `${shot.width}x${shot.height}`, `${Math.round(shot.bytes / 1024)}KB`, "->", shot.file);

    // Double-clicking a thumbnail previews the real image; Esc closes it.
    await page.dblclick(".qiaomu-reader-ai-attach-slot .qiaomu-reader-ai-attach-chip");
    const preview = await waitFor("image preview", () => page.evaluate(() => {
      const overlay = document.querySelector(".qiaomu-reader-image-preview");
      const src = overlay?.querySelector("img")?.getAttribute("src") || "";
      return src.startsWith("data:image/") ? src.slice(0, 16) : "";
    }), 10_000);
    await page.keyboard.press("Escape");
    await waitFor("image preview closed", () => page.evaluate(
      () => !document.querySelector(".qiaomu-reader-image-preview")), 8_000);
    console.log("preview:", preview, "opened and closed");

    // "Current page" from the same menu captures the page (or the visible
    // reading area) without drawing a box.
    await page.click(".qiaomu-reader-ai-attach");
    if (await clickAttachItem("当前页图片") !== "clicked") throw new Error("the current-page entry is missing");
    const pageShot = await waitFor("current page attachment", () => page.evaluate(() => {
      const leaf = window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat")[0];
      const list = (leaf?.view?.attachments || []).filter((item) => item.source === "shot");
      const wide = list.find((item) => item.height >= 400);
      return wide ? `${wide.width}x${wide.height}` : "";
    }), 15_000);
    console.log("current page:", pageShot);

    // Tools: the model asks to search, the reader runs it and answers with the
    // result. The composer still holds the two screenshots, so clear them.
    await page.evaluate(() => {
      const leaf = window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat")[0];
      if (leaf?.view) leaf.view.attachments = [];
    });
    await page.evaluate(() => document.querySelector(".qiaomu-reader-ai-attach-slot")?.replaceChildren());
    await page.fill(".qiaomu-reader-ai-input", "用工具检索 Alice");
    await page.press(".qiaomu-reader-ai-input", "Enter");
    await waitFor("tool answer", () => page.evaluate(() => {
      const bubbles = [...document.querySelectorAll(".qiaomu-reader-ai-msg-ai")];
      return bubbles.some((bubble) => bubble.textContent.includes("MOCK TOOL ANSWER")) ? "yes" : "";
    }), 30_000);
    const toolInfo = await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qiaomu-reader-ai-tool")].at(-1);
      return {
        title: card?.querySelector(".qiaomu-reader-ai-tool-title")?.textContent || "",
        status: card?.querySelector(".qiaomu-reader-ai-tool-status")?.textContent || "",
        result: card?.querySelector(".qiaomu-reader-ai-tool-text")?.textContent || "",
      };
    });
    if (!toolInfo.title.includes("检索全书")) throw new Error(`the tool step has the wrong title: ${JSON.stringify(toolInfo)}`);
    if (toolInfo.status !== "完成") throw new Error(`the tool step did not finish: ${JSON.stringify(toolInfo)}`);
    if (!/Alice/.test(toolInfo.result)) throw new Error(`the tool result has no search hit: ${JSON.stringify(toolInfo).slice(0, 200)}`);
    const toolIcon = await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qiaomu-reader-ai-tool")].at(-1);
      const svg = card?.querySelector(".qiaomu-reader-ai-tool-icon svg");
      return svg ? Math.round(svg.getBoundingClientRect().width) : 0;
    });
    if (!toolIcon || toolIcon > 20) throw new Error(`the tool step icon should be small and present: ${toolIcon}px`);
    const storedTool = await waitFor("stored tool turn", () => {
      const turn = storedChatTurns(userData).find((item) => item.role === "tool");
      return turn?.toolName === "search_book" ? turn : "";
    }, 15_000);
    if (storedTool.isError) throw new Error("the stored tool turn is an error");
    console.log("tools:", toolInfo.title, "->", toolInfo.status, `(${toolInfo.result.length} chars)`, `${toolIcon}px icon`, "stored as", storedTool.toolName);

    // Every question carries where the reader was when it was submitted.
    const locatedTurn = await waitFor("stored question location", () => {
      const turn = storedChatTurns(userData).find((item) => item.role === "user" && item.location?.page);
      return turn ? turn.location : "";
    }, 15_000);
    if (!mock.state.lastUserText.includes("提问时位置")) {
      throw new Error(`the model did not receive the position: ${mock.state.lastUserText.slice(0, 120)}`);
    }
    const locationChip = await page.evaluate(() => {
      const chip = document.querySelector(".qiaomu-reader-ai-location-chip");
      return chip ? chip.textContent.trim() : "";
    });
    await page.evaluate(() => document.querySelector(".qiaomu-reader-ai-location-chip")?.click());
    console.log("location:", JSON.stringify(locatedTurn), "->", locationChip, "chip jumps back");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    mock.server.close();
  }
}

async function runApiKeyScenario() {
  const mock = await startMockAi();
  const base = `http://127.0.0.1:${mock.port}/v1`;
  const { app, page, userData } = await launch(book, {
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          aiProvider: "deepseek",
          aiBases: { deepseek: base },
          aiModels: { deepseek: "deepseek-chat" },
          aiEnabled: false,
          aiNeedsVerification: false,
          aiCompanionVisible: true,
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    if (!(await page.$(".qiaomu-reader-companion-setup"))) {
      await page.evaluate(async () => {
        try {
          await window.__qbrPlugin.openAiChat();
        } catch {}
      });
    }
    await waitFor("companion setup", async () => Boolean(await page.$(".qiaomu-reader-companion-setup")), 20_000);
    const keyInput = page.locator('.qiaomu-reader-companion-setup input[type="password"]');
    await keyInput.waitFor({ timeout: 10_000 });
    await keyInput.fill("sk-test-123");
    await keyInput.dispatchEvent("change");
    await sleep(400);
    await page.click(".qiaomu-reader-companion-start");
    await sleep(4000);
    const diag = await page.evaluate(() => {
      const plugin = window.__qbrPlugin;
      const feedback = document.querySelector(".qiaomu-reader-ai-setup-feedback");
      const setup = document.querySelector(".qiaomu-reader-companion-setup");
      return {
        secretId: plugin.settings.aiSecrets?.deepseek || "",
        keyValue: (() => {
          try { return String(plugin.app.secretStorage.getSecret(plugin.settings.aiSecrets?.deepseek || "") || ""); } catch (error) { return `error: ${error.message}`; }
        })(),
        aiEnabled: plugin.settings.aiEnabled,
        feedback: feedback?.textContent || "",
        hasComposer: Boolean(document.querySelector(".qiaomu-reader-ai-input")),
        hasSetup: Boolean(setup),
      };
    });
    console.log("apikey diag:", JSON.stringify(diag), "mock:", JSON.stringify(mock.state));
    await page.waitForSelector(".qiaomu-reader-ai-input", { timeout: 20_000 });
    if (mock.state.auth !== "Bearer sk-test-123") throw new Error(`unexpected Authorization header: ${JSON.stringify(mock.state.auth)}`);
    console.log("apikey: connection test used the stored key");

    await page.fill(".qiaomu-reader-ai-input", "MOCK QUESTION");
    await page.press(".qiaomu-reader-ai-input", "Enter");
    await waitFor("streamed answer", () => page.evaluate(() => {
      const bubbles = [...document.querySelectorAll(".qiaomu-reader-ai-msg-ai")];
      return bubbles.some((bubble) => bubble.textContent.includes("MOCK STREAM ANSWER")) ? "yes" : "";
    }), 20_000);

    const settings = JSON.parse(fs.readFileSync(path.join(userData, "data", "data.json"), "utf8")).settings;
    if (!settings.aiSecrets?.deepseek) throw new Error("the secret id was not persisted in settings");
    if (!fs.existsSync(path.join(userData, "secrets.json"))) throw new Error("secrets.json was not written");
    console.log("apikey: key stored, answer streamed, secret persisted");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    mock.server.close();
  }
}

async function runWebSearchScenario() {
  const mockAi = await startMockAi();
  const mockSearch = await startMockWebSearch();
  const aiBase = `http://127.0.0.1:${mockAi.port}/v1`;
  const searchBase = `http://127.0.0.1:${mockSearch.port}`;
  const { app, page, userData } = await launch(book);
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    await page.evaluate(async ({ aiBase, searchBase }) => {
      await window.qbrDesktop.secrets.setSecret("e2e-deepseek-key", "sk-deepseek-search");
      const plugin = window.__qbrPlugin;
      plugin.settings.aiProvider = "custom";
      plugin.settings.aiBases = { ...(plugin.settings.aiBases || {}), custom: aiBase };
      plugin.settings.aiModels = { ...(plugin.settings.aiModels || {}), custom: "mock-model" };
      // The chat provider is not DeepSeek, but a DeepSeek provider key exists.
      plugin.settings.aiSecrets = { ...(plugin.settings.aiSecrets || {}), deepseek: "e2e-deepseek-key" };
      plugin.settings.aiWebSearchSecret = "";
      plugin.settings.aiWebSearchEnabled = true;
      plugin.settings.aiWebSearchBase = searchBase;
      plugin.settings.aiEnabled = true;
      plugin.settings.aiNeedsVerification = false;
      plugin.settings.aiToolsEnabled = true;
      if (typeof plugin.saveSettings === "function") await plugin.saveSettings();
    }, { aiBase, searchBase });
    await page.evaluate(() => window.__qbrPlugin.openAiChat());
    await page.waitForSelector(".qiaomu-reader-ai-input", { timeout: 30_000 });
    await page.fill(".qiaomu-reader-ai-input", "WEB SEARCH: DeepSeek V4 有什么更新？");
    await page.press(".qiaomu-reader-ai-input", "Enter");
    await waitFor("web-search answer", () => page.evaluate(() => {
      const bubbles = [...document.querySelectorAll(".qiaomu-reader-ai-msg-ai")];
      return bubbles.some((bubble) => bubble.textContent.includes("MOCK WEB SEARCH ANSWER")) ? "yes" : "";
    }), 30_000);
    if (!mockAi.state.webSearchCalled) throw new Error("the mock model did not call web_search");
    if (mockSearch.state.requests !== 1) throw new Error(`expected one search request, saw ${mockSearch.state.requests}`);
    if (mockSearch.state.path !== "/v1/tools/search") throw new Error(`unexpected search path: ${mockSearch.state.path}`);
    if (mockSearch.state.auth !== "Bearer sk-deepseek-search") {
      throw new Error(`DeepSeek provider key was not reused: ${JSON.stringify(mockSearch.state.auth)}`);
    }
    if (!String(mockSearch.state.body?.query || "").includes("DeepSeek V4")) {
      throw new Error(`unexpected search body: ${JSON.stringify(mockSearch.state.body)}`);
    }
    const toolTitles = await page.evaluate(() => [...document.querySelectorAll(".qiaomu-reader-ai-tool-title")]
      .map((node) => node.textContent || ""));
    if (!toolTitles.some((title) => /联网搜索|web search/i.test(title))) {
      throw new Error(`the web-search tool card is missing: ${JSON.stringify(toolTitles)}`);
    }
    console.log("web-search: auto tool call used the configured DeepSeek key");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    mockAi.server.close();
    mockSearch.server.close();
  }
}

async function runScrollScenario() {
  const { app, page, userData } = await launch(book, {
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          readMode: "scroll",
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    const pageInfo = await page.evaluate(() => {
      const input = document.querySelector(".qiaomu-reader-pageinput");
      const total = document.querySelector(".qiaomu-reader-pagetotal");
      return { value: input?.value || "", total: total?.textContent || "", disabled: Boolean(input?.disabled) };
    });
    if (!pageInfo.value || !pageInfo.total.includes("/")) throw new Error(`page jump control missing: ${JSON.stringify(pageInfo)}`);
    const chrome = await page.evaluate(() => ({
      bottomBar: document.querySelectorAll(".qiaomu-reader-bot").length,
      navButtons: document.querySelectorAll(".qiaomu-reader-navbtn").length,
    }));
    if (chrome.navButtons || chrome.bottomBar) throw new Error(`reader chrome still shows the bottom bar: ${JSON.stringify(chrome)}`);
    console.log("scroll: top page jump", pageInfo.value, pageInfo.total, "| bottom bar removed");

    const locationOf = () => page.evaluate(() => JSON.stringify(
      window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.engine.currentLocation(),
    ));
    const before = await locationOf();
    const jumped = await waitFor("page jump", async () => {
      await page.fill(".qiaomu-reader-pageinput", "6");
      await page.press(".qiaomu-reader-pageinput", "Enter");
      await sleep(700);
      const current = await locationOf();
      return current !== before ? current : "";
    }, 15_000);
    console.log("scroll: page jump moved the view", jumped.slice(0, 60));
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// Geometry regression for the toolbar page nav: as the window narrows it must
// never sit on top of the back button or the right tray (search, settings,
// zoom). Prints the measured numbers so a failure explains itself.
async function runNavScenario() {
  const { app, page, userData } = await launch(book, {
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          readMode: "scroll",
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    const measure = () => page.evaluate(() => {
      const rect = (el) => {
        const box = el?.getBoundingClientRect();
        return box ? { left: Math.round(box.left), right: Math.round(box.right), width: Math.round(box.width) } : null;
      };
      const bar = document.querySelector(".qiaomu-reader-top");
      return {
        bar: rect(bar),
        back: rect(bar?.firstElementChild),
        nav: rect(document.querySelector(".qiaomu-reader-pagejump")),
        tray: rect(document.querySelector(".qiaomu-reader-top-right")),
        left: document.querySelector(".qiaomu-reader-pagejump")?.style?.left || "",
      };
    });
    for (const width of [1200, 1000, 900, 820, 760, 700, 660]) {
      await app.evaluate(({ BrowserWindow }, value) => {
        BrowserWindow.getAllWindows()[0]?.setSize(value, 760);
      }, width);
      await sleep(600);
      const m = await measure();
      // The tray is left-aligned; the nav must clear its right edge. The other
      // side only has to stay inside the bar.
      const overlapsTray = m.nav && m.tray ? m.nav.left < m.tray.right + 4 : false;
      const insideBar = m.nav && m.bar ? m.nav.left >= m.bar.left && m.nav.right <= m.bar.right : false;
      console.log(`nav: width=${width} bar=${m.bar?.left}-${m.bar?.right} tray=${m.tray?.left}-${m.tray?.right} nav=${m.nav?.left}-${m.nav?.right} styleLeft=${m.left} overlapTray=${overlapsTray} insideBar=${insideBar}`);
      if (overlapsTray) throw new Error(`page nav overlaps the button tray at width ${width}`);
      if (!insideBar) throw new Error(`page nav leaves the toolbar at width ${width}`);
    }
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// Tab visibility guard: each library tab owns a grid, and switching must hide
// the other one (a missing rule once left the local cards under the online
// results).
async function runLibraryTabsScenario() {
  const { app, page, userData } = await launch("");
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await waitFor("home cards", async () => (await page.$$(".qbr-home-card")).length > 0, 20_000);
    // Tag one book first so the tree's tag node has something to filter.
    await page.evaluate(() => window.__qbrPlugin.setBookTags("Books/示例书库/Alice in Wonderland.epub", ["测试标签"]));
    await page.evaluate(() => window.__qbrPlugin.openLibrary());
    await waitFor("library modal", async () => Boolean(await page.$(".qiaomu-reader-modal-lib")), 15_000);
    await waitFor("library tree", () => page.evaluate(() => document.querySelectorAll(".qiaomu-reader-modal-lib .qiaomu-reader-lib-tree .qiaomu-reader-lib-node").length >= 5), 30_000);
    await waitFor("library grids", () => page.evaluate(() => document.querySelectorAll(".qiaomu-reader-lib-grid").length === 2), 30_000);
    await waitFor("the default library node", () => page.evaluate(() =>
      document.querySelector(".qiaomu-reader-modal-lib .qiaomu-reader-lib-node-on")?.dataset?.node === "all" ? "ok" : ""
    ), 10_000);
    const state = () => page.evaluate(() => {
      const local = document.querySelector(".qiaomu-reader-lib-grid:not(.qiaomu-reader-lib-online-grid)");
      const online = document.querySelector(".qiaomu-reader-lib-online-grid");
      const visible = (el) => Boolean(el && typeof el.checkVisibility === "function" && el.checkVisibility());
      return {
        local: visible(local),
        online: visible(online),
        on: document.querySelector(".qiaomu-reader-modal-lib .qiaomu-reader-lib-node-on")?.dataset?.node || "",
        cards: document.querySelectorAll(".qiaomu-reader-lib-card").length,
      };
    });
    let seen = await state();
    if (!seen.local || seen.online || seen.on !== "all") {
      throw new Error(`本地书库 should be the default node with the local grid: ${JSON.stringify(seen)}`);
    }
    // A tag node filters the local grid to that tag.
    await page.evaluate(() => document.querySelector('.qiaomu-reader-lib-node[data-node="tag:测试标签"]')?.click());
    await sleep(300);
    seen = await state();
    if (seen.on !== "tag:测试标签" || seen.cards !== 1) {
      throw new Error(`the tag node should filter to one book: ${JSON.stringify(seen)}`);
    }
    // 网络搜书 swaps the pane for the online search.
    await page.evaluate(() => document.querySelector('.qiaomu-reader-lib-node[data-node="online"]')?.click());
    await sleep(400);
    seen = await state();
    if (seen.local || !seen.online) throw new Error(`the online node should hide the local grid: ${JSON.stringify(seen)}`);
    // A query typed in the online pane must not filter the local grid, and a
    // finished download must land in the local tree when switching back.
    const leaked = await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader-library")[0].view;
      const input = document.querySelector(".qiaomu-reader-modal-lib .qiaomu-reader-lib-search-input");
      view._onlineQuery = "zzz-not-a-book";
      input.value = "zzz-not-a-book";
      document.querySelector('.qiaomu-reader-lib-node[data-node="all"]')?.click();
      return { value: input.value, cards: document.querySelectorAll(".qiaomu-reader-lib-card").length };
    });
    if (leaked.value !== "" || leaked.cards < 1) {
      throw new Error(`the online query leaked into the local grid: ${JSON.stringify(leaked)}`);
    }
    const download = await page.evaluate(async () => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader-library")[0].view;
      view._onlineQuery = "";
      view._runOnlineSearch = async () => {};
      document.querySelector('.qiaomu-reader-lib-node[data-node="online"]')?.click();
      const before = document.querySelectorAll(".qiaomu-reader-lib-card").length;
      window.__qbrPlugin.downloadBook = async () => {
        const rel = "Books/示例书库/下载测试书.epub";
        const src = window.__qbrApp.vault.getAbstractFileByPath("Books/示例书库/Alice in Wonderland.epub");
        const bytes = await window.__qbrApp.vault.readBinary(src);
        if (!window.__qbrApp.vault.getAbstractFileByPath(rel)) await window.__qbrApp.vault.createBinary(rel, bytes);
        return { ok: true, path: `${window.qbrDesktop.paths.vaultRoot}/${rel}`, name: "下载测试书.epub" };
      };
      await view._startOnlineDownload({ title: "下载测试书", source: "gutenberg" }, { status: null });
      return { before, stale: Boolean(view._libStale) };
    });
    if (!download.stale) throw new Error("a finished download should mark the local pane stale");
    await page.evaluate(() => document.querySelector('.qiaomu-reader-lib-node[data-node="all"]')?.click());
    const grown = await waitFor("downloaded book in the local grid", () => page.evaluate((before) => (
      document.querySelectorAll(".qiaomu-reader-lib-card").length > before
        ? String(document.querySelectorAll(".qiaomu-reader-lib-card").length)
        : ""
    ), download.before), 10_000);
    console.log("library: online query stays in its pane; a finished download lands in the grid", grown, "cards");

    // Back to the local library, then collapse and expand the tree.
    await page.evaluate(() => document.querySelector('.qiaomu-reader-lib-node[data-node="all"]')?.click());
    await sleep(300);
    await page.click(".qiaomu-reader-modal-lib .qiaomu-reader-lib-collapse");
    await sleep(300);
    const collapsed = await page.evaluate(() => document.querySelector(".qiaomu-reader-modal-lib .qiaomu-reader-lib")?.classList.contains("qiaomu-reader-lib-nav-collapsed"));
    if (!collapsed) throw new Error("the tree did not collapse");
    await page.click(".qiaomu-reader-modal-lib .qiaomu-reader-lib-navbtn");
    await sleep(300);
    const stillCollapsed = await page.evaluate(() => document.querySelector(".qiaomu-reader-modal-lib .qiaomu-reader-lib")?.classList.contains("qiaomu-reader-lib-nav-collapsed"));
    if (stillCollapsed) throw new Error("the tree did not expand again");
    console.log("library tree: node selection, tag filtering and collapse work");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

async function runSpaceScenario() {
  const { app, page, userData } = await launch("");
  try {
    await app.evaluate(({ shell }) => {
      globalThis.__qbrExternalOpen = [];
      shell.openPath = async (target) => {
        globalThis.__qbrExternalOpen.push(String(target || ""));
        return "";
      };
    });
    await page.waitForSelector(".qbr-space-home", { timeout: 30_000 });
    await page.click(".qbr-space-tree-actions .qbr-space-add");
    await page.waitForSelector(".qbr-space-create", { timeout: 10_000 });
    await page.fill(".qbr-space-create input", "E2E 空间");
    await page.selectOption(".qbr-space-create select", "research");
    await page.click(".qbr-space-create-actions .mod-cta");
    await waitFor("the new space row", () => page.evaluate(() =>
      [...document.querySelectorAll(".qbr-space-project-name")].some((el) => el.textContent === "E2E 空间") ? "ok" : ""
    ), 15_000);
    await page.waitForSelector(".qbr-space-empty-title", { timeout: 10_000 });
    const empty = await page.textContent(".qbr-space-empty-title");
    if (!/还没有内容/.test(empty || "")) throw new Error(`unexpected empty state: ${empty}`);
    const importButton = await page.evaluate(() =>
      [...document.querySelectorAll(".qbr-space-empty-actions button")].some((button) => button.textContent.includes("导入文件")));
    if (!importButton) throw new Error("the empty space has no import button");

    await page.evaluate(() => {
      [...document.querySelectorAll(".qbr-space-empty-actions button")]
        .find((button) => button.textContent.includes("从书库导入"))?.click();
    });
    await page.waitForSelector(".qbr-space-pick-list", { timeout: 10_000 });
    await page.click(".qbr-space-pick-row input[type=checkbox]");
    await page.click(".qbr-space-pick-actions .mod-cta");
    await waitFor("the imported book card", () => page.evaluate(() =>
      document.querySelector(".qbr-space-book-title")?.textContent?.trim() ? "ok" : ""
    ), 20_000);
    await waitFor("the space document tools bar", () => page.evaluate(() =>
      document.querySelector(".qbr-space-tools")?.textContent?.includes("文档工具") ? "ok" : ""
    ), 10_000);
    await page.click(".qbr-space-tree-actions .qbr-space-collapse");
    await page.waitForSelector(".qbr-space-home.is-tree-collapsed", { timeout: 5_000 });
    await page.click(".qbr-space-content .qiaomu-reader-lib-navbtn");
    await page.waitForFunction(() => !document.querySelector(".qbr-space-home")?.classList.contains("is-tree-collapsed"), null, { timeout: 5_000 });
    console.log("space: navigation collapses and restores");
    await page.dblclick(".qbr-space-book");
    await waitFor("reader opened from the space", () => readerReady(page), 30_000);
    const opened = await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.file?.path || "");
    if (!opened.includes("Spaces/") || !opened.endsWith(".epub")) throw new Error(`unexpected space book path: ${opened}`);
    console.log("space: created, imported a copied source and opened it", opened);
    const readingStore = await waitFor("the space reading store", () => {
      const root = path.join(userData, "library", "Spaces", "E2E 空间", "reading");
      const pending = [root];
      while (pending.length) {
        const dir = pending.pop();
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
          else if (entry.name === "book.json") return path.join(dir, entry.name);
        }
      }
      return "";
    }, 10_000);
    console.log("space: reading data lives inside the space", readingStore);
    const bookNote = await page.evaluate(async () => {
      const plugin = window.__qbrPlugin;
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const file = view?.file;
      if (!file) return "";
      let note = await plugin.ensureBookNote(file);
      if (!note) {
        const linked = plugin.settings.bookNoteLinks?.[file.path];
        note = linked ? window.__qbrApp.vault.getAbstractFileByPath(linked) : null;
      }
      return note?.path || plugin.settings.bookNoteLinks?.[file.path] || "";
    });
    if (!bookNote.startsWith("Spaces/E2E 空间/notes/")) throw new Error(`the book note is outside the space: ${bookNote}`);
    console.log("space: book note lives inside the space", bookNote);
    await page.evaluate(async () => {
      const plugin = window.__qbrPlugin;
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      if (!view?.file) return;
      const chat = {
        id: "e2e-space-chat",
        bookPath: view.file.path,
        title: "E2E chat",
        turns: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      await plugin.saveAiChatRecord(chat);
      plugin.settings.aiChatHistory = [chat, ...(plugin.settings.aiChatHistory || []).filter((item) => item.id !== chat.id)];
      await plugin.saveAll();
    });
    const chatFile = await waitFor("the space chat record", () => {
      const root = path.join(userData, "library", "Spaces", "E2E 空间", "reading");
      const pending = [root];
      while (pending.length) {
        const dir = pending.pop();
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
          else if (entry.name === "e2e-space-chat.json") return path.join(dir, entry.name);
        }
      }
      return "";
    }, 10_000);
    console.log("space: AI chat record lives inside the space", chatFile);
    await page.evaluate(() => {
      document.querySelector(".qiaomu-reader-top .qiaomu-reader-ibtn")?.click();
    });
    await page.waitForSelector(".qbr-space-home", { timeout: 15_000 });
    await waitFor("the reader returns to the space", () => page.evaluate(() =>
      document.querySelector(".qbr-space-home .qiaomu-reader-lib-node-on .qbr-space-project-name")?.textContent === "E2E 空间" ? "ok" : ""
    ), 10_000);
    console.log("space: back from the reader returns to the reading space");
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-space-chat-card")]
        .find((node) => node.querySelector(".qbr-space-book-title")?.textContent === "E2E chat");
      card?.click();
    });
    const chatContext = await waitFor("the chat to open its book and companion", () => page.evaluate(() => {
      const reader = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const chat = window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat")[0]?.view;
      if (!reader?.file?.path?.endsWith("Meditations.epub") || chat?.chatRecordId !== "e2e-space-chat") return "";
      return JSON.stringify({ book: reader.file.path, chat: chat.chatRecordId });
    }), 20_000);
    console.log("space: chat opens its book and companion", chatContext);
    await page.evaluate(() => {
      const chatLeaf = window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat")[0];
      chatLeaf?.detach?.();
      document.querySelector(".qiaomu-reader-top .qiaomu-reader-ibtn")?.click();
    });
    await page.waitForSelector(".qbr-space-home", { timeout: 15_000 });
    await waitFor("the chat test returns to the space", () => page.evaluate(() =>
      document.querySelector(".qbr-space-home .qiaomu-reader-lib-node-on .qbr-space-project-name")?.textContent === "E2E 空间" ? "ok" : ""
    ), 10_000);
    const quizFile = path.join(userData, "library", "Spaces", "E2E 空间", "quizzes", "E2E 答题页.html");
    fs.mkdirSync(path.dirname(quizFile), { recursive: true });
    fs.writeFileSync(quizFile, `<!doctype html><html><head><meta charset="utf-8"><script type="application/json" id="quiz-manifest">{"schema":"uvreader.quiz-page/v1","paperId":"e2e","title":"E2E 答题页","questions":[{"id":"q1","number":"1","type":"choice","stemHtml":"1+1=?","options":[{"key":"A","html":"1"},{"key":"B","html":"2"}],"answer":"B","analysisHtml":"1+1=2"}]}</script></head><body><main id="paper"><h1>E2E 答题页</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>1+1=?</div><button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button></section></main></body></html>`, "utf8");
    const extraOutputs = [
      ["translations", "E2E 译文.md", "# E2E 译文\n"],
      ["extracts", "E2E 提取.md", "# E2E 提取\n"],
      ["notes", "E2E 笔记.md", "# E2E 笔记\n"],
      ["exports", "E2E 成品.md", "# E2E 成品\n"],
    ];
    for (const [folder, name, content] of extraOutputs) {
      const file = path.join(userData, "library", "Spaces", "E2E 空间", folder, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, "utf8");
    }
    const docxSource = path.join(userData, "E2E 文档.docx");
    fs.writeFileSync(docxSource, "E2E docx placeholder", "utf8");
    await page.evaluate(async (source) => {
      const api = window.qbrDesktop.spaces;
      const list = await api.list();
      const space = list.find((item) => item.name === "E2E 空间");
      return api.importFiles(space.id, [source]);
    }, docxSource);
    await page.evaluate(async () => {
      await window.__qbrApp.workspace.getLeavesOfType("qbr-home")[0]?.view?.refresh?.();
    });
    await waitFor("the quiz output card", () => page.evaluate(() =>
      [...document.querySelectorAll(".qbr-space-output-card .qbr-space-book-title")].some((node) => node.textContent === "E2E 答题页.html") ? "ok" : ""
    ), 10_000);
    await waitFor("grouped file sections", () => page.evaluate(() => {
      const titles = [...document.querySelectorAll(".qbr-space-file-section .qbr-space-section-title")].map((node) => node.textContent);
      return titles.includes("源文件") && titles.includes("答题页") && titles.includes("笔记与对话") && titles.includes("其它") ? "ok" : "";
    }), 10_000);
    const groupCounts = await page.evaluate(() => Object.fromEntries(
      [...document.querySelectorAll(".qbr-space-file-section")].map((section) => [
        section.querySelector(".qbr-space-section-title")?.textContent || "",
        Number(section.querySelector(".qbr-space-section-count")?.textContent) || 0,
      ]),
    ));
    if (groupCounts["源文件"] !== 2 || groupCounts["答题页"] !== 1 || groupCounts["笔记与对话"] < 1 || groupCounts["其它"] !== 3) {
      throw new Error(`unexpected category counts: ${JSON.stringify(groupCounts)}`);
    }
    const chatTitles = await page.evaluate(() =>
      [...document.querySelectorAll(".qbr-space-chat-card .qbr-space-book-title")].map((node) => node.textContent));
    if (!chatTitles.includes("E2E chat")) throw new Error(`the space chat is missing from 笔记与对话: ${JSON.stringify(chatTitles)}`);
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-space-book[data-source-path]")]
        .find((node) => node.getAttribute("data-file-name") === "Meditations.epub");
      card?.click();
    });
    await waitFor("the source selection to filter derivative categories", () => page.evaluate(() => {
      const selected = document.querySelectorAll(".qbr-space-book[data-source-path].is-selected").length;
      const sections = [...document.querySelectorAll(".qbr-space-file-section")]
        .filter((section) => !section.hidden)
        .map((section) => section.querySelector(".qbr-space-section-title")?.textContent || "");
      const derived = [...document.querySelectorAll(".qbr-space-output-card, .qbr-space-chat-card")]
        .filter((card) => !card.hidden && !card.closest(".qbr-space-file-section[hidden]"))
        .map((card) => card.getAttribute("data-file-name") || "");
      return selected === 1
        && sections.length === 2
        && sections.includes("源文件")
        && sections.includes("笔记与对话")
        && derived.includes("Meditations.md")
        && derived.includes("E2E chat")
        && !derived.includes("E2E 答题页.html") ? "ok" : "";
    }), 5_000);
    console.log("space: selecting a source filters the categories below");
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-space-book[data-source-path]")]
        .find((node) => node.getAttribute("data-file-name") === "E2E 文档.docx");
      card?.querySelector(".qbr-space-source-check")?.click();
    });
    await waitFor("multi-select document tools", () => page.evaluate(() => {
      const bar = document.querySelector(".qbr-space-tools");
      const summary = bar?.querySelector(".qbr-space-tools-summary")?.textContent || "";
      const buttons = [...(bar?.querySelectorAll(".qbr-space-tool-btn") || [])].map((button) => button.textContent || "");
      return summary.includes("2") && buttons.some((text) => text.includes("提取正文")) ? "ok" : "";
    }), 5_000);
    console.log("space: multi-select shows common document tools");
    await page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-space-tools-actions .qbr-space-tool-btn")]
        .find((item) => item.textContent?.includes("提取正文"));
      button?.click();
    });
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    const workshopPrefill = await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-workshop")[0]?.view;
      return {
        tool: view?._tool || "",
        selection: (view?._extractSelection || []).map(String),
      };
    });
    if (workshopPrefill.tool !== "extract"
      || workshopPrefill.selection.length !== 2
      || !workshopPrefill.selection.some((path) => path.endsWith("Meditations.epub"))
      || !workshopPrefill.selection.some((path) => path.endsWith("E2E 文档.docx"))) {
      throw new Error(`the workshop did not receive the selected sources: ${JSON.stringify(workshopPrefill)}`);
    }
    console.log("space: workshop opens with every selected source", workshopPrefill.selection.length);
    await page.evaluate(() => {
      const leaf = window.__qbrApp.workspace.getLeavesOfType("qbr-home")[0];
      if (leaf) window.__qbrApp.workspace.setActiveLeaf(leaf);
    });
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-space-book[data-source-path]")]
        .find((node) => node.getAttribute("data-file-name") === "E2E 文档.docx");
      card?.querySelector(".qbr-space-source-check")?.click();
    });
    await waitFor("multi-select to return to one source", () => page.evaluate(() => {
      const selected = document.querySelectorAll(".qbr-space-book.is-selected").length;
      return selected === 1 ? "ok" : "";
    }), 5_000);
    await page.evaluate(() => document.querySelector(".qbr-space-main")?.click());
    await waitFor("clicking elsewhere to clear the source selection", () => page.evaluate(() => {
      const selected = document.querySelectorAll(".qbr-space-book.is-selected").length;
      const hiddenSections = [...document.querySelectorAll(".qbr-space-file-section")]
        .filter((section) => section.hidden).length;
      return selected === 0 && hiddenSections === 0 ? "ok" : "";
    }), 5_000);
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-space-book[data-source-path]")]
        .find((node) => node.getAttribute("data-file-name") === "E2E 文档.docx");
      card?.click();
    });
    await waitFor("a Word source exposes the answer-page tool", () => page.evaluate(() => {
      const buttons = [...document.querySelectorAll(".qbr-space-tools-actions .qbr-space-tool-btn")]
        .map((button) => button.textContent || "");
      return buttons.some((text) => text.includes("答题页")) ? "ok" : "";
    }), 5_000);
    console.log("space: a Word source exposes the answer-page tool");
    await page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-space-tools-actions .qbr-space-tool-btn")]
        .find((item) => item.textContent?.includes("答题页"));
      button?.click();
    });
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    const answerPageFormats = await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-workshop")[0]?.view;
      return {
        tool: view?._tool || "",
        value: String(view?._convertFormat?.value || ""),
        options: [...(view?._convertFormat?.options || [])].map((option) => ({
          value: option.value,
          label: option.textContent || "",
        })),
        selection: (view?._convertSelection || []).map(String),
      };
    });
    if (answerPageFormats.tool !== "convert"
      || answerPageFormats.value !== "quiz-ai"
      || !answerPageFormats.options.some((option) => option.value === "quiz-ai" && option.label.includes("AI 答题页"))
      || answerPageFormats.options.some((option) => option.value === "quiz-plain")
      || !answerPageFormats.selection.some((path) => path.endsWith("E2E 文档.docx"))) {
      throw new Error(`the answer-page formats are incomplete: ${JSON.stringify(answerPageFormats)}`);
    }
    console.log("space: the workshop offers only the AI answer page");
    await page.evaluate(() => {
      window.__qbrApp.workspace.getLeavesOfType("qbr-workshop")[0]?.detach();
      const leaf = window.__qbrApp.workspace.getLeavesOfType("qbr-home")[0];
      if (leaf) window.__qbrApp.workspace.setActiveLeaf(leaf);
    });
    await page.evaluate(() => document.querySelector(".qbr-space-main")?.click());
    await waitFor("the Word selection clears", () => page.evaluate(() =>
      document.querySelectorAll(".qbr-space-book.is-selected").length === 0 ? "ok" : ""), 5_000);
    const visibleSpaceFiles = () => page.evaluate(() =>
      [...document.querySelectorAll(".qbr-space-main .qbr-space-book")]
        .filter((card) => getComputedStyle(card).display !== "none")
        .map((card) => card.getAttribute("data-file-name") || ""));
    const setSpaceSearch = (value) => page.evaluate((next) => {
      const input = document.querySelector(".qiaomu-reader-lib-search-input");
      if (!input) return false;
      input.value = next;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }, value);
    await setSpaceSearch("E2E 答题页.html");
    await waitFor("searching by filename keeps only the quiz page", async () => {
      const files = await visibleSpaceFiles();
      return files.length === 1 && files[0] === "E2E 答题页.html" ? "ok" : "";
    }, 5_000);
    await setSpaceSearch("Meditations.epub");
    await waitFor("searching by filename keeps only the source book", async () => {
      const files = await visibleSpaceFiles();
      return files.length === 1 && files[0] === "Meditations.epub" ? "ok" : "";
    }, 5_000);
    await setSpaceSearch("不存在的文件");
    await waitFor("a missing filename shows the empty search result", () => page.evaluate(() => {
      const visible = [...document.querySelectorAll(".qbr-space-main .qbr-space-book")]
        .some((card) => getComputedStyle(card).display !== "none");
      const note = document.querySelector(".qbr-space-search-empty");
      return !visible && note?.textContent.includes("没有匹配的文件") ? "ok" : "";
    }), 5_000);
    await setSpaceSearch("");
    await waitFor("clearing the file search restores every card", async () => {
      const files = await visibleSpaceFiles();
      return files.includes("Meditations.epub") && files.includes("E2E 答题页.html") ? "ok" : "";
    }, 5_000);
    console.log("space: file search filters source books and derived documents by filename");
    const sectionState = (title) => page.evaluate((wanted) => {
      const section = [...document.querySelectorAll(".qbr-space-file-section")]
        .find((node) => node.querySelector(".qbr-space-section-title")?.textContent === wanted);
      const head = section?.querySelector(".qbr-space-section-head");
      const body = section?.querySelector(".qbr-space-section-body");
      return {
        exists: Boolean(section),
        expanded: head?.getAttribute("aria-expanded") || "",
        display: body ? getComputedStyle(body).display : "",
      };
    }, title);
    await page.evaluate(() => {
      const section = [...document.querySelectorAll(".qbr-space-file-section")]
        .find((node) => node.querySelector(".qbr-space-section-title")?.textContent === "答题页");
      section?.querySelector(".qbr-space-section-head")?.click();
    });
    await waitFor("the quiz category collapses", async () => {
      const state = await sectionState("答题页");
      return state.exists && state.expanded === "false" && state.display === "none" ? "ok" : "";
    }, 5_000);
    await page.evaluate(async () => {
      await window.__qbrApp.workspace.getLeavesOfType("qbr-home")[0]?.view?.refresh?.();
    });
    await waitFor("the collapsed category survives a refresh", async () => {
      const state = await sectionState("答题页");
      return state.exists && state.expanded === "false" && state.display === "none" ? "ok" : "";
    }, 5_000);
    await page.evaluate(() => {
      const section = [...document.querySelectorAll(".qbr-space-file-section")]
        .find((node) => node.querySelector(".qbr-space-section-title")?.textContent === "答题页");
      section?.querySelector(".qbr-space-section-head")?.click();
    });
    await waitFor("the quiz category expands again", async () => {
      const state = await sectionState("答题页");
      return state.exists && state.expanded === "true" && state.display !== "none" ? "ok" : "";
    }, 5_000);
    console.log("space: file categories collapse and expand");
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-space-book")]
        .find((node) => node.getAttribute("data-file-name") === "E2E 文档.docx");
      card?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    const openedExternal = await waitFor("the docx opens with the system default application", async () => {
      const opened = await app.evaluate(() => globalThis.__qbrExternalOpen || []);
      return opened.find((item) => item.endsWith("E2E 文档.docx")) ? opened : "";
    }, 5_000);
    console.log("space: docx opens in the system application", openedExternal.at(-1));
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-space-output-card")]
        .find((node) => node.querySelector(".qbr-space-book-title")?.textContent === "E2E 答题页.html");
      card?.click();
    });
    const quizOpened = await waitFor("the space quiz in the quiz view", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return view?.path?.endsWith("E2E 答题页.html") ? view.path : "";
    }), 15_000);
    console.log("space: quiz card opens in the quiz view", quizOpened);
    await waitFor("the quiz bridge to report its manifest", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return view?.manifest?.questions?.length ? "ok" : "";
    }), 10_000);
    console.log("space: quiz bridge loaded the manifest");
    await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      view?.contentEl?.querySelector('.qbr-quiz-action[aria-label="关闭答题页"]')?.click();
    });
    const returnedToSpace = await waitFor("the quiz close returns to its space", () => page.evaluate(() => {
      if (window.__qbrApp.workspace.getLeavesOfType("qbr-quiz").length) return "";
      const home = window.__qbrApp.workspace.getLeavesOfType("qbr-home")[0]?.view;
      if (!home || home.containerEl?.hidden) return "";
      const label = home.contentEl?.querySelector(".qiaomu-reader-lib-viewlabel")?.textContent || "";
      return label.startsWith("E2E 空间") ? label : "";
    }), 10_000);
    console.log("space: quiz close returns to the space", returnedToSpace);
    const plainQuizFile = path.join(userData, "library", "Spaces", "E2E 空间", "quizzes", "E2E 普通答题页.html");
    fs.writeFileSync(plainQuizFile, `<!doctype html><html><head><meta charset="utf-8"><script type="application/json" id="quiz-manifest">{"schema":"uvreader.quiz-page/v1","paperId":"e2e-plain","title":"E2E 普通答题页","grading":"ai","questions":[{"id":"q1","number":"1","type":"choice","stemHtml":"1+1=?","options":[{"key":"A","html":"1"},{"key":"B","html":"2"}]}]}</script></head><body><main id="paper"><h1>E2E 普通答题页</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>1+1=? <math display="inline"><mtext>^ { 9 0 } 3 9 \\mathrm { Y }</mtext></math></div><button class="opt" data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button class="opt" data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button></section><button type="button">交卷</button></main><script>document.querySelectorAll('.opt').forEach(function(button){button.addEventListener('click',function(){document.querySelectorAll('.opt').forEach(function(other){other.classList.remove('selected')});button.classList.add('selected')})})</script></body></html>`, "utf8");
    const plainGrading = await page.evaluate(async (file) => {
      const plugin = window.__qbrPlugin;
      plugin.settings.aiEnabled = true;
      plugin.settings.aiProvider = "deepseek";
      plugin.settings.aiModels = { ...(plugin.settings.aiModels || {}), deepseek: "deepseek-v4-flash" };
      plugin.settings.aiBases = { ...(plugin.settings.aiBases || {}), deepseek: "https://api.deepseek.com" };
      plugin.settings.aiThinking = { ...(plugin.settings.aiThinking || {}), deepseek: false };
      plugin.settings.aiKey = "e2e-test-key";
      plugin.settings.aiSecrets = {};
      plugin.openAiChat = async () => {};
      window.qbrDesktop.ai.stream = async (payload) => {
        window.__qbrGradeRequests = [...(window.__qbrGradeRequests || []), payload?.messages?.at(-1)?.content || ""];
        return {
          ok: true,
          answer: JSON.stringify({
            results: [{ id: "q1", state: "correct", feedback: "E2E graded", referenceAnswer: "B" }],
          }),
        };
      };
      const list = await window.qbrDesktop.spaces.list();
      const space = list.find((item) => item.name === "E2E 空间");
      window.qbrOpenQuiz(file, { origin: "space", spaceId: space?.id || "" });
      return space?.id || "";
    }, plainQuizFile);
    if (!plainGrading) throw new Error("the plain quiz has no space id");
    await waitFor("the plain quiz to open", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return view?.path?.endsWith("E2E 普通答题页.html") && view?.manifest?.grading === "ai" ? "ok" : "";
    }), 15_000);
    const plainFrame = page.frameLocator(".qbr-quiz-frame");
    const repairedStem = await plainFrame.locator("[data-quiz-stem]").textContent();
    if (!repairedStem.includes("⁹⁰₃₉Y") || repairedStem.includes("\\mathrm") || repairedStem.includes("mtext")) {
      throw new Error(`the legacy raw LaTeX was not repaired: ${repairedStem}`);
    }
    console.log("space: legacy raw LaTeX repaired by the quiz bridge");
    await plainFrame.locator('.opt[data-value="B"]').click();
    await plainFrame.getByRole("button", { name: "交卷" }).click();
    await waitFor("the plain quiz to be graded by AI", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      const attempt = view?.paper?.attempts?.[0];
      return attempt?.grader === "ai" && attempt?.summary?.ai === true ? "ok" : "";
    }), 20_000);
    await plainFrame.locator("#qbr-ai-grade-result").waitFor({ timeout: 10_000 });
    const gradeText = await plainFrame.locator("#qbr-ai-grade-result").textContent();
    if (!gradeText.includes("AI 判分") || !gradeText.includes("100%") || !gradeText.includes("错误 0")) {
      throw new Error(`the AI grade panel is incomplete: ${gradeText}`);
    }
    const plainAttempt = await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return {
        requests: window.__qbrGradeRequests || [],
        attempt: view?.paper?.attempts?.[0] || null,
        manifestAnswer: view?.manifest?.questions?.[0]?.answer,
      };
    });
    if (plainAttempt.manifestAnswer !== undefined
      || plainAttempt.attempt?.aiDetails?.[0]?.feedback !== "E2E graded"
      || !plainAttempt.requests.some((text) => text.includes("1+1=?"))) {
      throw new Error(`the plain quiz attempt is incomplete: ${JSON.stringify(plainAttempt)}`);
    }
    console.log("space: legacy plain quiz graded by AI", JSON.stringify({
      score: plainAttempt.attempt.summary.score,
      feedback: plainAttempt.attempt.aiDetails[0].feedback,
    }));
    await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      view?.contentEl?.querySelector('.qbr-quiz-action[aria-label="关闭答题页"]')?.click();
    });
    await waitFor("the plain quiz closes", () => page.evaluate(() =>
      window.__qbrApp.workspace.getLeavesOfType("qbr-quiz").length === 0 ? "ok" : ""), 10_000);
    const multiQuestionFile = path.join(userData, "library", "Spaces", "E2E 空间", "quizzes", "E2E 多题.AI答题页.html");
    fs.writeFileSync(multiQuestionFile, `<!doctype html><html><head><meta charset="utf-8"><script type="application/json" id="quiz-manifest">{"schema":"uvreader.quiz-page/v1","paperId":"e2e-multi","title":"E2E 多题","questions":[{"id":"q1","number":"1","type":"choice","stemHtml":"第一题","options":[{"key":"A","html":"1"},{"key":"B","html":"2"}],"answer":"B","analysisHtml":"解析一"},{"id":"q2","number":"2","type":"true_false","stemHtml":"第二题","answer":"T","analysisHtml":"解析二"}]}</script></head><body><main id="paper"><h1>E2E 多题</h1><section class="q-card" data-quiz-id="q1"><div data-quiz-stem>第一题 <span class="temml-error">ParseError: bad formula</span></div><button data-quiz-id="q1" data-value="A"><span class="opt-text">1</span></button><button data-quiz-id="q1" data-value="B"><span class="opt-text">2</span></button><div style="height:900px"></div></section><section class="q-card" data-quiz-id="q2"><div data-quiz-stem>第二题</div></section></main></body></html>`, "utf8");
    await page.evaluate(async () => {
      await window.__qbrApp.workspace.getLeavesOfType("qbr-home")[0]?.view?.refresh?.();
    });
    await page.evaluate(({ file, spaceId }) => {
      window.qbrOpenQuiz(file, { origin: "space", spaceId });
    }, { file: multiQuestionFile, spaceId: plainGrading });
    await waitFor("the multi-question AI page opens", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return view?.path?.endsWith("E2E 多题.AI答题页.html") && view?.manifest?.questions?.length === 2 ? "ok" : "";
    }), 15_000);
    const multiFrame = page.frameLocator(".qbr-quiz-frame");
    const multiText = await multiFrame.locator("body").textContent();
    if (multiText.includes("ParseError") || multiText.includes("temml-error")) {
      throw new Error(`the legacy Temml error was not cleaned: ${multiText.slice(0, 200)}`);
    }
    console.log("space: multi-question AI page cleaned its legacy Temml error");
    await multiFrame.locator('[data-quiz-id="q2"]').evaluate((node) => node.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(120);
    const currentQuestion = await page.evaluate(async () => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return view ? await view._currentQuestionId(null) : "";
    });
    if (currentQuestion !== "q2") {
      throw new Error(`the quiz current question did not follow the viewport: ${currentQuestion}`);
    }
    console.log("space: quiz current-question follows the viewport");
    await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      view?.contentEl?.querySelector('.qbr-quiz-action[aria-label="关闭答题页"]')?.click();
    });
    await waitFor("the multi-question page closes", () => page.evaluate(() =>
      window.__qbrApp.workspace.getLeavesOfType("qbr-quiz").length === 0 ? "ok" : ""), 10_000);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

async function runHomeScenario() {
  const { app, page, userData } = await launch("");
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    const cards = await waitFor("home cards", async () => {
      const count = await page.evaluate(() => document.querySelectorAll(".qbr-home-card").length);
      return count ? String(count) : "";
    }, 20_000);
    const navState = await page.evaluate(() => {
      const button = document.querySelector(".qbr-nav-btn");
      const label = button?.querySelector(".qbr-nav-label");
      return {
        collapsed: document.body.classList.contains("qbr-nav-collapsed"),
        toggle: Boolean(document.querySelector("#qbr-nav-toggle")),
        labelSize: label ? getComputedStyle(label).fontSize : "",
        labelWidth: label ? label.getBoundingClientRect().width : 0,
        direction: button ? getComputedStyle(button).flexDirection : "",
        label: label?.textContent || "",
      };
    });
    if (!navState.collapsed || navState.toggle) throw new Error(`the main navigation should stay collapsed: ${JSON.stringify(navState)}`);
    if (!(parseFloat(navState.labelSize) > 0) || navState.direction !== "column" || navState.labelWidth <= 0) {
      throw new Error(`the main navigation should show labels under the icons, saw ${JSON.stringify(navState)}`);
    }
    if (navState.label !== "悦空间") throw new Error(`unexpected main navigation label: ${navState.label}`);
    console.log("home: main navigation labels sit under the icons");
    const clicked = await page.evaluate(() => {
      const card = [...document.querySelectorAll(".qbr-home-card")]
        .find((entry) => entry.textContent.includes("Alice in Wonderland"));
      card?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return Boolean(card);
    });
    if (!clicked) throw new Error("the home page has no Alice in Wonderland card");
    await waitFor("reader opened from the home page", () => readerReady(page), 30_000);
    // A home card hands over a vault-relative path: the book is already in the
    // library, so opening it must reuse it instead of importing a copy.
    const opened = await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view?.file?.path || "");
    if (!opened.endsWith("Alice in Wonderland.epub") || opened.includes(" (")) {
      throw new Error(`the home page should open the library copy in place, saw ${opened}`);
    }
    const copies = await page.evaluate(() => window.__qbrApp.vault.getFiles()
      .filter((f) => f.extension === "epub" && f.basename.startsWith("Alice in Wonderland")).length);
    if (copies !== 1) throw new Error(`opening a library book from the home page copied it (${copies} copies)`);
    console.log("home: opened a book from the home page", cards, "cards, library copy reused");
    // The native menu bar stays hidden (Alt still reveals it).
    const menuBarVisible = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      return window ? window.isMenuBarVisible() : null;
    });
    if (menuBarVisible !== false) throw new Error(`the native menu bar should be hidden, saw ${menuBarVisible}`);
    console.log("home: native menu bar hidden");
    // 历史遗留的库外阅读记录(导入修复前以绝对路径记录)不得出现在「继续阅读」。
    const leaked = await page.evaluate(async () => {
      const plugin = window.__qbrPlugin;
      await plugin._readingStore().saveBook(
        "C:/outside/stale.epub",
        "progress",
        { pct: 0, percent: 0, lastRead: Date.now() },
        { title: "stale", format: "epub" },
      );
      await plugin._loadBooksLayout();
      return Object.keys(plugin.progress || {}).filter((key) => key.includes("outside"));
    });
    if (leaked.length) throw new Error(`an outside reading record leaked into progress: ${leaked}`);
    await page.waitForTimeout(1500);
    const staleCard = await page.evaluate(() => [...document.querySelectorAll(".qbr-home-card")]
      .some((card) => card.textContent.includes("stale")));
    if (staleCard) throw new Error("the stale outside record rendered a home card");
    console.log("home: outside reading records stay out of 继续阅读");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

async function runWorkshopScenario() {
  const sidecarDir = process.env.QBR_OCR_SIDECAR || "D:\\projects\\auto_chat";
  // 假引擎:用来真跑「停止引擎」这条 IPC(应用会 kill 它记录下来的 pid)。
  let engineKeeper = null;
  const { app, page, userData } = await launch("", {
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          ocrScannedPdf: true,
          ocrSidecarDir: sidecarDir,
          ocrPython: process.env.QBR_OCR_PYTHON || "python",
          // 这个场景自己测启停;别让启动时的「自动开启」也来抢(它没有真引擎,会等超时)。
          engineAutoStart: false,
        },
      }, null, 2));
      const engineDir = path.join(dir, "engine-root", "9.9.9");
      fs.mkdirSync(engineDir, { recursive: true });
      fs.writeFileSync(path.join(engineDir, "engine.json"), JSON.stringify({ engineVersion: "9.9.9", platform: "test" }), "utf8");
      fs.writeFileSync(path.join(engineDir, "token.txt"), "stub-token", "utf8");
      engineKeeper = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { detached: true, stdio: "ignore" });
      engineKeeper.unref();
      fs.writeFileSync(path.join(engineDir, "engine.pid"), JSON.stringify({ pid: engineKeeper.pid, port: 8760, startedAt: Date.now() }), "utf8");
    },
  });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    const rail = await page.evaluate(() => {
      const buttons = [...document.querySelectorAll(".qbr-workshop-rail button")];
      return {
        count: buttons.length,
        labels: buttons.map((b) => b.textContent.trim()),
        active: buttons.filter((b) => b.classList.contains("is-active")).map((b) => b.dataset.tool),
      };
    });
    if (rail.count < 5) throw new Error(`the workshop rail should list every tool: ${JSON.stringify(rail)}`);
    if (!rail.labels.includes("文字层") || !rail.labels.includes("电子书制作")) {
      throw new Error(`unexpected workshop rail: ${JSON.stringify(rail.labels)}`);
    }
    // 处理组的顺序:文字层 → 格式转换 → 内容提取 → 电子书制作。
    const head = rail.labels.slice(0, 4);
    if (head.join("|") !== "文字层|格式转换|内容提取|电子书制作") {
      throw new Error(`unexpected workshop rail order: ${JSON.stringify(head)}`);
    }
    // Switching tools shows exactly one panel.
    const convert = await page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-workshop-rail button")].find((b) => b.dataset.tool === "convert");
      button?.click();
      const visible = [...document.querySelectorAll(".qbr-workshop-panel")].filter((panel) => !panel.hidden);
      return { visible: visible.map((panel) => panel.dataset.tool), title: visible[0]?.querySelector("h2 b")?.textContent || "" };
    });
    if (convert.visible.length !== 1 || convert.visible[0] !== "convert" || convert.title !== "格式转换") {
      throw new Error(`the convert panel did not open alone: ${JSON.stringify(convert)}`);
    }
    console.log("workshop: page opens with", rail.count, "tools; panel switching ok");
    // 内容提取面板:标题就是「内容提取」+ EXTRACT;会误导的预设矩阵已撤掉(选中无效果)。
    const extract = await page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-workshop-rail button")].find((b) => b.dataset.tool === "extract");
      button?.click();
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='extract']");
      return {
        title: panel?.querySelector("h2 b")?.textContent || "",
        en: panel?.querySelector("h2 span")?.textContent.trim() || "",
        presets: panel ? panel.querySelectorAll(".qbr-workshop-preset").length : -1,
      };
    });
    if (extract.title !== "内容提取" || extract.en.toLowerCase() !== "extract" || extract.presets !== 0) {
      throw new Error(`the extract panel should be plain 内容提取 without a preset matrix: ${JSON.stringify(extract)}`);
    }
    // 格式转换面板:预设卡片点击后有可见的选中态。
    const preset = await page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-workshop-rail button")].find((b) => b.dataset.tool === "convert");
      button?.click();
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='convert']");
      const ready = [...panel.querySelectorAll(".qbr-workshop-preset.is-ready")];
      const first = ready[0];
      const before = Boolean(first?.classList.contains("is-selected"));
      first?.click();
      const after = Boolean(first?.classList.contains("is-selected"));
      return { ready: ready.length, before, after, label: first?.querySelector("b")?.textContent || "" };
    });
    if (!preset.ready || !preset.before || !preset.after) {
      throw new Error(`the convert preset should show a visible selected state: ${JSON.stringify(preset)}`);
    }
    console.log("workshop: extract is plain 内容提取 (no preset matrix); convert preset selected:", preset.label);
    // 选「图片 → PDF」后,转换专用控件要让位;切回「文档互转」再回来(预设决定后续操作)。
    const imgPreset = await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='convert']");
      const cards = [...panel.querySelectorAll(".qbr-workshop-preset")];
      const find = (text) => cards.find((card) => (card.querySelector("b")?.textContent || "").includes(text));
      const rows = [...panel.querySelectorAll(".qbr-workshop-row")];
      const hidden = (text) => rows.filter((row) => (row.textContent || "").includes(text)).every((row) => row.hidden);
      const labelOf = () => [...panel.querySelectorAll("button")].find((b) => /打包为 PDF|开始转换/.test(b.textContent || ""))?.textContent || "";
      find("图片")?.click();
      const imgLabel = labelOf();
      const formatHidden = hidden("目标格式");
      const parseHidden = hidden("解析方式");
      find("文档互转")?.click();
      return { formatHidden, parseHidden, imgLabel, formatBack: !hidden("目标格式"), docLabel: labelOf() };
    });
    if (!imgPreset.formatHidden || !imgPreset.parseHidden) {
      throw new Error(`图片 → PDF should hide the conversion-only rows: ${JSON.stringify(imgPreset)}`);
    }
    if (imgPreset.imgLabel !== "打包为 PDF" || !imgPreset.formatBack || imgPreset.docLabel !== "开始转换") {
      throw new Error(`the panel should follow the preset: ${JSON.stringify(imgPreset)}`);
    }
    console.log("workshop: preset switches the panel (图片 → PDF hides format/parse, button says 打包为 PDF)");
    // 「EPUB → Markdown」预设:选中后目标格式预选 md(2026-10-18,W2-3)。
    const epubPreset = await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='convert']");
      const cards = [...panel.querySelectorAll(".qbr-workshop-preset")];
      const find = (text) => cards.find((card) => (card.querySelector("b")?.textContent || "").includes(text));
      const card = find("EPUB → Markdown");
      card?.click();
      const select = [...panel.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "markdown"));
      const value = select?.value || "";
      find("文档互转")?.click();
      return { found: Boolean(card), value };
    });
    if (!epubPreset.found || epubPreset.value !== "markdown") {
      throw new Error(`EPUB → Markdown should preselect the md target: ${JSON.stringify(epubPreset)}`);
    }
    console.log("workshop: EPUB → Markdown preselects the markdown target");
    // 「打开 设置 → 书坊」应当直接落在书坊 tab 上,并在那里原地给检测结果。
    // 书坊引擎:用本地 stub 服务验证「设置 → 书坊」的探测、令牌与能力清单(真引擎由 scripts/engine-e2e.mjs 覆盖)。
    const stubPort = await new Promise((resolve) => {
      const probe = http.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
      });
    });
    const engineCalls = [];
    const engineStub = http.createServer((req, res) => {
      engineCalls.push(`${req.method} ${req.url}`);
      if (String(req.headers.authorization || "") !== "Bearer stub-token") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "令牌不对" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url.startsWith("/v1/jobs")) {
        res.end(JSON.stringify({
          jobs: [{ id: "stub-1", kind: "text-layer", status: "done", done: 3, total: 3, summary: "{\"source\": \"stub.pdf\"}", createdAt: Date.now() / 1000, finishedAt: Date.now() / 1000 }],
        }));
        return;
      }
      if (req.url.startsWith("/v1/health")) {
        res.end(JSON.stringify({
          ok: true,
          engineVersion: "9.9.9",
          capabilities: {
            python: { ok: true, kind: "bundled", detail: "3.12.0" },
            pdfTool: { ok: true, kind: "bundled", detail: "pdf_tool · stub" },
            docvortex: { ok: false, kind: "external", installable: true, component: "docvortex", detail: "没配置 DocVortex", fix: "引擎能把它装进自己的 Python" },
            jobKinds: ["text-layer"],
          },
        }));
        return;
      }
      res.end(JSON.stringify({ config: { pdfToolDir: "", hasMineruToken: false }, path: "stub" }));
    });
    await new Promise((resolve) => engineStub.listen(stubPort, "127.0.0.1", resolve));
    const mineru = await page.evaluate(async (enginePort) => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const link = [...document.querySelectorAll(".qbr-workshop-panel[data-tool='convert'] button")]
        .find((b) => b.textContent === "打开 设置 → 书坊");
      link?.click();
      await wait(2200);
      const activeTab = [...document.querySelectorAll(".qiaomu-reader-set-tab")]
        .find((b) => b.classList.contains("qiaomu-reader-set-tab-on"))?.textContent || "";
      const tabLabels = [...document.querySelectorAll(".qiaomu-reader-set-tab")].map((b) => (b.textContent || "").trim());
      const wrapped = Boolean(window.__qbrPlugin?.settingsTab?._qbrWorkshopTab);
      const tabFlag = String(window.__qbrPlugin?.settingsTab?._tab || "");
      const bodyTab = document.querySelector(".qiaomu-reader-set-body")?.dataset?.tab || "";
      const body = document.querySelector(".qiaomu-reader-set-body");
      const tab = activeTab === "书坊" ? { textContent: activeTab } : null;
      // 现场打一条假路径:不带失焦(input 事件)也要进设置,并出现在「已试」里。
      const exeRow = [...(body?.querySelectorAll(".qbr-workshop-row") || [])]
        .find((row) => (row.textContent || "").includes("本地 MinerU 程序"));
      const exeField = exeRow?.querySelector("input");
      if (exeField) {
        exeField.value = "C:\\no-such-dir\\mineru-kit.exe";
        exeField.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const button = [...(body?.querySelectorAll("button") || [])].find((b) => b.textContent === "检测本地 MinerU");
      button?.click();
      await wait(1600);
      const text = button?.closest(".qbr-workshop-row")?.querySelector(".qbr-mineru-status")?.textContent || "";
      // 书坊引擎:填 stub 地址 + 令牌 → 「检测引擎」→ 状态行与能力清单。
      const findRow = (label) => [...(body?.querySelectorAll(".qbr-workshop-row") || [])].find((row) => (row.textContent || "").includes(label));
      const engineUrlField = findRow("服务地址")?.querySelector("input");
      if (engineUrlField) {
        engineUrlField.value = `http://127.0.0.1:${enginePort}`;
        engineUrlField.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const tokenField = [...(body?.querySelectorAll(".qbr-workshop-row") || [])]
        .filter((row) => (row.textContent || "").includes("令牌"))
        .map((row) => row.querySelector("input"))
        .find((input) => input && input.value === "");
      if (tokenField) {
        tokenField.value = "stub-token";
        tokenField.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const engineButton = [...(body?.querySelectorAll("button") || [])].find((b) => b.textContent === "检测引擎");
      engineButton?.click();
      await wait(1800);
      const engineStatus = engineButton?.closest(".qbr-workshop-row")?.querySelector(".qbr-mineru-status")?.textContent || "";
      // E3b:一键安装/更新的入口要在卡片里(真下载 130MB,不进 e2e;runner 由单元测试覆盖)。
      const engineInstallButtons = [...(body?.querySelectorAll("button") || [])]
        .map((b) => b.textContent)
        .filter((text) => text === "下载并安装引擎" || text === "从本地包安装");
      // 引擎进程入口:状态 + 启动/停止 + 启动应用时自动开启(引擎是独立服务,应用重启不会带起它)。
      const engineServiceButtons = [...(body?.querySelectorAll("button") || [])]
        .map((b) => b.textContent)
        .filter((text) => text === "启动引擎" || text === "停止引擎");
      const engineAutoStart = [...(body?.querySelectorAll("label") || [])]
        .some((label) => /自动开启书坊引擎/.test(label.textContent || "") && Boolean(label.querySelector("input[type='checkbox']")));
      const sectionTitles = [...(body?.querySelectorAll(".qbr-workshop-card") || [])].map((el) => (el.querySelector("h3")?.textContent || el.querySelector("summary")?.textContent || "").trim());
      const fallback = body?.querySelector("details.qbr-workshop-fallback") || null;
      const fallbackSummary = String(fallback?.querySelector("summary")?.textContent || "");
      const fallbackCards = fallback ? [...fallback.querySelectorAll(".qbr-workshop-card h3")].map((h) => h.textContent.trim()) : [];
      // E4:引擎能自己装的组件(DocVortex)要给「装到引擎」按钮。
      const engineComponentButton = [...(body?.querySelectorAll("button") || [])].find((b) => b.textContent === "装到引擎");
      const engineCaps = [...(body?.querySelectorAll(".qbr-workshop-engine-caps > div") || [])].map((el) => el.textContent || "");
      // 手工验证入口:「查看引擎作业」要把引擎的作业清单渲染出来。
      const jobsButton = [...(body?.querySelectorAll("button") || [])].find((b) => b.textContent === "查看引擎作业");
      jobsButton?.click();
      await wait(1200);
      const engineJobs = [...(body?.querySelectorAll(".qbr-workshop-engine-caps > div") || [])].map((el) => el.textContent || "");
      // 链路探测要原地出结果(不再「已入队」跳到书坊任务)。
      const ocrButton = [...(body?.querySelectorAll("button") || [])].find((b) => b.textContent === "检测文字层链路");
      ocrButton?.click();
      await wait(2500);
      const ocrText = ocrButton?.closest(".qbr-workshop-row")?.querySelector(".qbr-mineru-status")?.textContent || "";
      document.querySelector('[data-route="workshop"]')?.click();
      // 启停 IPC:伪造的引擎目录 + 一个活着的 pid → service 要看见它,stop 要真的停(这条以前只断言按钮在)。
      const engineServiceBefore = await window.qbrDesktop.engine.service();
      const engineStop = await window.qbrDesktop.engine.stop();
      const engineServiceAfter = await window.qbrDesktop.engine.service();
      return { link: Boolean(link), tab: Boolean(tab), activeTab, tabLabels, wrapped, tabFlag, bodyTab, found: Boolean(button), text, ocrFound: Boolean(ocrButton), ocrText, typedSaved: String(window.__qbrPlugin?.settings?.mineruLocalExe || ""), engineStatus, engineCaps, engineJobs, engineInstallButtons, engineServiceButtons, engineAutoStart, engineServiceBefore, engineStop, engineServiceAfter, sectionTitles, fallbackSummary, fallbackCards, engineComponentButton: Boolean(engineComponentButton), engineUrlSaved: String(window.__qbrPlugin?.settings?.engineUrl || "") };
    }, stubPort);
    if (!mineru.link || !mineru.tab) throw new Error(`「打开 设置 → 书坊」应跳到书坊 tab:${JSON.stringify(mineru)}`);
    if (!mineru.found) throw new Error(`书坊 tab 里应该有「检测本地 MinerU」:${JSON.stringify(mineru)}`);
    if (/不支持/.test(mineru.text) || /检测中/.test(mineru.text) || /未检测/.test(mineru.text)) {
      throw new Error(`检测本地 MinerU should reach the bridge and report a real state: ${mineru.text}`);
    }
    if (!mineru.ocrFound || /未检测|检测中|已入队/.test(mineru.ocrText)) {
      throw new Error(`检测文字层链路 should report inline: ${JSON.stringify(mineru)}`);
    }
    // 书坊引擎:状态行要显示 stub 的版本与能力,能力清单逐项给 ✓/✗,地址要存进设置。
    if (!/9\.9\.9/.test(mineru.engineStatus) || !/pdf_tool/.test(mineru.engineStatus)) {
      throw new Error(`检测引擎 should show the stub's version and capabilities: ${JSON.stringify(mineru.engineStatus)}`);
    }
    if (!mineru.engineCaps.some((line) => /pdf_tool/.test(line) && line.includes("✓"))
      || !mineru.engineCaps.some((line) => /DocVortex/.test(line) && line.includes("✗"))) {
      throw new Error(`能力清单应逐项给 ✓/✗ 与说明:${JSON.stringify(mineru.engineCaps)}`);
    }
    if (!String(mineru.engineUrlSaved).includes("127.0.0.1")) {
      throw new Error(`引擎地址要存进设置:${mineru.engineUrlSaved}`);
    }
    if (!engineCalls.some((call) => /GET \/v1\/health/.test(call))) {
      throw new Error(`应用应当真的去探测引擎:${JSON.stringify(engineCalls)}`);
    }
    if (!mineru.engineJobs.some((line) => /text-layer/.test(line) && /done/.test(line))) {
      throw new Error(`「查看引擎作业」应渲染引擎的作业清单:${JSON.stringify(mineru.engineJobs)}`);
    }
    if (!engineCalls.some((call) => /GET \/v1\/jobs/.test(call))) {
      throw new Error(`作业清单要走引擎的 /v1/jobs:${JSON.stringify(engineCalls)}`);
    }
    if (mineru.engineInstallButtons.length !== 2) {
      throw new Error(`引擎卡片要有「下载并安装引擎」与「从本地包安装」:${JSON.stringify(mineru.engineInstallButtons)}`);
    }
    // E4:如实说明「自带 / 另外装」+ 引擎能装的组件给按钮。
    if (!mineru.engineCaps.some((line) => /引擎包里自带/.test(line)) || !mineru.engineCaps.some((line) => /还要另外装/.test(line))) {
      throw new Error(`能力清单要先如实说明「自带 / 另外装」:${JSON.stringify(mineru.engineCaps)}`);
    }
    if (!mineru.engineComponentButton) {
      throw new Error(`DocVortex 不可用、引擎又能装时,要给「装到引擎」按钮:${JSON.stringify(mineru.engineCaps)}`);
    }
    // 引擎进程入口:启动 / 停止 / 启动应用时自动开启。
    if (!mineru.engineServiceButtons.includes("启动引擎") || !mineru.engineServiceButtons.includes("停止引擎")) {
      throw new Error(`引擎卡片要有「启动引擎」「停止引擎」:${JSON.stringify(mineru.engineServiceButtons)}`);
    }
    if (!mineru.engineAutoStart) {
      throw new Error("引擎卡片要有「启动应用时自动开启书坊引擎」的勾选");
    }
    // 启停 IPC 真跑一遍:伪造的引擎目录 + 活着的 pid → service 看见它,stop 真停掉。
    if (!mineru.engineServiceBefore?.installed || !mineru.engineServiceBefore?.running) {
      throw new Error(`engine.service 应该看到伪造的已装引擎在运行:${JSON.stringify(mineru.engineServiceBefore)}`);
    }
    if (!mineru.engineStop?.ok) {
      throw new Error(`停止引擎要真的成功(不是按钮在就行):${JSON.stringify(mineru.engineStop)}`);
    }
    if (mineru.engineServiceAfter?.running) {
      throw new Error(`停完不该还在运行:${JSON.stringify(mineru.engineServiceAfter)}`);
    }
    // 配置不再重复摆放:引擎卡在最前,「本机工具」折叠到最末,里面是三条回退路径。
    if (!/^书坊$/.test(mineru.sectionTitles[0]) || !/书坊引擎/.test(mineru.sectionTitles[1] || "")) {
      throw new Error(`书坊开关之后应该紧跟「书坊引擎」:${JSON.stringify(mineru.sectionTitles)}`);
    }
    if (!/本机工具/.test(mineru.fallbackSummary)) {
      throw new Error(`要有「本机工具(回退用)」的折叠块:${JSON.stringify(mineru.fallbackSummary)}`);
    }
    for (const name of ["扫描版 PDF 文字层", "DocVortex", "Calibre"]) {
      if (!mineru.fallbackCards.some((title) => title.includes(name))) {
        throw new Error(`「${name}」应该收进本机回退块:${JSON.stringify(mineru.fallbackCards)}`);
      }
    }
    console.log("workshop: 书坊引擎探测与能力清单(带令牌)", String(mineru.engineStatus).slice(0, 40));
    // 服务停了之后再检测:要如实报「不可用」,不能装作还在。
    await new Promise((resolve) => engineStub.close(resolve));
    const engineDown = await page.evaluate(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const body = document.querySelector(".qiaomu-reader-set-body");
      const button = [...(body?.querySelectorAll("button") || [])].find((b) => b.textContent === "检测引擎");
      button?.click();
      await wait(2500);
      return button?.closest(".qbr-workshop-row")?.querySelector(".qbr-mineru-status")?.textContent || "";
    });
    if (!/不可用/.test(engineDown)) throw new Error(`引擎停了应报不可用:${engineDown}`);
    console.log("workshop: 引擎不可用时如实报错");
    if (mineru.typedSaved !== "C:\\no-such-dir\\mineru-kit.exe") {
      throw new Error(`刚输入的路径应立刻进设置(不用失焦):${JSON.stringify(mineru.typedSaved)}`);
    }
    console.log("settings: 书坊 tab reports local MinerU —", mineru.text, "· text layer —", mineru.ocrText);
    // The nav route returns home and the workshop remembers the last tool.
    await page.click('[data-route="home"]');
    await page.waitForSelector(".qbr-home-view", { timeout: 10_000 });
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 10_000 });
    const remembered = await page.evaluate(() => (
      document.querySelector(".qbr-workshop-rail button.is-active")?.dataset.tool || ""
    ));
    if (remembered !== "convert") throw new Error(`the workshop should remember the last tool, saw ${remembered}`);
    console.log("workshop: route remembers the last tool");
    // The task queue: an environment self-check (OCR sidecar probe) started
    // through the bridge lands in the tasks panel with its output.
    const hasSidecar = fs.existsSync(path.join(sidecarDir, "pdf_tool", "reader", "server.py"));
    if (hasSidecar) {
      const started = await page.evaluate(() => window.qbrDesktop.workshop.start({
        kind: "probe",
        title: "环境自检",
        detail: "OCR 程序",
        payload: {
          settings: {
            ocrSidecarDir: window.__qbrPlugin.settings.ocrSidecarDir,
            ocrPython: window.__qbrPlugin.settings.ocrPython,
          },
        },
      }));
      const finished = await waitFor("workshop probe task", () => page.evaluate(async (id) => {
        const state = await window.qbrDesktop.workshop.list();
        const task = state.tasks.find((entry) => entry.id === id);
        return task && task.status !== "running" && task.status !== "queued" ? task.status : "";
      }, started), 30_000);
      if (finished !== "done") throw new Error(`the probe task should finish done, saw ${finished}`);
      await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="tasks"]')?.click());
      const shown = await waitFor("task listed in the panel", () => page.evaluate(() => {
        const row = document.querySelector(".qbr-workshop-task");
        return row ? row.textContent.replace(/\s+/g, " ").trim() : "";
      }), 10_000);
      console.log("workshop: task queue probe finished and is listed —", shown.slice(0, 70));
    } else {
      console.log("workshop: task queue probe skipped — no pdf_tool sidecar at", sidecarDir);
    }
    // 书坊入口开关:关闭后导航隐藏、书坊页打不开;但「设置 → 书坊」标签页始终在,
    // 用真正的勾选框能再打开 —— 不能出现「关了就打不开」的死锁。
    const navToggle = await page.evaluate(async () => {
      const plugin = window.__qbrPlugin;
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const button = () => [...document.querySelectorAll("[data-route]")].find((entry) => entry.dataset.route === "workshop");
      const visible = () => {
        const node = button();
        return Boolean(node) && getComputedStyle(node).display !== "none";
      };
      plugin.settings.workshopEnabled = false;
      window.__qbrApp.workspace.trigger("layout-change");
      await wait(80);
      // 查**计算样式**,不是 button.hidden —— 类选择器的 display 会盖过 [hidden],只查属性会漏(踩过)。
      const hidden = !visible();
      document.querySelector('[data-route="settings"]')?.click();
      await wait(500);
      const tab = [...document.querySelectorAll(".qiaomu-reader-set-tab")].find((entry) => (entry.textContent || "").trim() === "书坊");
      tab?.click();
      await wait(500);
      const switchInput = [...(document.querySelectorAll(".qiaomu-reader-set-body input[type='checkbox']") || [])]
        .find((input) => /书坊/.test(String(input.closest("label")?.textContent || "")));
      if (switchInput) {
        switchInput.checked = true;
        switchInput.dispatchEvent(new Event("change", { bubbles: true }));
      }
      await wait(200);
      return {
        hidden,
        settingsTab: Boolean(tab),
        switchFound: Boolean(switchInput),
        shown: visible(),
        enabled: plugin.settings?.workshopEnabled !== false,
      };
    });
    if (!navToggle.hidden || !navToggle.settingsTab || !navToggle.switchFound || !navToggle.shown || !navToggle.enabled) {
      throw new Error(`书坊关了要能再从「设置 → 书坊」打开(不能锁死):${JSON.stringify(navToggle)}`);
    }
    console.log("workshop: nav hidden, then re-enabled from 设置 → 书坊 (no lockout)");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

async function runWorkshopOcrScenario() {
  const sidecarDir = process.env.QBR_OCR_SIDECAR || "D:\\projects\\auto_chat";
  const scanSource = path.join(sidecarDir, "pdf_tool", "pdfs", "small_ocr.pdf");
  if (!fs.existsSync(path.join(sidecarDir, "pdf_tool", "reader", "server.py")) || !fs.existsSync(scanSource)) {
    console.log("workshop-ocr: skipped — no pdf_tool sidecar at", sidecarDir);
    return;
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-ocr-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-ocr-outside-"));
  fs.mkdirSync(path.join(userData, "library", "Books"), { recursive: true });
  fs.copyFileSync(scanSource, path.join(userData, "library", "Books", "扫描件测试.pdf"));
  fs.copyFileSync(scanSource, path.join(outsideDir, "扫描件测试.pdf"));
  const { app, page } = await launch("", {
    userData,
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          ocrScannedPdf: true,
          ocrSidecarDir: sidecarDir,
          ocrPython: process.env.QBR_OCR_PYTHON || "python",
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    // 文字层工具是默认面板:选书 → 生成文字层。
    const picked = await page.evaluate(() => {
      const pick = [...document.querySelectorAll(".qbr-workshop-panel[data-tool='ocr'] button")]
        .find((button) => button.textContent.includes("选择书库文件"));
      pick?.click();
      const row = [...document.querySelectorAll(".qbr-workshop-book")]
        .find((entry) => entry.textContent.includes("扫描件测试"));
      const box = row?.querySelector("input");
      if (box) { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); }
      return Boolean(row);
    });
    if (!picked) throw new Error("the vault PDF was not listed in the text-layer picker");
    await page.evaluate(() => {
      const start = [...document.querySelectorAll(".qbr-workshop-panel[data-tool='ocr'] button")]
        .find((button) => button.textContent.includes("开始处理"));
      start?.click();
    });
    const cached = await waitFor("text-layer task", () => page.evaluate(async () => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.kind === "ocr-cache" && entry.status !== "running" && entry.status !== "queued");
      return task ? `${task.status}|${task.output}` : "";
    }), 300_000);
    if (!cached.startsWith("done")) throw new Error(`the text-layer task should finish done: ${cached}`);
    if (!/2 页文字层已生成/.test(cached)) throw new Error(`unexpected text-layer output: ${cached}`);
    const pageCache = fs.readdirSync(path.join(userData, "ocr-cache"));
    const fingerprint = pageCache.find((name) => name.startsWith("sha1-"));
    if (!fingerprint) throw new Error("the text layer did not land in the reader's OCR cache");
    console.log("workshop-ocr: text layer generated —", cached.slice(0, 40));

    // 导出可搜索 PDF:默认命名 .uvtext.pdf,落回书库。
    await page.evaluate(() => {
      document.querySelector('input[name="qbr-ocr-mode"][value="export"]')?.click();
      const start = [...document.querySelectorAll(".qbr-workshop-panel[data-tool='ocr'] button")]
        .find((button) => button.textContent.includes("开始处理"));
      start?.click();
    });
    const exported = await waitFor("searchable export task", () => page.evaluate(async () => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.kind === "ocr-export" && entry.status !== "running" && entry.status !== "queued");
      return task ? `${task.status}|${task.output}` : "";
    }), 300_000);
    if (!exported.startsWith("done")) throw new Error(`the export task should finish done: ${exported}`);
    const exportPath = path.join(userData, "library", "Books", "扫描件测试.uvtext.pdf");
    if (!fs.existsSync(exportPath)) throw new Error(`expected the .uvtext.pdf next to the source: ${exportPath}`);
    console.log("workshop-ocr: searchable PDF exported —", path.basename(exportPath), fs.statSync(exportPath).size, "bytes");

    // 重复导出:同名覆盖,不再产生 (1) 副本。
    const exportCount = await page.evaluate(async () => {
      const state = await window.qbrDesktop.workshop.list();
      return state.tasks.filter((entry) => entry.kind === "ocr-export").length;
    });
    await page.evaluate(() => {
      const start = [...document.querySelectorAll(".qbr-workshop-panel[data-tool='ocr'] button")]
        .find((button) => button.textContent.includes("开始处理"));
      start?.click();
    });
    const reExported = await waitFor("re-export task", () => page.evaluate(async (count) => {
      const state = await window.qbrDesktop.workshop.list();
      const tasks = state.tasks.filter((entry) => entry.kind === "ocr-export");
      if (tasks.length <= count) return "";
      const newest = tasks[0];
      return newest.status !== "running" && newest.status !== "queued" ? `${newest.status}|${newest.output}` : "";
    }, exportCount), 300_000);
    if (!reExported.startsWith("done")) throw new Error(`the re-export should finish done: ${reExported}`);
    if (fs.existsSync(path.join(userData, "library", "Books", "扫描件测试 (1).uvtext.pdf"))) {
      throw new Error("re-exporting created a numbered copy instead of overwriting");
    }
    if (!fs.existsSync(exportPath)) throw new Error("the overwritten export is missing");
    console.log("workshop-ocr: re-export overwrites the same .uvtext.pdf");

    // 库外文件就地导出:产物落在源文件旁,不导入书库。
    const outsideSource = path.join(outsideDir, "扫描件测试.pdf").replace(/\\/g, "/");
    const outsideOut = path.join(outsideDir, "扫描件测试.uvtext.pdf").replace(/\\/g, "/");
    const outsideTask = await page.evaluate(async ({ source, out, settings }) => window.qbrDesktop.workshop.start({
      kind: "ocr-export", title: "导出可搜索 PDF", detail: source,
      payload: { settings, source, out },
    }), {
      source: outsideSource,
      out: outsideOut,
      settings: { ocrSidecarDir: sidecarDir, ocrPython: process.env.QBR_OCR_PYTHON || "python" },
    });
    const outsideDone = await waitFor("outside export", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, outsideTask), 300_000);
    if (!outsideDone.startsWith("done")) throw new Error(`the in-place export should finish done: ${outsideDone}`);
    if (!fs.existsSync(outsideOut)) throw new Error(`expected the .uvtext.pdf next to the outside source: ${outsideOut}`);
    const strays = await page.evaluate(() => window.__qbrApp.vault.getFiles()
      .filter((file) => file.basename.startsWith("扫描件测试") && !file.path.startsWith("Books/"))
      .map((file) => file.path));
    if (strays.length) throw new Error(`the outside scan was imported into the library: ${strays}`);
    console.log("workshop-ocr: outside scan exported in place —", path.basename(outsideOut));

    // 打开导出的副本搜索只出现在第 2 页的词:未渲染页也必须出现在结果列表里
    // (DOM 文本层只覆盖渲染过的页;修复后查找用懒加载视图的逐页文本)。
    const copyFingerprint = fs.readdirSync(path.join(userData, "ocr-cache")).find((name) => name.startsWith("sha1-"));
    const copyParams = fs.readdirSync(path.join(userData, "ocr-cache", copyFingerprint)).find((name) => name.startsWith("rapid_"));
    const page2 = JSON.parse(fs.readFileSync(path.join(userData, "ocr-cache", copyFingerprint, copyParams, "page_0002.json"), "utf8"));
    const phrase = String((page2.lines || []).map((line) => line[0]).find((text) => String(text || "").trim().length >= 6) || "").trim().slice(0, 6);
    if (!phrase) throw new Error("page 2 produced no searchable line");
    await page.evaluate(async () => {
      const file = window.__qbrApp.vault.getAbstractFileByPath("Books/扫描件测试.uvtext.pdf");
      await window.__qbrPlugin.openFile(file);
    });
    await waitFor("exported copy open", () => readerReady(page), 30_000);
    await page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view;
      view.findBtn?.click();
    });
    await page.waitForSelector(".qiaomu-reader-toc-find-input", { timeout: 10_000 });
    await page.fill(".qiaomu-reader-toc-find-input", phrase);
    const found = await waitFor("find results cover the unrendered page", () => page.evaluate(() => {
      const rows = [...document.querySelectorAll(".qiaomu-reader-find-item")];
      const info = document.querySelector(".qiaomu-reader-find-info")?.textContent || "";
      return rows.length ? `${rows.length}|${rows[0]?.querySelector(".qiaomu-reader-toc-where")?.textContent || ""}|${info}` : "";
    }), 30_000);
    if (!found.includes("第 2 页")) throw new Error(`the page-2 hit is missing from the result list: ${found}`);
    console.log("workshop-ocr: searchable copy lists the unrendered page —", found);

    // 任务行的产物操作:打开产物 + 在文件夹中显示。
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="tasks"]')?.click());
    const rowActions = await waitFor("task row actions", () => page.evaluate(() => {
      const row = [...document.querySelectorAll(".qbr-workshop-task")].find((entry) => entry.textContent.includes("导出"));
      return row ? [...row.querySelectorAll(".qbr-workshop-task-btn")].map((button) => button.textContent).join(",") : "";
    }), 10_000);
    if (!rowActions.includes("打开产物") || !rowActions.includes("在文件夹中显示")) {
      throw new Error(`task row actions missing: ${rowActions}`);
    }
    console.log("workshop-ocr: task row offers 打开产物 / 在文件夹中显示");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
}

async function runWorkshopConvertScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-conv-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-conv-src-"));
  fs.mkdirSync(path.join(userData, "library", "Books"), { recursive: true });
  await writeMinimalDocx(path.join(userData, "library", "Books", "转换测试.docx"));
  const outsideSource = path.join(outsideDir, "转换测试.docx");
  await writeMinimalDocx(outsideSource);
  const { app, page } = await launch("", { userData });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    // Skip on machines without docvortex installed.
    const probe = await page.evaluate(() => window.qbrDesktop.workshop.start({
      kind: "docvortex-probe", title: "检测 DocVortex", payload: { settings: {} },
    }));
    const probed = await waitFor("docvortex probe", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, probe), 20_000);
    if (!probed.startsWith("done")) {
      console.log("workshop-convert: skipped — docvortex unavailable:", probed.slice(0, 90));
      return;
    }
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="convert"]')?.click());
    await page.waitForSelector(".qbr-workshop-panel[data-tool='convert']", { timeout: 10_000 });
    const picked = await page.evaluate(() => {
      const pick = [...document.querySelectorAll(".qbr-workshop-panel[data-tool='convert'] button")]
        .find((button) => button.textContent.includes("选择书库文件"));
      pick?.click();
      const row = [...document.querySelectorAll(".qbr-workshop-book")].find((entry) => entry.textContent.includes("转换测试"));
      const box = row?.querySelector("input");
      if (box) { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); }
      return Boolean(row);
    });
    if (!picked) throw new Error("the docx was not listed in the convert picker");
    await page.evaluate(() => {
      const select = document.querySelector(".qbr-workshop-panel[data-tool='convert'] select");
      if (select) select.value = "markdown";
      const start = [...document.querySelectorAll(".qbr-workshop-panel[data-tool='convert'] button")]
        .find((button) => button.textContent.includes("开始转换"));
      start?.click();
    });
    const converted = await waitFor("convert task", () => page.evaluate(async () => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.kind === "docvortex-convert" && entry.status !== "running" && entry.status !== "queued");
      return task ? `${task.status}|${task.output}|${task.error}` : "";
    }), 120_000);
    if (!converted.startsWith("done")) throw new Error(`the convert task should finish done: ${converted}`);
    const mdPath = path.join(userData, "library", "Books", "转换测试.md");
    if (!fs.existsSync(mdPath)) throw new Error(`expected the markdown next to the library copy: ${mdPath}`);
    const text = fs.readFileSync(mdPath, "utf8");
    if (!text.includes("书坊转换测试")) throw new Error("the converted markdown lost the text");
    console.log("workshop-convert: docx → markdown landed —", path.basename(mdPath), text.length, "chars");
    // 本地文件就地处理:直接以绝对路径入队(不导入书库),产物落在源文件旁。
    const outsideOut = path.join(outsideDir, "转换测试.md");
    const outsideTask = await page.evaluate(async ({ source, out }) => window.qbrDesktop.workshop.start({
      kind: "docvortex-convert", title: "文档互转", detail: source,
      payload: { settings: {}, source, out, format: "markdown" },
    }), { source: outsideSource.replace(/\\/g, "/"), out: outsideOut.replace(/\\/g, "/") });
    const outsideDone = await waitFor("in-place convert", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}` : "";
    }, outsideTask), 120_000);
    if (!outsideDone.startsWith("done")) throw new Error(`the in-place conversion should finish done: ${outsideDone}`);
    if (!fs.existsSync(outsideOut)) throw new Error(`expected the markdown next to the outside source: ${outsideOut}`);
    const strays = await page.evaluate(() => window.__qbrApp.vault.getFiles()
      .filter((file) => file.basename.startsWith("转换测试") && !file.path.startsWith("Books/"))
      .map((file) => file.path));
    if (strays.length) throw new Error(`the outside docx was imported into the library: ${strays}`);
    console.log("workshop-convert: outside docx processed in place —", path.basename(outsideOut));

    // Markdown 就地转换:DocVortex 没有原生 md 输入(直接给它会报 Unsupported native
    // input format),书坊先渲染成 HTML 桥再转换 —— 源文件不动、桥文件不残留。
    const mdText = "# 系统规格\n\n1. 列表后接正文:\n书坊 Markdown 桥测试。\n\n行内公式 $E = mc^2$。\n";
    const mdSource = path.join(outsideDir, "系统规格.md");
    fs.writeFileSync(mdSource, mdText, "utf8");
    const mdOut = path.join(outsideDir, "系统规格.docx");
    const mdTask = await page.evaluate(async ({ source, out }) => window.qbrDesktop.workshop.start({
      kind: "docvortex-convert", title: "文档互转", detail: source,
      payload: { settings: {}, source, out, format: "docx" },
    }), { source: mdSource.replace(/\\/g, "/"), out: mdOut.replace(/\\/g, "/") });
    const mdDone = await waitFor("markdown convert", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}|${task.error}` : "";
    }, mdTask), 120_000);
    if (!mdDone.startsWith("done")) throw new Error(`the markdown conversion should finish done: ${mdDone}`);
    if (fs.readFileSync(mdSource, "utf8") !== mdText) throw new Error("the markdown source should not be rewritten");
    if (!fs.existsSync(mdOut)) throw new Error(`expected the docx next to the markdown source: ${mdOut}`);
    const bridgeStrays = fs.readdirSync(outsideDir).filter((name) => name.includes("bridge"));
    if (bridgeStrays.length) throw new Error(`the bridge file should be cleaned up: ${bridgeStrays.join(",")}`);
    console.log("workshop-convert: markdown converted in place —", path.basename(mdOut), fs.statSync(mdOut).size, "bytes");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
}

// 公式优先链路(pdf_tool MinerU → HTML → DocVortex 真公式)。默认跳过:MinerU 是
// 计费云服务;设 QBR_E2E_MINERU=1 才真跑。
async function runWorkshopFormulaScenario() {
  if (process.env.QBR_E2E_MINERU !== "1") {
    console.log("workshop-formula: skipped — set QBR_E2E_MINERU=1 to run the MinerU chain");
    return;
  }
  if (!process.env.MINERU_API_KEY && !process.env.MINERU_TOKEN) {
    console.log("workshop-formula: skipped — no MINERU_API_KEY / MINERU_TOKEN");
    return;
  }
  const sidecarDir = String(process.env.QBR_OCR_SIDECAR || "").trim();
  const scan = path.join(sidecarDir, "pdf_tool", "test-docs", "testpdf2.pdf");
  if (!sidecarDir || !fs.existsSync(scan)) {
    console.log("workshop-formula: skipped — no scanned fixture under", sidecarDir || "(QBR_OCR_SIDECAR unset)");
    return;
  }
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-formula-"));
  const { app, page } = await launch("", { userData });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    // 面板上「解析方式」有公式优先选项。
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="convert"]')?.click());
    await page.waitForSelector(".qbr-workshop-panel[data-tool='convert']", { timeout: 10_000 });
    const hasOption = await page.evaluate(() => [...document.querySelectorAll(".qbr-workshop-panel[data-tool='convert'] select option")]
      .some((option) => option.textContent.includes("公式优先")));
    if (!hasOption) throw new Error("the convert panel lost the 公式优先 parse option");
    // 链路自检:pdf_tool 目录 + MinerU 凭据 + DocVortex。
    const probe = await page.evaluate((settings) => window.qbrDesktop.workshop.start({
      kind: "formula-probe", title: "检测公式链路", payload: { settings },
    }), { ocrSidecarDir: sidecarDir });
    const probed = await waitFor("formula probe", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, probe), 60_000);
    if (!probed.startsWith("done")) throw new Error(`the formula probe should pass: ${probed}`);
    console.log("workshop-formula: probe ok —", probed.split("|")[1]);
    // 本地扫描件 → 导入书库 → 公式优先转 DOCX(只跑前 3 页,省云端额度)。
    const imported = await page.evaluate((absolute) => window.__qbrPlugin.importBookToLibrary(absolute), scan);
    if (!imported) throw new Error("the scanned fixture was not imported");
    const out = imported.replace(/\.pdf$/i, ".公式.docx");
    const task = await page.evaluate(async ({ source, out, settings }) => window.qbrDesktop.workshop.start({
      kind: "formula-convert", title: "公式文档", detail: source,
      payload: { source, out, format: "docx", pages: "1-3", settings },
    }), { source: imported, out, settings: { ocrSidecarDir: sidecarDir } });
    const done = await waitFor("formula convert", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const entry = state.tasks.find((row) => row.id === id);
      return entry && entry.status !== "running" && entry.status !== "queued" ? `${entry.status}|${entry.output}|${entry.error}` : "";
    }, task), 600_000);
    if (!done.startsWith("done")) throw new Error(`the formula conversion should finish done: ${done}`);
    const docx = path.join(userData, "library", out);
    if (!fs.existsSync(docx)) throw new Error(`expected the docx in the library: ${docx}`);
    const zip = await JSZip.loadAsync(fs.readFileSync(docx));
    const xml = await zip.file("word/document.xml").async("string");
    const omml = (xml.match(/<m:oMath>/g) || []).length;
    const subs = (xml.match(/<m:sSub>/g) || []).length;
    if (omml < 5 || subs < 1) throw new Error(`the docx should carry real OMML equations (oMath=${omml}, sSub=${subs})`);
    console.log(`workshop-formula: MinerU → DocVortex docx with ${omml} OMML equations and ${subs} subscripts`);
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

async function writeMinimalDocx(file) {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>书坊转换测试：这是一段用来验证 DOCX 到 Markdown 的文字。</w:t></w:r></w:p>
    <w:p><w:r><w:t>第二段文字，用来确认换行与段落。</w:t></w:r></w:p>
  </w:body>
</w:document>`);
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
}

// 内容提取:书库 DOCX → md/html/json 落源文件旁(面板预览),并验证向导直接吃 DOCX。
async function runWorkshopExtractScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-extract-"));
  fs.mkdirSync(path.join(userData, "library", "Books"), { recursive: true });
  await writeMinimalDocx(path.join(userData, "library", "Books", "讲义.docx"));
  const { app, page } = await launch("", { userData });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    // Skip on machines without DocVortex.
    const probe = await page.evaluate(() => window.qbrDesktop.workshop.start({ kind: "docvortex-probe", title: "检测 DocVortex", payload: {} }));
    const probed = await waitFor("docvortex probe", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, probe), 20_000);
    if (!probed.startsWith("done")) {
      console.log("workshop-extract: skipped — docvortex unavailable:", probed.slice(0, 90));
      return;
    }
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="extract"]')?.click());
    await page.waitForSelector(".qbr-workshop-panel[data-tool='extract']", { timeout: 10_000 });
    const picked = await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='extract']");
      const pick = [...panel.querySelectorAll("button")].find((button) => button.textContent.includes("选择书库文件"));
      pick?.click();
      const row = [...document.querySelectorAll(".qbr-workshop-book")].find((entry) => entry.textContent.includes("讲义"));
      const box = row?.querySelector("input");
      if (box) { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); }
      return Boolean(row);
    });
    if (!picked) throw new Error("the docx was not listed in the extract picker");
    const before = await page.evaluate(async () => {
      const state = await window.qbrDesktop.workshop.list();
      return state.tasks.filter((task) => task.kind.startsWith("extract-")).length;
    });
    await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='extract']");
      const start = [...panel.querySelectorAll("button")].find((button) => button.textContent.includes("开始提取"));
      start?.click();
    });
    const done = await waitFor("extract task", () => page.evaluate(async (count) => {
      const state = await window.qbrDesktop.workshop.list();
      const tasks = state.tasks.filter((task) => task.kind.startsWith("extract-"));
      if (tasks.length <= count) return "";
      const newest = tasks[0];
      return newest.status !== "running" && newest.status !== "queued" ? `${newest.status}|${newest.output}|${newest.error}` : "";
    }, before), 180_000);
    if (!done.startsWith("done")) throw new Error(`the extraction should finish done: ${done}`);
    const md = path.join(userData, "library", "Books", "讲义.md");
    if (!fs.existsSync(md)) throw new Error(`expected the markdown next to the source: ${md}`);
    if (!fs.readFileSync(md, "utf8").includes("书坊转换测试")) throw new Error("the extracted markdown lost the text");
    if (!fs.existsSync(path.join(userData, "library", "Books", "讲义.json"))) throw new Error("expected the structured json next to the source");
    await waitFor("extract preview", () => page.evaluate(() => {
      const text = document.querySelector(".qbr-workshop-extract-text")?.textContent || "";
      return text.includes("书坊转换测试") ? text.slice(0, 12) : "";
    }), 20_000);
    console.log("workshop-extract: docx → md/json next to the source with a panel preview");
    // 向导直接吃 DOCX:内部自动提取。
    const count = await page.evaluate(async () => {
      const state = await window.qbrDesktop.workshop.list();
      return state.tasks.filter((task) => task.kind === "book-build").length;
    });
    await page.evaluate(() => window.qbrDesktop.workshop.start({
      kind: "book-build", title: "生成电子书", payload: { source: "Books/讲义.docx", settings: {}, title: "讲义" },
    }));
    const epubDone = await waitFor("wizard from docx", () => page.evaluate(async (beforeBooks) => {
      const state = await window.qbrDesktop.workshop.list();
      const tasks = state.tasks.filter((task) => task.kind === "book-build");
      if (tasks.length <= beforeBooks) return "";
      const newest = tasks[0];
      return newest.status !== "running" && newest.status !== "queued" ? `${newest.status}|${newest.output}|${newest.error}` : "";
    }, count), 180_000);
    if (!epubDone.startsWith("done")) throw new Error(`the wizard build from docx should finish done: ${epubDone}`);
    console.log("workshop-extract: wizard built from docx —", path.basename(epubDone.split("|")[1]));
    // 图片提取:先合成单页 PDF,再走 DocVortex OCR(此前报 Unsupported native input format)。
    const pngBase64 = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 960;
      canvas.height = 240;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#000000";
      ctx.font = "72px sans-serif";
      ctx.fillText("OCR TEST 2026", 48, 140);
      return canvas.toDataURL("image/png").split(",")[1];
    });
    fs.writeFileSync(path.join(userData, "library", "Books", "扫描页.png"), Buffer.from(pngBase64, "base64"));
    const imageTask = await page.evaluate(() => window.qbrDesktop.workshop.start({
      kind: "extract-docvortex",
      title: "内容提取",
      payload: { source: "Books/扫描页.png", settings: { ocrPython: process.env.QBR_OCR_PYTHON || "python" } },
    }));
    const imageDone = await waitFor("image extract", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const entry = state.tasks.find((row) => row.id === id);
      return entry && entry.status !== "running" && entry.status !== "queued" ? `${entry.status}|${entry.output}|${entry.error}` : "";
    }, imageTask), 300_000);
    if (!imageDone.startsWith("done")) throw new Error(`the image extraction should finish done: ${imageDone}`);
    const scanMd = path.join(userData, "library", "Books", "扫描页.md");
    if (!fs.existsSync(scanMd)) throw new Error("expected 扫描页.md next to the image");
    const scanText = fs.readFileSync(scanMd, "utf8");
    if (!/OCR|2026/i.test(scanText)) throw new Error(`the OCR markdown should keep the recognised text: ${JSON.stringify(scanText.slice(0, 80))}`);
    console.log("workshop-extract: image → temp PDF → OCR:", JSON.stringify(scanText.trim().slice(0, 24)));
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// 电子书制作向导(W1-2):txt → 章节 → 字体子集 → EPUB,并在阅读器打开。
async function runWorkshopEpubScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-epub-"));
  fs.mkdirSync(path.join(userData, "library", "Books"), { recursive: true });
  const source = path.join(userData, "library", "Books", "测试小说.txt");
  fs.writeFileSync(source, "第一章 起风了\n\n第一段正文，犇。\n\n第二章 雨\n\n第二段正文。\n", "utf8");
  const { app, page } = await launch("", { userData });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    const payload = {
      source: "Books/测试小说.txt",
      settings: { ocrPython: process.env.QBR_OCR_PYTHON || "python" },
      styles: { indent: 2 },
      title: "测试小说",
      author: "书坊",
      cover: { mode: "template", palette: "ink", subtitle: "封面副标题" },
    };
    const task = await page.evaluate((request) => window.qbrDesktop.workshop.start({
      kind: "book-build", title: "生成电子书", payload: request,
    }), payload);
    const done = await waitFor("book-build", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const entry = state.tasks.find((row) => row.id === id);
      return entry && entry.status !== "running" && entry.status !== "queued" ? `${entry.status}|${entry.output}|${entry.error}` : "";
    }, task), 300_000);
    if (!done.startsWith("done")) throw new Error(`the book build should finish done: ${done}`);
    const out = path.join(userData, "library", "Books", "测试小说.epub");
    if (!fs.existsSync(out)) throw new Error(`expected the epub next to the source: ${out}`);
    const zip = await JSZip.loadAsync(fs.readFileSync(out));
    const opf = await zip.file("OEBPS/content.opf").async("string");
    if (!opf.includes("<dc:title>测试小说</dc:title>")) throw new Error("the epub lost its metadata");
    const nav = await zip.file("OEBPS/nav.xhtml").async("string");
    if (!nav.includes("第一章 起风了") || !nav.includes("第二章 雨")) throw new Error("the epub lost its chapters");
    const css = await zip.file("OEBPS/styles.css").async("string");
    if (!/text-indent: 2em/.test(css) || /background:/.test(css)) throw new Error("the epub lost its styles");
    const coverImage = await zip.file("OEBPS/images/cover.jpg")?.async("nodebuffer");
    if (!coverImage?.length || coverImage[0] !== 0xff || coverImage[1] !== 0xd8) {
      throw new Error("the template cover should be a real JPEG inside the epub");
    }
    if (!opf.includes(`<itemref idref="cover"/>`) || !opf.includes(`<meta name="cover" content="cover-image"/>`)) {
      throw new Error("the cover is missing from the opf");
    }
    console.log("workshop-epub: template cover", Math.round(coverImage.length / 1024) + "KB");
    // 不再嵌入字体:成品里不该有 fonts/ 目录(阅读器用自己的字体)。
    const fontEntries = Object.keys(zip.files).filter((name) => name.startsWith("OEBPS/fonts/"));
    if (fontEntries.length) throw new Error(`the epub should not embed fonts any more: ${fontEntries.join(",")}`);
    console.log("workshop-epub: txt → epub", fs.statSync(out).size, "bytes (no embedded fonts)");
    // 成品质量:Markdown 里的本地图片收进 EPUB,LaTeX 公式转 MathML(真实 latex2mathml)。
    const figBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    fs.mkdirSync(path.join(userData, "library", "Books", "mineru", "images"), { recursive: true });
    fs.writeFileSync(path.join(userData, "library", "Books", "mineru", "images", "fig1.png"), figBytes);
    fs.writeFileSync(path.join(userData, "library", "Books", "论文.md"), [
      "# 第一章 结果",
      "",
      "![图一](mineru/images/fig1.png)",
      "",
      "行内公式 $E = mc^2$ 与 \\frac{1}{2} 无关。",
      "",
      "$$",
      "a^2 + b^2 = c^2",
      "$$",
    ].join("\n"), "utf8");
    const paperTask = await page.evaluate((request) => window.qbrDesktop.workshop.start({
      kind: "book-build", title: "生成电子书", payload: request,
    }), { source: "Books/论文.md", settings: { ocrPython: process.env.QBR_OCR_PYTHON || "python" }, title: "论文", cover: { mode: "none" } });
    const paperDone = await waitFor("paper book-build", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const entry = state.tasks.find((row) => row.id === id);
      return entry && entry.status !== "running" && entry.status !== "queued" ? `${entry.status}|${entry.output}|${entry.error}` : "";
    }, paperTask), 300_000);
    if (!paperDone.startsWith("done")) throw new Error(`the markdown build should finish done: ${paperDone}`);
    const paperZip = await JSZip.loadAsync(fs.readFileSync(paperDone.split("|")[1]));
    const paperImage = await paperZip.file("OEBPS/images/image-1.png")?.async("nodebuffer");
    if (paperImage?.length !== figBytes.length) throw new Error("the markdown image should be embedded into the epub");
    const paperOpf = await paperZip.file("OEBPS/content.opf").async("string");
    if (!paperOpf.includes('href="images/image-1.png" media-type="image/png"')) throw new Error("the embedded image is missing from the opf");
    const paperChapter = await paperZip.file("OEBPS/chapter-001.xhtml").async("string");
    if (!paperChapter.includes('src="images/image-1.png"')) throw new Error("the chapter should reference the embedded image");
    if (!paperChapter.includes("<math") || !paperChapter.includes("display=\"block\"")) {
      throw new Error(`the formulas should become MathML (is latex2mathml installed?): ${paperChapter.slice(0, 200)}`);
    }
    const paperNav = await paperZip.file("OEBPS/nav.xhtml").async("string");
    if (!paperNav.includes("第一章 结果")) throw new Error("the markdown chapters should reach the nav");
    console.log("workshop-epub: md + image + MathML →", fs.statSync(paperDone.split("|")[1]).size, "bytes");
    // 面板向导:选择书稿 → 实时预览 → 生成 EPUB(UI 路径)。
    fs.writeFileSync(path.join(userData, "library", "Books", "示例文稿.txt"), "第一章 面板\n\n面板生成的正文。\n\n第二章 继续\n\n第二章的正文。\n", "utf8");
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="book"]')?.click());
    await page.waitForSelector(".qbr-workshop-panel[data-tool='book']", { timeout: 10_000 });
    const structure = await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      return {
        steps: [...panel.querySelectorAll(".qbr-workshop-step-head b")].map((node) => node.textContent),
        tools: [...panel.querySelectorAll(".qbr-workshop-subtool b")].map((node) => node.textContent),
        cards: panel.querySelectorAll(".qbr-workshop-card").length,
      };
    });
    if (structure.steps.join(",") !== "内容,目录,翻译与转换,书名与封面,排版样式") throw new Error(`unexpected wizard steps: ${JSON.stringify(structure)}`);
    if (!structure.tools.some((tool) => tool.includes("AZW3")) || !structure.tools.some((tool) => tool.includes("CBZ"))) {
      throw new Error(`the secondary tools should live under 更多工具: ${JSON.stringify(structure.tools)}`);
    }
    if (structure.cards !== 2) throw new Error(`the panel should be one wizard card plus 更多工具, saw ${structure.cards}`);
    console.log("workshop-epub: steps", structure.steps.join(" → "), "· tools", structure.tools.length);
    const libraryPicker = await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      const pick = [...panel.querySelectorAll("button")].find((button) => button.textContent.includes("选择书稿"));
      pick?.click();
      const rows = [...document.querySelectorAll(".qbr-workshop-book")].map((entry) => entry.textContent || "");
      return {
        rows,
        listsTxt: rows.some((text) => text.includes("示例文稿")),
        hint: panel.querySelector(".qbr-workshop-row .qbr-workshop-hint")?.textContent || "",
      };
    });
    if (libraryPicker.listsTxt) throw new Error(`the library picker must not list txt: ${JSON.stringify(libraryPicker.rows)}`);
    if (!libraryPicker.hint.includes("EPUB / PDF / 图片")) {
      throw new Error(`the library picker should explain its formats: ${JSON.stringify(libraryPicker)}`);
    }
    // Local files use the OS picker, which Playwright cannot drive; exercise
    // the same source setter the picker calls for text manuscripts.
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qbr-workshop")[0].view.addBookSource("Books/示例文稿.txt"));
    const wizardPicked = await page.evaluate(() => [...document.querySelectorAll(".qbr-workshop-chip")]
      .some((entry) => (entry.textContent || "").includes("示例文稿")));
    if (!wizardPicked) throw new Error("the wizard did not accept the local txt manuscript");
    const layout = await page.evaluate(() => {
      const grid = document.querySelector(".qbr-workshop-panel[data-tool='book'] .qbr-workshop-wizard");
      return {
        hasGrid: Boolean(grid),
        hasPreview: Boolean(document.querySelector(".qbr-workshop-panel[data-tool='book'] .qbr-workshop-wizard-preview")),
        controls: grid ? grid.querySelectorAll(".qbr-workshop-wizard-controls input, .qbr-workshop-wizard-controls select, .qbr-workshop-wizard-controls button").length : 0,
      };
    });
    if (!layout.hasGrid || layout.controls < 6) throw new Error(`the wizard should keep its controls: ${JSON.stringify(layout)}`);
    if (layout.hasPreview) throw new Error(`the wizard preview column should be gone: ${JSON.stringify(layout)}`);
    console.log("workshop-epub: wizard keeps its controls; preview column removed");
    const ranges = await page.evaluate(() => [...document.querySelectorAll(".qbr-workshop-panel[data-tool='book'] input[type='range']")]
      .map((input) => `${input.min}-${input.max}:${input.value}`));
    if (ranges.length !== 2 || ranges[0] !== "0-4:2" || ranges[1] !== "0-2:0") {
      throw new Error(`the wizard should keep just the indent and spacing sliders at their defaults: ${ranges.join(", ")}`);
    }
    // W2-1:书名与封面这一步有 AI 辅助;没配 AI 时点一下要给可操作提示(不静默失败)。
    const aiHelper = await page.evaluate(async () => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      const button = [...panel.querySelectorAll("button")].find((b) => (b.textContent || "").includes("AI 推断书名"));
      const chapters = [...panel.querySelectorAll("button")].find((b) => (b.textContent || "").includes("AI 建议分章"));
      if (!button || !chapters) return { found: false, notice: "", chapters: Boolean(chapters) };
      button.click();
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let i = 0; i < 25; i += 1) {
        const notice = [...document.querySelectorAll(".notice")].map((el) => el.textContent || "").find((text) => text.includes("AI"));
        if (notice) return { found: true, notice, chapters: true };
        await wait(100);
      }
      return { found: true, notice: "", chapters: true };
    });
    if (!aiHelper.found || !aiHelper.chapters || !/AI/.test(aiHelper.notice)) {
      throw new Error(`the wizard should offer AI helpers with a notice when unconfigured: ${JSON.stringify(aiHelper)}`);
    }
    console.log("workshop-epub: AI helper present —", aiHelper.notice.slice(0, 40));
    // AI 清理第一步(体检)是纯本地的:点一下就要给结果(示例文稿是干净的)。
    const issuesCheck = await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      const button = [...panel.querySelectorAll("button")].find((b) => (b.textContent || "").includes("检查可疑内容"));
      if (!button) return { found: false, text: "" };
      button.click();
      const host = panel.querySelector(".qbr-workshop-ai-clean");
      return { found: true, text: host ? host.textContent || "" : "" };
    });
    if (!issuesCheck.found || !issuesCheck.text.trim()) {
      throw new Error(`the local issue scan should report something: ${JSON.stringify(issuesCheck)}`);
    }
    console.log("workshop-epub: issue scan is local —", issuesCheck.text.slice(0, 30));
    // 目录编辑(两章,改名第一章)。
    const detected = await waitFor("detected chapters", () => page.evaluate(() => {
      const inputs = [...document.querySelectorAll(".qbr-workshop-chapter .qbr-workshop-input")].map((input) => input.value);
      return inputs.length ? inputs : "";
    }), 15_000);
    if (detected.length !== 2 || !detected[0].includes("面板")) {
      throw new Error(`expected two detected chapters, saw ${JSON.stringify(detected)}`);
    }
    await page.evaluate(() => {
      const input = document.querySelector(".qbr-workshop-chapter .qbr-workshop-input");
      input.value = "改名后的第一章";
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    console.log("workshop-epub:", detected.length, "chapters detected and renamed");
    const before = await page.evaluate(async () => {
      const state = await window.qbrDesktop.workshop.list();
      return state.tasks.filter((task) => task.kind === "book-build").length;
    });
    await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      const button = [...panel.querySelectorAll("button")].find((entry) => entry.textContent.includes("生成 EPUB"));
      button?.click();
    });
    const uiDone = await waitFor("wizard build", () => page.evaluate(async (count) => {
      const state = await window.qbrDesktop.workshop.list();
      const tasks = state.tasks.filter((task) => task.kind === "book-build");
      if (tasks.length <= count) return "";
      const newest = tasks[0];
      return newest.status !== "running" && newest.status !== "queued" ? `${newest.status}|${newest.output}` : "";
    }, before), 300_000);
    if (!uiDone.startsWith("done")) throw new Error(`the wizard build should finish done: ${uiDone}`);
    const wizardOut = uiDone.split("|")[1];
    if (!fs.existsSync(wizardOut)) throw new Error(`expected the wizard epub: ${wizardOut}`);
    const wizardZip = await JSZip.loadAsync(fs.readFileSync(wizardOut));
    const wizardCover = await wizardZip.file("OEBPS/images/cover.jpg")?.async("nodebuffer");
    if (!wizardCover?.length) throw new Error("the wizard should render the default template cover");
    const wizardNav = await wizardZip.file("OEBPS/nav.xhtml").async("string");
    if (!wizardNav.includes("改名后的第一章")) throw new Error("the edited chapter title should reach the epub nav");
    console.log("workshop-epub: wizard built", path.basename(wizardOut), fs.statSync(wizardOut).size, "bytes");
    // 预览:非文本源读同目录已提取的 Markdown,不再把二进制当文本读(乱码修复)。
    const scanPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    fs.writeFileSync(path.join(userData, "library", "Books", "扫描页.png"), scanPng);
    fs.writeFileSync(path.join(userData, "library", "Books", "扫描页.md"), "# 扫描页\n\n识别出来的正文,用于预览。\n", "utf8");
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="book"]')?.click());
    await page.waitForSelector(".qbr-workshop-panel[data-tool='book']", { timeout: 10_000 });
    await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      panel.querySelector(".qbr-workshop-chip .qbr-workshop-chip-x")?.click();
      const list = panel.querySelector(".qbr-workshop-booklist");
      if (list?.hidden) {
        const pick = [...panel.querySelectorAll("button")].find((button) => button.textContent.includes("选择书稿"));
        pick?.click();
      }
    });
    const scanned = await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      const list = panel.querySelector(".qbr-workshop-booklist");
      const rows = [...list.querySelectorAll(".qbr-workshop-book")];
      const row = rows.find((entry) => entry.textContent.includes("扫描页") && entry.textContent.includes("PNG"));
      const box = row?.querySelector("input");
      if (box) { box.checked = true; box.dispatchEvent(new Event("change", { bubbles: true })); }
      return {
        found: Boolean(row),
        rows: rows.map((entry) => entry.textContent.slice(0, 22)),
        listHidden: Boolean(list.hidden),
        chips: [...panel.querySelectorAll(".qbr-workshop-chip")].map((entry) => entry.textContent.slice(0, 16)),
      };
    });
    if (!scanned.found) throw new Error(`the panel should list the scanned png once it exists: ${JSON.stringify(scanned)}`);
    console.log("workshop-epub: scanned png listed in the source picker");
    // 最后用阅读器打开生成物(阅读模式会隐藏导航,放到场景末尾)。
    await page.evaluate(async () => {
      const file = window.__qbrApp.vault.getAbstractFileByPath("Books/测试小说.epub");
      await window.__qbrPlugin.openFile(file);
    });
    await waitFor("generated epub open", () => readerReady(page), 30_000);
    console.log("workshop-epub: the reader opened the generated book");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// AI 答题页端到端:生成后的页面在应用内 iframe 打开,覆盖固定骨架、导航、
// 作答、交卷解析(MathML)、重新答题和答题记录状态同步。
async function runQuizScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-quiz-"));
  const books = path.join(userData, "library", "Books");
  fs.mkdirSync(books, { recursive: true });
  const manifest = {
    schema: "uvreader.quiz-page/v1",
    paperId: "e2e-ai-page",
    title: "E2E AI 答题页",
    questions: [
      {
        id: "q1",
        number: "1.",
        type: "choice",
        section: "选择题",
        score: 4,
        stemHtml: "选择题题干，公式 $x^2$。",
        options: [{ key: "A", html: "选项甲" }, { key: "B", html: "选项乙" }],
        answer: "B",
        analysisHtml: "<p>由 $a^2+b^2=c^2$ 得 $$U_{1}=\\frac{100\\sqrt{2}}{\\sqrt{2}}V$$</p>",
        referenceHtml: "",
      },
      {
        id: "q2",
        number: "2.",
        type: "short",
        section: "非选择题",
        score: 6,
        stemHtml: "简答题题干。",
        options: [],
        answer: "参考答案：步骤完整",
        analysisHtml: "<p>解析含公式 $\\frac{1}{2}$。</p>",
        referenceHtml: "",
      },
    ],
  };
  const rawHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>E2E AI 答题页</title>
<script type="application/json" id="quiz-manifest">${JSON.stringify(manifest)}</script>
<style>
body{margin:0;font-family:sans-serif}.topbar{display:flex;gap:8px;align-items:center;padding:8px}
.layout{display:grid;grid-template-columns:minmax(0,1fr) 240px;gap:16px;padding:0 16px}
.q{margin:18px 0}.opt{display:flex;gap:6px;margin:4px 0}.answer-block[hidden]{display:none}
.analysis{overflow-wrap:anywhere}
</style></head><body>
<header class="topbar"><strong>E2E AI 答题页</strong><span>已答 <span id="answeredCount">0</span> / <span id="totalCount">0</span></span><span id="timer">00:00</span>
<button id="resetBtn" type="button">重新答题</button><button id="submitBtn" type="button">交卷</button></header>
<div class="layout"><main id="paper">
<section class="q" id="q1" data-quiz-id="q1"><div data-quiz-stem>选择题题干，公式 $x^2$。</div>
<label class="opt" data-quiz-id="q1" data-value="A"><input type="radio" name="q1" data-quiz-id="q1" data-value="A" value="A"><span class="opt-text">A. 选项甲</span></label>
<label class="opt" data-quiz-id="q1" data-value="B"><input type="radio" name="q1" data-quiz-id="q1" data-value="B" value="B"><span class="opt-text">B. 选项乙</span></label>
<div class="answer-block" data-answer-for="q1" hidden></div></section>
<section class="q" id="q2" data-quiz-id="q2"><div data-quiz-stem>简答题题干。</div>
<textarea class="ans-input" data-quiz-id="q2"></textarea>
<div class="answer-block" data-answer-for="q2" hidden></div></section>
</main><aside id="navPanel" aria-label="答题卡与题目导航"><div id="resultSummary"></div><div id="navGroups"></div></aside></div>
<script>
(function(){
  const manifest = JSON.parse(document.getElementById('quiz-manifest').textContent);
  const questions = manifest.questions || [];
  const answeredEl = document.getElementById('answeredCount');
  const totalEl = document.getElementById('totalCount');
  const resultSummary = document.getElementById('resultSummary');
  const navGroups = document.getElementById('navGroups');
  const submitBtn = document.getElementById('submitBtn');
  const resetBtn = document.getElementById('resetBtn');
  let submitted = false;
  totalEl.textContent = String(questions.length);
  function inputsFor(id){ return Array.from(document.querySelectorAll('input[data-quiz-id="' + id + '"], textarea[data-quiz-id="' + id + '"]')); }
  function answerFor(q){
    const inputs = inputsFor(q.id);
    if(q.type === 'multi') return inputs.filter(function(x){ return x.checked; }).map(function(x){ return x.value; }).sort().join('');
    if(q.type === 'choice' || q.type === 'true_false'){ const c = inputs.find(function(x){ return x.checked; }); return c ? c.value : ''; }
    const t = inputs.find(function(x){ return x.tagName === 'TEXTAREA'; });
    return t ? t.value.trim() : '';
  }
  function isAnswered(q){ return String(answerFor(q) || '').length > 0; }
  function setNavState(id, state){ const b = document.querySelector('.nav-btn[data-target="' + id + '"]'); if(b) b.setAttribute('data-state', state); }
  function updateProgress(){ let n = 0; questions.forEach(function(q){ const ans = isAnswered(q); if(ans) n += 1; if(!submitted) setNavState(q.id, ans ? 'answered' : 'unanswered'); }); answeredEl.textContent = String(n); }
  function buildNav(){
    navGroups.innerHTML = '';
    const groups = new Map();
    questions.forEach(function(q){ const sec = q.section || '题目'; if(!groups.has(sec)) groups.set(sec, []); groups.get(sec).push(q); });
    groups.forEach(function(list, sec){
      const group = document.createElement('div'); group.className = 'nav-group';
      const title = document.createElement('div'); title.className = 'nav-group-title'; title.textContent = sec;
      const btns = document.createElement('div'); btns.className = 'nav-btns';
      list.forEach(function(q){
        const b = document.createElement('button'); b.type = 'button'; b.className = 'nav-btn'; b.dataset.target = q.id; b.dataset.state = 'unanswered'; b.textContent = q.number;
        b.addEventListener('click', function(){ const el = document.getElementById(q.id); if(el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
        btns.appendChild(b);
      });
      group.appendChild(title); group.appendChild(btns); navGroups.appendChild(group);
    });
  }
  function renderAnswers(){
    questions.forEach(function(q){
      const box = document.querySelector('.answer-block[data-answer-for="' + q.id + '"]');
      if(!box) return;
      const label = q.type === 'short' ? '参考答案' : '正确答案';
      box.innerHTML = '<div class="answer-line"><b>' + label + '：</b>' + (q.answer || '') + '</div><div class="analysis">' + (q.analysisHtml || '') + '</div>';
    });
  }
  function submit(){
    if(submitted) return;
    submitted = true; submitBtn.disabled = true;
    let correct = 0;
    questions.forEach(function(q){
      const ok = q.type !== 'short' && String(answerFor(q)).toUpperCase() === String(q.answer || '').toUpperCase();
      if(ok) correct += 1;
      setNavState(q.id, ok ? 'correct' : 'wrong');
      inputsFor(q.id).forEach(function(x){ x.disabled = true; });
      const box = document.querySelector('.answer-block[data-answer-for="' + q.id + '"]'); if(box) box.hidden = false;
    });
    resultSummary.textContent = '得分 ' + correct + ' / ' + questions.length;
  }
  function reset(){
    submitted = false; submitBtn.disabled = false;
    questions.forEach(function(q){
      inputsFor(q.id).forEach(function(x){ x.disabled = false; if(x.type === 'radio' || x.type === 'checkbox') x.checked = false; else x.value = ''; });
      setNavState(q.id, 'unanswered');
      const box = document.querySelector('.answer-block[data-answer-for="' + q.id + '"]'); if(box) box.hidden = true;
    });
    resultSummary.textContent = '';
    updateProgress();
  }
  document.addEventListener('change', updateProgress);
  document.addEventListener('input', updateProgress);
  submitBtn.addEventListener('click', submit);
  resetBtn.addEventListener('click', reset);
  buildNav(); renderAnswers(); updateProgress();
})();</script>
</body></html>`;
  const processed = postprocessQuizLlmHtml(rawHtml, { baseDir: books });
  if (processed.stats.manifestErrors?.length) throw new Error(`quiz fixture manifest errors: ${processed.stats.manifestErrors.join("; ")}`);
  const quizPath = path.join(books, "E2E.AI答题页.html");
  fs.writeFileSync(quizPath, processed.html, "utf8");
  const { app, page } = await launch("", { userData });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await page.evaluate((target) => window.qbrOpenQuiz(target), quizPath);
    await waitFor("quiz view with manifest", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return view?.manifest?.questions?.length === 2 ? "ok" : "";
    }), 20_000);
    const frame = page.frameLocator(".qbr-quiz-frame");
    await frame.locator("#navGroups .nav-btn").first().waitFor({ timeout: 15_000 });
    assert.equal(await frame.locator("#navGroups .nav-btn").count(), 2);
    assert.equal(await frame.locator("#navGroups .nav-btn").first().getAttribute("data-state"), "unanswered");
    assert.ok(await frame.locator("#paper math").count() >= 2, "body formulas should be rendered as MathML");
    const beforeText = await frame.locator("#paper").innerText();
    assert.doesNotMatch(beforeText, /\$[^$\n]{1,80}\$/);
    console.log("quiz: page opened with fixed skeleton, nav and MathML");

    await frame.locator('input[data-quiz-id="q1"][data-value="B"]').check();
    await frame.locator('textarea[data-quiz-id="q2"]').fill("我的作答");
    await waitFor("quiz answered progress", async () => {
      const answered = (await frame.locator("#answeredCount").textContent()).trim();
      const state = await frame.locator("#navGroups .nav-btn").first().getAttribute("data-state");
      return answered === "2" && state === "answered" ? "ok" : "";
    }, 10_000);
    console.log("quiz: answering updates progress and nav state");

    await frame.locator("#submitBtn").click();
    await waitFor("quiz submitted and graded", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      const status = view?.statusEl?.textContent || "";
      return view?._submitted && /已交卷/.test(status) ? "ok" : "";
    }), 10_000);
    assert.match(await frame.locator("#resultSummary").textContent(), /得分 1 \/ 2/);
    assert.equal(await frame.locator("#navGroups .nav-btn").first().getAttribute("data-state"), "correct");
    assert.equal(await frame.locator("#navGroups .nav-btn").nth(1).getAttribute("data-state"), "wrong");
    assert.equal(await frame.locator('.answer-block[data-answer-for="q2"]').isVisible(), true);
    assert.ok(await frame.locator('.answer-block[data-answer-for="q1"] .analysis math').count() >= 2, "analysis MathML should be rendered");
    const afterText = await frame.locator("#paper").innerText();
    assert.doesNotMatch(afterText, /\$[^$\n]{1,80}\$/);
    console.log("quiz: submission shows results and MathML analysis");

    await frame.locator("#resetBtn").click();
    await waitFor("quiz reset", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-quiz")[0]?.view;
      return view && !view._submitted && /已重新开始/.test(view.statusEl?.textContent || "") ? "ok" : "";
    }), 10_000);
    assert.equal(await frame.locator("#answeredCount").textContent(), "0");
    assert.equal(await frame.locator('input[data-quiz-id="q1"][data-value="B"]').isChecked(), false);
    assert.equal(await frame.locator('textarea[data-quiz-id="q2"]').inputValue(), "");
    assert.equal(await frame.locator('.answer-block[data-answer-for="q2"]').isVisible(), false);
    assert.equal(await frame.locator("#navGroups .nav-btn").first().getAttribute("data-state"), "unanswered");
    console.log("quiz: reset clears answers, results and nav states");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// AI 清理端到端:mock AI 按共享 extraction-repair JSON 协议返回操作,
// 面板本地体检 → 清理建议 → 应用结果,章节正文应只保留已核验的修改。
async function runWorkshopCleanupScenario() {
  const mock = await startMockAi();
  const base = `http://127.0.0.1:${mock.port}/v1`;
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-clean-"));
  const books = path.join(userData, "library", "Books");
  fs.mkdirSync(books, { recursive: true });
  fs.writeFileSync(
    path.join(books, "清理样张.txt"),
    [
      "第一章 起风",
      "",
      "第一段有错字淂问题，而且还有一个坏字符\uFFFD。窗外的风从山谷吹进来，把桌上的纸页翻得哗哗作响，院子里的人都在忙着收晾晒的衣裳，没有人注意到屋里的灯还亮着。",
      "",
      "第二章 听雨",
      "",
      "屋檐下的雨滴落在青石板上，远处的山影慢慢隐入暮色，一切都安静下来。",
      "",
    ].join("\n"),
    "utf8",
  );
  const { app, page } = await launch("", {
    userData,
    seed: (dir) => {
      fs.mkdirSync(path.join(dir, "data"), { recursive: true });
      fs.writeFileSync(path.join(dir, "data", "data.json"), JSON.stringify({
        settings: {
          onboarded: true,
          language: "zh",
          bookNotesFolder: "notes",
          dataFolder: "plugin",
          lastSeenVersion: appPackage.version,
          aiProvider: "custom",
          aiBases: { custom: base },
          aiModels: { custom: "mock-model" },
          aiNeedsVerification: false,
          aiCompanionVisible: false,
        },
      }, null, 2));
    },
  });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="book"]')?.click());
    await page.waitForSelector(".qbr-workshop-panel[data-tool='book']", { timeout: 10_000 });
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qbr-workshop")[0].view.addBookSource("Books/清理样张.txt"));
    await waitFor("cleanup chapters detected", () => page.evaluate(() => {
      const inputs = [...document.querySelectorAll(".qbr-workshop-chapter .qbr-workshop-input")].map((input) => input.value);
      return inputs.length ? inputs : "";
    }), 15_000);
    await page.evaluate(() => {
      const panel = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      const button = [...panel.querySelectorAll("button")].find((entry) => (entry.textContent || "").includes("检查可疑内容"));
      button?.click();
    });
    await waitFor("local cleanup issues shown", () => page.evaluate(() => {
      const host = document.querySelector(".qbr-workshop-ai-clean");
      return host && (host.textContent || "").includes("清理选中的章节") ? "yes" : "";
    }), 10_000);
    await page.evaluate(() => {
      const host = document.querySelector(".qbr-workshop-ai-clean");
      const button = [...host.querySelectorAll("button")].find((entry) => (entry.textContent || "").includes("清理选中的章节"));
      button?.click();
    });
    const summary = await waitFor("ai clean suggestion", () => page.evaluate(() => {
      const host = document.querySelector(".qbr-workshop-ai-clean");
      const text = host?.textContent || "";
      return text.includes("AI 清理完成") ? text : "";
    }), 30_000);
    if (!summary.includes("改动 1 处") || !summary.includes("【淂】→【的】")) {
      throw new Error(`the cleanup suggestion should carry the verified change: ${summary}`);
    }
    if (!mock.state.lastUserText.includes("待检查与修复文本块")) {
      throw new Error("the cleanup request did not use the shared extraction repair prompt");
    }
    console.log("workshop-clean: suggestion shown —", summary.slice(0, 60));
    await page.evaluate(() => {
      const host = document.querySelector(".qbr-workshop-ai-clean");
      const button = [...host.querySelectorAll("button")].find((entry) => (entry.textContent || "").includes("应用清理结果"));
      button?.click();
    });
    await waitFor("cleaned chapter applied", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-workshop")[0]?.view;
      const text = String(view?._bookChapters?.[0]?.text || "");
      return text.includes("错字的问题") && !text.includes("错字淂问题") ? "yes" : "";
    }), 10_000);
    console.log("workshop-clean: applied verified repair");
  } finally {
    await app.close().catch(() => {});
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// 电子书质量回归:用一小段带 OCR 噪声的书稿,一次覆盖印刷目录、标题注号、
// 康熙部首、分裂 <sup>、<u>、注文链接、图片嵌入和导航唯一目标。不跑整本书。
async function runWorkshopQualityScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-quality-"));
  const books = path.join(userData, "library", "Books");
  fs.mkdirSync(path.join(books, "images"), { recursive: true });
  fs.copyFileSync(
    path.join(appRoot, "test/fixtures/ebook-quality/noisy-excerpt.md"),
    path.join(books, "质量样章.md"),
  );
  fs.writeFileSync(
    path.join(books, "images", "fig1.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
  );
  const { app, page } = await launch("", { userData });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    const taskId = await page.evaluate(() => window.qbrDesktop.workshop.start({
      kind: "book-build",
      title: "生成电子书",
      payload: {
        source: "Books/质量样章.md",
        title: "质量样章",
        settings: {},
        cover: { mode: "none" },
      },
    }));
    const task = await waitFor("quality book-build", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const entry = state.tasks.find((row) => row.id === id);
      if (!entry || entry.status === "running" || entry.status === "queued") return null;
      return { status: entry.status, output: entry.output, error: entry.error, result: entry.result };
    }, taskId), 300_000);
    assert.equal(task.status, "done", task.error);
    const out = task.output;
    assert.ok(out && fs.existsSync(out), `missing quality epub: ${out}`);
    const reportPath = task.result?.polish?.reportPath;
    assert.ok(reportPath && fs.existsSync(reportPath), "the build should write a polish report");
    const summary = JSON.parse(fs.readFileSync(reportPath, "utf8")).summary;
    assert.equal(summary.notes, 2);
    assert.equal(summary.unlinkedNotes, 0);
    assert.equal(summary.needsReview, 0);
    assert.equal(summary.tocIssues, 0);

    const zip = await JSZip.loadAsync(fs.readFileSync(out));
    const nav = await zip.file("OEBPS/nav.xhtml").async("string");
    assert.doesNotMatch(nav, /<sup>|&lt;sup&gt;|\[\d+\]|<u>|&lt;u&gt;/, "nav labels must not keep note/underline markup");
    assert.doesNotMatch(nav, /[\u2E80-\u2FDF]/, "nav labels must not keep Kangxi radicals");
    const hrefs = [...nav.matchAll(/<a href="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(new Set(hrefs).size, hrefs.length, `nav targets must be unique: ${hrefs.join(", ")}`);
    assert.ok(hrefs.length >= 4, `expected the body, sections and notes in the nav: ${hrefs.join(", ")}`);

    let body = "";
    let notes = "";
    const chapterNames = Object.keys(zip.files).filter((name) => /chapter-.*\.xhtml$/i.test(name));
    for (const name of chapterNames) {
      const html = await zip.file(name).async("string");
      if (!body && html.includes("比美尼")) body = html;
      if (!notes && html.includes("qbr-backlink")) notes = html;
    }
    assert.ok(body, "the body chapter should exist");
    assert.match(body, /<h1[^>]*>第一部 比美尼<\/h1>/);
    assert.doesNotMatch(body, /<sup>\s*\[\s*<\/sup>|<su\s+p|&lt;u&gt;|<u>/, "note/underline markup must be repaired");
    assert.doesNotMatch(body, /[\u2E80-\u2FDF]/, "body text must not keep Kangxi radicals");
    const plain = body.replace(/<[^>]*>/g, " ");
    assert.match(plain, /成長的岁月里，角色与民族的故事在青年时代流传，海龜与食品、T字骨都是旧稿里的字。/, "CJK spaces must be removed and radicals normalized");
    assert.doesNotMatch(plain, /\*\*/, "paragraph-level OCR bold must be removed");
    assert.equal((body.match(/qbr-noteref/g) || []).length, 2, "both split markers should become note links");
    assert.match(body, /images\/image-1\.png/, "the local image should be embedded");
    assert.ok(notes, "the notes chapter should exist");
    assert.equal((notes.match(/qbr-backlink/g) || []).length, 2, "both notes should link back to the body");

    // The same structural audit used by `npm run check:epub` must pass on the
    // generated book, not just on the starter fixtures.
    execFileSync(process.execPath, [path.join(appRoot, "scripts/check-epub.mjs"), out], { stdio: "pipe" });

    await page.evaluate(async () => {
      const file = window.__qbrApp.vault.getAbstractFileByPath("Books/质量样章.epub");
      await window.__qbrPlugin.openFile(file);
    });
    await waitFor("generated quality epub open", () => readerReady(page), 30_000);
    console.log("workshop-quality: split markers, radicals, underline, notes, image and nav all clean");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// 电子书制作:图片 → CBZ(纯打包)+ EPUB → AZW3 / 图片 → EPUB(Calibre,缺失则跳过)。
async function runWorkshopBookScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-wshop-book-"));
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-e2e-book-images-"));
  fs.mkdirSync(path.join(userData, "library", "Books"), { recursive: true });
  await writeMinimalEpub(path.join(userData, "library", "Books", "拼音测试书.epub"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  for (const name of ["1.png", "2.png", "10.png"]) fs.writeFileSync(path.join(imageDir, name), png);
  const { app, page } = await launch("", { userData });
  try {
    await page.waitForSelector(".qbr-home-view", { timeout: 30_000 });
    await page.click('[data-route="workshop"]');
    await page.waitForSelector(".qbr-workshop-view", { timeout: 15_000 });
    await page.evaluate(() => document.querySelector('.qbr-workshop-rail button[data-tool="book"]')?.click());
    await page.waitForSelector(".qbr-workshop-panel[data-tool='book']", { timeout: 10_000 });
    const panel = await page.evaluate(() => {
      const root = document.querySelector(".qbr-workshop-panel[data-tool='book']");
      return {
        tools: [...root.querySelectorAll(".qbr-workshop-subtool b")].map((node) => node.textContent),
        selects: [...root.querySelectorAll("select")].map((s) => [...s.options].map((o) => o.value).join(",")),
      };
    });
    if (!panel.tools.some((label) => label.includes("EPUB → AZW3 / MOBI")) || !panel.tools.some((label) => label.includes("图片 → CBZ"))) {
      throw new Error(`the book panel should offer the AZW3 and CBZ tools: ${JSON.stringify(panel.tools)}`);
    }
    if (!panel.selects.some((values) => values.includes("azw3")) || !panel.selects.some((values) => values.includes("kfx")) || !panel.selects.some((values) => values.includes("cbz"))) {
      throw new Error(`the book panel lost its target selects: ${JSON.stringify(panel.selects)}`);
    }
    console.log("workshop-book: panel offers", panel.tools.join(" / "));
    // 图片 → CBZ(不需要 Calibre)。
    const images = ["1.png", "2.png", "10.png"].map((name) => path.join(imageDir, name).replace(/\\/g, "/"));
    const cbzTask = await page.evaluate((payload) => window.qbrDesktop.workshop.start({
      kind: "images-cbz", title: "图片 → CBZ", payload,
    }), { images, format: "cbz" });
    const cbzDone = await waitFor("images-cbz", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, cbzTask), 120_000);
    if (!cbzDone.startsWith("done")) throw new Error(`packing images should finish done: ${cbzDone}`);
    const cbzPath = path.join(path.dirname(imageDir), `${path.basename(imageDir)}.cbz`);
    if (!fs.existsSync(cbzPath)) throw new Error(`expected the cbz next to the image folder: ${cbzPath}`);
    const zip = await JSZip.loadAsync(fs.readFileSync(cbzPath));
    const entries = Object.keys(zip.files);
    if (entries.length !== 3 || entries[0] !== "1.png" || entries[2] !== "10.png") {
      throw new Error(`the cbz should keep the natural order: ${entries.join(",")}`);
    }
    console.log("workshop-book: images packed —", path.basename(cbzPath), entries.join(","));
    // KFX:这台机器上没装 boko、也没配引擎 → 必须给**明确**错误(说明要装什么、填哪个配置项),
    // 不能含糊失败(这条不依赖 Calibre,所以放在 Calibre 探测之前)。
    const kfxTask = await page.evaluate(() => window.qbrDesktop.workshop.start({
      kind: "ebook-convert", title: "转为 KFX",
      payload: { source: "Books/拼音测试书.epub", format: "kfx", out: "Books/拼音测试书.kfx" },
    }));
    const kfx = await waitFor("kfx", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, kfxTask), 60_000);
    if (!kfx.startsWith("failed") || !/boko/.test(kfx) || !/bokoPath/.test(kfx)) {
      throw new Error(`KFX without boko should fail with a hint naming boko and bokoPath: ${kfx}`);
    }
    console.log("workshop-book: KFX without boko says —", kfx.replace(/^failed\|/, "").slice(0, 80));
    // Calibre:EPUB → AZW3 与 图片 → EPUB。
    const probe = await page.evaluate(() => window.qbrDesktop.workshop.start({ kind: "calibre-probe", title: "检测 Calibre", payload: {} }));
    const probed = await waitFor("calibre probe", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, probe), 30_000);
    if (!probed.startsWith("done")) {
      console.log("workshop-book: Calibre conversions skipped —", probed.slice(0, 90));
      return;
    }
    const convertTask = await page.evaluate(() => window.qbrDesktop.workshop.start({
      kind: "ebook-convert", title: "转为 AZW3",
      payload: { source: "Books/拼音测试书.epub", format: "azw3", out: "Books/拼音测试书.azw3" },
    }));
    const converted = await waitFor("ebook-convert", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, convertTask), 300_000);
    if (!converted.startsWith("done")) throw new Error(`epub → azw3 should finish done: ${converted}`);
    const azw3 = path.join(userData, "library", "Books", "拼音测试书.azw3");
    if (!fs.existsSync(azw3) || fs.statSync(azw3).size < 1000) throw new Error(`the azw3 looks wrong: ${azw3}`);
    console.log("workshop-book: epub → azw3", fs.statSync(azw3).size, "bytes");
    const epubTask = await page.evaluate((payload) => window.qbrDesktop.workshop.start({
      kind: "images-cbz", title: "图片 → EPUB", payload,
    }), { images, format: "epub" });
    const epubDone = await waitFor("images-epub", () => page.evaluate(async (id) => {
      const state = await window.qbrDesktop.workshop.list();
      const task = state.tasks.find((entry) => entry.id === id);
      return task && task.status !== "running" && task.status !== "queued" ? `${task.status}|${task.output}${task.error}` : "";
    }, epubTask), 300_000);
    if (!epubDone.startsWith("done")) throw new Error(`images → epub should finish done: ${epubDone}`);
    const epubOut = epubDone.split("|")[1];
    if (!fs.existsSync(epubOut) || fs.statSync(epubOut).size < 1000) throw new Error(`the images epub looks wrong: ${epubOut}`);
    console.log("workshop-book: images → epub", fs.statSync(epubOut).size, "bytes");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
}

async function writeMinimalEpub(file) {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);
  zip.file("OEBPS/content.opf", `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">pinyin-fixture</dc:identifier>
    <dc:title>拼音测试书</dc:title>
    <dc:language>zh</dc:language>
  </metadata>
  <manifest><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>`);
  zip.file("OEBPS/chapter1.xhtml", `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body>
  <h1>第一章</h1>
  <p>犇这个字很少见，意思是群牛受惊奔跑。</p>
  <p>阅读是一件安静而长久的事情，值得每天坚持。</p>
  <p>望梅止渴这个成语出自三国时期的故事。</p>
  <p>这是一段比较长的中文句子，用来验证长选区不会显示注音和释义信息。</p>
</body></html>`);
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
}

async function selectTextInFrames(page, needle, wholeParagraph = false) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const text = await frame.evaluate(({ needle, wholeParagraph }) => {
        const frameRect = document.defaultView?.frameElement?.getBoundingClientRect();
        if (!frameRect || frameRect.width < 50 || frameRect.height < 50) return "";
        if (wholeParagraph) {
          const el = [...document.querySelectorAll("p")].find((node) => node.textContent.includes(needle));
          if (!el) return "";
          const range = document.createRange();
          range.selectNodeContents(el);
          document.getSelection().removeAllRanges();
          document.getSelection().addRange(range);
          el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
          return document.getSelection().toString();
        }
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node = null, offset = -1;
        while ((node = walker.nextNode())) {
          offset = node.textContent.indexOf(needle);
          if (offset >= 0) break;
        }
        if (!node || offset < 0) return "";
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + needle.length);
        document.getSelection().removeAllRanges();
        document.getSelection().addRange(range);
        node.parentElement.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
        return document.getSelection().toString();
      }, { needle, wholeParagraph });
      if (text) return text;
    } catch {}
  }
  return "";
}

// A plain tap in the book (no click) is what dismisses the pinned-reading card.
async function tapTextInFrames(page, needle) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const hit = await frame.evaluate((text) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node = null, offset = -1;
        while ((node = walker.nextNode())) {
          offset = node.textContent.indexOf(text);
          if (offset >= 0) break;
        }
        if (!node || offset < 0) return false;
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + text.length);
        const rect = range.getBoundingClientRect();
        const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) || node.parentElement;
        target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }));
        target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerType: "mouse" }));
        return true;
      }, needle);
      if (hit) return true;
    } catch {}
  }
  return false;
}

async function clearSelectionInFrames(page) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try { await frame.evaluate(() => document.getSelection()?.removeAllRanges()); } catch {}
  }
}

async function clickTextInFrames(page, needle) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const point = await frame.evaluate((text) => {
        const frameRect = document.defaultView?.frameElement?.getBoundingClientRect();
        if (!frameRect || frameRect.width < 50 || frameRect.height < 50) return null;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node = null, offset = -1;
        while ((node = walker.nextNode())) {
          offset = node.textContent.indexOf(text);
          if (offset >= 0) break;
        }
        if (!node || offset < 0) return null;
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + text.length);
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) return null;
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const target = document.elementFromPoint(x, y) || node.parentElement;
        target.dispatchEvent(new MouseEvent("click", { clientX: x, clientY: y, bubbles: true, cancelable: true }));
        return { x, y, target: target.tagName };
      }, needle);
      if (point) return point;
    } catch {}
  }
  return null;
}

async function runPinyinScenario() {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-pinyin-"));
  const chineseBook = path.join(fixtureDir, "pinyin.epub");
  await writeMinimalEpub(chineseBook);
  const { app, page, userData } = await launch(chineseBook);
  try {
    await page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(page), 30_000);
    const chip = await waitFor("pinyin chip", async () => {
      const selected = await selectTextInFrames(page, "犇");
      if (!selected) return "";
      await sleep(300);
      const value = await page.evaluate(() => document.querySelector(".qiaomu-reader-py-chip")?.textContent || "");
      return value.includes("bēn") && value.includes("群牛受惊奔跑") ? value : "";
    }, 20_000);
    console.log("pinyin: single character shows reading and glossary", chip.slice(0, 24));
    const wordChip = await waitFor("word definition", async () => {
      const selected = await selectTextInFrames(page, "阅读");
      if (!selected) return "";
      await sleep(250);
      return page.evaluate(() => {
        const chip = document.querySelector(".qiaomu-reader-py-chip");
        const gloss = chip?.querySelector(".qiaomu-reader-py-gloss")?.textContent || "";
        return gloss ? { pinyin: chip.querySelector(".qiaomu-reader-py-pinyin")?.textContent || "", gloss } : "";
      });
    }, 15_000);
    if (wordChip.gloss.includes("群牛")) throw new Error("a word must not reuse the character glossary");
    console.log("pinyin: word shows its definition", wordChip.pinyin, "|", wordChip.gloss);
    const idiomChip = await waitFor("idiom definition", async () => {
      const selected = await selectTextInFrames(page, "望梅止渴");
      if (!selected) return "";
      await sleep(250);
      return page.evaluate(
        () => document.querySelector(".qiaomu-reader-py-chip .qiaomu-reader-py-gloss")?.textContent || "");
    }, 15_000);
    if (!idiomChip.includes("比喻")) throw new Error("an idiom should show its figurative meaning");
    console.log("pinyin: idiom shows its definition", idiomChip.slice(0, 20));

    // A traditional query must find the simplified text in the book.
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.findBtn?.click());
    await page.waitForSelector(".qiaomu-reader-toc-find-input", { timeout: 10_000 });
    await page.fill(".qiaomu-reader-toc-find-input", "閱讀");
    const found = await waitFor("traditional query finds simplified text", () => page.evaluate(() => {
      const rows = [...document.querySelectorAll(".qiaomu-reader-find-item .qiaomu-reader-find-text")];
      return rows.map((row) => row.textContent).find((text) => text.includes("阅读")) || "";
    }), 15_000);
    console.log("pinyin: traditional query found", found.slice(0, 20));
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.findBtn?.click());
    await selectTextInFrames(page, "比较长的中文句子", true);
    await sleep(400);
    if (!(await page.evaluate(() => !document.querySelector(".qiaomu-reader-py-chip")))) {
      throw new Error("a long selection must not show the pinyin chip");
    }
    console.log("pinyin: long selections stay clean");

    await selectTextInFrames(page, "犇");
    await sleep(300);
    await page.click(".qiaomu-reader-py-chip");
    const pin = await waitFor("pinned reading", () => page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      const stored = view?.plugin.getPins(view.file.path) || [];
      const live = stored[0] ? view.engine.getPin(stored[0].id) : null;
      return stored.length === 1 && live?.pin?.pinyin === "bēn"
        ? { id: stored[0].id, cfi: stored[0].cfi }
        : "";
    }), 15_000);
    console.log("pinyin: chip pinned the reading", pin.id);

    await page.evaluate((cfi) => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view.engine.goTo(cfi), pin.cfi);
    await sleep(600);
    await page.evaluate(() => window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0].view._hideHlPopup());
    // The book renders inside a closed shadow root, so a page-level mouse click
    // cannot address the character. Dispatch the same click in the section
    // document at the character's coordinates instead.
    const clicked = await clickTextInFrames(page, "犇");
    if (!clicked) throw new Error("could not click the pinned character");
    const card = await waitFor("pin card", async () => {
      const text = await page.evaluate(() => {
        const pop = document.querySelector(".qiaomu-reader-pin-popup-on");
        return pop ? pop.textContent : "";
      });
      return text.includes("bēn") && text.includes("群牛受惊奔跑") ? text : "";
    }, 10_000);
    console.log("pinyin: clicking the pin opens its card", card.slice(0, 24));
    if (!(await tapTextInFrames(page, "阅读是一件安静"))) throw new Error("could not tap the page to dismiss the card");
    await waitFor("pin card dismissed", () => page.evaluate(() => !document.querySelector(".qiaomu-reader-pin-popup-on")), 8_000);
    console.log("pinyin: tapping the page dismissed the card");
    await clickTextInFrames(page, "犇");
    await waitFor("pin card reopened", () => page.evaluate(
      () => Boolean(document.querySelector(".qiaomu-reader-pin-popup-on"))), 8_000);
    await page.click(".qiaomu-reader-pin-remove");
    await waitFor("pin removed", () => page.evaluate((id) => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qiaomu-reader")[0]?.view;
      return view.plugin.getPins(view.file.path).length === 0 && view.engine.getPin(id) === null
        && !document.querySelector(".qiaomu-reader-pin-popup-on");
    }, pin.id), 10_000);
    console.log("pinyin: the card removed the pin");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}

async function runPolishScenario() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "qbr-polish-e2e-"));
  const dir = path.join(userData, "book-cache", "work", "e2e-polish", "polish");
  fs.mkdirSync(dir, { recursive: true });
  const manifestPath = path.join(dir, "polish.json");
  const markdownPath = path.join(dir, "polish.md");
  const reportPath = path.join(dir, "polish-report.json");
  const sessionPath = path.join(dir, "polish-session.json");
  const markdown = [
    "# 测试书",
    "",
    "## 第一章",
    "",
    "正文里有一个上标 <sup>1</sup><!-- polish:marker marker-001-001 chapter=ch-001 page=2 label=\"1\" note=note-001 -->。",
    "",
    "<!-- polish:note note-001 chapter=ch-001 page=2 label=\"1\" linked=true -->",
    "1、《测试资料》，1页。",
    "",
    "<!-- polish:note note-002 chapter=ch-001 page=2 label=\"2\" linked=false -->",
    "<!-- polish:point point-001 kind=note-unlinked note=note-002 page=2 -->",
    "2、《测试资料》，2页。",
    "",
  ].join("\n");
  fs.writeFileSync(markdownPath, markdown, "utf8");
  fs.writeFileSync(path.join(dir, "polish.baseline.md"), markdown, "utf8");
  fs.writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    buildId: "e2e-polish",
    book: { title: "测试书", author: "作者", language: "zh" },
    chapters: [{ id: "ch-001", title: "第一章", format: "markdown" }],
    notes: [
      { id: "note-001", chapterId: "ch-001", page: 2, label: "1", text: "1、《测试资料》，1页。", linked: true, markerId: "marker-001-001" },
      { id: "note-002", chapterId: "ch-001", page: 2, label: "2", text: "2、《测试资料》，2页。", linked: false },
    ],
    markers: [{ id: "marker-001-001", chapterId: "ch-001", page: 2, label: "1", canonical: 1, noteId: "note-001" }],
  }, null, 2), "utf8");
  fs.writeFileSync(reportPath, JSON.stringify({
    schemaVersion: 1,
    summary: { notes: 2, needsReview: 1, autoAccepted: 1, unlinkedNotes: 1, repeatedReferences: 0 },
    points: [{
      id: "point-001",
      kind: "note-unlinked",
      severity: "medium",
      chapterId: "ch-001",
      page: 2,
      noteId: "note-002",
      markerId: null,
      title: "注号 2 没有对应的正文标记",
      reason: "本部分正文没有与该注文对应的标记",
      suggestions: [],
      context: { noteText: "2、《测试资料》，2页。", before: "", after: "", sharedTerms: [] },
      status: "open",
    }],
  }, null, 2), "utf8");
  fs.writeFileSync(sessionPath, JSON.stringify({
    schemaVersion: 1,
    buildId: "e2e-polish",
    ui: { filter: "review", selectedPointId: "", scrollTop: 0 },
    pointStatus: {},
    progress: { reviewed: 0, remaining: 1, ignored: 0 },
    files: { markdown: "polish.md", baseline: "polish.baseline.md" },
  }, null, 2), "utf8");

  const launched = await launch(path.join(repoRoot, "assets/starter-books/11.epub"), { userData });
  try {
    await launched.page.waitForSelector(".qiaomu-reader-view", { timeout: 30_000 });
    await waitFor("reader ready", () => readerReady(launched.page), 30_000);
    await waitFor("polish entry", () => launched.page.evaluate(() => typeof window.qbrOpenPolish === "function"), 15_000);

    // Opening 精修 should close an already-open AI companion, not just collapse
    // the right split and leave it running in the background.
    await launched.page.evaluate(async () => {
      try { await window.__qbrPlugin.openAiChat(); } catch { /* setup panel is enough */ }
    });
    await waitFor("companion open before polish", () => launched.page.evaluate(() => (
      window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat").length > 0
    )), 15_000);

    await launched.page.evaluate((pathValue) => window.qbrOpenPolish({ manifestPath: pathValue }), manifestPath);
    await launched.page.waitForSelector(".qbr-polish-view .cm-editor", { timeout: 15_000 });
    assert.equal(await launched.page.evaluate(() => (
      window.__qbrApp.workspace.getLeavesOfType("qiaomu-book-reader-ai-chat").length
    )), 0);
    console.log("polish: AI companion closed on entry");
    await launched.page.evaluate(() => {
      const view = window.__qbrApp.workspace.getLeavesOfType("qbr-polish")[0]?.view;
      view?.showSide?.("preview");
    });
    await launched.page.waitForSelector(".qbr-polish-preview-body .qbr-preview-noteref", { state: "attached", timeout: 10_000 });
    const previewNote = await launched.page.locator(".qbr-polish-preview-body .qbr-preview-noteref").first().evaluate((node) => {
      const parents = [];
      let current = node;
      while (current && parents.length < 8) {
        const style = getComputedStyle(current);
        parents.push({ tag: current.tagName, cls: String(current.className || ""), display: style.display, visibility: style.visibility });
        current = current.parentElement;
      }
      return { text: node.textContent, color: getComputedStyle(node).color, parents };
    });
    if (previewNote.text !== "[1]" || previewNote.color !== "rgb(29, 78, 216)") {
      throw new Error(`polish preview note marker is not blue [1]: ${JSON.stringify(previewNote)}`);
    }
    console.log("polish: preview note marker is blue [1]");
    assert.equal(await launched.page.locator(".qbr-polish-point-row").count(), 1);
    assert.match(await launched.page.locator(".qbr-polish-editor-pane .cm-content").textContent(), /测试书/);

    // A reader tab can finish loading after the polish tab opens; make the
    // polished tab active before interacting, like a user clicking its tab.
    await launched.page.evaluate(() => {
      const leaf = window.__qbrApp.workspace.getLeavesOfType("qbr-polish")[0];
      if (!leaf) return;
      window.__qbrApp.workspace.setActiveLeaf(leaf);
      window.__qbrApp.workspace.revealLeaf(leaf);
    });
    // Points live in the right-side 检查 panel in the redesigned workspace.
    await launched.page.locator(".qbr-polish-check-button").click({ force: true });
    await launched.page.waitForSelector(".qbr-polish-point-row", { state: "visible", timeout: 15_000 });
    await launched.page.locator(".qbr-polish-point-row").first().click({ force: true });
    await launched.page.waitForSelector(".qbr-polish-detail-label", { timeout: 5000 });
    assert.equal(await launched.page.locator(".qbr-polish-detail-label").textContent(), "2");
    await waitFor("caret leaves the hidden comment line", () => launched.page.evaluate(() => {
      const active = document.querySelector(".qbr-polish-editor-pane .cm-activeLine");
      if (!active || getComputedStyle(active).display === "none") return "";
      return active.textContent.trim().startsWith("<!-- polish:") ? "" : "ok";
    }), 5000);

    await launched.page.evaluate(() => {
      const button = [...document.querySelectorAll(".qbr-polish-detail-actions button")]
        .find((item) => item.textContent.includes("标记已处理"));
      button?.click();
    });
    await waitFor("polish session saved", () => {
      const session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
      return session.pointStatus?.["point-001"]?.status === "resolved";
    }, 8000);

    await launched.page.evaluate(() => document.querySelector(".qbr-polish-editor-pane .cm-content")?.focus());
    await launched.page.keyboard.press("Control+End");
    await launched.page.keyboard.insertText("\n\n精修测试。");
    await waitFor("polish autosave", () => fs.readFileSync(markdownPath, "utf8").includes("精修测试"), 8000);

    // Manual renumber: select note 1 from the all-notes list and set it to 5;
    // note 2 and the corresponding body markers should become 6.
    await launched.page.locator('.qbr-polish-filters button[data-filter="notes"]').click({ force: true });
    await launched.page.waitForSelector(".qbr-polish-note-row", { timeout: 5000 });
    await launched.page.locator(".qbr-polish-note-row", { hasText: "1、《测试资料》" }).click({ force: true });
    await waitFor("note selected", () => launched.page.evaluate(() => (
      document.querySelector(".qbr-polish-detail-title b")?.textContent?.includes("注文 1")
    )), 5000);
    await launched.page.locator(".qbr-polish-detail-actions button", { hasText: "手动补号" }).click({ force: true });
    await launched.page.locator(".qbr-polish-modal-input").fill("5");
    await launched.page.locator(".qbr-polish-modal-actions button.mod-cta").click({ force: true });
    await waitFor("manual renumber autosave", () => {
      const text = fs.readFileSync(markdownPath, "utf8");
      return /<sup>5<\/sup>/.test(text) && /5、/.test(text) && /6、/.test(text);
    }, 8000);

    // Closing the workspace now returns to 书坊 → 任务, where the persisted
    // polish workspace can be reopened.
    await launched.page.locator(".qbr-polish-head-actions button", { hasText: "关闭" }).click({ force: true });
    await launched.page.waitForSelector('.qbr-workshop-panel[data-tool="tasks"]:not([hidden])', { timeout: 15_000 });
    assert.equal(await launched.page.locator(".qbr-polish-view").count(), 0);
    await launched.page.waitForSelector(".qbr-polish-recent-row", { timeout: 15_000 });
    assert.match(await launched.page.locator(".qbr-polish-recent-row").first().textContent(), /测试书/);
    assert.match(await launched.page.locator(".qbr-polish-recent-row").first().textContent(), /已处理 1/);
    await launched.page.locator(".qbr-polish-recent-row button", { hasText: "继续精修" }).first().click();
    await launched.page.waitForSelector(".qbr-polish-view .cm-editor", { timeout: 15_000 });
    assert.match(await launched.page.locator(".qbr-polish-statusbar").textContent(), /待确认 0/);
    console.log("polish: editor, check panel, autosave, session, close-to-tasks and recent entry ok");
  } finally {
    await launched.app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

const scenarios = [
  ["home", runHomeScenario],
  ["space", runSpaceScenario],
  ["workshop", runWorkshopScenario],
  ["workshop-ocr", runWorkshopOcrScenario],
  ["workshop-convert", runWorkshopConvertScenario],
  ["workshop-formula", runWorkshopFormulaScenario],
  ["workshop-book", runWorkshopBookScenario],
  ["workshop-epub", runWorkshopEpubScenario],
  ["workshop-clean", runWorkshopCleanupScenario],
  ["workshop-quality", runWorkshopQualityScenario],
  ["workshop-extract", runWorkshopExtractScenario],
  ["quiz", runQuizScenario],
  ["library", runLibraryTabsScenario],
  ["ebook", runEbookScenario],
  ["restart", runRestartScenario],
  ["projects", runProjectsScenario],
  ["ocr", runOcrScenario],
  ["pdf", runPdfScenario],
  ["cjk-pin", runCjkPdfPinScenario],
  ["pinyin", runPinyinScenario],
  ["ai", runAiScenario],
  ["api-key", runApiKeyScenario],
  ["web-search", runWebSearchScenario],
  ["capability", runCapabilityScenario],
  ["scroll", runScrollScenario],
  ["nav", runNavScenario],
  ["toc", runTocScenario],
  ["polish", runPolishScenario],
];
const only = (process.env.QBR_E2E_ONLY || "").split(",").map((name) => name.trim()).filter(Boolean);

let failed = false;
try {
  for (const [name, run] of scenarios) {
    if (only.length && !only.includes(name)) continue;
    await run();
  }
  console.log("E2E OK");
} catch (error) {
  failed = true;
  console.error("E2E FAILED:", error?.stack || error);
} finally {
  process.exit(failed ? 1 : 0);
}
