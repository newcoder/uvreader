//! EbookCraft desktop application state and screens.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use ebookcraft_core::annotations::{self, Scope};
use ebookcraft_core::{
    DiffKind, DiffLine, DiffStats, MAX_MARKDOWN_BYTES, Project, ProjectId, ProjectSource,
    SourceKind, SourceMap, Store, StoreError, Task, TaskArtifacts, TaskEvent, TaskId, TaskInput,
    TaskKind, TaskSummary, Version, VersionId, VersionKind, WorkspaceLock, content_hash,
    diff_lines, now_millis, text_stats,
};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Editor, EditorState, Input, InputEditsEvent, InputState};
use gpui_kit::component::label::Label;
use gpui_kit::component::scroll::ScrollableElement;
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::*;

use crate::sidecar::{ExtractRequest, SidecarHandle};
use crate::source_page::SourcePageState;
use crate::ui::components::{empty_state, stat_card};
use crate::ui::markdown::{MarkdownFormat, prefix_line, wrap_selection};
use crate::ui::theme::*;
use crate::ui::util::{open_path, relative_time, short_id, status_color};

mod screens;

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

struct DraftState {
    project_id: ProjectId,
    editor: Entity<EditorState>,
    dirty: bool,
    status: String,
    scope: Scope,
    rows: Vec<AnnotationRow>,
    issues: Vec<annotations::Issue>,
    selected_marker: Option<String>,
    source_map: Option<SourceMap>,
    source_version: Option<VersionId>,
    source_stale: bool,
    tab: DraftTab,
    _edit_subscription: Subscription,
    _save_task: Option<gpui_kit::Task<()>>,
}

struct DiffState {
    project_id: ProjectId,
    version: Version,
    lines: Vec<DiffLine>,
    stats: DiffStats,
    status: String,
}

struct BuildState {
    project_id: ProjectId,
    version: Version,
    task: Task,
    started_at: i64,
    errors: u32,
}

struct BuildOutcome {
    project_id: ProjectId,
    version_id: VersionId,
    epub: PathBuf,
    preview_index: PathBuf,
    chapters: usize,
    images: usize,
    warnings: usize,
}

struct ProduceState {
    project_id: ProjectId,
    task: Task,
    started_at: i64,
    errors: u32,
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
enum RangeMode {
    All,
    Pages,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExtractQuality {
    Standard,
    Fast,
    High,
}

impl ExtractQuality {
    fn label(self) -> &'static str {
        match self {
            Self::Standard => "标准",
            Self::Fast => "快速",
            Self::High => "高质量",
        }
    }

    fn model(self) -> &'static str {
        match self {
            Self::Fast => "pipeline",
            _ => "vlm",
        }
    }

    fn available(self) -> bool {
        self != Self::High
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

    fn matches(self, task: &Task) -> bool {
        match self {
            Self::All => true,
            Self::Running => task.status.is_active(),
            Self::NeedsCheck => {
                task.status == ebookcraft_core::TaskStatus::Succeeded && task.summary.unmatched > 0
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
}

impl DraftTab {
    fn label(self) -> &'static str {
        match self {
            Self::Source => "原文",
            Self::Annotations => "标注",
            Self::Issues => "问题",
            Self::Structure => "结构",
        }
    }
}

#[derive(Clone, Default)]
struct ProjectCardMeta {
    chapters: usize,
    chars: usize,
    active_task: Option<Task>,
    latest_task: Option<Task>,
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
    range_mode: RangeMode,
    quality: ExtractQuality,
    show_advanced: bool,
    task_filter: TaskFilter,
    show_new_project: bool,
    project_open: bool,
    show_settings: bool,
    form_error: Option<String>,
    notice: Option<String>,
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
    show_tasks: bool,
    show_gallery: bool,
}

impl Home {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let workspace = std::env::var_os("EBOOKCRAFT_WORKSPACE")
            .map(PathBuf::from)
            .or_else(Store::default_root)
            .unwrap_or_else(|| PathBuf::from("workspace"));

        let name_input = cx.new(|cx| InputState::new(window, cx).placeholder("留空则使用文件名"));
        let path_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Markdown / PDF 文件路径"));
        let pages_input = cx.new(|cx| InputState::new(window, cx).placeholder("留空 = 全部页"));
        let password_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("PDF 密码（可选）")
                .masked(true)
        });
        let author_input = cx.new(|cx| InputState::new(window, cx).placeholder("留空则不署名"));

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
            range_mode: RangeMode::All,
            quality: ExtractQuality::Standard,
            show_advanced: false,
            task_filter: TaskFilter::All,
            show_new_project: false,
            project_open: false,
            show_settings: false,
            form_error: None,
            notice: None,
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
            show_tasks: false,
            show_gallery: std::env::var("EBOOKCRAFT_UI_GALLERY").ok().as_deref() == Some("1"),
        };

