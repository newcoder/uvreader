// 模板封面(主进程与渲染层共用):纯 HTML/CSS,渲染层用它做面板预览,
// 主进程用 Electron 离屏窗口把它截成 1600×2400 的 JPEG。
import { COVER_PALETTES } from "./book-styles.js";

export const COVER_SIZE = Object.freeze({ width: 1600, height: 2400 });

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeXml(value) {
  return escapeHtml(value).replace(/'/g, "&apos;");
}

export function normalizeCoverOptions(options = {}) {
  const palette = COVER_PALETTES[options.palette] ? options.palette : "warm";
  return {
    title: String(options.title || "未命名").slice(0, 60),
    author: String(options.author || "").slice(0, 40),
    subtitle: String(options.subtitle || "").slice(0, 60),
    palette,
    headingFamily: String(options.headingFamily || "Georgia, serif"),
    bodyFamily: String(options.bodyFamily || "Georgia, serif"),
    quality: Math.min(95, Math.max(60, Number(options.quality) || 88)),
  };
}

function isCjk(char) {
  return /[\u2e80-\u9fff\uf900-\ufaff\uac00-\ud7af]/u.test(char);
}

function textUnits(value) {
  let units = 0;
  for (const char of String(value ?? "")) {
    if (/\s/.test(char)) units += 0.35;
    else if (/[\u0000-\u024f]/.test(char)) units += 0.58;
    else units += 1;
  }
  return units;
}

function wrapSvgText(value, maxUnits, maxLines = 6) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return [];
  const tokens = [];
  let latin = "";
  for (const char of text) {
    if (isCjk(char)) {
      if (latin) {
        tokens.push(latin);
        latin = "";
      }
      tokens.push(char);
    } else if (/\s/.test(char)) {
      if (latin) {
        tokens.push(latin);
        latin = "";
      }
      tokens.push(" ");
    } else {
      latin += char;
    }
  }
  if (latin) tokens.push(latin);
  const lines = [];
  let current = "";
  let currentUnits = 0;
  const push = () => {
    const line = current.trim();
    if (line) lines.push(line);
    current = "";
    currentUnits = 0;
  };
  for (const token of tokens) {
    const tokenUnits = textUnits(token);
    if (token === " " && !current) continue;
    if (current && currentUnits + tokenUnits > maxUnits) push();
    if (tokenUnits > maxUnits) {
      for (const char of token) {
        const unit = textUnits(char);
        if (current && currentUnits + unit > maxUnits) push();
        current += char;
        currentUnits += unit;
      }
    } else {
      current += token;
      currentUnits += tokenUnits;
    }
  }
  push();
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    const last = [...kept[maxLines - 1]];
    kept[maxLines - 1] = `${last.slice(0, Math.max(1, Math.floor(maxUnits) - 1)).join("")}…`;
    return kept;
  }
  return lines;
}

