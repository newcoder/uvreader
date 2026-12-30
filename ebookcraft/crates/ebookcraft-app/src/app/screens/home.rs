//! Home, project detail and shared page chrome.

use super::super::*;
use crate::ui::components::{book_cover, task_progress};
use crate::ui::util::{cover_color, elapsed_label, stage_progress};

enum HomeCardAction {
    Project,
    Draft,
    Task(TaskId),
}

impl Home {
    pub(crate) fn header(&self, cx: &mut Context<Self>) -> AnyElement {
        let export_active = self.export.is_some();
        let settings_active = self.show_settings && !export_active;
        let tasks_active = self.show_tasks && !self.show_settings && !export_active;
        let tools_active =
            self.show_tools && !self.show_settings && !self.show_tasks && !export_active;
        let project_active = !tasks_active && !settings_active && !tools_active;
        let has_running = self
            .project_meta
            .values()
            .any(|meta| meta.active_task.is_some())
            || self.produce.is_some()
            || self.build.is_some();
        let nav_bg = |active: bool| if active { ACTIVE_BG } else { PANEL_BG };
        let nav_fg = |active: bool| if active { INK } else { MUTED };

        div()
            .h(px(64.0))
            .flex_shrink_0()
            .px(px(24.0))
            .flex()
            .items_center()
            .gap(px(28.0))
            .bg(PANEL_BG)
            .border_b_1()
            .border_color(LINE)
            .child(
                div()
                    .id("brand-home")
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .on_click(cx.listener(|this, _, window, cx| this.navigate_home(window, cx)))
                    .child(
                        div()
                            .w(px(28.0))
                            .h(px(28.0))
                            .rounded(px(8.0))
                            .bg(GREEN)
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                Label::new("E")
                                    .text_size(px(15.0))
                                    .font_family("Georgia")
                                    .text_color(WHITE),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(
                                Label::new("EbookCraft")
                                    .text_size(px(14.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(
                                Label::new("电子书制作")
                                    .text_size(px(10.5))
                                    .text_color(MUTED),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .child(
                        div()
                            .id("nav-projects")
                            .px(px(12.0))
                            .py(px(7.0))
                            .rounded(px(9.0))
                            .bg(nav_bg(project_active))
                            .on_click(
                                cx.listener(|this, _, window, cx| this.navigate_home(window, cx)),
                            )
                            .child(
                                Label::new("项目")
                                    .text_size(px(13.0))
                                    .font_weight(if project_active {
                                        FontWeight::SEMIBOLD
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(nav_fg(project_active)),
                            ),
                    )
                    .child(
                        div()
                            .id("nav-tasks")
                            .px(px(12.0))
                            .py(px(7.0))
                            .rounded(px(9.0))
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .bg(nav_bg(tasks_active))
                            .on_click(
                                cx.listener(|this, _, window, cx| this.navigate_tasks(window, cx)),
                            )
                            .child(
                                div()
                                    .w(px(5.0))
                                    .h(px(5.0))
                                    .rounded_full()
                                    .bg(if has_running { GREEN } else { LINE_STRONG }),
                            )
                            .child(
                                Label::new("任务")
                                    .text_size(px(13.0))
                                    .font_weight(if tasks_active {
                                        FontWeight::SEMIBOLD
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(nav_fg(tasks_active)),
                            ),
                    )
                    .child(
                        div()
                            .id("nav-tools")
                            .px(px(12.0))
                            .py(px(7.0))
                            .rounded(px(9.0))
                            .bg(nav_bg(tools_active))
                            .on_click(
                                cx.listener(|this, _, window, cx| this.navigate_tools(window, cx)),
                            )
                            .child(
                                Label::new("工具")
                                    .text_size(px(13.0))
                                    .font_weight(if tools_active {
                                        FontWeight::SEMIBOLD
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(nav_fg(tools_active)),
                            ),
                    )
                    .child(
                        div()
                            .id("nav-settings")
                            .px(px(12.0))
                            .py(px(7.0))
                            .rounded(px(9.0))
                            .bg(nav_bg(settings_active))
                            .on_click(
                                cx.listener(|this, _, window, cx| {
                                    this.navigate_settings(window, cx)
                                }),
                            )
                            .child(
                                Label::new("设置")
                                    .text_size(px(13.0))
                                    .font_weight(if settings_active {
                                        FontWeight::SEMIBOLD
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(nav_fg(settings_active)),
                            ),
                    ),
            )
            .child(div().flex_1())
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        Button::new("header-help")
                            .label("?")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|_this, _, _, _| {
                                let readme = std::env::current_exe()
                                    .ok()
                                    .and_then(|exe| {
                                        exe.parent().map(|directory| {
                                            directory.join("..").join("..").join("README.md")
                                        })
                                    })
                                    .filter(|path| path.is_file())
                                    .unwrap_or_else(|| {
                                        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                                            .join("..")
                                            .join("..")
                                            .join("README.md")
                                    });
                                open_path(&readme);
                            })),
                    )
                    .child(
                        div()
                            .w(px(30.0))
                            .h(px(30.0))
                            .rounded_full()
                            .bg(ACTIVE_BG)
                            .border_1()
                            .border_color(LINE),
                    ),
            )
            .into_any_element()
    }

    fn empty_view(&self) -> AnyElement {
        empty_state(
            "书",
            "还没有项目",
            "点击「新建电子书」导入 PDF、EPUB、DOCX、Office、图片、Markdown 或 TXT。",
        )
    }

    fn error_view(&self, message: &str) -> AnyElement {
        let hint = if message.contains("已被另一个") {
            "请先关闭正在使用这个工作区的 EbookCraft 窗口，再重新打开。".to_string()
        } else {
            format!(
                "检查路径是否存在、是否有写权限：{}",
                self.workspace.display()
            )
        };
        div()
            .p_4()
            .mb_4()
            .rounded_lg()
            .bg(RED_SOFT)
            .border_1()
            .border_color(RED_LINE)
            .flex()
            .flex_col()
            .gap_2()
            .child(Label::new("工作区无法打开").text_sm().text_color(RED))
            .child(Label::new(message.to_string()).text_xs().text_color(MUTED))
            .child(Label::new(hint).text_xs().text_color(FAINT))
            .into_any_element()
    }

    fn welcome_view(&self) -> AnyElement {
        empty_state("书", "选择一个项目", "从最近项目进入，或新建一本电子书。")
    }

    pub(crate) fn home_overview(&self, cx: &mut Context<Self>) -> AnyElement {
        let visible_projects = if self.show_all_projects {
            self.projects.len()
        } else {
            self.projects.len().min(6)
        };
        let mut recent_cards = Vec::new();
        for project in self.projects.iter().take(visible_projects) {
            let project_id = project.id().clone();
            let meta = self
                .project_meta
                .get(project.id())
                .cloned()
                .unwrap_or_default();
            let cover = cover_color(project.id().as_str());
            let mut detail = relative_time(project.updated_at);
            if meta.chapters > 0 {
                detail.push_str(&format!(" · {} 章", meta.chapters));
            } else if meta.chars > 0 {
                detail.push_str(&format!(" · {} 字", meta.chars));
            } else if project.current_version.is_none() {
                detail = format!("{} · 尚未制作", relative_time(project.updated_at));
            }

            let action = if let Some(task) = meta.active_task.as_ref() {
                HomeCardAction::Task(task.id().clone())
            } else if let Some(task) = meta.latest_task.as_ref().filter(|task| {
                matches!(
                    task.status,
                    ebookcraft_core::TaskStatus::Failed
                        | ebookcraft_core::TaskStatus::Interrupted
                        | ebookcraft_core::TaskStatus::Canceled
                )
            }) {
                HomeCardAction::Task(task.id().clone())
            } else if meta.has_draft && meta.draft_changed {
                HomeCardAction::Draft
            } else if let Some(task) = meta
                .latest_task
                .as_ref()
                .filter(|task| task.status == ebookcraft_core::TaskStatus::Succeeded)
            {
                HomeCardAction::Task(task.id().clone())
            } else if meta.has_draft {
                HomeCardAction::Draft
            } else {
                HomeCardAction::Project
            };

            let (status, status_color) = if let Some(task) = meta.active_task.as_ref() {
                let verb = match task.kind {
                    ebookcraft_core::TaskKind::Extract => "识别中",
                    ebookcraft_core::TaskKind::Rebuild => "构建中",
                    ebookcraft_core::TaskKind::Export => "导出中",
                };
                let label = if task.label.trim().is_empty() {
                    task.stage.as_str()
                } else {
                    task.label.as_str()
                };
                (format!("{verb} · {label}"), GREEN)
            } else if let Some(task) = meta.latest_task.as_ref() {
                match task.status {
                    ebookcraft_core::TaskStatus::Succeeded => {
                        if meta.draft_changed {
                            ("精修中 · 待重新生成".to_string(), AMBER)
                        } else if meta.publish_count > 0 {
                            (format!("需要检查 {} 项", meta.publish_count), AMBER)
                        } else {
                            ("已完成 · 可导出".to_string(), GREEN)
                        }
                    }
                    ebookcraft_core::TaskStatus::Failed
                    | ebookcraft_core::TaskStatus::Interrupted => {
                        ("失败 · 打开任务查看原因".to_string(), RED)
                    }
                    ebookcraft_core::TaskStatus::Canceled => ("已取消 · 可重试".to_string(), FAINT),
                    _ => ("制作中 · 打开任务查看进度".to_string(), GREEN),
                }
            } else if project.current_version.is_some() {
                ("已有版本 · 可继续编辑".to_string(), GREEN)
            } else if meta.has_draft {
                ("草稿待制作".to_string(), AMBER)
            } else {
                ("等待制作".to_string(), AMBER)
            };

            recent_cards.push(
                div()
                    .id(format!("home-project-{}", project.id()))
                    .flex_1()
                    .min_w(px(0.0))
                    .p(px(12.0))
                    .rounded(px(14.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .min_h(px(90.0))
                    .on_click(cx.listener(move |this, _, window, cx| match &action {
                        HomeCardAction::Project => this.select_project(project_id.clone(), cx),
                        HomeCardAction::Draft => this.open_draft(project_id.clone(), window, cx),
                        HomeCardAction::Task(task_id) => this.open_task_workspace(
                            project_id.clone(),
                            task_id.clone(),
                            window,
                            cx,
                        ),
                    }))
                    .child(book_cover(&project.name, cover, 50.0, 66.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK)
                                    .child(project.name.clone()),
                            )
                            .child(Label::new(detail).text_size(px(11.5)).text_color(MUTED))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        div().w(px(6.0)).h(px(6.0)).rounded_full().bg(status_color),
                                    )
                                    .child(
                                        Label::new(status)
                                            .text_size(px(11.5))
                                            .text_color(status_color),
                                    ),
                            ),
                    )
                    .into_any_element(),
            );
        }
        let mut project_rows = Vec::new();
        let mut recent_iter = recent_cards.into_iter();
        loop {
            let mut chunk = recent_iter.by_ref().take(3).collect::<Vec<_>>();
            if chunk.is_empty() {
                break;
            }
            while chunk.len() < 3 {
                chunk.push(div().flex_1().min_w(px(0.0)).into_any_element());
            }
            project_rows.push(
                div()
                    .flex()
                    .items_stretch()
                    .gap(px(14.0))
                    .children(chunk)
                    .into_any_element(),
            );
        }

        let mut active = Vec::new();
        if let Some(store) = &self.store {
            for project in &self.projects {
                if let Ok(scan) = store.list_tasks(project.id()) {
                    for task in scan.tasks {
                        if task.is_active() {
                            active.push(task);
                        }
                    }
                }
            }
        }
        active.sort_by_key(|task| std::cmp::Reverse(task.created_at));
        let active_strips = active
            .into_iter()
            .take(3)
            .map(|task| {
                let project_name = self
                    .projects
                    .iter()
                    .find(|project| project.id() == task.project_id())
                    .map(|project| project.name.clone())
                    .unwrap_or_else(|| "未命名项目".to_string());
                let live = self
                    .produce
                    .as_ref()
                    .filter(|produce| produce.task.id() == task.id())
                    .map(|produce| produce.task.clone())
                    .or_else(|| {
                        self.build
                            .as_ref()
                            .filter(|build| build.task.id() == task.id())
                            .map(|build| build.task.clone())
                    });
                let live = live.unwrap_or_else(|| task.clone());
                let cover = cover_color(task.project_id().as_str());
                let elapsed = elapsed_label(live.started_at, live.finished_at);
                let verb = match live.kind {
                    ebookcraft_core::TaskKind::Extract => "识别中",
                    ebookcraft_core::TaskKind::Rebuild => "构建中",
                    ebookcraft_core::TaskKind::Export => "导出中",
                };
                let label = if live.label.trim().is_empty() {
                    live.stage.as_str()
                } else {
                    live.label.as_str()
                };
                let meta = if elapsed.is_empty() {
                    format!("{verb} · {label}")
                } else {
                    format!("{verb} · {label} · 已用 {elapsed}")
                };
                let project_id = task.project_id().clone();
                let task_id = task.id().clone();
                let open_project = project_id.clone();
                let open_task = task_id.clone();
                let open_project_button = project_id.clone();
                let open_task_button = task_id.clone();
                div()
                    .p(px(12.0))
                    .px(px(14.0))
                    .rounded(px(14.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .child(book_cover(&project_name, cover, 34.0, 44.0))
                    .child(
                        div()
                            .id(format!("home-task-main-{}", task.id()))
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_task_workspace(
                                    open_project.clone(),
                                    open_task.clone(),
                                    window,
                                    cx,
                                );
                            }))
                            .child(
                                Label::new(project_name)
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(Label::new(meta).text_size(px(11.5)).text_color(MUTED))
                            .child(div().max_w(px(520.0)).w_full().child(task_progress(
                                format!("home-progress-{}", task.id()),
                                stage_progress(&live.stage),
                            ))),
                    )
                    .child(
                        Button::new(format!("home-task-{}", task.id()))
                            .label("打开任务")
                            .compact()
                            .secondary()
                            .bg(CARD_BG)
                            .border_1()
                            .border_color(LINE_STRONG)
                            .text_color(INK)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_task_workspace(
                                    open_project_button.clone(),
                                    open_task_button.clone(),
                                    window,
                                    cx,
                                );
                            })),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let dropzone = div()
            .id("home-dropzone")
            .w(px(520.0))
            .h(px(236.0))
            .rounded(px(16.0))
            .border_1()
            .border_dashed()
            .border_color(DASH_LINE)
            .bg(CARD_BG)
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(px(10.0))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, window, cx| {
                if let Some(path) = paths.paths().first().cloned() {
                    this.accept_dropped_source(path, window, cx);
                }
            }))
            .child(
                div()
                    .w(px(54.0))
                    .h(px(54.0))
                    .rounded(px(16.0))
                    .bg(GREEN_SOFT)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(Label::new("↑").text_size(px(26.0)).text_color(GREEN)),
            )
            .child(
                Label::new("把文件拖到这里")
                    .text_size(px(14.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(INK),
            )
            .child(
                Label::new(
                    "PDF / EPUB / DOCX / Office / 图片 / Markdown / TXT · 拖入后确认文件信息",
                )
                .text_size(px(11.5))
                .text_color(MUTED),
            )
            .child(
                Button::new("home-choose-file")
                    .label("选择文件")
                    .compact()
                    .secondary()
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE_STRONG)
                    .text_color(INK)
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.open_new_project(window, cx);
                    })),
            );

        let hero = div()
            .flex()
            .items_center()
            .gap(px(38.0))
            .mb(px(34.0))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.0))
                    .flex()
                    .flex_col()
                    .child(
                        Label::new("EBOOKCRAFT")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(GREEN),
                    )
                    .child(
                        div()
                            .mt(px(8.0))
                            .flex()
                            .flex_col()
                            .child(
                                Label::new("从书稿，")
                                    .text_size(px(40.0))
                                    .line_height(px(50.0))
                                    .font_family("SimSun")
                                    .text_color(INK),
                            )
                            .child(
                                Label::new("到一本好书。")
                                    .text_size(px(40.0))
                                    .line_height(px(50.0))
                                    .font_family("SimSun")
                                    .text_color(INK),
                            ),
                    )
                    .child(
                        div()
                            .mt(px(14.0))
                            .max_w(px(500.0))
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(
                                Label::new(
                                    "导入 PDF、EPUB、DOCX、Office、图片、Markdown 或 TXT，自动识别文字、整理章节、清理排版。",
                                )
                                .text_size(px(14.0))
                                .line_height(px(24.0))
                                .text_color(MUTED),
                            )
                            .child(
                                Label::new("你只需要看着它一页一页变成成书，然后导出 EPUB。")
                                    .text_size(px(14.0))
                                    .line_height(px(24.0))
                                    .text_color(MUTED),
                            ),
                    )
                    .child(
                        div()
                            .mt(px(22.0))
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                Button::new("home-new-book")
                                    .label("＋ 新建电子书")
                                    .primary()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.open_new_project(window, cx)
                                    })),
                            )
                            .child(
                                Button::new("home-tasks")
                                    .label("查看任务")
                                    .secondary()
                                    .bg(PANEL_BG)
                                    .border_1()
                                    .border_color(LINE_STRONG)
                                    .text_color(INK)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.navigate_tasks(window, cx)
                                    })),
                            ),
                    ),
            )
            .child(dropzone);

        let showing_all = self.show_all_projects;
        let section_label = if showing_all {
            format!("所有项目 · {}", self.projects.len())
        } else {
            "最近项目".to_string()
        };

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .px(px(44.0))
            .py(px(34.0))
            .when_some(self.error.as_ref(), |this, error| {
                this.child(self.error_view(error))
            })
            .when_some(self.notice.as_ref(), |this, notice| {
                this.child(
                    div()
                        .mb(px(12.0))
                        .p(px(10.0))
                        .rounded(px(10.0))
                        .bg(GREEN_SOFT)
                        .border_1()
                        .border_color(GREEN_LINE)
                        .child(
                            Label::new(notice.clone())
                                .text_size(px(11.5))
                                .text_color(GREEN),
                        ),
                )
            })
            .child(hero)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .mb(px(12.0))
                    .child(
                        Label::new(section_label)
                            .text_size(px(15.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(INK),
                    )
                    .child(
                        div()
                            .id("home-all-projects")
                            .text_size(px(12.0))
                            .text_color(MUTED)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.show_all_projects = !showing_all;
                                cx.notify();
                            }))
                            .child(if self.show_all_projects {
                                "收起 ←"
                            } else {
                                "全部项目 →"
                            }),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(14.0))
                    .when(project_rows.is_empty(), |this| {
                        this.child(div().h(px(180.0)).flex().child(self.empty_view()))
                    })
                    .when(!project_rows.is_empty(), |this| this.children(project_rows)),
            )
            .when(!active_strips.is_empty(), |this| {
                this.child(
                    div()
                        .mt(px(26.0))
                        .flex()
                        .items_center()
                        .justify_between()
                        .mb(px(12.0))
                        .child(
                            Label::new("进行中的任务")
                                .text_size(px(15.0))
                                .font_weight(FontWeight::BOLD)
                                .text_color(INK),
                        )
                        .child(
                            div()
                                .id("home-open-tasks")
                                .text_size(px(12.0))
                                .text_color(MUTED)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.navigate_tasks(window, cx)
                                }))
                                .child("任务中心 →"),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(10.0))
                        .children(active_strips),
                )
            })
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

    pub(crate) fn project_screen(&self, cx: &mut Context<Self>) -> AnyElement {
        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .px(px(40.0))
            .py(px(22.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .mb(px(12.0))
                    .child(
                        Button::new("project-back-home")
                            .label("← 全部项目")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.project_open = false;
                                this.show_tasks = false;
                                this.show_settings = false;
                                this.show_new_project = false;
                                cx.notify();
                            })),
                    )
                    .child(Label::new("项目详情").text_size(px(11.0)).text_color(FAINT)),
            )
            .when_some(self.notice.clone(), |this, notice| {
                this.child(
                    div()
                        .p_3()
                        .mb_3()
                        .rounded_md()
                        .bg(AMBER_SOFT)
                        .border_1()
                        .border_color(AMBER_LINE)
                        .child(Label::new(notice).text_xs().text_color(AMBER)),
                )
            })
            .child(self.detail_view(cx))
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

    pub(crate) fn new_project_screen(&self, cx: &mut Context<Self>) -> AnyElement {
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
                    .overflow_y_scrollbar()
                    .flex()
                    .items_start()
                    .justify_center()
                    .px(px(24.0))
                    .pt(px(44.0))
                    .pb(px(24.0))
                    .child(self.new_project_view(cx)),
            )
            .into_any_element()
    }

    pub(crate) fn detail_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(project) = self
            .projects
            .iter()
            .find(|project| self.selected.as_ref() == Some(project.id()))
        else {
            return self.welcome_view();
        };
        let Some(detail) = &self.detail else {
            return self.welcome_view();
        };
        let project_id = project.id().clone();
        let has_draft = self
            .store
            .as_ref()
            .is_some_and(|store| store.project_draft_path(&project_id).exists());

        let versions = detail
            .versions
            .iter()
            .map(|version| {
                let version_id = version.id().clone();
                let diff_project_id = project_id.clone();
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .py_1()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                Label::new(format!(
                                    "{} · {}",
                                    version.kind.label(),
                                    short_id(version.id().as_str())
                                ))
                                .text_xs()
                                .text_color(INK),
                            )
                            .child(
                                Label::new(if version.note.trim().is_empty() {
                                    format!("{} 字符", version.stats.chars)
                                } else {
                                    format!("{} · {} 字符", version.note, version.stats.chars)
                                })
                                .text_xs()
                                .text_color(FAINT),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                Label::new(relative_time(version.created_at))
                                    .text_xs()
                                    .text_color(FAINT),
                            )
                            .child(
                                Button::new(format!("diff-{}", version.id()))
                                    .label("差异")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.open_diff(
                                            diff_project_id.clone(),
                                            version_id.clone(),
                                            window,
                                            cx,
                                        )
                                    })),
                            ),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let tasks = detail
            .tasks
            .iter()
            .take(6)
            .map(|task| {
                let task_id = task.id().clone();
                let preview_index = task
                    .artifacts
                    .preview_dir
                    .as_ref()
                    .map(|dir| dir.join("index.html"))
                    .filter(|path| path.exists());
                let epub = task.artifacts.epub.clone().filter(|path| path.exists());
                let mut actions = div().flex().items_center().gap_2().child(
                    Label::new(relative_time(task.created_at))
                        .text_xs()
                        .text_color(FAINT),
                );
                if let Some(path) = preview_index {
                    actions = actions.child(
                        Button::new(format!("task-preview-{}", task_id))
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
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .py_1()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                Label::new(format!(
                                    "{} · {}",
                                    task.kind.label(),
                                    task.status.label()
                                ))
                                .text_xs()
                                .text_color(status_color(task.status)),
                            )
                            .child(
                                Label::new(if let Some(error) = &task.error {
                                    error.clone()
                                } else if task.label.trim().is_empty() {
                                    task.stage.clone()
                                } else {
                                    task.label.clone()
                                })
                                .text_xs()
                                .text_color(FAINT),
                            ),
                    )
                    .child(actions)
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let version_count = detail.versions.len();
        let task_count = detail.tasks.len();
        let issue_count = detail.issues.len();
        let current = project
            .current_version
            .as_ref()
            .map(|value| short_id(value.as_str()))
            .unwrap_or_else(|| "尚无版本".to_string());

        let produce_running = self
            .produce
            .as_ref()
            .filter(|produce| produce.project_id == project_id)
            .map(|produce| {
                div()
                    .p_3()
                    .rounded_md()
                    .bg(AMBER_SOFT)
                    .border_1()
                    .border_color(AMBER_LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new(format!("正在制作电子书 · {}", produce.task.label))
                            .text_xs()
                            .text_color(AMBER),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                Label::new(format!(
                                    "任务 {} · 可继续查看项目",
                                    short_id(produce.task.id().as_str())
                                ))
                                .text_xs()
                                .text_color(FAINT),
                            )
                            .child(
                                Button::new("cancel-produce")
                                    .label("取消")
                                    .compact()
                                    .ghost()
                                    .on_click(
                                        cx.listener(|this, _, _, cx| this.cancel_produce(cx)),
                                    ),
                            ),
                    )
                    .into_any_element()
            });
        let build_running = self
            .build
            .as_ref()
            .filter(|build| build.project_id == project_id)
            .map(|build| {
                div()
                    .p_3()
                    .rounded_md()
                    .bg(AMBER_SOFT)
                    .border_1()
                    .border_color(AMBER_LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new(format!("正在构建 EPUB · {}", build.task.label))
                            .text_xs()
                            .text_color(AMBER),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                Label::new(format!(
                                    "任务 {} · 可继续查看项目",
                                    short_id(build.task.id().as_str())
                                ))
                                .text_xs()
                                .text_color(FAINT),
                            )
                            .child(
                                Button::new("cancel-build")
                                    .label("取消")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, _, cx| this.cancel_build(cx))),
                            ),
                    )
                    .into_any_element()
            });
        let build_outcome = self
            .build_outcome
            .as_ref()
            .filter(|outcome| outcome.project_id == project_id)
            .map(|outcome| {
                let preview = outcome.preview_index.clone();
                let epub = outcome.epub.clone();
                div()
                    .p_3()
                    .rounded_md()
                    .bg(GREEN_SOFT)
                    .border_1()
                    .border_color(GREEN_LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                Label::new(format!(
                                    "EPUB 已构建 · {} 章 · {} 图{}",
                                    outcome.chapters,
                                    outcome.images,
                                    if outcome.warnings > 0 {
                                        format!(" · {} 个警告", outcome.warnings)
                                    } else {
                                        String::new()
                                    }
                                ))
                                .text_xs()
                                .text_color(GREEN),
                            )
                            .child(
                                Label::new(outcome.summary_detail())
                                    .text_xs()
                                    .text_color(FAINT),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                Button::new("open-preview")
                                    .label("浏览器预览")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(move |_this, _, _, _| {
                                        open_path(&preview);
                                    })),
                            )
                            .child(
                                Button::new("open-epub")
                                    .label("打开 EPUB")
                                    .compact()
                                    .primary()
                                    .on_click(cx.listener(move |_this, _, _, _| {
                                        open_path(&epub);
                                    })),
                            ),
                    )
                    .into_any_element()
            });

        div()
            .flex_1()
            .min_w(px(0.0))
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .gap_3()
            .when_some(produce_running, |this, banner| this.child(banner))
            .when_some(build_running, |this, banner| this.child(banner))
            .when_some(build_outcome, |this, banner| this.child(banner))
            .child(
                div()
                    .p_5()
                    .rounded_lg()
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_3()
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .truncate()
                                    .text_lg()
                                    .text_color(INK)
                                    .child(project.name.clone()),
                            )
                            .child({
                                let mut actions = div().flex().items_center().gap_2().child(
                                    Label::new(format!(
                                        "{} · {current}",
                                        project.source.kind.label()
                                    ))
                                    .text_xs()
                                    .text_color(GREEN),
                                );
                                if has_draft {
                                    let open_id = project_id.clone();
                                    actions = actions.child(
                                        Button::new("open-draft")
                                            .label("打开草稿")
                                            .compact()
                                            .primary()
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.open_draft(open_id.clone(), window, cx)
                                            })),
                                    );
                                    let building = self
                                        .build
                                        .as_ref()
                                        .is_some_and(|build| build.project_id == project_id);
                                    actions = actions.child(
                                        Button::new("build-epub")
                                            .label(if building {
                                                "构建中…"
                                            } else {
                                                "构建 EPUB"
                                            })
                                            .compact()
                                            .ghost()
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                let _ = this.start_build(window, cx);
                                            })),
                                    );
                                }
                                if self.confirm_delete_project.as_ref() == Some(&project_id) {
                                    actions = actions
                                        .child(
                                            Button::new("project-trash-cancel")
                                                .label("取消")
                                                .compact()
                                                .ghost()
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.confirm_delete_project = None;
                                                    cx.notify();
                                                })),
                                        )
                                        .child(
                                            Button::new("project-trash-confirm")
                                                .label("确认移到回收站")
                                                .compact()
                                                .secondary()
                                                .on_click(cx.listener({
                                                    let target = project_id.clone();
                                                    move |this, _, _, cx| {
                                                        this.move_project_to_trash(
                                                            target.clone(),
                                                            cx,
                                                        )
                                                    }
                                                })),
                                        );
                                } else {
                                    let target = project_id.clone();
                                    actions = actions.child(
                                        Button::new("project-trash")
                                            .label("移到回收站")
                                            .compact()
                                            .ghost()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.confirm_delete_project = Some(target.clone());
                                                this.notice = Some(
                                                    "再次点击「确认移到回收站」将把项目移入工作区回收站。"
                                                        .to_string(),
                                                );
                                                cx.notify();
                                            })),
                                    );
                                }
                                actions
                            }),
                    )
                    .child(
                        Label::new(project.source.path.display().to_string())
                            .text_xs()
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new(format!(
                            "作者 {} · 语言 {}",
                            if project.author.trim().is_empty() {
                                "未署名"
                            } else {
                                project.author.trim()
                            },
                            match project.language.as_str() {
                                "zh-Hant" => "中文（繁体）",
                                "en" => "English",
                                _ => "中文（简体）",
                            }
                        ))
                        .text_xs()
                        .text_color(FAINT),
                    )
                    .when(!project.translation.is_none(), |this| {
                        let translation = &project.translation;
                        let detail = if translation.mode == ebookcraft_core::TranslationMode::Script
                        {
                            format!(
                                "翻译与对照：{} · 目标 {}",
                                translation.mode.label(),
                                if translation.script == "s" {
                                    "简体"
                                } else {
                                    "繁体"
                                }
                            )
                        } else {
                            format!(
                                "翻译与对照：{} · 目标 {}{}",
                                translation.mode.label(),
                                if translation.classical {
                                    "现代中文（文白）".to_string()
                                } else {
                                    translation.target.clone()
                                },
                                if translation.line_align {
                                    " · 逐行对齐"
                                } else {
                                    ""
                                }
                            )
                        };
                        this.child(Label::new(detail).text_xs().text_color(FAINT))
                    })
                    .child(
                        Label::new(match detail.draft_chars {
                            Some(chars) if detail.draft_changed => {
                                format!("草稿 {chars} 字符 · 有未保存版本")
                            }
                            Some(chars) => format!("草稿 {chars} 字符 · 已同步当前版本"),
                            None => "尚无工作草稿".to_string(),
                        })
                        .text_xs()
                        .text_color(if detail.draft_changed { AMBER } else { FAINT }),
                    )
                    .child(
                        Label::new(format!(
                            "{} · 更新 {}",
                            short_id(project.id().as_str()),
                            relative_time(project.updated_at)
                        ))
                        .text_xs()
                        .text_color(FAINT),
                    ),
            )
            .child(
                div()
                    .flex()
                    .gap_3()
                    .child(stat_card("版本", version_count))
                    .child(stat_card("任务", task_count))
                    .child(stat_card("加载问题", issue_count)),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .gap_3()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .p_4()
                            .rounded_lg()
                            .bg(PANEL_BG)
                            .border_1()
                            .border_color(LINE)
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(Label::new("版本").text_xs().text_color(MUTED))
                            .child(
                                div()
                                    .flex_1()
                                    .min_h(px(0.0))
                                    .overflow_y_scrollbar()
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .children(if versions.is_empty() {
                                        vec![
                                            Label::new("还没有版本快照")
                                                .text_xs()
                                                .text_color(FAINT)
                                                .into_any_element(),
                                        ]
                                    } else {
                                        versions
                                    }),
                            ),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .p_4()
                            .rounded_lg()
                            .bg(PANEL_BG)
                            .border_1()
                            .border_color(LINE)
                            .flex()
                            .flex_col()
                            .gap_2()
                            .child(Label::new("任务").text_xs().text_color(MUTED))
                            .children(if tasks.is_empty() {
                                vec![
                                    Label::new("还没有任务记录")
                                        .text_xs()
                                        .text_color(FAINT)
                                        .into_any_element(),
                                ]
                            } else {
                                tasks
                            }),
                    ),
            )
            .when(!detail.issues.is_empty(), |this| {
                this.child(
                    div().p_3().rounded_md().bg(RED_SOFT).child(
                        Label::new(format!(
                            "{} 个加载问题：{}",
                            detail.issues.len(),
                            detail.issues.first().cloned().unwrap_or_default()
                        ))
                        .text_xs()
                        .text_color(RED),
                    ),
                )
            })
            .into_any_element()
    }
}

impl Render for Home {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.show_gallery {
            return self.gallery_view();
        }
        if self.export.is_some() {
            return self.export_screen(cx);
        }
        if self.diff.is_some() {
            return self.diff_view(cx);
        }
        if self.draft.is_some() {
            return self.draft_view(cx);
        }
        if self.task_workspace.is_some() {
            return self.workspace_screen(cx);
        }
        if self.show_tasks {
            return self.tasks_view(cx);
        }
        if self.show_tools {
            return self.tools_screen(cx);
        }
        if self.show_settings {
            return self.settings_screen(cx);
        }
        if self.show_new_project {
            return self.new_project_screen(cx);
        }
        if self.project_open && self.selected.is_some() {
            return self.project_screen(cx);
        }
        self.home_overview(cx)
    }
}
