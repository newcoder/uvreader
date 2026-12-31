# EbookCraft 架构

> 状态：Windows 可用 MVP。`ebookcraft-core`（模型 + 存储 + 标注 + 出版检查规则 + 行级 diff + 测试）已完成；
> `ebookcraft-app` 支持 Markdown/TXT/PDF 新建、PDF 识别制作、任务中心、任务工作区（运行中/已完成/失败）、
> 三栏精修工作台（原文/标注/问题/结构/翻译 + Markdown 编辑器 + 纸面成书预览）、标注面板、版本差异与恢复、
> EPUB 构建（含翻译/双语对照/简繁转换）与导出对话框、设置页（可选 AI 服务预设与连接配置，初始值只读导入 UV Reader 配置）；
> `sidecar/build-server.mjs`
> 提供 token 保护的 PDF 提取与 EPUB 构建，并在配置 AI 时优先执行 LLM 出版检查与参考文献/引用识别（规则回退）。
> WebView2 内嵌预览和任务暂停尚未实现；原页多块 bbox 点击、重算原页映射、PDF/DOCX 导出与书坊工具箱已接入。

## 1. 目标

EbookCraft 是一个 Windows 优先的电子书生产工具：

```text
PDF / Markdown / TXT 源稿
  → 自动提取、清洗、成书（可选翻译 / 上下左右对照 / 简繁转换）
  → 源页 ↔ 成书对照精修
  → 标注、问题、结构
  → 版本 / 重新生成 / 导出 EPUB
```

v1 只做 Windows。macOS/Linux、协作、云同步、插件市场不在范围内。

## 2. 三层边界

```text
┌────────────────────────────────────────────┐
│ ebookcraft-app (GPUI + WebView2)            │
│ 窗口、导航、编辑器、预览、任务中心、对话框  │
└───────────────┬────────────────────────────┘
                │ 调用
┌───────────────▼────────────────────────────┐
│ ebookcraft-core (Rust, 无 UI/无 HTTP)       │
│ 项目 / 任务 / 版本 / 源页映射 + 工作区存储  │
└───────────────┬────────────────────────────┘
                │ HTTP（未来）
┌───────────────▼────────────────────────────┐
│ sidecar (Node, 复用 UV Reader workshop)     │
│ EPUB 构建 + LLM 优先检查/引用识别（已实现） │
│ 原生 PDF 文本层提取 + MinerU 回退（已实现） │
└────────────────────────────────────────────┘
```

规则：

- **core 不做 IO 以外的 IO。** 它只读写工作区文件，不发网络请求、不启动进程。
- **app 不直接写状态 JSON。** 所有项目/任务/版本变更都经过 `Store`。
- **sidecar 不拥有项目索引。** 它只执行任务、返回产物路径和事件。
- 长任务不阻塞 UI 线程。未来 sidecar 事件通过后台线程进入 app，再由 app 更新 core。

## 3. 数据流

### 3.1 Markdown / TXT 新建项目（已实现）

```text
选择 .md 或 .txt 文件 + 项目名称（可留空）
  → TXT：decode_text_bytes（UTF-8 / UTF-16 / GB18030）
  → Store::import_markdown_project / Store::import_text_project(name, path, text)
       ├─ create_project(name, Markdown / TXT source)
       ├─ adopt_draft(project, text, Extract, "导入 Markdown" / "导入 TXT")
       │    ├─ 写 project/draft.md（工作草稿）
       │    ├─ 创建 versions/<ver_id>/draft.md（快照）
       │    └─ project.currentVersion = ver_id
       └─ 任一步失败：删除半成品项目目录
  → 首页显示项目 + 当前版本 + 标注统计
```

密码只存在于创建任务的调用栈里；`ProjectSource.needs_password` 只是“下次可能需要密码”
的提示，不保存密码本身。PDF 提取链路见 3.2。

### 3.1.1 翻译与对照（复用书坊）

