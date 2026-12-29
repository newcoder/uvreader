// Validated text repair operations shared by UV Reader's AI cleanup and
// EbookCraft's extraction repair. Operations only ever touch the exact block
// text they quote; callers apply the returned edits to produce new text.

function normalizeForMatch(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function bigramOverlap(a, b) {
  const left = normalizeForMatch(a);
  const right = normalizeForMatch(b);
  if (!left || !right) return 0;
  if (left.includes(right) || right.includes(left)) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  const counts = new Map();
  for (let index = 0; index < left.length - 1; index += 1) {
    const gram = left.slice(index, index + 2);
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  let leftTotal = 0;
  let rightTotal = 0;
  let overlap = 0;
  for (const count of counts.values()) leftTotal += count;
  const rightCounts = new Map();
  for (let index = 0; index < right.length - 1; index += 1) {
    const gram = right.slice(index, index + 2);
    if (!rightCounts.has(gram)) rightCounts.set(gram, 0);
    if (counts.has(gram) && rightCounts.get(gram) < counts.get(gram)) {
      rightCounts.set(gram, rightCounts.get(gram) + 1);
      overlap += 1;
    }
  }
  for (let index = 0; index < right.length - 1; index += 1) rightTotal += 1;
  return (2 * overlap) / Math.max(1, leftTotal + rightTotal);
}

function locateInBlock(block, indexInBlock) {
  let remaining = Math.max(0, indexInBlock);
  for (let index = 0; index < block.lines.length; index += 1) {
    const line = block.lines[index];
    const limit = line.text.length;
    if (remaining <= limit || index === block.lines.length - 1) {
      return line.start + Math.min(remaining, limit);
    }
    remaining -= limit + 1;
  }
  return block.lines[0]?.start || 0;
}

function blockSpan(block) {
  const first = block.lines[0];
  const last = block.lines[block.lines.length - 1];
  return {
    start: first?.start || 0,
    end: (last?.start || 0) + (last?.text.length || 0),
  };
}

function stripListMarker(text) {
  return String(text || "")
    .replace(/^\s*(?:[-+*]|\d{1,4}[.、)）])\s+/, "")
    .trim();
}

function validTableMarkdown(markdown) {
  const lines = String(markdown || "").trim().split(/\r?\n/);
  if (lines.length < 3) return false;
  if (!lines.every((line) => /^\s*\|.*\|\s*$/.test(line))) return false;
  if (!/^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(lines[1])) return false;
  const cells = lines.map((line) => line.trim().slice(1, -1).split("|").map((cell) => cell.trim()));
  return cells.every((row) => row.length === cells[0].length) && cells.flat().some(Boolean);
}

export function applyOperation(op, block, edits, warnings = []) {
  if (!op || typeof op !== "object") return { rejected: true };
  const kind = String(op.op || "").trim();
  const reject = (reason) => {
    if (warnings.length < 20) warnings.push(`已丢弃无效修复操作（${kind}）：${reason}`);
    return { rejected: true };
  };
  const blockText = block.text;
  const quoteOf = () => {
    const quote = typeof op.quote === "string" ? op.quote : "";
    const trimmed = quote.trim();
    let found = quote ? blockText.indexOf(quote) : -1;
    let matched = quote;
    if (found < 0 && trimmed) {
      found = blockText.indexOf(trimmed);
      matched = trimmed;
    }
    return found >= 0 ? { found, matched } : null;
  };

  if (kind === "replace_text") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    if (typeof op.replacement !== "string") return reject("replacement 必须是字符串");
    const replacement = op.replacement;
    if (replacement === hit.matched) return reject("replacement 与原文相同");
    // eslint-disable-next-line no-control-regex -- intentional control-char check
    if (!replacement.trim() && /[^\s\u0000-\u001f]/.test(hit.matched)) {
      return reject("不能用空字符串删除正常正文");
    }
    if (replacement.length > hit.matched.length * 4 + 120) return reject("replacement 长度异常");
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement });
    return { rejected: false };
  }

  if (kind === "set_heading") {
    const level = Number(op.level);
    if (!Number.isInteger(level) || level < 1 || level > 6) return reject("level 必须是 1-6");
    const title = String(op.title || "").replace(/\s+/g, " ").trim();
    if (!title || title.length > 160) return reject("标题为空或过长");
    const plainBlock = blockText.replace(/^#{1,6}\s+/, "").trim();
    const similarity = bigramOverlap(plainBlock, title);
    if (similarity < 0.5) return reject("新标题与原文差异过大");
    const span = blockSpan(block);
    edits.push({ start: span.start, end: span.end, replacement: `${"#".repeat(level)} ${title}` });
    return { rejected: false };
  }

  if (kind === "format_list") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    if (!Array.isArray(op.items) || !op.items.length || op.items.length > 80) return reject("items 无效");
    const sourceNorm = normalizeForMatch(hit.matched);
    const items = op.items.map((item) => String(item ?? "").replace(/\s+/g, " ").trim());
    if (items.some((item) => !item || item.length > 500)) return reject("列表项为空或过长");
    let cursor = 0;
    for (const item of items) {
      const normalized = normalizeForMatch(stripListMarker(item));
      if (!normalized || !sourceNorm.includes(normalized)) return reject("列表项内容不在原文中");
      const at = sourceNorm.indexOf(normalized, cursor);
      if (at < 0) return reject("列表项顺序或内容与原文不符");
      cursor = at + normalized.length;
    }
    const ordered = op.ordered === true;
    const replacement = items
      .map((item, index) => `${ordered ? `${index + 1}.` : "-"} ${stripListMarker(item)}`)
      .join("\n");
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement });
    return { rejected: false };
  }

  if (kind === "format_table") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    const markdown = String(op.markdown || "").trim();
    if (!validTableMarkdown(markdown)) return reject("Markdown 表格结构无效");
    const rows = markdown
      .split(/\r?\n/)
      .map((line) => line.trim().slice(1, -1).split("|").map((cell) => cell.trim()))
      .filter((_row, index) => index !== 1);
    const sourceNorm = normalizeForMatch(hit.matched);
    let cursor = 0;
    for (const row of rows) {
      for (const cell of row) {
        const normalized = normalizeForMatch(cell);
        if (!normalized) continue;
        const at = sourceNorm.indexOf(normalized, cursor);
        if (at < 0) return reject("表格单元格内容/顺序与原文不符");
        cursor = at + normalized.length;
      }
    }
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement: markdown });
    return { rejected: false };
  }

  if (kind === "format_formula") {
    const hit = quoteOf();
    if (!hit) return reject("quote 不是文本块原文的连续精确片段");
    const latex = String(op.latex || "").trim();
    if (!latex || latex.length > 4000) return reject("latex 为空或过长");
    if (latex.includes("$$")) return reject("latex 不能包含 $$ 定界符");
    const display = op.display === true;
    const replacement = display ? `$$${latex}$$` : `$${latex}$`;
    const start = locateInBlock(block, hit.found);
    edits.push({ start, end: start + hit.matched.length, replacement });
    return { rejected: false };
  }

  return reject("未知操作类型");
}

export function applyRepairEdits(source, edits, { warnings = [] } = {}) {
  const sorted = [...(Array.isArray(edits) ? edits : [])].sort(
    (a, b) => b.start - a.start || b.end - a.end,
  );
  const accepted = [];
  let rejected = 0;
  let lastStart = Infinity;
  for (const edit of sorted) {
    if (edit.end > lastStart) {
      rejected += 1;
      if (warnings.length < 30) warnings.push("已丢弃相互重叠的修复操作");
      continue;
    }
    accepted.push(edit);
    lastStart = edit.start;
  }
  let text = String(source ?? "");
  for (const edit of accepted) {
    text = `${text.slice(0, edit.start)}${edit.replacement}${text.slice(edit.end)}`;
  }
  return { text, applied: accepted.length, rejected };
}
