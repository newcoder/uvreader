// Normalize MinerU/pdf_tool Markdown before preview and EPUB packaging.
//
// pdf_tool drops MinerU chapter-title header blocks, emits display equations
// without `$` delimiters, and leaves OCR fragments classified as page
// footnotes as blockquotes. This module repairs those deterministic defects
// using the MinerU content list plus conservative Markdown heuristics.

const CHAPTER_HEADER_RE = /^第\s*([0-9０-９]{1,3})\s*[章童]\s*(.*)$/;
const PART_HEADING_RE = /^第\s*([0-9０-９]{1,3})\s*部分\s*(.*)$/;
const APPENDIX_HEADER_RE = /^附\s*录\s*(.*)$/;
const FRONT_HEADER_RE = /^(序|前言|译者的話|译者的话|自序|译后记)$/;
const SECTION_HEADING_RE =
  /^([0-9]{1,3}|[A-Z])\s*\.\s*([0-9]{1,3})((?:\s*\.\s*[0-9]{1,3}){0,2})\s*(.*)$/;
const EXERCISE_HEADING_RE =
  /^(?:\\?\*+\s*)?(?:习题|匀题|题|例题)\s*[0-9A-Za-z]|^第\s*[0-9０-９]{1,3}\s*章?\s*补充习题|^补充习题/;

function asciiDigits(value) {
  return String(value || "").replace(/[０-９]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0xfee0),
  );
}

function collapseWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function collapseCjkSpaces(value) {
  return collapseWhitespace(value).replace(
    /(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g,
    "",
  );
}

function cleanHeadingTitle(value) {
  return collapseWhitespace(String(value || "").replace(/\s+#+\s*$/, ""));
}

export function wrapMineruEquationBlocks(markdown, content) {
  const equations = new Map();
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== "object") continue;
    if (block.type !== "equation" && block.type !== "interline_equation") continue;
    const original = String(block.text ?? block.content ?? "").trim();
    if (!original) continue;
    let text = original;
    if (text.includes("$")) {
      const dollarCount = (text.match(/\$/g) || []).length;
      if (dollarCount !== 2 || !/\\tag\{[^}]*\}/.test(text)) continue;
      text = text.replace(/\$/g, "").trim();
      if (!text) continue;
    }
    equations.set(original, text);
  }
  if (!equations.size) return markdown;
  const source = String(markdown ?? "");
  if (!source) return source;
  let changed = false;
  const parts = source.replace(/\r\n?/g, "\n").split(/(\n{2,})/);
  const wrapped = parts.map((part) => {
    if (!part.trim()) return part;
    const trimmed = part.trim();
    const equation = equations.get(trimmed);
    if (equation === undefined) return part;
    changed = true;
    return `$$\n${equation}\n$$`;
  });
  return changed ? wrapped.join("") : source;
}

