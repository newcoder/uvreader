//! Background PDF page renderer for the source-page viewer.
//!
//! Rendering runs on a worker thread with hayro so the GPUI thread never blocks.
//! Pages are rendered at 2x scale into a per-session cache directory; only the
//! most recent five pages stay on disk (LRU), and the worker removes its cache
//! files when its request channel is dropped.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Instant;

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};

pub(crate) const SOURCE_PAGE_WIDTH: f32 = 340.0;
const PAGE_LRU_LIMIT: usize = 5;
const RENDER_SCALE: f32 = 2.0;

static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

pub(crate) struct PageRenderRequest {
    pub id: u64,
    pub page: usize,
}

struct WorkerPage {
    path: PathBuf,
    width: f32,
    height: f32,
    render_ms: u128,
    png_kb: usize,
}

pub(crate) enum PageRenderResult {
    Ready {
        pages: usize,
    },
    Rendered {
        id: u64,
        page: usize,
        path: PathBuf,
        width: f32,
        height: f32,
        render_ms: u128,
        png_kb: usize,
        cached: bool,
    },
    Error {
        id: u64,
        message: String,
    },
}

pub(crate) struct SourcePageState {
    pub page_index: usize,
    pub page_count: usize,
    pub pending: Option<u64>,
    request_id: u64,
    pub bbox: Option<[f32; 4]>,
    pub image_path: PathBuf,
    pub width: f32,
    pub height: f32,
    pub status: String,
    tx: Sender<PageRenderRequest>,
    rx: Receiver<PageRenderResult>,
}

impl SourcePageState {
    pub(crate) fn open(
        pdf_path: PathBuf,
        cache_root: &Path,
        page_index: usize,
        bbox: Option<[f32; 4]>,
    ) -> Self {
        let (tx, rx) = mpsc::channel();
        let (result_tx, result_rx) = mpsc::channel();
        let session = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
        let cache_dir = cache_root.join(format!("page-session-{}-{session}", std::process::id()));
        start_page_worker(
            pdf_path.to_string_lossy().into_owned(),
            cache_dir,
            result_tx,
            rx,
        );
        let state = Self {
            page_index,
            page_count: 0,
            pending: Some(1),
            request_id: 1,
            bbox,
            image_path: PathBuf::new(),
            width: SOURCE_PAGE_WIDTH,
            height: SOURCE_PAGE_WIDTH,
            status: "加载 PDF…".to_string(),
            tx,
            rx: result_rx,
        };
        let _ = state.tx.send(PageRenderRequest {
            id: 1,
            page: page_index,
        });
        state
    }

    pub(crate) fn apply(&mut self, result: PageRenderResult) {
        match result {
            PageRenderResult::Ready { pages } => {
                self.page_count = pages;
                if pages == 0 {
                    self.pending = None;
                    self.status = "PDF 没有页面".to_string();
                }
            }
            PageRenderResult::Rendered {
                id,
                page,
                path,
                width,
                height,
                render_ms,
                png_kb,
                cached,
            } => {
                if self.pending != Some(id) {
                    return;
                }
                self.page_index = page;
                self.image_path = path;
                self.width = SOURCE_PAGE_WIDTH;
                self.height = if width > 0.0 && height > 0.0 {
                    SOURCE_PAGE_WIDTH * height / width
                } else {
                    SOURCE_PAGE_WIDTH
                };
                self.pending = None;
                self.status = if cached {
                    format!("第 {} / {} 页 · 缓存命中", page + 1, self.page_count)
                } else {
                    format!(
                        "第 {} / {} 页 · 渲染 {}ms · {}KB",
                        page + 1,
                        self.page_count,
                        render_ms,
                        png_kb
                    )
                };
            }
            PageRenderResult::Error { id, message } => {
                if self.pending == Some(id) || id == 0 {
                    self.pending = None;
                    self.status = message;
                }
            }
        }
    }

    pub(crate) fn drain(&mut self) -> bool {
        let mut changed = false;
        while let Ok(result) = self.rx.try_recv() {
            self.apply(result);
            changed = true;
        }
        changed
    }

    pub(crate) fn has_image(&self) -> bool {
        self.image_path.is_file()
    }

    pub(crate) fn request_page(&mut self, page: usize, bbox: Option<[f32; 4]>) {
        // Live extraction previews can request a page before the worker's
        // initial `Ready` result has reported the document page count.
        let next = if self.page_count > 0 {
            page.min(self.page_count.saturating_sub(1))
        } else {
            page
        };
        self.request_id = self.request_id.saturating_add(1);
        let id = self.request_id;
        self.page_index = next;
        self.bbox = bbox;
        self.pending = Some(id);
        self.status = "渲染中…".to_string();
        let _ = self.tx.send(PageRenderRequest { id, page: next });
    }
}

