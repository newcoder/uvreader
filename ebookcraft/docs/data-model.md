# EbookCraft 数据模型

> 对应代码：`crates/ebookcraft-core`。当前 schema 全部为 **1**。
> JSON 字段使用 camelCase；Rust 字段使用 snake_case。
> 为便于阅读，示例会保留 `null`/空字段；实际写入时部分可选字段会省略。

## 1. 标识与时间

```text
ProjectId   prj_<uuid-simple>    目录名
VersionId   ver_<uuid-simple>    目录名
TaskId      tsk_<uuid-simple>    文件名
```

规则：

- 前缀必须匹配类型。
- 后缀只允许小写 ASCII 字母、数字、`-`、`_`，最长 80 字符。
- ID 直接作为目录/文件名，禁止 `/`、`\`、`.`，因此不能路径穿越。
- 时间统一为 Unix 毫秒（`i64`），字段名 `createdAt` / `updatedAt` / `startedAt` /
  `finishedAt`。

## 2. 工作区

`<workspace>/workspace.json`：

```json
{
  "schemaVersion": 1,
  "kind": "ebookcraft-workspace",
  "createdAt": 1765000000000,
  "appVersion": "0.1.0"
}
```

- 只有空目录才会被初始化为工作区；非空且无 marker 的目录直接拒绝。
- marker 使用 `create_new`，两个首次启动不会静默覆盖。
- 不存在全局项目索引；项目列表来自扫描 `projects/`。

## 3. 项目

`<workspace>/projects/<prj_id>/project.json`：

```json
{
  "schemaVersion": 1,
  "id": "prj_5f0c...",
  "name": "示例书",
  "author": "示例作者",
  "language": "zh-Hans",
  "createdAt": 1765000000000,
  "updatedAt": 1765000000000,
  "source": {
    "kind": "pdf",
    "path": "D:\\books\\示例书.pdf",
    "pages": "1-20",
    "needsPassword": true
  },
  "translation": {
    "mode": "stacked",
    "target": "auto",
    "classical": false,
    "script": "t",
    "glossary": "道=Dao",
    "lineAlign": false
  },
  "book": {
    "cover": {
      "mode": "template",
      "palette": "celadon",
      "fit": "contain",
      "subtitle": "副标题"
    },
    "styles": { "indent": 2.0, "spacing": 0.0, "headingAlign": "left" },
    "identifier": "urn:isbn:978-7-000-00000-0",
    "tocTitle": "目录",
    "tocDepth": 3,
    "dropPrintedToc": true
  },
  "currentVersion": "ver_9a1e...",
  "lastTask": "tsk_7c2d..."
}
```

字段：

| 字段 | 说明 |
|---|---|
| `name` | 显示名，1–120 字符，不能有控制字符 |
| `author` | EPUB `dc:creator`；空字符串省略 |
| `language` | BCP-47 标签（`zh-Hans` / `zh-Hant` / `en`），默认 `zh-Hans` |
| `source.kind` | `pdf`、`markdown`、`text`（TXT）、`epub`、`docx`、`office`（Office/HTML/OFD）或 `image` |
| `source.path` | 原始文件路径；不要求存在（移动硬盘/网络盘） |
| `source.pages` | PDF 页码范围，空表示全部 |
| `source.needsPassword` | 上次是否需要密码的提示；**不保存密码** |
| `source.fingerprint` | 预留：源文件指纹 |
| `translation.mode` | `none`（省略）、`translated` 仅译文、`stacked` 上下对照、`side` 左右对照、`script` 简繁转换 |
| `translation.target` | `auto` / `en` / `zh` / `de`；文言文对照固定 `zh` |
| `translation.classical` | 原文为文言文，生成文白对照 |
| `translation.script` | 简繁转换目标 `s` / `t` |
| `translation.glossary` | 可选术语表（`原文=译文`，每行一条） |
| `translation.lineAlign` | 逐行对齐（诗歌 / 短句） |
| `book.cover.mode` | `none`（默认，省略）、`template` 模板封面、`auto` 书内首图、`image` 指定图片 |
| `book.cover.palette` / `fit` | 模板配色 `warm` / `paper` / `celadon` / `ink`；图片适配 `contain` / `cover` |
| `book.cover.imagePath` / `subtitle` | 指定封面图片绝对路径 / 封面副标题 |
| `book.styles.indent` / `spacing` / `headingAlign` | 首行缩进 0–4em / 段间距 0–2em / 标题对齐 `left` / `center` |
| `book.identifier` / `tocTitle` | EPUB 标识（留空自动生成） / 目录标题（留空按语言） |
| `book.tocDepth` / `dropPrintedToc` | 目录层级 1–3 / 是否去掉书首印刷目录 |
| `currentVersion` | 当前快照；没有版本时省略 |
| `lastTask` | 最近任务；没有时省略 |

`author`、`language`、`translation` 和 `book` 是向后兼容的新增字段：旧 `project.json` 没有它们时读取为
空作者、`zh-Hans`、`mode: none` 和默认书籍设置（无封面、缩进 2em、段距 0、标题左对齐、目录 3 级、
去掉印刷目录；默认 `book` 序列化时省略），不需要迁移；新版本写出的字段旧二进制会忽略。
`translation` 只保存安全配置，**不保存 AI API Key**；Key 只在构建请求内存中传给本机 sidecar。
`book` 只保存封面/排版/目录等安全展示设置；新建项目表单默认使用模板封面，封面图片只记录用户选择的
源图片绝对路径。构建与提取请求附带 `book`，sidecar 校验后交给 UV Reader 书坊渲染模板 SVG 封面、
写入样式表并设置目录标题/层级/标识。

工作草稿不在 JSON 里：固定为 `<project>/draft.md`。正式编辑器的 1.8 秒自动保存只写这个
文件；只有「保存版本」才创建 `versions/<ver_id>/draft.md` 快照。版本快照会从父版本继承图片资源
（`images/` 等图片文件），编辑后重新生成/恢复历史版本仍能解析 Markdown 图片引用。

工作区根目录可选保存 `toolchain.json`（原子替换）：只记录 Calibre / DocVortex / Python /
OCR 程序 / pdf_tool 目录等非敏感外部工具路径，不保存任何令牌或 API Key；工具任务运行在
sidecar，结果与路径只写入用户选择的位置或源文件旁。

Markdown / TXT 新建项目分别使用 `Store::import_markdown_project` / `Store::import_text_project`：
`create_project` + `adopt_draft` 一次完成，任何一步失败都会删除半成品项目目录。TXT 由
`decode_text_bytes` 解码（UTF-8 / UTF-16 / GB18030）后原样进入草稿，构建时按章节行分章。
PDF / EPUB / DOCX / Office / 图片新建项目只创建元数据；提取（`extractor` 为
`native`/`mineru`/`epub`/`docx`/`image`/`docvortex`）和成书由 `TaskKind::Extract` 任务完成。
EPUB、DOCX 和单张图片由 sidecar 的纯 Node 提取器离线转换为 Markdown 草稿（图片资源随提取输出复制到版本目录）；
其他 Office/HTML/OFD 格式走 UV Reader 的 DocVortex / 引擎转换。非 PDF 版本没有 `source-map.json`。
构建/提取请求可附带
`translation`（来自 `Project.translation`，校验模式/目标/语言后交给 sidecar 复用书坊翻译管线）
和 `book`（来自 `Project.book`，校验封面/排版/目录后交给 sidecar）；
`aiConfig` 仅在请求期间存在，用于 AI 翻译/对照、提取修复、目录修复、引用识别与出版检查。
长篇书稿翻译沿用书坊的分块与逐块缓存；`cache/` 位于版本构建缓存目录，按版本复用，重试不会重译已完成块。

## 4. 版本

`<workspace>/projects/<prj_id>/versions/<ver_id>/version.json`：

```json
{
  "schemaVersion": 1,
  "id": "ver_9a1e...",
  "projectId": "prj_5f0c...",
  "kind": "manual-save",
  "createdAt": 1765000000000,
  "parent": "ver_8b3d...",
  "note": "第一次通读后定稿",
  "draftHash": "1a2b3c4d5e6f7788",
  "stats": {
    "chars": 357210,
    "lines": 12043,
    "annotations": 1445
  }
}
```

`kind`：

| 值 | 含义 |
|---|---|
| `extract` | 首次提取/导入 |
| `auto-save` | 自动版本点 |
| `manual-save` | 用户手动保存 |
| `rebuild` | 重新生成后的版本（可选，通常沿用草稿快照） |

规则：

- 版本目录里的 `draft.md` 是**不可变快照**。
- 编辑只改 `<project>/draft.md`。
- `draftHash` 是快照内容的 FNV-1a 64 位指纹，用于判断工作草稿是否偏离当前版本。
- 首页用 `content_hash(project/draft.md) != currentVersion.draftHash` 显示
  「草稿有未保存版本」；自动保存只改工作草稿，不移动版本指针。
- `stats.annotations` 在写入快照时由标注扫描器自动填写；旧数据或外部生成的版本可能为 `null`/省略。
- `book.epub`、`source-map.json` 是可选的派生产物，不写进 `version.json`，存在性即状态。
- 恢复历史版本不会移动 `currentVersion` 指针；会写回工作草稿并追加一个新的
  `manual-save` 快照（note 形如「恢复自 ver_old」），历史保持只增不改。
- 版本差异用行级 diff 对比 `versions/<ver_id>/draft.md` 与当前 `project/draft.md`，
  只读，不修改任何文件。

## 5. 任务

`<workspace>/projects/<prj_id>/tasks/<tsk_id>.json`：

```json
{
  "schemaVersion": 1,
  "id": "tsk_7c2d...",
  "projectId": "prj_5f0c...",
  "parent": null,
  "kind": "extract",
  "status": "running",
  "stage": "extracting",
  "label": "提交 MinerU 提取",
  "createdAt": 1765000000000,
  "startedAt": 1765000001200,
  "finishedAt": null,
  "error": null,
  "input": {
    "source": "D:\\books\\示例书.pdf",
    "pages": "1-20",
    "version": null,
    "model": "pipeline",
    "ocrTier": "basic",
    "useOcrCache": false
  },
  "artifacts": {
    "markdown": "D:\\...\\extract\\polish.md",
    "sourceMap": "D:\\...\\source-map.json",
    "epub": "D:\\...\\book.epub",
    "version": "ver_9a1e..."
  },
  "summary": {
    "chapters": 12,
    "images": 3,
    "warnings": 1,
    "mapped": 3601,
    "unmatched": 56
  },
  "sidecarJobId": "job_abc",
  "attempts": 1
}
```

状态机：

```text
queued ──start──> running ──succeed──> succeeded
   │                 │
   │                 ├──fail──────> failed
   │                 ├──cancel────> canceled
   │                 └──interrupt─> interrupted

