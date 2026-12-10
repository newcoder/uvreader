//! Line-level text differences for version comparison.
//!
//! The UI shows a unified diff: version snapshot (old) vs current working draft
//! (new). This module is deliberately UI-agnostic and works on newline-separated
//! lines; CRLF and LF are both accepted.

use similar::{ChangeTag, TextDiff};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiffKind {
    Equal,
    Insert,
    Delete,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: DiffKind,
    /// 1-based line number in the old text, when the line exists there.
    pub old_line: Option<usize>,
    /// 1-based line number in the new text, when the line exists there.
    pub new_line: Option<usize>,
    pub text: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DiffStats {
    pub added: usize,
    pub removed: usize,
}

/// Compute a unified line diff and counts.
///
/// `similar` uses a Myers-style algorithm, so this stays practical for normal
/// book drafts. The UI may cap rendering, but stats cover the whole document.
pub fn diff_lines(old: &str, new: &str) -> (Vec<DiffLine>, DiffStats) {
    let diff = TextDiff::from_lines(old, new);
    let mut lines = Vec::new();
    let mut stats = DiffStats::default();

    for change in diff.iter_all_changes() {
        let kind = match change.tag() {
            ChangeTag::Equal => DiffKind::Equal,
            ChangeTag::Insert => {
                stats.added += 1;
                DiffKind::Insert
            }
            ChangeTag::Delete => {
                stats.removed += 1;
                DiffKind::Delete
            }
        };
        lines.push(DiffLine {
            kind,
            old_line: change.old_index().map(|index| index + 1),
            new_line: change.new_index().map(|index| index + 1),
            text: change.value().trim_end_matches(['\n', '\r']).to_string(),
        });
    }

    (lines, stats)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_inserted_and_deleted_lines() {
        let old = "# 标题\n\n第一段。\n";
        let new = "# 标题\n\n第一段，已修改。\n\n新增一段。\n";
        let (lines, stats) = diff_lines(old, new);

        assert_eq!(stats.added, 3);
        assert_eq!(stats.removed, 1);

        let inserted: Vec<&DiffLine> = lines
            .iter()
            .filter(|line| line.kind == DiffKind::Insert)
            .collect();
        assert_eq!(inserted.len(), 3);
        assert_eq!(inserted[0].new_line, Some(3));
        assert!(inserted[0].text.contains("已修改"));
        assert_eq!(inserted[2].new_line, Some(5));
        assert!(inserted[2].text.contains("新增一段"));

        let deleted: Vec<&DiffLine> = lines
            .iter()
            .filter(|line| line.kind == DiffKind::Delete)
            .collect();
        assert_eq!(deleted.len(), 1);
        assert_eq!(deleted[0].old_line, Some(3));
        assert!(deleted[0].text.contains("第一段。"));
    }

    #[test]
    fn equal_documents_produce_no_changes() {
        let text = "# 标题\n\n正文。\n";
        let (lines, stats) = diff_lines(text, text);
        assert_eq!(stats, DiffStats::default());
        assert!(lines.iter().all(|line| line.kind == DiffKind::Equal));
        assert_eq!(lines.len(), 3);
    }

    #[test]
    fn handles_crlf_and_no_trailing_newline() {
        let old = "一\r\n二\r\n";
        let new = "一\r\n三";
        let (lines, stats) = diff_lines(old, new);
        assert_eq!(stats.removed, 1);
        assert_eq!(stats.added, 1);
        assert!(
            lines
                .iter()
                .any(|line| line.kind == DiffKind::Delete && line.text == "二")
        );
        assert!(
            lines
                .iter()
                .any(|line| line.kind == DiffKind::Insert && line.text == "三")
        );
    }
}
