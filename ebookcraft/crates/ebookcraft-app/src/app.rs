//! EbookCraft desktop application state and screens.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use ebookcraft_core::annotations::{self, Scope};
use ebookcraft_core::{
    BookSettings, BookStyleSettings, CoverFit, CoverMode, CoverPalette, CoverSettings, DiffKind,
    DiffLine, DiffStats, HeadingAlign, MAX_MARKDOWN_BYTES, Project, ProjectId, ProjectSource,
    PublishIssue, PublishIssueLevel, SourceKind, SourceMap, Store, StoreError, Task, TaskArtifacts,
    TaskEvent, TaskId, TaskInput, TaskKind, TaskSummary, ToolchainSettings, TranslationMode,
    TranslationSettings, Version, VersionId, VersionKind, WorkspaceLock, content_hash,
    decode_text_bytes, diff_lines, now_millis, publish_issues, text_stats,
};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Editor, EditorState, Input, InputEditsEvent, InputState};
use gpui_kit::component::label::Label;
use gpui_kit::component::scroll::ScrollableElement;
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::*;

use crate::sidecar::{BuildRequest, ExtractRequest, SidecarHandle};
use crate::source_page::SourcePageState;
use crate::ui::components::{empty_state, stat_card};
use crate::ui::markdown::{MarkdownFormat, prefix_line, wrap_selection};
use crate::ui::preview::{self, PairLayout, PreviewBlock};
use crate::ui::preview_book::{
    PreviewReader, page_index_for_candidate, preview_block_ranges, preview_focus_candidate,
};
use crate::ui::preview_html::{HtmlPreview, parse_html_preview};
use crate::ui::theme::*;
use crate::ui::util::{open_path, relative_time, short_id, status_color};

mod screens;

/// Matches UV Reader's four-hour chunked MinerU ceiling
/// (`apps/desktop/src/main/extract-doc.js` `EXTRACT_TIMEOUT_MS`). The app
/// keeps a little extra room above the sidecar timeout for packaging.
const EXTRACT_TIMEOUT_MS: i64 = 4 * 60 * 60 * 1000;
const EXTRACT_TIMEOUT_GRACE_MS: i64 = 30 * 60 * 1000;

fn produce_timeout_ms(long_running: bool) -> i64 {
    if long_running {
        24 * 60 * 60 * 1000
    } else {
        EXTRACT_TIMEOUT_MS + EXTRACT_TIMEOUT_GRACE_MS
    }
}

fn produce_timeout_label(long_running: bool) -> &'static str {
    if long_running {
        "制作超时（24 小时）"
    } else {
        "制作超时（4 小时 30 分钟）"
    }
}

fn status_progress(value: &serde_json::Value) -> Option<f32> {
    value
        .get("progress")
        .and_then(|progress| progress.as_f64())
        .map(|progress| progress.clamp(0.0, 100.0) as f32)
}

#[derive(Default)]
struct ProjectDetail {
    versions: Vec<Version>,
    tasks: Vec<Task>,
    issues: Vec<String>,
    draft_chars: Option<usize>,
    draft_changed: bool,
}

struct AnnotationRow {
    id: String,
    label: u32,
    excerpt: String,
    chapter: String,
    page: u32,
    offset: usize,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct PageBlockBox {
    pub group_index: usize,
    pub block_index: usize,
    pub md_start: usize,
    pub bbox: [f32; 4],
}

pub(crate) fn page_block_boxes(map: &SourceMap, page: usize) -> Vec<PageBlockBox> {
    let mut boxes = Vec::new();
    for (group_index, group) in map.groups.iter().enumerate() {
        if group.page != page {
            continue;
        }
        for (block_index, block) in group.blocks.iter().enumerate() {
            if let Some(bbox) = block.bbox {
                boxes.push(PageBlockBox {
                    group_index,
                    block_index,
                    md_start: block.md_start,
                    bbox: bbox.0,
                });
            }
        }
    }
    boxes
}

pub(crate) fn normalized_bbox_rect(
    bbox: [f32; 4],
    width: f32,
    height: f32,
) -> (f32, f32, f32, f32) {
    let [x0, y0, x1, y1] = bbox.map(|value| value.clamp(0.0, 1000.0));
    let left = x0.min(x1) / 1000.0 * width;
    let top = y0.min(y1) / 1000.0 * height;
    let box_width = (x1 - x0).abs() / 1000.0 * width;
    let box_height = (y1 - y0).abs() / 1000.0 * height;
    (left, top, box_width, box_height)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AiReviewStatus {
    Running,
    Ready,
    Failed,
}

#[derive(Clone, Debug)]
struct AiReview {
    hash: String,
    status: AiReviewStatus,
    issues: Vec<PublishIssue>,
    warnings: Vec<String>,
    error: Option<String>,
    chunks: usize,
    rejected: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IssueOrigin {
    Ai,
    Rule,
}

struct ReviewIssue {
    issue: PublishIssue,
    origin: IssueOrigin,
}

/// Merge LLM-first findings with deterministic rule findings.
///
/// AI suggestions come first; deterministic rules only supplement findings the
/// model did not already cover on the same source line. When AI is not ready
/// (or its result is stale) callers pass an empty AI list so rules remain the
/// visible fallback.
fn merge_review_issues(ai: &[PublishIssue], rules: &[PublishIssue]) -> Vec<ReviewIssue> {
    let mut merged = ai
        .iter()
        .cloned()
        .map(|issue| ReviewIssue {
            issue,
            origin: IssueOrigin::Ai,
        })
        .collect::<Vec<_>>();
    for rule in rules {
        let covered_by_ai = ai.iter().any(|item| item.line == rule.line);
        if !covered_by_ai {
            merged.push(ReviewIssue {
                issue: rule.clone(),
                origin: IssueOrigin::Rule,
            });
        }
    }
    merged.sort_by_key(|item| (item.issue.line, item.issue.offset));
    merged
}

fn ai_review_ready(review: &AiReview, hash: &str) -> bool {
    review.status == AiReviewStatus::Ready && review.hash == hash
}

fn fresh_ai_issues<'a>(draft: &'a DraftState, hash: &str) -> &'a [PublishIssue] {
    draft
        .ai_review
        .as_ref()
        .filter(|review| ai_review_ready(review, hash))
        .map(|review| review.issues.as_slice())
        .unwrap_or(&[])
}

fn combined_review_issues(draft: &DraftState, hash: &str) -> Vec<ReviewIssue> {
    merge_review_issues(fresh_ai_issues(draft, hash), &draft.publish_issues)
}

struct DraftState {
    project_id: ProjectId,
    editor: Entity<EditorState>,
    dirty: bool,
    status: String,
    scope: Scope,
    rows: Vec<AnnotationRow>,
    issues: Vec<annotations::Issue>,
    publish_issues: Vec<PublishIssue>,
    ai_review: Option<AiReview>,
    selected_marker: Option<String>,
    source_map: Option<SourceMap>,
    source_version: Option<VersionId>,
    current_version: Option<VersionId>,
    source_stale: bool,
    outline: Vec<OutlineRow>,
    tab: DraftTab,
    preview_zoom: i32,
    preview_compare: bool,
    translated_preview: Option<HtmlPreview>,
    preview_reader: Option<PreviewReader>,
    translated_preview_matches: bool,
    translated_preview_hash: Option<String>,
    translated_preview_live: bool,
    live_preview_stamp: Option<SystemTime>,
    preview_manual_page: Option<usize>,
    find_input: Entity<InputState>,
    show_find: bool,
    _edit_subscription: Subscription,
    _save_task: Option<gpui_kit::Task<()>>,
}

struct LoadedDraftData {
    markdown: String,
    content_hash: String,
    translation: TranslationSettings,
    book_settings: BookSettings,
    scope: Scope,
    rows: Vec<AnnotationRow>,
    issues: Vec<annotations::Issue>,
    publish_issues: Vec<PublishIssue>,
    source_map: Option<SourceMap>,
    source_version: Option<VersionId>,
    current_version: Option<VersionId>,
    source_stale: bool,
    outline: Vec<OutlineRow>,
    translated_preview: Option<HtmlPreview>,
    preview_reader: Option<PreviewReader>,
    translated_preview_matches: bool,
    translated_preview_hash: Option<String>,
}

/// Normalize Markdown heading levels so the first heading is `#` and each
/// following heading is at most one level deeper than the previous one.
/// Fenced code blocks are left untouched.
pub(crate) fn repair_heading_levels(markdown: &str) -> (String, usize) {
    let mut output = String::with_capacity(markdown.len());
    let mut previous = 0usize;
    let mut changed = 0usize;
    let mut fence = String::new();
    for line in markdown.split_inclusive('\n') {
        let raw = line.trim_end_matches(['\r', '\n']);
        let trimmed = raw.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let marker = if trimmed.starts_with("```") {
                "```"
            } else {
                "~~~"
            };
            if fence.is_empty() {
                fence = marker.to_string();
            } else if fence == marker {
                fence.clear();
            }
            output.push_str(line);
            continue;
        }
        if fence.is_empty() && trimmed.starts_with('#') {
            let hashes = trimmed.chars().take_while(|value| *value == '#').count();
            if (1..=6).contains(&hashes) && trimmed[hashes..].starts_with(' ') {
                let target = if previous == 0 {
                    1
                } else {
                    hashes.min(previous + 1)
                };
                if target != hashes {
                    changed += 1;
                }
                let indent_len = raw.len() - trimmed.len();
                let indent = &raw[..indent_len];
                let heading_text = trimmed[hashes..].trim_end_matches(['\r', '\n']);
                let newline = if line.ends_with("\r\n") {
                    "\r\n"
                } else if line.ends_with('\n') {
                    "\n"
                } else {
                    ""
                };
                output.push_str(indent);
                for _ in 0..target {
                    output.push('#');
                }
                output.push_str(heading_text);
                output.push_str(newline);
                previous = target;
                continue;
            }
        }
        output.push_str(line);
    }
    (output, changed)
}

#[derive(Clone)]
pub(crate) struct OutlineRow {
    pub(crate) level: usize,
    pub(crate) title: String,
    pub(crate) offset: usize,
}

fn load_version_outline(
    store: &Store,
    project_id: &ProjectId,
    version_id: &VersionId,
) -> Option<Vec<OutlineRow>> {
    let value = store.load_version_toc(project_id, version_id).ok()?;
    let entries = value.get("entries")?.as_array()?;
    let mut rows = Vec::new();
    for entry in entries {
        let title = entry
            .get("title")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim();
        if title.is_empty() {
            continue;
        }
        let level = entry
            .get("level")
            .and_then(|value| value.as_u64())
            .unwrap_or(1)
            .clamp(1, 6) as usize;
        let offset = entry
            .get("offset")
            .and_then(|value| value.as_u64())
            .unwrap_or(0) as usize;
        rows.push(OutlineRow {
            level,
            title: title.to_string(),
            offset,
        });
    }
    (!rows.is_empty()).then_some(rows)
}

pub(crate) fn outline_rows(markdown: &str) -> Vec<OutlineRow> {
    let mut rows = Vec::new();
    let mut offset = 0usize;
    for line in markdown.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let hashes = trimmed.chars().take_while(|value| *value == '#').count();
        if (1..=6).contains(&hashes) && trimmed.chars().nth(hashes) == Some(' ') {
            let title = trimmed[hashes..].trim().trim_end_matches('#').trim();
            if !title.is_empty() {
                rows.push(OutlineRow {
                    level: hashes,
                    title: title.to_string(),
                    offset,
                });
            }
        }
        offset += line.len();
    }
    rows
}

struct DiffState {
    project_id: ProjectId,
    version: Version,
    lines: Vec<DiffLine>,
    stats: DiffStats,
    status: String,
    loading: bool,
}

struct BuildState {
    project_id: ProjectId,
    version: Version,
    task: Task,
    started_at: i64,
    errors: u32,
    long_running: bool,
    progress: Option<f32>,
}

struct BuildOutcome {
    project_id: ProjectId,
    version_id: VersionId,
    epub: PathBuf,
    preview_index: PathBuf,
    chapters: usize,
    images: usize,
    warnings: usize,
    detail: String,
}

impl BuildOutcome {
    fn summary_detail(&self) -> String {
        if self.detail.trim().is_empty() {
            format!(
                "版本 {} · book.epub 已写入版本目录",
                short_id(self.version_id.as_str())
            )
        } else {
            format!(
                "{} · 版本 {}",
                self.detail,
                short_id(self.version_id.as_str())
            )
        }
    }
}

