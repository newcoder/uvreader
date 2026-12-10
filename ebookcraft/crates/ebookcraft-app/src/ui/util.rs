//! UI helpers shared by screens.

use std::path::Path;
use std::process::Command;

use ebookcraft_core::{TaskStatus, now_millis};

use crate::ui::theme::{COVER_BLUE, COVER_WARM, FAINT, GREEN, RED};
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

pub(crate) fn cover_color(seed: &str) -> Rgba {
    let sum = seed
        .bytes()
        .fold(0u32, |total, byte| total.wrapping_add(byte as u32));
    match sum % 3 {
        0 => GREEN,
        1 => COVER_WARM,
        _ => COVER_BLUE,
    }
}

/// Coarse stage progress for an active task. It is intentionally stage-based,
/// not a page counter: the sidecar reports stages, not page fractions.
pub(crate) fn stage_progress(stage: &str) -> f32 {
    match stage {
        "queued" => 3.0,
        "preprocessing" => 12.0,
        "extracting" => 45.0,
        "building" => 78.0,
        "previewing" => 92.0,
        "done" => 100.0,
        _ => 8.0,
    }
}

pub(crate) fn elapsed_label(started_at: Option<i64>, finished_at: Option<i64>) -> String {
    let Some(started_at) = started_at else {
        return String::new();
    };
    let end = finished_at.unwrap_or_else(now_millis);
    let millis = end.saturating_sub(started_at).max(0);
    let seconds = millis / 1000;
    let minutes = seconds / 60;
    let hours = minutes / 60;
    if hours > 0 {
        format!("{hours}:{:02}:{:02}", minutes % 60, seconds % 60)
    } else {
        format!("{:02}:{:02}", minutes, seconds % 60)
    }
}
