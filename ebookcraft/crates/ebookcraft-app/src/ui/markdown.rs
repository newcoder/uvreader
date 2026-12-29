//! Pure Markdown editing helpers for the draft toolbar.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MarkdownFormat {
    Bold,
    Italic,
    Heading,
    Quote,
    Link,
    Image,
}

pub(crate) fn wrap_selection(
    text: &str,
    range: std::ops::Range<usize>,
    prefix: &str,
    suffix: &str,
) -> (std::ops::Range<usize>, String, usize) {
    let selected = text.get(range.clone()).unwrap_or("");
    let cursor = range.start + prefix.len() + selected.len();
    (range, format!("{prefix}{selected}{suffix}"), cursor)
}

pub(crate) fn prefix_line(
    text: &str,
    offset: usize,
    prefix: &str,
) -> (std::ops::Range<usize>, String, usize) {
    let offset = offset.min(text.len());
    let line_start = text[..offset]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let line_end = text[line_start..]
        .find('\n')
        .map(|index| line_start + index)
        .unwrap_or(text.len());
    let line = &text[line_start..line_end];
    if line.starts_with(prefix) {
        (
            line_start..line_start + prefix.len(),
            String::new(),
            offset.saturating_sub(prefix.len()).max(line_start),
        )
    } else {
        (
            line_start..line_start,
            prefix.to_string(),
            offset + prefix.len(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_selection_and_places_cursor_inside_markers() {
        assert_eq!(
            wrap_selection("hello", 0..5, "**", "**"),
            (0..5, "**hello**".to_string(), 7)
        );
        assert_eq!(
            wrap_selection("hello", 5..5, "**", "**"),
            (5..5, "****".to_string(), 7)
        );
    }

    #[test]
    fn prefixes_and_removes_line_markers() {
        assert_eq!(
            prefix_line("line\n", 2, "## "),
            (0..0, "## ".to_string(), 5)
        );
        assert_eq!(prefix_line("## line\n", 4, "## "), (0..3, String::new(), 1));
    }
}
