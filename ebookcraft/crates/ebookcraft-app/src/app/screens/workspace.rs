//! Running / done / failed task workspace.
//!
//! One workspace layout serves every task state: the left pane mirrors the
//! source (rendered PDF page with bbox overlay or Markdown text), the right pane
//! shows the generated book page, and the filmstrip navigates source pages.
//! Actions are wired to real task/build/export operations only.

use super::super::*;
use super::new_project::option_chip;
use crate::ui::book_page::{BookPage, render_book_page};
use crate::ui::components::{count_badge, status_chip, task_progress, toggle_pill};
use crate::ui::util::{elapsed_label, open_path, stage_progress};
use gpui_kit::component::{h_resizable, resizable_panel};

fn summary_card(
    title: impl Into<String>,
    detail: impl Into<String>,
    tone: Rgba,
    bg: Rgba,
) -> AnyElement {
    div()
        .p(px(12.0))
        .rounded(px(12.0))
        .bg(bg)
        .border_1()
        .border_color(LINE)
        .flex()
        .flex_col()
        .gap(px(4.0))
        .child(
            Label::new(title.into())
                .text_size(px(12.5))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tone),
        )
        .child(
            Label::new(detail.into())
                .text_size(px(11.0))
                .line_height(px(17.5))
                .text_color(MUTED),
        )
        .into_any_element()
}

fn split_heading_title(text: &str) -> (String, String) {
    let trimmed = text.trim();
    for separator in ['·', '，', '：', ':'] {
        if let Some((_, tail)) = trimmed.rsplit_once(separator) {
            let tail = tail.trim();
            if !tail.is_empty() && tail != trimmed {
                return (trimmed.to_string(), tail.to_string());
            }
        }
    }
    (String::new(), trimmed.to_string())
}

fn snapshot_live_pages(snapshot: &WorkspaceSnapshot) -> usize {
    snapshot
        .translated_preview
        .as_ref()
        .and_then(|preview| preview.live_pages)
        .unwrap_or(0)
}

fn snapshot_total_pages(snapshot: &WorkspaceSnapshot, source_page_count: usize) -> usize {
    let map_pages = snapshot
        .source_map
        .as_ref()
        .map(|map| {
            let group_max = map.groups.iter().map(|group| group.page).max().unwrap_or(0);
            map.pages.max(group_max)
        })
        .unwrap_or(0);
    source_page_count
        .max(map_pages)
        .max(snapshot_live_pages(snapshot))
}

fn collect_preview_source_lines(blocks: &[PreviewBlock], lines: &mut Vec<String>) {
    for block in blocks {
        match block {
            PreviewBlock::Heading { text, .. }
            | PreviewBlock::Paragraph(text)
            | PreviewBlock::Quote(text)
            | PreviewBlock::ListItem(text)
            | PreviewBlock::Code(text)
            | PreviewBlock::Formula { text, .. } => {
                let cleaned = preview::clean_inline(text.trim())
                    .trim_start_matches('#')
                    .trim()
                    .to_string();
                if !cleaned.is_empty() {
                    lines.push(cleaned);
                }
            }
            PreviewBlock::Image { alt, .. } => {
                let alt = alt.trim();
                if !alt.is_empty() {
                    lines.push(alt.to_string());
                }
            }
            PreviewBlock::BilingualPair { source, .. } => {
                collect_preview_source_lines(source, lines);
            }
            PreviewBlock::Rule => {}
        }
    }
}

struct WorkspacePreviewView {
    blocks: Vec<PreviewBlock>,
    pair_layout: PairLayout,
    title_translation: Option<String>,
    has_bilingual_pairs: bool,
    translated: bool,
    chapter_label: String,
    page_label: String,
}

