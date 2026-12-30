// Native PDF text-layer extraction for EbookCraft.
//
// Digital PDFs usually carry a complete text layer. pdfjs-dist is already
// present in the UV Reader checkout, so extracting that layer in Node keeps the
// default path free of Python/MinerU while still producing page-marked Markdown
// and a MinerU-shaped content list for buildSourceMap(). Scanned PDFs (little or
// no text) are reported as insufficient so the caller can fall back to MinerU.

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

export class NativeExtractError extends Error {
  constructor(message, { code = "native", fallback = false } = {}) {
    super(message);
    this.name = "NativeExtractError";
    this.code = code;
    this.fallback = fallback;
  }
}

const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;
// Full-page images with almost no extracted text are illustration plates or
// scanned pages whose OCR layer only carries a page number; keep them so the
// generated book does not silently lose every picture. Dense text pages still
// skip full-page backgrounds to avoid duplicating their text layer.
const FULL_PAGE_IMAGE_TEXT_LIMIT = 220;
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
  const pageWidth = Number(viewport?.width) || 0;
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
  const pushSegment = (group, spansForLine) => {
    if (!spansForLine.length) return;
    let text = "";
    let previous = null;
    for (const span of spansForLine) {
      let piece = span.str.replace(/\s+/g, " ");
      if (previous) {
        const gap = span.x - previous.x1;
        const threshold = Math.max(
          0.8,
          Math.min(previous.fontSize, span.fontSize) * 0.25,
        );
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
    if (!text) return;
    const bounds = bboxOf(
      spansForLine.flatMap((span) => [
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
      fontSize: Math.max(...spansForLine.map((span) => span.fontSize)),
    });
  };
  for (const group of grouped) {
    group.spans.sort((a, b) => a.x - b.x);
    const splitGap = Math.max(
      24,
      Math.min(
        pageWidth > 0 ? pageWidth * 0.08 : 32,
        group.fontSize * 4,
      ),
    );
    let segment = [];
    for (const span of group.spans) {
      if (segment.length) {
        const previous = segment[segment.length - 1];
        if (span.x - previous.x1 > splitGap) {
          pushSegment(group, segment);
          segment = [];
        }
      }
      segment.push(span);
    }
    pushSegment(group, segment);
  }
  lines.sort((a, b) => a.top - b.top || a.x0 - b.x0);
  return lines;
}

function isMarginLine(line, pageHeight) {
  return line.top < pageHeight * 0.12 || line.bottom > pageHeight * 0.9;
}

function furnitureKey(text) {
  return String(text || "")
    .replace(/^\s*\d+\s+/, "")
    .replace(/\d+\s*$/, "")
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

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// Two-column pages are common in academic PDFs. Detect a vertical gutter from
// the x-origin distribution of narrower lines, then rebuild reading order as
// bands split by full-width lines (headings, figure captions, etc.).
function orderLinesByColumns(lines, pageWidth) {
  if (!lines.length || !(pageWidth > 0)) return { lines, columns: 1 };
  const tagged = lines.map((line) => ({ ...line, column: 0 }));
  const candidates = tagged.filter((line) => {
    const width = line.x1 - line.x0;
    return width > pageWidth * 0.12 && width < pageWidth * 0.72;
  });
  if (candidates.length < 6) return { lines: tagged, columns: 1 };
  const sortedByX = [...candidates].sort((a, b) => a.x0 - b.x0);
  let splitIndex = -1;
  let bestGap = 0;
  for (let index = 1; index < sortedByX.length; index += 1) {
    const previous = sortedByX[index - 1];
    const current = sortedByX[index];
    const gap = current.x0 - previous.x0;
    if (
      gap > bestGap &&
      current.x0 > pageWidth * 0.3 &&
      previous.x0 < pageWidth * 0.65
    ) {
      bestGap = gap;
      splitIndex = index;
    }
  }
  if (splitIndex < 0 || bestGap < pageWidth * 0.12) {
    return { lines: tagged, columns: 1 };
  }
  const leftCandidates = sortedByX.slice(0, splitIndex);
  const rightCandidates = sortedByX.slice(splitIndex);
  if (leftCandidates.length < 3 || rightCandidates.length < 3) {
    return { lines: tagged, columns: 1 };
  }
  const leftMedianRight = median(leftCandidates.map((line) => line.x1));
  const rightMedianLeft = median(rightCandidates.map((line) => line.x0));
  if (rightMedianLeft - leftMedianRight < pageWidth * 0.08) {
    return { lines: tagged, columns: 1 };
  }
  const verticalOverlap =
    Math.min(
      Math.max(...leftCandidates.map((line) => line.bottom)),
      Math.max(...rightCandidates.map((line) => line.bottom)),
    ) -
    Math.max(
      Math.min(...leftCandidates.map((line) => line.top)),
      Math.min(...rightCandidates.map((line) => line.top)),
    );
  if (verticalOverlap < pageWidth * 0.08) {
    return { lines: tagged, columns: 1 };
  }
  const gutter = (leftMedianRight + rightMedianLeft) / 2;
  const tolerance = pageWidth * 0.03;
  const isSpanning = (line) =>
    line.x0 < gutter - tolerance && line.x1 > gutter + tolerance;
  const sortedByTop = [...tagged].sort(
    (a, b) => a.top - b.top || a.x0 - b.x0,
  );
  const ordered = [];
  let band = [];
  let sawBothColumns = false;
  const flushBand = () => {
    if (!band.length) return;
    const left = [];
    const right = [];
    for (const line of band) {
      const center = (line.x0 + line.x1) / 2;
      if (line.x1 <= gutter + tolerance && center < gutter) left.push(line);
      else if (line.x0 >= gutter - tolerance && center > gutter) right.push(line);
      else if (center < gutter) left.push(line);
      else right.push(line);
    }
    left.sort((a, b) => a.top - b.top || a.x0 - b.x0);
    right.sort((a, b) => a.top - b.top || a.x0 - b.x0);
    if (left.length && right.length) sawBothColumns = true;
    for (const line of left) ordered.push({ ...line, column: 0 });
    for (const line of right) ordered.push({ ...line, column: 1 });
    band = [];
  };
  for (const line of sortedByTop) {
    if (isSpanning(line)) {
      flushBand();
      ordered.push({ ...line, column: 2 });
    } else {
      band.push(line);
    }
  }
  flushBand();
  if (!sawBothColumns) {
    return { lines: tagged, columns: 1 };
  }
  return { lines: ordered, columns: 2, gutter };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function loadCanvasEncoder(uvRoot) {
  try {
    const require = createRequire(path.join(uvRoot, "package.json"));
    const canvas = require("@napi-rs/canvas");
    if (canvas && typeof canvas.createCanvas === "function") return canvas;
  } catch {
    // Optional: PDF.js normally brings @napi-rs/canvas, but PNG remains a
    // fallback when the native module is unavailable.
  }
  return null;
}

function encodeImage(image, canvas) {
  if (canvas && Math.max(image.width, image.height) > 320) {
    try {
      const target = canvas.createCanvas(image.width, image.height);
      const context = target.getContext("2d");
      const imageData = context.createImageData(image.width, image.height);
      imageData.data.set(image.rgba);
      context.putImageData(imageData, 0, 0);
      const jpeg = target.toBuffer("image/jpeg", 82);
      if (jpeg && jpeg.length) return { ext: "jpg", data: jpeg };
    } catch {
      // Fall through to the lossless PNG encoder.
    }
  }
  return {
    ext: "png",
    data: encodePng(image.width, image.height, image.rgba),
  };
}

function paethPredictor(left, above, upperLeft) {
  const estimate = left + above - upperLeft;
  const deltaLeft = Math.abs(estimate - left);
  const deltaAbove = Math.abs(estimate - above);
  const deltaUpperLeft = Math.abs(estimate - upperLeft);
  if (deltaLeft <= deltaAbove && deltaLeft <= deltaUpperLeft) return left;
  if (deltaAbove <= deltaUpperLeft) return above;
  return upperLeft;
}

function encodePng(width, height, rgba) {
  // PDF images are opaque in practice: store RGB (color type 2) instead of
  // RGBA and pick the best PNG row filter to keep page illustrations compact.
  let opaque = true;
  for (let index = 3; index < rgba.length; index += 4) {
    if (rgba[index] !== 255) {
      opaque = false;
      break;
    }
  }
  const channels = opaque ? 3 : 4;
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  if (opaque) {
    for (let pixel = 0, rgbaIndex = 0, out = 0; pixel < width * height; pixel += 1, rgbaIndex += 4, out += 3) {
      pixels[out] = rgba[rgbaIndex];
      pixels[out + 1] = rgba[rgbaIndex + 1];
      pixels[out + 2] = rgba[rgbaIndex + 2];
    }
  } else {
    rgba.copy(pixels);
  }
  const raw = Buffer.alloc((stride + 1) * height);
  const previous = Buffer.alloc(stride);
  const filtered = Buffer.alloc(stride);
  for (let row = 0; row < height; row += 1) {
    const current = pixels.subarray(row * stride, (row + 1) * stride);
    let bestFilter = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    let best = null;
    for (let filter = 0; filter <= 4; filter += 1) {
      let score = 0;
      for (let index = 0; index < stride; index += 1) {
        const left = index >= channels ? current[index - channels] : 0;
        const above = previous[index];
        const upperLeft = index >= channels ? previous[index - channels] : 0;
        let value;
        if (filter === 0) value = current[index];
        else if (filter === 1) value = (current[index] - left) & 0xff;
        else if (filter === 2) value = (current[index] - above) & 0xff;
        else if (filter === 3) value = (current[index] - ((left + above) >> 1)) & 0xff;
        else value = (current[index] - paethPredictor(left, above, upperLeft)) & 0xff;
        filtered[index] = value;
        score += value < 128 ? value : 256 - value;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = filter;
        best = Buffer.from(filtered);
      }
    }
    const offset = row * (stride + 1);
    raw[offset] = bestFilter;
    best.copy(raw, offset + 1);
    previous.set(current);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = opaque ? 2 : 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function imageToRgba(image) {
  const width = Number(image?.width) || 0;
  const height = Number(image?.height) || 0;
  const source = image?.data;
  if (!width || !height || !source || typeof source.length !== "number") {
    return null;
  }
  const kind = Number(image.kind);
  const pixels = width * height;
  if (kind === 3 || (!kind && source.length === pixels * 4)) {
    if (source.length < pixels * 4) return null;
    const rgba = Buffer.alloc(pixels * 4);
    for (let index = 0; index < pixels * 4; index += 1) {
      rgba[index] = source[index];
    }
    return { width, height, rgba };
  }
  if (kind === 2 || (!kind && source.length === pixels * 3)) {
    if (source.length < pixels * 3) return null;
    const rgba = Buffer.alloc(pixels * 4);
    for (let index = 0; index < pixels; index += 1) {
      const input = index * 3;
      const output = index * 4;
      rgba[output] = source[input];
      rgba[output + 1] = source[input + 1];
      rgba[output + 2] = source[input + 2];
      rgba[output + 3] = 255;
    }
    return { width, height, rgba };
  }
  if (kind === 1) {
    const stride = (width + 7) >> 3;
    if (source.length < stride * height) return null;
    const rgba = Buffer.alloc(pixels * 4);
    for (let row = 0; row < height; row += 1) {
      for (let column = 0; column < width; column += 1) {
        const byte = source[row * stride + (column >> 3)];
        const bit = (byte >> (7 - (column & 7))) & 1;
        const value = bit ? 255 : 0;
        const output = (row * width + column) * 4;
        rgba[output] = value;
        rgba[output + 1] = value;
        rgba[output + 2] = value;
        rgba[output + 3] = 255;
      }
    }
    return { width, height, rgba };
  }
  return null;
}

function capImageSize(image, max = 1400) {
  if (image.width <= max && image.height <= max) return image;
  const scale = Math.min(max / image.width, max / image.height);
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const rgba = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const sourceRow = Math.min(
      image.height - 1,
      Math.floor(row / scale),
    );
    for (let column = 0; column < width; column += 1) {
      const sourceColumn = Math.min(
        image.width - 1,
        Math.floor(column / scale),
      );
      const input = (sourceRow * image.width + sourceColumn) * 4;
      const output = (row * width + column) * 4;
      rgba[output] = image.rgba[input];
      rgba[output + 1] = image.rgba[input + 1];
      rgba[output + 2] = image.rgba[input + 2];
      rgba[output + 3] = image.rgba[input + 3];
    }
  }
  return { width, height, rgba };
}

function namedImageStore(page, objId) {
  return objId.startsWith("g_") && page.commonObjs ? page.commonObjs : page.objs;
}

// PDF.js resolves image XObjects in the worker asynchronously after the
// operator list arrives. Large/Flate-compressed images are therefore not in
// `page.objs` yet when the list returns; use the callback form of `get` (or
// the synchronous getter when already resolved) to wait for them.
function waitForNamedImage(page, objId, timeoutMs = 15_000) {
  const store = namedImageStore(page, objId);
  if (!store || typeof store.get !== "function") return Promise.resolve(null);
  try {
    if (typeof store.has !== "function" || store.has(objId)) {
      const value = store.get(objId);
      if (value) return Promise.resolve(value);
    }
  } catch {
    // Not resolved yet: fall through to the callback API.
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value || null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      const value = store.get(objId, (data) => finish(data));
      if (value !== null && value !== undefined) finish(value);
    } catch {
      finish(null);
    }
  });
}

function cropRgba(image, x0, y0, x1, y1) {
  const width = x1 - x0;
  const height = y1 - y0;
  const rgba = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const from = ((y0 + row) * image.width + x0) * 4;
    image.rgba.copy(rgba, row * width * 4, from, from + width * 4);
  }
  return { width, height, rgba };
}

function detectIllustrationRegions(image) {
  const { width, height, rgba } = image;
  const cell = Math.max(8, Math.round(Math.max(width, height) / 90));
  const columns = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const active = new Uint8Array(columns * rows);
  const topSkip = height * 0.13;
  const bottomSkip = height * 0.97;
  for (let gy = 0; gy < rows; gy += 1) {
    const y0 = gy * cell;
    const y1 = Math.min(height, y0 + cell);
    if (y1 <= topSkip || y0 >= bottomSkip) continue;
    for (let gx = 0; gx < columns; gx += 1) {
      const x0 = gx * cell;
      const x1 = Math.min(width, x0 + cell);
      let ink = 0;
      let total = 0;
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const index = (y * width + x) * 4;
          const red = rgba[index];
          const green = rgba[index + 1];
          const blue = rgba[index + 2];
          const maximum = Math.max(red, green, blue);
          const minimum = Math.min(red, green, blue);
          total += 1;
          if (minimum < 215 || (maximum - minimum > 35 && minimum < 235)) {
            ink += 1;
          }
        }
      }
      if (total && ink / total >= 0.12) active[gy * columns + gx] = 1;
    }
  }
  const radius = 2;
  const dilated = new Uint8Array(active.length);
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      if (!active[y * columns + x]) continue;
      for (let dy = -radius; dy <= radius; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= rows) continue;
        for (let dx = -radius; dx <= radius; dx += 1) {
          const xx = x + dx;
          if (xx >= 0 && xx < columns) dilated[yy * columns + xx] = 1;
        }
      }
    }
  }
  const seen = new Uint8Array(active.length);
  const queue = new Int32Array(columns * rows);
  const regions = [];
  for (let start = 0; start < active.length; start += 1) {
    if (!dilated[start] || seen[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    let minGx = columns;
    let maxGx = -1;
    let minGy = rows;
    let maxGy = -1;
    let activeCount = 0;
    while (head < tail) {
      const index = queue[head++];
      const cy = Math.floor(index / columns);
      const cx = index - cy * columns;
      if (active[index]) {
        activeCount += 1;
        if (cx < minGx) minGx = cx;
        if (cx > maxGx) maxGx = cx;
        if (cy < minGy) minGy = cy;
        if (cy > maxGy) maxGy = cy;
      }
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = cy + dy;
        if (yy < 0 || yy >= rows) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = cx + dx;
          if (xx < 0 || xx >= columns) continue;
          const next = yy * columns + xx;
          if (dilated[next] && !seen[next]) {
            seen[next] = 1;
            queue[tail++] = next;
          }
        }
      }
    }
    if (activeCount < 6 || minGx > maxGx) continue;
    const padding = Math.max(4, Math.round(cell * 0.6));
    const x0 = Math.max(0, minGx * cell - padding);
    const y0 = Math.max(0, minGy * cell - padding);
    const x1 = Math.min(width, (maxGx + 1) * cell + padding);
    const y1 = Math.min(height, (maxGy + 1) * cell + padding);
    const boxWidth = x1 - x0;
    const boxHeight = y1 - y0;
    const area = (boxWidth * boxHeight) / (width * height);
    if (boxWidth < width * 0.07 || boxHeight < height * 0.07 || area < 0.025) {
      continue;
    }
    regions.push({ x0, y0, x1, y1 });
  }
  regions.sort((left, right) => left.y0 - right.y0 || left.x0 - right.x0);
  return regions;
}

