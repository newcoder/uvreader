use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::error::ModelError;
use crate::ids::{ProjectId, TaskId, VersionId};
use crate::schema::TASK_SCHEMA;

const MAX_ERROR_CHARS: usize = 2_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TaskKind {
    /// PDF/Markdown -> draft + book.
    Extract,
    /// Rebuild the book from the current draft.
    Rebuild,
    /// Export artifacts to a user-selected location.
    Export,
}

impl TaskKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Extract => "提取与成书",
            Self::Rebuild => "重新生成",
            Self::Export => "导出",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
    Canceled,
    Interrupted,
}

impl TaskStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }

    pub fn is_terminal(self) -> bool {
        !self.is_active()
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Queued => "排队中",
            Self::Running => "运行中",
            Self::Succeeded => "已完成",
            Self::Failed => "失败",
            Self::Canceled => "已取消",
            Self::Interrupted => "已中断",
        }
    }
}

fn default_use_ocr_cache() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

/// Snapshot of what the task should process. The PDF password is intentionally
/// absent; it is supplied out-of-band for a single run and never persisted.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskInput {
    pub source: PathBuf,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pages: String,
    /// Present for rebuilds/exports of a specific version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<VersionId>,
    /// Extraction model (`vlm` or `pipeline`), preserved across retries.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    /// MinerU OCR tier (`flash`, `basic`, `standard` or `advanced`), preserved
    /// across retries. Empty on legacy tasks (the sidecar derives it from model).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ocr_tier: String,
    /// Whether MinerU OCR may reuse the project's per-source/tier cache.
    /// Defaults to true for legacy tasks; false forces a fresh recognition run.
    #[serde(default = "default_use_ocr_cache", skip_serializing_if = "is_true")]
    pub use_ocr_cache: bool,
}

impl TaskInput {
    pub fn new(source: impl Into<PathBuf>) -> Self {
        Self {
            source: source.into(),
            pages: String::new(),
            version: None,
            model: String::new(),
            ocr_tier: String::new(),
            use_ocr_cache: true,
        }
    }

    pub fn with_pages(mut self, pages: impl Into<String>) -> Self {
        self.pages = pages.into();
        self
    }

    pub fn with_model(mut self, model: impl Into<String>) -> Self {
        self.model = model.into();
        self
    }

    pub fn with_ocr_tier(mut self, ocr_tier: impl Into<String>) -> Self {
        self.ocr_tier = ocr_tier.into();
        self
    }

    pub fn with_ocr_cache(mut self, use_ocr_cache: bool) -> Self {
        self.use_ocr_cache = use_ocr_cache;
        self
    }

    pub fn with_version(mut self, version: VersionId) -> Self {
        self.version = Some(version);
        self
    }

    pub fn validate(&self) -> Result<(), ModelError> {
        if self.source.as_os_str().is_empty() {
            return Err(ModelError::Invalid("任务源文件路径为空".to_string()));
        }
        Ok(())
    }
}

/// Paths produced by a task. Absolute paths are acceptable here because task
/// records are execution records; durable artifacts live in version
/// directories with derived paths.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskArtifacts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epub: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_dir: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_map: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<VersionId>,
}

impl TaskArtifacts {
    pub fn is_empty(&self) -> bool {
        self.markdown.is_none()
            && self.baseline.is_none()
            && self.epub.is_none()
            && self.preview_dir.is_none()
            && self.source_map.is_none()
            && self.version.is_none()
    }
}

/// Small result counters shown in the task center.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskSummary {
    #[serde(default)]
    pub chapters: usize,
    #[serde(default)]
    pub images: usize,
    #[serde(default)]
    pub warnings: usize,
    #[serde(default)]
    pub mapped: usize,
    #[serde(default)]
    pub unmatched: usize,
}

/// A single run of extraction/rebuild/export.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub schema_version: u32,
    pub id: TaskId,
    pub project_id: ProjectId,
    /// Task that this one retries, when applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<TaskId>,
    pub kind: TaskKind,
    pub status: TaskStatus,
    pub stage: String,
    pub label: String,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub input: TaskInput,
    #[serde(default)]
    pub artifacts: TaskArtifacts,
    #[serde(default)]
    pub summary: TaskSummary,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sidecar_job_id: String,
    #[serde(default)]
    pub attempts: u32,
}

