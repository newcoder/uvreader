use std::fs;
use std::path::PathBuf;
use std::str::FromStr;

use ebookcraft_core::{
    ProjectId, ProjectSource, SourceKind, SourceMap, Store, StoreError, Task, TaskArtifacts,
    TaskEvent, TaskInput, TaskKind, TaskStatus, TaskSummary, VersionKind, now_millis,
};
use tempfile::TempDir;

fn open_store() -> (TempDir, Store) {
    let temp = TempDir::new().unwrap();
    let store = Store::open(temp.path().join("workspace")).unwrap();
    (temp, store)
}

fn pdf_source() -> ProjectSource {
    ProjectSource::new(SourceKind::Pdf, r"C:\书籍\源文件.pdf").with_pages("1-20")
}

fn create_project(store: &Store) -> ebookcraft_core::Project {
    store.create_project("纽扣排版测试", pdf_source()).unwrap()
}

fn sidecar_map() -> SourceMap {
    let value = serde_json::json!({
        "mode": "page-markers",
        "pdfPath": "C:\\书籍\\源文件.pdf",
        "contentListPath": "C:\\work\\content_list.json",
        "markdownPath": "C:\\work\\polish.md",
        "pages": 12,
        "stats": {
            "images": 3,
            "tables": 1,
            "unmatched": 0,
            "mapped": 19,
            "mdBlocks": 19,
            "exact": 15,
            "coverage": 1.0
        },
        "groups": [{
            "page": 1,
            "printed": 0,
            "blocks": [{
                "mdStart": 0,
                "kind": "heading",
                "page": 1,
                "printed": 0,
                "bbox": [10.0, 20.0, 300.0, 80.0],
                "score": 1.0,
                "text": "标题",
                "srcType": "text"
            }]
        }]
    });
    serde_json::from_value(value).unwrap()
}

#[test]
fn workspace_initializes_empty_directory() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("新工作区");
    let store = Store::open(&root).unwrap();
    assert!(store.marker_path().exists());
    assert!(store.projects_dir().is_dir());
    assert!(Store::open(&root).is_ok());
}

#[test]
fn moves_project_to_trash_without_listing_it() {
    let (_temp, store) = open_store();
    let project = create_project(&store);
    let project_id = project.id().clone();
    store.write_project_draft(&project_id, "# 草稿\n").unwrap();
    let moved = store.move_project_to_trash(&project_id).unwrap();
    assert!(moved.starts_with(store.trash_dir()));
    assert!(moved.join("project.json").is_file());
    assert!(moved.join("draft.md").is_file());
    assert!(!store.project_dir(&project_id).exists());
    assert!(store.list_projects().unwrap().projects.is_empty());
    let missing = store.move_project_to_trash(&project_id).unwrap_err();
    assert!(matches!(missing, StoreError::NotFound { .. }));

    let second = create_project(&store);
    let second_moved = store.move_project_to_trash(second.id()).unwrap();
    assert!(second_moved.starts_with(store.trash_dir()));
    assert_ne!(second_moved, moved);
    assert_eq!(fs::read_dir(store.trash_dir()).unwrap().count(), 2);
}

#[test]
fn workspace_rejects_unrelated_non_empty_directory() {
    let temp = TempDir::new().unwrap();
    fs::write(temp.path().join("random.txt"), "not a workspace").unwrap();
    let error = Store::open(temp.path()).unwrap_err();
    assert!(matches!(error, StoreError::NotAWorkspace(_)));
}

#[test]
fn project_roundtrips_and_replaces_atomically() {
    let (_temp, store) = open_store();
    let mut project = create_project(&store);
    project.name = "改名后的项目".to_string();
    project.touch(now_millis());
    store.save_project(&project).unwrap();
    store.save_project(&project).unwrap();

    let loaded = store.load_project(project.id()).unwrap();
    assert_eq!(loaded, project);

    let files: Vec<String> = fs::read_dir(store.project_dir(project.id()))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
        })
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(files, vec!["project.json".to_string()]);
}

