//! Version diff screen.

use super::super::*;
use crate::ui::util::short_id;

impl Home {
    pub(crate) fn diff_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(diff) = &self.diff else {
            return div().into_any_element();
        };
        let project_name = self
            .projects
            .iter()
            .find(|project| project.id() == &diff.project_id)
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "项目".to_string());
        let shown = diff.lines.iter().take(1200);
        let truncated = diff.lines.len() > 1200;
        let rows = shown
            .map(|line| {
                let (prefix, color, background) = match line.kind {
                    DiffKind::Equal => (" ", MUTED, CARD_BG),
                    DiffKind::Insert => ("+", GREEN, GREEN_SOFT),
                    DiffKind::Delete => ("-", RED, RED_SOFT),
                };
                let old_line = line
                    .old_line
                    .map(|number| number.to_string())
                    .unwrap_or_default();
                let new_line = line
                    .new_line
                    .map(|number| number.to_string())
                    .unwrap_or_default();
                div()
                    .flex()
                    .items_start()
                    .gap_2()
                    .px_2()
                    .py_1()
                    .rounded_md()
                    .bg(background)
                    .child(
                        div()
                            .w(px(38.0))
                            .text_xs()
                            .text_color(FAINT)
                            .child(old_line),
                    )
                    .child(
                        div()
                            .w(px(38.0))
                            .text_xs()
                            .text_color(FAINT)
                            .child(new_line),
                    )
                    .child(div().w(px(14.0)).text_xs().text_color(color).child(prefix))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .text_xs()
                            .text_color(color)
                            .child(if line.text.is_empty() {
                                " ".to_string()
                            } else {
                                line.text.clone()
                            }),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let note = if diff.version.note.trim().is_empty() {
            "无说明".to_string()
        } else {
            diff.version.note.clone()
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .font_family("Microsoft YaHei")
            .bg(APP_BG)
            .child(self.header(cx))
            .child(
                div()
                    .h(px(58.0))
                    .flex_shrink_0()
                    .px(px(18.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .bg(PANEL_BG)
                    .border_b_1()
                    .border_color(LINE)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(12.0))
                            .child(
                                Button::new("diff-back")
                                    .label(if self.draft.is_some() {
                                        "← 返回精修"
                                    } else if self.task_workspace.is_some() {
                                        "← 返回任务"
                                    } else {
                                        "← 返回项目"
                                    })
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, _, cx| this.close_diff(cx))),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(
                                        Label::new(format!("版本差异 · {project_name}"))
                                            .text_sm()
                                            .text_color(INK),
                                    )
                                    .child(
                                        Label::new(format!(
                                            "{} · {} · {}",
                                            diff.version.kind.label(),
                                            short_id(diff.version.id().as_str()),
                                            note
                                        ))
                                        .text_xs()
                                        .text_color(FAINT),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .child(
                                Label::new(format!(
                                    "+{} / -{}",
                                    diff.stats.added, diff.stats.removed
                                ))
                                .text_xs()
                                .text_color(
                                    if diff.stats.added + diff.stats.removed > 0 {
                                        AMBER
                                    } else {
                                        GREEN
                                    },
                                ),
                            )
                            .child(
                                Button::new("restore-version")
                                    .label("恢复此版本")
                                    .compact()
                                    .primary()
                                    .loading(diff.loading)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.restore_diff_version(window, cx)
                                    })),
                            ),
                    ),
            )
            .child(
                div().flex_1().min_h(px(0.0)).p_4().child(
                    div()
                        .size_full()
                        .rounded_lg()
                        .bg(CARD_BG)
                        .border_1()
                        .border_color(LINE)
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .flex_1()
                                .min_h(px(0.0))
                                .overflow_y_scrollbar()
                                .p_2()
                                .flex()
                                .flex_col()
                                .when(rows.is_empty(), |this| {
                                    this.child(
                                        Label::new(if diff.loading {
                                            "正在比较版本…"
                                        } else {
                                            "这个版本与当前工作草稿内容一致"
                                        })
                                        .text_xs()
                                        .text_color(FAINT),
                                    )
                                })
                                .when(!rows.is_empty(), |this| this.children(rows)),
                        ),
                ),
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
                        Label::new(format!(
                            "对比 {} → 当前工作草稿",
                            short_id(diff.version.id().as_str())
                        ))
                        .text_xs()
                        .text_color(FAINT),
                    )
                    .child(
                        Label::new(if truncated {
                            format!("{} · 仅显示前 1200 行", diff.status)
                        } else {
                            diff.status.clone()
                        })
                        .text_xs()
                        .text_color(FAINT),
                    ),
            )
            .into_any_element()
    }
}