function mapRegionBounds(region, width, height, imageBounds) {
  const [bx0, by0, bx1, by1] = imageBounds;
  const scaleX = (bx1 - bx0) / width;
  const scaleY = (by1 - by0) / height;
  return [
    bx0 + region.x0 * scaleX,
    by0 + region.y0 * scaleY,
    bx0 + region.x1 * scaleX,
    by0 + region.y1 * scaleY,
  ];
}

async function extractPageImages(
  pdfjs,
  page,
  viewport,
  pageNumber,
  { keepFullPage = false, canvas = null } = {},
) {
  const ops = await page.getOperatorList();
  const { fnArray, argsArray } = ops;
  const images = [];
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const pageArea = Math.max(1, viewport.width * viewport.height);
  const namedImages = new Map();
  const pendingIds = new Set();
  for (let index = 0; index < fnArray.length; index += 1) {
    if (fnArray[index] !== pdfjs.OPS.paintImageXObject) continue;
    const objId = argsArray[index]?.[0];
    if (typeof objId === "string") pendingIds.add(objId);
  }
  await Promise.all(
    [...pendingIds].map(async (objId) => {
      const image = await waitForNamedImage(page, objId);
      if (image) namedImages.set(objId, image);
    }),
  );
  const getObject = (objId) => namedImages.get(objId) || null;
  const addImage = (image) => {
    const converted = imageToRgba(image);
    if (!converted) return;
    const matrix = pdfjs.Util.transform(viewport.transform, ctm);
    const corners = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ].map(([x, y]) => [
      x * matrix[0] + y * matrix[2] + matrix[4],
      x * matrix[1] + y * matrix[3] + matrix[5],
    ]);
    const bounds = bboxOf(corners);
    const displayWidth = bounds.x1 - bounds.x0;
    const displayHeight = bounds.bottom - bounds.top;
    if (displayWidth < 24 || displayHeight < 24) return;
    const fullPage =
      displayWidth * displayHeight >= pageArea * 0.85 &&
      displayWidth >= viewport.width * 0.8 &&
      displayHeight >= viewport.height * 0.8;
    const normalizedBounds = normalizeBounds(bounds, viewport.width, viewport.height);
    const capped = capImageSize(converted);
    if (fullPage && !keepFullPage) {
      // Dense text pages use the full-page image as a paper/artwork background
      // with the text overlaid separately. Extract its illustration regions
      // instead of dropping the page artwork or duplicating the whole page.
      for (const region of detectIllustrationRegions(capped)) {
        const cropped = cropRgba(capped, region.x0, region.y0, region.x1, region.y1);
        const encoded = encodeImage(cropped, canvas);
        const relativePath = `images/page-${pageNumber}-img-${images.length + 1}.${encoded.ext}`;
        images.push({
          relativePath,
          data: encoded.data,
          bbox: mapRegionBounds(region, capped.width, capped.height, normalizedBounds),
          cropped: true,
        });
      }
      return;
    }
    const encoded = encodeImage(capped, canvas);
    const relativePath = `images/page-${pageNumber}-img-${images.length + 1}.${encoded.ext}`;
    images.push({
      relativePath,
      data: encoded.data,
      bbox: normalizedBounds,
      fullPage,
    });
  };
  for (let index = 0; index < fnArray.length; index += 1) {
    const fn = fnArray[index];
    const args = argsArray[index] || [];
    if (fn === pdfjs.OPS.save) {
      stack.push(ctm.slice());
    } else if (fn === pdfjs.OPS.restore) {
      ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    } else if (fn === pdfjs.OPS.transform) {
      ctm = pdfjs.Util.transform(ctm, args);
    } else if (fn === pdfjs.OPS.paintImageXObject) {
      const image = typeof args[0] === "string" ? getObject(args[0]) : args[0];
      if (image && typeof image === "object") addImage(image);
    } else if (fn === pdfjs.OPS.paintInlineImageXObject) {
      if (args[0] && typeof args[0] === "object") addImage(args[0]);
    }
  }
  return images;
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