queued ──cancel──────────────────> canceled
queued/running ──应用退出─────────> interrupted
```

- 终态不能再转回 `running`；重试创建新任务，`parent` 指向旧任务。
- `error` 最多 2000 字符，超出截断。
- `input` 不包含密码。
- `artifacts` 是执行记录，可以包含绝对路径；持久产物以版本目录为准。
- 任务详情以事件流为准，任务 JSON 只是当前快照。

### 任务事件

`<workspace>/projects/<prj_id>/logs/<tsk_id>.jsonl`，每行一个：

```json
{"at":1765000001200,"event":{"type":"started"}}
{"at":1765000002400,"event":{"type":"progress","stage":"extracting","label":"提交 MinerU 提取"}}
{"at":1765000009000,"event":{"type":"artifact","kind":"markdown","path":"D:\\...\\polish.md"}}
{"at":1765000012000,"event":{"type":"failed","error":"引擎提取失败"}}
```

事件类型：`created`、`started`、`progress`、`artifact`、`log`、`succeeded`、
`failed`、`canceled`、`interrupted`。

### EPUB 构建任务

`TaskKind::Rebuild` 的输入带 `version`；app 在提交前调用
`Store::ensure_version_from_draft`，保证草稿与当前版本一致或在有改动时先追加快照。

成功后：

```text
versions/<ver_id>/book.epub          # 版本产物
cache/builds/<tsk_id>/build/preview/ # 浏览器预览（派生数据，可重建）
```

Task 的 `artifacts` 记录 epub / previewDir / version，`summary` 记录章数、图片数、警告数。
构建任务不修改草稿，也不直接写版本目录以外的项目状态。

### PDF 制作任务

`TaskKind::Extract` 的输入是 PDF 源文件；sidecar 完成预处理、MinerU 识别和 EPUB 构建。
成功后 app：

```text
Store::adopt_draft(project, markdown, Extract, "PDF 提取")
  → 复制提取图片到 versions/<ver_id>/mineru/images/
  → 保存 source-map.json 到版本目录
  → 复制 book.epub 到版本目录
