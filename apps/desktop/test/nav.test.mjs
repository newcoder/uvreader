// 导航目录专项测试:审计判据 + 端到端(印刷目录 / 标题 / 上游条目 / 回退 / 深嵌套)。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import JSZip from "jszip";

import { createWorkshopQueue } from "../src/main/workshop.js";
import { parseMineruTocBlocks } from "../src/main/extract-doc.js";
import { registerEpubRunners } from "../src/main/workshop-epub.js";
import { auditNav, parseNav, parseNcx } from "../src/shared/epub-nav-audit.js";
import { cleanChapterTitle, normalizeCjkRadicals, stripNoteMarkers } from "../src/shared/markdown-fix.js";
import { isPrintedTocChapter } from "../src/shared/printed-toc.js";

test("note markers are stripped from a title but body text is untouched", () => {
  assert.equal(stripNoteMarkers("第一部 比美尼<sup>[1]</sup>"), "第一部 比美尼");
  assert.equal(stripNoteMarkers("在士麦那&lt;sup&gt;[70]&lt;/sup&gt;码头"), "在士麦那 码头");
  assert.equal(stripNoteMarkers("论大规模计算机器的原理 $^{①②}$"), "论大规模计算机器的原理 $^{①②}$");
  assert.equal(cleanChapterTitle("第一部 比美尼<sup>[1]</sup>"), "第一部 比美尼");
  assert.equal(cleanChapterTitle("第⼀部 ⽐美尼<sup>[1]</sup>"), "第一部 比美尼");
});

test("Kangxi-radical titles are normalized and a merged 目錄 page is dropped", async () => {
  assert.equal(normalizeCjkRadicals("⽬錄 第⼀部 ⽐美尼"), "目錄 第一部 比美尼");
  // These eight supplement forms have no NFKC decomposition; check each one.
  assert.equal(
    normalizeCjkRadicals("成⻑ ⻆色 ⻤ ⻝品 ⺠族 T字⻣ ⻘年 海⻱"),
    "成長 角色 鬼 食品 民族 T字骨 青年 海龜",
  );
  assert.equal(cleanChapterTitle("⽬錄"), "目錄");
  assert.equal(isPrintedTocChapter({ title: "目錄", text: "作者像獻詞文前譯本序第一部第一章第二章" }), true);
  const markdown = [
    "# ⽬錄",
    "",
    "作者像獻詞⽂前譯本序第⼀部第⼀章第⼆章第三章",
    "",
    "# 第⼀部 ⽐美尼",
    "",
    "正文。",
  ].join("\n");
  const { zip, nav, names } = await buildFromMarkdown(markdown);
  const titles = [];
  for (const name of names.filter((entry) => /chapter-.*\.xhtml$/.test(entry))) {
    const html = await zip.file(name).async("string");
    const match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (match) titles.push(match[1].replace(/<[^>]*>/g, "").trim());
  }
  assert.ok(!titles.includes("目錄"), "合并成一行的印刷目录页要被丢掉");
  assert.ok(titles.some((title) => title.includes("比美尼")));
  assert.doesNotMatch(nav, /[\u2E80-\u2FDF]/, "导航里不能残留康熙部首");
});
import { waitForTask } from "./wait-for-task.mjs";

function tempDir(prefix = "qbr-nav-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function buildFromMarkdown(markdown, { payload = {}, title = "测试书", aiRuntime = null } = {}) {
  const vault = tempDir();
  const source = path.join(vault, "书稿.md");
  fs.writeFileSync(source, markdown, "utf8");
  const queue = createWorkshopQueue({ file: path.join(vault, "tasks.json"), onState: () => {}, log: { warn() {} } });
  registerEpubRunners(queue, { vaultRoot: vault, cacheRoot: path.join(vault, "cache"), subsetter: null, docvortex: null, aiRuntime });
  const id = queue.start({ kind: "book-build", title: "生成电子书", payload: { source, settings: {}, title, ...payload } });
  const task = await waitForTask(queue, id);
  assert.equal(task.status, "done", task.error);
  const zip = await JSZip.loadAsync(fs.readFileSync(task.output));
  const nav = await zip.file("OEBPS/nav.xhtml").async("string");
  const ncx = await zip.file("OEBPS/toc.ncx").async("string");
  const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
  return { task, zip, nav, ncx, names, audit: auditNav({ nav, ncx, fileNames: names, chapterFiles: names.filter((name) => /chapter-[^/]+\.xhtml$/.test(name)) }) };
}

const printedToc = [
  "# 目录",
  "",
  "第一章 光学简史 …… 1",
  "1.1 开场白 …… 11",
  "第二章 波动 …… 12",
  "2.1 一维波 …… 12",
  "第三章 几何光学 …… 43",
].join("\n");

