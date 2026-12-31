//! Paginated, lazily loaded reading preview for generated EPUB preview HTML.
//!
//! Finished books can contain hundreds of chapter files and large embedded
//! images. Loading or rendering every block at once freezes the UI and bloats
//! memory, so the reader keeps one chapter loaded at a time and splits it into
//! lightweight pages.

use std::fs;
use std::path::{Path, PathBuf};

use super::preview::{PairLayout, PreviewBlock};
use super::preview_html::{HtmlPreview, parse_html_preview};

const PAGE_TARGET_CHARS: usize = 2600;
const PAGE_MAX_BLOCKS: usize = 40;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PreviewChapterRef {
    pub(crate) title: String,
    pub(crate) file: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PreviewManifest {
    pub(crate) title: String,
    pub(crate) chapters: Vec<PreviewChapterRef>,
    pub(crate) live: bool,
    pub(crate) page: Option<usize>,
    pub(crate) pages: Option<usize>,
    pub(crate) chapter_title: Option<String>,
}

impl PreviewManifest {
    pub(crate) fn from_json(text: &str) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_str(text).ok()?;
        let chapters = value
            .get("chapters")?
            .as_array()?
            .iter()
            .filter_map(|chapter| {
                let file = chapter
                    .get("file")
                    .and_then(|value| value.as_str())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())?
                    .to_string();
                let title = chapter
                    .get("title")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                Some(PreviewChapterRef { title, file })
            })
            .collect::<Vec<_>>();
        if chapters.is_empty() {
            return None;
        }
        Some(Self {
            title: value
                .get("title")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .trim()
                .to_string(),
            chapters,
            live: value
                .get("live")
                .and_then(|value| value.as_bool())
                .unwrap_or(false),
            page: value
                .get("page")
                .and_then(|value| value.as_u64())
                .filter(|page| *page > 0)
                .map(|page| page as usize),
            pages: value
                .get("pages")
                .and_then(|value| value.as_u64())
                .filter(|pages| *pages > 0)
                .map(|pages| pages as usize),
            chapter_title: value
                .get("chapterTitle")
                .or_else(|| value.get("chapter"))
                .and_then(|value| value.as_str())
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .map(str::to_string),
        })
    }

    pub(crate) fn load(dir: &Path) -> Option<Self> {
        let text = fs::read_to_string(dir.join("manifest.json")).ok()?;
        Self::from_json(&text)
    }
}

fn preview_block_weight(block: &PreviewBlock) -> usize {
    match block {
        PreviewBlock::Heading { text, .. }
        | PreviewBlock::Paragraph(text)
        | PreviewBlock::Quote(text)
        | PreviewBlock::ListItem(text)
        | PreviewBlock::Code(text)
        | PreviewBlock::Formula { text, .. } => text.chars().count().max(1),
        PreviewBlock::Image { .. } => 120,
        PreviewBlock::Rule => 1,
        PreviewBlock::BilingualPair {
            source,
            translation,
        } => source
            .iter()
            .chain(translation.iter())
            .map(preview_block_weight)
            .sum::<usize>()
            .max(1),
    }
}

