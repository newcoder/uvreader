//! EbookCraft desktop entry point.

mod ai_providers;
mod app;
mod sidecar;
mod source_page;
mod ui;
mod uvreader_ai;

fn main() {
    app::run();
}
