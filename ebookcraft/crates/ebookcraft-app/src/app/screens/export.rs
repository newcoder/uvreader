//! Export dialog: choose filename/folder/format, review publication checks and
//! copy the version EPUB or convert the version draft to PDF/DOCX via sidecar.

use super::super::*;
use ebookcraft_core::publish_issues;

impl Home {
    pub(crate) fn export_screen(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(state) = &self.export else {
            return div().into_any_element();
        };
        let store = self.store.as_ref();
        let project = store.and_then(|store| store.load_project(&state.project_id).ok());
        let version_id = state.version_id.clone().or_else(|| {
            project
                .as_ref()
                .and_then(|project| project.current_version.clone())
        });
        let version = version_id
            .as_ref()
            .and_then(|id| store?.load_version(&state.project_id, id).ok());
        let markdown = version
            .as_ref()
            .and_then(|version| store?.read_version_draft(version).ok())
            .unwrap_or_default();
        let map = version_id
            .as_ref()
            .and_then(|id| store?.load_source_map(&state.project_id, id).ok());
        let rules = publish_issues(&markdown, map.as_ref());
        let ai_issues = self.export_ai_issues(&state.project_id, &markdown);
        let ai_reviewed = ai_issues.is_some();
        let issues = merge_review_issues(ai_issues.unwrap_or(&[]), &rules);
        let book_path = version_id
            .as_ref()
            .map(|id| store.map(|store| store.version_book_path(&state.project_id, id)))
            .unwrap_or(None);
        let book_exists = book_path.as_ref().is_some_and(|path| path.is_file());

        let field_row = |label: &'static str, control: AnyElement| -> AnyElement {
            div()
                .flex()
                .items_start()
                .gap(px(12.0))
                .child(
                    div()
                        .w(px(90.0))
                        .flex_shrink_0()
                        .pt(px(8.0))
                        .child(Label::new(label).text_size(px(12.0)).text_color(MUTED)),
                )
                .child(div().flex_1().min_w(px(0.0)).child(control))
                .into_any_element()
        };

