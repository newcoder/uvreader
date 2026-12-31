//! New-project form screen.

use super::super::*;
use crate::ui::components::toggle_pill;

fn field_row(label: &'static str, control: AnyElement) -> AnyElement {
    div()
        .flex()
        .items_start()
        .gap(px(12.0))
        .child(
            div()
                .w(px(90.0))
                .flex_shrink_0()
                .pt(px(7.0))
                .child(Label::new(label).text_size(px(12.0)).text_color(MUTED)),
        )
        .child(div().flex_1().min_w(px(0.0)).child(control))
        .into_any_element()
}

pub(super) fn option_chip(
    id: impl Into<String>,
    label: impl Into<String>,
    selected: bool,
    enabled: bool,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let id: String = id.into();
    let mut chip = div()
        .id(id)
        .px(px(12.0))
        .py(px(4.0))
        .rounded(px(6.0))
        .bg(if selected { CARD_BG } else { PANEL_BG })
        .border_1()
        .border_color(if selected { LINE_STRONG } else { PANEL_BG })
        .child(
            Label::new(label.into())
                .text_size(px(12.0))
                .text_color(if !enabled {
                    FAINT
                } else if selected {
                    INK
                } else {
                    MUTED
                }),
        );
    if !enabled {
        chip = chip.opacity(0.65);
    }
    chip
}

impl Home {
    pub(crate) fn new_project_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let error = self.form_error.clone();
        let busy = self.starting_extract
            || self
                .produce
                .as_ref()
                .is_some_and(|produce| produce.task.status.is_active())
            || self
                .build
                .as_ref()
                .is_some_and(|build| build.task.status.is_active());
        let path_text = self.path_input.read(cx).value().to_string();
        let path_text = path_text.trim().trim_matches('"').trim().to_string();
        let path = PathBuf::from(&path_text);
        let kind = SourceKind::from_path(&path);
        let has_source = !path_text.is_empty();
        let file_name = if has_source {
            path.file_name()
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or_else(|| path_text.clone())
        } else {
            "尚未选择文件".to_string()
        };
        let file_size = fs::metadata(&path)
            .ok()
            .map(|meta| {
                let bytes = meta.len();
                if bytes >= 1024 * 1024 {
                    format!("{:.1} MB", bytes as f64 / 1024.0 / 1024.0)
                } else {
                    format!("{} KB", (bytes / 1024).max(1))
                }
            })
            .unwrap_or_default();
        let file_meta = match kind {
            Some(SourceKind::Pdf) => {
                let mut parts = Vec::new();
                if let Some(pages) = self.source_page_count {
                    parts.push(format!("共 {pages} 页"));
                }
                if !file_size.is_empty() {
                    parts.push(file_size.clone());
                }
                parts.push("开始制作后自动识别文字与章节".to_string());
                parts.join(" · ")
            }
            Some(SourceKind::Markdown) => format!("{file_size} · Markdown 文档"),
            Some(SourceKind::Text) => format!("{file_size} · 纯文本 · 导入为可编辑草稿"),
            Some(SourceKind::Epub) => format!("{file_size} · EPUB 电子书 · 提取为可编辑草稿"),
            Some(SourceKind::Docx) => format!("{file_size} · Word 文档 · 提取为可编辑草稿"),
            Some(SourceKind::Office) => {
                format!("{file_size} · Office / 文档 · 提取为可编辑草稿")
            }
            Some(SourceKind::Image) => format!("{file_size} · 图片 · 导入为图片书稿"),
            None => "支持 PDF、EPUB、DOCX、Office、图片、.md / .markdown、.txt".to_string(),
        };
        let badge = match kind {
            Some(SourceKind::Pdf) => ("PDF", RED, RED_SOFT),
            Some(SourceKind::Markdown) => ("MD", GREEN, GREEN_SOFT),
            Some(SourceKind::Text) => ("TXT", BLUE, BLUE_SOFT),
            Some(SourceKind::Epub) => ("EPUB", GREEN, GREEN_SOFT),
            Some(SourceKind::Docx) => ("DOCX", BLUE, BLUE_SOFT),
            Some(SourceKind::Office) => ("DOC", AMBER, AMBER_SOFT),
            Some(SourceKind::Image) => ("IMG", GREEN, GREEN_SOFT),
            None => ("?", FAINT, ACTIVE_BG),
        };
        let extract_hint = match kind {
            Some(SourceKind::Epub) => Some("EPUB 会按书脊顺序提取章节、正文与图片为可编辑草稿。"),
            Some(SourceKind::Docx) => {
                Some("Word 文档会提取标题、段落、列表、表格与内嵌图片为可编辑草稿。")
            }
            Some(SourceKind::Office) => Some(
                "Office / HTML / OFD 文档通过书坊 DocVortex 提取为可编辑草稿；需要本机 DocVortex 或已配置书坊引擎。",
            ),
            Some(SourceKind::Image) => {
                Some("图片会作为整页插图导入为图片书稿（PNG / JPG / GIF / WebP / SVG）。")
            }
            _ => None,
        };
        let is_pdf = matches!(kind, None | Some(SourceKind::Pdf));

