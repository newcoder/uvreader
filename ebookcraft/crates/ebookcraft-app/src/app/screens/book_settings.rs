//! Book presentation settings shared by the new-project form and the editor's
//! 「书籍」 tab: cover, typography and table-of-contents options.

use super::super::*;
use crate::ui::components::toggle_pill;

fn book_chip(
    id: impl Into<String>,
    label: impl Into<String>,
    selected: bool,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let id: String = id.into();
    div()
        .id(id)
        .px(px(9.0))
        .py(px(4.0))
        .rounded(px(6.0))
        .bg(if selected { CARD_BG } else { PANEL_BG })
        .border_1()
        .border_color(if selected { LINE_STRONG } else { PANEL_BG })
        .child(
            Label::new(label.into())
                .text_size(px(11.0))
                .text_color(if selected { INK } else { MUTED }),
        )
}

fn palette_chip(
    id: impl Into<String>,
    palette: CoverPalette,
    selected: bool,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let id: String = id.into();
    let (bg, fg, _accent, _sub) = palette_colors(palette);
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(5.0))
        .px(px(8.0))
        .py(px(4.0))
        .rounded(px(6.0))
        .bg(if selected { CARD_BG } else { PANEL_BG })
        .border_1()
        .border_color(if selected { LINE_STRONG } else { PANEL_BG })
        .child(
            div()
                .w(px(10.0))
                .h(px(10.0))
                .rounded_full()
                .bg(bg)
                .border_1()
                .border_color(fg),
        )
        .child(
            Label::new(palette.label())
                .text_size(px(11.0))
                .text_color(if selected { INK } else { MUTED }),
        )
}

fn book_row(label: &'static str, control: AnyElement) -> AnyElement {
    div()
        .flex()
        .items_start()
        .gap(px(8.0))
        .child(
            div()
                .w(px(58.0))
                .flex_shrink_0()
                .pt(px(5.0))
                .child(Label::new(label).text_size(px(11.0)).text_color(MUTED)),
        )
        .child(div().flex_1().min_w(px(0.0)).child(control))
        .into_any_element()
}

fn palette_colors(palette: CoverPalette) -> (Rgba, Rgba, Rgba, Rgba) {
    match palette {
        CoverPalette::Warm => (
            COVER_PALETTE_WARM_BG,
            COVER_PALETTE_WARM_FG,
            COVER_PALETTE_WARM_ACCENT,
            COVER_PALETTE_WARM_SUB,
        ),
        CoverPalette::Paper => (
            COVER_PALETTE_PAPER_BG,
            COVER_PALETTE_PAPER_FG,
            COVER_PALETTE_PAPER_ACCENT,
            COVER_PALETTE_PAPER_SUB,
        ),
        CoverPalette::Celadon => (
            COVER_PALETTE_CELADON_BG,
            COVER_PALETTE_CELADON_FG,
            COVER_PALETTE_CELADON_ACCENT,
            COVER_PALETTE_CELADON_SUB,
        ),
        CoverPalette::Ink => (
            COVER_PALETTE_INK_BG,
            COVER_PALETTE_INK_FG,
            COVER_PALETTE_INK_ACCENT,
            COVER_PALETTE_INK_SUB,
        ),
    }
}

fn cover_preview(title: &str, author: &str, subtitle: &str, palette: CoverPalette) -> AnyElement {
    let (bg, fg, accent, sub) = palette_colors(palette);
    let title = title.trim();
    let title = if title.is_empty() { "未命名" } else { title };
    let title_size = if title.chars().count() > 16 {
        11.0
    } else if title.chars().count() > 9 {
        13.0
    } else {
        15.0
    };
    div()
        .w(px(118.0))
        .h(px(174.0))
        .flex_shrink_0()
        .rounded(px(4.0))
        .border_1()
        .border_color(LINE_STRONG)
        .bg(bg)
        .p(px(11.0))
        .flex()
        .flex_col()
        .justify_between()
        .overflow_hidden()
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(5.0))
                .child(
                    Label::new("UV READER")
                        .text_size(px(6.0))
                        .text_color(accent),
                )
                .child(div().flex_1().h(px(1.0)).bg(accent).opacity(0.55)),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(3.0))
                .child(
                    Label::new(title.to_string())
                        .text_size(px(title_size))
                        .line_height(px(title_size * 1.25))
                        .font_weight(FontWeight::BOLD)
                        .text_color(fg),
                )
                .when(!subtitle.trim().is_empty(), |this| {
                    this.child(
                        Label::new(subtitle.trim().to_string())
                            .text_size(px(8.0))
                            .line_height(px(11.0))
                            .text_color(sub),
                    )
                }),
        )
        .child(
            div()
                .flex()
                .items_end()
                .justify_between()
                .gap(px(4.0))
                .child(
                    Label::new(author.trim().to_string())
                        .text_size(px(7.5))
                        .text_color(sub),
                )
                .child(
                    div()
                        .w(px(18.0))
                        .h(px(18.0))
                        .rounded_full()
                        .border_1()
                        .border_color(accent)
                        .opacity(0.6)
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(Label::new("纽").text_size(px(7.5)).text_color(accent)),
                ),
        )
        .into_any_element()
}

