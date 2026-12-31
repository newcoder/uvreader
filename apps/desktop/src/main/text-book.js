// 书坊:纯文本 / Markdown → 章节 HTML(电子书制作的输入适配)。
// 分章规则:识别「第X章/回/卷/篇」「Chapter N」「序章/楔子/后记…」等标题行;
// 没有标题时按长度分块,保证纯 txt 也能成书。
import { chineseNumber } from "../shared/chapter-rules.js";
import { looksLikeTocLine } from "../shared/printed-toc.js";
import { normalizeBareDisplayMath, normalizeDollarMathDelimiters, normalizeOverEscapedLatex, repairOcrMathSymbols } from "../shared/markdown-fix.js";

export { chineseNumber };

// Windows 记事本 / 部分导出工具会写 UTF-8 BOM:不剥掉的话第一个标题会被当成正文
// (md 的 `# 标题一` 落进段落、txt 的章节行分不出章)。
export function stripBom(text) {
  return String(text ?? "").replace(/^\uFEFF/, "");
}

const HEADING_RE = /^(?:#{1,4}\s+)?(第[零一二三四五六七八九十百千万〇0-9]{1,10}[章节回卷篇部集幕]|Chapter\s+(?:[0-9IVXLC]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)|Part\s+(?:[0-9IVXLC]+|one|two|three|four|five|six|seven|eight|nine|ten)|序章|序言|前言|引子|楔子|后记|尾声|终章|番外|附录|参考文献)(?:[\s:：.、-].*)?$/i;

export function isChapterHeading(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed.length > 30) return false;
  return HEADING_RE.test(trimmed) || /^#{1,4}\s+\S/.test(trimmed);
}

// ── 编号式标题(弱)────────────────────────────────────────────────────
// 「一、初入宗门」「1. 初入宗门」「001 初入宗门」这类在中文 TXT 里很常见,但单看像列表项,
// 所以要成串、编号递增、彼此隔得远才认(见 acceptWeakHeadings),否则一律当正文。
// (中文数字解析来自 shared/chapter-rules.js:AI 分章建议的规则层用同一份。)

// 编号式标题行 → 编号;不是这个形状返回 0(整行、≤30 字、编号后必须有标题)。
export function weakHeadingNumber(line) {
  const trimmed = String(line || "").trim().replace(/^#{1,4}\s+/, "");
  if (!trimmed || trimmed.length > 30) return 0;
  const match = /^(\d{1,4}|[零〇一二三四五六七八九十百千]{1,6})\s*(?:[.、．:：)）\]]\s*|\s+)(\S.*)$/.exec(trimmed);
  if (!match) return 0;
  const number = /^\d+$/.test(match[1]) ? Number(match[1]) : chineseNumber(match[1]);
  return number > 0 ? number : 0;
}

function collectWeakHeadings(lines) {
  const out = [];
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const number = weakHeadingNumber(lines[index]);
    if (number) out.push({ index, number, offset });
    offset += lines[index].length + 1;
  }
  return out;
}

// 弱标题成串才算:首个编号 ≤ 20(排除日期这类大数)、严格递增且跳号 ≤ 3、
// 相邻至少隔 200 字(列表项不会隔这么远)、过半步长是 1。
function acceptWeakHeadings(candidates) {
  if (candidates.length < 2 || candidates[0].number > 20) return [];
  const picked = [candidates[0]];
  for (const item of candidates.slice(1)) {
    const prev = picked[picked.length - 1];
    if (item.number <= prev.number) continue;
    if (item.number - prev.number > 3) continue;
    if (item.offset - prev.offset < 200) continue;
    picked.push(item);
  }
  if (picked.length < 2) return [];
  const steps = picked.slice(1).map((item, i) => item.number - picked[i].number);
  const consecutive = steps.filter((step) => step === 1).length;
  return consecutive * 2 >= steps.length ? picked : [];
}

