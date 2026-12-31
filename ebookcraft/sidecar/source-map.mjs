// Build the source-page map for a polished Markdown file.
//
// Two modes:
// - page markers (`<!--page:N printed:P-->`) are present: match blocks within
//   the page; images/tables by page order.
// - no page markers: align blocks globally by normalized text, with image
//   basename and table page/order fallbacks.
//
// The result is page-grouped source text; every block carries the Markdown
// byte offset so the editor can jump to it.

const PUNCT = /[\s，。！？、；：“”‘’（）《》〈〉…—·,.!?;:'"()[\]{}<>/\\|`~@#$%^&*+=_\-]/g;

function normalize(value) {
  return String(value || "")
    .replace(/<sup>[\s\S]*?<\/sup>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(PUNCT, "")
    .toLowerCase();
}

function dice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = new Map();
  for (let i = 0; i < a.length - 1; i += 1) {
    const gram = a.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  let hit = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const gram = b.slice(i, i + 2);
    const count = grams.get(gram) || 0;
    if (count) {
      hit += 1;
      grams.set(gram, count - 1);
    }
  }
  return (2 * hit) / Math.max(1, a.length - 1 + b.length - 1);
}

function splitMarkdownBlocks(markdown) {
  const blocks = [];
  let position = 0;
  for (const match of markdown.matchAll(/\r?\n\s*\r?\n/g)) {
    const text = markdown.slice(position, match.index);
    if (text.trim()) blocks.push({ start: position, text });
    position = match.index + match[0].length;
  }
  if (position < markdown.length && markdown.slice(position).trim()) {
    blocks.push({ start: position, text: markdown.slice(position) });
  }
  return blocks;
}

function sourcePageBuckets(content) {
  const buckets = new Map();
  for (const item of content) {
    if (!Number.isInteger(item.page_idx)) continue;
    if (!buckets.has(item.page_idx)) buckets.set(item.page_idx, []);
    buckets.get(item.page_idx).push(item);
  }
  return buckets;
}

function sourceTableItems(content) {
  return content
    .filter((item) => item.type === "table")
    .map((item, index) => ({ index, page: Number(item.page_idx) || 0, bbox: item.bbox || null }));
}

function imageBasename(value) {
  return String(value || "").split(/[\\/]/).pop();
}

function imageLookup(content) {
  const map = new Map();
  for (const item of content) {
    if (item.type !== "image" || !item.img_path) continue;
    map.set(imageBasename(item.img_path), item);
  }
  return map;
}

function isTableBlock(text) {
  return /^\s*\|/.test(text);
}

function imageInBlock(text) {
  return /!\[[^\]]*\]\(([^)]+)\)/.exec(text);
}

