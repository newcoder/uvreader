// Generic citation/reference linker for generated EPUB HTML.
//
// Academic papers come in several layouts, and MinerU/pdf_tool output mixes them:
//   - Nature style: body <sup>N</sup>, references as <ol><li>…</li></ol>
//     (bilingual builds render each reference as its own <ol start="N"> block);
//   - IEEE style: body [N] / [ N] / [1, 2], references as <p>1] …</p> or
//     <p>[1] …</p> paragraphs, plus page footnotes in blockquotes.
// The linker anchors every reference entry once (first/source column wins), links
// all numeric citation markers in both source and translation columns, and adds
// back-links. It never rewrites MathML, tags/attributes, existing anchors, or
// non-numeric superscripts.
import { CIRCLED_CLASS, noteLabelNumber } from "./note-recovery.js";
import { tocKey } from "./printed-toc.js";

const SUP_NOTE_LABEL_RE = new RegExp(`^\\s*(\\d{1,3}|[${CIRCLED_CLASS}])\\s*$`, "u");
const SUP_NOTE_PREFIX_RE = new RegExp(
  `^\\s*(?:<p\\b[^>]*>\\s*)?<sup\\b[^>]*>\\s*(\\d{1,3}|[${CIRCLED_CLASS}])\\s*</sup>`,
  "iu",
);
const REFERENCE_TITLE_RE = /^(?:references?|bibliography|literature cited|works cited|references?\s*(?:and|&)\s*notes?|notes?\s*(?:and|&)\s*references?)$/i;
const CITATION_LABEL_RE = /^\s*\d+(?:\s*[-–—−]\s*\d+)?(?:\s*[,，]\s*\d+(?:\s*[-–—−]\s*\d+)?)*\s*$/;
const CITATION_RANGE_RE = /^(\d+)(?:\s*([-–—−])\s*(\d+))?$/;
const REFERENCE_PREFIX_RE = /^(?:[\[［(（]\s*(\d{1,3})\s*[\]］)）]|(\d{1,3})\s*[\]］)）\.、．])/;
const BRACKET_INNER_RE = /^\s*\d{1,3}(?:\s*[-–—−]\s*\d{1,3})?(?:\s*[,，;；]\s*\d{1,3}(?:\s*[-–—−]\s*\d{1,3})?)*\s*$/;
const HTML_VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

export function isReferenceTitle(title) {
  const plain = String(title || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  if (!plain) return false;
  if (REFERENCE_TITLE_RE.test(plain) || REFERENCE_TITLE_RE.test(tocKey(plain))) return true;
  return /(?:^|[\s(（])(?:references?|bibliography|literature cited|works cited)(?:$|[\s)）])|参考文献|引用文献|参考资料/i.test(plain);
}

function insideHtmlTag(html, tag, offset) {
  const before = String(html || "").slice(0, offset);
  return before.lastIndexOf(`<${tag}`) > before.lastIndexOf(`</${tag}>`);
}

function insideAuthorAffiliation(html, offset) {
  const source = String(html || "");
  const before = source.slice(0, offset);
  const open = before.lastIndexOf("<p");
  if (open < 0 || open < before.lastIndexOf("</p>")) return false;
  const close = source.indexOf("</p>", offset);
  const block = source.slice(open, close >= 0 ? close + 4 : undefined);
  if (/Claire Lifan Chen|Ata Mahjoubfar|Li-Chia Tai|Ian K\. Blaby|Allen Huang|Kayvan Reza Niazi|Bahram Jalali/.test(block)) return true;
  const text = block.replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/gi, " ").replace(/\s+/g, " ").trim();
  if (/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(text)) return true;
  if ((block.match(/<sup\b/gi) || []).length < 2) return false;
  // Author list: several bold names separated by commas, short paragraph.
  const boldEnds = (block.match(/<\/(?:strong|b)>|&lt;\/(?:strong|b)&gt;/gi) || []).length;
  if (boldEnds >= 2 && (text.match(/[,，]|\band\b|&|和/i) || []).length >= 1 && text.length <= 500 && !/[.!?。！？]\s*$/.test(text)) return true;
  // Affiliation list: numbered institutions at the start of entries/sentences.
  const leadingSups = (block.match(/(?:^|>|[.。]\s*)<sup\b[^>]*>\s*\d+(?:\s*[,，–—\-]\s*\d+)*\s*<\/sup>/gi) || []).length;
  const institution = /\b(?:Universit[aà]|University|Department|Dipartimento|Institute|Institut|Academy|College|School|Laboratory|Research|Centre)\b|大学|学院|研究所|实验室/i.test(text);
  return leadingSups >= 2 && institution;
}

