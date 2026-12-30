// Pure-Node extraction for EbookCraft book sources that are not plain text:
// EPUB (spine XHTML -> Markdown + images), DOCX (WordprocessingML -> Markdown
// + images) and single-image picture books. PDF extraction stays in
// native-extract.mjs; other Office formats go through UV Reader's DocVortex.
import fs from "node:fs";
import path from "node:path";

export const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
]);

const NAMED_ENTITIES = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
  deg: "°",
  plusmn: "±",
  para: "¶",
  sect: "§",
});

export function decodeEntities(value) {
  return String(value ?? "").replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g,
    (whole, entity) => {
      if (entity[0] === "#") {
        const hex = entity[1]?.toLowerCase() === "x";
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, entity)
        ? NAMED_ENTITIES[entity]
        : whole;
    },
  );
}

function parseAttributes(raw) {
  const attrs = {};
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(String(raw || "")))) {
    attrs[match[1].toLowerCase()] = decodeEntities(
      match[2] ?? match[3] ?? match[4] ?? "",
    );
  }
  return attrs;
}

const HTML_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const HTML_SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "svg",
  "math",
]);

const HTML_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "body",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "html",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

function parseHtmlFragment(html) {
  const root = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  const source = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "");
  const re = /<(\/?)([a-zA-Z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/g;
  let match;
  while ((match = re.exec(source))) {
    if (match[4] !== undefined) {
      if (match[4]) {
        stack[stack.length - 1].children.push({
          tag: "#text",
          text: decodeEntities(match[4]),
        });
      }
      continue;
    }
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    const attrSource = match[3] || "";
    if (closing) {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index].tag === tag) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const voidTag = HTML_VOID_TAGS.has(tag) || /\/\s*$/.test(attrSource);
    const node = {
      tag,
      attrs: parseAttributes(attrSource.replace(/\/\s*$/, "")),
      children: [],
    };
    stack[stack.length - 1].children.push(node);
    if (!voidTag) stack.push(node);
  }
  return root;
}

function nodeText(node) {
  if (!node) return "";
  if (node.tag === "#text") return node.text;
  if (HTML_SKIP_TAGS.has(node.tag)) return "";
  if (node.tag === "br") return "\n";
  return (node.children || []).map(nodeText).join("");
}

function normalizeInline(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function wrapMarkdownInline(markdown, marker) {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(markdown || "");
  if (!match || !match[2]) return markdown || "";
  return `${match[1]}${marker}${match[2]}${marker}${match[3]}`;
}

function renderInlineChildren(children, ctx) {
  return (children || []).map((child) => renderInline(child, ctx)).join("");
}

function renderInline(node, ctx) {
  if (!node) return "";
  if (node.tag === "#text") return node.text.replace(/\s+/g, " ");
  if (HTML_SKIP_TAGS.has(node.tag)) return "";
  switch (node.tag) {
    case "br":
      return "\n";
    case "img": {
      const src = String(node.attrs?.src || "").trim();
      const alt = String(node.attrs?.alt || "").replace(/[\r\n[\]]+/g, " ").trim();
      const markdown = ctx.resolveImage ? ctx.resolveImage(src, alt) : "";
      return markdown || "";
    }
    case "strong":
    case "b": {
      const inner = renderInlineChildren(node.children, ctx);
      return wrapMarkdownInline(inner, "**");
    }
    case "em":
    case "i": {
      const inner = renderInlineChildren(node.children, ctx);
      return wrapMarkdownInline(inner, "*");
    }
    case "del":
    case "s":
    case "strike": {
      const inner = renderInlineChildren(node.children, ctx);
      return wrapMarkdownInline(inner, "~~");
    }
    case "code": {
      const text = nodeText(node).replace(/\s+/g, " ").trim();
      return text ? `\`${text.replace(/`/g, "'")}\`` : "";
    }
    case "a": {
      const inner = renderInlineChildren(node.children, ctx).trim();
      const href = String(node.attrs?.href || "").trim();
      if (!inner) return "";
      if (/^(?:https?:|mailto:)/i.test(href)) {
        return `[${inner}](${href.replace(/\s/g, "%20")})`;
      }
      return inner;
    }
    case "sup":
    case "sub": {
      const inner = renderInlineChildren(node.children, ctx).trim();
      return inner ? `<${node.tag}>${inner}</${node.tag}>` : "";
    }
    default:
      return renderInlineChildren(node.children, ctx);
  }
}