struct ProduceState {
    project_id: ProjectId,
    task: Task,
    started_at: i64,
    errors: u32,
    long_running: bool,
    progress: Option<f32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BookLanguage {
    Simplified,
    Traditional,
    English,
}

impl BookLanguage {
    fn label(self) -> &'static str {
        match self {
            Self::Simplified => "中文（简体）",
            Self::Traditional => "中文（繁体）",
            Self::English => "English",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Simplified => "zh-Hans",
            Self::Traditional => "zh-Hant",
            Self::English => "en",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TranslationTarget {
    Auto,
    English,
    Chinese,
    German,
}

impl TranslationTarget {
    fn label(self) -> &'static str {
        match self {
            Self::Auto => "自动",
            Self::English => "English",
            Self::Chinese => "简体中文",
            Self::German => "Deutsch",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::English => "en",
            Self::Chinese => "zh",
            Self::German => "de",
        }
    }

    fn from_code(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "en" => Self::English,
            "zh" | "zh-hans" | "zh-hant" | "zh-cn" => Self::Chinese,
            "de" => Self::German,
            _ => Self::Auto,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ScriptTarget {
    Traditional,
    Simplified,
}

impl ScriptTarget {
    fn label(self) -> &'static str {
        match self {
            Self::Traditional => "繁体",
            Self::Simplified => "简体",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Traditional => "t",
            Self::Simplified => "s",
        }
    }

    fn from_code(value: &str) -> Self {
        if value.trim().eq_ignore_ascii_case("s") {
            Self::Simplified
        } else {
            Self::Traditional
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RangeMode {
    All,
    Pages,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OcrTier {
    Auto,
    Flash,
    Basic,
    Standard,
    Advanced,
}

impl OcrTier {
    const ALL: [Self; 5] = [
        Self::Auto,
        Self::Flash,
        Self::Basic,
        Self::Standard,
        Self::Advanced,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::Auto => "自动",
            Self::Flash => "极速",
            Self::Basic => "快速",
            Self::Standard => "标准",
            Self::Advanced => "高精度",
        }
    }

    fn value(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Flash => "flash",
            Self::Basic => "basic",
            Self::Standard => "standard",
            Self::Advanced => "advanced",
        }
    }

    fn model(self) -> &'static str {
        match self {
            Self::Auto | Self::Standard | Self::Advanced => "vlm",
            Self::Flash | Self::Basic => "pipeline",
        }
    }

    fn hint(self) -> &'static str {
        match self {
            Self::Auto => {
                "自动（auto）：先采样前几页评估 OCR 质量，在精度和速度之间自动选择档位（默认）。"
            }
            Self::Flash => "极速（flash）：最快，适合清晰的文字页。",
            Self::Basic => "快速（basic）：OCR/版面混合模型，适合大多数扫描书。",
            Self::Standard => "标准（standard）：视觉模型，复杂版面与公式更稳。",
            Self::Advanced => "高精度（advanced）：面向困难文档，速度最慢。",
        }
    }

    fn from_value(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "flash" => Some(Self::Flash),
            "basic" => Some(Self::Basic),
            "standard" => Some(Self::Standard),
            "advanced" => Some(Self::Advanced),
            _ => None,
        }
    }

    fn from_task_input(ocr_tier: &str, model: &str) -> Self {
        Self::from_value(ocr_tier).unwrap_or_else(|| {
            if model.trim().eq_ignore_ascii_case("vlm") {
                Self::Standard
            } else {
                Self::Basic
            }
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TaskFilter {
    All,
    Running,
    NeedsCheck,
    Succeeded,
    Failed,
}

impl TaskFilter {
    fn label(self) -> &'static str {
        match self {
            Self::All => "全部",
            Self::Running => "运行中",
            Self::NeedsCheck => "需要检查",
            Self::Succeeded => "已完成",
            Self::Failed => "失败",
        }
    }

    fn matches(self, task: &Task, needs_check: bool) -> bool {
        match self {
            Self::All => true,
            Self::Running => task.status.is_active(),
            Self::NeedsCheck => {
                task.status == ebookcraft_core::TaskStatus::Succeeded && needs_check
            }
            Self::Succeeded => task.status == ebookcraft_core::TaskStatus::Succeeded,
            Self::Failed => matches!(
                task.status,
                ebookcraft_core::TaskStatus::Failed
                    | ebookcraft_core::TaskStatus::Interrupted
                    | ebookcraft_core::TaskStatus::Canceled
            ),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DraftTab {
    Source,
    Annotations,
    Issues,
    Structure,
    Translation,
    Book,
}

impl DraftTab {
    fn label(self) -> &'static str {
        match self {
            Self::Source => "原文",
            Self::Annotations => "标注",
            Self::Issues => "问题",
            Self::Structure => "结构",
            Self::Translation => "翻译",
            Self::Book => "书籍",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReviewTab {
    Source,
    Structure,
    Issues,
}

impl ReviewTab {
    fn label(self) -> &'static str {
        match self {
            Self::Source => "原文",
            Self::Structure => "结构",
            Self::Issues => "问题",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ToolPanel {
    Ocr,
    Convert,
    Extract,
    Questions,
    Books,
    Chain,
}

impl ToolPanel {
    const ALL: [Self; 6] = [
        Self::Ocr,
        Self::Convert,
        Self::Extract,
        Self::Questions,
        Self::Books,
        Self::Chain,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::Ocr => "文字层",
            Self::Convert => "格式转换",
            Self::Extract => "内容提取",
            Self::Questions => "题库与答题页",
            Self::Books => "图片与电子书",
            Self::Chain => "工具链",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ToolConvertMode {
    Auto,
    Text,
    Formula,
    Layout,
}

impl ToolConvertMode {
    fn label(self) -> &'static str {
        match self {
            Self::Auto => "通用互转",
            Self::Text => "PDF 文本型",
            Self::Formula => "PDF 公式优先",
            Self::Layout => "扫描版式 PDF",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ConvertFormat {
    Markdown,
    Html,
    Latex,
    Docx,
    Pdf,
}

impl ConvertFormat {
    const ALL: [Self; 5] = [
        Self::Markdown,
        Self::Html,
        Self::Latex,
        Self::Docx,
        Self::Pdf,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::Markdown => "Markdown",
            Self::Html => "HTML",
            Self::Latex => "LaTeX",
            Self::Docx => "DOCX",
            Self::Pdf => "PDF",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Markdown => "markdown",
            Self::Html => "html",
            Self::Latex => "latex",
            Self::Docx => "docx",
            Self::Pdf => "pdf",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExtractToolMode {
    Auto,
    Text,
    Vision,
    Mineru,
}

impl ExtractToolMode {
    fn label(self) -> &'static str {
        match self {
            Self::Auto => "自动（原生优先）",
            Self::Text => "文本型 PDF",
            Self::Vision => "扫描视觉",
            Self::Mineru => "MinerU",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Text => "text",
            Self::Vision => "vision",
            Self::Mineru => "mineru",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum QuestionToolAction {
    Bank,
    QuizAi,
    QuizPlain,
}

impl QuestionToolAction {
    fn label(self) -> &'static str {
        match self {
            Self::Bank => "提取题库（JSON + Markdown）",
            Self::QuizAi => "AI 答题页（含答案，本地判分）",
            Self::QuizPlain => "普通答题页（无答案，AI 判分）",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ImageBookTarget {
    Cbz,
    Epub,
    Pdf,
}

impl ImageBookTarget {
    fn label(self) -> &'static str {
        match self {
            Self::Cbz => "CBZ 漫画包",
            Self::Epub => "EPUB（Calibre）",
            Self::Pdf => "PDF 相册",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Cbz => "cbz",
            Self::Epub => "epub",
            Self::Pdf => "pdf",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EbookConvertTarget {
    Azw3,
    Mobi,
    Kfx,
}

impl EbookConvertTarget {
    fn label(self) -> &'static str {
        match self {
            Self::Azw3 => "AZW3",
            Self::Mobi => "MOBI",
            Self::Kfx => "KFX（需 boko）",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Azw3 => "azw3",
            Self::Mobi => "mobi",
            Self::Kfx => "kfx",
        }
    }
}

#[derive(Clone, Debug)]
struct ToolJobState {
    task_id: String,
    tool: String,
    title: String,
    status: String,
    label: String,
    message: String,
    paths: Vec<String>,
}

impl ToolJobState {
    fn terminal(&self) -> bool {
        matches!(self.status.as_str(), "done" | "failed" | "canceled")
    }
}

struct WorkspaceSnapshot {
    task: Task,
    version_id: Option<VersionId>,
    markdown: String,
    source_map: Option<SourceMap>,
    blocks: Vec<PreviewBlock>,
    translated_preview: Option<HtmlPreview>,
    translated_preview_dir: Option<PathBuf>,
    live_preview_dir: Option<PathBuf>,
    live_preview_stamp: Option<SystemTime>,
    outline: Vec<OutlineRow>,
    issues: Vec<PublishIssue>,
    draft_changed: bool,
    has_version_draft: bool,
}

struct TaskWorkspaceState {
    project_id: ProjectId,
    task_id: TaskId,
    tab: ReviewTab,
    page: usize,
    zoom: i32,
    compare: bool,
    focus_line: Option<usize>,
    retry_use_ocr_cache: bool,
    retry_ocr_tier: OcrTier,
    snapshot: WorkspaceSnapshot,
    preview_reader: Option<PreviewReader>,
    preview_page: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExportFormat {
    Epub,
    Pdf,
    Docx,
}

impl ExportFormat {
    const ALL: [Self; 3] = [Self::Epub, Self::Pdf, Self::Docx];

    fn label(self) -> &'static str {
        match self {
            Self::Epub => "EPUB 3",
            Self::Pdf => "PDF",
            Self::Docx => "DOCX",
        }
    }

    fn detail(self) -> &'static str {
        match self {
            Self::Epub => "推荐 · 大多数阅读器",
            Self::Pdf => "固定版式 · 经 DocVortex 转换",
            Self::Docx => "Word 文档 · 经 DocVortex 转换",
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Epub => "epub",
            Self::Pdf => "pdf",
            Self::Docx => "docx",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Epub => "epub",
            Self::Pdf => "pdf",
            Self::Docx => "docx",
        }
    }

    fn action_label(self) -> &'static str {
        match self {
            Self::Epub => "导出并打开文件夹",
            Self::Pdf => "导出 PDF 并打开文件夹",
            Self::Docx => "导出 DOCX 并打开文件夹",
        }
    }
}

struct ExportState {
    project_id: ProjectId,
    version_id: Option<VersionId>,
    format: ExportFormat,
    busy: bool,
    task_id: Option<String>,
    status: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Default)]
struct TaskReview {
    publish_count: usize,
    draft_changed: bool,
    needs_check: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

#[derive(Clone)]
struct DraftFingerprint {
    stamp: FileStamp,
    hash: String,
    chars: usize,
}

#[derive(Clone)]
struct TaskReviewBase {
    version_id: VersionId,
    version_draft_hash: String,
    version_stamp: Option<FileStamp>,
    source_map_stamp: Option<FileStamp>,
    publish_count: usize,
}

struct WorkspaceSnapshotCache {
    project_id: ProjectId,
    task_id: TaskId,
    task_status: ebookcraft_core::TaskStatus,
    task_preview_dir: Option<PathBuf>,
    version_id: Option<VersionId>,
    version_draft_hash: Option<String>,
    version_stamp: Option<FileStamp>,
    source_map_stamp: Option<FileStamp>,
    translation_mode: Option<TranslationMode>,
    has_version_draft: bool,
    markdown: String,
    source_map: Option<SourceMap>,
    blocks: Vec<PreviewBlock>,
    outline: Vec<OutlineRow>,
    issues: Vec<PublishIssue>,
    succeeded_preview: Option<HtmlPreview>,
    translated_preview_dir: Option<PathBuf>,
    live_preview_dir: Option<PathBuf>,
    live_preview_stamp: Option<SystemTime>,
    live_preview: Option<HtmlPreview>,
}

struct ServiceCheck {
    ok: bool,
    message: String,
    at: i64,
}

#[derive(Clone, Default)]
struct ProjectCardMeta {
    chapters: usize,
    chars: usize,
    active_task: Option<Task>,
    latest_task: Option<Task>,
    has_draft: bool,
    draft_changed: bool,
    publish_count: usize,
}

struct Home {
    workspace: PathBuf,
    store: Option<Store>,
    _workspace_lock: Option<WorkspaceLock>,
    projects: Vec<Project>,
    project_meta: std::collections::HashMap<ProjectId, ProjectCardMeta>,
    issues: Vec<String>,
    selected: Option<ProjectId>,
    detail: Option<ProjectDetail>,
    error: Option<String>,
    refreshed_at: i64,
    name_input: Entity<InputState>,
    path_input: Entity<InputState>,
    pages_input: Entity<InputState>,
    password_input: Entity<InputState>,
    author_input: Entity<InputState>,
    language: BookLanguage,
    translation_mode: TranslationMode,
    translation_target: TranslationTarget,
    translation_classical: bool,
    translation_line_align: bool,
    translation_script: ScriptTarget,
    translation_glossary_input: Entity<InputState>,
    book_cover_mode: CoverMode,
    book_cover_palette: CoverPalette,
    book_cover_fit: CoverFit,
    book_cover_image_path: String,
    book_subtitle_input: Entity<InputState>,
    book_identifier_input: Entity<InputState>,
    book_toc_title_input: Entity<InputState>,
    book_indent: f32,
    book_spacing: f32,
    book_heading_align: HeadingAlign,
    book_toc_depth: u8,
    book_drop_printed_toc: bool,
    range_mode: RangeMode,
    ocr_tier: OcrTier,
    use_ocr_cache: bool,
    show_advanced: bool,
    task_filter: TaskFilter,
    show_new_project: bool,
    project_open: bool,
    show_settings: bool,
    form_error: Option<String>,
    starting_extract: bool,
    notice: Option<String>,
    confirm_delete_project: Option<ProjectId>,
    draft: Option<DraftState>,
    diff: Option<DiffState>,
    sidecar: SidecarHandle,
    build: Option<BuildState>,
    _build_poll: Option<gpui_kit::Task<()>>,
    build_outcome: Option<BuildOutcome>,
    produce: Option<ProduceState>,
    _produce_poll: Option<gpui_kit::Task<()>>,
    source_page: Option<SourcePageState>,
    _source_page_poll: Option<gpui_kit::Task<()>>,
    source_page_error: Option<String>,
    task_workspace: Option<TaskWorkspaceState>,
    task_review: std::collections::HashMap<TaskId, TaskReview>,
    draft_cache: std::collections::HashMap<ProjectId, DraftFingerprint>,
    task_review_cache: std::collections::HashMap<TaskId, TaskReviewBase>,
    workspace_cache: Option<WorkspaceSnapshotCache>,
    draft_analysis_seq: u64,
    draft_last_edit_at: i64,
    draft_open_seq: u64,
    task_open_seq: u64,
    tool_submit_seq: u64,
    export: Option<ExportState>,
    export_name_input: Entity<InputState>,
    export_dir_input: Entity<InputState>,
    ai_provider: String,
    ai_models: std::collections::HashMap<String, String>,
    ai_bases: std::collections::HashMap<String, String>,
    ai_keys: std::collections::HashMap<String, String>,
    ai_thinking_map: std::collections::HashMap<String, bool>,
    ai_thinking_enabled: bool,
    ai_uvreader_note: Option<String>,
    ai_base_input: Entity<InputState>,
    ai_model_input: Entity<InputState>,
    ai_key_input: Entity<InputState>,
    show_ai_settings: bool,
    ai_test_message: Option<String>,
    ai_test_running: bool,
    source_page_count: Option<usize>,
    service_check: Option<ServiceCheck>,
    sidecar_check_running: bool,
    show_maintenance: bool,
    show_all_projects: bool,
    show_tasks: bool,
    show_gallery: bool,
    show_tools: bool,
    tool_panel: ToolPanel,
    tool_files: Vec<PathBuf>,
    tool_convert_mode: ToolConvertMode,
    tool_convert_format: ConvertFormat,
    tool_extract_mode: ExtractToolMode,
    tool_question_action: QuestionToolAction,
    tool_image_target: ImageBookTarget,
    tool_ebook_target: EbookConvertTarget,
    tool_refresh: bool,
    tool_jobs: Vec<ToolJobState>,
    _tool_poll: Option<gpui_kit::Task<()>>,
    tool_poll_errors: u32,
    tool_calibre_input: Entity<InputState>,
    tool_docvortex_input: Entity<InputState>,
    tool_python_input: Entity<InputState>,
    tool_ocr_exe_input: Entity<InputState>,
    tool_ocr_dir_input: Entity<InputState>,
    tool_engine_url: String,
    tool_engine_token: String,
    _export_poll: Option<gpui_kit::Task<()>>,
}

impl Home {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let workspace = std::env::var_os("EBOOKCRAFT_WORKSPACE")
            .map(PathBuf::from)
            .or_else(Store::default_root)
            .unwrap_or_else(|| PathBuf::from("workspace"));

        let name_input = cx.new(|cx| InputState::new(window, cx).placeholder("留空则使用文件名"));
        let path_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("PDF / EPUB / DOCX / Office / 图片 / Markdown / TXT 文件路径")
        });
        let pages_input = cx.new(|cx| InputState::new(window, cx).placeholder("留空 = 全部页"));
        let password_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("PDF 密码（可选）")
                .masked(true)
        });
        let author_input = cx.new(|cx| InputState::new(window, cx).placeholder("留空则不署名"));
        let translation_glossary_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("术语表（可选，多条用分号：道=Dao；德=Virtue）")
        });
        let book_subtitle_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("可选，显示在封面上"));
        let book_identifier_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("留空自动生成（ISBN / URN）"));
        let book_toc_title_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("留空使用语言默认（目录 / Contents）")
        });
        let tool_calibre_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("ebook-convert 完整路径（留空自动探测）")
        });
        let tool_docvortex_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("docvortex 可执行文件路径（留空自动探测）")
        });
        let tool_python_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("Python 路径（留空优先用书坊引擎 Python）")
        });
        let tool_ocr_exe_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("OCR sidecar 可执行文件（可选）"));
        let tool_ocr_dir_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("pdf_tool 目录（可选，含 reader/server.py）")
        });
        let export_name_input = cx.new(|cx| InputState::new(window, cx).placeholder("文件名.epub"));
        let export_dir_input = cx.new(|cx| InputState::new(window, cx).placeholder("保存目录"));
        let mut ai_provider = String::new();
        let mut ai_models = std::collections::HashMap::new();
        let mut ai_bases = std::collections::HashMap::new();
        let mut ai_keys = std::collections::HashMap::new();
        let mut ai_thinking_map = std::collections::HashMap::new();
        let mut ai_base_default = String::new();
        let mut ai_model_default = String::new();
        let mut ai_key_default = String::new();
        let mut ai_thinking_enabled = false;
        let mut ai_uvreader_note: Option<String>;
        match crate::uvreader_ai::load_uvreader_ai_profile() {
            Ok(profile) => {
                let provider_label = profile.provider_label();
                let model_summary = profile.model.clone();
                ai_provider = profile.provider;
                ai_models = profile.models;
                ai_bases = profile.bases;
                ai_keys = profile.keys;
                ai_thinking_map = profile.thinking_map;
                ai_base_default = profile.base;
                ai_model_default = profile.model;
                ai_key_default = profile.key;
                ai_thinking_enabled = profile.thinking;
                ai_uvreader_note = Some(format!(
                    "已从 UV Reader 读取 AI 配置：{provider_label} · {model_summary}"
                ));
            }
            Err(error) => {
                ai_uvreader_note =
                    Some(format!("未读取 UV Reader 配置（{error}）；可手动选择服务"));
            }
        }
        let env_provider = std::env::var("EBOOKCRAFT_AI_ID")
            .unwrap_or_default()
            .trim()
            .to_string();
        let env_base = std::env::var("EBOOKCRAFT_AI_BASE")
            .unwrap_or_default()
            .trim()
            .to_string();
        let env_model = std::env::var("EBOOKCRAFT_AI_MODEL")
            .unwrap_or_default()
            .trim()
            .to_string();
        let env_key = std::env::var("EBOOKCRAFT_AI_KEY")
            .unwrap_or_default()
            .trim()
            .to_string();
        let has_env_provider = !env_provider.is_empty();
        let has_env_base = !env_base.is_empty();
        let has_env_model = !env_model.is_empty();
        let has_env_key = !env_key.is_empty();
        if !has_env_provider
            && (has_env_base || has_env_model || has_env_key)
            && ai_provider.is_empty()
        {
            ai_provider = "custom".to_string();
        }
        if has_env_provider {
            ai_provider = env_provider;
            if let Some(preset) = crate::ai_providers::ai_provider(&ai_provider) {
                ai_base_default = ai_bases
                    .get(&ai_provider)
                    .cloned()
                    .unwrap_or_else(|| preset.base.to_string());
                ai_model_default = ai_models
                    .get(&ai_provider)
                    .cloned()
                    .filter(|model| !model.is_empty())
                    .unwrap_or_else(|| preset.model.to_string());
                ai_key_default = ai_keys.get(&ai_provider).cloned().unwrap_or_default();
                ai_thinking_enabled = preset.supports_thinking
                    && ai_thinking_map.get(&ai_provider).copied().unwrap_or(true);
            } else {
                ai_base_default.clear();
                ai_model_default.clear();
                ai_key_default.clear();
                ai_thinking_enabled = false;
            }
        }
        if has_env_base {
            ai_base_default = crate::ai_providers::normalize_ai_base(&env_base);
        }
        if has_env_model {
            ai_model_default = env_model;
        }
        if has_env_key {
            ai_key_default = env_key;
        }
        if !ai_provider.is_empty() {
            if !ai_base_default.is_empty() {
                ai_bases.insert(ai_provider.clone(), ai_base_default.clone());
            }
            if !ai_model_default.is_empty() {
                ai_models.insert(ai_provider.clone(), ai_model_default.clone());
            }
            if !ai_key_default.is_empty() {
                ai_keys.insert(ai_provider.clone(), ai_key_default.clone());
            }
            ai_thinking_map.insert(ai_provider.clone(), ai_thinking_enabled);
        }
        if has_env_provider || has_env_base || has_env_model || has_env_key {
            ai_uvreader_note = Some(format!(
                "当前使用环境变量 AI 配置：{}",
                crate::ai_providers::ai_provider(&ai_provider)
                    .map(|preset| preset.label)
                    .unwrap_or(ai_provider.as_str())
            ));
        }
        let ai_base_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("留空使用服务默认地址，或填写自定义 Base URL")
                .default_value(ai_base_default)
        });
        let ai_model_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("选择预设模型或填写模型 ID")
                .default_value(ai_model_default)
        });
        let ai_key_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("API 密钥（仅保存在本次运行内存）")
                .masked(true)
                .default_value(ai_key_default)
        });

        let opened = Store::open(&workspace).and_then(|store| {
            let lock = store.acquire_lock()?;
            Ok((store, lock))
        });
        let (store, workspace_lock, startup_error) = match opened {
            Ok((store, lock)) => (Some(store), Some(lock), None),
            Err(StoreError::WorkspaceLocked(path)) => (
                None,
                None,
                Some(format!(
                    "工作区已被另一个 EbookCraft 实例占用：{}",
                    path.display()
                )),
            ),
            Err(error) => (None, None, Some(error.to_string())),
        };
        let sidecar = if store.is_some() {
            SidecarHandle::start()
        } else {
            SidecarHandle::disabled("工作区不可用，未启动 sidecar")
        };

        let mut home = Self {
            workspace,
            store,
            _workspace_lock: workspace_lock,
            projects: Vec::new(),
            project_meta: std::collections::HashMap::new(),
            issues: Vec::new(),
            selected: None,
            detail: None,
            error: startup_error,
            refreshed_at: 0,
            name_input,
            path_input,
            pages_input,
            password_input,
            author_input,
            language: BookLanguage::Simplified,
            translation_mode: TranslationMode::None,
            translation_target: TranslationTarget::Auto,
            translation_classical: false,
            translation_line_align: false,
            translation_script: ScriptTarget::Traditional,
            translation_glossary_input,
            book_cover_mode: CoverMode::Template,
            book_cover_palette: CoverPalette::Warm,
            book_cover_fit: CoverFit::Contain,
            book_cover_image_path: String::new(),
            book_subtitle_input,
            book_identifier_input,
            book_toc_title_input,
            book_indent: 2.0,
            book_spacing: 0.0,
            book_heading_align: HeadingAlign::Left,
            book_toc_depth: 3,
            book_drop_printed_toc: true,
            range_mode: RangeMode::All,
            ocr_tier: OcrTier::Auto,
            use_ocr_cache: true,
            show_advanced: false,
            task_filter: TaskFilter::All,
            show_new_project: false,
            project_open: false,
            show_settings: false,
            form_error: None,
            starting_extract: false,
            notice: None,
            confirm_delete_project: None,
            draft: None,
            diff: None,
            sidecar,
            build: None,
            _build_poll: None,
            build_outcome: None,
            produce: None,
            _produce_poll: None,
            source_page: None,
            _source_page_poll: None,
            source_page_error: None,
            task_workspace: None,
            task_review: std::collections::HashMap::new(),
            draft_cache: std::collections::HashMap::new(),
            task_review_cache: std::collections::HashMap::new(),
            workspace_cache: None,
            draft_analysis_seq: 0,
            draft_last_edit_at: 0,
            draft_open_seq: 0,
            task_open_seq: 0,
            tool_submit_seq: 0,
            export: None,
            export_name_input,
            export_dir_input,
            ai_provider,
            ai_models,
            ai_bases,
            ai_keys,
            ai_thinking_map,
            ai_thinking_enabled,
            ai_uvreader_note,
            ai_base_input,
            ai_model_input,
            ai_key_input,
            show_ai_settings: false,
            ai_test_message: None,
            ai_test_running: false,
            source_page_count: None,
            service_check: None,
            sidecar_check_running: false,
            show_maintenance: false,
            show_all_projects: false,
            show_tasks: false,
            show_gallery: std::env::var("EBOOKCRAFT_UI_GALLERY").ok().as_deref() == Some("1"),
            show_tools: false,
            tool_panel: ToolPanel::Ocr,
            tool_files: Vec::new(),
            tool_convert_mode: ToolConvertMode::Auto,
            tool_convert_format: ConvertFormat::Markdown,
            tool_extract_mode: ExtractToolMode::Auto,
            tool_question_action: QuestionToolAction::Bank,
            tool_image_target: ImageBookTarget::Cbz,
            tool_ebook_target: EbookConvertTarget::Azw3,
            tool_refresh: false,
            tool_jobs: Vec::new(),
            _tool_poll: None,
            tool_poll_errors: 0,
            tool_calibre_input,
            tool_docvortex_input,
            tool_python_input,
            tool_ocr_exe_input,
            tool_ocr_dir_input,
            tool_engine_url: String::new(),
            tool_engine_token: String::new(),
            _export_poll: None,
        };

        let toolchain = home
            .store
            .as_ref()
            .and_then(|store| store.load_toolchain_settings().ok())
            .unwrap_or_default();
        home.tool_calibre_input.update(cx, |state, cx| {
            state.set_value(toolchain.calibre_path.clone(), window, cx)
        });
        home.tool_docvortex_input.update(cx, |state, cx| {
            state.set_value(toolchain.docvortex_path.clone(), window, cx)
        });
        home.tool_python_input.update(cx, |state, cx| {
            state.set_value(toolchain.python_path.clone(), window, cx)
        });
        home.tool_ocr_exe_input.update(cx, |state, cx| {
            state.set_value(toolchain.ocr_sidecar_exe.clone(), window, cx)
        });
        home.tool_ocr_dir_input.update(cx, |state, cx| {
            state.set_value(toolchain.ocr_sidecar_dir.clone(), window, cx)
        });

        if let Some(store) = &home.store {
            if let Ok(scan) = store.list_projects() {
                for project in scan.projects {
                    let _ = store.recover_tasks(project.id(), now_millis());
                }
            }
            home.load_projects();
            home.load_detail();
        }
        if let Ok(requested) = std::env::var("EBOOKCRAFT_AUTO_RETRY_TASK") {
            let requested = requested.trim();
            if !requested.is_empty() {
                let target = home.store.as_ref().and_then(|store| {
                    home.projects.iter().find_map(|project| {
                        let scan = store.list_tasks(project.id()).ok()?;
                        scan.tasks
                            .into_iter()
                            .find(|task| task.id().as_str() == requested)
                            .map(|task| (project.id().clone(), task.id().clone()))
                    })
                });
                if let Some((project_id, task_id)) = target {
                    let _ = home.retry_task(project_id, task_id, window, cx);
                }
            }
        }
        home
    }

    fn load_projects(&mut self) {
        self.refreshed_at = now_millis();
        let Some(store) = self.store.clone() else {
            return;
        };
        match store.list_projects() {
            Ok(scan) => {
                let projects = scan.projects;
                self.issues = scan
                    .issues
                    .into_iter()
                    .map(|issue| format!("{}: {}", issue.path.display(), issue.message))
                    .collect();
                self.error = None;
                let mut project_meta = std::collections::HashMap::new();
                let mut task_review = std::collections::HashMap::new();
                for project in &projects {
                    let mut item = ProjectCardMeta::default();
                    let current_version = project
                        .current_version
                        .as_ref()
                        .and_then(|version_id| store.load_version(project.id(), version_id).ok());
                    if let Some(version) = &current_version {
                        item.chars = version.stats.chars;
                    }
                    let has_draft_path = store.project_draft_path(project.id()).exists();
                    item.has_draft = has_draft_path;
                    let draft = if has_draft_path {
                        project_draft_fingerprint(&store, project.id(), &mut self.draft_cache)
                    } else {
                        self.draft_cache.remove(project.id());
                        None
                    };
                    if let Some(draft) = &draft {
                        item.draft_changed = match current_version.as_ref() {
                            Some(version) => version.draft_hash != draft.hash,
                            None => true,
                        };
                    }
                    let mut tasks = store
                        .list_tasks(project.id())
                        .map(|scan| scan.tasks)
                        .unwrap_or_default();
                    tasks.sort_by_key(|task| std::cmp::Reverse(task.created_at));
                    item.active_task = tasks.iter().find(|task| task.is_active()).cloned();
                    item.latest_task = tasks.first().cloned();
                    if let Some(task) = item.latest_task.as_ref() {
                        item.chapters = task.summary.chapters;
                    }
                    if let Some(task) = tasks
                        .iter()
                        .find(|task| task.status == ebookcraft_core::TaskStatus::Succeeded)
                    {
                        let review = task_review_for_cached(
                            &store,
                            project.id(),
                            task,
                            &mut self.task_review_cache,
                            draft.as_ref().map(|draft| draft.hash.as_str()),
                        );
                        item.publish_count = review.publish_count;
                        if item.latest_task.as_ref().map(Task::id) == Some(task.id()) {
                            item.draft_changed = review.draft_changed;
                        }
                        task_review.insert(task.id().clone(), review);
                    }
                    project_meta.insert(project.id().clone(), item);
                }
                self.projects = projects;
                self.project_meta = project_meta;
                self.task_review = task_review;
                if self.selected.as_ref().is_none_or(|selected| {
                    !self.projects.iter().any(|project| project.id() == selected)
                }) {
                    self.selected = self.projects.first().map(|project| project.id().clone());
                }
            }
            Err(error) => {
                self.projects.clear();
                self.project_meta.clear();
                self.error = Some(error.to_string());
            }
        }
        self.sync_task_workspace();
    }

    fn sync_task_workspace(&mut self) {
        let Some((project_id, task_id, was_succeeded, old_version_id)) =
            self.task_workspace.as_ref().map(|ws| {
                (
                    ws.project_id.clone(),
                    ws.task_id.clone(),
                    ws.snapshot.task.status == ebookcraft_core::TaskStatus::Succeeded,
                    ws.snapshot.version_id.clone(),
                )
            })
        else {
            return;
        };
        let Some(store) = self.store.clone() else {
            return;
        };
        let Some(snapshot) = self.load_task_workspace_snapshot(&store, &project_id, &task_id)
        else {
            return;
        };
        let now_succeeded = snapshot.task.status == ebookcraft_core::TaskStatus::Succeeded;
        let version_changed = old_version_id != snapshot.version_id;
        let live_page = snapshot
            .translated_preview
            .as_ref()
            .and_then(|preview| preview.live_page)
            .filter(|page| *page > 0);
        let first_page = snapshot
            .source_map
            .as_ref()
            .and_then(|map| map.groups.first().map(|group| group.page))
            .or(live_page)
            .unwrap_or(1);
        let mut reset_preview = version_changed;
        if let Some(ws) = &mut self.task_workspace {
            let was_active = ws.snapshot.task.status.is_active();
            ws.snapshot = snapshot;
            if !was_succeeded && now_succeeded {
                ws.tab = ReviewTab::Issues;
                ws.page = first_page;
                reset_preview = true;
            } else if was_active && let Some(page) = live_page {
                ws.page = page;
            } else if version_changed && ws.page == 0 {
                ws.page = first_page;
            }
            if reset_preview {
                ws.preview_reader = None;
                ws.preview_page = 0;
            }
        }
        self.refresh_workspace_preview_reader();
        if reset_preview {
            let page = self.task_workspace.as_ref().map(|ws| ws.page).unwrap_or(1);
            self.sync_workspace_preview_to_page(page);
        }
        if version_changed {
            let target = self.task_workspace.as_ref().map(|ws| {
                let page = ws.page.max(1);
                let bbox =
                    self.version_page_bbox(&project_id, ws.snapshot.version_id.as_ref(), page);
                (page, bbox)
            });
            if let (Some((page, bbox)), Some(state)) = (target, self.source_page.as_mut()) {
                state.request_page(page - 1, bbox);
            }
        }
    }

    fn refresh_workspace_preview_reader(&mut self) {
        let Some(ws) = &mut self.task_workspace else {
            return;
        };
        let want = ws.snapshot.translated_preview_dir.clone();
        let same = match (&ws.preview_reader, &want) {
            (Some(reader), Some(dir)) => reader.dir() == dir.as_path(),
            (None, None) => true,
            _ => false,
        };
        if same {
            return;
        }
        ws.preview_reader = want.as_ref().and_then(|dir| PreviewReader::open_dir(dir));
        ws.preview_page = 0;
    }

    fn sync_workspace_preview_to_page(&mut self, page: usize) {
        let Some(ws) = self.task_workspace.as_ref() else {
            return;
        };
        let snapshot = &ws.snapshot;
        let map = snapshot.source_map.as_ref();
        let group = map.and_then(|map| {
            map.groups
                .iter()
                .find(|group| group.page == page || (group.printed > 0 && group.printed == page))
        });
        let first_block = group.and_then(|group| group.blocks.first());
        let candidate = first_block
            .map(|block| {
                preview::clean_inline(block.text.trim())
                    .trim_start_matches('#')
                    .trim()
                    .to_string()
            })
            .filter(|value| !value.is_empty());
        let offset = first_block.map(|block| block.md_start);
        let title = offset
            .and_then(|offset| snapshot.outline.iter().rfind(|row| row.offset <= offset))
            .map(|row| row.title.clone())
            .or_else(|| {
                snapshot
                    .outline
                    .iter()
                    .find(|row| row.level <= 2)
                    .map(|row| row.title.clone())
            });
        let map_pages = map
            .map(|map| {
                map.pages
                    .max(map.groups.iter().map(|group| group.page).max().unwrap_or(0))
            })
            .unwrap_or(0);
        let live_pages = snapshot
            .translated_preview
            .as_ref()
            .and_then(|preview| preview.live_pages)
            .unwrap_or(0);
        let total_pages = map_pages.max(live_pages);
        let ratio = if total_pages > 0 {
            page.saturating_sub(1) as f32 / total_pages as f32
        } else {
            0.0
        };
        if let Some(ws) = self.task_workspace.as_mut() {
            if let Some(reader) = ws.preview_reader.as_mut() {
                reader.goto_candidate(
                    title.as_deref().unwrap_or(""),
                    candidate.as_deref().unwrap_or(""),
                    ratio,
                );
            } else {
                let page_index = {
                    let blocks = workspace_fallback_preview_blocks(&ws.snapshot);
                    let ranges = preview_block_ranges(blocks);
                    page_index_for_candidate(&ranges, blocks, candidate.as_deref(), ratio)
                };
                if let Some(index) = page_index {
                    ws.preview_page = index;
                }
            }
        }
    }

    fn sync_workspace_preview_to_offset(&mut self, offset: usize) {
        let Some(ws) = self.task_workspace.as_ref() else {
            return;
        };
        let snapshot = &ws.snapshot;
        let clamped = offset.min(snapshot.markdown.len());
        let block = snapshot
            .source_map
            .as_ref()
            .and_then(|map| map.block_at(clamped))
            .and_then(|(group_index, block_index)| {
                snapshot
                    .source_map
                    .as_ref()?
                    .groups
                    .get(group_index)?
                    .blocks
                    .get(block_index)
            });
        let candidate = block
            .map(|block| {
                preview::clean_inline(block.text.trim())
                    .trim_start_matches('#')
                    .trim()
                    .to_string()
            })
            .filter(|value| !value.is_empty())
            .or_else(|| {
                snapshot
                    .outline
                    .iter()
                    .find(|row| row.offset == offset)
                    .map(|row| row.title.clone())
            });
        let title = snapshot
            .outline
            .iter()
            .rfind(|row| row.offset <= clamped)
            .or_else(|| snapshot.outline.iter().find(|row| row.offset == offset))
            .map(|row| row.title.clone());
        let ratio = if snapshot.markdown.is_empty() {
            0.0
        } else {
            clamped as f32 / snapshot.markdown.len() as f32
        };
        if let Some(ws) = self.task_workspace.as_mut() {
            if let Some(reader) = ws.preview_reader.as_mut() {
                reader.goto_candidate(
                    title.as_deref().unwrap_or(""),
                    candidate.as_deref().unwrap_or(""),
                    ratio,
                );
            } else {
                let page_index = {
                    let blocks = workspace_fallback_preview_blocks(&ws.snapshot);
                    let ranges = preview_block_ranges(blocks);
                    page_index_for_candidate(&ranges, blocks, candidate.as_deref(), ratio)
                };
                if let Some(index) = page_index {
                    ws.preview_page = index;
                }
            }
        }
    }

    fn task_workspace_preview_prev(&mut self, cx: &mut Context<Self>) {
        if let Some(ws) = &mut self.task_workspace {
            if let Some(reader) = &mut ws.preview_reader {
                reader.prev_page();
            } else if ws.preview_page > 0 {
                ws.preview_page -= 1;
            }
        }
        cx.notify();
    }

    fn task_workspace_preview_next(&mut self, cx: &mut Context<Self>) {
        if let Some(ws) = &mut self.task_workspace {
            if let Some(reader) = &mut ws.preview_reader {
                reader.next_page();
            } else {
                let total = workspace_preview_page_count(&ws.snapshot);
                if ws.preview_page + 1 < total {
                    ws.preview_page += 1;
                }
            }
        }
        cx.notify();
    }

    fn load_task_workspace_snapshot(
        &mut self,
        store: &Store,
        project_id: &ProjectId,
        task_id: &TaskId,
    ) -> Option<WorkspaceSnapshot> {
        let task = store.load_task(project_id, task_id).ok()?;
        let version_id = task
            .artifacts
            .version
            .clone()
            .or_else(|| task.input.version.clone());
        let version = version_id
            .as_ref()
            .and_then(|version_id| store.load_version(project_id, version_id).ok());
        let version_draft_hash = version.as_ref().map(|version| version.draft_hash.clone());
        let version_stamp = version_id
            .as_ref()
            .and_then(|version_id| file_stamp(&store.version_draft_path(project_id, version_id)));
        let source_map_stamp = version_id.as_ref().and_then(|version_id| {
            file_stamp(&store.version_source_map_path(project_id, version_id))
        });
        let translation_mode = store
            .load_project(project_id)
            .ok()
            .map(|project| project.translation.mode);
        let base_matches = self.workspace_cache.as_ref().is_some_and(|cache| {
            cache.project_id == *project_id
                && cache.task_id == *task_id
                && cache.version_id == version_id
                && cache.version_draft_hash == version_draft_hash
                && cache.version_stamp == version_stamp
                && cache.source_map_stamp == source_map_stamp
                && cache.translation_mode == translation_mode
        });
        let preview_matches = self.workspace_cache.as_ref().is_some_and(|cache| {
            cache.task_status == task.status && cache.task_preview_dir == task.artifacts.preview_dir
        });
        if !base_matches {
            let data = load_workspace_version_data(
                store,
                project_id,
                version_id.as_ref(),
                version.as_ref(),
            );
            let (translated_preview_dir, succeeded_preview) = succeeded_preview_bundle(
                store,
                project_id,
                &task,
                version_id.as_ref(),
                translation_mode,
            );
            self.workspace_cache = Some(WorkspaceSnapshotCache {
                project_id: project_id.clone(),
                task_id: task_id.clone(),
                task_status: task.status,
                task_preview_dir: task.artifacts.preview_dir.clone(),
                version_id: version_id.clone(),
                version_draft_hash,
                version_stamp,
                source_map_stamp,
                translation_mode,
                has_version_draft: data.has_version_draft,
                markdown: data.markdown,
                source_map: data.source_map,
                blocks: data.blocks,
                outline: data.outline,
                issues: data.issues,
                succeeded_preview,
                translated_preview_dir,
                live_preview_dir: None,
                live_preview_stamp: None,
                live_preview: None,
            });
        } else if !preview_matches {
            let (translated_preview_dir, succeeded_preview) = succeeded_preview_bundle(
                store,
                project_id,
                &task,
                version_id.as_ref(),
                translation_mode,
            );
            if let Some(cache) = self.workspace_cache.as_mut() {
                cache.task_status = task.status;
                cache.task_preview_dir = task.artifacts.preview_dir.clone();
                cache.succeeded_preview = succeeded_preview;
                cache.translated_preview_dir = translated_preview_dir;
                if !task.status.is_active() {
                    cache.live_preview_dir = None;
                    cache.live_preview_stamp = None;
                    cache.live_preview = None;
                }
            }
        }
        if task.status.is_active() {
            let dir = live_preview_dir_for_task(store, project_id, &task);
            let stamp = dir
                .as_ref()
                .and_then(|dir| live_preview_manifest_stamp(dir));
            let needs_preview = !base_matches
                || !preview_matches
                || self.workspace_cache.as_ref().is_none_or(|cache| {
                    cache.live_preview_dir != dir || cache.live_preview_stamp != stamp
                });
            if needs_preview {
                let preview = dir
                    .as_ref()
                    .and_then(|dir| load_html_preview_dir(dir, 40))
                    .filter(|preview| preview_allowed_for_mode(preview, translation_mode));
                if let Some(cache) = self.workspace_cache.as_mut() {
                    cache.live_preview_dir = dir;
                    cache.live_preview_stamp = stamp;
                    cache.live_preview = preview;
                }
            }
        }
        let has_version_draft = self
            .workspace_cache
            .as_ref()
            .is_some_and(|cache| cache.has_version_draft);
        let draft_changed = if has_version_draft {
            match (
                version.as_ref(),
                project_draft_fingerprint(store, project_id, &mut self.draft_cache),
            ) {
                (Some(version), Some(draft)) => version.draft_hash != draft.hash,
                _ => false,
            }
        } else {
            false
        };
        let cache = self.workspace_cache.as_ref()?;
        let active = task.status.is_active();
        let translated_preview = if active {
            cache.live_preview.clone()
        } else {
            cache.succeeded_preview.clone()
        };
        Some(WorkspaceSnapshot {
            task,
            version_id,
            markdown: cache.markdown.clone(),
            source_map: cache.source_map.clone(),
            blocks: cache.blocks.clone(),
            translated_preview,
            translated_preview_dir: cache.translated_preview_dir.clone(),
            live_preview_dir: if active {
                cache.live_preview_dir.clone()
            } else {
                None
            },
            live_preview_stamp: if active {
                cache.live_preview_stamp
            } else {
                None
            },
            outline: cache.outline.clone(),
            issues: cache.issues.clone(),
            draft_changed,
            has_version_draft,
        })
    }

    fn load_detail(&mut self) {
        let Some(store) = self.store.clone() else {
            self.detail = None;
            return;
        };
        let Some(project_id) = self.selected.clone() else {
            self.detail = None;
            return;
        };
        let mut detail = ProjectDetail::default();

        match store.list_versions(&project_id) {
            Ok(scan) => {
                detail.versions = scan.versions;
                detail.issues.extend(
                    scan.issues
                        .into_iter()
                        .map(|issue| format!("版本 {}: {}", issue.path.display(), issue.message)),
                );
            }
            Err(error) => detail.issues.push(format!("版本读取失败: {error}")),
        }

        match store.list_tasks(&project_id) {
            Ok(scan) => {
                detail.tasks = scan.tasks;
                detail.issues.extend(
                    scan.issues
                        .into_iter()
                        .map(|issue| format!("任务 {}: {}", issue.path.display(), issue.message)),
                );
            }
            Err(error) => detail.issues.push(format!("任务读取失败: {error}")),
        }

        if let Some(draft) = project_draft_fingerprint(&store, &project_id, &mut self.draft_cache) {
            detail.draft_chars = Some(draft.chars);
            let current_hash = self
                .projects
                .iter()
                .find(|project| project.id() == &project_id)
                .and_then(|project| project.current_version.as_ref())
                .and_then(|version_id| {
                    detail
                        .versions
                        .iter()
                        .find(|version| version.id() == version_id)
                })
                .map(|version| version.draft_hash.as_str());
            detail.draft_changed = current_hash != Some(draft.hash.as_str());
        }

        self.detail = Some(detail);
    }

    fn reload(&mut self, cx: &mut Context<Self>) {
        self.load_projects();
        self.load_detail();
        cx.notify();
    }

    fn select_project(&mut self, id: ProjectId, cx: &mut Context<Self>) {
        self.draft_open_seq = self.draft_open_seq.wrapping_add(1);
        self.task_open_seq = self.task_open_seq.wrapping_add(1);
        self.selected = Some(id);
        self.project_open = true;
        self.confirm_delete_project = None;
        self.show_tasks = false;
        self.show_settings = false;
        self.show_new_project = false;
        self.task_workspace = None;
        self.workspace_cache = None;
        self.export = None;
        self.notice = None;
        self.load_detail();
        cx.notify();
    }

    fn move_project_to_trash(&mut self, project_id: ProjectId, cx: &mut Context<Self>) {
        let busy_produce = self
            .produce
            .as_ref()
            .is_some_and(|produce| produce.project_id == project_id);
        let busy_build = self
            .build
            .as_ref()
            .is_some_and(|build| build.project_id == project_id);
        if busy_produce || busy_build {
            self.confirm_delete_project = None;
            self.notice =
                Some("该项目有运行中的任务，请先取消或等待完成后再移到回收站".to_string());
            cx.notify();
            return;
        }
        let Some(store) = self.store.clone() else {
            self.confirm_delete_project = None;
            self.notice = Some("工作区不可用，无法移到回收站".to_string());
            cx.notify();
            return;
        };
        match store.move_project_to_trash(&project_id) {
            Ok(path) => {
                self.confirm_delete_project = None;
                if self.selected.as_ref() == Some(&project_id) {
                    self.selected = None;
                    self.detail = None;
                    self.project_open = false;
                }
                self.load_projects();
                self.load_detail();
                self.notice = Some(format!(
                    "项目已移到回收站（可在「设置 → 维护」打开回收站找回）：{}",
                    path.display()
                ));
            }
            Err(error) => {
                self.confirm_delete_project = None;
                self.notice = Some(format!("移到回收站失败：{error}"));
            }
        }
        cx.notify();
    }

    /// Save and drop the current editing surface (draft, task workspace or
    /// export dialog) before the appbar switches to another top-level page.
    /// Returns false only when a dirty draft could not be saved.
    fn leave_workspace(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        self.draft_open_seq = self.draft_open_seq.wrapping_add(1);
        self.task_open_seq = self.task_open_seq.wrapping_add(1);
        if self.draft.as_ref().is_some_and(|draft| draft.dirty)
            && !self.save_draft(window, cx, false)
        {
            cx.notify();
            return false;
        }
        self.draft = None;
        self.diff = None;
        self.task_workspace = None;
        self.workspace_cache = None;
        self.cancel_open_export();
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        self.project_open = false;
        self.show_new_project = false;
        true
    }

    fn navigate_home(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.leave_workspace(window, cx) {
            return;
        }
        self.show_tasks = false;
        self.show_tools = false;
        self.show_settings = false;
        self.show_all_projects = false;
        self.load_projects();
        cx.notify();
    }

    fn navigate_tasks(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.leave_workspace(window, cx) {
            return;
        }
        self.task_filter = TaskFilter::All;
        self.show_tasks = true;
        self.show_tools = false;
        self.show_settings = false;
        self.load_projects();
        self.load_detail();
        cx.notify();
    }

    fn navigate_tools(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.leave_workspace(window, cx) {
            return;
        }
        self.show_tools = true;
        self.show_tasks = false;
        self.show_settings = false;
        self.load_projects();
        cx.notify();
    }

    fn navigate_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.leave_workspace(window, cx) {
            return;
        }
        self.show_settings = true;
        self.show_tasks = false;
        self.show_tools = false;
        self.load_projects();
        cx.notify();
    }

    fn check_sidecar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.sidecar_check_running {
            return;
        }
        self.sidecar_check_running = true;
        cx.notify();
        let client = self.sidecar.client().clone();
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.health() })
                .await;
            let _ = this.update_in(cx, |this, _window, cx| {
                let check = match result {
                    Ok(_) => ServiceCheck {
                        ok: true,
                        message: "本机识别服务正常".to_string(),
                        at: now_millis(),
                    },
                    Err(error) => ServiceCheck {
                        ok: false,
                        message: format!("本机识别服务不可用：{error}"),
                        at: now_millis(),
                    },
                };
                this.service_check = Some(check);
                this.sidecar_check_running = false;
                cx.notify();
            });
        })
        .detach();
    }

    fn export_ai_issues<'a>(
        &'a self,
        project_id: &ProjectId,
        markdown: &str,
    ) -> Option<&'a [PublishIssue]> {
        let draft = self.draft.as_ref()?;
        if &draft.project_id != project_id {
            return None;
        }
        let hash = content_hash(markdown);
        let review = draft.ai_review.as_ref()?;
        ai_review_ready(review, &hash).then_some(review.issues.as_slice())
    }

    fn ai_config_json(&self, cx: &App) -> Option<serde_json::Value> {
        let base = self.ai_base_input.read(cx).value().to_string();
        let model = self.ai_model_input.read(cx).value().to_string();
        let key = self.ai_key_input.read(cx).value().to_string();
        build_ai_config_json(
            &self.ai_provider,
            &base,
            &model,
            &key,
            self.ai_thinking_enabled,
        )
    }

    fn ai_provider_label(&self) -> String {
        crate::ai_providers::ai_provider(&self.ai_provider)
            .map(|preset| preset.label.to_string())
            .unwrap_or_else(|| self.ai_provider.clone())
    }

    fn save_current_ai_fields(&mut self, cx: &App) {
        let id = self.ai_provider.trim().to_string();
        if id.is_empty() {
            return;
        }
        let base = crate::ai_providers::normalize_ai_base(&self.ai_base_input.read(cx).value());
        let model = self.ai_model_input.read(cx).value().trim().to_string();
        let key = self.ai_key_input.read(cx).value().trim().to_string();
        if base.is_empty() {
            self.ai_bases.remove(&id);
        } else {
            self.ai_bases.insert(id.clone(), base);
        }
        if model.is_empty() {
            self.ai_models.remove(&id);
        } else {
            self.ai_models.insert(id.clone(), model);
        }
        if key.is_empty() {
            self.ai_keys.remove(&id);
        } else {
            self.ai_keys.insert(id.clone(), key);
        }
        self.ai_thinking_map.insert(id, self.ai_thinking_enabled);
    }

    fn select_ai_provider(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.save_current_ai_fields(cx);
        let id = id.trim().to_string();
        self.ai_provider = id.clone();
        self.ai_test_message = None;
        if id.is_empty() {
            for input in [
                &self.ai_base_input,
                &self.ai_model_input,
                &self.ai_key_input,
            ] {
                input.update(cx, |state, cx| state.set_value(String::new(), window, cx));
            }
            self.ai_thinking_enabled = false;
            cx.notify();
            return;
        }
        let Some(preset) = crate::ai_providers::ai_provider(&id) else {
            cx.notify();
            return;
        };
        let base = self
            .ai_bases
            .get(&id)
            .cloned()
            .unwrap_or_else(|| preset.base.to_string());
        let model = self
            .ai_models
            .get(&id)
            .cloned()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| preset.model.to_string());
        let key = self.ai_keys.get(&id).cloned().unwrap_or_default();
        let thinking =
            preset.supports_thinking && self.ai_thinking_map.get(&id).copied().unwrap_or(true);
        self.ai_thinking_enabled = thinking;
        self.ai_base_input
            .update(cx, |state, cx| state.set_value(base, window, cx));
        self.ai_model_input
            .update(cx, |state, cx| state.set_value(model, window, cx));
        self.ai_key_input
            .update(cx, |state, cx| state.set_value(key, window, cx));
        cx.notify();
    }

    fn set_ai_model(&mut self, model: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.ai_model_input.update(cx, |state, cx| {
            state.set_value(model.to_string(), window, cx)
        });
        self.ai_test_message = None;
        cx.notify();
    }

    fn reload_ai_from_uvreader(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match crate::uvreader_ai::load_uvreader_ai_profile() {
            Ok(profile) => {
                self.ai_provider = profile.provider.clone();
                self.ai_models = profile.models.clone();
                self.ai_bases = profile.bases.clone();
                self.ai_keys = profile.keys.clone();
                self.ai_thinking_map = profile.thinking_map.clone();
                self.ai_thinking_enabled = profile.thinking;
                self.ai_base_input.update(cx, |state, cx| {
                    state.set_value(profile.base.clone(), window, cx)
                });
                self.ai_model_input.update(cx, |state, cx| {
                    state.set_value(profile.model.clone(), window, cx)
                });
                self.ai_key_input.update(cx, |state, cx| {
                    state.set_value(profile.key.clone(), window, cx)
                });
                self.ai_uvreader_note = Some(format!(
                    "已从 UV Reader 读取 AI 配置：{} · {}",
                    profile.provider_label(),
                    profile.model
                ));
                self.ai_test_message = None;
            }
            Err(error) => {
                self.ai_uvreader_note =
                    Some(format!("读取 UV Reader 配置失败：{error}；可手动选择服务"));
            }
        }
        cx.notify();
    }

    fn translation_settings(&self, cx: &App) -> TranslationSettings {
        let target = if self.translation_classical {
            "zh".to_string()
        } else {
            self.translation_target.code().to_string()
        };
        let glossary = self
            .translation_glossary_input
            .read(cx)
            .value()
            .replace([';', '；'], "\n");
        TranslationSettings {
            mode: self.translation_mode,
            target,
            classical: self.translation_classical,
            script: self.translation_script.code().to_string(),
            glossary,
            line_align: self.translation_line_align,
        }
        .normalized()
    }

    fn load_translation_to_form(
        &mut self,
        translation: &TranslationSettings,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.translation_mode = translation.mode;
        self.translation_target = TranslationTarget::from_code(if translation.classical {
            "zh"
        } else {
            &translation.target
        });
        self.translation_classical = translation.classical;
        self.translation_line_align = translation.line_align;
        self.translation_script = ScriptTarget::from_code(&translation.script);
        let glossary = translation.glossary.replace('\n', "；");
        self.translation_glossary_input
            .update(cx, |state, cx| state.set_value(glossary, window, cx));
    }

    fn save_translation_settings(&mut self, cx: &mut Context<Self>) -> Result<(), String> {
        let Some(project_id) = self.draft.as_ref().map(|draft| draft.project_id.clone()) else {
            return Err("当前没有打开的项目草稿".to_string());
        };
        let store = self
            .store
            .clone()
            .ok_or_else(|| "工作区不可用".to_string())?;
        let settings = self.translation_settings(cx);
        let ai_config = self.ai_config_json(cx);
        validate_translation_settings(&settings, ai_config.as_ref())?;
        let mut project = store
            .load_project(&project_id)
            .map_err(|error| error.to_string())?;
        let previous_translation = project.translation.clone();
        project
            .set_translation(settings)
            .map_err(|error| error.to_string())?;
        let translation_changed = project.translation != previous_translation;
        project.touch(now_millis());
        store
            .save_project(&project)
            .map_err(|error| error.to_string())?;
        if let Some(existing) = self
            .projects
            .iter_mut()
            .find(|project| project.id() == &project_id)
        {
            *existing = project;
        }
        if translation_changed && let Some(draft) = &mut self.draft {
            draft.translated_preview_matches = false;
        }
        self.notice = Some("翻译与对照设置已保存，重新生成后生效".to_string());
        cx.notify();
        Ok(())
    }

    fn refresh_draft_translated_preview(
        &mut self,
        project_id: &ProjectId,
        version_id: &VersionId,
        cx: &mut Context<Self>,
    ) {
        let Some(store) = self.store.clone() else {
            return;
        };
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        if &draft.project_id != project_id {
            return;
        }
        let text = draft.editor.read(cx).value().to_string();
        let translation_active = store
            .load_project(project_id)
            .ok()
            .is_some_and(|project| !project.translation.is_none());
        let (preview, preview_reader) = if translation_active {
            match load_project_bilingual_preview_bundle(&store, project_id, version_id) {
                Some((dir, preview)) => {
                    let reader = PreviewReader::open_dir(&dir);
                    (Some(preview), reader)
                }
                None => (None, None),
            }
        } else {
            (None, None)
        };
        let hash = store
            .load_version(project_id, version_id)
            .ok()
            .map(|version| version.draft_hash);
        let matches = preview.is_some() && hash.as_deref() == Some(content_hash(&text).as_str());
        if let Some(draft) = &mut self.draft {
            draft.translated_preview = preview;
            draft.preview_reader = preview_reader;
            draft.translated_preview_hash = hash;
            draft.translated_preview_matches = matches;
            draft.translated_preview_live = false;
            draft.live_preview_stamp = None;
            draft.preview_manual_page = None;
        }
        cx.notify();
    }

    fn refresh_draft_live_preview(
        &mut self,
        project_id: &ProjectId,
        version_id: &VersionId,
        task_id: &TaskId,
        cx: &mut Context<Self>,
    ) {
        let Some(store) = self.store.clone() else {
            return;
        };
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        if &draft.project_id != project_id {
            return;
        }
        let dir = store
            .cache_dir(project_id)
            .join("builds")
            .join(version_id.as_str())
            .join("live-preview")
            .join(task_id.as_str());
        let Some(stamp) = live_preview_manifest_stamp(&dir) else {
            return;
        };
        if draft.live_preview_stamp == Some(stamp) {
            return;
        }
        let Some(project) = store.load_project(project_id).ok() else {
            return;
        };
        let Some(version) = store.load_version(project_id, version_id).ok() else {
            return;
        };
        let text = draft.editor.read(cx).value().to_string();
        let matches = content_hash(&text) == version.draft_hash;
        let preview = if matches {
            load_html_preview_dir(&dir, 80)
                .filter(|preview| preview_allowed_for_mode(preview, Some(project.translation.mode)))
        } else {
            None
        };
        let mut changed = false;
        if let Some(draft) = &mut self.draft {
            draft.live_preview_stamp = Some(stamp);
            if let Some(preview) = preview {
                draft.translated_preview = Some(preview);
                draft.preview_reader = None;
                draft.translated_preview_hash = Some(version.draft_hash);
                draft.translated_preview_matches = true;
                draft.translated_preview_live = true;
                draft.preview_manual_page = None;
                changed = true;
            }
        }
        if changed {
            cx.notify();
        }
    }

    fn refresh_draft_outline(
        &mut self,
        store: &Store,
        project_id: &ProjectId,
        version_id: &VersionId,
        cx: &mut Context<Self>,
    ) {
        if !self
            .draft
            .as_ref()
            .is_some_and(|draft| draft.project_id == *project_id)
        {
            return;
        }
        let Some(outline) = load_version_outline(store, project_id, version_id) else {
            return;
        };
        if let Some(draft) = &mut self.draft {
            draft.outline = outline;
        }
        cx.notify();
    }

    fn refresh_task_workspace_snapshot(
        &mut self,
        store: &Store,
        project_id: &ProjectId,
        task_id: &TaskId,
        cx: &mut Context<Self>,
    ) {
        let matches = self.task_workspace.as_ref().is_some_and(|workspace| {
            workspace.project_id == *project_id && workspace.task_id == *task_id
        });
        if !matches {
            return;
        }
        let Some(snapshot) = self.load_task_workspace_snapshot(store, project_id, task_id) else {
            return;
        };
        let was_active = self
            .task_workspace
            .as_ref()
            .is_some_and(|workspace| workspace.snapshot.task.status.is_active());
        let now_succeeded = snapshot.task.status == ebookcraft_core::TaskStatus::Succeeded;
        let first_page = snapshot
            .source_map
            .as_ref()
            .and_then(|map| map.groups.first().map(|group| group.page))
            .or_else(|| {
                snapshot
                    .translated_preview
                    .as_ref()
                    .and_then(|preview| preview.live_page)
            })
            .unwrap_or(1);
        if let Some(workspace) = &mut self.task_workspace {
            let tab = workspace.tab;
            workspace.snapshot = snapshot;
            workspace.tab = tab;
            if was_active && now_succeeded {
                workspace.page = first_page;
                workspace.focus_line = None;
                workspace.preview_reader = None;
                workspace.preview_page = 0;
            }
        }
        self.refresh_workspace_preview_reader();
        if was_active && now_succeeded {
            let page = self
                .task_workspace
                .as_ref()
                .map(|workspace| workspace.page)
                .unwrap_or(1);
            self.sync_workspace_preview_to_page(page);
        }
        if was_active
            && now_succeeded
            && let Some(workspace) = self.task_workspace.as_ref()
        {
            let version_id = workspace.snapshot.version_id.clone();
            let page = workspace.page.max(1);
            let bbox = self.version_page_bbox(project_id, version_id.as_ref(), page);
            if let Some(state) = self.source_page.as_mut() {
                state.request_page(page.saturating_sub(1), bbox);
            }
        }
        cx.notify();
    }

    fn refresh_workspace_live_preview(&mut self, cx: &mut Context<Self>) {
        let Some(workspace) = self.task_workspace.as_ref() else {
            return;
        };
        if !workspace.snapshot.task.status.is_active() {
            return;
        }
        let Some(dir) = workspace.snapshot.live_preview_dir.clone() else {
            return;
        };
        let Some(stamp) = live_preview_manifest_stamp(&dir) else {
            let had_live = self
                .task_workspace
                .as_ref()
                .is_some_and(|workspace| workspace.snapshot.live_preview_stamp.is_some());
            if had_live {
                if let Some(workspace) = &mut self.task_workspace {
                    workspace.snapshot.live_preview_stamp = None;
                    workspace.snapshot.translated_preview = None;
                }
                cx.notify();
            }
            return;
        };
        if workspace.snapshot.live_preview_stamp == Some(stamp) {
            return;
        }
        // Active live previews may temporarily be source-only (for example the
        // first chunk of a new translation chapter has not arrived yet). Accept
        // them so the current chapter and source page stay synchronized; the
        // final preview still switches back through preview_allowed_for_mode.
        let Some(preview) = load_html_preview_dir(&dir, 160) else {
            if let Some(workspace) = &mut self.task_workspace {
                workspace.snapshot.live_preview_stamp = Some(stamp);
            }
            return;
        };
        let live_page = preview.live_page.filter(|page| *page > 0);
        let live_pages = preview.live_pages.filter(|pages| *pages > 0);
        let mut target_page = None;
        if let Some(workspace) = &mut self.task_workspace {
            workspace.snapshot.live_preview_stamp = Some(stamp);
            workspace.snapshot.translated_preview = Some(preview);
            if let Some(page) = live_page {
                let target = live_pages.map(|total| page.min(total)).unwrap_or(page);
                if workspace.page != target {
                    workspace.page = target;
                    workspace.focus_line = None;
                }
                target_page = Some(target);
            }
        }
        if let Some(target) = target_page
            && let Some(state) = self.source_page.as_mut()
            && state.page_index + 1 != target
        {
            state.request_page(target.saturating_sub(1), None);
        }
        cx.notify();
    }

    fn test_ai_connection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(config) = self.ai_config_json(cx) else {
            self.ai_test_running = false;
            self.ai_test_message = Some("请先选择 AI 服务，并填写模型与 API 密钥".to_string());
            cx.notify();
            return;
        };
        self.ai_test_running = true;
        self.ai_test_message = Some("正在测试连接…".to_string());
        let client = self.sidecar.client().clone();
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.test_ai(&config) })
                .await;
            let _ = this.update_in(cx, |this, _window, cx| {
                this.ai_test_running = false;
                this.ai_test_message = Some(match result {
                    Ok(value) if value["ok"].as_bool() == Some(true) => format!(
                        "连接成功{}",
                        value["latency"]
                            .as_u64()
                            .map(|ms| format!(" · {ms}ms"))
                            .unwrap_or_default()
                    ),
                    Ok(value) => value["error"]
                        .as_str()
                        .or_else(|| value["message"].as_str())
                        .filter(|message| !message.trim().is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| "AI 连接失败".to_string()),
                    Err(error) => format!("AI 连接失败：{error}"),
                });
                cx.notify();
            });
        })
        .detach();
    }

    fn start_ai_review(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.start_ai_review_with_hash(window, cx, None);
    }

    fn start_ai_review_with_hash(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        precomputed_hash: Option<String>,
    ) {
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        let project_id = draft.project_id.clone();
        let rules = draft
            .publish_issues
            .iter()
            .map(|issue| {
                serde_json::json!({
                    "level": issue.level.label(),
                    "title": issue.title,
                    "detail": issue.detail,
                    "line": issue.line,
                })
            })
            .collect::<Vec<_>>();
        let Some(config) = self.ai_config_json(cx) else {
            if let Some(draft) = &mut self.draft {
                draft.ai_review = None;
            }
            cx.notify();
            return;
        };
        let text = self
            .draft
            .as_ref()
            .map(|draft| draft.editor.read(cx).value().to_string())
            .unwrap_or_default();
        let hash = precomputed_hash.unwrap_or_else(|| content_hash(&text));
        if let Some(draft) = &mut self.draft {
            draft.ai_review = Some(AiReview {
                hash: hash.clone(),
                status: AiReviewStatus::Running,
                issues: Vec::new(),
                warnings: Vec::new(),
                error: None,
                chunks: 0,
                rejected: 0,
            });
        }
        cx.notify();
        let client = self.sidecar.client().clone();
        let this = cx.entity().downgrade();
        let rules = serde_json::Value::Array(rules);
        cx.spawn_in(window, async move |_this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.review(&text, &rules, &config) })
                .await;
            let _ = this.update_in(cx, |this, _window, cx| {
                this.apply_ai_review_result(&project_id, &hash, result, cx);
            });
        })
        .detach();
    }

    fn apply_ai_review_result(
        &mut self,
        project_id: &ProjectId,
        hash: &str,
        result: Result<serde_json::Value, String>,
        cx: &mut Context<Self>,
    ) {
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        if &draft.project_id != project_id {
            return;
        }
        // Ignore a late answer from an older review once a newer request or
        // newer content exists, so it cannot clobber a fresher result.
        let current_hash = content_hash(&draft.editor.read(cx).value());
        let should_apply = hash == current_hash.as_str()
            || draft.ai_review.as_ref().is_none_or(|review| {
                review.hash == hash && review.status == AiReviewStatus::Running
            });
        if !should_apply {
            return;
        }
        let Some(draft) = self.draft.as_mut() else {
            return;
        };
        let review = match result {
            Ok(value) if value["ok"].as_bool() == Some(true) => {
                let issues = parse_ai_review_issues(&value, draft.source_map.as_ref());
                let warnings = value["warnings"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.as_str().map(str::to_string))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                AiReview {
                    hash: hash.to_string(),
                    status: AiReviewStatus::Ready,
                    issues,
                    warnings,
                    error: None,
                    chunks: value["stats"]["chunks"].as_u64().unwrap_or(0) as usize,
                    rejected: value["stats"]["rejected"].as_u64().unwrap_or(0) as usize,
                }
            }
            Ok(value) => AiReview {
                hash: hash.to_string(),
                status: AiReviewStatus::Failed,
                issues: Vec::new(),
                warnings: Vec::new(),
                error: Some(
                    value["error"]
                        .as_str()
                        .filter(|text| !text.trim().is_empty())
                        .unwrap_or("AI 检查失败")
                        .to_string(),
                ),
                chunks: 0,
                rejected: 0,
            },
            Err(error) => AiReview {
                hash: hash.to_string(),
                status: AiReviewStatus::Failed,
                issues: Vec::new(),
                warnings: Vec::new(),
                error: Some(error),
                chunks: 0,
                rejected: 0,
            },
        };
        draft.ai_review = Some(review);
        cx.notify();
    }

    fn open_new_project(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reset_new_project_form(window, cx);
        self.show_new_project = true;
        self.show_settings = false;
        self.show_tasks = false;
        self.show_tools = false;
        self.form_error = None;
        self.notice = None;
        self.path_input
            .update(cx, |state, cx| state.focus(window, cx));
        cx.notify();
    }

    fn reset_new_project_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        for input in [
            &self.name_input,
            &self.path_input,
            &self.pages_input,
            &self.password_input,
            &self.author_input,
            &self.translation_glossary_input,
            &self.book_subtitle_input,
            &self.book_identifier_input,
            &self.book_toc_title_input,
        ] {
            input.update(cx, |state, cx| state.set_value("", window, cx));
        }
        self.language = BookLanguage::Simplified;
        self.translation_mode = TranslationMode::None;
        self.translation_target = TranslationTarget::Auto;
        self.translation_classical = false;
        self.translation_line_align = false;
        self.translation_script = ScriptTarget::Traditional;
        self.book_cover_mode = CoverMode::Template;
        self.book_cover_palette = CoverPalette::Warm;
        self.book_cover_fit = CoverFit::Contain;
        self.book_cover_image_path.clear();
        self.book_indent = 2.0;
        self.book_spacing = 0.0;
        self.book_heading_align = HeadingAlign::Left;
        self.book_toc_depth = 3;
        self.book_drop_printed_toc = true;
        self.range_mode = RangeMode::All;
        self.ocr_tier = OcrTier::Auto;
        self.use_ocr_cache = true;
        self.show_advanced = false;
        self.source_page_count = None;
        self.form_error = None;
        self.starting_extract = false;
    }

    fn close_new_project(&mut self, cx: &mut Context<Self>) {
        self.show_new_project = false;
        self.form_error = None;
        self.starting_extract = false;
        cx.notify();
    }

    fn pick_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("选择书稿文件（PDF、EPUB、DOCX、Office、图片、Markdown、TXT）".into()),
        });
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| match receiver.await {
            Ok(Ok(Some(paths))) => {
                if let Some(path) = paths.into_iter().next() {
                    let _ = this.update_in(cx, |this, window, cx| {
                        this.apply_source_path(path, window, cx);
                    });
                }
            }
            Ok(Err(error)) => {
                let message = error.to_string();
                let _ = this.update_in(cx, |this, _window, cx| {
                    this.form_error = Some(format!("无法打开文件选择器：{message}"));
                    cx.notify();
                });
            }
            _ => {}
        })
        .detach();
    }

    fn apply_source_path(&mut self, path: PathBuf, window: &mut Window, cx: &mut Context<Self>) {
        let display = path.to_string_lossy().into_owned();
        self.path_input
            .update(cx, |state, cx| state.set_value(display, window, cx));

        let name_empty = self
            .name_input
            .read(cx)
            .value()
            .to_string()
            .trim()
            .is_empty();
        if name_empty
            && let Some(stem) = path.file_stem().and_then(|stem| stem.to_str())
            && !stem.trim().is_empty()
        {
            let stem = stem.to_string();
            self.name_input
                .update(cx, |state, cx| state.set_value(stem, window, cx));
        }

        self.form_error = match SourceKind::from_path(&path) {
            Some(_) => None,
            None => Some(
                "只支持 PDF、EPUB、DOCX、Office / HTML / OFD、图片、.md / .markdown / .txt 文件。"
                    .to_string(),
            ),
        };
        self.source_page_count = if SourceKind::from_path(&path) == Some(SourceKind::Pdf) {
            crate::source_page::pdf_page_count(&path)
        } else {
            None
        };
        cx.notify();
    }

    fn accept_dropped_source(
        &mut self,
        path: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.reset_new_project_form(window, cx);
        self.show_new_project = true;
        self.show_settings = false;
        self.show_tools = false;
        self.project_open = false;
        self.apply_source_path(path, window, cx);
    }

    fn import_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.starting_extract {
            return;
        }
        self.form_error = None;
        let path_text = self.path_input.read(cx).value().to_string();
        let path_text = path_text.trim().trim_matches('"').trim();
        let kind = SourceKind::from_path(Path::new(path_text));
        if let Some(kind) = kind.filter(|kind| kind.needs_extraction()) {
            // Paint the loading/disabled state before creating projects or
            // waiting on the sidecar so repeated clicks cannot queue duplicates.
            self.starting_extract = true;
            cx.notify();
            let this = cx.entity().downgrade();
            cx.spawn_in(window, async move |_this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(30))
                    .await;
                this.update_in(cx, |this, window, cx| {
                    if !this.show_new_project {
                        this.starting_extract = false;
                        return;
                    }
                    let result = this.do_start_extract(kind, window, cx);
                    this.starting_extract = false;
                    if let Err(message) = result {
                        this.form_error = Some(message);
                    }
                    cx.notify();
                })
                .ok();
            })
            .detach();
            return;
        }
        let result = self.do_import_text_source(window, cx);
        if let Err(message) = result {
            self.form_error = Some(message);
        }
        cx.notify();
    }

    fn do_start_extract(
        &mut self,
        kind: SourceKind,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let store = self
            .store
            .clone()
            .ok_or_else(|| "工作区不可用，无法创建项目".to_string())?;
        let path_text = self.path_input.read(cx).value().to_string();
        let path_text = path_text.trim().trim_matches('"').trim();
        if path_text.is_empty() {
            return Err("请选择书稿文件".to_string());
        }
        let path = PathBuf::from(path_text);
        if !path.is_file() {
            return Err("书稿路径不存在或不是文件".to_string());
        }
        if SourceKind::from_path(&path) != Some(kind) {
            return Err("源文件类型与所选格式不一致".to_string());
        }
        if self
            .produce
            .as_ref()
            .is_some_and(|produce| produce.task.status.is_active())
        {
            return Err("已有识别任务正在运行，请等待完成或先取消后再开始新任务".to_string());
        }
        if self
            .build
            .as_ref()
            .is_some_and(|build| build.task.status.is_active())
        {
            return Err("已有构建任务正在运行，请等待完成或先取消后再开始新任务".to_string());
        }
        if let Some(error) = self.sidecar.error() {
            return Err(error.to_string());
        }

        let translation = self.translation_settings(cx);
        let book_settings = self.book_settings(cx);
        let ai_config = self.ai_config_json(cx);
        validate_translation_settings(&translation, ai_config.as_ref())?;
        book_settings
            .validate()
            .map_err(|error| error.to_string())?;
        let pages = if kind == SourceKind::Pdf && self.range_mode == RangeMode::Pages {
            self.pages_input.read(cx).value().to_string()
        } else {
            String::new()
        };
        let pages = pages.trim().to_string();
        let password = if kind == SourceKind::Pdf {
            self.password_input.read(cx).value().to_string()
        } else {
            String::new()
        };
        let author = self.author_input.read(cx).value().to_string();
        let author = author.trim().to_string();
        let language = self.language.code().to_string();
        let (model, ocr_tier) = if kind == SourceKind::Pdf {
            (
                self.ocr_tier.model().to_string(),
                self.ocr_tier.value().to_string(),
            )
        } else {
            ("vlm".to_string(), String::new())
        };
        let use_ocr_cache = if kind == SourceKind::Pdf {
            self.use_ocr_cache
        } else {
            true
        };
        let name = self.name_input.read(cx).value().to_string();
        let name = name.trim().to_string();
        let name = if name.is_empty() {
            path.file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or("书稿")
                .to_string()
        } else {
            name
        };
        let mut project = store
            .create_project(
                &name,
                ProjectSource::new(kind, &path).with_pages(pages.clone()),
            )
            .map_err(|error| error.to_string())?;
        project
            .set_metadata(author.clone(), language.clone())
            .map_err(|error| error.to_string())?;
        project
            .set_translation(translation.clone())
            .map_err(|error| error.to_string())?;
        project
            .set_book_settings(book_settings)
            .map_err(|error| error.to_string())?;
        project.touch(now_millis());
        store
            .save_project(&project)
            .map_err(|error| error.to_string())?;
        let now = now_millis();
        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Extract,
            TaskInput::new(project.source_path().to_path_buf())
                .with_pages(pages.clone())
                .with_model(model.clone())
                .with_ocr_tier(ocr_tier.clone())
                .with_ocr_cache(use_ocr_cache),
            now,
        );
        store.save_task(&task).map_err(|error| error.to_string())?;
        let _ = store.append_task_event(&task, TaskEvent::Created);
        task.start(now).map_err(|error| error.to_string())?;
        store.save_task(&task).map_err(|error| error.to_string())?;
        let _ = store.append_task_event(&task, TaskEvent::Started);
        let output_dir = store
            .cache_dir(project.id())
            .join("extracts")
            .join(task.id().as_str());
        fs::create_dir_all(&output_dir).map_err(|error| format!("创建任务目录失败：{error}"))?;
        let ocr_cache_dir = store.cache_dir(project.id()).join("ocr");
        let ocr_cache_dir = ocr_cache_dir.to_string_lossy().to_string();
        let extract_mode = extract_mode();
        let translation_json = translation_request_json(&translation);
        let book_json = book_request_json(&project.book);
        let submitted = self.sidecar.client().submit_extract(ExtractRequest {
            task_id: task.id().as_str(),
            source: &path.to_string_lossy(),
            output_dir: &output_dir.to_string_lossy(),
            ocr_cache_dir: &ocr_cache_dir,
            title: &project.name,
            author: &author,
            language: &language,
            pages: &pages,
            password: &password,
            model: &model,
            ocr_tier: &ocr_tier,
            extract_mode: &extract_mode,
            use_ocr_cache,
            ai_config: ai_config.as_ref(),
            translation: translation_json.as_ref(),
            book: book_json.as_ref(),
        });
        match submitted {
            Ok(_) => {
                let task_id = task.id().clone();
                self.produce = Some(ProduceState {
                    project_id: project.id().clone(),
                    task,
                    started_at: now,
                    errors: 0,
                    long_running: translation.needs_ai(),
                    progress: None,
                });
                self.selected = Some(project.id().clone());
                self.project_open = true;
                self.show_new_project = false;
                self.form_error = None;
                let started_notice = if kind == SourceKind::Pdf {
                    "已开始制作 PDF 电子书".to_string()
                } else {
                    format!("已开始提取 {} 书稿", kind.label())
                };
                self.password_input
                    .update(cx, |state, cx| state.set_value("", window, cx));
                self._produce_poll = Some(self.spawn_produce_poll(window, cx));
                self.load_projects();
                self.load_detail();
                self.open_task_workspace(project.id().clone(), task_id, window, cx);
                self.notice = Some(started_notice);
                cx.notify();
                Ok(())
            }
            Err(error) => {
                let _ = task.fail(now, error.clone());
                let _ = store.save_task(&task);
                let _ = store.append_task_event(
                    &task,
                    TaskEvent::Failed {
                        error: error.clone(),
                    },
                );
                Err(format!("提交书稿提取任务失败：{error}"))
            }
        }
    }

    fn spawn_produce_poll(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Task<()> {
        let this = cx.entity().downgrade();
        let client = self.sidecar.client().clone();
        cx.spawn_in(window, async move |_this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(500))
                    .await;
                let Some(task_id) = this
                    .update_in(cx, |this, _window, cx| this.prepare_produce_poll(cx))
                    .ok()
                    .flatten()
                else {
                    break;
                };
                let request_client = client.clone();
                let request_task_id = task_id.clone();
                let result = cx
                    .background_executor()
                    .spawn(async move { request_client.extract(&request_task_id) })
                    .await;
                let keep = this
                    .update_in(cx, |this, _window, cx| {
                        this.apply_produce_poll(&task_id, result, cx)
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
    }

    fn prepare_produce_poll(&mut self, cx: &mut Context<Self>) -> Option<String> {
        let (mut task, started_at, long_running) = self.produce.as_ref().map(|produce| {
            (
                produce.task.clone(),
                produce.started_at,
                produce.long_running,
            )
        })?;
        let now = now_millis();
        if now.saturating_sub(started_at) > produce_timeout_ms(long_running) {
            self.finish_produce_failure(&mut task, produce_timeout_label(long_running), cx);
            return None;
        }
        Some(task.id().as_str().to_string())
    }

    fn apply_produce_poll(
        &mut self,
        expected_task_id: &str,
        status: Result<serde_json::Value, String>,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some((project_id, mut task, errors, _long_running)) = self
            .produce
            .as_ref()
            .filter(|produce| produce.task.id().as_str() == expected_task_id)
            .map(|produce| {
                (
                    produce.project_id.clone(),
                    produce.task.clone(),
                    produce.errors,
                    produce.long_running,
                )
            })
        else {
            return false;
        };
        let now = now_millis();

        let status = match status {
            Ok(status) => {
                if let Some(produce) = &mut self.produce {
                    produce.errors = 0;
                }
                status
            }
            Err(error) => {
                let errors = errors.saturating_add(1);
                if let Some(produce) = &mut self.produce {
                    produce.errors = errors;
                }
                if errors >= 6 {
                    return self.finish_produce_failure(
                        &mut task,
                        &format!("连接 sidecar 失败：{error}"),
                        cx,
                    );
                }
                return true;
            }
        };

        let status_text = status["status"].as_str().unwrap_or("running");
        let stage = status["stage"].as_str().unwrap_or("extracting");
        let label = status["label"].as_str().unwrap_or("提取书稿");
        if status_text == "queued" || status_text == "running" {
            let progress = status_progress(&status);
            if task.stage != stage || task.label != label {
                let _ = task.progress(stage, label);
                if let Some(store) = &self.store {
                    let _ = store.save_task(&task);
                }
                self.update_detail_task(&task);
                if let Some(produce) = &mut self.produce {
                    produce.task = task;
                }
                let active_task = self.produce.as_ref().map(|produce| produce.task.clone());
                if let Some(meta) = self.project_meta.get_mut(&project_id) {
                    meta.active_task = active_task;
                }
            }
            if let Some(produce) = &mut self.produce {
                produce.progress = progress;
            }
            self.refresh_workspace_live_preview(cx);
            // Keep elapsed timers, progress bars and the task-center list moving
            // while a long extraction is running.
            cx.notify();
            return true;
        }
        if status_text == "failed" {
            let error = status["error"]
                .as_str()
                .unwrap_or("书稿制作失败")
                .to_string();
            return self.finish_produce_failure(&mut task, &error, cx);
        }
        if status_text == "canceled" {
            let store = self.store.clone();
            let _ = task.cancel(now);
            if let Some(store) = store {
                let _ = store.save_task(&task);
                let _ = store.append_task_event(&task, TaskEvent::Canceled);
            }
            self.produce = None;
            self.notice = Some("书稿制作已取消".to_string());
            self.load_projects();
            self.load_detail();
            cx.notify();
            return false;
        }
        if status_text != "done" {
            return true;
        }

        let result = &status["result"];
        let Some(markdown_path) = result["markdownPath"].as_str() else {
            return self.finish_produce_failure(&mut task, "提取没有生成 Markdown", cx);
        };
        let Some(epub_path) = result["epub"].as_str() else {
            return self.finish_produce_failure(&mut task, "成书没有生成 EPUB", cx);
        };
        let Some(preview_dir) = result["previewDir"].as_str() else {
            return self.finish_produce_failure(&mut task, "成书没有生成预览", cx);
        };
        let Some(preview_index) = result["previewIndex"].as_str() else {
            return self.finish_produce_failure(&mut task, "预览入口缺失", cx);
        };
        let chapters = result["chapters"].as_u64().unwrap_or(0) as usize;
        let images = result["images"].as_u64().unwrap_or(0) as usize;
        let mut warnings = result["warnings"]
            .as_array()
            .map(|items| items.len())
            .unwrap_or(0);
        let mapped = result["stats"]["mapped"].as_u64().unwrap_or(0) as usize;
        let unmatched = result["stats"]["unmatched"].as_u64().unwrap_or(0) as usize;
        let detail = result["buildDetail"].as_str().unwrap_or("").to_string();
        let Some(store) = self.store.clone() else {
            return self.finish_produce_failure(&mut task, "工作区不可用", cx);
        };
        let markdown = match fs::read_to_string(markdown_path) {
            Ok(markdown) => markdown,
            Err(error) => {
                return self.finish_produce_failure(
                    &mut task,
                    &format!("读取提取稿失败：{error}"),
                    cx,
                );
            }
        };
        let mut project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                return self.finish_produce_failure(
                    &mut task,
                    &format!("读取项目失败：{error}"),
                    cx,
                );
            }
        };
        let extract_note = format!("{} 提取", project.source.kind.label());
        let version =
            match store.adopt_draft(&mut project, &markdown, VersionKind::Extract, &extract_note) {
                Ok(version) => version,
                Err(error) => {
                    return self.finish_produce_failure(
                        &mut task,
                        &format!("写入版本失败：{error}"),
                        cx,
                    );
                }
            };
        let version_dir = store.version_dir(&project_id, version.id());
        let extract_dir = Path::new(markdown_path)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default();
        if let Err(error) = copy_extract_assets(&extract_dir, &version_dir) {
            warnings += 1;
            let _ = store.append_task_event(
                &task,
                TaskEvent::Log {
                    message: format!("复制图片资源失败：{error}"),
                },
            );
        }
        let has_source_map = result["sourceMapPath"].as_str().is_some();
        if let Some(source_map_path) = result["sourceMapPath"].as_str() {
            match fs::read(source_map_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<SourceMap>(&bytes).ok())
            {
                Some(mut map) => {
                    map.markdown_path = Some(store.version_draft_path(&project_id, version.id()));
                    match store.save_source_map(&version, &map) {
                        Ok(issues) => warnings += issues.len(),
                        Err(error) => {
                            warnings += 1;
                            let _ = store.append_task_event(
                                &task,
                                TaskEvent::Log {
                                    message: format!("写入源页映射失败：{error}"),
                                },
                            );
                        }
                    }
                }
                None => {
                    warnings += 1;
                    let _ = store.append_task_event(
                        &task,
                        TaskEvent::Log {
                            message: "源页映射无法解析".to_string(),
                        },
                    );
                }
            }
        }
        if let Err(error) = store.copy_version_book(&version, Path::new(epub_path)) {
            return self.finish_produce_failure(
                &mut task,
                &format!("写入版本 EPUB 失败：{error}"),
                cx,
            );
        }
        if let Some(toc) = result.get("toc").filter(|value| value.is_object())
            && let Err(error) = store.save_version_toc(&version, toc)
        {
            let _ = store.append_task_event(
                &task,
                TaskEvent::Log {
                    message: format!("写入导航结构失败：{error}"),
                },
            );
        }
        let book_path = store.version_book_path(&project_id, version.id());
        let artifacts = TaskArtifacts {
            markdown: Some(store.version_draft_path(&project_id, version.id())),
            source_map: has_source_map
                .then(|| store.version_source_map_path(&project_id, version.id())),
            epub: Some(book_path.clone()),
            preview_dir: Some(PathBuf::from(preview_dir)),
            version: Some(version.id().clone()),
            ..TaskArtifacts::default()
        };
        let summary = TaskSummary {
            chapters,
            images,
            warnings,
            mapped,
            unmatched,
        };
        let _ = task.succeed(now, artifacts, summary);
        let _ = store.save_task(&task);
        let _ = store.append_task_event(&task, TaskEvent::Succeeded);
        self.refresh_draft_outline(&store, &project_id, version.id(), cx);
        self.refresh_task_workspace_snapshot(&store, &project_id, task.id(), cx);
        self.refresh_draft_translated_preview(&project_id, version.id(), cx);
        self.build_outcome = Some(BuildOutcome {
            project_id: project_id.clone(),
            version_id: version.id().clone(),
            epub: book_path,
            preview_index: PathBuf::from(preview_index),
            chapters,
            images,
            warnings,
            detail,
        });
        self.produce = None;
        self.selected = Some(project_id);
        self.project_open = true;
        self.notice = None;
        self.load_projects();
        self.load_detail();
        cx.notify();
        false
    }

    fn finish_produce_failure(
        &mut self,
        task: &mut Task,
        error: &str,
        cx: &mut Context<Self>,
    ) -> bool {
        let now = now_millis();
        let _ = task.fail(now, error);
        if let Some(store) = &self.store {
            let _ = store.save_task(task);
            let _ = store.append_task_event(
                task,
                TaskEvent::Failed {
                    error: error.to_string(),
                },
            );
        }
        self.produce = None;
        self.notice = Some(format!("书稿制作失败：{error}"));
        self.load_projects();
        self.load_detail();
        cx.notify();
        false
    }

    fn cancel_produce(&mut self, cx: &mut Context<Self>) {
        let Some(task_id) = self
            .produce
            .as_ref()
            .map(|produce| produce.task.id().as_str().to_string())
        else {
            return;
        };
        let client = self.sidecar.client().clone();
        cx.background_executor()
            .spawn(async move {
                let _ = client.cancel_extract(&task_id);
            })
            .detach();
        if let Some(produce) = &mut self.produce {
            produce.task.stage = "cancelling".to_string();
            produce.task.label = "取消中".to_string();
        }
        cx.notify();
    }

    fn do_import_text_source(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let store = self
            .store
            .clone()
            .ok_or_else(|| "工作区不可用，无法创建项目".to_string())?;

        let path_text = self.path_input.read(cx).value().to_string();
        let path_text = path_text.trim().trim_matches('"').trim();
        if path_text.is_empty() {
            return Err("请选择 Markdown 或 TXT 文件".to_string());
        }
        let path = PathBuf::from(path_text);
        let kind = match SourceKind::from_path(&path) {
            Some(SourceKind::Markdown) => SourceKind::Markdown,
            Some(SourceKind::Text) => SourceKind::Text,
            Some(kind) if kind.needs_extraction() => {
                return Err(format!("{} 请使用书稿提取流程", kind.label()));
            }
            Some(_) => return Err("只支持 .md / .markdown / .txt 文件".to_string()),
            None => return Err("只支持 .md / .markdown / .txt 文件".to_string()),
        };

        let metadata = fs::metadata(&path).map_err(|error| format!("读取源文件失败：{error}"))?;
        if !metadata.is_file() {
            return Err("源路径不是文件".to_string());
        }
        if metadata.len() > MAX_MARKDOWN_BYTES {
            return Err(format!(
                "{} 超过 {}MB 限制",
                kind.label(),
                MAX_MARKDOWN_BYTES / 1024 / 1024
            ));
        }
        let markdown = read_import_source(kind, &path)?;
        let translation = self.translation_settings(cx);
        let book_settings = self.book_settings(cx);
        let ai_config = self.ai_config_json(cx);
        validate_translation_settings(&translation, ai_config.as_ref())?;
        book_settings
            .validate()
            .map_err(|error| error.to_string())?;

        let name = self.name_input.read(cx).value().to_string();
        let name = name.trim();
        let name = if name.is_empty() {
            path.file_stem()
                .and_then(|stem| stem.to_str())
                .filter(|stem| !stem.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| "未命名项目".to_string())
        } else {
            name.to_string()
        };

        let (mut project, version) = if kind == SourceKind::Text {
            store.import_text_project(&name, path, &markdown)
        } else {
            store.import_markdown_project(&name, path, &markdown)
        }
        .map_err(|error| error.to_string())?;
        let author = self.author_input.read(cx).value().to_string();
        project
            .set_metadata(author.trim().to_string(), self.language.code())
            .map_err(|error| error.to_string())?;
        project
            .set_translation(translation)
            .map_err(|error| error.to_string())?;
        project
            .set_book_settings(book_settings)
            .map_err(|error| error.to_string())?;
        project.touch(now_millis());
        store
            .save_project(&project)
            .map_err(|error| error.to_string())?;

        self.notice = Some(format!(
            "已导入「{}」· {} 字符 · {} 条标注",
            project.name,
            version.stats.chars,
            version.stats.annotations.unwrap_or(0)
        ));
        self.selected = Some(project.id().clone());
        self.project_open = true;
        self.show_settings = false;
        self.show_tools = false;
        self.show_new_project = false;
        self.form_error = None;
        self.name_input
            .update(cx, |state, cx| state.set_value("", window, cx));
        self.path_input
            .update(cx, |state, cx| state.set_value("", window, cx));
        self.load_projects();
        self.load_detail();
        Ok(())
    }

    fn open_draft(&mut self, project_id: ProjectId, window: &mut Window, cx: &mut Context<Self>) {
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用，无法打开草稿".to_string());
            cx.notify();
            return;
        };
        self.draft_open_seq = self.draft_open_seq.wrapping_add(1);
        self.task_open_seq = self.task_open_seq.wrapping_add(1);
        let seq = self.draft_open_seq;
        let fallback_current = self
            .projects
            .iter()
            .find(|project| project.id() == &project_id)
            .and_then(|project| project.current_version.clone());
        self.notice = Some("正在打开草稿…".to_string());
        cx.notify();
        let this = cx.entity().downgrade();
        let project_for_job = project_id.clone();
        cx.spawn_in(window, async move |_this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { load_draft_data(&store, &project_for_job, fallback_current) })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.draft_open_seq != seq {
                    return;
                }
                match result {
                    Ok(data) => this.finish_open_draft(project_id, data, window, cx),
                    Err(error) => {
                        this.notice = Some(error);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn finish_open_draft(
        &mut self,
        project_id: ProjectId,
        data: LoadedDraftData,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let editor = cx.new(|cx| {
            EditorState::new(window, cx)
                .language("markdown")
                .default_value(data.markdown)
        });
        self.load_translation_to_form(&data.translation, window, cx);
        self.load_book_to_form(&data.book_settings, window, cx);
        let find_input = cx.new(|cx| InputState::new(window, cx).placeholder("查找草稿"));
        let edit_subscription = cx.subscribe_in(
            &editor,
            window,
            |this, _editor, _event: &InputEditsEvent, _window, cx| {
                if let Some(draft) = &mut this.draft {
                    draft.dirty = true;
                    draft.status = "自动保存中".to_string();
                    draft.translated_preview_matches = false;
                    draft.preview_manual_page = None;
                }
                this.draft_analysis_seq = this.draft_analysis_seq.wrapping_add(1);
                this.draft_last_edit_at = now_millis();
                cx.notify();
            },
        );
        let save_task = self.spawn_draft_autosave(window, cx);
        self.draft_analysis_seq = self.draft_analysis_seq.wrapping_add(1);
        self.draft_last_edit_at = now_millis();
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        self.selected = Some(project_id.clone());
        if self
            .task_workspace
            .as_ref()
            .is_some_and(|workspace| workspace.project_id != project_id)
        {
            self.task_workspace = None;
            self.workspace_cache = None;
        }
        self.export = None;
        self.draft = Some(DraftState {
            project_id,
            editor: editor.clone(),
            dirty: false,
            status: "已保存".to_string(),
            scope: data.scope,
            rows: data.rows,
            issues: data.issues,
            publish_issues: data.publish_issues,
            ai_review: None,
            selected_marker: None,
            source_map: data.source_map,
            source_version: data.source_version,
            current_version: data.current_version,
            source_stale: data.source_stale,
            outline: data.outline,
            tab: DraftTab::Issues,
            preview_zoom: 100,
            preview_compare: true,
            translated_preview: data.translated_preview,
            preview_reader: data.preview_reader,
            translated_preview_matches: data.translated_preview_matches,
            translated_preview_hash: data.translated_preview_hash,
            translated_preview_live: false,
            live_preview_stamp: None,
            preview_manual_page: None,
            find_input,
            show_find: false,
            _edit_subscription: edit_subscription,
            _save_task: Some(save_task),
        });
        self.notice = None;
        editor.update(cx, |state, cx| state.focus(window, cx));
        self.start_ai_review_with_hash(window, cx, Some(data.content_hash));
        cx.notify();
    }

    fn spawn_draft_autosave(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Task<()> {
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(300))
                    .await;
                let keep = this
                    .update_in(cx, |this, window, cx| {
                        if this.draft.as_ref().is_some_and(|draft| draft.dirty)
                            && now_millis().saturating_sub(this.draft_last_edit_at) >= 1800
                        {
                            this.save_draft(window, cx, true);
                        }
                        this.draft.is_some()
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
    }

    fn save_draft(&mut self, window: &mut Window, cx: &mut Context<Self>, notify: bool) -> bool {
        let Some((project_id, dirty)) = self
            .draft
            .as_ref()
            .map(|draft| (draft.project_id.clone(), draft.dirty))
        else {
            return false;
        };
        if !dirty {
            return true;
        }
        let text = self
            .draft
            .as_ref()
            .map(|draft| draft.editor.read(cx).value().to_string())
            .unwrap_or_default();
        let Some(store) = self.store.clone() else {
            self.set_draft_status("工作区不可用".to_string());
            return false;
        };
        match store.write_project_draft(&project_id, &text) {
            Ok(()) => {
                self.set_draft_status("已保存".to_string());
                if let Some(draft) = &mut self.draft {
                    draft.dirty = false;
                }
                self.refresh_draft_analysis(window, cx);
                if notify {
                    cx.notify();
                }
                true
            }
            Err(error) => {
                self.set_draft_status(format!("保存失败：{error}"));
                if notify {
                    cx.notify();
                }
                false
            }
        }
    }

    fn refresh_draft_analysis(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((project_id, text, scope, source_map)) = self.draft.as_ref().map(|draft| {
            (
                draft.project_id.clone(),
                draft.editor.read(cx).value().to_string(),
                draft.scope,
                draft.source_map.clone(),
            )
        }) else {
            return;
        };
        self.draft_analysis_seq = self.draft_analysis_seq.wrapping_add(1);
        let seq = self.draft_analysis_seq;
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| {
            let (rows, issues, publish, hash) = cx
                .background_executor()
                .spawn(async move {
                    let (rows, issues) = analyze_annotations(&text, scope);
                    let publish = publish_issues(&text, source_map.as_ref());
                    let hash = content_hash(&text);
                    (rows, issues, publish, hash)
                })
                .await;
            let _ = this.update_in(cx, |this, _window, cx| {
                if this.draft_analysis_seq != seq {
                    return;
                }
                let Some(draft) = this.draft.as_mut() else {
                    return;
                };
                if draft.project_id != project_id {
                    return;
                }
                draft.rows = rows;
                draft.issues = issues;
                draft.publish_issues = publish;
                draft.translated_preview_matches = draft.translated_preview.is_some()
                    && draft.translated_preview_hash.as_deref() == Some(hash.as_str());
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_editor_text(
        &mut self,
        text: String,
        cursor: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = self.draft.as_ref().map(|draft| draft.editor.clone()) else {
            return;
        };
        let total = text.len();
        editor.update(cx, |state, cx| {
            state.replace_all(text, window, cx);
            let cursor = cursor.min(total);
            state.set_selected_range(cursor..cursor, cx);
            state.focus(window, cx);
        });
        if let Some(draft) = &mut self.draft {
            draft.dirty = true;
            draft.translated_preview_matches = false;
            draft.preview_manual_page = None;
        }
        self.draft_last_edit_at = now_millis();
        self.refresh_draft_analysis(window, cx);
        cx.notify();
    }

    fn insert_annotation(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((text, cursor, scope)) = self.draft.as_ref().map(|draft| {
            (
                draft.editor.read(cx).value().to_string(),
                draft.editor.read(cx).cursor(),
                draft.scope,
            )
        }) else {
            return;
        };
        let id = format!("marker-manual-{}", now_millis());
        match annotations::insert(&text, cursor, "", &id, scope) {
            Ok(result) => {
                let label = result.label;
                self.apply_editor_text(result.markdown, result.cursor, window, cx);
                self.set_draft_status(format!("已插入标注 {label} · 自动保存中"));
                cx.notify();
            }
            Err(error) => {
                self.set_draft_status(error);
                cx.notify();
            }
        }
    }

    fn renumber_annotations(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((text, cursor, scope)) = self.draft.as_ref().map(|draft| {
            (
                draft.editor.read(cx).value().to_string(),
                draft.editor.read(cx).cursor(),
                draft.scope,
            )
        }) else {
            return;
        };
        let (result, _) = annotations::renumber(&text, scope);
        if !result.changed {
            self.set_draft_status("标注编号已经连续".to_string());
            self.refresh_draft_analysis(window, cx);
            cx.notify();
            return;
        }
        let count = result.relabeled.len();
        self.apply_editor_text(result.markdown, cursor, window, cx);
        self.set_draft_status(format!("已重排 {count} 处标注 · 自动保存中"));
        cx.notify();
    }

    fn delete_annotation(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((text, cursor, scope)) = self.draft.as_ref().map(|draft| {
            (
                draft.editor.read(cx).value().to_string(),
                draft.editor.read(cx).cursor(),
                draft.scope,
            )
        }) else {
            return;
        };
        match annotations::delete_at(&text, cursor, scope) {
            Ok(result) => {
                let next = cursor.min(result.markdown.len());
                self.apply_editor_text(result.markdown, next, window, cx);
                if let Some(draft) = &mut self.draft {
                    draft.selected_marker = None;
                }
                self.set_draft_status(format!("已删除标注 {}", result.id));
                cx.notify();
            }
            Err(error) => {
                self.set_draft_status(error);
                cx.notify();
            }
        }
    }

    fn toggle_draft_scope(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(scope) = self.draft.as_ref().map(|draft| draft.scope) else {
            return;
        };
        let next = match scope {
            Scope::Book => Scope::Chapter,
            Scope::Chapter => Scope::Book,
        };
        if let Some(draft) = &mut self.draft {
            draft.scope = next;
        }
        self.refresh_draft_analysis(window, cx);
        self.set_draft_status(format!("编号范围：{}", next.label()));
        cx.notify();
    }

    fn goto_annotation(
        &mut self,
        id: String,
        offset: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = self.draft.as_ref().map(|draft| draft.editor.clone()) else {
            return;
        };
        editor.update(cx, |state, cx| {
            state.set_selected_range(offset..offset, cx);
            state.focus(window, cx);
        });
        if let Some(draft) = &mut self.draft {
            draft.selected_marker = Some(id);
        }
        cx.notify();
    }

    fn set_draft_tab(&mut self, tab: DraftTab, cx: &mut Context<Self>) {
        if let Some(draft) = &mut self.draft {
            draft.tab = tab;
            cx.notify();
        }
    }

    fn goto_source_offset(&mut self, offset: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.draft.as_ref().map(|draft| draft.editor.clone()) else {
            return;
        };
        let preview_target = self.draft.as_ref().map(|draft| {
            let value_len = draft.editor.read(cx).value().len();
            let clamped = offset.min(value_len);
            let map = draft.source_map.as_ref();
            let candidate = map
                .and_then(|map| map.block_at(clamped))
                .and_then(|(group_index, block_index)| {
                    map?.groups.get(group_index)?.blocks.get(block_index)
                })
                .map(|block| {
                    preview::clean_inline(block.text.trim())
                        .trim_start_matches('#')
                        .trim()
                        .to_string()
                })
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    draft
                        .outline
                        .iter()
                        .find(|row| row.offset == offset)
                        .map(|row| row.title.clone())
                });
            let title = draft
                .outline
                .iter()
                .rfind(|row| row.offset <= clamped)
                .or_else(|| draft.outline.iter().find(|row| row.offset == offset))
                .map(|row| row.title.clone());
            let ratio = if value_len == 0 {
                0.0
            } else {
                clamped as f32 / value_len as f32
            };
            let reader = draft
                .translated_preview_matches
                .then_some(draft.preview_reader.as_ref())
                .flatten()
                .is_some();
            (candidate, title, ratio, reader)
        });
        editor.update(cx, |state, cx| {
            state.set_selected_range(offset..offset, cx);
            state.focus(window, cx);
        });
        if let Some(draft) = &mut self.draft {
            draft.selected_marker = None;
            draft.preview_manual_page = None;
            if let Some((candidate, title, ratio, true)) = preview_target.as_ref()
                && let Some(reader) = draft.preview_reader.as_mut()
            {
                reader.goto_candidate(
                    title.as_deref().unwrap_or(""),
                    candidate.as_deref().unwrap_or(""),
                    *ratio,
                );
            }
        }
        cx.notify();
    }

    fn source_page_bbox(&self, page: usize) -> Option<[f32; 4]> {
        self.draft
            .as_ref()?
            .source_map
            .as_ref()?
            .groups
            .iter()
            .find(|group| group.page == page)?
            .blocks
            .iter()
            .find_map(|block| block.bbox)
            .map(|bbox| bbox.0)
    }

    fn start_source_page_renderer(
        &mut self,
        pdf_path: PathBuf,
        cache_root: PathBuf,
        page_index: usize,
        bbox: Option<[f32; 4]>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page = Some(SourcePageState::open(
            pdf_path,
            &cache_root,
            page_index,
            bbox,
        ));
        let this = cx.entity().downgrade();
        self._source_page_poll = Some(cx.spawn_in(window, async move |_this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(40))
                    .await;
                let keep = this
                    .update_in(cx, |this, _window, cx| {
                        let Some(state) = &mut this.source_page else {
                            return false;
                        };
                        if state.drain() {
                            cx.notify();
                        }
                        true
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        }));
    }

    fn open_source_page(
        &mut self,
        page: usize,
        bbox: Option<[f32; 4]>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(store) = self.store.clone() else {
            self.source_page_error = Some("工作区不可用，无法查看原页".to_string());
            cx.notify();
            return;
        };
        let Some((project_id, map_pdf)) = self.draft.as_ref().and_then(|draft| {
            draft
                .source_map
                .as_ref()
                .map(|map| (draft.project_id.clone(), map.pdf_path.clone()))
        }) else {
            self.source_page_error = Some("当前版本没有源页映射".to_string());
            cx.notify();
            return;
        };
        let mut pdf_path = map_pdf.filter(|path| path.is_file());
        if pdf_path.is_none() {
            pdf_path = store
                .load_project(&project_id)
                .ok()
                .map(|project| project.source_path().to_path_buf())
                .filter(|path| path.is_file());
        }
        let Some(pdf_path) = pdf_path else {
            self.source_page = None;
            self._source_page_poll = None;
            self.source_page_error = Some("找不到原 PDF 文件，无法查看原页".to_string());
            cx.notify();
            return;
        };
        let target_page = page.max(1);
        let bbox = bbox.or_else(|| self.source_page_bbox(target_page));
        let cache_root = store.cache_dir(&project_id).join("source-pages");
        self.source_page_error = None;
        self.start_source_page_renderer(pdf_path, cache_root, target_page - 1, bbox, window, cx);
        cx.notify();
    }

    fn close_source_page(&mut self, cx: &mut Context<Self>) {
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        cx.notify();
    }

    fn source_page_go(&mut self, delta: isize, cx: &mut Context<Self>) {
        let Some((page_index, page_count)) = self
            .source_page
            .as_ref()
            .map(|state| (state.page_index, state.page_count))
        else {
            return;
        };
        if page_count == 0 {
            return;
        }
        let next =
            (page_index as isize + delta).clamp(0, page_count.saturating_sub(1) as isize) as usize;
        let bbox = self.source_page_bbox(next + 1);
        if let Some(state) = &mut self.source_page {
            state.request_page(next, bbox);
        }
        cx.notify();
    }

    fn version_page_bbox(
        &self,
        project_id: &ProjectId,
        version_id: Option<&VersionId>,
        page: usize,
    ) -> Option<[f32; 4]> {
        let store = self.store.as_ref()?;
        let version_id = version_id?;
        let map = store.load_source_map(project_id, version_id).ok()?;
        map.groups
            .iter()
            .find(|group| group.page == page)?
            .blocks
            .iter()
            .find_map(|block| block.bbox)
            .map(|bbox| bbox.0)
    }

    fn task_workspace_version_id(&self) -> Option<VersionId> {
        self.task_workspace.as_ref()?.snapshot.version_id.clone()
    }

    fn task_workspace_pdf(
        &self,
        project_id: &ProjectId,
        version_id: Option<&VersionId>,
    ) -> Option<(PathBuf, PathBuf)> {
        let store = self.store.as_ref()?;
        let project = store.load_project(project_id).ok()?;
        let mut pdf = None;
        if let Some(version_id) = version_id
            && let Ok(map) = store.load_source_map(project_id, version_id)
            && let Some(path) = map.pdf_path
            && path.is_file()
        {
            pdf = Some(path);
        }
        if pdf.is_none() {
            let path = project.source_path().to_path_buf();
            if path.is_file() && SourceKind::from_path(&path) == Some(SourceKind::Pdf) {
                pdf = Some(path);
            }
        }
        pdf.map(|path| (path, store.cache_dir(project_id).join("source-pages")))
    }

    fn open_task_workspace(
        &mut self,
        project_id: ProjectId,
        task_id: TaskId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用，无法打开任务".to_string());
            cx.notify();
            return;
        };
        self.draft_open_seq = self.draft_open_seq.wrapping_add(1);
        self.task_open_seq = self.task_open_seq.wrapping_add(1);
        let seq = self.task_open_seq;
        self.notice = Some("正在打开任务…".to_string());
        cx.notify();
        let this = cx.entity().downgrade();
        let job_project_id = project_id.clone();
        let job_task_id = task_id.clone();
        cx.spawn_in(window, async move |_this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let snapshot = load_workspace_snapshot(&store, &job_project_id, &job_task_id)?;
                    let draft_fingerprint = if snapshot.has_version_draft {
                        let mut cache = std::collections::HashMap::new();
                        project_draft_fingerprint(&store, &job_project_id, &mut cache)
                    } else {
                        None
                    };
                    Some((snapshot, draft_fingerprint))
                })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.task_open_seq != seq {
                    return;
                }
                let Some((snapshot, draft_fingerprint)) = result else {
                    this.notice = Some("读取任务失败".to_string());
                    cx.notify();
                    return;
                };
                if let Some(fingerprint) = draft_fingerprint {
                    this.draft_cache.insert(project_id.clone(), fingerprint);
                }
                this.finish_open_task_workspace(project_id, task_id, snapshot, window, cx);
            });
        })
        .detach();
    }

    fn finish_open_task_workspace(
        &mut self,
        project_id: ProjectId,
        task_id: TaskId,
        snapshot: WorkspaceSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.draft.is_some() && !self.leave_workspace(window, cx) {
            return;
        }
        let status = snapshot.task.status;
        let tab = if status.is_active() {
            ReviewTab::Source
        } else {
            ReviewTab::Issues
        };
        let live_page = snapshot
            .translated_preview
            .as_ref()
            .and_then(|preview| preview.live_page)
            .filter(|page| *page > 0);
        let first_page = if status == ebookcraft_core::TaskStatus::Succeeded {
            snapshot
                .issues
                .iter()
                .find(|issue| issue.page > 0)
                .map(|issue| issue.page)
                .or_else(|| {
                    snapshot
                        .source_map
                        .as_ref()
                        .and_then(|map| map.groups.first().map(|group| group.page))
                })
                .unwrap_or(1)
        } else {
            snapshot
                .source_map
                .as_ref()
                .and_then(|map| map.groups.first().map(|group| group.page))
                .or(live_page)
                .unwrap_or(1)
        };
        let version_id = snapshot.version_id.clone();
        let retry_use_ocr_cache = snapshot.task.input.use_ocr_cache;
        let retry_ocr_tier =
            OcrTier::from_task_input(&snapshot.task.input.ocr_tier, &snapshot.task.input.model);
        let preview_reader = snapshot
            .translated_preview_dir
            .as_ref()
            .and_then(|dir| PreviewReader::open_dir(dir));
        if let Some(store) = self.store.clone() {
            self.seed_workspace_cache(&store, &project_id, &task_id, &snapshot);
        }
        self.task_workspace = Some(TaskWorkspaceState {
            project_id: project_id.clone(),
            task_id,
            tab,
            page: first_page,
            zoom: 100,
            compare: true,
            focus_line: None,
            retry_use_ocr_cache,
            retry_ocr_tier,
            snapshot,
            preview_reader,
            preview_page: 0,
        });
        self.sync_workspace_preview_to_page(first_page);
        self.selected = Some(project_id.clone());
        self.project_open = false;
        self.show_tasks = false;
        self.show_tools = false;
        self.show_settings = false;
        self.show_new_project = false;
        self.diff = None;
        self.export = None;
        if self.notice.as_deref() == Some("正在打开任务…") {
            self.notice = None;
        }
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        if let Some((pdf_path, cache_root)) =
            self.task_workspace_pdf(&project_id, version_id.as_ref())
        {
            let bbox = self.version_page_bbox(&project_id, version_id.as_ref(), first_page);
            self.start_source_page_renderer(
                pdf_path,
                cache_root,
                first_page.saturating_sub(1),
                bbox,
                window,
                cx,
            );
        }
        cx.notify();
    }

    fn seed_workspace_cache(
        &mut self,
        store: &Store,
        project_id: &ProjectId,
        task_id: &TaskId,
        snapshot: &WorkspaceSnapshot,
    ) {
        let version = snapshot
            .version_id
            .as_ref()
            .and_then(|version_id| store.load_version(project_id, version_id).ok());
        let translation_mode = store
            .load_project(project_id)
            .ok()
            .map(|project| project.translation.mode);
        let succeeded = snapshot.task.status == ebookcraft_core::TaskStatus::Succeeded;
        let active = snapshot.task.status.is_active();
        self.workspace_cache = Some(WorkspaceSnapshotCache {
            project_id: project_id.clone(),
            task_id: task_id.clone(),
            task_status: snapshot.task.status,
            task_preview_dir: snapshot.task.artifacts.preview_dir.clone(),
            version_id: snapshot.version_id.clone(),
            version_draft_hash: version.as_ref().map(|version| version.draft_hash.clone()),
            version_stamp: snapshot.version_id.as_ref().and_then(|version_id| {
                file_stamp(&store.version_draft_path(project_id, version_id))
            }),
            source_map_stamp: snapshot.version_id.as_ref().and_then(|version_id| {
                file_stamp(&store.version_source_map_path(project_id, version_id))
            }),
            translation_mode,
            has_version_draft: snapshot.has_version_draft,
            markdown: snapshot.markdown.clone(),
            source_map: snapshot.source_map.clone(),
            blocks: snapshot.blocks.clone(),
            outline: snapshot.outline.clone(),
            issues: snapshot.issues.clone(),
            succeeded_preview: if succeeded && translation_mode.is_some_and(|mode| !mode.is_none())
            {
                snapshot.translated_preview.clone()
            } else {
                None
            },
            translated_preview_dir: snapshot.translated_preview_dir.clone(),
            live_preview_dir: snapshot.live_preview_dir.clone(),
            live_preview_stamp: snapshot.live_preview_stamp,
            live_preview: if active {
                snapshot.translated_preview.clone()
            } else {
                None
            },
        });
    }

    fn close_task_workspace(&mut self, cx: &mut Context<Self>) {
        self.task_workspace = None;
        self.workspace_cache = None;
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        self.show_tasks = true;
        self.show_settings = false;
        self.show_new_project = false;
        self.project_open = false;
        self.notice = None;
        self.load_projects();
        self.load_detail();
        cx.notify();
    }

    fn task_workspace_set_tab(&mut self, tab: ReviewTab, cx: &mut Context<Self>) {
        if let Some(workspace) = &mut self.task_workspace {
            workspace.tab = tab;
        }
        cx.notify();
    }

    fn task_workspace_go_page(&mut self, page: usize, cx: &mut Context<Self>) {
        let Some(project_id) = self
            .task_workspace
            .as_ref()
            .map(|workspace| workspace.project_id.clone())
        else {
            return;
        };
        let live_pages = self
            .task_workspace
            .as_ref()
            .and_then(|workspace| workspace.snapshot.translated_preview.as_ref())
            .and_then(|preview| preview.live_pages)
            .unwrap_or(0);
        let map_pages = self
            .task_workspace
            .as_ref()
            .and_then(|workspace| workspace.snapshot.source_map.as_ref())
            .map(|map| {
                let group_max = map.groups.iter().map(|group| group.page).max().unwrap_or(0);
                map.pages.max(group_max)
            })
            .unwrap_or(0);
        let page_count = self
            .source_page
            .as_ref()
            .map(|state| state.page_count)
            .unwrap_or(0)
            .max(map_pages)
            .max(live_pages);
        let target = if page_count > 0 {
            page.clamp(1, page_count)
        } else {
            page.max(1)
        };
        if let Some(workspace) = &mut self.task_workspace {
            workspace.page = target;
            workspace.focus_line = None;
        }
        self.sync_workspace_preview_to_page(target);
        let version_id = self.task_workspace_version_id();
        let bbox = self.version_page_bbox(&project_id, version_id.as_ref(), target);
        if let Some(state) = &mut self.source_page {
            state.request_page(target - 1, bbox);
        }
        cx.notify();
    }

    fn task_workspace_locate_issue(&mut self, page: usize, line: usize, cx: &mut Context<Self>) {
        let Some(project_id) = self
            .task_workspace
            .as_ref()
            .map(|workspace| workspace.project_id.clone())
        else {
            return;
        };
        if let Some(workspace) = &mut self.task_workspace {
            workspace.tab = ReviewTab::Source;
            if page > 0 {
                workspace.page = page;
                workspace.focus_line = None;
            } else {
                workspace.focus_line = Some(line);
            }
        }
        if page > 0 {
            self.sync_workspace_preview_to_page(page);
            let version_id = self.task_workspace_version_id();
            let bbox = self.version_page_bbox(&project_id, version_id.as_ref(), page);
            if let Some(state) = &mut self.source_page {
                state.request_page(page - 1, bbox);
            }
        }
        cx.notify();
    }

    fn task_workspace_goto_offset(&mut self, offset: usize, cx: &mut Context<Self>) {
        let Some((project_id, page, line)) = self.task_workspace.as_ref().map(|workspace| {
            let markdown = &workspace.snapshot.markdown;
            let mut clamped = offset.min(markdown.len());
            while clamped > 0 && !markdown.is_char_boundary(clamped) {
                clamped -= 1;
            }
            let page = workspace.snapshot.source_map.as_ref().map(|map| {
                let mapped = map_page_for_offset(map, clamped);
                if mapped > 0 {
                    mapped
                } else {
                    map.groups.first().map(|group| group.page).unwrap_or(1)
                }
            });
            let line = markdown[..clamped].matches('\n').count() + 1;
            (workspace.project_id.clone(), page, line)
        }) else {
            return;
        };
        if let Some(workspace) = &mut self.task_workspace {
            workspace.tab = ReviewTab::Source;
        }
        if let Some(page) = page {
            let version_id = self.task_workspace_version_id();
            let bbox = self.version_page_bbox(&project_id, version_id.as_ref(), page);
            if let Some(workspace) = &mut self.task_workspace {
                workspace.page = page;
                workspace.focus_line = None;
            }
            self.sync_workspace_preview_to_offset(offset);
            if let Some(state) = &mut self.source_page {
                state.request_page(page.saturating_sub(1), bbox);
            }
        } else {
            self.sync_workspace_preview_to_offset(offset);
            if let Some(workspace) = &mut self.task_workspace {
                workspace.focus_line = Some(line);
            }
        }
        cx.notify();
    }

    fn task_workspace_zoom(&mut self, delta: i32, cx: &mut Context<Self>) {
        if let Some(workspace) = &mut self.task_workspace {
            workspace.zoom = (workspace.zoom + delta).clamp(70, 160);
        }
        cx.notify();
    }

    fn task_workspace_toggle_compare(&mut self, cx: &mut Context<Self>) {
        if let Some(workspace) = &mut self.task_workspace {
            workspace.compare = !workspace.compare;
        }
        cx.notify();
    }

    fn open_export(
        &mut self,
        project_id: ProjectId,
        version_id: Option<VersionId>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用，无法导出".to_string());
            cx.notify();
            return;
        };
        let project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.notice = Some(format!("读取项目失败：{error}"));
                cx.notify();
                return;
            }
        };
        let version_id = version_id.or_else(|| project.current_version.clone());
        let file_name = safe_export_name(&project.name, "book");
        let existing_dir = self.export_dir_input.read(cx).value().to_string();
        let directory = if existing_dir.trim().is_empty() {
            self.workspace.join("exports")
        } else {
            PathBuf::from(existing_dir.trim().trim_matches('"'))
        };
        self.export_name_input
            .update(cx, |state, cx| state.set_value(file_name, window, cx));
        self.export_dir_input.update(cx, |state, cx| {
            state.set_value(directory.display().to_string(), window, cx)
        });
        self.cancel_open_export();
        self.selected = Some(project_id.clone());
        self.export = Some(ExportState {
            project_id,
            version_id,
            format: ExportFormat::Epub,
            busy: false,
            task_id: None,
            status: None,
            error: None,
        });
        self.show_settings = false;
        self.show_new_project = false;
        cx.notify();
    }

    fn cancel_open_export(&mut self) {
        self._export_poll = None;
        if let Some(export) = self.export.take()
            && export.busy
            && let Some(task_id) = export.task_id
        {
            let client = self.sidecar.client().clone();
            std::thread::spawn(move || {
                let _ = client.cancel(&task_id);
            });
        }
    }

    fn close_export(&mut self, cx: &mut Context<Self>) {
        self.cancel_open_export();
        cx.notify();
    }

    fn switch_export_format(
        &mut self,
        format: ExportFormat,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(export) = self.export.as_ref() else {
            return;
        };
        if export.busy || export.format == format {
            return;
        }
        let project_id = export.project_id.clone();
        let fallback = self
            .projects
            .iter()
            .find(|project| project.id() == &project_id)
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "book".to_string());
        let current = self.export_name_input.read(cx).value().to_string();
        let next_name = export_file_name(&current, &fallback, format.extension());
        self.export_name_input.update(cx, |state, cx| {
            state.set_value(next_name, window, cx);
        });
        if let Some(export) = &mut self.export {
            export.format = format;
            export.status = None;
            export.error = None;
        }
        cx.notify();
    }

    fn confirm_export(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(format) = self.export.as_ref().map(|state| state.format) else {
            return;
        };
        if self.export.as_ref().is_some_and(|state| state.busy) {
            return;
        }
        match format {
            ExportFormat::Epub => self.export_epub(window, cx),
            ExportFormat::Pdf | ExportFormat::Docx => {
                self.export_converted_document(format, window, cx)
            }
        }
    }

    fn finish_export_error(&mut self, error: String, cx: &mut Context<Self>) {
        if let Some(state) = &mut self.export {
            state.busy = false;
            state.task_id = None;
            state.status = None;
            state.error = Some(error);
            cx.notify();
        }
    }

    fn export_converted_document(
        &mut self,
        format: ExportFormat,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let outcome = (|| -> Result<(PathBuf, PathBuf, String, PathBuf), String> {
            let Some(state) = &self.export else {
                return Err("没有打开导出面板".to_string());
            };
            let Some(store) = self.store.as_ref() else {
                return Err("工作区不可用".to_string());
            };
            let project = store
                .load_project(&state.project_id)
                .map_err(|error| format!("读取项目失败：{error}"))?;
            let version_id = state
                .version_id
                .clone()
                .or_else(|| project.current_version.clone())
                .ok_or_else(|| "还没有可导出的版本，请先生成成书或版本快照".to_string())?;
            let source = store.version_draft_path(&state.project_id, &version_id);
            if !source.is_file() {
                return Err("当前版本还没有可导出的 Markdown 草稿".to_string());
            }
            let name_text = self.export_name_input.read(cx).value().to_string();
            let file_name = export_file_name(&name_text, &project.name, format.extension());
            let dir_text = self.export_dir_input.read(cx).value().to_string();
            let dir_text = dir_text.trim().trim_matches('"').trim();
            if dir_text.is_empty() {
                return Err("请填写保存目录".to_string());
            }
            let directory = PathBuf::from(dir_text);
            if !directory.is_absolute() {
                return Err("保存目录需要是绝对路径".to_string());
            }
            fs::create_dir_all(&directory).map_err(|error| format!("无法创建保存目录：{error}"))?;
            let destination = directory.join(&file_name);
            Ok((directory, destination, file_name, source))
        })();
        let (directory, destination, file_name, source) = match outcome {
            Ok(value) => value,
            Err(error) => {
                self.finish_export_error(error, cx);
                return;
            }
        };
        if let Some(error) = self.sidecar.error() {
            self.finish_export_error(error.to_string(), cx);
            return;
        }
        let settings = self.tool_settings_json(cx);
        let task_id = format!("tsk_export_{}", now_millis());
        let payload = serde_json::json!({
            "source": source.to_string_lossy(),
            "format": format.code(),
            "out": destination.to_string_lossy(),
            "settings": settings,
        });
        self.export_name_input.update(cx, |state, cx| {
            state.set_value(file_name, window, cx);
        });
        if let Some(state) = &mut self.export {
            state.busy = true;
            state.task_id = Some(task_id.clone());
            state.error = None;
            state.status = Some(format!("正在转换并导出 {}…", format.label()));
        }
        let client = self.sidecar.client().clone();
        let this = cx.entity().downgrade();
        let open_directory = directory.clone();
        let task = cx.spawn_in(window, async move |_this, cx| {
            let submitted = cx
                .background_executor()
                .spawn({
                    let client = client.clone();
                    let task_id = task_id.clone();
                    let payload = payload.clone();
                    async move { client.submit_tool(&task_id, "export-document", &payload, None) }
                })
                .await;
            if let Err(error) = submitted {
                let _ = this.update_in(cx, |this, _window, cx| {
                    this.finish_export_error(format!("提交导出任务失败：{error}"), cx);
                });
                return;
            }
            let mut errors = 0u32;
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(500))
                    .await;
                let result = cx
                    .background_executor()
                    .spawn({
                        let client = client.clone();
                        let task_id = task_id.clone();
                        async move { client.build(&task_id) }
                    })
                    .await;
                match result {
                    Ok(value) => {
                        errors = 0;
                        let status = value["status"].as_str().unwrap_or("running");
                        if status == "done" {
                            let output =
                                value["result"]["output"].as_str().unwrap_or("").to_string();
                            let detail =
                                value["result"]["detail"].as_str().unwrap_or("").to_string();
                            let _ = this.update_in(cx, |this, _window, cx| {
                                let alive = if let Some(state) = &mut this.export {
                                    state.busy = false;
                                    state.task_id = None;
                                    state.error = None;
                                    state.status = Some(if detail.trim().is_empty() {
                                        format!("已导出：{output}")
                                    } else {
                                        format!("已导出：{output}（{detail}）")
                                    });
                                    true
                                } else {
                                    false
                                };
                                if alive {
                                    open_path(&open_directory);
                                }
                                cx.notify();
                            });
                            break;
                        }
                        if status == "failed" || status == "canceled" {
                            let error = value["error"]
                                .as_str()
                                .unwrap_or(if status == "canceled" {
                                    "已取消"
                                } else {
                                    "导出失败"
                                })
                                .to_string();
                            let _ = this.update_in(cx, |this, _window, cx| {
                                this.finish_export_error(error, cx);
                            });
                            break;
                        }
                        let label = value["label"].as_str().unwrap_or("").trim().to_string();
                        if !label.is_empty() && label != "export-document" {
                            let alive = this
                                .update_in(cx, |this, _window, cx| {
                                    if let Some(state) = &mut this.export
                                        && state.busy
                                    {
                                        state.status = Some(format!("{label}…"));
                                        cx.notify();
                                        return true;
                                    }
                                    false
                                })
                                .unwrap_or(false);
                            if !alive {
                                break;
                            }
                        }
                    }
                    Err(error) => {
                        errors = errors.saturating_add(1);
                        if errors >= 6 {
                            let _ = this.update_in(cx, |this, _window, cx| {
                                this.finish_export_error(format!("导出任务连接失败：{error}"), cx);
                            });
                            break;
                        }
                    }
                }
            }
        });
        self._export_poll = Some(task);
        cx.notify();
    }

    fn pick_export_directory(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("选择导出目录".into()),
        });
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| match receiver.await {
            Ok(Ok(Some(paths))) => {
                if let Some(path) = paths.into_iter().next() {
                    let _ = this.update_in(cx, |this, window, cx| {
                        this.export_dir_input.update(cx, |state, cx| {
                            state.set_value(path.display().to_string(), window, cx)
                        });
                        cx.notify();
                    });
                }
            }
            Ok(Err(error)) => {
                let message = error.to_string();
                let _ = this.update_in(cx, |this, _window, cx| {
                    if let Some(export) = &mut this.export {
                        export.error = Some(format!("无法打开目录选择器：{message}"));
                    }
                    cx.notify();
                });
            }
            _ => {}
        })
        .detach();
    }

    fn export_epub(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let outcome = (|| -> Result<(PathBuf, PathBuf, String), String> {
            let Some(state) = &self.export else {
                return Err("没有打开导出面板".to_string());
            };
            let Some(store) = self.store.as_ref() else {
                return Err("工作区不可用".to_string());
            };
            let project = store
                .load_project(&state.project_id)
                .map_err(|error| format!("读取项目失败：{error}"))?;
            let version_id = state
                .version_id
                .clone()
                .or_else(|| project.current_version.clone())
                .ok_or_else(|| "还没有可导出的版本，请先重新生成 EPUB".to_string())?;
            let source = store.version_book_path(&state.project_id, &version_id);
            if !source.is_file() {
                return Err("当前版本还没有构建 EPUB，请先返回并重新生成。".to_string());
            }
            let name_text = self.export_name_input.read(cx).value().to_string();
            let file_name = export_file_name(&name_text, &project.name, "epub");
            let dir_text = self.export_dir_input.read(cx).value().to_string();
            let dir_text = dir_text.trim().trim_matches('"').trim();
            if dir_text.is_empty() {
                return Err("请填写保存目录".to_string());
            }
            let directory = PathBuf::from(dir_text);
            if !directory.is_absolute() {
                return Err("保存目录需要是绝对路径".to_string());
            }
            fs::create_dir_all(&directory).map_err(|error| format!("无法创建保存目录：{error}"))?;
            let destination = directory.join(&file_name);
            if destination != source {
                fs::copy(&source, &destination).map_err(|error| format!("导出失败：{error}"))?;
            }
            Ok((directory, destination, file_name))
        })();
        match outcome {
            Ok((directory, destination, file_name)) => {
                self.export_name_input
                    .update(cx, |state, cx| state.set_value(file_name, window, cx));
                if let Some(state) = &mut self.export {
                    state.error = None;
                    state.status = Some(format!("已导出：{}", destination.display()));
                }
                open_path(&directory);
            }
            Err(error) => {
                if let Some(state) = &mut self.export {
                    state.status = None;
                    state.error = Some(error);
                }
            }
        }
        cx.notify();
    }

    fn open_latest_version_diff(
        &mut self,
        project_id: ProjectId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.draft.as_ref().is_some_and(|draft| draft.dirty)
            && !self.save_draft(window, cx, false)
        {
            cx.notify();
            return;
        }
        let Some(store) = self.store.clone() else {
            self.set_draft_status("工作区不可用，无法查看版本".to_string());
            cx.notify();
            return;
        };
        let project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.set_draft_status(format!("读取项目失败：{error}"));
                cx.notify();
                return;
            }
        };
        let Some(version_id) = project.current_version.clone() else {
            self.set_draft_status("还没有可查看的版本快照".to_string());
            cx.notify();
            return;
        };
        self.open_diff(project_id, version_id, window, cx);
    }

    fn draft_preview_zoom(&mut self, delta: i32, cx: &mut Context<Self>) {
        if let Some(draft) = &mut self.draft {
            draft.preview_zoom = (draft.preview_zoom + delta).clamp(70, 150);
        }
        cx.notify();
    }

    fn draft_toggle_compare(&mut self, cx: &mut Context<Self>) {
        if let Some(draft) = &mut self.draft {
            draft.preview_compare = !draft.preview_compare;
        }
        cx.notify();
    }

    fn draft_preview_page(&mut self, delta: isize, cx: &mut Context<Self>) {
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        let translated_active = draft.translated_preview_matches
            && draft
                .translated_preview
                .as_ref()
                .is_some_and(|preview| !preview.blocks.is_empty());
        if translated_active && draft.preview_reader.is_some() {
            if let Some(draft) = self.draft.as_mut()
                && let Some(reader) = draft.preview_reader.as_mut()
            {
                if delta < 0 {
                    reader.prev_page();
                } else {
                    reader.next_page();
                }
            }
            cx.notify();
            return;
        }
        let cursor = draft.editor.read(cx).cursor();
        let (source_blocks, focus) = {
            let state = draft.editor.read(cx);
            let value = state.value();
            let text = value.as_ref();
            let blocks =
                if let Some(preview) = draft.translated_preview.as_ref().filter(|preview| {
                    draft.translated_preview_matches && !preview.blocks.is_empty()
                }) {
                    preview.blocks.clone()
                } else {
                    preview::preview_blocks(text)
                };
            let focus = preview_focus_candidate(text, cursor, draft.source_map.as_ref()).and_then(
                |candidate| {
                    blocks
                        .iter()
                        .position(|block| block.matches_candidate(&candidate))
                },
            );
            (blocks, focus)
        };
        let ranges = preview_block_ranges(&source_blocks);
        let total = ranges.len();
        if total == 0 {
            return;
        }
        let current = draft
            .preview_manual_page
            .or_else(|| {
                focus.and_then(|index| {
                    ranges
                        .iter()
                        .position(|(start, end)| index >= *start && index < *end)
                })
            })
            .unwrap_or(0)
            .min(total - 1);
        let next = if delta < 0 {
            current.saturating_sub(1)
        } else {
            (current + 1).min(total - 1)
        };
        if let Some(draft) = self.draft.as_mut() {
            draft.preview_manual_page = Some(next);
        }
        cx.notify();
    }

    fn draft_history(&mut self, redo: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(editor) = self.draft.as_ref().map(|draft| draft.editor.clone()) else {
            return;
        };
        editor.update(cx, |state, cx| state.focus(window, cx));
        if redo {
            window.dispatch_action(Box::new(gpui_kit::component::input::Redo), cx);
        } else {
            window.dispatch_action(Box::new(gpui_kit::component::input::Undo), cx);
        }
        self.refresh_draft_analysis(window, cx);
        cx.notify();
    }

    fn draft_find_next(&mut self, reverse: bool, cx: &mut Context<Self>) {
        let Some((editor, query)) = self.draft.as_ref().map(|draft| {
            (
                draft.editor.clone(),
                draft.find_input.read(cx).value().to_string(),
            )
        }) else {
            return;
        };
        if query.trim().is_empty() {
            return;
        }
        let mut found = false;
        editor.update(cx, |state, cx| {
            state.set_search_query(query, true, cx);
            let range = if reverse {
                state.previous_search_match(cx)
            } else {
                state.next_search_match(cx)
            };
            if let Some(range) = range {
                state.set_selected_range(range, cx);
                found = true;
            }
        });
        if let Some(draft) = &mut self.draft {
            draft.status = if found {
                "查找命中".to_string()
            } else {
                "没有匹配文字".to_string()
            };
        }
        cx.notify();
    }

    fn format_draft(
        &mut self,
        format: MarkdownFormat,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = self.draft.as_ref().map(|draft| draft.editor.clone()) else {
            return;
        };
        let (text, range) = {
            let state = editor.read(cx);
            (state.value().to_string(), state.selected_range())
        };
        let (replace_range, replacement, cursor) = match format {
            MarkdownFormat::Bold => wrap_selection(&text, range, "**", "**"),
            MarkdownFormat::Italic => wrap_selection(&text, range, "*", "*"),
            MarkdownFormat::Heading => prefix_line(&text, range.start, "## "),
            MarkdownFormat::Quote => prefix_line(&text, range.start, "> "),
            MarkdownFormat::Link => wrap_selection(&text, range, "[", "](https://)"),
            MarkdownFormat::Image => wrap_selection(&text, range, "![", "](images/)"),
        };
        editor.update(cx, |state, cx| {
            state.replace_text_in_range(Some(replace_range), &replacement, window, cx);
            state.set_selected_range(cursor..cursor, cx);
            state.focus(window, cx);
        });
        self.refresh_draft_analysis(window, cx);
        cx.notify();
    }

    fn save_draft_version(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.draft.is_none() {
            return;
        }
        if !self.save_draft(window, cx, false) {
            cx.notify();
            return;
        }
        let Some(project_id) = self.draft.as_ref().map(|draft| draft.project_id.clone()) else {
            return;
        };
        let Some(store) = self.store.clone() else {
            self.set_draft_status("工作区不可用".to_string());
            cx.notify();
            return;
        };
        let mut project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.set_draft_status(format!("读取项目失败：{error}"));
                cx.notify();
                return;
            }
        };
        match store.snapshot_project_draft(&mut project, VersionKind::ManualSave, "编辑器保存")
        {
            Ok(version) => {
                let id = short_id(version.id().as_str());
                self.set_draft_status(format!("已保存版本 {id}"));
                self.notice = Some(format!("已创建版本 {id}"));
                self.selected = Some(project_id);
                self.load_projects();
                self.load_detail();
            }
            Err(error) => {
                self.set_draft_status(format!("创建版本失败：{error}"));
            }
        }
        cx.notify();
    }

    fn reanchor_draft_source_map(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((project_id, map, source_version, new_markdown)) =
            self.draft.as_ref().and_then(|draft| {
                draft.source_map.clone().map(|map| {
                    (
                        draft.project_id.clone(),
                        map,
                        draft.source_version.clone(),
                        draft.editor.read(cx).value().to_string(),
                    )
                })
            })
        else {
            self.notice = Some("当前草稿没有可重算的源页映射".to_string());
            cx.notify();
            return;
        };
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用，无法重算源页映射".to_string());
            cx.notify();
            return;
        };
        if !self.save_draft(window, cx, false) {
            cx.notify();
            return;
        }
        let old_markdown = source_version
            .as_ref()
            .and_then(|version_id| store.load_version(&project_id, version_id).ok())
            .and_then(|version| store.read_version_draft(&version).ok())
            .unwrap_or_else(|| new_markdown.clone());
        let (mut next_map, stats) =
            ebookcraft_core::source_map::reanchor_map(&map, &old_markdown, &new_markdown);
        let mut project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.notice = Some(format!("读取项目失败：{error}"));
                cx.notify();
                return;
            }
        };
        let current = project
            .current_version
            .as_ref()
            .and_then(|version_id| store.load_version(&project_id, version_id).ok());
        let current_matches = current.as_ref().is_some_and(|version| {
            store
                .read_version_draft(version)
                .map(|draft| draft == new_markdown)
                .unwrap_or(false)
        });
        let (version, created) = if current_matches {
            let Some(version) = current else {
                self.notice = Some("读取当前版本失败".to_string());
                cx.notify();
                return;
            };
            (version, false)
        } else {
            match store.snapshot_project_draft(
                &mut project,
                VersionKind::ManualSave,
                "重算原页映射",
            ) {
                Ok(version) => (version, true),
                Err(error) => {
                    self.notice = Some(format!("保存版本失败：{error}"));
                    cx.notify();
                    return;
                }
            }
        };
        next_map.markdown_path = Some(store.version_draft_path(&project_id, version.id()));
        match store.save_source_map(&version, &next_map) {
            Ok(issues) => {
                let errors = issues
                    .iter()
                    .filter(|issue| {
                        issue.severity == ebookcraft_core::source_map::IssueSeverity::Error
                    })
                    .count();
                if let Some(draft) = &mut self.draft {
                    draft.source_map = Some(next_map);
                    draft.source_version = Some(version.id().clone());
                    draft.current_version = Some(version.id().clone());
                    draft.source_stale = false;
                    draft.dirty = false;
                    draft.status = "原页映射已重算".to_string();
                }
                self.refresh_draft_analysis(window, cx);
                self.selected = Some(project_id);
                self.load_projects();
                self.load_detail();
                let suffix = if created { "，已保存版本" } else { "" };
                self.notice = Some(if errors > 0 {
                    format!(
                        "原页映射已重算（{} 块，{} 块移动），仍有 {} 个映射问题需检查{}",
                        stats.blocks, stats.moved, errors, suffix
                    )
                } else {
                    format!(
                        "原页映射已重算：{} 块，{} 块移动，{} 行有改动{}",
                        stats.blocks, stats.moved, stats.changed_lines, suffix
                    )
                });
            }
            Err(error) => {
                self.notice = Some(format!("保存源页映射失败：{error}"));
            }
        }
        cx.notify();
    }

    fn close_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let dirty = self.draft.as_ref().is_some_and(|draft| draft.dirty);
        if dirty && !self.save_draft(window, cx, false) {
            cx.notify();
            return;
        }
        if dirty {
            self.notice = Some("草稿已自动保存".to_string());
        }
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        self.draft = None;
        if self.task_workspace.is_some() {
            self.show_tasks = false;
            self.project_open = false;
            self.sync_task_workspace();
            let target = self.task_workspace.as_ref().map(|ws| {
                (
                    ws.project_id.clone(),
                    ws.snapshot.version_id.clone(),
                    ws.page.max(1),
                )
            });
            if let Some((project_id, version_id, page)) = target
                && let Some((pdf_path, cache_root)) =
                    self.task_workspace_pdf(&project_id, version_id.as_ref())
            {
                let bbox = self.version_page_bbox(&project_id, version_id.as_ref(), page);
                self.start_source_page_renderer(
                    pdf_path,
                    cache_root,
                    page.saturating_sub(1),
                    bbox,
                    window,
                    cx,
                );
            }
        } else {
            self.project_open = true;
        }
        self.load_projects();
        self.load_detail();
        cx.notify();
    }

    fn set_draft_status(&mut self, status: String) {
        if let Some(draft) = &mut self.draft {
            draft.status = status;
        }
    }

    fn open_diff(
        &mut self,
        project_id: ProjectId,
        version_id: VersionId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用，无法查看版本差异".to_string());
            cx.notify();
            return;
        };
        let version = match store.load_version(&project_id, &version_id) {
            Ok(version) => version,
            Err(error) => {
                self.notice = Some(format!("读取版本失败：{error}"));
                cx.notify();
                return;
            }
        };
        self.draft_open_seq = self.draft_open_seq.wrapping_add(1);
        self.task_open_seq = self.task_open_seq.wrapping_add(1);
        self.diff = Some(DiffState {
            project_id: project_id.clone(),
            version,
            lines: Vec::new(),
            stats: DiffStats::default(),
            status: "正在比较版本…".to_string(),
            loading: true,
        });
        self.notice = None;
        cx.notify();
        let this = cx.entity().downgrade();
        let job_project_id = project_id.clone();
        let job_version_id = version_id.clone();
        let check_version_id = version_id;
        cx.spawn_in(window, async move |_this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let version = store
                        .load_version(&job_project_id, &job_version_id)
                        .map_err(|error| format!("读取版本失败：{error}"))?;
                    let old = store
                        .read_version_draft(&version)
                        .map_err(|error| format!("读取版本快照失败：{error}"))?;
                    let new = store
                        .read_project_draft(&job_project_id)
                        .map_err(|error| format!("读取工作草稿失败：{error}"))?;
                    let (lines, stats) = diff_lines(&old, &new);
                    Ok::<_, String>((version, lines, stats))
                })
                .await;
            let _ = this.update_in(cx, |this, _window, cx| {
                let Some(diff) = this.diff.as_mut() else {
                    return;
                };
                if diff.project_id != project_id || diff.version.id() != &check_version_id {
                    return;
                }
                match result {
                    Ok((version, lines, stats)) => {
                        diff.version = version;
                        diff.lines = lines;
                        diff.stats = stats;
                        diff.status =
                            format!("新增 {} 行 · 删除 {} 行", stats.added, stats.removed);
                        diff.loading = false;
                    }
                    Err(error) => {
                        diff.lines.clear();
                        diff.stats = DiffStats::default();
                        diff.status = error;
                        diff.loading = false;
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn close_diff(&mut self, cx: &mut Context<Self>) {
        self.diff = None;
        if self.draft.is_none() && self.task_workspace.is_none() {
            self.project_open = true;
        }
        self.load_projects();
        self.load_detail();
        cx.notify();
    }

    fn restore_diff_version(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((project_id, version, loading)) = self
            .diff
            .as_ref()
            .map(|diff| (diff.project_id.clone(), diff.version.clone(), diff.loading))
        else {
            return;
        };
        if loading {
            return;
        }
        let Some(store) = self.store.clone() else {
            self.set_diff_status("工作区不可用".to_string());
            cx.notify();
            return;
        };
        if let Some(diff) = &mut self.diff {
            diff.loading = true;
            diff.status = "正在恢复版本…".to_string();
        }
        cx.notify();
        let note = format!("恢复自 {}", short_id(version.id().as_str()));
        let source_id = short_id(version.id().as_str());
        let job_project_id = project_id.clone();
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    let mut project = store
                        .load_project(&job_project_id)
                        .map_err(|error| format!("读取项目失败：{error}"))?;
                    let restored = store
                        .restore_version(&mut project, &version, &note)
                        .map_err(|error| error.to_string())?;
                    Ok::<_, String>(restored)
                })
                .await;
            let _ = this.update_in(cx, |this, window, cx| match result {
                Ok(restored) => {
                    let restored_id = short_id(restored.id().as_str());
                    this.notice = Some(format!("已恢复版本 {source_id}，并创建版本 {restored_id}"));
                    this.diff = None;
                    this.selected = Some(project_id.clone());
                    this.load_projects();
                    this.load_detail();
                    let draft_open = this
                        .draft
                        .as_ref()
                        .is_some_and(|draft| draft.project_id == project_id);
                    if draft_open {
                        this.open_draft(project_id, window, cx);
                        this.set_draft_status(format!("已恢复版本 {source_id}"));
                        this.notice = None;
                    } else {
                        this.project_open = true;
                    }
                    cx.notify();
                }
                Err(error) => {
                    if let Some(diff) = this.diff.as_mut() {
                        diff.loading = false;
                        diff.status = format!("恢复失败：{error}");
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn set_diff_status(&mut self, status: String) {
        if let Some(diff) = &mut self.diff {
            diff.status = status;
        }
    }

    fn start_build(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Option<TaskId> {
        if self.build.is_some() {
            self.notice = Some("已有构建任务在运行".to_string());
            cx.notify();
            return None;
        }
        if self
            .produce
            .as_ref()
            .is_some_and(|produce| produce.task.status.is_active())
        {
            self.notice = Some("已有识别任务正在运行，请等待完成或先取消后再重新生成".to_string());
            cx.notify();
            return None;
        }
        if let Some(error) = self.sidecar.error() {
            self.notice = Some(error.to_string());
            cx.notify();
            return None;
        }
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用".to_string());
            cx.notify();
            return None;
        };
        let Some(project_id) = self.selected.clone() else {
            self.notice = Some("请先选择项目".to_string());
            cx.notify();
            return None;
        };
        let mut project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.notice = Some(format!("读取项目失败：{error}"));
                cx.notify();
                return None;
            }
        };
        let last_translation = project.translation.clone();
        let last_book = project.book.clone();
        let draft_active = self
            .draft
            .as_ref()
            .is_some_and(|draft| draft.project_id == project_id);
        let translation = if draft_active {
            self.translation_settings(cx)
        } else {
            project.translation.clone()
        };
        let book_settings = if draft_active {
            self.book_settings(cx)
        } else {
            project.book.clone()
        };
        let ai_config = self.ai_config_json(cx);
        if let Err(message) = validate_translation_settings(&translation, ai_config.as_ref()) {
            self.notice = Some(message);
            cx.notify();
            return None;
        }
        if let Err(error) = project.set_translation(translation.clone()) {
            self.notice = Some(format!("保存翻译设置失败：{error}"));
            cx.notify();
            return None;
        }
        if let Err(error) = project.set_book_settings(book_settings) {
            self.notice = Some(format!("保存书籍设置失败：{error}"));
            cx.notify();
            return None;
        }
        if project.translation != last_translation || project.book != last_book {
            project.touch(now_millis());
            if let Err(error) = store.save_project(&project) {
                self.notice = Some(format!("保存项目设置失败：{error}"));
                cx.notify();
                return None;
            }
        }
        let version = match store.ensure_version_from_draft(&mut project, "构建前保存") {
            Ok(version) => version,
            Err(error) => {
                self.notice = Some(format!("保存构建版本失败：{error}"));
                cx.notify();
                return None;
            }
        };
        let now = now_millis();
        let mut task = Task::new(
            project_id.clone(),
            TaskKind::Rebuild,
            TaskInput::new(project.source_path().to_path_buf()).with_version(version.id().clone()),
            now,
        );
        if let Err(error) = store.save_task(&task) {
            self.notice = Some(format!("保存任务失败：{error}"));
            cx.notify();
            return None;
        }
        let _ = store.append_task_event(&task, TaskEvent::Created);
        if let Err(error) = task.start(now) {
            self.notice = Some(format!("启动任务失败：{error}"));
            cx.notify();
            return None;
        }
        if let Err(error) = store.save_task(&task) {
            self.notice = Some(format!("保存任务失败：{error}"));
            cx.notify();
            return None;
        }
        let _ = store.append_task_event(&task, TaskEvent::Started);

        let output_dir = store
            .cache_dir(&project_id)
            .join("builds")
            .join(version.id().as_str());
        if let Err(error) = fs::create_dir_all(&output_dir) {
            let message = format!("创建构建目录失败：{error}");
            let _ = task.fail(now, message.clone());
            let _ = store.save_task(&task);
            let _ = store.append_task_event(
                &task,
                TaskEvent::Failed {
                    error: message.clone(),
                },
            );
            self.notice = Some(message);
            self.load_detail();
            cx.notify();
            return None;
        }

        let markdown_path = store.version_draft_path(&project_id, version.id());
        let task_id = task.id().clone();
        let translation_json = translation_request_json(&translation);
        let book_json = book_request_json(&project.book);
        let submitted = self.sidecar.client().submit_build(BuildRequest {
            task_id: task.id().as_str(),
            markdown_path: &markdown_path.to_string_lossy(),
            output_dir: &output_dir.to_string_lossy(),
            title: &project.name,
            author: &project.author,
            language: &project.language,
            ai_config: ai_config.as_ref(),
            translation: translation_json.as_ref(),
            book: book_json.as_ref(),
        });
        match submitted {
            Ok(_) => {
                self.build = Some(BuildState {
                    project_id: project_id.clone(),
                    version,
                    task,
                    started_at: now,
                    errors: 0,
                    long_running: translation.needs_ai(),
                    progress: None,
                });
                self.build_outcome = self
                    .build_outcome
                    .take()
                    .filter(|outcome| outcome.project_id != project_id);
                self.notice = None;
                self._build_poll = Some(self.spawn_build_poll(window, cx));
                self.load_projects();
                self.load_detail();
                cx.notify();
                Some(task_id)
            }
            Err(error) => {
                let _ = task.fail(now, error.clone());
                let _ = store.save_task(&task);
                let _ = store.append_task_event(
                    &task,
                    TaskEvent::Failed {
                        error: error.clone(),
                    },
                );
                self.notice = Some(format!("提交构建失败：{error}"));
                self.load_detail();
                cx.notify();
                None
            }
        }
    }

    fn cancel_build(&mut self, cx: &mut Context<Self>) {
        let Some(task_id) = self
            .build
            .as_ref()
            .map(|build| build.task.id().as_str().to_string())
        else {
            return;
        };
        let client = self.sidecar.client().clone();
        cx.background_executor()
            .spawn(async move {
                let _ = client.cancel(&task_id);
            })
            .detach();
        if let Some(build) = &mut self.build {
            build.task.stage = "cancelling".to_string();
            build.task.label = "取消中".to_string();
        }
        cx.notify();
    }

    /// Re-queue a failed/interrupted/canceled task as a new child task. History
    /// stays append-only; the new task is linked through `parent`.
    fn retry_task(
        &mut self,
        project_id: ProjectId,
        task_id: TaskId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<TaskId> {
        self.retry_task_with_options(project_id, task_id, None, None, window, cx)
    }

    fn retry_task_with_options(
        &mut self,
        project_id: ProjectId,
        task_id: TaskId,
        use_ocr_cache: Option<bool>,
        ocr_tier: Option<OcrTier>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<TaskId> {
        if let Some(error) = self.sidecar.error() {
            self.notice = Some(error.to_string());
            cx.notify();
            return None;
        }
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用，无法重试任务".to_string());
            cx.notify();
            return None;
        };
        let original = match store.load_task(&project_id, &task_id) {
            Ok(task) => task,
            Err(error) => {
                self.notice = Some(format!("读取任务失败：{error}"));
                cx.notify();
                return None;
            }
        };
        if original.kind == TaskKind::Extract && self.produce.is_some() {
            self.notice = Some("已有书稿提取任务在运行，请先等待或取消".to_string());
            cx.notify();
            return None;
        }
        if original.kind == TaskKind::Rebuild && self.build.is_some() {
            self.notice = Some("已有构建任务在运行，请先等待或取消".to_string());
            cx.notify();
            return None;
        }
        if original.kind == TaskKind::Export {
            self.notice = Some("暂不支持重试导出任务".to_string());
            cx.notify();
            return None;
        }
        let project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.notice = Some(format!("读取项目失败：{error}"));
                cx.notify();
                return None;
            }
        };
        let now = now_millis();
        let mut task = match store.retry_task_with(&project_id, &task_id, now, |task| {
            if task.kind == TaskKind::Extract {
                if let Some(use_ocr_cache) = use_ocr_cache {
                    task.input.use_ocr_cache = use_ocr_cache;
                }
                if let Some(ocr_tier) = ocr_tier {
                    task.input.ocr_tier = ocr_tier.value().to_string();
                    task.input.model = ocr_tier.model().to_string();
                }
            }
        }) {
            Ok(task) => task,
            Err(error) => {
                self.notice = Some(format!("无法重试任务：{error}"));
                cx.notify();
                return None;
            }
        };
        let new_task_id = task.id().clone();
        let result = match original.kind {
            TaskKind::Extract => {
                self.submit_retried_extract(&store, &project, &mut task, now, window, cx)
            }
            TaskKind::Rebuild => {
                self.submit_retried_build(&store, &project, &mut task, now, window, cx)
            }
            TaskKind::Export => unreachable!("export retries are rejected above"),
        };
        if let Err(error) = result {
            mark_task_failed(&store, &mut task, now, &error);
            self.notice = Some(format!("重试任务失败：{error}"));
            self.load_projects();
            self.load_detail();
            cx.notify();
            return Some(new_task_id);
        }
        self.selected = Some(project_id);
        self.load_projects();
        self.load_detail();
        cx.notify();
        Some(new_task_id)
    }

    fn submit_retried_extract(
        &mut self,
        store: &Store,
        project: &Project,
        task: &mut Task,
        now: i64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let translation = project.translation.clone();
        let ai_config = self.ai_config_json(cx);
        validate_translation_settings(&translation, ai_config.as_ref())?;
        let output_dir = store
            .cache_dir(project.id())
            .join("extracts")
            .join(task.id().as_str());
        fs::create_dir_all(&output_dir).map_err(|error| format!("创建任务目录失败：{error}"))?;
        task.start(now).map_err(|error| error.to_string())?;
        store
            .save_task(task)
            .map_err(|error| format!("保存任务失败：{error}"))?;
        let _ = store.append_task_event(task, TaskEvent::Started);
        let source = task.input.source.to_string_lossy().to_string();
        let pages = task.input.pages.clone();
        let output = output_dir.to_string_lossy().to_string();
        let ocr_cache_dir = store.cache_dir(project.id()).join("ocr");
        let ocr_cache_dir = ocr_cache_dir.to_string_lossy().to_string();
        let extract_mode = extract_mode();
        let model = if task.input.model.trim().is_empty() {
            "pipeline".to_string()
        } else {
            task.input.model.clone()
        };
        let ocr_tier = task.input.ocr_tier.clone();
        let translation_json = translation_request_json(&translation);
        let book_json = book_request_json(&project.book);
        self.sidecar
            .client()
            .submit_extract(ExtractRequest {
                task_id: task.id().as_str(),
                source: &source,
                output_dir: &output,
                ocr_cache_dir: &ocr_cache_dir,
                title: &project.name,
                author: &project.author,
                language: &project.language,
                pages: &pages,
                password: "",
                model: &model,
                ocr_tier: &ocr_tier,
                extract_mode: &extract_mode,
                use_ocr_cache: task.input.use_ocr_cache,
                ai_config: ai_config.as_ref(),
                translation: translation_json.as_ref(),
                book: book_json.as_ref(),
            })
            .map_err(|error| format!("提交书稿提取任务失败：{error}"))?;
        self.produce = Some(ProduceState {
            project_id: project.id().clone(),
            task: task.clone(),
            started_at: now,
            errors: 0,
            long_running: translation.needs_ai(),
            progress: None,
        });
        self.notice = Some("已重新提交书稿提取任务".to_string());
        self._produce_poll = Some(self.spawn_produce_poll(window, cx));
        Ok(())
    }

    fn submit_retried_build(
        &mut self,
        store: &Store,
        project: &Project,
        task: &mut Task,
        now: i64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let Some(version_id) = task.input.version.clone() else {
            return Err("原任务缺少版本号，无法重新构建".to_string());
        };
        let version = store
            .load_version(project.id(), &version_id)
            .map_err(|error| format!("读取版本失败：{error}"))?;
        let markdown_path = store.version_draft_path(project.id(), version.id());
        if !markdown_path.is_file() {
            return Err("版本草稿不存在，无法重新构建".to_string());
        }
        let translation = project.translation.clone();
        let ai_config = self.ai_config_json(cx);
        validate_translation_settings(&translation, ai_config.as_ref())?;
        let output_dir = store
            .cache_dir(project.id())
            .join("builds")
            .join(version.id().as_str());
        fs::create_dir_all(&output_dir).map_err(|error| format!("创建构建目录失败：{error}"))?;
        task.start(now).map_err(|error| error.to_string())?;
        store
            .save_task(task)
            .map_err(|error| format!("保存任务失败：{error}"))?;
        let _ = store.append_task_event(task, TaskEvent::Started);
        let translation_json = translation_request_json(&translation);
        let book_json = book_request_json(&project.book);
        self.sidecar
            .client()
            .submit_build(BuildRequest {
                task_id: task.id().as_str(),
                markdown_path: &markdown_path.to_string_lossy(),
                output_dir: &output_dir.to_string_lossy(),
                title: &project.name,
                author: &project.author,
                language: &project.language,
                ai_config: ai_config.as_ref(),
                translation: translation_json.as_ref(),
                book: book_json.as_ref(),
            })
            .map_err(|error| format!("提交构建失败：{error}"))?;
        self.build = Some(BuildState {
            project_id: project.id().clone(),
            version,
            task: task.clone(),
            started_at: now,
            errors: 0,
            long_running: translation.needs_ai(),
            progress: None,
        });
        self.build_outcome = self
            .build_outcome
            .take()
            .filter(|outcome| outcome.project_id != *project.id());
        self.notice = Some("已重新提交构建任务".to_string());
        self._build_poll = Some(self.spawn_build_poll(window, cx));
        Ok(())
    }

    fn spawn_build_poll(&self, window: &mut Window, cx: &mut Context<Self>) -> gpui_kit::Task<()> {
        let this = cx.entity().downgrade();
        let client = self.sidecar.client().clone();
        cx.spawn_in(window, async move |_this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(500))
                    .await;
                let Some(task_id) = this
                    .update_in(cx, |this, _window, cx| this.prepare_build_poll(cx))
                    .ok()
                    .flatten()
                else {
                    break;
                };
                let request_client = client.clone();
                let request_task_id = task_id.clone();
                let result = cx
                    .background_executor()
                    .spawn(async move { request_client.build(&request_task_id) })
                    .await;
                let keep = this
                    .update_in(cx, |this, _window, cx| {
                        this.apply_build_poll(&task_id, result, cx)
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
    }

    fn prepare_build_poll(&mut self, cx: &mut Context<Self>) -> Option<String> {
        let (project_id, mut task, started_at, long_running) =
            self.build.as_ref().map(|build| {
                (
                    build.project_id.clone(),
                    build.task.clone(),
                    build.started_at,
                    build.long_running,
                )
            })?;
        let now = now_millis();
        let timeout_ms = if long_running {
            24 * 60 * 60 * 1000
        } else {
            30 * 60 * 1000
        };
        if now.saturating_sub(started_at) > timeout_ms {
            let message = if long_running {
                "构建超时（24 小时）"
            } else {
                "构建超时（30 分钟）"
            };
            self.finish_build_failure(&project_id, &mut task, message, cx);
            return None;
        }
        Some(task.id().as_str().to_string())
    }

    fn apply_build_poll(
        &mut self,
        expected_task_id: &str,
        status: Result<serde_json::Value, String>,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some((project_id, version, mut task, errors, _long_running)) = self
            .build
            .as_ref()
            .filter(|build| build.task.id().as_str() == expected_task_id)
            .map(|build| {
                (
                    build.project_id.clone(),
                    build.version.clone(),
                    build.task.clone(),
                    build.errors,
                    build.long_running,
                )
            })
        else {
            return false;
        };
        let now = now_millis();

        let status = match status {
            Ok(status) => {
                if let Some(build) = &mut self.build {
                    build.errors = 0;
                }
                status
            }
            Err(error) => {
                let errors = errors.saturating_add(1);
                if let Some(build) = &mut self.build {
                    build.errors = errors;
                }
                if errors >= 6 {
                    return self.finish_build_failure(
                        &project_id,
                        &mut task,
                        &format!("连接 sidecar 失败：{error}"),
                        cx,
                    );
                }
                return true;
            }
        };

        let status_text = status["status"].as_str().unwrap_or("running");
        let stage = status["stage"].as_str().unwrap_or("building");
        let label = status["label"].as_str().unwrap_or("构建 EPUB");
        if status_text == "queued" || status_text == "running" {
            let task_id_obj = task.id().clone();
            let progress = status_progress(&status);
            if task.stage != stage || task.label != label {
                let _ = task.progress(stage, label);
                if let Some(store) = &self.store {
                    let _ = store.save_task(&task);
                }
                self.update_detail_task(&task);
                if let Some(build) = &mut self.build {
                    build.task = task;
                }
            }
            if let Some(build) = &mut self.build {
                build.progress = progress;
            }
            self.refresh_draft_live_preview(&project_id, version.id(), &task_id_obj, cx);
            self.refresh_workspace_live_preview(cx);
            // Keep elapsed timers and task-center progress moving during builds.
            cx.notify();
            return true;
        }

        if status_text == "failed" {
            let error = status["error"].as_str().unwrap_or("构建失败").to_string();
            return self.finish_build_failure(&project_id, &mut task, &error, cx);
        }
        if status_text == "canceled" {
            let store = self.store.clone();
            let _ = task.cancel(now);
            if let Some(store) = store {
                let _ = store.save_task(&task);
                let _ = store.append_task_event(&task, TaskEvent::Canceled);
            }
            self.build = None;
            self.refresh_draft_translated_preview(&project_id, version.id(), cx);
            self.notice = Some("构建已取消".to_string());
            self.load_projects();
            self.load_detail();
            cx.notify();
            return false;
        }
        if status_text != "done" {
            return true;
        }

        let result = &status["result"];
        let Some(epub_path) = result["epub"].as_str() else {
            return self.finish_build_failure(&project_id, &mut task, "EPUB 产物缺失", cx);
        };
        let Some(preview_dir) = result["previewDir"].as_str() else {
            return self.finish_build_failure(&project_id, &mut task, "预览目录缺失", cx);
        };
        let Some(preview_index) = result["previewIndex"].as_str() else {
            return self.finish_build_failure(&project_id, &mut task, "预览入口缺失", cx);
        };
        let chapters = result["chapters"].as_u64().unwrap_or(0) as usize;
        let images = result["images"].as_u64().unwrap_or(0) as usize;
        let warnings = result["warnings"]
            .as_array()
            .map(|items| items.len())
            .unwrap_or(0);
        let detail = result["buildDetail"].as_str().unwrap_or("").to_string();
        let Some(store) = self.store.clone() else {
            return self.finish_build_failure(&project_id, &mut task, "工作区不可用", cx);
        };
        if let Err(error) = store.copy_version_book(&version, Path::new(epub_path)) {
            return self.finish_build_failure(
                &project_id,
                &mut task,
                &format!("写入版本 EPUB 失败：{error}"),
                cx,
            );
        }
        if let Some(toc) = result.get("toc").filter(|value| value.is_object())
            && let Err(error) = store.save_version_toc(&version, toc)
        {
            let _ = store.append_task_event(
                &task,
                TaskEvent::Log {
                    message: format!("写入导航结构失败：{error}"),
                },
            );
        }
        let book_path = store.version_book_path(&project_id, version.id());
        let artifacts = TaskArtifacts {
            markdown: Some(store.version_draft_path(&project_id, version.id())),
            epub: Some(book_path.clone()),
            preview_dir: Some(PathBuf::from(preview_dir)),
            version: Some(version.id().clone()),
            ..TaskArtifacts::default()
        };
        let summary = TaskSummary {
            chapters,
            images,
            warnings,
            ..TaskSummary::default()
        };
        let _ = task.succeed(now, artifacts, summary);
        let _ = store.save_task(&task);
        let _ = store.append_task_event(&task, TaskEvent::Succeeded);
        self.refresh_draft_outline(&store, &project_id, version.id(), cx);
        self.refresh_task_workspace_snapshot(&store, &project_id, task.id(), cx);
        self.refresh_draft_translated_preview(&project_id, version.id(), cx);
        self.build_outcome = Some(BuildOutcome {
            project_id: project_id.clone(),
            version_id: version.id().clone(),
            epub: book_path,
            preview_index: PathBuf::from(preview_index),
            chapters,
            images,
            warnings,
            detail,
        });
        self.build = None;
        self.notice = None;
        self.load_projects();
        self.load_detail();
        cx.notify();
        false
    }

    fn finish_build_failure(
        &mut self,
        project_id: &ProjectId,
        task: &mut Task,
        error: &str,
        cx: &mut Context<Self>,
    ) -> bool {
        let now = now_millis();
        let _ = task.fail(now, error);
        if let Some(store) = &self.store {
            let _ = store.save_task(task);
            let _ = store.append_task_event(
                task,
                TaskEvent::Failed {
                    error: error.to_string(),
                },
            );
        }
        let build_target = self
            .build
            .as_ref()
            .map(|build| (build.project_id.clone(), build.version.clone()));
        self.build = None;
        if let Some((build_project, version)) = build_target {
            self.refresh_draft_translated_preview(&build_project, version.id(), cx);
        }
        let _ = project_id;
        self.notice = Some(format!("构建失败：{error}"));
        self.load_projects();
        self.load_detail();
        cx.notify();
        false
    }

    fn live_task_progress(&self, task_id: &TaskId) -> Option<f32> {
        if let Some(produce) = self
            .produce
            .as_ref()
            .filter(|produce| produce.task.id() == task_id)
        {
            return produce.progress;
        }
        self.build
            .as_ref()
            .filter(|build| build.task.id() == task_id)
            .and_then(|build| build.progress)
    }

    fn update_detail_task(&mut self, task: &Task) {
        if let Some(detail) = &mut self.detail {
            if let Some(existing) = detail.tasks.iter_mut().find(|item| item.id() == task.id()) {
                *existing = task.clone();
            } else {
                detail.tasks.insert(0, task.clone());
            }
        }
    }
}

fn map_page_for_offset(map: &SourceMap, offset: usize) -> usize {
    let mut page = map.groups.first().map(|group| group.page).unwrap_or(0);
    let mut matched = false;
    for group in &map.groups {
        for block in &group.blocks {
            if block.md_start <= offset {
                page = if block.page > 0 {
                    block.page
                } else {
                    group.page
                };
                matched = true;
            } else {
                return if matched { page } else { 0 };
            }
        }
    }
    if matched { page } else { 0 }
}

fn parse_ai_review_issues(value: &serde_json::Value, map: Option<&SourceMap>) -> Vec<PublishIssue> {
    let mut issues = Vec::new();
    let Some(items) = value["issues"].as_array() else {
        return issues;
    };
    for item in items {
        let Some(title) = item["title"]
            .as_str()
            .map(str::trim)
            .filter(|title| !title.is_empty())
        else {
            continue;
        };
        let detail = item["detail"].as_str().unwrap_or("").trim();
        let offset = item["offset"].as_u64().unwrap_or(0) as usize;
        let line = item["line"].as_u64().unwrap_or(1).max(1) as usize;
        let level = if item["level"].as_str() == Some("info") {
            PublishIssueLevel::Info
        } else {
            PublishIssueLevel::Advice
        };
        issues.push(PublishIssue {
            level,
            title: title.to_string(),
            detail: if detail.is_empty() {
                title.to_string()
            } else {
                detail.to_string()
            },
            line,
            offset,
            page: map.map(|map| map_page_for_offset(map, offset)).unwrap_or(0),
        });
    }
    issues
}

fn build_ai_config_json(
    provider_id: &str,
    base_input: &str,
    model_input: &str,
    key_input: &str,
    thinking_enabled: bool,
) -> Option<serde_json::Value> {
    let id = provider_id.trim();
    if id.is_empty() {
        return None;
    }
    let preset = crate::ai_providers::ai_provider(id);
    let base_input = crate::ai_providers::normalize_ai_base(base_input);
    let base = if !base_input.is_empty() {
        base_input
    } else {
        preset.map(|item| item.base.to_string()).unwrap_or_default()
    };
    let model_input = model_input.trim();
    let model = if !model_input.is_empty() {
        model_input.to_string()
    } else {
        preset
            .map(|item| item.model.to_string())
            .unwrap_or_default()
    };
    let key = key_input.trim();
    let needs_key = preset.map(|item| item.needs_key).unwrap_or(false);
    if base.is_empty() || model.is_empty() {
        return None;
    }
    if needs_key && key.is_empty() {
        return None;
    }
    let name = preset.map(|item| item.label).unwrap_or(id);
    let supports_thinking = preset.map(|item| item.supports_thinking).unwrap_or(false);
    let thinking = supports_thinking && thinking_enabled;
    let mut config = serde_json::Map::new();
    config.insert("id".to_string(), serde_json::Value::String(id.to_string()));
    config.insert(
        "name".to_string(),
        serde_json::Value::String(name.to_string()),
    );
    config.insert("base".to_string(), serde_json::Value::String(base));
    config.insert("model".to_string(), serde_json::Value::String(model));
    config.insert("needsKey".to_string(), serde_json::Value::Bool(needs_key));
    config.insert(
        "supportsThinking".to_string(),
        serde_json::Value::Bool(supports_thinking),
    );
    config.insert("thinking".to_string(), serde_json::Value::Bool(thinking));
    if preset.is_some_and(|item| item.deepseek_compat) {
        config.insert(
            "compat".to_string(),
            serde_json::json!({ "thinkingFormat": "deepseek" }),
        );
    }
    if !key.is_empty() {
        config.insert(
            "key".to_string(),
            serde_json::Value::String(key.to_string()),
        );
    }
    Some(serde_json::Value::Object(config))
}

fn validate_translation_settings(
    settings: &TranslationSettings,
    ai_config: Option<&serde_json::Value>,
) -> Result<(), String> {
    settings.validate().map_err(|error| error.to_string())?;
    if settings.needs_ai() && ai_config.is_none() {
        return Err("翻译与对照需要先配置 AI：设置 → AI 出版检查与翻译".to_string());
    }
    Ok(())
}

fn book_request_json(settings: &BookSettings) -> Option<serde_json::Value> {
    if settings.is_default() {
        None
    } else {
        serde_json::to_value(settings).ok()
    }
}

fn translation_request_json(settings: &TranslationSettings) -> Option<serde_json::Value> {
    if settings.is_none() {
        None
    } else {
        serde_json::to_value(settings).ok()
    }
}

fn extract_mode() -> String {
    parse_extract_mode(std::env::var("EBOOKCRAFT_EXTRACT_MODE").ok().as_deref())
}

fn parse_extract_mode(value: Option<&str>) -> String {
    value
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| matches!(value.as_str(), "auto" | "native" | "mineru"))
        .unwrap_or_else(|| "auto".to_string())
}

fn export_file_name(name: &str, fallback: &str, extension: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|ch| {
            if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control()
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let base = cleaned.trim().trim_end_matches('.').trim();
    let base = if base.is_empty() { fallback } else { base };
    let lower = base.to_ascii_lowercase();
    let target_suffix = format!(".{}", extension.to_ascii_lowercase());
    if lower.ends_with(&target_suffix) {
        return base.to_string();
    }
    let stem = if lower.ends_with(".epub") {
        &base[..base.len() - 5]
    } else if lower.ends_with(".pdf") {
        &base[..base.len() - 4]
    } else if lower.ends_with(".docx") {
        &base[..base.len() - 5]
    } else {
        base
    };
    let stem = stem.trim_end_matches(['.', ' ']).trim();
    let stem = if stem.is_empty() { fallback } else { stem };
    format!("{stem}.{extension}")
}

fn safe_export_name(name: &str, fallback: &str) -> String {
    export_file_name(name, fallback, "epub")
}

fn mark_task_failed(store: &Store, task: &mut Task, now: i64, error: &str) {
    let _ = task.fail(now, error);
    let _ = store.save_task(task);
    let _ = store.append_task_event(
        task,
        TaskEvent::Failed {
            error: error.to_string(),
        },
    );
}

fn copy_extract_assets(source: &Path, destination: &Path) -> Result<usize, String> {
    fn walk(source: &Path, destination: &Path, copied: &mut usize) -> Result<(), String> {
        let entries =
            fs::read_dir(source).map_err(|error| format!("{}: {error}", source.display()))?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let file_type = entry.file_type().map_err(|error| error.to_string())?;
            let target = destination.join(entry.file_name());
            if file_type.is_dir() {
                walk(&entry.path(), &target, copied)?;
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let extension = entry
                .path()
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(
                extension.as_str(),
                "jpg" | "jpeg" | "png" | "gif" | "svg" | "webp" | "bmp"
            ) {
                continue;
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::copy(entry.path(), &target).map_err(|error| error.to_string())?;
            *copied += 1;
        }
        Ok(())
    }

    let mut copied = 0;
    walk(source, destination, &mut copied)?;
    Ok(copied)
}

fn workspace_fallback_preview_blocks(snapshot: &WorkspaceSnapshot) -> &[PreviewBlock] {
    snapshot
        .translated_preview
        .as_ref()
        .map(|preview| preview.blocks.as_slice())
        .filter(|blocks| !blocks.is_empty())
        .unwrap_or(snapshot.blocks.as_slice())
}

fn workspace_preview_page_count(snapshot: &WorkspaceSnapshot) -> usize {
    preview_block_ranges(workspace_fallback_preview_blocks(snapshot)).len()
}

fn version_draft_changed(store: &Store, project_id: &ProjectId, version: &Version) -> bool {
    match store.read_project_draft(project_id) {
        Ok(draft) => version.draft_hash != content_hash(&draft),
        Err(_) => false,
    }
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let metadata = fs::metadata(path).ok()?;
    Some(FileStamp {
        len: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

fn project_draft_fingerprint(
    store: &Store,
    project_id: &ProjectId,
    cache: &mut std::collections::HashMap<ProjectId, DraftFingerprint>,
) -> Option<DraftFingerprint> {
    let path = store.project_draft_path(project_id);
    let Some(stamp) = file_stamp(&path) else {
        cache.remove(project_id);
        return None;
    };
    if let Some(cached) = cache.get(project_id)
        && cached.stamp == stamp
    {
        return Some(cached.clone());
    }
    let draft = store.read_project_draft(project_id).ok()?;
    let fingerprint = DraftFingerprint {
        stamp,
        chars: text_stats(&draft).chars,
        hash: content_hash(&draft),
    };
    cache.insert(project_id.clone(), fingerprint.clone());
    Some(fingerprint)
}

fn task_review_for_cached(
    store: &Store,
    project_id: &ProjectId,
    task: &Task,
    cache: &mut std::collections::HashMap<TaskId, TaskReviewBase>,
    draft_hash: Option<&str>,
) -> TaskReview {
    let version_id = task
        .artifacts
        .version
        .clone()
        .or_else(|| task.input.version.clone());
    let Some(version_id) = version_id else {
        return TaskReview {
            needs_check: task.summary.unmatched > 0,
            ..TaskReview::default()
        };
    };
    let Ok(version) = store.load_version(project_id, &version_id) else {
        return TaskReview {
            needs_check: task.summary.unmatched > 0,
            ..TaskReview::default()
        };
    };
    let version_stamp = file_stamp(&store.version_draft_path(project_id, &version_id));
    let source_map_stamp = file_stamp(&store.version_source_map_path(project_id, &version_id));
    let cached = cache.get(task.id()).filter(|base| {
        base.version_id == version_id
            && base.version_draft_hash == version.draft_hash
            && base.version_stamp == version_stamp
            && base.source_map_stamp == source_map_stamp
    });
    let publish_count = if let Some(base) = cached {
        base.publish_count
    } else {
        let Some(markdown) = store.read_version_draft(&version).ok() else {
            return TaskReview {
                needs_check: task.summary.unmatched > 0,
                ..TaskReview::default()
            };
        };
        let map = store.load_source_map(project_id, &version_id).ok();
        let publish_count = publish_issues(&markdown, map.as_ref()).len();
        cache.insert(
            task.id().clone(),
            TaskReviewBase {
                version_id: version_id.clone(),
                version_draft_hash: version.draft_hash.clone(),
                version_stamp,
                source_map_stamp,
                publish_count,
            },
        );
        publish_count
    };
    let draft_changed = match draft_hash {
        Some(hash) => version.draft_hash != hash,
        None => version_draft_changed(store, project_id, &version),
    };
    TaskReview {
        publish_count,
        draft_changed,
        needs_check: publish_count > 0 || draft_changed || task.summary.unmatched > 0,
    }
}

#[cfg(test)]
fn task_review_for(store: &Store, project_id: &ProjectId, task: &Task) -> TaskReview {
    let mut cache = std::collections::HashMap::new();
    task_review_for_cached(store, project_id, task, &mut cache, None)
}

fn preview_dir_ready(dir: &Path) -> bool {
    dir.join("manifest.json").is_file()
}

fn live_preview_manifest_stamp(dir: &Path) -> Option<SystemTime> {
    fs::metadata(dir.join("manifest.json"))
        .ok()?
        .modified()
        .ok()
}

fn live_preview_dir_for_task(
    store: &Store,
    project_id: &ProjectId,
    task: &Task,
) -> Option<PathBuf> {
    let output_dir = match task.kind {
        TaskKind::Rebuild => {
            let version_id = task
                .artifacts
                .version
                .as_ref()
                .or(task.input.version.as_ref())?;
            store
                .cache_dir(project_id)
                .join("builds")
                .join(version_id.as_str())
        }
        TaskKind::Extract => store
            .cache_dir(project_id)
            .join("extracts")
            .join(task.id().as_str()),
        TaskKind::Export => return None,
    };
    Some(output_dir.join("live-preview").join(task.id().as_str()))
}

fn preview_dir_for_version(
    store: &Store,
    project_id: &ProjectId,
    version_id: &VersionId,
) -> Option<PathBuf> {
    let stable = store
        .cache_dir(project_id)
        .join("builds")
        .join(version_id.as_str())
        .join("build")
        .join("preview");
    if preview_dir_ready(&stable) {
        return Some(stable);
    }
    let mut tasks = store.list_tasks(project_id).ok()?.tasks;
    tasks.sort_by_key(|task| std::cmp::Reverse(task.created_at));
    for task in tasks {
        if task.status != ebookcraft_core::TaskStatus::Succeeded {
            continue;
        }
        let version = task
            .artifacts
            .version
            .as_ref()
            .or(task.input.version.as_ref());
        if version != Some(version_id) {
            continue;
        }
        if let Some(dir) = &task.artifacts.preview_dir
            && preview_dir_ready(dir)
        {
            return Some(dir.clone());
        }
    }
    None
}

fn succeeded_preview_bundle(
    store: &Store,
    project_id: &ProjectId,
    task: &Task,
    version_id: Option<&VersionId>,
    translation_mode: Option<TranslationMode>,
) -> (Option<PathBuf>, Option<HtmlPreview>) {
    if task.status != ebookcraft_core::TaskStatus::Succeeded
        || !translation_mode.is_some_and(|mode| !mode.is_none())
    {
        return (None, None);
    }
    let task_preview = task
        .artifacts
        .preview_dir
        .clone()
        .filter(|dir| preview_dir_ready(dir));
    let dir = task_preview.or_else(|| {
        version_id.and_then(|version_id| preview_dir_for_version(store, project_id, version_id))
    });
    let preview = dir
        .clone()
        .and_then(|dir| load_html_preview_dir(&dir, 40))
        .filter(|preview| preview_allowed_for_mode(preview, translation_mode));
    if preview.is_some() {
        (dir, preview)
    } else {
        (None, None)
    }
}

fn preview_allowed_for_mode(preview: &HtmlPreview, mode: Option<TranslationMode>) -> bool {
    match mode {
        Some(TranslationMode::Translated | TranslationMode::Script) => !preview.blocks.is_empty(),
        Some(TranslationMode::Stacked | TranslationMode::Side) => {
            preview.has_bilingual_pairs || preview.title_translation.is_some()
        }
        Some(TranslationMode::None) | None => {
            !preview.blocks.is_empty()
                && !preview.has_bilingual_pairs
                && preview.title_translation.is_none()
        }
    }
}

fn load_html_preview_dir(dir: &Path, max_blocks: usize) -> Option<HtmlPreview> {
    let manifest = fs::read_to_string(dir.join("manifest.json")).ok()?;
    let manifest: serde_json::Value = serde_json::from_str(&manifest).ok()?;
    let live_page = manifest
        .get("page")
        .and_then(serde_json::Value::as_u64)
        .filter(|page| *page > 0)
        .map(|page| page as usize);
    let live_pages = manifest
        .get("pages")
        .and_then(serde_json::Value::as_u64)
        .filter(|pages| *pages > 0)
        .map(|pages| pages as usize);
    let live_chapter = manifest
        .get("chapterTitle")
        .or_else(|| manifest.get("chapter"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_string);
    let files = manifest
        .get("chapters")?
        .as_array()?
        .iter()
        .filter_map(|chapter| chapter.get("file").and_then(|value| value.as_str()))
        .take(32)
        .collect::<Vec<_>>();
    if files.is_empty() {
        return None;
    }
    let mut merged = HtmlPreview {
        live_page,
        live_pages,
        live_chapter,
        ..HtmlPreview::default()
    };
    for file in files {
        if merged.blocks.len() >= max_blocks {
            break;
        }
        let Ok(html) = fs::read_to_string(dir.join(file)) else {
            continue;
        };
        let parsed = parse_html_preview(&html);
        if parsed.is_empty() {
            continue;
        }
        if parsed.pair_layout == PairLayout::Side {
            merged.pair_layout = PairLayout::Side;
        }
        if merged.title_translation.is_none() {
            merged.title_translation = parsed.title_translation;
        }
        merged.has_bilingual_pairs |= parsed.has_bilingual_pairs;
        merged.blocks.extend(parsed.blocks);
    }
    merged.blocks.truncate(max_blocks);
    if merged.is_empty() {
        None
    } else {
        Some(merged)
    }
}

fn load_project_bilingual_preview_bundle(
    store: &Store,
    project_id: &ProjectId,
    version_id: &VersionId,
) -> Option<(PathBuf, HtmlPreview)> {
    let project = store.load_project(project_id).ok()?;
    if project.translation.is_none() {
        return None;
    }
    let dir = preview_dir_for_version(store, project_id, version_id)?;
    let preview = load_html_preview_dir(&dir, 80)?;
    preview_allowed_for_mode(&preview, Some(project.translation.mode)).then_some((dir, preview))
}

#[cfg(test)]
fn load_project_bilingual_preview(
    store: &Store,
    project_id: &ProjectId,
    version_id: &VersionId,
) -> Option<HtmlPreview> {
    load_project_bilingual_preview_bundle(store, project_id, version_id).map(|(_, preview)| preview)
}

struct WorkspaceVersionData {
    markdown: String,
    source_map: Option<SourceMap>,
    blocks: Vec<PreviewBlock>,
    outline: Vec<OutlineRow>,
    issues: Vec<PublishIssue>,
    has_version_draft: bool,
}

fn load_workspace_version_data(
    store: &Store,
    project_id: &ProjectId,
    version_id: Option<&VersionId>,
    version: Option<&Version>,
) -> WorkspaceVersionData {
    let mut data = WorkspaceVersionData {
        markdown: String::new(),
        source_map: None,
        blocks: Vec::new(),
        outline: Vec::new(),
        issues: Vec::new(),
        has_version_draft: false,
    };
    if let Some(version_id) = version_id {
        if let Some(text) = version.and_then(|version| store.read_version_draft(version).ok()) {
            data.markdown = text;
            data.has_version_draft = true;
        }
        data.source_map = store.load_source_map(project_id, version_id).ok();
    }
    data.issues = publish_issues(&data.markdown, data.source_map.as_ref());
    data.blocks = preview::preview_blocks(&data.markdown);
    data.outline = version_id
        .and_then(|version_id| load_version_outline(store, project_id, version_id))
        .unwrap_or_else(|| outline_rows(&data.markdown));
    data
}

fn load_workspace_snapshot(
    store: &Store,
    project_id: &ProjectId,
    task_id: &TaskId,
) -> Option<WorkspaceSnapshot> {
    let task = store.load_task(project_id, task_id).ok()?;
    let version_id = task
        .artifacts
        .version
        .clone()
        .or_else(|| task.input.version.clone());
    let version = version_id
        .as_ref()
        .and_then(|version_id| store.load_version(project_id, version_id).ok());
    let data =
        load_workspace_version_data(store, project_id, version_id.as_ref(), version.as_ref());
    let has_version_draft = data.has_version_draft;
    let draft_changed = if has_version_draft {
        version
            .as_ref()
            .is_some_and(|version| version_draft_changed(store, project_id, version))
    } else {
        false
    };
    let translation_mode = store
        .load_project(project_id)
        .ok()
        .map(|project| project.translation.mode);
    let mut live_preview_dir = None;
    let mut live_preview_stamp = None;
    let (translated_preview_dir, translated_preview) = if task.status
        == ebookcraft_core::TaskStatus::Succeeded
        && translation_mode.is_some_and(|mode| !mode.is_none())
    {
        succeeded_preview_bundle(
            store,
            project_id,
            &task,
            version_id.as_ref(),
            translation_mode,
        )
    } else if task.status.is_active() {
        let dir = live_preview_dir_for_task(store, project_id, &task);
        live_preview_stamp = dir
            .as_ref()
            .and_then(|dir| live_preview_manifest_stamp(dir));
        let preview = dir
            .as_ref()
            .and_then(|dir| load_html_preview_dir(dir, 40))
            .filter(|preview| preview_allowed_for_mode(preview, translation_mode));
        live_preview_dir = dir;
        (None, preview)
    } else {
        (None, None)
    };
    Some(WorkspaceSnapshot {
        task,
        version_id,
        markdown: data.markdown,
        source_map: data.source_map,
        blocks: data.blocks,
        translated_preview,
        translated_preview_dir,
        live_preview_dir,
        live_preview_stamp,
        outline: data.outline,
        issues: data.issues,
        draft_changed,
        has_version_draft,
    })
}

fn load_draft_data(
    store: &Store,
    project_id: &ProjectId,
    fallback_current_version: Option<VersionId>,
) -> Result<LoadedDraftData, String> {
    let markdown = store
        .read_project_draft(project_id)
        .map_err(|error| format!("打开草稿失败：{error}"))?;
    let loaded_project = store.load_project(project_id).ok();
    let translation = loaded_project
        .as_ref()
        .map(|project| project.translation.clone())
        .unwrap_or_default();
    let book_settings = loaded_project
        .as_ref()
        .map(|project| project.book.clone())
        .unwrap_or_default();
    let translation_active = !translation.is_none();
    // Legacy drafts may still carry a UTF-8 BOM; strip it before the editor
    // so offsets and line checks see the real first character.
    let markdown = markdown
        .strip_prefix('\u{feff}')
        .unwrap_or(&markdown)
        .to_string();
    let content_hash = content_hash(&markdown);
    let scope = detect_scope(&markdown);
    let (rows, issues) = analyze_annotations(&markdown, scope);
    let current_version = loaded_project
        .as_ref()
        .and_then(|project| project.current_version.clone())
        .or(fallback_current_version);
    let (translated_preview, preview_reader) = if translation_active {
        match current_version.as_ref().and_then(|version_id| {
            load_project_bilingual_preview_bundle(store, project_id, version_id)
        }) {
            Some((dir, preview)) => {
                let reader = PreviewReader::open_dir(&dir);
                (Some(preview), reader)
            }
            None => (None, None),
        }
    } else {
        (None, None)
    };
    let translated_preview_hash = current_version.as_ref().and_then(|version_id| {
        store
            .load_version(project_id, version_id)
            .ok()
            .map(|version| version.draft_hash)
    });
    let translated_preview_matches = translated_preview.is_some()
        && translated_preview_hash.as_deref() == Some(content_hash.as_str());
    let mut source_version = current_version.clone();
    let mut source_map = source_version
        .as_ref()
        .and_then(|version_id| store.load_source_map(project_id, version_id).ok());
    if source_map.is_none() {
        source_version = None;
        if let Ok(scan) = store.list_versions(project_id) {
            for version in scan.versions {
                if let Ok(map) = store.load_source_map(project_id, version.id()) {
                    source_version = Some(version.id().clone());
                    source_map = Some(map);
                    break;
                }
            }
        }
    }
    let source_stale = source_map.is_some() && source_version != current_version;
    let outline = current_version
        .as_ref()
        .and_then(|version_id| load_version_outline(store, project_id, version_id))
        .or_else(|| {
            source_version
                .as_ref()
                .and_then(|version_id| load_version_outline(store, project_id, version_id))
        })
        .unwrap_or_else(|| outline_rows(&markdown));
    let publish = publish_issues(&markdown, source_map.as_ref());
    Ok(LoadedDraftData {
        markdown,
        content_hash,
        translation,
        book_settings,
        scope,
        rows,
        issues,
        publish_issues: publish,
        source_map,
        source_version,
        current_version,
        source_stale,
        outline,
        translated_preview,
        preview_reader,
        translated_preview_matches,
        translated_preview_hash,
    })
}

fn analyze_annotations(
    markdown: &str,
    scope: Scope,
) -> (Vec<AnnotationRow>, Vec<annotations::Issue>) {
    let markers = annotations::scan(markdown);
    let rows = markers
        .iter()
        .map(|marker| AnnotationRow {
            id: marker.id.clone(),
            label: marker.label.unwrap_or(0),
            excerpt: annotations::note_excerpt(markdown, marker, 56),
            chapter: marker.chapter.clone(),
            page: marker.page,
            offset: marker.sup_start,
        })
        .collect::<Vec<_>>();
    let issues = annotations::validate(markdown, scope);
    (rows, issues)
}

fn detect_scope(markdown: &str) -> Scope {
    let book = annotations::validate(markdown, Scope::Book);
    let chapter = annotations::validate(markdown, Scope::Chapter);
    if chapter.is_empty() && !book.is_empty() {
        Scope::Chapter
    } else {
        Scope::Book
    }
}

fn read_import_source(kind: SourceKind, path: &Path) -> Result<String, String> {
    let text = match kind {
        SourceKind::Markdown => fs::read_to_string(path)
            .map_err(|error| format!("读取 Markdown 失败（需要 UTF-8）：{error}"))?,
        SourceKind::Text => {
            let bytes = fs::read(path).map_err(|error| format!("读取 TXT 失败：{error}"))?;
            decode_text_bytes(&bytes)
        }
        other => return Err(format!("{} 请使用书稿提取流程", other.label())),
    };
    Ok(text.strip_prefix('\u{feff}').unwrap_or(&text).to_string())
}

pub(crate) fn run() {
    application()
        .with_assets(gpui_kit::assets::Assets)
        .run(|cx| {
            init(cx);
            gpui_kit::component::Theme::update(cx, |theme| {
                theme.colors.primary = GREEN.into();
                theme.colors.primary_hover = GREEN_HOVER.into();
                theme.colors.primary_active = GREEN_ACTIVE.into();
                theme.colors.primary_foreground = WHITE.into();
                theme.colors.button_primary = GREEN.into();
                theme.colors.button_primary_hover = GREEN_HOVER.into();
                theme.colors.button_primary_active = GREEN_ACTIVE.into();
                theme.colors.button_primary_foreground = WHITE.into();
                theme.colors.ring = GREEN.into();
                theme.colors.caret = GREEN.into();
                theme.colors.accent = GREEN_SOFT.into();
                theme.colors.accent_foreground = GREEN.into();
                theme.colors.border = LINE.into();
                theme.colors.background = CARD_BG.into();
                theme.colors.input = LINE.into();
                theme.radius = px(8.0);
            });
            open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        point(px(32.0), px(20.0)),
                        size(px(1360.0), px(860.0)),
                    ))),
                    titlebar: Some(TitlebarOptions {
                        title: Some("EbookCraft".into()),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                cx,
                |window, cx| {
                    let view = cx.new(|cx| Home::new(window, cx));
                    cx.new(|cx| gpui_kit::component::Root::new(view, window, cx))
                },
            )
            .detach_and_log_err(cx);
        });
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use ebookcraft_core::annotations::{self, Scope};
    use ebookcraft_core::{
        BookSettings, BookStyleSettings, CoverFit, CoverMode, CoverPalette, CoverSettings,
        HeadingAlign, ProjectId, SourceMap, Store, Task, TaskArtifacts, TaskId, TaskInput,
        TaskKind, TaskSummary, TranslationMode, TranslationSettings, now_millis,
    };

    use super::{
        BookLanguage, DraftTab, IssueOrigin, OcrTier, PairLayout, PreviewBlock, PublishIssue,
        PublishIssueLevel, ReviewTab, ScriptTarget, TaskFilter, TranslationTarget,
        analyze_annotations, book_request_json, build_ai_config_json, copy_extract_assets,
        detect_scope, export_file_name, load_draft_data, load_html_preview_dir,
        load_project_bilingual_preview, load_workspace_snapshot, map_page_for_offset,
        merge_review_issues, normalized_bbox_rect, outline_rows, page_block_boxes,
        parse_ai_review_issues, parse_extract_mode, preview_allowed_for_mode,
        produce_timeout_label, produce_timeout_ms, project_draft_fingerprint, read_import_source,
        repair_heading_levels, safe_export_name, status_progress, task_review_for,
        task_review_for_cached, translation_request_json, validate_translation_settings,
    };
    use crate::ui::preview_html::HtmlPreview;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "ebookcraft-app-{tag}-{}-{}",
                std::process::id(),
                now_millis()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn task_for(
        task_id: &str,
        project_id: &ProjectId,
        status: ebookcraft_core::TaskStatus,
    ) -> Task {
        let mut task = Task::new(
            project_id.clone(),
            TaskKind::Extract,
            TaskInput::new("D:\\书籍\\demo.pdf"),
            100,
        );
        match status {
            ebookcraft_core::TaskStatus::Queued => {}
            ebookcraft_core::TaskStatus::Running => task.start(110).unwrap(),
            ebookcraft_core::TaskStatus::Succeeded => {
                task.start(110).unwrap();
                task.succeed(200, TaskArtifacts::default(), TaskSummary::default())
                    .unwrap();
            }
            ebookcraft_core::TaskStatus::Failed => {
                task.start(110).unwrap();
                task.fail(200, format!("错误 {task_id}")).unwrap();
            }
            ebookcraft_core::TaskStatus::Canceled => task.cancel(200).unwrap(),
            ebookcraft_core::TaskStatus::Interrupted => {
                task.start(110).unwrap();
                task.interrupt(200).unwrap();
            }
        }
        task
    }

    #[test]
    fn extract_mode_defaults_to_auto_and_accepts_only_known_modes() {
        assert_eq!(parse_extract_mode(None), "auto");
        assert_eq!(parse_extract_mode(Some("  ")), "auto");
        assert_eq!(parse_extract_mode(Some(" NATIVE ")), "native");
        assert_eq!(parse_extract_mode(Some("MinerU")), "mineru");
        assert_eq!(parse_extract_mode(Some("auto")), "auto");
        assert_eq!(parse_extract_mode(Some("python")), "auto");
    }

    #[test]
    fn extraction_timeout_allows_uv_reader_sized_mineru_runs() {
        assert_eq!(
            produce_timeout_ms(false),
            4 * 60 * 60 * 1000 + 30 * 60 * 1000
        );
        assert_eq!(produce_timeout_ms(true), 24 * 60 * 60 * 1000);
        assert!(produce_timeout_label(false).contains("4"));
        assert!(produce_timeout_label(false).contains("30"));
        assert!(produce_timeout_label(true).contains("24"));
    }

    #[test]
    fn status_progress_parses_clamps_and_ignores_missing() {
        assert_eq!(
            status_progress(&serde_json::json!({ "progress": 42.5 })),
            Some(42.5)
        );
        assert_eq!(
            status_progress(&serde_json::json!({ "progress": 120 })),
            Some(100.0)
        );
        assert_eq!(
            status_progress(&serde_json::json!({ "progress": -5 })),
            Some(0.0)
        );
        assert_eq!(status_progress(&serde_json::json!({})), None);
        assert_eq!(
            status_progress(&serde_json::json!({ "progress": "45" })),
            None
        );
    }

    #[test]
    fn safe_export_name_replaces_reserved_characters_and_adds_extension() {
        assert_eq!(
            safe_export_name("纳兰词:卷一?*.epub", "book"),
            "纳兰词_卷一__.epub"
        );
        assert_eq!(safe_export_name("  ", "fallback"), "fallback.epub");
        assert_eq!(safe_export_name("书名", "fallback"), "书名.epub");
    }

    #[test]
    fn repair_heading_levels_normalizes_skips_and_preserves_code() {
        let source = "# 第一章\n\n### 跳级小节\n\n```md\n### 代码里的标题\n```\n\n#### 再跳一级\n\n## 正常二级\n";
        let (fixed, changed) = repair_heading_levels(source);
        assert_eq!(changed, 2);
        assert!(fixed.contains("# 第一章"));
        assert!(fixed.contains("## 跳级小节"));
        assert!(fixed.contains("```md\n### 代码里的标题\n```"));
        assert!(fixed.contains("### 再跳一级"));
        assert!(fixed.contains("## 正常二级"));
        let (again, changed_again) = repair_heading_levels(&fixed);
        assert_eq!(changed_again, 0);
        assert_eq!(again, fixed);
        let (first_h3, changed_first) = repair_heading_levels("### 开头\n");
        assert_eq!(changed_first, 1);
        assert_eq!(first_h3, "# 开头\n");
    }

    #[test]
    fn outline_rows_keep_heading_levels_and_byte_offsets() {
        let markdown = "# 卷一\n\n## 如梦令\n正文\n";
        let rows = outline_rows(markdown);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].level, 1);
        assert_eq!(rows[0].title, "卷一");
        assert_eq!(rows[0].offset, 0);
        assert_eq!(rows[1].level, 2);
        assert_eq!(rows[1].title, "如梦令");
        assert_eq!(rows[1].offset, markdown.find("## 如梦令").unwrap());
    }

    fn sample_issue(level: PublishIssueLevel, title: &str, line: usize) -> PublishIssue {
        PublishIssue {
            level,
            title: title.to_string(),
            detail: title.to_string(),
            line,
            offset: line * 10,
            page: 0,
        }
    }

    #[test]
    fn merge_review_issues_prefers_ai_and_skips_same_line_rules() {
        let ai = vec![sample_issue(PublishIssueLevel::Advice, "AI 发现", 5)];
        let rules = vec![
            sample_issue(PublishIssueLevel::Advice, "规则重复", 5),
            sample_issue(PublishIssueLevel::Info, "规则补充", 8),
            sample_issue(PublishIssueLevel::Advice, "规则更早", 2),
        ];
        let merged = merge_review_issues(&ai, &rules);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].issue.title, "规则更早");
        assert_eq!(merged[0].origin, IssueOrigin::Rule);
        assert_eq!(merged[1].issue.title, "AI 发现");
        assert_eq!(merged[1].origin, IssueOrigin::Ai);
        assert_eq!(merged[2].issue.title, "规则补充");
        assert_eq!(merged[2].origin, IssueOrigin::Rule);
    }

    #[test]
    fn parse_ai_review_issues_reads_level_location_and_ignores_empty_titles() {
        let value = serde_json::json!({
            "issues": [
                {
                    "level": "info",
                    "title": "引用可疑",
                    "detail": "第 5 行引用缺失",
                    "line": 5,
                    "offset": 42,
                },
                { "level": "advice", "title": "   ", "line": 9 },
                { "level": "advice", "title": "错字", "line": 3, "offset": 12 },
            ]
        });
        let issues = parse_ai_review_issues(&value, None);
        assert_eq!(issues.len(), 2);
        assert_eq!(issues[0].level, PublishIssueLevel::Info);
        assert_eq!(issues[0].title, "引用可疑");
        assert_eq!(issues[0].line, 5);
        assert_eq!(issues[0].offset, 42);
        assert_eq!(issues[1].level, PublishIssueLevel::Advice);
        assert_eq!(issues[1].title, "错字");
        assert_eq!(issues[1].detail, "错字");
    }

    #[test]
    fn enum_labels_models_and_task_filters_cover_all_variants() {
        assert_eq!(BookLanguage::Simplified.label(), "中文（简体）");
        assert_eq!(BookLanguage::Traditional.label(), "中文（繁体）");
        assert_eq!(BookLanguage::English.label(), "English");
        assert_eq!(BookLanguage::Simplified.code(), "zh-Hans");
        assert_eq!(BookLanguage::Traditional.code(), "zh-Hant");
        assert_eq!(BookLanguage::English.code(), "en");

        assert_eq!(OcrTier::Auto.label(), "自动");
        assert_eq!(OcrTier::Flash.label(), "极速");
        assert_eq!(OcrTier::Basic.label(), "快速");
        assert_eq!(OcrTier::Standard.label(), "标准");
        assert_eq!(OcrTier::Advanced.label(), "高精度");
        assert_eq!(OcrTier::Auto.value(), "auto");
        assert_eq!(OcrTier::Flash.value(), "flash");
        assert_eq!(OcrTier::Basic.value(), "basic");
        assert_eq!(OcrTier::Standard.value(), "standard");
        assert_eq!(OcrTier::Advanced.value(), "advanced");
        assert_eq!(OcrTier::Auto.model(), "vlm");
        assert_eq!(OcrTier::Flash.model(), "pipeline");
        assert_eq!(OcrTier::Basic.model(), "pipeline");
        assert_eq!(OcrTier::Standard.model(), "vlm");
        assert_eq!(OcrTier::Advanced.model(), "vlm");
        assert_eq!(OcrTier::from_value(" AUTO "), Some(OcrTier::Auto));
        assert_eq!(OcrTier::from_value(" BASIC "), Some(OcrTier::Basic));
        assert_eq!(OcrTier::from_value("unknown"), None);
        assert_eq!(OcrTier::from_task_input("", "pipeline"), OcrTier::Basic);
        assert_eq!(OcrTier::from_task_input("", "vlm"), OcrTier::Standard);
        assert_eq!(OcrTier::from_task_input("auto", "vlm"), OcrTier::Auto);
        assert_eq!(
            OcrTier::from_task_input("advanced", "pipeline"),
            OcrTier::Advanced
        );

        assert_eq!(DraftTab::Source.label(), "原文");
        assert_eq!(DraftTab::Annotations.label(), "标注");
        assert_eq!(DraftTab::Issues.label(), "问题");
        assert_eq!(DraftTab::Structure.label(), "结构");
        assert_eq!(DraftTab::Translation.label(), "翻译");
        assert_eq!(DraftTab::Book.label(), "书籍");
        assert_eq!(ReviewTab::Source.label(), "原文");
        assert_eq!(ReviewTab::Structure.label(), "结构");
        assert_eq!(ReviewTab::Issues.label(), "问题");
        assert_eq!(TaskFilter::All.label(), "全部");
        assert_eq!(TaskFilter::Running.label(), "运行中");
        assert_eq!(TaskFilter::NeedsCheck.label(), "需要检查");
        assert_eq!(TaskFilter::Succeeded.label(), "已完成");
        assert_eq!(TaskFilter::Failed.label(), "失败");

        let project_id = ProjectId::new();
        let queued = task_for("q", &project_id, ebookcraft_core::TaskStatus::Queued);
        let running = task_for("r", &project_id, ebookcraft_core::TaskStatus::Running);
        let succeeded = task_for("s", &project_id, ebookcraft_core::TaskStatus::Succeeded);
        let failed = task_for("f", &project_id, ebookcraft_core::TaskStatus::Failed);
        let canceled = task_for("c", &project_id, ebookcraft_core::TaskStatus::Canceled);
        let interrupted = task_for("i", &project_id, ebookcraft_core::TaskStatus::Interrupted);

        assert!(TaskFilter::All.matches(&queued, false));
        assert!(TaskFilter::Running.matches(&queued, false));
        assert!(TaskFilter::Running.matches(&running, false));
        assert!(!TaskFilter::Running.matches(&succeeded, false));
        assert!(TaskFilter::NeedsCheck.matches(&succeeded, true));
        assert!(!TaskFilter::NeedsCheck.matches(&succeeded, false));
        assert!(!TaskFilter::NeedsCheck.matches(&running, true));
        assert!(TaskFilter::Succeeded.matches(&succeeded, false));
        assert!(!TaskFilter::Succeeded.matches(&failed, true));
        assert!(TaskFilter::Failed.matches(&failed, false));
        assert!(TaskFilter::Failed.matches(&canceled, false));
        assert!(TaskFilter::Failed.matches(&interrupted, false));
        assert!(!TaskFilter::Failed.matches(&running, false));
    }

    #[test]
    fn page_block_boxes_filter_pages_and_normalize_rects() {
        let map: SourceMap = serde_json::from_value(serde_json::json!({
            "groups": [
                {
                    "page": 2,
                    "blocks": [
                        { "mdStart": 10, "page": 2, "bbox": [100.0, 200.0, 300.0, 400.0] },
                        { "mdStart": 20, "page": 2 }
                    ]
                },
                {
                    "page": 3,
                    "blocks": [
                        { "mdStart": 30, "page": 3, "bbox": [0.0, 0.0, 100.0, 100.0] }
                    ]
                }
            ]
        }))
        .unwrap();
        let boxes = page_block_boxes(&map, 2);
        assert_eq!(boxes.len(), 1);
        assert_eq!(boxes[0].group_index, 0);
        assert_eq!(boxes[0].block_index, 0);
        assert_eq!(boxes[0].md_start, 10);
        assert_eq!(
            normalized_bbox_rect([100.0, 200.0, 300.0, 400.0], 200.0, 400.0),
            (20.0, 80.0, 40.0, 80.0)
        );
        assert!(page_block_boxes(&map, 9).is_empty());
    }

    #[test]
    fn export_name_edge_cases_and_page_mapping_for_ai_issues() {
        assert_eq!(safe_export_name("book.EPUB", "fallback"), "book.EPUB");
        assert_eq!(export_file_name("book.EPUB", "fallback", "pdf"), "book.pdf");
        assert_eq!(export_file_name("书稿", "fallback", "docx"), "书稿.docx");
        assert_eq!(
            export_file_name("paper.pdf", "fallback", "docx"),
            "paper.docx"
        );
        assert_eq!(safe_export_name("  ...  ", "fallback"), "fallback.epub");
        assert_eq!(safe_export_name("报告...", "fallback"), "报告.epub");
        assert_eq!(
            safe_export_name("a/b\\c:d*e?f\"g<h>i|j", "fallback"),
            "a_b_c_d_e_f_g_h_i_j.epub"
        );
        assert_eq!(
            safe_export_name("line\u{0001}break", "fallback"),
            "line_break.epub"
        );

        let map: SourceMap = serde_json::from_value(serde_json::json!({
            "mode": "page-markers",
            "pages": 3,
            "stats": { "images": 0, "tables": 0, "unmatched": 0, "mapped": 2, "mdBlocks": 2, "exact": 2, "coverage": 1.0 },
            "groups": [
                {
                    "page": 2,
                    "printed": 12,
                    "blocks": [{
                        "mdStart": 10,
                        "kind": "text",
                        "page": 0,
                        "printed": 12,
                        "score": 1.0,
                        "text": "first"
                    }]
                },
                {
                    "page": 5,
                    "printed": 0,
                    "blocks": [{
                        "mdStart": 30,
                        "kind": "text",
                        "page": 5,
                        "printed": 0,
                        "score": 1.0,
                        "text": "second"
                    }]
                }
            ]
        }))
        .unwrap();
        assert_eq!(map_page_for_offset(&map, 0), 0);
        assert_eq!(map_page_for_offset(&map, 10), 2);
        assert_eq!(map_page_for_offset(&map, 29), 2);
        assert_eq!(map_page_for_offset(&map, 30), 5);
        assert_eq!(map_page_for_offset(&map, 999), 5);
        let empty: SourceMap = serde_json::from_value(serde_json::json!({
            "mode": "text",
            "pages": 0,
            "stats": { "images": 0, "tables": 0, "unmatched": 0, "mapped": 0, "mdBlocks": 0, "exact": 0, "coverage": 0.0 },
            "groups": []
        }))
        .unwrap();
        assert_eq!(map_page_for_offset(&empty, 10), 0);

        let value = serde_json::json!({
            "issues": [
                { "title": "带页问题", "offset": 35, "line": 4, "level": "unknown" },
                { "title": "未知字段", "detail": "  ", "level": "info" },
                { "title": "" },
                {}
            ]
        });
        let issues = parse_ai_review_issues(&value, Some(&map));
        assert_eq!(issues.len(), 2);
        assert_eq!(issues[0].page, 5);
        assert_eq!(issues[0].level, PublishIssueLevel::Advice);
        assert_eq!(issues[0].line, 4);
        assert_eq!(issues[0].offset, 35);
        assert_eq!(issues[1].page, 0);
        assert_eq!(issues[1].level, PublishIssueLevel::Info);
        assert_eq!(issues[1].line, 1);
        assert_eq!(issues[1].detail, "未知字段");
        assert_eq!(
            parse_ai_review_issues(&serde_json::json!({}), Some(&map)).len(),
            0
        );
    }

    #[test]
    fn ai_config_json_matches_uvreader_provider_shape() {
        let opencode = build_ai_config_json("opencode-go", "", "", "oc-secret", true).unwrap();
        assert_eq!(opencode["id"], "opencode-go");
        assert_eq!(opencode["name"], "OpenCode Go");
        assert_eq!(
            opencode["base"],
            "https://opencode.ai/inference/go/openai/v1"
        );
        assert_eq!(opencode["model"], "deepseek-v4.1-flash");
        assert_eq!(opencode["needsKey"].as_bool(), Some(true));
        assert_eq!(opencode["supportsThinking"].as_bool(), Some(true));
        assert_eq!(opencode["thinking"].as_bool(), Some(true));
        assert_eq!(opencode["key"], "oc-secret");
        assert!(opencode.get("compat").is_none());

        let deepseek = build_ai_config_json(
            "deepseek",
            "https://api.deepseek.com/",
            "deepseek-v4-pro",
            "sk-secret",
            false,
        )
        .unwrap();
        assert_eq!(deepseek["base"], "https://api.deepseek.com");
        assert_eq!(deepseek["compat"]["thinkingFormat"], "deepseek");
        assert_eq!(deepseek["thinking"].as_bool(), Some(false));

        let key_missing = build_ai_config_json("deepseek", "", "", "", true);
        assert!(key_missing.is_none(), "key-required providers need a key");

        let local =
            build_ai_config_json("ollama", "http://localhost:11434/v1/", "qwen3:8b", "", true)
                .unwrap();
        assert_eq!(local["base"], "http://localhost:11434/v1");
        assert_eq!(local["needsKey"].as_bool(), Some(false));
        assert_eq!(local["thinking"], false, "non-thinking provider stays off");
        assert!(local.get("key").is_none());

        assert!(
            build_ai_config_json("custom", "", "my-model", "", false).is_none(),
            "custom provider without a base URL is incomplete"
        );
        let custom =
            build_ai_config_json("custom", "http://127.0.0.1:8000/v1/", "my-model", "", true)
                .unwrap();
        assert_eq!(custom["id"], "custom");
        assert_eq!(custom["name"], "自定义 OpenAI 兼容接口");
        assert_eq!(custom["base"], "http://127.0.0.1:8000/v1");
        assert_eq!(custom["needsKey"].as_bool(), Some(false));
        assert_eq!(custom["thinking"].as_bool(), Some(false));
    }

    #[test]
    fn translation_settings_targets_serialization_and_ai_gate() {
        assert_eq!(TranslationTarget::from_code("zh-hans").code(), "zh");
        assert_eq!(TranslationTarget::from_code("EN").code(), "en");
        assert_eq!(TranslationTarget::from_code("fr").code(), "auto");
        assert_eq!(ScriptTarget::from_code("s").code(), "s");
        assert_eq!(ScriptTarget::from_code("x").code(), "t");

        let settings = TranslationSettings {
            mode: TranslationMode::Side,
            target: "zh".to_string(),
            classical: false,
            script: "t".to_string(),
            glossary: "道=Dao".to_string(),
            line_align: true,
        };
        assert!(validate_translation_settings(&settings, None).is_err());
        let ai = serde_json::json!({"id":"custom","base":"http://local","model":"mock"});
        assert!(validate_translation_settings(&settings, Some(&ai)).is_ok());
        let payload = translation_request_json(&settings).unwrap();
        assert_eq!(payload["mode"], "side");
        assert_eq!(payload["target"], "zh");
        assert_eq!(payload["glossary"], "道=Dao");
        assert_eq!(payload["lineAlign"].as_bool(), Some(true));

        let script = TranslationSettings {
            mode: TranslationMode::Script,
            script: "s".to_string(),
            ..TranslationSettings::default()
        };
        assert!(validate_translation_settings(&script, None).is_ok());
        assert!(translation_request_json(&script).is_some());

        let invalid = TranslationSettings {
            mode: TranslationMode::Stacked,
            target: "fr".to_string(),
            ..TranslationSettings::default()
        };
        assert!(validate_translation_settings(&invalid, Some(&ai)).is_err());
        assert_eq!(
            translation_request_json(&TranslationSettings::default()),
            None,
            "no translation mode sends no translation payload"
        );
    }

    #[test]
    fn book_request_json_omits_defaults_and_serializes_presentation_settings() {
        assert_eq!(
            book_request_json(&BookSettings::default()),
            None,
            "projects without book settings send no book payload"
        );
        let settings = BookSettings {
            cover: CoverSettings {
                mode: CoverMode::Template,
                palette: CoverPalette::Ink,
                fit: CoverFit::Cover,
                image_path: String::new(),
                subtitle: "副标题".to_string(),
            },
            styles: BookStyleSettings {
                indent: 0.0,
                spacing: 1.0,
                heading_align: HeadingAlign::Center,
            },
            identifier: "urn:isbn:123".to_string(),
            toc_title: "目录".to_string(),
            toc_depth: 2,
            drop_printed_toc: false,
        };
        let value = book_request_json(&settings).expect("non-default book payload");
        assert_eq!(value["cover"]["mode"], "template");
        assert_eq!(value["cover"]["palette"], "ink");
        assert_eq!(value["cover"]["fit"], "cover");
        assert_eq!(value["cover"]["subtitle"], "副标题");
        assert_eq!(value["styles"]["indent"], 0.0);
        assert_eq!(value["styles"]["spacing"], 1.0);
        assert_eq!(value["styles"]["headingAlign"], "center");
        assert_eq!(value["identifier"], "urn:isbn:123");
        assert_eq!(value["tocTitle"], "目录");
        assert_eq!(value["tocDepth"], 2);
        assert_eq!(value["dropPrintedToc"], false);
        // UI defaults for a brand-new project are template cover + default styles.
        let new_project = BookSettings {
            cover: CoverSettings {
                mode: CoverMode::Template,
                ..CoverSettings::default()
            },
            ..BookSettings::default()
        };
        assert!(book_request_json(&new_project).is_some());
    }

    #[test]
    fn read_import_source_decodes_unicode_text_and_keeps_markdown_strict() {
        let temp = TempDir::new("text-import");
        let utf8 = temp.0.join("book.txt");
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend_from_slice("第一章 潮汐\n\n正文。".as_bytes());
        fs::write(&utf8, bytes).unwrap();
        assert_eq!(
            read_import_source(ebookcraft_core::SourceKind::Text, &utf8).unwrap(),
            "第一章 潮汐\n\n正文。"
        );

        let utf16 = temp.0.join("utf16.txt");
        let bytes: Vec<u8> = [0xff, 0xfe]
            .into_iter()
            .chain("文本数据源".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        fs::write(&utf16, bytes).unwrap();
        assert_eq!(
            read_import_source(ebookcraft_core::SourceKind::Text, &utf16).unwrap(),
            "文本数据源"
        );

        let gb = temp.0.join("gb18030.txt");
        // GBK/GB18030 bytes for "中文" (not valid UTF-8).
        fs::write(&gb, [0xd6, 0xd0, 0xce, 0xc4]).unwrap();
        assert_eq!(
            read_import_source(ebookcraft_core::SourceKind::Text, &gb).unwrap(),
            "中文"
        );

        let bad_md = temp.0.join("bad.md");
        fs::write(&bad_md, [0xff, 0xfe, 0x41, 0x00]).unwrap();
        assert!(read_import_source(ebookcraft_core::SourceKind::Markdown, &bad_md).is_err());
        assert!(
            read_import_source(
                ebookcraft_core::SourceKind::Text,
                &temp.0.join("missing.txt")
            )
            .is_err()
        );
    }

    #[test]
    fn copy_extract_assets_copies_only_nested_images() {
        let temp = TempDir::new("assets");
        let source = temp.0.join("extract");
        let destination = temp.0.join("version");
        fs::create_dir_all(source.join("nested")).unwrap();
        fs::create_dir_all(source.join("images")).unwrap();
        fs::write(source.join("a.png"), b"png-a").unwrap();
        fs::write(source.join("images/b.JPG"), b"jpg-b").unwrap();
        fs::write(source.join("nested/c.webp"), b"webp-c").unwrap();
        fs::write(source.join("nested/d.svg"), b"<svg/>").unwrap();
        fs::write(source.join("notes.txt"), b"skip").unwrap();
        fs::write(source.join("nested/data.json"), b"{}").unwrap();
        let copied = copy_extract_assets(&source, &destination).unwrap();
        assert_eq!(copied, 4);
        assert_eq!(fs::read(destination.join("a.png")).unwrap(), b"png-a");
        assert_eq!(
            fs::read(destination.join("images/b.JPG")).unwrap(),
            b"jpg-b"
        );
        assert_eq!(
            fs::read(destination.join("nested/c.webp")).unwrap(),
            b"webp-c"
        );
        assert_eq!(
            fs::read(destination.join("nested/d.svg")).unwrap(),
            b"<svg/>"
        );
        assert!(!destination.join("notes.txt").exists());
        assert!(!destination.join("nested/data.json").exists());
        assert!(copy_extract_assets(&temp.0.join("missing"), &destination).is_err());
    }

    #[test]
    fn annotation_helpers_detect_scope_and_excerpts() {
        let chapter_markdown = "# 第一章\n\n正文<sup>1</sup><!-- polish:marker m1 chapter=ch-001 page=1 label=\"1\" -->注一\n\n## 小节\n\n更多<sup>1</sup><!-- polish:marker m2 chapter=ch-002 page=2 label=\"1\" -->注二\n";
        assert!(!annotations::validate(chapter_markdown, Scope::Book).is_empty());
        assert!(annotations::validate(chapter_markdown, Scope::Chapter).is_empty());
        assert_eq!(detect_scope(chapter_markdown), Scope::Chapter);
        let (rows, issues) = analyze_annotations(chapter_markdown, Scope::Chapter);
        assert!(issues.is_empty());
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "m1");
        assert_eq!(rows[0].label, 1);
        assert_eq!(rows[0].chapter, "ch-001");
        assert_eq!(rows[0].page, 1);
        assert!(rows[0].excerpt.starts_with("注一"));
        assert_eq!(rows[1].id, "m2");
        assert_eq!(rows[1].page, 2);
        assert!(rows[1].excerpt.starts_with("注二"));

        let book_markdown = "# 第一章\n\n正文<sup>1</sup><!-- polish:marker m1 chapter=ch-001 page=1 label=\"1\" -->注一\n";
        assert_eq!(detect_scope(book_markdown), Scope::Book);
        assert_eq!(detect_scope("普通正文"), Scope::Book);
    }

    #[test]
    fn workspace_snapshot_uses_saved_toc_outline_for_structure() {
        let temp = TempDir::new("toc-outline");
        let store = Store::open(temp.0.join("workspace")).unwrap();
        let markdown = "# 封面\n\n# 第一章 正文\n\n## 碎片？\n\n内容。\n";
        let (project, version) = store
            .import_markdown_project("目录结构", "C:\\书\\目录.md", markdown)
            .unwrap();
        store
            .save_version_toc(
                &version,
                &serde_json::json!({
                    "source": "upstream",
                    "entries": [
                        { "title": "第一章 正文", "level": 1, "offset": 10, "file": "chapter-001.xhtml" },
                        { "title": "1.1 小节", "level": 2, "offset": 20, "file": "chapter-001.xhtml" }
                    ]
                }),
            )
            .unwrap();
        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Rebuild,
            TaskInput::new(project.source_path().to_path_buf()).with_version(version.id().clone()),
            100,
        );
        task.start(110).unwrap();
        task.succeed(
            200,
            TaskArtifacts {
                version: Some(version.id().clone()),
                ..TaskArtifacts::default()
            },
            TaskSummary::default(),
        )
        .unwrap();
        store.save_task(&task).unwrap();
        let snapshot = load_workspace_snapshot(&store, project.id(), task.id()).unwrap();
        assert_eq!(
            snapshot
                .outline
                .iter()
                .map(|row| row.title.as_str())
                .collect::<Vec<_>>(),
            vec!["第一章 正文", "1.1 小节"]
        );
        assert_eq!(snapshot.outline[1].level, 2);
        assert_eq!(snapshot.outline[1].offset, 20);
    }

    #[test]
    fn workspace_snapshot_loads_bilingual_preview_from_task_artifacts() {
        let temp = TempDir::new("bilingual-preview");
        let store = Store::open(temp.0.join("workspace")).unwrap();
        let markdown = "# 第一章\n\n山边小村。\n";
        let (mut project, version) = store
            .import_markdown_project("双语项目", "C:\\书\\双语.md", markdown)
            .unwrap();
        project
            .set_translation(TranslationSettings {
                mode: TranslationMode::Side,
                target: "en".to_string(),
                ..TranslationSettings::default()
            })
            .unwrap();
        store.save_project(&project).unwrap();

        let preview_dir = temp.0.join("preview");
        fs::create_dir_all(&preview_dir).unwrap();
        fs::write(
            preview_dir.join("manifest.json"),
            serde_json::json!({
                "title": "双语项目",
                "chapters": [{ "title": "第一章", "file": "chapter-001.html" }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            preview_dir.join("chapter-001.html"),
            r#"<html><body class="qbr-book-side">
<h1 class="chapter-title">第一章</h1>
<p class="qbr-title-translation"><p>Chapter One</p></p>
<div class="qbr-pair"><div class="qbr-source"><p>山边小村。</p></div><div class="qbr-translation"><p>The village by the mountain.</p></div></div>
</body></html>"#,
        )
        .unwrap();

        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Rebuild,
            TaskInput::new(project.source_path().to_path_buf()).with_version(version.id().clone()),
            100,
        );
        task.start(110).unwrap();
        task.succeed(
            200,
            TaskArtifacts {
                version: Some(version.id().clone()),
                preview_dir: Some(preview_dir.clone()),
                ..TaskArtifacts::default()
            },
            TaskSummary::default(),
        )
        .unwrap();
        store.save_task(&task).unwrap();

        let snapshot = load_workspace_snapshot(&store, project.id(), task.id()).unwrap();
        let preview = snapshot.translated_preview.as_ref().unwrap();
        assert_eq!(preview.pair_layout, PairLayout::Side);
        assert_eq!(preview.title_translation.as_deref(), Some("Chapter One"));
        assert!(preview.has_bilingual_pairs);
        assert!(matches!(
            preview.blocks.get(1),
            Some(PreviewBlock::BilingualPair { .. })
        ));

        let loaded = load_project_bilingual_preview(&store, project.id(), version.id()).unwrap();
        assert!(loaded.has_bilingual_pairs);
        assert!(loaded.blocks.iter().any(PreviewBlock::has_bilingual_pair));
    }

    #[test]
    fn workspace_snapshot_loads_live_preview_for_running_translation_task() {
        let temp = TempDir::new("live-preview");
        let store = Store::open(temp.0.join("workspace")).unwrap();
        let markdown = "# 第一章\n\n山边小村。\n";
        let (mut project, version) = store
            .import_markdown_project("实时预览", "C:\\书\\实时.md", markdown)
            .unwrap();
        project
            .set_translation(TranslationSettings {
                mode: TranslationMode::Side,
                target: "en".to_string(),
                ..TranslationSettings::default()
            })
            .unwrap();
        store.save_project(&project).unwrap();

        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Rebuild,
            TaskInput::new(project.source_path().to_path_buf()).with_version(version.id().clone()),
            100,
        );
        task.start(110).unwrap();
        let live_dir = store
            .cache_dir(project.id())
            .join("builds")
            .join(version.id().as_str())
            .join("live-preview")
            .join(task.id().as_str());
        fs::create_dir_all(&live_dir).unwrap();
        fs::write(
            live_dir.join("manifest.json"),
            serde_json::json!({
                "title": "实时预览",
                "live": true,
                "updatedAt": "2026-12-30T00:00:00.000Z",
                "chapters": [{ "title": "第一章", "file": "chapter-001.html" }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            live_dir.join("chapter-001.html"),
            r#"<html><body class="qbr-book-side">
<h1 class="chapter-title">第一章</h1>
<p class="qbr-title-translation"><p>Chapter One</p></p>
<div class="qbr-pair"><div class="qbr-source"><p>山边小村。</p></div><div class="qbr-translation"><p>The village by the mountain.</p></div></div>
</body></html>"#,
        )
        .unwrap();
        store.save_task(&task).unwrap();

        let snapshot = load_workspace_snapshot(&store, project.id(), task.id()).unwrap();
        assert_eq!(
            snapshot.live_preview_dir.as_deref(),
            Some(live_dir.as_path())
        );
        assert!(snapshot.live_preview_stamp.is_some());
        let preview = snapshot.translated_preview.as_ref().unwrap();
        assert_eq!(preview.pair_layout, PairLayout::Side);
        assert!(preview.has_bilingual_pairs);
        assert!(matches!(
            preview.blocks.get(1),
            Some(PreviewBlock::BilingualPair { .. })
        ));
    }

    #[test]
    fn workspace_snapshot_loads_source_live_preview_for_normal_rebuild() {
        let temp = TempDir::new("source-live-preview");
        let store = Store::open(temp.0.join("workspace")).unwrap();
        let markdown = "# 第一章\n\n山边小村。\n";
        let (project, version) = store
            .import_markdown_project("普通重生成", "C:\\书\\普通.md", markdown)
            .unwrap();
        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Rebuild,
            TaskInput::new(project.source_path().to_path_buf()).with_version(version.id().clone()),
            100,
        );
        task.start(110).unwrap();
        let live_dir = store
            .cache_dir(project.id())
            .join("builds")
            .join(version.id().as_str())
            .join("live-preview")
            .join(task.id().as_str());
        fs::create_dir_all(&live_dir).unwrap();
        fs::write(
            live_dir.join("manifest.json"),
            serde_json::json!({
                "title": "普通重生成",
                "live": true,
                "updatedAt": "2026-12-30T00:00:00.000Z",
                "chapters": [{ "title": "第一章", "file": "chapter-001.html" }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            live_dir.join("chapter-001.html"),
            "<html><body><h1 class=\"chapter-title\">第一章</h1><p>山边小村。</p></body></html>",
        )
        .unwrap();
        store.save_task(&task).unwrap();

        let snapshot = load_workspace_snapshot(&store, project.id(), task.id()).unwrap();
        assert_eq!(
            snapshot.live_preview_dir.as_deref(),
            Some(live_dir.as_path())
        );
        let preview = snapshot.translated_preview.as_ref().unwrap();
        assert!(!preview.has_bilingual_pairs);
        assert!(preview.blocks.iter().any(
            |block| matches!(block, PreviewBlock::Paragraph(text) if text.contains("山边小村"))
        ));
        let plain = HtmlPreview {
            blocks: vec![PreviewBlock::Paragraph("山边小村。".to_string())],
            ..HtmlPreview::default()
        };
        assert!(preview_allowed_for_mode(&plain, None));
        assert!(preview_allowed_for_mode(
            &plain,
            Some(TranslationMode::None)
        ));
        assert!(preview_allowed_for_mode(
            &plain,
            Some(TranslationMode::Translated)
        ));
        assert!(!preview_allowed_for_mode(
            &plain,
            Some(TranslationMode::Stacked)
        ));
    }

    #[test]
    fn live_preview_manifest_reports_current_page_and_total_pages() {
        let temp = TempDir::new("live-page-meta");
        let dir = temp.0.join("live");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("manifest.json"),
            serde_json::json!({
                "title": "逐页预览",
                "live": true,
                "updatedAt": "2026-12-30T00:00:00.000Z",
                "page": 12,
                "pageEnd": 12,
                "pages": 461,
                "chapterTitle": "第二章",
                "chapters": [{ "title": "第 12/461 页", "file": "chapter-001.html" }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("chapter-001.html"),
            "<html><body><p>第十二页正文。</p></body></html>",
        )
        .unwrap();
        let preview = load_html_preview_dir(&dir, 40).unwrap();
        assert_eq!(preview.live_page, Some(12));
        assert_eq!(preview.live_pages, Some(461));
        assert_eq!(preview.live_chapter.as_deref(), Some("第二章"));
        assert!(preview.blocks.iter().any(
            |block| matches!(block, PreviewBlock::Paragraph(text) if text.contains("第十二页正文"))
        ));
    }

    #[test]
    fn task_review_and_workspace_snapshot_flow_with_real_store() {
        let temp = TempDir::new("workflow");
        let store = Store::open(temp.0.join("workspace")).unwrap();
        let clean_markdown = "# 标题\n\n正文段落。\n";
        let (project, version) = store
            .import_markdown_project("测试项目", "C:\\书籍\\测试.md", clean_markdown)
            .unwrap();
        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Rebuild,
            TaskInput::new(project.source_path().to_path_buf()).with_version(version.id().clone()),
            100,
        );
        task.start(110).unwrap();
        task.succeed(
            200,
            TaskArtifacts {
                version: Some(version.id().clone()),
                ..TaskArtifacts::default()
            },
            TaskSummary::default(),
        )
        .unwrap();
        store.save_task(&task).unwrap();

        let review = task_review_for(&store, project.id(), &task);
        assert_eq!(review.publish_count, 0);
        assert!(!review.draft_changed);
        assert!(!review.needs_check);

        store
            .write_project_draft(project.id(), "# 标题\n\n正文段落，修改了。\n")
            .unwrap();
        let review = task_review_for(&store, project.id(), &task);
        assert!(review.draft_changed);
        assert!(review.needs_check);

        let snapshot = load_workspace_snapshot(&store, project.id(), task.id()).unwrap();
        assert_eq!(snapshot.task.id(), task.id());
        assert_eq!(snapshot.version_id.as_ref(), Some(version.id()));
        assert_eq!(snapshot.markdown, clean_markdown);
        assert!(snapshot.draft_changed);
        assert!(
            snapshot
                .blocks
                .iter()
                .any(|block| matches!(block, PreviewBlock::Heading { .. }))
        );
        assert!(!snapshot.outline.is_empty());
        assert!(load_workspace_snapshot(&store, project.id(), &TaskId::new()).is_none());

        // A second project with publish issues and a source map: both task
        // review and workspace snapshot report issues mapped to PDF pages.
        let bad_markdown = "# 第一章 \\*潮汐\\*\n\n正文[^9]，缺少脚注定义。\n";
        let (bad_project, bad_version) = store
            .import_markdown_project("问题稿", "C:\\书籍\\bad.md", bad_markdown)
            .unwrap();
        let map: SourceMap = serde_json::from_value(serde_json::json!({
            "mode": "page-markers",
            "pages": 2,
            "stats": { "images": 0, "tables": 0, "unmatched": 0, "mapped": 1, "mdBlocks": 1, "exact": 1, "coverage": 1.0 },
            "groups": [{
                "page": 2,
                "printed": 2,
                "blocks": [{
                    "mdStart": 0,
                    "kind": "heading",
                    "page": 2,
                    "printed": 2,
                    "bbox": [0.0, 0.0, 500.0, 100.0],
                    "score": 1.0,
                    "text": "# 第一章",
                    "srcType": "text"
                }]
            }]
        }))
        .unwrap();
        let issues = store.save_source_map(&bad_version, &map).unwrap();
        assert!(issues.is_empty());
        let mut bad_task = Task::new(
            bad_project.id().clone(),
            TaskKind::Extract,
            TaskInput::new(bad_project.source_path().to_path_buf())
                .with_version(bad_version.id().clone()),
            300,
        );
        bad_task.start(310).unwrap();
        bad_task
            .succeed(
                400,
                TaskArtifacts {
                    version: Some(bad_version.id().clone()),
                    source_map: Some(
                        store.version_source_map_path(bad_project.id(), bad_version.id()),
                    ),
                    ..TaskArtifacts::default()
                },
                TaskSummary {
                    unmatched: 1,
                    mapped: 1,
                    ..TaskSummary::default()
                },
            )
            .unwrap();
        store.save_task(&bad_task).unwrap();
        let review = task_review_for(&store, bad_project.id(), &bad_task);
        assert!(review.publish_count >= 2);
        assert!(review.needs_check);
        let snapshot = load_workspace_snapshot(&store, bad_project.id(), bad_task.id()).unwrap();
        assert!(snapshot.source_map.is_some());
        assert!(snapshot.issues.len() >= 2);
        assert!(snapshot.issues.iter().all(|issue| issue.page == 2));

        // A task without a version falls back to summary.unmatched for needs_check.
        let mut no_version = Task::new(
            bad_project.id().clone(),
            TaskKind::Extract,
            TaskInput::new(bad_project.source_path().to_path_buf()),
            500,
        );
        no_version.start(510).unwrap();
        no_version
            .succeed(
                600,
                TaskArtifacts::default(),
                TaskSummary {
                    unmatched: 1,
                    ..TaskSummary::default()
                },
            )
            .unwrap();
        assert!(task_review_for(&store, bad_project.id(), &no_version).needs_check);
        assert!(
            !task_review_for(
                &store,
                bad_project.id(),
                &task_for(
                    "none",
                    bad_project.id(),
                    ebookcraft_core::TaskStatus::Succeeded
                )
            )
            .needs_check
        );
    }

    #[test]
    fn cached_draft_fingerprint_and_task_review_track_edits() {
        let temp = TempDir::new("caches");
        let store = Store::open(temp.0.join("workspace")).unwrap();
        let markdown = "# 标题\n\n正文段落。\n";
        let (project, version) = store
            .import_markdown_project("缓存测试", "C:\\书籍\\cache.md", markdown)
            .unwrap();
        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Rebuild,
            TaskInput::new(project.source_path().to_path_buf()).with_version(version.id().clone()),
            100,
        );
        task.start(110).unwrap();
        task.succeed(
            200,
            TaskArtifacts {
                version: Some(version.id().clone()),
                ..TaskArtifacts::default()
            },
            TaskSummary::default(),
        )
        .unwrap();
        store.save_task(&task).unwrap();

        let mut drafts = std::collections::HashMap::new();
        let mut reviews = std::collections::HashMap::new();
        let first = project_draft_fingerprint(&store, project.id(), &mut drafts).unwrap();
        let second = project_draft_fingerprint(&store, project.id(), &mut drafts).unwrap();
        assert_eq!(first.hash, second.hash);
        assert_eq!(first.chars, second.chars);

        let review = task_review_for_cached(
            &store,
            project.id(),
            &task,
            &mut reviews,
            Some(first.hash.as_str()),
        );
        assert_eq!(review.publish_count, 0);
        assert!(!review.draft_changed);
        assert!(!review.needs_check);
        assert_eq!(reviews.len(), 1);

        store
            .write_project_draft(project.id(), "# 标题\n\n正文段落，已经修改。\n")
            .unwrap();
        let updated = project_draft_fingerprint(&store, project.id(), &mut drafts).unwrap();
        assert_ne!(first.hash, updated.hash);
        assert_ne!(first.chars, updated.chars);
        let review = task_review_for_cached(
            &store,
            project.id(),
            &task,
            &mut reviews,
            Some(updated.hash.as_str()),
        );
        assert!(review.draft_changed);
        assert!(review.needs_check);
        assert_eq!(reviews.len(), 1);
    }

    #[test]
    fn load_draft_data_strips_bom_and_prepares_analysis() {
        let temp = TempDir::new("draft-data");
        let store = Store::open(temp.0.join("workspace")).unwrap();
        let (project, _version) = store
            .import_markdown_project("草稿加载", "C:\\书籍\\draft.md", "# 标题\n\n正文\n")
            .unwrap();
        store
            .write_project_draft(project.id(), "\u{feff}# 新标题\n\n正文段落。\n")
            .unwrap();
        let data = load_draft_data(&store, project.id(), None).unwrap();
        assert_eq!(data.markdown, "# 新标题\n\n正文段落。\n");
        assert_eq!(
            data.content_hash,
            ebookcraft_core::content_hash(&data.markdown)
        );
        assert!(data.rows.is_empty());
        assert!(data.publish_issues.is_empty());
        assert!(data.outline.iter().any(|row| row.title == "新标题"));
        assert!(data.translated_preview.is_none());
        assert!(!data.translated_preview_matches);
    }
}
