//! Parses generated EPUB preview HTML back into GPUI preview blocks.
//!
//! The sidecar writes one HTML file per chapter into `<build>/preview/` after
//! a build. Published bilingual books wrap each translated block in
//! `.qbr-pair > .qbr-source + .qbr-translation`, and side-by-side books mark
//! the body with `.qbr-book-side`. Parsing that existing artifact lets the
//! task workspace and polish preview show the same bilingual content as the
//! generated EPUB without duplicating the translation pipeline.

use std::path::PathBuf;

use crate::ui::math::MathNode;
use crate::ui::preview::{FormulaSource, PairLayout, PreviewBlock};

type Attrs = [(String, String)];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct HtmlPreview {
    pub blocks: Vec<PreviewBlock>,
    pub pair_layout: PairLayout,
    pub title_translation: Option<String>,
    pub has_bilingual_pairs: bool,
    /// Current source page reported by a live extraction preview manifest.
    pub live_page: Option<usize>,
    /// Total source page count reported by a live extraction preview manifest.
    pub live_pages: Option<usize>,
    /// Chapter currently being translated/rendered in a live preview manifest.
    pub live_chapter: Option<String>,
}

impl HtmlPreview {
    pub(crate) fn is_empty(&self) -> bool {
        self.blocks.is_empty() && self.title_translation.is_none()
    }
}

#[derive(Clone, Debug)]
enum Node {
    Text(String),
    Element {
        tag: String,
        attrs: Vec<(String, String)>,
        children: Vec<Node>,
    },
}

struct Body {
    attrs: Vec<(String, String)>,
    children: Vec<Node>,
}

struct ConvertContext {
    title_translation: Option<String>,
    has_bilingual_pairs: bool,
}

pub(crate) fn parse_html_preview(html: &str) -> HtmlPreview {
    let Some(body) = parse_body(html) else {
        return HtmlPreview::default();
    };
    let pair_layout = if has_class(&body.attrs, "qbr-book-side") {
        PairLayout::Side
    } else {
        PairLayout::Stacked
    };
    let mut context = ConvertContext {
        title_translation: None,
        has_bilingual_pairs: false,
    };
    let blocks = convert_block_nodes(&body.children, &mut context);
    HtmlPreview {
        blocks,
        pair_layout,
        title_translation: context.title_translation,
        has_bilingual_pairs: context.has_bilingual_pairs,
        live_page: None,
        live_pages: None,
        live_chapter: None,
    }
}

fn parse_body(html: &str) -> Option<Body> {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    let mut body = None;
    while let Some(rel) = lower[from..].find("<body") {
        let pos = from + rel;
        let after = pos + 5;
        let boundary = lower.as_bytes().get(after).copied();
        if matches!(boundary, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')) {
            let end = find_tag_end(html, pos + 1)?;
            let (_, attrs, _) = parse_start_tag(&html[pos + 1..end]);
            body = Some((attrs, end + 1));
            break;
        }
        from = pos + 5;
    }
    let (attrs, start) = body?;
    let children = parse_children(html, start);
    Some(Body { attrs, children })
}

struct Frame {
    tag: String,
    attrs: Vec<(String, String)>,
    children: Vec<Node>,
}

