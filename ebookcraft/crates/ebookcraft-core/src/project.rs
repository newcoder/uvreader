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
    /// Plain text file (`.txt`), imported directly as an editable draft.
    Text,
}

impl SourceKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Pdf => "PDF",
            Self::Markdown => "Markdown",
            Self::Text => "TXT",
        }
    }

    /// Infer the source kind from a file extension.
    pub fn from_path(path: &Path) -> Option<Self> {
        let extension = path.extension()?.to_str()?.to_ascii_lowercase();
        match extension.as_str() {
            "pdf" => Some(Self::Pdf),
            "md" | "markdown" => Some(Self::Markdown),
            "txt" => Some(Self::Text),
            _ => None,
        }
    }
}

/// How the built EPUB handles translation, mirroring UV Reader's book workshop.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TranslationMode {
    #[default]
    None,
    /// Translation only; source prose is omitted.
    Translated,
    /// Source paragraph followed by its translation.
    Stacked,
    /// Source and translation side by side.
    Side,
    /// Local Chinese simplified/traditional conversion (no AI).
    Script,
}

impl TranslationMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::None => "不翻译",
            Self::Translated => "仅译文",
            Self::Stacked => "上下对照",
            Self::Side => "左右对照",
            Self::Script => "简繁转换",
        }
    }

    pub fn is_none(self) -> bool {
        matches!(self, Self::None)
    }
}

fn default_translation_target() -> String {
    "auto".to_string()
}

fn default_script_target() -> String {
    "t".to_string()
}

/// Safe, persistable translation/comparison settings for a project.
///
/// AI credentials never live here; they stay in memory and are attached to a
/// single sidecar request by the app.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationSettings {
    #[serde(default)]
    pub mode: TranslationMode,
    #[serde(default = "default_translation_target")]
    pub target: String,
    #[serde(default)]
    pub classical: bool,
    #[serde(default = "default_script_target")]
    pub script: String,
    #[serde(default)]
    pub glossary: String,
    #[serde(default)]
    pub line_align: bool,
}

impl Default for TranslationSettings {
    fn default() -> Self {
        Self {
            mode: TranslationMode::None,
            target: default_translation_target(),
            classical: false,
            script: default_script_target(),
            glossary: String::new(),
            line_align: false,
        }
    }
}

impl TranslationSettings {
    pub fn is_none(&self) -> bool {
        self.mode.is_none()
    }

    /// Translation modes backed by an LLM; script conversion is local.
    pub fn needs_ai(&self) -> bool {
        matches!(
            self.mode,
            TranslationMode::Translated | TranslationMode::Stacked | TranslationMode::Side
        )
    }

    pub fn validate(&self) -> Result<(), ModelError> {
        if self.is_none() {
            return Ok(());
        }
        let target = self.target.trim().to_ascii_lowercase();
        if !matches!(target.as_str(), "auto" | "en" | "zh" | "de") {
            return Err(ModelError::InvalidSource(
                "翻译目标必须是 auto、en、zh 或 de".to_string(),
            ));
        }
        if self.classical && !matches!(target.as_str(), "auto" | "zh") {
            return Err(ModelError::InvalidSource(
                "文言文对照的目标固定为现代中文".to_string(),
            ));
        }
        if !matches!(self.script.trim().to_ascii_lowercase().as_str(), "s" | "t") {
            return Err(ModelError::InvalidSource(
                "简繁转换目标必须是 s 或 t".to_string(),
            ));
        }
        if self.glossary.chars().count() > 20_000 || self.glossary.contains('\0') {
            return Err(ModelError::InvalidSource(
                "术语表过长或包含非法字符".to_string(),
            ));
        }
        Ok(())
    }

    pub fn normalized(mut self) -> Self {
        self.target = self.target.trim().to_ascii_lowercase();
        if self.target.is_empty() {
            self.target = default_translation_target();
        }
        self.script = self.script.trim().to_ascii_lowercase();
        if self.script.is_empty() {
            self.script = default_script_target();
        }
        self.glossary = self.glossary.trim().to_string();
        self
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
    /// Book author used by the EPUB build. Empty means no author.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub author: String,
    /// BCP-47 language tag used by the EPUB build.
    #[serde(
        default = "default_language",
        skip_serializing_if = "is_default_language"
    )]
    pub language: String,
    /// Optional translation / bilingual comparison settings.
    #[serde(default, skip_serializing_if = "TranslationSettings::is_none")]
    pub translation: TranslationSettings,
    pub created_at: i64,
    pub updated_at: i64,
    pub source: ProjectSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_version: Option<VersionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_task: Option<TaskId>,
}

pub const DEFAULT_LANGUAGE: &str = "zh-Hans";

fn default_language() -> String {
    DEFAULT_LANGUAGE.to_string()
}