```text
新建表单 / 精修「翻译」页签
  → Project.translation（mode/target/classical/script/glossary/lineAlign，只存安全配置）
  → 构建或提取任务携带 translation；AI 模式还需内存中的 aiConfig
  → sidecar 校验后转成 workshop book-build payload：
       modes: translated（仅译文）/ stacked（上下对照）/ side / script（本机简繁）
       → UV Reader 书坊 book-translate / workshop-epub 渲染
  → EPUB（qbr-pair / qbr-book-side / 译文）+ 浏览器预览
  → result.translation / result.script / result.buildDetail 返回任务结果
  → 任务进行中：workshop 按翻译分块完成情况写 <outputDir>/live-preview/<taskId>/
    （只保留预览可见的开头章节，qbr-pair / qbr-book-side）→ 任务工作区/精修轮询刷新
  → 任务完成：preview/chapter-*.html 成为最终预览
  → 任务工作区 / 精修成书预览解析这些 HTML 的 qbr-pair 结构，
    按相同左右/上下布局显示（草稿已改动时回退原文预览并提示译文待更新）
```

翻译设置按项目持久化；AI Key 不写入项目/任务/日志，任务结束即清除，错误与结果会擦除密钥。
书坊本体继续负责分块翻译、缓存、语言识别、文言文/术语表/逐行对齐与双语排版，Rust 侧不重复实现。
书坊交互默认限制单次 120 万字；EbookCraft 通过显式 `maxChars`（5000 万字）支持长篇书稿，
沿用逐块缓存并将缓存目录固定在版本构建目录的 `cache/` 下（重试/重启后可续译），AI 翻译任务超时放宽到 24 小时。

### 3.2 PDF 首次提取（已实现）

PDF 默认走 `extractMode=auto`：先由 sidecar 的 `native-extract.mjs` 用 UV Reader
检出的 `pdfjs-dist` 读取文字层（内存中处理密码），生成页标记 Markdown、MinerU 形状的
`content_list.json` 和 `source-map.json`，再直接进入同一个 `runBuild`；数字 PDF 不需要
Python/MinerU。若文字层过少（扫描件）、缺少 pdfjs 或用户指定 `mineru`，才回退下面这条
引擎链路；`extractMode=native` 时无文本层会明确失败。extract 请求可带内存中的
`aiConfig`，它只用于提取后的 EPUB 构建步骤（LLM 优先引用识别），不参与 PDF 文本解析。

```text
app 创建 Task(extract) 并写入 tasks/<tsk_id>.json
  → app 启动 token 保护的 sidecar
  → POST /v2/tasks { taskId, kind:"extract", outputDir, title, author, language,
                     input: { source, pages, password, model, ocrTier, extractMode, ocrCacheDir, useOcrCache },
                     aiConfig? }
  → sidecar 预处理 PDF（解密 / 旋转归零）；无需改写时也复制到 source.normalized.pdf，
    避免空格/Unicode 文件名触发 MinerU 本地 CLI 的路径问题
  → engine /v1/jobs 提交 MinerU
  → 轮询 engine 状态，更新 task stage/label
  → 找到 Markdown + content_list
  → 生成 source-map.json
  → 调 UV Reader workshop 构建 EPUB + preview
  → app 轮询 /v2/tasks/:id（也可订阅 /v2/tasks/:id/events SSE）
  → Store::adopt_draft(project, markdown, Extract, "PDF 提取")
       ├─ 写 project/draft.md
       ├─ 创建 versions/<ver_id>/draft.md
       └─ project.currentVersion = ver_id
  → 复制图片资源到版本目录
  → 保存 source-map.json 到版本目录
  → 复制 book.epub 到 versions/<ver_id>/book.epub
  → task.artifacts / summary 完成
```

密码只在 extract 请求体、预处理进程环境（`QBR_PDF_PASSWORD`）或 pdfjs 内存里存在，
不写项目/任务 JSON 或日志。PDF 制作在任务中心可见，可取消；失败后保留项目与失败任务。
原生文本层提取支持文字/标题/段落、内嵌彩色图片导出（跳过整页扫描/背景图）、
基础双栏阅读顺序与 source-map；稀疏或不可靠文本层（扫描件常见）会由 `auto`
回退 MinerU。复杂版面、表格、公式、扫描 OCR 和整页图像恢复仍需回退 MinerU。