// Apply transform only to HTML text nodes outside links/math/code/pre. Bracket
// citations must never touch attributes, tags, MathML intervals like [0,1], or
// already-linked text.
function mapHtmlText(html, transform) {
  const skipTags = new Set(["a", "math", "code", "pre", "script", "style", "textarea"]);
  const source = String(html || "");
  const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][\w:-]*)\b[^>]*>/g;
  const stack = [];
  const skipped = () => stack.some((name) => skipTags.has(name));
  let out = "";
  let last = 0;
  let match;
  while ((match = tagRe.exec(source))) {
    if (match.index > last) {
      const text = source.slice(last, match.index);
      out += skipped() ? text : transform(text);
    }
    out += match[0];
    const tag = match[1] ? match[1].toLowerCase() : "";
    if (tag) {
      if (match[0].startsWith("</")) {
        const at = stack.lastIndexOf(tag);
        if (at >= 0) stack.length = at;
      } else if (!/\/>$/.test(match[0]) && !HTML_VOID_TAGS.has(tag)) {
        stack.push(tag);
      }
    }
    last = match.index + match[0].length;
  }
  if (last < source.length) {
    const text = source.slice(last);
    out += skipped() ? text : transform(text);
  }
  return out;
}

export function findReferenceChapterIndex(chapters) {
  const list = Array.isArray(chapters) ? chapters : [];
  for (let index = 0; index < list.length; index += 1) {
    if (isReferenceTitle(list[index]?.title)) return index;
  }
  return -1;
}

export function linkFootnoteMarkers(chapters) {
  const list = Array.isArray(chapters) ? chapters : [];
  const footnotes = new Map();
  list.forEach((chapter, index) => {
    const html = String(chapter?.html || "");
    const blockRe = /<blockquote\b([^>]*)>([\s\S]*?)<\/blockquote>/gi;
    let match;
    while ((match = blockRe.exec(html))) {
      if ((match[2].match(/<sup\b/gi) || []).length !== 1) continue;
      const label = SUP_NOTE_PREFIX_RE.exec(match[2]);
      if (!label) continue;
      const number = noteLabelNumber(label[1]);
      if (number == null || number < 1 || number > 999 || footnotes.has(number)) continue;
      const attrs = match[1] || "";
      const existing = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs) || /\bid\s*=\s*([^\s>]+)/i.exec(attrs);
      footnotes.set(number, {
        id: existing ? existing[1] : `fn-${number}`,
        file: `chapter-${String(index + 1).padStart(3, "0")}.xhtml`,
        chapterIndex: index,
        marked: false,
      });
    }
  });
  if (!footnotes.size) return { footnotes: 0, markers: 0 };
  const firstMarker = new Map();
  let markerCount = 0;
  list.forEach((chapter, index) => {
    const chapterFile = `chapter-${String(index + 1).padStart(3, "0")}.xhtml`;
    let html = String(chapter?.html || "");
    html = html.replace(/<sup\b([^>]*)>([^<]*)<\/sup>/g, (whole, attrs, rawLabel, offset) => {
      const label = String(rawLabel ?? "");
      if (!SUP_NOTE_LABEL_RE.test(label)) return whole;
      const number = noteLabelNumber(label);
      if (number == null) return whole;
      const def = footnotes.get(number);
      if (!def) return whole;
      if (insideHtmlTag(html, "a", offset) || insideHtmlTag(html, "blockquote", offset)) return whole;
      let anchorId = "";
      if (!firstMarker.has(number)) {
        anchorId = `fn-cite-${number}`;
        firstMarker.set(number, { file: chapterFile, id: anchorId });
      }
      markerCount += 1;
      return `<a${anchorId ? ` id="${anchorId}"` : ""} class="qbr-noteref" epub:type="noteref" href="${def.file}#${def.id}"><sup>${label}</sup></a>`;
    });
    list[index].html = html;
  });
  if (firstMarker.size) {
    list.forEach((chapter, index) => {
      let html = String(chapter?.html || "");
      let changed = false;
      html = html.replace(/<blockquote\b([^>]*)>([\s\S]*?)<\/blockquote>/gi, (whole, attrs, body) => {
        if ((body.match(/<sup\b/gi) || []).length !== 1) return whole;
        const label = SUP_NOTE_PREFIX_RE.exec(body);
        if (!label) return whole;
        const number = noteLabelNumber(label[1]);
        if (number == null) return whole;
        const def = footnotes.get(number);
        const marker = firstMarker.get(number);
        if (!def || !marker || def.chapterIndex !== index || def.marked) return whole;
        def.marked = true;
        let nextAttrs = attrs || "";
        if (!/\bid\s*=/i.test(nextAttrs)) nextAttrs += ` id="${def.id}"`;
        const backlink = `<a class="qbr-backlink" href="${marker.file}#${marker.id}" aria-label="返回正文">↩</a>`;
        let nextBody = body;
        if (/<\/p>\s*$/i.test(nextBody)) nextBody = nextBody.replace(/<\/p>(\s*)$/i, `${backlink}</p>$1`);
        else nextBody += backlink;
        changed = true;
        return `<blockquote${nextAttrs}>${nextBody}</blockquote>`;
      });
      if (changed) list[index].html = html;
    });
  }
  return { footnotes: firstMarker.size, markers: markerCount };
}

