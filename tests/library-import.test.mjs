import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

import { bookTagsOf, existingVaultBookPath, freeBookPath, isInsideVaultPath, mergeBookTags, pickLibraryFolder } from "../packages/reader/src/library-data.js";

// The importer is a plugin method, so the test runs its source against a fake
// vault: copying a book that already lives in the vault forked duplicates (the
// home page hands over vault-relative paths), which is what this guards.
const pluginSource = fs.readFileSync(new URL("../packages/reader/src/plugin.js", import.meta.url), "utf8");

function importer(options = {}) {
  const method = pluginSource.slice(pluginSource.indexOf("  async importBookToLibrary("), pluginSource.indexOf("  async createBookNote("));
  const files = new Map();
  const created = [];
  const folders = [];
  const reads = [];
  const writes = [];
  const stats = new Map();
  const sourceSidecars = new Map();
  const writtenBytes = new Map();
  const keyOf = (p) => String(p).replace(/\\/g, "/");
  const vault = {
    // The desktop shim resolves absolute paths against the real filesystem:
    // any existing file on disk looks like a vault file. `lenientLookup` models
    // that divergence so the importer's guard is exercised.
    getAbstractFileByPath: (p) => {
      const key = String(p).replace(/\\/g, "/");
      if (files.has(key)) return files.get(key);
      if (options.lenientLookup && /^[a-zA-Z]:\//.test(key)) return { path: key, extension: key.split(".").pop() };
      return null;
    },
    getFiles: () => [...files.values()],
    createFolder: async (p) => { folders.push(p); },
    createBinary: async (p, bytes) => {
      created.push(p);
      files.set(p, { path: p, extension: p.split(".").pop() });
      stats.set(keyOf(p), { mtime: 1, size: bytes.length });
    },
    adapter: {
      readBinary: async (p) => {
        reads.push(p);
        const key = keyOf(p);
        if (sourceSidecars.has(key)) return new TextEncoder().encode(sourceSidecars.get(key));
        return new Uint8Array([1, 2, 3]);
      },
      exists: async (p) => sourceSidecars.has(keyOf(p)),
      writeBinary: async (p, bytes) => {
        writes.push(p);
        const key = keyOf(p);
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        writtenBytes.set(key, data);
        stats.set(key, { mtime: 2, size: data.length });
        if (!files.has(key)) files.set(key, { path: key, extension: key.split(".").pop() });
      },
      stat: async (p) => stats.get(keyOf(p)) || null,
      getBasePath: () => options.basePath,
    },
  };
  const plugin = {
    app: { vault },
    settings: { importedBooks: {} },
    tags: new Map(),
    setBookTags: async (p, tags) => { plugin.tags.set(p, tags); },
  };
  const api = vm.runInNewContext(`({${method}})`, {
    qiaomuReaderPath: (p) => String(p || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
    freeBookPath,
    pickLibraryFolder,
    mergeBookTags,
    bookTagsOf,
    existingVaultBookPath,
    isInsideVaultPath,
    BOOK_EXTENSIONS: new Set(["epub", "pdf"]),
    qiaomuReaderTranslate: (key) => key,
  });
  return { import: api.importBookToLibrary.bind(plugin), plugin, files, created, folders, reads, writes, stats, sourceSidecars, writtenBytes };
}

test("a path that already points at a vault book is reused instead of copied", async () => {
  const h = importer();
  h.files.set("Books/下载/萤窗小语.epub", { path: "Books/下载/萤窗小语.epub", extension: "epub" });
  const target = await h.import("Books/下载/萤窗小语.epub");
  assert.equal(target, "Books/下载/萤窗小语.epub");
  assert.equal(h.created.length, 0, "no duplicate was written");
  assert.equal(h.reads.length, 0, "the vault file was not read back");
  assert.deepEqual(h.plugin.settings.importedBooks, {}, "no import entry is recorded for a vault book");
  // Backslashes arrive from Windows shells and clipboard paths.
  assert.equal(await h.import("Books\\下载\\萤窗小语.epub"), "Books/下载/萤窗小语.epub");
});

test("an outside book is copied in and tagged as imported", async () => {
  const h = importer();
  const target = await h.import("C:/Users/me/Downloads/萤窗小语.epub");
  assert.equal(target, "萤窗小语.epub", "an empty vault puts the copy at the root");
  assert.deepEqual(h.created, ["萤窗小语.epub"]);
  assert.equal(h.plugin.settings.importedBooks["C:/Users/me/Downloads/萤窗小语.epub"], "萤窗小语.epub");
  assert.deepEqual(h.plugin.tags.get("萤窗小语.epub"), ["auto-tag-import"]);
});

test("opening the same outside file again reuses its copy when the source is unchanged", async () => {
  const h = importer();
  const source = "C:/Users/me/Downloads/萤窗小语.epub";
  h.stats.set(source, { mtime: 1, size: 3 });
  const first = await h.import(source);
  h.reads.length = 0;
  h.writes.length = 0;
  const second = await h.import(source);
  assert.equal(second, first);
  assert.equal(h.created.length, 1, "the second open writes nothing");
  assert.equal(h.reads.length, 0, "the copy is reused without reading the source again");
  assert.equal(h.writes.length, 0);
});

test("reopening an outside file replaces the library copy after an in-place rebuild", async () => {
  const h = importer();
  const source = "C:/Users/me/Downloads/萤窗小语.epub";
  h.stats.set(source, { mtime: 1, size: 3 });
  const first = await h.import(source);
  h.reads.length = 0;
  h.writes.length = 0;
  h.stats.set(source, { mtime: 5, size: 9 });
  const second = await h.import(source);
  assert.equal(second, first, "the library path stays the same so reading progress and tags survive");
  assert.equal(h.created.length, 1, "no duplicate library file");
  assert.equal(h.reads.length, 1);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0], first);
});