### 3.3 精修与快照（基础版已实现）

```text
打开草稿 → gpui EditorState（Markdown）
  → 编辑只改内存
  → 每 1.8 秒自动保存 project/draft.md（不创建版本）
  → 标注面板（core::annotations）
       ├─ 扫描 + 校验 + 注文摘要
       ├─ 点击定位（sup_start 字节偏移）
       ├─ 光标处插入（自动编号）
       ├─ 全书 / 按章重排
       └─ 删除当前光标处标注
  → 用户点「保存版本」
       → Store::snapshot_project_draft(project, ManualSave, note)
       → versions/<ver_id>/draft.md（不可变快照）
       → annotations::scan 统计标注数
       → currentVersion 指向新快照
```

判断“有没有未快照的修改”：

```text
content_hash(project/draft.md) != current_version.draft_hash
```

### 3.4 EPUB 构建（已实现）

```text
项目详情 / 精修工具栏 / 完成任务工作区点「重新生成」
  → Store::ensure_version_from_draft(project, "构建前保存")
       ├─ 草稿与当前版本一致：复用当前版本
       └─ 草稿有改动：追加一个 ManualSave 快照
  → 创建 Task(rebuild, version)
  → app 启动 token 保护的 sidecar
  → POST /v2/tasks { taskId, kind:"build", outputDir, title, author, language,
                     input: { markdownPath }, aiConfig? }
  → app 轮询 /v2/tasks/:id（SSE 事件流可用）
  → sidecar 调 UV Reader workshop 构建 EPUB + 提取预览
       ├─ 有 aiConfig：citation-ai.js 先识别参考文献条目与正文引用标记，
       │  逐条校验块 ID / 标记原文 / 目标 / 锚点后才写入 HTML
       └─ 无 aiConfig 或请求/校验失败：reference-links.js 确定性回退
  → book.epub 复制到 versions/<ver_id>/book.epub
  → preview/ 留在 cache/builds/<task_id>/
  → task 记录 artifacts + chapters/images/warnings
```

构建不修改草稿；产物永远对应任务输入里的版本。构建成功后可以从任务工作区或精修工具栏打开导出对话框，选择文件名、目录与格式：EPUB 3 把版本 `book.epub` 复制到目标目录；PDF / DOCX 通过 sidecar 的 `export-document` 工具暂存当前版本 Markdown 与相对图片资源到工具缓存，经 DocVortex 或书坊引擎转换后清理暂存并打开目标文件夹。也可以打开浏览器预览 `preview/index.html`。内嵌 WebView2 预览尚未实现。原页视图显示当前页全部识别块的 bbox，精修原文页签支持点击块跳到编辑器对应位置；结构页签的「重算原页映射」通过 core `source_map::reanchor_map` 按行差异更新映射偏移，必要时自动保存新版本。工具箱「图片与电子书」支持通过 sidecar `epub-check` 调用 UV Reader 的 `check-epub.mjs` 做 EPUB 体检。`aiConfig` 由应用从设置页内存输入构造，只在单次请求/任务期间存在；sidecar 在日志、错误和结果中擦除密钥，任务结束后清空。

### 3.5 版本差异与恢复（已实现）

```text
版本列表点「差异」
  → core::diff_lines(version.draft.md, project/draft.md)
  → 统一 diff：行号 + 新增/删除/上下文
  → +N / -M 行统计

点「恢复此版本」
  → Store::restore_version(project, version, note)
       ├─ 读取 versions/ver_old/draft.md
       ├─ 创建新的 ManualSave 快照（parent = ver_old）
       ├─ 写 project/draft.md
       └─ currentVersion = 新快照
```

恢复不把当前指针直接拨回旧版本，而是追加一个新快照，历史保持只增不改；恢复后继续编辑、
再保存版本，链路不会分叉。精修工作台打开版本差异时会先保存工作草稿，恢复后自动重载编辑器。

### 3.6 任务工作区与出版检查（已实现）