#[test]
fn project_list_reports_corrupt_and_future_schema() {
    let (_temp, store) = open_store();
    let project = create_project(&store);
    let path = store.project_file(project.id());

    fs::write(&path, "{ not json").unwrap();
    let scan = store.list_projects().unwrap();
    assert!(scan.projects.is_empty());
    assert_eq!(scan.issues.len(), 1);
    assert!(matches!(
        store.load_project(project.id()).unwrap_err(),
        StoreError::Json { .. }
    ));

    fs::write(&path, r#"{"schemaVersion": 99}"#).unwrap();
    let scan = store.list_projects().unwrap();
    assert!(scan.projects.is_empty());
    assert_eq!(scan.issues.len(), 1);
    assert!(matches!(
        store.load_project(project.id()).unwrap_err(),
        StoreError::Schema(ebookcraft_core::SchemaError::Future { .. })
    ));
}

#[test]
fn future_workspace_schema_is_rejected() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("workspace");
    Store::open(&root).unwrap();
    fs::write(
        root.join("workspace.json"),
        r#"{"schemaVersion":99,"kind":"ebookcraft-workspace","createdAt":1,"appVersion":"x"}"#,
    )
    .unwrap();
    assert!(matches!(
        Store::open(&root).unwrap_err(),
        StoreError::Schema(ebookcraft_core::SchemaError::Future { .. })
    ));
}

#[test]
fn version_draft_becomes_current_and_can_be_read() {
    let (_temp, store) = open_store();
    let mut project = create_project(&store);
    let mut version = store
        .create_version(&project, VersionKind::Extract, None, "首次提取")
        .unwrap();

    store
        .write_version_draft(&mut version, "# 标题\n\n正文第一段。\n")
        .unwrap();
    assert!(version.stats.chars > 0);
    assert_eq!(version.stats.lines, 3);
    assert!(!version.draft_hash.is_empty());

    store.set_current_version(&mut project, &version).unwrap();
    let loaded_project = store.load_project(project.id()).unwrap();
    assert_eq!(loaded_project.current_version.as_ref(), Some(version.id()));

    let loaded = store.load_version(project.id(), version.id()).unwrap();
    assert_eq!(loaded.stats, version.stats);
    assert_eq!(loaded.draft_hash, version.draft_hash);
    assert_eq!(
        store.read_version_draft(&loaded).unwrap(),
        "# 标题\n\n正文第一段。\n"
    );

    let versions = store.list_versions(project.id()).unwrap();
    assert_eq!(versions.versions.len(), 1);
    assert!(versions.issues.is_empty());
}

#[test]
fn working_draft_is_separate_from_version_snapshots() {
    let (_temp, store) = open_store();
    let mut project = create_project(&store);

    let first = store
        .adopt_draft(&mut project, "# 第一版\n", VersionKind::Extract, "提取")
        .unwrap();
    assert_eq!(
        store.read_project_draft(project.id()).unwrap(),
        "# 第一版\n"
    );
    assert_eq!(store.read_version_draft(&first).unwrap(), "# 第一版\n");

    store
        .write_project_draft(project.id(), "# 第二版编辑中\n")
        .unwrap();
    assert_eq!(
        store.read_project_draft(project.id()).unwrap(),
        "# 第二版编辑中\n"
    );
    assert_eq!(
        store.read_version_draft(&first).unwrap(),
        "# 第一版\n",
        "snapshot must not change when the working draft changes"
    );

    let loaded = store.load_project(project.id()).unwrap();
    assert_eq!(loaded.current_version.as_ref(), Some(first.id()));

    let second = store
        .snapshot_project_draft(&mut project, VersionKind::ManualSave, "定稿")
        .unwrap();
    assert_eq!(second.parent.as_ref(), Some(first.id()));
    assert_eq!(
        store.read_version_draft(&second).unwrap(),
        "# 第二版编辑中\n"
    );
    assert_eq!(
        store
            .load_project(project.id())
            .unwrap()
            .current_version
            .as_ref(),
        Some(second.id())
    );
    assert_eq!(store.list_versions(project.id()).unwrap().versions.len(), 2);
}

