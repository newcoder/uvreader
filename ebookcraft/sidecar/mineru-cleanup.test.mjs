import assert from "node:assert/strict";
import test from "node:test";

import { normalizeMineruDocument } from "./mineru-cleanup.mjs";

test("normalizeMineruDocument recovers chapter titles, cleans headings and footnotes", () => {
  const content = [
    { type: "header", page_idx: 0, text: "序" },
    { type: "header", page_idx: 1, text: "第2章 定态薛定谔方程" },
    { type: "header", page_idx: 2, text: "第2章 定态薛定谔方程" },
    { type: "header", page_idx: 3, text: "附录 线性代数" },
    { type: "equation", page_idx: 1, text: "\\frac{a}{b}=1" },
  ];
  const markdown = [
    "<!--page:1-->",
    "",
    "# 书名页",
    "",
    "<!--page:2-->",
    "",
    "## 2.1 定态",
    "",
    "正文。",
    "",
    "\\frac{a}{b}=1",
    "",
    "> E",
    "",
    "> 10 这是一个真实脚注，包含完整的说明文字。（第 2 页）",
    "",
    "> 16 S. Chandrasekhar, Astrophys. J. 100, 176, 1944.（第 2 页）",
    "",
    "## 习题2.1",
    "",
    "习题正文。",
    "",
    "## 如果紧接着第一次测量",
    "",
    "进行第二次测量，结果如何？",
    "",
    "## 第2章补充习题",
    "",
    "补充习题正文。",
    "",
    "\\*匀题4.5 题干。",
    "",
    "<!--page:4-->",
    "",
    "## A.1 矢量",
    "",
    "附录正文。",
    "",
    "<!--page:5-->",
    "",
    "# 索引",
    "",
    "21cm 线，21-centimeter line，6.5节",
    "",
    "## A",
    "",
    "附录正文。",
  ].join("\n");
  const { markdown: cleaned, stats } = normalizeMineruDocument(markdown, content);
  assert.match(cleaned, /^# 序$/m);
  assert.match(cleaned, /^## 第2章 定态薛定谔方程$/m);
  assert.match(cleaned, /^### 2\.1 定态$/m);
  assert.match(cleaned, /^\$\$\n\\frac\{a\}\{b\}=1\n\$\$$/m);
  assert.match(cleaned, /^习题2\.1$/m);
  assert.doesNotMatch(cleaned, /^#{1,6}\s+习题/m);
  assert.doesNotMatch(cleaned, /^#{1,6}\s+第2章补充习题/m);
  assert.doesNotMatch(cleaned, /^#{1,6}\s+如果紧接着第一次测量/m);
  assert.match(cleaned, /如果紧接着第一次测量进行第二次测量/);
  assert.match(cleaned, /\\\*习题4\.5 题干/);
  assert.doesNotMatch(cleaned, /^>\s*E\s*$/m);
  assert.match(cleaned, /> 10 这是一个真实脚注/);
  assert.match(cleaned, /^# 附录 线性代数$/m);
  assert.match(cleaned, /^## A\.1 矢量$/m);
  assert.match(cleaned, /^# 索引$/m);
  assert.doesNotMatch(cleaned, /^#{1,6}\s+书名页/m);
  assert.doesNotMatch(cleaned, /^#{1,6}\s+A$/m);
  assert.equal(stats.headingsRecovered, 3);
  assert.equal(stats.footnotesRemoved, 1);
  assert.equal(stats.footnotesKept, 2);
  assert.match(cleaned, /S\. Chandrasekhar/);
});