pub(crate) fn pdf_page_count(path: &Path) -> Option<usize> {
    let bytes = fs::read(path).ok()?;
    let pdf = Pdf::new(bytes).ok()?;
    Some(pdf.pages().len())
}

fn start_page_worker(
    pdf_path: String,
    cache_dir: PathBuf,
    tx: Sender<PageRenderResult>,
    rx: Receiver<PageRenderRequest>,
) {
    std::thread::spawn(move || {
        let bytes = match fs::read(&pdf_path) {
            Ok(bytes) => bytes,
            Err(error) => {
                let _ = tx.send(PageRenderResult::Error {
                    id: 0,
                    message: format!("读取 PDF 失败：{error}"),
                });
                return;
            }
        };
        let pdf = match Pdf::new(bytes) {
            Ok(pdf) => pdf,
            Err(error) => {
                let _ = tx.send(PageRenderResult::Error {
                    id: 0,
                    message: format!("打开 PDF 失败：{error:?}"),
                });
                return;
            }
        };
        let pages = pdf.pages().len();
        let _ = tx.send(PageRenderResult::Ready { pages });
        let mut cache: HashMap<usize, WorkerPage> = HashMap::new();
        let mut order: VecDeque<usize> = VecDeque::new();
        let mut revision = 0u64;
        while let Ok(request) = rx.recv() {
            let page_index = request.page.min(pages.saturating_sub(1));
            if pages == 0 {
                let _ = tx.send(PageRenderResult::Error {
                    id: request.id,
                    message: "页码越界".to_string(),
                });
                continue;
            }
            if let Some(cached) = cache.get(&page_index) {
                let _ = tx.send(PageRenderResult::Rendered {
                    id: request.id,
                    page: page_index,
                    path: cached.path.clone(),
                    width: cached.width,
                    height: cached.height,
                    render_ms: cached.render_ms,
                    png_kb: cached.png_kb,
                    cached: true,
                });
                continue;
            }
            let Some(page) = pdf.pages().get(page_index) else {
                let _ = tx.send(PageRenderResult::Error {
                    id: request.id,
                    message: "页码越界".to_string(),
                });
                continue;
            };
            let started = Instant::now();
            let (page_width, page_height) = page.render_dimensions();
            let render_cache = RenderCache::new();
            let settings = RenderSettings::default();
            let pixmap = render(
                page,
                &render_cache,
                &InterpreterSettings::default(),
                &settings,
                &PixmapSettings {
                    x_scale: RENDER_SCALE,
                    y_scale: RENDER_SCALE,
                    bg_color: WHITE,
                },
            );
            let render_ms = started.elapsed().as_millis();
            let png = match pixmap.into_png() {
                Ok(png) => png,
                Err(error) => {
                    let _ = tx.send(PageRenderResult::Error {
                        id: request.id,
                        message: format!("PNG 编码失败：{error:?}"),
                    });
                    continue;
                }
            };
            revision += 1;
            if let Err(error) = fs::create_dir_all(&cache_dir) {
                let _ = tx.send(PageRenderResult::Error {
                    id: request.id,
                    message: format!("创建原页缓存失败：{error}"),
                });
                continue;
            }
            let path = cache_dir.join(format!("page-{page_index}-{revision}.png"));
            if let Err(error) = fs::write(&path, &png) {
                let _ = tx.send(PageRenderResult::Error {
                    id: request.id,
                    message: format!("写入原页失败：{error}"),
                });
                continue;
            }
            let entry = WorkerPage {
                path,
                width: page_width,
                height: page_height,
                render_ms,
                png_kb: png.len() / 1024,
            };
            let result = PageRenderResult::Rendered {
                id: request.id,
                page: page_index,
                path: entry.path.clone(),
                width: entry.width,
                height: entry.height,
                render_ms: entry.render_ms,
                png_kb: entry.png_kb,
                cached: false,
            };
            cache.insert(page_index, entry);
            order.retain(|item| *item != page_index);
            order.push_back(page_index);
            while order.len() > PAGE_LRU_LIMIT {
                let Some(old) = order.pop_front() else {
                    break;
                };
                if old == page_index {
                    order.push_back(old);
                    break;
                }
                if let Some(old_entry) = cache.remove(&old) {
                    let _ = fs::remove_file(&old_entry.path);
                }
            }
            let _ = tx.send(result);
        }
        // The UI dropped its request sender: the draft was closed or replaced.
        for entry in cache.values() {
            let _ = fs::remove_file(&entry.path);
        }
        let _ = fs::remove_dir(&cache_dir);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(page_count: usize) -> SourcePageState {
        let (tx, _rx) = mpsc::channel();
        let (_result_tx, result_rx) = mpsc::channel();
        SourcePageState {
            page_index: 0,
            page_count,
            pending: Some(1),
            request_id: 1,
            bbox: None,
            image_path: PathBuf::new(),
            width: SOURCE_PAGE_WIDTH,
            height: SOURCE_PAGE_WIDTH,
            status: String::new(),
            tx,
            rx: result_rx,
        }
    }

    #[test]
    fn rendered_result_scales_the_page_and_ignores_stale_requests() {
        let mut state = state(4);
        state.apply(PageRenderResult::Ready { pages: 4 });
        assert_eq!(state.page_count, 4);

        state.apply(PageRenderResult::Rendered {
            id: 1,
            page: 2,
            path: PathBuf::from("page-2.png"),
            width: 600.0,
            height: 900.0,
            render_ms: 42,
            png_kb: 128,
            cached: false,
        });
        assert_eq!(state.page_index, 2);
        assert_eq!(state.width, SOURCE_PAGE_WIDTH);
        assert!((state.height - SOURCE_PAGE_WIDTH * 1.5).abs() < 0.01);
        assert!(state.status.contains("渲染 42ms"));
        assert_eq!(state.pending, None);

        state.apply(PageRenderResult::Rendered {
            id: 99,
            page: 0,
            path: PathBuf::from("stale.png"),
            width: 1.0,
            height: 1.0,
            render_ms: 1,
            png_kb: 1,
            cached: true,
        });
        assert_eq!(
            state.page_index, 2,
            "stale response must not replace the page"
        );
        assert_eq!(state.image_path, PathBuf::from("page-2.png"));
    }

    #[test]
    fn request_page_clamps_to_available_pages() {
        let mut state = state(3);
        state.request_page(99, None);
        assert_eq!(state.page_index, 2);
        assert_eq!(state.request_id, 2);
        assert_eq!(state.pending, Some(2));
        assert_eq!(state.status, "渲染中…");
    }

    fn minimal_pdf() -> Vec<u8> {
        let content = "BT /F1 18 Tf 20 40 Td (Hello) Tj ET";
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>".to_string(),
            format!("<< /Length {} >>\nstream\n{}\nendstream", content.len(), content),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut bytes = b"%PDF-1.4\n".to_vec();
        let mut offsets = vec![0usize];
        for (index, object) in objects.iter().enumerate() {
            offsets.push(bytes.len());
            bytes
                .extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", index + 1, object).as_bytes());
        }
        let xref = bytes.len();
        bytes.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
        );
        for offset in offsets.iter().skip(1) {
            bytes.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        bytes.extend_from_slice(
            format!(
                "trailer << /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        bytes
    }

    #[test]
    fn worker_renders_a_pdf_page_and_cleans_up_its_cache() {
        let root = std::env::temp_dir().join(format!(
            "ebookcraft-page-render-test-{}-{}",
            std::process::id(),
            NEXT_SESSION.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&root).unwrap();
        let pdf_path = root.join("sample.pdf");
        std::fs::write(&pdf_path, minimal_pdf()).unwrap();
        let cache_root = root.join("cache");
        let mut state =
            SourcePageState::open(pdf_path, &cache_root, 0, Some([10.0, 20.0, 300.0, 200.0]));
        let deadline = Instant::now() + std::time::Duration::from_secs(10);
        while Instant::now() < deadline && !state.has_image() {
            state.drain();
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            state.has_image(),
            "expected a rendered page image, status: {}",
            state.status
        );
        assert_eq!(state.page_count, 1);
        assert_eq!(state.bbox, Some([10.0, 20.0, 300.0, 200.0]));
        assert!(state.width > 0.0 && state.height > 0.0);
        let image_path = state.image_path.clone();
        assert!(image_path.starts_with(&cache_root));
        let png = std::fs::read(&image_path).unwrap();
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
        drop(state);
        let cleanup_deadline = Instant::now() + std::time::Duration::from_secs(5);
        while Instant::now() < cleanup_deadline && image_path.exists() {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            !image_path.exists(),
            "worker must clean up cache files on drop"
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
