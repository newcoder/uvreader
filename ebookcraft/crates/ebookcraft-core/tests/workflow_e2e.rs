// End-to-end workspace flows across the core crate: import, draft/autosave,
// annotations, publish checks, source maps, versions/restore/export copies,
// PDF extraction task artifacts, crash recovery/retry and reload persistence.
use std::fs;
use std::path::PathBuf;

use ebookcraft_core::annotations::{self, Scope};
use ebookcraft_core::checks::publish_issues;
use ebookcraft_core::{
    ProjectSource, SourceKind, SourceMap, Store, Task, TaskArtifacts, TaskEvent, TaskInput,
    TaskKind, TaskStatus, TaskSummary, VersionKind, content_hash, diff_lines, now_millis,
};
use serde_json::json;
use tempfile::TempDir;

fn open_store() -> (TempDir, Store) {
    let temp = TempDir::new().unwrap();
    let store = Store::open(temp.path().join("工作区")).unwrap();
    (temp, store)
}

fn source_map_json(markdown: &str, second_start: usize) -> serde_json::Value {
    json!({
        "mode": "page-markers",
        "pdfPath": "D:\\书籍\\潮汐 原稿.pdf",
        "contentListPath": "D:\\缓存\\content_list.json",
        "markdownPath": "D:\\缓存\\polish.md",
        "pages": 3,
        "stats": {
            "images": 1,
            "tables": 0,
            "unmatched": 0,
            "mapped": 2,
            "mdBlocks": 2,
            "exact": 2,
            "coverage": 1.0
        },
        "groups": [
            {
                "page": 1,
                "printed": 1,
                "blocks": [{
                    "mdStart": 0,
                    "kind": "heading",
                    "page": 1,
                    "printed": 1,
                    "bbox": [10.0, 20.0, 300.0, 80.0],
                    "score": 1.0,
                    "text": markdown.lines().next().unwrap_or(""),
                    "srcType": "text"
                }]
            },
            {
                "page": 3,
                "printed": 3,
                "blocks": [{
                    "mdStart": second_start,
                    "kind": "text",
                    "page": 3,
                    "printed": 3,
                    "bbox": [10.0, 200.0, 500.0, 260.0],
                    "score": 0.97,
                    "text": "第二段正文",
                    "srcType": "text"
                }]
            }
        ]
    })
}