```text
任务中心 / 首页项目卡 / 进行中任务条
  → 打开任务工作区（运行中 / 已完成 / 失败共用布局）
  → 左栏：原文（渲染 PDF 原页 + 当前块 bbox，或 Markdown 原文）
          / 结构（标题大纲，点击跳页）
          / 问题（core::checks::publish_issues + 任务错误）
  → 右栏：纸面成书预览（按源页切片，运行中显示 shimmer）
  → 底部：页面胶片条（已生成 / 警告页 / 当前页，点击翻页）
  → 真实操作：取消运行任务 / 失败重试（新建 child task）/ 重新生成 / 精修 /
              打开文件夹 / 导出 EPUB
```

出版检查遵循 **LLM 优先**：在设置页配置 AI（或 `EBOOKCRAFT_AI_*` 预填）后，精修问题页签
打开草稿时调用 sidecar `POST /v2/ai/review`，把书稿拆成编号文本块并把附近规则提示一起交给模型；
模型返回的问题必须带有效 `blockId` 与原文精确 `quote`，sidecar 校验并重算 UTF-8 字节偏移与行号后
才返回，无法核验的条目被丢弃。任何分段/模型/JSON 失败都让整次 AI 检查返回 `ok:false`，应用回退
规则结果；AI 结果绑定书稿哈希，编辑后标记为「已过期」并可重新检查。问题页签合并 AI 建议（优先）
与规则结果（只补充 AI 未覆盖的同线问题），并显示 AI 运行中/完成/过期/失败状态。导出对话框在当前
书稿存在最新 AI 结果时同样合并显示，否则只显示规则检查；任务工作区与任务中心的「需要检查」计数
仍使用 `core::checks::publish_issues`（AI 结果不持久化）。

`core::checks::publish_issues(markdown, source_map)` 是确定性兜底规则，覆盖标题残留
Markdown 转义、未连接的 Markdown 脚注和标注校验，并给出源行号、字节偏移与源页，供
任务工作区、精修问题页签和导出对话框共用。任务暂停、PDF 导出没有后端支持，界面不提供
对应假按钮。

## 4. 工作区布局

```text
<workspace>/
  workspace.json                       # 标记 + schema + 创建时间
  workspace.lock                       # 单实例 OS 文件锁（进程退出自动释放）
  projects/
    prj_<uuid>/
      project.json                     # 项目元数据（唯一真相）
      draft.md                         # 当前工作草稿（可变）
      versions/
        ver_<uuid>/
          version.json                 # 版本元数据
          draft.md                     # 不可变快照
          book.epub                    # 可选
          source-map.json              # 可选
      tasks/
        tsk_<uuid>.json                # 任务记录
      logs/
        tsk_<uuid>.jsonl               # 追加式任务事件
      cache/                           # 提取/渲染临时产物
  trash/                               # 预留：软删除
```

没有全局 `index.json`。`Store::list_projects` 扫描 `projects/`，单个项目损坏只产生
`LoadIssue`，不影响其他项目。这样不存在“索引和实际目录不一致”的第二份真相。

## 5. 任务模型与调度

- 任务是项目内的执行记录，不是全局队列项。任务中心可以跨项目聚合，但存储归属项目。
- v1 默认**全局单并发**的重任务队列（MinerU / 重建 / 导出），避免内存和外部工具冲突。
  sidecar 的构建服务已经串行执行；app 层的跨项目任务中心尚未实现，目前一次只允许一个构建。
- `TaskStatus`：`queued → running → succeeded | failed | canceled`，活动任务在应用退出后
  变为 `interrupted`。
- app 启动时对每个项目调用 `Store::recover_tasks`，并为每个活动任务追加
  `interrupted` 事件。
- 重试创建新任务，`parent` 指向旧任务；不复用旧任务 ID，保留历史。
- 任务事件写 `logs/<tsk_id>.jsonl`，任务 JSON 只保存当前快照。任务详情页以事件流为主。

调度器未来放在 app 层（`TaskRunner`），core 只提供状态机和持久化。这样 core 可以被
测试、CLI 或未来的无头构建复用。

## 6. 源页映射

`SourceMap` 直接镜像 sidecar 的 JSON：