fn parse_children(html: &str, start: usize) -> Vec<Node> {
    let bytes = html.as_bytes();
    let mut stack = vec![Frame {
        tag: "body".to_string(),
        attrs: Vec::new(),
        children: Vec::new(),
    }];
    let mut index = start;
    while index < html.len() {
        if stack.is_empty() {
            break;
        }
        if bytes[index] == b'<' {
            let rest = &html[index..];
            if let Some(comment) = rest.strip_prefix("<!--") {
                let Some(end) = comment.find("-->") else {
                    break;
                };
                index += 4 + end + 3;
                continue;
            }
            if let Some(cdata) = rest.strip_prefix("<![CDATA[") {
                let Some(end) = cdata.find("]]>") else {
                    break;
                };
                index += 9 + end + 3;
                continue;
            }
            if rest.starts_with("<!") || rest.starts_with("<?") {
                let Some(end) = find_tag_end(html, index + 2) else {
                    break;
                };
                index = end + 1;
                continue;
            }
            let Some(end) = find_tag_end(html, index + 1) else {
                break;
            };
            let raw = &html[index + 1..end];
            if let Some(rest) = raw.strip_prefix('/') {
                let name = rest.trim().to_ascii_lowercase();
                if stack.len() == 1 && name == "body" {
                    break;
                }
                if let Some(position) = stack.iter().rposition(|frame| frame.tag == name) {
                    while stack.len() > position {
                        let frame = stack.pop().expect("frame exists");
                        if let Some(parent) = stack.last_mut() {
                            parent.children.push(Node::Element {
                                tag: frame.tag,
                                attrs: frame.attrs,
                                children: frame.children,
                            });
                        }
                    }
                }
            } else {
                let (name, attrs, self_closing) = parse_start_tag(raw);
                if matches!(name.as_str(), "script" | "style") {
                    let closing = format!("</{name}");
                    let tail = html[index..].to_ascii_lowercase();
                    if let Some(rel) = tail.find(&closing)
                        && let Some(close_end) = find_tag_end(html, index + rel + closing.len())
                    {
                        index = close_end + 1;
                        continue;
                    }
                    break;
                }
                if self_closing || is_void(&name) {
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(Node::Element {
                            tag: name,
                            attrs,
                            children: Vec::new(),
                        });
                    }
                } else {
                    stack.push(Frame {
                        tag: name,
                        attrs,
                        children: Vec::new(),
                    });
                }
            }
            index = end + 1;
        } else {
            let next = html[index..]
                .find('<')
                .map(|offset| index + offset)
                .unwrap_or(html.len());
            if next > index {
                let text = decode_entities(&html[index..next]);
                if let Some(parent) = stack.last_mut() {
                    parent.children.push(Node::Text(text));
                }
            }
            index = next;
        }
    }
    while stack.len() > 1 {
        let frame = stack.pop().expect("frame exists");
        if let Some(parent) = stack.last_mut() {
            parent.children.push(Node::Element {
                tag: frame.tag,
                attrs: frame.attrs,
                children: frame.children,
            });
        }
    }
    stack.pop().map(|frame| frame.children).unwrap_or_default()
}

fn find_tag_end(html: &str, start: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut quote = None;
    let mut index = start;
    while index < bytes.len() {
        let byte = bytes[index];
        match quote {
            Some(expected) => {
                if byte == expected {
                    quote = None;
                }
            }
            None => {
                if byte == b'"' || byte == b'\'' {
                    quote = Some(byte);
                } else if byte == b'>' {
                    return Some(index);
                }
            }
        }
        index += 1;
    }
    None
}

fn parse_start_tag(raw: &str) -> (String, Vec<(String, String)>, bool) {
    let mut text = raw.trim();
    let self_closing = text.ends_with('/');
    if self_closing {
        text = text[..text.len() - 1].trim_end();
    }
    let name_end = text
        .find(|value: char| value.is_whitespace())
        .unwrap_or(text.len());
    let name = text[..name_end].to_ascii_lowercase();
    let mut attrs = Vec::new();
    let mut rest = text[name_end..].trim_start();
    while !rest.is_empty() {
        let name_len = rest
            .find(|value: char| value.is_whitespace() || value == '=')
            .unwrap_or(rest.len());
        if name_len == 0 {
            rest = &rest[1..];
            continue;
        }
        let attr_name = rest[..name_len].to_ascii_lowercase();
        rest = rest[name_len..].trim_start();
        let mut value = String::new();
        if let Some(after_eq) = rest.strip_prefix('=') {
            rest = after_eq.trim_start();
            if let Some(quote) = rest
                .chars()
                .next()
                .filter(|value| *value == '"' || *value == '\'')
            {
                rest = &rest[quote.len_utf8()..];
                if let Some(end) = rest.find(quote) {
                    value = decode_entities(&rest[..end]);
                    rest = &rest[end + quote.len_utf8()..];
                } else {
                    value = decode_entities(rest);
                    rest = "";
                }
            } else {
                let end = rest
                    .find(|value: char| value.is_whitespace())
                    .unwrap_or(rest.len());
                value = decode_entities(&rest[..end]);
                rest = &rest[end..];
            }
        }
        attrs.push((attr_name, value));
        rest = rest.trim_start();
    }
    (name, attrs, self_closing)
}

