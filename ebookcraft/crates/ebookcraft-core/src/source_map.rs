use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use similar::{DiffTag, TextDiff};

use crate::schema::SOURCE_MAP_SCHEMA;

/// Source-map coordinate system: percentages of the page, 0–1000.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct BBox(pub [f32; 4]);

impl BBox {
    pub const MAX: f32 = 1000.0;

    pub fn x0(self) -> f32 {
        self.0[0]
    }

    pub fn y0(self) -> f32 {
        self.0[1]
    }

    pub fn x1(self) -> f32 {
        self.0[2]
    }

    pub fn y1(self) -> f32 {
        self.0[3]
    }

    pub fn width(self) -> f32 {
        self.x1() - self.x0()
    }

    pub fn height(self) -> f32 {
        self.y1() - self.y0()
    }

    /// Valid bbox: finite coordinates inside 0–1000 and non-inverted.
    pub fn is_normalized(self) -> bool {
        self.0
            .iter()
            .all(|value| value.is_finite() && (0.0..=Self::MAX).contains(value))
            && self.x0() < self.x1()
            && self.y0() < self.y1()
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceMapMode {
    /// Markdown contains `<!--page:N printed:M-->` markers.
    PageMarkers,
    /// Blocks aligned globally by text similarity.
    #[default]
    Text,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMapStats {
    #[serde(default)]
    pub images: usize,
    #[serde(default)]
    pub tables: usize,
    #[serde(default)]
    pub unmatched: usize,
    #[serde(default)]
    pub mapped: usize,
    #[serde(default)]
    pub md_blocks: usize,
    #[serde(default)]
    pub exact: usize,
    /// 0.0–1.0.
    #[serde(default)]
    pub coverage: f64,
    #[serde(default)]
    pub build_ms: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceGroup {
    /// 1-based PDF page.
    pub page: usize,
    /// Printed page number when known, otherwise 0.
    #[serde(default)]
    pub printed: usize,
    #[serde(default)]
    pub blocks: Vec<SourceBlock>,
}

/// One mapped block of the polished Markdown.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceBlock {
    /// Byte offset of the block in `draft.md`.
    pub md_start: usize,
    /// Optional end offset. The sidecar does not emit it yet; the app can derive
    /// the end from the next block.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub md_end: Option<usize>,
    #[serde(default = "default_kind")]
    pub kind: String,
    /// 1-based PDF page.
    pub page: usize,
    #[serde(default)]
    pub printed: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bbox: Option<BBox>,
    #[serde(default)]
    pub score: f64,
    #[serde(default)]
    pub text: String,
    /// Sidecar source type (`text`, `image`, `table`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub src_type: Option<String>,
}

fn default_kind() -> String {
    "text".to_string()
}

fn default_schema() -> u32 {
    SOURCE_MAP_SCHEMA
}

/// Source-page map for one draft version.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMap {
    #[serde(default = "default_schema")]
    pub schema_version: u32,
    #[serde(default)]
    pub mode: SourceMapMode,
    /// Offset unit emitted by the sidecar (`utf8`). Omitted by older maps,
    /// whose `mdStart` values are UTF-16 code units and get normalized when
    /// loaded alongside the version draft.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub offset_encoding: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_list_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown_path: Option<PathBuf>,
    #[serde(default)]
    pub pages: usize,
    #[serde(default)]
    pub stats: SourceMapStats,
    #[serde(default)]
    pub groups: Vec<SourceGroup>,
}

fn utf16_to_utf8_offset(text: &str, utf16_offset: usize) -> usize {
    if utf16_offset == 0 {
        return 0;
    }
    let mut units = 0usize;
    for (byte_index, ch) in text.char_indices() {
        let next = units + ch.len_utf16();
        if next > utf16_offset {
            return byte_index;
        }
        if next == utf16_offset {
            return byte_index + ch.len_utf8();
        }
        units = next;
    }
    text.len()
}

impl SourceMap {
    pub fn blocks(&self) -> impl Iterator<Item = &SourceBlock> {
        self.groups.iter().flat_map(|group| group.blocks.iter())
    }

    /// Convert legacy UTF-16 JS string indices to UTF-8 byte offsets in the
    /// actual draft text. New sidecar maps already carry `offsetEncoding: utf8`.
    pub fn normalize_legacy_offsets(&mut self, markdown: &str) {
        if self.offset_encoding == "utf8" {
            return;
        }
        for group in &mut self.groups {
            for block in &mut group.blocks {
                block.md_start = utf16_to_utf8_offset(markdown, block.md_start);
                if let Some(end) = block.md_end {
                    block.md_end = Some(utf16_to_utf8_offset(markdown, end));
                }
            }
        }
        self.offset_encoding = "utf8".to_string();
    }

    /// Group containing the block at `offset`, using the same "last block at or
    /// before the cursor" rule as the prototype source pane.
    pub fn group_index_at(&self, offset: usize) -> Option<usize> {
        let mut found = None;
        for (index, group) in self.groups.iter().enumerate() {
            let Some(first) = group.blocks.first() else {
                continue;
            };
            if first.md_start <= offset {
                found = Some(index);
            } else {
                break;
            }
        }
        found.or_else(|| {
            self.groups
                .iter()
                .position(|group| !group.blocks.is_empty())
        })
    }

    /// First non-empty block in a group.
    pub fn first_block(&self, group_index: usize) -> Option<&SourceBlock> {
        self.groups.get(group_index)?.blocks.first()
    }

    /// Group/block pair at `offset`, using the same "last block at or before the
    /// cursor" rule as click-to-source navigation.
    pub fn block_at(&self, offset: usize) -> Option<(usize, usize)> {
        let mut found = None;
        for (group_index, group) in self.groups.iter().enumerate() {
            for (block_index, block) in group.blocks.iter().enumerate() {
                if block.md_start <= offset {
                    found = Some((group_index, block_index));
                }
            }
        }
        found.or_else(|| {
            self.groups
                .iter()
                .enumerate()
                .find_map(|(group_index, group)| {
                    group.blocks.first().map(|_| (group_index, 0usize))
                })
        })
    }

    /// Derived label for the UI: printed page if known, else PDF page.
    pub fn page_label(&self, block: &SourceBlock) -> usize {
        if block.printed > 0 {
            block.printed
        } else {
            block.page
        }
    }

    /// Structural checks. Warnings do not block storing a derived map; errors
    /// mean the app should not trust click-to-source for the affected blocks.
    pub fn validate(&self) -> Vec<SourceMapIssue> {
        let mut issues = Vec::new();
        if self.schema_version > SOURCE_MAP_SCHEMA {
            issues.push(SourceMapIssue::error(format!(
                "source-map schema {} is newer than supported {}",
                self.schema_version, SOURCE_MAP_SCHEMA
            )));
        }
        if self.groups.is_empty() {
            issues.push(SourceMapIssue::warning("源页映射为空"));
        }
        if self.pages == 0 {
            issues.push(SourceMapIssue::warning("源页映射没有页数"));
        }
        if !self.stats.coverage.is_finite() || !(0.0..=1.0).contains(&self.stats.coverage) {
            issues.push(SourceMapIssue::error(format!(
                "映射覆盖率超出 0–1：{}",
                self.stats.coverage
            )));
        }
        if self.stats.md_blocks > 0 && self.stats.mapped > self.stats.md_blocks {
            issues.push(SourceMapIssue::warning(format!(
                "已映射 {} 段多于 Markdown 总段数 {}",
                self.stats.mapped, self.stats.md_blocks
            )));
        }

        let mut last_start = 0usize;
        let mut has_start = false;
        for (group_index, group) in self.groups.iter().enumerate() {
            if group.page == 0 {
                issues.push(SourceMapIssue::error(format!(
                    "第 {} 组页码为 0",
                    group_index + 1
                )));
            }
            if group.blocks.is_empty() {
                issues.push(SourceMapIssue::warning(format!(
                    "第 {} 页没有文本块",
                    group.page
                )));
            }
            for (block_index, block) in group.blocks.iter().enumerate() {
                if block.page == 0 {
                    issues.push(SourceMapIssue::error(format!(
                        "第 {} 页第 {} 块页码为 0",
                        group.page,
                        block_index + 1
                    )));
                }
                if has_start && block.md_start < last_start {
                    issues.push(SourceMapIssue::error(format!(
                        "Markdown 偏移倒退：第 {} 页第 {} 块 {} < {}",
                        group.page,
                        block_index + 1,
                        block.md_start,
                        last_start
                    )));
                }
                last_start = last_start.max(block.md_start);
                has_start = true;
                if let Some(end) = block.md_end
                    && end <= block.md_start
                {
                    issues.push(SourceMapIssue::error(format!(
                        "第 {} 页第 {} 块结束偏移不大于开始偏移",
                        group.page,
                        block_index + 1
                    )));
                }
                if let Some(bbox) = block.bbox
                    && !bbox.is_normalized()
                {
                    issues.push(SourceMapIssue::warning(format!(
                        "第 {} 页第 {} 块 bbox 无效：{:?}",
                        group.page,
                        block_index + 1,
                        bbox.0
                    )));
                }
                if !block.score.is_finite() || !(0.0..=1.0).contains(&block.score) {
                    issues.push(SourceMapIssue::warning(format!(
                        "第 {} 页第 {} 块匹配分超出 0–1：{}",
                        group.page,
                        block_index + 1,
                        block.score
                    )));
                }
            }
        }
        issues
    }

    pub fn has_errors(&self) -> bool {
        self.validate()
            .iter()
            .any(|issue| issue.severity == IssueSeverity::Error)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReanchorStats {
    pub blocks: usize,
    pub moved: usize,
    pub changed_lines: usize,
}

#[derive(Clone, Copy)]
struct LineSpan {
    start: usize,
    end: usize,
}

fn line_spans(text: &str) -> Vec<LineSpan> {
    let mut spans = Vec::new();
    let mut start = 0usize;
    for (index, byte) in text.bytes().enumerate() {
        if byte == b'\n' {
            let end = if index > start && text.as_bytes()[index - 1] == b'\r' {
                index - 1
            } else {
                index
            };
            spans.push(LineSpan { start, end });
            start = index + 1;
        }
    }
    if start < text.len() || spans.is_empty() {
        spans.push(LineSpan {
            start,
            end: text.len(),
        });
    }
    spans
}

/// Build a map from old line index to new line index using a line diff.
/// Deleted lines fall back to the nearest surviving line; replaced lines map
/// proportionally so blocks inside a rewritten line stay in reading order.
fn line_mapping(
    old_markdown: &str,
    new_markdown: &str,
) -> (Vec<LineSpan>, Vec<LineSpan>, Vec<Option<usize>>, usize) {
    let old_lines = line_spans(old_markdown);
    let new_lines = line_spans(new_markdown);
    let mut mapping: Vec<Option<usize>> = vec![None; old_lines.len()];
    let mut changed_lines = 0usize;
    if !new_lines.is_empty() {
        let last_new = new_lines.len() - 1;
        let diff = TextDiff::from_lines(old_markdown, new_markdown);
        for op in diff.ops() {
            let old_range = op.old_range();
            let new_range = op.new_range();
            match op.tag() {
                DiffTag::Equal => {
                    for (offset, old_index) in old_range.enumerate() {
                        if old_index < mapping.len() {
                            mapping[old_index] = Some((new_range.start + offset).min(last_new));
                        }
                    }
                }
                DiffTag::Replace => {
                    changed_lines += old_range.len();
                    let new_len = new_range.len();
                    for (offset, old_index) in old_range.enumerate() {
                        if old_index < mapping.len() {
                            let target = if new_len == 0 {
                                new_range.start.min(last_new)
                            } else {
                                (new_range.start + offset.min(new_len - 1)).min(last_new)
                            };
                            mapping[old_index] = Some(target);
                        }
                    }
                }
                DiffTag::Delete => {
                    changed_lines += old_range.len();
                }
                DiffTag::Insert => {}
            }
        }
    }
    let raw = mapping.clone();
    for (index, slot) in mapping.iter_mut().enumerate() {
        if slot.is_some() {
            continue;
        }
        let next = (index + 1..raw.len()).find_map(|cursor| raw[cursor]);
        let previous = (0..index).rev().find_map(|cursor| raw[cursor]);
        *slot = next
            .or(previous)
            .or_else(|| (!new_lines.is_empty()).then_some(0));
    }
    (old_lines, new_lines, mapping, changed_lines)
}

fn clamp_char_boundary(text: &str, mut offset: usize) -> usize {
    offset = offset.min(text.len());
    while offset > 0 && !text.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

fn anchor_offset(
    block: &SourceBlock,
    new_markdown: &str,
    old_lines: &[LineSpan],
    new_lines: &[LineSpan],
    mapping: &[Option<usize>],
) -> usize {
    if old_lines.is_empty() || new_lines.is_empty() {
        return 0;
    }
    let old_line = old_lines
        .partition_point(|span| span.start <= block.md_start)
        .saturating_sub(1)
        .min(old_lines.len() - 1);
    let old_span = old_lines[old_line];
    let column = block.md_start.saturating_sub(old_span.start);
    let Some(new_line) = mapping.get(old_line).copied().flatten() else {
        return clamp_char_boundary(new_markdown, new_markdown.len());
    };
    let new_span = new_lines[new_line.min(new_lines.len() - 1)];
    let line_len = new_span.end.saturating_sub(new_span.start);
    let raw = new_span.start.saturating_add(column.min(line_len));
    clamp_char_boundary(new_markdown, raw)
}

/// Re-anchor a source map from an older Markdown draft to an edited draft.
///
/// Byte offsets are translated line-by-line through a diff, so inserted or
/// deleted paragraphs shift the mapped blocks without re-running extraction.
/// Block end offsets are cleared because the next block defines them again.
pub fn reanchor_map(
    map: &SourceMap,
    old_markdown: &str,
    new_markdown: &str,
) -> (SourceMap, ReanchorStats) {
    let (old_lines, new_lines, mapping, changed_lines) = line_mapping(old_markdown, new_markdown);
    let mut next = map.clone();
    let mut stats = ReanchorStats {
        changed_lines,
        ..ReanchorStats::default()
    };
    let mut last_offset = 0usize;
    for block in next
        .groups
        .iter_mut()
        .flat_map(|group| group.blocks.iter_mut())
    {
        stats.blocks += 1;
        let offset =
            anchor_offset(block, new_markdown, &old_lines, &new_lines, &mapping).max(last_offset);
        last_offset = offset;
        if offset != block.md_start {
            stats.moved += 1;
        }
        block.md_start = offset;
        block.md_end = None;
    }
    (next, stats)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IssueSeverity {
    Warning,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceMapIssue {
    pub severity: IssueSeverity,
    pub message: String,
}

impl SourceMapIssue {
    fn warning(message: impl Into<String>) -> Self {
        Self {
            severity: IssueSeverity::Warning,
            message: message.into(),
        }
    }

    fn error(message: impl Into<String>) -> Self {
        Self {
            severity: IssueSeverity::Error,
            message: message.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn block(md_start: usize, page: usize, bbox: Option<[f32; 4]>) -> SourceBlock {
        SourceBlock {
            md_start,
            md_end: None,
            kind: "text".to_string(),
            page,
            printed: 0,
            bbox: bbox.map(BBox),
            score: 1.0,
            text: "正文".to_string(),
            src_type: Some("text".to_string()),
        }
    }

    fn map() -> SourceMap {
        SourceMap {
            schema_version: SOURCE_MAP_SCHEMA,
            mode: SourceMapMode::PageMarkers,
            offset_encoding: "utf8".to_string(),
            pdf_path: Some(PathBuf::from(r"C:\books\book.pdf")),
            content_list_path: None,
            markdown_path: None,
            pages: 2,
            stats: SourceMapStats {
                mapped: 2,
                md_blocks: 2,
                coverage: 1.0,
                ..SourceMapStats::default()
            },
            groups: vec![
                SourceGroup {
                    page: 1,
                    printed: 0,
                    blocks: vec![block(0, 1, Some([10.0, 20.0, 300.0, 80.0]))],
                },
                SourceGroup {
                    page: 2,
                    printed: 12,
                    blocks: vec![block(100, 2, Some([10.0, 20.0, 300.0, 80.0]))],
                },
            ],
        }
    }

    #[test]
    fn normalizes_legacy_utf16_offsets_to_utf8_bytes() {
        let markdown = "封面\n第一段\n# 第二段\n";
        let mut map = map();
        map.offset_encoding.clear();
        map.groups[0].blocks[0].md_start = 3;
        map.groups[1].blocks[0].md_start = 9;
        map.normalize_legacy_offsets(markdown);
        assert_eq!(map.groups[0].blocks[0].md_start, 7);
        assert_eq!(map.groups[1].blocks[0].md_start, 19);
        assert_eq!(map.offset_encoding, "utf8");
    }

    #[test]
    fn accepts_sidecar_shape_without_schema_version() {
        let value = json!({
            "mode": "page-markers",
            "pdfPath": "C:\\books\\book.pdf",
            "contentListPath": "C:\\work\\content_list.json",
            "markdownPath": "C:\\work\\polish.md",
            "pages": 12,
            "stats": {
                "images": 3,
                "tables": 1,
                "unmatched": 0,
                "mapped": 19,
                "mdBlocks": 19,
                "exact": 15,
                "coverage": 1.0
            },
            "groups": [{
                "page": 1,
                "printed": 0,
                "blocks": [{
                    "mdStart": 0,
                    "kind": "heading",
                    "page": 1,
                    "printed": 0,
                    "bbox": [10.0, 20.0, 300.0, 80.0],
                    "score": 1.0,
                    "text": "标题",
                    "srcType": "text"
                }]
            }]
        });
        let map: SourceMap = serde_json::from_value(value).unwrap();
        assert_eq!(map.schema_version, SOURCE_MAP_SCHEMA);
        assert_eq!(map.mode, SourceMapMode::PageMarkers);
        assert_eq!(map.stats.md_blocks, 19);
        assert_eq!(map.groups[0].blocks[0].md_start, 0);
        assert!(map.validate().is_empty());
    }

    #[test]
    fn finds_group_at_offset() {
        let map = map();
        assert_eq!(map.group_index_at(0), Some(0));
        assert_eq!(map.group_index_at(99), Some(0));
        assert_eq!(map.group_index_at(100), Some(1));
        assert_eq!(map.group_index_at(500), Some(1));
    }

    #[test]
    fn finds_block_at_offset() {
        let book = map();
        assert_eq!(book.block_at(0), Some((0, 0)));
        assert_eq!(book.block_at(99), Some((0, 0)));
        assert_eq!(book.block_at(100), Some((1, 0)));
        assert_eq!(book.block_at(500), Some((1, 0)));

        let mut empty = map();
        empty.groups.clear();
        assert_eq!(empty.block_at(0), None);

        let mut shifted = map();
        shifted.groups[0].blocks[0].md_start = 50;
        assert_eq!(shifted.block_at(0), Some((0, 0)));
        assert_eq!(shifted.block_at(49), Some((0, 0)));
        assert_eq!(shifted.block_at(50), Some((0, 0)));
    }

    #[test]
    fn reports_bad_bbox_page_order_and_coverage() {
        let mut map = map();
        map.stats.coverage = 2.0;
        map.groups[1].page = 0;
        map.groups[0].blocks[0].md_start = 100;
        map.groups[1].blocks[0].md_start = 0;
        map.groups[1].blocks[0].bbox = Some(BBox([900.0, 900.0, 100.0, 100.0]));
        let issues = map.validate();
        assert!(
            issues
                .iter()
                .any(|issue| issue.severity == IssueSeverity::Error)
        );
        assert!(issues.iter().any(|issue| issue.message.contains("覆盖率")));
        assert!(
            issues
                .iter()
                .any(|issue| issue.message.contains("偏移倒退"))
        );
        assert!(issues.iter().any(|issue| issue.message.contains("bbox")));
    }

    #[test]
    fn rejects_out_of_range_bbox() {
        assert!(!BBox([0.0, 0.0, 0.0, 10.0]).is_normalized());
        assert!(!BBox([-1.0, 0.0, 10.0, 10.0]).is_normalized());
        assert!(BBox([0.0, 0.0, 10.0, 10.0]).is_normalized());
    }

    #[test]
    fn reanchors_blocks_through_inserted_and_replaced_lines() {
        let old = "# 书名\n\n第一段正文。\n\n第二段正文。\n";
        let mut map = map();
        map.groups[0].blocks[0].md_start = old.find("第一段").unwrap();
        map.groups[1].blocks[0].md_start = old.find("第二段").unwrap();
        let new = "# 书名\n\n新增导言。\n\n第一段正文。\n\n第二段正文（修订）。\n\n第三段。\n";
        let (next, stats) = reanchor_map(&map, old, new);
        assert_eq!(stats.blocks, 2);
        assert_eq!(stats.moved, 2);
        assert_eq!(
            next.groups[0].blocks[0].md_start,
            new.find("第一段").unwrap()
        );
        assert_eq!(
            next.groups[1].blocks[0].md_start,
            new.find("第二段").unwrap()
        );
        assert!(
            next.validate()
                .iter()
                .all(|issue| issue.severity != IssueSeverity::Error)
        );
    }

    #[test]
    fn reanchor_keeps_char_boundaries_and_deleted_lines_monotonic() {
        let old = "# 标题\n\n很长前缀 正文。\n\n被删除的一段。\n\n结尾。\n";
        let mut map = map();
        map.groups[0].blocks[0].md_start = old.find("正文").unwrap();
        map.groups[1].blocks[0].md_start = old.find("被删除").unwrap();
        let new = "# 标题\n\n短 正文。\n\n结尾。\n";
        let (next, stats) = reanchor_map(&map, old, new);
        assert_eq!(stats.blocks, 2);
        let first = next.groups[0].blocks[0].md_start;
        assert!(first <= new.len());
        assert!(new.is_char_boundary(first));
        let second = next.groups[1].blocks[0].md_start;
        assert!(second >= first);
        assert!(
            next.validate()
                .iter()
                .all(|issue| issue.severity != IssueSeverity::Error)
        );
    }
}
