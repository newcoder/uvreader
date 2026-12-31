//! Shared book-page renderer used by the polish preview and task workspace.
//!
//! It turns parsed preview blocks into a paper-like page with a chapter
//! heading, configurable zoom and optional focus-block highlight.

use std::path::PathBuf;

use gpui_kit::component::label::Label;
use gpui_kit::*;

use crate::ui::math;
use crate::ui::preview::{FormulaSource, PairLayout, PreviewBlock};
use crate::ui::theme::*;

pub(crate) struct BookPage<'a, F> {
    pub kicker: String,
    pub title: String,
    pub title_translation: Option<String>,
    pub subtitle: String,
    pub blocks: &'a [PreviewBlock],
    pub pair_layout: PairLayout,
    pub zoom: i32,
    pub compare: bool,
    pub focus: Option<usize>,
    pub source_note: String,
    pub page_no: String,
    pub generating: Option<String>,
    pub empty_text: Option<String>,
    pub resolve_image: F,
}

pub(crate) fn render_book_page<F: Fn(&str) -> Option<PathBuf>>(
    page: BookPage<'_, F>,
) -> AnyElement {
    let scale = (page.zoom as f32 / 100.0).clamp(0.7, 1.6);
    let body_size = 13.0 * scale;
    let body_line = 24.0 * scale;
    let title_size = 24.0 * scale;
    let focus = if page.compare { page.focus } else { None };
    let resolve_image = page.resolve_image;

    let mut footnotes = Vec::new();
    let mut rows = Vec::new();
    for (index, block) in page.blocks.iter().enumerate() {
        if let PreviewBlock::Paragraph(text) = block
            && (text.starts_with("[^") || text.starts_with("[注") || text.starts_with("［"))
            && (text.contains("]:") || text.starts_with("[注") || text.starts_with("［"))
        {
            footnotes.push(text.clone());
            continue;
        }
        let mut row = block_row(
            block,
            scale,
            body_size,
            body_line,
            &resolve_image,
            page.pair_layout,
            true,
            page.compare,
        );
        if focus == Some(index) {
            row = div()
                .bg(GREEN_SOFT)
                .rounded(px(4.0))
                .px(px(6.0))
                .py(px(3.0))
                .child(row)
                .into_any_element();
        }
        rows.push(row);
    }

    let side_pairs = page.compare
        && page.pair_layout == PairLayout::Side
        && page.blocks.iter().any(PreviewBlock::has_bilingual_pair);
    let max_width = if side_pairs {
        (820.0 * scale).clamp(420.0, 1100.0)
    } else {
        (460.0 * scale).clamp(340.0, 620.0)
    };
    let pad_x = if side_pairs {
        26.0 * scale
    } else {
        36.0 * scale
    };

    let mut sheet = div()
        .relative()
        .w_full()
        .max_w(px(max_width))
        .min_h(px(520.0 * scale))
        .bg(WHITE)
        .border_1()
        .border_color(LINE)
        .px(px(pad_x))
        .py(px(32.0 * scale))
        .flex()
        .flex_col()
        .gap(px(9.0 * scale))
        .font_family("SimSun")
        .text_color(INK);

    let kicker = page.kicker.trim();
    let title = page.title.trim();
    let subtitle = page.subtitle.trim();
    let translated_title = page
        .title_translation
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty());
    let source_note = if page.compare {
        page.source_note.trim()
    } else {
        ""
    };
    let has_header = !kicker.is_empty()
        || !title.is_empty()
        || translated_title.is_some()
        || !subtitle.is_empty();
    if has_header {
        if !kicker.is_empty() || !source_note.is_empty() {
            let left = if !kicker.is_empty() {
                Label::new(kicker.to_string())
                    .text_size(px(10.0))
                    .text_color(GREEN)
                    .into_any_element()
            } else {
                div().into_any_element()
            };
            let mut row = div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(8.0))
                .child(div().flex_1().min_w(px(0.0)).child(left));
            if !source_note.is_empty() {
                row = row.child(
                    Label::new(source_note.to_string())
                        .text_size(px(9.0))
                        .text_color(FAINT),
                );
            }
            sheet = sheet.child(row);
        }
        if !title.is_empty() {
            sheet = sheet.child(
                Label::new(title.to_string())
                    .text_size(px(title_size))
                    .line_height(px(title_size * 1.35))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(INK),
            );
        }
        if let Some(translated_title) = translated_title {
            sheet = sheet.child(
                Label::new(translated_title.to_string())
                    .text_size(px(12.0 * scale))
                    .line_height(px(18.0 * scale))
                    .text_color(MUTED),
            );
        }
        if !subtitle.is_empty() {
            sheet = sheet.child(
                div()
                    .pb(px(10.0 * scale))
                    .border_b_1()
                    .border_color(LINE)
                    .child(
                        Label::new(subtitle.to_string())
                            .text_size(px(11.0 * scale))
                            .text_color(MUTED),
                    ),
            );
        }
    }
    if rows.is_empty() {
        let empty = page
            .empty_text
            .clone()
            .unwrap_or_else(|| "开始写作后，右侧会显示阅读预览。".to_string());
        sheet = sheet.child(
            Label::new(empty)
                .text_size(px(12.0 * scale))
                .line_height(px(20.0 * scale))
                .text_color(FAINT),
        );
    } else {
        sheet = sheet.children(rows);
    }
    if let Some(label) = page.generating.clone() {
        let bar = |width: f32, color: Rgba| {
            div()
                .w(relative(width))
                .h(px(11.0 * scale))
                .rounded(px(3.0))
                .bg(color)
        };
        sheet = sheet.child(
            div()
                .mt(px(16.0 * scale))
                .pt(px(14.0 * scale))
                .border_t_1()
                .border_dashed()
                .border_color(LINE_STRONG)
                .flex()
                .flex_col()
                .gap(px(9.0 * scale))
                .child(bar(1.0, SHIMMER_BASE))
                .child(bar(0.92, SHIMMER_LIGHT))
                .child(bar(0.75, SHIMMER_BASE))
                .child(
                    div()
                        .mt(px(4.0))
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(GREEN))
                        .child(Label::new(label).text_size(px(10.5)).text_color(MUTED)),
                ),
        );
    }
    if !footnotes.is_empty() {
        sheet = sheet.child(
            div()
                .mt(px(10.0 * scale))
                .pt(px(10.0 * scale))
                .border_t_1()
                .border_color(LINE)
                .flex()
                .flex_col()
                .gap(px(4.0))
                .children(footnotes.into_iter().map(|note| {
                    Label::new(note)
                        .text_size(px(10.0 * scale))
                        .line_height(px(17.0 * scale))
                        .text_color(MUTED)
                })),
        );
    }
    if !page.page_no.trim().is_empty() {
        sheet = sheet.child(
            div()
                .pt(px(12.0 * scale))
                .w_full()
                .flex()
                .justify_center()
                .child(
                    Label::new(page.page_no.clone())
                        .text_size(px(9.0))
                        .text_color(FAINT),
                ),
        );
    }
    sheet.into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn render_block_column<F: Fn(&str) -> Option<PathBuf>>(
    blocks: &[PreviewBlock],
    scale: f32,
    body_size: f32,
    body_line: f32,
    resolve_image: &F,
    pair_layout: PairLayout,
    indent_paragraphs: bool,
    compare: bool,
) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .gap(px(6.0 * scale))
        .children(blocks.iter().map(|block| {
            block_row(
                block,
                scale,
                body_size,
                body_line,
                resolve_image,
                pair_layout,
                indent_paragraphs,
                compare,
            )
        }))
        .into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn block_row<F: Fn(&str) -> Option<PathBuf>>(
    block: &PreviewBlock,
    scale: f32,
    body_size: f32,
    body_line: f32,
    resolve_image: &F,
    pair_layout: PairLayout,
    indent_paragraphs: bool,
    compare: bool,
) -> AnyElement {
    match block {
        PreviewBlock::Heading { level, text } => div()
            .pt(px(6.0 * scale))
            .child(
                Label::new(text.clone())
                    .text_size(px(match level {
                        1 => 21.0 * scale,
                        2 => 18.0 * scale,
                        3 => 16.0 * scale,
                        _ => 14.0 * scale,
                    }))
                    .line_height(px(1.4 * (18.0 + 5.0 * (*level as f32).min(2.0)) * scale))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(INK),
            )
            .into_any_element(),
        PreviewBlock::Paragraph(text) => {
            let indent = if !indent_paragraphs || text.contains('\n') {
                ""
            } else {
                "　　"
            };
            Label::new(format!("{indent}{text}"))
                .text_size(px(body_size))
                .line_height(px(body_line))
                .text_color(INK)
                .into_any_element()
        }
        PreviewBlock::Quote(text) => div()
            .border_l_2()
            .border_color(GREEN)
            .bg(GREEN_SOFT)
            .px(px(10.0 * scale))
            .py(px(7.0 * scale))
            .child(
                Label::new(text.clone())
                    .text_size(px((body_size - 1.0).max(10.0)))
                    .line_height(px((body_line - 2.0).max(16.0)))
                    .text_color(MUTED),
            )
            .into_any_element(),
        PreviewBlock::ListItem(text) => div()
            .flex()
            .items_start()
            .gap(px(6.0))
            .child(
                Label::new("·")
                    .text_size(px((body_size - 1.0).max(10.0)))
                    .text_color(GREEN),
            )
            .child(
                Label::new(text.clone())
                    .text_size(px((body_size - 1.0).max(10.0)))
                    .line_height(px((body_line - 2.0).max(16.0)))
                    .text_color(INK),
            )
            .into_any_element(),
        PreviewBlock::Image { alt, path } => {
            if let Some(file) = resolve_image(path) {
                img(file)
                    .w_full()
                    .max_h(px(320.0 * scale))
                    .rounded(px(6.0))
                    .object_fit(ObjectFit::Contain)
                    .with_fallback({
                        let alt = alt.clone();
                        move || image_placeholder(&alt, "")
                    })
                    .into_any_element()
            } else {
                image_placeholder(alt, path)
            }
        }
        PreviewBlock::Formula { text, source } => {
            let math_size = (body_size - 0.5).max(10.0);
            let node = match source {
                FormulaSource::Latex(raw) => math::parse_latex(raw),
                FormulaSource::MathMl(layout) => layout.clone(),
            };
            let content = if node.is_empty() {
                Label::new(text.clone())
                    .text_size(px(math_size))
                    .line_height(px(body_line))
                    .font_family("Cambria Math")
                    .text_center()
                    .text_color(INK)
                    .into_any_element()
            } else {
                math::render_math(&node, math_size, INK)
            };
            div()
                .w_full()
                .py(px(8.0 * scale))
                .px(px(6.0 * scale))
                .flex()
                .justify_center()
                .child(content)
                .into_any_element()
        }
        PreviewBlock::Rule => div()
            .h(px(1.0))
            .w_full()
            .my(px(6.0))
            .bg(LINE)
            .into_any_element(),
        PreviewBlock::Code(text) => div()
            .p(px(8.0 * scale))
            .rounded(px(6.0))
            .bg(PANEL_BG)
            .font_family("Consolas")
            .child(
                Label::new(text.clone())
                    .text_size(px((body_size - 2.0).max(9.0)))
                    .line_height(px((body_line - 4.0).max(14.0)))
                    .text_color(MUTED),
            )
            .into_any_element(),
        PreviewBlock::BilingualPair {
            source,
            translation,
        } => {
            let translation_column = render_block_column(
                translation,
                scale,
                body_size,
                body_line,
                resolve_image,
                pair_layout,
                false,
                compare,
            );
            if !compare {
                return div().w_full().child(translation_column).into_any_element();
            }
            let source_column = render_block_column(
                source,
                scale,
                body_size,
                body_line,
                resolve_image,
                pair_layout,
                true,
                compare,
            );
            match pair_layout {
                PairLayout::Side => div()
                    .w_full()
                    .flex()
                    .items_start()
                    .gap(px(16.0 * scale))
                    .child(div().flex_1().min_w(px(0.0)).child(source_column))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .border_l_1()
                            .border_color(LINE_STRONG)
                            .pl(px(12.0 * scale))
                            .child(translation_column),
                    )
                    .into_any_element(),
                PairLayout::Stacked => div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(4.0 * scale))
                    .child(source_column)
                    .child(
                        div()
                            .w_full()
                            .border_l_2()
                            .border_color(GREEN_LINE)
                            .pl(px(10.0 * scale))
                            .child(translation_column),
                    )
                    .into_any_element(),
            }
        }
    }
}

fn image_placeholder(alt: &str, path: &str) -> AnyElement {
    div()
        .min_h(px(80.0))
        .w_full()
        .rounded(px(6.0))
        .border_1()
        .border_dashed()
        .border_color(LINE_STRONG)
        .bg(ACTIVE_BG)
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(2.0))
        .p(px(10.0))
        .child(
            Label::new("图片未找到")
                .text_size(px(10.0))
                .text_color(MUTED),
        )
        .child(
            Label::new(format!("{alt} · {path}"))
                .text_size(px(9.0))
                .text_color(FAINT),
        )
        .into_any_element()
}