function pageMarkerMode(markdown, content) {
  const markers = [...markdown.matchAll(/<!--\s*page:(\d+)(?:\s+printed:(\d+))?\s*-->/g)];
  const buckets = sourcePageBuckets(content);
  const blocks = [];
  let unmatched = 0;
  let images = 0;
  let tables = 0;

  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index];
    const next = markers[index + 1]?.index ?? markdown.length;
    const pageNumber = Number(marker[1]);
    const printed = Number(marker[2]) || 0;
    const page = pageNumber - 1;
    const source = buckets.get(page) || [];
    const texts = source.filter((item) => (
      ["text", "header", "aside_text", "page_footnote", "index", "equation"].includes(item.type)
      && item.text?.trim()
    ));
    const sourceImages = source.filter((item) => item.type === "image" || item.type === "chart");
    const sourceTables = source.filter((item) => item.type === "table");
    let imageCursor = 0;
    let tableCursor = 0;

    const bodyStart = marker.index + marker[0].length;
    const bodyEnd = next;
    const pageBlocks = [];
    let cursor = bodyStart;
    for (const match of markdown.slice(bodyStart, bodyEnd).matchAll(/\r?\n\s*\r?\n/g)) {
      const end = bodyStart + match.index;
      const text = markdown.slice(cursor, end);
      if (text.trim()) pageBlocks.push({ start: cursor, text });
      cursor = end + match[0].length;
    }
    if (cursor < bodyEnd) {
      const text = markdown.slice(cursor, bodyEnd);
      if (text.trim()) pageBlocks.push({ start: cursor, text });
    }
    for (const { start, text } of pageBlocks) {

      if (isTableBlock(text) && sourceTables[tableCursor]) {
        const table = sourceTables[tableCursor++];
        blocks.push({
          mdStart: start,
          kind: "table",
          page: pageNumber,
          printed,
          bbox: table.bbox || null,
          score: 1,
          text: "表格",
          srcType: "table",
        });
        tables += 1;
        continue;
      }
      const image = imageInBlock(text);
      if (image) {
        const item = sourceImages[imageCursor];
        if (item) {
          imageCursor += 1;
          blocks.push({
            mdStart: start,
            kind: "image",
            page: pageNumber,
            printed,
            bbox: item.bbox || null,
            score: 1,
            text: "图片",
            srcType: "image",
          });
          images += 1;
        }
        continue;
      }
      const norm = normalize(text);
      if (norm.length < 4) continue;
      let best = null;
      for (const item of texts) {
        const srcNorm = normalize(item.text);
        let score = 0;
        if (srcNorm === norm) score = 1;
        else if (srcNorm.includes(norm) || norm.includes(srcNorm)) {
          score = 0.84 + 0.14 * Math.min(1, Math.min(srcNorm.length, norm.length) / Math.max(srcNorm.length, norm.length));
        } else {
          score = dice(srcNorm, norm);
        }
        if (score > (best?.score || 0)) best = { item, score };
      }
      if (best && best.score >= 0.64) {
        blocks.push({
          mdStart: start,
          kind: /^\s*#/.test(text) ? "heading" : "text",
          page: pageNumber,
          printed,
          bbox: best.item.bbox || null,
          score: Number(best.score.toFixed(3)),
          text: best.item.text,
          srcType: best.item.type,
        });
      } else {
        unmatched += 1;
      }
    }
  }

  return {
    blocks,
    stats: { images, tables, unmatched, mapped: blocks.length, mdBlocks: blocks.length + unmatched },
    pages: Math.max(0, ...[...buckets.keys()].map((page) => page + 1)),
  };
}