fn is_void(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

fn has_class(attrs: &[(String, String)], class: &str) -> bool {
    attrs
        .iter()
        .any(|(name, value)| name == "class" && value.split_whitespace().any(|item| item == class))
}

fn attr<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn convert_block_nodes(nodes: &[Node], context: &mut ConvertContext) -> Vec<PreviewBlock> {
    let mut output = Vec::new();
    let mut pending = String::new();
    for node in nodes {
        match node {
            Node::Text(text) => pending.push_str(text),
            Node::Element {
                tag,
                attrs,
                children,
            } => {
                if tag == "br" {
                    pending.push('\n');
                } else if is_block_element(tag) {
                    flush_pending(&mut output, &mut pending);
                    convert_block_element(tag, attrs, children, context, &mut output);
                } else {
                    pending.push_str(&inline_text(node));
                }
            }
        }
    }
    flush_pending(&mut output, &mut pending);
    output
}

fn flush_pending(output: &mut Vec<PreviewBlock>, pending: &mut String) {
    let text = clean_html_text(pending, true);
    pending.clear();
    if !text.is_empty() {
        output.push(PreviewBlock::Paragraph(text));
    }
}

fn is_block_element(tag: &str) -> bool {
    matches!(
        tag,
        "p" | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "blockquote"
            | "ul"
            | "ol"
            | "li"
            | "pre"
            | "table"
            | "hr"
            | "div"
            | "figure"
            | "section"
            | "article"
            | "math"
            | "img"
    )
}

fn convert_block_element(
    tag: &str,
    attrs: &[(String, String)],
    children: &[Node],
    context: &mut ConvertContext,
    output: &mut Vec<PreviewBlock>,
) {
    match tag {
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
            let level = tag[1..].parse::<u8>().unwrap_or(1);
            let text = clean_html_text(&inline_children(children), true);
            if !text.is_empty() {
                output.push(PreviewBlock::Heading { level, text });
            }
        }
        "p" => {
            if has_class(attrs, "qbr-title-translation") {
                let text = clean_html_text(&inline_children(children), false);
                if !text.is_empty() && context.title_translation.is_none() {
                    context.title_translation = Some(text);
                }
                return;
            }
            let text = clean_html_text(&inline_children(children), true);
            if !text.is_empty() {
                output.push(PreviewBlock::Paragraph(text));
            }
            for (alt, src) in collect_images(children) {
                output.push(PreviewBlock::Image { alt, path: src });
            }
        }
        "div" => {
            if has_class(attrs, "qbr-pair") {
                let source = children.iter().find_map(|node| {
                    element_parts(node).and_then(|(_, child_attrs, child_children)| {
                        has_class(child_attrs, "qbr-source").then_some(child_children)
                    })
                });
                let translation = children.iter().find_map(|node| {
                    element_parts(node).and_then(|(_, child_attrs, child_children)| {
                        has_class(child_attrs, "qbr-translation").then_some(child_children)
                    })
                });
                let source_blocks = source
                    .map(|nodes| convert_block_nodes(nodes, context))
                    .unwrap_or_default();
                let translation_blocks = translation
                    .map(|nodes| convert_block_nodes(nodes, context))
                    .unwrap_or_default();
                if translation_blocks.is_empty() {
                    output.extend(source_blocks);
                } else {
                    context.has_bilingual_pairs = true;
                    output.push(PreviewBlock::BilingualPair {
                        source: source_blocks,
                        translation: translation_blocks,
                    });
                }
            } else if children.iter().any(|node| {
                element_parts(node).is_some_and(|(child_tag, _, _)| is_block_element(child_tag))
            }) {
                output.extend(convert_block_nodes(children, context));
            } else {
                let text = clean_html_text(&inline_children(children), true);
                if !text.is_empty() {
                    output.push(PreviewBlock::Paragraph(text));
                }
            }
        }
        "blockquote" => {
            let text = clean_html_text(&inline_children(children), true);
            if !text.is_empty() {
                output.push(PreviewBlock::Quote(text));
            }
        }
        "ul" | "ol" => {
            for child in children {
                if let Some(("li", _, list_children)) = element_parts(child) {
                    let text = clean_html_text(&inline_children(list_children), true);
                    if !text.is_empty() {
                        output.push(PreviewBlock::ListItem(text));
                    }
                }
            }
        }
        "li" => {
            let text = clean_html_text(&inline_children(children), true);
            if !text.is_empty() {
                output.push(PreviewBlock::ListItem(text));
            }
        }
        "pre" => {
            let text = raw_text(children);
            let trimmed = text.trim_end_matches(['\r', '\n']).trim_end();
            if !trimmed.is_empty() {
                output.push(PreviewBlock::Code(trimmed.to_string()));
            }
        }
        "hr" => output.push(PreviewBlock::Rule),
        "table" => {
            let text = table_text(children);
            if !text.is_empty() {
                output.push(PreviewBlock::Code(text));
            }
        }
        "math" => {
            let text = clean_html_text(&math_text(children), false);
            if !text.is_empty() {
                output.push(PreviewBlock::Formula {
                    text,
                    source: FormulaSource::MathMl(math_layout(children)),
                });
            }
        }
        "img" => {
            if let Some(src) = attr(attrs, "src").filter(|value| !value.trim().is_empty()) {
                let alt = attr(attrs, "alt")
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("插图");
                output.push(PreviewBlock::Image {
                    alt: alt.to_string(),
                    path: src.to_string(),
                });
            }
        }
        "figure" => {
            let images = collect_images(children);
            let caption = children.iter().find_map(|child| {
                element_parts(child).and_then(|(child_tag, _, caption_children)| {
                    (child_tag == "figcaption")
                        .then(|| clean_html_text(&inline_children(caption_children), true))
                })
            });
            for (alt, src) in images {
                let alt = caption
                    .as_deref()
                    .filter(|value| !value.is_empty())
                    .unwrap_or(&alt)
                    .to_string();
                output.push(PreviewBlock::Image { alt, path: src });
            }
        }
        _ => {
            let text = clean_html_text(&inline_children(children), true);
            if !text.is_empty() {
                output.push(PreviewBlock::Paragraph(text));
            }
        }
    }
}

