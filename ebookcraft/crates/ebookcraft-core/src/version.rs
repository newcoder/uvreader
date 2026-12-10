use serde::{Deserialize, Serialize};

use crate::error::ModelError;
use crate::ids::{ProjectId, VersionId};
use crate::schema::VERSION_SCHEMA;

/// What produced this version.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VersionKind {
    /// Initial extraction/import from the source file.
    Extract,
    /// Periodic save while editing.
    AutoSave,
    /// Explicit save with a note.
    ManualSave,
    /// Rebuild of the book from the current draft.
    Rebuild,
}

impl VersionKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Extract => "提取稿",
            Self::AutoSave => "自动保存",
            Self::ManualSave => "手动保存",
            Self::Rebuild => "重新生成",
        }
    }
}

/// Stats captured when the draft was written.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionStats {
    #[serde(default)]
    pub chars: usize,
    #[serde(default)]
    pub lines: usize,
    /// `None` until the annotation scanner has run for this version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<usize>,
}

/// A version is an immutable snapshot of the draft (and optionally the built
/// book and source map) inside a project.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub schema_version: u32,
    pub id: VersionId,
    pub project_id: ProjectId,
    pub kind: VersionKind,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<VersionId>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
    /// FNV-1a of `draft.md`, used for change detection.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub draft_hash: String,
    #[serde(default)]
    pub stats: VersionStats,
}

impl Version {
    pub fn new(
        project_id: ProjectId,
        kind: VersionKind,
        parent: Option<VersionId>,
        note: impl Into<String>,
        now: i64,
    ) -> Result<Self, ModelError> {
        let note = note.into();
        validate_note(&note)?;
        Ok(Self {
            schema_version: VERSION_SCHEMA,
            id: VersionId::new(),
            project_id,
            kind,
            created_at: now,
            parent,
            note: note.trim().to_string(),
            draft_hash: String::new(),
            stats: VersionStats::default(),
        })
    }

    pub fn id(&self) -> &VersionId {
        &self.id
    }

    pub fn project_id(&self) -> &ProjectId {
        &self.project_id
    }

    pub fn set_annotations(&mut self, annotations: usize) {
        self.stats.annotations = Some(annotations);
    }
}

fn validate_note(note: &str) -> Result<(), ModelError> {
    if note.chars().count() > 500 {
        return Err(ModelError::InvalidNote(
            "版本说明最多 500 个字符".to_string(),
        ));
    }
    if note.chars().any(char::is_control) {
        return Err(ModelError::InvalidNote("版本说明包含控制字符".to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_version_with_parent() {
        let project_id = ProjectId::new();
        let parent = VersionId::new();
        let version = Version::new(
            project_id.clone(),
            VersionKind::Rebuild,
            Some(parent.clone()),
            "重新生成",
            10,
        )
        .unwrap();
        assert_eq!(version.project_id, project_id);
        assert_eq!(version.parent, Some(parent));
        assert_eq!(version.schema_version, VERSION_SCHEMA);
        assert!(version.draft_hash.is_empty());
    }

    #[test]
    fn rejects_control_characters_in_note() {
        assert!(
            Version::new(ProjectId::new(), VersionKind::Extract, None, "bad\nnote", 1).is_err()
        );
    }
}
