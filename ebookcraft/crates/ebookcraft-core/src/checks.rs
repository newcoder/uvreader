//! Publication checks that do not need an AI model or the sidecar.
//!
//! These findings power the review/export UI: Markdown escapes in headings,
//! unlinked Markdown footnotes and annotation-marker problems. Every issue
//! carries a byte offset so the editor can jump straight to it.

use std::collections::HashMap;

use crate::annotations::{self, Scope};
use crate::source_map::SourceMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PublishIssueLevel {
    /// Worth fixing before export.
    Advice,
    /// Informational hint; does not block export.
    Info,
}

impl PublishIssueLevel {
    pub fn label(self) -> &'static str {
        match self {
            Self::Advice => "建议",
            Self::Info => "提示",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublishIssue {
    pub level: PublishIssueLevel,
    pub title: String,
    pub detail: String,
    /// 1-based line number in the Markdown source.
    pub line: usize,
    /// Byte offset in the Markdown source, for click-to-locate.
    pub offset: usize,
    /// 1-based PDF page when a source map is available, otherwise 0.
    pub page: usize,
}

fn page_for_offset(map: Option<&SourceMap>, offset: usize) -> usize {
    let Some(map) = map else {
        return 0;
    };
    let mut page = map.groups.first().map(|group| group.page).unwrap_or(0);
    for group in &map.groups {
        for block in &group.blocks {
            if block.md_start <= offset {
                page = if block.page > 0 {
                    block.page
                } else {
                    group.page
                };
            } else {
                return page;
            }
        }
    }
    page
}

fn heading_escape(title: &str) -> Option<String> {
    let mut chars = title.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            continue;
        }
        let Some(next) = chars.peek().copied() else {
            break;
        };
        if matches!(next, '*' | '_' | '[' | ']' | '#' | '`' | '\\') {
            return Some(format!("\\{next}"));
        }
    }
    None
}

fn line_offsets(markdown: &str) -> Vec<(usize, usize, &str)> {
    let mut rows = Vec::new();
    let mut offset = 0;
    for (index, raw) in markdown.split_inclusive('\n').enumerate() {
        let text = raw.trim_end_matches(['\r', '\n']);
        rows.push((index + 1, offset, text));
        offset += raw.len();
    }
    if !markdown.ends_with('\n') && rows.is_empty() {
        rows.push((1, 0, markdown));
    }
    rows
}

fn markdown_footnotes(rows: &[(usize, usize, &str)]) -> Vec<PublishIssue> {
    let mut definitions: HashMap<String, ()> = HashMap::new();
    for (_, _, line) in rows {
        let trimmed = line.trim_start();
        let Some(rest) = trimmed.strip_prefix("[^") else {
            continue;
        };
        let Some(close) = rest.find("]:") else {
            continue;
        };
        let label = rest[..close].trim();
        if !label.is_empty() && !label.contains('[') && !label.contains(']') {
            definitions.insert(label.to_string(), ());
        }
    }
    let mut missing: HashMap<String, (usize, usize)> = HashMap::new();
    for (line_number, line_offset, line) in rows {
        let mut cursor = 0usize;
        while let Some(found) = line[cursor..].find("[^") {
            let start = cursor + found;
            let rest = &line[start + 2..];
            let Some(close) = rest.find(']') else {
                break;
            };
            let label = rest[..close].trim().to_string();
            let end = start + 2 + close + 1;
            // `[^id]: ...` at the beginning of a line is a definition, not a use.
            let is_definition = line[..start].trim().is_empty() && line[end..].starts_with(':');
            if !is_definition
                && !label.is_empty()
                && !label.contains('[')
                && !definitions.contains_key(&label)
            {
                missing
                    .entry(label)
                    .or_insert((*line_number, line_offset + start));
            }
            cursor = end;
        }
    }
    if missing.is_empty() {
        return Vec::new();
    }
    let mut items = missing.into_values().collect::<Vec<_>>();
    items.sort_unstable();
    let lines = items
        .iter()
        .map(|(line, _)| line.to_string())
        .collect::<Vec<_>>()
        .join("、");
    let (first_line, first_offset) = items[0];
    vec![PublishIssue {
        level: PublishIssueLevel::Advice,
        title: format!("{} 个脚注未连接", items.len()),
        detail: format!("第 {lines} 行的脚注标记没有对应注释，可能是扫描识别拆断了编号。"),
        line: first_line,
        offset: first_offset,
        page: 0,
    }]
}