const body = [
  "# 第一章 光学简史",
  "",
  "正文一。",
  "",
  "# 1.1 开场白",
  "",
  "正文二。",
  "",
  "# 的努力？",
  "",
  "半个句子被分页截断了。",
  "",
  "# 第二章 波动",
  "",
  "正文三。",
  "",
  "# 2.1 一维波",
  "",
  "正文四。",
  "",
  "# 第三章 几何光学",
  "",
  "正文五。",
].join("\n");

test("parseNav reads links and nesting depth", () => {
  const nav = `<nav><ol>
      <li><a href="chapter-001.xhtml">第一章</a>
        <ol><li><a href="chapter-002.xhtml">1.1 小节</a></li></ol>
      </li>
    </ol></nav>`;
  const parsed = parseNav(nav);
  assert.deepEqual(parsed.entries.map((entry) => entry.href), ["chapter-001.xhtml", "chapter-002.xhtml"]);
  assert.deepEqual(parsed.entries.map((entry) => entry.depth), [1, 2]);
  assert.equal(parsed.maxDepth, 2);
  assert.equal(parsed.balanced, true);
  assert.deepEqual(parsed.problems, []);
});

test("a sub-list written as a sibling <li> is reported (readers ignore it)", () => {
  // 这就是用户实测「面板只有一级」的结构:子级 <ol> 是上一个 <li> 的兄弟,
  // foliate/Calibre 只读 ol 的直接 li 孩子,整个二层看不见。
  const nav = `<nav><ol>
      <li><a href="chapter-001.xhtml">第一章</a></li>
      <ol><li><a href="chapter-002.xhtml">1.1 小节</a></li></ol>
    </ol></nav>`;
  const parsed = parseNav(nav);
  assert.equal(parsed.balanced, true, "标签是配对的 —— 只有结构性检查能抓到它");
  assert.ok(parsed.problems.some((problem) => problem.includes("没写在 <li> 里")), parsed.problems.join(" / "));
  const audit = auditNav({ nav, ncx: "", fileNames: ["OEBPS/chapter-001.xhtml", "OEBPS/chapter-002.xhtml"] });
  assert.equal(audit.ok, false);
  assert.ok(audit.problems.some((problem) => problem.includes("导航结构")), "审计要把它当问题报出来");
});

test("auditNav reports dangling links, broken nesting and NCX drift", () => {
  const bad = auditNav({
    nav: `<ol><li><a href="chapter-001.xhtml">第一章</a></li><ol><li><a href="chapter-999.xhtml">不见了</a></li></ol>`,
    ncx: `<content src="chapter-001.xhtml"/>`,
    fileNames: ["OEBPS/chapter-001.xhtml"],
    chapterFiles: ["OEBPS/chapter-001.xhtml"],
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((problem) => problem.includes("chapter-999")), "断链要报出来");
  assert.ok(bad.problems.some((problem) => problem.includes("不配对")), "层级不配对要报出来");
  assert.ok(bad.problems.some((problem) => problem.includes("NCX")), "NCX 与 nav 条数不同要报出来");

  const dirty = auditNav({
    nav: `<ol><li><a href="a.xhtml">标题 $^{①}$</a></li></ol>`,
    ncx: `<content src="a.xhtml"/>`,
    fileNames: ["a.xhtml"],
    chapterFiles: ["a.xhtml"],
  });
  assert.ok(dirty.problems.some((problem) => problem.includes("残留公式")), "标题里的公式标记要报出来");
});

test("fragment links point inside a chapter and must find their anchor", () => {
  // 图版条目是 chapter-001.xhtml#nav-figures:文件名存在,锚点在章节里。
  const ok = auditNav({
    nav: `<ol><li><a href="chapter-001.xhtml#nav-figures">图版</a></li><li><a href="chapter-002.xhtml">第一章</a></li></ol>`,
    ncx: `<content src="chapter-001.xhtml"/><content src="chapter-002.xhtml"/>`,
    fileNames: ["OEBPS/chapter-001.xhtml", "OEBPS/chapter-002.xhtml"],
    chapterFiles: ["OEBPS/chapter-001.xhtml", "OEBPS/chapter-002.xhtml"],
    anchors: { "OEBPS/chapter-001.xhtml": ["nav-figures"], "OEBPS/chapter-002.xhtml": [] },
  });
  assert.equal(ok.ok, true, ok.problems.join(" / "));
  assert.equal(ok.stats.linkedChapters, 2, "带 # 的链接仍算作已链接章节");

  const missingAnchor = auditNav({
    nav: `<ol><li><a href="chapter-001.xhtml#nav-figures">图版</a></li></ol>`,
    ncx: `<content src="chapter-001.xhtml"/>`,
    fileNames: ["OEBPS/chapter-001.xhtml"],
    chapterFiles: ["OEBPS/chapter-001.xhtml"],
    anchors: { "OEBPS/chapter-001.xhtml": [] },
  });
  assert.equal(missingAnchor.ok, false);
  assert.ok(missingAnchor.problems.some((problem) => problem.includes("导航锚点不存在")));
});

test("a printed toc drives the nav and a fragment never reaches it", async () => {
  const { nav, audit, task } = await buildFromMarkdown([printedToc, "", body].join("\n\n"));
  assert.match(task.detail, /目录来自印刷目录/);
  const labels = parseNav(nav).entries.map((entry) => entry.label);
  assert.ok(labels.includes("第一章 光学简史"));
  assert.ok(labels.includes("1.1 开场白"), "印刷目录里的条目都在");
  assert.ok(!labels.some((label) => label.includes("努力")), "被截断的半句不进导航");
  assert.ok(!labels.some((label) => label.includes("目录")), "印刷目录章自己也不进导航");
  assert.equal(audit.ok, true, audit.problems.join(" / "));
  assert.ok(audit.stats.linkedChapters >= 5, "正文里的章都在导航里");
  assert.ok(audit.stats.maxDepth >= 2, "1.1 这类条目应该嵌在章下面");
});

test("note markers stay out of chapter titles, headings and the nav", async () => {
  const markdown = [
    "# 第一部 比美尼<sup>[1]</sup>",
    "",
    "正文里的引用保留。",
    "",
    "## 在士麦那<sup>[70]</sup>码头",
    "",
    "又一段正文。",
  ].join("\n");
  const { nav, ncx, zip } = await buildFromMarkdown(markdown);
  assert.doesNotMatch(nav, /&lt;sup&gt;|<sup>|\[1\]|\[70\]/, "nav 里不能出现脚注标记");
  assert.doesNotMatch(ncx, /\[1\]|\[70\]/);
  const chapter = await zip.file("OEBPS/chapter-001.xhtml").async("string");
  const headings = [...chapter.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi)].map((match) => match[1]);
  assert.ok(headings.length >= 1);
  for (const heading of headings) {
    assert.doesNotMatch(heading, /&lt;sup&gt;|<sup>|\[1\]|\[70\]/, `标题里不能出现脚注标记：${heading}`);
  }
});