fn element_parts(node: &Node) -> Option<(&str, &Attrs, &[Node])> {
    match node {
        Node::Element {
            tag,
            attrs,
            children,
        } => Some((tag.as_str(), attrs.as_slice(), children.as_slice())),
        Node::Text(_) => None,
    }
}

fn inline_children(children: &[Node]) -> String {
    let mut output = String::new();
    for child in children {
        output.push_str(&inline_text(child));
    }
    output
}

fn inline_text(node: &Node) -> String {
    match node {
        Node::Text(text) => text.clone(),
        Node::Element { tag, children, .. } => match tag.as_str() {
            "br" => "\n".to_string(),
            "img" | "script" | "style" | "annotation" | "annotation-xml" => String::new(),
            "sup" => {
                let inner = clean_html_text(&inline_children(children), false);
                if inner.is_empty() {
                    String::new()
                } else {
                    format!("[{inner}]")
                }
            }
            "math" => math_text(children),
            _ => inline_children(children),
        },
    }
}

fn clean_html_text(raw: &str, keep_lines: bool) -> String {
    let normalized = raw.replace('\u{a0}', " ");
    let lines = normalized
        .split('\n')
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>();
    let mut output = if keep_lines {
        lines.join("\n")
    } else {
        lines
            .into_iter()
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    };
    while output.contains("\n\n") {
        output = output.replace("\n\n", "\n");
    }
    output.trim().replace("&nbsp;", " ")
}

fn raw_text(nodes: &[Node]) -> String {
    let mut output = String::new();
    for node in nodes {
        match node {
            Node::Text(text) => output.push_str(text),
            Node::Element { tag, children, .. } => {
                if tag == "br" {
                    output.push('\n');
                } else {
                    output.push_str(&raw_text(children));
                }
            }
        }
    }
    output
}

