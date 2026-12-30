//! Cross-project task center.

use super::super::*;
use crate::ui::components::{book_cover, empty_state, status_chip, task_progress};
use crate::ui::util::{cover_color, elapsed_label, open_path, relative_time, stage_progress};

fn truncate_text(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    format!("{}…", text.chars().take(limit).collect::<String>())
}

impl Home {
    pub(crate) fn tasks_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut rows = Vec::new();
        if let Some(store) = &self.store {
            for project in &self.projects {
                if let Ok(scan) = store.list_tasks(project.id()) {
                    for task in scan.tasks {
                        let needs_check = self
                            .task_review
                            .get(task.id())
                            .is_some_and(|review| review.needs_check);
                        rows.push((project.clone(), task, needs_check));
                    }
                }
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row.1.created_at));
        let total = rows.len();
        let running = rows.iter().filter(|row| row.1.status.is_active()).count();
        let needs_check_count = rows
            .iter()
            .filter(|row| row.1.status == ebookcraft_core::TaskStatus::Succeeded && row.2)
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
            .filter(|row| self.task_filter.matches(&row.1, row.2))
            .collect::<Vec<_>>();

        let cards = filtered
            .into_iter()
            .map(|(project, task, needs_check)| {
                let project_id = project.id().clone();
                let task_id = task.id().clone();
                let review_line = self.task_review.get(task.id()).cloned().unwrap_or_default();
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
                let version_id = task
                    .artifacts
                    .version
                    .clone()
                    .or_else(|| task.input.version.clone());

                let (chip_text, chip_fg, chip_bg) = match task.status {
                    ebookcraft_core::TaskStatus::Succeeded => {
                        if needs_check {
                            ("精修中", BLUE, BLUE_SOFT)
                        } else {
                            ("已完成", GREEN, GREEN_SOFT)
                        }
                    }
                    ebookcraft_core::TaskStatus::Failed => ("失败", RED, RED_SOFT),
                    ebookcraft_core::TaskStatus::Interrupted => ("已中断", AMBER, AMBER_SOFT),
                    ebookcraft_core::TaskStatus::Canceled => ("已取消", FAINT, ACTIVE_BG),
                    ebookcraft_core::TaskStatus::Queued | ebookcraft_core::TaskStatus::Running => {
                        ("制作中", GREEN, GREEN_SOFT)
                    }
                };

                let live_task = if can_cancel_produce {
                    self.produce.as_ref().map(|produce| produce.task.clone())
                } else if can_cancel_build {
                    self.build.as_ref().map(|build| build.task.clone())
                } else {
                    None
                };
                let active_label = live_task
                    .as_ref()
                    .map(|live| {
                        if live.label.trim().is_empty() {
                            live.stage.clone()
                        } else {
                            live.label.clone()
                        }
                    })
                    .unwrap_or_else(|| {
                        if task.label.trim().is_empty() {
                            task.stage.clone()
                        } else {
                            task.label.clone()
                        }
                    });
                let active_stage = live_task
                    .as_ref()
                    .map(|live| live.stage.clone())
                    .unwrap_or_else(|| task.stage.clone());
                let active_started = live_task
                    .as_ref()
                    .and_then(|live| live.started_at)
                    .or(task.started_at);
                let active_percent = self
                    .live_task_progress(&task_id)
                    .unwrap_or_else(|| stage_progress(&active_stage));

                let mut subs = Vec::new();
                subs.push(project.source.kind.label().to_string());
                if task.status.is_active() {
                    subs.push(match task.kind {
                        ebookcraft_core::TaskKind::Extract => {
                            format!("识别中 · {active_label}")
                        }
                        ebookcraft_core::TaskKind::Rebuild => {
                            format!("构建中 · {active_label}")
                        }
                        ebookcraft_core::TaskKind::Export => format!("导出中 · {active_label}"),
                    });
                    let elapsed = elapsed_label(active_started, None);
                    if !elapsed.is_empty() {
                        subs.push(format!("已用 {elapsed}"));
                    }
                    subs.push(format!("{}%", active_percent.round()));
                } else if task.status == ebookcraft_core::TaskStatus::Succeeded {
                    if task.summary.chapters > 0 {
                        subs.push(format!("{} 章", task.summary.chapters));
                    }
                    if review_line.draft_changed {
                        subs.push("精修中 · 待重新生成".to_string());
                    }
                    if review_line.publish_count > 0 {
                        subs.push(format!("{} 条建议", review_line.publish_count));
                    }
                    if !review_line.draft_changed && review_line.publish_count == 0 {
                        if needs_check {
                            subs.push("需要检查".to_string());
                        } else {
                            subs.push("可导出".to_string());
                        }
                    }
                    subs.push(relative_time(task.finished_at.unwrap_or(task.created_at)));
                } else if task.status.is_terminal() {
                    if let Some(error) = &task.error {
                        subs.push(truncate_text(error.trim(), 56));
                    } else if task.status == ebookcraft_core::TaskStatus::Canceled {
                        subs.push("任务已取消".to_string());
                    } else {
                        subs.push("可重试".to_string());
                    }
                    subs.push(relative_time(task.finished_at.unwrap_or(task.created_at)));
                }

                let project_folder = self.store.as_ref().map(|store| {
                    version_id
                        .as_ref()
                        .map(|version_id| store.version_dir(&project_id, version_id))
                        .filter(|path| path.is_dir())
                        .unwrap_or_else(|| store.project_dir(&project_id))
                });

                let mut actions = div().flex().items_center().gap(px(7.0));
                if task.status.is_active() {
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
                    let open_project = project_id.clone();
                    let open_task = task_id.clone();
                    actions = actions.child(
                        Button::new(format!("task-open-{}", task.id()))
                            .label("打开")
                            .compact()
                            .secondary()
                            .bg(CARD_BG)
                            .border_1()
                            .border_color(LINE_STRONG)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_task_workspace(
                                    open_project.clone(),
                                    open_task.clone(),
                                    window,
                                    cx,
                                );
                            })),
                    );
                } else if task.status == ebookcraft_core::TaskStatus::Succeeded {
                    if needs_check {
                        if let Some(folder) = project_folder {
                            actions = actions.child(
                                Button::new(format!("task-folder-{}", task.id()))
                                    .label("打开文件夹")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(move |_this, _, _, _| {
                                        open_path(&folder);
                                    })),
                            );
                        }
                        let polish_project = project_id.clone();
                        actions = actions.child(
                            Button::new(format!("task-polish-{}", task.id()))
                                .label("继续精修")
                                .compact()
                                .secondary()
                                .bg(CARD_BG)
                                .border_1()
                                .border_color(LINE_STRONG)
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.open_draft(polish_project.clone(), window, cx);
                                })),
                        );
                    } else {
                        let export_project = project_id.clone();
                        let export_version = version_id.clone();
                        actions = actions.child(
                            Button::new(format!("task-export-{}", task.id()))
                                .label("导出")
                                .compact()
                                .ghost()
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.open_export(
                                        export_project.clone(),
                                        export_version.clone(),
                                        window,
                                        cx,
                                    );
                                })),
                        );
                        let open_project = project_id.clone();
                        let open_task = task_id.clone();
                        actions = actions.child(
                            Button::new(format!("task-open-{}", task.id()))
                                .label("打开")
                                .compact()
                                .secondary()
                                .bg(CARD_BG)
                                .border_1()
                                .border_color(LINE_STRONG)
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.open_task_workspace(
                                        open_project.clone(),
                                        open_task.clone(),
                                        window,
                                        cx,
                                    );
                                })),
                        );
                    }
                } else {
                    if can_retry {
                        let retry_project = project_id.clone();
                        let retry_task = task_id.clone();
                        actions = actions.child(
                            Button::new(format!("task-retry-{}", task.id()))
                                .label("重试")
                                .compact()
                                .secondary()
                                .bg(CARD_BG)
                                .border_1()
                                .border_color(LINE_STRONG)
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    let _ = this.retry_task(
                                        retry_project.clone(),
                                        retry_task.clone(),
                                        window,
                                        cx,
                                    );
                                })),
                        );
                    }
                    let open_project = project_id.clone();
                    let open_task = task_id.clone();
                    actions = actions.child(
                        Button::new(format!("task-reason-{}", task.id()))
                            .label("查看原因")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_task_workspace(
                                    open_project.clone(),
                                    open_task.clone(),
                                    window,
                                    cx,
                                );
                            })),
                    );
                }

                let main_project = project_id.clone();
                let main_task = task_id.clone();
                let active = task.status.is_active();
                let main = div()
                    .id(format!("task-main-{}", task.id()))
                    .flex_1()
                    .min_w(px(0.0))
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_task_workspace(
                            main_project.clone(),
                            main_task.clone(),
                            window,
                            cx,
                        );
                    }))
                    .child(
                        div()
                            .truncate()
                            .text_size(px(13.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK)
                            .child(project.name.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .flex_wrap()
                            .gap_x(px(10.0))
                            .children(subs.into_iter().map(|item| {
                                Label::new(item).text_size(px(11.5)).text_color(MUTED)
                            })),
                    )
                    .when(active, |this| {
                        this.child(div().max_w(px(420.0)).w_full().child(task_progress(
                            format!("task-progress-{}", task.id()),
                            active_percent,
                        )))
                    });

                div()
                    .p(px(15.0))
                    .px(px(16.0))
                    .rounded(px(14.0))
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(if active { GREEN_LINE } else { LINE })
                    .flex()
                    .items_center()
                    .gap(px(14.0))
                    .child(book_cover(
                        &project.name,
                        cover_color(project.id().as_str()),
                        40.0,
                        52.0,
                    ))
                    .child(main)
                    .child(status_chip(chip_text, chip_fg, chip_bg))
                    .child(actions)
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let mut filter_row = div().flex().items_center().gap(px(6.0));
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
                TaskFilter::NeedsCheck => needs_check_count,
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
                    .py(px(7.0))
                    .rounded_full()
                    .bg(if selected { ACTIVE_BG } else { APP_BG })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.task_filter = filter;
                        cx.notify();
                    }))
                    .child(
                        Label::new(text)
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if selected { INK } else { MUTED }),
                    ),
            );
        }

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .px(px(40.0))
            .py(px(30.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_start()
                    .justify_between()
                    .gap(px(16.0))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(
                                Label::new("任务")
                                    .text_size(px(24.0))
                                    .line_height(px(32.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(
                                Label::new("任务在后台运行。随时打开，查看原文与成书的实时对照。")
                                    .text_size(px(12.5))
                                    .text_color(MUTED),
                            ),
                    )
                    .child(
                        Button::new("tasks-new-book")
                            .label("＋ 新建电子书")
                            .primary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.open_new_project(window, cx);
                            })),
                    ),
            )
            .child(div().mt(px(18.0)).child(filter_row))
            .child(
                div()
                    .mt(px(14.0))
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
                            "新建电子书后，书稿提取和 EPUB 构建会出现在这里。",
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