test("a title-only chapter never breaks the build", async () => {
  // 实测崩溃:Cannot access 'outlineEntryKeys' before initialization —— 分章时回调
  // 读到了还没初始化的变量。这条用「标题后紧跟下一级标题」的稿子把它钉住。
  const { nav, audit, task } = await buildFromMarkdown(
    ["## 某一节的标题", "## 第一节", "第一节的正文。", "## 第二节", "第二节的正文。"].join("\n\n"),
  );
  assert.equal(task.status, "done");
  const labels = parseNav(nav).entries.map((entry) => entry.label);
  assert.ok(labels.includes("第一节") && labels.includes("第二节"), labels.join(" / "));
  assert.equal(audit.ok, true, audit.problems.join(" / "));
});

test("without a printed toc the nav comes from the chapter titles", async () => {
  const { nav, audit, task } = await buildFromMarkdown(body);
  assert.match(task.detail, /目录来自正文标题/, "没有目录页时写明导航来自正文标题");
  const labels = parseNav(nav).entries.map((entry) => entry.label);
  assert.ok(labels.includes("第一章 光学简史"));
  assert.ok(labels.includes("第二章 波动"));
  assert.equal(audit.ok, true, audit.problems.join(" / "));
});

test("a single matching entry falls back to the chapter titles", async () => {
  const tinyToc = ["# 目录", "", "第一章 光学简史 …… 1", "", "别的一节 …… 99"].join("\n");
  const { nav, task } = await buildFromMarkdown([tinyToc, "", body].join("\n\n"));
  assert.ok(!/目录来自印刷目录 1 条/.test(task.detail), "只匹配一条就不该用印刷目录");
  const labels = parseNav(nav).entries.map((entry) => entry.label);
  assert.ok(labels.includes("的努力？") === false || labels.length > 2, "回退到标题分章");
  assert.ok(labels.length >= 3);
});