impl Home {
    pub(crate) fn book_settings(&self, cx: &App) -> BookSettings {
        BookSettings {
            cover: CoverSettings {
                mode: self.book_cover_mode,
                palette: self.book_cover_palette,
                fit: self.book_cover_fit,
                image_path: self.book_cover_image_path.clone(),
                subtitle: self.book_subtitle_input.read(cx).value().to_string(),
            },
            styles: BookStyleSettings {
                indent: self.book_indent,
                spacing: self.book_spacing,
                heading_align: self.book_heading_align,
            },
            identifier: self.book_identifier_input.read(cx).value().to_string(),
            toc_title: self.book_toc_title_input.read(cx).value().to_string(),
            toc_depth: self.book_toc_depth,
            drop_printed_toc: self.book_drop_printed_toc,
        }
        .normalized()
    }

    pub(crate) fn load_book_to_form(
        &mut self,
        book: &BookSettings,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.book_cover_mode = book.cover.mode;
        self.book_cover_palette = book.cover.palette;
        self.book_cover_fit = book.cover.fit;
        self.book_cover_image_path = book.cover.image_path.clone();
        self.book_indent = book.styles.indent;
        self.book_spacing = book.styles.spacing;
        self.book_heading_align = book.styles.heading_align;
        self.book_toc_depth = book.toc_depth;
        self.book_drop_printed_toc = book.drop_printed_toc;
        self.book_subtitle_input.update(cx, |state, cx| {
            state.set_value(book.cover.subtitle.clone(), window, cx)
        });
        self.book_identifier_input.update(cx, |state, cx| {
            state.set_value(book.identifier.clone(), window, cx)
        });
        self.book_toc_title_input.update(cx, |state, cx| {
            state.set_value(book.toc_title.clone(), window, cx)
        });
    }

    pub(crate) fn save_book_settings(&mut self, cx: &mut Context<Self>) -> Result<(), String> {
        let Some(project_id) = self.draft.as_ref().map(|draft| draft.project_id.clone()) else {
            return Err("当前没有打开的项目草稿".to_string());
        };
        let store = self
            .store
            .clone()
            .ok_or_else(|| "工作区不可用".to_string())?;
        let settings = self.book_settings(cx);
        let mut project = store
            .load_project(&project_id)
            .map_err(|error| error.to_string())?;
        project
            .set_book_settings(settings)
            .map_err(|error| error.to_string())?;
        project.touch(now_millis());
        store
            .save_project(&project)
            .map_err(|error| error.to_string())?;
        if let Some(existing) = self
            .projects
            .iter_mut()
            .find(|project| project.id() == &project_id)
        {
            *existing = project;
        }
        self.notice = Some("书籍设置已保存，重新生成后生效".to_string());
        cx.notify();
        Ok(())
    }