function renderList(node, ctx, depth) {
  const ordered = node.tag === "ol";
  const items = [];
  let index = 0;
  for (const child of node.children || []) {
    if (child.tag !== "li") continue;
    index += 1;
    const marker = ordered ? `${index}. ` : "- ";
    const parts = [];
    const nested = [];
    let inline = "";
    const flush = () => {
      const text = normalizeInline(inline);
      if (text) parts.push(text);
      inline = "";
    };
    for (const part of child.children || []) {
      if (part.tag === "#text") {
        inline += part.text.replace(/\s+/g, " ");
        continue;
      }
      if (part.tag === "ul" || part.tag === "ol") {
        flush();
        const sub = renderList(part, ctx, depth + 1);
        if (sub) nested.push(sub);
        continue;
      }
      if (HTML_SKIP_TAGS.has(part.tag)) continue;
      if (HTML_BLOCK_TAGS.has(part.tag) && part.tag !== "img") {
        flush();
        const block = renderBlock(part, ctx);
        if (block) parts.push(block);
        continue;
      }
      inline += renderInline(part, ctx);
    }
    flush();
    const text = parts.filter(Boolean).join("\n").trim();
    const indent = "  ".repeat(depth);
    const lines = text ? text.split("\n") : [""];
    const rendered = [
      `${indent}${marker}${lines[0]}`,
      ...lines.slice(1).map((line) => `${indent}  ${line}`),
    ].join("\n");
    items.push(rendered);
    for (const sub of nested) items.push(sub);
  }
  return items.join("\n");
}

function renderTable(node, ctx) {
  const rows = [];
  const collect = (parent) => {
    for (const child of parent.children || []) {
      if (child.tag === "tr") {
        const cells = (child.children || [])
          .filter((cell) => cell.tag === "td" || cell.tag === "th")
          .map((cell) =>
            normalizeInline(renderInlineChildren(cell.children, ctx))
              .replace(/\|/g, "\\|")
              .replace(/\n/g, " "),
          );
        rows.push(cells);
      } else if (child.tag === "thead" || child.tag === "tbody" || child.tag === "tfoot") {
        collect(child);
      }
    }
  };
  collect(node);
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  if (width === 0) return "";
  const normalized = rows.map((row) => [
    ...row,
    ...Array(width - row.length).fill(""),
  ]);
  const lines = [
    `| ${normalized[0].join(" | ")} |`,
    `| ${Array(width).fill("---").join(" | ")} |`,
    ...normalized
      .slice(1)
      .map((row) => `| ${row.join(" | ")} |`),
  ];
  return lines.join("\n");
}

function renderBlock(node, ctx) {
  const tag = node.tag;
  if (tag === "p") {
    return normalizeInline(renderInlineChildren(node.children, ctx));
  }
  if (/^h[1-6]$/.test(tag)) {
    const inner = normalizeInline(renderInlineChildren(node.children, ctx));
    if (!inner) return "";
    return `${"#".repeat(Number(tag[1]))} ${inner}`;
  }
  if (tag === "ul" || tag === "ol") {
    return renderList(node, ctx, 0);
  }
  if (tag === "li") {
    return normalizeInline(renderInlineChildren(node.children, ctx));
  }
  if (tag === "blockquote") {
    const inner = renderNodes(node.children, ctx).join("\n\n");
    if (!inner) return "";
    return inner
      .split("\n")
      .map((line) => (line ? `> ${line}` : ">"))
      .join("\n");
  }
  if (tag === "pre") {
    const code = nodeText(node).replace(/^\n+|\n+$/g, "");
    if (!code) return "";
    const fence = code.includes("```") ? "````" : "```";
    return `${fence}\n${code}\n${fence}`;
  }
  if (tag === "table") {
    return renderTable(node, ctx);
  }
  if (tag === "hr") {
    return "---";
  }
  if (tag === "figcaption") {
    const inner = normalizeInline(renderInlineChildren(node.children, ctx));
    return inner ? `*${inner}*` : "";
  }
  if (tag === "img") {
    return renderInline(node, ctx);
  }
  return renderNodes(node.children, ctx).join("\n\n");
}

function renderNodes(nodes, ctx) {
  const blocks = [];
  let inline = "";
  const flush = () => {
    const text = normalizeInline(inline);
    inline = "";
    if (text) blocks.push(text);
  };
  for (const node of nodes || []) {
    if (node.tag === "#text") {
      inline += node.text.replace(/\s+/g, " ");
      continue;
    }
    if (HTML_SKIP_TAGS.has(node.tag)) continue;
    if (HTML_BLOCK_TAGS.has(node.tag)) {
      flush();
      const block = renderBlock(node, ctx);
      if (block) blocks.push(block);
    } else {
      inline += renderInline(node, ctx);
    }
  }
  flush();
  return blocks;
}