fn collect_images(nodes: &[Node]) -> Vec<(String, String)> {
    let mut images = Vec::new();
    for node in nodes {
        if let Node::Element {
            tag,
            attrs,
            children,
        } = node
        {
            if tag == "img" {
                if let Some(src) = attr(attrs, "src").filter(|value| !value.trim().is_empty()) {
                    let alt = attr(attrs, "alt")
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .unwrap_or("插图")
                        .to_string();
                    images.push((alt, src.to_string()));
                }
            } else if tag != "annotation" && tag != "annotation-xml" {
                images.extend(collect_images(children));
            }
        }
    }
    images
}

fn table_text(nodes: &[Node]) -> String {
    let mut rows = Vec::new();
    collect_table_rows(nodes, &mut rows);
    rows.join("\n")
}

fn collect_table_rows(nodes: &[Node], rows: &mut Vec<String>) {
    for node in nodes {
        if let Some((tag, _, children)) = element_parts(node) {
            if tag == "tr" {
                let mut cells = Vec::new();
                for cell in children {
                    if let Some((cell_tag, _, cell_children)) = element_parts(cell)
                        && matches!(cell_tag, "td" | "th")
                    {
                        cells.push(clean_html_text(&inline_children(cell_children), true));
                    }
                }
                if !cells.is_empty() {
                    rows.push(cells.join(" | "));
                }
            } else {
                collect_table_rows(children, rows);
            }
        }
    }
}

fn math_text(nodes: &[Node]) -> String {
    let mut output = String::new();
    for node in nodes {
        output.push_str(&math_node_text(node));
    }
    output
}

fn math_node_text(node: &Node) -> String {
    match node {
        Node::Text(text) => text.clone(),
        Node::Element { tag, children, .. } => match tag.as_str() {
            "annotation" | "annotation-xml" | "script" | "style" => String::new(),
            "mfrac" => {
                let parts = meaningful_children(children);
                if parts.len() >= 2 {
                    format!(
                        "({})/({})",
                        math_node_text(parts[0]),
                        math_node_text(parts[1])
                    )
                } else {
                    math_text(children)
                }
            }
            "msqrt" => format!("√({})", math_text(children)),
            "mroot" => {
                let parts = meaningful_children(children);
                if parts.len() >= 2 {
                    format!(
                        "{}({})",
                        superscript(&math_node_text(parts[1])),
                        math_node_text(parts[0])
                    )
                } else {
                    math_text(children)
                }
            }
            "msup" => {
                let parts = meaningful_children(children);
                if parts.len() >= 2 {
                    format!("{}^{}", math_node_text(parts[0]), math_node_text(parts[1]))
                } else {
                    math_text(children)
                }
            }
            "msub" => {
                let parts = meaningful_children(children);
                if parts.len() >= 2 {
                    format!("{}_{}", math_node_text(parts[0]), math_node_text(parts[1]))
                } else {
                    math_text(children)
                }
            }
            "msubsup" => {
                let parts = meaningful_children(children);
                if parts.len() >= 3 {
                    format!(
                        "{}_{}^{}",
                        math_node_text(parts[0]),
                        math_node_text(parts[1]),
                        math_node_text(parts[2])
                    )
                } else {
                    math_text(children)
                }
            }
            _ => math_text(children),
        },
    }
}

fn math_layout_parts(children: &[Node]) -> Vec<MathNode> {
    let mut parts = Vec::new();
    for child in meaningful_children(children) {
        match child {
            Node::Text(text) => {
                let cleaned: String = text
                    .chars()
                    .filter(|ch| {
                        !matches!(
                            ch,
                            '\u{2061}' | '\u{2062}' | '\u{2063}' | '\u{2064}' | '\u{200b}'
                        )
                    })
                    .collect();
                if !cleaned.trim().is_empty() {
                    parts.push(MathNode::Text(cleaned.trim().to_string()));
                }
            }
            Node::Element { .. } => parts.push(math_layout(std::slice::from_ref(child))),
        }
    }
    parts
}

