//! Scan, validate, renumber, insert and delete the workshop's inline
//! annotation markers in a `polish.md` document.
//!
//! Ported from the validated prototype (`ebookcraft-mvp/src/annotations.rs`);
//! the on-disk format is unchanged.
//!
//! The on-disk format produced by the workshop is:
//!
//! ```text
//! <sup>1</sup><!-- polish:marker marker-007-001 chapter=ch-007 page=0 label="1" -->注文
//! ```
//!
//! Both the visible `<sup>` and the hidden `label` attribute carry the number.
//! The build pipeline (`linkPolishFootnotes`) reads the comment, so edits here
//! must preserve the comment and its attributes.

use std::collections::{HashMap, HashSet};

/// Attribute name -> (value, value_start, value_end) within the comment body.
type AttributeSpans = HashMap<String, (String, usize, usize)>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// 1..N across the whole book.
    Book,
    /// Restart at 1 whenever the `chapter` attribute changes.
    Chapter,
}

impl Scope {
    pub fn label(self) -> &'static str {
        match self {
            Self::Book => "全书",
            Self::Chapter => "按章",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Marker {
    pub id: String,
    pub chapter: String,
    pub page: u32,
    pub label: Option<u32>,
    pub sup_label: Option<u32>,
    /// Byte range of the whole `<sup>..</sup>` element.
    pub sup_start: usize,
    pub sup_end: usize,
    /// Byte range of the `<sup>` text content.
    pub sup_label_start: usize,
    pub sup_label_end: usize,
    /// Byte range of the whole `<!-- polish:marker ... -->` comment.
    pub comment_start: usize,
    pub comment_end: usize,
    /// Byte range of the `label` attribute value when the attribute exists.
    pub label_value_start: Option<usize>,
    pub label_value_end: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IssueKind {
    MissingSup,
    MissingLabel,
    SupLabelMismatch,
    NonSequential,
    DuplicateId,
    SupWithoutMarker,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Issue {
    pub kind: IssueKind,
    pub marker_id: String,
    pub line: usize,
    /// Byte offset of the marker (or the stray sup) for click-to-locate.
    pub offset: usize,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct EditResult {
    pub markdown: String,
    pub changed: bool,
    pub count: usize,
    /// Old label -> new label for every marker whose number changed.
    pub relabeled: Vec<(String, u32, u32)>,
}

#[derive(Debug, Clone)]
pub struct InsertResult {
    pub markdown: String,
    pub id: String,
    pub label: u32,
    /// Cursor position after the inserted token (start of the note text).
    pub cursor: usize,
    pub relabeled: Vec<(String, u32, u32)>,
}

#[derive(Debug, Clone)]
pub struct DeleteResult {
    pub markdown: String,
    pub id: String,
    pub removed: String,
    pub relabeled: Vec<(String, u32, u32)>,
}

fn is_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n')
}

fn skip_space_forward(bytes: &[u8], mut at: usize) -> usize {
    while at < bytes.len() && is_space(bytes[at]) {
        at += 1;
    }
    at
}

fn skip_space_backward(bytes: &[u8], mut at: usize) -> usize {
    while at > 0 && is_space(bytes[at - 1]) {
        at -= 1;
    }
    at
}

/// Byte offsets of every line start, so validation can map offsets to lines
/// without rescanning the document for each marker.
fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = Vec::with_capacity(text.len() / 32);
    starts.push(0);
    for (index, byte) in text.bytes().enumerate() {
        if byte == b'\n' && index + 1 < text.len() {
            starts.push(index + 1);
        }
    }
    starts
}

fn line_at(starts: &[usize], offset: usize) -> usize {
    starts.partition_point(|start| *start <= offset)
}

/// Parse `key=value` / `key="value"` pairs. The first token is the id and is
/// returned separately.
fn parse_comment(inner: &str) -> Option<(String, AttributeSpans)> {
    let body = inner.trim_start().strip_prefix("polish:marker")?;
    if !body.starts_with(|ch: char| ch.is_whitespace()) {
        return None;
    }
    let base = inner.len() - body.len();
    let bytes = inner.as_bytes();
    let mut at = skip_space_forward(bytes, base);
    let id_start = at;
    while at < bytes.len() && !is_space(bytes[at]) {
        at += 1;
    }
    if at == id_start {
        return None;
    }
    let id = inner[id_start..at].to_string();
    let mut attrs = HashMap::new();

    while at < bytes.len() {
        at = skip_space_forward(bytes, at);
        if at >= bytes.len() {
            break;
        }
        let key_start = at;
        while at < bytes.len()
            && (bytes[at].is_ascii_alphanumeric() || matches!(bytes[at], b'-' | b'_'))
        {
            at += 1;
        }
        if at == key_start || at >= bytes.len() || bytes[at] != b'=' {
            // Skip an unknown token.
            while at < bytes.len() && !is_space(bytes[at]) {
                at += 1;
            }
            continue;
        }
        let key = inner[key_start..at].to_string();
        at += 1; // '='
        let (value, value_start, value_end) = if at < bytes.len() && bytes[at] == b'"' {
            let start = at + 1;
            let end = inner[start..].find('"').map(|rel| start + rel)?;
            (inner[start..end].to_string(), start, end)
        } else {
            let start = at;
            while at < bytes.len() && !is_space(bytes[at]) && bytes[at] != b'>' {
                at += 1;
            }
            (inner[start..at].to_string(), start, at)
        };
        attrs.insert(key, (value, value_start, value_end));
        at = value_end;
        if at < bytes.len() && bytes[at] == b'"' {
            at += 1;
        }
    }
    Some((id, attrs))
}

/// Find the `<sup>...</sup>` immediately before a marker comment.
fn preceding_sup(text: &str, comment_start: usize) -> Option<(usize, usize, usize, usize, String)> {
    let trimmed_end = skip_space_backward(text.as_bytes(), comment_start);
    let prefix = &text[..trimmed_end];
    if !prefix.ends_with("</sup>") {
        return None;
    }
    let sup_end = prefix.len();
    let sup_open = prefix[..sup_end - 6].rfind("<sup")?;
    let tag_close = prefix[sup_open..sup_end].find('>')? + sup_open;
    let content_start = tag_close + 1;
    let content_end = sup_end - 6;
    if content_start > content_end {
        return None;
    }
    let label = text[content_start..content_end].trim().to_string();
    Some((sup_open, sup_end, content_start, content_end, label))
}

fn parse_label(value: &str) -> Option<u32> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 9 || !trimmed.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    trimmed.parse().ok()
}

/// Scan every `<!-- polish:marker ... -->` comment and its preceding `<sup>`.
pub fn scan(text: &str) -> Vec<Marker> {
    let bytes = text.as_bytes();
    let mut markers = Vec::new();
    let mut cursor = 0;
    while cursor < bytes.len() {
        let Some(rel) = text[cursor..].find("<!--") else {
            break;
        };
        let comment_start = cursor + rel;
        let Some(end_rel) = text[comment_start + 4..].find("-->") else {
            break;
        };
        let inner_start = comment_start + 4;
        let inner_end = comment_start + 4 + end_rel;
        let comment_end = inner_end + 3;
        let inner = &text[inner_start..inner_end];
        if let Some((id, attrs)) = parse_comment(inner) {
            let sup = preceding_sup(text, comment_start);
            let (sup_start, sup_end, sup_label_start, sup_label_end, sup_label) = match sup {
                Some((start, end, label_start, label_end, label)) => {
                    (start, end, label_start, label_end, Some(label))
                }
                None => (
                    comment_start,
                    comment_start,
                    comment_start,
                    comment_start,
                    None,
                ),
            };
            let (label, label_value_start, label_value_end) = match attrs.get("label") {
                Some((value, start, end)) => (
                    parse_label(value),
                    Some(inner_start + *start),
                    Some(inner_start + *end),
                ),
                None => (None, None, None),
            };
            let chapter = attrs
                .get("chapter")
                .map(|(value, _, _)| value.clone())
                .unwrap_or_default();
            let page = attrs
                .get("page")
                .and_then(|(value, _, _)| value.parse().ok())
                .unwrap_or(0);
            markers.push(Marker {
                id,
                chapter,
                page,
                label,
                sup_label: sup_label.as_deref().and_then(parse_label),
                sup_start,
                sup_end,
                sup_label_start,
                sup_label_end,
                comment_start,
                comment_end,
                label_value_start,
                label_value_end,
            });
        }
        cursor = comment_end;
    }
    markers
}

/// The annotation panel shows the text right after the marker. Inline notes
/// (this book) sit on the same line; block notes start on the following line.
pub fn note_excerpt(text: &str, marker: &Marker, limit: usize) -> String {
    let rest = &text[marker.comment_end..];
    let cut = rest
        .find("<sup")
        .into_iter()
        .chain(rest.find("<!--"))
        .chain(rest.find('\n'))
        .chain(rest.find("\n\n"))
        .min()
        .unwrap_or(rest.len());
    let candidate = rest[..cut].trim();
    let candidate = candidate.trim_start_matches([' ', ':', ':']);
    let mut excerpt: String = candidate.chars().take(limit).collect();
    if candidate.chars().count() > limit {
        excerpt.push('…');
    }
    excerpt
}

fn expected_labels(markers: &[Marker], scope: Scope) -> Vec<u32> {
    let mut labels = Vec::with_capacity(markers.len());
    let mut current = 0u32;
    let mut chapter: Option<&str> = None;
    let mut book = 0u32;
    for marker in markers {
        match scope {
            Scope::Book => {
                book += 1;
                labels.push(book);
            }
            Scope::Chapter => {
                if chapter != Some(marker.chapter.as_str()) {
                    chapter = Some(marker.chapter.as_str());
                    current = 0;
                }
                current += 1;
                labels.push(current);
            }
        }
    }
    labels
}

/// Rewrite every visible `<sup>` and hidden `label` to the numbering implied by
/// `scope`. Returns the number that was assigned to each marker by id.
pub fn renumber(text: &str, scope: Scope) -> (EditResult, HashMap<String, u32>) {
    let markers = scan(text);
    let expected = expected_labels(&markers, scope);
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    let mut relabeled = Vec::new();
    let mut assigned = HashMap::new();

    for (marker, number) in markers.iter().zip(expected.iter().copied()) {
        assigned.insert(marker.id.clone(), number);
        let has_sup = marker.sup_start != marker.comment_start;
        if has_sup {
            if marker.sup_label != Some(number) {
                let old = marker.sup_label.unwrap_or_default();
                edits.push((
                    marker.sup_label_start,
                    marker.sup_label_end,
                    number.to_string(),
                ));
                relabeled.push((marker.id.clone(), old, number));
            }
        } else {
            // Add a visible marker if the sup element is missing entirely.
            let insertion = format!("<sup>{number}</sup>");
            edits.push((marker.comment_start, marker.comment_start, insertion));
        }
        match (
            marker.label,
            marker.label_value_start,
            marker.label_value_end,
        ) {
            (Some(old), Some(start), Some(end)) if old != number => {
                edits.push((start, end, number.to_string()));
            }
            (None, _, _) => {
                // Append `label="N"` before the closing `-->`.
                let insertion_at = marker.comment_end - 3;
                let prefix = if text[..insertion_at].ends_with(' ') {
                    ""
                } else {
                    " "
                };
                edits.push((
                    insertion_at,
                    insertion_at,
                    format!("{prefix}label=\"{number}\" "),
                ));
            }
            _ => {}
        }
    }

    let output = apply_edits(text, edits);
    let changed = output != text;
    (
        EditResult {
            markdown: output,
            changed,
            count: markers.len(),
            relabeled,
        },
        assigned,
    )
}

/// Apply non-overlapping byte-range edits in a single pass.
fn apply_edits(text: &str, mut edits: Vec<(usize, usize, String)>) -> String {
    edits.sort_by_key(|(start, end, _)| (*start, *end));
    let mut output = String::with_capacity(text.len() + 64);
    let mut cursor = 0;
    for (start, end, replacement) in edits {
        if start < cursor || end < start || end > text.len() {
            continue;
        }
        output.push_str(&text[cursor..start]);
        output.push_str(&replacement);
        cursor = end;
    }
    output.push_str(&text[cursor..]);
    output
}

fn line_span(text: &str, offset: usize) -> (usize, usize) {
    let start = text[..offset]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let end = text[offset..]
        .find('\n')
        .map(|index| offset + index)
        .unwrap_or(text.len());
    (start, end)
}

/// Fallback chapter key for documents that do not carry `chapter=` attributes
/// yet: count the `##` headings before the marker.
fn chapter_key_at(text: &str, offset: usize) -> String {
    let mut count = 0usize;
    let mut line_start = 0usize;
    for line in text.split_inclusive('\n') {
        if line_start >= offset {
            break;
        }
        if line.trim_start().starts_with("## ") {
            count += 1;
        }
        line_start += line.len();
    }
    format!("ch-{:03}", count.max(1))
}

/// Insert `<sup>N</sup><!-- polish:marker ... -->` at a byte offset, inheriting
/// chapter/page from the nearest preceding marker, then renumber the document.
pub fn insert(
    text: &str,
    offset: usize,
    note: &str,
    id: &str,
    scope: Scope,
) -> Result<InsertResult, String> {
    if offset > text.len() || !text.is_char_boundary(offset) {
        return Err("光标不在字符边界上".to_string());
    }
    if text[..offset]
        .rfind("<!--")
        .is_some_and(|open| text[open..offset].find("-->").is_none())
    {
        return Err("请把光标放到正文中，不要放进注释里".to_string());
    }
    let (line_start, line_end) = line_span(text, offset);
    let line = &text[line_start..line_end];
    let trimmed = line.trim().trim_start_matches('\u{feff}');
    if trimmed.starts_with('#') {
        return Err("请在正文段落中插入标注，不要放在标题行".to_string());
    }
    if trimmed.is_empty() {
        return Err("请把光标放到有文字的正文里".to_string());
    }
    let markers = scan(text);
    if markers
        .iter()
        .any(|marker| offset >= marker.sup_start && offset <= marker.comment_end)
    {
        return Err("这里已经有一个标注，请换个位置".to_string());
    }
    if markers.iter().any(|marker| marker.id == id) {
        return Err("标注编号冲突，请重试".to_string());
    }

    let previous = markers
        .iter()
        .rev()
        .find(|marker| marker.comment_start < offset);
    let chapter = previous
        .map(|marker| marker.chapter.as_str())
        .filter(|chapter| !chapter.is_empty())
        .map(|chapter| chapter.to_string())
        .unwrap_or_else(|| chapter_key_at(text, offset));
    let page = previous.map(|marker| marker.page).unwrap_or(0);
    let previous_label = previous.and_then(|marker| marker.label).unwrap_or(0);
    let provisional = previous_label.saturating_add(1).max(1);

    let token = format!(
        "<sup>{provisional}</sup><!-- polish:marker {id} chapter={chapter} page={page} label=\"{provisional}\" -->"
    );
    let mut inserted = String::with_capacity(text.len() + token.len() + note.len());
    inserted.push_str(&text[..offset]);
    inserted.push_str(&token);
    let cursor = inserted.len();
    inserted.push_str(note);
    inserted.push_str(&text[offset..]);

    let (renumbered, assigned) = renumber(&inserted, scope);
    let label = assigned.get(id).copied().unwrap_or(provisional);
    let cursor = cursor_after_marker(&renumbered.markdown, id).unwrap_or(cursor);
    Ok(InsertResult {
        markdown: renumbered.markdown,
        id: id.to_string(),
        label,
        cursor,
        relabeled: renumbered.relabeled,
    })
}

/// Cursor just after the inserted marker comment, where the note text begins.
fn cursor_after_marker(text: &str, id: &str) -> Option<usize> {
    let needle = format!("polish:marker {id} ");
    let start = text.find(&needle)?;
    let end = text[start..].find("-->")?;
    Some(start + end + 3)
}

/// Delete the marker at `offset` (its `<sup>` plus comment) and renumber.
pub fn delete_at(text: &str, offset: usize, scope: Scope) -> Result<DeleteResult, String> {
    if offset > text.len() || !text.is_char_boundary(offset) {
        return Err("光标不在字符边界上".to_string());
    }
    let markers = scan(text);
    let Some(marker) = markers.iter().find(|marker| {
        offset >= marker.sup_start.saturating_sub(1) && offset <= marker.comment_end + 1
    }) else {
        return Err("请把光标放到要删除的标注上".to_string());
    };
    let remove_start = marker.sup_start;
    let mut remove_end = marker.comment_end;
    if remove_start > 0
        && remove_end < text.len()
        && is_space(text.as_bytes()[remove_start - 1])
        && is_space(text.as_bytes()[remove_end])
    {
        remove_end += 1;
    }
    let mut removed = String::with_capacity(text.len());
    removed.push_str(&text[..remove_start]);
    removed.push_str(&text[remove_end..]);
    let (renumbered, _) = renumber(&removed, scope);
    Ok(DeleteResult {
        markdown: renumbered.markdown,
        id: marker.id.clone(),
        removed: text[remove_start..remove_end].to_string(),
        relabeled: renumbered.relabeled,
    })
}

/// Find duplicate ids, sup/comment mismatches and numbering gaps.
pub fn validate(text: &str, scope: Scope) -> Vec<Issue> {
    let markers = scan(text);
    let expected = expected_labels(&markers, scope);
    let starts = line_starts(text);
    let mut issues = Vec::new();
    let mut seen = HashSet::new();
    for (index, (marker, expected)) in markers.iter().zip(expected.iter()).enumerate() {
        let line = line_at(&starts, marker.comment_start);
        if !seen.insert(marker.id.clone()) {
            issues.push(Issue {
                kind: IssueKind::DuplicateId,
                marker_id: marker.id.clone(),
                line,
                offset: marker.comment_start,
                message: format!("标注 id 重复：{}", marker.id),
            });
        }
        if marker.sup_start == marker.comment_start {
            issues.push(Issue {
                kind: IssueKind::MissingSup,
                marker_id: marker.id.clone(),
                line,
                offset: marker.comment_start,
                message: "标注缺少正文 <sup>".to_string(),
            });
        }
        match marker.label {
            None => issues.push(Issue {
                kind: IssueKind::MissingLabel,
                marker_id: marker.id.clone(),
                line,
                offset: marker.comment_start,
                message: "标注注释缺少 label".to_string(),
            }),
            Some(label) if marker.sup_label != Some(label) => issues.push(Issue {
                kind: IssueKind::SupLabelMismatch,
                marker_id: marker.id.clone(),
                line,
                offset: marker.comment_start,
                message: format!(
                    "正文 <sup>{} 与 label={} 不一致",
                    marker
                        .sup_label
                        .map(|value| value.to_string())
                        .unwrap_or_default(),
                    label
                ),
            }),
            _ => {}
        }
        if marker.label != Some(*expected) {
            issues.push(Issue {
                kind: IssueKind::NonSequential,
                marker_id: marker.id.clone(),
                line,
                offset: marker.comment_start,
                message: format!(
                    "第 {} 条标注编号为 {}，应为 {}",
                    index + 1,
                    marker
                        .label
                        .map(|value| value.to_string())
                        .unwrap_or_default(),
                    expected
                ),
            });
        }
    }

    // A `<sup>` that is followed by something other than a marker comment is
    // usually a footnote the pipeline will not link.
    let mut cursor = 0;
    while let Some(rel) = text[cursor..].find("<sup>") {
        let start = cursor + rel;
        let end = text[start..].find("</sup>").map(|rel| start + rel + 6);
        let Some(end) = end else { break };
        let after = skip_space_forward(text.as_bytes(), end);
        if !text[after..].starts_with("<!-- polish:marker") {
            issues.push(Issue {
                kind: IssueKind::SupWithoutMarker,
                marker_id: String::new(),
                line: line_at(&starts, start),
                offset: start,
                message: "正文 <sup> 后没有 marker 注释".to_string(),
            });
        }
        cursor = end;
    }
    issues
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "# 书名\n\n## 第一章\n\n正文甲<sup>1</sup><!-- polish:marker m1 chapter=ch-001 page=0 label=\"1\" -->注一。\n正文乙<sup>2</sup><!-- polish:marker m2 chapter=ch-001 page=0 label=\"2\" -->注二。\n\n## 第二章\n\n正文丙<sup>3</sup><!-- polish:marker m3 chapter=ch-002 page=0 label=\"3\" -->注三。\n正文丁<sup>4</sup><!-- polish:marker m4 chapter=ch-002 page=0 label=\"4\" -->注四。\n";

    #[test]
    fn scans_sup_and_comment_spans() {
        let markers = scan(SAMPLE);
        assert_eq!(markers.len(), 4);
        assert_eq!(markers[0].id, "m1");
        assert_eq!(markers[0].label, Some(1));
        assert_eq!(markers[0].sup_label, Some(1));
        assert_eq!(
            &SAMPLE[markers[0].sup_start..markers[0].sup_end],
            "<sup>1</sup>"
        );
        assert!(
            SAMPLE[markers[0].comment_start..markers[0].comment_end]
                .starts_with("<!-- polish:marker")
        );
        assert_eq!(note_excerpt(SAMPLE, &markers[0], 8), "注一。");
    }

    #[test]
    fn renumbers_per_book_and_per_chapter() {
        let (book, assigned) = renumber(SAMPLE, Scope::Book);
        assert!(!book.changed);
        assert_eq!(assigned["m4"], 4);

        // Break the book-wide sequence, then restart per chapter.
        let broken = SAMPLE
            .replace("label=\"3\"", "label=\"9\"")
            .replace("<sup>3</sup>", "<sup>9</sup>");
        let (chapter, assigned) = renumber(&broken, Scope::Chapter);
        assert!(chapter.changed);
        assert_eq!(assigned["m3"], 1);
        assert_eq!(assigned["m4"], 2);
        assert!(chapter.markdown.contains("正文丙<sup>1</sup>"));
        assert!(chapter.markdown.contains("label=\"2\""));
        assert!(chapter.relabeled.len() >= 2);
        assert!(validate(&chapter.markdown, Scope::Chapter).is_empty());
    }

    #[test]
    fn insert_shifts_following_numbers() {
        let insert_at = SAMPLE.find("正文乙").unwrap();
        let result = insert(SAMPLE, insert_at, "新增注", "manual-1", Scope::Book).unwrap();
        assert_eq!(result.label, 2);
        assert!(result.markdown.contains("新增注"));
        assert!(result.markdown.contains("正文乙<sup>3</sup>"));
        assert!(result.markdown.contains("label=\"4\""));
        assert!(validate(&result.markdown, Scope::Book).is_empty());
    }

    #[test]
    fn delete_closes_gap() {
        let offset = SAMPLE.find("<sup>2</sup>").unwrap();
        let result = delete_at(SAMPLE, offset, Scope::Book).unwrap();
        assert_eq!(result.id, "m2");
        assert!(!result.markdown.contains("m2"));
        assert!(result.markdown.contains("正文丙<sup>2</sup>"));
        assert!(validate(&result.markdown, Scope::Book).is_empty());
    }

    #[test]
    fn detects_sup_label_mismatch_and_gaps() {
        let broken = SAMPLE.replace("<sup>2</sup>", "<sup>7</sup>");
        let issues = validate(&broken, Scope::Book);
        assert!(
            issues
                .iter()
                .any(|issue| issue.kind == IssueKind::SupLabelMismatch)
        );
        let skipped = SAMPLE
            .replace("label=\"3\"", "label=\"8\"")
            .replace("<sup>3</sup>", "<sup>8</sup>");
        let issues = validate(&skipped, Scope::Book);
        assert!(
            issues
                .iter()
                .any(|issue| issue.kind == IssueKind::NonSequential)
        );
    }

    #[test]
    fn rejects_overlapping_insert_and_comment_offsets() {
        let inside = SAMPLE.find("polish:marker").unwrap();
        assert!(insert(SAMPLE, inside, "", "manual-2", Scope::Book).is_err());
        let sup = SAMPLE.find("<sup>1</sup>").unwrap();
        assert!(insert(SAMPLE, sup, "", "manual-3", Scope::Book).is_err());
    }

    #[test]
    fn rejects_insert_on_heading_at_document_start() {
        let text = "# 标题\n\n正文";
        assert!(insert(text, 0, "", "manual-title", Scope::Book).is_err());
        let bom = "\u{feff}# 标题\n\n正文";
        assert!(insert(bom, 0, "", "manual-bom", Scope::Book).is_err());
    }

    #[test]
    fn multibyte_text_keeps_offsets() {
        let result = insert(
            SAMPLE,
            SAMPLE.find("正文乙").unwrap(),
            "多字节注文",
            "manual-4",
            Scope::Book,
        )
        .unwrap();
        assert!(result.markdown.contains("正文乙<sup>3</sup>"));
        assert!(result.markdown.contains("多字节注文"));
    }

    #[test]
    fn derives_chapter_from_headings_and_rejects_headings() {
        let result = insert(
            SAMPLE,
            SAMPLE.find("正文丙").unwrap(),
            "",
            "manual-ch",
            Scope::Chapter,
        )
        .unwrap();
        assert!(result.markdown.contains("chapter=ch-002"));
        let heading = SAMPLE.find("## 第二章").unwrap();
        assert!(insert(SAMPLE, heading, "", "manual-h", Scope::Book).is_err());
    }
}