#[test]
fn imports_markdown_project_with_working_draft_and_snapshot() {
    let (_temp, store) = open_store();
    let markdown = "# 导入书\n\n正文。\n";
    let (project, version) = store
        .import_markdown_project("导入书", "D:\\books\\导入书.md", markdown)
        .unwrap();

    assert_eq!(project.current_version.as_ref(), Some(version.id()));
    assert_eq!(version.kind, VersionKind::Extract);
    assert_eq!(store.read_project_draft(project.id()).unwrap(), markdown);
    assert_eq!(store.read_version_draft(&version).unwrap(), markdown);
    assert!(version.stats.chars > 0);
    assert_eq!(store.list_projects().unwrap().projects.len(), 1);
}

#[test]
fn imports_plain_text_project_with_working_draft_and_snapshot() {
    let (_temp, store) = open_store();
    let text = "第一章 潮汐\n\n海面很平静。\n\n第二章 归航\n\n船回来了。\n";
    let (project, version) = store
        .import_text_project("文本小说", "D:\\books\\潮汐.txt", text)
        .unwrap();

    assert_eq!(project.source.kind, SourceKind::Text);
    assert_eq!(project.current_version.as_ref(), Some(version.id()));
    assert_eq!(version.kind, VersionKind::Extract);
    assert_eq!(version.note, "导入 TXT");
    assert_eq!(store.read_project_draft(project.id()).unwrap(), text);
    assert_eq!(store.read_version_draft(&version).unwrap(), text);
    assert!(version.stats.chars > 0);
    let loaded = store.load_project(project.id()).unwrap();
    assert_eq!(loaded.source.kind, SourceKind::Text);
    assert_eq!(loaded.source.path, PathBuf::from("D:\\books\\潮汐.txt"));
    let mut project = loaded;
    project
        .set_translation(ebookcraft_core::TranslationSettings {
            mode: ebookcraft_core::TranslationMode::Stacked,
            target: "en".to_string(),
            glossary: "潮汐=Tide".to_string(),
            ..Default::default()
        })
        .unwrap();
    store.save_project(&project).unwrap();
    let reloaded = store.load_project(project.id()).unwrap();
    assert_eq!(
        reloaded.translation.mode,
        ebookcraft_core::TranslationMode::Stacked
    );
    assert_eq!(reloaded.translation.glossary, "潮汐=Tide");
    let raw: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(store.project_file(project.id())).unwrap())
            .unwrap();
    assert_eq!(raw["source"]["kind"], "text");
}

#[test]
fn annotation_count_is_captured_in_version_stats() {
    let (_temp, store) = open_store();
    let mut project = create_project(&store);
    let markdown =
        "正文<sup>1</sup><!-- polish:marker m1 chapter=ch-001 page=0 label=\"1\" -->注释一。\n";
    let version = store
        .adopt_draft(&mut project, markdown, VersionKind::Extract, "标注")
        .unwrap();
    assert_eq!(version.stats.annotations, Some(1));

    let loaded = store.load_version(project.id(), version.id()).unwrap();
    assert_eq!(loaded.stats.annotations, Some(1));
}

#[test]
fn ensure_version_from_draft_reuses_unchanged_snapshot() {
    let (_temp, store) = open_store();
    let mut project = create_project(&store);
    let first = store
        .adopt_draft(&mut project, "# 第一版\n", VersionKind::Extract, "第一版")
        .unwrap();

    let same = store
        .ensure_version_from_draft(&mut project, "构建前保存")
        .unwrap();
    assert_eq!(same.id(), first.id());
    assert_eq!(store.list_versions(project.id()).unwrap().versions.len(), 1);

    store
        .write_project_draft(project.id(), "# 第二版\n")
        .unwrap();
    let changed = store
        .ensure_version_from_draft(&mut project, "构建前保存")
        .unwrap();
    assert_ne!(changed.id(), first.id());
    assert_eq!(changed.note, "构建前保存");
    assert_eq!(store.read_version_draft(&changed).unwrap(), "# 第二版\n");
    assert_eq!(store.list_versions(project.id()).unwrap().versions.len(), 2);
}

