use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::ModelError;
use crate::ids::{ProjectId, TaskId, VersionId};
use crate::schema::PROJECT_SCHEMA;

/// Where the book's source material comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Pdf,
    Markdown,
}

impl SourceKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Pdf => "PDF",
            Self::Markdown => "Markdown",
        }
    }

    /// Infer the source kind from a file extension.
    pub fn from_path(path: &Path) -> Option<Self> {
        let extension = path.extension()?.to_str()?.to_ascii_lowercase();
        match extension.as_str() {
            "pdf" => Some(Self::Pdf),
            "md" | "markdown" => Some(Self::Markdown),
            _ => None,
        }
    }
}

/// Original source file metadata.
///
/// `needs_password` is a hint for the UI ("this project needed a password last
/// time"), never the password itself.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSource {
    pub kind: SourceKind,
    pub path: PathBuf,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pages: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub needs_password: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl ProjectSource {
    pub fn new(kind: SourceKind, path: impl Into<PathBuf>) -> Self {
        Self {
            kind,
            path: path.into(),
            pages: String::new(),
            needs_password: false,
            fingerprint: None,
        }
    }

    pub fn with_pages(mut self, pages: impl Into<String>) -> Self {
        self.pages = pages.into();
        self
    }

    pub fn validate(&self) -> Result<(), ModelError> {
        if self.path.as_os_str().is_empty() {
            return Err(ModelError::InvalidSource("源文件路径为空".to_string()));
        }
        if self.pages.len() > 120 {
            return Err(ModelError::InvalidSource("页码范围过长".to_string()));
        }
        if self.pages.chars().any(char::is_control) {
            return Err(ModelError::InvalidSource(
                "页码范围包含控制字符".to_string(),
            ));
        }
        Ok(())
    }

    pub fn file_name(&self) -> String {
        self.path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| self.path.to_string_lossy().into_owned())
    }
}

/// A project is the durable unit the user opens. It points at one source file
/// and at most one current version.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub schema_version: u32,
    pub id: ProjectId,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub source: ProjectSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version: Option<VersionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_task: Option<TaskId>,
}

impl Project {
    pub fn new(
        id: ProjectId,
        name: impl Into<String>,
        source: ProjectSource,
        now: i64,
    ) -> Result<Self, ModelError> {
        let name = name.into();
        validate_name(&name)?;
        source.validate()?;
        Ok(Self {
            schema_version: PROJECT_SCHEMA,
            id,
            name: name.trim().to_string(),
            created_at: now,
            updated_at: now,
            source,
            current_version: None,
            last_task: None,
        })
    }

    pub fn id(&self) -> &ProjectId {
        &self.id
    }

    pub fn validate(&self) -> Result<(), ModelError> {
        validate_name(&self.name)?;
        self.source.validate()
    }

    /// Mark the project modified. Callers persist with [`Store::save_project`].
    pub fn touch(&mut self, now: i64) {
        self.updated_at = now.max(self.updated_at);
    }

    pub fn display_name(&self) -> &str {
        self.name.trim()
    }

    pub fn source_path(&self) -> &Path {
        &self.source.path
    }
}

fn validate_name(name: &str) -> Result<(), ModelError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ModelError::InvalidName("项目名称不能为空".to_string()));
    }
    if trimmed.chars().count() > 120 {
        return Err(ModelError::InvalidName(
            "项目名称最多 120 个字符".to_string(),
        ));
    }
    if name.chars().any(char::is_control) {
        return Err(ModelError::InvalidName("项目名称包含控制字符".to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_names_and_sources() {
        let source = ProjectSource::new(SourceKind::Pdf, "book.pdf");
        assert!(Project::new(ProjectId::new(), "  ", source.clone(), 1).is_err());
        assert!(
            Project::new(
                ProjectId::new(),
                "书名",
                ProjectSource::new(SourceKind::Pdf, ""),
                1
            )
            .is_err()
        );
    }

    #[test]
    fn trims_name_and_sets_schema() {
        let project = Project::new(
            ProjectId::new(),
            "  纽扣排版  ",
            ProjectSource::new(SourceKind::Markdown, "book.md"),
            42,
        )
        .unwrap();
        assert_eq!(project.name, "纽扣排版");
        assert_eq!(project.schema_version, PROJECT_SCHEMA);
        assert_eq!(project.created_at, 42);
        assert_eq!(project.updated_at, 42);
    }

    #[test]
    fn infers_source_kind_from_extension() {
        assert_eq!(
            SourceKind::from_path(Path::new("D:\\books\\书.MD")),
            Some(SourceKind::Markdown)
        );
        assert_eq!(
            SourceKind::from_path(Path::new("book.markdown")),
            Some(SourceKind::Markdown)
        );
        assert_eq!(
            SourceKind::from_path(Path::new("book.PDF")),
            Some(SourceKind::Pdf)
        );
        assert_eq!(SourceKind::from_path(Path::new("book.txt")), None);
        assert_eq!(SourceKind::from_path(Path::new("book")), None);
    }
}