function collectMineruMetadata(content) {
  const chapters = new Map();
  const chapterVariants = new Map();
  const front = new Map();
  const appendixVariants = new Map();
  let appendixPage = null;
  let maxChapter = 0;
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || block.type !== "header") continue;
    const raw = collapseWhitespace(block.text);
    if (!raw) continue;
    const page = Number.isInteger(block.page_idx) ? block.page_idx : null;
    const compact = raw.replace(/\s+/g, "");
    const frontMatch = FRONT_HEADER_RE.exec(compact);
    if (frontMatch) {
      const title = frontMatch[1].replace("译者的話", "译者的话");
      const previous = front.get(title);
      if (!previous || (page !== null && (previous.page === null || page < previous.page))) {
        front.set(title, { title, page });
      }
      continue;
    }
    if (/^附录/.test(compact)) {
      const body = collapseCjkSpaces(raw.replace(APPENDIX_HEADER_RE, "$1"));
      const title = body ? `附录 ${body}` : "附录";
      const key = title.replace(/\s+/g, "");
      const item = appendixVariants.get(key) || { title, count: 0, page: null };
      item.count += 1;
      if (page !== null && (item.page === null || page < item.page)) item.page = page;
      appendixVariants.set(key, item);
      if (page !== null && (appendixPage === null || page < appendixPage)) appendixPage = page;
      continue;
    }
    const chapterMatch = CHAPTER_HEADER_RE.exec(raw);
    if (!chapterMatch) continue;
    const number = Number(asciiDigits(chapterMatch[1]));
    if (!Number.isInteger(number) || number <= 0) continue;
    const bodyRaw = collapseWhitespace(chapterMatch[2]);
    if (!bodyRaw || /补充习题/.test(bodyRaw)) continue;
    const body = collapseCjkSpaces(bodyRaw);
    if (!body) continue;
    maxChapter = Math.max(maxChapter, number);
    if (!chapterVariants.has(number)) chapterVariants.set(number, new Map());
    const variants = chapterVariants.get(number);
    const key = body.replace(/\s+/g, "").toLowerCase();
    const item = variants.get(key) || { title: body, count: 0, page: null };
    item.count += 1;
    if (page !== null && (item.page === null || page < item.page)) item.page = page;
    variants.set(key, item);
  }
  for (let number = 1; number <= maxChapter; number += 1) {
    const variants = [...(chapterVariants.get(number)?.values() || [])].sort(
      (left, right) => right.count - left.count || left.page - right.page,
    );
    if (!variants.length) continue;
    const best = variants[0];
    chapters.set(number, {
      title: `第${number}章 ${best.title}`,
      page: best.page,
    });
  }
  const appendixList = [...appendixVariants.values()].sort(
    (left, right) => right.count - left.count || left.page - right.page,
  );
  const appendix = appendixList.length
    ? { title: appendixList[0].title, page: appendixPage }
    : null;
  return { chapters, front, appendix };
}

function pageMarkerIndex(lines, page) {
  if (!Number.isInteger(page) || page <= 0) return -1;
  const marker = new RegExp(`^\\s*<!--\\s*page:\\s*${page}\\b[^>]*-->\\s*$`);
  return lines.findIndex((line) => marker.test(line));
}

function insertionIndexAfterMarker(lines, markerIndex) {
  if (markerIndex < 0) return -1;
  let index = markerIndex + 1;
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (!trimmed || /^<!--\s*page:\s*\d+/.test(trimmed)) {
      index += 1;
      continue;
    }
    return index;
  }
  return lines.length;
}

