//! Developer fixture: seed a workspace with demo projects, a version snapshot
//! and a few task records so the shell can be exercised without the import
//! pipeline.
//!
//! ```text
//! cargo run -p ebookcraft-core --example seed_demo -- <workspace-dir>
//! ```

use ebookcraft_core::{
    ProjectSource, SourceKind, Store, Task, TaskArtifacts, TaskEvent, TaskInput, TaskKind,
    TaskSummary, VersionKind, now_millis,
};

fn main() {
    let root = std::env::args()
        .nth(1)
        .expect("usage: seed_demo <workspace-dir>");
    let store = Store::open(&root).expect("open workspace");

    if !store
        .list_projects()
        .expect("list projects")
        .projects
        .is_empty()
    {
        println!("workspace already has projects: {root}");
        return;
    }

    let mut project = store
        .create_project(
            "深海测绘 · 示例书",
            ProjectSource::new(SourceKind::Pdf, "D:\\books\\深海测绘.pdf").with_pages("1-20"),
        )
        .expect("create project");

    let markdown = "# 第一章 深海\n\n这是用于验证正式工作区壳的示例草稿。\n\n## 第一节\n\n正文。\n";
    store
        .adopt_draft(&mut project, markdown, VersionKind::Extract, "首次提取")
        .expect("adopt draft");

    store
        .write_project_draft(
            project.id(),
            "# 第一章 深海\n\n这是用于验证正式工作区壳的示例草稿。\n\n## 第一节\n\n正文。\n\n## 第二节\n\n通读后补的一段。\n",
        )
        .expect("write working draft");
    store
        .snapshot_project_draft(&mut project, VersionKind::ManualSave, "通读后保存")
        .expect("snapshot draft");

    let mut done = Task::new(
        project.id().clone(),
        TaskKind::Extract,
        TaskInput::new(project.source_path().to_path_buf()).with_pages("1-20"),
        now_millis(),
    );
    store.save_task(&done).expect("save task");
    done.start(now_millis()).expect("start task");
    done.succeed(
        now_millis(),
        TaskArtifacts {
            markdown: Some(store.project_draft_path(project.id())),
            ..TaskArtifacts::default()
        },
        TaskSummary {
            chapters: 12,
            images: 3,
            warnings: 1,
            mapped: 3601,
            unmatched: 56,
        },
    )
    .expect("finish task");
    store.save_task(&done).expect("save task");
    store
        .append_task_event(&done, TaskEvent::Succeeded)
        .expect("append event");

    let mut failed = Task::new(
        project.id().clone(),
        TaskKind::Rebuild,
        TaskInput::new(project.source_path().to_path_buf()),
        now_millis(),
    );
    store.save_task(&failed).expect("save task");
    failed.start(now_millis()).expect("start task");
    failed
        .fail(now_millis(), "示例：EPUB 构建失败，等待重试")
        .expect("fail task");
    store.save_task(&failed).expect("save task");

    let queued = Task::new(
        project.id().clone(),
        TaskKind::Export,
        TaskInput::new(project.source_path().to_path_buf()),
        now_millis(),
    );
    store.save_task(&queued).expect("save task");

    store
        .create_project(
            "第二本 · 待提取",
            ProjectSource::new(SourceKind::Markdown, "D:\\books\\第二本.md"),
        )
        .expect("create second project");

    // Keep the demo project first in the updated-at sort.
    project.touch(now_millis());
    store.save_project(&project).expect("touch demo project");

    println!("seeded workspace: {root}");
}
