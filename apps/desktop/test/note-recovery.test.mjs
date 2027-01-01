import assert from "node:assert/strict";
import test from "node:test";

import { normalizeSupMarkup } from "../src/shared/markdown-fix.js";
import {
  findMarkerCandidates,
  inferMissingNoteLabels,
  noteLabelNumber as sharedNoteLabelNumber,
  parseBlockquoteNote,
  parseNoteLabel,
} from "../src/shared/note-recovery.js";
import {
  buildPolishMarkdown,
  splitPolishMarkdown,
  stripPolishComments,
} from "../src/shared/polish-markdown.js";
import { linkPolishFootnotes } from "../src/main/workshop-epub.js";

test("note labels support circled numbers beyond 9, glued labels and OCR spacing", () => {
  assert.equal(sharedNoteLabelNumber("㉓"), 23);
  assert.equal(sharedNoteLabelNumber("㊿"), 50);
  assert.equal(sharedNoteLabelNumber("注 12"), 12);
  assert.equal(sharedNoteLabelNumber("（23）"), 23);
  assert.equal(sharedNoteLabelNumber("1 5"), 15);
  assert.equal(sharedNoteLabelNumber("2009年"), null);
  assert.equal(sharedNoteLabelNumber("184mm"), null);
  assert.equal(sharedNoteLabelNumber("*"), null);
  const glued = parseNoteLabel("3波函数本身是复数", { allowGlued: true });
  assert.equal(glued?.number, 3);
  assert.equal(glued?.label, "3");
  assert.equal(parseNoteLabel("3波函数本身是复数"), null);
  const quote = parseBlockquoteNote("> ㉓ 这是一个带圈编号的注释。（第 14 页）");
  assert.equal(quote?.page, 14);
  assert.equal(quote?.number, 23);
  assert.equal(quote?.text, "㉓ 这是一个带圈编号的注释。");
  assert.equal(normalizeSupMarkup("<sup>[</sup><sup>㉓</sup><sup>]</sup>"), "<sup>[㉓]</sup>");
});

test("blockquote footnotes recover flattened body markers and keep missing ones for review", () => {
  const { markdown, notes, markers, report } = buildPolishMarkdown({
    chapters: [{
      title: "第一章",
      text: [
        "<!--page:14 printed:2-->",
        "首先，波函数是在空间的一个分布。这个诠释给出在 t 时刻发现粒子的概率—或者更精确地说，",
        "",
        "假定我们确实测量了这个粒子的位置并且发现它在C点4。问题:在测量之前粒子在哪里？",
        "",
        "德埃斯帕纳特（d'Espagnat)强调说“粒子的位置从来就不是不可确定的。”5显然Ψ不是全部的故事。",
        "",
        "> 3波函数本身是复数，但是Ψ*Ψ是一个非负值实数。（第 14 页）",
        "",
        "> 4当然，任何测量仪器的精度都是有限的；这里是说在C点附近发现粒子。（第 14 页）",
        "",
        "> 5 Bernard d'Espagnat, “The Quantum Theory and Reality”。（第 14 页）",
      ].join("\n"),
    }],
  });

  assert.equal(notes.length, 3);
  assert.deepEqual(notes.map((note) => note.label), ["3", "4", "5"]);
  assert.equal(notes[0].linked, false, "note 3 has no marker trace and stays unlinked");
  assert.equal(notes[1].linked, true);
  assert.equal(notes[2].linked, true);
  assert.equal(notes[0].page, 2, "display page follows the printed page comment");
  const visible = markdown.replace(/<!--[\s\S]*?-->/g, "");
  assert.match(visible, /发现它在C点<sup>4<\/sup>。/);
  assert.match(visible, /“粒子的位置从来就不是不可确定的。”<sup>5<\/sup>显然/);
  assert.doesNotMatch(markdown, /^> 3波函数/m);
  assert.match(markdown, /^3、波函数本身是复数/m);
  assert.equal(markers.length, 2);
  assert.equal(report.summary.recoveredMarkers, 2);
  assert.equal(report.summary.unlinkedNotes, 1);

  const split = splitPolishMarkdown(markdown, { chapterTitles: ["第一章"] });
  const linked = linkPolishFootnotes(split.chapters, {
    chapterIds: ["ch-001"],
    chapterFiles: ["chapter-001.xhtml"],
    markdown,
  });
  const htmlText = stripPolishComments(linked[0]);
  assert.match(
    htmlText,
    /<a id="marker-001-004" class="qbr-noteref" epub:type="noteref" href="#note-002"><sup>\[4\]<\/sup><\/a>/,
  );
  assert.match(
    htmlText,
    /<a id="note-002" class="qbr-backlink" epub:type="backlink" href="#marker-001-004">\[4\]<\/a>/,
  );
  assert.match(
    htmlText,
    /<a id="marker-001-005" class="qbr-noteref" epub:type="noteref" href="#note-003"><sup>\[5\]<\/sup><\/a>/,
  );
  assert.doesNotMatch(htmlText, /qbr-noteref[^>]*>\[3\]|<sup>\[3\]<\/sup>/);
});