function headingTitle(line) {
  return String(line || "").trim().replace(/^#{1,4}\s+/, "").replace(/[\s:：]+$/, "").slice(0, 80);
}

function chunkByLength(text, size = 4000) {
  const source = String(text || "").trim();
  const chapters = [];
  let index = 0;
  while (index < source.length) {
    let end = Math.min(source.length, index + size);
    if (end < source.length) {
      const next = source.indexOf("\n", end);
      if (next > 0 && next - end < 400) end = next;
    }
    chapters.push({ title: `第 ${chapters.length + 1} 部分`, body: source.slice(index, end).trim() });
    index = end;
  }
  return chapters.filter((chapter) => chapter.body);
}

export function splitTextChapters(text) {
  const source = stripBom(text).replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  // 强标题(第X章 / Chapter N / 序章…)优先;一个都没有时才试编号式弱标题,
  // 免得正文里的编号列表被当成章节(有强标题的书,编号行一律留在正文里)。
  const headings = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    if (isChapterHeading(lines[index])) headings.add(index);
  }
  if (headings.size < 2) {
    const weak = acceptWeakHeadings(collectWeakHeadings(lines));
    if (weak.length >= 2) for (const item of weak) headings.add(item.index);
  }
  const chapters = [];
  let current = { title: "", lines: [] };
  let sawHeading = false;
  const push = () => {
    const body = current.lines.join("\n").trim();
    if (body) chapters.push({ title: current.title || `第 ${chapters.length + 1} 节`, body });
    current = { title: "", lines: [] };
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (headings.has(index)) {
      sawHeading = true;
      push();
      current.title = headingTitle(line);
      continue;
    }
    current.lines.push(line);
  }
  push();
  if (!sawHeading) {
    const chunks = chunkByLength(text);
    if (chunks.length) return chunks;
  }
  return chapters;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeFootnoteAnchor(attrs, body) {
  const attr = (name) => {
    const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
    return match ? match[1] : "";
  };
  const id = attr("id");
  const href = attr("href");
  const cls = attr("class");
  const type = attr("epub:type");
  if (!/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(id)) return "";
  if (!/^qbr-(?:noteref|backlink)$/.test(cls)) return "";
  if (!/^(?:#[A-Za-z0-9_.:-]+|chapter-\d{3}\.xhtml#[A-Za-z0-9_.:-]+)$/.test(href)) return "";
  if (type && !/^(?:noteref|backlink|footnote)$/.test(type)) return "";
  const value = String(body || "");
  if (!/^(?:[^<>]|<sup>[^<>]*<\/sup>)*$/.test(value)) return "";
  return `<a id="${id}" class="${cls}"${type ? ` epub:type="${type}"` : ""} href="${href}">${value}</a>`;
}

// 纯文本章节也要能承载精修生成的脚注锚点；只放行本应用自己生成的
// qbr-noteref / qbr-backlink，其他 HTML 照旧转义。
function escapeHtmlWithFootnotes(value) {
  const kept = [];
  const masked = String(value ?? "").replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (whole, attrs, body) => {
    const safe = safeFootnoteAnchor(attrs, body);
    if (!safe) return whole;
    kept.push(safe);
    return `\uE003${kept.length - 1}\uE003`;
  });
  return escapeHtml(masked).replace(/\uE003(\d+)\uE003/g, (_whole, index) => kept[Number(index)] || "");
}

function plausibleMarkdownHref(href) {
  const value = String(href || "").trim();
  if (!value) return false;
  if (/^(?:https?|mailto|tel|ftp):/i.test(value)) return true;
  if (value.startsWith("#") || value.startsWith("/") || /^\.\.?\//.test(value)) return true;
  if (/[\[\]{}\\$]/.test(value)) return false;
  if (value.includes("/")) return true;
  return /\.(?:x?html?|md|txt|pdf|epub|css|js|json|png|jpe?g|gif|svg|webp|zip)(?:[?#].*)?$/i.test(value);
}

function looksLikeInlineDollarMath(latex) {
  const value = String(latex || "").trim();
  if (!value || value.includes("$")) return false;
  // OCR often recovers multi-part inline equations that are several hundred
  // characters long; keep rendering them as long as they carry LaTeX commands.
  if (/\\[A-Za-z]{2,}/.test(value)) return value.length <= 1200;
  if (value.length > 160) return false;
  if (value.includes("=")) return true;
  if (/[，。；：！？]/.test(value)) return false;
  const words = value.match(/[A-Za-z]{2,}/g) || [];
  if (words.length >= 4) return false;
  if (value.length > 32 && /\s/.test(value)) return false;
  return /[0-9A-Za-z\u3400-\u9fff]/.test(value) && value.length <= 80;
}

function inlineMarkdown(text) {
  // 上游(MinerU / pdf_tool)会写 <sup>ℓ</sup> / <sub>2</sub> 这类上下标:书稿内容可信,
  // 放行这两个标签,其余 HTML 照旧转义 —— 否则成品里会显示成字面的 &lt;sup&gt;
  // (实测 Notes_Boltzmann 这本书有 36+18 处)。用私用区槽位先藏起来再还原。
  const keptTags = [];
  const maskTag = (tag) => {
    keptTags.push(tag);
    return `\uE001${keptTags.length - 1}\uE001`;
  };
  // CommonMark 反斜杠转义(用于原生提取保护以 `#`/`>`/列表符号开头的正文)。
  // 先藏成槽位,避免转义出来的 `*`/`_` 又被强调规则吃掉。
  const escapedChars = [];
  let masked = String(text ?? "").replace(/\\([\\`*_{}#+\-.!>、])/g, (_whole, ch) => {
    escapedChars.push(ch);
    return `\uE002${escapedChars.length - 1}\uE002`;
  });
  masked = masked.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (whole, attrs, body) => {
    const safe = safeFootnoteAnchor(attrs, body);
    return safe ? maskTag(safe) : whole;
  });
  masked = masked.replace(/<\/?(?:sup|sub)>/gi, (tag) => maskTag(tag.toLowerCase()));
  let html = escapeHtml(masked);
  // 图注/链接文字里常带方括号(「!(b) [五]」「[引自 A. B. …]」),允许一层嵌套的 [ ]。
  // 生成的 img/a 标签先放进占位符，避免 URL 里的下划线被后面的强调规则
  // 当成斜体（page_0_image_0.jpg 会变成 page<em>0</em>image_0.jpg）。
  html = html.replace(/!\[((?:[^[\]]|\[[^[\]]*\])*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, alt, src) => (
    plausibleMarkdownHref(src) ? maskTag(`<img src="${src}" alt="${alt}"/>`) : whole
  ));
  html = html.replace(/\[((?:[^[\]]|\[[^[\]]*\])*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, label, href) => (
    plausibleMarkdownHref(href) ? maskTag(`<a href="${href}">${label}</a>`) : whole
  ));
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  html = html.replace(/(^|[^_])_([^_\n]+)_/g, "$1<em>$2</em>");
  html = html.replace(/\uE001(\d+)\uE001/g, (_whole, index) => keptTags[Number(index)] || "");
  return html.replace(/\uE002(\d+)\uE002/g, (_whole, index) =>
    escapeHtml(escapedChars[Number(index)] || ""),
  );
}

// 数学片段:$…$ / $$…$$ / \(…\) / \[…\](渲染交给 renderMath;没有回调时保留原样)。
const MATH_SEGMENT_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;

export function isMathSegment(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  // 用「整段锚定」的新正则判断,避免污染共享正则的 lastIndex(inlineWithMath 还要用它扫描)。
  return new RegExp(`^(?:${MATH_SEGMENT_RE.source})$`).test(raw);
}

// 公式占位符用私用区字符:它不会出现在正文里,也不会被 Markdown 语法吃掉。
const MATH_SLOT = "\uE000";

function inlineWithMath(text, renderMath) {
  const raw = String(text ?? "");
  if (!renderMath || !raw.includes("$") && !raw.includes("\\(") && !raw.includes("\\[")) {
    return inlineMarkdown(raw);
  }
  // 图片 / 链接 / 强调都可能横跨公式,比如「![图 2.5 $\psi$ 对 $t$ 的变化](a.jpg)」。
  // 先把公式换成占位符、整行照常解析 Markdown,最后再把公式换回来;否则这类图片
  // 会被切成 `![图 2.5 ` + 公式 + ` 的变化](a.jpg)` 三段,图片引用直接消失。
  const rendered = [];
  const latexOnly = [];
  const masked = raw.replace(MATH_SEGMENT_RE, (whole, displayDollar, displayBracket, inlineDollar, inlineParen) => {
    const latex = normalizeOverEscapedLatex(String(displayDollar ?? displayBracket ?? inlineDollar ?? inlineParen ?? "").trim());
    if (inlineDollar !== undefined && !looksLikeInlineDollarMath(latex)) return whole;
    const display = displayDollar !== undefined || displayBracket !== undefined;
    rendered.push((latex && renderMath(latex, display)) || escapeHtml(whole));
    latexOnly.push(escapeHtml(whole));
    return `${MATH_SLOT}${rendered.length - 1}${MATH_SLOT}`;
  });
  const html = inlineMarkdown(masked);
  // 属性值(alt / title)里放纯 LaTeX:MathML 塞进属性会把标签写坏。
  return html.replace(/alt="([^"]*)"|title="([^"]*)"|\uE000(\d+)\uE000/g, (whole, alt, title, index) => {
    if (index !== undefined) return rendered[Number(index)] || "";
    const value = alt ?? title ?? "";
    const name = alt !== undefined ? "alt" : "title";
    return `${name}="${value.replace(/\uE000(\d+)\uE000/g, (_slot, slot) => latexOnly[Number(slot)] || "")}"`;
  });
}

// 代码围栏里的 Algorithm 伪代码常带 $...$ 公式。只对算法/LaTeX 围栏或确有
// LaTeX 命令的未标注围栏渲染数学,避免把 shell 的 $HOME、$USER 当公式。
function fenceAllowsMath(info, body) {
  const tag = String(info || "").trim().split(/\s+/)[0].toLowerCase();
  if (/^(algorithm|algo|pseudocode|pseudo|latex|tex|math)$/.test(tag)) return true;
  if (tag && !/^(text|txt|plain|plaintext|markdown|md)$/.test(tag)) return false;
  return /\\[A-Za-z]{2,}|[_^]\{/.test(String(body || ""));
}

function fencedCodeWithMath(text, renderMath, info = "") {
  const raw = String(text ?? "");
  if (!renderMath || !fenceAllowsMath(info, raw)) return escapeHtml(raw);
  const re = new RegExp(MATH_SEGMENT_RE.source, "g");
  let out = "";
  let last = 0;
  for (const match of raw.matchAll(re)) {
    out += escapeHtml(raw.slice(last, match.index));
    const latex = normalizeOverEscapedLatex(String(match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").trim());
    const rendered = latex ? renderMath(latex, false) : "";
    out += rendered || escapeHtml(match[0]);
    last = match.index + match[0].length;
  }
  out += escapeHtml(raw.slice(last));
  return out;
}

// 收集要送去渲染的公式:直接拿 markdownToHtml 跑一遍、把它请求的公式记下来,
// 这样「送去渲染的字符串」与「成书时查表的字符串」必然是同一批。
// 为什么必须这么做:中间稿里 `$$` 块有单行也有成对行两种写法,纯正则扫描会跨块
// 错配(把两个公式拼成一条怪物串),于是公式表里存的键和成书时查的键对不上,
// 上千条公式查不中、回退成原始 LaTeX(实测《光学》)。
export function collectMathFromMarkdown(markdown) {
  const seen = [];
  const collect = (latex) => {
    const value = String(latex ?? "").trim();
    if (value && !seen.includes(value)) seen.push(value);
    return "";
  };
  markdownToHtml(markdown, { renderMath: collect });
  return seen;
}

// 成品里还有多少公式没渲染成 MathML(用来判断「有没有漏」)。
// 代码块里的 $$ 是刻意保留的原文,不算漏;$$ / \tag{ / \( / \[ 都是漏渲染的信号。
export function countRawFormulas(html) {
  const prose = String(html || "")
    .replace(/<pre[\s\S]*?<\/pre>/gi, "")
    .replace(/<code[\s\S]*?<\/code>/gi, "");
  // Count paired delimiters only: lone `\(`, `\[` or `$$` in OCR/plain text
  // (for example corrupted diagram labels) is literal text, not LaTeX. A pair
  // of `$$` still counts 2 so the existing report semantics stay stable.
  const displayDollar = (prose.match(/\$\$[^<]*?\$\$/g) || []).length * 2;
  const tag = (prose.match(/\\tag\{/g) || []).length;
  const inlineParen = (prose.match(/\\\([\s\S]*?\\\)/g) || []).length;
  const displayBracket = (prose.match(/\\\[[\s\S]*?\\\]/g) || []).length;
  return displayDollar + tag + inlineParen + displayBracket;
}

// 纯文本段落 → HTML(空行分段;默认把段落内单换行并成一行,诗歌模式保留换行)。
export function textToHtml(text, { preserveLineBreaks = false } = {}) {
  const blocks = repairOcrMathSymbols(stripBom(text)).replace(/\r\n?/g, "\n").split(/\n{2,}/);
  return blocks
    .map((block) => {
      const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
      const joined = lines.join("");
      const cls = looksLikeTocLine(joined) ? ' class="qbr-toc-entry"' : "";
      return preserveLineBreaks
        ? lines.length ? `<p${cls}>${lines.map(escapeHtmlWithFootnotes).join("<br/>")}</p>` : ""
        : lines.length ? `<p${cls}>${escapeHtmlWithFootnotes(joined)}</p>` : "";
    })
    .filter(Boolean)
    .join("\n");
}

// 最小 Markdown → HTML:标题/段落/列表/引用/代码块/图片/链接/强调/管道表格。
// options.renderMath(latex, display) 返回公式 HTML;缺省时公式按原文保留。
// options.preserveLineBreaks 保留段落内单换行(诗歌逐行对齐)。
export function markdownToHtml(markdown, options = {}) {
  const renderMath = typeof options.renderMath === "function" ? options.renderMath : null;
  const preserveLineBreaks = options.preserveLineBreaks === true;
  const lines = repairOcrMathSymbols(
    normalizeBareDisplayMath(normalizeDollarMathDelimiters(stripBom(markdown))),
  ).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let paragraph = [];
  let fence = null;
  let table = null; // { head: string[] | null, rows: string[][] }
  let displayQuote = null; // $$ 单独成行时的收集缓冲
  // 打开的列表栈(可有嵌套)。每层:
  //   kind   "ul" | "ol"
  //   li     `<li>` 是否已经写出(项正文落地后为 true)
  //   text   项的正文(项开头攒着;li 为 true 时是嵌套列表之后的续行)
  //   loose  这一层出现过空行(下一行还是列表标记就继续同一列表)
  const lists = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    // 段落不属于列表:先把整串列表收掉,否则 `<p>` 会落在 `<ol>`/`<ul>` 里 —— 不是合法 HTML。
    closeList();
    const lines = paragraph.slice();
    const joined = lines.join(" ");
    paragraph = [];
    // 整段就是一条行间公式时不包 <p>,直接输出块级公式。
    if (renderMath && isMathSegment(joined)) {
      const latex = normalizeOverEscapedLatex(joined.replace(/^\s*\$\$|\$\$\s*$|^\s*\\\[|\\\]\s*$/g, "").trim());
      const rendered = latex ? renderMath(latex, true) : "";
      if (rendered) {
        out.push(rendered);
        return;
      }
    }
    const content = preserveLineBreaks
      ? lines.map((line) => inlineWithMath(line, renderMath)).join("<br/>")
      : inlineWithMath(joined, renderMath);
    const tocClass = looksLikeTocLine(joined) ? ' class="qbr-toc-entry"' : "";
    out.push(`<p${tocClass}>${content}</p>`);
  };
  const topList = () => lists[lists.length - 1] || null;
  // 一层的项正文落地:`<li>` 开标签先不闭(后面可能跟嵌套列表)。
  const flushItemText = (level) => {
    if (!level.text.length) return;
    const text = inlineWithMath(level.text.join(" ").trim(), renderMath);
    level.text = [];
    if (!text) return;
    if (level.li) out.push(`<p>${text}</p>`); // 嵌套列表之后的续行:另起一段(仍在 <li> 里)
    else {
      out.push(`<li>${text}`);
      level.li = true;
    }
  };
  const closeItem = (level) => {
    flushItemText(level);
    if (level.li) {
      // 没嵌套列表就直接补在项文本后面(输出紧凑),有嵌套才单独一行。
      if (level.nested) out.push("</li>");
      else out[out.length - 1] += "</li>";
      level.li = false;
    }
    level.nested = false;
    level.loose = false;
  };
  const startItem = (level, text) => {
    closeItem(level);
    level.text = [text];
    level.li = false;
    level.nested = false;
    level.loose = false;
  };
  const closeList = () => {
    while (lists.length) {
      const level = lists.pop();
      closeItem(level);
      out.push(`</${level.kind}>`);
    }
  };
  // 收掉 level 之上(不含)的嵌套层:回到外层列表继续编号用得上。
  const closeAbove = (level) => {
    while (lists.length && topList() !== level) {
      const nested = lists.pop();
      closeItem(nested);
      out.push(`</${nested.kind}>`);
    }
  };
  const startList = (kind, text, start = 1) => {
    const startAttr = kind === "ol" && Number(start) > 1 ? ` start="${Number(start)}"` : "";
    out.push(`<${kind}${startAttr}>`);
    lists.push({ kind, li: false, text: [text], nested: false, loose: false });
  };
  const closeTable = () => {
    if (!table) return;
    const head = table.head || table.rows.shift() || [];
    const body = table.rows;
    const cell = (tag, value) => `<${tag}>${inlineWithMath(value, renderMath)}</${tag}>`;
    const headHtml = head.length ? `<thead><tr>${head.map((value) => cell("th", value)).join("")}</tr></thead>` : "";
    const bodyHtml = body
      .map((row) => `<tr>${head.map((_value, index) => cell("td", row[index] ?? "")).join("")}</tr>`)
      .join("");
    out.push(`<table>${headHtml}<tbody>${bodyHtml}</tbody></table>`);
    table = null;
  };
  const tableCells = (line) => {
    const match = line.trim().match(/^\|(.+)\|$/);
    if (!match) return null;
    return match[1].split("|").map((value) => value.trim());
  };
  // $$ 单独成行的行间公式(中间可能夹着空行):渲染失败时把原文包回去,别丢内容。
  const pushDisplayMath = (latex) => {
    const value = normalizeOverEscapedLatex(String(latex || "").trim());
    if (!value) return;
    const rendered = renderMath ? renderMath(value, true) : "";
    out.push(rendered || `<p>${escapeHtml(`$$${value}$$`)}</p>`);
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    // pdf_tool 按页插入的锚点注释(<!--page:16--> / <!--page:16 printed:7-->):定位用,不进正文。
    if (/^<!--\s*page:\s*\d+(\s+printed:\s*\d+)?\s*-->$/.test(line.trim())) continue;
    if (displayQuote) {
      // $$ 单独成行时,行间的空行不该结束公式块(MinerU 会写成 $$ / 空行 / 公式 / 空行 / $$)。
      if (/^\s*\$\$\s*$/.test(line)) {
        pushDisplayMath(displayQuote.join(" "));
        displayQuote = null;
      } else if (line.trim()) {
        displayQuote.push(line.trim());
      }
      continue;
    }
    if (fence) {
      if (/^```/.test(line.trim())) {
        out.push(`<pre><code>${fencedCodeWithMath(fence.lines.join("\n"), renderMath, fence.info)}</code></pre>`);
        fence = null;
      } else {
        fence.lines.push(raw);
      }
      continue;
    }
    const cells = tableCells(line);
    if (!cells && table) closeTable();
    if (cells) {
      flushParagraph();
      closeList();
      if (!table) table = { head: null, rows: [] };
      if (cells.every((value) => /^:?-{2,}:?$/.test(value))) table.head = table.rows.pop() || [];
      else table.rows.push(cells);
      continue;
    }
    const fenceStart = line.trim().match(/^```(.*)$/);
    if (fenceStart) {
      flushParagraph();
      closeList();
      fence = { lines: [], info: String(fenceStart[1] || "").trim().split(/\s+/)[0] || "" };
      continue;
    }
    if (/^\s*\$\$\s*$/.test(line)) {
      // $$ 单独一行:开始收行间公式,直到下一个 $$ 行(空行不算结束)。
      flushParagraph();
      closeList();
      closeTable();
      displayQuote = [];
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      // 空行不一定结束列表:`1. 标题` / 空行 / `2. 标题` 是同一个列表的两项。
      const level = topList();
      if (level) level.loose = true;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = Math.min(6, heading[1].length);
      out.push(`<h${level}>${inlineWithMath(heading[2].trim(), renderMath)}</h${level}>`);
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      flushParagraph();
      closeList();
      out.push("<hr/>");
      continue;
    }
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) {
      flushParagraph();
      closeList();
      out.push(`<blockquote><p>${inlineWithMath(quote[1], renderMath)}</p></blockquote>`);
      continue;
    }
    const ordered = line.match(/^\s*(\d+)[.、]\s+(.*)$/);
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ordered || bullet) {
      flushParagraph();
      const kind = ordered ? "ol" : "ul";
      const text = ordered ? ordered[2].trim() : bullet[1].trim();
      const startNumber = ordered ? Number(ordered[1]) : 1;
      const level = topList();
      // ① 最内层就是同类列表:下一项(编号连续)。
      if (level && level.kind === kind) {
        startItem(level, text);
        continue;
      }
      // ② 外层已有同类列表:收掉嵌套层,回到那一层继续编号 ——
      //    「1. 标题 / - 细则 / 2. 标题」里的 2. 属于第 1 层,不是新列表。
      const outer = lists.findLastIndex((entry) => entry.kind === kind);
      if (outer >= 0) {
        closeAbove(lists[outer]);
        startItem(topList(), text);
        continue;
      }
      // ③ 项正文紧跟另一种标记:这是该项里的嵌套列表(`1.` 后面跟 `- ` 很常见)。
      if (level && !level.li && level.text.length && !level.loose) {
        flushItemText(level);
        level.nested = true;
        startList(kind, text, startNumber);
        continue;
      }
      // ④ 其余情况:同级换一种列表(空行之后的 `- ` 段落等)。
      if (level) {
        const closed = lists.pop();
        closeItem(closed);
        out.push(`</${closed.kind}>`);
      }
      startList(kind, text, startNumber);
      continue;
    }
    // 不带缩进的后续行是同一列表项的正文(CommonMark 的 lazy continuation);
    // 空行之后的顶格正文才结束列表,那种才算列表外的一段。
    const open = topList();
    if (open) {
      if (!open.loose || /^\s/.test(raw)) {
        open.text.push(line.trim());
        continue;
      }
      closeList();
    }
    paragraph.push(line.trim());
  }
  if (fence) out.push(`<pre><code>${fencedCodeWithMath(fence.lines.join("\n"), renderMath, fence.info)}</code></pre>`);
  if (displayQuote) pushDisplayMath(displayQuote.join(" "));
  flushParagraph();
  closeList();
  closeTable();
  return out.join("\n");
}

// 文本 → 章节(标题 + HTML 正文);markdown 输入按 markdown 渲染,否则纯文本段落。
export function textToChapters(text, { markdown = false, title = "" } = {}) {
  const chapters = splitTextChapters(text);
  return chapters.map((chapter, index) => ({
    title: chapter.title || title || `第 ${index + 1} 章`,
    text: chapter.body,
    html: markdown ? markdownToHtml(chapter.body) : textToHtml(chapter.body),
  }));
}