#[test]
fn restores_version_as_new_snapshot() {
    let (_temp, store) = open_store();
    let mut project = create_project(&store);

    let first = store
        .adopt_draft(&mut project, "# 第一版\n", VersionKind::Extract, "第一版")
        .unwrap();
    store
        .write_project_draft(project.id(), "# 第二版\n")
        .unwrap();
    let _second = store
        .snapshot_project_draft(&mut project, VersionKind::ManualSave, "第二版")
        .unwrap();

    let restored = store
        .restore_version(&mut project, &first, "恢复自第一版")
        .unwrap();

    assert_eq!(
        store.read_project_draft(project.id()).unwrap(),
        "# 第一版\n"
    );
    assert_eq!(store.read_version_draft(&restored).unwrap(), "# 第一版\n");
    assert_eq!(restored.parent.as_ref(), Some(first.id()));
    assert_eq!(restored.note, "恢复自第一版");
    assert_eq!(
        store
            .load_project(project.id())
            .unwrap()
            .current_version
            .as_ref(),
        Some(restored.id())
    );
    assert_eq!(store.list_versions(project.id()).unwrap().versions.len(), 3);
}

#[test]
fn version_book_copy_is_atomic_and_complete() {
    let (temp, store) = open_store();
    let project = create_project(&store);
    let version = store
        .create_version(&project, VersionKind::Extract, None, "书")
        .unwrap();
    let source = temp.path().join("book.epub");
    fs::write(&source, b"epub-bytes").unwrap();
    assert_eq!(store.copy_version_book(&version, &source).unwrap(), 10);
    assert_eq!(
        fs::read(store.version_book_path(project.id(), version.id())).unwrap(),
        b"epub-bytes"
    );
}

#[test]
fn source_map_roundtrips_sidecar_shape_and_adds_schema() {
    let (_temp, store) = open_store();
    let project = create_project(&store);
    let version = store
        .create_version(&project, VersionKind::Extract, None, "映射")
        .unwrap();

    let map = sidecar_map();
    let issues = store.save_source_map(&version, &map).unwrap();
    assert!(issues.is_empty());

    let path = store.version_source_map_path(project.id(), version.id());
    let value: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(value["schemaVersion"], 1);
    assert_eq!(value["groups"][0]["blocks"][0]["mdStart"], 0);

    let loaded = store.load_source_map(project.id(), version.id()).unwrap();
    assert_eq!(loaded.mode, map.mode);
    assert_eq!(loaded.pages, 12);
    assert_eq!(loaded.groups.len(), 1);
    assert!(loaded.validate().is_empty());
}

#[test]
fn legacy_source_map_offsets_are_normalized_on_load() {
    let (_temp, store) = open_store();
    let markdown = "# 封面\n\n正文。\n";
    let (project, version) = store
        .import_markdown_project("旧映射", "C:\\旧.md", markdown)
        .unwrap();
    let map: SourceMap = serde_json::from_value(serde_json::json!({
        "mode": "page-markers",
        "pages": 2,
        "groups": [{
            "page": 1,
            "printed": 0,
            "blocks": [
                {
                    "mdStart": 0,
                    "kind": "text",
                    "page": 1,
                    "printed": 0,
                    "score": 1.0,
                    "text": "封面"
                },
                {
                    "mdStart": 6,
                    "kind": "text",
                    "page": 2,
                    "printed": 0,
                    "score": 1.0,
                    "text": "正文。"
                }
            ]
        }]
    }))
    .unwrap();
    assert!(store.save_source_map(&version, &map).unwrap().is_empty());
    let loaded = store.load_source_map(project.id(), version.id()).unwrap();
    assert_eq!(loaded.offset_encoding, "utf8");
    assert_eq!(loaded.groups[0].blocks[1].md_start, 10);
}

