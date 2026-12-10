//! UI helpers shared by screens.

use std::path::Path;
use std::process::Command;

use ebookcraft_core::{TaskStatus, now_millis};

use crate::ui::theme::{FAINT, GREEN, RED};
use gpui_kit::Rgba;

pub(crate) fn short_id(value: &str) -> String {
    let suffix = value.split_once('_').map(|(_, rest)| rest).unwrap_or(value);
    let head: String = suffix.chars().take(6).collect();
    format!("{head}…")
}

pub(crate) fn relative_time(millis: i64) -> String {
    if millis <= 0 {
        return "—".to_string();
    }
    let delta = now_millis().saturating_sub(millis);
    if delta < 60_000 {
        "刚刚".to_string()
    } else if delta < 3_600_000 {
        format!("{} 分钟前", delta / 60_000)
    } else if delta < 86_400_000 {
        format!("{} 小时前", delta / 3_600_000)
    } else {
        format!("{} 天前", delta / 86_400_000)
    }
}

pub(crate) fn status_color(status: TaskStatus) -> Rgba {
    match status {
        TaskStatus::Succeeded => GREEN,
        TaskStatus::Failed | TaskStatus::Interrupted => RED,
        TaskStatus::Running | TaskStatus::Queued => crate::ui::theme::AMBER,
        TaskStatus::Canceled => FAINT,
    }
}

pub(crate) fn open_path(path: &Path) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("explorer").arg(path).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(path).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(path).spawn();
    }
}
