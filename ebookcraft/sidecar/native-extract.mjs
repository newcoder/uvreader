// Native PDF text-layer extraction for EbookCraft.
//
// Digital PDFs usually carry a complete text layer. pdfjs-dist is already
// present in the UV Reader checkout, so extracting that layer in Node keeps the
// default path free of Python/MinerU while still producing page-marked Markdown
// and a MinerU-shaped content list for buildSourceMap(). Scanned PDFs (little or
// no text) are reported as insufficient so the caller can fall back to MinerU.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export class NativeExtractError extends Error {
  constructor(message, { code = "native", fallback = false } = {}) {
    super(message);
    this.name = "NativeExtractError";
    this.code = code;
    this.fallback = fallback;
  }
}

const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;
const PAGE_NUMBER_RE =
  /^(?:[-–—]?\s*\d{1,4}\s*[-–—]?|\d{1,4}\s*\/\s*\d{1,4}|[ivxlcdm]{1,8}|第\s*\d+\s*页|\d+\s*页)$/i;

function isCjkChar(ch) {
  return Boolean(ch) && CJK_RE.test(ch);
}

function sanitizeMessage(message, password) {
  let value = String(message || "");
  if (password) value = value.split(password).join("***");
  return value;
}

function normalizePdfError(error, password) {
  const name = String(error?.name || "");
  const code = Number(error?.code);
  if (name === "PasswordException" || code === 1 || code === 2) {
    const needPassword =
      code === 1 || /no password|password required|需要密码/i.test(String(error?.message || ""));
    return new NativeExtractError(
      needPassword ? "PDF 已加密，请填写 PDF 密码" : "PDF 密码不正确",
      { code: "password", fallback: false },
    );
  }
  return new NativeExtractError(
    `无法读取 PDF：${sanitizeMessage(error?.message || error, password)}`,
    { code: "parse", fallback: false },
  );
}

export function parsePageSpec(spec, totalPages) {
  const total = Math.max(0, Number(totalPages) || 0);
  const all = Array.from({ length: total }, (_, index) => index + 1);
  const text = String(spec || "").trim();
  if (!text || total === 0) return all;
  const selected = new Set();
  for (const raw of text.split(/[,，\s]+/)) {
    if (!raw) continue;
    const range = /^(\d+)(?:\s*[-–—]\s*(\d+))?$/.exec(raw);
    if (!range) continue;
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : start;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const low = Math.max(1, Math.min(start, end));
    const high = Math.min(total, Math.max(start, end));
    for (let page = low; page <= high; page += 1) selected.add(page);
  }
  return selected.size ? [...selected].sort((a, b) => a - b) : all;
}

async function loadPdfjs(uvRoot) {
  const root = String(uvRoot || "").trim();
  if (!root) {
    throw new NativeExtractError("未配置 QBR_UVREADER_ROOT，无法加载 pdfjs-dist", {
      code: "dependency",
      fallback: true,
    });
  }
  const pdfjsPath = path.join(
    root,
    "node_modules",
    "pdfjs-dist",
    "legacy",
    "build",
    "pdf.mjs",
  );
  if (!fs.existsSync(pdfjsPath)) {
    throw new NativeExtractError(
      `找不到 pdfjs-dist（${pdfjsPath}），无法使用原生文本层解析`,
      { code: "dependency", fallback: true },
    );
  }
  return import(pathToFileURL(pdfjsPath).href);
}

function bboxOf(points) {
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  return {
    x0: Math.min(...xs),
    x1: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
  };
}

function normalizeBounds(bounds, width, height) {
  const scaleX = width > 0 ? 1000 / width : 0;
  const scaleY = height > 0 ? 1000 / height : 0;
  const clamp = (value) => Math.max(0, Math.min(1000, Math.round(value)));
  let x0 = clamp(bounds.x0 * scaleX);
  let y0 = clamp(bounds.top * scaleY);
  let x1 = clamp(bounds.x1 * scaleX);
  let y1 = clamp(bounds.bottom * scaleY);
  if (x1 <= x0) x1 = Math.min(1000, x0 + 1);
  if (y1 <= y0) y1 = Math.min(1000, y0 + 1);
  return [x0, y0, x1, y1];
}