        let source_row = if has_source {
            div()
                .p(px(10.0))
                .rounded(px(10.0))
                .bg(PANEL_BG)
                .border_1()
                .border_color(LINE)
                .flex()
                .items_center()
                .gap(px(12.0))
                .child(
                    div()
                        .w(px(42.0))
                        .h(px(42.0))
                        .flex_shrink_0()
                        .rounded(px(7.0))
                        .bg(badge.2)
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(
                            Label::new(badge.0)
                                .text_size(px(11.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(badge.1),
                        ),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .flex()
                        .flex_col()
                        .gap(px(3.0))
                        .child(
                            div()
                                .truncate()
                                .text_size(px(13.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(INK)
                                .child(file_name),
                        )
                        .child(Label::new(file_meta).text_size(px(11.0)).text_color(MUTED)),
                )
                .child(
                    Button::new("replace-source")
                        .label("更换")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(|this, _, window, cx| this.pick_source(window, cx))),
                )
                .into_any_element()
        } else {
            div()
                .p(px(12.0))
                .rounded(px(10.0))
                .border_1()
                .border_dashed()
                .border_color(DASH_LINE)
                .bg(PANEL_BG)
                .flex()
                .items_center()
                .justify_between()
                .gap(px(12.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(Label::new(file_name).text_size(px(13.0)).text_color(INK))
                        .child(Label::new(file_meta).text_size(px(11.0)).text_color(MUTED)),
                )
                .child(
                    Button::new("choose-source")
                        .label("选择文件")
                        .compact()
                        .secondary()
                        .bg(CARD_BG)
                        .border_1()
                        .border_color(LINE_STRONG)
                        .text_color(INK)
                        .on_click(cx.listener(|this, _, window, cx| this.pick_source(window, cx))),
                )
                .into_any_element()
        };

        let mut language_row = div()
            .flex()
            .items_center()
            .gap(px(3.0))
            .p(px(3.0))
            .rounded(px(8.0))
            .bg(PANEL_BG)
            .border_1()
            .border_color(LINE);
        for language in [
            BookLanguage::Simplified,
            BookLanguage::Traditional,
            BookLanguage::English,
        ] {
            language_row = language_row.child(
                option_chip(
                    format!("language-{}", language.code()),
                    language.label(),
                    self.language == language,
                    true,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.language = language;
                    cx.notify();
                })),
            );
        }

        let mut range_row = div()
            .flex()
            .items_center()
            .gap(px(3.0))
            .p(px(3.0))
            .rounded(px(8.0))
            .bg(PANEL_BG)
            .border_1()
            .border_color(LINE);
        for mode in [RangeMode::All, RangeMode::Pages] {
            range_row = range_row.child(
                option_chip(
                    format!(
                        "range-{}",
                        match mode {
                            RangeMode::All => "all",
                            RangeMode::Pages => "pages",
                        }
                    ),
                    match mode {
                        RangeMode::All => "全部页面",
                        RangeMode::Pages => "指定页码",
                    },
                    self.range_mode == mode,
                    true,
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.range_mode = mode;
                    if mode == RangeMode::Pages {
                        this.pages_input
                            .update(cx, |state, cx| state.focus(window, cx));
                    }
                    cx.notify();
                })),
            );
        }

