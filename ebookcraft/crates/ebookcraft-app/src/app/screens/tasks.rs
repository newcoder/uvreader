//! Cross-project task center.

use super::super::*;
use crate::ui::components::{empty_state, page_shell};
use crate::ui::util::{open_path, relative_time, short_id, status_color};

impl Home {
    pub(crate) fn tasks_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut rows = Vec::new();
        if let Some(store) = &self.store {
            for project in &self.projects {
                if let Ok(scan) = store.list_tasks(project.id()) {
                    for task in scan.tasks {
                        rows.push((project.name.clone(), project.id().clone(), task));
                    }
                }
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row.2.created_at));
        let total = rows.len();
        let active = rows
            .iter()
            .filter(|(_, _, task)| task.status.is_active())
            .count();
        let succeeded = rows
            .iter()
            .filter(|(_, _, task)| task.status == ebookcraft_core::TaskStatus::Succeeded)
            .count();

        let cards = rows
            .into_iter()
            .map(|(project_name, project_id, task)| {
                let project_for_open = project_id.clone();
                let task_id = task.id().clone();
                let can_cancel = task.status.is_active()
                    && (self
                        .build
                        .as_ref()
                        .is_some_and(|build| build.task.id() == &task_id)
                        || self
                            .produce
                            .as_ref()
                            .is_some_and(|produce| produce.task.id() == &task_id));
                let can_cancel_produce = self
                    .produce
                    .as_ref()
                    .is_some_and(|produce| produce.task.id() == &task_id);
                let can_cancel_build = self
                    .build
                    .as_ref()
                    .is_some_and(|build| build.task.id() == &task_id);
                let preview = task
                    .artifacts
                    .preview_dir
                    .as_ref()
                    .map(|directory| directory.join("index.html"))
                    .filter(|path| path.exists());
                let epub = task.artifacts.epub.clone().filter(|path| path.exists());
                let status_background = match task.status {
                    ebookcraft_core::TaskStatus::Succeeded => GREEN_SOFT,
                    ebookcraft_core::TaskStatus::Failed
                    | ebookcraft_core::TaskStatus::Interrupted => RED_SOFT,
                    ebookcraft_core::TaskStatus::Running | ebookcraft_core::TaskStatus::Queued => {
                        AMBER_SOFT
                    }
                    ebookcraft_core::TaskStatus::Canceled => PANEL_BG,
                };
                let detail = if let Some(error) = &task.error {
                    error.clone()
                } else if task.summary.chapters > 0 {
                    format!(
                        "{} 章 · {} 图 · 映射 {}/{}",
                        task.summary.chapters,
                        task.summary.images,
                        task.summary.mapped,
                        task.summary.mapped + task.summary.unmatched
                    )
                } else if task.label.trim().is_empty() {
                    task.stage.clone()
                } else {
                    task.label.clone()
                };

                let mut actions = div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .px_2()
                            .py_1()
                            .rounded_full()
                            .bg(status_background)
                            .child(
                                Label::new(task.status.label())
                                    .text_xs()
                                    .text_color(status_color(task.status)),
                            ),
                    )
                    .child(
                        Button::new(format!("task-open-{}", task.id()))
                            .label("打开项目")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.selected = Some(project_for_open.clone());
                                this.show_tasks = false;
                                this.load_detail();
                                cx.notify();
                            })),
                    );
                if can_cancel {
                    let produce = can_cancel_produce;
                    actions = actions.child(
                        Button::new(format!("task-cancel-{}", task.id()))
                            .label("取消")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if produce {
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

                div()
                    .p_4()
                    .rounded_lg()
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(Label::new(project_name).text_sm().text_color(INK))
                                    .child(
                                        Label::new(task.kind.label()).text_xs().text_color(FAINT),
                                    ),
                            )
                            .child(
                                Label::new(detail)
                                    .text_xs()
                                    .text_color(if task.error.is_some() { RED } else { MUTED }),
                            )
                            .child(
                                Label::new(format!(
                                    "{} · {} · {}",
                                    short_id(task.id().as_str()),
                                    task.status.label(),
                                    relative_time(task.created_at)
                                ))
                                .text_xs()
                                .text_color(FAINT),
                            ),
                    )
                    .child(actions)
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let header = div()
            .h(px(68.0))
            .px_6()
            .flex()
            .items_center()
            .justify_between()
            .bg(PANEL_BG)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_6()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .child(
                                div()
                                    .w(px(36.0))
                                    .h(px(36.0))
                                    .rounded_full()
                                    .bg(GREEN)
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .child(Label::new("纽").text_sm().text_color(WHITE)),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(Label::new("EbookCraft").text_lg().text_color(INK))
                                    .child(
                                        Label::new("纽扣排版 · 任务中心")
                                            .text_xs()
                                            .text_color(FAINT),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(
                                Button::new("tasks-nav-projects")
                                    .label("项目")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.show_tasks = false;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                Button::new("tasks-nav-tasks")
                                    .label("任务")
                                    .compact()
                                    .primary(),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(Label::new("sidecar 本地构建").text_xs().text_color(FAINT))
                    .child(
                        Button::new("tasks-new-book")
                            .label("新建电子书")
                            .compact()
                            .primary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.show_tasks = false;
                                this.open_new_project(window, cx);
                            })),
                    )
                    .child(
                        Button::new("tasks-refresh")
                            .label("刷新")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.load_projects();
                                this.load_detail();
                                cx.notify();
                            })),
                    ),
            )
            .into_any_element();

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .p_6()
            .flex()
            .flex_col()
            .gap_4()
            .child(
                div()
                    .flex()
                    .items_end()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(Label::new("任务").text_lg().text_color(INK))
                            .child(
                                Label::new("制作在后台运行；完成后可以打开项目、预览或导出。")
                                    .text_xs()
                                    .text_color(MUTED),
                            ),
                    )
                    .child(
                        Label::new(format!(
                            "{total} 个任务 · {active} 运行中 · {succeeded} 已完成"
                        ))
                        .text_xs()
                        .text_color(FAINT),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .when(cards.is_empty(), |this| {
                        this.child(empty_state(
                            "任",
                            "还没有任务",
                            "新建电子书后，PDF 识别和 EPUB 构建会出现在这里。",
                        ))
                    })
                    .when(!cards.is_empty(), |this| this.children(cards)),
            )
            .into_any_element();

        let footer = div()
            .px_5()
            .py_2()
            .bg(PANEL_BG)
            .flex()
            .items_center()
            .justify_between()
            .child(
                Label::new("任务状态来自 ebookcraft-core；运行任务由 sidecar 执行")
                    .text_xs()
                    .text_color(FAINT),
            )
            .child(
                Label::new("单并发 · 可取消 · 完成后保留产物")
                    .text_xs()
                    .text_color(FAINT),
            )
            .into_any_element();

        page_shell(header, body, footer)
    }
}
