//! Draft polish workbench: source text, annotations, issues, structure,
//! Markdown editor and live paper-style reading preview.

use super::super::*;
use crate::source_page::SourcePageState;
use crate::ui::book_page::{BookPage, render_book_page};
use crate::ui::components::{count_badge, toggle_pill};
use crate::ui::preview::{self, PairLayout, PreviewBlock};
use gpui_kit::component::input::GutterStyle;
use gpui_kit::component::{h_resizable, resizable_panel};

fn split_heading_title(text: &str) -> (String, String) {
    let trimmed = text.trim();
    for separator in ['·', '，', '：', ':'] {
        if let Some((_, tail)) = trimmed.rsplit_once(separator) {
            let tail = tail.trim();
            if !tail.is_empty() && tail != trimmed {
                return (trimmed.to_string(), tail.to_string());
            }
        }
    }
    (String::new(), trimmed.to_string())
}

fn floor_boundary(text: &str, mut index: usize) -> usize {
    index = index.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn current_line_text(text: &str, cursor: usize) -> String {
    let cursor = floor_boundary(text, cursor);
    let start = text[..cursor]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let end = text[cursor..]
        .find('\n')
        .map(|index| cursor + index)
        .unwrap_or(text.len());
    text[start..end].trim().to_string()
}

fn focus_preview_block(
    blocks: &[PreviewBlock],
    text: &str,
    cursor: usize,
    map: Option<&SourceMap>,
) -> Option<usize> {
    let mut candidates = Vec::new();
    let line = current_line_text(text, cursor);
    if !line.is_empty() {
        let cleaned = preview::clean_inline(&line)
            .trim_start_matches('#')
            .trim()
            .to_string();
        if !cleaned.is_empty() {
            candidates.push(cleaned);
        }
    }
    if let Some(map) = map
        && let Some((group_index, block_index)) = map.block_at(floor_boundary(text, cursor))
        && let Some(block) = map
            .groups
            .get(group_index)
            .and_then(|group| group.blocks.get(block_index))
    {
        let cleaned = preview::clean_inline(block.text.trim())
            .trim_start_matches('#')
            .trim()
            .to_string();
        if !cleaned.is_empty() {
            candidates.push(cleaned);
        }
    }
    for candidate in candidates {
        let found = blocks
            .iter()
            .enumerate()
            .find(|(_, block)| block.matches_candidate(&candidate));
        if let Some((index, _)) = found {
            return Some(index);
        }
    }
    None
}

fn current_chapter(markdown: &str, cursor: usize) -> Option<String> {
    let cursor = floor_boundary(markdown, cursor);
    outline_rows(markdown)
        .into_iter()
        .rfind(|row| row.offset <= cursor)
        .map(|row| row.title)
}

impl Home {
    pub(crate) fn draft_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(draft) = &self.draft else {
            return div().into_any_element();
        };
        let project = self
            .projects
            .iter()
            .find(|project| project.id() == &draft.project_id);
        let project_name = project
            .map(|project| project.name.clone())
            .unwrap_or_else(|| "工作草稿".to_string());
        let project_author = project
            .map(|project| project.author.clone())
            .unwrap_or_default();
        let building = self
            .build
            .as_ref()
            .filter(|build| build.project_id == draft.project_id)
            .map(|build| &build.task);
        let outcome = self
            .build_outcome
            .as_ref()
            .filter(|outcome| outcome.project_id == draft.project_id);

        div()
            .size_full()
            .flex()
            .flex_col()
            .font_family("Microsoft YaHei")
            .bg(APP_BG)
            .child(self.header(cx))
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .flex()
                    .flex_col()
                    .child(self.draft_header(draft, &project_name, building, outcome, cx))
                    .when_some(self.notice.as_ref(), |this, notice| {
                        let failed = notice.contains("失败") || notice.contains("不可用");
                        this.child(
                            div()
                                .px(px(18.0))
                                .py(px(7.0))
                                .bg(if failed { RED_SOFT } else { AMBER_SOFT })
                                .border_b_1()
                                .border_color(if failed { RED_LINE } else { AMBER_LINE })
                                .child(
                                    Label::new(notice.clone())
                                        .text_size(px(11.0))
                                        .text_color(if failed { RED } else { AMBER }),
                                ),
                        )
                    })
                    .child(
                        div().flex_1().min_w(px(0.0)).min_h(px(0.0)).child(
                            h_resizable(format!("draft-panes-{}", draft.project_id))
                                .child(
                                    resizable_panel()
                                        .size(px(360.0))
                                        .size_range(px(280.0)..px(560.0))
                                        .child(self.draft_side_panel(draft, cx)),
                                )
                                .child(resizable_panel().child(self.draft_editor_pane(draft, cx)))
                                .child(
                                    resizable_panel()
                                        .size(px(460.0))
                                        .size_range(px(320.0)..px(720.0))
                                        .child(self.draft_preview_pane(
                                            draft,
                                            &project_name,
                                            &project_author,
                                            cx,
                                        )),
                                ),
                        ),
                    ),
            )
            .into_any_element()
    }

    fn draft_header(
        &self,
        draft: &DraftState,
        project_name: &str,
        building: Option<&Task>,
        outcome: Option<&BuildOutcome>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (status_text, status_fg, status_bg) = if let Some(task) = building {
            let label = if task.label.trim().is_empty() {
                task.stage.as_str()
            } else {
                task.label.as_str()
            };
            (format!("重新生成中 · {label}"), GREEN, GREEN_SOFT)
        } else if draft.dirty {
            (format!("精修中 · {}", draft.status), AMBER, AMBER_SOFT)
        } else if outcome.is_some() {
            ("精修中 · 成书已更新".to_string(), GREEN, GREEN_SOFT)
        } else {
            (format!("精修中 · {}", draft.status), GREEN, GREEN_SOFT)
        };
        let project_for_build = draft.project_id.clone();
        let project_for_diff = draft.project_id.clone();
        let project_for_export = draft.project_id.clone();
        let rebuilding = building.is_some();

        div()
            .h(px(58.0))
            .flex_shrink_0()
            .px(px(18.0))
            .flex()
            .items_center()
            .gap(px(12.0))
            .bg(PANEL_BG)
            .border_b_1()
            .border_color(LINE)
            .child(
                Button::new("draft-back")
                    .label("←")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, window, cx| this.close_draft(window, cx))),
            )
            .child(
                div()
                    .max_w(px(280.0))
                    .truncate()
                    .text_size(px(14.0))
                    .font_weight(FontWeight::BOLD)
                    .text_color(INK)
                    .child(project_name.to_string()),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(7.0))
                    .px(px(10.0))
                    .py(px(5.0))
                    .rounded_full()
                    .bg(status_bg)
                    .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(status_fg))
                    .child(
                        Label::new(status_text)
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(status_fg),
                    ),
            )
            .child(div().flex_1())
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        toggle_pill("draft-polish-mode", "精修", true).on_click(cx.listener(
                            |this, _, window, cx| {
                                this.close_draft(window, cx);
                            },
                        )),
                    )
                    .child(
                        Button::new("draft-version")
                            .label("保存版本")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.save_draft_version(window, cx)
                            })),
                    )
                    .child(
                        Button::new("draft-diff")
                            .label("查看自动版本")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_latest_version_diff(project_for_diff.clone(), window, cx);
                            })),
                    )
                    .child(
                        Button::new("draft-build")
                            .label(if rebuilding {
                                "重新生成中…"
                            } else {
                                "重新生成"
                            })
                            .compact()
                            .secondary()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                if this.save_draft(window, cx, false) {
                                    let project_id = project_for_build.clone();
                                    if let Some(task_id) = this.start_build(window, cx) {
                                        this.open_task_workspace(project_id, task_id, window, cx);
                                    }
                                } else {
                                    cx.notify();
                                }
                            })),
                    )
                    .child(
                        Button::new("draft-export")
                            .label("导出 EPUB")
                            .compact()
                            .primary()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_export(project_for_export.clone(), None, window, cx);
                            })),
                    ),
            )
            .into_any_element()
    }

    fn draft_side_panel(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let issue_count = {
            let text = draft.editor.read(cx).value();
            combined_review_issues(draft, &content_hash(&text)).len()
        };
        let mut tabs = div()
            .h(px(46.0))
            .flex_shrink_0()
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(2.0))
            .bg(PANEL_BG)
            .border_b_1()
            .border_color(LINE);
        for tab in [
            DraftTab::Source,
            DraftTab::Annotations,
            DraftTab::Issues,
            DraftTab::Structure,
            DraftTab::Translation,
            DraftTab::Book,
        ] {
            let selected = draft.tab == tab;
            let count = match tab {
                DraftTab::Annotations => draft.rows.len(),
                DraftTab::Issues => issue_count,
                _ => 0,
            };
            tabs = tabs.child(
                div()
                    .id(format!("draft-tab-{}", tab.label()))
                    .h_full()
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .border_b_2()
                    .border_color(if selected { GREEN } else { PANEL_BG })
                    .on_click(cx.listener(move |this, _, _, cx| this.set_draft_tab(tab, cx)))
                    .child(
                        Label::new(tab.label())
                            .text_size(px(12.0))
                            .font_weight(if selected {
                                FontWeight::SEMIBOLD
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(if selected { INK } else { MUTED }),
                    )
                    .when(count > 0, |this| {
                        this.child(count_badge(count, AMBER, AMBER_SOFT))
                    }),
            );
        }

        let body = match draft.tab {
            DraftTab::Source => self.draft_source_tab(draft, cx),
            DraftTab::Annotations => self.draft_annotations_tab(draft, cx),
            DraftTab::Issues => self.draft_issues_tab(draft, cx),
            DraftTab::Structure => self.draft_structure_tab(draft, cx),
            DraftTab::Translation => self.draft_translation_tab(draft, cx),
            DraftTab::Book => self.draft_book_tab(draft, cx),
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(PANE_SOURCE_BG)
            .child(tabs)
            .child(body)
            .into_any_element()
    }

    fn draft_source_tab(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        if let Some(state) = &self.source_page {
            return self.draft_source_page_view(draft, state, cx);
        }
        let Some(map) = &draft.source_map else {
            return div()
                .flex_1()
                .min_h(px(0.0))
                .p(px(14.0))
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(
                    Label::new("当前版本没有源页映射")
                        .text_size(px(12.0))
                        .text_color(INK),
                )
                .child(
                    Label::new(
                        "Markdown / TXT / EPUB / DOCX / 图片等来源没有 PDF 源页；PDF 项目在提取完成后会生成。",
                    )
                    .text_size(px(11.0))
                    .line_height(px(18.0))
                    .text_color(MUTED),
                )
                .into_any_element();
        };
        let cursor = draft.editor.read(cx).cursor();
        let current = map.block_at(cursor);
        let current_group = current.map(|(group, _)| group).unwrap_or(0);
        let current_page = current
            .and_then(|(group, _)| map.groups.get(group))
            .map(|group| {
                if group.printed > 0 {
                    group.printed
                } else {
                    group.page
                }
            })
            .unwrap_or(0);
        let (target_page, target_bbox) = current
            .and_then(|(group_index, block_index)| {
                let group = map.groups.get(group_index)?;
                let block = group.blocks.get(block_index);
                Some((
                    group.page,
                    block.and_then(|block| block.bbox).map(|bbox| bbox.0),
                ))
            })
            .or_else(|| {
                map.groups.first().map(|group| {
                    (
                        group.page,
                        group
                            .blocks
                            .iter()
                            .find_map(|block| block.bbox)
                            .map(|bbox| bbox.0),
                    )
                })
            })
            .unwrap_or((1, None));
        let source_page_error = self.source_page_error.clone();

        let groups = map
            .groups
            .iter()
            .enumerate()
            .map(|(group_index, group)| {
                let page_label = {
                    let page = if group.printed > 0 {
                        group.printed
                    } else {
                        group.page
                    };
                    format!("第 {page} 页")
                };
                let first_offset = group.blocks.first().map(|block| block.md_start);
                let mut header = div()
                    .id(format!("source-page-{}", group_index))
                    .px(px(2.0))
                    .py(px(4.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new(page_label)
                            .text_size(px(10.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if group_index == current_group {
                                GREEN
                            } else {
                                MUTED
                            }),
                    )
                    .child(
                        Label::new(format!("{} 段", group.blocks.len()))
                            .text_size(px(9.5))
                            .text_color(FAINT),
                    );
                if let Some(offset) = first_offset {
                    header = header.on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_source_offset(offset, window, cx)
                    }));
                }

                let blocks = group
                    .blocks
                    .iter()
                    .enumerate()
                    .map(|(block_index, block)| {
                        let selected = current == Some((group_index, block_index));
                        let kind = match block.kind.as_str() {
                            "heading" => "标题",
                            "table" => "表格",
                            "image" => "图片",
                            _ => "正文",
                        };
                        let raw = preview::clean_inline(block.text.trim())
                            .trim_start_matches('#')
                            .trim()
                            .to_string();
                        let raw = if raw.is_empty() {
                            format!("（{kind}段）")
                        } else {
                            raw
                        };
                        let text = if raw.chars().count() > 180 {
                            format!("{}…", raw.chars().take(180).collect::<String>())
                        } else {
                            raw
                        };
                        let page = map.page_label(block);
                        let meta = if block.score > 0.0 {
                            format!("第 {page} 页 · {:.0}%", block.score * 100.0)
                        } else {
                            format!("第 {page} 页")
                        };
                        let offset = block.md_start;
                        div()
                            .id(format!("source-block-{}-{}", group_index, block_index))
                            .p(px(8.0))
                            .rounded(px(8.0))
                            .bg(if selected { GREEN_SOFT } else { PANEL_BG })
                            .border_1()
                            .border_color(if selected { GREEN_LINE } else { LINE })
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.goto_source_offset(offset, window, cx)
                            }))
                            .child(
                                Label::new(text)
                                    .text_size(px(11.5))
                                    .line_height(px(18.0))
                                    .font_family("SimSun")
                                    .text_color(if selected { INK } else { MUTED }),
                            )
                            .child(Label::new(meta).text_size(px(9.0)).text_color(if selected {
                                GREEN
                            } else {
                                FAINT
                            }))
                            .into_any_element()
                    })
                    .collect::<Vec<_>>();

                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(header)
                    .children(blocks)
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let mut footer = div()
            .px(px(12.0))
            .py(px(8.0))
            .border_t_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(3.0))
            .child(
                Label::new("点击段落定位编辑器；「查看原页」显示 PDF 页与当前块 bbox。")
                    .text_size(px(9.5))
                    .line_height(px(15.0))
                    .text_color(MUTED),
            );
        if draft.source_stale || draft.dirty {
            footer = footer.child(
                Label::new(if draft.source_stale {
                    "源页映射来自历史版本，位置可能偏移"
                } else {
                    "草稿已改动，源页偏移可能过期"
                })
                .text_size(px(9.5))
                .text_color(AMBER),
            );
        }
        if let Some(error) = source_page_error {
            footer = footer.child(Label::new(error).text_size(px(9.5)).text_color(RED));
        }

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(14.0))
                    .py(px(10.0))
                    .border_b_1()
                    .border_color(LINE)
                    .flex()
                    .items_start()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .child(
                                Label::new(format!("原文 · 第 {current_page} 页"))
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(
                                Label::new(format!(
                                    "源页文本 · 映射 {:.1}% · {}/{} 段",
                                    (map.stats.coverage * 100.0).clamp(0.0, 100.0),
                                    map.stats.mapped,
                                    map.stats.md_blocks
                                ))
                                .text_size(px(10.0))
                                .text_color(MUTED),
                            ),
                    )
                    .child(
                        Button::new("view-source-page")
                            .label("查看原页")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_source_page(target_page, target_bbox, window, cx);
                            })),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(12.0))
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .children(groups),
            )
            .child(footer)
            .into_any_element()
    }

    fn draft_source_page_view(
        &self,
        draft: &DraftState,
        state: &SourcePageState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let waiting = state.pending.is_some();
        let has_image = !waiting && state.has_image();
        let page_number = state.page_index + 1;
        let current_block = draft
            .source_map
            .as_ref()
            .and_then(|map| map.block_at(draft.editor.read(cx).cursor()));
        let page_boxes = draft
            .source_map
            .as_ref()
            .map(|map| page_block_boxes(map, page_number))
            .unwrap_or_default();
        let overlay_count = page_boxes.len();
        let mut sheet = div()
            .relative()
            .w(px(state.width))
            .h(px(state.height))
            .bg(WHITE)
            .border_1()
            .border_color(LINE_STRONG);
        if has_image {
            sheet = sheet.child(
                img(state.image_path.clone())
                    .w(px(state.width))
                    .h(px(state.height)),
            );
            for item in &page_boxes {
                let (left, top, width, height) =
                    normalized_bbox_rect(item.bbox, state.width, state.height);
                let selected = current_block == Some((item.group_index, item.block_index));
                let offset = item.md_start;
                let block_box = div()
                    .id(format!(
                        "source-page-block-{}-{}",
                        item.group_index, item.block_index
                    ))
                    .absolute()
                    .left(px(left))
                    .top(px(top))
                    .w(px(width.max(2.0)))
                    .h(px(height.max(2.0)))
                    .bg(if selected { BBOX_FILL } else { BBOX_MUTED_FILL })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_source_offset(offset, window, cx)
                    }));
                sheet = sheet.child(if selected {
                    block_box.border_2().border_color(BBOX_BORDER)
                } else {
                    block_box.border_1().border_color(BBOX_MUTED_BORDER)
                });
            }
        } else {
            let loading = if waiting {
                "正在渲染原页…".to_string()
            } else {
                state.status.clone()
            };
            sheet = sheet
                .flex()
                .items_center()
                .justify_center()
                .child(Label::new(loading).text_size(px(11.0)).text_color(FAINT));
        }
        let page_label = if state.page_count == 0 {
            "加载中".to_string()
        } else {
            format!("第 {} / {} 页", state.page_index + 1, state.page_count)
        };
        let hint = if overlay_count > 0 {
            "红框为当前段落，蓝框为同页其它识别块；点击任意框跳到对应草稿位置，可翻页查看相邻页。"
        } else {
            "当前页没有可用的 bbox；可翻页浏览原页。"
        };

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(12.0))
                    .py(px(8.0))
                    .border_b_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .child(
                                Button::new("source-page-close")
                                    .label("← 原文")
                                    .compact()
                                    .ghost()
                                    .on_click(
                                        cx.listener(|this, _, _, cx| this.close_source_page(cx)),
                                    ),
                            )
                            .child(
                                Button::new("source-page-prev")
                                    .label("上一页")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.source_page_go(-1, cx);
                                    })),
                            )
                            .child(
                                Button::new("source-page-next")
                                    .label("下一页")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.source_page_go(1, cx);
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                Label::new(page_label)
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .child(
                                Label::new(if overlay_count > 0 {
                                    format!("原页 · {overlay_count} 块")
                                } else {
                                    "原页 + bbox".to_string()
                                })
                                .text_size(px(10.0))
                                .text_color(GREEN),
                            ),
                    )
                    .child(
                        Label::new(state.status.clone())
                            .text_size(px(10.0))
                            .text_color(FAINT),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(10.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .child(sheet),
            )
            .child(
                div()
                    .px(px(12.0))
                    .py(px(8.0))
                    .border_t_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(3.0))
                    .child(
                        Label::new(hint)
                            .text_size(px(9.5))
                            .line_height(px(15.0))
                            .text_color(MUTED),
                    )
                    .when(draft.source_stale || draft.dirty, |this| {
                        this.child(
                            Label::new(if draft.source_stale {
                                "源页映射来自历史版本，位置可能偏移"
                            } else {
                                "草稿已改动，源页偏移可能过期"
                            })
                            .text_size(px(9.5))
                            .text_color(AMBER),
                        )
                    }),
            )
            .into_any_element()
    }

    fn draft_annotations_tab(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let rows = draft
            .rows
            .iter()
            .map(|row| {
                let selected = draft.selected_marker.as_ref() == Some(&row.id);
                let has_issue = draft.issues.iter().any(|issue| issue.marker_id == row.id);
                let id = row.id.clone();
                let offset = row.offset;
                let label = if row.label > 0 {
                    row.label.to_string()
                } else {
                    "?".to_string()
                };
                let excerpt = if row.excerpt.trim().is_empty() {
                    "（还没有注文）".to_string()
                } else {
                    row.excerpt.clone()
                };
                let mut meta_parts = vec!["脚注".to_string()];
                if !row.chapter.trim().is_empty() {
                    meta_parts.push(row.chapter.clone());
                }
                if row.page > 0 {
                    meta_parts.push(format!("源第 {} 页", row.page));
                }
                meta_parts.push(if has_issue {
                    "需检查".to_string()
                } else {
                    "已连接".to_string()
                });
                div()
                    .id(format!("annotation-{}", row.id))
                    .p(px(9.0))
                    .px(px(10.0))
                    .rounded(px(9.0))
                    .bg(if selected { GREEN_SOFT } else { PANEL_BG })
                    .border_1()
                    .border_color(if selected {
                        GREEN_LINE
                    } else if has_issue {
                        AMBER_LINE
                    } else {
                        LINE
                    })
                    .flex()
                    .items_start()
                    .gap(px(8.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_annotation(id.clone(), offset, window, cx)
                    }))
                    .child(
                        div()
                            .w(px(20.0))
                            .h(px(20.0))
                            .flex_shrink_0()
                            .rounded(px(6.0))
                            .bg(GREEN_SOFT)
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                Label::new(label)
                                    .text_size(px(10.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(GREEN),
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
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK)
                                    .child(excerpt),
                            )
                            .child(
                                Label::new(meta_parts.join(" · "))
                                    .text_size(px(10.0))
                                    .text_color(if has_issue { AMBER } else { MUTED }),
                            ),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let other_scope = match draft.scope {
            Scope::Chapter => "全书",
            Scope::Book => "按章",
        };
        let rule_detail = match draft.scope {
            Scope::Chapter => "本章 1–N；下一章重新从 1 开始。可切换为全书连续编号。",
            Scope::Book => "全书 1–N 连续编号。可切换为按章重新编号。",
        };

        div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        Label::new(format!(
                            "标注 {} · {}自动编号",
                            draft.rows.len(),
                            draft.scope.label()
                        ))
                        .text_size(px(12.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(INK),
                    )
                    .child(
                        Label::new("插入、删除、移动后自动重排；正文、注释、预览同步。")
                            .text_size(px(11.0))
                            .line_height(px(17.5))
                            .text_color(MUTED),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .flex_wrap()
                    .gap(px(6.0))
                    .child(
                        Button::new("insert-annotation")
                            .label("＋ 插入脚注")
                            .compact()
                            .secondary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.insert_annotation(window, cx)
                            })),
                    )
                    .child(
                        Button::new("renumber-annotations")
                            .label("重排编号")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.renumber_annotations(window, cx)
                            })),
                    )
                    .child(
                        Button::new("delete-annotation")
                            .label("删除")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.delete_annotation(window, cx)
                            })),
                    )
                    .child(div().flex_1())
                    .child(
                        Button::new("toggle-scope")
                            .label(format!("切换为{other_scope}"))
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.toggle_draft_scope(window, cx)
                            })),
                    ),
            )
            .when(rows.is_empty(), |this| {
                this.child(
                    Label::new("还没有标注。把光标放到正文，点「插入脚注」。")
                        .text_size(px(11.0))
                        .text_color(MUTED),
                )
            })
            .children(rows)
            .child(
                div()
                    .mt(px(4.0))
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(GREEN_SOFT)
                    .border_1()
                    .border_color(GREEN_LINE)
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        Label::new("编号规则")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(GREEN),
                    )
                    .child(
                        Label::new(rule_detail)
                            .text_size(px(11.0))
                            .line_height(px(17.5))
                            .text_color(MUTED),
                    ),
            )
            .child(
                div().px(px(2.0)).py(px(4.0)).child(
                    Label::new(if draft.issues.is_empty() {
                        "标注编号一致".to_string()
                    } else {
                        format!("{} 个标注问题，见「问题」", draft.issues.len())
                    })
                    .text_size(px(10.0))
                    .text_color(if draft.issues.is_empty() {
                        GREEN
                    } else {
                        AMBER
                    }),
                ),
            )
            .into_any_element()
    }

    fn draft_issues_tab(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let project_for_diff = draft.project_id.clone();
        let text = draft.editor.read(cx).value().to_string();
        let hash = content_hash(&text);
        let review = draft.ai_review.as_ref();
        let ai_configured = self.ai_config_json(cx).is_some();
        let ai_fresh = review.is_some_and(|review| ai_review_ready(review, &hash));
        let ai_running = review.is_some_and(|review| review.status == AiReviewStatus::Running);
        let merged = combined_review_issues(draft, &hash);

        let (card_title, card_detail, card_fg, card_bg, card_border) = match review {
            Some(review) if review.status == AiReviewStatus::Failed => (
                "AI 检查失败，已回退为规则检查".to_string(),
                review
                    .error
                    .clone()
                    .filter(|error| !error.trim().is_empty())
                    .unwrap_or_else(|| "AI 请求失败".to_string()),
                RED,
                RED_SOFT,
                RED_LINE,
            ),
            Some(review) if review.status == AiReviewStatus::Running && review.hash != hash => (
                "书稿已修改，正在检查旧版本…".to_string(),
                "本次结果可能已过期，完成后可重新检查当前书稿。".to_string(),
                AMBER,
                AMBER_SOFT,
                AMBER_LINE,
            ),
            Some(_) if ai_running => (
                "AI 正在检查书稿…".to_string(),
                "规则检查已完成，可先处理下面的规则建议。".to_string(),
                BLUE,
                BLUE_SOFT,
                LINE,
            ),
            Some(_) if !ai_fresh => (
                "书稿已修改，AI 检查结果已过期".to_string(),
                "重新检查以获取当前书稿的 AI 建议；下面仅显示规则检查结果。".to_string(),
                AMBER,
                AMBER_SOFT,
                AMBER_LINE,
            ),
            Some(review) => {
                let title = if review.issues.is_empty() {
                    "AI 检查完成：未发现额外问题".to_string()
                } else {
                    format!("AI 检查完成：{} 条建议", review.issues.len())
                };
                let mut detail = format!("已检查 {} 个分段", review.chunks);
                if review.rejected > 0 {
                    detail.push_str(&format!(
                        " · 已丢弃 {} 条引用无法核验的建议",
                        review.rejected
                    ));
                }
                if !review.warnings.is_empty() {
                    detail.push_str(&format!(" · {}", review.warnings.join("；")));
                }
                (
                    title,
                    detail,
                    if review.issues.is_empty() { GREEN } else { INK },
                    PANEL_BG,
                    LINE,
                )
            }
            None if ai_configured => (
                "尚未运行 AI 检查".to_string(),
                "点击右侧按钮检查当前书稿；配置 AI 后优先由模型发现语义问题。".to_string(),
                MUTED,
                PANEL_BG,
                LINE,
            ),
            None => (
                "AI 未配置，当前使用规则检查".to_string(),
                "在「设置 → AI 出版检查与翻译」配置 API 后，可优先由模型查找错字、OCR 残留和引用问题。"
                    .to_string(),
                MUTED,
                PANEL_BG,
                LINE,
            ),
        };
        let retry = (ai_configured && !ai_running).then(|| {
            Button::new("ai-review-retry")
                .label(if review.is_some() {
                    "重新检查"
                } else {
                    "开始检查"
                })
                .compact()
                .secondary()
                .on_click(cx.listener(|this, _, window, cx| this.start_ai_review(window, cx)))
                .into_any_element()
        });
        let ai_card = div()
            .p(px(12.0))
            .rounded(px(12.0))
            .bg(card_bg)
            .border_1()
            .border_color(card_border)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .child(
                                Label::new(card_title)
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(card_fg),
                            )
                            .child(
                                Label::new(card_detail)
                                    .text_size(px(11.0))
                                    .line_height(px(17.5))
                                    .text_color(MUTED),
                            ),
                    )
                    .when_some(retry, |this, button| this.child(button)),
            );

        let rows = merged
            .iter()
            .enumerate()
            .map(|(index, item)| {
                let issue = &item.issue;
                let offset = issue.offset;
                let line = issue.line;
                let page = issue.page;
                let (tag, tag_fg, tag_bg) = match (item.origin, issue.level) {
                    (IssueOrigin::Ai, PublishIssueLevel::Advice) => ("AI 建议", GREEN, GREEN_SOFT),
                    (IssueOrigin::Ai, PublishIssueLevel::Info) => ("AI 提示", BLUE, BLUE_SOFT),
                    (IssueOrigin::Rule, PublishIssueLevel::Advice) => {
                        ("规则建议", AMBER, AMBER_SOFT)
                    }
                    (IssueOrigin::Rule, PublishIssueLevel::Info) => ("规则提示", BLUE, BLUE_SOFT),
                };
                let locate = if page > 0 {
                    format!("定位到第 {line} 行（第 {page} 页） →")
                } else {
                    format!("定位到第 {line} 行 →")
                };
                div()
                    .id(format!("publish-issue-{}", index))
                    .p(px(11.0))
                    .px(px(12.0))
                    .rounded(px(11.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_source_offset(offset, window, cx)
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(7.0))
                            .child(
                                div()
                                    .px(px(6.0))
                                    .py(px(2.0))
                                    .rounded_full()
                                    .bg(tag_bg)
                                    .child(
                                        Label::new(tag)
                                            .text_size(px(10.0))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(tag_fg),
                                    ),
                            )
                            .child(
                                Label::new(issue.title.clone())
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            ),
                    )
                    .child(
                        Label::new(issue.detail.clone())
                            .text_size(px(11.0))
                            .line_height(px(17.5))
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new(locate)
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(GREEN),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let (summary_title, summary_detail, summary_color) = if merged.is_empty() {
            if ai_fresh {
                (
                    "AI 出版检查：通过".to_string(),
                    "模型与规则检查均未发现问题。改完重新生成即可。".to_string(),
                    GREEN,
                )
            } else if ai_running {
                (
                    "规则检查暂无问题".to_string(),
                    "AI 正在做进一步的语义检查…".to_string(),
                    MUTED,
                )
            } else {
                (
                    "规则检查：通过".to_string(),
                    "没有发现标题转义、脚注断链或标注问题。改完重新生成即可。".to_string(),
                    GREEN,
                )
            }
        } else if ai_fresh {
            (
                format!("出版检查：{} 项", merged.len()),
                "AI 优先检查，规则只补充 AI 未覆盖的同线问题。点击问题会同时定位编辑器行和成书位置。".to_string(),
                INK,
            )
        } else {
            (
                format!("出版检查：{} 项", merged.len()),
                "当前显示规则检查结果。点击问题会同时定位编辑器行和成书位置。".to_string(),
                INK,
            )
        };

        div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(ai_card)
            .child(
                div()
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        Label::new(summary_title)
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(summary_color),
                    )
                    .child(
                        Label::new(summary_detail)
                            .text_size(px(11.0))
                            .line_height(px(17.5))
                            .text_color(MUTED),
                    ),
            )
            .children(rows)
            .child(
                div()
                    .mt(px(6.0))
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        Label::new("自动版本仍保留")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new("可以随时查看 diff，或恢复到生成时的内容。")
                            .text_size(px(11.0))
                            .line_height(px(17.5))
                            .text_color(MUTED),
                    )
                    .child(
                        div()
                            .id("polish-open-diff")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_latest_version_diff(project_for_diff.clone(), window, cx);
                            }))
                            .child(
                                Label::new("查看自动版本 →")
                                    .text_size(px(11.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(GREEN),
                            ),
                    ),
            )
            .into_any_element()
    }

    fn draft_structure_tab(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let text = draft.editor.read(cx).value().to_string();
        let cursor = draft.editor.read(cx).cursor();
        let outline = if draft.outline.is_empty() {
            outline_rows(&text)
        } else {
            draft.outline.clone()
        };
        let active_index = outline
            .iter()
            .enumerate()
            .rfind(|(_, row)| row.offset <= cursor)
            .map(|(index, _)| index);
        let active_title = active_index
            .and_then(|index| outline.get(index))
            .map(|row| row.title.clone());
        let count = outline.len();
        let rows = outline
            .into_iter()
            .enumerate()
            .map(|(index, row)| {
                let offset = row.offset;
                let active = active_index == Some(index);
                div()
                    .id(format!("outline-{}", offset))
                    .px(px(9.0))
                    .py(px(7.0))
                    .rounded(px(8.0))
                    .bg(if active { GREEN_SOFT } else { PANE_SOURCE_BG })
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_source_offset(offset, window, cx)
                    }))
                    .child(
                        div()
                            .w(px(22.0))
                            .flex_shrink_0()
                            .text_right()
                            .text_size(px(10.0))
                            .text_color(FAINT)
                            .child(format!("{:02}", index + 1)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .truncate()
                            .text_size(px(11.5))
                            .font_weight(if active {
                                FontWeight::BOLD
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(if active { GREEN } else { MUTED })
                            .child(row.title),
                    )
                    .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(if active {
                        GREEN
                    } else {
                        GREEN_LINE
                    }))
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let summary_detail = match active_title.as_ref() {
            Some(title) => format!("点击标题跳转编辑器行。当前选中《{title}》。"),
            None => "点击标题跳转编辑器行。".to_string(),
        };

        div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(3.0))
            .child(
                div()
                    .mb(px(6.0))
                    .p(px(12.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        Label::new(format!("章节 · {count}"))
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new(summary_detail)
                            .text_size(px(11.0))
                            .line_height(px(17.5))
                            .text_color(MUTED),
                    ),
            )
            .when(count == 0, |this| {
                this.child(
                    Label::new("草稿里还没有 Markdown 标题")
                        .text_size(px(11.0))
                        .text_color(MUTED),
                )
            })
            .child(
                div()
                    .mt(px(6.0))
                    .p(px(10.0))
                    .rounded(px(10.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        Label::new("精修文稿工具")
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(MUTED),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                Button::new("repair-heading-levels")
                                    .label("修复标题层级")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let Some(text) = this
                                            .draft
                                            .as_ref()
                                            .map(|draft| draft.editor.read(cx).value().to_string())
                                        else {
                                            return;
                                        };
                                        let (fixed, changed) = repair_heading_levels(&text);
                                        if changed == 0 {
                                            this.notice =
                                                Some("标题层级已规范，无需修复".to_string());
                                            cx.notify();
                                        } else {
                                            this.apply_editor_text(fixed, 0, window, cx);
                                            this.notice =
                                                Some(format!("已修复 {changed} 处标题层级"));
                                            cx.notify();
                                        }
                                    })),
                            )
                            .child(
                                Button::new("import-markdown-draft")
                                    .label("导入 Markdown…")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.import_markdown_into_draft(window, cx)
                                    })),
                            )
                            .child(
                                Button::new("save-markdown-copy")
                                    .label("另存 Markdown…")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.save_draft_markdown_copy(window, cx)
                                    })),
                            )
                            .when(draft.source_map.is_some(), |this| {
                                this.child(
                                    Button::new("reanchor-source-map")
                                        .label("重算原页映射")
                                        .compact()
                                        .ghost()
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.reanchor_draft_source_map(window, cx)
                                        })),
                                )
                            }),
                    )
                    .child(
                        Label::new("导入会替换当前草稿（先保存版本可随时从历史恢复）；另存会写入带来源快照头的 Markdown 副本；重算原页映射会按行差异把 bbox 对齐到当前草稿，必要时自动保存一个版本。")
                            .text_size(px(10.0))
                            .line_height(px(15.0))
                            .text_color(FAINT),
                    ),
            )
            .children(rows)
            .into_any_element()
    }

    pub(crate) fn import_markdown_into_draft(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("选择要导入的 Markdown 文件".into()),
        });
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| match receiver.await {
            Ok(Ok(Some(paths))) => {
                if let Some(path) = paths.into_iter().next() {
                    let _ = this.update_in(cx, |this, window, cx| {
                        match fs::metadata(&path) {
                            Ok(meta) if meta.len() > MAX_MARKDOWN_BYTES => {
                                this.notice = Some(format!(
                                    "Markdown 文件超过 {}MB 限制",
                                    MAX_MARKDOWN_BYTES / 1024 / 1024
                                ));
                                cx.notify();
                                return;
                            }
                            Err(error) => {
                                this.notice = Some(format!("读取 Markdown 失败：{error}"));
                                cx.notify();
                                return;
                            }
                            _ => {}
                        }
                        match fs::read(&path) {
                            Ok(bytes) => {
                                let text = decode_text_bytes(&bytes);
                                let total = text.len();
                                this.apply_editor_text(text, 0, window, cx);
                                this.notice = Some(format!(
                                    "已导入 Markdown（{} 字符），自动保存草稿",
                                    total
                                ));
                            }
                            Err(error) => {
                                this.notice = Some(format!("读取 Markdown 失败：{error}"));
                            }
                        }
                        cx.notify();
                    });
                }
            }
            Ok(Err(error)) => {
                let message = error.to_string();
                let _ = this.update_in(cx, |this, _window, cx| {
                    this.notice = Some(format!("无法打开文件选择器：{message}"));
                    cx.notify();
                });
            }
            _ => {}
        })
        .detach();
    }

    pub(crate) fn save_draft_markdown_copy(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((text, project_name)) = self.draft.as_ref().map(|draft| {
            let name = self
                .projects
                .iter()
                .find(|project| project.id() == &draft.project_id)
                .map(|project| project.name.clone())
                .unwrap_or_else(|| "book".to_string());
            (draft.editor.read(cx).value().to_string(), name)
        }) else {
            return;
        };
        let safe_name: String = project_name
            .chars()
            .map(|ch| {
                if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
                    || ch.is_control()
                {
                    '_'
                } else {
                    ch
                }
            })
            .collect();
        let suggested = format!("{}-精修.md", safe_name.trim());
        let directory = self.workspace.clone();
        let receiver = cx.prompt_for_new_path(&directory, Some(&suggested));
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| match receiver.await {
            Ok(Ok(Some(path))) => {
                let _ = this.update_in(cx, |this, _window, cx| {
                    match fs::write(&path, text.as_bytes()) {
                        Ok(()) => {
                            this.notice = Some(format!("已另存 Markdown：{}", path.display()));
                        }
                        Err(error) => {
                            this.notice = Some(format!("另存 Markdown 失败：{error}"));
                        }
                    }
                    cx.notify();
                });
            }
            Ok(Err(error)) => {
                let message = error.to_string();
                let _ = this.update_in(cx, |this, _window, cx| {
                    this.notice = Some(format!("无法打开保存对话框：{message}"));
                    cx.notify();
                });
            }
            _ => {}
        })
        .detach();
    }

    fn draft_editor_pane(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let mut toolbar = div()
            .h(px(44.0))
            .flex_shrink_0()
            .px(px(10.0))
            .flex()
            .items_center()
            .gap(px(2.0))
            .bg(PANEL_BG)
            .border_b_1()
            .border_color(LINE);
        for (id, label, format) in [
            ("format-bold", "B", MarkdownFormat::Bold),
            ("format-italic", "I", MarkdownFormat::Italic),
            ("format-heading", "H2", MarkdownFormat::Heading),
            ("format-quote", "“", MarkdownFormat::Quote),
            ("format-link", "↗", MarkdownFormat::Link),
            ("format-image", "▧", MarkdownFormat::Image),
        ] {
            toolbar = toolbar.child(Button::new(id).label(label).compact().ghost().on_click(
                cx.listener(move |this, _, window, cx| this.format_draft(format, window, cx)),
            ));
        }
        toolbar = toolbar
            .child(
                Button::new("toolbar-insert-annotation")
                    .label("注")
                    .compact()
                    .ghost()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.insert_annotation(window, cx)),
                    ),
            )
            .child(
                Button::new("toolbar-renumber")
                    .label("1→N")
                    .compact()
                    .ghost()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.renumber_annotations(window, cx)),
                    ),
            )
            .child(div().w(px(1.0)).h(px(18.0)).bg(LINE).mx(px(4.0)))
            .child(
                Button::new("toolbar-find")
                    .label("⌕")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, window, cx| {
                        let focus = if let Some(draft) = &mut this.draft {
                            draft.show_find = !draft.show_find;
                            draft.show_find.then(|| draft.find_input.clone())
                        } else {
                            None
                        };
                        if let Some(input) = focus {
                            input.update(cx, |state, cx| state.focus(window, cx));
                        }
                        cx.notify();
                    })),
            )
            .child(
                Button::new("toolbar-undo")
                    .label("↶")
                    .compact()
                    .ghost()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.draft_history(false, window, cx)),
                    ),
            )
            .child(
                Button::new("toolbar-redo")
                    .label("↷")
                    .compact()
                    .ghost()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.draft_history(true, window, cx)),
                    ),
            )
            .child(div().flex_1())
            .child(
                Label::new("近似预览 · 重新生成校验")
                    .text_size(px(10.0))
                    .text_color(AMBER),
            );

        let find_bar = draft.show_find.then(|| {
            div()
                .px(px(10.0))
                .py(px(6.0))
                .flex()
                .items_center()
                .gap(px(6.0))
                .bg(PANEL_BG)
                .border_b_1()
                .border_color(LINE)
                .child(
                    div()
                        .w(px(220.0))
                        .child(Input::new(&draft.find_input).w_full()),
                )
                .child(
                    Button::new("find-prev")
                        .label("上一处")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(|this, _, _, cx| this.draft_find_next(true, cx))),
                )
                .child(
                    Button::new("find-next")
                        .label("下一处")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(|this, _, _, cx| this.draft_find_next(false, cx))),
                )
                .child(
                    Button::new("find-close")
                        .label("关闭")
                        .compact()
                        .ghost()
                        .on_click(cx.listener(|this, _, _, cx| {
                            if let Some(draft) = &mut this.draft {
                                draft.show_find = false;
                            }
                            cx.notify();
                        })),
                )
                .into_any_element()
        });

        let text = draft.editor.read(cx).value().to_string();
        let cursor = draft.editor.read(cx).cursor();
        let line = text[..floor_boundary(&text, cursor)].matches('\n').count() + 1;
        let stats = text_stats(&text);
        let issue_count = combined_review_issues(draft, &content_hash(&text)).len();
        let building = self
            .build
            .as_ref()
            .is_some_and(|build| build.project_id == draft.project_id);
        let outcome = self
            .build_outcome
            .as_ref()
            .is_some_and(|outcome| outcome.project_id == draft.project_id);
        let saved_text = if building {
            "重新生成中".to_string()
        } else if draft.dirty {
            "自动保存中".to_string()
        } else if outcome {
            "已自动保存 · 成书已更新".to_string()
        } else {
            "已自动保存".to_string()
        };

        let editor = Editor::new(&draft.editor)
            .size_full()
            .appearance(false)
            .bordered(false)
            .font_family("Consolas")
            .text_size(px(12.0))
            .line_height(px(22.0))
            .text_color(INK)
            .bg(EDITOR_BG)
            .gutter_style(
                GutterStyle::default()
                    .with_gap(px(12.0))
                    .with_line_number_font_size(px(10.0))
                    .with_line_number_color(FAINT.into())
                    .with_active_line_number_color(GREEN.into()),
            );

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(EDITOR_BG)
            .border_r_1()
            .border_color(LINE_STRONG)
            .child(toolbar)
            .when_some(find_bar, |this, bar| this.child(bar))
            .child(div().flex_1().min_h(px(0.0)).child(editor))
            .child(
                div()
                    .h(px(34.0))
                    .flex_shrink_0()
                    .px(px(14.0))
                    .flex()
                    .items_center()
                    .gap(px(13.0))
                    .bg(PANEL_BG)
                    .border_t_1()
                    .border_color(LINE)
                    .child(
                        Label::new(format!("第 {line} 行"))
                            .text_size(px(10.5))
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new(format!("{} 字", stats.chars))
                            .text_size(px(10.5))
                            .text_color(MUTED),
                    )
                    .child(
                        Label::new(format!("{} 个问题", issue_count))
                            .text_size(px(10.5))
                            .text_color(if issue_count == 0 { MUTED } else { AMBER }),
                    )
                    .child(
                        Label::new(format!(
                            "标注 {} · {}自动编号",
                            draft.rows.len(),
                            draft.scope.label()
                        ))
                        .text_size(px(10.5))
                        .text_color(MUTED),
                    )
                    .child(
                        Label::new(saved_text)
                            .text_size(px(10.5))
                            .text_color(if draft.dirty { AMBER } else { GREEN }),
                    )
                    .child(div().flex_1())
                    .child(Label::new("Markdown").text_size(px(10.5)).text_color(MUTED))
                    .child(Label::new("｜").text_size(px(10.5)).text_color(FAINT))
                    .child(Label::new("对照").text_size(px(10.5)).text_color(MUTED)),
            )
            .into_any_element()
    }

    fn preview_image_path(&self, draft: &DraftState, relative: &str) -> Option<PathBuf> {
        if relative.starts_with("data:") {
            return crate::ui::preview_html::materialize_data_url(relative);
        }
        let path = Path::new(relative);
        if path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        let mut candidates = Vec::new();
        if let Some(store) = &self.store {
            for version in [
                draft.source_version.as_ref(),
                draft.current_version.as_ref(),
            ]
            .into_iter()
            .flatten()
            {
                candidates.push(store.version_dir(&draft.project_id, version).join(path));
            }
            candidates.push(store.project_dir(&draft.project_id).join(path));
        }
        if let Some(project) = self
            .projects
            .iter()
            .find(|project| project.id() == &draft.project_id)
            && let Some(parent) = project.source.path.parent()
        {
            candidates.push(parent.join(path));
        }
        candidates.into_iter().find(|candidate| candidate.is_file())
    }

    fn draft_preview_pane(
        &self,
        draft: &DraftState,
        project_name: &str,
        project_author: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let translated_preview = draft
            .translated_preview
            .as_ref()
            .filter(|preview| draft.translated_preview_matches && !preview.blocks.is_empty());
        let reader_available = translated_preview.is_some() && draft.preview_reader.is_some();
        let cursor = draft.editor.read(cx).cursor();
        let (
            line,
            source_page,
            text_chapter,
            reader_focus,
            fallback_blocks,
            fallback_focus,
            text_empty,
        ) = {
            let state = draft.editor.read(cx);
            let value = state.value();
            let text = value.as_ref();
            let clamped = floor_boundary(text, cursor);
            let line = text[..clamped].matches('\n').count() + 1;
            let map = draft.source_map.as_ref();
            let source_page = map
                .and_then(|map| {
                    map.block_at(clamped)
                        .and_then(|(group_index, _)| map.groups.get(group_index))
                        .map(|group| {
                            if group.printed > 0 {
                                group.printed
                            } else {
                                group.page
                            }
                        })
                })
                .unwrap_or(0);
            let text_chapter = current_chapter(text, cursor).unwrap_or_default();
            if reader_available {
                let blocks = draft
                    .preview_reader
                    .as_ref()
                    .map(|reader| reader.current_blocks())
                    .unwrap_or(&[]);
                let focus = focus_preview_block(blocks, text, cursor, map);
                (
                    line,
                    source_page,
                    text_chapter,
                    focus,
                    None,
                    None,
                    text.trim().is_empty(),
                )
            } else {
                let source_blocks = if let Some(preview) = translated_preview {
                    preview.blocks.clone()
                } else {
                    preview::preview_blocks(text)
                };
                let focus = focus_preview_block(&source_blocks, text, cursor, map);
                (
                    line,
                    source_page,
                    text_chapter,
                    None,
                    Some(source_blocks),
                    focus,
                    text.trim().is_empty(),
                )
            }
        };
        let stale_note = if translated_preview.is_none() {
            draft.translated_preview.as_ref().and_then(|preview| {
                (!preview.blocks.is_empty() || preview.title_translation.is_some())
                    .then_some("译文待更新")
            })
        } else {
            None
        };
        let (
            mut page_blocks,
            preview_title_translation,
            pair_layout,
            has_bilingual_pairs,
            preview_note,
            view_chapter,
            page_label,
            focus_local,
        ) = if let Some(reader) = draft
            .preview_reader
            .as_ref()
            .filter(|_| translated_preview.is_some())
        {
            let blocks = reader.current_blocks().to_vec();
            let has_bilingual_pairs = reader.has_bilingual_pairs()
                || translated_preview.is_some_and(|preview| preview.has_bilingual_pairs)
                || blocks.iter().any(PreviewBlock::has_bilingual_pair);
            let note = if has_bilingual_pairs {
                if draft.translated_preview_live {
                    "双语对照 · 实时"
                } else {
                    "双语对照"
                }
            } else if draft.translated_preview_live {
                "译文预览 · 实时"
            } else {
                "译文预览"
            };
            (
                blocks,
                reader.title_translation().or_else(|| {
                    translated_preview.and_then(|preview| preview.title_translation.clone())
                }),
                reader.pair_layout(),
                has_bilingual_pairs,
                Some(note),
                reader.chapter_title(),
                format!(
                    "第 {}/{} 页",
                    reader.page_index() + 1,
                    reader.chapter_page_count()
                ),
                reader_focus,
            )
        } else {
            let source_blocks = fallback_blocks.unwrap_or_default();
            let ranges = preview_block_ranges(&source_blocks);
            let total = ranges.len();
            let page_index = if let Some(manual) = draft.preview_manual_page {
                manual.min(total.saturating_sub(1))
            } else if let Some(focus) = fallback_focus {
                ranges
                    .iter()
                    .position(|(start, end)| focus >= *start && focus < *end)
                    .unwrap_or(0)
            } else {
                0
            };
            let blocks = ranges
                .get(page_index)
                .map(|(start, end)| source_blocks[*start..*end].to_vec())
                .unwrap_or_default();
            let focus_local = fallback_focus.and_then(|focus| {
                let (start, end) = ranges.get(page_index).copied()?;
                (focus >= start && focus < end).then_some(focus - start)
            });
            let has_bilingual_pairs = translated_preview
                .is_some_and(|preview| preview.has_bilingual_pairs)
                || blocks.iter().any(PreviewBlock::has_bilingual_pair);
            let note = if translated_preview.is_some() {
                Some(if has_bilingual_pairs {
                    if draft.translated_preview_live {
                        "双语对照 · 实时"
                    } else {
                        "双语对照"
                    }
                } else if draft.translated_preview_live {
                    "译文预览 · 实时"
                } else {
                    "译文预览"
                })
            } else {
                stale_note
            };
            (
                blocks,
                translated_preview.and_then(|preview| preview.title_translation.clone()),
                translated_preview
                    .map(|preview| preview.pair_layout)
                    .unwrap_or(PairLayout::Stacked),
                has_bilingual_pairs,
                note,
                text_chapter,
                if total > 0 {
                    format!("第 {}/{} 页", page_index + 1, total)
                } else {
                    "暂无预览".to_string()
                },
                focus_local,
            )
        };
        let mut title_translation = None;
        let (kicker, title, subtitle) =
            if let Some(PreviewBlock::Heading { text: heading, .. }) = page_blocks.first() {
                let heading = heading.clone();
                page_blocks.remove(0);
                let (kicker, title) = split_heading_title(&heading);
                let kicker = if kicker.is_empty() {
                    "成书预览".to_string()
                } else {
                    kicker
                };
                if translated_preview.is_some() {
                    title_translation = preview_title_translation;
                }
                (kicker, title, project_author.to_string())
            } else {
                (
                    "成书预览".to_string(),
                    project_name.to_string(),
                    project_author.to_string(),
                )
            };
        let focus = focus_local.and_then(|index| if index == 0 { None } else { Some(index - 1) });
        let source_note = if source_page > 0 {
            format!("源 {source_page}")
        } else {
            String::new()
        };
        let page_no = if source_page > 0 {
            source_page.to_string()
        } else {
            String::new()
        };
        let chapter_label = if view_chapter.trim().is_empty() {
            title.clone()
        } else {
            view_chapter
        };
        let mut header_note = if source_page > 0 {
            format!("第 {line} 行 · 第 {source_page} 页")
        } else {
            format!("第 {line} 行")
        };
        if let Some(note) = preview_note {
            header_note.push_str(" · ");
            header_note.push_str(note);
        }

        let resolve_image = |relative: &str| self.preview_image_path(draft, relative);
        let compare = if has_bilingual_pairs {
            draft.preview_compare
        } else {
            true
        };
        let book_page = render_book_page(BookPage {
            kicker,
            title,
            title_translation,
            subtitle,
            blocks: &page_blocks,
            pair_layout,
            zoom: draft.preview_zoom,
            compare,
            focus,
            source_note,
            page_no,
            generating: None,
            empty_text: if text_empty {
                Some("开始写作后，右侧会显示阅读预览。".to_string())
            } else {
                None
            },
            resolve_image,
        });
        let zoom = draft.preview_zoom;

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(PANE_BOOK_BG)
            .child(
                div()
                    .h(px(46.0))
                    .flex_shrink_0()
                    .px(px(14.0))
                    .flex()
                    .items_center()
                    .border_b_1()
                    .border_color(LINE_STRONG)
                    .child(
                        div()
                            .h_full()
                            .px(px(8.0))
                            .flex()
                            .items_center()
                            .border_b_2()
                            .border_color(GREEN)
                            .child(
                                Label::new("成书预览")
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            ),
                    )
                    .child(div().flex_1())
                    .child(
                        Label::new(header_note)
                            .pr(px(4.0))
                            .text_size(px(10.5))
                            .text_color(MUTED),
                    ),
            )
            .child(
                div()
                    .h(px(46.0))
                    .flex_shrink_0()
                    .px(px(18.0))
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .border_b_1()
                    .border_color(LINE_STRONG)
                    .bg(PANEL_BG)
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .truncate()
                            .text_size(px(11.5))
                            .text_color(MUTED)
                            .child(format!("{chapter_label} · {page_label}")),
                    )
                    .child(
                        Button::new("preview-prev-page")
                            .label("‹")
                            .compact()
                            .ghost()
                            .on_click(
                                cx.listener(|this, _, _, cx| this.draft_preview_page(-1, cx)),
                            ),
                    )
                    .child(
                        Button::new("preview-next-page")
                            .label("›")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(|this, _, _, cx| this.draft_preview_page(1, cx))),
                    )
                    .when(has_bilingual_pairs, |this| {
                        this.child(
                            toggle_pill("polish-compare", "对照", compare).on_click(
                                cx.listener(|this, _, _, cx| this.draft_toggle_compare(cx)),
                            ),
                        )
                    })
                    .child(
                        Button::new("preview-zoom-out")
                            .label("−")
                            .compact()
                            .ghost()
                            .on_click(
                                cx.listener(|this, _, _, cx| this.draft_preview_zoom(-10, cx)),
                            ),
                    )
                    .child(
                        Label::new(format!("{zoom}%"))
                            .text_size(px(11.0))
                            .text_color(MUTED),
                    )
                    .child(
                        Button::new("preview-zoom-in")
                            .label("＋")
                            .compact()
                            .ghost()
                            .on_click(
                                cx.listener(|this, _, _, cx| this.draft_preview_zoom(10, cx)),
                            ),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(22.0))
                    .flex()
                    .justify_center()
                    .child(book_page),
            )
            .into_any_element()
    }
}