fn math_layout(children: &[Node]) -> MathNode {
    let mut items = Vec::new();
    for node in children {
        match node {
            Node::Text(text) => {
                let cleaned: String = text
                    .chars()
                    .filter(|ch| {
                        !matches!(
                            ch,
                            '\u{2061}' | '\u{2062}' | '\u{2063}' | '\u{2064}' | '\u{200b}'
                        )
                    })
                    .collect();
                if !cleaned.trim().is_empty() {
                    items.push(MathNode::Text(cleaned.trim().to_string()));
                }
            }
            Node::Element {
                tag,
                attrs,
                children,
            } => match tag.as_str() {
                "annotation" | "annotation-xml" | "script" | "style" => {}
                "mi" | "mn" | "mo" | "mtext" | "ms" => {
                    let text = clean_html_text(&inline_children(children), false);
                    let filtered: String = text
                        .chars()
                        .filter(|ch| {
                            !matches!(
                                ch,
                                '\u{2061}' | '\u{2062}' | '\u{2063}' | '\u{2064}' | '\u{200b}'
                            )
                        })
                        .collect();
                    let trimmed = filtered.trim();
                    if !trimmed.is_empty() {
                        items.push(MathNode::Text(trimmed.to_string()));
                    }
                }
                "mspace" => items.push(MathNode::Space(35)),
                "mfrac" => {
                    let parts = math_layout_parts(children);
                    if parts.len() >= 2 {
                        items.push(MathNode::Frac(
                            Box::new(parts[0].clone()),
                            Box::new(parts[1].clone()),
                        ));
                    } else {
                        items.push(MathNode::row(parts));
                    }
                }
                "msqrt" => items.push(MathNode::Sqrt(Box::new(math_layout(children)))),
                "mroot" => {
                    let parts = math_layout_parts(children);
                    if let Some(base) = parts.first() {
                        items.push(MathNode::Sqrt(Box::new(base.clone())));
                    }
                }
                "msup" => {
                    let parts = math_layout_parts(children);
                    if parts.len() >= 2 {
                        items.push(MathNode::Sup(
                            Box::new(parts[0].clone()),
                            Box::new(parts[1].clone()),
                        ));
                    } else {
                        items.push(MathNode::row(parts));
                    }
                }
                "msub" => {
                    let parts = math_layout_parts(children);
                    if parts.len() >= 2 {
                        items.push(MathNode::Sub(
                            Box::new(parts[0].clone()),
                            Box::new(parts[1].clone()),
                        ));
                    } else {
                        items.push(MathNode::row(parts));
                    }
                }
                "msubsup" => {
                    let parts = math_layout_parts(children);
                    if parts.len() >= 3 {
                        items.push(MathNode::SubSup(
                            Box::new(parts[0].clone()),
                            Box::new(parts[1].clone()),
                            Box::new(parts[2].clone()),
                        ));
                    } else {
                        items.push(MathNode::row(parts));
                    }
                }
                "munder" => {
                    let parts = math_layout_parts(children);
                    if parts.len() >= 2 {
                        items.push(MathNode::Sub(
                            Box::new(parts[0].clone()),
                            Box::new(parts[1].clone()),
                        ));
                    } else {
                        items.push(MathNode::row(parts));
                    }
                }
                "mover" => {
                    let parts = math_layout_parts(children);
                    if parts.len() >= 2 {
                        items.push(MathNode::Sup(
                            Box::new(parts[0].clone()),
                            Box::new(parts[1].clone()),
                        ));
                    } else {
                        items.push(MathNode::row(parts));
                    }
                }
                "munderover" => {
                    let parts = math_layout_parts(children);
                    if parts.len() >= 3 {
                        items.push(MathNode::SubSup(
                            Box::new(parts[0].clone()),
                            Box::new(parts[1].clone()),
                            Box::new(parts[2].clone()),
                        ));
                    } else {
                        items.push(MathNode::row(parts));
                    }
                }
                "mfenced" => {
                    let open = attr(attrs, "open").unwrap_or("(");
                    let close = attr(attrs, "close").unwrap_or(")");
                    items.push(MathNode::row(vec![
                        MathNode::Text(open.to_string()),
                        math_layout(children),
                        MathNode::Text(close.to_string()),
                    ]));
                }
                "mtable" => {
                    let mut rows = Vec::new();
                    for row in children {
                        if let Some(("mtr", _, cells)) = element_parts(row) {
                            rows.push(math_layout_parts(cells));
                        } else if let Some(("mlabeledtr", _, cells)) = element_parts(row) {
                            rows.push(math_layout_parts(cells));
                        }
                    }
                    if rows.is_empty() {
                        items.push(math_layout(children));
                    } else {
                        items.push(MathNode::Matrix(rows));
                    }
                }
                "mtr" => items.push(MathNode::row(math_layout_parts(children))),
                _ => {
                    let inner = math_layout(children);
                    if !inner.is_empty() {
                        items.push(inner);
                    }
                }
            },
        }
    }
    MathNode::row(items)
}