/// Split a block list into paper pages with a bounded block count and weight.
pub(crate) fn preview_block_ranges(blocks: &[PreviewBlock]) -> Vec<(usize, usize)> {
    if blocks.is_empty() {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    let mut start = 0usize;
    let mut weight = 0usize;
    for (index, block) in blocks.iter().enumerate() {
        let block_weight = preview_block_weight(block);
        let count = index - start;
        if count > 0 && (weight + block_weight > PAGE_TARGET_CHARS || count >= PAGE_MAX_BLOCKS) {
            ranges.push((start, index));
            start = index;
            weight = 0;
        }
        weight += block_weight;
    }
    if start < blocks.len() {
        ranges.push((start, blocks.len()));
    }
    ranges
}

pub(crate) fn paginate_preview_blocks(blocks: &[PreviewBlock]) -> Vec<Vec<PreviewBlock>> {
    preview_block_ranges(blocks)
        .into_iter()
        .map(|(start, end)| blocks[start..end].to_vec())
        .collect()
}

pub(crate) fn preview_focus_candidate(
    text: &str,
    cursor: usize,
    map: Option<&ebookcraft_core::SourceMap>,
) -> Option<String> {
    use super::preview;
    let mut cursor = cursor.min(text.len());
    while cursor > 0 && !text.is_char_boundary(cursor) {
        cursor -= 1;
    }
    let start = text[..cursor]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let end = text[cursor..]
        .find('\n')
        .map(|index| cursor + index)
        .unwrap_or(text.len());
    let line = text[start..end].trim();
    if !line.is_empty() {
        let cleaned = preview::clean_inline(line)
            .trim_start_matches('#')
            .trim()
            .to_string();
        if !cleaned.is_empty() {
            return Some(cleaned);
        }
    }
    let map = map?;
    let (group_index, block_index) = map.block_at(cursor)?;
    let block = map.groups.get(group_index)?.blocks.get(block_index)?;
    let cleaned = preview::clean_inline(block.text.trim())
        .trim_start_matches('#')
        .trim()
        .to_string();
    (!cleaned.is_empty()).then_some(cleaned)
}

pub(crate) fn normalize_preview_title(text: &str) -> String {
    text.chars()
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

fn page_for_candidate(pages: &[Vec<PreviewBlock>], candidate: &str) -> Option<usize> {
    let candidate = candidate.trim();
    if candidate.is_empty() {
        return None;
    }
    pages.iter().position(|blocks| {
        blocks
            .iter()
            .any(|block| block.matches_candidate(candidate))
    })
}

pub(crate) fn page_index_for_candidate(
    ranges: &[(usize, usize)],
    blocks: &[PreviewBlock],
    candidate: Option<&str>,
    fallback_ratio: f32,
) -> Option<usize> {
    if ranges.is_empty() {
        return None;
    }
    if let Some(candidate) = candidate.map(str::trim).filter(|value| !value.is_empty())
        && let Some(index) = blocks
            .iter()
            .position(|block| block.matches_candidate(candidate))
        && let Some(page) = ranges
            .iter()
            .position(|(start, end)| index >= *start && index < *end)
    {
        return Some(page);
    }
    if fallback_ratio.is_finite() {
        let ratio = fallback_ratio.clamp(0.0, 0.999_9);
        let page = (ratio * ranges.len() as f32).floor() as usize;
        return Some(page.min(ranges.len() - 1));
    }
    Some(0)
}

#[derive(Clone)]
pub(crate) struct PreviewReader {
    dir: PathBuf,
    manifest: PreviewManifest,
    chapter_index: usize,
    chapter_pages: Vec<Vec<PreviewBlock>>,
    page_index: usize,
    pair_layout: PairLayout,
    title_translation: Option<String>,
    has_bilingual_pairs: bool,
}

impl PreviewReader {
    pub(crate) fn open_dir(dir: &Path) -> Option<Self> {
        let manifest = PreviewManifest::load(dir)?;
        Self::open(dir.to_path_buf(), manifest)
    }

    pub(crate) fn open(dir: PathBuf, manifest: PreviewManifest) -> Option<Self> {
        if manifest.chapters.is_empty() {
            return None;
        }
        let mut reader = Self {
            dir,
            manifest,
            chapter_index: 0,
            chapter_pages: Vec::new(),
            page_index: 0,
            pair_layout: PairLayout::Stacked,
            title_translation: None,
            has_bilingual_pairs: false,
        };
        if reader.load_chapter(0) {
            return Some(reader);
        }
        let total = reader.manifest.chapters.len();
        for index in 1..total {
            if reader.load_chapter(index) {
                return Some(reader);
            }
        }
        None
    }

    fn load_chapter(&mut self, index: usize) -> bool {
        let Some(chapter) = self.manifest.chapters.get(index) else {
            return false;
        };
        let path = self.dir.join(&chapter.file);
        let Ok(html) = fs::read_to_string(path) else {
            return false;
        };
        let preview: HtmlPreview = parse_html_preview(&html);
        let pages = paginate_preview_blocks(&preview.blocks);
        if pages.is_empty() {
            return false;
        }
        self.chapter_index = index;
        self.chapter_pages = pages;
        self.page_index = 0;
        self.pair_layout = preview.pair_layout;
        self.title_translation = preview.title_translation;
        self.has_bilingual_pairs = preview.has_bilingual_pairs;
        true
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    pub(crate) fn page_index(&self) -> usize {
        self.page_index
    }

    pub(crate) fn chapter_page_count(&self) -> usize {
        self.chapter_pages.len()
    }

    pub(crate) fn chapter_title(&self) -> String {
        self.manifest
            .chapters
            .get(self.chapter_index)
            .map(|chapter| chapter.title.clone())
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| format!("第 {} 章", self.chapter_index + 1))
    }

    pub(crate) fn current_blocks(&self) -> &[PreviewBlock] {
        self.chapter_pages
            .get(self.page_index)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub(crate) fn pair_layout(&self) -> PairLayout {
        self.pair_layout
    }

    pub(crate) fn title_translation(&self) -> Option<String> {
        self.title_translation.clone()
    }

    pub(crate) fn has_bilingual_pairs(&self) -> bool {
        self.has_bilingual_pairs
    }

    pub(crate) fn next_page(&mut self) -> bool {
        if self.page_index + 1 < self.chapter_pages.len() {
            self.page_index += 1;
            return true;
        }
        let total = self.manifest.chapters.len();
        for index in (self.chapter_index + 1)..total {
            if self.load_chapter(index) {
                return true;
            }
        }
        false
    }

    pub(crate) fn prev_page(&mut self) -> bool {
        if self.page_index > 0 {
            self.page_index -= 1;
            return true;
        }
        let mut index = self.chapter_index;
        while index > 0 {
            index -= 1;
            if self.load_chapter(index) {
                self.page_index = self.chapter_pages.len().saturating_sub(1);
                return true;
            }
        }
        false
    }

    pub(crate) fn goto_chapter(&mut self, index: usize) -> bool {
        if index >= self.manifest.chapters.len() {
            return false;
        }
        if index == self.chapter_index {
            self.page_index = 0;
            return true;
        }
        if self.load_chapter(index) {
            return true;
        }
        for next in (index + 1)..self.manifest.chapters.len() {
            if self.load_chapter(next) {
                return true;
            }
        }
        false
    }

    fn find_chapter_by_title(&self, title: &str) -> Option<usize> {
        let target = normalize_preview_title(title);
        if target.is_empty() {
            return None;
        }
        if let Some(index) = self
            .manifest
            .chapters
            .iter()
            .position(|chapter| normalize_preview_title(&chapter.title) == target)
        {
            return Some(index);
        }
        if target.chars().count() < 4 {
            return None;
        }
        self.manifest.chapters.iter().position(|chapter| {
            let candidate = normalize_preview_title(&chapter.title);
            candidate.chars().count() >= 4
                && (candidate.contains(&target) || target.contains(&candidate))
        })
    }

    /// Jump to the chapter matching `title` (or search `candidate` inside the
    /// loaded chapter), falling back to the proportional reading position.
    pub(crate) fn goto_candidate(&mut self, title: &str, candidate: &str, ratio: f32) -> bool {
        if let Some(index) = self.find_chapter_by_title(title)
            && self.goto_chapter(index)
        {
            if let Some(page) = page_for_candidate(&self.chapter_pages, candidate) {
                self.page_index = page;
            }
            return true;
        }
        if let Some(page) = page_for_candidate(&self.chapter_pages, candidate) {
            self.page_index = page;
            return true;
        }
        if self.manifest.chapters.len() > 1 && ratio.is_finite() {
            let ratio = ratio.clamp(0.0, 0.999_9);
            let index = ((ratio * self.manifest.chapters.len() as f32).floor() as usize)
                .min(self.manifest.chapters.len() - 1);
            if index != self.chapter_index && self.load_chapter(index) {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_parser_reads_chapters_and_live_metadata() {
        let manifest = PreviewManifest::from_json(
            r#"{"title":"书","page":4,"pages":20,"chapterTitle":"第一章","chapters":[{"title":"第一章","file":"chapter-001.html"}]}"#,
        )
        .unwrap();
        assert_eq!(manifest.page, Some(4));
        assert_eq!(manifest.pages, Some(20));
        assert_eq!(manifest.chapter_title.as_deref(), Some("第一章"));
        assert_eq!(manifest.chapters.len(), 1);
    }

    #[test]
    fn preview_block_ranges_cover_all_blocks_without_empty_pages() {
        let blocks = (0..70)
            .map(|index| PreviewBlock::Paragraph(format!("段落 {index}")))
            .collect::<Vec<_>>();
        let ranges = preview_block_ranges(&blocks);
        assert_eq!(ranges.first().unwrap().0, 0);
        assert_eq!(ranges.last().unwrap().1, blocks.len());
        for window in ranges.windows(2) {
            assert_eq!(window[0].1, window[1].0);
        }
        assert!(ranges.iter().all(|(start, end)| end > start));
    }

    #[test]
    fn reader_walks_all_chapters_and_pages() {
        let dir = std::env::temp_dir().join(format!(
            "ebookcraft-preview-book-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let chapter1 = "<html><body><h1>第一章</h1>".to_string()
            + &(0..40)
                .map(|index| format!("<p>段落-{index}-结束</p>"))
                .collect::<String>()
            + "</body></html>";
        let chapter2 = "<html><body><h1>第二章</h1><p>第二段内容</p></body></html>";
        let chapter3 = "<html><body><h1>第三章</h1><p>第三段内容</p></body></html>";
        fs::write(dir.join("chapter-001.html"), chapter1).unwrap();
        fs::write(dir.join("chapter-002.html"), chapter2).unwrap();
        fs::write(dir.join("chapter-003.html"), chapter3).unwrap();
        fs::write(
            dir.join("manifest.json"),
            r#"{"title":"书","chapters":[{"title":"第一章","file":"chapter-001.html"},{"title":"第二章","file":"chapter-002.html"},{"title":"第三章","file":"chapter-003.html"}]}"#,
        )
        .unwrap();

        let mut reader = PreviewReader::open_dir(&dir).unwrap();
        assert_eq!(reader.chapter_title(), "第一章");
        assert!(reader.chapter_page_count() > 1);
        let first_pages = reader.chapter_page_count();
        for _ in 1..first_pages {
            assert!(reader.next_page());
        }
        assert_eq!(reader.chapter_title(), "第一章");
        assert!(reader.next_page());
        assert_eq!(reader.chapter_title(), "第二章");
        assert!(reader.next_page());
        assert_eq!(reader.chapter_title(), "第三章");
        assert!(!reader.next_page());
        assert!(reader.prev_page());
        assert_eq!(reader.chapter_title(), "第二章");
        assert!(reader.goto_candidate("第一章", "段落-39-结束", 0.0));
        assert_eq!(reader.chapter_title(), "第一章");
        assert!(reader.page_index() > 0);
        fs::remove_dir_all(&dir).ok();
    }
}