function isHeadingCandidate(line, bodySize) {
  const text = line.text.trim();
  if (!text || text.length > 100) return false;
  const ratio = line.fontSize / Math.max(1, bodySize);
  if (ratio < 1.18) return false;
  if (/[=<>≤≥≈∑∫√∞±^_{}\\]/.test(text)) return false;
  let letters = 0;
  let digits = 0;
  let symbols = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    if (/\p{L}/u.test(ch)) letters += 1;
    else if (/\d/.test(ch)) digits += 1;
    else symbols += 1;
  }
  const visible = letters + digits + symbols;
  if (letters < 2) return false;
  if (letters / Math.max(1, visible) < 0.55) return false;
  if (/^[\d\s.,;:!?()[\]\-–—]+$/.test(text)) return false;
  if (/[a-z]/.test(text[0])) return false;
  if (/\p{L}\.\p{L}/u.test(text)) return false;
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length >= 3) {
    const shortTokens = tokens.filter(
      (token) => token.replace(/[^\p{L}\p{N}]/gu, "").length <= 2,
    ).length;
    if (shortTokens / tokens.length >= 0.5) return false;
    const lowercaseWords = tokens.filter((token) => /^[a-z]/.test(token)).length;
    if (lowercaseWords / tokens.length >= 0.6) return false;
  }
  if (tokens.some((token) => /^[B-HJ-Z]$/.test(token))) {
    return false;
  }
  if (tokens.length === 1) {
    const token = tokens[0].replace(/[^\p{L}\p{N}]/gu, "");
    if (token.length < 3) return false;
    if (/^[A-Z]{1,3}$/.test(token)) return false;
  }
  if (/[,;:，；：、]$/.test(text.replace(/[*＊]+$/, ""))) return false;
  return true;
}

