//! Settings screen: workspace, local service and maintenance details.

use super::super::*;
use crate::ai_providers::{AI_PROVIDER_CATEGORIES, ai_provider, providers_in_category};
use crate::ui::components::toggle_pill;
use crate::ui::util::{open_path, relative_time};

fn ai_chip(
    id: impl Into<String>,
    label: impl Into<String>,
    selected: bool,
) -> gpui_kit::Stateful<gpui_kit::Div> {
    let id: String = id.into();
    div()
        .id(id)
        .px(px(10.0))
        .py(px(4.0))
        .rounded(px(7.0))
        .bg(if selected { GREEN_SOFT } else { PANEL_BG })
        .border_1()
        .border_color(if selected { GREEN_LINE } else { LINE })
        .child(
            Label::new(label.into())
                .text_size(px(11.0))
                .font_weight(if selected {
                    FontWeight::SEMIBOLD
                } else {
                    FontWeight::NORMAL
                })
                .text_color(if selected { GREEN } else { MUTED }),
        )
}

fn settings_row(title: &'static str, detail: String, actions: Vec<AnyElement>) -> AnyElement {
    div()
        .p(px(15.0))
        .px(px(16.0))
        .rounded(px(14.0))
        .bg(PANEL_BG)
        .border_1()
        .border_color(LINE)
        .flex()
        .items_center()
        .gap(px(14.0))
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(
                    Label::new(title)
                        .text_size(px(13.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(INK),
                )
                .child(
                    Label::new(detail)
                        .text_size(px(11.5))
                        .line_height(px(18.0))
                        .text_color(MUTED),
                ),
        )
        .when(!actions.is_empty(), |this| {
            this.child(div().flex().items_center().gap(px(7.0)).children(actions))
        })
        .into_any_element()
}

impl Home {
    pub(crate) fn settings_screen(&self, cx: &mut Context<Self>) -> AnyElement {
        let (sidecar_ok, sidecar_text) = if let Some(check) = &self.service_check {
            (check.ok, check.message.clone())
        } else {
            (
                self.sidecar.error().is_none(),
                self.sidecar
                    .error()
                    .map(str::to_string)
                    .unwrap_or_else(|| "本机识别服务已就绪".to_string()),
            )
        };
        let check_suffix = self
            .service_check
            .as_ref()
            .map(|check| format!(" · 检查于 {}", relative_time(check.at)))
            .unwrap_or_default();
        let engine_url = std::env::var("QBR_ENGINE_URL")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "未设置（使用 sidecar 默认配置）".to_string());
        let engine_configured = std::env::var("QBR_ENGINE_URL")
            .ok()
            .is_some_and(|value| !value.trim().is_empty());
        let engine_token = if std::env::var("QBR_ENGINE_TOKEN")
            .ok()
            .is_some_and(|value| !value.trim().is_empty())
        {
            "已配置"
        } else {
            "未配置"
        };
        let saved_export_dir = self.export_dir_input.read(cx).value().to_string();
        let export_dir = if saved_export_dir.trim().is_empty() {
            self.workspace.join("exports")
        } else {
            PathBuf::from(saved_export_dir.trim().trim_matches('"'))
        };

        let workspace_row = settings_row(
            "工作区",
            self.workspace.display().to_string(),
            vec![
                Button::new("settings-refresh")
                    .label("刷新")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, _, cx| this.reload(cx)))
                    .into_any_element(),
                Button::new("settings-open-workspace")
                    .label("打开")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, _, _| {
                        open_path(&this.workspace);
                    }))
                    .into_any_element(),
            ],
        );

        let export_folder = export_dir.clone();
        let export_row = settings_row(
            "默认输出目录",
            format!("{} · 导出时仍可临时更改保存位置", export_dir.display()),
            vec![
                Button::new("settings-open-exports")
                    .label("打开")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(move |_this, _, _, _| {
                        if export_folder.is_absolute() {
                            let _ = fs::create_dir_all(&export_folder);
                            open_path(&export_folder);
                        }
                    }))
                    .into_any_element(),
            ],
        );

        let service_row = settings_row(
            "识别服务",
            format!("{sidecar_text}{check_suffix} · 扫描件识别引擎：{engine_url}"),
            vec![
                Button::new("settings-check-service")
                    .label(if self.sidecar_check_running {
                        "检查中…"
                    } else {
                        "检查"
                    })
                    .compact()
                    .ghost()
                    .loading(self.sidecar_check_running)
                    .on_click(cx.listener(|this, _, window, cx| this.check_sidecar(window, cx)))
                    .into_any_element(),
                Button::new("settings-maintenance")
                    .label(if self.show_maintenance {
                        "收起维护"
                    } else {
                        "维护"
                    })
                    .compact()
                    .secondary()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.show_maintenance = !this.show_maintenance;
                        cx.notify();
                    }))
                    .into_any_element(),
            ],
        );

        let toolchain = self.toolchain_settings(cx);
        let configured_tools = [
            &toolchain.calibre_path,
            &toolchain.docvortex_path,
            &toolchain.python_path,
            &toolchain.ocr_sidecar_exe,
            &toolchain.ocr_sidecar_dir,
        ]
        .iter()
        .filter(|value| !value.is_empty())
        .count();
        let toolchain_detail = if configured_tools == 0 {
            "Calibre / DocVortex / Python / OCR / pdf_tool 路径自动探测；在「工具 → 工具链」检测与维护书坊引擎"
                .to_string()
        } else {
            format!(
                "已配置 {configured_tools} 个外部工具路径；在「工具 → 工具链」检测与维护书坊引擎"
            )
        };
        let toolchain_row = settings_row(
            "书坊工具链",
            toolchain_detail,
            vec![
                Button::new("settings-open-toolchain")
                    .label("打开工具链")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.show_settings = false;
                        this.show_tools = true;
                        this.tool_panel = ToolPanel::Chain;
                        cx.notify();
                    }))
                    .into_any_element(),
            ],
        );

        let ai_config = self.ai_config_json(cx);
        let ai_provider_name = self.ai_provider_label();
        let ai_detail = if let Some(config) = &ai_config {
            format!(
                "已配置：{} · {}{} · {}（密钥仅保存在本次运行内存）",
                ai_provider_name,
                config["model"].as_str().unwrap_or(""),
                if config["thinking"].as_bool() == Some(true) {
                    " · 思考模式"
                } else {
                    ""
                },
                config["base"].as_str().unwrap_or("")
            )
        } else if !self.ai_provider.is_empty() {
            format!("{ai_provider_name} · 配置未完整（请检查模型、接口地址或 API 密钥）")
        } else {
            "未配置 · 当前仅运行规则检查与简繁转换；配置后可用于出版检查、引用识别、翻译与对照"
                .to_string()
        };
        let ai_row = settings_row(
            "AI 出版检查与翻译",
            ai_detail,
            vec![
                Button::new("settings-ai-test")
                    .label(if self.ai_test_running {
                        "测试中…"
                    } else {
                        "测试连接"
                    })
                    .compact()
                    .ghost()
                    .loading(self.ai_test_running)
                    .on_click(
                        cx.listener(|this, _, window, cx| this.test_ai_connection(window, cx)),
                    )
                    .into_any_element(),
                Button::new("settings-ai-toggle")
                    .label(if self.show_ai_settings {
                        "收起"
                    } else {
                        "配置"
                    })
                    .compact()
                    .secondary()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.show_ai_settings = !this.show_ai_settings;
                        cx.notify();
                    }))
                    .into_any_element(),
            ],
        );

        let ai_panel = if self.show_ai_settings {
            let field_row = |label: &'static str, control: AnyElement| -> AnyElement {
                div()
                    .flex()
                    .items_start()
                    .gap(px(12.0))
                    .child(
                        div()
                            .w(px(78.0))
                            .flex_shrink_0()
                            .pt(px(4.0))
                            .child(Label::new(label).text_size(px(11.5)).text_color(MUTED)),
                    )
                    .child(div().flex_1().min_w(px(0.0)).child(control))
                    .into_any_element()
            };
            let test_message = self.ai_test_message.clone();
            let test_failed = test_message
                .as_deref()
                .is_some_and(|message| message.contains("失败") || message.starts_with("请先"));
            let test_pending = test_message
                .as_deref()
                .is_some_and(|message| message.starts_with("正在"));

            let mut provider_groups = div().flex().flex_col().gap(px(6.0)).child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .w(px(72.0))
                            .flex_shrink_0()
                            .child(Label::new("未选择").text_size(px(11.0)).text_color(MUTED)),
                    )
                    .child(
                        ai_chip("ai-provider-none", "不使用 AI", self.ai_provider.is_empty())
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.select_ai_provider("", window, cx)
                            })),
                    ),
            );
            for category in AI_PROVIDER_CATEGORIES {
                let mut chips = div().flex().flex_wrap().items_center().gap(px(5.0));
                for preset in providers_in_category(category.id) {
                    let id = preset.id.to_string();
                    let label = if preset.recommended {
                        format!("{} · 推荐", preset.label)
                    } else {
                        preset.label.to_string()
                    };
                    chips = chips.child(
                        ai_chip(
                            format!("ai-provider-{}", preset.id),
                            label,
                            self.ai_provider == preset.id,
                        )
                        .on_click(cx.listener(
                            move |this, _, window, cx| this.select_ai_provider(&id, window, cx),
                        )),
                    );
                }
                provider_groups = provider_groups.child(
                    div()
                        .flex()
                        .items_start()
                        .gap(px(8.0))
                        .child(
                            div().w(px(72.0)).flex_shrink_0().pt(px(4.0)).child(
                                Label::new(category.label)
                                    .text_size(px(11.0))
                                    .text_color(MUTED),
                            ),
                        )
                        .child(div().flex_1().min_w(px(0.0)).child(chips)),
                );
            }

            let source_note = self.ai_uvreader_note.clone().unwrap_or_default();
            let provider_section: AnyElement = match ai_provider(&self.ai_provider) {
                Some(preset) => {
                    let description = format!("{}：{}", preset.label, preset.description);
                    let key_required = preset.needs_key;
                    let key_empty = self.ai_key_input.read(cx).value().trim().is_empty();
                    let key_label: &'static str = if key_required {
                        "API 密钥"
                    } else {
                        "API 密钥（可选）"
                    };
                    let api_key_url = preset.api_key_url.to_string();
                    let base_hint = if preset.base.is_empty() {
                        "自定义接口需要填写 Base URL".to_string()
                    } else {
                        format!("默认地址：{}（留空则使用默认）", preset.base)
                    };
                    let default_model_hint = if preset.model.is_empty() {
                        "填写模型 ID".to_string()
                    } else {
                        format!("默认模型：{}", preset.model)
                    };
                    let current_model = self.ai_model_input.read(cx).value().trim().to_string();

                    let mut model_control = div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(Input::new(&self.ai_model_input).w_full());
                    if !preset.models.is_empty() {
                        let mut model_chips = div().flex().flex_wrap().items_center().gap(px(5.0));
                        for model in preset.models {
                            let model_id = model.to_string();
                            model_chips = model_chips.child(
                                ai_chip(
                                    format!("ai-model-{model}"),
                                    *model,
                                    current_model == *model,
                                )
                                .on_click(cx.listener(
                                    move |this, _, window, cx| {
                                        this.set_ai_model(&model_id, window, cx)
                                    },
                                )),
                            );
                        }
                        model_control = model_control.child(model_chips);
                    }
                    model_control = model_control.child(
                        Label::new(default_model_hint)
                            .text_size(px(10.5))
                            .text_color(FAINT),
                    );

                    let mut key_input_row = div().flex().items_center().gap(px(6.0)).child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .child(Input::new(&self.ai_key_input).w_full()),
                    );
                    if !api_key_url.is_empty() {
                        let url = api_key_url.clone();
                        key_input_row = key_input_row.child(
                            Button::new("settings-ai-get-key")
                                .label("获取密钥")
                                .compact()
                                .ghost()
                                .on_click(cx.listener(move |_this, _, _, _| {
                                    open_path(std::path::Path::new(&url));
                                })),
                        );
                    }
                    let mut key_control = div().flex().flex_col().gap(px(4.0)).child(key_input_row);
                    if key_required && key_empty {
                        key_control = key_control.child(
                            Label::new("当前服务需要 API 密钥")
                                .text_size(px(10.5))
                                .text_color(AMBER),
                        );
                    }
                    key_control = key_control.child(
                        Label::new(
                            "密钥只保存在本次运行内存，不写入项目、任务或日志；初始值读取自 UV Reader，可手动覆盖。",
                        )
                        .text_size(px(10.5))
                        .line_height(px(16.0))
                        .text_color(FAINT),
                    );

                    let supported_thinking = preset.supports_thinking;
                    let thinking_enabled = self.ai_thinking_enabled;
                    let mut section = div()
                        .flex()
                        .flex_col()
                        .gap(px(10.0))
                        .child(
                            Label::new(description)
                                .text_size(px(11.0))
                                .line_height(px(17.0))
                                .text_color(MUTED),
                        )
                        .child(field_row("模型", model_control.into_any_element()))
                        .child(field_row(
                            "接口地址",
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(3.0))
                                .child(Input::new(&self.ai_base_input).w_full())
                                .child(Label::new(base_hint).text_size(px(10.5)).text_color(FAINT))
                                .into_any_element(),
                        ))
                        .child(field_row(key_label, key_control.into_any_element()));
                    if supported_thinking {
                        section = section.child(field_row(
                            "思考模式",
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(3.0))
                                .child(
                                    toggle_pill(
                                        "ai-thinking-toggle",
                                        if thinking_enabled {
                                            "已开启 · 深度分析（较慢）"
                                        } else {
                                            "已关闭 · 速度优先"
                                        },
                                        thinking_enabled,
                                    )
                                    .on_click(cx.listener(
                                        |this, _, _, cx| {
                                            this.ai_thinking_enabled = !this.ai_thinking_enabled;
                                            cx.notify();
                                        },
                                    )),
                                )
                                .child(
                                    Label::new("与 UV Reader 一致：支持思考模式的服务可按需关闭。")
                                        .text_size(px(10.5))
                                        .text_color(FAINT),
                                )
                                .into_any_element(),
                        ));
                    }
                    section.into_any_element()
                }
                None => div()
                    .child(
                        Label::new(
                            "请选择一个 AI 服务；选择后会自动带出该服务的接口地址与预设模型。",
                        )
                        .text_size(px(11.0))
                        .line_height(px(17.0))
                        .text_color(MUTED),
                    )
                    .into_any_element(),
            };

            Some(
                div()
                    .p(px(16.0))
                    .rounded(px(14.0))
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(12.0))
                            .child(
                                Label::new("AI 配置（按 UV Reader 服务预设）")
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(
                                Button::new("settings-ai-reload")
                                    .label("从 UV Reader 读取")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.reload_ai_from_uvreader(window, cx)
                                    })),
                            ),
                    )
                    .when(!source_note.is_empty(), |this| {
                        this.child(
                            Label::new(source_note)
                                .text_size(px(11.0))
                                .line_height(px(17.0))
                                .text_color(MUTED),
                        )
                    })
                    .child(field_row(
                        "AI 服务",
                        provider_groups.into_any_element(),
                    ))
                    .child(provider_section)
                    .when_some(test_message, |this, message| {
                        this.child(
                            Label::new(message)
                                .text_size(px(11.5))
                                .line_height(px(18.0))
                                .text_color(if test_failed {
                                    RED
                                } else if test_pending {
                                    MUTED
                                } else {
                                    GREEN
                                }),
                        )
                    })
                    .child(
                        Label::new(
                            "也可以使用环境变量 EBOOKCRAFT_AI_ID / BASE / MODEL / KEY 覆盖；选择的服务、模型、接口与密钥本次运行保存在内存中，重启后再次从 UV Reader 配置读取。",
                        )
                        .text_size(px(10.5))
                        .line_height(px(17.0))
                        .text_color(FAINT),
                    )
                    .into_any_element(),
            )
        } else {
            None
        };

        let component_detail = if sidecar_ok {
            format!(
                "可复制文字的 PDF 使用内置文本层解析；扫描件回退 UV Reader 引擎（{}）",
                if engine_configured {
                    "已配置引擎地址"
                } else {
                    "sidecar 默认配置"
                }
            )
        } else {
            "可复制文字的 PDF 使用内置文本层解析；扫描件回退 UV Reader 引擎（当前 sidecar 不可用）"
                .to_string()
        };
        let component_row = settings_row(
            "组件",
            component_detail,
            vec![
                Button::new("settings-component-readme")
                    .label("说明")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|_this, _, _, _| {
                        let readme = std::env::current_exe()
                            .ok()
                            .and_then(|exe| {
                                exe.parent().map(|directory| {
                                    directory.join("..").join("..").join("README.md")
                                })
                            })
                            .filter(|path| path.is_file())
                            .unwrap_or_else(|| {
                                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                                    .join("..")
                                    .join("..")
                                    .join("README.md")
                            });
                        open_path(&readme);
                    }))
                    .into_any_element(),
            ],
        );

        let appearance_row = settings_row(
            "外观",
            "浅色纸张 · 中文界面（当前仅提供此主题）".to_string(),
            Vec::new(),
        );

        let maintenance = if self.show_maintenance {
            let detail_row = |label: &'static str, value: String| -> AnyElement {
                div()
                    .flex()
                    .items_start()
                    .gap(px(12.0))
                    .child(
                        div()
                            .w(px(88.0))
                            .flex_shrink_0()
                            .pt(px(1.0))
                            .child(Label::new(label).text_size(px(11.5)).text_color(MUTED)),
                    )
                    .child(
                        div().flex_1().min_w(px(0.0)).font_family("Consolas").child(
                            Label::new(value)
                                .text_size(px(11.5))
                                .line_height(px(18.0))
                                .text_color(INK),
                        ),
                    )
                    .into_any_element()
            };
            Some(
                div()
                    .p(px(16.0))
                    .rounded(px(14.0))
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(
                        Label::new("维护")
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(detail_row("工作区", self.workspace.display().to_string()))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(12.0))
                            .child(
                                div().w(px(88.0)).flex_shrink_0().child(
                                    Label::new("回收站").text_size(px(11.5)).text_color(MUTED),
                                ),
                            )
                            .child(
                                div().flex_1().min_w(px(0.0)).font_family("Consolas").child(
                                    Label::new(
                                        self.store
                                            .as_ref()
                                            .map(|store| store.trash_dir().display().to_string())
                                            .unwrap_or_else(|| "工作区不可用".to_string()),
                                    )
                                    .text_size(px(11.5))
                                    .text_color(INK),
                                ),
                            )
                            .child(
                                Button::new("settings-open-trash")
                                    .label("打开")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, _, _| {
                                        if let Some(store) = &this.store {
                                            let dir = store.trash_dir();
                                            let _ = fs::create_dir_all(&dir);
                                            open_path(&dir);
                                        }
                                    })),
                            ),
                    )
                    .child(detail_row(
                        "服务状态",
                        format!("{sidecar_text}{check_suffix}"),
                    ))
                    .child(detail_row("引擎地址", engine_url))
                    .child(detail_row("引擎令牌", engine_token.to_string()))
                    .child(detail_row(
                        "应用版本",
                        format!("EbookCraft {}", env!("CARGO_PKG_VERSION")),
                    ))
                    .child(
                        Label::new(
                            "项目状态只由应用写入；PDF 密码仅随任务传给本机 sidecar，不写入磁盘。",
                        )
                        .text_size(px(10.5))
                        .line_height(px(17.0))
                        .text_color(FAINT),
                    )
                    .into_any_element(),
            )
        } else {
            None
        };

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .px(px(40.0))
            .py(px(30.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .mb(px(18.0))
                    .child(
                        Label::new("设置")
                            .text_size(px(24.0))
                            .line_height(px(32.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new("只保留会影响制作结果的选项。技术细节收在“维护”里。")
                            .text_size(px(12.5))
                            .text_color(MUTED),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(workspace_row)
                    .child(export_row)
                    .child(service_row)
                    .child(toolchain_row)
                    .child(ai_row)
                    .when_some(ai_panel, |this, panel| this.child(panel))
                    .when_some(maintenance, |this, panel| this.child(panel))
                    .child(component_row)
                    .child(appearance_row),
            )
            .into_any_element();

        div()
            .size_full()
            .flex()
            .flex_col()
            .font_family("Microsoft YaHei")
            .bg(APP_BG)
            .child(self.header(cx))
            .child(body)
            .into_any_element()
    }
}