```

Task 的 `artifacts` 记录 markdown / sourceMap / epub / previewDir / version；`summary`
记录 chapters / images / warnings / mapped / unmatched。PDF 密码只在 extract 请求和预处理
进程环境里存在，任务完成即清空。

## 6. 源页映射

`<version>/source-map.json`。sidecar 产出的原始形状：

```json
{
  "mode": "page-markers",
  "pdfPath": "D:\\books\\示例书.pdf",
  "contentListPath": "D:\\work\\content_list.json",
  "markdownPath": "D:\\work\\polish.md",
  "pages": 461,
  "stats": {
    "images": 12,
    "tables": 3,
    "unmatched": 0,
    "mapped": 3601,
    "mdBlocks": 3601,
    "exact": 3500,
    "coverage": 1.0,
    "buildMs": 182
  },
  "groups": [
    {
      "page": 50,
      "printed": 42,
      "blocks": [
        {
          "mdStart": 12345,
          "kind": "text",
          "page": 50,
          "printed": 42,
          "bbox": [100.0, 200.0, 900.0, 300.0],
          "score": 0.98,
          "text": "……",
          "srcType": "text"
        }
      ]
    }
  ]
}
```

core 存储时会补 `schemaVersion: 1`，并允许可选 `mdEnd`。

字段约束：

| 字段 | 约束 |
|---|---|
| `mode` | `page-markers` 或 `text` |
| `groups[].page` | 1-based PDF 页，> 0 |
| `groups[].printed` | 印刷页码，未知为 0 |
| `blocks[].mdStart` | `draft.md` 字节偏移，跨组单调不减 |
| `blocks[].bbox` | 4 个数，0–1000，`x0 < x1`、`y0 < y1` |
| `stats.coverage` | 0.0–1.0 |

校验只产生问题列表，不重新计算映射：

- 错误：页码为 0、Markdown 偏移倒退、`mdEnd <= mdStart`、覆盖率越界、schema 过新。
- 警告：空映射、空组、bbox 越界/反向、匹配分越界、已映射数大于总段数。

## 7. 标注

标注格式沿用书坊/UV Reader，不是标准 Markdown 脚注：

```text
正文<sup>1</sup><!-- polish:marker m1 chapter=ch-001 page=0 label="1" -->注释一。
```

- 可见的 `<sup>` 和隐藏注释里的 `label` 必须一致。
- 注释携带 `chapter`，用于按章重排；`page` 是源页提示。
- 所有位置都是 Markdown 的**字节偏移**，不是字符偏移。
- 插入/删除后按 `Scope::Book` 或 `Scope::Chapter` 重排后续编号。

`ebookcraft_core::annotations`：

```rust
scan(text) -> Vec<Marker>
validate(text, scope) -> Vec<Issue>
renumber(text, scope) -> (EditResult, HashMap<String, u32>)
insert(text, offset, note, id, scope) -> Result<InsertResult, String>
delete_at(text, offset, scope) -> Result<DeleteResult, String>
note_excerpt(text, marker, limit) -> String
```

原型验证数据：1445 条标注下扫描 1.6ms、全书重排 2.5ms、插入 4.1ms、
删除 3.7ms；803KB 中文稿可编辑。正式实现保留同一磁盘格式，避免已产出的
`polish.md` 失效。正式编辑器的标注面板直接调用以上函数，不手改 HTML 注释。删除标注只删 `<sup>` 和
`<!-- polish:marker -->` 标记并重排编号，紧跟的注文文本保留，避免误删 OCR 正文。

## 8. 存储 API 与不变量

```text
Store::open(root)                       打开/初始化工作区
Store::create_project(name, source)     创建项目目录 + project.json
Store::import_markdown_project(...)     创建 Markdown 项目 + 工作草稿 + 首个快照；失败清理半成品
Store::import_text_project(...)         创建 TXT 项目 + 工作草稿 + 首个快照；失败清理半成品
Store::list_projects()                  扫描项目，返回 projects + issues
Store::save_project(project)            原子替换 project.json
Store::write_project_draft(id, md)      写工作草稿
Store::read_project_draft(id)           读工作草稿
Store::adopt_draft(project, md, ...)    首次提取：工作稿 + 快照 + current
Store::snapshot_project_draft(project)  从工作稿创建快照
Store::restore_version(project, ver)    写回工作稿并追加新的恢复快照
Store::create_version(...)              只创建版本元数据
Store::write_version_draft(version, md) 写快照文件（创建期，自动统计标注数）
Store::set_current_version(...)         更新项目当前版本
Store::save_source_map(version, map)    写 source-map.json，返回校验问题
Store::save_task(task)                  原子替换任务 JSON
Store::recover_tasks(project_id, now)   活动任务 → interrupted
Store::append_task_event(task, event)   追加 JSONL 事件
```

不变量：

1. 所有 JSON/草稿写入都经过同目录临时文件 + 原子替换。
2. `project.json` 是项目元数据唯一真相。
3. 版本快照一旦成为当前版本，不再被编辑；编辑只改 `project/draft.md`。
4. 任务 ID、版本 ID、项目 ID 不会互相串用；加载时校验归属。
5. 密码永不序列化。
6. 未知更高 schema 拒绝加载。

## 9. 故障语义

| 情况 | 行为 |
|---|---|
| 工作区目录非空且无 marker | `NotAWorkspace`，不初始化 |
| 项目 JSON 损坏 | `list_projects` 返回 issue，其他项目可用 |
| 当前版本文件丢失 | `load_project` 成功；打开时提示版本缺失 |
| 版本目录缺 `version.json` | 该版本不出现在列表，产生 issue |
| 应用退出时任务仍在跑 | 下次打开标记 `interrupted` + 事件 |
| 事件行损坏 | `read_task_events` 报错，保留原文件不重写 |
| 写入时磁盘满/占用 | 返回 IO 错误，临时文件自动清理 |

## 10. 未来扩展

- `ProjectSource.fingerprint`：源文件大小/哈希，用于提示“源文件已变化”。
- `Version.stats.annotations`：标注扫描器接入。
- PDF 源页对照与精修工作台；内嵌 WebView2 预览；任务暂停/重试；安装器/签名/自动更新。
