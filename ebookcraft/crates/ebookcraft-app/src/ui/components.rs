//! Small reusable UI components built on theme tokens and gpui-kit primitives.

use gpui_kit::component::label::Label;
use gpui_kit::*;

use crate::ui::theme::*;

pub(crate) fn page_shell(header: AnyElement, body: AnyElement, footer: AnyElement) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .size_full()
        .bg(APP_BG)
        .text_color(INK)
        .child(header)
        .child(body)
        .child(footer)
        .into_any_element()
}

pub(crate) fn stat_card(label: &'static str, value: usize) -> AnyElement {
    div()
        .flex_1()
        .p_4()
        .rounded_lg()
        .bg(CARD_BG)
        .border_1()
        .border_color(LINE)
        .flex()
        .flex_col()
        .gap_1()
        .child(Label::new(label).text_xs().text_color(MUTED))
        .child(Label::new(value.to_string()).text_lg().text_color(INK))
        .into_any_element()
}

pub(crate) fn empty_state(
    icon: &str,
    title: impl Into<String>,
    hint: impl Into<String>,
) -> AnyElement {
    div()
        .flex_1()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap_3()
        .p_8()
        .child(
            div()
                .w(px(52.0))
                .h(px(52.0))
                .rounded_full()
                .bg(GREEN_SOFT)
                .flex()
                .items_center()
                .justify_center()
                .child(Label::new(icon.to_string()).text_sm().text_color(GREEN)),
        )
        .child(Label::new(title.into()).text_sm().text_color(INK))
        .child(Label::new(hint.into()).text_xs().text_color(FAINT))
        .into_any_element()
}

pub(crate) fn notice(text: impl Into<String>) -> AnyElement {
    div()
        .p_3()
        .rounded_md()
        .bg(PANEL_BG)
        .border_1()
        .border_color(LINE)
        .child(Label::new(text.into()).text_xs().text_color(MUTED))
        .into_any_element()
}

pub(crate) fn form_field(label: &str, control: AnyElement) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .gap_1()
        .child(Label::new(label).text_xs().text_color(MUTED))
        .child(control)
        .into_any_element()
}
