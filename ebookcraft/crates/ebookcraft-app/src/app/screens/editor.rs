//! Draft polish workbench: source text, annotations, issues, structure,
//! Markdown editor and live reading preview.

use super::super::*;
use crate::source_page::SourcePageState;
use crate::ui::preview::{self, PreviewBlock};
use gpui_kit::component::{h_resizable, resizable_panel};

struct OutlineRow {
    level: usize,
    title: String,
    offset: usize,
}

fn outline_rows(markdown: &str) -> Vec<OutlineRow> {
    let mut rows = Vec::new();
    let mut offset = 0usize;
    for line in markdown.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let hashes = trimmed.chars().take_while(|value| *value == '#').count();
        if (1..=6).contains(&hashes) && trimmed.chars().nth(hashes) == Some(' ') {
            let title = trimmed[hashes..].trim().trim_end_matches('#').trim();
            if !title.is_empty() {
                rows.push(OutlineRow {
                    level: hashes,
                    title: title.to_string(),
                    offset,
                });
            }
        }
        offset += line.len();
    }
    rows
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
        let text = draft.editor.read(cx).value().to_string();
        let cursor = draft.editor.read(cx).cursor();
        let line = text[..cursor.min(text.len())].matches('\n').count() + 1;
        let chars = text_stats(&text).chars;
        let book_path = project
            .and_then(|project| project.current_version.as_ref())
            .and_then(|version| {
                self.store
                    .as_ref()
                    .map(|store| store.version_book_path(&draft.project_id, version))
            })
            .filter(|path| path.exists());

        div()
            .size_full()
            .flex()
            .flex_col()
            .font_family("Microsoft YaHei")
            .bg(APP_BG)
            .child(self.draft_header(draft, &project_name, book_path, cx))
            .child(
                div().flex_1().min_w(px(0.0)).min_h(px(0.0)).child(
                    h_resizable("draft-panes")
                        .child(
                            resizable_panel()
                                .size(px(380.0))
                                .size_range(px(240.0)..px(620.0))
                                .child(self.draft_side_panel(draft, cx)),
                        )
                        .child(resizable_panel().child(self.draft_editor_pane(draft, cx)))
                        .child(
                            resizable_panel()
                                .size(px(420.0))
                                .size_range(px(300.0)..px(680.0))
                                .child(self.draft_preview_pane(draft, &project_name, cx)),
                        ),
                ),
            )
            .child(self.draft_footer(draft, line, chars, cx))
            .into_any_element()
    }

    fn draft_header(
        &self,
        draft: &DraftState,
        project_name: &str,
        book_path: Option<PathBuf>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let dirty = draft.dirty;
        let building = self
            .build
            .as_ref()
            .is_some_and(|build| build.project_id == draft.project_id);
        let mut actions = div()
            .flex()
            .items_center()
            .gap(px(6.0))
            .child(
                Button::new("draft-save")
                    .label("保存草稿")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.save_draft(window, cx, true);
                    })),
            )
            .child(
                Button::new("draft-version")
                    .label("保存版本")
                    .compact()
                    .secondary()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.save_draft_version(window, cx)),
                    ),
            )
            .child(
                Button::new("draft-build")
                    .label(if building {
                        "构建中…"
                    } else {
                        "构建 EPUB"
                    })
                    .compact()
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| this.start_build(window, cx))),
            );
        if let Some(path) = book_path {
            actions = actions.child(
                Button::new("draft-open-epub")
                    .label("打开 EPUB")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(move |_this, _, _, _| {
                        open_path(&path);
                    })),
            );
        }

        div()
            .h(px(64.0))
            .px(px(18.0))
            .flex()
            .items_center()
            .gap(px(14.0))
            .bg(PANEL_BG)
            .border_b_1()
            .border_color(LINE)
            .child(
                Button::new("draft-back")
                    .label("← 精修")
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, window, cx| this.close_draft(window, cx))),
            )
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .truncate()
                            .text_size(px(16.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK)
                            .child(project_name.to_string()),
                    )
                    .child(
                        div()
                            .px(px(8.0))
                            .py(px(2.0))
                            .rounded_full()
                            .bg(if dirty { AMBER_SOFT } else { GREEN_SOFT })
                            .child(
                                Label::new(if dirty {
                                    "精修中 · 自动保存"
                                } else {
                                    "精修中 · 已保存"
                                })
                                .text_size(px(10.0))
                                .text_color(if dirty {
                                    AMBER
                                } else {
                                    GREEN
                                }),
                            ),
                    ),
            )
            .child(actions)
            .into_any_element()
    }

    fn draft_side_panel(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let mut tabs = div()
            .h(px(46.0))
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
        ] {
            let selected = draft.tab == tab;
            let count = match tab {
                DraftTab::Annotations => draft.rows.len(),
                DraftTab::Issues => draft.issues.len(),
                _ => 0,
            };
            let label = if count > 0 {
                format!("{} {}", tab.label(), count)
            } else {
                tab.label().to_string()
            };
            tabs = tabs.child(
                div()
                    .id(format!("draft-tab-{}", tab.label()))
                    .h_full()
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .border_b_2()
                    .border_color(if selected { GREEN } else { PANEL_BG })
                    .on_click(cx.listener(move |this, _, _, cx| this.set_draft_tab(tab, cx)))
                    .child(
                        Label::new(label)
                            .text_size(px(12.0))
                            .font_weight(if selected {
                                FontWeight::SEMIBOLD
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(if selected { INK } else { MUTED }),
                    ),
            );
        }

        let body = match draft.tab {
            DraftTab::Source => self.draft_source_tab(draft, cx),
            DraftTab::Annotations => self.draft_annotations_tab(draft, cx),
            DraftTab::Issues => self.draft_issues_tab(draft, cx),
            DraftTab::Structure => self.draft_structure_tab(draft, cx),
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(PANEL_BG)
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
                .p(px(16.0))
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(
                    Label::new("当前版本没有源页映射")
                        .text_size(px(12.0))
                        .text_color(MUTED),
                )
                .child(
                    Label::new("Markdown 导入的项目没有 PDF 源页；PDF 项目在识别完成后会生成。")
                        .text_size(px(11.0))
                        .text_color(FAINT),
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
                            .text_size(px(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(if group_index == current_group {
                                GREEN
                            } else {
                                MUTED
                            }),
                    )
                    .child(
                        Label::new(format!("{} 段", group.blocks.len()))
                            .text_size(px(10.0))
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
                        let mut text = if raw.is_empty() {
                            format!("（{kind}段）")
                        } else {
                            raw
                        };
                        if text.chars().count() > 160 {
                            text = format!("{}…", text.chars().take(160).collect::<String>());
                        }
                        let page = map.page_label(block);
                        let meta = if block.score > 0.0 {
                            format!("第 {page} 页 · {:.0}%", block.score * 100.0)
                        } else {
                            format!("第 {page} 页")
                        };
                        let offset = block.md_start;
                        div()
                            .id(format!("source-block-{}-{}", group_index, block_index))
                            .p(px(9.0))
                            .rounded(px(8.0))
                            .bg(if selected { GREEN_SOFT } else { CARD_BG })
                            .border_1()
                            .border_color(if selected { GREEN } else { LINE })
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.goto_source_offset(offset, window, cx)
                            }))
                            .child(
                                Label::new(text)
                                    .text_size(px(11.0))
                                    .line_height(px(17.0))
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
                    .gap(px(5.0))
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
                Label::new("点击段落定位编辑器；点「查看原页」对照 PDF 原页与 bbox")
                    .text_size(px(10.0))
                    .text_color(FAINT),
            );
        if draft.source_stale || draft.dirty {
            footer = footer.child(
                Label::new(if draft.source_stale {
                    "源页映射来自历史版本，位置可能偏移"
                } else {
                    "草稿已改动，源页偏移可能过期"
                })
                .text_size(px(10.0))
                .text_color(AMBER),
            );
        }
        if let Some(error) = source_page_error {
            footer = footer.child(Label::new(error).text_size(px(10.0)).text_color(RED));
        }

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(12.0))
                    .py(px(10.0))
                    .border_b_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(3.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                Label::new(format!("原文 · 第 {current_page} 页"))
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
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
                        Label::new(format!(
                            "源页文本 · 映射 {:.1}% · {}/{} 段",
                            (map.stats.coverage * 100.0).clamp(0.0, 100.0),
                            map.stats.mapped,
                            map.stats.md_blocks
                        ))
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
                    .gap(px(12.0))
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
        let overlay = state.bbox.map(|[x0, y0, x1, y1]| {
            let x0 = x0.clamp(0.0, 1000.0);
            let y0 = y0.clamp(0.0, 1000.0);
            let x1 = x1.clamp(0.0, 1000.0);
            let y1 = y1.clamp(0.0, 1000.0);
            (
                (x0.min(x1) / 1000.0) * state.width,
                (y0.min(y1) / 1000.0) * state.height,
                ((x1 - x0).abs() / 1000.0) * state.width,
                ((y1 - y0).abs() / 1000.0) * state.height,
            )
        });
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
            if let Some((left, top, width, height)) = overlay {
                sheet = sheet.child(
                    div()
                        .absolute()
                        .left(px(left))
                        .top(px(top))
                        .w(px(width.max(2.0)))
                        .h(px(height.max(2.0)))
                        .border_2()
                        .border_color(BBOX_BORDER)
                        .bg(BBOX_FILL),
                );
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
        let hint = if state.bbox.is_some() {
            "红框为当前段落对应的 PDF bbox；可翻页查看相邻页。"
        } else {
            "当前段落没有可用的 bbox；可翻页浏览原页。"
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
                                Label::new("原页 + bbox")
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
                    .child(Label::new(hint).text_size(px(10.0)).text_color(FAINT))
                    .when(draft.source_stale || draft.dirty, |this| {
                        this.child(
                            Label::new(if draft.source_stale {
                                "源页映射来自历史版本，位置可能偏移"
                            } else {
                                "草稿已改动，源页偏移可能过期"
                            })
                            .text_size(px(10.0))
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
                let meta = if row.chapter.trim().is_empty() {
                    "未分章".to_string()
                } else if row.page > 0 {
                    format!("{} · 第 {} 页", row.chapter, row.page)
                } else {
                    row.chapter.clone()
                };
                div()
                    .id(format!("annotation-{}", row.id))
                    .p(px(9.0))
                    .rounded(px(8.0))
                    .bg(if selected { GREEN_SOFT } else { CARD_BG })
                    .border_1()
                    .border_color(if selected { GREEN } else { LINE })
                    .flex()
                    .items_start()
                    .gap(px(8.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_annotation(id.clone(), offset, window, cx)
                    }))
                    .child(Label::new(label).text_size(px(11.0)).text_color(GREEN))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .child(
                                Label::new(excerpt)
                                    .text_size(px(11.0))
                                    .line_height(px(17.0))
                                    .text_color(INK),
                            )
                            .child(Label::new(meta).text_size(px(9.0)).text_color(FAINT)),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        let actions = div()
            .px(px(10.0))
            .py(px(8.0))
            .border_b_1()
            .border_color(LINE)
            .flex()
            .items_center()
            .gap(px(4.0))
            .child(
                Button::new("insert-annotation")
                    .label("插入标注")
                    .compact()
                    .primary()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.insert_annotation(window, cx)),
                    ),
            )
            .child(
                Button::new("renumber-annotations")
                    .label("重排")
                    .compact()
                    .ghost()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.renumber_annotations(window, cx)),
                    ),
            )
            .child(
                Button::new("delete-annotation")
                    .label("删除")
                    .compact()
                    .ghost()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.delete_annotation(window, cx)),
                    ),
            )
            .child(div().flex_1())
            .child(
                Button::new("toggle-scope")
                    .label(draft.scope.label())
                    .compact()
                    .ghost()
                    .on_click(cx.listener(|this, _, _, cx| this.toggle_draft_scope(cx))),
            );

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(12.0))
                    .py(px(8.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new(format!("标注 · {}", draft.scope.label()))
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new(format!("{} 条", draft.rows.len()))
                            .text_size(px(10.0))
                            .text_color(FAINT),
                    ),
            )
            .child(actions)
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(8.0))
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .when(rows.is_empty(), |this| {
                        this.child(
                            Label::new("还没有标注。把光标放到正文，点「插入标注」。")
                                .text_size(px(11.0))
                                .text_color(FAINT),
                        )
                    })
                    .children(rows),
            )
            .child(
                div()
                    .px(px(12.0))
                    .py(px(7.0))
                    .border_t_1()
                    .border_color(LINE)
                    .child(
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
        let rows = draft
            .issues
            .iter()
            .map(|issue| {
                let offset = issue.offset;
                let message = issue.message.clone();
                let line = issue.line;
                div()
                    .id(format!("issue-{}", issue.marker_id))
                    .p(px(9.0))
                    .rounded(px(8.0))
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .items_start()
                    .gap(px(8.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_source_offset(offset, window, cx)
                    }))
                    .child(
                        div()
                            .w(px(6.0))
                            .h(px(6.0))
                            .mt(px(5.0))
                            .rounded_full()
                            .bg(AMBER),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .child(
                                Label::new(format!("第 {line} 行 · {message}"))
                                    .text_size(px(11.0))
                                    .line_height(px(17.0))
                                    .text_color(INK),
                            )
                            .child(
                                Label::new("点击定位到标注附近")
                                    .text_size(px(9.0))
                                    .text_color(FAINT),
                            ),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(12.0))
                    .py(px(10.0))
                    .border_b_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new("标注问题")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new(format!("{} 个", draft.issues.len()))
                            .text_size(px(10.0))
                            .text_color(if draft.issues.is_empty() {
                                GREEN
                            } else {
                                AMBER
                            }),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(8.0))
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .when(rows.is_empty(), |this| {
                        this.child(
                            Label::new("没有发现问题")
                                .text_size(px(11.0))
                                .text_color(GREEN),
                        )
                    })
                    .children(rows),
            )
            .into_any_element()
    }

    fn draft_structure_tab(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let text = draft.editor.read(cx).value().to_string();
        let rows = outline_rows(&text)
            .into_iter()
            .map(|row| {
                let offset = row.offset;
                div()
                    .id(format!("outline-{}", offset))
                    .pl(px(6.0 + (row.level.saturating_sub(1) * 12) as f32))
                    .pr(px(6.0))
                    .py(px(5.0))
                    .rounded(px(6.0))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.goto_source_offset(offset, window, cx)
                    }))
                    .child(
                        Label::new(format!("H{}", row.level))
                            .text_size(px(9.0))
                            .text_color(FAINT),
                    )
                    .child(
                        div().flex_1().min_w(px(0.0)).truncate().child(
                            Label::new(row.title)
                                .text_size(px(11.0))
                                .text_color(if row.level == 1 { INK } else { MUTED }),
                        ),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let count = rows.len();

        div()
            .flex_1()
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .child(
                div()
                    .px(px(12.0))
                    .py(px(10.0))
                    .border_b_1()
                    .border_color(LINE)
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new("结构")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new(format!("{count} 个标题"))
                            .text_size(px(10.0))
                            .text_color(FAINT),
                    ),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(8.0))
                    .flex()
                    .flex_col()
                    .gap(px(1.0))
                    .when(count == 0, |this| {
                        this.child(
                            Label::new("草稿里还没有 Markdown 标题")
                                .text_size(px(11.0))
                                .text_color(FAINT),
                        )
                    })
                    .children(rows),
            )
            .into_any_element()
    }

    fn draft_editor_pane(&self, draft: &DraftState, cx: &mut Context<Self>) -> AnyElement {
        let mut toolbar = div()
            .h(px(46.0))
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
            ("format-quote", "引用", MarkdownFormat::Quote),
            ("format-list", "列表", MarkdownFormat::List),
        ] {
            toolbar = toolbar.child(Button::new(id).label(label).compact().ghost().on_click(
                cx.listener(move |this, _, window, cx| this.format_draft(format, window, cx)),
            ));
        }
        toolbar = toolbar
            .child(div().w(px(1.0)).h(px(18.0)).bg(LINE).mx(px(4.0)))
            .child(
                Label::new("选中文字后套用格式")
                    .text_size(px(10.0))
                    .text_color(FAINT),
            )
            .child(div().flex_1())
            .child(Label::new("Markdown").text_size(px(10.0)).text_color(FAINT));

        div()
            .flex_1()
            .min_w(px(0.0))
            .min_h(px(0.0))
            .flex()
            .flex_col()
            .bg(CARD_BG)
            .child(toolbar)
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .child(Editor::new(&draft.editor).size_full()),
            )
            .into_any_element()
    }

    fn preview_image_path(&self, draft: &DraftState, relative: &str) -> Option<PathBuf> {
        let path = Path::new(relative);
        if path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        let mut candidates = Vec::new();
        if let (Some(store), Some(version)) = (&self.store, &draft.source_version) {
            candidates.push(store.version_dir(&draft.project_id, version).join(path));
        }
        if let Some(store) = &self.store {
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
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let text = draft.editor.read(cx).value().to_string();
        let mut blocks = preview::preview_blocks(&text);
        let mut title = project_name.to_string();
        if let Some((index, heading)) = blocks.iter().enumerate().find_map(|(index, block)| {
            if let PreviewBlock::Heading { text, .. } = block {
                Some((index, text.clone()))
            } else {
                None
            }
        }) {
            title = heading;
            blocks.remove(index);
        }
        if title.chars().count() > 32 {
            title = format!("{}…", title.chars().take(32).collect::<String>());
        }
        let rows = blocks
            .into_iter()
            .map(|block| match block {
                PreviewBlock::Heading { level, text } => Label::new(text)
                    .text_size(px(match level {
                        1 => 21.0,
                        2 => 18.0,
                        3 => 16.0,
                        _ => 14.0,
                    }))
                    .line_height(px(match level {
                        1 => 30.0,
                        2 => 27.0,
                        _ => 24.0,
                    }))
                    .font_weight(if level <= 2 {
                        FontWeight::SEMIBOLD
                    } else {
                        FontWeight::MEDIUM
                    })
                    .text_color(INK)
                    .into_any_element(),
                PreviewBlock::Paragraph(text) => Label::new(format!("　　{text}"))
                    .text_size(px(14.0))
                    .line_height(px(26.0))
                    .text_color(INK)
                    .into_any_element(),
                PreviewBlock::Quote(text) => div()
                    .border_l_2()
                    .border_color(GREEN)
                    .bg(GREEN_SOFT)
                    .px(px(10.0))
                    .py(px(7.0))
                    .child(
                        Label::new(format!("　　{text}"))
                            .text_size(px(13.0))
                            .line_height(px(23.0))
                            .text_color(MUTED),
                    )
                    .into_any_element(),
                PreviewBlock::ListItem(text) => div()
                    .flex()
                    .items_start()
                    .gap(px(6.0))
                    .child(Label::new("·").text_size(px(13.0)).text_color(GREEN))
                    .child(
                        Label::new(text)
                            .text_size(px(13.0))
                            .line_height(px(23.0))
                            .text_color(INK),
                    )
                    .into_any_element(),
                PreviewBlock::Image { alt, path } => {
                    let resolved = self.preview_image_path(draft, &path);
                    if let Some(file) = resolved {
                        img(file)
                            .w_full()
                            .max_h(px(360.0))
                            .rounded(px(6.0))
                            .object_fit(ObjectFit::Contain)
                            .with_fallback({
                                let alt = alt.clone();
                                move || image_placeholder(&alt, "")
                            })
                            .into_any_element()
                    } else {
                        image_placeholder(&alt, &path)
                    }
                }
                PreviewBlock::Formula(text) => div()
                    .w_full()
                    .p(px(10.0))
                    .rounded(px(6.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .justify_center()
                    .child(
                        Label::new(text)
                            .text_size(px(13.0))
                            .line_height(px(22.0))
                            .font_family("Cambria Math")
                            .text_center()
                            .text_color(INK),
                    )
                    .into_any_element(),
                PreviewBlock::Rule => div().h(px(1.0)).w_full().bg(LINE).into_any_element(),
                PreviewBlock::Code(text) => div()
                    .p(px(8.0))
                    .rounded(px(6.0))
                    .bg(PANEL_BG)
                    .font_family("Consolas")
                    .child(Label::new(text).text_size(px(10.0)).text_color(MUTED))
                    .into_any_element(),
            })
            .collect::<Vec<_>>();

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(PANEL_BG)
            .child(
                div()
                    .h(px(46.0))
                    .px(px(12.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(LINE)
                    .child(
                        Label::new("成书预览")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(Label::new("简化预览").text_size(px(9.0)).text_color(FAINT)),
            )
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scrollbar()
                    .p(px(16.0))
                    .child(
                        div()
                            .max_w(px(440.0))
                            .mx_auto()
                            .p(px(26.0))
                            .rounded(px(8.0))
                            .bg(CARD_BG)
                            .border_1()
                            .border_color(LINE)
                            .font_family("SimSun")
                            .text_left()
                            .flex()
                            .flex_col()
                            .gap(px(10.0))
                            .child(
                                Label::new(title)
                                    .text_size(px(21.0))
                                    .line_height(px(31.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(INK),
                            )
                            .when(rows.is_empty(), |this| {
                                this.child(
                                    Label::new("开始写作后，右侧会显示阅读预览。")
                                        .text_size(px(12.0))
                                        .text_color(FAINT),
                                )
                            })
                            .children(rows),
                    ),
            )
            .into_any_element()
    }

    fn draft_footer(
        &self,
        draft: &DraftState,
        line: usize,
        chars: usize,
        _cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .h(px(30.0))
            .px(px(14.0))
            .flex()
            .items_center()
            .justify_between()
            .bg(PANEL_BG)
            .border_t_1()
            .border_color(LINE)
            .child(
                Label::new(format!(
                    "第 {} 行 · {} 字 · {} 条标注 · {} 个问题",
                    line,
                    chars,
                    draft.rows.len(),
                    draft.issues.len()
                ))
                .text_size(px(10.0))
                .text_color(FAINT),
            )
            .child(
                Label::new(format!(
                    "Markdown · {}",
                    if draft.dirty {
                        "自动保存中"
                    } else {
                        "已保存"
                    }
                ))
                .text_size(px(10.0))
                .text_color(if draft.dirty { AMBER } else { FAINT }),
            )
            .into_any_element()
    }
}

fn image_placeholder(alt: &str, path: &str) -> AnyElement {
    div()
        .min_h(px(92.0))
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
                .text_color(FAINT),
        )
        .child(
            Label::new(alt.to_string())
                .text_size(px(11.0))
                .text_color(MUTED),
        )
        .when(!path.is_empty(), |this| {
            this.child(
                Label::new(path.to_string())
                    .text_size(px(9.0))
                    .text_color(FAINT),
            )
        })
        .into_any_element()
}