function buildLines(pdfjs, items, viewport) {
  const spans = [];
  for (const item of items) {
    if (typeof item?.str !== "string") continue;
    if (!item.str.trim()) continue;
    const tx = pdfjs.Util.transform(viewport.transform, item.transform);
    const fontScale = Math.hypot(tx[2], tx[3]) || item.height || 10;
    const axisScale = Math.hypot(tx[0], tx[1]) || fontScale || 10;
    const dirX = [tx[0] / axisScale, tx[1] / axisScale];
    const upScale = Math.hypot(tx[2], tx[3]) || fontScale;
    const dirUp = [tx[2] / upScale, tx[3] / upScale];
    const baseline = [tx[4], tx[5]];
    const width =
      Number.isFinite(item.width) && item.width > 0
        ? item.width
        : Math.max(fontScale * 0.5 * item.str.length, fontScale);
    const end = [
      baseline[0] + dirX[0] * width,
      baseline[1] + dirX[1] * width,
    ];
    const ascent = fontScale * 0.86;
    const descent = fontScale * 0.22;
    const corners = [
      [
        baseline[0] + dirUp[0] * ascent,
        baseline[1] + dirUp[1] * ascent,
      ],
      [end[0] + dirUp[0] * ascent, end[1] + dirUp[1] * ascent],
      [
        baseline[0] - dirUp[0] * descent,
        baseline[1] - dirUp[1] * descent,
      ],
      [end[0] - dirUp[0] * descent, end[1] - dirUp[1] * descent],
    ];
    const bounds = bboxOf(corners);
    spans.push({
      str: item.str,
      x: baseline[0],
      baseline: baseline[1],
      x0: bounds.x0,
      x1: bounds.x1,
      top: bounds.top,
      bottom: bounds.bottom,
      fontSize: fontScale,
    });
  }
  spans.sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  const grouped = [];
  for (const span of spans) {
    let target = null;
    for (let index = grouped.length - 1; index >= 0; index -= 1) {
      const line = grouped[index];
      const tolerance = Math.max(1.5, Math.min(line.fontSize, span.fontSize) * 0.45);
      if (Math.abs(line.baseline - span.baseline) <= tolerance) {
        target = line;
        break;
      }
      if (span.baseline - line.baseline > tolerance * 2) break;
    }
    if (!target) {
      target = { baseline: span.baseline, fontSize: span.fontSize, spans: [] };
      grouped.push(target);
    }
    target.spans.push(span);
    target.fontSize = Math.max(target.fontSize, span.fontSize);
  }

  const lines = [];
  for (const group of grouped) {
    group.spans.sort((a, b) => a.x - b.x);
    let text = "";
    let previous = null;
    for (const span of group.spans) {
      let piece = span.str.replace(/\s+/g, " ");
      if (previous) {
        const gap = span.x - previous.x1;
        const threshold = Math.max(0.8, Math.min(previous.fontSize, span.fontSize) * 0.25);
        if (gap > threshold) {
          const prevChar = text.slice(-1);
          const nextChar = piece.trimStart()[0];
          const cjkPair = isCjkChar(prevChar) && isCjkChar(nextChar);
          if (!cjkPair && !/\s$/.test(text) && !/^\s/.test(piece)) text += " ";
        }
      }
      text += piece;
      previous = span;
    }
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const bounds = bboxOf(
      group.spans.flatMap((span) => [
        [span.x0, span.top],
        [span.x1, span.bottom],
      ]),
    );
    lines.push({
      text,
      x0: bounds.x0,
      x1: bounds.x1,
      top: bounds.top,
      bottom: bounds.bottom,
      baseline: group.baseline,
      fontSize: group.fontSize,
    });
  }
  lines.sort((a, b) => a.top - b.top || a.x0 - b.x0);
  return lines;
}

