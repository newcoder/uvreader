//! Home, project detail and shared page chrome.

use super::super::*;

impl Home {
    pub(crate) fn header(&self, cx: &mut Context<Self>) -> AnyElement {
        div()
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
                                Label::new("纽扣排版 · 正式工作区")
                                    .text_xs()
                                    .text_color(FAINT),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(
                                Button::new("nav-projects")
                                    .label("项目")
                                    .compact()
                                    .primary(),
                            )
                            .child(
                                Button::new("nav-tasks")
                                    .label("任务")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.show_tasks = true;
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(
                        Label::new(self.workspace.display().to_string())
                            .text_xs()
                            .text_color(FAINT),
                    )
                    .child(if self.show_new_project {
                        Button::new("back-to-project")
                            .label("返回项目")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.close_new_project(cx)))
                    } else {
                        Button::new("new-project")
                            .label("新建项目")
                            .compact()
                            .primary()
                            .on_click(
                                cx.listener(|this, _, window, cx| {
                                    this.open_new_project(window, cx)
                                }),
                            )
                    })
                    .child(
                        Button::new("refresh-home")
                            .label("刷新")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.reload(cx))),
                    ),
            )
            .into_any_element()
    }

    fn project_card(
        &self,
        project: &Project,
        selected: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = project.id().clone();
        let version = project
            .current_version
            .as_ref()
            .map(|value| short_id(value.as_str()))
            .unwrap_or_else(|| "尚无版本".to_string());
        let updated = relative_time(project.updated_at);
        let source = project.source.file_name();

        div()
            .id(format!("project-{}", project.id()))
            .p_4()
            .rounded_lg()
            .bg(if selected { CARD_BG } else { PANEL_BG })
            .border_1()
            .border_color(if selected { GREEN } else { LINE })
            .flex()
            .flex_col()
            .gap_2()
            .on_click(cx.listener(move |this, _, _, cx| this.select_project(id.clone(), cx)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .truncate()
                            .text_sm()
                            .text_color(INK)
                            .child(project.name.clone()),
                    )
                    .child(
                        div().px_2().py_1().rounded_md().bg(GREEN_SOFT).child(
                            Label::new(project.source.kind.label())
                                .text_xs()
                                .text_color(GREEN),
                        ),
                    ),
            )
            .child(div().truncate().text_xs().text_color(MUTED).child(source))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new(format!("当前版本 {version}"))
                            .text_xs()
                            .text_color(FAINT),
                    )
                    .child(
                        Label::new(format!("更新 {updated}"))
                            .text_xs()
                            .text_color(FAINT),
                    ),
            )
            .into_any_element()
    }

    fn empty_view(&self) -> AnyElement {
        empty_state(
            "空",
            "工作区还没有项目",
            "点击右上角「新建项目」导入 Markdown，生成工作草稿和首个版本。",
        )
    }

    fn error_view(&self, message: &str) -> AnyElement {
        div()
            .p_4()
            .rounded_lg()
            .bg(RED_SOFT)
            .border_1()
            .border_color(RED_LINE)
            .flex()
            .flex_col()
            .gap_2()
            .child(Label::new("工作区无法打开").text_sm().text_color(RED))
            .child(Label::new(message.to_string()).text_xs().text_color(MUTED))
            .child(
                Label::new(format!(
                    "检查路径是否存在、是否有写权限：{}",
                    self.workspace.display()
                ))
                .text_xs()
                .text_color(FAINT),
            )
            .into_any_element()
    }

    fn welcome_view(&self) -> AnyElement {
        div()
            .flex_1()
            .flex()
            .flex_col()
            .gap_3()
            .p_5()
            .rounded_lg()
            .bg(PANEL_BG)
            .border_1()
            .border_color(LINE)
            .child(Label::new("正式工作区已就绪").text_lg().text_color(INK))
            .child(
                Label::new(format!("工作区：{}", self.workspace.display()))
                    .text_xs()
                    .text_color(MUTED),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(Label::new("已接入").text_xs().text_color(GREEN))
                    .child(
                        Label::new("· Markdown 新建项目与首个版本快照")
                            .text_xs()
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new("· 项目扫描与加载问题隔离")
                            .text_xs()
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new("· 工作草稿与不可变版本快照")
                            .text_xs()
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new("· 任务状态机、事件日志、中断恢复")
                            .text_xs()
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new("· 源页映射与 bbox 校验")
                            .text_xs()
                            .text_color(MUTED),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(Label::new("尚未接入").text_xs().text_color(AMBER))
                    .child(
                        Label::new("· PDF 提取与 sidecar 执行")
                            .text_xs()
                            .text_color(FAINT),
                    )
                    .child(
                        Label::new("· 编辑器、成书预览、版本 diff")
                            .text_xs()
                            .text_color(FAINT),
                    ),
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
                        Label::new(format!("正在制作 PDF 电子书 · {}", produce.task.label))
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
                                Label::new(format!(
                                    "版本 {} · book.epub 已写入版本目录",
                                    short_id(outcome.version_id.as_str())
                                ))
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
                                                this.start_build(window, cx)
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
        if self.show_tasks {
            return self.tasks_view(cx);
        }
        if self.draft.is_some() {
            return self.draft_view(cx);
        }
        if self.diff.is_some() {
            return self.diff_view(cx);
        }

        let cards = self
            .projects
            .iter()
            .map(|project| {
                let selected = self.selected.as_ref() == Some(project.id());
                self.project_card(project, selected, cx)
            })
            .collect::<Vec<_>>();

        let list = div()
            .w(px(390.0))
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new(format!("项目 {}", self.projects.len()))
                            .text_sm()
                            .text_color(INK),
                    )
                    .child(
                        Label::new(format!("刷新于 {}", relative_time(self.refreshed_at)))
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
                    .when(cards.is_empty(), |this| this.child(self.empty_view()))
                    .when(!cards.is_empty(), |this| this.children(cards)),
            );

        let mut right = div()
            .flex_1()
            .min_w(px(0.0))
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .gap_3();

        if let Some(error) = &self.error {
            right = right.child(self.error_view(error));
        } else {
            if let Some(notice_text) = &self.notice {
                right = right.child(notice(notice_text.clone()));
            }
            right = right.child(if self.show_new_project {
                self.new_project_view(cx)
            } else {
                self.detail_view(cx)
            });
        }

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .gap_4()
            .p_5()
            .child(list)
            .child(right);

        let footer = div()
            .px_5()
            .py_2()
            .bg(PANEL_BG)
            .flex()
            .items_center()
            .justify_between()
            .child(
                Label::new("ebookcraft-core 0.1.0 · schema v1")
                    .text_xs()
                    .text_color(FAINT),
            )
            .child(
                Label::new(if self.issues.is_empty() {
                    "项目数据来自工作区文件".to_string()
                } else {
                    format!("{} 个项目加载问题", self.issues.len())
                })
                .text_xs()
                .text_color(if self.issues.is_empty() { FAINT } else { AMBER }),
            )
            .into_any_element();

        page_shell(self.header(cx), body.into_any_element(), footer)
    }
}
