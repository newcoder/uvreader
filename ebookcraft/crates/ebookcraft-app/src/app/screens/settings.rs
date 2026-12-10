//! Settings screen: workspace and local service status.

use super::super::*;
use crate::ui::util::open_path;

impl Home {
    pub(crate) fn settings_screen(&self, cx: &mut Context<Self>) -> AnyElement {
        let sidecar_ready = self.sidecar.error().is_none();
        let sidecar_text = self.sidecar.error().unwrap_or("本地服务已就绪").to_string();
        let engine_url = std::env::var("QBR_ENGINE_URL")
            .unwrap_or_else(|_| "未设置（使用 sidecar 默认配置）".to_string());
        let engine_token = if std::env::var("QBR_ENGINE_TOKEN").is_ok() {
            "已配置"
        } else {
            "未配置"
        };

        let card_title = |title: &'static str, hint: &'static str| {
            div()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(
                    Label::new(title)
                        .text_size(px(13.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(INK),
                )
                .child(Label::new(hint).text_size(px(11.0)).text_color(FAINT))
                .into_any_element()
        };

        let workdir = div()
            .p(px(18.0))
            .rounded(px(14.0))
            .bg(CARD_BG)
            .border_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(card_title("工作区", "项目、版本、任务和草稿都保存在这里。"))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .truncate()
                            .text_size(px(12.0))
                            .text_color(MUTED)
                            .child(self.workspace.display().to_string()),
                    )
                    .child(
                        Button::new("settings-refresh")
                            .label("刷新")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.reload(cx))),
                    )
                    .child(
                        Button::new("settings-open-workspace")
                            .label("打开工作区")
                            .compact()
                            .secondary()
                            .bg(CARD_BG)
                            .border_1()
                            .border_color(LINE_STRONG)
                            .text_color(INK)
                            .on_click(cx.listener(|this, _, _, _| {
                                open_path(&this.workspace);
                            })),
                    ),
            );

        let service = div()
            .p(px(18.0))
            .rounded(px(14.0))
            .bg(CARD_BG)
            .border_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(card_title(
                "本地服务",
                "PDF 识别与 EPUB 构建由本机 sidecar 执行，项目状态只由应用写入。",
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .w(px(7.0))
                            .h(px(7.0))
                            .rounded_full()
                            .bg(if sidecar_ready { GREEN } else { RED }),
                    )
                    .child(
                        Label::new(sidecar_text)
                            .text_size(px(12.0))
                            .text_color(if sidecar_ready { GREEN } else { RED }),
                    ),
            )
            .child(
                Label::new(format!("引擎地址：{engine_url}"))
                    .text_size(px(11.0))
                    .text_color(MUTED),
            )
            .child(
                Label::new(format!("引擎令牌：{engine_token}"))
                    .text_size(px(11.0))
                    .text_color(MUTED),
            );

        let about = div()
            .p(px(18.0))
            .rounded(px(14.0))
            .bg(CARD_BG)
            .border_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(card_title(
                "关于",
                "Windows 桌面版 · GPUI 界面 · EPUB 由 UV Reader 成书流程生成。",
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        Label::new("EbookCraft 0.1.0")
                            .text_size(px(12.0))
                            .text_color(INK),
                    )
                    .child(Label::new("纽扣排版").text_size(px(11.0)).text_color(FAINT)),
            );

        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .px(px(40.0))
            .py(px(26.0))
            .flex()
            .flex_col()
            .gap(px(14.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .child(
                        Label::new("设置")
                            .text_size(px(30.0))
                            .line_height(px(38.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new("工作区、本地服务与运行环境。")
                            .text_size(px(12.0))
                            .text_color(MUTED),
                    ),
            )
            .child(workdir)
            .child(service)
            .child(about)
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
