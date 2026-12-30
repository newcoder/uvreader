//! Development-only component gallery (`EBOOKCRAFT_UI_GALLERY=1`).

use super::super::*;
use crate::ui::components::{empty_state, form_field, notice, page_shell, stat_card};

impl Home {
    pub(crate) fn gallery_view(&self) -> AnyElement {
        let header = div()
            .h(px(60.0))
            .px_6()
            .flex()
            .items_center()
            .justify_between()
            .bg(PANEL_BG)
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        Label::new("EbookCraft UI Gallery")
                            .text_lg()
                            .text_color(INK),
                    )
                    .child(
                        Label::new("EBOOKCRAFT_UI_GALLERY=1 · token / 组件验收")
                            .text_xs()
                            .text_color(FAINT),
                    ),
            )
            .into_any_element();

        let swatches = [
            ("APP_BG", APP_BG),
            ("PANEL_BG", PANEL_BG),
            ("CARD_BG", CARD_BG),
            ("INK", INK),
            ("MUTED", MUTED),
            ("FAINT", FAINT),
            ("LINE", LINE),
            ("GREEN", GREEN),
            ("GREEN_SOFT", GREEN_SOFT),
            ("AMBER", AMBER),
            ("RED", RED),
            ("RED_SOFT", RED_SOFT),
        ];

        let swatch_row = swatches
            .iter()
            .map(|(name, color)| {
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .w(px(72.0))
                            .h(px(36.0))
                            .rounded_md()
                            .bg(*color)
                            .border_1()
                            .border_color(LINE),
                    )
                    .child(Label::new(*name).text_xs().text_color(FAINT))
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p_6()
            .flex()
            .flex_col()
            .gap_5()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(Label::new("颜色 token").text_sm().text_color(INK))
                    .child(div().flex().flex_wrap().gap_3().children(swatch_row)),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(Label::new("按钮").text_sm().text_color(INK))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(Button::new("gallery-primary").label("主要操作").primary())
                            .child(Button::new("gallery-ghost").label("次要操作").ghost())
                            .child(
                                Button::new("gallery-compact")
                                    .label("紧凑")
                                    .compact()
                                    .ghost(),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(Label::new("通知与表单").text_sm().text_color(INK))
                    .child(notice("草稿已保存 · 157 字符"))
                    .child(form_field(
                        "项目名称",
                        div()
                            .p_2()
                            .rounded_md()
                            .border_1()
                            .border_color(LINE)
                            .bg(CARD_BG)
                            .child(Label::new("海流观测笔记").text_sm().text_color(INK))
                            .into_any_element(),
                    )),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(Label::new("统计卡").text_sm().text_color(INK))
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .child(stat_card("版本", 2))
                            .child(stat_card("任务", 3))
                            .child(stat_card("加载问题", 0)),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(Label::new("空状态").text_sm().text_color(INK))
                    .child(
                        div()
                            .h(px(220.0))
                            .rounded_lg()
                            .bg(PANEL_BG)
                            .border_1()
                            .border_color(LINE)
                            .child(empty_state(
                                "空",
                                "工作区还没有项目",
                                "点击右上角「新建项目」导入 Markdown 或 TXT。",
                            )),
                    ),
            )
            .into_any_element();

        let footer = div()
            .px_5()
            .py_2()
            .bg(PANEL_BG)
            .child(
                Label::new("组件展示页仅用于开发验收，不进入产品导航")
                    .text_xs()
                    .text_color(FAINT),
            )
            .into_any_element();

        page_shell(header, body, footer)
    }
}