    pub(crate) fn pick_cover_image(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("选择封面图片（PNG / JPG / WebP / GIF）".into()),
        });
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| match receiver.await {
            Ok(Ok(Some(paths))) => {
                if let Some(path) = paths.into_iter().next() {
                    let _ = this.update_in(cx, |this, _window, cx| {
                        let ext = path
                            .extension()
                            .and_then(|value| value.to_str())
                            .map(|value| value.to_ascii_lowercase())
                            .unwrap_or_default();
                        if !["png", "jpg", "jpeg", "webp", "gif"].contains(&ext.as_str()) {
                            this.notice = Some("封面图片只支持 PNG、JPG、WebP 或 GIF".to_string());
                            cx.notify();
                            return;
                        }
                        this.book_cover_image_path = path.to_string_lossy().into_owned();
                        this.book_cover_mode = CoverMode::Image;
                        cx.notify();
                    });
                }
            }
            Ok(Err(error)) => {
                let message = error.to_string();
                let _ = this.update_in(cx, |this, _window, cx| {
                    this.notice = Some(format!("无法打开图片选择器：{message}"));
                    cx.notify();
                });
            }
            _ => {}
        })
        .detach();
    }

    pub(crate) fn book_cover_controls(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut mode_row = div().flex().flex_wrap().items_center().gap(px(5.0));
        for mode in [
            CoverMode::None,
            CoverMode::Template,
            CoverMode::Auto,
            CoverMode::Image,
        ] {
            mode_row = mode_row.child(
                book_chip(
                    format!("book-cover-mode-{}", mode.label()),
                    mode.label(),
                    self.book_cover_mode == mode,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.book_cover_mode = mode;
                    cx.notify();
                })),
            );
        }

        let mut panel = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(book_row("封面", mode_row.into_any_element()));

        if matches!(self.book_cover_mode, CoverMode::Template | CoverMode::Auto) {
            let mut palette_row = div().flex().flex_wrap().items_center().gap(px(5.0));
            for palette in CoverPalette::ALL {
                palette_row = palette_row.child(
                    palette_chip(
                        format!("book-palette-{}", palette.label()),
                        palette,
                        self.book_cover_palette == palette,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.book_cover_palette = palette;
                        cx.notify();
                    })),
                );
            }
            panel = panel.child(book_row("模板配色", palette_row.into_any_element()));
        }

        if self.book_cover_mode != CoverMode::None {
            let mut fit_row = div().flex().flex_wrap().items_center().gap(px(5.0));
            for fit in [CoverFit::Contain, CoverFit::Cover] {
                fit_row = fit_row.child(
                    book_chip(
                        format!("book-cover-fit-{}", fit.label()),
                        fit.label(),
                        self.book_cover_fit == fit,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.book_cover_fit = fit;
                        cx.notify();
                    })),
                );
            }
            panel = panel.child(book_row("图片适配", fit_row.into_any_element()));
            panel = panel.child(book_row(
                "封面副标题",
                Input::new(&self.book_subtitle_input)
                    .w_full()
                    .into_any_element(),
            ));
        }

        if self.book_cover_mode == CoverMode::Image {
            let has_image = !self.book_cover_image_path.trim().is_empty();
            let displayed = if has_image {
                self.book_cover_image_path.clone()
            } else {
                "尚未选择图片".to_string()
            };
            let mut row = div()
                .flex()
                .items_center()
                .gap(px(6.0))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .truncate()
                        .text_size(px(10.5))
                        .text_color(if has_image { MUTED } else { FAINT })
                        .child(displayed),
                )
                .child(
                    Button::new("book-cover-pick")
                        .label("选择图片…")
                        .compact()
                        .ghost()
                        .on_click(
                            cx.listener(|this, _, window, cx| this.pick_cover_image(window, cx)),
                        ),
                );
            if has_image {
                row = row.child(
                    Button::new("book-cover-clear")
                        .label("清除")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.book_cover_image_path.clear();
                            cx.notify();
                        })),
                );
            }
            panel = panel.child(book_row("图片", row.into_any_element()));
        } else if self.book_cover_mode == CoverMode::Auto {
            panel = panel.child(
                Label::new("优先取书稿里的第一张本地图片，没有时使用模板封面。")
                    .text_size(px(10.5))
                    .line_height(px(16.0))
                    .text_color(FAINT),
            );
        }

        panel.into_any_element()
    }

    pub(crate) fn book_style_controls(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut indent_row = div().flex().flex_wrap().items_center().gap(px(5.0));
        for (value, label) in [
            (0.0f32, "无"),
            (1.0, "1 字"),
            (2.0, "2 字"),
            (3.0, "3 字"),
            (4.0, "4 字"),
        ] {
            let selected = (self.book_indent - value).abs() < 0.01;
            indent_row = indent_row.child(
                book_chip(format!("book-indent-{label}"), label, selected).on_click(cx.listener(
                    move |this, _, _, cx| {
                        this.book_indent = value;
                        cx.notify();
                    },
                )),
            );
        }

        let mut spacing_row = div().flex().flex_wrap().items_center().gap(px(5.0));
        for (value, label) in [
            (0.0f32, "无"),
            (0.5, "0.5 em"),
            (1.0, "1 em"),
            (2.0, "2 em"),
        ] {
            let selected = (self.book_spacing - value).abs() < 0.01;
            spacing_row = spacing_row.child(
                book_chip(format!("book-spacing-{label}"), label, selected).on_click(cx.listener(
                    move |this, _, _, cx| {
                        this.book_spacing = value;
                        cx.notify();
                    },
                )),
            );
        }

        let mut align_row = div().flex().flex_wrap().items_center().gap(px(5.0));
        for align in [HeadingAlign::Left, HeadingAlign::Center] {
            align_row = align_row.child(
                book_chip(
                    format!("book-heading-align-{}", align.label()),
                    align.label(),
                    self.book_heading_align == align,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.book_heading_align = align;
                    cx.notify();
                })),
            );
        }

        div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(book_row("首行缩进", indent_row.into_any_element()))
            .child(book_row("段间距", spacing_row.into_any_element()))
            .child(book_row("标题对齐", align_row.into_any_element()))
            .into_any_element()
    }

    pub(crate) fn book_toc_controls(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut depth_row = div().flex().flex_wrap().items_center().gap(px(5.0));
        for depth in [1u8, 2, 3] {
            depth_row = depth_row.child(
                book_chip(
                    format!("book-toc-depth-{depth}"),
                    format!("{depth} 级"),
                    self.book_toc_depth == depth,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.book_toc_depth = depth;
                    cx.notify();
                })),
            );
        }
        let drop_on = self.book_drop_printed_toc;
        div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(book_row(
                "目录标题",
                Input::new(&self.book_toc_title_input)
                    .w_full()
                    .into_any_element(),
            ))
            .child(book_row("目录层级", depth_row.into_any_element()))
            .child(book_row(
                "书内目录",
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        toggle_pill("book-drop-printed-toc", "去除书内印刷目录", drop_on).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.book_drop_printed_toc = !this.book_drop_printed_toc;
                                cx.notify();
                            }),
                        ),
                    )
                    .child(
                        Label::new("关闭后保留书首的印刷目录页")
                            .text_size(px(10.5))
                            .text_color(FAINT),
                    )
                    .into_any_element(),
            ))
            .into_any_element()
    }

    pub(crate) fn book_identifier_control(&self, cx: &mut Context<Self>) -> AnyElement {
        let _ = cx;
        book_row(
            "书籍标识",
            Input::new(&self.book_identifier_input)
                .w_full()
                .into_any_element(),
        )
    }

    pub(crate) fn book_cover_style_controls(&self, cx: &mut Context<Self>) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(self.book_cover_controls(cx))
            .child(div().h(px(1.0)).bg(LINE))
            .child(self.book_style_controls(cx))
            .into_any_element()
    }

    pub(crate) fn draft_book_tab(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let project = self
            .projects
            .iter()
            .find(|project| project.id() == &draft.project_id);
        let title = project
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "未命名".to_string());
        let author = project
            .map(|project| project.author.clone())
            .unwrap_or_default();
        let subtitle = self.book_subtitle_input.read(cx).value().to_string();
        div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new("书籍与排版")
                    .text_size(px(13.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(INK),
            )
            .child(
                Label::new(
                    "设置这本书的封面、正文排版和目录；保存后点击顶部「重新生成」应用到 EPUB。",
                )
                .text_size(px(11.0))
                .line_height(px(18.0))
                .text_color(MUTED),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(14.0))
                    .child(cover_preview(
                        &title,
                        &author,
                        &subtitle,
                        self.book_cover_palette,
                    ))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(5.0))
                            .child(
                                Label::new("封面预览")
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(
                                Label::new("模板封面会在生成时输出为 SVG 并嵌入 EPUB。")
                                    .text_size(px(10.5))
                                    .line_height(px(16.0))
                                    .text_color(FAINT),
                            )
                            .child(
                                Label::new(format!("书名：{title}"))
                                    .text_size(px(10.5))
                                    .text_color(MUTED),
                            )
                            .child(
                                Label::new(if author.trim().is_empty() {
                                    "作者：未填写".to_string()
                                } else {
                                    format!("作者：{author}")
                                })
                                .text_size(px(10.5))
                                .text_color(MUTED),
                            ),
                    ),
            )
            .child(
                div()
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("封面")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(self.book_cover_controls(cx)),
            )
            .child(
                div()
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("正文排版")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(self.book_style_controls(cx)),
            )
            .child(
                div()
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("目录")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(self.book_toc_controls(cx)),
            )
            .child(
                div()
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("出版标识")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(self.book_identifier_control(cx)),
            )
            .child(
                Button::new("book-settings-save")
                    .label("保存书籍设置")
                    .compact()
                    .primary()
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Err(error) = this.save_book_settings(cx) {
                            this.notice = Some(format!("保存书籍设置失败：{error}"));
                            cx.notify();
                        }
                    })),
            )
            .into_any_element()
    }
}