function textMode(markdown, content) {
  const mdBlocks = splitMarkdownBlocks(markdown);
  const sourceBlocks = [];
  for (const [index, item] of content.entries()) {
    if (["page_number", "footer", "image", "table"].includes(item.type || "")) continue;
    if (!item.text || !item.text.trim()) continue;
    sourceBlocks.push({
      index,
      type: item.type,
      text: item.text,
      norm: normalize(item.text),
      page: Number(item.page_idx) || 0,
      bbox: item.bbox || null,
    });
  }
  const exactMap = new Map();
  const bigramIndex = new Map();
  for (let index = 0; index < sourceBlocks.length; index += 1) {
    const src = sourceBlocks[index];
    if (!src.norm) continue;
    if (!exactMap.has(src.norm)) exactMap.set(src.norm, []);
    exactMap.get(src.norm).push(index);
    for (let i = 0; i < src.norm.length - 1; i += 1) {
      const gram = src.norm.slice(i, i + 2);
      if (!bigramIndex.has(gram)) bigramIndex.set(gram, []);
      bigramIndex.get(gram).push(index);
    }
  }
  const images = imageLookup(content);
  const tables = sourceTableItems(content);
  const used = new Set();
  const usedTables = new Set();
  const blocks = [];
  let unmatched = 0;
  let imageCount = 0;
  let tableCount = 0;
  let lastPage = 0;

  const candidatesFor = (norm) => {
    const scores = new Map();
    for (let i = 0; i < Math.min(12, norm.length - 1); i += 1) {
      const gram = norm.slice(i, i + 2);
      for (const index of bigramIndex.get(gram) || []) {
        scores.set(index, (scores.get(index) || 0) + 1);
      }
    }
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([index]) => index);
  };

  for (const block of mdBlocks) {
    const image = imageInBlock(block.text);
    if (image) {
      const item = images.get(imageBasename(decodeURIComponent(image[1])));
      if (item) {
        blocks.push({
          mdStart: block.start,
          kind: "image",
          page: (Number(item.page_idx) || 0) + 1,
          printed: 0,
          bbox: item.bbox || null,
          score: 1,
          text: "图片",
          srcType: "image",
        });
        imageCount += 1;
      }
      continue;
    }
    const norm = normalize(block.text);
    if (norm.length < 4) continue;
    let best = null;
    let matchKind = "fuzzy";
    const exact = exactMap.get(norm) || [];
    if (exact.length) {
      const index = exact.find((candidate) => !used.has(candidate)) ?? exact[0];
      best = { index, score: 1 };
      matchKind = "exact";
    } else {
      for (const index of candidatesFor(norm)) {
        const src = sourceBlocks[index];
        if (!src || used.has(index)) continue;
        let score = 0;
        if (src.norm.includes(norm) || norm.includes(src.norm)) {
          score = 0.84 + 0.14 * Math.min(1, Math.min(src.norm.length, norm.length) / Math.max(src.norm.length, norm.length));
          matchKind = "contains";
        } else {
          score = dice(src.norm, norm);
          matchKind = "fuzzy";
        }
        if (score > (best?.score || 0)) best = { index, score };
      }
    }
    if (best && best.score >= 0.64) {
      const src = sourceBlocks[best.index];
      used.add(best.index);
      lastPage = src.page + 1;
      blocks.push({
        mdStart: block.start,
        kind: /^\s*#/.test(block.text) ? "heading" : "text",
        page: src.page + 1,
        printed: 0,
        bbox: src.bbox,
        score: Number(best.score.toFixed(3)),
        text: src.text,
        srcType: src.type,
      });
      continue;
    }
    if (isTableBlock(block.text)) {
      let table = null;
      for (const item of tables) {
        if (usedTables.has(item.index)) continue;
        const itemPage = item.page + 1;
        if (!table || Math.abs(itemPage - lastPage) < Math.abs(table.page + 1 - lastPage)) table = item;
      }
      if (table) {
        usedTables.add(table.index);
        blocks.push({
          mdStart: block.start,
          kind: "table",
          page: table.page + 1,
          printed: 0,
          bbox: table.bbox,
          score: 1,
          text: "表格",
          srcType: "table",
        });
        tableCount += 1;
        continue;
      }
    }
    unmatched += 1;
  }

  return {
    blocks,
    stats: {
      images: imageCount,
      tables: tableCount,
      unmatched,
      mapped: blocks.length,
      mdBlocks: mdBlocks.length,
      exact: blocks.filter((block) => block.score === 1 && block.kind === "text").length,
    },
    pages: Math.max(0, ...content.map((item) => (Number(item.page_idx) || 0) + 1)),
  };
}

function groupBlocks(blocks) {
  const groups = [];
  for (const block of blocks) {
    let group = groups[groups.length - 1];
    if (!group || group.page !== block.page || group.printed !== block.printed) {
      group = { page: block.page, printed: block.printed, blocks: [] };
      groups.push(group);
    }
    group.blocks.push(block);
  }
  return groups;
}

function utf8OffsetMapper(markdown) {
  const value = String(markdown || "");
  let lastIndex = 0;
  let lastBytes = 0;
  return (index) => {
    const target = Math.max(0, Math.min(value.length, Number(index) || 0));
    if (target < lastIndex) return Buffer.byteLength(value.slice(0, target), "utf8");
    lastBytes += Buffer.byteLength(value.slice(lastIndex, target), "utf8");
    lastIndex = target;
    return lastBytes;
  };
}

export function buildSourceMap({
  markdown = "",
  content = [],
  pdfPath = "",
  contentListPath = "",
  markdownPath = "",
} = {}) {
  const pageMode = /<!--\s*page:\d+(?:\s+printed:\d+)?\s*-->/.test(markdown);
  const result = pageMode ? pageMarkerMode(markdown, content) : textMode(markdown, content);
  // JS string indices are UTF-16 code units; the app/editor works with UTF-8
  // byte offsets. Convert before grouping/serialization.
  const toByteOffset = utf8OffsetMapper(markdown);
  for (const block of result.blocks) {
    block.mdStart = toByteOffset(block.mdStart);
  }
  const groups = groupBlocks(result.blocks);
  const total = Math.max(1, result.stats.mdBlocks || (result.stats.mapped + result.stats.unmatched));
  return {
    mode: pageMode ? "page-markers" : "text",
    offsetEncoding: "utf8",
    pdfPath,
    contentListPath,
    markdownPath,
    pages: result.pages,
    stats: {
      ...result.stats,
      coverage: Number((result.stats.mapped / total).toFixed(3)),
    },
    groups,
  };
}
