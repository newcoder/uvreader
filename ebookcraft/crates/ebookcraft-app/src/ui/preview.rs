//! Lightweight Markdown preview for the polish workbench.
//!
//! This intentionally renders plain blocks in GPUI instead of embedding a
//! browser. It is a reading preview of the same Markdown draft, not the final
//! EPUB layout.

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PreviewBlock {
    Heading { level: u8, text: String },
    Paragraph(String),
    Quote(String),
    ListItem(String),
    Image(String),
    Rule,
    Code(String),
}

pub(crate) fn preview_blocks(markdown: &str) -> Vec<PreviewBlock> {
    let mut blocks = Vec::new();
    let mut paragraph = Vec::new();
    let mut in_code = false;
    let mut code = Vec::new();

    for raw in markdown.lines() {
        let line = raw.trim_end();
        let trimmed = line.trim_start();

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
        if let Some((level, text)) = heading(trimmed) {
            flush_paragraph(&mut blocks, &mut paragraph);
            blocks.push(PreviewBlock::Heading { level, text });
            continue;
        }
        if let Some(alt) = image_alt(trimmed) {
            flush_paragraph(&mut blocks, &mut paragraph);
            blocks.push(PreviewBlock::Image(alt));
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
        let text = clean_inline(trimmed);
        if !text.is_empty() {
            paragraph.push(text);
        }
    }
    flush_paragraph(&mut blocks, &mut paragraph);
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

fn image_alt(line: &str) -> Option<String> {
    let rest = line.strip_prefix("![")?;
    let end = rest.find(']')?;
    if !rest[end..].starts_with("](") {
        return None;
    }
    let alt = clean_inline(&rest[..end]);
    Some(if alt.is_empty() {
        "插图".to_string()
    } else {
        alt
    })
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
            return output.trim().to_string();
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
    output.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_headings_paragraphs_and_images() {
        let blocks = preview_blocks(
            "# 第一章\n\n第一段。\n第二段续行。\n\n![插图](mineru/a.png)\n\n<!--page:2 printed:1-->\n\n> 引用\n\n- 条目\n",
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
        assert_eq!(blocks[2], PreviewBlock::Image("插图".to_string()));
        assert_eq!(blocks[3], PreviewBlock::Quote("引用".to_string()));
        assert_eq!(blocks[4], PreviewBlock::ListItem("条目".to_string()));
    }

    #[test]
    fn cleans_annotation_and_footnote_markup() {
        assert_eq!(
            clean_inline("文字<sup>1</sup>与**重点**和[链接](https://example.com)"),
            "文字[1]与重点和链接"
        );
        assert_eq!(clean_inline("前<!-- page -->后"), "前后");
    }
}