function hasHeadingMatching(lines, regex) {
  return lines.some((line) => {
    const match = line.match(/^#{1,6}\s+(.*)$/);
    return Boolean(match && regex.test(match[1]));
  });
}

function insertRecoveredHeadings(lines, metadata, stats) {
  const insertions = new Map();
  const addInsertion = (index, text) => {
    if (index < 0) return;
    if (!insertions.has(index)) insertions.set(index, []);
    const list = insertions.get(index);
    if (!list.includes(text)) list.push(text);
  };
  for (const [title, info] of metadata.front.entries()) {
    if (hasHeadingMatching(lines, new RegExp(`^${title}$`))) continue;
    const marker = pageMarkerIndex(lines, info.page === null ? 0 : info.page + 1);
    const index = insertionIndexAfterMarker(lines, marker);
    if (index >= 0 && addRecoveredHeading(insertions, index, `# ${title}`, title, stats)) {
      stats.headingsRecovered += 1;
    }
  }
  for (const [number, info] of metadata.chapters.entries()) {
    const chapterHeading = new RegExp(`第\\s*${number}\\s*[章童]`);
    const existing = lines.some((line) => {
      const match = line.match(/^#{1,6}\s+(.*)$/);
      if (!match) return false;
      const heading = match[1].trim();
      return !/补充习题/.test(heading) && chapterHeading.test(heading);
    });
    if (existing) continue;
    const marker = pageMarkerIndex(lines, info.page === null ? 0 : info.page + 1);
    let index = insertionIndexAfterMarker(lines, marker);
    if (index < 0) {
      index = lines.findIndex((line) => {
        const match = line.match(/^#{1,6}\s+(.*)$/);
        return Boolean(match && new RegExp(`^${number}\\.\\d`).test(match[1].trim()));
      });
    }
    if (index >= 0 && addRecoveredHeading(insertions, index, `## ${info.title}`, info.title, stats)) {
      stats.headingsRecovered += 1;
    }
  }
  if (metadata.appendix && !hasHeadingMatching(lines, /附\s*录/)) {
    const marker = pageMarkerIndex(
      lines,
      metadata.appendix.page === null ? 0 : metadata.appendix.page + 1,
    );
    let index = insertionIndexAfterMarker(lines, marker);
    if (index < 0) {
      index = lines.findIndex((line) => {
        const match = line.match(/^#{1,6}\s+(.*)$/);
        return Boolean(match && /^A\.\d/.test(match[1].trim()));
      });
    }
    if (
      index >= 0 &&
      addRecoveredHeading(insertions, index, `# ${metadata.appendix.title}`, metadata.appendix.title, stats)
    ) {
      stats.headingsRecovered += 1;
    }
  }
  if (!insertions.size) return lines;
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const items = insertions.get(index);
    if (items?.length) {
      out.push(...items, "");
    }
    out.push(lines[index]);
  }
  const tail = insertions.get(lines.length);
  if (tail?.length) out.push(...tail, "");
  return out;
}

function addRecoveredHeading(insertions, index, headingLine, title, stats) {
  const list = insertions.get(index) || [];
  if (list.some((line) => line === headingLine)) return false;
  insertions.set(index, [...list, headingLine]);
  stats.recoveredTitles.push(title);
  return true;
}

function classifyHeading(rawTitle) {
  const title = cleanHeadingTitle(rawTitle);
  if (!title) return { kind: "empty", title };
  const part = PART_HEADING_RE.exec(title);
  if (part) {
    const number = asciiDigits(part[1]);
    const label = collapseCjkSpaces(part[2]);
    return {
      kind: "part",
      title: label ? `第${number}部分 ${label}` : `第${number}部分`,
    };
  }
  const chapter = CHAPTER_HEADER_RE.exec(title);
  if (chapter) {
    const body = collapseWhitespace(chapter[2]);
    if (/补充习题/.test(body)) {
      return { kind: "exercise", title: normalizeExerciseTitle(title) };
    }
    const number = Number(asciiDigits(chapter[1]));
    return {
      kind: "chapter",
      number,
      title: body ? `第${number}章 ${collapseCjkSpaces(body)}` : `第${number}章`,
    };
  }
  if (/^附\s*录/.test(title)) {
    const body = collapseCjkSpaces(title.replace(/^附\s*录\s*/, ""));
    return { kind: "appendix", title: body ? `附录 ${body}` : "附录" };
  }
  if (/^索\s*引(?:\s|$)/.test(title)) {
    return { kind: "index", title: "索引" };
  }
  if (FRONT_HEADER_RE.test(title.replace(/\s+/g, ""))) {
    return { kind: "preface", title: title.replace(/\s+/g, "") };
  }
  if (EXERCISE_HEADING_RE.test(title)) {
    return { kind: "exercise", title: normalizeExerciseTitle(title) };
  }
  const section = SECTION_HEADING_RE.exec(title);
  if (section) {
    const first = section[1].toUpperCase();
    const second = asciiDigits(section[2]);
    const rest = (section[3] || "").replace(/\s*\.\s*/g, ".");
    const prefix = `${first}.${second}${rest}`;
    const body = collapseWhitespace(section[4]);
    const segments = prefix.split(".").length;
    return {
      kind: "section",
      segments,
      prefix,
      title: body ? `${prefix} ${body}` : prefix,
    };
  }
  if (/^(?:序|译者的话|前言){2,}$/.test(title)) {
    return { kind: "drop", title };
  }
  return { kind: "other", title };
}

function normalizeExerciseTitle(title) {
  return collapseWhitespace(title)
    .replace(/^(\\?\*+\s*)?匀题\s*/, "$1习题")
    .replace(/^(\\?\*+\s*)题(?=\s*[0-9A-Za-z])/, "$1习题")
    .replace(/^第\s*([0-9０-９]+)\s*章?\s*补充习题$/, "第$1章补充习题");
}

function isIndexLetter(title, region) {
  if (region !== "index") return false;
  return /^[A-Z0O0]$/.test(title.trim());
}

function nextHeadingKind(lines, startIndex, kinds) {
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const kind = kinds.get(index);
    if (kind) return kind;
  }
  return "";
}

function normalizeHeadings(lines, metadata, stats) {
  const headingInfo = new Map();
  let inScanFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (/^```/.test(trimmed)) {
      inScanFence = !inScanFence;
      continue;
    }
    if (inScanFence) continue;
    const match = lines[index].match(/^(#{1,6})\s+(.*)$/);
    if (!match) continue;
    const info = classifyHeading(match[2]);
    if (info.kind === "chapter" && metadata.chapters.has(info.number)) {
      info.title = metadata.chapters.get(info.number).title;
    } else if (info.kind === "appendix" && metadata.appendix) {
      info.title = metadata.appendix.title;
    }
    headingInfo.set(index, info);
  }
  const kinds = new Map();
  for (const [index, info] of headingInfo.entries()) {
    kinds.set(index, info.kind);
  }
  const out = [];
  let region = "front";
  let inFence = false;
  let pendingPrefix = "";
  const flushPendingAsParagraph = () => {
    if (!pendingPrefix) return;
    out.push(pendingPrefix);
    out.push("");
    pendingPrefix = "";
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      flushPendingAsParagraph();
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const info = headingInfo.get(index);
    if (info) {
      flushPendingAsParagraph();
      if (info.kind === "empty" || info.kind === "drop") {
        if (info.kind === "drop") stats.headingsDropped += 1;
        continue;
      }
      if (info.kind === "part") {
        const next = nextHeadingKind(lines, index, kinds);
        if (next !== "chapter") {
          stats.headingsDropped += 1;
          continue;
        }
        out.push(`# ${info.title}`);
        region = "body";
        stats.headingsNormalized += 1;
        continue;
      }
      if (info.kind === "preface") {
        out.push(`# ${info.title}`);
        region = "front";
        stats.headingsNormalized += 1;
        continue;
      }
      if (info.kind === "chapter") {
        out.push(`## ${info.title}`);
        region = "body";
        stats.headingsNormalized += 1;
        continue;
      }
      if (info.kind === "appendix") {
        out.push(`# ${info.title}`);
        region = "appendix";
        stats.headingsNormalized += 1;
        continue;
      }
      if (info.kind === "index") {
        out.push(`# ${info.title}`);
        region = "index";
        stats.headingsNormalized += 1;
        continue;
      }
      if (info.kind === "section") {
        let level = 3;
        if (region === "appendix") {
          level = info.segments <= 2 ? 2 : 3;
        } else if (info.segments >= 3) {
          level = 4;
        }
        out.push(`${"#".repeat(level)} ${info.title}`);
        stats.headingsNormalized += 1;
        continue;
      }
      if (info.kind === "exercise") {
        out.push(info.title);
        stats.headingsDemoted += 1;
        continue;
      }
      if (isIndexLetter(info.title, region)) {
        out.push((info.title.trim() === "0" ? "O" : info.title.trim()));
        stats.headingsDemoted += 1;
        continue;
      }
      // Unknown heading: front matter labels become plain paragraphs; body
      // sentence fragments are merged into adjacent prose.
      if (region === "front") {
        out.push(info.title);
        stats.headingsDemoted += 1;
        continue;
      }
      const appendToPrevious = /^[（(]/.test(info.title) || /[。.!?！？]$/.test(info.title);
      if (appendToPrevious) {
        let previous = out.length - 1;
        while (previous >= 0) {
          const candidate = out[previous].trim();
          if (!candidate || /^<!--\s*page:/.test(candidate)) {
            previous -= 1;
            continue;
          }
          if (/^#{1,6}\s/.test(candidate) || /^!\[/.test(candidate)) break;
          out[previous] = `${out[previous].replace(/\s+$/, "")}${info.title}`;
          stats.headingsDemoted += 1;
          break;
        }
        if (previous < 0) out.push(info.title);
        continue;
      }
      if (/[\u4e00-\u9fffA-Za-z0-9]/.test(info.title) && !pendingPrefix) {
        pendingPrefix = info.title;
        stats.headingsDemoted += 1;
        continue;
      }
      out.push(info.title);
      stats.headingsDemoted += 1;
      continue;
    }
    if (pendingPrefix) {
      if (!trimmed || /^<!--\s*page:/.test(trimmed)) {
        out.push(line);
        continue;
      }
      if (/^(?:!\[|#{1,6}\s|\||```)/.test(trimmed)) {
        flushPendingAsParagraph();
        out.push(line);
        continue;
      }
      const prefix = pendingPrefix;
      pendingPrefix = "";
      const glue = /[A-Za-z0-9]$/.test(prefix) && /^[A-Za-z0-9]/.test(trimmed) ? " " : "";
      out.push(`${prefix}${glue}${line}`);
      continue;
    }
    out.push(line);
  }
  flushPendingAsParagraph();
  return out;
}

function isNoiseFootnote(body) {
  const text = String(body || "").trim();
  if (!text || text.length <= 6) return true;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  if (cjk >= 4) return false;
  if (/[\u4e00-\u9fff]{2}/.test(text) && text.length >= 8) return false;
  const words = text.match(/[A-Za-z]{2,}/g) || [];
  if (words.length >= 4 && text.length >= 30) return false;
  // English literature references often have only short initials and journal
  // abbreviations, so require a year/journal marker instead of a word count.
  if (/\b(?:18|19|20)\d{2}\b/.test(text)) return false;
  if (
    text.length >= 18 &&
    /(?:^|[\s,(])(?:Phys|Rev|Astrophys|Nucl|Proc|Soc|Nature|Science|London|New York|Springer|Wiley|Press|Cambridge|Oxford|Ann\.|Lett\.|Vol\.|pp?\.)/i.test(text)
  ) {
    return false;
  }
  return true;
}

function filterNoiseFootnotes(lines, stats) {
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\s*>/.test(lines[index])) {
      out.push(lines[index]);
      continue;
    }
    const group = [];
    while (index < lines.length && /^\s*>/.test(lines[index])) {
      group.push(lines[index]);
      index += 1;
    }
    index -= 1;
    const joined = group
      .map((line) => line.replace(/^\s*>\s?/, ""))
      .join(" ");
    const body = joined.replace(/（第\s*\d+\s*页）\s*$/, "").trim();
    if (isNoiseFootnote(body)) {
      stats.footnotesRemoved += 1;
      continue;
    }
    stats.footnotesKept += 1;
    out.push(...group);
  }
  return out;
}

function normalizeExerciseTypos(lines) {
  let inFence = false;
  let inMath = false;
  return lines.map((line) => {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    if (trimmed === "$$") {
      inMath = !inMath;
      return line;
    }
    if (inMath) return line;
    return line
      .replace(/匀题/g, "习题")
      .replace(/(\\?\*+\s*)题(?=\s*[0-9])/g, "$1习题");
  });
}

function collapseBlankLines(lines) {
  const out = [];
  let blank = 0;
  for (const line of lines) {
    if (!line.trim()) {
      blank += 1;
      if (blank <= 1) out.push("");
      continue;
    }
    blank = 0;
    out.push(line);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out;
}

export function normalizeMineruDocument(markdown, content) {
  const stats = {
    equationsWrapped: 0,
    headingsRecovered: 0,
    headingsNormalized: 0,
    headingsDemoted: 0,
    headingsDropped: 0,
    recoveredTitles: [],
    footnotesRemoved: 0,
    footnotesKept: 0,
  };
  const wrapped = wrapMineruEquationBlocks(markdown, content);
  if (wrapped !== String(markdown ?? "")) stats.equationsWrapped += 1;
  let lines = wrapped.replace(/\r\n?/g, "\n").split("\n");
  const metadata = collectMineruMetadata(content);
  lines = insertRecoveredHeadings(lines, metadata, stats);
  lines = normalizeHeadings(lines, metadata, stats);
  lines = normalizeExerciseTypos(lines);
  lines = filterNoiseFootnotes(lines, stats);
  lines = collapseBlankLines(lines);
  return { markdown: `${lines.join("\n")}\n`, stats };
}
