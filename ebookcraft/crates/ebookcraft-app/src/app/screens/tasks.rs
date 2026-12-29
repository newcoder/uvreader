//! Cross-project task center.

use super::super::*;
use crate::ui::components::{book_cover, empty_state, status_chip, task_progress};
use crate::ui::util::{cover_color, elapsed_label, open_path, relative_time, stage_progress};

impl Home {
    pub(crate) fn tasks_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut rows = Vec::new();
        if let Some(store) = &self.store {
            for project in &self.projects {
                if let Ok(scan) = store.list_tasks(project.id()) {
                    for task in scan.tasks {
                        rows.push((project.clone(), task));
                    }
                }
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row.1.created_at));
        let total = rows.len();
        let running = rows.iter().filter(|row| row.1.status.is_active()).count();
        let needs_check = rows
            .iter()
            .filter(|row| {
                row.1.status == ebookcraft_core::TaskStatus::Succeeded
                    && row.1.summary.unmatched > 0
            })
            .count();
        let succeeded = rows
            .iter()
            .filter(|row| row.1.status == ebookcraft_core::TaskStatus::Succeeded)
            .count();
        let failed = rows
            .iter()
            .filter(|row| {
                matches!(
                    row.1.status,
                    ebookcraft_core::TaskStatus::Failed
                        | ebookcraft_core::TaskStatus::Interrupted
                        | ebookcraft_core::TaskStatus::Canceled
                )
            })
            .count();

        let filtered = rows
            .into_iter()
            .filter(|row| self.task_filter.matches(&row.1))
            .collect::<Vec<_>>();