```text
groups[].page      1-based PDF 页
groups[].printed   印刷页码；未知为 0
blocks[].mdStart   Markdown 字节偏移
blocks[].bbox      [x0,y0,x1,y1]，页面百分比 0–1000
```

两种模式：

- `page-markers`：Markdown 含 `<!--page:N printed:M-->`，按页匹配。
- `text`：无页码标记，全文对齐。

core 只校验结构（页码、偏移单调、bbox 范围、覆盖率），不重新计算映射。映射算法仍在
sidecar，正式实现从原型 `sidecar/source-map.mjs` 迁移。

## 7. Sidecar API（已实现统一任务接口）

正式 sidecar 是无状态、token 保护的本地构建服务：

```text
GET  /v2/health
  → { ok, version, capabilities:["build","extract","native-extract","tasks","events","ai-review"],
      engineUrl, engineConfigured, busy, queued, tokenRequired }

POST /v2/ai/review
  { config, markdown, rules? }
  → { ok, issues:[{ level, title, detail, blockId, quote, offset, line }], warnings, stats }
     # 任一分段/模型/JSON 失败返回 ok:false，调用方回退规则

POST /v2/ai/test
  { config } → { ok, latency?, error? }

POST /v2/tasks
  Authorization: Bearer <token>
  { taskId, kind: "build" | "extract", outputDir, title, author?, language?, input, aiConfig? }
  build.input:   { markdownPath }
  extract.input: { source, pages?, password?, model?, ocrTier?, extractMode?, mineruSource?, ocrCacheDir?, useOcrCache? } // ocrTier=flash/basic/standard/advanced; auto/native/mineru; mineruSource local/cloud/空; useOcrCache=true 复用/断点续跑，false 重新识别
  → 202/200 { id, kind, status, stage, label, ... }

GET  /v2/tasks
GET  /v2/tasks/:id
GET  /v2/tasks/:id/events      # SSE：event: task 快照 + 心跳
POST /v2/tasks/:id/cancel

旧接口 /v2/builds 与 /v2/extracts 仍保留兼容，共用同一个任务表。
```

`aiConfig`（`{ id, base, model, key?, ... }`）只在内存中传递：build/extract 的构建步骤用它启用
LLM 优先引用识别；`/v2/ai/review` 每次最多检查 24 个分段、每段 12000 字符（超出给出截断 warning），
只接受能核验块 ID 与原文精确引用的建议。AI 模块来自 UV Reader 的
`apps/desktop/src/main/workshop-ai.js`、`ai-runtime.js` 与 `apps/desktop/node_modules/@earendil-works/pi-ai`；
模块缺失或请求失败时自动回退规则。sidecar 在日志/错误/结果中擦除密钥，任务结束后清空 `aiConfig`。

已实现：

- **token**：app 生成随机 token，通过环境变量交给 sidecar；所有请求必须带 Bearer。
- **端口**：默认 8797；如果端口已被其他实例占用，app 会自动选择空闲端口，避免复用未知 token 的 sidecar。
- **幂等**：同一个 `taskId` 重复提交返回已有任务状态；换 kind 复用同一 taskId 返回 409。
- **单并发**：sidecar 内部串行队列，避免多个 EPUB 构建同时吃内存。
- **路径约束**：只写任务指定的 `outputDir`；输入必须是绝对路径且存在。
- **取消**：AbortController + 构建结束后的 aborted 检查。
- **SSE**：连接立即收到当前快照，阶段/标签/状态变化时推送 `event: task`，终端状态后关闭；客户端仍以轮询作为 fallback。
- **产物**：`book.epub`、`preview/`、`preview/index.html`、章节/图片/警告统计。
- **无持久化**：项目/任务状态由 app 的 core 保存；sidecar 重启后 app 可重试。
- **AI（可选）**：`/v2/ai/review` 出版检查、`/v2/ai/test` 连接测试、任务可选 `aiConfig` 启用 LLM 优先引用识别；缺失/失败回退确定性规则；密钥仅内存并擦除。

app 目前仍使用 `GET /v2/tasks/:id` 轮询，尚未消费 SSE；任务重试已通过 core 新任务 +
app 任务中心「重试」实现；任务暂停和引擎组件自动安装尚未实现。