/// Run the deterministic publication checks used by review/export screens.
pub fn publish_issues(markdown: &str, map: Option<&SourceMap>) -> Vec<PublishIssue> {
    let rows = line_offsets(markdown);
    let mut issues = Vec::new();

    for (line_number, line_offset, line) in &rows {
        let trimmed = line.trim_start();
        let hashes = trimmed.chars().take_while(|value| *value == '#').count();
        if !(1..=6).contains(&hashes) || trimmed.chars().nth(hashes) != Some(' ') {
            continue;
        }
        let title = trimmed[hashes..].trim().trim_end_matches('#').trim();
        if let Some(escape) = heading_escape(title) {
            issues.push(PublishIssue {
                level: PublishIssueLevel::Advice,
                title: "导航标题残留转义".to_string(),
                detail: format!(
                    "《{}》标题里带有 Markdown 转义符 `{escape}`，阅读器目录会显示出来。",
                    title
                ),
                line: *line_number,
                offset: *line_offset,
                page: page_for_offset(map, *line_offset),
            });
        }
    }

    let mut footnotes = markdown_footnotes(&rows);
    for issue in &mut footnotes {
        issue.page = page_for_offset(map, issue.offset);
    }
    issues.extend(footnotes);

    let annotation_issues = annotations::validate(markdown, Scope::Book);
    if !annotation_issues.is_empty() {
        let first = &annotation_issues[0];
        let detail = annotation_issues
            .iter()
            .take(3)
            .map(|issue| format!("第 {} 行：{}", issue.line, issue.message))
            .collect::<Vec<_>>()
            .join("；");
        issues.push(PublishIssue {
            level: PublishIssueLevel::Info,
            title: format!("{} 处标注需要检查", annotation_issues.len()),
            detail,
            line: first.line,
            offset: first.offset,
            page: page_for_offset(map, first.offset),
        });
    }

    issues.sort_by_key(|issue| (issue.line, issue.offset));
    issues
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_escaped_heading_and_unlinked_footnote() {
        let markdown = "# 卷一\n\n## 如梦令 \\*\n\n正文[^1]。\n\n[^2]: 有定义但没被引用。\n";
        let issues = publish_issues(markdown, None);
        assert!(
            issues
                .iter()
                .any(|issue| issue.title == "导航标题残留转义" && issue.line == 3)
        );
        let footnote = issues
            .iter()
            .find(|issue| issue.title == "1 个脚注未连接")
            .expect("unlinked footnote issue");
        assert_eq!(footnote.line, 5);
        assert!(footnote.detail.contains("第 5 行"));
    }

    #[test]
    fn linked_markdown_footnote_is_not_reported() {
        let issues = publish_issues("# 标题\n\n正文[^note]。\n\n[^note]: 注释。\n", None);
        assert!(issues.is_empty());
    }

    #[test]
    fn maps_issue_to_source_page_when_map_is_available() {
        let map: SourceMap = serde_json::from_value(serde_json::json!({
            "groups": [{
                "page": 12,
                "printed": 12,
                "blocks": [{
                    "mdStart": 0,
                    "page": 12,
                    "bbox": [10, 20, 300, 80],
                    "text": "## 如梦令 \\*"
                }]
            }]
        }))
        .unwrap();
        let issues = publish_issues("## 如梦令 \\*\n", Some(&map));
        assert_eq!(issues[0].page, 12);
    }
}