        let mut format_row = div().flex().items_stretch().gap(px(8.0));
        for format in ExportFormat::ALL {
            let selected = state.format == format;
            let busy = state.busy;
            format_row = format_row.child(
                div()
                    .id(format!("export-format-{}", format.extension()))
                    .flex_1()
                    .p(px(10.0))
                    .rounded(px(9.0))
                    .bg(if selected { GREEN_SOFT } else { PANEL_BG })
                    .border_1()
                    .border_color(if selected { GREEN } else { LINE })
                    .when(busy, |this| this.opacity(0.55))
                    .flex()
                    .flex_col()
                    .gap(px(3.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.switch_export_format(format, window, cx)
                    }))
                    .child(
                        Label::new(format.label())
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if selected { INK } else { MUTED }),
                    )
                    .child(
                        Label::new(format.detail())
                            .text_size(px(10.0))
                            .text_color(if selected { MUTED } else { FAINT }),
                    ),
            );
        }

        let has_draft = version.is_some() && !markdown.trim().is_empty();
        let format_ready = if state.format == ExportFormat::Epub {
            book_exists
        } else {
            has_draft
        };
        let (check_title, check_detail, check_warning, check_bg, check_border, check_text) =
            if !format_ready {
                (
                    if state.format == ExportFormat::Epub {
                        "还没有可导出的 EPUB".to_string()
                    } else {
                        format!("还没有可导出的 {}", state.format.label())
                    },
                    if state.format == ExportFormat::Epub {
                        "当前版本还没有构建产物，请先返回检查/精修点「重新生成」。".to_string()
                    } else {
                        "当前版本还没有可导出的 Markdown 草稿，请先完成提取或保存版本。".to_string()
                    },
                    String::new(),
                    AMBER_SOFT,
                    AMBER_LINE,
                    AMBER,
                )
            } else if issues.is_empty() {
                (
                    if ai_reviewed {
                        "AI 出版检查：通过".to_string()
                    } else {
                        "规则检查：通过".to_string()
                    },
                    if ai_reviewed {
                        "模型与规则检查均未发现问题，可以导出。".to_string()
                    } else {
                        "章节、图片、脚注和目录都可以正常打开。".to_string()
                    },
                    String::new(),
                    GREEN_SOFT,
                    GREEN_LINE,
                    GREEN,
                )
            } else {
                (
                    format!(
                        "{}：通过 · {} 条建议",
                        if ai_reviewed {
                            "AI 出版检查"
                        } else {
                            "规则检查"
                        },
                        issues.len()
                    ),
                    if ai_reviewed {
                        "AI 优先检查、规则补充；没有阻断导出的错误，修一下会更稳。".to_string()
                    } else {
                        "没有阻断导出的错误；修一下会更稳，导出后仍可回来继续修改。".to_string()
                    },
                    format!(
                        "建议修复：{}",
                        issues
                            .iter()
                            .take(4)
                            .map(|item| item.issue.title.clone())
                            .collect::<Vec<_>>()
                            .join("；")
                    ),
                    GREEN_SOFT,
                    GREEN_LINE,
                    GREEN,
                )
            };

        let quality_box = div()
            .p(px(13.0))
            .rounded(px(10.0))
            .bg(check_bg)
            .border_1()
            .border_color(check_border)
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(
                Label::new(check_title)
                    .text_size(px(12.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(check_text),
            )
            .child(
                Label::new(check_detail)
                    .text_size(px(11.0))
                    .line_height(px(18.0))
                    .text_color(MUTED),
            )
            .when(!check_warning.is_empty(), |this| {
                this.child(
                    Label::new(check_warning)
                        .text_size(px(11.0))
                        .line_height(px(18.0))
                        .text_color(AMBER),
                )
            });

        let status_box = if let Some(error) = &state.error {
            Some(
                div()
                    .p(px(10.0))
                    .rounded(px(8.0))
                    .bg(RED_SOFT)
                    .border_1()
                    .border_color(RED_LINE)
                    .child(
                        Label::new(error.clone())
                            .text_size(px(12.0))
                            .text_color(RED),
                    )
                    .into_any_element(),
            )
        } else {
            state.status.as_ref().map(|status| {
                div()
                    .p(px(10.0))
                    .rounded(px(8.0))
                    .bg(GREEN_SOFT)
                    .border_1()
                    .border_color(GREEN_LINE)
                    .child(
                        Label::new(status.clone())
                            .text_size(px(12.0))
                            .text_color(GREEN),
                    )
                    .into_any_element()
            })
        };

        let title = project
            .as_ref()
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "未命名项目".to_string());

        let card = div()
            .w(px(560.0))
            .p(px(28.0))
            .px(px(30.0))
            .rounded(px(18.0))
            .bg(PANEL_BG)
            .border_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(14.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        Label::new("导出电子书")
                            .text_size(px(22.0))
                            .line_height(px(30.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new(format!(
                            "《{title}》的当前版本可以导出；导出后仍可回到任务继续修改。"
                        ))
                        .text_size(px(12.0))
                        .text_color(MUTED),
                    ),
            )
            .child(field_row(
                "文件名",
                Input::new(&self.export_name_input)
                    .w_full()
                    .into_any_element(),
            ))
            .child(field_row(
                "保存到",
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .child(Input::new(&self.export_dir_input).w_full()),
                    )
                    .child(
                        Button::new("export-browse")
                            .label("浏览")
                            .compact()
                            .secondary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.pick_export_directory(window, cx)
                            })),
                    )
                    .into_any_element(),
            ))
            .child(field_row("格式", format_row.into_any_element()))
            .when(state.format != ExportFormat::Epub, |this| {
                this.child(
                    div()
                        .p(px(10.0))
                        .rounded(px(8.0))
                        .bg(BLUE_SOFT)
                        .border_1()
                        .border_color(LINE)
                        .child(
                            Label::new(
                                "PDF / DOCX 由 DocVortex 或书坊引擎从当前版本 Markdown 转换；图片按相对路径带入，缺少 DocVortex 时会提示安装或配置路径。",
                            )
                            .text_size(px(10.5))
                            .line_height(px(16.0))
                            .text_color(MUTED),
                        ),
                )
            })
            .child(quality_box)
            .when_some(status_box, |this, node| this.child(node))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        Button::new("export-back")
                            .label("返回检查")
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.close_export(cx))),
                    )
                    .child(
                        Button::new("export-confirm")
                            .label(if state.busy {
                                "正在导出…"
                            } else {
                                state.format.action_label()
                            })
                            .primary()
                            .loading(state.busy)
                            .on_click(
                                cx.listener(|this, _, window, cx| this.confirm_export(window, cx)),
                            ),
                    ),
            );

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
                    .py(px(44.0))
                    .child(card),
            )
            .into_any_element()
    }
}