// Convert an HTML/XHTML fragment to Markdown. `resolveImage(src, alt)` returns
// the Markdown image (or "") and is called synchronously; callers pre-extract
// archive images to relative output paths before converting.
export function htmlToMarkdown(html, { resolveImage = null } = {}) {
  let source = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(source);
  if (body) source = body[1];
  const root = parseHtmlFragment(source);
  const blocks = renderNodes(root.children, {
    resolveImage: resolveImage || (() => ""),
  });
  return blocks
    .map((block) => String(block || "").trim())
    .filter(Boolean)
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeZipPath(value) {
  const parts = [];
  for (const part of String(value || "").replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function resolveZipPath(baseFile, href) {
  const raw = String(href || "").trim().split("#")[0].split("?")[0];
  if (!raw) return "";
  const clean = safeDecodeUri(raw);
  if (clean.startsWith("/")) return normalizeZipPath(clean);
  const baseDir = baseFile ? path.posix.dirname(baseFile) : "";
  return normalizeZipPath(baseDir && baseDir !== "." ? `${baseDir}/${clean}` : clean);
}

function findZipEntry(zip, target) {
  return (
    zip.file(target) ||
    zip.file(safeDecodeUri(target)) ||
    zip.file(normalizeZipPath(safeDecodeUri(target))) ||
    null
  );
}

function zipImageExtension(target) {
  const ext = path.posix.extname(target).slice(1).toLowerCase();
  return SUPPORTED_IMAGE_EXTENSIONS.has(ext) ? ext : "";
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

async function findEpubPackage(zip) {
  const container = zip.file("META-INF/container.xml");
  if (container) {
    const xml = await container.async("string");
    const fullPath = /full-path="([^"]+)"/i.exec(xml)?.[1];
    if (fullPath && zip.file(safeDecodeUri(fullPath))) return fullPath;
  }
  const candidate = Object.keys(zip.files).find((name) => /\.opf$/i.test(name));
  if (candidate) return candidate;
  throw new Error("EPUB 缺少 OPF 文件");
}

function parseOpfMetadata(opf) {
  const pick = (tag) => {
    const match = new RegExp(
      `<(?:\\w+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:\\w+:)?${tag}>`,
      "i",
    ).exec(opf);
    return match ? decodeEntities(match[1].replace(/<[^>]+>/g, "")).trim() : "";
  };
  return {
    title: pick("title"),
    author: pick("creator"),
    language: pick("language"),
    identifier: pick("identifier"),
  };
}

function parseOpfManifest(opf) {
  const items = new Map();
  for (const match of opf.matchAll(/<item\b([^>]*)\/?>/gi)) {
    const attrs = parseAttributes(match[1]);
    if (!attrs.id || !attrs.href) continue;
    items.set(attrs.id, {
      id: attrs.id,
      href: attrs.href,
      mediaType: String(attrs["media-type"] || "").toLowerCase(),
      properties: String(attrs.properties || "").toLowerCase(),
    });
  }
  return items;
}

function parseOpfSpine(opf) {
  const refs = [];
  for (const match of opf.matchAll(/<itemref\b([^>]*)\/?>/gi)) {
    const attrs = parseAttributes(match[1]);
    if (!attrs.idref) continue;
    if (String(attrs.linear || "").toLowerCase() === "no") continue;
    refs.push(attrs.idref);
  }
  return refs;
}

async function readEpubNavigation(zip, opfPath, manifest) {
  const labels = new Map();
  const navItem = [...manifest.values()].find(
    (item) => item.properties.split(/\s+/).includes("nav"),
  );
  if (navItem) {
    const navPath = resolveZipPath(opfPath, navItem.href);
    const navFile = findZipEntry(zip, navPath);
    if (navFile) {
      const navHtml = await navFile.async("string");
      const navBody = /<nav\b[^>]*>([\s\S]*?)<\/nav>/i.exec(navHtml)?.[1] || navHtml;
      for (const match of navBody.matchAll(
        /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
      )) {
        const attrs = parseAttributes(match[1]);
        const href = String(attrs.href || "").trim();
        const label = decodeEntities(match[2].replace(/<[^>]+>/g, ""))
          .replace(/\s+/g, " ")
          .trim();
        if (!href || !label) continue;
        const target = resolveZipPath(navPath, href);
        if (target && !labels.has(target)) labels.set(target, label);
      }
      return labels;
    }
  }
  const ncxItem = [...manifest.values()].find(
    (item) => item.mediaType === "application/x-dtbncx+xml",
  );
  if (ncxItem) {
    const ncxPath = resolveZipPath(opfPath, ncxItem.href);
    const ncxFile = findZipEntry(zip, ncxPath);
    if (ncxFile) {
      const xml = await ncxFile.async("string");
      for (const match of xml.matchAll(
        /<navPoint\b[^>]*>[\s\S]*?<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*)\/?>/gi,
      )) {
        const attrs = parseAttributes(match[2]);
        const label = decodeEntities(match[1]).replace(/\s+/g, " ").trim();
        const href = String(attrs.src || "").trim();
        if (!href || !label) continue;
        const target = resolveZipPath(ncxPath, href);
        if (target && !labels.has(target)) labels.set(target, label);
      }
    }
  }
  return labels;
}

async function extractNativeEpubImpl({ source, JSZip, signal, log = () => {} }) {
  const zip = await JSZip.loadAsync(fs.readFileSync(source));
  const opfPath = await findEpubPackage(zip);
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error("EPUB 缺少 OPF 文件");
  const opf = await opfFile.async("string");
  const metadata = parseOpfMetadata(opf);
  const manifest = parseOpfManifest(opf);
  const spine = parseOpfSpine(opf);
  const navLabels = await readEpubNavigation(zip, opfPath, manifest);
  const state = {
    images: [],
    imageByPath: new Map(),
    imageCounter: 0,
    warnings: [],
  };
  const docs = [];
  let chapterNumber = 0;
  for (const idref of spine) {
    if (signal?.aborted) throw new Error("已取消");
    const item = manifest.get(idref);
    if (!item) continue;
    if (!/xhtml|html/i.test(item.mediaType) && !/\.x?html?$/i.test(item.href)) continue;
    const chapterPath = resolveZipPath(opfPath, item.href);
    if (item.properties.split(/\s+/).includes("nav") || /nav\.x?html?$/i.test(chapterPath)) {
      continue;
    }
    const entry = findZipEntry(zip, chapterPath);
    if (!entry) {
      state.warnings.push(`EPUB 章节缺失：${item.href}`);
      continue;
    }
    let html = await entry.async("string");
    html = html.replace(/<script\b[\s\S]*?<\/script>/gi, "");
    const baseName = path.posix.basename(chapterPath).toLowerCase();
    const coverLike =
      /^(?:cover|titlepage|title-page|coverpage)\b/i.test(baseName) ||
      /cover|titlepage/i.test(item.id);
    // A cover page usually only wraps the cover image; skip it before
    // extracting that image so it is not left behind as an unused asset.
    if (coverLike && !htmlToMarkdown(html).trim()) continue;
    const imageBySrc = new Map();
    for (const match of html.matchAll(
      /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi,
    )) {
      const rawSrc = decodeEntities(match[1] ?? match[2] ?? match[3] ?? "");
      if (!rawSrc || imageBySrc.has(rawSrc)) continue;
      if (/^(?:data:|https?:|blob:)/i.test(rawSrc)) {
        imageBySrc.set(rawSrc, "");
        continue;
      }
      const target = resolveZipPath(chapterPath, rawSrc);
      const ext = zipImageExtension(target);
      if (!ext) {
        imageBySrc.set(rawSrc, "");
        continue;
      }
      const imageEntry = findZipEntry(zip, target);
      if (!imageEntry) {
        imageBySrc.set(rawSrc, "");
        continue;
      }
      let relative = state.imageByPath.get(target);
      if (!relative) {
        state.imageCounter += 1;
        const safeExt = ext === "jpeg" ? "jpg" : ext;
        relative = `images/epub-${String(state.imageCounter).padStart(3, "0")}.${safeExt}`;
        const data = await imageEntry.async("nodebuffer");
        state.images.push({ relativePath: relative, data });
        state.imageByPath.set(target, relative);
      }
      imageBySrc.set(rawSrc, relative);
    }
    let markdown = htmlToMarkdown(html, {
      resolveImage: (src, alt) => {
        const relative = imageBySrc.get(src) || "";
        if (!relative) return "";
        return `![${alt || "图片"}](${relative})`;
      },
    });
    const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "";
    const titleText = decodeEntities(titleTag.replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    const navTitle = navLabels.get(chapterPath) || "";
    const plain = markdown
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/[#>*_`~\-|\s]/g, "");
    if (!plain && !markdown.trim()) continue;
    if (markdown.trim() && !/^#{1,6}\s/m.test(markdown)) {
      chapterNumber += 1;
      const fallbackTitle =
        navTitle || titleText || metadata.title || `第 ${chapterNumber} 章`;
      markdown = `# ${fallbackTitle}\n\n${markdown}`;
    } else if (markdown.trim()) {
      chapterNumber += 1;
    }
    if (markdown.trim()) docs.push(markdown);
  }
  const markdown = docs.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!markdown) throw new Error("EPUB 没有可提取的文本内容");
  return {
    markdown,
    images: state.images,
    metadata,
    warnings: state.warnings,
    stats: {
      chapters: chapterNumber,
      images: state.images.length,
      chars: markdown.length,
    },
  };
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

function docxHeadingLevelFromStyle(styleId, styles) {
  if (!styleId) return 0;
  const seen = new Set();
  let current = styleId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const style = styles.get(current);
    if (!style) break;
    if (style.level) return style.level;
    current = style.basedOn;
  }
  return 0;
}

async function parseDocxStyles(zip) {
  const file = zip.file("word/styles.xml");
  const styles = new Map();
  if (!file) return styles;
  const xml = await file.async("string");
  for (const match of xml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/gi)) {
    const attrs = parseAttributes(match[1]);
    if (String(attrs["w:type"] || "paragraph") !== "paragraph") continue;
    const id = String(attrs["w:styleid"] || "").trim();
    if (!id) continue;
    const body = match[2];
    const name =
      /<w:name\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(body)?.[1] || "";
    const basedOn =
      /<w:basedOn\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(body)?.[1] || "";
    const hay = `${id} ${name}`.toLowerCase();
    let level = 0;
    const heading = /(?:heading|标题)\s*([1-6])/.exec(hay);
    if (heading) level = Number(heading[1]);
    else if (/^(?:title|标题)$/.test(name.trim().toLowerCase()) || /^title$/i.test(id)) {
      level = 1;
    }
    styles.set(id, { name, basedOn, level });
  }
  return styles;
}

async function parseDocxNumbering(zip) {
  const file = zip.file("word/numbering.xml");
  const abstractLevels = new Map();
  const numToAbstract = new Map();
  if (file) {
    const xml = await file.async("string");
    for (const match of xml.matchAll(
      /<w:abstractNum\b([^>]*)>([\s\S]*?)<\/w:abstractNum>/gi,
    )) {
      const attrs = parseAttributes(match[1]);
      const id = String(attrs["w:abstractnumid"] || "").trim();
      if (!id) continue;
      const levels = new Map();
      for (const levelMatch of match[2].matchAll(
        /<w:lvl\b([^>]*)>([\s\S]*?)<\/w:lvl>/gi,
      )) {
        const levelAttrs = parseAttributes(levelMatch[1]);
        const ilvl = Number(levelAttrs["w:ilvl"] || 0);
        const fmt =
          /<w:numFmt\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(levelMatch[2])?.[1] ||
          "";
        levels.set(ilvl, fmt);
      }
      abstractLevels.set(id, levels);
    }
    for (const match of xml.matchAll(/<w:num\b([^>]*)>([\s\S]*?)<\/w:num>/gi)) {
      const attrs = parseAttributes(match[1]);
      const numId = String(attrs["w:numid"] || "").trim();
      const abstractId =
        /<w:abstractNumId\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(match[2])?.[1] || "";
      if (!numId) continue;
      if (abstractId) numToAbstract.set(numId, abstractId);
    }
  }
  return {
    isOrdered(numId, ilvl) {
      const abstractId = numToAbstract.get(String(numId));
      if (!abstractId) return true;
      const levels = abstractLevels.get(abstractId);
      const fmt = levels?.get(ilvl) || levels?.get(0) || "";
      return Boolean(fmt && fmt !== "bullet" && fmt !== "none");
    },
  };
}

async function parseDocxRelationships(zip) {
  const rels = new Map();
  const file = zip.file("word/_rels/document.xml.rels");
  if (!file) return rels;
  const xml = await file.async("string");
  for (const match of xml.matchAll(/<Relationship\b([^>]*)\/?>/gi)) {
    const attrs = parseAttributes(match[1]);
    const id = String(attrs.id || "").trim();
    if (!id) continue;
    const target = String(attrs.target || "").trim();
    rels.set(id, {
      target,
      mode: String(attrs.targetmode || "").toLowerCase(),
      type: String(attrs.type || ""),
    });
  }
  return rels;
}

function docxRelationshipPath(target) {
  const raw = String(target || "").replace(/\\/g, "/");
  if (!raw) return "";
  if (raw.startsWith("/")) return normalizeZipPath(raw.slice(1));
  return normalizeZipPath(`word/${raw}`);
}

function escapeDocxText(value) {
  return decodeEntities(value)
    .replace(/\u0000/g, "")
    .replace(/[\u000b\u000c]/g, " ");
}

function docxRunMarkdown(runXml, ctx, marks) {
  const drawingPattern =
    /<w:drawing\b[\s\S]*?<\/w:drawing>|<w:pict\b[\s\S]*?<\/w:pict>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:(?:br|cr)\b[^>]*\/>/gi;
  let output = "";
  for (const match of runXml.matchAll(drawingPattern)) {
    const whole = match[0];
    if (whole.startsWith("<w:t") || /^<w:t\b/i.test(whole)) {
      const text = escapeDocxText(match[1] || "");
      if (text) output += applyRunFormatting(text, marks);
      continue;
    }
    if (/^<w:tab\b/i.test(whole)) {
      output += " ";
      continue;
    }
    if (/^<w:(?:br|cr)\b/i.test(whole)) {
      output += "\n";
      continue;
    }
    // Drawing/picture: resolve embedded image relationship ids.
    const relIds = [
      ...[...whole.matchAll(/\br:embed\s*=\s*"([^"]+)"/gi)].map((m) => m[1]),
      ...[...whole.matchAll(/\br:id\s*=\s*"([^"]+)"/gi)].map((m) => m[1]),
    ];
    const altMatch = /<wp:docPr\b[^>]*\bdescr\s*=\s*"([^"]*)"/i.exec(whole) || /<wp:docPr\b[^>]*\bname\s*=\s*"([^"]*)"/i.exec(whole);
    const alt = altMatch ? decodeEntities(altMatch[1]).replace(/[\r\n[\]]+/g, " ").trim() : "";
    for (const relId of new Set(relIds)) {
      const image = ctx.imagesByRel.get(relId);
      if (image) {
        output += `![${alt || "图片"}](${image})`;
        break;
      }
    }
  }
  return output;
}

function applyRunFormatting(text, marks) {
  let output = text;
  if (marks.subscript) output = `<sub>${output}</sub>`;
  if (marks.superscript) output = `<sup>${output}</sup>`;
  if (marks.strike) output = `~~${output}~~`;
  if (marks.italic) output = `*${output}*`;
  if (marks.bold) output = `**${output}**`;
  return output;
}

function docxRunMarks(runProperties) {
  const props = runProperties || "";
  const flag = (tag) => {
    const match = new RegExp(`<w:${tag}\\b([^>]*)\\/?>`, "i").exec(props);
    if (!match) return false;
    const val = /\bw:val\s*=\s*"([^"]*)"/i.exec(match[1] || "")?.[1];
    if (val === undefined) return true;
    return !/^(?:0|false|off|none)$/i.test(val);
  };
  const vert =
    /<w:vertAlign\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(props)?.[1]?.toLowerCase() || "";
  return {
    bold: flag("b"),
    italic: flag("i"),
    strike: flag("strike") || flag("dstrike"),
    superscript: vert === "superscript",
    subscript: vert === "subscript",
  };
}