test("the desktop shim's absolute lookups do not stop an outside book from being copied", async () => {
  const h = importer({ lenientLookup: true, basePath: "C:/Users/me/AppData/Roaming/uv-reader/library" });
  const target = await h.import("D:/projects/auto_chat/pdf_tool/test-docs/testpdf2.pdf");
  assert.equal(target, "testpdf2.pdf", "the outside document lands in the library");
  assert.deepEqual(h.created, ["testpdf2.pdf"]);
  assert.equal(h.reads.length, 1, "the source is read once for the copy");
});

test("an absolute path under the vault root is still reused, not copied", async () => {
  const basePath = "C:/Users/me/AppData/Roaming/uv-reader/library";
  const h = importer({ lenientLookup: true, basePath });
  const inside = `${basePath}/Books/萤窗小语.epub`;
  h.files.set(inside, { path: inside, extension: "epub" });
  assert.equal(await h.import(inside), inside);
  assert.equal(h.created.length, 0, "no duplicate for a book already in the library");
  assert.equal(h.reads.length, 0);
});

test("importing an outside PDF copies its figures sidecar next to the library copy", async () => {
  const h = importer();
  const source = "C:/Users/me/Downloads/图解.pdf";
  const sidecar = "C:/Users/me/Downloads/图解.figures.json";
  const payload = JSON.stringify({ version: 1, figures: [{ page: 2, bbox: [0.1, 0.2, 0.5, 0.6], name: "插图", type: "image" }] });
  h.sourceSidecars.set(sidecar, payload);
  const target = await h.import(source);
  assert.equal(target, "图解.pdf");
  assert.equal(h.files.has("图解.pdf"), true);
  assert.equal(h.files.has("图解.figures.json"), true, "the sidecar lands beside the library PDF");
  assert.equal(new TextDecoder().decode(h.writtenBytes.get("图解.figures.json")), payload);
  assert.equal(h.reads.includes(sidecar), true);
});

test("a non-PDF import never copies a figures sidecar", async () => {
  const h = importer();
  h.sourceSidecars.set("C:/Users/me/Downloads/书.figures.json", "{}");
  const target = await h.import("C:/Users/me/Downloads/书.epub");
  assert.equal(target, "书.epub");
  assert.equal(h.files.has("书.figures.json"), false);
  assert.equal(h.writes.length, 0);
});

test("reopening an outside PDF syncs a missing or refreshed figures sidecar", async () => {
  const h = importer();
  const source = "C:/Users/me/Downloads/图解.pdf";
  h.stats.set(source, { mtime: 1, size: 3 });
  const first = await h.import(source);
  assert.equal(h.files.has("图解.figures.json"), false);

  const sidecar = "C:/Users/me/Downloads/图解.figures.json";
  h.sourceSidecars.set(sidecar, JSON.stringify({ version: 1, figures: [{ page: 4, bbox: [0.1, 0.1, 0.4, 0.4] }] }));
  h.reads.length = 0;
  h.writes.length = 0;
  const second = await h.import(source);
  assert.equal(second, first, "the library path stays stable");
  assert.equal(h.files.has("图解.figures.json"), true, "a sidecar missing from the library copy is repaired");
  assert.equal(h.writes.includes("图解.figures.json"), true);
  assert.equal(h.reads.includes(sidecar), true);

  h.sourceSidecars.set(sidecar, JSON.stringify({ version: 1, figures: [] }));
  h.writes.length = 0;
  await h.import(source);
  assert.equal(new TextDecoder().decode(h.writtenBytes.get("图解.figures.json")), JSON.stringify({ version: 1, figures: [] }));
});

test("reopening the library refreshes the existing tab before revealing it", async () => {
  const method = pluginSource.slice(
    pluginSource.indexOf("  async openLibrary("),
    pluginSource.indexOf("  _dataFolder("),
  );
  const openLibrary = vm.runInNewContext(`({${method}})`, { LIB_VIEW_TYPE: "qiaomu-reader-library" }).openLibrary;
  let refreshed = 0;
  let revealed = 0;
  const leaf = { view: { async refresh() { refreshed += 1; } } };
  const plugin = {
    app: { workspace: { getLeavesOfType: () => [leaf], revealLeaf: () => { revealed += 1; } } },
    closeReadingCompanion() {},
  };
  await openLibrary.call(plugin, false);
  assert.equal(refreshed, 1, "the cached library tab is rebuilt");
  assert.equal(revealed, 1);
});