#[test]
fn markdown_project_end_to_end_edit_annotate_review_restore_and_export_copy() {
    let (temp, store) = open_store();
    let workspace_lock = store.acquire_lock().unwrap();
    let original = "# 第一章 \\*潮汐\\*\n\n第一段正文[^9]，这里缺少脚注定义。\n\n## 小节\n\n第二段正文，有标注位置。\n";
    let (mut project, v1) = store
        .import_markdown_project("潮汐 手记", "D:\\书籍\\潮汐 原稿.md", original)
        .unwrap();
    assert_eq!(project.current_version.as_ref(), Some(v1.id()));
    assert_eq!(v1.kind, VersionKind::Extract);
    assert_eq!(store.read_project_draft(project.id()).unwrap(), original);
    assert_eq!(store.read_version_draft(&v1).unwrap(), original);
    assert_eq!(store.list_projects().unwrap().projects.len(), 1);

    // Deterministic publish checks report both the escaped heading and the
    // unlinked footnote; the source map maps them back to PDF pages.
    let issues = publish_issues(original, None);
    assert!(issues.len() >= 2, "{issues:?}");
    assert!(issues.iter().any(|issue| issue.detail.contains("\\*")));
    assert!(issues.iter().all(|issue| issue.page == 0));

    let map_value = source_map_json(original, original.find("第二段正文").unwrap());
    let mut map: SourceMap = serde_json::from_value(map_value).unwrap();
    map.markdown_path = Some(store.version_draft_path(project.id(), v1.id()));
    let map_issues = store.save_source_map(&v1, &map).unwrap();
    assert!(map_issues.is_empty(), "{map_issues:?}");
    let loaded_map = store.load_source_map(project.id(), v1.id()).unwrap();
    assert_eq!(loaded_map.pages, 3);
    assert_eq!(loaded_map.mode, ebookcraft_core::SourceMapMode::PageMarkers);
    assert!(
        loaded_map
            .block_at(original.find("第二段").unwrap())
            .is_some()
    );
    assert_eq!(loaded_map.page_label(loaded_map.first_block(0).unwrap()), 1);
    let mapped_issues = publish_issues(original, Some(&loaded_map));
    assert!(
        mapped_issues
            .iter()
            .any(|issue| issue.title.contains("脚注") && issue.page == 1),
        "{mapped_issues:?}"
    );

    // Insert two annotations through the core scanner/editor (never hand-edit
    // markers), autosave the draft, then snapshot a manual version.
    let paragraph = "第二段正文";
    let first_at = original.find("有标注位置").unwrap();
    let first =
        annotations::insert(original, first_at, "（注一）", "auto-e2e-1", Scope::Chapter).unwrap();
    assert!(first.markdown.contains("polish:marker auto-e2e-1"));
    assert_eq!(first.label, 1);
    assert!(annotations::validate(&first.markdown, Scope::Chapter).is_empty());
    store
        .write_project_draft(project.id(), &first.markdown)
        .unwrap();
    assert_eq!(
        store
            .load_project(project.id())
            .unwrap()
            .current_version
            .as_ref(),
        Some(v1.id()),
        "autosave must not create a version"
    );
    assert_eq!(store.list_versions(project.id()).unwrap().versions.len(), 1);

    let second_at = first.markdown.find(paragraph).unwrap();
    let second = annotations::insert(
        &first.markdown,
        second_at,
        "（注二）",
        "auto-e2e-2",
        Scope::Chapter,
    )
    .unwrap();
    let markers = annotations::scan(&second.markdown);
    assert_eq!(markers.len(), 2);
    assert_eq!(second.label, 1, "the earlier marker receives number 1");
    assert_eq!(markers[0].id, "auto-e2e-2");
    assert_eq!(markers[1].id, "auto-e2e-1");
    assert_eq!(markers[1].label, Some(2));
    assert!(annotations::validate(&second.markdown, Scope::Chapter).is_empty());
    assert!(annotations::note_excerpt(&second.markdown, &markers[0], 10).starts_with("（注二）"));
    store
        .write_project_draft(project.id(), &second.markdown)
        .unwrap();
    assert_ne!(
        content_hash(original),
        content_hash(store.read_project_draft(project.id()).unwrap().as_str())
    );

    // Diff between the extracted snapshot and working draft reports changes.
    let current_draft = store.read_project_draft(project.id()).unwrap();
    let (diff, stats) = diff_lines(original, &current_draft);
    assert!(stats.added > 0 || stats.removed > 0);
    assert!(diff.iter().any(|line| line.text.contains("auto-e2e-1")));

    let v2 = store
        .snapshot_project_draft(&mut project, VersionKind::ManualSave, "添加标注")
        .unwrap();
    assert_eq!(v2.parent.as_ref(), Some(v1.id()));
    assert_eq!(v2.stats.annotations, Some(2));
    assert_eq!(
        store
            .load_project(project.id())
            .unwrap()
            .current_version
            .as_ref(),
        Some(v2.id())
    );
    assert_eq!(store.read_version_draft(&v2).unwrap(), current_draft);

    // Unchanged draft reuses the snapshot; an edit creates a new snapshot.
    let reused = store
        .ensure_version_from_draft(&mut project, "构建前保存")
        .unwrap();
    assert_eq!(reused.id(), v2.id());
    store
        .write_project_draft(project.id(), &format!("{current_draft}\n补记一段。\n"))
        .unwrap();
    let v3 = store
        .ensure_version_from_draft(&mut project, "构建前保存")
        .unwrap();
    assert_ne!(v3.id(), v2.id());
    assert_eq!(v3.kind, VersionKind::ManualSave);
    assert_eq!(v3.note, "构建前保存");

    // Deletion renumbers remaining markers and snapshots cleanly.
    let v3_draft = store.read_version_draft(&v3).unwrap();
    let first_marker = annotations::scan(&v3_draft)[0].clone();
    let deleted =
        annotations::delete_at(&v3_draft, first_marker.sup_start, Scope::Chapter).unwrap();
    assert_eq!(deleted.id, "auto-e2e-2");
    assert!(annotations::validate(&deleted.markdown, Scope::Chapter).is_empty());
    let remaining = annotations::scan(&deleted.markdown);
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].label, Some(1));
    store
        .write_project_draft(project.id(), &deleted.markdown)
        .unwrap();
    let v4 = store
        .snapshot_project_draft(&mut project, VersionKind::ManualSave, "删除一条标注")
        .unwrap();
    assert_eq!(v4.stats.annotations, Some(1));

    // Restore appends a new snapshot and leaves history append-only.
    let v5 = store
        .restore_version(&mut project, &v1, "恢复到导入版本")
        .unwrap();
    assert_eq!(v5.parent.as_ref(), Some(v1.id()));
    assert_eq!(v5.kind, VersionKind::ManualSave);
    assert_eq!(store.read_version_draft(&v5).unwrap(), original);
    assert_eq!(store.read_project_draft(project.id()).unwrap(), original);
    let versions = store.list_versions(project.id()).unwrap();
    assert!(versions.issues.is_empty());
    assert_eq!(versions.versions.len(), 5);
    assert_eq!(
        store
            .load_project(project.id())
            .unwrap()
            .current_version
            .as_ref(),
        Some(v5.id())
    );

    // Copy built EPUB into the version and simulate export to a user folder.
    let epub_source = temp.path().join("built/book.epub");
    fs::create_dir_all(epub_source.parent().unwrap()).unwrap();
    fs::write(&epub_source, b"PK\x03\x04e2e-epub-bytes").unwrap();
    let copied = store.copy_version_book(&v5, &epub_source).unwrap();
    assert_eq!(copied, 18);
    assert_eq!(
        fs::read(store.version_book_path(project.id(), v5.id())).unwrap(),
        b"PK\x03\x04e2e-epub-bytes"
    );
    let export_dir = temp.path().join("导出");
    fs::create_dir_all(&export_dir).unwrap();
    let exported = export_dir.join("潮汐 手记.epub");
    fs::copy(store.version_book_path(project.id(), v5.id()), &exported).unwrap();
    assert_eq!(fs::read(&exported).unwrap(), b"PK\x03\x04e2e-epub-bytes");

    // Reload the workspace from disk: projects, versions, drafts, map, book.
    drop(workspace_lock);
    drop(project);
    drop(store);
    let reopened = Store::open(temp.path().join("工作区")).unwrap();
    let lock = reopened.acquire_lock().unwrap();
    assert!(lock.path().is_file());
    let scan = reopened.list_projects().unwrap();
    assert!(scan.issues.is_empty());
    assert_eq!(scan.projects.len(), 1);
    let loaded_project = &scan.projects[0];
    assert_eq!(loaded_project.name, "潮汐 手记");
    assert_eq!(loaded_project.current_version.as_ref(), Some(v5.id()));
    assert_eq!(
        reopened
            .read_project_draft(project_id(loaded_project))
            .unwrap(),
        original
    );
    assert_eq!(
        reopened
            .read_version_draft(
                &reopened
                    .load_version(project_id(loaded_project), v5.id())
                    .unwrap()
            )
            .unwrap(),
        original
    );
    assert_eq!(
        reopened
            .list_versions(project_id(loaded_project))
            .unwrap()
            .versions
            .len(),
        5
    );
    assert_eq!(
        reopened
            .load_source_map(project_id(loaded_project), v1.id())
            .unwrap()
            .pages,
        3
    );
    assert_eq!(
        fs::read(reopened.version_book_path(project_id(loaded_project), v5.id())).unwrap(),
        b"PK\x03\x04e2e-epub-bytes"
    );
    drop(lock);
}