        let cards = filtered
            .into_iter()
            .map(|(project, task)| {
                let project_for_open = project.id().clone();
                let project_for_retry = project.id().clone();
                let task_id = task.id().clone();
                let task_for_retry = task.id().clone();
                let can_cancel_produce = self
                    .produce
                    .as_ref()
                    .is_some_and(|produce| produce.task.id() == &task_id);
                let can_cancel_build = self
                    .build
                    .as_ref()
                    .is_some_and(|build| build.task.id() == &task_id);
                let can_cancel =
                    task.status.is_active() && (can_cancel_produce || can_cancel_build);
                let can_retry = matches!(
                    task.status,
                    ebookcraft_core::TaskStatus::Failed
                        | ebookcraft_core::TaskStatus::Interrupted
                        | ebookcraft_core::TaskStatus::Canceled
                ) && task.kind != ebookcraft_core::TaskKind::Export;
                let preview = task
                    .artifacts
                    .preview_dir
                    .as_ref()
                    .map(|directory| directory.join("index.html"))
                    .filter(|path| path.exists());
                let epub = task.artifacts.epub.clone().filter(|path| path.exists());
                let (chip_text, chip_fg, chip_bg) = match task.status {
                    ebookcraft_core::TaskStatus::Succeeded => ("已完成", GREEN, GREEN_SOFT),
                    ebookcraft_core::TaskStatus::Failed => ("失败", RED, RED_SOFT),
                    ebookcraft_core::TaskStatus::Interrupted => ("已中断", RED, RED_SOFT),
                    ebookcraft_core::TaskStatus::Canceled => ("已取消", FAINT, PANEL_BG),
                    ebookcraft_core::TaskStatus::Queued | ebookcraft_core::TaskStatus::Running => {
                        ("制作中", GREEN, GREEN_SOFT)
                    }
                };
                let source_kind = project.source.kind.label();
                let detail = if let Some(error) = &task.error {
                    error.clone()
                } else if task.status.is_active() {
                    format!(
                        "{} · {} · 已用 {}",
                        source_kind,
                        task.label,
                        elapsed_label(task.started_at, task.finished_at)
                    )
                } else if task.summary.chapters > 0 {
                    format!(
                        "{} · {} 章 · {} 图 · 映射 {}/{} · {}",
                        source_kind,
                        task.summary.chapters,
                        task.summary.images,
                        task.summary.mapped,
                        task.summary.mapped + task.summary.unmatched,
                        relative_time(task.finished_at.unwrap_or(task.created_at))
                    )
                } else {
                    format!(
                        "{} · {} · {}",
                        source_kind,
                        if task.label.trim().is_empty() {
                            task.stage.clone()
                        } else {
                            task.label.clone()
                        },
                        relative_time(task.finished_at.unwrap_or(task.created_at))
                    )
                };

                let mut actions = div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(status_chip(chip_text, chip_fg, chip_bg));
                if can_retry {
                    actions = actions.child(
                        Button::new(format!("task-retry-{}", task.id()))
                            .label("重试")
                            .compact()
                            .secondary()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.retry_task(
                                    project_for_retry.clone(),
                                    task_for_retry.clone(),
                                    window,
                                    cx,
                                );
                            })),
                    );
                }
                if can_cancel {
                    actions = actions.child(
                        Button::new(format!("task-cancel-{}", task.id()))
                            .label("取消")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if can_cancel_produce {
                                    this.cancel_produce(cx);
                                } else if can_cancel_build {
                                    this.cancel_build(cx);
                                }
                            })),
                    );
                }
                if let Some(path) = preview {
                    actions = actions.child(
                        Button::new(format!("task-preview-{}", task.id()))
                            .label("预览")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |_this, _, _, _| {
                                open_path(&path);
                            })),
                    );
                }
                if let Some(path) = epub {
                    actions = actions.child(
                        Button::new(format!("task-epub-{}", task.id()))
                            .label("EPUB")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |_this, _, _, _| {
                                open_path(&path);
                            })),
                    );
                }
                actions = actions.child(
                    Button::new(format!("task-open-{}", task.id()))
                        .label("打开")
                        .compact()
                        .secondary()
                        .bg(CARD_BG)
                        .border_1()
                        .border_color(LINE_STRONG)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.selected = Some(project_for_open.clone());
                            this.project_open = true;
                            this.show_tasks = false;
                            this.show_settings = false;
                            this.load_detail();
                            cx.notify();
                        })),
                );

                div()
                    .p(px(14.0))
                    .rounded(px(14.0))
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .gap(px(14.0))
                    .child(book_cover(
                        &project.name,
                        cover_color(project.id().as_str()),
                        44.0,
                        58.0,
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .min_w(px(0.0))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.0))
                                            .truncate()
                                            .text_size(px(14.0))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(INK)
                                            .child(project.name.clone()),
                                    ),
                            )
                            .child(Label::new(detail).text_size(px(11.0)).text_color(
                                if task.status.is_active() {
                                    MUTED
                                } else if task.error.is_some() {
                                    RED
                                } else {
                                    MUTED
                                },
                            ))
                            .when(task.status.is_active(), |this| {
                                this.child(task_progress(
                                    format!("task-progress-{}", task.id()),
                                    stage_progress(&task.stage),
                                ))
                            }),
                    )
                    .child(actions)
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let mut filter_row = div().flex().items_center().gap(px(4.0));
        for filter in [
            TaskFilter::All,
            TaskFilter::Running,
            TaskFilter::NeedsCheck,
            TaskFilter::Succeeded,
            TaskFilter::Failed,
        ] {
            let selected = self.task_filter == filter;
            let count = match filter {
                TaskFilter::All => total,
                TaskFilter::Running => running,
                TaskFilter::NeedsCheck => needs_check,
                TaskFilter::Succeeded => succeeded,
                TaskFilter::Failed => failed,
            };
            let text = if filter == TaskFilter::All || count == 0 {
                filter.label().to_string()
            } else {
                format!("{} {}", filter.label(), count)
            };
            filter_row = filter_row.child(
                div()
                    .id(format!("task-filter-{}", filter.label()))
                    .px(px(12.0))
                    .py(px(5.0))
                    .rounded_full()
                    .bg(if selected { ACTIVE_BG } else { APP_BG })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.task_filter = filter;
                        cx.notify();
                    }))
                    .child(
                        Label::new(text)
                            .text_size(px(12.0))
                            .text_color(if selected { INK } else { MUTED }),
                    ),
            );
        }

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .px(px(40.0))
            .py(px(26.0))
            .flex()
            .flex_col()
            .gap(px(16.0))
            .child(
                div()
                    .flex()
                    .items_start()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(5.0))
                            .child(
                                Label::new("任务")
                                    .text_size(px(30.0))
                                    .line_height(px(38.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(
                                Label::new("任务在后台运行。随时打开，查看原文与成书的实时对照。")
                                    .text_size(px(12.0))
                                    .text_color(MUTED),
                            ),
                    )
                    .child(
                        Button::new("tasks-new-book")
                            .label("+ 新建电子书")
                            .primary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.show_tasks = false;
                                this.open_new_project(window, cx);
                            })),
                    ),
            )
            .child(filter_row)
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .when(cards.is_empty(), |this| {
                        this.child(empty_state(
                            "任",
                            "没有符合条件的任务",
                            "新建电子书后，PDF 识别和 EPUB 构建会出现在这里。",
                        ))
                    })
                    .when(!cards.is_empty(), |this| this.children(cards)),
            )
            .into_any_element();

        div()
            .size_full()
            .flex()
            .flex_col()
            .font_family("Microsoft YaHei")
            .bg(APP_BG)
            .child(self.header(cx))
            .child(body)
            .into_any_element()
    }
}
