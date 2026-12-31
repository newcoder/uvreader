import assert from "node:assert/strict";
import test from "node:test";

import { attachFormulaTag, formulaTagText, shareFormulaHtml } from "../apps/desktop/src/main/math-render.js";

test("formulaTagText extracts equation numbers and strips OCR bracket noise", () => {
  assert.equal(formulaTagText("\\frac{a}{b}=1\\tag{2.17}"), "(2.17)");
  assert.equal(formulaTagText("\\frac{a}{b}=1\\tag*{A.1}"), "A.1");
  assert.equal(formulaTagText("\\frac{a}{b}=1\\tag{4.47]}"), "(4.47)");
  assert.equal(formulaTagText("\\frac{a}{b}=1"), "");
});

test("attachFormulaTag appends a MathML label only once per render call", () => {
  const mathml = '<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mrow><mi>x</mi></mrow></math>';
  const tagged = attachFormulaTag(mathml, "x=1\\tag{1.2}");
  assert.match(tagged, /<mtext>\(1\.2\)<\/mtext><\/math>$/);
  const shared = shareFormulaHtml(mathml, true, "x=1\\tag{1.2}");
  assert.match(shared, /display="block"/);
  assert.match(shared, /<mtext>\(1\.2\)<\/mtext><\/math>$/);
  assert.equal(shareFormulaHtml("", true, "x=1\\tag{1.2}"), "");
});
