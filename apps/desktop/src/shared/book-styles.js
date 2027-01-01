// 电子书样式(主进程与渲染层共用):单栏流式 CSS。
// 字号 / 行距 / 边距 / 对齐 / 主题这些「阅读器说了算」的项只在这里保留**默认基线**
// (供 Kindle / Apple Books 等外部阅读器首次打开时使用),面板不再暴露 ——
// UV Reader 自己的阅读设置会用 !important 覆盖它们(见 reader-appearance.js),
// 暴露出来只会是「按了没反应」的控件。面板只留书里一定看得见的三项:缩进 / 段距 / 标题对齐。
export const BOOK_STYLE_DEFAULTS = Object.freeze({
  fontSize: 17,
  lineHeight: 1.75,
  margin: 5,
  indent: 2,
  spacing: 0,
  align: "justify",
  headingAlign: "left",
  bodyFont: "Georgia, 'Songti SC', serif",
  headingFont: "",
  latinFont: "",
  codeFont: "'JetBrains Mono', 'SFMono-Regular', Consolas, monospace",
  translationLayout: "stacked",
});

// 模板封面配色(与内文主题分开)。
export const COVER_PALETTES = Object.freeze({
  warm: { label: "暖纸", bg: "#f3ece1", fg: "#3a3228", accent: "#a8895f", sub: "#6f6656" },
  paper: { label: "纸白", bg: "#f7f6f3", fg: "#1f1f1f", accent: "#8a8f98", sub: "#5f6368" },
  celadon: { label: "青瓷", bg: "#eef3ee", fg: "#26312b", accent: "#6e9179", sub: "#5b6a5f" },
  ink: { label: "夜墨", bg: "#14161a", fg: "#ece7dd", accent: "#d8b26a", sub: "#9aa0a6" },
});

export function normalizeBookStyles(styles = {}) {  const merged = { ...BOOK_STYLE_DEFAULTS, ...(styles || {}) };
  merged.fontSize = Math.min(28, Math.max(12, Number(merged.fontSize) || BOOK_STYLE_DEFAULTS.fontSize));
  merged.lineHeight = Math.min(2.4, Math.max(1.2, Number(merged.lineHeight) || BOOK_STYLE_DEFAULTS.lineHeight));
  merged.margin = Math.min(12, Math.max(0, Number(merged.margin) ?? BOOK_STYLE_DEFAULTS.margin));
  merged.indent = Math.min(4, Math.max(0, Number(merged.indent) ?? BOOK_STYLE_DEFAULTS.indent));
  merged.spacing = Math.min(2, Math.max(0, Number(merged.spacing) || 0));
  merged.align = merged.align === "left" ? "left" : "justify";
  merged.headingAlign = merged.headingAlign === "center" ? "center" : "left";
  merged.translationLayout = merged.translationLayout === "side" ? "side" : "stacked";
  return merged;
}

export function renderBookCss(styles = {}) {  const s = normalizeBookStyles(styles);
  const headingFont = s.headingFont ? `${s.headingFont}, ` : "";
  const bodyFont = s.latinFont ? `${s.bodyFont}, ${s.latinFont}` : s.bodyFont;
  return `/* 单栏流式排版:不写死宽度,交给阅读器分栏/分页 */
html { -webkit-text-size-adjust: 100%; }
body {
  font-family: ${bodyFont};
  font-size: ${s.fontSize}px;
  line-height: ${s.lineHeight};
  margin: ${s.margin}%;
  text-align: ${s.align};
  word-wrap: break-word;
  -webkit-hyphens: none;
  hyphens: none;
}
p { margin: 0 0 ${s.spacing}em; text-indent: ${s.indent}em; }
/* Keep every paragraph on the same first-line indent, including the first one
   after a heading. Poetry lines and contents entries are often separate
   paragraphs; a special "first paragraph flush" rule would make only their
   first line stick out. */
p.qbr-toc-entry { text-indent: ${s.indent}em; }
h1, h2, h3, h4 { font-family: ${headingFont}inherit; line-height: 1.3; margin: 1.4em 0 .7em; text-align: ${s.headingAlign}; text-indent: 0; page-break-after: avoid; }
h1 { font-size: 1.6em; margin-top: 0; } h2 { font-size: 1.35em; } h3 { font-size: 1.15em; } h4 { font-size: 1em; }
blockquote { margin: 1em 0; padding: .2em 0 .2em 1em; border-left: 3px solid currentColor; opacity: .85; }
blockquote p { text-indent: 0; }
pre { font-family: ${s.codeFont}; font-size: .9em; line-height: 1.5; padding: .7em .9em; overflow-x: auto; border: 1px solid rgba(128,128,128,.25); border-radius: 4px; white-space: pre-wrap; }
code { font-family: ${s.codeFont}; font-size: .92em; }
pre code { font-size: 1em; }
img { max-width: 100%; height: auto; display: block; margin: 1em auto; }
table { width: 100%; border-collapse: collapse; margin: 1em 0; font-size: 0.92em; }
th, td { border: 1px solid rgba(120, 120, 120, 0.45); padding: 3px 6px; text-align: left; vertical-align: top; }
math { font-size: 1.02em; }
math[display="block"] { display: block; margin: 1.1em 0; text-align: center; }
figure { margin: 1em 0; text-align: center; }
figcaption { font-size: .85em; opacity: .75; }
hr { border: 0; border-top: 1px solid rgba(128,128,128,.4); margin: 1.6em 0; }
a { color: inherit; text-decoration: underline; }
a.qbr-noteref, a.qbr-backlink { color: #1d4ed8; font-weight: 600; text-decoration: none; }
a.qbr-citation, a.qbr-citation-back, .qbr-citation-group { color: #1d4ed8; text-decoration: none; }
a.qbr-noteref:hover, a.qbr-backlink:hover { text-decoration: underline; }
a.qbr-citation:hover, a.qbr-citation-back:hover { text-decoration: underline; }
a.qbr-citation-back { margin-left: .35em; opacity: .55; font-size: .9em; }
a.qbr-citation-back:hover { opacity: 1; }
table { border-collapse: collapse; margin: 1em 0; font-size: .95em; }
th, td { border: 1px solid rgba(128,128,128,.35); padding: .3em .6em; }
/* Bilingual books: source and translation stay in separate blocks so every
   reader can render them. Side-by-side is progressive enhancement (grid);
   unsupported/narrow readers automatically keep the stacked layout. */
.qbr-title-translation { margin: .25em 0 .9em; opacity: .82; font-size: .92em; }
.qbr-pair { margin: 1.05em 0; }
.qbr-pair .qbr-source, .qbr-pair .qbr-translation { min-width: 0; }
.qbr-pair .qbr-translation { border-left: 2px solid currentColor; padding-left: .9em; opacity: .86; }
.qbr-pair .qbr-source > :first-child, .qbr-pair .qbr-translation > :first-child { margin-top: 0; }
.qbr-pair .qbr-source > :last-child, .qbr-pair .qbr-translation > :last-child { margin-bottom: 0; }
.qbr-book-side .qbr-pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 1.3em;
  align-items: start;
}
.qbr-book-side .qbr-pair .qbr-translation { border-left: 1px solid rgba(128,128,128,.45); }
@media (max-width: 740px) {
  .qbr-book-side .qbr-pair { display: block; }
  .qbr-book-side .qbr-pair .qbr-translation { margin-top: .75em; border-left: 0; padding-left: 0; }
}
`;
}