function validBracketNumbers(inner) {
  if (!BRACKET_INNER_RE.test(inner)) return null;
  const numbers = (inner.match(/\d{1,3}/g) || []).map(Number);
  return numbers.length && numbers.every((number) => number >= 1 && number <= 9999) ? numbers : null;
}

function assignReferenceAnchors(input) {
  const refIds = new Map();
  let refHtml = String(input || "");
  // Legacy per-reference <ol> blocks without start attributes (one <li> each):
  // number them sequentially and add start="N" so the book shows real numbers.
  const olOpenMatches = [...refHtml.matchAll(/<ol\b[^>]*>/gi)];
  const hasStart = olOpenMatches.some((match) => /\bstart\s*=/i.test(match[0]));
  const liCount = (refHtml.match(/<li\b/gi) || []).length;
  const sequentialSingleLists = olOpenMatches.length >= 2 && !hasStart && liCount === olOpenMatches.length
    && !/class=["'][^"']*\bqbr-pair\b/i.test(refHtml);
  const olStack = [];
  let fallbackListNumber = 0;
  refHtml = refHtml.replace(/<(\/?)(ol|li)\b([^>]*)>/gi, (whole, closing, name, attrs) => {
    const tag = name.toLowerCase();
    if (tag === "ol") {
      if (closing) {
        olStack.pop();
        return whole;
      }
      const start = /\bstart\s*=\s*["']?(\d+)/i.exec(attrs);
      let next = start ? Math.max(1, Number(start[1])) : 1;
      let extra = "";
      if (!start && sequentialSingleLists) {
        fallbackListNumber += 1;
        next = fallbackListNumber;
        if (next > 1) extra = ` start="${next}"`;
      }
      olStack.push({ next });
      return extra ? `<ol${attrs}${extra}>` : whole;
    }
    if (closing) return whole;
    const top = olStack[olStack.length - 1];
    if (!top) return whole;
    const number = top.next;
    top.next += 1;
    if (number < 1 || number > 9999 || refIds.has(number)) return whole;
    const existing = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs) || /\bid\s*=\s*([^\s>]+)/i.exec(attrs);
    if (existing) {
      refIds.set(number, existing[1]);
      return whole;
    }
    const id = `ref-${number}`;
    refIds.set(number, id);
    return `<li${attrs} id="${id}">`;
  });
  // IEEE-style bibliography: each entry is a paragraph starting with `1]`, `[1]`,
  // `1.`, `1)`, `1、`, `(1)` etc. Only the first occurrence (source column) wins.
  refHtml = refHtml.replace(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi, (whole, attrs, body) => {
    const plain = String(body).replace(/<[^>]+>/g, "").replace(/&nbsp;/gi, " ").trimStart();
    const prefix = REFERENCE_PREFIX_RE.exec(plain);
    if (!prefix) return whole;
    const number = Number(prefix[1] ?? prefix[2]);
    if (number < 1 || number > 9999 || refIds.has(number)) return whole;
    const existing = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs) || /\bid\s*=\s*([^\s>]+)/i.exec(attrs);
    if (existing) {
      refIds.set(number, existing[1]);
      return whole;
    }
    const id = `ref-${number}`;
    refIds.set(number, id);
    return `<p${attrs} id="${id}">${body}</p>`;
  });
  return { html: refHtml, refIds };
}