function renderDocxParagraph(xml, ctx) {
  const pPr = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/i.exec(xml)?.[1] || "";
  const styleId =
    /<w:pStyle\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(pPr)?.[1] || "";
  let headingLevel = docxHeadingLevelFromStyle(styleId, ctx.styles);
  if (!headingLevel) {
    const outline = /<w:outlineLvl\b[^>]*\bw:val\s*=\s*"(\d+)"/i.exec(pPr)?.[1];
    if (outline !== undefined) {
      const level = Number(outline) + 1;
      if (level >= 1 && level <= 6) headingLevel = level;
    }
  }
  const numPr = /<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/i.exec(pPr)?.[1] || "";
  const numId = /<w:numId\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(numPr)?.[1] || "";
  const ilvlRaw = /<w:ilvl\b[^>]*\bw:val\s*=\s*"([^"]*)"/i.exec(numPr)?.[1];
  const ilvl = ilvlRaw !== undefined ? Math.max(0, Number(ilvlRaw) || 0) : 0;
  const isList = Boolean(numId && numId !== "0");

  const tokenRe =
    /<w:hyperlink\b([^>]*)>([\s\S]*?)<\/w:hyperlink>|<w:r\b[^>]*>([\s\S]*?)<\/w:r>/gi;
  let inline = "";
  for (const match of xml.matchAll(tokenRe)) {
    if (match[0].toLowerCase().startsWith("<w:hyperlink")) {
      const attrs = parseAttributes(match[1] || "");
      const relId = String(attrs["r:id"] || "").trim();
      const rel = ctx.rels.get(relId);
      const inner = renderDocxRuns(match[2] || "", ctx);
      if (!inner.trim()) continue;
      const target = rel ? rel.target : "";
      if (
        rel &&
        rel.mode !== "external" &&
        /^https?:\/\//i.test(target)
      ) {
        inline += `[${inner.trim()}](${target.replace(/\s/g, "%20")})`;
      } else if (/^https?:\/\//i.test(target)) {
        inline += `[${inner.trim()}](${target.replace(/\s/g, "%20")})`;
      } else {
        inline += inner;
      }
      continue;
    }
    inline += renderDocxRunContent(match[3] || "", ctx);
  }
  let text = inline
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  if (!text) return null;
  if (headingLevel > 0 && !isList) {
    const plainHeading = text.replace(/\*\*|__|[*_`]/g, "").replace(/\n/g, " ").trim();
    return { markdown: `${"#".repeat(Math.min(6, headingLevel))} ${plainHeading}`, list: null };
  }
  if (isList) {
    return {
      markdown: text,
      list: {
        ordered: ctx.numbering.isOrdered(numId, ilvl),
        level: ilvl,
      },
    };
  }
  return { markdown: text, list: null };
}

function renderDocxRunContent(run, ctx) {
  const props = /<w:rPr\b[^>]*>([\s\S]*?)<\/w:rPr>/i.exec(run)?.[1] || "";
  return docxRunMarkdown(run, ctx, docxRunMarks(props));
}

function renderDocxRuns(runsXml, ctx) {
  let output = "";
  for (const runMatch of String(runsXml || "").matchAll(/<w:r\b[^>]*>([\s\S]*?)<\/w:r>/gi)) {
    output += renderDocxRunContent(runMatch[1], ctx);
  }
  return output;
}

function renderDocxTable(xml, ctx) {
  const rows = [];
  for (const rowMatch of xml.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gi)) {
    const cells = [];
    for (const cellMatch of rowMatch[1].matchAll(
      /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gi,
    )) {
      const pieces = [];
      for (const pMatch of cellMatch[1].matchAll(
        /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi,
      )) {
        const rendered = renderDocxParagraph(pMatch[0], ctx);
        if (rendered?.markdown) pieces.push(rendered.markdown);
      }
      const text = pieces
        .join(" ")
        .replace(/\s+/g, " ")
        .replace(/\|/g, "\\|")
        .trim();
      cells.push(text);
      const span = Number(
        /<w:gridSpan\b[^>]*\bw:val\s*=\s*"(\d+)"/i.exec(cellMatch[0])?.[1] || 1,
      );
      for (let extra = 1; extra < Math.min(20, span); extra += 1) cells.push("");
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  if (width === 0) return "";
  const normalized = rows.map((row) => [
    ...row,
    ...Array(width - row.length).fill(""),
  ]);
  return [
    `| ${normalized[0].join(" | ")} |`,
    `| ${Array(width).fill("---").join(" | ")} |`,
    ...normalized.slice(1).map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function parseDocxCoreMetadata(xml) {
  if (!xml) return {};
  const pick = (tag) => {
    const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(xml);
    return match ? decodeEntities(match[1]).trim() : "";
  };
  return {
    title: pick("dc:title"),
    author: pick("dc:creator"),
    language: pick("dc:language"),
  };
}

async function extractNativeDocxImpl({ source, JSZip, signal, log = () => {} }) {
  const zip = await JSZip.loadAsync(fs.readFileSync(source));
  const documentFile = zip.file("word/document.xml");
  if (!documentFile) throw new Error("DOCX 缺少 word/document.xml");
  if (signal?.aborted) throw new Error("已取消");
  const xml = await documentFile.async("string");
  const styles = await parseDocxStyles(zip);
  const numbering = await parseDocxNumbering(zip);
  const rels = await parseDocxRelationships(zip);
  const imagesByRel = new Map();
  const images = [];
  const imageByPath = new Map();
  let imageCounter = 0;
  const usedRelIds = new Set();
  for (const match of xml.matchAll(/\br:(?:embed|id)\s*=\s*"([^"]+)"/gi)) {
    usedRelIds.add(match[1]);
  }
  for (const relId of usedRelIds) {
    const rel = rels.get(relId);
    if (!rel || rel.mode === "external" || /^https?:\/\//i.test(rel.target)) continue;
    if (!/image/i.test(rel.type) && !/\.(?:png|jpe?g|gif|webp|svg)$/i.test(rel.target)) continue;
    const target = docxRelationshipPath(rel.target);
    const ext = zipImageExtension(target);
    if (!ext) continue;
    const entry = findZipEntry(zip, target);
    if (!entry) continue;
    let relative = imageByPath.get(target);
    if (!relative) {
      imageCounter += 1;
      const safeExt = ext === "jpeg" ? "jpg" : ext;
      relative = `images/docx-${String(imageCounter).padStart(3, "0")}.${safeExt}`;
      images.push({ relativePath: relative, data: await entry.async("nodebuffer") });
      imageByPath.set(target, relative);
    }
    imagesByRel.set(relId, relative);
  }
  const ctx = { styles, numbering, rels, imagesByRel };
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/i.exec(xml);
  const body = bodyMatch ? bodyMatch[1] : xml;
  const blocks = [];
  let pendingList = null;
  let listCounters = {};
  const flushList = () => {
    if (!pendingList) return;
    blocks.push(pendingList.lines.join("\n"));
    pendingList = null;
    listCounters = {};
  };
  const elementRe =
    /<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/gi;
  let elementCount = 0;
  for (const match of body.matchAll(elementRe)) {
    if (signal?.aborted) throw new Error("已取消");
    const element = match[0];
    if (/^<w:p\b/i.test(element)) {
      if (/\/>$/.test(element)) continue;
      const rendered = renderDocxParagraph(element, ctx);
      if (!rendered?.markdown) continue;
      elementCount += 1;
      if (rendered.list) {
        if (!pendingList) pendingList = { lines: [] };
        const level = rendered.list.level;
        for (const key of Object.keys(listCounters)) {
          if (Number(key) > level) delete listCounters[key];
        }
        let marker = "- ";
        if (rendered.list.ordered) {
          listCounters[level] = (listCounters[level] || 0) + 1;
          marker = `${listCounters[level]}. `;
        } else {
          delete listCounters[level];
        }
        const indent = "  ".repeat(level);
        pendingList.lines.push(`${indent}${marker}${rendered.markdown}`);
      } else {
        flushList();
        blocks.push(rendered.markdown);
      }
    } else if (/^<w:tbl\b/i.test(element)) {
      flushList();
      const table = renderDocxTable(element, ctx);
      if (table) {
        elementCount += 1;
        blocks.push(table);
      }
    }
  }
  flushList();
  const markdown = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!markdown) throw new Error("DOCX 没有可提取的文本内容");
  const coreFile = zip.file("docProps/core.xml");
  const metadata = coreFile
    ? parseDocxCoreMetadata(await coreFile.async("string"))
    : {};
  return {
    markdown,
    images,
    metadata,
    warnings: [],
    stats: {
      chapters: (markdown.match(/^#{1,6}\s/gm) || []).length,
      images: images.length,
      chars: markdown.length,
      blocks: elementCount,
    },
  };
}

// ---------------------------------------------------------------------------
// Images (single-image picture book)
// ---------------------------------------------------------------------------

function extractNativeImageImpl({ source, title = "", log = () => {} }) {
  const ext = path.extname(source).slice(1).toLowerCase();
  if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
    throw new Error(
      `图片格式 .${ext || "?"} 暂不支持直接导入，请使用 PNG、JPG、GIF、WebP 或 SVG`,
    );
  }
  const stem = path.basename(source, path.extname(source)).trim();
  const heading = String(title || stem || "图片").trim() || "图片";
  const alt = heading.replace(/[\r\n[\]]+/g, " ").trim() || "图片";
  const relativePath = `images/image-001.${ext === "jpeg" ? "jpg" : ext}`;
  const markdown = `# ${heading}\n\n![${alt}](${relativePath})\n`;
  log(`image imported as picture page (${relativePath})`);
  return {
    markdown,
    images: [{ relativePath, data: fs.readFileSync(source) }],
    metadata: {},
    warnings: [],
    stats: { chapters: 1, images: 1, chars: markdown.length },
  };
}

export async function extractNativeBook({
  source,
  kind,
  title = "",
  JSZip,
  signal,
  log = () => {},
}) {
  if (!JSZip) throw new Error("缺少 ZIP 解析器");
  if (kind === "epub") {
    return extractNativeEpubImpl({ source, JSZip, signal, log });
  }
  if (kind === "docx") {
    return extractNativeDocxImpl({ source, JSZip, signal, log });
  }
  if (kind === "image") {
    return extractNativeImageImpl({ source, title, log });
  }
  throw new Error(`不支持的本地提取类型：${kind}`);
}