impl Task {
    pub fn new(project_id: ProjectId, kind: TaskKind, input: TaskInput, now: i64) -> Self {
        Self {
            schema_version: TASK_SCHEMA,
            id: TaskId::new(),
            project_id,
            parent: None,
            kind,
            status: TaskStatus::Queued,
            stage: "queued".to_string(),
            label: TaskStatus::Queued.label().to_string(),
            created_at: now,
            started_at: None,
            finished_at: None,
            error: None,
            input,
            artifacts: TaskArtifacts::default(),
            summary: TaskSummary::default(),
            sidecar_job_id: String::new(),
            attempts: 0,
        }
    }

    pub fn with_parent(mut self, parent: TaskId) -> Self {
        self.parent = Some(parent);
        self
    }

    pub fn id(&self) -> &TaskId {
        &self.id
    }

    pub fn project_id(&self) -> &ProjectId {
        &self.project_id
    }

    pub fn is_active(&self) -> bool {
        self.status.is_active()
    }

    pub fn start(&mut self, now: i64) -> Result<(), ModelError> {
        self.require_transition(TaskStatus::Running)?;
        self.status = TaskStatus::Running;
        self.stage = "running".to_string();
        self.label = TaskStatus::Running.label().to_string();
        self.started_at.get_or_insert(now);
        self.finished_at = None;
        self.error = None;
        self.attempts = self.attempts.saturating_add(1);
        Ok(())
    }

    pub fn progress(
        &mut self,
        stage: impl Into<String>,
        label: impl Into<String>,
    ) -> Result<(), ModelError> {
        if self.status != TaskStatus::Running {
            return Err(ModelError::InvalidTransition {
                from: self.status,
                to: TaskStatus::Running,
            });
        }
        self.stage = stage.into();
        let label = label.into();
        if !label.trim().is_empty() {
            self.label = label;
        }
        Ok(())
    }

    pub fn succeed(
        &mut self,
        now: i64,
        artifacts: TaskArtifacts,
        summary: TaskSummary,
    ) -> Result<(), ModelError> {
        self.require_transition(TaskStatus::Succeeded)?;
        self.status = TaskStatus::Succeeded;
        self.stage = "done".to_string();
        self.label = TaskStatus::Succeeded.label().to_string();
        self.finished_at = Some(now);
        self.error = None;
        self.artifacts = artifacts;
        self.summary = summary;
        Ok(())
    }

    pub fn fail(&mut self, now: i64, error: impl Into<String>) -> Result<(), ModelError> {
        if !matches!(self.status, TaskStatus::Queued | TaskStatus::Running) {
            return Err(ModelError::InvalidTransition {
                from: self.status,
                to: TaskStatus::Failed,
            });
        }
        self.status = TaskStatus::Failed;
        self.stage = "failed".to_string();
        self.label = TaskStatus::Failed.label().to_string();
        self.finished_at = Some(now);
        self.error = Some(truncate_error(error.into()));
        Ok(())
    }

    pub fn cancel(&mut self, now: i64) -> Result<(), ModelError> {
        if !matches!(self.status, TaskStatus::Queued | TaskStatus::Running) {
            return Err(ModelError::InvalidTransition {
                from: self.status,
                to: TaskStatus::Canceled,
            });
        }
        self.status = TaskStatus::Canceled;
        self.stage = "canceled".to_string();
        self.label = TaskStatus::Canceled.label().to_string();
        self.finished_at = Some(now);
        Ok(())
    }

    pub fn interrupt(&mut self, now: i64) -> Result<(), ModelError> {
        self.require_transition(TaskStatus::Interrupted)?;
        self.status = TaskStatus::Interrupted;
        self.stage = "interrupted".to_string();
        self.label = TaskStatus::Interrupted.label().to_string();
        self.finished_at = Some(now);
        if self.error.is_none() {
            self.error = Some("应用退出，任务中断".to_string());
        }
        Ok(())
    }

    /// Called when a project is opened. Returns `true` if the task was active
    /// and has been marked interrupted.
    pub fn recover_interrupted(&mut self, now: i64) -> bool {
        if !self.status.is_active() {
            return false;
        }
        // `interrupt` cannot fail for an active task.
        let _ = self.interrupt(now);
        true
    }

