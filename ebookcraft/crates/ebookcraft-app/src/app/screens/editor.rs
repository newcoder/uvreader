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
                    .when(draft.source_map.is_some(), |this| {
                        this.child(
                            Button::new("toggle-source")
                                .label(if draft.show_source {
                                    "隐藏源页"
                                } else {
                                    "源页"
                                })
                                .compact()
                                .ghost()
                                .on_click(
                                    cx.listener(|this, _, _, cx| this.toggle_source_pane(cx)),
                                ),
                        )
                        .when(draft.show_source, |this| {
                            this.child(
                                Button::new("source-prev-page")
                                    .label("上一页")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.goto_source_page(-1, window, cx)
                                    })),
                            )
                            .child(
                                Button::new("source-next-page")
                                    .label("下一页")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.goto_source_page(1, window, cx)
                                    })),
                            )
                        })
                    })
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
                    .when(draft.show_source, |this| {
                        this.child(self.source_pane(draft, cx))
                    })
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

    fn source_pane(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let Some(map) = &draft.source_map else {
            return div().into_any_element();
        };
        let cursor = draft.editor.read(cx).cursor();
        let current = map.block_at(cursor);
        let current_group = current.map(|(group, _)| group).unwrap_or(0);
        let current_block = current.map(|(_, block)| block);
        let page_count = map.groups.len();

        let page_group = map.groups.get(current_group);
        let page_label = page_group
            .map(|group| {
                if group.printed > 0 && group.printed != group.page {
                    format!("第 {} 页 · 印张 {}", group.page, group.printed)
                } else {
                    format!("第 {} 页", group.page)
                }
            })
            .unwrap_or_else(|| "没有源页".to_string());
        let block_count = page_group.map(|group| group.blocks.len()).unwrap_or(0);
        let page_header = div()
            .px(px(2.0))
            .py(px(4.0))
            .flex()
            .items_center()
            .justify_between()
            .child(
                Label::new(page_label)
                    .text_size(px(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(if page_group.is_some() { GREEN } else { FAINT }),
            )
            .child(
                Label::new(format!("{block_count} 块"))
                    .text_size(px(10.0))
                    .text_color(FAINT),
            )
            .into_any_element();

        let blocks = page_group
            .map(|group| {
                group
                    .blocks
                    .iter()
                    .enumerate()
                    .map(|(block_index, block)| {
                        let selected = current_block == Some(block_index);
                        let kind = match block.kind.as_str() {
                            "heading" => "标题",
                            "table" => "表格",
                            "image" => "图片",
                            _ => "正文",
                        };
                        let raw = block.text.trim();
                        let mut text = if raw.is_empty() {
                            format!("（{kind}块）")
                        } else {
                            raw.split_whitespace().collect::<Vec<_>>().join(" ")
                        };
                        if text.chars().count() > 120 {
                            text = format!("{}…", text.chars().take(120).collect::<String>());
                        }
                        let offset = block.md_start;
                        div()
                            .id(format!("source-block-{}-{}", current_group, block_index))
                            .p(px(8.0))
                            .rounded(px(6.0))
                            .bg(if selected { GREEN_SOFT } else { CARD_BG })
                            .border_1()
                            .border_color(if selected { GREEN } else { LINE })
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.goto_source_offset(offset, window, cx)
                            }))
                            .child(
                                Label::new(kind)
                                    .text_size(px(10.0))
                                    .text_color(if selected { GREEN } else { FAINT }),
                            )
                            .child(
                                Label::new(text)
                                    .text_size(px(11.0))
                                    .text_color(if selected { INK } else { MUTED }),
                            )
                            .into_any_element()
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let mut footer = div()
            .px(px(10.0))
            .py(px(7.0))
            .border_t_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(
                Label::new(format!(
                    "映射 {}/{} · 覆盖率 {:.0}%",
                    map.stats.mapped,
                    map.stats.md_blocks,
                    (map.stats.coverage * 100.0).clamp(0.0, 100.0)
                ))
                .text_size(px(10.0))
                .text_color(FAINT),
            );
        if draft.source_stale || draft.dirty {
            footer = footer.child(
                Label::new(if draft.source_stale {
                    "源页映射来自历史版本，位置可能偏移"
                } else {
                    "草稿已改动，源页偏移可能过期"
                })
                .text_size(px(10.0))
                .text_color(AMBER),
            );
        }
        if map.has_errors() {
            footer = footer.child(
                Label::new("源页映射存在错误，点击定位可能不准")
                    .text_size(px(10.0))
                    .text_color(RED),
            );
        }

        div()
            .w(px(330.0))
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .border_r_1()
            .border_color(LINE)
            .bg(PANEL_BG)
            .child(
                div()
                    .px(px(10.0))
                    .py(px(8.0))
                    .border_b_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new("源页对照")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new(format!("{} / {}", current_group + 1, page_count))
                            .text_size(px(10.0))
                            .text_color(FAINT),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .id(("source-page-body", current_group))
                    .p(px(8.0))
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(page_header)
                    .when(blocks.is_empty(), |this| {
                        this.child(
                            Label::new("当前版本没有可用的源页映射")
                                .text_size(px(11.0))
                                .text_color(FAINT),
                        )
                    })
                    .children(blocks),
            )
            .child(footer)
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
