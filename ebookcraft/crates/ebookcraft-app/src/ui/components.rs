//! Small reusable UI components built on theme tokens and gpui-kit primitives.

use gpui_kit::component::label::Label;
use gpui_kit::component::progress::Progress;
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::*;

use crate::ui::theme::*;

pub(crate) fn book_cover(text: &str, color: Rgba, width: f32, height: f32) -> AnyElement {
    let limit = if height >= 56.0 { 3 } else { 2 };
    let font_size = if height >= 56.0 { 13.0 } else { 11.0 };
    let label: Vec<String> = text
        .chars()
        .filter(|value| !value.is_whitespace())
        .take(limit)
        .map(|value| value.to_string())
        .collect();
    let label = if label.is_empty() {
        vec!["书".to_string()]
    } else {
        label
    };
    div()
        .w(px(width))
        .h(px(height))
        .flex_shrink_0()
        .rounded(px(6.0))
        .bg(color)
        .font_family("SimSun")
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(1.0))
        .children(label.into_iter().map(|value| {
            Label::new(value)
                .text_size(px(font_size))
                .line_height(px(15.0))
                .text_color(WHITE)
        }))
        .into_any_element()
}

pub(crate) fn status_chip(
    label: impl Into<String>,
    foreground: Rgba,
    background: Rgba,
) -> AnyElement {
    div()
        .px(px(10.0))
        .py(px(3.0))
        .rounded_full()
        .bg(background)
        .child(
            Label::new(label.into())
                .text_size(px(11.0))
                .text_color(foreground),
        )
        .into_any_element()
}

pub(crate) fn count_badge(count: usize, foreground: Rgba, background: Rgba) -> AnyElement {
    div()
        .px(px(5.0))
        .py(px(1.0))
        .rounded_full()
        .bg(background)
        .child(
            Label::new(count.to_string())
                .text_size(px(9.5))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(foreground),
        )
        .into_any_element()
}

pub(crate) fn toggle_pill(
    id: impl Into<ElementId>,
    label: &'static str,
    on: bool,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(6.0))
        .pl(px(5.0))
        .pr(px(9.0))
        .py(px(3.0))
        .rounded_full()
        .bg(if on { GREEN_SOFT } else { ACTIVE_BG })
        .border_1()
        .border_color(if on { GREEN_LINE } else { LINE })
        .child(
            div()
                .w(px(24.0))
                .h(px(15.0))
                .rounded_full()
                .bg(if on { GREEN } else { LINE_STRONG })
                .flex()
                .items_center()
                .when(on, |this| this.justify_end())
                .child(
                    div()
                        .w(px(11.0))
                        .h(px(11.0))
                        .mr(px(2.0))
                        .rounded_full()
                        .bg(WHITE),
                ),
        )
        .child(
            Label::new(label)
                .text_size(px(10.5))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(if on { GREEN } else { MUTED }),
        )
}

pub(crate) fn task_progress(id: impl Into<ElementId>, percent: f32) -> AnyElement {
    Progress::new(id)
        .value(percent)
        .color(GREEN)
        .h(px(4.0))
        .w_full()
        .into_any_element()
}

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