function isMarginLine(line, pageHeight) {
  return line.top < pageHeight * 0.075 || line.bottom > pageHeight * 0.93;
}

function furnitureKey(text) {
  return String(text || "")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function isObviousFurniture(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return true;
  if (PAGE_NUMBER_RE.test(trimmed)) return true;
  if (/^(?:file:|https?:|www\.)/i.test(trimmed)) return true;
  return false;
}

function weightedBodySize(pages) {
  const entries = [];
  for (const page of pages) {
    for (const line of page.lines) {
      const weight = Math.max(1, Math.min(40, line.text.length));
      entries.push({ size: line.fontSize, weight });
    }
  }
  if (!entries.length) return 12;
  entries.sort((a, b) => a.size - b.size);
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  let seen = 0;
  for (const entry of entries) {
    seen += entry.weight;
    if (seen >= total / 2) return entry.size;
  }
  return entries[entries.length - 1].size;
}

function headingLevelFor(line, bodySize) {
  const text = line.text.trim();
  if (!text || text.length > 90) return 0;
  const ratio = line.fontSize / Math.max(1, bodySize);
  if (ratio >= 1.7) return 1;
  if (ratio >= 1.35) return 2;
  if (ratio >= 1.18) return 3;
  return 0;
}

function joinLineTexts(lines) {
  let text = "";
  for (const line of lines) {
    const piece = line.text.trim();
    if (!piece) continue;
    if (!text) {
      text = piece;
      continue;
    }
    if (text.endsWith("-") && !isCjkChar(piece[0])) {
      text = `${text.slice(0, -1)}${piece}`;
      continue;
    }
    const prevChar = text.slice(-1);
    const nextChar = piece[0];
    if (isCjkChar(prevChar) || isCjkChar(nextChar)) text += piece;
    else text += ` ${piece}`;
  }
  return text.replace(/\s+/g, " ").trim();
}

function blocksForPage(page, bodySize) {
  const layers = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    layers.push(current);
    current = null;
  };
  for (const line of page.lines) {
    const level = headingLevelFor(line, bodySize);
    if (level > 0) {
      if (current && current.headingLevel === level) {
        const previous = current.lines[current.lines.length - 1];
        if (line.top - previous.bottom <= Math.max(previous.fontSize, line.fontSize) * 0.8) {
          current.lines.push(line);
          continue;
        }
      }
      flush();
      current = { headingLevel: level, lines: [line] };
      continue;
    }
    if (current && current.headingLevel) flush();
    if (!current) {
      current = { headingLevel: 0, lines: [line] };
      continue;
    }
    const previous = current.lines[current.lines.length - 1];
    const size = Math.max(previous.fontSize, line.fontSize);
    const gap = line.top - previous.bottom;
    const sizeChanged =
      Math.abs(previous.fontSize - line.fontSize) > Math.max(1.5, size * 0.18);
    const indented =
      line.x0 - previous.x0 > size * 1.5 && gap > size * 0.2;
    if (gap > size * 0.75 || sizeChanged || indented) {
      flush();
      current = { headingLevel: 0, lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return layers.map((layer) => {
    const bounds = {
      x0: Math.min(...layer.lines.map((line) => line.x0)),
      x1: Math.max(...layer.lines.map((line) => line.x1)),
      top: Math.min(...layer.lines.map((line) => line.top)),
      bottom: Math.max(...layer.lines.map((line) => line.bottom)),
    };
    const text = joinLineTexts(layer.lines);
    return {
      headingLevel: layer.headingLevel,
      text,
      bbox: normalizeBounds(bounds, page.width, page.height),
      fontSize: layer.lines[0]?.fontSize || 0,
    };
  });
}

export async function extractNativePdf({
  pdfPath,
  password = "",
  uvRoot,
  pages = "",
  signal,
  onProgress,
}) {
  if (signal?.aborted) {
    throw new NativeExtractError("已取消", { code: "canceled" });
  }
  const pdfjs = await loadPdfjs(uvRoot);
  const bytes = fs.readFileSync(pdfPath);
  const data = new Uint8Array(bytes);
  const loadingTask = pdfjs.getDocument({
    data,
    password: password || undefined,
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await loadingTask.promise;
  } catch (error) {
    try {
      await loadingTask.destroy();
    } catch {
      // Ignore cleanup errors.
    }
    throw normalizePdfError(error, password);
  }
  try {
    const totalPages = doc.numPages;
    const pageNumbers = parsePageSpec(pages, totalPages);
    const pagesData = [];
    for (let index = 0; index < pageNumbers.length; index += 1) {
      if (signal?.aborted) {
        throw new NativeExtractError("已取消", { code: "canceled" });
      }
      const pageNumber = pageNumbers[index];
      onProgress?.({
        page: pageNumber,
        index: index + 1,
        total: pageNumbers.length,
        pages: totalPages,
      });
      const page = await doc.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent({
        includeMarkedContent: false,
        disableNormalization: false,
      });
      const lines = buildLines(pdfjs, content.items || [], viewport);
      pagesData.push({
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        lines,
      });
      page.cleanup?.();
    }

    const marginCounts = new Map();
    const pageCountForRepeat = Math.max(1, pagesData.length);
    for (const page of pagesData) {
      const seenOnPage = new Set();
      for (const line of page.lines) {
        if (!isMarginLine(line, page.height)) continue;
        const key = furnitureKey(line.text);
        if (!key || seenOnPage.has(key)) continue;
        seenOnPage.add(key);
        marginCounts.set(key, (marginCounts.get(key) || 0) + 1);
      }
    }
    const repeatThreshold = Math.max(2, Math.ceil(pageCountForRepeat * 0.5));
    for (const page of pagesData) {
      page.lines = page.lines.filter((line) => {
        if (!isMarginLine(line, page.height)) return true;
        if (isObviousFurniture(line.text)) return false;
        const key = furnitureKey(line.text);
        return (marginCounts.get(key) || 0) < repeatThreshold;
      });
    }

    const bodySize = weightedBodySize(pagesData);
    const content = [];
    const blocks = [];
    let markdown = "";
    let pagesWithText = 0;
    let textChars = 0;
    for (const page of pagesData) {
      if (!page.lines.length) continue;
      const pageBlocks = blocksForPage(page, bodySize).filter(
        (block) => block.text.trim().length > 0,
      );
      if (!pageBlocks.length) continue;
      pagesWithText += 1;
      markdown += `<!--page:${page.pageNumber}-->\n\n`;
      for (const block of pageBlocks) {
        const plainText = block.text.trim();
        if (!plainText) continue;
        textChars += [...plainText].filter((ch) => !/\s/.test(ch)).length;
        content.push({
          type: "text",
          text: plainText,
          page_idx: page.pageNumber - 1,
          bbox: block.bbox,
        });
        blocks.push({
          page: page.pageNumber,
          headingLevel: block.headingLevel,
          text: plainText,
          bbox: block.bbox,
        });
        if (block.headingLevel > 0) {
          markdown += `${"#".repeat(block.headingLevel)} ${plainText}\n\n`;
        } else {
          markdown += `${plainText}\n\n`;
        }
      }
    }

    const selectedCount = Math.max(1, pageNumbers.length);
    const sufficient =
      textChars >= Math.max(12, selectedCount * 6) &&
      pagesWithText >= 1 &&
      pagesWithText >= Math.ceil(selectedCount * 0.2);

    return {
      markdown,
      content,
      totalPages,
      selectedPages: pageNumbers.length,
      stats: {
        pageCount: totalPages,
        selectedPages: pageNumbers.length,
        pagesWithText,
        textChars,
        blocks: blocks.length,
        headings: blocks.filter((block) => block.headingLevel > 0).length,
        bodyFontSize: Number(bodySize.toFixed(2)),
      },
      sufficient,
    };
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // Ignore cleanup errors.
    }
  }
}