fn meaningful_children(children: &[Node]) -> Vec<&Node> {
    children
        .iter()
        .filter(|child| match child {
            Node::Text(text) => !text.trim().is_empty(),
            Node::Element { .. } => true,
        })
        .collect()
}

fn superscript(value: &str) -> String {
    if value.chars().count() == 1 {
        value.to_string()
    } else {
        format!("({value})")
    }
}

fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut output = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(position) = rest.find('&') {
        output.push_str(&rest[..position]);
        let tail = &rest[position..];
        let decoded = tail.find(';').and_then(|end| {
            if end <= 16 {
                decode_entity(&tail[1..end]).map(|value| (value, end + 1))
            } else {
                None
            }
        });
        if let Some((value, consumed)) = decoded {
            output.push_str(&value);
            rest = &tail[consumed..];
        } else {
            output.push('&');
            rest = &tail[1..];
        }
    }
    output.push_str(rest);
    output
}

fn decode_entity(entity: &str) -> Option<String> {
    if let Some(number) = entity
        .strip_prefix("#x")
        .or_else(|| entity.strip_prefix("#X"))
    {
        let code = u32::from_str_radix(number, 16).ok()?;
        return char::from_u32(code).map(|value| value.to_string());
    }
    if let Some(number) = entity.strip_prefix('#') {
        let code = number.parse::<u32>().ok()?;
        return char::from_u32(code).map(|value| value.to_string());
    }
    let value = match entity {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "ensp" => " ",
        "emsp" => " ",
        "thinsp" => " ",
        "mdash" => "—",
        "ndash" => "–",
        "hellip" => "…",
        "ldquo" => "“",
        "rdquo" => "”",
        "lsquo" => "‘",
        "rsquo" => "’",
        "laquo" => "«",
        "raquo" => "»",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "times" => "×",
        "divide" => "÷",
        "middot" => "·",
        "plusmn" => "±",
        "deg" => "°",
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "pi" => "π",
        "sigma" => "σ",
        "omega" => "ω",
        _ => return None,
    };
    Some(value.to_string())
}