// 模板封面的 SVG 版本:纯 Node 的 sidecar(没有 Electron 离屏窗口)用它生成
// 可嵌入 EPUB / 在 GPUI 中预览的矢量封面。
export function coverSvg(options = {}) {
  const cover = normalizeCoverOptions(options);
  const palette = COVER_PALETTES[cover.palette];
  const { width, height } = COVER_SIZE;
  const titleSize = cover.title.length > 24 ? 150 : cover.title.length > 14 ? 190 : 230;
  const titleLines = wrapSvgText(cover.title, 1240 / titleSize, 6);
  const subtitleLines = wrapSvgText(cover.subtitle, 1240 / 58, 3);
  const titleLineHeight = Math.round(titleSize * 1.25);
  const subtitleLineHeight = Math.round(58 * 1.5);
  const subtitleGap = subtitleLines.length ? 48 : 0;
  const titleHeight = titleLines.length * titleLineHeight;
  const subtitleHeight = subtitleLines.length * subtitleLineHeight;
  const blockTop = 1060 - (titleHeight + subtitleGap + subtitleHeight) / 2;
  const titleStart = blockTop + titleSize * 0.82;
  const subtitleStart = blockTop + titleHeight + subtitleGap + 58 * 0.85;
  const headingFamily = escapeXml(cover.headingFamily);
  const bodyFamily = escapeXml(cover.bodyFamily);
  const titleMarkup = titleLines
    .map(
      (line, index) =>
        `<text x="160" y="${Math.round(titleStart + index * titleLineHeight)}" font-family="${headingFamily}" font-size="${titleSize}" font-weight="700" letter-spacing="4" fill="${palette.fg}">${escapeXml(line)}</text>`,
    )
    .join("\n  ");
  const subtitleMarkup = subtitleLines
    .map(
      (line, index) =>
        `<text x="160" y="${Math.round(subtitleStart + index * subtitleLineHeight)}" font-family="${bodyFamily}" font-size="58" fill="${palette.sub}">${escapeXml(line)}</text>`,
    )
    .join("\n  ");
  const authorMarkup = cover.author
    ? `\n  <text x="160" y="2240" font-family="${bodyFamily}" font-size="52" letter-spacing="6" fill="${palette.sub}">${escapeXml(cover.author)}</text>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(cover.title)}">
  <rect width="${width}" height="${height}" fill="${palette.bg}"/>
  <text x="160" y="230" font-family="${bodyFamily}" font-size="40" letter-spacing="14" fill="${palette.accent}" opacity="0.8">UV READER</text>
  <rect x="560" y="214" width="880" height="3" fill="${palette.accent}" opacity="0.55"/>
  ${titleMarkup}${subtitleMarkup ? `\n  ${subtitleMarkup}` : ""}${authorMarkup}
  <circle cx="1360" cy="2180" r="88" fill="none" stroke="${palette.accent}" stroke-width="6" opacity="0.5"/>
  <text x="1360" y="2180" text-anchor="middle" dominant-baseline="central" font-family="${headingFamily}" font-size="46" fill="${palette.accent}" opacity="0.6">纽</text>
</svg>
`;
}

// 模板封面 HTML:1600×2400 全幅,书名居中,作者在下,细线装饰。
export function coverHtml(options = {}, { fonts = [] } = {}) {
  const cover = normalizeCoverOptions(options);
  const palette = COVER_PALETTES[cover.palette];
  const faces = fonts
    .map((font) => {
      const source = font.file ? `url('${escapeHtml(font.file)}')` : `url(data:font/woff2;base64,${font.data})`;
      return `@font-face { font-family: '${escapeHtml(font.family)}'; src: ${source}; font-display: block; }`;
    })
    .join("\n");
  const titleSize = cover.title.length > 24 ? 150 : cover.title.length > 14 ? 190 : 230;
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><style>
${faces}
html, body { margin: 0; padding: 0; width: ${COVER_SIZE.width}px; height: ${COVER_SIZE.height}px; }
body {
  background: ${palette.bg};
  color: ${palette.fg};
  font-family: ${cover.bodyFamily};
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  padding: 180px 160px;
  overflow: hidden;
}
.cover { width: 100%; height: 100%; display: flex; flex-direction: column; justify-content: space-between; }
.top { display: flex; align-items: center; gap: 28px; color: ${palette.accent}; font-size: 40px; letter-spacing: .35em; }
.top .rule { flex: 1; height: 3px; background: ${palette.accent}; opacity: .55; }
.middle { margin-top: 120px; }
h1 {
  font-family: ${cover.headingFamily};
  font-size: ${titleSize}px;
  line-height: 1.25;
  font-weight: 700;
  margin: 0 0 48px;
  letter-spacing: .02em;
  word-break: break-word;
}
.subtitle { font-size: 58px; color: ${palette.sub}; line-height: 1.5; }
.bottom { display: flex; align-items: flex-end; justify-content: space-between; }
.author { font-size: 54px; color: ${palette.sub}; letter-spacing: .12em; }
.mark { width: 180px; height: 180px; border: 6px solid ${palette.accent}; border-radius: 50%; opacity: .5; display: flex; align-items: center; justify-content: center; font-size: 44px; color: ${palette.accent}; }
</style></head>
<body>
  <div class="cover">
    <div class="top"><span>UV READER</span><span class="rule"></span></div>
    <div class="middle">
      <h1>${escapeHtml(cover.title)}</h1>
      ${cover.subtitle ? `<div class="subtitle">${escapeHtml(cover.subtitle)}</div>` : ""}
    </div>
    <div class="bottom">
      <div class="author">${escapeHtml(cover.author)}</div>
      <div class="mark">纽</div>
    </div>
  </div>
</body></html>
`;
}