## 8. 一致性与崩溃恢复

- 所有 JSON/草稿写入使用同目录临时文件 + 原子替换。
- 写顺序：先写产物/快照，再写任务状态，最后更新项目指针。
- 工作区 marker 用 `create_new` 创建，避免两个首次启动互相覆盖。
- app 启动时对工作区持有 `workspace.lock` 独占 OS 文件锁；第二个实例只能看到“工作区已被占用”的提示，不能写入。进程退出或崩溃后锁由操作系统释放。
- 未知更高 schema 拒绝加载；低版本只有在注册了迁移函数时才升级。
- 任务记录在运行中定期落盘；应用崩溃后启动恢复把活动任务标为“已中断”，任务中心可一键重试为新任务（`parent` 指向旧任务）。

## 9. 安全与隐私

- PDF 密码只在单次任务运行期存在；不写项目、任务、日志、事件。
- AI API Key 只保存在应用内存输入中，按请求传给本机 sidecar；不写项目、任务、日志、事件，
  sidecar 在任务/请求结束、日志、错误和结果中擦除密钥。
- 错误信息可能包含路径，但不包含密码或 API Key；sidecar 也必须遵守。
- 解密后的临时 PDF 放在任务 work dir，任务结束或下次启动时清理。
- 工作区默认在 `%LOCALAPPDATA%\EbookCraft\workspace`，用户可另选目录。
- 未来导入外部项目时校验路径，不允许 `..` 逃逸。

## 10. 迁移策略

每条持久化记录都有 `schemaVersion`：

```rust
pub const PROJECT_SCHEMA: u32 = 1;
pub const TASK_SCHEMA: u32 = 1;
pub const VERSION_SCHEMA: u32 = 1;
pub const SOURCE_MAP_SCHEMA: u32 = 1;
pub const WORKSPACE_SCHEMA: u32 = 1;
```

- 读取：`apply_migrations(kind, value, CURRENT, &[])`。
- 写入：`ensure_current`，不允许把旧结构直接写回。
- 新增字段：`#[serde(default)]`，保持向前兼容。
- 改变语义/重命名：提升 schema，加 `Migration`，加真实旧版 fixture 测试。
- 更高版本：明确报错“由更新版本创建”，不尝试解析。

## 11. 当前未实现

- WebView2 内嵌成书预览（当前是浏览器预览 + GPUI 纸面近似预览）
- 复杂数学排版（当前 GPUI 预览支持分数/根号/上下标/重音/符号/矩阵、cases、array 与多行对齐；自动列宽对齐、公式编号右对齐等高级排版未实现）
- 任务暂停、SSE 客户端接入、queued 任务自动重排
- 回收站恢复 UI 与自动清理（项目可移到 `<workspace>/.trash/`，需手动移回或清理）
- 安装器、签名、自动更新、Node/Engine 自包含打包
- 无 `/Rotate` 横置扫描页的方向检测
- AI 出版检查结果不持久化：任务工作区/任务中心仍用规则检查计数，导出只在当前草稿有最新 AI 结果时复用

## 12. 与原型的关系

| 原型 | 正式实现 |
|---|---|
| `jobs.json` 扁平任务列表 | 项目 / 任务 / 版本分层 |
| `main.rs` 中 UI + 业务 + 渲染 | core 独立，app 只做交互 |
| 每任务一个 markdownPath | 工作草稿 + 不可变版本快照 |
| 基线 `.baseline.md` | `VersionKind::AutoSave/ManualSave` |
| 密码作为任务字段 | 密码不落盘 |
| sidecar 轮询 | 计划 SSE + 幂等 |
| `src/annotations.rs` | `core::annotations`（磁盘格式不变） |
| 同步编辑 + 1800ms 保存任务 | 正式编辑器沿用同一自动保存节奏 |
| 标注插入/重排/删除 | 正式编辑器标注面板（同一 core API） |

原型中已经验证的模块（标注、source-map、PDF 预处理、异步页渲染）按“先纯逻辑、
后 UI”的顺序迁入正式实现，不整文件复制。
