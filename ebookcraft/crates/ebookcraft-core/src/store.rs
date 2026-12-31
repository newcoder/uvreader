use std::env;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::str::FromStr;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tempfile::NamedTempFile;

use crate::clock::now_millis;
use crate::error::{ModelError, StoreError};
use crate::ids::{ProjectId, TaskId, VersionId};
use crate::project::{Project, ProjectSource, SourceKind};
use crate::schema::{
    self, PROJECT_KIND, PROJECT_SCHEMA, SOURCE_MAP_KIND, SOURCE_MAP_SCHEMA, TASK_KIND, TASK_SCHEMA,
    VERSION_KIND, VERSION_SCHEMA, WORKSPACE_KIND, WORKSPACE_SCHEMA,
};
use crate::source_map::{SourceMap, SourceMapIssue};
use crate::task::{Task, TaskEvent, TaskEventRecord, TaskStatus};
use crate::text::{content_hash, text_stats};
use crate::version::Version;

const WORKSPACE_MARKER: &str = "workspace.json";
const WORKSPACE_LOCK: &str = "workspace.lock";
const PROJECTS_DIR: &str = "projects";
const TRASH_DIR: &str = ".trash";
const PROJECT_FILE: &str = "project.json";
const VERSIONS_DIR: &str = "versions";
const TASKS_DIR: &str = "tasks";
const LOGS_DIR: &str = "logs";
const CACHE_DIR: &str = "cache";
const WORKING_DRAFT_FILE: &str = "draft.md";
const DRAFT_FILE: &str = "draft.md";
const BOOK_FILE: &str = "book.epub";
const SOURCE_MAP_FILE: &str = "source-map.json";
const TOC_FILE: &str = "toc.json";
const TOOLCHAIN_FILE: &str = "toolchain.json";
const MAX_JSON_BYTES: u64 = 32 * 1024 * 1024;
/// Maximum accepted Markdown size for import/snapshot writes.
pub const MAX_MARKDOWN_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EVENT_LOG_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceMarker {
    schema_version: u32,
    kind: String,
    created_at: i64,
    app_version: String,
}

/// A project that failed to load while scanning. The rest of the workspace
/// remains usable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoadIssue {
    pub path: PathBuf,
    pub message: String,
}

#[derive(Clone, Debug, Default)]
pub struct ProjectScan {
    pub projects: Vec<Project>,
    pub issues: Vec<LoadIssue>,
}

#[derive(Clone, Debug, Default)]
pub struct VersionScan {
    pub versions: Vec<Version>,
    pub issues: Vec<LoadIssue>,
}

#[derive(Clone, Debug, Default)]
pub struct TaskScan {
    pub tasks: Vec<Task>,
    pub issues: Vec<LoadIssue>,
}

/// The on-disk workspace.
///
/// `Store` is intentionally synchronous and cheap to clone; the app can hold one
/// instance and call it from the UI thread (all operations are local files and
/// small JSON documents). Long-running extraction/rendering belongs elsewhere.
#[derive(Clone, Debug)]
pub struct Store {
    root: PathBuf,
}

/// Exclusive OS-level lock for a workspace. The lock is held until this value
/// is dropped (or the process exits). The lock file itself is left in place so
/// a crash never needs manual cleanup; the operating system releases the lock
/// when the file handle closes.
#[derive(Debug)]
pub struct WorkspaceLock {
    _file: File,
    path: PathBuf,
}

impl WorkspaceLock {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Store {
    /// Open or initialize a workspace directory.
    ///
    /// A directory is only initialized when it is empty. An existing directory
    /// with unrelated files is rejected so a typo cannot turn a user folder
    /// into an empty workspace.
    pub fn open(root: impl Into<PathBuf>) -> Result<Self, StoreError> {
        let root = root.into();
        if root.exists() && !root.is_dir() {
            return Err(StoreError::NotAWorkspace(root));
        }
        fs::create_dir_all(&root).map_err(|error| StoreError::io(&root, error))?;
        let store = Self { root };
        let marker_path = store.marker_path();

        if marker_path.exists() {
            store.read_marker()?;
        } else {
            let mut entries =
                fs::read_dir(&store.root).map_err(|error| StoreError::io(&store.root, error))?;
            if entries.next().is_some() {
                return Err(StoreError::NotAWorkspace(store.root.clone()));
            }
            store.create_marker()?;
            store.read_marker()?;
        }

        fs::create_dir_all(store.projects_dir())
            .map_err(|error| StoreError::io(store.projects_dir(), error))?;
        Ok(store)
    }

    /// Platform default. The app may pass a user-selected path to [`Store::open`]
    /// instead.
    pub fn default_root() -> Option<PathBuf> {
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            return Some(PathBuf::from(local).join("EbookCraft").join("workspace"));
        }
        if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
            return Some(PathBuf::from(xdg).join("ebookcraft").join("workspace"));
        }
        env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("ebookcraft")
                .join("workspace")
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn marker_path(&self) -> PathBuf {
        self.root.join(WORKSPACE_MARKER)
    }