#[test]
fn version_toc_roundtrips_through_atomic_store() {
    let (_temp, store) = open_store();
    let markdown = "# 第一章\n\n正文。\n";
    let (project, version) = store
        .import_markdown_project("目录结构", "C:\\书.md", markdown)
        .unwrap();
    let toc = serde_json::json!({
        "source": "upstream",
        "entries": [
            { "title": "第一章", "level": 1, "offset": 0, "file": "chapter-001.xhtml" }
        ]
    });
    store.save_version_toc(&version, &toc).unwrap();
    let path = store.version_toc_path(project.id(), version.id());
    assert!(path.is_file());
    let loaded = store.load_version_toc(project.id(), version.id()).unwrap();
    assert_eq!(loaded, toc);
}

#[test]
fn task_lifecycle_survives_reload_and_recovers_interrupted() {
    let (_temp, store) = open_store();
    let project = create_project(&store);

    let mut done = Task::new(
        project.id().clone(),
        TaskKind::Extract,
        TaskInput::new(project.source_path().to_path_buf()).with_pages("1-20"),
        1_000,
    );
    store.save_task(&done).unwrap();
    done.start(1_100).unwrap();
    done.progress("extracting", "提交 MinerU 提取").unwrap();
    done.succeed(
        2_000,
        TaskArtifacts {
            markdown: Some(PathBuf::from("draft.md")),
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
    store.save_task(&done).unwrap();

    let loaded = store.load_task(project.id(), done.id()).unwrap();
    assert_eq!(loaded.status, TaskStatus::Succeeded);
    assert_eq!(loaded.summary.chapters, 12);
    assert!(store.recover_tasks(project.id(), 3_000).unwrap().is_empty());

    let mut running = Task::new(
        project.id().clone(),
        TaskKind::Extract,
        TaskInput::new(project.source_path().to_path_buf()),
        4_000,
    );
    running.start(4_100).unwrap();
    store.save_task(&running).unwrap();

    let recovered = store.recover_tasks(project.id(), 5_000).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].status, TaskStatus::Interrupted);
    let loaded = store.load_task(project.id(), running.id()).unwrap();
    assert_eq!(loaded.status, TaskStatus::Interrupted);

    let events = store.read_task_events(&loaded).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event, TaskEvent::Interrupted);
    assert_eq!(events[0].at, 5_000);
}

#[test]
fn task_events_append_and_read() {
    let (_temp, store) = open_store();
    let project = create_project(&store);
    let mut task = Task::new(
        project.id().clone(),
        TaskKind::Extract,
        TaskInput::new(project.source_path().to_path_buf()),
        1,
    );
    store.save_task(&task).unwrap();
    task.start(2).unwrap();
    store.save_task(&task).unwrap();
    store.append_task_event(&task, TaskEvent::Started).unwrap();
    store
        .append_task_event(
            &task,
            TaskEvent::Log {
                message: "hello".to_string(),
            },
        )
        .unwrap();

    let events = store.read_task_events(&task).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event, TaskEvent::Started);
    assert_eq!(
        events[1].event,
        TaskEvent::Log {
            message: "hello".to_string()
        }
    );
}

#[test]
fn unicode_project_name_and_source_path_roundtrip() {
    let (_temp, store) = open_store();
    let project = store
        .create_project(
            "中文书名 · 第一卷",
            ProjectSource::new(SourceKind::Markdown, "D:\\书籍\\中文 源文件.md"),
        )
        .unwrap();
    let loaded = store.load_project(project.id()).unwrap();
    assert_eq!(loaded.name, "中文书名 · 第一卷");
    assert_eq!(
        loaded.source.path,
        PathBuf::from("D:\\书籍\\中文 源文件.md")
    );
}