fn is_default_language(value: &str) -> bool {
    value == DEFAULT_LANGUAGE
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
            author: String::new(),
            language: default_language(),
            translation: TranslationSettings::default(),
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

    pub fn set_metadata(
        &mut self,
        author: impl Into<String>,
        language: impl Into<String>,
    ) -> Result<(), ModelError> {
        let author = author.into().trim().to_string();
        if author.chars().count() > 200 {
            return Err(ModelError::InvalidName("作者名最多 200 个字符".to_string()));
        }
        if author.chars().any(char::is_control) {
            return Err(ModelError::InvalidName("作者名包含控制字符".to_string()));
        }
        let language = language.into().trim().to_string();
        let language = if language.is_empty() {
            default_language()
        } else {
            language
        };
        if !(2..=35).contains(&language.chars().count())
            || !language
                .chars()
                .all(|value| value.is_ascii_alphanumeric() || value == '-')
        {
            return Err(ModelError::InvalidName("语言标签格式不正确".to_string()));
        }
        self.author = author;
        self.language = language;
        Ok(())
    }

    pub fn set_translation(&mut self, translation: TranslationSettings) -> Result<(), ModelError> {
        translation.validate()?;
        self.translation = translation.normalized();
        Ok(())
    }

    pub fn validate(&self) -> Result<(), ModelError> {
        validate_name(&self.name)?;
        if self.author.chars().count() > 200 || self.author.chars().any(|value| value.is_control())
        {
            return Err(ModelError::InvalidName("作者名不合法".to_string()));
        }
        if self.language.is_empty() {
            return Err(ModelError::InvalidName("语言标签为空".to_string()));
        }
        self.translation.validate()?;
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
        assert_eq!(
            SourceKind::from_path(Path::new("book.txt")),
            Some(SourceKind::Text)
        );
        assert_eq!(
            SourceKind::from_path(Path::new("书.TXT")),
            Some(SourceKind::Text)
        );
        assert_eq!(SourceKind::from_path(Path::new("book")), None);
        assert_eq!(SourceKind::from_path(Path::new("book.docx")), None);
        assert_eq!(SourceKind::Pdf.label(), "PDF");
        assert_eq!(SourceKind::Markdown.label(), "Markdown");
        assert_eq!(SourceKind::Text.label(), "TXT");
    }

    #[test]
    fn book_metadata_defaults_and_validates() {
        let mut project = Project::new(
            ProjectId::new(),
            "书名",
            ProjectSource::new(SourceKind::Pdf, "book.pdf"),
            1,
        )
        .unwrap();
        assert!(project.author.is_empty());
        assert_eq!(project.language, DEFAULT_LANGUAGE);
        project.set_metadata("  张三  ", "zh-Hant").unwrap();
        assert_eq!(project.author, "张三");
        assert_eq!(project.language, "zh-Hant");
        project.set_metadata("", "").unwrap();
        assert_eq!(project.author, "");
        assert_eq!(project.language, DEFAULT_LANGUAGE);
        assert!(project.set_metadata("作者", "bad tag!").is_err());
        assert!(project.set_metadata("x".repeat(201), "zh-Hans").is_err());
    }

    #[test]
    fn old_project_json_defaults_metadata() {
        let project: Project = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1,
            "id": "prj_0123456789abcdef",
            "name": "旧书",
            "createdAt": 1,
            "updatedAt": 1,
            "source": {
                "kind": "pdf",
                "path": "D:\\books\\旧书.pdf"
            }
        }))
        .unwrap();
        assert!(project.author.is_empty());
        assert_eq!(project.language, DEFAULT_LANGUAGE);
        assert!(project.translation.is_none());
        let value = serde_json::to_value(&project).unwrap();
        assert!(
            value.get("translation").is_none(),
            "no translation noise in old projects"
        );
    }

    #[test]
    fn translation_settings_roundtrip_and_validate() {
        let mut project = Project::new(
            ProjectId::new(),
            "翻译书",
            ProjectSource::new(SourceKind::Text, "book.txt"),
            1,
        )
        .unwrap();
        let settings = TranslationSettings {
            mode: TranslationMode::Side,
            target: " EN ".to_string(),
            classical: false,
            script: "T".to_string(),
            glossary: "  道=Dao\n德=Virtue  ".to_string(),
            line_align: true,
        };
        project.set_translation(settings.clone()).unwrap();
        assert_eq!(project.translation.target, "en");
        assert_eq!(project.translation.script, "t");
        assert_eq!(project.translation.glossary, "道=Dao\n德=Virtue");
        assert!(project.translation.needs_ai());
        let value = serde_json::to_value(&project).unwrap();
        assert_eq!(value["translation"]["mode"], "side");
        assert_eq!(value["translation"]["lineAlign"], true);
        let loaded: Project = serde_json::from_value(value).unwrap();
        assert_eq!(loaded.translation, project.translation);

        let script = TranslationSettings {
            mode: TranslationMode::Script,
            script: "s".to_string(),
            ..TranslationSettings::default()
        };
        assert!(!script.needs_ai());
        project.set_translation(script).unwrap();

        let invalid_target = TranslationSettings {
            mode: TranslationMode::Stacked,
            target: "fr".to_string(),
            ..TranslationSettings::default()
        };
        assert!(invalid_target.validate().is_err());
        let invalid_classical = TranslationSettings {
            mode: TranslationMode::Stacked,
            target: "en".to_string(),
            classical: true,
            ..TranslationSettings::default()
        };
        assert!(invalid_classical.validate().is_err());
        let invalid_script = TranslationSettings {
            mode: TranslationMode::Script,
            script: "x".to_string(),
            ..TranslationSettings::default()
        };
        assert!(invalid_script.validate().is_err());
        assert_eq!(TranslationMode::Stacked.label(), "上下对照");
        assert_eq!(TranslationMode::Side.label(), "左右对照");
    }
}
