//! New-project form screen.

use super::super::*;
use crate::ui::components::form_field;

impl Home {
    pub(crate) fn new_project_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let error = self.form_error.clone();
        div()
            .flex_1()
            .min_w(px(0.0))
            .min_h(px(0.0))
            .p_5()
            .rounded_lg()
            .bg(CARD_BG)
            .border_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap_4()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(Label::new("新建电子书").text_lg().text_color(INK))
                    .child(
                        Label::new("导入 PDF 自动识别成书；Markdown 直接生成工作草稿。")
                            .text_xs()
                            .text_color(MUTED),
                    ),
            )
            .child(form_field(
                "项目名称",
                Input::new(&self.name_input).w_full().into_any_element(),
            ))
            .child(form_field(
                "源文件",
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .child(Input::new(&self.path_input).w_full()),
                    )
                    .child(
                        Button::new("pick-source")
                            .label("选择文件")
                            .compact()
                            .on_click(
                                cx.listener(|this, _, window, cx| this.pick_source(window, cx)),
                            ),
                    )
                    .into_any_element(),
            ))
            .child(form_field(
                "页码范围（仅 PDF）",
                Input::new(&self.pages_input).w_full().into_any_element(),
            ))
            .child(form_field(
                "PDF 密码（可选）",
                Input::new(&self.password_input).w_full().into_any_element(),
            ))
            .when_some(error, |this, error| {
                this.child(
                    div()
                        .p_3()
                        .rounded_md()
                        .bg(RED_SOFT)
                        .border_1()
                        .border_color(RED_LINE)
                        .child(Label::new(error).text_xs().text_color(RED)),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("import-markdown")
                            .label("开始制作")
                            .primary()
                            .on_click(
                                cx.listener(|this, _, window, cx| this.import_markdown(window, cx)),
                            ),
                    )
                    .child(
                        Button::new("cancel-new-project")
                            .label("取消")
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.close_new_project(cx))),
                    ),
            )
            .child(
                Label::new("PDF 会自动识别、分章并构建 EPUB；精修功能后续接入。")
                    .text_xs()
                    .text_color(FAINT),
            )
            .into_any_element()
    }
}
