// Deterministic normalization of MinerU/pdf_tool Markdown before preview and
// EPUB packaging.
//
// pdf_tool's Markdown renderer emits MinerU equation blocks as bare LaTeX
// paragraphs without `$` delimiters. Wrapping exact equation blocks from the
// content list is a data-driven conversion (no language/pattern heuristics)
// that makes previews, drafts and EPUB builds render MathML. Structural and
// semantic repairs (missing headings, misclassified headings, footnote noise)
// are LLM-first in structure-repair.mjs; deterministic code intentionally does
// not guess book structure or language-specific conventions.

function equationMap(content) {
  const equations = new Map();
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || typeof block !== "object") continue;
    if (block.type !== "equation" && block.type !== "interline_equation") continue;
    const original = String(block.text ?? block.content ?? "").trim();
    if (!original) continue;
    let text = original;
    if (text.includes("$")) {
      const dollarCount = (text.match(/\$/g) || []).length;
      if (dollarCount !== 2 || !/\\tag\*?\{[^}]*\}/.test(text)) continue;
      text = text.replace(/\$/g, "").trim();
      if (!text) continue;
    }
    equations.set(original, text);
  }
  return equations;
}

function wrapEquationBlocks(markdown, content) {
  const source = String(markdown ?? "");
  const equations = equationMap(content);
  if (!equations.size || !source) return { markdown: source, count: 0 };
  let count = 0;
  const parts = source.replace(/\r\n?/g, "\n").split(/(\n{2,})/);
  const wrapped = parts.map((part) => {
    if (!part.trim()) return part;
    const equation = equations.get(part.trim());
    if (equation === undefined) return part;
    count += 1;
    return `$$\n${equation}\n$$`;
  });
  return { markdown: count ? wrapped.join("") : source, count };
}

export function wrapMineruEquationBlocks(markdown, content) {
  return wrapEquationBlocks(markdown, content).markdown;
}

export function normalizeMineruDocument(markdown, content) {
  const source = String(markdown ?? "");
  const wrapped = wrapEquationBlocks(source, content);
  return {
    markdown: wrapped.markdown,
    stats: { equationsWrapped: wrapped.count },
  };
}