fn project_id(project: &ebookcraft_core::Project) -> &ebookcraft_core::ProjectId {
    project.id()
}

#[test]
fn pdf_project_extract_artifacts_recovery_retry_and_secret_safety() {
    let (temp, store) = open_store();
    let mut project = store
        .create_project(
            "扫描 书稿",
            ProjectSource::new(SourceKind::Pdf, "D:\\书籍\\中文 扫描.pdf").with_pages("1-3"),
        )
        .unwrap();
    project.set_metadata("测试作者", "zh-Hans").unwrap();
    project.touch(now_millis());
    store.save_project(&project).unwrap();

    // App submits an extract task and records the lifecycle in the workspace.
    let mut task = Task::new(
        project.id().clone(),
        TaskKind::Extract,
        TaskInput::new(project.source_path().to_path_buf()).with_pages("1-3"),
        1_000,
    );
    store.save_task(&task).unwrap();
    store.append_task_event(&task, TaskEvent::Created).unwrap();
    task.start(1_100).unwrap();
    store.save_task(&task).unwrap();
    store.append_task_event(&task, TaskEvent::Started).unwrap();
    task.progress("extracting", "提取 PDF 文本层 1/3").unwrap();
    store.save_task(&task).unwrap();
    store
        .append_task_event(
            &task,
            TaskEvent::Progress {
                stage: "extracting".to_string(),
                label: "提取 PDF 文本层 1/3".to_string(),
            },
        )
        .unwrap();
    assert_eq!(
        store.load_task(project.id(), task.id()).unwrap().status,
        TaskStatus::Running
    );

    // Sidecar output lands in the cache; the app adopts it into a version.
    let cache = store.cache_dir(project.id());
    let extract_dir = cache.join("extract");
    let native_dir = extract_dir.join("native");
    fs::create_dir_all(native_dir.join("images")).unwrap();
    let markdown = "<!--page:1-->\n\n# 潮汐\n\n正文段落。\n\n![](images/fig.png)\n";
    let markdown_path = native_dir.join("native.md");
    fs::write(&markdown_path, markdown).unwrap();
    fs::write(
        native_dir.join("images/fig.png"),
        [137u8, 80, 78, 71, 1, 2, 3],
    )
    .unwrap();
    let build_dir = cache.join("build");
    fs::create_dir_all(build_dir.join("preview")).unwrap();
    let epub_source = build_dir.join("book.epub");
    fs::write(&epub_source, b"PK\x03\x04fake-epub").unwrap();

    let mut map: SourceMap = serde_json::from_value(json!({
        "mode": "page-markers",
        "pdfPath": "D:\\书籍\\中文 扫描.pdf",
        "contentListPath": native_dir.join("content_list.json").to_string_lossy(),
        "markdownPath": markdown_path.to_string_lossy(),
        "pages": 3,
        "stats": { "images": 1, "tables": 0, "unmatched": 0, "mapped": 2, "mdBlocks": 2, "exact": 2, "coverage": 1.0 },
        "groups": [
            {
                "page": 1,
                "printed": 1,
                "blocks": [
                    { "mdStart": 0, "kind": "heading", "page": 1, "printed": 1, "bbox": [0.0, 0.0, 500.0, 80.0], "score": 1.0, "text": "# 潮汐", "srcType": "heading" },
                    { "mdStart": 21, "kind": "text", "page": 1, "printed": 1, "bbox": [0.0, 100.0, 500.0, 260.0], "score": 0.96, "text": "正文段落。", "srcType": "text" }
                ]
            }
        ]
    }))
    .unwrap();

    let version = store
        .adopt_draft(&mut project, markdown, VersionKind::Extract, "PDF 提取")
        .unwrap();
    assert_eq!(version.stats.annotations, Some(0));
    assert_eq!(version.stats.lines, 7);
    let version_dir = store.version_dir(project.id(), version.id());
    fs::create_dir_all(version_dir.join("images")).unwrap();
    fs::copy(
        native_dir.join("images/fig.png"),
        version_dir.join("images/fig.png"),
    )
    .unwrap();
    map.markdown_path = Some(store.version_draft_path(project.id(), version.id()));
    let map_issues = store.save_source_map(&version, &map).unwrap();
    assert!(map_issues.is_empty(), "{map_issues:?}");
    store.copy_version_book(&version, &epub_source).unwrap();

    let artifacts = TaskArtifacts {
        markdown: Some(store.version_draft_path(project.id(), version.id())),
        source_map: Some(store.version_source_map_path(project.id(), version.id())),
        epub: Some(store.version_book_path(project.id(), version.id())),
        preview_dir: Some(build_dir.join("preview")),
        version: Some(version.id().clone()),
        ..TaskArtifacts::default()
    };
    let summary = TaskSummary {
        chapters: 1,
        images: 1,
        warnings: 0,
        mapped: 2,
        unmatched: 0,
    };
    task.succeed(2_000, artifacts.clone(), summary).unwrap();
    store.save_task(&task).unwrap();
    store
        .append_task_event(
            &task,
            TaskEvent::Artifact {
                kind: "epub".to_string(),
                path: artifacts.epub.clone().unwrap(),
            },
        )
        .unwrap();
    store
        .append_task_event(&task, TaskEvent::Succeeded)
        .unwrap();
    project.last_task = Some(task.id().clone());
    project.touch(2_000);
    store.save_project(&project).unwrap();

    let loaded_task = store.load_task(project.id(), task.id()).unwrap();
    assert_eq!(loaded_task.status, TaskStatus::Succeeded);
    assert_eq!(loaded_task.artifacts, artifacts);
    assert_eq!(loaded_task.summary.mapped, 2);
    assert_eq!(
        fs::read(store.version_book_path(project.id(), version.id())).unwrap(),
        b"PK\x03\x04fake-epub"
    );
    assert!(version_dir.join("images/fig.png").is_file());
    let loaded_map = store.load_source_map(project.id(), version.id()).unwrap();
    assert!(loaded_map.validate().is_empty());
    assert_eq!(
        publish_issues(markdown, Some(&loaded_map)).len(),
        0,
        "sample extraction Markdown has no publish issues"
    );
    let events = store.read_task_events(&task).unwrap();
    assert_eq!(events.len(), 5);
    assert_eq!(events.last().unwrap().event, TaskEvent::Succeeded);

    // Simulate a crash while a second extract is running, recover and retry.
    let mut interrupted = Task::new(
        project.id().clone(),
        TaskKind::Extract,
        TaskInput::new(project.source_path().to_path_buf()).with_pages("2-3"),
        3_000,
    );
    store.save_task(&interrupted).unwrap();
    interrupted.start(3_100).unwrap();
    store.save_task(&interrupted).unwrap();
    let recovered = store.recover_tasks(project.id(), 3_500).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].id(), interrupted.id());
    assert_eq!(recovered[0].status, TaskStatus::Interrupted);
    let loaded = store.load_task(project.id(), interrupted.id()).unwrap();
    assert_eq!(loaded.status, TaskStatus::Interrupted);
    assert_eq!(loaded.finished_at, Some(3_500));
    let events = store.read_task_events(&loaded).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].event, TaskEvent::Interrupted);
    assert_eq!(events[0].at, 3_500);

    let mut retried = store
        .retry_task(project.id(), interrupted.id(), 3_600)
        .unwrap();
    assert_ne!(retried.id(), interrupted.id());
    assert_eq!(retried.parent.as_ref(), Some(interrupted.id()));
    assert_eq!(retried.status, TaskStatus::Queued);
    assert_eq!(retried.input.pages, "2-3");
    assert_eq!(retried.attempts, 0);
    assert_eq!(
        store
            .load_task(project.id(), interrupted.id())
            .unwrap()
            .status,
        TaskStatus::Interrupted,
        "original history stays untouched"
    );
    let retry_events = store.read_task_events(&retried).unwrap();
    assert_eq!(retry_events.len(), 1);
    assert_eq!(retry_events[0].event, TaskEvent::Created);
    assert_eq!(retry_events[0].at, 3_600);
    retried.start(3_700).unwrap();
    store.save_task(&retried).unwrap();
    retried.fail(3_800, "重试失败").unwrap();
    store.save_task(&retried).unwrap();
    assert_eq!(retried.attempts, 1);

    // Failed task with a long error is truncated but persisted; no secret keys
    // are serialized anywhere in task files.
    let mut failed = Task::new(
        project.id().clone(),
        TaskKind::Rebuild,
        TaskInput::new(project.source_path().to_path_buf()),
        4_000,
    );
    failed.start(4_100).unwrap();
    failed.fail(4_200, "错误".repeat(1_500)).unwrap();
    store.save_task(&failed).unwrap();
    let failed_loaded = store.load_task(project.id(), failed.id()).unwrap();
    let error = failed_loaded.error.as_ref().unwrap();
    assert!(error.chars().count() <= 2_001);
    for task_file in [
        store.task_file(project.id(), task.id()),
        store.task_file(project.id(), retried.id()),
        store.task_file(project.id(), failed.id()),
    ] {
        let raw = fs::read_to_string(task_file).unwrap();
        assert!(!raw.contains("\"password\""));
        assert!(!raw.contains("\"key\""));
    }

    // Reopen the workspace: artifacts, task summaries and versions survive.
    drop(store);
    let reopened = Store::open(temp.path().join("工作区")).unwrap();
    let scan = reopened.list_projects().unwrap();
    assert_eq!(scan.projects.len(), 1);
    assert_eq!(scan.projects[0].last_task.as_ref(), Some(task.id()));
    let tasks = reopened.list_tasks(project.id()).unwrap();
    assert!(tasks.issues.is_empty());
    assert_eq!(tasks.tasks.len(), 4);
    assert_eq!(
        reopened
            .load_task(project.id(), task.id())
            .unwrap()
            .summary
            .images,
        1
    );
    assert_eq!(
        reopened.list_versions(project.id()).unwrap().versions.len(),
        1
    );
    assert_eq!(
        reopened
            .load_source_map(project.id(), version.id())
            .unwrap()
            .stats
            .mapped,
        2
    );
    assert!(
        reopened
            .recover_tasks(project.id(), 9_000)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn failed_markdown_import_leaves_workspace_clean_and_oversized_drafts_are_rejected() {
    let (_temp, store) = open_store();
    // Normal Unicode import succeeds and is retained.
    let (project, version) = store
        .import_markdown_project("正常 名称", "C:\\资料\\草稿.md", "# 标题\n\n正文。\n")
        .unwrap();
    assert_eq!(project.name, "正常 名称");
    assert!(!version.draft_hash.is_empty());

    // A draft write over the configured byte limit is rejected atomically and
    // preserves the previous draft.
    let huge = "x".repeat(ebookcraft_core::MAX_MARKDOWN_BYTES as usize + 1);
    let before = store.read_project_draft(project.id()).unwrap();
    let error = store.write_project_draft(project.id(), &huge).unwrap_err();
    assert!(matches!(
        error,
        ebookcraft_core::StoreError::TooLarge { .. }
    ));
    assert_eq!(store.read_project_draft(project.id()).unwrap(), before);

    // Invalid project names/sources fail before leaving a project directory.
    let before_projects = store.list_projects().unwrap().projects.len();
    assert!(
        store
            .create_project("   ", ProjectSource::new(SourceKind::Pdf, "D:\\a.pdf"))
            .is_err()
    );
    assert_eq!(
        store.list_projects().unwrap().projects.len(),
        before_projects
    );

    // A failing import (invalid source path) must not leave a project folder.
    let error = store
        .import_markdown_project("坏来源", PathBuf::new(), "# x")
        .unwrap_err();
    assert!(matches!(error, ebookcraft_core::StoreError::Model(_)));
    assert_eq!(
        store.list_projects().unwrap().projects.len(),
        before_projects
    );
}