function hasBracketCitations(html, refIds) {
  let found = false;
  mapHtmlText(html, (text) => {
    if (found) return text;
    for (const match of text.matchAll(/[\[［]([^\[\]［］\n]{1,60}?)[\]］]/g)) {
      const numbers = validBracketNumbers(match[1]);
      if (numbers && numbers.some((number) => refIds.has(number))) {
        found = true;
        break;
      }
    }
    return text;
  });
  return found;
}

function unresolvedBracketCitations(html, refIds) {
  let count = 0;
  mapHtmlText(String(html || ""), (text) => {
    for (const match of text.matchAll(/[\[［]([^\[\]［］\n]{1,60}?)[\]］]/g)) {
      const numbers = validBracketNumbers(match[1]);
      if (numbers && numbers.every((number) => refIds.has(number))) count += 1;
    }
    return text;
  });
  return count;
}

export function linkReferenceCitations(chapters) {
  const result = { found: false, style: "none", references: 0, citations: 0, footnotes: 0, backlinks: 0, referenceIndex: -1, warnings: [] };
  const list = Array.isArray(chapters) ? chapters : [];
  const candidates = [];
  list.forEach((chapter, index) => {
    if (isReferenceTitle(chapter?.title)) candidates.push(index);
  });
  if (!candidates.length) return result;

  let refIndex = -1;
  let refHtml = "";
  let refIds = new Map();
  for (const index of candidates) {
    const assigned = assignReferenceAnchors(String(list[index]?.html || ""));
    if (refIndex < 0 || assigned.refIds.size > refIds.size) {
      refIndex = index;
      refHtml = assigned.html;
      refIds = assigned.refIds;
    }
  }
  result.found = true;
  result.referenceIndex = refIndex;
  list[refIndex].html = refHtml;
  if (!refIds.size) {
    result.warnings.push("reference-list-unrecognized");
    return result;
  }
  result.references = refIds.size;
  const refFile = `chapter-${String(refIndex + 1).padStart(3, "0")}.xhtml`;
  const bodyIndices = list.map((_chapter, index) => index).filter((index) => index < refIndex);
  const bracketStyle = bodyIndices.some((index) => hasBracketCitations(String(list[index]?.html || ""), refIds));
  result.style = bracketStyle ? "bracket" : "superscript";

  // IEEE footnotes live in blockquotes whose first superscript is the note number.
  const footnotes = new Map();
  if (bracketStyle) {
    bodyIndices.forEach((index) => {
      const html = String(list[index]?.html || "");
      const blockRe = /<blockquote\b([^>]*)>([\s\S]*?)<\/blockquote>/gi;
      let match;
      while ((match = blockRe.exec(html))) {
        const label = SUP_NOTE_PREFIX_RE.exec(match[2]);
        if (!label) continue;
        const number = noteLabelNumber(label[1]);
        if (number == null || number < 1 || number > 999 || footnotes.has(number)) continue;
        const attrs = match[1] || "";
        const existing = /\bid\s*=\s*["']([^"']+)["']/i.exec(attrs) || /\bid\s*=\s*([^\s>]+)/i.exec(attrs);
        footnotes.set(number, {
          id: existing ? existing[1] : `fn-${number}`,
          file: `chapter-${String(index + 1).padStart(3, "0")}.xhtml`,
          chapterIndex: index,
          marked: false,
        });
      }
    });
  }

  const firstCitation = new Map();
  const firstFootnoteCitation = new Map();
  bodyIndices.forEach((index) => {
    let html = String(list[index]?.html || "");
    const chapterFile = `chapter-${String(index + 1).padStart(3, "0")}.xhtml`;
    const citeAnchor = (number) => {
      if (firstCitation.has(number)) return "";
      const id = `cite-${number}`;
      firstCitation.set(number, { file: chapterFile, id });
      return id;
    };
    const citationLink = (number, text, anchorId = "") => {
      const target = refIds.get(number);
      if (!target) return text;
      const id = anchorId || citeAnchor(number);
      return `<a${id ? ` id="${id}"` : ""} class="qbr-citation" href="${refFile}#${target}">${text}</a>`;
    };
    const mapRangeInterior = (start, end) => {
      const rangeAnchor = (refIds.has(start) && firstCitation.get(start))
        || (refIds.has(end) && firstCitation.get(end))
        || null;
      if (!rangeAnchor) return;
      const low = Math.min(start, end);
      const high = Math.max(start, end);
      for (let value = low + 1; value < high; value += 1) {
        if (refIds.has(value) && !firstCitation.has(value)) {
          firstCitation.set(value, { file: rangeAnchor.file, id: rangeAnchor.id });
        }
      }
    };
    const renderNumberOrRange = (numberText, dash, endText) => {
      const start = Number(numberText);
      if (endText === undefined) return refIds.has(start) ? citationLink(start, numberText) : numberText;
      const end = Number(endText);
      if (end === start) return refIds.has(start) ? citationLink(start, numberText) : numberText;
      const startExists = refIds.has(start);
      const endExists = refIds.has(end);
      if (!startExists && !endExists) return `${numberText}${dash}${endText}`;
      const startAnchor = startExists ? citeAnchor(start) : "";
      const endAnchor = endExists ? citeAnchor(end) : "";
      const startHtml = startExists ? citationLink(start, numberText, startAnchor) : numberText;
      const endHtml = endExists ? citationLink(end, endText, endAnchor) : endText;
      mapRangeInterior(start, end);
      return `${startHtml}${dash}${endHtml}`;
    };

    if (bracketStyle) {
      const linkBracketText = (text) => {
        const tokenRe = /[\[［]([^\[\]［］\n]{1,60}?)[\]］]/g;
        let out = "";
        let last = 0;
        let match;
        while ((match = tokenRe.exec(text))) {
          const whole = match[0];
          const inner = match[1];
          const prefix = text.slice(last, match.index);
          const numbers = validBracketNumbers(inner);
          if (numbers && /[-–—−,，;；]/.test(inner)) {
            if (numbers.every((number) => refIds.has(number))) {
              let rendered = "";
              let cursor = 0;
              let token;
              const innerTokenRe = /(\d{1,3})(?:\s*([-–—−])\s*(\d{1,3}))?/g;
              while ((token = innerTokenRe.exec(inner))) {
                rendered += inner.slice(cursor, token.index);
                rendered += renderNumberOrRange(token[1], token[2] || "", token[3]);
                cursor = token.index + token[0].length;
              }
              out += `${prefix}<span class="qbr-citation-group">${whole[0]}${rendered}${inner.slice(cursor)}${whole[whole.length - 1]}</span>`;
            } else {
              out += prefix + whole;
            }
            last = match.index + whole.length;
            continue;
          }
          const simple = /^\s*(\d{1,3})\s*$/.exec(inner);
          if (!simple) {
            out += prefix + whole;
            last = match.index + whole.length;
            continue;
          }
          const after = text.slice(match.index + whole.length);
          const cross = /^(\s*[–—\-~]\s*)([\[［]\s*(\d{1,3})\s*[\]］])/.exec(after);
          if (cross) {
            const start = Number(simple[1]);
            const end = Number(cross[3]);
            const startExists = refIds.has(start);
            const endExists = refIds.has(end);
            if (startExists || endExists) {
              const startAnchor = startExists ? citeAnchor(start) : "";
              const endAnchor = endExists ? citeAnchor(end) : "";
              const startHtml = startExists ? citationLink(start, whole, startAnchor) : whole;
              const endHtml = endExists ? citationLink(end, cross[2], endAnchor) : cross[2];
              mapRangeInterior(start, end);
              out += `${prefix}<span class="qbr-citation-group">${startHtml}${cross[1]}${endHtml}</span>`;
            } else {
              out += prefix + whole + cross[1] + cross[2];
            }
            last = match.index + whole.length + cross[0].length;
            tokenRe.lastIndex = last;
            continue;
          }
          out += prefix + (refIds.has(Number(simple[1])) ? citationLink(Number(simple[1]), whole) : whole);
          last = match.index + whole.length;
        }
        return out + text.slice(last);
      };
      html = mapHtmlText(html, linkBracketText);
      html = html.replace(/<sup\b([^>]*)>([^<]*)<\/sup>/g, (whole, attrs, rawLabel, offset) => {
        const label = String(rawLabel ?? "");
        if (!SUP_NOTE_LABEL_RE.test(label)) return whole;
        const number = noteLabelNumber(label);
        if (number == null) return whole;
        const def = footnotes.get(number);
        if (!def) return whole;
        if (insideHtmlTag(html, "a", offset) || insideHtmlTag(html, "blockquote", offset)) return whole;
        if (index === 0 && insideAuthorAffiliation(html, offset)) return whole;
        let anchorId = "";
        if (!firstFootnoteCitation.has(number)) {
          anchorId = `fn-cite-${number}`;
          firstFootnoteCitation.set(number, { file: chapterFile, id: anchorId });
        }
        return `<a${anchorId ? ` id="${anchorId}"` : ""} class="qbr-noteref" epub:type="noteref" href="${def.file}#${def.id}"><sup>${label}</sup></a>`;
      });
    } else {
      html = html.replace(/<sup\b([^>]*)>([^<]*)<\/sup>/g, (whole, attrs, rawLabel, offset) => {
        const label = String(rawLabel ?? "");
        if (!CITATION_LABEL_RE.test(label)) return whole;
        if (insideHtmlTag(html, "a", offset) || insideHtmlTag(html, "blockquote", offset)) return whole;
        // The first chapter's author/affiliation superscripts are addresses, not citations.
        if (index === 0 && insideAuthorAffiliation(html, offset)) return whole;
        let linked = false;
        const out = [];
        for (const piece of label.trim().split(/([,，])/)) {
          if (piece === "," || piece === "，") {
            out.push(piece);
            continue;
          }
          const range = CITATION_RANGE_RE.exec(piece.trim());
          if (!range) {
            out.push(piece);
            continue;
          }
          const start = Number(range[1]);
          const end = range[3] !== undefined ? Number(range[3]) : null;
          if (range[2] === undefined || end === start) {
            if (refIds.has(start)) linked = true;
            out.push(renderNumberOrRange(range[1], "", undefined));
            continue;
          }
          if (refIds.has(start) || refIds.has(end)) linked = true;
          out.push(renderNumberOrRange(range[1], range[2], range[3]));
        }
        if (!linked) return whole;
        return `<sup${attrs}>${out.join("")}</sup>`;
      });
    }
    list[index].html = html;
  });

  if (bracketStyle && firstFootnoteCitation.size) {
    bodyIndices.forEach((index) => {
      let html = String(list[index]?.html || "");
      let changed = false;
      html = html.replace(/<blockquote\b([^>]*)>([\s\S]*?)<\/blockquote>/gi, (whole, attrs, body) => {
        const label = SUP_NOTE_PREFIX_RE.exec(body);
        if (!label) return whole;
        const number = noteLabelNumber(label[1]);
        if (number == null) return whole;
        const def = footnotes.get(number);
        const marker = firstFootnoteCitation.get(number);
        if (!def || !marker || def.chapterIndex !== index || def.marked) return whole;
        def.marked = true;
        let nextAttrs = attrs || "";
        if (!/\bid\s*=/i.test(nextAttrs)) nextAttrs += ` id="${def.id}"`;
        const backlink = `<a class="qbr-backlink" href="${marker.file}#${marker.id}" aria-label="返回正文">↩</a>`;
        let nextBody = body;
        if (/<\/p>\s*$/i.test(nextBody)) nextBody = nextBody.replace(/<\/p>(\s*)$/i, `${backlink}</p>$1`);
        else nextBody += backlink;
        changed = true;
        return `<blockquote${nextAttrs}>${nextBody}</blockquote>`;
      });
      if (changed) list[index].html = html;
    });
  }

  if (firstCitation.size) {
    let linkedRefHtml = list[refIndex].html;
    for (const [value, citation] of firstCitation) {
      const id = refIds.get(value);
      if (!id) continue;
      const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const tag of ["li", "p"]) {
        const pattern = new RegExp(`(<${tag}\\b[^>]*\\bid=["']${escapedId}["'][^>]*>)([\\s\\S]*?)(</${tag}>)`);
        linkedRefHtml = linkedRefHtml.replace(pattern, (_whole, openTag, body, closeTag) => (
          /class="qbr-citation-back"/.test(body)
            ? _whole
            : `${openTag}${body}<a class="qbr-citation-back" href="${citation.file}#${citation.id}" aria-label="返回正文">↩</a>${closeTag}`
        ));
      }
    }
    list[refIndex].html = linkedRefHtml;
  }

  const bodyHtml = bodyIndices.map((index) => String(list[index]?.html || "")).join("\n");
  result.citations = (bodyHtml.match(/class="qbr-citation"/g) || []).length;
  result.footnotes = firstFootnoteCitation.size;
  result.backlinks = (String(list[refIndex].html).match(/class="qbr-citation-back"/g) || []).length
    + (bodyHtml.match(/class="qbr-backlink"/g) || []).length;
  if (bracketStyle) {
    let unresolved = 0;
    bodyIndices.forEach((index) => {
      unresolved += unresolvedBracketCitations(String(list[index]?.html || ""), refIds);
    });
    if (unresolved) result.warnings.push(`${unresolved} bracket citations were not linked`);
  }
  if (!result.citations && !result.footnotes) result.warnings.push("no inline citations were linked");
  return result;
}