#[test]
fn serialized_state_has_no_password_key() {
    let (_temp, store) = open_store();
    let mut source = pdf_source();
    source.needs_password = true;
    let project = store.create_project("加密书", source).unwrap();
    let value = serde_json::to_value(&project).unwrap();

    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            serde_json::Value::Object(map) => {
                for (key, child) in map {
                    assert_ne!(key.to_ascii_lowercase(), "password", "secret key leaked");
                    pending.push(child);
                }
            }
            serde_json::Value::Array(items) => pending.extend(items),
            _ => {}
        }
    }

    let raw = fs::read_to_string(store.project_file(project.id())).unwrap();
    assert!(!raw.contains("\"password\""));
    assert!(raw.contains("\"needsPassword\""));
}

#[test]
fn workspace_lock_is_exclusive_and_released_on_drop() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("workspace");
    let store = Store::open(&root).unwrap();
    let lock = store.acquire_lock().unwrap();
    assert!(lock.path().is_file());
    let second = Store::open(&root).unwrap();
    assert!(matches!(
        second.acquire_lock().unwrap_err(),
        StoreError::WorkspaceLocked(path) if path == lock.path()
    ));
    drop(lock);
    let relocked = store.acquire_lock().unwrap();
    drop(relocked);
}

#[test]
fn retry_creates_a_new_queued_child_and_keeps_history() {
    let (_temp, store) = open_store();
    let project = create_project(&store);
    let mut failed = Task::new(
        project.id().clone(),
        TaskKind::Extract,
        TaskInput::new(project.source_path().to_path_buf()).with_pages("2-4"),
        1_000,
    );
    store.save_task(&failed).unwrap();
    failed.start(1_100).unwrap();
    failed.fail(1_200, "识别失败").unwrap();
    store.save_task(&failed).unwrap();

    let retried = store.retry_task(project.id(), failed.id(), 2_000).unwrap();
    assert_ne!(retried.id(), failed.id());
    assert_eq!(retried.parent.as_ref(), Some(failed.id()));
    assert_eq!(retried.status, TaskStatus::Queued);
    assert_eq!(retried.kind, failed.kind);
    assert_eq!(retried.input, failed.input);
    assert_eq!(retried.attempts, 0);
    assert_eq!(
        store.load_task(project.id(), failed.id()).unwrap().status,
        TaskStatus::Failed,
        "the original task record must stay untouched"
    );
    let events = store.read_task_events(&retried).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event, TaskEvent::Created);
    assert_eq!(events[0].at, 2_000);
    assert!(
        store.retry_task(project.id(), retried.id(), 2_100).is_err(),
        "only terminal failure states can be retried"
    );
    let mut settled = retried.clone();
    settled.start(2_100).unwrap();
    settled.fail(2_200, "再次失败").unwrap();
    store.save_task(&settled).unwrap();

    let retried_without_cache = store
        .retry_task_with(project.id(), settled.id(), 2_300, |task| {
            task.input.use_ocr_cache = false;
        })
        .unwrap();
    assert!(!retried_without_cache.input.use_ocr_cache);
    assert!(
        !store
            .load_task(project.id(), retried_without_cache.id())
            .unwrap()
            .input
            .use_ocr_cache
    );
    let mut without_cache = retried_without_cache.clone();
    without_cache.start(2_310).unwrap();
    without_cache.fail(2_320, "再次失败").unwrap();
    store.save_task(&without_cache).unwrap();

    let mut active = Task::new(
        project.id().clone(),
        TaskKind::Rebuild,
        TaskInput::new(project.source_path().to_path_buf()),
        3_000,
    );
    active.start(3_100).unwrap();
    store.save_task(&active).unwrap();
    assert!(store.retry_task(project.id(), active.id(), 3_200).is_err());
    active.fail(3_300, "放弃").unwrap();
    store.save_task(&active).unwrap();

    let mut interrupted = Task::new(
        project.id().clone(),
        TaskKind::Rebuild,
        TaskInput::new(project.source_path().to_path_buf()),
        4_000,
    );
    interrupted.start(4_100).unwrap();
    store.save_task(&interrupted).unwrap();
    let recovered = store.recover_tasks(project.id(), 4_200).unwrap();
    assert_eq!(recovered.len(), 1);
    let retried_interrupted = store
        .retry_task(project.id(), interrupted.id(), 4_300)
        .unwrap();
    assert_eq!(retried_interrupted.parent.as_ref(), Some(interrupted.id()));
    assert_eq!(retried_interrupted.status, TaskStatus::Queued);
}