fn workspace_chapter_for_page(snapshot: &WorkspaceSnapshot, page: usize, fallback: &str) -> String {
    snapshot
        .source_map
        .as_ref()
        .and_then(|map| {
            let group = map
                .groups
                .iter()
                .find(|group| group.page == page || (group.printed > 0 && group.printed == page))?;
            let offset = group.blocks.iter().map(|block| block.md_start).min()?;
            snapshot
                .outline
                .iter()
                .rfind(|row| row.offset <= offset)
                .map(|row| row.title.clone())
        })
        .or_else(|| {
            snapshot
                .outline
                .iter()
                .find(|row| row.level <= 2)
                .map(|row| row.title.clone())
        })
        .filter(|title| !title.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn workspace_preview_view(
    workspace: &TaskWorkspaceState,
    project_name: &str,
    page: usize,
) -> WorkspacePreviewView {
    let snapshot = &workspace.snapshot;
    if let Some(reader) = workspace.preview_reader.as_ref() {
        let blocks = reader.current_blocks().to_vec();
        let has_bilingual_pairs = reader.has_bilingual_pairs()
            || snapshot
                .translated_preview
                .as_ref()
                .is_some_and(|preview| preview.has_bilingual_pairs)
            || blocks.iter().any(PreviewBlock::has_bilingual_pair);
        return WorkspacePreviewView {
            blocks,
            pair_layout: reader.pair_layout(),
            title_translation: reader.title_translation().or_else(|| {
                snapshot
                    .translated_preview
                    .as_ref()
                    .and_then(|preview| preview.title_translation.clone())
            }),
            has_bilingual_pairs,
            translated: true,
            chapter_label: reader.chapter_title(),
            page_label: format!(
                "第 {}/{} 页",
                reader.page_index() + 1,
                reader.chapter_page_count()
            ),
        };
    }
    let source = workspace_fallback_preview_blocks(snapshot);
    let ranges = preview_block_ranges(source);
    let total = ranges.len();
    let page_index = workspace.preview_page.min(total.saturating_sub(1));
    let blocks = ranges
        .get(page_index)
        .map(|(start, end)| source[*start..*end].to_vec())
        .unwrap_or_default();
    let translated_preview = snapshot
        .translated_preview
        .as_ref()
        .filter(|preview| !preview.blocks.is_empty());
    let has_bilingual_pairs = translated_preview.is_some_and(|preview| preview.has_bilingual_pairs)
        || blocks.iter().any(PreviewBlock::has_bilingual_pair);
    let chapter_label = if snapshot.task.status.is_active() {
        translated_preview
            .and_then(|preview| preview.live_chapter.clone())
            .unwrap_or_else(|| workspace_chapter_for_page(snapshot, page, project_name))
    } else {
        workspace_chapter_for_page(snapshot, page, project_name)
    };
    WorkspacePreviewView {
        blocks,
        pair_layout: translated_preview
            .map(|preview| preview.pair_layout)
            .unwrap_or_default(),
        title_translation: translated_preview.and_then(|preview| preview.title_translation.clone()),
        has_bilingual_pairs,
        translated: translated_preview.is_some(),
        chapter_label,
        page_label: if total > 0 {
            format!("第 {}/{} 页", page_index + 1, total)
        } else {
            "暂无预览".to_string()
        },
    }
}

fn image_resolver(
    version_dir: Option<PathBuf>,
    project_dir: Option<PathBuf>,
    source_parent: Option<PathBuf>,
) -> impl Fn(&str) -> Option<PathBuf> {
    move |relative: &str| {
        if relative.starts_with("data:") {
            return crate::ui::preview_html::materialize_data_url(relative);
        }
        let path = Path::new(relative);
        if path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        let mut candidates = Vec::new();
        if let Some(dir) = &version_dir {
            candidates.push(dir.join(path));
        }
        if let Some(dir) = &project_dir {
            candidates.push(dir.join(path));
        }
        if let Some(dir) = &source_parent {
            candidates.push(dir.join(path));
        }
        candidates.into_iter().find(|candidate| candidate.is_file())
    }
}

impl Home {
    pub(crate) fn workspace_screen(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(workspace) = self.task_workspace.as_ref() else {
            return div().into_any_element();
        };
        let snapshot = &workspace.snapshot;
        let task = &snapshot.task;
        let project = self
            .projects
            .iter()
            .find(|project| project.id() == &workspace.project_id);
        let project_name = project
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "项目".to_string());

        let live_task = if let Some(produce) = self
            .produce
            .as_ref()
            .filter(|produce| produce.task.id() == task.id())
        {
            Some(&produce.task)
        } else {
            self.build
                .as_ref()
                .filter(|build| build.task.id() == task.id())
                .map(|build| &build.task)
        };
        let active = live_task.filter(|live| live.status.is_active());
        let is_succeeded =
            task.status == ebookcraft_core::TaskStatus::Succeeded && active.is_none();
        let is_failed = matches!(
            task.status,
            ebookcraft_core::TaskStatus::Failed
                | ebookcraft_core::TaskStatus::Interrupted
                | ebookcraft_core::TaskStatus::Canceled
        ) && active.is_none();
        let can_cancel = active.is_some();
        let can_retry = is_failed && task.kind != TaskKind::Export;

        let (status_label, status_fg, status_bg) = if let Some(live) = active {
            if live.stage == "cancelling" {
                ("取消中…".to_string(), MUTED, ACTIVE_BG)
            } else {
                let verb = match task.kind {
                    TaskKind::Extract => "识别中",
                    TaskKind::Rebuild => "重新生成中",
                    TaskKind::Export => "导出中",
                };
                let detail = if live.label.trim().is_empty() {
                    live.stage.as_str()
                } else {
                    live.label.as_str()
                };
                (format!("{verb} · {detail}"), GREEN, GREEN_SOFT)
            }
        } else if is_succeeded {
            if snapshot.draft_changed {
                ("精修中 · 待重新生成".to_string(), AMBER, AMBER_SOFT)
            } else if !snapshot.issues.is_empty() {
                (
                    format!("已完成 · {} 条建议", snapshot.issues.len()),
                    GREEN,
                    GREEN_SOFT,
                )
            } else {
                ("已完成 · 检查通过".to_string(), GREEN, GREEN_SOFT)
            }
        } else if task.status == ebookcraft_core::TaskStatus::Canceled {
            ("已取消 · 可重试".to_string(), MUTED, ACTIVE_BG)
        } else if can_retry {
            (format!("{} · 可重试", task.status.label()), RED, RED_SOFT)
        } else {
            (task.status.label().to_string(), RED, RED_SOFT)
        };

        let project_id_for_head = workspace.project_id.clone();

        let mut head_actions = div().flex().items_center().gap(px(6.0));
        if let Some(live) = active {
            if can_cancel && live.stage != "cancelling" {
                let cancels_produce = self
                    .produce
                    .as_ref()
                    .is_some_and(|produce| produce.task.id() == task.id());
                head_actions = head_actions.child(
                    Button::new(format!("ws-cancel-{}", task.id()))
                        .label("取消")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if cancels_produce {
                                this.cancel_produce(cx);
                            } else {
                                this.cancel_build(cx);
                            }
                        })),
                );
            } else if live.stage == "cancelling" {
                head_actions = head_actions.child(
                    Label::new("正在取消…")
                        .text_size(px(11.0))
                        .text_color(MUTED),
                );
            }
        } else if is_succeeded {
            let rebuild_project = workspace.project_id.clone();
            let polish_project = project_id_for_head.clone();
            head_actions = head_actions
                .child(
                    Button::new(format!("ws-rebuild-{}", task.id()))
                        .label("重新生成")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.selected = Some(rebuild_project.clone());
                            if let Some(new_id) = this.start_build(window, cx) {
                                let project_id = rebuild_project.clone();
                                this.open_task_workspace(project_id, new_id, window, cx);
                            }
                        })),
                )
                .child(
                    toggle_pill(format!("ws-polish-{}", task.id()), "精修", false).on_click(
                        cx.listener(move |this, _, window, cx| {
                            this.open_draft(polish_project.clone(), window, cx);
                        }),
                    ),
                );
            let folder = self.store.as_ref().map(|store| {
                snapshot
                    .version_id
                    .as_ref()
                    .map(|version_id| store.version_dir(&workspace.project_id, version_id))
                    .filter(|path| path.is_dir())
                    .unwrap_or_else(|| store.project_dir(&workspace.project_id))
            });
            if let Some(folder) = folder {
                head_actions = head_actions.child(
                    Button::new(format!("ws-folder-{}", task.id()))
                        .label("打开文件夹")
                        .compact()
                        .secondary()
                        .on_click(cx.listener(move |_this, _, _, _| {
                            open_path(&folder);
                        })),
                );
            }
            let export_project = project_id_for_head.clone();
            let export_version = snapshot.version_id.clone();
            head_actions = head_actions.child(
                Button::new(format!("ws-export-{}", task.id()))
                    .label("导出 EPUB")
                    .compact()
                    .primary()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_export(
                            export_project.clone(),
                            export_version.clone(),
                            window,
                            cx,
                        );
                    })),
            );
        } else if is_failed {
            if can_retry {
                let retry_project = workspace.project_id.clone();
                let retry_task = workspace.task_id.clone();
                let retry_use_ocr_cache = workspace.retry_use_ocr_cache;
                let retry_ocr_tier = workspace.retry_ocr_tier;
                let retry_is_pdf_extract = task.kind == TaskKind::Extract
                    && SourceKind::from_path(&task.input.source) == Some(SourceKind::Pdf);
                head_actions = head_actions.child(
                    Button::new(format!("ws-retry-{}", task.id()))
                        .label("重试")
                        .compact()
                        .primary()
                        .on_click(cx.listener(move |this, _, window, cx| {
                            if let Some(new_id) = this.retry_task_with_options(
                                retry_project.clone(),
                                retry_task.clone(),
                                retry_is_pdf_extract.then_some(retry_use_ocr_cache),
                                retry_is_pdf_extract.then_some(retry_ocr_tier),
                                window,
                                cx,
                            ) {
                                let project_id = retry_project.clone();
                                this.open_task_workspace(project_id, new_id, window, cx);
                            }
                        })),
                );
            }
            let has_draft = self
                .store
                .as_ref()
                .is_some_and(|store| store.project_draft_path(&workspace.project_id).exists());
            if has_draft {
                let polish_project = workspace.project_id.clone();
                head_actions = head_actions.child(
                    toggle_pill(format!("ws-failed-polish-{}", task.id()), "精修", false).on_click(
                        cx.listener(move |this, _, window, cx| {
                            this.open_draft(polish_project.clone(), window, cx);
                        }),
                    ),
                );
            }
        }

        let mut head_progress = div().flex().items_center().gap(px(8.0));
        if let Some(live) = active {
            let percent = self
                .live_task_progress(task.id())
                .unwrap_or_else(|| stage_progress(&live.stage));
            let elapsed = elapsed_label(live.started_at, live.finished_at);
            head_progress = head_progress.child(
                div()
                    .w(px(150.0))
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(task_progress(
                        format!("ws-head-progress-{}", task.id()),
                        percent,
                    ))
                    .child(
                        Label::new(if elapsed.is_empty() {
                            format!("{}%", percent.round())
                        } else {
                            format!("{}% · 已用 {}", percent.round(), elapsed)
                        })
                        .text_size(px(10.5))
                        .text_color(MUTED),
                    ),
            );
        }

        let workspace_head = div()
            .h(px(58.0))
            .flex_shrink_0()
            .px(px(18.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .bg(PANEL_BG)
            .border_b_1()
            .border_color(LINE)
            .child(
                Button::new("ws-back")
                    .label("←")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, _, cx| this.close_task_workspace(cx))),
            )
            .child(
                div()
                    .max_w(px(300.0))
                    .truncate()
                    .text_size(px(14.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(INK)
                    .child(project_name.clone()),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(7.0))
                    .px(px(10.0))
                    .py(px(5.0))
                    .rounded_full()
                    .bg(status_bg)
                    .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(status_fg))
                    .child(
                        Label::new(status_label)
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(status_fg),
                    ),
            )
            .when(active.is_some(), |this| this.child(head_progress))
            .child(div().flex_1())
            .child(head_actions);

        let notice_banner = self.notice.as_ref().map(|notice| {
            let failed =
                notice.contains("失败") || notice.contains("不可用") || notice.contains("错误");
            let success =
                notice.contains("已保存") || notice.contains("已重新") || notice.contains("已提交");
            let (bg, border, fg) = if failed {
                (RED_SOFT, RED_LINE, RED)
            } else if success {
                (GREEN_SOFT, GREEN_LINE, GREEN)
            } else {
                (AMBER_SOFT, AMBER_LINE, AMBER)
            };
            div()
                .px(px(18.0))
                .py(px(7.0))
                .bg(bg)
                .border_b_1()
                .border_color(border)
                .child(
                    Label::new(notice.clone())
                        .text_size(px(11.0))
                        .text_color(fg),
                )
                .into_any_element()
        });

        let source_pane = self.workspace_source_pane(workspace, active.is_some(), cx);
        let book_pane = self.workspace_book_pane(workspace, &project_name, active, is_failed, cx);
        let filmstrip = self.workspace_filmstrip(workspace, is_succeeded, cx);

        div()
            .size_full()
            .flex()
            .flex_col()
            .font_family("Microsoft YaHei")
            .bg(APP_BG)
            .child(self.header(cx))
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .flex_col()
                    .child(workspace_head)
                    .when_some(notice_banner, |this, banner| this.child(banner))
                    .child(
                        div().flex_1().min_h(px(0.0)).min_w(px(0.0)).child(
                            h_resizable(format!("workspace-panes-{}", task.id()))
                                .child(
                                    resizable_panel()
                                        .size(px(520.0))
                                        .size_range(px(360.0)..px(760.0))
                                        .child(
                                            div()
                                                .size_full()
                                                .bg(PANE_SOURCE_BG)
                                                .border_r_1()
                                                .border_color(LINE_STRONG)
                                                .child(source_pane),
                                        ),
                                )
                                .child(resizable_panel().child(book_pane)),
                        ),
                    )
                    .child(filmstrip),
            )
            .into_any_element()
    }

    fn workspace_source_pane(
        &self,
        workspace: &TaskWorkspaceState,
        active: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let snapshot = &workspace.snapshot;
        let issue_count = snapshot.issues.len()
            + usize::from(matches!(
                snapshot.task.status,
                ebookcraft_core::TaskStatus::Failed
                    | ebookcraft_core::TaskStatus::Interrupted
                    | ebookcraft_core::TaskStatus::Canceled
            ));
        let mut tabs = div()
            .h(px(46.0))
            .flex_shrink_0()
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(2.0))
            .bg(PANEL_BG)
            .border_b_1()
            .border_color(LINE);
        for tab in [ReviewTab::Source, ReviewTab::Structure, ReviewTab::Issues] {
            let selected = workspace.tab == tab;
            let count = match tab {
                ReviewTab::Issues => issue_count,
                _ => 0,
            };
            tabs = tabs.child(
                div()
                    .id(format!("ws-tab-{}", tab.label()))
                    .h_full()
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .border_b_2()
                    .border_color(if selected { GREEN } else { PANEL_BG })
                    .on_click(
                        cx.listener(move |this, _, _, cx| this.task_workspace_set_tab(tab, cx)),
                    )
                    .child(
                        Label::new(tab.label())
                            .text_size(px(12.0))
                            .font_weight(if selected {
                                FontWeight::SEMIBOLD
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(if selected { INK } else { MUTED }),
                    )
                    .when(count > 0, |this| {
                        this.child(count_badge(count, AMBER, AMBER_SOFT))
                    }),
            );
        }

        let body = match workspace.tab {
            ReviewTab::Source => self.workspace_source_body(workspace, active, cx),
            ReviewTab::Structure => self.workspace_structure_body(workspace, cx),
            ReviewTab::Issues => self.workspace_issues_body(workspace, cx),
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(tabs)
            .child(body)
            .into_any_element()
    }

    fn workspace_source_body(
        &self,
        workspace: &TaskWorkspaceState,
        active: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let snapshot = &workspace.snapshot;
        let state = self.source_page.as_ref();
        let total_pages =
            snapshot_total_pages(snapshot, state.map(|state| state.page_count).unwrap_or(0));
        let page = if total_pages > 0 {
            workspace.page.clamp(1, total_pages)
        } else {
            workspace.page.max(1)
        };
        let page_label = if total_pages > 0 {
            format!("第 {page} / {total_pages} 页")
        } else {
            "原文".to_string()
        };
        let page_boxes = snapshot
            .source_map
            .as_ref()
            .map(|map| page_block_boxes(map, page))
            .unwrap_or_default();
        let can_nav = total_pages > 1 || state.is_some();
        let toolbar = div()
            .h(px(42.0))
            .flex_shrink_0()
            .px(px(14.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .border_b_1()
            .border_color(LINE)
            .child(Label::new(page_label).text_size(px(11.5)).text_color(MUTED))
            .when(!page_boxes.is_empty(), |this| {
                this.child(
                    Label::new(format!("{} 块", page_boxes.len()))
                        .text_size(px(10.5))
                        .text_color(FAINT),
                )
            })
            .child(div().flex_1())
            .when(can_nav, |this| {
                let prev_page = page.saturating_sub(1).max(1);
                let next_page = page.saturating_add(1).min(total_pages.max(1));
                this.child(
                    Button::new("ws-prev-page")
                        .label("上一页")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.task_workspace_go_page(prev_page, cx)
                        })),
                )
                .child(
                    Button::new("ws-next-page")
                        .label("下一页")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.task_workspace_go_page(next_page, cx)
                        })),
                )
            })
            .child(div().w(px(1.0)).h(px(16.0)).bg(LINE).mx(px(2.0)))
            .child(
                Button::new("ws-zoom-out")
                    .label("−")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, _, cx| this.task_workspace_zoom(-10, cx))),
            )
            .child(
                Label::new(format!("{}%", workspace.zoom))
                    .text_size(px(11.0))
                    .text_color(MUTED),
            )
            .child(
                Button::new("ws-zoom-in")
                    .label("＋")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, _, cx| this.task_workspace_zoom(10, cx))),
            );

        let stage_content = if let Some(state) = state {
            let scale = (workspace.zoom as f32 / 100.0).clamp(0.7, 1.6);
            let width = 470.0 * scale;
            let height = if state.width > 0.0 {
                state.height / state.width * width
            } else {
                width
            };
            let sheet = if state.has_image() {
                let selected_box = state
                    .bbox
                    .and_then(|bbox| page_boxes.iter().position(|item| item.bbox == bbox))
                    .or_else(|| (!page_boxes.is_empty()).then_some(0));
                let mut sheet = div()
                    .relative()
                    .w(px(width))
                    .h(px(height))
                    .bg(WHITE)
                    .border_1()
                    .border_color(LINE_STRONG)
                    .flex_shrink_0()
                    .child(img(state.image_path.clone()).w(px(width)).h(px(height)));
                for (index, item) in page_boxes.iter().enumerate() {
                    let (left, top, w, h) = normalized_bbox_rect(item.bbox, width, height);
                    let selected = selected_box == Some(index);
                    sheet = sheet.child(if selected {
                        div()
                            .absolute()
                            .left(px(left))
                            .top(px(top))
                            .w(px(w.max(2.0)))
                            .h(px(h.max(2.0)))
                            .border_2()
                            .border_color(BBOX_BORDER)
                            .bg(BBOX_FILL)
                    } else {
                        div()
                            .absolute()
                            .left(px(left))
                            .top(px(top))
                            .w(px(w.max(2.0)))
                            .h(px(h.max(2.0)))
                            .border_1()
                            .border_color(BBOX_MUTED_BORDER)
                            .bg(BBOX_MUTED_FILL)
                    });
                }
                if active {
                    sheet = sheet.child(
                        div()
                            .absolute()
                            .left(px(10.0))
                            .top(px(10.0))
                            .px(px(7.0))
                            .py(px(3.0))
                            .rounded(px(4.0))
                            .bg(AMBER_SOFT)
                            .border_1()
                            .border_color(AMBER_LINE)
                            .child(Label::new("识别中").text_size(px(10.0)).text_color(AMBER)),
                    );
                }
                sheet
            } else {
                div()
                    .w(px(470.0))
                    .min_h(px(560.0))
                    .bg(WHITE)
                    .border_1()
                    .border_color(LINE_STRONG)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        Label::new(if state.status.trim().is_empty() {
                            "正在渲染原页…".to_string()
                        } else {
                            state.status.clone()
                        })
                        .text_size(px(11.5))
                        .text_color(MUTED),
                    )
            };
            Some(sheet.into_any_element())
        } else if let Some(map) = &snapshot.source_map {
            let groups = map
                .groups
                .iter()
                .filter(|group| total_pages == 0 || group.page == page)
                .collect::<Vec<_>>();
            let blocks = groups
                .into_iter()
                .flat_map(|group| group.blocks.iter())
                .map(|block| {
                    let text = preview::clean_inline(block.text.trim())
                        .trim_start_matches('#')
                        .trim()
                        .to_string();
                    if text.is_empty() {
                        return div().into_any_element();
                    }
                    Label::new(text)
                        .text_size(px(13.0))
                        .line_height(px(23.0))
                        .text_color(INK)
                        .into_any_element()
                })
                .collect::<Vec<_>>();
            Some(
                div()
                    .w(px(470.0))
                    .min_h(px(560.0))
                    .bg(WHITE)
                    .border_1()
                    .border_color(LINE_STRONG)
                    .p(px(34.0))
                    .flex()
                    .flex_col()
                    .gap(px(9.0))
                    .font_family("SimSun")
                    .when(blocks.is_empty(), |this| {
                        this.child(
                            Label::new("这一页没有可显示的源文本。")
                                .text_size(px(12.0))
                                .text_color(FAINT),
                        )
                    })
                    .children(blocks)
                    .into_any_element(),
            )
        } else if !snapshot.markdown.is_empty() {
            Some(self.markdown_source_view(&snapshot.markdown, workspace.focus_line))
        } else if let Some(preview) = snapshot
            .translated_preview
            .as_ref()
            .filter(|preview| !preview.blocks.is_empty())
        {
            let mut lines = Vec::new();
            collect_preview_source_lines(&preview.blocks, &mut lines);
            let rows = lines
                .into_iter()
                .map(|text| {
                    Label::new(text)
                        .text_size(px(13.0))
                        .line_height(px(23.0))
                        .text_color(INK)
                        .into_any_element()
                })
                .collect::<Vec<_>>();
            Some(
                div()
                    .w(px(470.0))
                    .min_h(px(560.0))
                    .bg(WHITE)
                    .border_1()
                    .border_color(LINE_STRONG)
                    .p(px(34.0))
                    .flex()
                    .flex_col()
                    .gap(px(9.0))
                    .font_family("SimSun")
                    .when(rows.is_empty(), |this| {
                        this.child(
                            Label::new("正在等待这一页的原文…")
                                .text_size(px(12.0))
                                .text_color(FAINT),
                        )
                    })
                    .children(rows)
                    .into_any_element(),
            )
        } else {
            let hint = if active {
                "正在提取原文，完成后这里会显示源稿。"
            } else if snapshot.task.status == ebookcraft_core::TaskStatus::Succeeded {
                "这个任务没有可查看的原文。"
            } else {
                "任务没有生成原文。重试后再查看。"
            };
            Some(
                div()
                    .w(px(470.0))
                    .min_h(px(560.0))
                    .bg(WHITE)
                    .border_1()
                    .border_color(LINE_STRONG)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(Label::new(hint).text_size(px(12.0)).text_color(MUTED))
                    .into_any_element(),
            )
        };

        let hint = state
            .and_then(|state| {
                state
                    .bbox
                    .is_some()
                    .then_some("红框标出当前页的源文本区域。")
            })
            .unwrap_or(if active {
                "提取与生成过程中会逐步显示原文与成书。"
            } else {
                "点击左上角标签可切换原文、结构与问题。"
            });

        div()
            .size_full()
            .flex()
            .flex_col()
            .child(toolbar)
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(20.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .when_some(stage_content, |this, content| this.child(content)),
            )
            .child(
                div()
                    .px(px(14.0))
                    .py(px(8.0))
                    .border_t_1()
                    .border_color(LINE)
                    .child(Label::new(hint).text_size(px(10.0)).text_color(FAINT)),
            )
            .into_any_element()
    }

    fn markdown_source_view(&self, markdown: &str, focus_line: Option<usize>) -> AnyElement {
        let lines = markdown.lines().collect::<Vec<_>>();
        let total = lines.len();
        let anchor = focus_line.unwrap_or(1).clamp(1, total.max(1));
        let start = if total > 120 {
            anchor.saturating_sub(40).max(1)
        } else {
            1
        };
        let end = (start + 119).min(total);
        let rows = (start..=end)
            .map(|number| {
                let text = lines.get(number - 1).copied().unwrap_or("");
                let focused = focus_line == Some(number);
                div()
                    .w_full()
                    .flex()
                    .items_start()
                    .gap(px(10.0))
                    .px(px(4.0))
                    .py(px(2.0))
                    .rounded(px(4.0))
                    .when(focused, |this| this.bg(WARN_ROW_BG))
                    .child(
                        div()
                            .w(px(38.0))
                            .flex_shrink_0()
                            .text_right()
                            .text_size(px(10.0))
                            .text_color(if focused { AMBER } else { FAINT })
                            .child(number.to_string()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .text_size(px(12.0))
                            .line_height(px(21.0))
                            .text_color(if focused { INK } else { MUTED })
                            .child(if text.is_empty() {
                                " ".to_string()
                            } else {
                                text.to_string()
                            }),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        div()
            .w(px(520.0))
            .bg(WHITE)
            .border_1()
            .border_color(LINE_STRONG)
            .p(px(18.0))
            .flex()
            .flex_col()
            .gap(px(1.0))
            .child(
                Label::new(if total > 120 && focus_line.is_some() {
                    format!("Markdown 原文 · 第 {start}–{end} 行（共 {total} 行）")
                } else if total > 120 {
                    format!("Markdown 原文 · 第 1–{end} 行（共 {total} 行）")
                } else {
                    format!("Markdown 原文 · 共 {total} 行")
                })
                .text_size(px(10.5))
                .text_color(MUTED),
            )
            .children(rows)
            .into_any_element()
    }

    fn workspace_structure_body(
        &self,
        workspace: &TaskWorkspaceState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let rows = workspace
            .snapshot
            .outline
            .iter()
            .enumerate()
            .map(|(index, row)| {
                let offset = row.offset;
                div()
                    .id(format!("ws-outline-{}", offset))
                    .px(px(9.0))
                    .py(px(8.0))
                    .rounded(px(8.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.task_workspace_goto_offset(offset, cx)
                    }))
                    .child(
                        div()
                            .w(px(22.0))
                            .flex_shrink_0()
                            .text_right()
                            .text_size(px(10.0))
                            .text_color(FAINT)
                            .child(format!("{:02}", index + 1)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .truncate()
                            .text_size(px(11.5))
                            .text_color(if row.level == 1 { INK } else { MUTED })
                            .child(row.title.clone()),
                    )
                    .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(GREEN_LINE))
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let count = rows.len();

        div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(summary_card(
                format!("结构 · {count} 个标题"),
                "点击标题跳到对应原文页。",
                INK,
                PANEL_BG,
            ))
            .when(rows.is_empty(), |this| {
                this.child(
                    Label::new(if workspace.snapshot.task.status.is_active() {
                        "提取完成后会在这里列出章节标题。"
                    } else {
                        "这份文稿没有 Markdown 标题。"
                    })
                    .text_size(px(11.0))
                    .text_color(FAINT),
                )
            })
            .children(rows)
            .into_any_element()
    }

    fn workspace_issues_body(
        &self,
        workspace: &TaskWorkspaceState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let snapshot = &workspace.snapshot;
        let task = &snapshot.task;
        let is_failed = matches!(
            task.status,
            ebookcraft_core::TaskStatus::Failed
                | ebookcraft_core::TaskStatus::Interrupted
                | ebookcraft_core::TaskStatus::Canceled
        ) && !task.status.is_active();
        let is_active = task.status.is_active()
            && (self
                .produce
                .as_ref()
                .is_some_and(|produce| produce.task.id() == task.id())
                || self
                    .build
                    .as_ref()
                    .is_some_and(|build| build.task.id() == task.id())
                || task.status.is_active());

        let mut body = div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(8.0));

        if is_failed {
            let can_retry = task.kind != TaskKind::Export;
            let retry_project = workspace.project_id.clone();
            let retry_task = workspace.task_id.clone();
            let retry_use_ocr_cache = workspace.retry_use_ocr_cache;
            let retry_ocr_tier = workspace.retry_ocr_tier;
            let is_pdf_extract = task.kind == TaskKind::Extract
                && SourceKind::from_path(&task.input.source) == Some(SourceKind::Pdf);
            let mut card = div()
                .p(px(12.0))
                .rounded(px(12.0))
                .bg(RED_SOFT)
                .border_1()
                .border_color(RED_LINE)
                .flex()
                .flex_col()
                .gap(px(5.0))
                .child(
                    Label::new(format!("{} · 任务没有完成", task.status.label()))
                        .text_size(px(12.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(RED),
                )
                .child(
                    Label::new(
                        task.error
                            .clone()
                            .filter(|error| !error.trim().is_empty())
                            .unwrap_or_else(|| "任务被中断或取消，可以重试。".to_string()),
                    )
                    .text_size(px(11.0))
                    .line_height(px(17.5))
                    .text_color(MUTED),
                );
            if can_retry && is_pdf_extract {
                let mut tier_row = div()
                    .flex()
                    .items_center()
                    .gap(px(3.0))
                    .p(px(3.0))
                    .rounded(px(8.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE);
                for tier in OcrTier::ALL {
                    tier_row = tier_row.child(
                        option_chip(
                            format!("ws-retry-ocr-tier-{}", tier.value()),
                            tier.label(),
                            retry_ocr_tier == tier,
                            true,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(workspace) = this.task_workspace.as_mut() {
                                workspace.retry_ocr_tier = tier;
                            }
                            cx.notify();
                        })),
                    );
                }
                card = card
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .child(Label::new("OCR 档位").text_size(px(10.5)).text_color(MUTED))
                            .child(tier_row)
                            .child(
                                Label::new(retry_ocr_tier.hint())
                                    .text_size(px(10.5))
                                    .text_color(MUTED),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                toggle_pill(
                                    format!("ws-retry-ocr-cache-{}", task.id()),
                                    "使用 OCR 缓存",
                                    retry_use_ocr_cache,
                                )
                                .on_click(cx.listener(
                                    |this, _, _, cx| {
                                        if let Some(workspace) = this.task_workspace.as_mut() {
                                            workspace.retry_use_ocr_cache =
                                                !workspace.retry_use_ocr_cache;
                                        }
                                        cx.notify();
                                    },
                                )),
                            )
                            .child(
                                Label::new(if retry_use_ocr_cache {
                                    "重试时复用已完成的 OCR 分页"
                                } else {
                                    "重试时忽略已有缓存，重新识别"
                                })
                                .text_size(px(10.5))
                                .text_color(MUTED),
                            ),
                    );
            }
            if can_retry {
                let use_ocr_cache = is_pdf_extract.then_some(retry_use_ocr_cache);
                let ocr_tier = is_pdf_extract.then_some(retry_ocr_tier);
                card = card.child(
                    Button::new(format!("ws-issue-retry-{}", task.id()))
                        .label("重试任务")
                        .compact()
                        .primary()
                        .on_click(cx.listener(move |this, _, window, cx| {
                            if let Some(new_id) = this.retry_task_with_options(
                                retry_project.clone(),
                                retry_task.clone(),
                                use_ocr_cache,
                                ocr_tier,
                                window,
                                cx,
                            ) {
                                let project_id = retry_project.clone();
                                this.open_task_workspace(project_id, new_id, window, cx);
                            }
                        })),
                );
            }
            body = body.child(card);
        }

        let succeeded = task.status == ebookcraft_core::TaskStatus::Succeeded;
        if snapshot.issues.is_empty() {
            if is_active && !is_failed {
                body = body.child(summary_card(
                    "任务进行中",
                    "成书完成后会在这里检查标题转义、脚注连接与标注问题。",
                    INK,
                    PANEL_BG,
                ));
            } else if succeeded {
                let mut detail = "没有发现标题转义、脚注断链或标注问题。".to_string();
                if snapshot.draft_changed {
                    detail.push_str(" 草稿在生成后有改动，建议重新生成后再导出。");
                }
                body = body.child(summary_card("出版检查：通过", detail, GREEN, PANEL_BG));
            }
        } else {
            let title = format!("出版检查：建议修复 {} 项", snapshot.issues.len());
            let mut detail = "可以导出，但修一下会更稳；问题都可以定位回原文。".to_string();
            if snapshot.draft_changed {
                detail.push_str(" 草稿在生成后有改动，建议重新生成后再导出。");
            }
            body = body.child(summary_card(title, detail, INK, PANEL_BG));

            for (index, issue) in snapshot.issues.iter().enumerate() {
                let (tag, tag_fg, tag_bg) = match issue.level {
                    PublishIssueLevel::Advice => ("建议", AMBER, AMBER_SOFT),
                    PublishIssueLevel::Info => ("提示", BLUE, BLUE_SOFT),
                };
                let page = issue.page;
                let line = issue.line;
                let locate = if page > 0 {
                    format!("定位到第 {page} 页 →")
                } else {
                    format!("定位到第 {line} 行 →")
                };
                body = body.child(
                    div()
                        .p(px(11.0))
                        .rounded(px(11.0))
                        .bg(PANEL_BG)
                        .border_1()
                        .border_color(LINE)
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(7.0))
                                .child(status_chip(tag, tag_fg, tag_bg))
                                .child(
                                    Label::new(issue.title.clone())
                                        .text_size(px(12.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(INK),
                                ),
                        )
                        .child(
                            Label::new(issue.detail.clone())
                                .text_size(px(11.0))
                                .line_height(px(17.5))
                                .text_color(MUTED),
                        )
                        .child(
                            div()
                                .id(format!("ws-issue-locate-{}", index))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.task_workspace_locate_issue(page, line, cx)
                                }))
                                .child(
                                    Label::new(locate)
                                        .text_size(px(11.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(GREEN),
                                ),
                        ),
                );
            }
        }

        if succeeded {
            body = body.child(summary_card(
                "没有阻断导出的错误",
                "导出后仍可重新打开任务继续修改。",
                MUTED,
                PANEL_BG,
            ));
        }

        body.into_any_element()
    }

    fn workspace_book_pane(
        &self,
        workspace: &TaskWorkspaceState,
        project_name: &str,
        active: Option<&Task>,
        is_failed: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let snapshot = &workspace.snapshot;
        let state = self.source_page.as_ref();
        let total_pages =
            snapshot_total_pages(snapshot, state.map(|state| state.page_count).unwrap_or(0));
        let page = if total_pages > 0 {
            workspace.page.clamp(1, total_pages)
        } else {
            workspace.page.max(1)
        };
        let translated_preview = snapshot
            .translated_preview
            .as_ref()
            .filter(|preview| !preview.blocks.is_empty());
        let preview_view = workspace_preview_view(workspace, project_name, page);
        let mut blocks = preview_view.blocks;
        let mut title_translation = None;
        // Only show a page heading when the page actually starts with one;
        // continuation pages should not repeat the synthetic book title/author.
        let (kicker, title, subtitle) =
            if let Some(PreviewBlock::Heading { text, .. }) = blocks.first() {
                let heading = text.clone();
                blocks.remove(0);
                let (kicker, title) = split_heading_title(&heading);
                if preview_view.translated {
                    title_translation = preview_view.title_translation.clone();
                }
                (kicker, title, String::new())
            } else {
                (String::new(), String::new(), String::new())
            };
        let pair_layout = preview_view.pair_layout;
        let has_bilingual_pairs = preview_view.has_bilingual_pairs;
        let chapter_label = preview_view.chapter_label.clone();
        let page_label = preview_view.page_label.clone();

        let version_dir = snapshot.version_id.as_ref().and_then(|version_id| {
            self.store
                .as_ref()
                .map(|store| store.version_dir(&workspace.project_id, version_id))
        });
        let project_dir = self
            .store
            .as_ref()
            .map(|store| store.project_dir(&workspace.project_id));
        let source_parent = self
            .projects
            .iter()
            .find(|project| project.id() == &workspace.project_id)
            .and_then(|project| project.source.path.parent().map(Path::to_path_buf));
        let resolve_image = image_resolver(version_dir, project_dir, source_parent);

        let generating = if let Some(live) = active {
            let verb = match snapshot.task.kind {
                TaskKind::Extract => "正在提取书稿",
                TaskKind::Rebuild => "正在重新生成 EPUB",
                TaskKind::Export => "正在导出",
            };
            let detail = if live.label.trim().is_empty() {
                live.stage.as_str()
            } else {
                live.label.as_str()
            };
            Some(format!("{verb} · {detail}"))
        } else {
            None
        };
        let empty_text = if is_failed && blocks.is_empty() {
            Some("任务未完成，重试后可以在这里查看成书预览。".to_string())
        } else if active.is_some() && blocks.is_empty() {
            Some("提取完成后，这里会逐页显示整理好的成书。".to_string())
        } else {
            None
        };
        let source_note = if snapshot.source_map.is_some() && total_pages > 0 {
            format!("源 {page}")
        } else {
            String::new()
        };
        let page_no = if snapshot.source_map.is_some() && total_pages > 0 {
            page.to_string()
        } else {
            String::new()
        };
        let translating = self
            .store
            .as_ref()
            .and_then(|store| store.load_project(&workspace.project_id).ok())
            .is_some_and(|project| !project.translation.is_none());
        let compare = workspace.compare;
        let right_note = if active.is_some() {
            if has_bilingual_pairs {
                if compare {
                    "双语对照 · 实时".to_string()
                } else {
                    "仅译文 · 实时".to_string()
                }
            } else if translated_preview.is_some() {
                if translating {
                    "译文预览 · 实时".to_string()
                } else {
                    "实时预览".to_string()
                }
            } else if snapshot.source_map.is_some() && total_pages > 0 {
                format!("源自第 {page} 页")
            } else {
                "实时生成".to_string()
            }
        } else if snapshot.task.status == ebookcraft_core::TaskStatus::Succeeded {
            if has_bilingual_pairs {
                if compare {
                    "双语对照 · EPUB".to_string()
                } else {
                    "仅译文 · EPUB".to_string()
                }
            } else if translated_preview.is_some() {
                if translating {
                    "译文预览 · EPUB".to_string()
                } else {
                    "成书预览 · EPUB".to_string()
                }
            } else {
                "最终 EPUB".to_string()
            }
        } else {
            "未完成".to_string()
        };

        let book_page = render_book_page(BookPage {
            kicker,
            title,
            title_translation,
            subtitle,
            blocks: &blocks,
            pair_layout,
            zoom: workspace.zoom,
            compare,
            focus: None,
            source_note,
            page_no,
            generating,
            empty_text,
            resolve_image,
        });
        let zoom = workspace.zoom;

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(PANE_BOOK_BG)
            .child(
                div()
                    .h(px(46.0))
                    .flex_shrink_0()
                    .px(px(14.0))
                    .flex()
                    .items_center()
                    .border_b_1()
                    .border_color(LINE_STRONG)
                    .child(
                        div()
                            .h_full()
                            .px(px(8.0))
                            .flex()
                            .items_center()
                            .border_b_2()
                            .border_color(GREEN)
                            .child(
                                Label::new("成书预览")
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            ),
                    )
                    .child(div().flex_1())
                    .child(
                        Label::new(right_note)
                            .pr(px(6.0))
                            .text_size(px(10.5))
                            .text_color(MUTED),
                    ),
            )
            .child(
                div()
                    .h(px(46.0))
                    .flex_shrink_0()
                    .px(px(18.0))
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .border_b_1()
                    .border_color(LINE_STRONG)
                    .bg(PANEL_BG)
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .truncate()
                            .text_size(px(11.5))
                            .text_color(MUTED)
                            .child(format!("{chapter_label} · {page_label}")),
                    )
                    .child(
                        Button::new("ws-preview-prev")
                            .label("‹")
                            .compact()
                            .ghost()
                            .on_click(
                                cx.listener(|this, _, _, cx| this.task_workspace_preview_prev(cx)),
                            ),
                    )
                    .child(
                        Button::new("ws-preview-next")
                            .label("›")
                            .compact()
                            .ghost()
                            .on_click(
                                cx.listener(|this, _, _, cx| this.task_workspace_preview_next(cx)),
                            ),
                    )
                    .when(has_bilingual_pairs, |this| {
                        this.child(
                            toggle_pill(
                                format!("ws-compare-{}", snapshot.task.id()),
                                "对照",
                                compare,
                            )
                            .on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.task_workspace_toggle_compare(cx)
                                }),
                            ),
                        )
                    })
                    .child(
                        Button::new("ws-book-zoom-out")
                            .label("−")
                            .compact()
                            .ghost()
                            .on_click(
                                cx.listener(|this, _, _, cx| this.task_workspace_zoom(-10, cx)),
                            ),
                    )
                    .child(
                        Label::new(format!("{zoom}%"))
                            .text_size(px(11.0))
                            .text_color(MUTED),
                    )
                    .child(
                        Button::new("ws-book-zoom-in")
                            .label("＋")
                            .compact()
                            .ghost()
                            .on_click(
                                cx.listener(|this, _, _, cx| this.task_workspace_zoom(10, cx)),
                            ),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(24.0))
                    .flex()
                    .justify_center()
                    .when(
                        active.is_some() || is_failed || !blocks.is_empty(),
                        |this| this.child(book_page),
                    )
                    .when(
                        active.is_none() && !is_failed && blocks.is_empty(),
                        |this| {
                            this.child(
                                Label::new("这个任务没有可预览的成书内容。")
                                    .text_size(px(12.0))
                                    .text_color(MUTED),
                            )
                        },
                    ),
            )
            .into_any_element()
    }

    fn workspace_filmstrip(
        &self,
        workspace: &TaskWorkspaceState,
        is_succeeded: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let snapshot = &workspace.snapshot;
        let total_pages = snapshot_total_pages(
            snapshot,
            self.source_page
                .as_ref()
                .map(|state| state.page_count)
                .unwrap_or(0),
        );
        let warn_pages = snapshot
            .issues
            .iter()
            .filter(|issue| issue.page > 0)
            .map(|issue| issue.page)
            .collect::<std::collections::HashSet<_>>();

        let mut strip = div()
            .h(px(86.0))
            .flex_shrink_0()
            .px(px(18.0))
            .py(px(10.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .bg(PANEL_BG)
            .border_t_1()
            .border_color(LINE_STRONG)
            .child(Label::new("页面").text_size(px(10.5)).text_color(MUTED));

        if total_pages == 0 {
            let hint = if snapshot.task.status.is_active() {
                "正在读取页数…"
            } else if !snapshot.markdown.is_empty() {
                "Markdown / TXT 导入没有源页"
            } else {
                "任务完成后显示页面"
            };
            return strip
                .child(Label::new(hint).text_size(px(11.0)).text_color(FAINT))
                .into_any_element();
        }

        let count = if total_pages <= 60 { total_pages } else { 60 };
        let start = if total_pages <= 60 {
            1
        } else {
            workspace
                .page
                .saturating_sub(count / 2)
                .max(1)
                .min(total_pages.saturating_sub(count - 1).max(1))
        };
        let end = (start + count - 1).min(total_pages);
        let thumbs = (start..=end)
            .map(|p| {
                let active = p == workspace.page;
                let warn = warn_pages.contains(&p);
                let done = is_succeeded && !active;
                let (border, border_width, bg, line_color, number_color) = if active {
                    (GREEN, 2.0, CARD_BG, GREEN_LINE, GREEN)
                } else if warn {
                    (AMBER_LINE, 1.0, WARN_ROW_BG, AMBER_LINE, AMBER)
                } else if done {
                    (GREEN_LINE, 1.0, CARD_BG, GREEN_LINE, FAINT)
                } else {
                    (LINE_STRONG, 1.0, CARD_BG, LINE, FAINT)
                };
                div()
                    .id(format!("ws-thumb-{p}"))
                    .relative()
                    .w(px(44.0))
                    .h(px(62.0))
                    .flex_shrink_0()
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(border)
                    .when(border_width > 1.0, |this| this.border_2())
                    .bg(bg)
                    .px(px(5.0))
                    .pt(px(7.0))
                    .flex()
                    .flex_col()
                    .gap(px(3.0))
                    .on_click(cx.listener(move |this, _, _, cx| this.task_workspace_go_page(p, cx)))
                    .child(div().h(px(2.0)).w(px(18.0)).bg(line_color))
                    .child(div().h(px(1.0)).w_full().bg(line_color))
                    .child(div().h(px(1.0)).w_full().bg(line_color))
                    .child(div().h(px(1.0)).w_full().bg(line_color))
                    .child(
                        div().absolute().right(px(4.0)).bottom(px(2.0)).child(
                            Label::new(p.to_string())
                                .text_size(px(8.0))
                                .text_color(number_color),
                        ),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        strip = strip.child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .overflow_x_scrollbar()
                .flex()
                .items_center()
                .gap(px(8.0))
                .children(thumbs),
        );
        strip.into_any_element()
    }
}
