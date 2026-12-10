//! Draft editor and annotation panel.

use super::super::*;
use crate::ui::util::short_id;

impl Home {
    pub(crate) fn draft_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(draft) = &self.draft else {
            return div().into_any_element();
        };
        let project_name = self
            .projects
            .iter()
            .find(|project| project.id() == &draft.project_id)
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "工作草稿".to_string());
        let status_color = if draft.dirty { AMBER } else { FAINT };

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(APP_BG)
            .child(
                div()
                    .h(px(60.0))
                    .px_5()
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
                                Button::new("draft-back")
                                    .label("返回项目")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.close_draft(window, cx)
                                    })),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(Label::new(project_name).text_sm().text_color(INK))
                                    .child(
                                        Label::new("Markdown · 工作草稿")
                                            .text_xs()
                                            .text_color(FAINT),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                Label::new(draft.status.clone())
                                    .text_xs()
                                    .text_color(status_color),
                            )
                            .child(
                                Button::new("draft-save")
                                    .label("保存草稿")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.save_draft(window, cx, true);
                                    })),
                            )
                            .child(
                                Button::new("draft-version")
                                    .label("保存版本")
                                    .compact()
                                    .primary()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.save_draft_version(window, cx)
                                    })),
                            ),
                    ),
            )
            .child(
                div()
                    .h(px(48.0))
                    .px_4()
                    .flex()
                    .items_center()
                    .gap_2()
                    .bg(PANEL_BG)
                    .child(
                        Button::new("insert-annotation")
                            .label("插入标注")
                            .compact()
                            .primary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.insert_annotation(window, cx)
                            })),
                    )
                    .child(
                        Button::new("renumber-annotations")
                            .label("重排")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.renumber_annotations(window, cx)
                            })),
                    )
                    .child(
                        Button::new("delete-annotation")
                            .label("删除")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.delete_annotation(window, cx)
                            })),
                    )
                    .child(
                        Button::new("toggle-scope")
                            .label(draft.scope.label())
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.toggle_draft_scope(cx))),
                    )
                    .child(div().flex_1())
                    .child(
                        Label::new(format!(
                            "{} 条标注 · {} 个问题",
                            draft.rows.len(),
                            draft.issues.len()
                        ))
                        .text_xs()
                        .text_color(if draft.issues.is_empty() {
                            FAINT
                        } else {
                            AMBER
                        }),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .child(
                        div().flex_1().min_w(px(0.0)).p_4().child(
                            div()
                                .size_full()
                                .rounded_lg()
                                .bg(CARD_BG)
                                .border_1()
                                .border_color(LINE)
                                .child(Editor::new(&draft.editor).size_full()),
                        ),
                    )
                    .child(self.annotation_panel(draft, cx)),
            )
            .child(
                div()
                    .px_5()
                    .py_2()
                    .bg(PANEL_BG)
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new("自动保存工作草稿；「保存版本」才创建快照")
                            .text_xs()
                            .text_color(FAINT),
                    )
                    .child(
                        Label::new(format!(
                            "{} · {}",
                            short_id(draft.project_id.as_str()),
                            if draft.dirty {
                                "未保存"
                            } else {
                                "已保存"
                            }
                        ))
                        .text_xs()
                        .text_color(status_color),
                    ),
            )
            .into_any_element()
    }

    fn annotation_panel(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let rows = draft
            .rows
            .iter()
            .map(|row| {
                let selected = draft.selected_marker.as_ref() == Some(&row.id);
                let id = row.id.clone();
                let offset = row.offset;
                let label = if row.label > 0 {
                    row.label.to_string()
                } else {
                    "?".to_string()
                };
                let excerpt = if row.excerpt.trim().is_empty() {
                    "（还没有注文）".to_string()
                } else {
                    row.excerpt.clone()
                };
                let meta = if row.chapter.trim().is_empty() {
                    "未分章".to_string()
                } else if row.page > 0 {
                    format!("{} · 第 {} 页", row.chapter, row.page)
                } else {
                    row.chapter.clone()
                };
                div()
                    .id(format!("annotation-{}", row.id))
                    .p_2()
                    .rounded_md()
                    .bg(if selected { GREEN_SOFT } else { CARD_BG })
                    .border_1()
                    .border_color(if selected { GREEN } else { LINE })
                    .flex()
                    .items_start()
                    .gap_2()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_annotation(id.clone(), offset, window, cx)
                    }))
                    .child(Label::new(label).text_xs().text_color(GREEN))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(Label::new(excerpt).text_xs().text_color(INK))
                            .child(Label::new(meta).text_xs().text_color(FAINT)),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let issue_rows = draft
            .issues
            .iter()
            .take(3)
            .map(|issue| {
                Label::new(issue.message.clone())
                    .text_xs()
                    .text_color(FAINT)
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        div()
            .w(px(360.0))
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .border_l_1()
            .border_color(LINE)
            .bg(PANEL_BG)
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new(format!("标注 {}", draft.rows.len()))
                            .text_sm()
                            .text_color(INK),
                    )
                    .child(
                        Label::new(format!("{} · 点击定位", draft.scope.label()))
                            .text_xs()
                            .text_color(FAINT),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p_2()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .when(rows.is_empty(), |this| {
                        this.child(
                            Label::new("还没有标注。把光标放到正文，点「插入标注」。")
                                .text_xs()
                                .text_color(FAINT),
                        )
                    })
                    .when(!rows.is_empty(), |this| this.children(rows)),
            )
            .child(
                div()
                    .px_3()
                    .py_2()
                    .border_t_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        Label::new(if draft.issues.is_empty() {
                            "标注编号一致".to_string()
                        } else {
                            format!("{} 个标注问题", draft.issues.len())
                        })
                        .text_xs()
                        .text_color(if draft.issues.is_empty() {
                            GREEN
                        } else {
                            AMBER
                        }),
                    )
                    .children(issue_rows),
            )
            .into_any_element()
    }
}
