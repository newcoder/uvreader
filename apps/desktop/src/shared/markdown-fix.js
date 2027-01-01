// 提取工具(MinerU 等)偶尔把正文段落判成代码块(JSON type=code / md 里是无语言围栏),
// 段落因此显示成代码、里面的 $…$ 公式也不渲染。这里统一判定「这段文本其实是正文」。

// 像代码的特征(命中就不算正文)。
const CODE_HINT_RE = /(?:^\s{4,}\S|=>|\b(?:function|const|let|var|import|export|class|def|return|print|console\.|#include|public\s|private\s)\b|[{};]\s*$|\bself\b|\bdef\b)/m;
const CODE_CHAR_RE = /[{}[\]()<>;=]/g;

// Translation models sometimes over-escape LaTeX commands (turning `\mathbf`
// into `\\mathbf` in the parsed text). latex2mathml reads `\\` as a line break,
// so command names become separate letters and render as `mathbfrleq2`.
// Collapse an even backslash run before a known control word back to one
// backslash. Real TeX row breaks are kept: `\\` before whitespace/`&`, or
// `\\\command` (an odd run before a command) do not match.
const LATEX_COMMAND_NAMES = new Set(`alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega aleph beth gimel daleth hbar ell wp Re Im partial infty nabla emptyset varnothing forall exists nexists neg lnot sum prod coprod int iint iiint oint bigcup bigcap bigvee bigwedge bigoplus bigotimes bigodot biguplus bigsqcup frac dfrac tfrac cfrac sqrt root binom choose over atop above brace brack left right middle big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr langle rangle lfloor rfloor lceil rceil lbrace rbrace lbrack rbrack vert lVert rvert rVert lvert rvert backslash overline underline overbrace underbrace widehat widetilde hat bar vec dot ddot dddot tilde breve check acute grave mathring mathbf mathrm mathit mathcal mathbb mathfrak mathsf mathtt mathnormal boldsymbol bm text textrm textbf textit textnormal textcircled operatorname mathop mathbin mathrel mathord mathopen mathclose mathpunct mathinner displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits substack tag color textcolor boxed phantom hphantom vphantom smash cancel colorbox fbox overset underset stackrel xrightarrow xleftarrow le leq ge geq ne neq equiv approx sim simeq cong propto lt gt ll gg prec succ preceq succeq subset subseteq supset supseteq in ni not notin owns parallel nparallel perp mid nmid models vdash dashv Vdash rightarrow leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow implies impliedby mapsto longrightarrow longleftarrow to gets iff uparrow downarrow updownarrow nearrow searrow swarrow nwarrow times cdot cdotp div pm mp ast star circ bullet oplus ominus otimes oslash odot wedge vee cap cup uplus sqcap sqcup setminus smallsetminus triangleleft triangleright wr diamond bigtriangleup bigtriangledown lhd rhd unlhd unrhd quad qquad enspace thinspace hspace vspace hfill sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp lim limsup liminf max min sup inf arg det dim deg gcd hom ker Pr mod bmod pmod begin end bf it rm sl sf tt lesssim gtrsim lessgtr nless ngtr leqslant geqslant`.trim().split(/\s+/));

export function normalizeOverEscapedLatex(latex) {
  const value = String(latex ?? "");
  if (!value.includes("\\\\")) return value;
  return value.replace(/(?<!\\)((?:\\\\)+)([A-Za-z]+)/g, (whole, _slashes, name) => (
    LATEX_COMMAND_NAMES.has(name) ? `\\${name}` : whole
  ));
}

// MinerU's inline-equation content occasionally already carries its own
// `$...$` plus trailing text (`"$E ^ { k }$ (@)"`), and the markdown renderer
// wraps that again: `$$E ^ { k }$ (@)$`. The extra outer dollars shift `$`
// pairing for the whole paragraph, so prose goes to latex2mathml (spaces
// collapse, CJK becomes <mi>) and real formulas stay raw. Unwrap only that
// shape; real display math (`$$a+b$$`) has no inner single-dollar pair.
export function normalizeDollarMathDelimiters(markdown) {
  const text = String(markdown ?? "");
  if (!text.includes("$$")) return text;
  // Protect balanced single-line display math (`$$...$$`) first so a closing
  // `$$` followed by prose and inline math is never mistaken for a broken pair.
  const displays = [];
  const masked = text.replace(/\$\$[^$\n]+\$\$/g, (whole) => `\uE100${displays.push(whole) - 1}\uE101`);
  return masked
    .replace(/\$\$([^$\n]+)(?<!\\)\$([^$\n]+)(?<!\\)\$/g, (_whole, math, rest) => `$${math}$${rest}`)
    .replace(/\uE100(\d+)\uE101/g, (_whole, index) => displays[Number(index)] || "");
}

// pdf_tool's Markdown renderer writes MinerU `equation` blocks as bare LaTeX
// paragraphs without `$` delimiters. Wrap only unambiguous formula-only
// paragraphs so previews/builds render them as display math while prose,
// lists, tables and code fences stay untouched.
const BARE_MATH_WORD_WHITELIST = new Set(
  "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln exp lim max min sup inf arg det dim deg gcd hom ker mod bmod pmod".split(" "),
);

function looksLikeBareDisplayMathLines(lines) {
  if (!lines.length) return false;
  const joined = lines.map((line) => line.trim()).join(" ");
  if (!joined || joined.length > 4000) return false;
  if (joined.includes("$")) return false;
  if (/(?<!\\)\\[\[(]/.test(joined)) return false;
  const first = lines[0].trim();
  if (/^(?:#{1,6}\s|>|!\[|<|```)/.test(first)) return false;
  if (/!\[[^\]]*\]\(|\]\([^)]*\)/.test(joined)) return false;
  if (lines.length === 1 && /^\|.*\|$/.test(first) && first.length > 2) return false;
  if (
    lines.length > 1 &&
    lines.some((line) => /^(?:#{1,6}\s|>|!\[|<|```|\||[-*+]\s|\d+[.)]\s)/.test(line.trim()))
  ) {
    return false;
  }
  let body = joined;
  const bullet = body.match(/^[-*+]\s+(.+)$/s);
  if (bullet) {
    body = bullet[1].trim();
    if (!/^(?:\\[A-Za-z]|[_^{([|A-Za-z0-9\\])/.test(body)) return false;
  }
  const ordered = body.match(/^\d+[.)]\s+(.+)$/s);
  if (ordered) {
    body = ordered[1].trim();
    if (!/\\[A-Za-z]/.test(body)) return false;
  }
  const hasCommand = /\\[A-Za-z]+/.test(body);
  const hasScript = /[_^]\s*\{/.test(body);
  if (!hasCommand && !hasScript) return false;
  const withoutMeta = body
    .replace(/\\text\s*\{[^{}]*\}/g, "")
    .replace(/\\tag\{[^}]*\}/g, "");
  const hasStrong = /\\[A-Za-z]+/.test(withoutMeta) || /[_^]\s*\{/.test(withoutMeta);
  const hasTag = /\\tag\{[^}]*\}/.test(body);
  if (!hasStrong && !(hasTag && /[=<>+\-*/^_]/.test(withoutMeta))) return false;
  if (!/[=<>^_\\]/.test(withoutMeta)) return false;
  const prose = body
    .replace(/\\(?:begin|end)\s*\{[^}]*\}/g, " ")
    .replace(/\\text\s*\{[^{}]*\}/g, " ")
    .replace(/\\[A-Za-z]+/g, " ")
    .replace(/\\[{}()[\],;!]/g, " ")
    .replace(/\\./g, " ");
  const words = (prose.match(/[A-Za-z]{4,}/g) || []).filter(
    (word) => !BARE_MATH_WORD_WHITELIST.has(word.toLowerCase()),
  );
  if (words.length >= 3) return false;
  if (/[\u4e00-\u9fff]/.test(body)) {
    const cjk = (body.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cjk > 40) return false;
    if (!/[=<>^_]/.test(withoutMeta) && !/\\begin/.test(body) && !/^[\\{]/.test(body)) {
      return false;
    }
  }
  if (/[。！？]/.test(body)) {
    if (!/(?:\\[A-Za-z]{2,}|[_^]\s*\{)/.test(withoutMeta) || !/[=<>^_\\]/.test(withoutMeta)) {
      return false;
    }
  }
  return true;
}

export function normalizeBareDisplayMath(markdown) {
  const source = String(markdown ?? "");
  if (!source.includes("\\")) return source;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  let inDisplayMath = false;
  for (let index = 0; index < lines.length; ) {
    const line = lines[index];
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      out.push(line);
      index += 1;
      continue;
    }
    if (!inFence && (trimmed === "$$" || trimmed === "\\[" || trimmed === "\\]")) {
      if (trimmed === "\\]") inDisplayMath = false;
      else inDisplayMath = !inDisplayMath;
      out.push(line);
      index += 1;
      continue;
    }
    if (inFence || inDisplayMath || !trimmed) {
      out.push(line);
      index += 1;
      continue;
    }
    const block = [];
    while (
      index < lines.length &&
      lines[index].trim() &&
      !/^```/.test(lines[index].trim())
    ) {
      block.push(lines[index]);
      index += 1;
    }
    let candidate = block;
    const joinedBlock = block.map((item) => item.trim()).join(" ");
    if (joinedBlock.includes("$")) {
      const dollarCount = (joinedBlock.match(/\$/g) || []).length;
      if (dollarCount === 2 && /\\tag\{[^}]*\}/.test(joinedBlock)) {
        candidate = block.map((item) => item.replace(/\$/g, ""));
      }
    }
    if (looksLikeBareDisplayMathLines(candidate)) {
      out.push("$$", candidate.map((item) => item.trim()).join(" "), "$$");
    } else {
      out.push(...block);
    }
  }
  return out.join("\n");
}

// MinerU 有时会把 ⊙（圆圈加一点，逐元素乘积）误识成
// "\textcircled{<}^{\mathfrak{H}}]" 甚至去掉上下标后的 "\textcircled<H]"。
// 在提取后规范成标准 \odot，让原子公式和翻译块都按同一个符号渲染。
const OCR_CIRCLED_DOT_LATEX_RE = /(?:`{1,2}[ \t]*)?\\textcircled[ \t]*\{[ \t]*<[ \t]*\}[ \t]*\^[ \t]*\{[ \t]*(?:\\(?:mathfrak|mathcal|mathrm|mathbf)[ \t]*\{[ \t]*H[ \t]*\}|H)[ \t]*\}[ \t]*\](?:`{1,2})?/g;
const OCR_CIRCLED_DOT_TEXT_RE = /(?:`{1,2}[ \t]*)?\\textcircled[ \t]*<[ \t]*H[ \t]*\](?:`{1,2})?/g;

// Figure-step labels are circled characters in the PDF; MinerU sometimes
// emits them as `\textcircled{C}`, `\textcircled{d}` or doubly wrapped
// `\textcircled { \textcircled { 2 } }`. `latex2mathml` does not support
// `\textcircled`, so the raw command leaks into the rendered book.
const CIRCLED_CHAR_GLOBAL_RE = /[\u2460-\u2473\u24EA\u24B6-\u24E9\u3251-\u325F\u32B1-\u32BF]/gu;

function textCircledTokens(text) {
  const raw = String(text ?? "");
  const tokens = [];
  const startRe = /\\textcircled\b\s*\{/g;
  let match;
  while ((match = startRe.exec(raw))) {
    const open = raw.indexOf("{", match.index);
    let depth = 0;
    let end = open;
    for (; end < raw.length; end += 1) {
      if (raw[end] === "{") depth += 1;
      else if (raw[end] === "}") {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      }
    }
    if (depth !== 0) continue;
    tokens.push({
      start: match.index,
      end,
      text: raw.slice(match.index, end),
      inner: raw.slice(open + 1, end - 1),
    });
    startRe.lastIndex = end;
  }
  return tokens;
}

function resolveTextCircledLabel(inner) {
  let value = String(inner ?? "").trim();
  for (let guard = 0; guard < 4; guard += 1) {
    const tokens = textCircledTokens(value);
    if (tokens.length !== 1 || tokens[0].start !== 0 || tokens[0].end !== value.length) break;
    value = tokens[0].inner.trim();
  }
  return value;
}

function circledCharForLabel(value) {
  const label = String(value ?? "").trim();
  if (/^[0-9]{1,2}$/.test(label)) {
    const number = Number(label);
    if (number === 0) return "\u24EA";
    if (number >= 1 && number <= 20) return String.fromCodePoint(0x2460 + number - 1);
    if (number >= 21 && number <= 35) return String.fromCodePoint(0x3251 + number - 21);
    if (number >= 36 && number <= 50) return String.fromCodePoint(0x32B1 + number - 36);
    return "";
  }
  if (/^[A-Z]$/.test(label)) return String.fromCodePoint(0x24B6 + label.charCodeAt(0) - 65);
  if (/^[a-z]$/.test(label)) return String.fromCodePoint(0x24D0 + label.charCodeAt(0) - 97);
  return "";
}

function normalizeCircledLabels(text) {
  const value = String(text ?? "");
  if (!value.includes("\\textcircled")) return value;
  const tokens = textCircledTokens(value);
  if (!tokens.length) return value;
  let out = "";
  let last = 0;
  for (const token of tokens) {
    const replacement = circledCharForLabel(resolveTextCircledLabel(token.inner)) || token.text;
    out += value.slice(last, token.start) + replacement;
    last = token.end;
  }
  return out + value.slice(last);
}

// Replace `\textcircled{...}` tokens inside one formula with the real circled
// characters from the matching PDF text-layer slice. Only when the count
// matches exactly, so alignment mistakes never move a label onto another slot.
export function restoreCircledLabels(raw, layerText) {
  const tokens = textCircledTokens(raw);
  if (!tokens.length) return raw;
  const chars = String(layerText ?? "").match(CIRCLED_CHAR_GLOBAL_RE) || [];
  if (chars.length !== tokens.length) return raw;
  const value = String(raw ?? "");
  let out = "";
  let last = 0;
  tokens.forEach((token, index) => {
    out += value.slice(last, token.start) + chars[index];
    last = token.end;
  });
  return out + value.slice(last);
}

export function repairOcrMathSymbols(markdown) {
  const cleaned = String(markdown || "")
    .replace(OCR_CIRCLED_DOT_LATEX_RE, "\\odot")
    .replace(OCR_CIRCLED_DOT_TEXT_RE, "⊙");
  return normalizeCircledLabels(cleaned);
}

// 判定:够长 + 去掉公式后没有代码 / LaTeX 特征 + 有句子和足够多的词。
export function looksLikeProseBlock(text) {
  const value = String(text || "").trim();
  if (value.length < 40) return false;
  // 先把 $…$ 公式、HTML 上标和选项标记摘掉:LaTeX 的花括号、`<sup>` 和
  // `(A) (B)` 都不是「代码」证据。否则带选项的题干会被误判成代码块。
  const prose = value
    .replace(/<[^>]+>/g, " ")
    .replace(/\$\$[\s\S]+?\$\$|\$[^$\n]+?\$/g, " ")
    .replace(/[(（]\s*[A-DＡ-Ｄ]?\s*[)）]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (prose.length < 20) return false;
  if (CODE_HINT_RE.test(prose)) return false;
  if (/\\[a-zA-Z]{2,}/.test(prose)) return false;
  if ((prose.match(CODE_CHAR_RE) || []).length / prose.length > 0.03) return false;
  const sentences = (prose.match(/[.!?。;](?:\s+|$)/g) || []).length;
  const cjk = (prose.match(/[\u4e00-\u9fff]/g) || []).length;
  const words = (prose.match(/\s+/g) || []).length + Math.floor(cjk / 2);
  return sentences >= 1 && words >= 8;
}

// 无语言标记的围栏 + 内容像正文 → 「假代码块」,拆回段落;真代码块保留。
export function isProseFence(info, body) {
  return !String(info || "").trim() && looksLikeProseBlock(body);
}

export function unwrapProseFences(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let fence = null;
  const flush = () => {
    if (!fence) return;
    const body = fence.lines.join("\n");
    if (isProseFence(fence.info, body)) {
      out.push("", body.trim(), "");
    } else {
      out.push(`\`\`\`${fence.info}`, ...fence.lines, "```");
    }
    fence = null;
  };
  for (const line of lines) {
    const start = line.trim().match(/^```(.*)$/);
    if (fence) {
      if (start) flush();
      else fence.lines.push(line);
      continue;
    }
    if (start) {
      fence = { info: start[1], lines: [] };
      continue;
    }
    out.push(line);
  }
  if (fence) flush();
  return out.join("\n");
}

// MinerU 有时把「答案/解析」的第一行并进题干(2026 浙江 1 月物理第 6 题):
// `6. … D. …【详解】AB. …`。这里只在围栏外、且标记前有正文时插入换行,
// 让后面的题目解析器/AI 提示词都能把这个标记当作独立段落。
export function splitInlineAnswerMarkers(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    // 只拆「非空白字符 + 可选空格 + 标记」;行首标记本来就是独立段落。
    const rebuilt = line.replace(/([^\s])\s*(?=【\s*(?:(?:参考|标准|正确)?答案|解析|详解|分析|小问[^】]*详解)\s*】)/g, "$1\n");
    if (rebuilt === line) {
      out.push(line);
      continue;
    }
    out.push(...rebuilt.split("\n"));
  }
  return out.join("\n");
}

// DOCX/网页导出常把「参考程序」的每一行都当普通段落,中间还夹空行,
// 结果代码没有围栏。这里把连续的代码样段落重新包成一块,交给后面的格式化器。
const PROSE_CODE_START = /^\s*(?:#\s*(?:include|define|pragma)\b|using\s+namespace\b|\/\/|\/\*|(?:int|long|short|char|bool|float|double|void|unsigned|signed|const|static|struct|class|enum|typedef|template|namespace|return|if|else|for|while|do|switch|case|break|continue|goto|try|catch|throw|new|delete|public|private|protected|std::|string|vector|map|set|pair|queue|stack|deque)\b)/;

function looksLikeProseCodeLine(line) {
  const text = String(line || "").trim();
  if (!text) return false;
  if (/[\u4e00-\u9fff]/.test(text) && !/^(?:\/\/|\/\*|\*)/.test(text) && !/[;{}]|<<|>>/.test(text)) return false;
  if (/^(?:#\s*(?:include|define|pragma)\b|using\s+namespace\b|\/\/|\/\*|\*\/|[{}]|[+\-]{1,2}[A-Za-z_])/.test(text)) return true;
  if (/^(?:int|long|short|char|bool|float|double|void|unsigned|signed|const|static|struct|class|enum|typedef|template|namespace|return|if|else|for|while|do|switch|case|break|continue|goto|try|catch|throw|new|delete|public|private|protected|std::|string|vector|map|set|pair|queue|stack|deque)\b/.test(text)) return true;
  if (/[;{}]\s*$/.test(text)) return true;
  return /^[A-Za-z_]\w*(?:\s*\[[^\]]*\])?\s*(?:=|\+=|-=|\*=|<<|>>|\.|->)/.test(text);
}

export function fenceProseCode(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      out.push(line);
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        out.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) out.push(lines[index]);
      continue;
    }
    if (!PROSE_CODE_START.test(line)) {
      out.push(line);
      continue;
    }
    const code = [];
    let at = index;
    while (at < lines.length) {
      if (!lines[at].trim()) {
        at += 1;
        continue;
      }
      if (!looksLikeProseCodeLine(lines[at])) break;
      code.push(lines[at].replace(/\s+$/, ""));
      at += 1;
    }
    if (code.length < 2) {
      out.push(line);
      continue;
    }
    out.push("```", ...code, "```");
    index = at - 1;
  }
  return out.join("\n");
}

// MinerU 按页切块:一段程序跨页时会被切成两个相邻的无语言围栏(第二段通常从行号继续,
// 如 22 memset…),md 里就成了两段代码。这里把这种「跨页截断」的围栏并回一段:
// 中间只能有空行/页标记;两段都必须是没语言标记的裸围栏;第二段第一行要以行号开头,
// 或两段只是被空行/页标记隔开且不像两个独立程序。有文字/题目标签隔开的一律不动。
export function joinSplitCodeFences(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let open = null;
  lines.forEach((line, index) => {
    const match = line.trim().match(/^```(.*)$/);
    if (!match) return;
    if (!open) {
      open = { start: index, info: String(match[1] || "").trim(), bodyStart: index + 1 };
      return;
    }
    blocks.push({ start: open.start, info: open.info, bodyStart: open.bodyStart, end: index });
    open = null;
  });
  if (blocks.length < 2) return lines.join("\n");
  const drop = new Set();
  for (let index = 0; index < blocks.length - 1; index += 1) {
    const first = blocks[index];
    const second = blocks[index + 1];
    if (first.info || second.info) continue;
    const between = lines.slice(first.end + 1, second.start);
    const pageBreak = between.some((line) => /^\s*<!--\s*page:\s*\d+\s*-->\s*$/i.test(line));
    const onlyFurniture = between.every((line) => !line.trim() || /^\s*<!--\s*page:\s*\d+\s*-->\s*$/i.test(line));
    if (!onlyFurniture) continue;
    const firstBody = lines.slice(first.bodyStart, first.end).filter((line) => line.trim());
    const secondBody = lines.slice(second.bodyStart, second.end).filter((line) => line.trim());
    if (!firstBody.length || !secondBody.length) continue;
    if (!pageBreak) {
      const secondNumber = /^\s*(\d{1,3})[\s.]/.exec(secondBody[0]);
      if (secondNumber) {
        const firstNumber = /^\s*(\d{1,3})[\s.]/.exec(firstBody[firstBody.length - 1]);
        if (firstNumber && Number(secondNumber[1]) !== Number(firstNumber[1]) + 1) continue;
      } else {
        // 连续两个代码块之间只有空行:多半是同一段程序被分页/分块。
        // 只有「上一段已经以 } 收尾、下一段又从 #include 重新开始」才当成两个程序。
        const firstLast = firstBody[firstBody.length - 1].trim();
        const secondFirst = secondBody[0].trim();
        if (/}\s*$/.test(firstLast) && /^(?:#\s*include|using\s+namespace)/.test(secondFirst)) continue;
      }
    }
    for (let line = first.end; line <= second.start; line += 1) drop.add(line);
    // 合并后的块继续参与下一轮(整段程序跨三页也能接上)。
    blocks[index + 1] = { ...second, start: first.start, info: "", bodyStart: first.bodyStart };
  }
  if (!drop.size) return lines.join("\n");
  return lines.filter((_line, index) => !drop.has(index)).join("\n");
}

// 代码块行号:PDF 的「完善程序」在页边印行号,提取时会被当成代码正文(`22 memset(...)`)。
// 只在**行号连续**且至少 3 行时剥掉,避免误伤代码里的数字(`for (i = 0; …)` / 常量表)。
export function stripCodeLineNumbers(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  let inFence = false;
  let bodyStart = 0;
  const strips = [];
  const flush = (end) => {
    if (!inFence) return;
    const body = [];
    for (let index = bodyStart; index < end; index += 1) {
      if (lines[index].trim()) body.push(index);
    }
    if (body.length < 3) return;
    // 找**最长的连续行号段**(真实情况常是「前半代码、后半带页边行号」,
    // 不能要求从第一行就开始带号)。号码必须严格 +1,遇到非行号/跳号就断开。
    let best = { start: 0, count: 0 };
    let runStart = 0;
    let runCount = 0;
    let expected = null;
    body.forEach((lineIndex, position) => {
      const match = /^\s*(\d{1,3})[\s.:、]\s*\S/.exec(lines[lineIndex]);
      const value = match ? Number(match[1]) : Number.NaN;
      if (!match) {
        runCount = 0;
        expected = null;
        return;
      }
      if (runCount > 0 && value > expected - 1 && value <= expected + 3) {
        // 允许 ≤3 的跳号:提取时常把空行的行号漏掉(实测 22,23,25,26,27,28,30 …)
        runCount += 1;
      } else {
        runStart = position;
        runCount = 1;
      }
      expected = value + 1;
      if (runCount > best.count) best = { start: runStart, count: runCount };
    });
    // 两种可信形状:①行号段占整块一半以上;②行号段一直延到块尾(跨页合并后的后半段)。
    const endsAtBlock = best.start + best.count === body.length;
    if (best.count >= 3 && (best.count >= Math.ceil(body.length * 0.5) || endsAtBlock)) {
      // 记的是**闭区间**的最后一行的下一个位置,和下面 for (index < end) 对齐。
      strips.push([body[best.start], body[best.start + best.count - 1] + 1]);
    }
    // 跨页代码里页边行号可能独占一行(如 CSP2021 第 39、43 行):至少两个且递增,
    // 才按家具行号删除。C/C++ 里独占一行的纯数字不可能是正常语句。
    const bare = body.filter((lineIndex) => /^\s*\d{1,3}\s*$/.test(lines[lineIndex]));
    if (bare.length >= 2) {
      const values = bare.map((lineIndex) => Number(lines[lineIndex].trim()));
      if (values.every((value, position) => position === 0 || value > values[position - 1])) {
        for (const lineIndex of bare) lines[lineIndex] = "";
      }
    }
    // 带前导 0 的孤立页码(如 `03`)在 C/C++ 代码里几乎不可能是语句。
    for (const lineIndex of body) {
      if (/^\s*0\d{1,3}\s*$/.test(lines[lineIndex])) lines[lineIndex] = "";
    }
  };
  lines.forEach((line, index) => {
    if (!/^\s*```/.test(line)) return;
    if (!inFence) {
      inFence = true;
      bodyStart = index + 1;
      return;
    }
    flush(index);
    inFence = false;
  });
  if (inFence) flush(lines.length);
  if (!strips.length) return lines.join("\n");
  for (const [start, end] of strips) {
    for (let index = start; index < end; index += 1) {
      lines[index] = lines[index].replace(/^\s*\d{1,3}[\s.:、]\s*/, "");
    }
  }
  return lines.join("\n");
}

// Kangxi radicals (U+2F00–U+2FDF) and CJK radical supplements (U+2E80–U+2EFF)
// look like normal hanzi but are different codepoints: "⽬錄" is not "目錄",
// so TOC detection, note matching and search all miss. NFKC maps the Kangxi
// block, but the supplement forms below have no decomposition, so map them by
// hand (the traditional form matches what NFKC does for the Kangxi block).
const CJK_RADICAL_RE = /[\u2E80-\u2EFF\u2F00-\u2FDF\uF900-\uFAFF]/g;
const RADICAL_MAP = new Map([
  ["\u2EA0", "民"], // ⺠ CJK RADICAL CIVILIAN
  ["\u2EC6", "角"], // ⻆ CJK RADICAL SIMPLIFIED HORN
  ["\u2ED1", "長"], // ⻑ CJK RADICAL LONG ONE
  ["\u2ED8", "青"], // ⻘ CJK RADICAL BLUE
  ["\u2EDD", "食"], // ⻝ CJK RADICAL EAT ONE
  ["\u2EE3", "骨"], // ⻣ CJK RADICAL BONE
  ["\u2EE4", "鬼"], // ⻤ CJK RADICAL GHOST
  ["\u2EF1", "龜"], // ⻱ CJK RADICAL TURTLE
]);
export function normalizeCjkRadicals(value) {
  return String(value || "").replace(CJK_RADICAL_RE, (char) => RADICAL_MAP.get(char) || char.normalize("NFKC"));
}

// OCR/underline markup: MinerU sometimes wraps a whole paragraph in `<u>` or
// escapes it as `&lt;u&gt;`. The book renderer treats raw HTML as text, so it
// would show the tags literally. Keep the text, drop the wrapper.
export function stripOcrUnderline(value) {
  return String(value || "")
    .replace(/<\/?u\b[^>]*>/gi, "")
    .replace(/&lt;\/?u\b[^&]*?&gt;/gi, "");
}

// One note marker is often split into several `<sup>` fragments by OCR:
//   <sup>[</sup>309<sup>]</sup>   or   <su p>[103]</sup>
// The marker regexes then see "[" and "]" as two labels and the real note
// never links. Repair only these structural shapes; ordinary superscripts are
// left alone, so prose is never rewritten.
// IEEE/ACM PDFs often embed curly quotes and en dashes through a legacy font
// encoding that extracts as `ł`/`ž`/`ś` (e.g. `łTATž`, `pp. 434ś439`). Repair
// only when the book actually shows the paired quote glyphs or digit ranges so
// genuine Polish/Czech names are not touched.
export function repairOcrQuoteGlyphs(value) {
  let text = String(value ?? "");
  if (!text) return text;
  const leftQuotes = (text.match(/ł/g) || []).length;
  const rightQuotes = (text.match(/ž/g) || []).length;
  if (leftQuotes >= 2 && rightQuotes >= 2) {
    text = text.replace(/ł/g, "“").replace(/ž/g, "”");
  }
  return text.replace(/(\d)\s*ś\s*(\d)/g, "$1–$2");
}

export function normalizeSupMarkup(value) {
  let text = String(value || "")
    .replace(/<\s*su\s*p\b([^>]*)>/gi, "<sup$1>")
    .replace(/<\s*\/\s*su\s*p\s*>/gi, "</sup>")
    .replace(/<\s*\/\s*sup\s*>/gi, "</sup>")
    .replace(/<\s*sup\s+([^>]*)>/gi, "<sup $1>");
  // Join a bracket pair around one number, whether the number is plain text or
  // in its own <sup>.
  text = text.replace(
    /<sup>\s*([\[（(])\s*<\/sup>\s*(?:<sup\b[^>]*>\s*)?([0-9０-９]{1,4}|[\u2460-\u2473\u24EA-\u24F4\u2776-\u2793\u3251-\u325F\u32B1-\u32BF])(?:\s*<\/sup>)?\s*<sup>\s*([\]）)])\s*<\/sup>/gu,
    "<sup>$1$2$3</sup>",
  );
  // A leftover lone bracket is not a note number; keep the bracket as text
  // rather than a superscript fragment.
  return text.replace(/<sup>\s*([\[\]()（）])\s*<\/sup>/gi, "$1");
}

// 脚注/尾注标记:正文里是 `[1]` 的上标引用,标题和目录里不应该出现。
// MinerU 的标题行常把标记写成 `<sup>[1]</sup>`;渲染时它被转义成文字,于是
// 目录里直接看到 "<sup>[1]</sup>"。标题清理和导航生成共用这一个函数。
export function stripNoteMarkers(value) {
  return stripOcrUnderline(normalizeCjkRadicals(value))
    .replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, " ")
    .replace(/&lt;sup\b[^&]*?&gt;[\s\S]*?&lt;\/sup&gt;/gi, " ")
    .replace(/(?:\^|\\\^)\s*\{\s*\d{1,3}\s*\}/g, " ")
    .replace(/(?:\^|\\\^)\s*\[\s*\d{1,3}\s*\]/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

// 「集合论的一种公理化 $^{①}$」「论大规模计算机器的原理 $^{①②}$」。
// 导航目录用的是标题纯文本,不清掉就会在目录里看到 $ ^ { } 这些符号。
function repairLetterSpacedHeading(value) {
  return String(value || "")
    // Letter-spaced small caps from OCR: "AB ST RA CT" -> "ABSTRACT".
    .replace(
      /(?<![A-Za-z])([A-Z]{2}(?:[ \t]+[A-Z]{2}){2,})(?![A-Za-z])/g,
      (run) => run.replace(/[ \t]+/g, ""),
    );
}

export function cleanChapterTitle(value) {
  let title = String(value || "");
  title = stripNoteMarkers(title);
  title = title.replace(/\\([\\`*_{}#+\-.!>、])/g, "$1");
  title = title.replace(/`([^`]*)`/g, "$1");
  title = title.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\*([^*\n]+)\*/g, "$1").replace(/__([^_]+)__/g, "$1");
  title = title.replace(/\\\(([\s\S]*?)\\\)/g, "$1").replace(/\$([^$]*)\$/g, "$1");
  title = title.replace(/\\[a-zA-Z]+\s*/g, " ");
  title = title.replace(/[\^_]\s*\{([^{}]*)\}/g, "$1");
  title = title.replace(/[{}]/g, "").replace(/[\^_]/g, " ");
  title = repairLetterSpacedHeading(title);
  return title.replace(/\s+/g, " ").trim();
}

// R2:把上游标了 continuation 的半句接回上一行(pdf_tool 只在页首、且不像标题时才标)。
export function joinContinuationLines(markdown, texts) {
  const wanted = new Set(
    (Array.isArray(texts) ? texts : []).map((text) => String(text || "").replace(/\s+/g, " ").trim()).filter(Boolean),
  );
  if (!wanted.size) return String(markdown || "");
  const out = [];
  for (const line of String(markdown || "").split(/\r?\n/)) {
    const value = line.replace(/\s+/g, " ").trim();
    if (!value || !wanted.has(value)) {
      out.push(line);
      continue;
    }
    let at = out.length - 1;
    while (at >= 0 && !out[at].trim()) at -= 1;
    const last = at >= 0 ? out[at].trim() : "";
    // 页首的新题/选项/标题即使被上游标了 continuation,也不能接到上一行:
    // 典型是跨页后 `5）若输入…` 被粘到上一题选项 D 后面。
    const startsBlock = /^(?:\d{1,3}\s*[.、．)）]\s*\S|[A-H]\s*[.、．)）]\s*\S|#{1,6}\s)/.test(value);
    const lastIsPageMark = /^<!--\s*page:\s*\d+\s*-->$/i.test(last);
    if (at >= 0 && !startsBlock && !lastIsPageMark && !/^[!|#>`]/.test(last)) out[at] = joinInlineFragment(out[at], value);
    else out.push(line);
    wanted.delete(value);
  }
  return out.join("\n");
}

// 把被误判成标题的半句接回上一行:中文直接接;任一侧是拉丁字符时补一个空格。
export function joinInlineFragment(text, fragment) {
  const head = String(text ?? "").replace(/\s+$/, "");
  const tail = String(fragment ?? "").trim();
  if (!head) return tail;
  if (!tail) return head;
  const needSpace = /[A-Za-z0-9]$/.test(head) || /^[A-Za-z0-9]/.test(tail);
  return `${head}${needSpace ? " " : ""}${tail}`;
}

// 标题合理性:提取工具会把「页首/页尾被截断的半句」误判成标题(用户实测:一句的
// 最后三个字「的努力？」成了子标题)。这些规则只用来判断「不像标题」,命中就把那行
// 当回正文,接进上一章。
const HEADING_PARTICLE_START = /^[的地得着吗呢吧啊呀]\s*/;
const HEADING_MID_PUNCT_END = /[，、；：,;:]$/;
const HEADING_SHORT_SENTENCE = /^.{0,6}[。？！?!]$/;
const HEADING_LOWERCASE_START = /^[a-z][a-z0-9'’-]*(\s|$)/;

export function looksLikeHeadingTitle(value) {
  const title = String(value || "").trim();
  if (!title) return false;
  if (HEADING_PARTICLE_START.test(title)) return false;
  if (HEADING_MID_PUNCT_END.test(title)) return false;
  if (HEADING_SHORT_SENTENCE.test(title)) return false;
  // 纯英文里的小写开头多半是上一句的续写;含中文的标题(如「iPhone 使用指南」)照旧。
  if (!/[\u3400-\u9fff]/.test(title) && HEADING_LOWERCASE_START.test(title)) return false;
  return true;
}

// 提取出的 Markdown → 章节:按 1–3 级标题分;标题缺失时交给调用方按长度分块。
// 两个去噪规则(用户反馈「目录有点乱」):
//   ① 标题清成纯文本(见 cleanChapterTitle);
//   ② 连续的重复标题不当新章(页眉/书名在每页重复,提取出来会变成一串同名章节)。
export function splitMarkdownChapters(markdown, { bookTitle = "", keepTitle = null } = {}) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const lineStarts = [];
  {
    let cursor = 0;
    for (const line of lines) {
      lineStarts.push(cursor);
      cursor += line.length + 1;
    }
  }
  const chapters = [];
  const book = cleanChapterTitle(bookTitle).replace(/\s+/g, "").toLowerCase();
  let current = { title: "", lines: [], level: 1, rawLevel: 0, offset: 0 };
  let inFence = false;
  let headingsSeen = 0;
  const push = (keepEmptyParent = false) => {
    const text = current.lines.join("\n").trim();
    // 标题后面紧跟下一级标题时,这一章是「空的」——但目录条目(如文章标题
    // 《形式主义的数学基础》《关于 EDVAC 报告的第一份草稿》)指的就是这里,丢了它
    // 目录条目就找不到落点。所以目录点名要的标题,空章也保留(就是它的标题页)。
    // 与标题层级结构一致: 标题后直接出现更深一级标题时,它是父级容器标题,
    // 即使没有正文也要保留; 语言/编号格式与此无关。
    const structuralParent = keepEmptyParent && Boolean(current.title);
    const keepEmpty = !text && current.title && (
      structuralParent ||
      (typeof keepTitle === "function" && keepTitle(current.title) === true)
    );
    if (text || keepEmpty) chapters.push({ title: current.title, text, level: current.level || 1, offset: current.offset || 0 });
    current = { title: "", lines: [], level: 1, rawLevel: 0, offset: 0 };
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^```/.test(line.trim())) inFence = !inFence;
    const heading = !inFence && line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (heading) {
      const headingOffset = lineStarts[index] || 0;
      let title = cleanChapterTitle(heading[2]).slice(0, 80);
      // 半句碎片(如页首的「的努力？」)不是标题:去掉井号,接回上一行末尾。
      if (!title) continue;
      // 上游偶尔把标题拆成两行(如「第」+「4章 电磁学」):标题极短、下一行像是续写 → 合并成一条标题,
      // 否则「第4章」这类条目在正文里根本找不到对应章节(表现为导航缺章)。
      if (
        title.length <= 2 &&
        !/[。.?!？!，,]/.test(title) &&
        /^(?:\p{N}{1,4}|[\p{L}])$/u.test(title)
      ) {
        let next = index + 1;
        while (next < lines.length && !lines[next].trim()) next += 1;
        const tail = (lines[next] || "").replace(/^#{1,3}\s*/, "").trim();
        if (tail && /^\p{N}/u.test(tail) && !/[。.?!？!]$/.test(tail.slice(-1)) && tail.length <= 30) {
          title = cleanChapterTitle(`${title}${tail}`).slice(0, 80);
          index = next;
        }
      }
      if (!looksLikeHeadingTitle(title)) {
        let at = current.lines.length - 1;
        while (at >= 0 && !String(current.lines[at]).trim()) at -= 1;
        const last = at >= 0 ? String(current.lines[at]).trim() : "";
        // 上一行是图片/表格/标题时不要往上粘,单独成行更安全。
        if (at >= 0 && !/^[!|#>`]/.test(last)) current.lines[at] = joinInlineFragment(current.lines[at], heading[2]);
        else current.lines.push(heading[2].trim());
        continue;
      }
      const key = title.replace(/\s+/g, "").toLowerCase();
      const last = chapters.length ? chapters[chapters.length - 1] : null;
      const previous = current.title ? current.title.replace(/\s+/g, "").toLowerCase() : (last ? last.title.replace(/\s+/g, "").toLowerCase() : "");
      // 页眉/书名重复出现的标题:并进上一章,不另开一章(标题行本身也丢掉)。
      if (key === previous || (book && key === book)) continue;
      const nextLevel = Math.min(3, heading[1].length);
      const currentHasText = current.lines.some((line) => String(line).trim());
      // Parent headings that only introduce deeper headings are structural
      // containers (part/chapter divider pages); keep them even without body
      // text. A leading top-level title-only heading remains subject to
      // keepTitle so book-title pages are still dropped as before.
      const keepEmptyParent =
        Boolean(current.title) &&
        !currentHasText &&
        heading[1].length > (current.rawLevel || 1) &&
        ((current.rawLevel || 1) >= 2 || headingsSeen > 1);
      push(keepEmptyParent);
      headingsSeen += 1;
      current = {
        title,
        lines: [],
        level: nextLevel, // h1/h2/h3 → 导航层级
        rawLevel: heading[1].length,
        offset: headingOffset,
      };
      continue;
    }
    current.lines.push(line);
  }
  push();
  return chapters;
}