    fn require_transition(&self, to: TaskStatus) -> Result<(), ModelError> {
        let allowed = matches!(
            (self.status, to),
            (TaskStatus::Queued, TaskStatus::Running)
                | (TaskStatus::Running, TaskStatus::Succeeded)
                | (
                    TaskStatus::Queued | TaskStatus::Running,
                    TaskStatus::Interrupted
                )
        );
        if allowed {
            Ok(())
        } else {
            Err(ModelError::InvalidTransition {
                from: self.status,
                to,
            })
        }
    }
}

fn truncate_error(mut message: String) -> String {
    message = message.trim().to_string();
    if message.chars().count() <= MAX_ERROR_CHARS {
        return message;
    }
    let mut truncated: String = message.chars().take(MAX_ERROR_CHARS).collect();
    truncated.push('…');
    truncated
}

/// Append-only task timeline event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TaskEvent {
    Created,
    Started,
    Progress { stage: String, label: String },
    Artifact { kind: String, path: PathBuf },
    Log { message: String },
    Succeeded,
    Failed { error: String },
    Canceled,
    Interrupted,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEventRecord {
    /// Unix milliseconds.
    pub at: i64,
    pub event: TaskEvent,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task() -> Task {
        Task::new(
            ProjectId::new(),
            TaskKind::Extract,
            TaskInput::new("book.pdf"),
            10,
        )
    }

    #[test]
    fn runs_lifecycle() {
        let mut task = task();
        assert_eq!(task.status, TaskStatus::Queued);
        assert!(task.progress("x", "x").is_err());
        task.start(20).unwrap();
        assert_eq!(task.started_at, Some(20));
        assert_eq!(task.attempts, 1);
        task.progress("extracting", "提交提取").unwrap();
        assert_eq!(task.stage, "extracting");
        task.succeed(
            30,
            TaskArtifacts {
                epub: Some(PathBuf::from("book.epub")),
                ..TaskArtifacts::default()
            },
            TaskSummary {
                chapters: 12,
                images: 3,
                warnings: 1,
                ..TaskSummary::default()
            },
        )
        .unwrap();
        assert_eq!(task.status, TaskStatus::Succeeded);
        assert_eq!(task.finished_at, Some(30));
        assert!(task.start(40).is_err());
    }

    #[test]
    fn cancels_queued_and_interrupts_running() {
        let mut queued = task();
        queued.cancel(11).unwrap();
        assert_eq!(queued.status, TaskStatus::Canceled);

        let mut running = task();
        running.start(20).unwrap();
        assert!(running.recover_interrupted(30));
        assert_eq!(running.status, TaskStatus::Interrupted);
        assert_eq!(running.finished_at, Some(30));
        assert!(!running.recover_interrupted(31));
    }

    #[test]
    fn truncates_long_errors() {
        let mut task = task();
        task.fail(1, "x".repeat(MAX_ERROR_CHARS + 10)).unwrap();
        assert_eq!(
            task.error.as_ref().unwrap().chars().count(),
            MAX_ERROR_CHARS + 1
        );
    }

    #[test]
    fn task_input_model_roundtrips_and_defaults_empty() {
        let legacy: TaskInput = serde_json::from_str(r#"{"source":"book.pdf"}"#).unwrap();
        assert_eq!(legacy.model, "");
        assert_eq!(legacy.ocr_tier, "");
        assert!(legacy.use_ocr_cache);
        let input = TaskInput::new("book.pdf")
            .with_pages("1-3")
            .with_model("pipeline")
            .with_ocr_tier("basic")
            .with_ocr_cache(false);
        let encoded = serde_json::to_string(&input).unwrap();
        assert!(encoded.contains("\"model\":\"pipeline\""));
        assert!(encoded.contains("\"ocrTier\":\"basic\""));
        assert!(encoded.contains("\"useOcrCache\":false"));
        assert_eq!(serde_json::from_str::<TaskInput>(&encoded).unwrap(), input);
        let blank = serde_json::to_string(&TaskInput::new("book.pdf")).unwrap();
        assert!(!blank.contains("\"model\""));
        assert!(!blank.contains("\"ocrTier\""));
        assert!(!blank.contains("\"useOcrCache\""));
    }
}