    pub fn lock_path(&self) -> PathBuf {
        self.root.join(WORKSPACE_LOCK)
    }

    /// Acquire the workspace's exclusive single-instance lock.
    ///
    /// The lock is an OS file lock, so a crashed process does not leave a
    /// stale lock behind. A second instance gets [`StoreError::WorkspaceLocked`]
    /// and must not open the workspace for writing.
    pub fn acquire_lock(&self) -> Result<WorkspaceLock, StoreError> {
        let path = self.lock_path();
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|error| StoreError::io(&path, error))?;
        match file.try_lock() {
            Ok(()) => Ok(WorkspaceLock { _file: file, path }),
            Err(TryLockError::WouldBlock) => Err(StoreError::WorkspaceLocked(path)),
            Err(TryLockError::Error(error)) => Err(StoreError::io(&path, error)),
        }
    }

    pub fn projects_dir(&self) -> PathBuf {
        self.root.join(PROJECTS_DIR)
    }

    pub fn project_dir(&self, id: &ProjectId) -> PathBuf {
        self.projects_dir().join(id.as_str())
    }

    pub fn trash_dir(&self) -> PathBuf {
        self.root.join(TRASH_DIR)
    }

    /// Move a project directory into `<workspace>/.trash/` instead of deleting
    /// it, so the user can still recover drafts, versions and builds by hand.
    pub fn move_project_to_trash(&self, id: &ProjectId) -> Result<PathBuf, StoreError> {
        let source = self.project_dir(id);
        if !source.is_dir() {
            return Err(StoreError::NotFound { path: source });
        }
        let trash = self.trash_dir();
        fs::create_dir_all(&trash).map_err(|error| StoreError::io(&trash, error))?;
        let stamp = now_millis();
        let mut target = trash.join(format!("{}-{stamp}", id.as_str()));
        let mut index = 1usize;
        while target.exists() {
            target = trash.join(format!("{}-{stamp}-{index}", id.as_str()));
            index += 1;
        }
        fs::rename(&source, &target).map_err(|error| StoreError::io(&source, error))?;
        Ok(target)
    }

    pub fn project_file(&self, id: &ProjectId) -> PathBuf {
        self.project_dir(id).join(PROJECT_FILE)
    }

    /// Mutable working draft. Versions are snapshots; this file is what the
    /// editor reads and writes.
    pub fn project_draft_path(&self, project_id: &ProjectId) -> PathBuf {
        self.project_dir(project_id).join(WORKING_DRAFT_FILE)
    }

    pub fn versions_dir(&self, project_id: &ProjectId) -> PathBuf {
        self.project_dir(project_id).join(VERSIONS_DIR)
    }

    pub fn version_dir(&self, project_id: &ProjectId, version_id: &VersionId) -> PathBuf {
        self.versions_dir(project_id).join(version_id.as_str())
    }

    pub fn version_file(&self, project_id: &ProjectId, version_id: &VersionId) -> PathBuf {
        self.version_dir(project_id, version_id)
            .join("version.json")
    }

    pub fn version_draft_path(&self, project_id: &ProjectId, version_id: &VersionId) -> PathBuf {
        self.version_dir(project_id, version_id).join(DRAFT_FILE)
    }

    pub fn version_book_path(&self, project_id: &ProjectId, version_id: &VersionId) -> PathBuf {
        self.version_dir(project_id, version_id).join(BOOK_FILE)
    }

    pub fn version_source_map_path(
        &self,
        project_id: &ProjectId,
        version_id: &VersionId,
    ) -> PathBuf {
        self.version_dir(project_id, version_id)
            .join(SOURCE_MAP_FILE)
    }

    pub fn version_toc_path(&self, project_id: &ProjectId, version_id: &VersionId) -> PathBuf {
        self.version_dir(project_id, version_id).join(TOC_FILE)
    }

    pub fn tasks_dir(&self, project_id: &ProjectId) -> PathBuf {
        self.project_dir(project_id).join(TASKS_DIR)
    }

    pub fn task_file(&self, project_id: &ProjectId, task_id: &TaskId) -> PathBuf {
        self.tasks_dir(project_id)
            .join(format!("{}.json", task_id.as_str()))
    }

    pub fn task_events_path(&self, project_id: &ProjectId, task_id: &TaskId) -> PathBuf {
        self.project_dir(project_id)
            .join(LOGS_DIR)
            .join(format!("{}.jsonl", task_id.as_str()))
    }

    pub fn cache_dir(&self, project_id: &ProjectId) -> PathBuf {
        self.project_dir(project_id).join(CACHE_DIR)
    }

    // ---------------------------------------------------------------- projects

    pub fn create_project(&self, name: &str, source: ProjectSource) -> Result<Project, StoreError> {
        let project = Project::new(ProjectId::new(), name, source, now_millis())?;
        let dir = self.project_dir(project.id());
        let result = (|| {
            fs::create_dir_all(dir.join(VERSIONS_DIR))
                .map_err(|error| StoreError::io(&dir, error))?;
            fs::create_dir_all(dir.join(TASKS_DIR)).map_err(|error| StoreError::io(&dir, error))?;
            fs::create_dir_all(dir.join(LOGS_DIR)).map_err(|error| StoreError::io(&dir, error))?;
            fs::create_dir_all(dir.join(CACHE_DIR)).map_err(|error| StoreError::io(&dir, error))?;
            self.save_project(&project)
        })();
        if let Err(error) = result {
            let _ = fs::remove_dir_all(&dir);
            return Err(error);
        }
        Ok(project)
    }

    /// Create a project and its first version from Markdown text.
    ///
    /// The working draft, the immutable snapshot and the current-version pointer
    /// are created together. If snapshotting fails, the partial project directory
    /// is removed instead of leaving an empty project in the workspace.
    pub fn import_markdown_project(
        &self,
        name: &str,
        source: impl Into<PathBuf>,
        markdown: &str,
    ) -> Result<(Project, Version), StoreError> {
        self.import_text_source_project(
            name,
            source,
            markdown,
            SourceKind::Markdown,
            "导入 Markdown",
        )
    }

    /// Create a project and its first version from a plain-text (`.txt`) file.
    ///
    /// The working draft, immutable snapshot and current-version pointer are
    /// created atomically, exactly like Markdown import.
    pub fn import_text_project(
        &self,
        name: &str,
        source: impl Into<PathBuf>,
        text: &str,
    ) -> Result<(Project, Version), StoreError> {
        self.import_text_source_project(name, source, text, SourceKind::Text, "导入 TXT")
    }

    fn import_text_source_project(
        &self,
        name: &str,
        source: impl Into<PathBuf>,
        text: &str,
        kind: SourceKind,
        note: &str,
    ) -> Result<(Project, Version), StoreError> {
        let source = source.into();
        if text.len() as u64 > MAX_MARKDOWN_BYTES {
            return Err(StoreError::TooLarge {
                path: source,
                size: text.len() as u64,
                limit: MAX_MARKDOWN_BYTES,
            });
        }
        let mut project = self.create_project(name, ProjectSource::new(kind, source))?;
        match self.adopt_draft(
            &mut project,
            text,
            crate::version::VersionKind::Extract,
            note,
        ) {
            Ok(version) => Ok((project, version)),
            Err(error) => {
                let _ = fs::remove_dir_all(self.project_dir(project.id()));
                Err(error)
            }
        }
    }

    pub fn save_project(&self, project: &Project) -> Result<(), StoreError> {
        schema::ensure_current(PROJECT_KIND, project.schema_version, PROJECT_SCHEMA)?;
        project.validate()?;
        write_json_atomic(&self.project_file(project.id()), project)
    }

    pub fn load_project(&self, id: &ProjectId) -> Result<Project, StoreError> {
        let path = self.project_file(id);
        let value = read_json_value(&path)?;
        let value = schema::apply_migrations(PROJECT_KIND, value, PROJECT_SCHEMA, &[])?;
        let project: Project =
            serde_json::from_value(value).map_err(|error| StoreError::json(&path, error))?;
        if project.id != *id {
            return Err(StoreError::InvalidWorkspace {
                path,
                reason: format!("project id mismatch: requested {id}, found {}", project.id),
            });
        }
        project.validate()?;
        Ok(project)
    }

    /// Scan projects. A corrupt project is reported in `issues`; the rest of the
    /// workspace still loads.
    pub fn list_projects(&self) -> Result<ProjectScan, StoreError> {
        let dir = self.projects_dir();
        let mut scan = ProjectScan::default();
        let entries = fs::read_dir(&dir).map_err(|error| StoreError::io(&dir, error))?;
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    scan.issues.push(LoadIssue {
                        path: dir.clone(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(error) => {
                    scan.issues.push(LoadIssue {
                        path: entry.path(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            if !file_type.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("prj_") {
                continue;
            }
            let id = match ProjectId::from_str(&name) {
                Ok(id) => id,
                Err(error) => {
                    scan.issues.push(LoadIssue {
                        path: entry.path(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            match self.load_project(&id) {
                Ok(project) => scan.projects.push(project),
                Err(error) => scan.issues.push(LoadIssue {
                    path: entry.path(),
                    message: error.to_string(),
                }),
            }
        }
        scan.projects.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| right.created_at.cmp(&left.created_at))
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(scan)
    }

    pub fn load_toolchain_settings(&self) -> Result<crate::ToolchainSettings, StoreError> {
        let path = self.root.join(TOOLCHAIN_FILE);
        if !path.exists() {
            return Ok(crate::ToolchainSettings::default());
        }
        let settings: crate::ToolchainSettings = read_json(&path)?;
        settings.validate()?;
        Ok(settings.normalized())
    }

    pub fn save_toolchain_settings(
        &self,
        settings: &crate::ToolchainSettings,
    ) -> Result<(), StoreError> {
        let settings = settings.clone().normalized();
        settings.validate()?;
        write_json_atomic(&self.root.join(TOOLCHAIN_FILE), &settings)
    }

    // ---------------------------------------------------------------- versions

    pub fn write_project_draft(
        &self,
        project_id: &ProjectId,
        markdown: &str,
    ) -> Result<(), StoreError> {
        if markdown.len() as u64 > MAX_MARKDOWN_BYTES {
            return Err(StoreError::TooLarge {
                path: self.project_draft_path(project_id),
                size: markdown.len() as u64,
                limit: MAX_MARKDOWN_BYTES,
            });
        }
        write_text_atomic(&self.project_draft_path(project_id), markdown)
    }

    pub fn read_project_draft(&self, project_id: &ProjectId) -> Result<String, StoreError> {
        read_text_limited(&self.project_draft_path(project_id), MAX_MARKDOWN_BYTES)
    }

    /// Initial extraction/import: write the working draft, snapshot it, and
    /// make it current in one call.
    pub fn adopt_draft(
        &self,
        project: &mut Project,
        markdown: &str,
        kind: crate::version::VersionKind,
        note: &str,
    ) -> Result<Version, StoreError> {
        self.write_project_draft(project.id(), markdown)?;
        let parent = project.current_version.clone();
        let mut version = self.create_version(project, kind, parent.clone(), note)?;
        if let Err(error) = self.write_version_draft(&mut version, markdown) {
            let _ = fs::remove_dir_all(self.version_dir(project.id(), version.id()));
            return Err(error);
        }
        if let Some(parent_id) = parent
            && let Err(error) = self.copy_version_assets(project.id(), &parent_id, version.id())
        {
            let _ = fs::remove_dir_all(self.version_dir(project.id(), version.id()));
            return Err(error);
        }
        self.set_current_version(project, &version)?;
        Ok(version)
    }

    /// Snapshot the current working draft as a new version.
    pub fn snapshot_project_draft(
        &self,
        project: &mut Project,
        kind: crate::version::VersionKind,
        note: &str,
    ) -> Result<Version, StoreError> {
        let markdown = self.read_project_draft(project.id())?;
        let parent = project.current_version.clone();
        let mut version = self.create_version(project, kind, parent.clone(), note)?;
        if let Err(error) = self.write_version_draft(&mut version, &markdown) {
            let _ = fs::remove_dir_all(self.version_dir(project.id(), version.id()));
            return Err(error);
        }
        if let Some(parent_id) = parent
            && let Err(error) = self.copy_version_assets(project.id(), &parent_id, version.id())
        {
            let _ = fs::remove_dir_all(self.version_dir(project.id(), version.id()));
            return Err(error);
        }
        self.set_current_version(project, &version)?;
        Ok(version)
    }

    /// Restore a historical snapshot into the working draft and create a new
    /// immutable version for the restore, so history stays append-only.
    ///
    /// The restored version is parented to the source snapshot and becomes the
    /// project's current version. If any step fails, the new snapshot directory
    /// is removed and (when possible) the previous working draft is restored.
    pub fn restore_version(
        &self,
        project: &mut Project,
        version: &Version,
        note: &str,
    ) -> Result<Version, StoreError> {
        if version.project_id != *project.id() {
            return Err(StoreError::VersionProjectMismatch {
                version: version.id.to_string(),
                expected: project.id().to_string(),
                actual: version.project_id.to_string(),
            });
        }
        if !self.version_file(project.id(), version.id()).exists() {
            return Err(StoreError::NotFound {
                path: self.version_file(project.id(), version.id()),
            });
        }

        let markdown = self.read_version_draft(version)?;
        let previous = self.read_project_draft(project.id()).ok();
        let note = if note.trim().is_empty() {
            "恢复历史版本"
        } else {
            note
        };

        let mut restored = self.create_version(
            project,
            crate::version::VersionKind::ManualSave,
            Some(version.id().clone()),
            note,
        )?;

        if let Err(error) = self.write_version_draft(&mut restored, &markdown) {
            let _ = fs::remove_dir_all(self.version_dir(project.id(), restored.id()));
            return Err(error);
        }
        if let Err(error) = self.copy_version_assets(project.id(), version.id(), restored.id()) {
            let _ = fs::remove_dir_all(self.version_dir(project.id(), restored.id()));
            return Err(error);
        }
        if let Err(error) = self.write_project_draft(project.id(), &markdown) {
            let _ = fs::remove_dir_all(self.version_dir(project.id(), restored.id()));
            return Err(error);
        }
        if let Err(error) = self.set_current_version(project, &restored) {
            if let Some(previous) = previous {
                let _ = self.write_project_draft(project.id(), &previous);
            }
            let _ = fs::remove_dir_all(self.version_dir(project.id(), restored.id()));
            return Err(error);
        }

        Ok(restored)
    }

    /// Return the current version when its snapshot matches the working draft,
    /// otherwise create a ManualSave snapshot first. Used before builds so the
    /// EPUB always corresponds to a version.
    pub fn ensure_version_from_draft(
        &self,
        project: &mut Project,
        note: &str,
    ) -> Result<Version, StoreError> {
        let draft = self.read_project_draft(project.id())?;
        if let Some(version_id) = project.current_version.clone()
            && let Ok(version) = self.load_version(project.id(), &version_id)
            && version.draft_hash == content_hash(&draft)
        {
            return Ok(version);
        }
        self.snapshot_project_draft(project, crate::version::VersionKind::ManualSave, note)
    }

    pub fn create_version(
        &self,
        project: &Project,
        kind: crate::version::VersionKind,
        parent: Option<VersionId>,
        note: &str,
    ) -> Result<Version, StoreError> {
        if !self.project_file(project.id()).exists() {
            return Err(StoreError::NotFound {
                path: self.project_file(project.id()),
            });
        }
        let version = Version::new(project.id().clone(), kind, parent, note, now_millis())?;
        let dir = self.version_dir(project.id(), version.id());
        fs::create_dir_all(&dir).map_err(|error| StoreError::io(&dir, error))?;
        self.save_version(&version)?;
        Ok(version)
    }

    pub fn save_version(&self, version: &Version) -> Result<(), StoreError> {
        schema::ensure_current(VERSION_KIND, version.schema_version, VERSION_SCHEMA)?;
        write_json_atomic(
            &self.version_file(version.project_id(), version.id()),
            version,
        )
    }

    pub fn load_version(
        &self,
        project_id: &ProjectId,
        version_id: &VersionId,
    ) -> Result<Version, StoreError> {
        let path = self.version_file(project_id, version_id);
        let value = read_json_value(&path)?;
        let value = schema::apply_migrations(VERSION_KIND, value, VERSION_SCHEMA, &[])?;
        let version: Version =
            serde_json::from_value(value).map_err(|error| StoreError::json(&path, error))?;
        if version.id != *version_id {
            return Err(StoreError::InvalidWorkspace {
                path,
                reason: format!(
                    "version id mismatch: requested {version_id}, found {}",
                    version.id
                ),
            });
        }
        if version.project_id != *project_id {
            return Err(StoreError::VersionProjectMismatch {
                version: version.id.to_string(),
                expected: project_id.to_string(),
                actual: version.project_id.to_string(),
            });
        }
        Ok(version)
    }

    pub fn list_versions(&self, project_id: &ProjectId) -> Result<VersionScan, StoreError> {
        let dir = self.versions_dir(project_id);
        let mut scan = VersionScan::default();
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(scan),
            Err(error) => return Err(StoreError::io(&dir, error)),
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    scan.issues.push(LoadIssue {
                        path: dir.clone(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            if !entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("ver_") {
                continue;
            }
            let id = match VersionId::from_str(&name) {
                Ok(id) => id,
                Err(error) => {
                    scan.issues.push(LoadIssue {
                        path: entry.path(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            match self.load_version(project_id, &id) {
                Ok(version) => scan.versions.push(version),
                Err(error) => scan.issues.push(LoadIssue {
                    path: entry.path(),
                    message: error.to_string(),
                }),
            }
        }
        scan.versions.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        Ok(scan)
    }

    pub fn set_current_version(
        &self,
        project: &mut Project,
        version: &Version,
    ) -> Result<(), StoreError> {
        if version.project_id != *project.id() {
            return Err(StoreError::VersionProjectMismatch {
                version: version.id.to_string(),
                expected: project.id().to_string(),
                actual: version.project_id.to_string(),
            });
        }
        if !self.version_file(project.id(), version.id()).exists() {
            return Err(StoreError::NotFound {
                path: self.version_file(project.id(), version.id()),
            });
        }
        project.current_version = Some(version.id().clone());
        project.touch(now_millis());
        self.save_project(project)
    }

    /// Write an immutable snapshot file. Prefer [`Store::adopt_draft`] or
    /// [`Store::snapshot_project_draft`] so the working draft and current
    /// version pointer stay consistent.
    pub fn write_version_draft(
        &self,
        version: &mut Version,
        markdown: &str,
    ) -> Result<(), StoreError> {
        if markdown.len() as u64 > MAX_MARKDOWN_BYTES {
            return Err(StoreError::TooLarge {
                path: self.version_draft_path(version.project_id(), version.id()),
                size: markdown.len() as u64,
                limit: MAX_MARKDOWN_BYTES,
            });
        }
        let path = self.version_draft_path(version.project_id(), version.id());
        write_text_atomic(&path, markdown)?;
        let stats = text_stats(markdown);
        version.stats.chars = stats.chars;
        version.stats.lines = stats.lines;
        version.stats.annotations = Some(crate::annotations::scan(markdown).len());
        version.draft_hash = content_hash(markdown);
        self.save_version(version)
    }

    pub fn write_version_draft_from_file(
        &self,
        version: &mut Version,
        source: &Path,
    ) -> Result<(), StoreError> {
        let markdown = read_text_limited(source, MAX_MARKDOWN_BYTES)?;
        self.write_version_draft(version, &markdown)
    }

    pub fn read_version_draft(&self, version: &Version) -> Result<String, StoreError> {
        read_text_limited(
            &self.version_draft_path(version.project_id(), version.id()),
            MAX_MARKDOWN_BYTES,
        )
    }

    /// Copy a built EPUB into the version directory with atomic replacement.
    /// Returns the number of bytes copied.
    pub fn copy_version_book(&self, version: &Version, source: &Path) -> Result<u64, StoreError> {
        let destination = self.version_book_path(version.project_id(), version.id());
        copy_atomic(source, &destination)
    }

    /// Carry extracted image assets into a new version snapshot so edited or
    /// rebuilt versions keep resolving `images/...` references.
    fn copy_version_assets(
        &self,
        project_id: &ProjectId,
        from: &VersionId,
        to: &VersionId,
    ) -> Result<(), StoreError> {
        copy_asset_dir(
            &self.version_dir(project_id, from),
            &self.version_dir(project_id, to),
        )
    }

    pub fn save_source_map(
        &self,
        version: &Version,
        map: &SourceMap,
    ) -> Result<Vec<SourceMapIssue>, StoreError> {
        if !self
            .version_file(version.project_id(), version.id())
            .exists()
        {
            return Err(StoreError::NotFound {
                path: self.version_file(version.project_id(), version.id()),
            });
        }
        let mut stored = map.clone();
        stored.schema_version = SOURCE_MAP_SCHEMA;
        let issues = stored.validate();
        write_json_atomic(
            &self.version_source_map_path(version.project_id(), version.id()),
            &stored,
        )?;
        Ok(issues)
    }

    pub fn load_source_map(
        &self,
        project_id: &ProjectId,
        version_id: &VersionId,
    ) -> Result<SourceMap, StoreError> {
        let path = self.version_source_map_path(project_id, version_id);
        let mut map: SourceMap = read_json(&path)?;
        schema::ensure_current(SOURCE_MAP_KIND, map.schema_version, SOURCE_MAP_SCHEMA)?;
        if map.offset_encoding != "utf8"
            && let Ok(markdown) =
                fs::read_to_string(self.version_draft_path(project_id, version_id))
        {
            map.normalize_legacy_offsets(&markdown);
        }
        Ok(map)
    }

    /// Save the generated navigation structure (cleaned TOC with UTF-8 source
    /// offsets) beside the version EPUB for the project/task Structure tabs.
    pub fn save_version_toc(&self, version: &Version, toc: &Value) -> Result<(), StoreError> {
        if !self
            .version_file(version.project_id(), version.id())
            .exists()
        {
            return Err(StoreError::NotFound {
                path: self.version_file(version.project_id(), version.id()),
            });
        }
        write_json_atomic(
            &self.version_toc_path(version.project_id(), version.id()),
            toc,
        )
    }

    pub fn load_version_toc(
        &self,
        project_id: &ProjectId,
        version_id: &VersionId,
    ) -> Result<Value, StoreError> {
        read_json(&self.version_toc_path(project_id, version_id))
    }

    // ------------------------------------------------------------------- tasks

    pub fn save_task(&self, task: &Task) -> Result<(), StoreError> {
        schema::ensure_current(TASK_KIND, task.schema_version, TASK_SCHEMA)?;
        task.input.validate()?;
        write_json_atomic(&self.task_file(task.project_id(), task.id()), task)
    }

    pub fn load_task(&self, project_id: &ProjectId, task_id: &TaskId) -> Result<Task, StoreError> {
        let path = self.task_file(project_id, task_id);
        let value = read_json_value(&path)?;
        let value = schema::apply_migrations(TASK_KIND, value, TASK_SCHEMA, &[])?;
        let task: Task =
            serde_json::from_value(value).map_err(|error| StoreError::json(&path, error))?;
        if task.id != *task_id {
            return Err(StoreError::InvalidWorkspace {
                path,
                reason: format!("task id mismatch: requested {task_id}, found {}", task.id),
            });
        }
        if task.project_id != *project_id {
            return Err(StoreError::InvalidWorkspace {
                path,
                reason: format!(
                    "task {} belongs to project {}, not {}",
                    task.id, task.project_id, project_id
                ),
            });
        }
        Ok(task)
    }

    pub fn list_tasks(&self, project_id: &ProjectId) -> Result<TaskScan, StoreError> {
        let dir = self.tasks_dir(project_id);
        let mut scan = TaskScan::default();
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(scan),
            Err(error) => return Err(StoreError::io(&dir, error)),
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    scan.issues.push(LoadIssue {
                        path: dir.clone(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            if !entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
            {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(stem) = name.strip_suffix(".json") else {
                continue;
            };
            if !stem.starts_with("tsk_") {
                continue;
            }
            let id = match TaskId::from_str(stem) {
                Ok(id) => id,
                Err(error) => {
                    scan.issues.push(LoadIssue {
                        path: entry.path(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            match self.load_task(project_id, &id) {
                Ok(task) => scan.tasks.push(task),
                Err(error) => scan.issues.push(LoadIssue {
                    path: entry.path(),
                    message: error.to_string(),
                }),
            }
        }
        scan.tasks.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        Ok(scan)
    }

    /// Mark queued/running tasks as interrupted after an app restart. Returns
    /// the tasks that changed. Corrupt task files are skipped; use
    /// [`Store::list_tasks`] for the issue list.
    pub fn recover_tasks(&self, project_id: &ProjectId, now: i64) -> Result<Vec<Task>, StoreError> {
        let scan = self.list_tasks(project_id)?;
        let mut recovered = Vec::new();
        for mut task in scan.tasks {
            if task.recover_interrupted(now) {
                self.save_task(&task)?;
                self.append_task_event_at(&task, TaskEvent::Interrupted, now)?;
                recovered.push(task);
            }
        }
        Ok(recovered)
    }

    /// Create a fresh queued task that retries a failed, interrupted or canceled
    /// task. The old task stays in history and the new task points at it through
    /// `parent`. The caller starts the returned task and submits it to the
    /// sidecar; secrets (PDF passwords) are never copied from the old record.
    pub fn retry_task(
        &self,
        project_id: &ProjectId,
        task_id: &TaskId,
        now: i64,
    ) -> Result<Task, StoreError> {
        self.retry_task_with(project_id, task_id, now, |_| {})
    }

    /// Same as [`Store::retry_task`], but lets the caller adjust the cloned
    /// input (for example the per-run OCR cache choice) before the child task
    /// is written once and its Created event is appended.
    pub fn retry_task_with(
        &self,
        project_id: &ProjectId,
        task_id: &TaskId,
        now: i64,
        edit: impl FnOnce(&mut Task),
    ) -> Result<Task, StoreError> {
        let original = self.load_task(project_id, task_id)?;
        if !matches!(
            original.status,
            TaskStatus::Failed | TaskStatus::Interrupted | TaskStatus::Canceled
        ) {
            return Err(StoreError::Model(ModelError::Invalid(format!(
                "只有失败、中断或取消的任务可以重试（当前状态：{}）",
                original.status.label()
            ))));
        }
        let mut task = Task::new(
            project_id.clone(),
            original.kind,
            original.input.clone(),
            now,
        )
        .with_parent(original.id.clone());
        edit(&mut task);
        self.save_task(&task)?;
        self.append_task_event_at(&task, TaskEvent::Created, now)?;
        Ok(task)
    }

    pub fn append_task_event(&self, task: &Task, event: TaskEvent) -> Result<(), StoreError> {
        self.append_task_event_at(task, event, now_millis())
    }

    fn append_task_event_at(
        &self,
        task: &Task,
        event: TaskEvent,
        at: i64,
    ) -> Result<(), StoreError> {
        let path = self.task_events_path(task.project_id(), task.id());
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| StoreError::io(parent, error))?;
        }
        let record = TaskEventRecord { at, event };
        let mut line =
            serde_json::to_vec(&record).map_err(|error| StoreError::json(&path, error))?;
        line.push(b'\n');
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|error| StoreError::io(&path, error))?;
        file.write_all(&line)
            .map_err(|error| StoreError::io(&path, error))?;
        file.flush().map_err(|error| StoreError::io(&path, error))
    }

    pub fn read_task_events(&self, task: &Task) -> Result<Vec<TaskEventRecord>, StoreError> {
        let path = self.task_events_path(task.project_id(), task.id());
        let metadata = fs::metadata(&path).map_err(|error| map_io(&path, error))?;
        if metadata.len() > MAX_EVENT_LOG_BYTES {
            return Err(StoreError::TooLarge {
                path,
                size: metadata.len(),
                limit: MAX_EVENT_LOG_BYTES,
            });
        }
        let file = File::open(&path).map_err(|error| StoreError::io(&path, error))?;
        let mut records = Vec::new();
        for (line_number, line) in io::BufRead::lines(io::BufReader::new(file)).enumerate() {
            let line = line.map_err(|error| StoreError::io(&path, error))?;
            if line.trim().is_empty() {
                continue;
            }
            let record: TaskEventRecord =
                serde_json::from_str(&line).map_err(|error| StoreError::InvalidWorkspace {
                    path: path.clone(),
                    reason: format!("event line {}: {error}", line_number + 1),
                })?;
            records.push(record);
        }
        Ok(records)
    }

    // --------------------------------------------------------------- workspace

    fn create_marker(&self) -> Result<(), StoreError> {
        let marker = WorkspaceMarker {
            schema_version: WORKSPACE_SCHEMA,
            kind: "ebookcraft-workspace".to_string(),
            created_at: now_millis(),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
        };
        let bytes = serde_json::to_vec_pretty(&marker)
            .map_err(|error| StoreError::json(self.marker_path(), error))?;
        let path = self.marker_path();
        match write_new_file(&path, &bytes) {
            Ok(()) => Ok(()),
            // Another instance won the initialization race; `read_marker` will
            // validate what it wrote.
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            Err(error) => Err(StoreError::io(&path, error)),
        }
    }

    fn read_marker(&self) -> Result<WorkspaceMarker, StoreError> {
        let path = self.marker_path();
        let value = read_json_value(&path)?;
        let value = schema::apply_migrations(WORKSPACE_KIND, value, WORKSPACE_SCHEMA, &[])?;
        let marker: WorkspaceMarker =
            serde_json::from_value(value).map_err(|error| StoreError::json(&path, error))?;
        if marker.kind != "ebookcraft-workspace" {
            return Err(StoreError::InvalidWorkspace {
                path,
                reason: format!("unexpected kind {:?}", marker.kind),
            });
        }
        schema::ensure_current(WORKSPACE_KIND, marker.schema_version, WORKSPACE_SCHEMA)?;
        if marker.created_at < 0 {
            return Err(StoreError::InvalidWorkspace {
                path,
                reason: "createdAt is negative".to_string(),
            });
        }
        if marker.app_version.trim().is_empty() {
            return Err(StoreError::InvalidWorkspace {
                path,
                reason: "appVersion is empty".to_string(),
            });
        }
        Ok(marker)
    }
}

// -------------------------------------------------------------------- helpers

fn map_io(path: &Path, error: io::Error) -> StoreError {
    if error.kind() == io::ErrorKind::NotFound {
        StoreError::NotFound {
            path: path.to_path_buf(),
        }
    } else {
        StoreError::io(path, error)
    }
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, StoreError> {
    let metadata = fs::metadata(path).map_err(|error| map_io(path, error))?;
    if metadata.len() > MAX_JSON_BYTES {
        return Err(StoreError::TooLarge {
            path: path.to_path_buf(),
            size: metadata.len(),
            limit: MAX_JSON_BYTES,
        });
    }
    let bytes = fs::read(path).map_err(|error| StoreError::io(path, error))?;
    serde_json::from_slice(&bytes).map_err(|error| StoreError::json(path, error))
}

fn read_json_value(path: &Path) -> Result<Value, StoreError> {
    read_json(path)
}

fn read_text_limited(path: &Path, limit: u64) -> Result<String, StoreError> {
    let metadata = fs::metadata(path).map_err(|error| map_io(path, error))?;
    if metadata.len() > limit {
        return Err(StoreError::TooLarge {
            path: path.to_path_buf(),
            size: metadata.len(),
            limit,
        });
    }
    let mut file = File::open(path).map_err(|error| StoreError::io(path, error))?;
    let mut text = String::new();
    file.read_to_string(&mut text)
        .map_err(|error| StoreError::io(path, error))?;
    Ok(text)
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), StoreError> {
    let mut bytes =
        serde_json::to_vec_pretty(value).map_err(|error| StoreError::json(path, error))?;
    bytes.push(b'\n');
    write_bytes_atomic(path, &bytes)
}

fn write_text_atomic(path: &Path, text: &str) -> Result<(), StoreError> {
    write_bytes_atomic(path, text.as_bytes())
}

fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    let parent = path.parent().ok_or_else(|| StoreError::InvalidWorkspace {
        path: path.to_path_buf(),
        reason: "file has no parent directory".to_string(),
    })?;
    fs::create_dir_all(parent).map_err(|error| StoreError::io(parent, error))?;
    let mut temp = NamedTempFile::new_in(parent).map_err(|error| StoreError::io(parent, error))?;
    temp.write_all(bytes)
        .map_err(|error| StoreError::io(path, error))?;
    temp.flush().map_err(|error| StoreError::io(path, error))?;
    temp.as_file()
        .sync_all()
        .map_err(|error| StoreError::io(path, error))?;
    temp.persist(path)
        .map_err(|error| StoreError::io(path, error.error))?;
    Ok(())
}

/// Create a file only if it does not exist. Used for the workspace marker so
/// two simultaneous first launches cannot silently overwrite each other.
fn write_new_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

const ASSET_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "gif", "svg", "webp", "bmp"];

fn copy_asset_dir(from: &Path, to: &Path) -> Result<(), StoreError> {
    let entries = match fs::read_dir(from) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(StoreError::io(from, error)),
    };
    for entry in entries {
        let entry = entry.map_err(|error| StoreError::io(from, error))?;
        let file_type = entry
            .file_type()
            .map_err(|error| StoreError::io(entry.path(), error))?;
        let target = to.join(entry.file_name());
        if file_type.is_dir() {
            copy_asset_dir(&entry.path(), &target)?;
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let extension = entry
            .path()
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !ASSET_EXTENSIONS.contains(&extension.as_str()) {
            continue;
        }
        copy_atomic(&entry.path(), &target)?;
    }
    Ok(())
}

fn copy_atomic(source: &Path, destination: &Path) -> Result<u64, StoreError> {
    if source == destination {
        let metadata = fs::metadata(source).map_err(|error| map_io(source, error))?;
        return Ok(metadata.len());
    }
    let parent = destination
        .parent()
        .ok_or_else(|| StoreError::InvalidWorkspace {
            path: destination.to_path_buf(),
            reason: "file has no parent directory".to_string(),
        })?;
    fs::create_dir_all(parent).map_err(|error| StoreError::io(parent, error))?;
    let mut input = File::open(source).map_err(|error| StoreError::io(source, error))?;
    let mut temp = NamedTempFile::new_in(parent).map_err(|error| StoreError::io(parent, error))?;
    let copied = io::copy(&mut input, temp.as_file_mut())
        .map_err(|error| StoreError::io(destination, error))?;
    temp.as_file()
        .sync_all()
        .map_err(|error| StoreError::io(destination, error))?;
    temp.persist(destination)
        .map_err(|error| StoreError::io(destination, error.error))?;
    Ok(copied)
}