#[test]
fn version_snapshots_inherit_image_assets() {
    let temp = TempDir::new().unwrap();
    let store = Store::open(temp.path().join("workspace")).unwrap();
    let markdown = "# 第一章\n\n![图](images/a.png)\n";
    let (mut project, first) = store
        .import_markdown_project("图文书", temp.path().join("book.md"), markdown)
        .unwrap();
    let image_dir = store.version_dir(project.id(), first.id()).join("images");
    fs::create_dir_all(&image_dir).unwrap();
    fs::write(image_dir.join("a.png"), b"png-bytes").unwrap();
    fs::write(image_dir.join("notes.txt"), b"skip").unwrap();

    store
        .write_project_draft(
            project.id(),
            "# 第一章\n\n![图](images/a.png)\n\n新增正文。\n",
        )
        .unwrap();
    let second = store
        .snapshot_project_draft(&mut project, VersionKind::ManualSave, "编辑后保存")
        .unwrap();
    assert_ne!(second.id(), first.id());
    let copied = store
        .version_dir(project.id(), second.id())
        .join("images")
        .join("a.png");
    assert_eq!(fs::read(&copied).unwrap(), b"png-bytes");
    assert!(
        !store
            .version_dir(project.id(), second.id())
            .join("images")
            .join("notes.txt")
            .exists()
    );

    let restored = store.restore_version(&mut project, &first, "").unwrap();
    let restored_image = store
        .version_dir(project.id(), restored.id())
        .join("images")
        .join("a.png");
    assert_eq!(fs::read(&restored_image).unwrap(), b"png-bytes");
}

#[test]
fn toolchain_settings_roundtrip_validate_and_default_when_missing() {
    use ebookcraft_core::ToolchainSettings;
    let (temp, store) = open_store();
    assert_eq!(
        store.load_toolchain_settings().unwrap(),
        ToolchainSettings::default()
    );
    let settings = ToolchainSettings {
        calibre_path: "  C:\\Program Files\\Calibre2\\ebook-convert.exe  ".to_string(),
        docvortex_path: "docvortex".to_string(),
        python_path: "C:\\Python312\\python.exe".to_string(),
        ocr_sidecar_exe: "C:\\tools\\ocr.exe".to_string(),
        ocr_sidecar_dir: "C:\\tools\\pdf_tool".to_string(),
    };
    store.save_toolchain_settings(&settings).unwrap();
    let loaded = store.load_toolchain_settings().unwrap();
    assert_eq!(
        loaded.calibre_path,
        "C:\\Program Files\\Calibre2\\ebook-convert.exe"
    );
    assert_eq!(loaded.docvortex_path, "docvortex");
    assert_eq!(loaded.ocr_sidecar_dir, "C:\\tools\\pdf_tool");
    assert!(
        temp.path()
            .join("workspace")
            .join("toolchain.json")
            .is_file()
    );

    let bad = ToolchainSettings {
        python_path: "python\nrm".to_string(),
        ..ToolchainSettings::default()
    };
    assert!(store.save_toolchain_settings(&bad).is_err());
    let mut future = temp.path().join("workspace").join("future-project");
    future.push("project.json");
    fs::create_dir_all(future.parent().unwrap()).unwrap();
    fs::write(
        temp.path().join("workspace").join("toolchain.json"),
        "{not json",
    )
    .unwrap();
    assert!(store.load_toolchain_settings().is_err());
}

#[test]
fn ids_cannot_escape_the_workspace() {
    assert!(ProjectId::from_str("prj_../evil").is_err());
    assert!(ProjectId::from_str("prj_..\\evil").is_err());
    assert!(ProjectId::from_str("prj_a/b").is_err());
    assert!(ProjectId::from_str("prj_ok-1_2").is_ok());
    assert!(ProjectId::from_str("tsk_abc").is_err());
}