/// Materializes a `data:` image URL emitted by the sidecar preview extractor
/// into a temporary file so GPUI's file-backed image element can display it.
pub(crate) fn materialize_data_url(src: &str) -> Option<PathBuf> {
    let rest = src.strip_prefix("data:")?;
    let (meta, payload) = rest.split_once(',')?;
    let meta_lower = meta.to_ascii_lowercase();
    if !meta_lower.contains(";base64") {
        return None;
    }
    let mime = meta_lower.split(';').next().unwrap_or("").trim();
    let extension = match mime {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/svg+xml" => "svg",
        "image/webp" => "webp",
        _ => "png",
    };
    let bytes = decode_base64(payload)?;
    if bytes.is_empty() {
        return None;
    }
    let hash = fnv1a_64(src.as_bytes());
    let dir = std::env::temp_dir().join("ebookcraft-preview-images");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(format!("{hash:016x}.{extension}"));
    if !path.is_file() {
        std::fs::write(&path, &bytes).ok()?;
    }
    Some(path)
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut output = Vec::with_capacity(input.len() * 3 / 4);
    let mut buffer = 0u32;
    let mut bits = 0u32;
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        buffer = (buffer << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push(((buffer >> bits) & 0xff) as u8);
            buffer &= (1u32 << bits) - 1;
        }
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_side_by_side_pairs_and_title_translation() {
        let html = r#"<?xml version="1.0"?>
<html><head><style>body{color:red}</style></head>
<body class="qbr-book-side">
<h1 class="chapter-title">第一章</h1>
<p class="qbr-title-translation" lang="en"><p>Chapter One</p></p>
<div class="qbr-pair"><div class="qbr-source"><p>山边小村 &amp; 少年</p></div><div class="qbr-translation"><p>The <strong>village</strong> boy</p></div></div>
<p>说明</p>
</body></html>"#;
        let preview = parse_html_preview(html);
        assert_eq!(preview.pair_layout, PairLayout::Side);
        assert_eq!(preview.title_translation.as_deref(), Some("Chapter One"));
        assert!(preview.has_bilingual_pairs);
        assert_eq!(
            preview.blocks[0],
            PreviewBlock::Heading {
                level: 1,
                text: "第一章".to_string()
            }
        );
        assert_eq!(
            preview.blocks[1],
            PreviewBlock::BilingualPair {
                source: vec![PreviewBlock::Paragraph("山边小村 & 少年".to_string())],
                translation: vec![PreviewBlock::Paragraph("The village boy".to_string())],
            }
        );
        assert_eq!(
            preview.blocks[2],
            PreviewBlock::Paragraph("说明".to_string())
        );
    }

    #[test]
    fn parses_stacked_and_translated_only_blocks() {
        let stacked = parse_html_preview(
            r#"<html><body><div class="qbr-pair"><div class="qbr-source"><p>原文</p></div><div class="qbr-translation"><p>译文</p></div></div></body></html>"#,
        );
        assert_eq!(stacked.pair_layout, PairLayout::Stacked);
        assert!(stacked.has_bilingual_pairs);

        let translated = parse_html_preview(
            r#"<html><body><h1>Title</h1><p>Only translation</p><ul><li>One</li><li>Two</li></ul><blockquote><p>Quote</p></blockquote><pre><code>fn main() {
  println!("x");
}</code></pre><hr/><p><img src="data:image/png;base64,AAAA" alt="图 1"/></p></body></html>"#,
        );
        assert!(!translated.has_bilingual_pairs);
        assert_eq!(
            translated.blocks,
            vec![
                PreviewBlock::Heading {
                    level: 1,
                    text: "Title".to_string()
                },
                PreviewBlock::Paragraph("Only translation".to_string()),
                PreviewBlock::ListItem("One".to_string()),
                PreviewBlock::ListItem("Two".to_string()),
                PreviewBlock::Quote("Quote".to_string()),
                PreviewBlock::Code("fn main() {\n  println!(\"x\");\n}".to_string()),
                PreviewBlock::Rule,
                PreviewBlock::Image {
                    alt: "图 1".to_string(),
                    path: "data:image/png;base64,AAAA".to_string()
                }
            ]
        );
    }

    #[test]
    fn parses_table_math_footnotes_and_broken_nesting() {
        let preview = parse_html_preview(
            r#"<html><body>
<p>文字<sup>1</sup>与<math display="block"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>结束</p>
<math display="block"><msup><mi>x</mi><mn>2</mn></msup></math>
<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
<p class="qbr-title-translation"><p>Nested title</p></p>
</body></html>"#,
        );
        assert_eq!(
            preview.blocks[0],
            PreviewBlock::Paragraph("文字[1]与(a)/(b)结束".to_string())
        );
        assert_eq!(
            preview.blocks[1],
            PreviewBlock::Formula {
                text: "x^2".to_string(),
                source: FormulaSource::MathMl(MathNode::Sup(
                    Box::new(MathNode::Text("x".to_string())),
                    Box::new(MathNode::Text("2".to_string())),
                )),
            }
        );
        assert_eq!(
            preview.blocks[2],
            PreviewBlock::Code("A | B\n1 | 2".to_string())
        );
        assert_eq!(preview.title_translation.as_deref(), Some("Nested title"));
    }

    #[test]
    fn decodes_base64_and_data_urls() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64("AAEC/w==").unwrap(), vec![0, 1, 2, 255]);
        assert_eq!(decode_entities("a &lt; b &#38; &#x4e2d;"), "a < b & 中");
        let path = materialize_data_url("data:image/png;base64,iVBORw0KGgo=").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"\x89PNG\r\n\x1a\n");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn preview_blocks_match_source_candidates() {
        let pair = PreviewBlock::BilingualPair {
            source: vec![PreviewBlock::Paragraph("山边小村".to_string())],
            translation: vec![PreviewBlock::Paragraph("Village".to_string())],
        };
        assert!(pair.matches_candidate("山边小村"));
        assert!(!pair.matches_candidate("Village"));
    }
}
