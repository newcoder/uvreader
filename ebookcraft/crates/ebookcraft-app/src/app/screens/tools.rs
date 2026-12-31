//! Workshop toolbox: batch OCR, document conversion, standalone extraction,
//! question banks / quiz pages, image & ebook packing, and toolchain checks.

use super::super::*;
use crate::ui::components::{status_chip, toggle_pill};
use crate::ui::util::open_path;

fn tool_chip(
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

fn extension_lower(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn tool_file_title(path: &Path, prefix: &str) -> String {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("文件");
    format!("{prefix} · {name}")
}

fn tool_file_stem(path: &Path) -> String {
    path.file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("book")
        .to_string()
}

fn unique_tool_path(path: PathBuf) -> PathBuf {
    if !path.exists() {
        return path;
    }
    let parent = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("book")
        .to_string();
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_string();
    for index in 1..1000 {
        let name = if extension.is_empty() {
            format!("{stem} ({index})")
        } else {
            format!("{stem} ({index}).{extension}")
        };
        let candidate = parent.join(name);
        if !candidate.exists() {
            return candidate;
        }
    }
    path
}

fn push_tool_path(paths: &mut Vec<String>, value: &str) {
    let value = value.trim();
    if value.is_empty() || paths.iter().any(|existing| existing == value) {
        return;
    }
    let path = Path::new(value);
    if path.is_file() || path.is_dir() {
        paths.push(value.to_string());
    }
}

fn tool_result_paths(result: &serde_json::Value) -> Vec<String> {
    let mut paths = Vec::new();
    for key in ["output", "bank", "markdown", "audit", "out"] {
        if let Some(value) = result.get(key).and_then(serde_json::Value::as_str) {
            push_tool_path(&mut paths, value);
        }
    }
    for container in ["outputs", "result"] {
        if let Some(map) = result.get(container).and_then(serde_json::Value::as_object) {
            for value in map.values() {
                if let Some(text) = value.as_str() {
                    push_tool_path(&mut paths, text);
                }
            }
        }
    }
    paths
}

fn is_image_path(path: &Path) -> bool {
    matches!(
        extension_lower(path).as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tiff" | "tif" | "jp2"
    )
}

impl Home {
    pub(crate) fn toolchain_settings(&self, cx: &App) -> ToolchainSettings {
        ToolchainSettings {
            calibre_path: self.tool_calibre_input.read(cx).value().to_string(),
            docvortex_path: self.tool_docvortex_input.read(cx).value().to_string(),
            python_path: self.tool_python_input.read(cx).value().to_string(),
            ocr_sidecar_exe: self.tool_ocr_exe_input.read(cx).value().to_string(),
            ocr_sidecar_dir: self.tool_ocr_dir_input.read(cx).value().to_string(),
        }
        .normalized()
    }

    fn save_toolchain_settings(&mut self, cx: &mut Context<Self>) -> Result<(), String> {
        let Some(store) = self.store.clone() else {
            return Err("工作区不可用".to_string());
        };
        let settings = self.toolchain_settings(cx);
        store
            .save_toolchain_settings(&settings)
            .map_err(|error| error.to_string())?;
        self.notice = Some("工具链路径已保存".to_string());
        cx.notify();
        Ok(())
    }

    pub(crate) fn tool_settings_json(&self, cx: &App) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        for (key, input) in [
            ("calibrePath", &self.tool_calibre_input),
            ("docvortexPath", &self.tool_docvortex_input),
            ("ocrPython", &self.tool_python_input),
            ("docvortexPython", &self.tool_python_input),
            ("ocrSidecarExe", &self.tool_ocr_exe_input),
            ("ocrSidecarDir", &self.tool_ocr_dir_input),
        ] {
            let value = input.read(cx).value().trim().to_string();
            if !value.is_empty() {
                map.insert(key.to_string(), serde_json::Value::String(value));
            }
        }
        if !self.tool_engine_url.trim().is_empty() {
            map.insert(
                "engineUrl".to_string(),
                serde_json::Value::String(self.tool_engine_url.trim().to_string()),
            );
        }
        if !self.tool_engine_token.trim().is_empty() {
            map.insert(
                "engineToken".to_string(),
                serde_json::Value::String(self.tool_engine_token.trim().to_string()),
            );
        }
        serde_json::Value::Object(map)
    }

    fn pick_tool_files(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("选择一个或多个文件（可多选，批量处理）".into()),
        });
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| match receiver.await {
            Ok(Ok(Some(paths))) => {
                let _ = this.update_in(cx, |this, _window, cx| {
                    for path in paths {
                        if !this.tool_files.iter().any(|existing| existing == &path) {
                            this.tool_files.push(path);
                        }
                    }
                    cx.notify();
                });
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

    fn start_tool_batch(
        &mut self,
        jobs: Vec<(String, String, serde_json::Value)>,
        ai_config: Option<serde_json::Value>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if jobs.is_empty() {
            self.notice = Some("请先选择要处理的文件".to_string());
            cx.notify();
            return;
        }
        if let Some(error) = self.sidecar.error() {
            self.notice = Some(error.to_string());
            cx.notify();
            return;
        }
        let client = self.sidecar.client().clone();
        let base = now_millis();
        self.tool_submit_seq = self.tool_submit_seq.wrapping_add(1);
        let submit_seq = self.tool_submit_seq;
        self._tool_poll = None;
        self.tool_jobs.clear();
        self.tool_poll_errors = 0;
        let mut pending = Vec::with_capacity(jobs.len());
        for (index, (tool, title, payload)) in jobs.into_iter().enumerate() {
            let task_id = format!("tsk_tool_{base}_{index}");
            self.tool_jobs.push(ToolJobState {
                task_id: task_id.clone(),
                tool: tool.clone(),
                title,
                status: "queued".to_string(),
                label: "提交中".to_string(),
                message: String::new(),
                paths: Vec::new(),
            });
            pending.push((index, task_id, tool, payload));
        }
        self.notice = Some("正在提交书坊工具任务…".to_string());
        cx.notify();
        let this = cx.entity().downgrade();
        cx.spawn_in(window, async move |_this, cx| {
            let outcome = cx
                .background_executor()
                .spawn(async move {
                    if let Err(error) = client.health() {
                        return Err(format!("sidecar 不可用：{error}"));
                    }
                    let mut results = Vec::with_capacity(pending.len());
                    for (index, task_id, tool, payload) in pending {
                        let result = client
                            .submit_tool(&task_id, &tool, &payload, ai_config.as_ref())
                            .map(|_| ());
                        results.push((index, result));
                    }
                    Ok::<_, String>(results)
                })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.tool_submit_seq != submit_seq {
                    return;
                }
                match outcome {
                    Ok(results) => {
                        let mut submitted = false;
                        for (index, result) in results {
                            let Some(job) = this.tool_jobs.get_mut(index) else {
                                continue;
                            };
                            match result {
                                Ok(()) => {
                                    job.status = "queued".to_string();
                                    job.label = "排队中".to_string();
                                    submitted = true;
                                }
                                Err(error) => {
                                    job.status = "failed".to_string();
                                    job.label = "提交失败".to_string();
                                    job.message = error;
                                }
                            }
                        }
                        this.notice = Some(if submitted {
                            "已提交书坊工具任务，结果会显示在下方".to_string()
                        } else {
                            "工具任务提交失败".to_string()
                        });
                        if submitted {
                            this._tool_poll = Some(this.spawn_tool_poll(window, cx));
                        }
                    }
                    Err(error) => {
                        for job in &mut this.tool_jobs {
                            if !job.terminal() {
                                job.status = "failed".to_string();
                                job.label = "提交失败".to_string();
                                job.message = error.clone();
                            }
                        }
                        this.notice = Some(format!("工具任务提交失败：{error}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn active_tool_task_ids(&self) -> Vec<String> {
        self.tool_jobs
            .iter()
            .filter(|job| !job.terminal())
            .map(|job| job.task_id.clone())
            .collect()
    }

    fn spawn_tool_poll(&self, window: &mut Window, cx: &mut Context<Self>) -> gpui_kit::Task<()> {
        let this = cx.entity().downgrade();
        let client = self.sidecar.client().clone();
        cx.spawn_in(window, async move |_this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(500))
                    .await;
                let task_ids = this
                    .update_in(cx, |this, _window, _cx| this.active_tool_task_ids())
                    .unwrap_or_default();
                if task_ids.is_empty() {
                    break;
                }
                let request_client = client.clone();
                let results = cx
                    .background_executor()
                    .spawn(async move {
                        let mut results = Vec::with_capacity(task_ids.len());
                        for task_id in task_ids {
                            let result = request_client.build(&task_id);
                            results.push((task_id, result));
                        }
                        results
                    })
                    .await;
                let keep = this
                    .update_in(cx, |this, _window, cx| {
                        this.apply_tool_poll_results(results, cx)
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        })
    }

    fn apply_tool_poll_results(
        &mut self,
        results: Vec<(String, Result<serde_json::Value, String>)>,
        cx: &mut Context<Self>,
    ) -> bool {
        for (task_id, result) in results {
            let Some(index) = self
                .tool_jobs
                .iter()
                .position(|job| job.task_id == task_id && !job.terminal())
            else {
                continue;
            };
            match result {
                Ok(value) => {
                    self.tool_poll_errors = 0;
                    let status = value["status"].as_str().unwrap_or("running").to_string();
                    let label = value["label"].as_str().unwrap_or("").to_string();
                    if status == "done" {
                        let result = &value["result"];
                        let output = result["output"].as_str().unwrap_or("").to_string();
                        let detail = result["detail"].as_str().unwrap_or("").to_string();
                        let paths = tool_result_paths(result);
                        let engine_install = self.tool_jobs[index].tool == "engine-install";
                        {
                            let job = &mut self.tool_jobs[index];
                            job.status = "done".to_string();
                            job.label = "已完成".to_string();
                            job.message = if detail.trim().is_empty() {
                                output
                            } else {
                                detail
                            };
                            job.paths = paths;
                        }
                        if engine_install {
                            if let Some(url) = result["result"]["engineUrl"].as_str() {
                                self.tool_engine_url = url.to_string();
                            }
                            if let Some(token) = result["result"]["engineToken"].as_str() {
                                self.tool_engine_token = token.to_string();
                            }
                        }
                    } else if status == "failed" || status == "canceled" {
                        let error = value["error"]
                            .as_str()
                            .unwrap_or(if status == "canceled" {
                                "已取消"
                            } else {
                                "工具执行失败"
                            })
                            .to_string();
                        let job = &mut self.tool_jobs[index];
                        job.status = status;
                        if !label.is_empty() {
                            job.label = label;
                        }
                        job.message = error;
                    } else {
                        let job = &mut self.tool_jobs[index];
                        job.status = status;
                        if !label.is_empty() {
                            job.label = label;
                        }
                    }
                }
                Err(error) => {
                    self.tool_poll_errors = self.tool_poll_errors.saturating_add(1);
                    if self.tool_poll_errors >= 6 {
                        for job in &mut self.tool_jobs {
                            if !job.terminal() {
                                job.status = "failed".to_string();
                                job.message = format!("连接 sidecar 失败：{error}");
                            }
                        }
                        break;
                    }
                }
            }
        }
        cx.notify();
        self.tool_jobs.iter().any(|job| !job.terminal())
    }

    fn cancel_tool_jobs(&mut self, cx: &mut Context<Self>) {
        let client = self.sidecar.client().clone();
        let mut task_ids = Vec::new();
        for job in &mut self.tool_jobs {
            if !job.terminal() {
                task_ids.push(job.task_id.clone());
                job.label = "取消中".to_string();
            }
        }
        if !task_ids.is_empty() {
            cx.background_executor()
                .spawn(async move {
                    for task_id in task_ids {
                        let _ = client.cancel(&task_id);
                    }
                })
                .detach();
        }
        cx.notify();
    }

    fn start_tool_ocr(&mut self, export: bool, window: &mut Window, cx: &mut Context<Self>) {
        let settings = self.tool_settings_json(cx);
        let files: Vec<PathBuf> = self
            .tool_files
            .iter()
            .filter(|path| extension_lower(path) == "pdf")
            .cloned()
            .collect();
        if files.is_empty() {
            self.notice = Some("文字层工具需要 PDF 文件".to_string());
            cx.notify();
            return;
        }
        let tool = if export { "ocr-export" } else { "ocr-cache" };
        let label = if export {
            "导出可搜索 PDF"
        } else {
            "生成文字层"
        };
        let jobs = files
            .into_iter()
            .map(|path| {
                (
                    tool.to_string(),
                    tool_file_title(&path, label),
                    serde_json::json!({ "source": path.to_string_lossy(), "settings": settings }),
                )
            })
            .collect();
        self.start_tool_batch(jobs, None, window, cx);
    }

    fn start_tool_convert(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tool_files.is_empty() {
            self.notice = Some("请先选择要转换的文件".to_string());
            cx.notify();
            return;
        }
        let mode = self.tool_convert_mode;
        let format = self.tool_convert_format;
        if mode == ToolConvertMode::Layout && format != ConvertFormat::Pdf {
            self.notice = Some("扫描版式重建只输出 PDF，请把目标格式选为 PDF".to_string());
            cx.notify();
            return;
        }
        if mode != ToolConvertMode::Auto
            && self
                .tool_files
                .iter()
                .any(|path| extension_lower(path) != "pdf")
        {
            self.notice = Some(format!("「{}」只适用于 PDF，请移除其它文件", mode.label()));
            cx.notify();
            return;
        }
        let settings = self.tool_settings_json(cx);
        let refresh = self.tool_refresh;
        let tool = match mode {
            ToolConvertMode::Auto => "docvortex-convert",
            ToolConvertMode::Text => "text-convert",
            ToolConvertMode::Formula => "formula-convert",
            ToolConvertMode::Layout => "layout-convert",
        };
        let jobs = self
            .tool_files
            .iter()
            .map(|path| {
                let mut payload = serde_json::json!({
                    "source": path.to_string_lossy(),
                    "format": if mode == ToolConvertMode::Layout { "pdf" } else { format.code() },
                    "settings": settings,
                });
                if matches!(mode, ToolConvertMode::Auto | ToolConvertMode::Formula) {
                    payload["refresh"] = serde_json::json!(refresh);
                }
                (
                    tool.to_string(),
                    tool_file_title(path, &format!("{} → {}", mode.label(), format.label())),
                    payload,
                )
            })
            .collect();
        self.start_tool_batch(jobs, None, window, cx);
    }

    fn start_tool_extract(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tool_files.is_empty() {
            self.notice = Some("请先选择要提取的文件".to_string());
            cx.notify();
            return;
        }
        let mode = self.tool_extract_mode;
        if mode != ExtractToolMode::Auto
            && self
                .tool_files
                .iter()
                .any(|path| extension_lower(path) != "pdf")
        {
            self.notice = Some(format!("「{}」只适用于 PDF，请移除其它文件", mode.label()));
            cx.notify();
            return;
        }
        let settings = self.tool_settings_json(cx);
        let refresh = self.tool_refresh;
        let jobs = self
            .tool_files
            .iter()
            .map(|path| {
                let is_pdf = extension_lower(path) == "pdf";
                if is_pdf && mode != ExtractToolMode::Auto {
                    (
                        "extract-pdf".to_string(),
                        tool_file_title(path, "内容提取"),
                        serde_json::json!({
                            "source": path.to_string_lossy(),
                            "mode": mode.code(),
                            "settings": settings,
                            "refresh": refresh,
                        }),
                    )
                } else {
                    (
                        "extract-source".to_string(),
                        tool_file_title(path, "内容提取"),
                        serde_json::json!({
                            "source": path.to_string_lossy(),
                            "settings": settings,
                            "refresh": refresh,
                        }),
                    )
                }
            })
            .collect();
        self.start_tool_batch(jobs, None, window, cx);
    }

    fn start_tool_questions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tool_files.is_empty() {
            self.notice = Some("请先选择试卷或书稿文件".to_string());
            cx.notify();
            return;
        }
        let action = self.tool_question_action;
        let ai_config = self.ai_config_json(cx);
        if action != QuestionToolAction::Bank && ai_config.is_none() {
            self.notice = Some("答题页需要先在「设置 → AI 出版检查与翻译」配置 AI".to_string());
            cx.notify();
            return;
        }
        let settings = self.tool_settings_json(cx);
        let refresh = self.tool_refresh;
        let jobs = self
            .tool_files
            .iter()
            .map(|path| match action {
                QuestionToolAction::Bank => (
                    "questions-extract".to_string(),
                    tool_file_title(path, "题库提取"),
                    serde_json::json!({
                        "source": path.to_string_lossy(),
                        "settings": settings,
                        "refresh": refresh,
                    }),
                ),
                QuestionToolAction::QuizAi | QuestionToolAction::QuizPlain => {
                    let plain = action == QuestionToolAction::QuizPlain;
                    let stem = tool_file_stem(path);
                    let suffix = if plain {
                        "普通答题页.html"
                    } else {
                        "AI答题页.html"
                    };
                    let out = unique_tool_path(path.with_file_name(format!("{stem}.{suffix}")));
                    (
                        "quiz-llm-export".to_string(),
                        tool_file_title(
                            path,
                            if plain {
                                "普通答题页"
                            } else {
                                "AI 答题页"
                            },
                        ),
                        serde_json::json!({
                            "source": path.to_string_lossy(),
                            "out": out.to_string_lossy(),
                            "plain": plain,
                            "settings": settings,
                            "refresh": refresh,
                        }),
                    )
                }
            })
            .collect();
        self.start_tool_batch(jobs, ai_config, window, cx);
    }

    fn start_tool_images(
        &mut self,
        target: ImageBookTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let images: Vec<PathBuf> = self
            .tool_files
            .iter()
            .filter(|path| is_image_path(path))
            .cloned()
            .collect();
        if images.is_empty() {
            self.notice = Some("请选择图片（PNG / JPG / WebP / GIF / BMP / TIFF 等）".to_string());
            cx.notify();
            return;
        }
        let settings = self.tool_settings_json(cx);
        let paths: Vec<String> = images
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect();
        let (tool, payload, title) = match target {
            ImageBookTarget::Pdf => (
                "images-pdf",
                serde_json::json!({ "images": paths, "settings": settings }),
                format!("图片打包 → PDF（{} 张）", images.len()),
            ),
            ImageBookTarget::Cbz | ImageBookTarget::Epub => (
                "images-cbz",
                serde_json::json!({
                    "images": paths,
                    "format": target.code(),
                    "settings": settings,
                }),
                format!("图片打包 → {}（{} 张）", target.label(), images.len()),
            ),
        };
        self.start_tool_batch(vec![(tool.to_string(), title, payload)], None, window, cx);
    }

    fn start_tool_ebook_convert(
        &mut self,
        target: EbookConvertTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.tool_files.is_empty() {
            self.notice = Some("请先选择 EPUB / MOBI / AZW3 / KFX 文件".to_string());
            cx.notify();
            return;
        }
        if self.tool_files.iter().any(|path| {
            !matches!(
                extension_lower(path).as_str(),
                "epub" | "mobi" | "azw3" | "kfx"
            )
        }) {
            self.notice = Some("电子书互转支持 EPUB / MOBI / AZW3 / KFX 源文件".to_string());
            cx.notify();
            return;
        }
        let settings = self.tool_settings_json(cx);
        let jobs = self
            .tool_files
            .iter()
            .map(|path| {
                let out = unique_tool_path(path.with_file_name(format!(
                    "{}.{}",
                    tool_file_stem(path),
                    target.code()
                )));
                (
                    "ebook-convert".to_string(),
                    tool_file_title(path, &format!("电子书转 {}", target.label())),
                    serde_json::json!({
                        "source": path.to_string_lossy(),
                        "format": target.code(),
                        "out": out.to_string_lossy(),
                        "settings": settings,
                    }),
                )
            })
            .collect();
        self.start_tool_batch(jobs, None, window, cx);
    }

    fn start_tool_epub_check(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let files: Vec<PathBuf> = self
            .tool_files
            .iter()
            .filter(|path| extension_lower(path) == "epub")
            .cloned()
            .collect();
        if files.is_empty() {
            self.notice = Some("EPUB 体检需要 .epub 文件".to_string());
            cx.notify();
            return;
        }
        let jobs = files
            .into_iter()
            .map(|path| {
                (
                    "epub-check".to_string(),
                    tool_file_title(&path, "EPUB 体检"),
                    serde_json::json!({ "source": path.to_string_lossy() }),
                )
            })
            .collect();
        self.start_tool_batch(jobs, None, window, cx);
    }

    fn start_tool_probes(
        &mut self,
        specs: &[(&str, &str)],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let settings = self.tool_settings_json(cx);
        let jobs = specs
            .iter()
            .map(|(tool, title)| {
                (
                    (*tool).to_string(),
                    (*title).to_string(),
                    serde_json::json!({ "settings": settings }),
                )
            })
            .collect();
        self.start_tool_batch(jobs, None, window, cx);
    }

    fn start_engine_component(
        &mut self,
        action: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let settings = self.tool_settings_json(cx);
        let title = if action == "remove" {
            "移除引擎 DocVortex 组件"
        } else {
            "安装 DocVortex 到书坊引擎"
        };
        self.start_tool_batch(
            vec![(
                "engine-component".to_string(),
                title.to_string(),
                serde_json::json!({
                    "name": "docvortex",
                    "action": action,
                    "settings": settings,
                }),
            )],
            None,
            window,
            cx,
        );
    }

    fn tools_files_card(&self, hint: &str, cx: &mut Context<Self>) -> AnyElement {
        let mut files = div().flex().flex_col().gap(px(4.0));
        if self.tool_files.is_empty() {
            files = files.child(
                Label::new(hint.to_string())
                    .text_size(px(11.0))
                    .text_color(FAINT),
            );
        }
        for (index, path) in self.tool_files.iter().enumerate().take(60) {
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("文件")
                .to_string();
            let parent = path
                .parent()
                .map(|value| value.display().to_string())
                .unwrap_or_default();
            files = files.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .px(px(8.0))
                    .py(px(5.0))
                    .rounded(px(7.0))
                    .bg(CARD_BG)
                    .border_1()
                    .border_color(LINE)
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .child(Label::new(name).text_size(px(11.5)).text_color(INK))
                            .child(Label::new(parent).text_size(px(9.5)).text_color(FAINT)),
                    )
                    .child(
                        Button::new(format!("tool-file-remove-{index}"))
                            .label("移除")
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if index < this.tool_files.len() {
                                    this.tool_files.remove(index);
                                    cx.notify();
                                }
                            })),
                    ),
            );
        }
        if self.tool_files.len() > 60 {
            files = files.child(
                Label::new(format!(
                    "还有 {} 个文件未展开显示…",
                    self.tool_files.len() - 60
                ))
                .text_size(px(10.0))
                .text_color(FAINT),
            );
        }
        div()
            .p(px(14.0))
            .rounded(px(12.0))
            .bg(PANEL_BG)
            .border_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        Label::new(format!("已选文件 · {}", self.tool_files.len()))
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                Button::new("tool-pick-files")
                                    .label("选择文件…")
                                    .compact()
                                    .secondary()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.pick_tool_files(window, cx)
                                    })),
                            )
                            .when(!self.tool_files.is_empty(), |this| {
                                this.child(
                                    Button::new("tool-clear-files")
                                        .label("清空")
                                        .compact()
                                        .ghost()
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.tool_files.clear();
                                            cx.notify();
                                        })),
                                )
                            }),
                    ),
            )
            .child(files)
            .into_any_element()
    }

    fn tools_jobs_card(&self, cx: &mut Context<Self>) -> AnyElement {
        let active = self.tool_jobs.iter().any(|job| !job.terminal());
        let mut list = div().flex().flex_col().gap(px(8.0));
        if self.tool_jobs.is_empty() {
            list = list.child(
                Label::new("尚未运行工具任务")
                    .text_size(px(11.0))
                    .text_color(FAINT),
            );
        }
        for (index, job) in self.tool_jobs.iter().enumerate() {
            let (fg, bg, status_label) = match job.status.as_str() {
                "done" => (GREEN, GREEN_SOFT, "完成"),
                "failed" => (RED, RED_SOFT, "失败"),
                "canceled" => (FAINT, ACTIVE_BG, "已取消"),
                "queued" => (AMBER, AMBER_SOFT, "排队中"),
                _ => (AMBER, AMBER_SOFT, "执行中"),
            };
            let message = if job.message.trim().is_empty() {
                job.label.clone()
            } else {
                job.message.clone()
            };
            let mut row = div()
                .p(px(10.0))
                .rounded(px(9.0))
                .bg(CARD_BG)
                .border_1()
                .border_color(LINE)
                .flex()
                .flex_col()
                .gap(px(4.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .child(status_chip(status_label, fg, bg))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.0))
                                .truncate()
                                .text_size(px(11.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(INK)
                                .child(job.title.clone()),
                        )
                        .child(
                            Label::new(job.tool.clone())
                                .text_size(px(9.5))
                                .text_color(FAINT),
                        ),
                )
                .child(
                    Label::new(message)
                        .text_size(px(11.0))
                        .line_height(px(17.0))
                        .text_color(if job.status == "failed" { RED } else { MUTED }),
                );
            if !job.paths.is_empty() {
                let mut buttons = Vec::new();
                for (path_index, path) in job.paths.iter().enumerate().take(8) {
                    let target = PathBuf::from(path);
                    let name = target
                        .file_name()
                        .and_then(|value| value.to_str())
                        .unwrap_or("输出")
                        .to_string();
                    buttons.push(
                        Button::new(format!("tool-open-{index}-{path_index}"))
                            .label(format!("打开 {name}"))
                            .compact()
                            .ghost()
                            .on_click(cx.listener(move |_this, _, _, _| {
                                open_path(&target);
                            }))
                            .into_any_element(),
                    );
                }
                row = row.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap(px(6.0))
                        .children(buttons),
                );
            }
            list = list.child(row);
        }
        div()
            .p(px(14.0))
            .rounded(px(12.0))
            .bg(PANEL_BG)
            .border_1()
            .border_color(LINE)
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        Label::new("任务结果")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .when(active, |this| {
                        this.child(
                            Button::new("tool-cancel")
                                .label("取消运行中的任务")
                                .compact()
                                .ghost()
                                .on_click(cx.listener(|this, _, _, cx| this.cancel_tool_jobs(cx))),
                        )
                    }),
            )
            .child(list)
            .into_any_element()
    }

    fn tools_ocr_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new(
                    "为扫描 PDF 生成 OCR 文字层缓存，或导出插入真文字层的 <源名>.uvtext.pdf（原件不改）。需要书坊引擎内置 OCR，或在「工具链」里配置 OCR 程序 / pdf_tool 目录。",
                )
                .text_size(px(11.5))
                .line_height(px(18.0))
                .text_color(MUTED),
            )
            .child(self.tools_files_card("选择 PDF 文件（可多选批量处理）", cx))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        Button::new("tool-ocr-export")
                            .label("导出可搜索 PDF")
                            .primary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.start_tool_ocr(true, window, cx)
                            })),
                    )
                    .child(
                        Button::new("tool-ocr-cache")
                            .label("生成文字层缓存")
                            .secondary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.start_tool_ocr(false, window, cx)
                            })),
                    )
                    .child(
                        Label::new("可搜索 PDF 默认输出到源文件旁")
                            .text_size(px(10.5))
                            .text_color(FAINT),
                    ),
            )
            .into_any_element()
    }

    fn tools_convert_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut modes = div().flex().flex_wrap().items_center().gap(px(5.0));
        for mode in [
            ToolConvertMode::Auto,
            ToolConvertMode::Text,
            ToolConvertMode::Formula,
            ToolConvertMode::Layout,
        ] {
            modes = modes.child(
                tool_chip(
                    format!("tool-convert-mode-{}", mode.label()),
                    mode.label(),
                    self.tool_convert_mode == mode,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.tool_convert_mode = mode;
                    if mode == ToolConvertMode::Layout {
                        this.tool_convert_format = ConvertFormat::Pdf;
                    }
                    cx.notify();
                })),
            );
        }
        let mut formats = div().flex().flex_wrap().items_center().gap(px(5.0));
        for format in ConvertFormat::ALL {
            formats = formats.child(
                tool_chip(
                    format!("tool-convert-format-{}", format.label()),
                    format.label(),
                    self.tool_convert_format == format,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.tool_convert_format = format;
                    cx.notify();
                })),
            );
        }
        let refresh = self.tool_refresh;
        let hint = match self.tool_convert_mode {
            ToolConvertMode::Auto => {
                "通用文档互转（DocVortex / 书坊引擎）：Office / ODF / OFD / HTML / EPUB / PDF 等 → Markdown / HTML / LaTeX / DOCX / PDF。PDF 转 Markdown 在 DocVortex 不可用时会回退到本地文本层。"
            }
            ToolConvertMode::Text => {
                "PDF 文本型快速转换：本地 PyMuPDF 取文本（先清理页眉页脚 / 页码 / 水印），不跑 OCR；Markdown 直接生成，其它格式交给 DocVortex。"
            }
            ToolConvertMode::Formula => {
                "PDF 公式优先：MinerU 提取 LaTeX → DocVortex 输出带真公式的 DOCX / HTML / PDF。需要 MinerU 凭据、本地 MinerU 或书坊引擎。"
            }
            ToolConvertMode::Layout => {
                "扫描版式重建：MinerU 版面 + RapidOCR 行框，在原页面位上擦除重绘文字，保留图片与版式；只输出 PDF，需要新版书坊引擎。"
            }
        };
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new(hint)
                    .text_size(px(11.5))
                    .line_height(px(18.0))
                    .text_color(MUTED),
            )
            .child(self.tools_files_card(
                "选择要转换的文件（可多选；文本型 / 公式 / 版式仅支持 PDF）",
                cx,
            ))
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .items_start()
                            .gap(px(8.0))
                            .child(div().w(px(64.0)).flex_shrink_0().pt(px(5.0)).child(
                                Label::new("处理方式").text_size(px(11.0)).text_color(MUTED),
                            ))
                            .child(modes),
                    )
                    .child(
                        div()
                            .flex()
                            .items_start()
                            .gap(px(8.0))
                            .child(div().w(px(64.0)).flex_shrink_0().pt(px(5.0)).child(
                                Label::new("目标格式").text_size(px(11.0)).text_color(MUTED),
                            ))
                            .child(formats),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div().w(px(64.0)).flex_shrink_0().child(
                                    Label::new("缓存").text_size(px(11.0)).text_color(MUTED),
                                ),
                            )
                            .child(
                                toggle_pill("tool-convert-refresh", "忽略缓存重新提取", refresh)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.tool_refresh = !this.tool_refresh;
                                        cx.notify();
                                    })),
                            ),
                    ),
            )
            .child(
                Button::new("tool-convert-start")
                    .label("开始转换")
                    .primary()
                    .on_click(
                        cx.listener(|this, _, window, cx| this.start_tool_convert(window, cx)),
                    ),
            )
            .into_any_element()
    }

    fn tools_extract_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut modes = div().flex().flex_wrap().items_center().gap(px(5.0));
        for mode in [
            ExtractToolMode::Auto,
            ExtractToolMode::Text,
            ExtractToolMode::Vision,
            ExtractToolMode::Mineru,
        ] {
            modes = modes.child(
                tool_chip(
                    format!("tool-extract-mode-{}", mode.label()),
                    mode.label(),
                    self.tool_extract_mode == mode,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.tool_extract_mode = mode;
                    cx.notify();
                })),
            );
        }
        let refresh = self.tool_refresh;
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new(
                    "独立内容提取：支持 PDF / EPUB / DOCX / Office / OFD / HTML / 图片 / Markdown / TXT，产物写在源文件旁（<源名>.md / .html / .audit.json + <源名>.assets/）。数字 PDF、EPUB、DOCX、图片离线可用；Office/HTML/OFD 与扫描 PDF 回退到 DocVortex / MinerU 引擎。",
                )
                .text_size(px(11.5))
                .line_height(px(18.0))
                .text_color(MUTED),
            )
            .child(self.tools_files_card("选择要提取内容的文件（可多选）", cx))
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .items_start()
                            .gap(px(8.0))
                            .child(
                                div().w(px(64.0)).flex_shrink_0().pt(px(5.0)).child(
                                    Label::new("解析方式")
                                        .text_size(px(11.0))
                                        .text_color(MUTED),
                                ),
                            )
                            .child(modes),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div().w(px(64.0)).flex_shrink_0().child(
                                    Label::new("缓存")
                                        .text_size(px(11.0))
                                        .text_color(MUTED),
                                ),
                            )
                            .child(
                                toggle_pill(
                                    "tool-extract-refresh",
                                    "忽略缓存重新提取",
                                    refresh,
                                )
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.tool_refresh = !this.tool_refresh;
                                    cx.notify();
                                })),
                            ),
                    ),
            )
            .child(
                Button::new("tool-extract-start")
                    .label("开始提取")
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.start_tool_extract(window, cx)
                    })),
            )
            .into_any_element()
    }

    fn tools_questions_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut actions = div().flex().flex_wrap().items_center().gap(px(5.0));
        for action in [
            QuestionToolAction::Bank,
            QuestionToolAction::QuizAi,
            QuestionToolAction::QuizPlain,
        ] {
            actions = actions.child(
                tool_chip(
                    format!("tool-question-action-{}", action.label()),
                    action.label(),
                    self.tool_question_action == action,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.tool_question_action = action;
                    cx.notify();
                })),
            );
        }
        let refresh = self.tool_refresh;
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new(
                    "题库提取：LLM 优先解析并校验题目/选项/答案/解析，未配置或校验失败时回退规则解析，输出 <源名>_questions.json / _questions.md / _audit.json 并复制题目图片资源。答题页由 AI 排版为单文件 HTML（需要配置 AI）：普通答题页不带答案、交卷后 AI 判分；AI 答题页带答案、交卷后本地判分。",
                )
                .text_size(px(11.5))
                .line_height(px(18.0))
                .text_color(MUTED),
            )
            .child(self.tools_files_card(
                "选择试卷 / 书稿文件（PDF / DOCX / EPUB / 图片 / Markdown / TXT 等，可多选）",
                cx,
            ))
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .items_start()
                            .gap(px(8.0))
                            .child(
                                div().w(px(64.0)).flex_shrink_0().pt(px(5.0)).child(
                                    Label::new("任务")
                                        .text_size(px(11.0))
                                        .text_color(MUTED),
                                ),
                            )
                            .child(actions),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div().w(px(64.0)).flex_shrink_0().child(
                                    Label::new("缓存")
                                        .text_size(px(11.0))
                                        .text_color(MUTED),
                                ),
                            )
                            .child(
                                toggle_pill(
                                    "tool-questions-refresh",
                                    "忽略缓存重新提取",
                                    refresh,
                                )
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.tool_refresh = !this.tool_refresh;
                                    cx.notify();
                                })),
                            ),
                    ),
            )
            .child(
                Button::new("tool-questions-start")
                    .label("开始处理")
                    .primary()
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.start_tool_questions(window, cx)
                    })),
            )
            .into_any_element()
    }

    fn tools_books_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut image_targets = div().flex().flex_wrap().items_center().gap(px(5.0));
        for target in [
            ImageBookTarget::Cbz,
            ImageBookTarget::Epub,
            ImageBookTarget::Pdf,
        ] {
            image_targets = image_targets.child(
                tool_chip(
                    format!("tool-image-target-{}", target.label()),
                    target.label(),
                    self.tool_image_target == target,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.tool_image_target = target;
                    cx.notify();
                })),
            );
        }
        let mut ebook_targets = div().flex().flex_wrap().items_center().gap(px(5.0));
        for target in [
            EbookConvertTarget::Azw3,
            EbookConvertTarget::Mobi,
            EbookConvertTarget::Kfx,
        ] {
            ebook_targets = ebook_targets.child(
                tool_chip(
                    format!("tool-ebook-target-{}", target.label()),
                    target.label(),
                    self.tool_ebook_target == target,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.tool_ebook_target = target;
                    cx.notify();
                })),
            );
        }
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new(
                    "图片打包（CBZ / EPUB / PDF）、电子书互转（AZW3 / MOBI / KFX）与 EPUB 体检。CBZ 直接打包；EPUB / AZW3 / MOBI 需要 Calibre（或书坊引擎），KFX 需要 boko（引擎配置或本机）；EPUB 体检复用 UV Reader 的 check-epub，离线可用。",
                )
                .text_size(px(11.5))
                .line_height(px(18.0))
                .text_color(MUTED),
            )
            .child(self.tools_files_card(
                "图片打包选图片（可多选，按文件名自然排序）；电子书互转选 EPUB / MOBI / AZW3 / KFX；EPUB 体检选 .epub",
                cx,
            ))
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("图片打包")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(image_targets)
                    .child(
                        Label::new("输出到第一张图片所在目录的上级目录；同名自动加序号")
                            .text_size(px(10.5))
                            .text_color(FAINT),
                    )
                    .child(
                        Button::new("tool-images-start")
                            .label("打包图片")
                            .secondary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                let target = this.tool_image_target;
                                this.start_tool_images(target, window, cx)
                            })),
                    ),
            )
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("电子书互转")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(ebook_targets)
                    .child(
                        Label::new("输出到源文件旁，同名目标自动加序号")
                            .text_size(px(10.5))
                            .text_color(FAINT),
                    )
                    .child(
                        Button::new("tool-ebook-start")
                            .label("转换电子书")
                            .secondary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                let target = this.tool_ebook_target;
                                this.start_tool_ebook_convert(target, window, cx)
                            })),
                    ),
            )
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("EPUB 体检")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new("检查章节、图片、MathML/未渲染公式、目录层级、脚注双向链接与内部链接；完整报告写到源文件旁 <源名>.check.json，离线可用。")
                            .text_size(px(10.5))
                            .line_height(px(16.0))
                            .text_color(FAINT),
                    )
                    .child(
                        Button::new("tool-epub-check-start")
                            .label("体检 EPUB")
                            .secondary()
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.start_tool_epub_check(window, cx)
                            })),
                    ),
            )
            .into_any_element()
    }

    fn tools_chain_panel(&self, cx: &mut Context<Self>) -> AnyElement {
        let chain_row = |label: &'static str, input: &Entity<InputState>| -> AnyElement {
            div()
                .flex()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .w(px(96.0))
                        .flex_shrink_0()
                        .child(Label::new(label).text_size(px(11.5)).text_color(MUTED)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .child(Input::new(input).w_full()),
                )
                .into_any_element()
        };
        let engine_note = if self.tool_engine_url.trim().is_empty() {
            "当前沿用环境变量 / 默认引擎地址（QBR_ENGINE_URL，默认 http://127.0.0.1:8760）"
                .to_string()
        } else {
            format!(
                "本次运行已切换到引擎 {}（令牌保存在内存，重启前项目构建仍用原环境变量）",
                self.tool_engine_url
            )
        };
        div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                Label::new(
                    "工具链路径保存在工作区的 toolchain.json（只存路径，不保存令牌 / API Key）。引擎地址与令牌继续来自 QBR_ENGINE_URL / QBR_ENGINE_TOKEN 或下面的安装结果。",
                )
                .text_size(px(11.5))
                .line_height(px(18.0))
                .text_color(MUTED),
            )
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("外部工具路径")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(chain_row("Calibre", &self.tool_calibre_input))
                    .child(chain_row("DocVortex", &self.tool_docvortex_input))
                    .child(chain_row("Python", &self.tool_python_input))
                    .child(chain_row("OCR 程序", &self.tool_ocr_exe_input))
                    .child(chain_row("pdf_tool 目录", &self.tool_ocr_dir_input))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                Button::new("tool-chain-save")
                                    .label("保存工具链设置")
                                    .compact()
                                    .secondary()
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        if let Err(error) = this.save_toolchain_settings(cx) {
                                            this.notice =
                                                Some(format!("保存工具链设置失败：{error}"));
                                            cx.notify();
                                        }
                                    })),
                            )
                            .child(
                                Label::new("留空自动探测；引擎内置 Python / pdf_tool 会优先使用")
                                    .text_size(px(10.5))
                                    .text_color(FAINT),
                            ),
                    ),
            )
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("环境检测")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                Button::new("tool-probe-all")
                                    .label("检测全部")
                                    .compact()
                                    .primary()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[
                                                ("engine-health", "检测书坊引擎"),
                                                ("ocr-probe", "检测 OCR 文字层"),
                                                ("docvortex-probe", "检测 DocVortex"),
                                                ("extract-probe", "检测提取链路"),
                                                ("calibre-probe", "检测 Calibre"),
                                                ("formula-probe", "检测 MinerU / 公式"),
                                            ],
                                            window,
                                            cx,
                                        )
                                    })),
                            )
                            .child(
                                Button::new("tool-probe-engine")
                                    .label("检测引擎")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[("engine-health", "检测书坊引擎")],
                                            window,
                                            cx,
                                        )
                                    })),
                            )
                            .child(
                                Button::new("tool-probe-ocr")
                                    .label("检测 OCR")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[("ocr-probe", "检测 OCR 文字层")],
                                            window,
                                            cx,
                                        )
                                    })),
                            )
                            .child(
                                Button::new("tool-probe-docvortex")
                                    .label("检测 DocVortex")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[("docvortex-probe", "检测 DocVortex")],
                                            window,
                                            cx,
                                        )
                                    })),
                            )
                            .child(
                                Button::new("tool-probe-extract")
                                    .label("检测提取")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[("extract-probe", "检测提取链路")],
                                            window,
                                            cx,
                                        )
                                    })),
                            )
                            .child(
                                Button::new("tool-probe-calibre")
                                    .label("检测 Calibre")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[("calibre-probe", "检测 Calibre")],
                                            window,
                                            cx,
                                        )
                                    })),
                            )
                            .child(
                                Button::new("tool-probe-formula")
                                    .label("检测公式链路")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[("formula-probe", "检测 MinerU / 公式")],
                                            window,
                                            cx,
                                        )
                                    })),
                            ),
                    )
                    .child(
                        Label::new(engine_note)
                            .text_size(px(10.5))
                            .line_height(px(16.0))
                            .text_color(FAINT),
                    ),
            )
            .child(
                div()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(PANEL_BG)
                    .border_1()
                    .border_color(LINE)
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        Label::new("书坊引擎维护")
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                Button::new("tool-engine-install")
                                    .label("安装 / 更新书坊引擎")
                                    .compact()
                                    .secondary()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_tool_probes(
                                            &[("engine-install", "安装 / 更新书坊引擎")],
                                            window,
                                            cx,
                                        )
                                    })),
                            )
                            .child(
                                Button::new("tool-component-install")
                                    .label("安装 DocVortex 到引擎")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_engine_component("install", window, cx)
                                    })),
                            )
                            .child(
                                Button::new("tool-component-remove")
                                    .label("移除引擎 DocVortex")
                                    .compact()
                                    .ghost()
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.start_engine_component("remove", window, cx)
                                    })),
                            ),
                    )
                    .child(
                        Label::new(
                            "安装引擎会从 GitHub Releases 下载（或使用 UV Reader 引擎缓存）；安装完成后本次运行的工具任务可直接使用新引擎，重启应用后项目构建也会使用新环境变量。",
                        )
                        .text_size(px(10.5))
                        .line_height(px(16.0))
                        .text_color(FAINT),
                    ),
            )
            .into_any_element()
    }

    pub(crate) fn tools_screen(&self, cx: &mut Context<Self>) -> AnyElement {
        let mut tabs = div().flex().flex_wrap().items_center().gap(px(4.0));
        for panel in ToolPanel::ALL {
            let selected = self.tool_panel == panel;
            tabs = tabs.child(
                div()
                    .id(format!("tool-tab-{}", panel.label()))
                    .px(px(12.0))
                    .py(px(7.0))
                    .rounded(px(9.0))
                    .bg(if selected { ACTIVE_BG } else { PANEL_BG })
                    .border_1()
                    .border_color(if selected { LINE_STRONG } else { LINE })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.tool_panel = panel;
                        this.tool_files.clear();
                        cx.notify();
                    }))
                    .child(
                        Label::new(panel.label())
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
        let panel = match self.tool_panel {
            ToolPanel::Ocr => self.tools_ocr_panel(cx),
            ToolPanel::Convert => self.tools_convert_panel(cx),
            ToolPanel::Extract => self.tools_extract_panel(cx),
            ToolPanel::Questions => self.tools_questions_panel(cx),
            ToolPanel::Books => self.tools_books_panel(cx),
            ToolPanel::Chain => self.tools_chain_panel(cx),
        };
        let notice = self.notice.clone();
        let body = div()
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scrollbar()
            .px(px(40.0))
            .py(px(24.0))
            .flex()
            .flex_col()
            .gap(px(14.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        Label::new("书坊工具箱")
                            .text_size(px(22.0))
                            .line_height(px(30.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(INK),
                    )
                    .child(
                        Label::new(
                            "复用 UV Reader 书坊能力：OCR 文字层与可搜索 PDF、文档互转、独立内容提取、题库与答题页、图片打包与电子书互转、工具链检测。任务串行执行，支持多文件批量提交。",
                        )
                        .text_size(px(12.0))
                        .line_height(px(18.0))
                        .text_color(MUTED),
                    ),
            )
            .child(tabs)
            .when_some(notice, |this, notice| {
                let failed = notice.contains("失败") || notice.contains("不可用");
                this.child(
                    div()
                        .p(px(10.0))
                        .rounded(px(10.0))
                        .bg(if failed { RED_SOFT } else { GREEN_SOFT })
                        .border_1()
                        .border_color(if failed { RED_LINE } else { GREEN_LINE })
                        .child(
                            Label::new(notice)
                                .text_size(px(11.5))
                                .text_color(if failed { RED } else { GREEN }),
                        ),
                )
            })
            .child(panel)
            .child(self.tools_jobs_card(cx));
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