        if let Some(store) = &home.store {
            if let Ok(scan) = store.list_projects() {
                for project in scan.projects {
                    let _ = store.recover_tasks(project.id(), now_millis());
                }
            }
            home.load_projects();
            home.load_detail();
        }
        home
    }

    fn load_projects(&mut self) {
        self.refreshed_at = now_millis();
        let Some(store) = &self.store else {
            return;
        };
        match store.list_projects() {
            Ok(scan) => {
                self.projects = scan.projects;
                self.issues = scan
                    .issues
                    .into_iter()
                    .map(|issue| format!("{}: {}", issue.path.display(), issue.message))
                    .collect();
                self.error = None;
                let mut project_meta = std::collections::HashMap::new();
                for project in &self.projects {
                    let mut item = ProjectCardMeta::default();
                    if let Some(version_id) = &project.current_version
                        && let Ok(version) = store.load_version(project.id(), version_id)
                    {
                        item.chars = version.stats.chars;
                    }
                    if let Ok(task_scan) = store.list_tasks(project.id())
                        && let Some(task) =
                            task_scan.tasks.iter().max_by_key(|task| task.created_at)
                    {
                        item.chapters = task.summary.chapters;
                        item.latest_task = Some(task.clone());
                        if task.is_active() {
                            item.active_task = Some(task.clone());
                        }
                    }
                    project_meta.insert(project.id().clone(), item);
                }
                self.project_meta = project_meta;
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
    }

    fn load_detail(&mut self) {
        let (Some(store), Some(project_id)) = (&self.store, &self.selected) else {
            self.detail = None;
            return;
        };
        let mut detail = ProjectDetail::default();

        match store.list_versions(project_id) {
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

        match store.list_tasks(project_id) {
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

        if let Ok(draft) = store.read_project_draft(project_id) {
            detail.draft_chars = Some(text_stats(&draft).chars);
            let current_hash = self
                .projects
                .iter()
                .find(|project| project.id() == project_id)
                .and_then(|project| project.current_version.as_ref())
                .and_then(|version_id| {
                    detail
                        .versions
                        .iter()
                        .find(|version| version.id() == version_id)
                })
                .map(|version| version.draft_hash.as_str());
            let hash = content_hash(&draft);
            detail.draft_changed = current_hash != Some(hash.as_str());
        }

        self.detail = Some(detail);
    }

    fn reload(&mut self, cx: &mut Context<Self>) {
        self.load_projects();
        self.load_detail();
        cx.notify();
    }

    fn select_project(&mut self, id: ProjectId, cx: &mut Context<Self>) {
        self.selected = Some(id);
        self.project_open = true;
        self.show_tasks = false;
        self.show_settings = false;
        self.show_new_project = false;
        self.notice = None;
        self.load_detail();
        cx.notify();
    }

    fn open_new_project(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reset_new_project_form(window, cx);
        self.show_new_project = true;
        self.show_settings = false;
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
        ] {
            input.update(cx, |state, cx| state.set_value("", window, cx));
        }
        self.language = BookLanguage::Simplified;
        self.range_mode = RangeMode::All;
        self.quality = ExtractQuality::Standard;
        self.show_advanced = false;
        self.form_error = None;
    }

    fn close_new_project(&mut self, cx: &mut Context<Self>) {
        self.show_new_project = false;
        self.form_error = None;
        cx.notify();
    }

    fn pick_source(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("选择 PDF 或 Markdown 文件".into()),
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
            Some(SourceKind::Markdown | SourceKind::Pdf) => None,
            None => Some("只支持 PDF、.md / .markdown 文件。".to_string()),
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
        self.project_open = false;
        self.apply_source_path(path, window, cx);
    }

    fn import_markdown(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.form_error = None;
        let path_text = self.path_input.read(cx).value().to_string();
        let path_text = path_text.trim().trim_matches('"').trim();
        let kind = SourceKind::from_path(Path::new(path_text));
        let result = if kind == Some(SourceKind::Pdf) {
            self.do_start_pdf(window, cx)
        } else {
            self.do_import_markdown(window, cx)
        };
        if let Err(message) = result {
            self.form_error = Some(message);
        }
        cx.notify();
    }

    fn do_start_pdf(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Result<(), String> {
        let store = self
            .store
            .clone()
            .ok_or_else(|| "工作区不可用，无法创建项目".to_string())?;
        let path_text = self.path_input.read(cx).value().to_string();
        let path_text = path_text.trim().trim_matches('"').trim();
        if path_text.is_empty() {
            return Err("请选择 PDF 文件".to_string());
        }
        let path = PathBuf::from(path_text);
        if !path.is_file() {
            return Err("PDF 路径不存在或不是文件".to_string());
        }
        if SourceKind::from_path(&path) != Some(SourceKind::Pdf) {
            return Err("只支持 .pdf 文件".to_string());
        }
        if let Some(error) = self.sidecar.error() {
            return Err(error.to_string());
        }
        self.sidecar
            .client()
            .health()
            .map_err(|error| format!("sidecar 不可用：{error}"))?;

        let pages = if self.range_mode == RangeMode::Pages {
            self.pages_input.read(cx).value().to_string()
        } else {
            String::new()
        };
        let pages = pages.trim().to_string();
        let password = self.password_input.read(cx).value().to_string();
        let author = self.author_input.read(cx).value().to_string();
        let author = author.trim().to_string();
        let language = self.language.code().to_string();
        let model = self.quality.model().to_string();
        let name = self.name_input.read(cx).value().to_string();
        let name = name.trim().to_string();
        let name = if name.is_empty() {
            path.file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or("PDF 书稿")
                .to_string()
        } else {
            name
        };
        let mut project = store
            .create_project(
                &name,
                ProjectSource::new(SourceKind::Pdf, &path).with_pages(pages.clone()),
            )
            .map_err(|error| error.to_string())?;
        project
            .set_metadata(author.clone(), language.clone())
            .map_err(|error| error.to_string())?;
        project.touch(now_millis());
        store
            .save_project(&project)
            .map_err(|error| error.to_string())?;
        let now = now_millis();
        let mut task = Task::new(
            project.id().clone(),
            TaskKind::Extract,
            TaskInput::new(project.source_path().to_path_buf()).with_pages(pages.clone()),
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
        let submitted = self.sidecar.client().submit_extract(ExtractRequest {
            task_id: task.id().as_str(),
            source: &path.to_string_lossy(),
            output_dir: &output_dir.to_string_lossy(),
            title: &project.name,
            author: &author,
            language: &language,
            pages: &pages,
            password: &password,
            model: &model,
        });
        match submitted {
            Ok(_) => {
                self.produce = Some(ProduceState {
                    project_id: project.id().clone(),
                    task,
                    started_at: now,
                    errors: 0,
                });
                self.selected = Some(project.id().clone());
                self.project_open = true;
                self.show_new_project = false;
                self.form_error = None;
                self.notice = Some("已开始制作 PDF 电子书".to_string());
                self.password_input
                    .update(cx, |state, cx| state.set_value("", window, cx));
                self._produce_poll = Some(self.spawn_produce_poll(window, cx));
                self.load_projects();
                self.load_detail();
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
                Err(format!("提交 PDF 任务失败：{error}"))
            }
        }
    }

    fn spawn_produce_poll(
        &self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Task<()> {
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(500))
                    .await;
                let keep = this
                    .update_in(cx, |this, _window, cx| this.poll_produce_once(cx))
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
    }

    fn poll_produce_once(&mut self, cx: &mut Context<Self>) -> bool {
        let Some((project_id, mut task, started_at, errors)) =
            self.produce.as_ref().map(|produce| {
                (
                    produce.project_id.clone(),
                    produce.task.clone(),
                    produce.started_at,
                    produce.errors,
                )
            })
        else {
            return false;
        };
        let task_id = task.id().as_str().to_string();
        let now = now_millis();
        if now.saturating_sub(started_at) > 35 * 60 * 1000 {
            return self.finish_produce_failure(&mut task, "制作超时（35 分钟）", cx);
        }

        let status = match self.sidecar.client().extract(&task_id) {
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
        let label = status["label"].as_str().unwrap_or("识别 PDF");
        if status_text == "queued" || status_text == "running" {
            if task.stage != stage || task.label != label {
                let _ = task.progress(stage, label);
                if let Some(store) = &self.store {
                    let _ = store.save_task(&task);
                }
                self.update_detail_task(&task);
                if let Some(produce) = &mut self.produce {
                    produce.task = task;
                }
                cx.notify();
            }
            return true;
        }
        if status_text == "failed" {
            let error = status["error"]
                .as_str()
                .unwrap_or("PDF 制作失败")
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
            self.notice = Some("PDF 制作已取消".to_string());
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
        let version =
            match store.adopt_draft(&mut project, &markdown, VersionKind::Extract, "PDF 提取") {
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
        let book_path = store.version_book_path(&project_id, version.id());
        let artifacts = TaskArtifacts {
            markdown: Some(store.version_draft_path(&project_id, version.id())),
            source_map: Some(store.version_source_map_path(&project_id, version.id())),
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
        self.build_outcome = Some(BuildOutcome {
            project_id: project_id.clone(),
            version_id: version.id().clone(),
            epub: book_path,
            preview_index: PathBuf::from(preview_index),
            chapters,
            images,
            warnings,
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
        self.notice = Some(format!("PDF 制作失败：{error}"));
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
        let _ = self.sidecar.client().cancel_extract(&task_id);
        if let Some(produce) = &mut self.produce {
            produce.task.stage = "cancelling".to_string();
            produce.task.label = "取消中".to_string();
        }
        cx.notify();
    }

    fn do_import_markdown(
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
            return Err("请选择 Markdown 文件".to_string());
        }
        let path = PathBuf::from(path_text);
        match SourceKind::from_path(&path) {
            Some(SourceKind::Markdown) => {}
            Some(SourceKind::Pdf) => {
                return Err("PDF 请使用制作流程".to_string());
            }
            None => return Err("只支持 .md / .markdown 文件".to_string()),
        }

        let metadata = fs::metadata(&path).map_err(|error| format!("读取源文件失败：{error}"))?;
        if !metadata.is_file() {
            return Err("源路径不是文件".to_string());
        }
        if metadata.len() > MAX_MARKDOWN_BYTES {
            return Err(format!(
                "Markdown 超过 {}MB 限制",
                MAX_MARKDOWN_BYTES / 1024 / 1024
            ));
        }
        let markdown = fs::read_to_string(&path)
            .map_err(|error| format!("读取 Markdown 失败（需要 UTF-8）：{error}"))?;
        let markdown = markdown
            .strip_prefix('\u{feff}')
            .unwrap_or(&markdown)
            .to_string();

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

        let (mut project, version) = store
            .import_markdown_project(&name, path, &markdown)
            .map_err(|error| error.to_string())?;
        let author = self.author_input.read(cx).value().to_string();
        project
            .set_metadata(author.trim().to_string(), self.language.code())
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
        let markdown = match store.read_project_draft(&project_id) {
            Ok(markdown) => markdown,
            Err(error) => {
                self.notice = Some(format!("打开草稿失败：{error}"));
                cx.notify();
                return;
            }
        };
        // Legacy drafts may still carry a UTF-8 BOM; strip it before the editor
        // so offsets and line checks see the real first character.
        let markdown = markdown
            .strip_prefix('\u{feff}')
            .unwrap_or(&markdown)
            .to_string();
        let chars = text_stats(&markdown).chars;
        let scope = detect_scope(&markdown);
        let (rows, issues) = analyze_annotations(&markdown, scope);
        let current_version = self
            .projects
            .iter()
            .find(|project| project.id() == &project_id)
            .and_then(|project| project.current_version.clone());
        let mut source_version = current_version.clone();
        let mut source_map = source_version
            .as_ref()
            .and_then(|version_id| store.load_source_map(&project_id, version_id).ok());
        if source_map.is_none() {
            source_version = None;
            if let Ok(scan) = store.list_versions(&project_id) {
                for version in scan.versions {
                    if let Ok(map) = store.load_source_map(&project_id, version.id()) {
                        source_version = Some(version.id().clone());
                        source_map = Some(map);
                        break;
                    }
                }
            }
        }
        let source_stale = source_map.is_some() && source_version != current_version;
        let show_source = source_map.is_some();
        let editor = cx.new(|cx| {
            EditorState::new(window, cx)
                .language("markdown")
                .default_value(markdown)
        });
        let edit_subscription = cx.subscribe_in(
            &editor,
            window,
            |this, _editor, _event: &InputEditsEvent, _window, cx| {
                if let Some(draft) = &mut this.draft {
                    draft.dirty = true;
                    draft.status = "未保存 · 自动保存中".to_string();
                }
                cx.notify();
            },
        );
        let save_task = self.spawn_draft_autosave(window, cx);
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        self.draft = Some(DraftState {
            project_id,
            editor: editor.clone(),
            dirty: false,
            status: format!("已保存 · {chars} 字符"),
            scope,
            rows,
            issues,
            selected_marker: None,
            source_map,
            source_version,
            source_stale,
            tab: if show_source {
                DraftTab::Source
            } else {
                DraftTab::Annotations
            },
            _edit_subscription: edit_subscription,
            _save_task: Some(save_task),
        });
        self.notice = None;
        editor.update(cx, |state, cx| state.focus(window, cx));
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
                    .timer(Duration::from_millis(1800))
                    .await;
                let keep = this
                    .update_in(cx, |this, window, cx| {
                        if this.draft.as_ref().is_some_and(|draft| draft.dirty) {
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

    fn save_draft(&mut self, _window: &mut Window, cx: &mut Context<Self>, notify: bool) -> bool {
        let Some((project_id, text)) = self.draft.as_ref().map(|draft| {
            (
                draft.project_id.clone(),
                draft.editor.read(cx).value().to_string(),
            )
        }) else {
            return false;
        };
        let Some(store) = self.store.clone() else {
            self.set_draft_status("工作区不可用".to_string());
            return false;
        };
        match store.write_project_draft(&project_id, &text) {
            Ok(()) => {
                self.set_draft_status(format!("已保存 · {} 字符", text_stats(&text).chars));
                if let Some(draft) = &mut self.draft {
                    draft.dirty = false;
                }
                self.refresh_draft_analysis(cx);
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

    fn refresh_draft_analysis(&mut self, cx: &mut Context<Self>) {
        let Some((text, scope)) = self
            .draft
            .as_ref()
            .map(|draft| (draft.editor.read(cx).value().to_string(), draft.scope))
        else {
            return;
        };
        let (rows, issues) = analyze_annotations(&text, scope);
        if let Some(draft) = &mut self.draft {
            draft.rows = rows;
            draft.issues = issues;
        }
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
        }
        self.refresh_draft_analysis(cx);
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
            self.refresh_draft_analysis(cx);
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

    fn toggle_draft_scope(&mut self, cx: &mut Context<Self>) {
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
        self.refresh_draft_analysis(cx);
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
        editor.update(cx, |state, cx| {
            state.set_selected_range(offset..offset, cx);
            state.focus(window, cx);
        });
        if let Some(draft) = &mut self.draft {
            draft.selected_marker = None;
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
        self.source_page = None;
        self._source_page_poll = None;
        self.source_page_error = None;
        self.source_page = Some(SourcePageState::open(
            pdf_path,
            &cache_root,
            target_page - 1,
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
            MarkdownFormat::List => prefix_line(&text, range.start, "- "),
        };
        editor.update(cx, |state, cx| {
            state.replace_text_in_range(Some(replace_range), &replacement, window, cx);
            state.set_selected_range(cursor..cursor, cx);
            state.focus(window, cx);
        });
        self.refresh_draft_analysis(cx);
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
                self.set_draft_status(format!("已创建版本 {id} · {} 字符", version.stats.chars));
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
        self.project_open = true;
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
        _window: &mut Window,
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
        let old = match store.read_version_draft(&version) {
            Ok(markdown) => markdown,
            Err(error) => {
                self.notice = Some(format!("读取版本快照失败：{error}"));
                cx.notify();
                return;
            }
        };
        let new = match store.read_project_draft(&project_id) {
            Ok(markdown) => markdown,
            Err(error) => {
                self.notice = Some(format!("读取工作草稿失败：{error}"));
                cx.notify();
                return;
            }
        };
        let (lines, stats) = diff_lines(&old, &new);
        self.diff = Some(DiffState {
            project_id,
            version,
            lines,
            stats,
            status: format!("新增 {} 行 · 删除 {} 行", stats.added, stats.removed),
        });
        self.notice = None;
        cx.notify();
    }

    fn close_diff(&mut self, cx: &mut Context<Self>) {
        self.diff = None;
        self.project_open = true;
        self.load_projects();
        self.load_detail();
        cx.notify();
    }

    fn restore_diff_version(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        let Some((project_id, version)) = self
            .diff
            .as_ref()
            .map(|diff| (diff.project_id.clone(), diff.version.clone()))
        else {
            return;
        };
        let Some(store) = self.store.clone() else {
            self.set_diff_status("工作区不可用".to_string());
            cx.notify();
            return;
        };
        let mut project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.set_diff_status(format!("读取项目失败：{error}"));
                cx.notify();
                return;
            }
        };
        let note = format!("恢复自 {}", short_id(version.id().as_str()));
        match store.restore_version(&mut project, &version, &note) {
            Ok(restored) => {
                let restored_id = short_id(restored.id().as_str());
                let source_id = short_id(version.id().as_str());
                self.notice = Some(format!("已恢复版本 {source_id}，并创建版本 {restored_id}"));
                self.diff = None;
                self.selected = Some(project_id);
                self.project_open = true;
                self.load_projects();
                self.load_detail();
            }
            Err(error) => self.set_diff_status(format!("恢复失败：{error}")),
        }
        cx.notify();
    }

    fn set_diff_status(&mut self, status: String) {
        if let Some(diff) = &mut self.diff {
            diff.status = status;
        }
    }

    fn start_build(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.build.is_some() {
            self.notice = Some("已有构建任务在运行".to_string());
            cx.notify();
            return;
        }
        if let Some(error) = self.sidecar.error() {
            self.notice = Some(error.to_string());
            cx.notify();
            return;
        }
        if let Err(error) = self.sidecar.client().health() {
            self.notice = Some(format!("sidecar 不可用：{error}"));
            cx.notify();
            return;
        }
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用".to_string());
            cx.notify();
            return;
        };
        let Some(project_id) = self.selected.clone() else {
            self.notice = Some("请先选择项目".to_string());
            cx.notify();
            return;
        };
        let mut project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.notice = Some(format!("读取项目失败：{error}"));
                cx.notify();
                return;
            }
        };
        let version = match store.ensure_version_from_draft(&mut project, "构建前保存") {
            Ok(version) => version,
            Err(error) => {
                self.notice = Some(format!("保存构建版本失败：{error}"));
                cx.notify();
                return;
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
            return;
        }
        let _ = store.append_task_event(&task, TaskEvent::Created);
        if let Err(error) = task.start(now) {
            self.notice = Some(format!("启动任务失败：{error}"));
            cx.notify();
            return;
        }
        if let Err(error) = store.save_task(&task) {
            self.notice = Some(format!("保存任务失败：{error}"));
            cx.notify();
            return;
        }
        let _ = store.append_task_event(&task, TaskEvent::Started);

        let output_dir = store
            .cache_dir(&project_id)
            .join("builds")
            .join(task.id().as_str());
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
            return;
        }

        let markdown_path = store.version_draft_path(&project_id, version.id());
        let submitted = self.sidecar.client().submit_build(
            task.id().as_str(),
            &markdown_path.to_string_lossy(),
            &output_dir.to_string_lossy(),
            &project.name,
            &project.author,
            &project.language,
        );
        match submitted {
            Ok(_) => {
                self.build = Some(BuildState {
                    project_id: project_id.clone(),
                    version,
                    task,
                    started_at: now,
                    errors: 0,
                });
                self.build_outcome = self
                    .build_outcome
                    .take()
                    .filter(|outcome| outcome.project_id != project_id);
                self.notice = None;
                self._build_poll = Some(self.spawn_build_poll(window, cx));
                self.load_projects();
                self.load_detail();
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
            }
        }
        cx.notify();
    }

    fn cancel_build(&mut self, cx: &mut Context<Self>) {
        let Some(task_id) = self
            .build
            .as_ref()
            .map(|build| build.task.id().as_str().to_string())
        else {
            return;
        };
        let _ = self.sidecar.client().cancel(&task_id);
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
    ) {
        if let Some(error) = self.sidecar.error() {
            self.notice = Some(error.to_string());
            cx.notify();
            return;
        }
        if let Err(error) = self.sidecar.client().health() {
            self.notice = Some(format!("sidecar 不可用：{error}"));
            cx.notify();
            return;
        }
        let Some(store) = self.store.clone() else {
            self.notice = Some("工作区不可用，无法重试任务".to_string());
            cx.notify();
            return;
        };
        let original = match store.load_task(&project_id, &task_id) {
            Ok(task) => task,
            Err(error) => {
                self.notice = Some(format!("读取任务失败：{error}"));
                cx.notify();
                return;
            }
        };
        if original.kind == TaskKind::Extract && self.produce.is_some() {
            self.notice = Some("已有 PDF 制作任务在运行，请先等待或取消".to_string());
            cx.notify();
            return;
        }
        if original.kind == TaskKind::Rebuild && self.build.is_some() {
            self.notice = Some("已有构建任务在运行，请先等待或取消".to_string());
            cx.notify();
            return;
        }
        if original.kind == TaskKind::Export {
            self.notice = Some("暂不支持重试导出任务".to_string());
            cx.notify();
            return;
        }
        let project = match store.load_project(&project_id) {
            Ok(project) => project,
            Err(error) => {
                self.notice = Some(format!("读取项目失败：{error}"));
                cx.notify();
                return;
            }
        };
        let now = now_millis();
        let mut task = match store.retry_task(&project_id, &task_id, now) {
            Ok(task) => task,
            Err(error) => {
                self.notice = Some(format!("无法重试任务：{error}"));
                cx.notify();
                return;
            }
        };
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
            self.load_detail();
            cx.notify();
            return;
        }
        self.selected = Some(project_id);
        self.load_projects();
        self.load_detail();
        cx.notify();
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
        self.sidecar
            .client()
            .submit_extract(ExtractRequest {
                task_id: task.id().as_str(),
                source: &source,
                output_dir: &output,
                title: &project.name,
                author: &project.author,
                language: &project.language,
                pages: &pages,
                password: "",
                model: "vlm",
            })
            .map_err(|error| format!("提交 PDF 任务失败：{error}"))?;
        self.produce = Some(ProduceState {
            project_id: project.id().clone(),
            task: task.clone(),
            started_at: now,
            errors: 0,
        });
        self.notice = Some("已重新提交 PDF 制作任务".to_string());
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
        let output_dir = store
            .cache_dir(project.id())
            .join("builds")
            .join(task.id().as_str());
        fs::create_dir_all(&output_dir).map_err(|error| format!("创建构建目录失败：{error}"))?;
        task.start(now).map_err(|error| error.to_string())?;
        store
            .save_task(task)
            .map_err(|error| format!("保存任务失败：{error}"))?;
        let _ = store.append_task_event(task, TaskEvent::Started);
        self.sidecar
            .client()
            .submit_build(
                task.id().as_str(),
                &markdown_path.to_string_lossy(),
                &output_dir.to_string_lossy(),
                &project.name,
                &project.author,
                &project.language,
            )
            .map_err(|error| format!("提交构建失败：{error}"))?;
        self.build = Some(BuildState {
            project_id: project.id().clone(),
            version,
            task: task.clone(),
            started_at: now,
            errors: 0,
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
        cx.spawn_in(window, async move |_this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(500))
                    .await;
                let keep = this
                    .update_in(cx, |this, _window, cx| this.poll_build_once(cx))
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
    }

    fn poll_build_once(&mut self, cx: &mut Context<Self>) -> bool {
        let Some((project_id, version, mut task, started_at, errors)) =
            self.build.as_ref().map(|build| {
                (
                    build.project_id.clone(),
                    build.version.clone(),
                    build.task.clone(),
                    build.started_at,
                    build.errors,
                )
            })
        else {
            return false;
        };
        let task_id = task.id().as_str().to_string();
        let now = now_millis();
        if now.saturating_sub(started_at) > 30 * 60 * 1000 {
            return self.finish_build_failure(&project_id, &mut task, "构建超时（30 分钟）", cx);
        }

        let status = match self.sidecar.client().build(&task_id) {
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
            if task.stage != stage || task.label != label {
                let _ = task.progress(stage, label);
                if let Some(store) = &self.store {
                    let _ = store.save_task(&task);
                }
                self.update_detail_task(&task);
                if let Some(build) = &mut self.build {
                    build.task = task;
                }
                cx.notify();
            }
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
            self.notice = Some("构建已取消".to_string());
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
        self.build_outcome = Some(BuildOutcome {
            project_id: project_id.clone(),
            version_id: version.id().clone(),
            epub: book_path,
            preview_index: PathBuf::from(preview_index),
            chapters,
            images,
            warnings,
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
        let _ = project_id;
        self.build = None;
        self.notice = Some(format!("构建失败：{error}"));
        self.load_detail();
        cx.notify();
        false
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