        let mut ocr_tier_row = div()
            .flex()
            .items_center()
            .gap(px(3.0))
            .p(px(3.0))
            .rounded(px(8.0))
            .bg(PANEL_BG)
            .border_1()
            .border_color(LINE);
        for tier in OcrTier::ALL {
            ocr_tier_row = ocr_tier_row.child(
                option_chip(
                    format!("ocr-tier-{}", tier.value()),
                    tier.label(),
                    self.ocr_tier == tier,
                    true,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.ocr_tier = tier;
                    cx.notify();
                })),
            );
        }

        let advanced_summary = match (self.show_advanced, is_pdf) {
            (true, true) => "PDF 密码 / 书籍标识 · 收起",
            (false, true) => "PDF 密码 / 书籍标识",
            (true, false) => "书籍标识 · 收起",
            (false, false) => "书籍标识",
        };

        div()
            .w(px(620.0))
            .px(px(30.0))
            .py(px(26.0))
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
                    .gap(px(5.0))
                    .mb(px(4.0))
                    .child(
                        Label::new("新建电子书")
                            .text_size(px(22.0))
                            .line_height(px(30.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new("先确认一下文件信息，剩下的交给 EbookCraft。")
                            .text_size(px(12.5))
                            .text_color(MUTED),
                    ),
            )
            .child(source_row)
            .when_some(extract_hint, |this, hint| {
                this.child(
                    Label::new(hint)
                        .text_size(px(11.5))
                        .line_height(px(18.0))
                        .text_color(MUTED),
                )
            })
            .child(field_row(
                "书名",
                Input::new(&self.name_input).w_full().into_any_element(),
            ))
            .child(field_row(
                "作者",
                Input::new(&self.author_input).w_full().into_any_element(),
            ))
            .child(field_row("语言", language_row.into_any_element()))
            .when(is_pdf, |this| {
                this.child(field_row(
                    "制作范围",
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(range_row)
                        .when(self.range_mode == RangeMode::Pages, |this| {
                            this.child(Input::new(&self.pages_input).w_full())
                        })
                        .into_any_element(),
                ))
                .child(field_row(
                    "OCR 档位",
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(ocr_tier_row)
                        .child(
                            Label::new(self.ocr_tier.hint())
                                .text_size(px(11.0))
                                .text_color(MUTED),
                        )
                        .into_any_element(),
                ))
                .child(field_row(
                    "OCR 缓存",
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .child(
                                    toggle_pill(
                                        "new-use-ocr-cache",
                                        "使用 OCR 缓存",
                                        self.use_ocr_cache,
                                    )
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.use_ocr_cache = !this.use_ocr_cache;
                                        cx.notify();
                                    })),
                                )
                                .child(
                                    Label::new(if self.use_ocr_cache {
                                        "中断或失败后重试会从已完成页继续；不同 OCR 档位分开缓存。"
                                    } else {
                                        "本次忽略已有缓存，重新识别 OCR（较慢）。"
                                    })
                                    .text_size(px(11.0))
                                    .text_color(MUTED),
                                ),
                        )
                        .into_any_element(),
                ))
            })
            .child(field_row(
                "翻译与对照",
                self.translation_controls(cx),
            ))
            .child(field_row(
                "封面与排版",
                self.book_cover_style_controls(cx),
            ))
            .child(field_row("目录", self.book_toc_controls(cx)))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .id("advanced-toggle")
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .pt(px(2.0))
                            .border_t_1()
                            .border_color(LINE)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.show_advanced = !this.show_advanced;
                                cx.notify();
                            }))
                            .child(
                                Label::new("高级设置")
                                    .text_size(px(12.0))
                                    .text_color(MUTED),
                            )
                            .child(
                                Label::new(if self.show_advanced { "⌄" } else { "›" })
                                    .text_size(px(12.0))
                                    .text_color(FAINT),
                            )
                            .child(
                                Label::new(advanced_summary)
                                    .text_size(px(11.0))
                                    .text_color(FAINT),
                            ),
                    )
                    .when(self.show_advanced, |this| {
                        this.when(is_pdf, |this| {
                            this.child(field_row(
                                "PDF 密码",
                                Input::new(&self.password_input)
                                    .w_full()
                                    .into_any_element(),
                            ))
                        })
                        .child(field_row("书籍标识", self.book_identifier_control(cx)))
                    }),
            )
            .child(
                Label::new(
                    "可复制文字的 PDF 会优先用本机文本层解析，不依赖 Python；扫描件或不含文本层的 PDF 会自动回退到 UV Reader 引擎识别。EPUB 与 DOCX 由内置提取器离线转换为可编辑草稿（DOCX 保留标题、列表、表格与图片）；Office / HTML / OFD 需要本机 DocVortex 或已配置书坊引擎。图片作为整页插图导入。Markdown 与 TXT 会直接导入为可编辑草稿，TXT 支持 UTF-8 / UTF-16 / GB18030。翻译/对照与简繁转换复用书坊能力；AI 翻译需先在「设置 → AI 出版检查与翻译」配置模型。封面、排版与目录设置保存在项目中，可稍后在精修的「书籍」页调整。",
                )
                .text_size(px(10.5))
                .line_height(px(17.0))
                .text_color(FAINT),
            )
            .when_some(error, |this, error| {
                this.child(
                    div()
                        .p(px(10.0))
                        .rounded(px(8.0))
                        .bg(RED_SOFT)
                        .border_1()
                        .border_color(RED_LINE)
                        .child(Label::new(error).text_size(px(12.0)).text_color(RED)),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        Button::new("cancel-new-project")
                            .label("取消")
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.close_new_project(cx))),
                    )
                    .child(
                        Button::new("import-source")
                            .label(if self.starting_extract {
                                "正在开始…"
                            } else if busy {
                                "任务进行中…"
                            } else {
                                "开始制作"
                            })
                            .primary()
                            .loading(busy)
                            .on_click(
                                cx.listener(|this, _, window, cx| this.import_source(window, cx)),
                            ),
                    ),
            )
            .into_any_element()
    }
}
