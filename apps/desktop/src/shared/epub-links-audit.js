// EPUB TOC semantics and bidirectional note links audit.
//
// Complements the structural checks in epub-nav-audit:
// - every TOC entry resolves to a real file/anchor whose text matches the label;
// - every inline noteref jumps to an existing note that has a backlink;
// - every backlink jumps to an existing noteref and forms a reciprocal pair;
// - escaped HTML leftovers such as `&lt;a class="qbr-noteref"…` are errors.
import path from "node:path";

import { cleanChapterTitle } from "./markdown-fix.js";
import { parseNav } from "./epub-nav-audit.js";

const ENTITY_MAP = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(value) {
  return String(value || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return Object.prototype.hasOwnProperty.call(ENTITY_MAP, lower) ? ENTITY_MAP[lower] : whole;
  });
}

function parseAttrs(source) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(String(source || "")))) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function stripTags(html) {
  return decodeEntities(String(html || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

export function normalizeNavText(value) {
  return cleanChapterTitle(stripTags(value))
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
}

function bigrams(text) {
  const counts = new Map();
  for (let index = 0; index < text.length - 1; index += 1) {
    const gram = text.slice(index, index + 2);
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  return counts;
}

export function labelSimilarity(left, right) {
  const a = normalizeNavText(left);
  const b = normalizeNavText(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.95;
  if (a.length < 2 || b.length < 2) return 0;
  const leftCounts = bigrams(a);
  const rightCounts = bigrams(b);
  let leftTotal = 0;
  let rightTotal = 0;
  let overlap = 0;
  for (const count of leftCounts.values()) leftTotal += count;
  for (const count of rightCounts.values()) rightTotal += count;
  for (const [gram, count] of leftCounts) {
    overlap += Math.min(count, rightCounts.get(gram) || 0);
  }
  return (2 * overlap) / Math.max(1, leftTotal + rightTotal);
}

function splitHref(href) {
  const value = String(href || "");
  const hash = value.indexOf("#");
  if (hash < 0) return { rawPath: value, anchor: "" };
  const rawPath = value.slice(0, hash);
  const rawAnchor = value.slice(hash + 1);
  let anchor = rawAnchor;
  try {
    anchor = decodeURIComponent(rawAnchor);
  } catch {
    anchor = rawAnchor;
  }
  return { rawPath: decodeEntities(rawPath), anchor };
}

function resolveFile(fileSet, fromFile, rawPath) {
  const clean = String(rawPath || "").split("?")[0];
  if (!clean) return fromFile;
  const base = fromFile ? path.posix.dirname(fromFile) : ".";
  const joined = path.posix.normalize(path.posix.join(base === "." ? "" : base, clean));
  if (fileSet.has(joined)) return joined;
  const withoutLead = joined.replace(/^\.?\//, "");
  if (fileSet.has(withoutLead)) return withoutLead;
  const target = clean.replace(/^\.?\//, "");
  return [...fileSet].find((name) => name === target || name.endsWith(`/${target}`)) || joined;
}

function indexDocument(name, html) {
  const source = String(html || "");
  const lower = source.toLowerCase();
  const ids = new Map();
  const anchors = [];
  const tagRe = /<([a-zA-Z][\w:-]*)(\s[^>]*)?>/g;
  let match;
  while ((match = tagRe.exec(source))) {
    const tag = match[1].toLowerCase();
    const attrs = parseAttrs(match[2] || "");
    const start = match.index;
    const openEnd = tagRe.lastIndex;
    if (attrs.id) {
      const id = attrs.id;
      if (ids.has(id)) {
        ids.get(id).duplicate = true;
      } else {
        ids.set(id, { id, tag, attrs, start, openEnd });
      }
    }
    if (tag === "a" && attrs.href) {
      const close = lower.indexOf("</a>", openEnd);
      const innerEnd = close < 0 ? Math.min(source.length, openEnd + 120) : close;
      anchors.push({
        start,
        openEnd,
        inner: source.slice(openEnd, innerEnd),
        href: attrs.href,
        id: attrs.id || "",
        cls: String(attrs.class || ""),
        type: String(attrs["epub:type"] || ""),
      });
    }
  }
  return { name, html: source, ids, anchors };
}

function elementEnd(doc, info) {
  const close = `</${info.tag}>`;
  const at = doc.html.toLowerCase().indexOf(close, info.openEnd);
  return at < 0 ? doc.html.length : at + close.length;
}

function firstHeading(html) {
  const match = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(String(html || ""));
  return match ? stripTags(match[1]) : "";
}

function followingBlockText(html, start) {
  const tail = String(html || "").slice(start, start + 800);
  const trimmed = tail.replace(/^<a\b[^>]*>\s*<\/a>/i, "").replace(/^<span\b[^>]*>\s*<\/span>/i, "");
  const withoutEmpty = trimmed.replace(/^<[^>]*>/, "");
  const stop = withoutEmpty.search(/<\/(?:p|h[1-6]|li|blockquote|div|td|th|figcaption)>/i);
  const region = stop >= 0 ? withoutEmpty.slice(0, stop) : withoutEmpty;
  const text = stripTags(region);
  if (text) return text.slice(0, 200);
  const next = /<([a-zA-Z][\w:-]*)\b[^>]*>([\s\S]*?)<\/\1>/.exec(trimmed);
  return next ? stripTags(next[2]).slice(0, 200) : "";
}

function targetTextFor(doc, anchor) {
  if (anchor) {
    const target = doc.ids.get(anchor);
    if (!target) return null;
    const tail = doc.html.slice(target.openEnd);
    const close = tail.toLowerCase().indexOf(`</${target.tag}>`);
    const inner = close >= 0 ? tail.slice(0, close) : "";
    const inline = stripTags(inner);
    if (inline) return { text: inline, start: target.start };
    // Synthetic figure/plate anchors may sit directly before an <img>.
    const nearby = doc.html.slice(target.openEnd, target.openEnd + 220);
    if (/^nav-/.test(anchor) && /^(?:\s|<\/[^>]+>)*<(?:img|figure)\b/i.test(nearby)) {
      return { text: anchor, start: target.start, syntheticImage: true };
    }
    const following = followingBlockText(doc.html, target.openEnd);
    if (following) return { text: following, start: target.start };
    return { text: anchor, start: target.start };
  }
  return { text: firstHeading(doc.html), start: 0 };
}

function bestTextSimilarity(label, doc, targetText) {
  const candidates = [targetText, firstHeading(doc.html)];
  for (const match of doc.html.matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi)) {
    candidates.push(stripTags(match[1]));
  }
  let best = 0;
  for (const candidate of candidates) {
    best = Math.max(best, labelSimilarity(label, candidate));
  }
  const labelNorm = normalizeNavText(label);
  const docNorm = normalizeNavText(doc.html);
  if (labelNorm.length >= 2 && docNorm.includes(labelNorm)) best = Math.max(best, 0.95);
  return best;
}

function isExternalHref(href) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(String(href || "").trim());
}

function noteRole(anchor) {
  const classes = String(anchor.cls || "").split(/\s+/);
  const types = String(anchor.type || "").split(/\s+/).map((value) => value.toLowerCase());
  return {
    noteref: classes.includes("qbr-noteref") || types.includes("noteref"),
    backlink: classes.includes("qbr-backlink") || types.includes("backlink"),
  };
}

function isDescendantOfElement(doc, element, position) {
  if (!element) return false;
  if (position < element.start) return false;
  if (position < element.openEnd) return position === element.start;
  return position < elementEnd(doc, element);
}

export function auditEpubLinks({
  documents = [],
  nav = "",
  navFile = "OEBPS/nav.xhtml",
  spineFiles = [],
} = {}) {
  const docList = (Array.isArray(documents) ? documents : [])
    .filter((entry) => entry && entry.name)
    .map((entry) => indexDocument(entry.name, entry.html));
  const docs = new Map(docList.map((doc) => [doc.name, doc]));
  const fileSet = new Set(docList.map((doc) => doc.name));
  if (navFile && nav) fileSet.add(navFile);
  const problems = [];
  const warnings = [];
  const stats = {
    navEntries: 0,
    navResolved: 0,
    navLabelWarnings: 0,
    navOrderWarnings: 0,
    navOrderProblems: 0,
    noterefs: 0,
    backlinks: 0,
    notePairs: 0,
    noterefBroken: 0,
    noterefWithoutBacklink: 0,
    backlinkBroken: 0,
    backlinkNotNoteref: 0,
    backlinkNotReciprocal: 0,
    internalLinks: 0,
    internalLinkBroken: 0,
    duplicateIds: 0,
    escapedMarkup: 0,
  };
  const samples = {
    navLabelWarnings: [],
    navOrderWarnings: [],
    footnoteProblems: [],
    internalLinkProblems: [],
    escapedMarkup: [],
  };

  for (const doc of docList) {
    for (const target of doc.ids.values()) {
      if (target.duplicate) {
        stats.duplicateIds += 1;
        problems.push({ type: "duplicate-id", detail: `${doc.name}#${target.id} 出现多次` });
      }
    }
    const plain = doc.html
      .replace(/<pre\b[\s\S]*?<\/pre>/gi, "")
      .replace(/<code\b[\s\S]*?<\/code>/gi, "");
    // Only tag-shaped escapes (`&lt;sup&gt;`, `&lt;a id=…`), not math text
    // like `&lt;A,E,R&gt;` or `&lt;a,b&gt;`.
    const escaped = plain.match(/&lt;(?:\/?a(?:\s+(?:id|class|href)=[\s\S]{0,180}?)?|\/?sup|\/?sub)&gt;/gi) || [];
    if (escaped.length) {
      stats.escapedMarkup += escaped.length;
      problems.push({
        type: "escaped-markup",
        detail: `${doc.name} 正文含转义 HTML 残留（${escaped.length} 处），标注/公式可能嵌套损坏`,
      });
      if (samples.escapedMarkup.length < 3) {
        samples.escapedMarkup.push(`${doc.name}: ${escaped[0].slice(0, 140)}`);
      }
    }
  }

  // TOC entries -> target file/anchor, label text and reading-order checks.
  const navEntries = nav ? parseNav(nav).entries : [];
  stats.navEntries = navEntries.length;
  const rankByFile = new Map();
  const orderedFiles = Array.isArray(spineFiles) && spineFiles.length
    ? spineFiles
    : docList.map((doc) => doc.name).filter((name) => name !== navFile);
  orderedFiles.forEach((name, index) => rankByFile.set(name, index));
  let lastOrder = null;
  for (const entry of navEntries) {
    const { rawPath, anchor } = splitHref(entry.href);
    const targetName = rawPath ? resolveFile(fileSet, navFile, rawPath) : navFile;
    const targetDoc = docs.get(targetName);
    const entryRank = rankByFile.has(targetName) ? rankByFile.get(targetName) : -1;
    if (!targetDoc) {
      problems.push({ type: "nav-target-missing", detail: `目录「${entry.label}」指向不存在的文件：${entry.href}` });
      continue;
    }
    const target = targetTextFor(targetDoc, anchor);
    if (!target) {
      problems.push({ type: "nav-anchor-missing", detail: `目录「${entry.label}」锚点不存在：${entry.href}` });
      continue;
    }
    stats.navResolved += 1;
    const syntheticImage = target.syntheticImage === true && /图版|插图|图录|地图|plates?|illustrations?/i.test(entry.label);
    const similarity = syntheticImage ? 1 : bestTextSimilarity(entry.label, targetDoc, target.text);
    if (similarity < 0.55) {
      problems.push({
        type: "nav-target-wrong",
        detail: `目录「${entry.label}」与目标「${targetName}${anchor ? `#${anchor}` : ""}」文字不符：${String(target.text).slice(0, 50)}`,
      });
    } else if (similarity < 0.9) {
      stats.navLabelWarnings += 1;
      warnings.push({
        type: "nav-label-mismatch",
        detail: `目录「${entry.label}」与目标标题「${String(target.text).slice(0, 40)}」不完全一致（可能 OCR 异体字/需人工核对）`,
      });
      if (samples.navLabelWarnings.length < 10) {
        samples.navLabelWarnings.push({
          label: entry.label,
          target: String(target.text).slice(0, 80),
          href: entry.href,
        });
      }
    }
    const rank = entryRank;
    const position = rank >= 0 ? rank * 1_000_000 + target.start : -1;
    const syntheticFigureEntry = /#nav-figures$/.test(entry.href) && /图版|插图|图录|地图|plates?|illustrations?/i.test(entry.label);
    if (!syntheticFigureEntry && lastOrder && position >= 0 && position < lastOrder.position) {
      const jumpedBackToEarlierChapter = lastOrder.rank >= 0 && rank >= 0 && rank < lastOrder.rank;
      const detail = `目录「${entry.label}」(${entry.href}) 在正文中的位置早于上一条「${lastOrder.label}」(${lastOrder.href})，可能跳错位置`;
      if (jumpedBackToEarlierChapter) {
        stats.navOrderProblems += 1;
        problems.push({ type: "nav-order-wrong", detail });
      } else {
        stats.navOrderWarnings += 1;
        warnings.push({ type: "nav-order", detail });
        if (samples.navOrderWarnings.length < 10) {
          samples.navOrderWarnings.push({ label: entry.label, href: entry.href, previous: lastOrder.href });
        }
      }
    }
    if (!syntheticFigureEntry && position >= 0) {
      lastOrder = { rank, position, href: entry.href, label: entry.label };
    }
  }

  // Collect note anchors and internal links.
  const noterefs = [];
  const backlinks = [];
  const noterefByLocation = new Map();
  for (const doc of docList) {
    for (const anchor of doc.anchors) {
      const role = noteRole(anchor);
      const { rawPath, anchor: fragment } = splitHref(anchor.href);
      const targetFile = rawPath ? resolveFile(fileSet, doc.name, rawPath) : doc.name;
      const entry = {
        from: doc.name,
        id: anchor.id,
        href: anchor.href,
        targetFile,
        fragment,
        inner: stripTags(anchor.inner),
        start: anchor.start,
      };
      if (role.noteref) {
        stats.noterefs += 1;
        noterefs.push(entry);
        if (anchor.id) {
          const key = `${doc.name}#${anchor.id}`;
          if (!noterefByLocation.has(key)) noterefByLocation.set(key, entry);
        }
      }
      if (role.backlink) {
        stats.backlinks += 1;
        backlinks.push(entry);
      }
      if (!role.noteref && !role.backlink && !isExternalHref(anchor.href)) {
        stats.internalLinks += 1;
        const targetDoc = docs.get(targetFile);
        const okFile = Boolean(targetDoc);
        const okAnchor = !fragment || Boolean(targetDoc?.ids.has(fragment));
        if (!okFile || !okAnchor) {
          stats.internalLinkBroken += 1;
          problems.push({
            type: "internal-link-broken",
            detail: `${doc.name} 中的链接 ${anchor.href} 目标不存在`,
          });
          if (samples.internalLinkProblems.length < 6) {
            samples.internalLinkProblems.push(`${doc.name}: ${anchor.href}`);
          }
        }
      }
    }
  }

  const validBacklinkFor = (noteKey) => {
    const [noteFile, noteId] = noteKey.split("#");
    const noteDoc = docs.get(noteFile);
    const noteElement = noteDoc?.ids.get(noteId);
    if (!noteDoc || !noteElement) return null;
    return backlinks.find((link) => {
      if (link.from !== noteFile) return false;
      const ref = noterefByLocation.get(`${link.targetFile}#${link.fragment}`);
      if (!ref) return false;
      if (ref.targetFile !== noteFile || ref.fragment !== noteId) return false;
      if (link.id === noteId) return true;
      return isDescendantOfElement(noteDoc, noteElement, link.start);
    }) || null;
  };

  const noteKeys = new Set();
  for (const ref of noterefs) {
    if (!ref.fragment) {
      stats.noterefBroken += 1;
      problems.push({ type: "noteref-broken", detail: `正文注码 ${ref.from}#${ref.id || "(no-id)"} 未指向具体注释锚点` });
      continue;
    }
    const targetDoc = docs.get(ref.targetFile);
    if (!targetDoc || !targetDoc.ids.has(ref.fragment)) {
      stats.noterefBroken += 1;
      problems.push({
        type: "noteref-broken",
        detail: `正文注码 ${ref.from}#${ref.id || "(no-id)"} -> ${ref.href} 注释目标不存在`,
      });
      if (samples.footnoteProblems.length < 8) {
        samples.footnoteProblems.push(`${ref.from} -> ${ref.href}（注释目标缺失）`);
      }
      continue;
    }
    const noteKey = `${ref.targetFile}#${ref.fragment}`;
    if (!validBacklinkFor(noteKey)) {
      stats.noterefWithoutBacklink += 1;
      problems.push({
        type: "noteref-without-backlink",
        detail: `正文注码 ${ref.from}#${ref.id || "(no-id)"} 指向的注释 ${noteKey} 没有返回注码的回链`,
      });
      if (samples.footnoteProblems.length < 8) {
        samples.footnoteProblems.push(`${ref.from} -> ${ref.href}（缺少回链）`);
      }
      continue;
    }
    noteKeys.add(noteKey);
  }

  for (const link of backlinks) {
    if (!link.fragment) {
      stats.backlinkBroken += 1;
      problems.push({ type: "backlink-broken", detail: `注释回链 ${link.from}#${link.id || "(no-id)"} 未指向正文注码` });
      continue;
    }
    const ref = noterefByLocation.get(`${link.targetFile}#${link.fragment}`);
    if (!ref) {
      const targetDoc = docs.get(link.targetFile);
      if (!targetDoc || !targetDoc.ids.has(link.fragment)) {
        stats.backlinkBroken += 1;
        problems.push({
          type: "backlink-broken",
          detail: `注释回链 ${link.from}#${link.id || "(no-id)"} -> ${link.href} 目标不存在`,
        });
        if (samples.footnoteProblems.length < 8) {
          samples.footnoteProblems.push(`${link.from} -> ${link.href}（回链目标缺失）`);
        }
      } else {
        stats.backlinkNotNoteref += 1;
        problems.push({
          type: "backlink-not-noteref",
          detail: `注释回链 ${link.from}#${link.id || "(no-id)"} -> ${link.href} 指向的不是正文注码`,
        });
        if (samples.footnoteProblems.length < 8) {
          samples.footnoteProblems.push(`${link.from} -> ${link.href}（不是 noteref）`);
        }
      }
      continue;
    }
    // Reciprocal check: the referenced noteref must point back to the note
    // containing this backlink (same file, element id or enclosing element).
    const targetDoc = docs.get(ref.targetFile);
    const targetElement = targetDoc?.ids.get(ref.fragment);
    const reciprocal =
      ref.targetFile === link.from &&
      Boolean(targetElement) &&
      (link.id === ref.fragment || isDescendantOfElement(targetDoc, targetElement, link.start));
    if (!reciprocal) {
      stats.backlinkNotReciprocal += 1;
      problems.push({
        type: "backlink-not-reciprocal",
        detail: `注释回链 ${link.from}#${link.id || "(no-id)"} -> ${link.href} 没有回到同一注释`,
      });
      if (samples.footnoteProblems.length < 8) {
        samples.footnoteProblems.push(`${link.from} -> ${link.href}（回链未回到同一注释）`);
      }
    }
  }
  stats.notePairs = noteKeys.size;

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    stats,
    samples,
  };
}