function assignHeadingLevels(pages, bodySize) {
  const candidates = [];
  for (const page of pages) {
    for (const line of page.lines) {
      line.headingLevel = 0;
      if (isHeadingCandidate(line, bodySize)) candidates.push(line);
    }
  }
  if (!candidates.length) return;
  const keyOf = (line) => Math.round(line.fontSize * 2) / 2;
  const sizeKeys = [...new Set(candidates.map(keyOf))].sort((a, b) => b - a);
  const singleTier = sizeKeys.length === 1;
  for (const line of candidates) {
    if (singleTier) {
      line.headingLevel = line.fontSize / Math.max(1, bodySize) >= 1.6 ? 1 : 2;
      continue;
    }
    const index = sizeKeys.indexOf(keyOf(line));
    line.headingLevel = Math.min(3, Math.max(1, index + 1));
  }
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

function escapeMarkdownPlainStart(text) {
  // PDF text can start with characters Markdown would treat as block syntax
  // (e.g. Python comments `# ...` in code-heavy books). Escape only the
  // leading marker; the renderer unescapes it back to the original text.
  if (/^#{1,6}\s/.test(text)) return `\\${text}`;
  if (text.startsWith(">")) return `\\${text}`;
  if (/^[-+*]\s/.test(text)) return `\\${text}`;
  if (/^\d+[.、]\s/.test(text)) return text.replace(/^(\d+)([.、])/, "$1\\$2");
  return text;
}

function blocksForPage(page) {
  const layers = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    layers.push(current);
    current = null;
  };
  for (const line of page.lines) {
    const level = line.headingLevel || 0;
    if (level > 0) {
      if (current && current.headingLevel === level) {
        const previous = current.lines[current.lines.length - 1];
        if (
          previous.column === line.column &&
          line.top - previous.bottom <= Math.max(previous.fontSize, line.fontSize) * 0.8
        ) {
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
    const columnChanged = previous.column !== line.column;
    if (columnChanged || gap > size * 0.75 || sizeChanged || indented) {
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
  onPartial,
}) {
  if (signal?.aborted) {
    throw new NativeExtractError("已取消", { code: "canceled" });
  }
  const pdfjs = await loadPdfjs(uvRoot);
  const canvasEncoder = loadCanvasEncoder(uvRoot);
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
    const partialLines = [];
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
      const rawTextChars = [...lines.map((line) => line.text).join("")].filter(
        (ch) => !/\s/.test(ch),
      ).length;
      const images = await extractPageImages(pdfjs, page, viewport, pageNumber, {
        keepFullPage: rawTextChars < FULL_PAGE_IMAGE_TEXT_LIMIT,
        canvas: canvasEncoder,
      });
      pagesData.push({
        pageNumber,
        width: viewport.width,
        height: viewport.height,
        lines,
        images,
      });
      if (onPartial) {
        partialLines.push(
          `<!--page:${pageNumber}-->\n${lines.map((line) => line.text).join("\n")}`,
        );
        if ((index + 1) % 15 === 0 || index + 1 === pageNumbers.length) {
          try {
            onPartial({
              markdown: partialLines.join("\n\n"),
              pages: index + 1,
              total: pageNumbers.length,
            });
          } catch {
            /* progress preview must never fail extraction */
          }
        }
      }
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
      const ordered = orderLinesByColumns(page.lines, page.width);
      page.lines = ordered.lines;
      page.columns = ordered.columns;
    }

    const bodySize = weightedBodySize(pagesData);
    assignHeadingLevels(pagesData, bodySize);
    const content = [];
    const blocks = [];
    const imageFiles = [];
    let imagesCount = 0;
    let markdown = "";
    let pagesWithText = 0;
    let textChars = 0;
    for (const page of pagesData) {
      const pageBlocks = blocksForPage(page).filter(
        (block) => block.text.trim().length > 0,
      );
      const pageImages = [...(page.images || [])].sort(
        (a, b) => a.bbox[1] - b.bbox[1],
      );
      if (!pageBlocks.length && !pageImages.length) continue;

      const entries = [];
      for (const block of pageBlocks) {
        entries.push({ kind: "text", top: block.bbox[1], seq: entries.length, block });
      }
      for (const image of pageImages) {
        entries.push({ kind: "image", top: image.bbox[1], seq: entries.length, image });
      }
      const croppedPageImages = pageImages.some((image) => image.cropped);
      if ((page.columns || 1) >= 2 || croppedPageImages) {
        // Multi-column pages and illustrations cropped from a text-page
        // background append figures after the text instead of splitting it.
        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === "text" ? -1 : 1;
          if (a.kind === "image") return a.top - b.top || a.seq - b.seq;
          return a.seq - b.seq;
        });
      } else {
        entries.sort((a, b) => a.top - b.top || a.seq - b.seq);
      }

      if (pageBlocks.length) pagesWithText += 1;
      markdown += `<!--page:${page.pageNumber}-->\n\n`;
      for (const entry of entries) {
        if (entry.kind === "text") {
          const { block } = entry;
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
            markdown += `${escapeMarkdownPlainStart(plainText)}\n\n`;
          }
          continue;
        }
        const { image } = entry;
        content.push({
          type: "image",
          text: "图片",
          img_path: image.relativePath,
          page_idx: page.pageNumber - 1,
          bbox: image.bbox,
        });
        imageFiles.push({ relativePath: image.relativePath, data: image.data });
        imagesCount += 1;
        markdown += `![图片](${image.relativePath})\n\n`;
      }
    }

    const selectedCount = Math.max(1, pageNumbers.length);
    const avgCharsPerBlock = blocks.length ? textChars / blocks.length : 0;
    const minTextChars =
      selectedCount >= 3
        ? Math.max(20, selectedCount * 25)
        : Math.max(12, selectedCount * 6);
    const sufficient =
      textChars >= minTextChars &&
      pagesWithText >= 1 &&
      pagesWithText >= Math.ceil(selectedCount * 0.2) &&
      avgCharsPerBlock >= 15;

    return {
      markdown,
      content,
      images: imageFiles,
      totalPages,
      selectedPages: pageNumbers.length,
      stats: {
        pageCount: totalPages,
        selectedPages: pageNumbers.length,
        pagesWithText,
        textChars,
        blocks: blocks.length,
        headings: blocks.filter((block) => block.headingLevel > 0).length,
        images: imagesCount,
        bodyFontSize: Number(bodySize.toFixed(2)),
        avgCharsPerBlock: Number(avgCharsPerBlock.toFixed(2)),
        minTextChars,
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