test("a long printed toc with three levels stays well formed", async () => {
  const lines = ["# 目录", ""];
  const content = [];
  for (let chapter = 1; chapter <= 12; chapter += 1) {
    lines.push(`第 ${chapter} 章 主题 ${chapter} …… ${chapter}`);
    content.push(`# 第 ${chapter} 章 主题 ${chapter}`, "", `正文 ${chapter}。`, "");
    for (let section = 1; section <= 3; section += 1) {
      lines.push(`${chapter}.${section} 小节 ${chapter}.${section} …… ${chapter}`);
      content.push(`# ${chapter}.${section} 小节 ${chapter}.${section}`, "", `小节正文 ${chapter}.${section}。`, "");
    }
    lines.push(`${chapter}.1.1 细目 ${chapter} …… ${chapter}`);
    content.push(`# ${chapter}.1.1 细目 ${chapter}`, "", `细目正文 ${chapter}。`, "");
  }
  const { audit, nav, ncx } = await buildFromMarkdown([lines.join("\n"), "", content.join("\n")].join("\n\n"));
  assert.equal(audit.ok, true, audit.problems.join(" / "));
  assert.equal(audit.stats.maxDepth, 3, "1.1.1 应该是第三级");
  assert.equal(parseNcx(ncx).points.length, parseNav(nav).entries.length, "NCX 与 nav 条数一致");
  assert.equal(audit.stats.duplicateLabels, 0, "长目录里不该有重复标题");
});

test("an upstream printed TOC splits a noisy markdown draft and drives the nav", async () => {
  const markdown = [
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
  ].join("\n");
  const tocEntries = parseMineruTocBlocks([
    { type: "index", page_idx: 13, list_items: [
      "- 前言 1",
      "- 第一章 观察者 1",
      "- 第二章 土地 25",
      "- 第三章 寡如 47",
      "- 第四章 争斗",
      "- 第五章 私奔的女人 79",
      "- 结局审判 …107",
      "- 注释…… …115",
      "- 参考书目 …… 139",
    ] },
  ]);
  const { nav, audit, task } = await buildFromMarkdown(markdown, {
    payload: { tocEntries },
    title: "王氏之死",
  });
  assert.match(task.detail, /目录来自上游 9 条/);
  const labels = parseNav(nav).entries.map((entry) => entry.label);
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
  assert.ok(!labels.some((label) => /图版|美Ⅰ|图书在版编目/.test(label)), "front matter headings do not replace the TOC");
  assert.equal(audit.ok, true, audit.problems.join(" / "));
});

test("LLM-first printed TOC extraction repairs titles and exports UTF-8 structure offsets", async () => {
  const crlfMarkdown = [
    "# 目录",
    "",
    "第一章 光学简史 …… 1",
    "第二章 波动 …… 12",
    "第三章 几何光学 …… 43",
    "",
    "# 第一章 光学简史",
    "",
    "正文一。",
    "",
    "# 第二章 波动",
    "",
    "正文二。",
    "",
    "# 第三章 几何光学",
    "",
    "正文三。",
  ].join("\r\n");
  const requests = [];
  const aiRuntime = {
    abort() {},
    async stream({ messages }) {
      requests.push(messages);
      const prompt = messages.map((message) => String(message.content)).join("\n");
      assert.match(prompt, /目录页文本如下/);
      return {
        ok: true,
        answer: JSON.stringify({
          entries: [
            { level: 1, title: "第一章 光学简史", page: 1 },
            { level: 1, title: "第二章 波动", page: 12 },
            { level: 1, title: "第三章 几何光学", page: 43 },
          ],
        }),
      };
    },
  };
  const { nav, task } = await buildFromMarkdown(crlfMarkdown, {
    title: "光学",
    aiRuntime,
    payload: {
      aiConfig: { id: "custom", base: "http://127.0.0.1:1/v1", model: "mock-toc", key: "test-key" },
    },
  });
  assert.ok(requests.length >= 1, "expected a printed TOC extraction request");
  assert.equal(task.status, "done", task.error);
  assert.match(task.detail, /目录来自印刷目录 3 条/);
  assert.deepEqual(
    parseNav(nav).entries.map((entry) => entry.label),
    ["第一章 光学简史", "第二章 波动", "第三章 几何光学"],
  );
  const structure = task.result?.toc?.entries || [];
  assert.deepEqual(
    structure.map((entry) => entry.title),
    ["第一章 光学简史", "第二章 波动", "第三章 几何光学"],
  );
  const firstHeading = crlfMarkdown.indexOf("# 第一章 光学简史");
  assert.equal(
    structure[0].offset,
    Buffer.byteLength(crlfMarkdown.slice(0, firstHeading), "utf8"),
    "structure offsets are UTF-8 byte offsets in the original CRLF draft",
  );
});

test("page anchor comments stay out of the book", async () => {
  const { zip, nav } = await buildFromMarkdown(["<!--page:16-->", "# 第一章 起点", "", "正文。", "<!-- page:17 -->"].join("\n"));
  const chapter = await zip.file("OEBPS/chapter-001.xhtml").async("string");
  assert.ok(!chapter.includes("page:16") && !chapter.includes("page:17"), "锚点注释不进正文");
  assert.ok(!nav.includes("page:16"), "锚点注释不进导航");
});
