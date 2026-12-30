//! Lightweight Markdown preview for the polish workbench.
//!
//! This renders plain blocks in GPUI instead of embedding a browser. Images are
//! loaded from the version/project asset directories, and LaTeX is converted to
//! readable plain text (not typeset math).

use crate::ui::math::MathNode;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum PairLayout {
    #[default]
    Stacked,
    Side,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum FormulaSource {
    Latex(String),
    MathMl(MathNode),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PreviewBlock {
    Heading {
        level: u8,
        text: String,
    },
    Paragraph(String),
    Quote(String),
    ListItem(String),
    Image {
        alt: String,
        path: String,
    },
    Formula {
        text: String,
        source: FormulaSource,
    },
    Rule,
    Code(String),
    /// A source block and its translation. The built EPUB renders these as
    /// stacked or side-by-side columns depending on the book layout.
    BilingualPair {
        source: Vec<PreviewBlock>,
        translation: Vec<PreviewBlock>,
    },
}

impl PreviewBlock {
    pub(crate) fn matches_candidate(&self, candidate: &str) -> bool {
        match self {
            PreviewBlock::Paragraph(value)
            | PreviewBlock::Quote(value)
            | PreviewBlock::ListItem(value) => {
                value.contains(candidate)
                    || (value.chars().count() >= 4 && candidate.contains(value.as_str()))
            }
            PreviewBlock::Heading { text, .. } => {
                text.contains(candidate) || candidate.contains(text.as_str())
            }
            PreviewBlock::BilingualPair { source, .. } => source
                .iter()
                .any(|block| block.matches_candidate(candidate)),
            _ => false,
        }
    }

    pub(crate) fn has_bilingual_pair(&self) -> bool {
        matches!(self, PreviewBlock::BilingualPair { .. })
    }
}

pub(crate) fn preview_blocks(markdown: &str) -> Vec<PreviewBlock> {
    let mut blocks = Vec::new();
    let mut paragraph = Vec::new();
    let mut in_code = false;
    let mut code = Vec::new();
    let mut in_math = false;
    let mut math = Vec::new();

    for raw in markdown.lines() {
        let line = raw.trim_end();
        let trimmed = line.trim_start();

        if in_math {
            let closing = math_closes(trimmed);
            let content = strip_math_close(trimmed);
            if !content.is_empty() {
                math.push(content.to_string());
            }
            if closing {
                push_formula(&mut blocks, &mut math);
                in_math = false;
            }
            continue;
        }
        if trimmed.starts_with("```") {
            flush_paragraph(&mut blocks, &mut paragraph);
            if in_code {
                blocks.push(PreviewBlock::Code(code.join("\n")));
                code.clear();
                in_code = false;
            } else {
                in_code = true;
            }
            continue;
        }
        if in_code {
            code.push(line.to_string());
            continue;
        }
        if trimmed.starts_with("<!--") {
            continue;
        }
        if trimmed.is_empty() {
            flush_paragraph(&mut blocks, &mut paragraph);
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("$$") {
            flush_paragraph(&mut blocks, &mut paragraph);
            if let Some(end) = rest.find("$$") {
                let raw = rest[..end].trim().to_string();
                let formula = latex_to_text(&raw);
                if !formula.is_empty() {
                    blocks.push(PreviewBlock::Formula {
                        text: formula,
                        source: FormulaSource::Latex(raw),
                    });
                }
            } else {
                in_math = true;
                if !rest.trim().is_empty() {
                    math.push(rest.trim().to_string());
                }
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("\\[") {
            flush_paragraph(&mut blocks, &mut paragraph);
            if let Some(end) = rest.find("\\]") {
                let raw = rest[..end].trim().to_string();
                let formula = latex_to_text(&raw);
                if !formula.is_empty() {
                    blocks.push(PreviewBlock::Formula {
                        text: formula,
                        source: FormulaSource::Latex(raw),
                    });
                }
            } else {
                in_math = true;
                if !rest.trim().is_empty() {
                    math.push(rest.trim().to_string());
                }
            }
            continue;
        }
        if let Some((level, text)) = heading(trimmed) {
            flush_paragraph(&mut blocks, &mut paragraph);
            blocks.push(PreviewBlock::Heading { level, text });
            continue;
        }
        if let Some((alt, path)) = image(trimmed) {
            flush_paragraph(&mut blocks, &mut paragraph);
            blocks.push(PreviewBlock::Image { alt, path });
            continue;
        }
        if matches!(trimmed, "---" | "***" | "___") {
            flush_paragraph(&mut blocks, &mut paragraph);
            blocks.push(PreviewBlock::Rule);
            continue;
        }
        if let Some(quote) = trimmed.strip_prefix("> ") {
            flush_paragraph(&mut blocks, &mut paragraph);
            let text = clean_inline(quote);
            if !text.is_empty() {
                blocks.push(PreviewBlock::Quote(text));
            }
            continue;
        }
        if let Some(text) = list_item(trimmed) {
            flush_paragraph(&mut blocks, &mut paragraph);
            let text = clean_inline(text);
            if !text.is_empty() {
                blocks.push(PreviewBlock::ListItem(text));
            }
            continue;
        }
        if looks_like_formula(trimmed) {
            flush_paragraph(&mut blocks, &mut paragraph);
            let raw = trimmed.to_string();
            let formula = latex_to_text(&raw);
            if !formula.is_empty() {
                blocks.push(PreviewBlock::Formula {
                    text: formula,
                    source: FormulaSource::Latex(raw),
                });
            }
            continue;
        }
        let text = clean_inline(trimmed);
        if !text.is_empty() {
            paragraph.push(text);
        }
    }
    flush_paragraph(&mut blocks, &mut paragraph);
    if in_math {
        push_formula(&mut blocks, &mut math);
    }
    if !code.is_empty() {
        blocks.push(PreviewBlock::Code(code.join("\n")));
    }
    blocks
}

fn flush_paragraph(blocks: &mut Vec<PreviewBlock>, paragraph: &mut Vec<String>) {
    if paragraph.is_empty() {
        return;
    }
    blocks.push(PreviewBlock::Paragraph(paragraph.join(" ")));
    paragraph.clear();
}

fn push_formula(blocks: &mut Vec<PreviewBlock>, math: &mut Vec<String>) {
    let raw = math.join(" ");
    let text = latex_to_text(&raw);
    math.clear();
    if !text.is_empty() {
        blocks.push(PreviewBlock::Formula {
            text,
            source: FormulaSource::Latex(raw),
        });
    }
}

fn math_closes(line: &str) -> bool {
    line.ends_with("$$")
        || line.ends_with("\\]")
        || line.ends_with("\\end{equation}")
        || line.ends_with("\\end{align}")
        || line.ends_with("\\end{aligned}")
}

fn strip_math_close(line: &str) -> &str {
    line.trim_end_matches("$$")
        .trim_end_matches("\\]")
        .trim_end_matches("\\end{equation}")
        .trim_end_matches("\\end{align}")
        .trim_end_matches("\\end{aligned}")
        .trim()
}

fn heading(line: &str) -> Option<(u8, String)> {
    let hashes = line.chars().take_while(|value| *value == '#').count();
    if !(1..=6).contains(&hashes) || line.chars().nth(hashes) != Some(' ') {
        return None;
    }
    let text = clean_inline(line[hashes..].trim())
        .trim_end_matches('#')
        .trim()
        .replace(" ## ", " · ");
    (!text.is_empty()).then_some((hashes as u8, text))
}

fn image(line: &str) -> Option<(String, String)> {
    let rest = line.strip_prefix("![")?;
    let close = rest.find(']')?;
    if !rest[close + 1..].starts_with('(') {
        return None;
    }
    let tail = &rest[close + 2..];
    let end = tail.find(')')?;
    let path = tail[..end]
        .trim()
        .trim_matches('"')
        .trim_start_matches('<')
        .trim_end_matches('>')
        .to_string();
    let alt = clean_inline(&rest[..close]);
    Some((
        if alt.is_empty() {
            "插图".to_string()
        } else {
            alt
        },
        path,
    ))
}

fn list_item(line: &str) -> Option<&str> {
    if let Some(text) = line
        .strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))
        .or_else(|| line.strip_prefix("+ "))
    {
        return Some(text);
    }
    let digits = line
        .chars()
        .take_while(|value| value.is_ascii_digit())
        .count();
    if digits > 0 && line[digits..].starts_with(". ") {
        return Some(&line[digits + 2..]);
    }
    None
}

fn looks_like_formula(line: &str) -> bool {
    if line.contains('$') || line.chars().count() > 600 {
        return false;
    }
    let commands = line.matches('\\').count();
    let markers = commands >= 2
        || line.contains("^{")
        || line.contains("_{")
        || line.contains("\\frac")
        || line.contains("\\sqrt");
    let relation = line.contains('=')
        || line.contains("\\approx")
        || line.contains("\\sim")
        || line.contains("\\propto");
    markers && relation
}

pub(crate) fn clean_inline(text: &str) -> String {
    let mut value = text.to_string();
    while let Some(start) = value.find("<!--") {
        let Some(end) = value[start..].find("-->") else {
            value.truncate(start);
            break;
        };
        value.replace_range(start..start + end + 3, "");
    }
    value = value
        .replace("<sup>", "[")
        .replace("</sup>", "]")
        .replace("<strong>", "")
        .replace("</strong>", "")
        .replace("<em>", "")
        .replace("</em>", "")
        .replace("<br>", " ")
        .replace("<br/>", " ")
        .replace("<br />", " ")
        .replace("**", "")
        .replace("__", "")
        .replace('`', "");
    value = value.replace("&nbsp;", " ");

    let mut output = String::with_capacity(value.len());
    let mut rest = value.as_str();
    while let Some(start) = rest.find('[') {
        output.push_str(&rest[..start]);
        let tail = &rest[start..];
        let Some(close) = tail.find(']') else {
            output.push_str(tail);
            break;
        };
        if tail[close + 1..].starts_with('(')
            && let Some(end) = tail[close + 2..].find(')')
        {
            output.push_str(&tail[1..close]);
            rest = &tail[close + 2 + end + 1..];
            continue;
        }
        output.push('[');
        rest = &tail[1..];
    }
    output.push_str(rest);
    inline_math(output.trim())
}

fn inline_math(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('$') {
        output.push_str(&rest[..start]);
        let tail = &rest[start + 1..];
        let Some(end) = tail.find('$') else {
            output.push('$');
            rest = tail;
            break;
        };
        output.push_str(&latex_to_text(&tail[..end]));
        rest = &tail[end + 1..];
    }
    output.push_str(rest);

    let mut output2 = String::with_capacity(output.len());
    let mut rest = output.as_str();
    while let Some(start) = rest.find("\\(") {
        output2.push_str(&rest[..start]);
        let tail = &rest[start + 2..];
        let Some(end) = tail.find("\\)") else {
            output2.push_str(&rest[start..]);
            return output2.trim().to_string();
        };
        output2.push_str(&latex_to_text(&tail[..end]));
        rest = &tail[end + 2..];
    }
    output2.push_str(rest);
    output2.trim().to_string()
}

pub(crate) fn latex_to_text(input: &str) -> String {
    let mut value = input.to_string();
    value = replace_frac(&value);
    value = replace_sqrt(&value);
    for command in [
        "\\mathrm",
        "\\text",
        "\\mathbf",
        "\\mathit",
        "\\operatorname",
        "\\textrm",
    ] {
        value = replace_wrapped(&value, command, "", "");
    }
    value = replace_wrapped(&value, "\\tag", " (", ")");
    value = strip_environment(&value, "\\begin");
    value = strip_environment(&value, "\\end");
    for (command, replacement) in [
        ("\\omega", "ω"),
        ("\\Omega", "Ω"),
        ("\\phi", "φ"),
        ("\\Phi", "Φ"),
        ("\\pi", "π"),
        ("\\Pi", "Π"),
        ("\\tau", "τ"),
        ("\\nu", "ν"),
        ("\\mu", "μ"),
        ("\\alpha", "α"),
        ("\\beta", "β"),
        ("\\gamma", "γ"),
        ("\\Gamma", "Γ"),
        ("\\theta", "θ"),
        ("\\lambda", "λ"),
        ("\\sigma", "σ"),
        ("\\Sigma", "Σ"),
        ("\\delta", "δ"),
        ("\\Delta", "Δ"),
        ("\\approx", "≈"),
        ("\\neq", "≠"),
        ("\\leq", "≤"),
        ("\\geq", "≥"),
        ("\\times", "×"),
        ("\\cdot", "·"),
        ("\\pm", "±"),
        ("\\infty", "∞"),
        ("\\circ", "°"),
        ("\\degree", "°"),
        ("\\cos", "cos"),
        ("\\sin", "sin"),
        ("\\tan", "tan"),
        ("\\log", "log"),
        ("\\exp", "exp"),
        ("\\max", "max"),
        ("\\min", "min"),
    ] {
        value = value.replace(command, replacement);
    }
    for command in [
        "\\left",
        "\\right",
        "\\nonumber",
        "\\,",
        "\\;",
        "\\!",
        "\\quad",
        "\\qquad",
        "\\ ",
    ] {
        value = value.replace(command, if command.contains("quad") { "  " } else { "" });
    }
    value = value
        .replace("\\\\", " ")
        .replace("\\{", "{")
        .replace("\\}", "}")
        .replace(['{', '}'], "")
        .replace('&', " ")
        .replace('\\', "");
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn replace_frac(input: &str) -> String {
    let mut output = String::new();
    let mut rest = input;
    while let Some(start) = rest.find("\\frac") {
        output.push_str(&rest[..start]);
        let after = &rest[start + 5..];
        let trimmed = after.trim_start();
        if let Some((numerator, used)) = take_group(trimmed) {
            let tail = trimmed[used..].trim_start();
            if let Some((denominator, used)) = take_group(tail) {
                output.push_str(&format!(
                    "({})/({})",
                    latex_to_text(&numerator),
                    latex_to_text(&denominator)
                ));
                rest = &tail[used..];
                continue;
            }
        }
        output.push_str("\\frac");
        rest = after;
    }
    output.push_str(rest);
    output
}

fn replace_sqrt(input: &str) -> String {
    let mut output = String::new();
    let mut rest = input;
    while let Some(start) = rest.find("\\sqrt") {
        output.push_str(&rest[..start]);
        let after = &rest[start + 5..];
        let trimmed = after.trim_start();
        if let Some((content, used)) = take_group(trimmed) {
            output.push_str(&format!("√({})", latex_to_text(&content)));
            rest = &trimmed[used..];
        } else {
            output.push('√');
            rest = after;
        }
    }
    output.push_str(rest);
    output
}

fn replace_wrapped(input: &str, command: &str, prefix: &str, suffix: &str) -> String {
    let mut output = String::new();
    let mut rest = input;
    while let Some(start) = rest.find(command) {
        output.push_str(&rest[..start]);
        let after = &rest[start + command.len()..];
        let trimmed = after.trim_start();
        if let Some((content, used)) = take_group(trimmed) {
            output.push_str(prefix);
            output.push_str(&latex_to_text(&content));
            output.push_str(suffix);
            rest = &trimmed[used..];
        } else {
            rest = after;
        }
    }
    output.push_str(rest);
    output
}

fn strip_environment(input: &str, command: &str) -> String {
    let mut output = String::new();
    let mut rest = input;
    while let Some(start) = rest.find(command) {
        output.push_str(&rest[..start]);
        let after = &rest[start + command.len()..];
        if after.starts_with('{')
            && let Some(end) = after.find('}')
        {
            rest = &after[end + 1..];
            continue;
        }
        rest = after;
    }
    output.push_str(rest);
    output
}

fn take_group(text: &str) -> Option<(String, usize)> {
    if !text.starts_with('{') {
        return None;
    }
    let mut depth = 0usize;
    for (index, value) in text.char_indices() {
        match value {
            '{' => depth += 1,
            '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some((text[1..index].to_string(), index + 1));
                }
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_headings_paragraphs_images_and_formulas() {
        let blocks = preview_blocks(
            "# 第一章\n\n第一段。\n第二段续行。\n\n![插图](mineru/images/a.png)\n\n<!--page:2 printed:1-->\n\n> 引用\n\n- 条目\n\n$$\nI = \\frac{a}{b}\n$$\n",
        );
        assert_eq!(
            blocks[0],
            PreviewBlock::Heading {
                level: 1,
                text: "第一章".to_string()
            }
        );
        assert_eq!(
            blocks[1],
            PreviewBlock::Paragraph("第一段。 第二段续行。".to_string())
        );
        assert_eq!(
            blocks[2],
            PreviewBlock::Image {
                alt: "插图".to_string(),
                path: "mineru/images/a.png".to_string()
            }
        );
        assert_eq!(blocks[3], PreviewBlock::Quote("引用".to_string()));
        assert_eq!(blocks[4], PreviewBlock::ListItem("条目".to_string()));
        assert_eq!(
            blocks[5],
            PreviewBlock::Formula {
                text: "I = (a)/(b)".to_string(),
                source: FormulaSource::Latex("I = \\frac{a}{b}".to_string()),
            }
        );
    }

    #[test]
    fn cleans_annotation_footnote_and_inline_math() {
        assert_eq!(
            clean_inline("文字<sup>1</sup>与**重点**和[链接](https://example.com)"),
            "文字[1]与重点和链接"
        );
        assert_eq!(clean_inline("前<!-- page -->后"), "前后");
        assert_eq!(clean_inline("能量 $E = mc^2$ 结束"), "能量 E = mc^2 结束");
    }

    #[test]
    fn converts_common_latex_to_readable_text() {
        assert_eq!(latex_to_text("\\frac {a}{b}"), "(a)/(b)");
        assert_eq!(latex_to_text("\\sqrt{x}"), "√(x)");
        assert_eq!(latex_to_text("\\phi _ {\\mathrm{S}} (t)"), "φ _ S (t)");
        assert_eq!(latex_to_text("\\tag{4}"), "(4)");
    }

    #[test]
    fn detects_plain_equation_paragraphs() {
        let blocks = preview_blocks("I (t) = I _ {\\mathrm{S}} (t) + 2 \\sqrt {I} \\tag{4}\n");
        assert!(matches!(blocks[0], PreviewBlock::Formula { .. }));
    }
}
