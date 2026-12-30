//! EbookCraft core: project, task, version and source-map models plus the
//! on-disk workspace store.
//!
//! This crate is deliberately UI-agnostic and sidecar-agnostic. It does not
//! know about GPUI, WebView2, HTTP, or Node. The app owns interaction; the
//! sidecar owns extraction and book building; this crate owns what must survive
//! a crash.

pub mod annotations;
pub mod checks;
pub mod clock;
pub mod diff;
pub mod error;
pub mod ids;
pub mod project;
pub mod schema;
pub mod source_map;
pub mod store;
pub mod task;
pub mod text;
pub mod toolchain;
pub mod version;

pub use checks::{PublishIssue, PublishIssueLevel, publish_issues};
pub use clock::now_millis;
pub use diff::{DiffKind, DiffLine, DiffStats, diff_lines};
pub use error::{ModelError, StoreError};
pub use ids::{IdError, ProjectId, TaskId, VersionId};
pub use project::{
    BookSettings, BookStyleSettings, CoverFit, CoverMode, CoverPalette, CoverSettings,
    HeadingAlign, Project, ProjectSource, SourceKind, TranslationMode, TranslationSettings,
};
pub use schema::{
    Migration, PROJECT_SCHEMA, SOURCE_MAP_SCHEMA, SchemaError, TASK_SCHEMA, VERSION_SCHEMA,
    WORKSPACE_SCHEMA, apply_migrations, ensure_current,
};
pub use source_map::{
    BBox, IssueSeverity, SourceBlock, SourceGroup, SourceMap, SourceMapIssue, SourceMapMode,
    SourceMapStats,
};
pub use store::{
    LoadIssue, MAX_MARKDOWN_BYTES, ProjectScan, Store, TaskScan, VersionScan, WorkspaceLock,
};
pub use task::{
    Task, TaskArtifacts, TaskEvent, TaskEventRecord, TaskInput, TaskKind, TaskStatus, TaskSummary,
};
pub use text::{content_hash, decode_text_bytes, text_stats};
pub use toolchain::ToolchainSettings;
pub use version::{Version, VersionKind, VersionStats};
