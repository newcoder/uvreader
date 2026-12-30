//! Translation and bilingual comparison controls shared by the new-project form
//! and the editor's translation tab.

use super::super::*;

fn translation_chip(
    id: impl Into<String>,
    label: impl Into<String>,
    selected: bool,
    enabled: bool,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let id: String = id.into();
    let mut chip = div()
        .id(id)
        .px(px(10.0))
        .py(px(4.0))
        .rounded(px(6.0))
        .bg(if selected { CARD_BG } else { PANEL_BG })
        .border_1()
        .border_color(if selected { LINE_STRONG } else { PANEL_BG })
        .child(
            Label::new(label.into())
                .text_size(px(11.5))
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

fn translation_row(label: &'static str, control: AnyElement) -> AnyElement {
    div()
        .flex()
        .items_start()
        .gap(px(8.0))
        .child(
            div()
                .w(px(72.0))
                .flex_shrink_0()
                .pt(px(5.0))
                .child(Label::new(label).text_size(px(11.5)).text_color(MUTED)),
        )
        .child(div().flex_1().min_w(px(0.0)).child(control))
        .into_any_element()
}

impl Home {
    pub(crate) fn translation_controls(&self, cx: &mut Context<Self>) -> AnyElement {
        let mode = self.translation_mode;
        let mut mode_row = div().flex().flex_wrap().items_center().gap(px(5.0));
        for option in [
            TranslationMode::None,
            TranslationMode::Translated,
            TranslationMode::Stacked,
            TranslationMode::Side,
            TranslationMode::Script,
        ] {
            mode_row = mode_row.child(
                translation_chip(
                    format!("translation-mode-{}", option.label()),
                    option.label(),
                    mode == option,
                    true,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.translation_mode = option;
                    if option == TranslationMode::Script {
                        // Script conversion and AI translation are independent.
                        this.translation_classical = false;
                    }
                    cx.notify();
                })),
            );
        }

        let mut panel = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(translation_row("处理方式", mode_row.into_any_element()));

        if matches!(
            mode,
            TranslationMode::Translated | TranslationMode::Stacked | TranslationMode::Side
        ) {
            let target_control = if self.translation_classical {
                Label::new("文白对照：目标固定为现代中文")
                    .text_size(px(11.5))
                    .text_color(MUTED)
                    .into_any_element()
            } else {
                let mut target_row = div().flex().flex_wrap().items_center().gap(px(5.0));
                for target in [
                    TranslationTarget::Auto,
                    TranslationTarget::English,
                    TranslationTarget::Chinese,
                    TranslationTarget::German,
                ] {
                    let selected = self.translation_target == target;
                    target_row = target_row.child(
                        translation_chip(
                            format!("translation-target-{}", target.code()),
                            target.label(),
                            selected,
                            true,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.translation_target = target;
                            cx.notify();
                        })),
                    );
                }
                target_row.into_any_element()
            };
            panel = panel.child(translation_row("翻译目标", target_control));

            let classical = self.translation_classical;
            let line_align = self.translation_line_align;
            let toggles = div()
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(5.0))
                .child(
                    translation_chip(
                        "translation-classical",
                        "原文为文言文（文白对照）",
                        classical,
                        true,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.translation_classical = !this.translation_classical;
                        if this.translation_classical {
                            this.translation_target = TranslationTarget::Chinese;
                        }
                        cx.notify();
                    })),
                )
                .child(
                    translation_chip(
                        "translation-line-align",
                        "逐行对齐（诗歌 / 短句）",
                        line_align,
                        true,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.translation_line_align = !this.translation_line_align;
                        cx.notify();
                    })),
                );
            panel = panel.child(translation_row("选项", toggles.into_any_element()));
            panel = panel.child(translation_row(
                "术语表",
                div()
                    .flex()
                    .flex_col()
                    .gap(px(3.0))
                    .child(Input::new(&self.translation_glossary_input).w_full())
                    .child(
                        Label::new(
                            "可选；多条用分号分隔，统一人名、地名等译名，例如：道=Dao；德=Virtue",
                        )
                        .text_size(px(10.5))
                        .line_height(px(16.0))
                        .text_color(FAINT),
                    )
                    .into_any_element(),
            ));
        }

        if mode == TranslationMode::Script {
            let mut script_row = div().flex().items_center().gap(px(5.0));
            for target in [ScriptTarget::Traditional, ScriptTarget::Simplified] {
                let selected = self.translation_script == target;
                script_row = script_row.child(
                    translation_chip(
                        format!("translation-script-{}", target.code()),
                        target.label(),
                        selected,
                        true,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.translation_script = target;
                        cx.notify();
                    })),
                );
            }
            panel = panel.child(translation_row("转换为", script_row.into_any_element()));
        }

        let hint = match mode {
            TranslationMode::None => "不翻译：保持原文成书。",
            TranslationMode::Script => "简繁转换在本机直接替换，不需要 AI；EPUB 保留原排版和目录。",
            TranslationMode::Translated => {
                "仅译文：只输出译文（需要先在「设置 → AI 出版检查与翻译」配置 AI；长书自动分块并缓存进度，耗时较长，可取消）。"
            }
            TranslationMode::Stacked => {
                "上下对照：原文与译文逐段上下排列（需要先在「设置 → AI 出版检查与翻译」配置 AI；长书自动分块并缓存进度，耗时较长，可取消）。"
            }
            TranslationMode::Side => {
                "左右对照：原文与译文左右并排，窄屏阅读器会自动回退为上下（需要先在「设置 → AI 出版检查与翻译」配置 AI；长书自动分块并缓存进度，耗时较长，可取消）。"
            }
        };
        panel
            .child(
                Label::new(hint)
                    .text_size(px(10.5))
                    .line_height(px(16.5))
                    .text_color(FAINT),
            )
            .into_any_element()
    }

    pub(crate) fn draft_translation_tab(
        &self,
        _draft: &DraftState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new("翻译与对照")
                    .text_size(px(13.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(INK),
            )
            .child(
                Label::new("设置当前书稿的翻译或简繁转换方式；保存后点击顶部「重新生成」生成对应版本的 EPUB。")
                    .text_size(px(11.0))
                    .line_height(px(18.0))
                    .text_color(MUTED),
            )
            .child(self.translation_controls(cx))
            .child(
                Button::new("translation-save")
                    .label("保存翻译设置")
                    .compact()
                    .primary()
                    .on_click(cx.listener(|this, _, _, cx| {
                        if let Err(error) = this.save_translation_settings(cx) {
                            this.notice = Some(format!("保存翻译设置失败：{error}"));
                            cx.notify();
                        }
                    })),
            )
            .into_any_element()
    }
}
