use std::io;
use std::path::PathBuf;

use thiserror::Error;

use crate::ids::IdError;
use crate::schema::SchemaError;
use crate::task::TaskStatus;

/// Invalid domain value (name, note, task transition, ...).
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ModelError {
    #[error("invalid project name: {0}")]
    InvalidName(String),
    #[error("invalid project source: {0}")]
    InvalidSource(String),
    #[error("invalid version note: {0}")]
    InvalidNote(String),
    #[error("task transition {from:?} -> {to:?} is not allowed")]
    InvalidTransition { from: TaskStatus, to: TaskStatus },
    #[error("{0}")]
    Invalid(String),
}

/// Error returned by workspace storage operations.
#[derive(Debug, Error)]
pub enum StoreError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("invalid JSON at {path}: {source}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("not found: {path}")]
    NotFound { path: PathBuf },
    #[error("file is too large at {path}: {size} bytes (limit {limit})")]
    TooLarge {
        path: PathBuf,
        size: u64,
        limit: u64,
    },
    #[error("invalid id: {0}")]
    Id(#[from] IdError),
    #[error("schema error: {0}")]
    Schema(#[from] SchemaError),
    #[error("model error: {0}")]
    Model(#[from] ModelError),
    #[error("not an EbookCraft workspace: {0}")]
    NotAWorkspace(PathBuf),
    #[error("workspace is already open in another instance: {0}")]
    WorkspaceLocked(PathBuf),
    #[error("workspace marker is invalid at {path}: {reason}")]
    InvalidWorkspace { path: PathBuf, reason: String },
    #[error("workspace was written by a newer version (schema {found}, supported {supported})")]
    FutureWorkspace { found: u32, supported: u32 },
    #[error("version {version} belongs to project {expected}, not {actual}")]
    VersionProjectMismatch {
        version: String,
        expected: String,
        actual: String,
    },
}

impl StoreError {
    pub(crate) fn io(path: impl Into<PathBuf>, source: io::Error) -> Self {
        Self::Io {
            path: path.into(),
            source,
        }
    }

    pub(crate) fn json(path: impl Into<PathBuf>, source: serde_json::Error) -> Self {
        Self::Json {
            path: path.into(),
            source,
        }
    }
}