test("circled 23 note labels link to both recovered and explicit body markers", () => {
  const recovered = buildPolishMarkdown({
    chapters: [{
      title: "第一章",
      text: [
        "<!--page:20 printed:7-->",
        "正文得到一个明确结论23。",
        "",
        "> ㉓这是一个带圈编号的注释。（第 20 页）",
        "",
        "> ㉔另一条暂时没有正文标记的注释。（第 20 页）",
      ].join("\n"),
    }],
  });
  assert.equal(recovered.notes.length, 2);
  assert.equal(recovered.notes[0].label, "23");
  assert.equal(recovered.notes[0].linked, true);
  assert.equal(recovered.notes[1].linked, false);
  const recoveredVisible = recovered.markdown.replace(/<!--[\s\S]*?-->/g, "");
  assert.match(recoveredVisible, /结论<sup>23<\/sup>。/);
  assert.match(recovered.markdown, /^23、这是一个带圈编号的注释。/m);
  assert.doesNotMatch(recovered.markdown, /[①-⑳㉑-㉟㊱-㊿]/);

  const explicit = buildPolishMarkdown({
    chapters: [{
      title: "第一章",
      text: [
        "正文得到一个明确结论 $^{㉓}$，另有一条 $^{㉔}$。",
        "",
        "注释:",
        "",
        "㉓ 另一个带圈编号的注释。",
      ].join("\n"),
    }],
  });
  assert.equal(explicit.notes.length, 1);
  assert.equal(explicit.notes[0].label, "23");
  assert.equal(explicit.notes[0].linked, true);
  assert.match(explicit.markdown, /<sup>23<\/sup><!-- polish:marker marker-001-023/);
  assert.match(explicit.markdown, /<sup>24<\/sup><!-- polish:marker marker-001-024/);
});

test("an unlabeled blockquote note filling a numbered gap is inferred and linked", () => {
  const { markdown, notes, markers } = buildPolishMarkdown({
    chapters: [{
      title: "第一章",
      text: [
        "<!--page:14 printed:2-->",
        "文中提到一个位置6。",
        "",
        "> 5前一条注释。（第 14 页）",
        "",
        "> 引自一篇可爱的文章。（第 14 页）",
        "",
        "> 7后一条注释。（第 15 页）",
      ].join("\n"),
    }],
  });
  assert.equal(notes.length, 3);
  assert.deepEqual(notes.map((note) => note.label), ["5", "6", "7"]);
  assert.equal(notes[1].linked, true);
  const visible = markdown.replace(/<!--[\s\S]*?-->/g, "");
  assert.match(visible, /位置<sup>6<\/sup>。/);
  assert.match(markdown, /6、引自一篇可爱的文章。/);
  assert.equal(markers.length, 1);

  const inferred = inferMissingNoteLabels([
    { label: "1", number: 1 },
    { label: "", number: null },
    { label: "3", number: 3 },
  ]);
  assert.equal(inferred[1].number, 2);
  assert.equal(inferred[1].label, "2");
});

test("marker candidate search rejects numeric lists and accepts Unicode superscripts", () => {
  const listCandidates = findMarkerCandidates("用 $T = 0$ ,1,5,20,100,1 000。", new Set([20]));
  assert.equal(listCandidates.length, 0);
  const unicode = findMarkerCandidates("我们取负号⁵。", new Set([5]));
  assert.equal(unicode.length, 1);
  assert.equal(unicode[0].kind, "superscript");
  assert.equal(unicode[0].number, 5);
  const digit = findMarkerCandidates("发现它在C点4。", new Set([4]));
  assert.equal(digit.length, 1);
  assert.equal(digit[0].number, 4);
});
