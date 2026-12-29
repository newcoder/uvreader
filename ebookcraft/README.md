# EbookCraft / 纽扣排版

Windows 优先的电子书生产工具。目标是把 PDF / Markdown 源稿变成可校对、可批注、可导出的
EPUB，并把“任务、原文、成书、版本”放在同一个工作区里。

**当前状态：Windows 可用 MVP。** 已有：

- `ebookcraft-core`：项目 / 任务 / 版本 / 源页映射 / 标注 / 出版检查规则 + 工作区存储 + 测试
- `ebookcraft-app`：GPUI 壳，按设计稿实现首页、任务中心、运行中/已完成任务工作区（原文/结构/问题 + 成书预览 + 页面胶片条）、三栏精修工作台（原文/标注/问题/结构 + Markdown 编辑器 + 纸面成书预览）、新建、导出与设置；支持自动保存、版本差异与恢复、重新生成与 EPUB 导出
- `sidecar/build-server.mjs`：token 保护的本地书坊服务（PDF 提取 / Markdown→EPUB / 浏览器预览）；数字 PDF 默认走 `native-extract.mjs` 的内置文本层解析，不依赖 Python，扫描件/无文本层自动回退 MinerU 引擎
- `docs/`：架构、数据模型

已经跑通第一条正式闭环：

```text
新建电子书（PDF）
  → 可复制文字：native 文本层解析（pdfjs，无 Python）→ Markdown + source-map
     或扫描件：预处理（加密 / 旋转）→ MinerU 引擎 → Markdown + source-map
  → EPUB + preview
  → 版本目录 book.epub
  → 任务中心（状态 / 取消 / 打开工作区 / 预览 / EPUB / 导出）

新建项目（Markdown）
  → 工作草稿 project/draft.md
  → 打开草稿编辑（1.8 秒自动保存）
  → 标注面板（扫描 / 点击定位 / 插入 / 重排 / 删除）
  → 保存版本 versions/<ver_id>/draft.md（manual-save）
  → 版本差异（+N / -M 行）
  → 恢复历史版本（追加新的 manual-save 快照）
  → 构建 EPUB
  → book.epub 写入版本目录 + 浏览器预览
```

界面按 `D:\projects\ebookcraft-mvp\design\mockup.html` 实现：首页 hero + 拖放区 + 最近项目卡 + 进行中任务条，任务中心带筛选标签与按状态变化的行操作（取消 / 重试 / 继续精修 / 导出 / 打开 / 查看原因），运行中与已完成任务共用同一工作区（可拖动双栏：原文页或 Markdown 原文 / 结构 / 问题，纸面成书预览与生成中 shimmer，底部页面胶片条），新建表单显示 PDF 页数、作者 / 语言 / 制作范围 / 制作质量，导出对话框选择文件名与保存目录、展示出版检查并把版本 EPUB 复制到目标目录，设置页显示工作区、默认输出目录、真实 sidecar 状态与维护信息。PDF 文件名带空格时会先复制到任务缓存的安全路径，避免 MinerU 的本地 CLI 解析失败；制作质量目前提供「标准（VLM）」和「快速（pipeline）」，「高质量」模型接入后开放。

返回项目后会用草稿指纹和当前版本对比，显示「草稿有未保存版本」或「已同步当前版本」。

PDF 项目打开草稿后进入精修工作台：三栏宽度可以用分隔条拖动；左侧「原文 / 标注 / 问题 / 结构」四个页签，原文按页显示 source-map 文本块并可打开原页（hayro 后台渲染 + 当前块 bbox），问题页签同时给出精修规则建议（标题残留 Markdown 转义、未连接的 Markdown 脚注、标注校验）；中间是 Markdown 编辑器（格式 / 链接 / 图片 / 脚注工具、查找、撤销/重做、行号与状态栏）；右侧是纸面成书预览，支持对照高亮、缩放、脚注与本地图片。预览会识别 `$...$`、`$$...$$` 与常见 LaTeX 公式，转成可读文本（不是数学排版）。点击原文段落跳到草稿对应位置，映射来自历史版本或草稿已改动时会显示偏移警告。

还不能做 WebView2 内嵌预览、公式排版、安装包、任务暂停、PDF/Word 导出；原页已支持后台渲染并叠加当前段落 bbox，但还没有多块点击/交互和映射重算。原生 PDF 文本层提取目前只处理文字/标题段落与 source-map，暂不导出内嵌图片，复杂版面/表格/公式仍需 MinerU；`EBOOKCRAFT_EXTRACT_MODE=auto|native|mineru` 可切换模式，默认 `auto`。可运行的原型在
`D:\projects\ebookcraft-mvp`，它的作用是验证交互和链路，不是正式架构。

![首页](docs/assets/app-home.png)

![新建电子书](docs/assets/app-new-project.png)

![任务中心](docs/assets/app-task-center.png)

![PDF 制作完成后的项目详情](docs/assets/app-pdf-home.png)

![精修工作台：原文对照 + 编辑器 + 成书预览](docs/assets/app-source.png)

![预览中的本地图片](docs/assets/app-preview-media.png)

![标注页签](docs/assets/app-draft.png)

以下为早期功能截图，部分仍使用旧版配色：

![PDF 识别中](docs/assets/app-pdf-running.png)

![EPUB 构建完成](docs/assets/app-build.png)

![UI 组件展示](docs/assets/app-ui-gallery.png)

![版本差异](docs/assets/app-diff.png)

## 为什么重新开始

原型证明了这些能力可行：

- PDF 提取、映射、加密/旋转预处理
- 大 Markdown 编辑器与标注
- 后台渲染 PDF 原页
- 任务队列与精修流程

但原型的状态是一个扁平的 `jobs.json`，没有项目/版本概念，UI 和业务逻辑耦合在
`src/main.rs` 里。正式实现把**数据模型和存储**先独立成 `ebookcraft-core`，再让 UI
和 sidecar 围绕它工作。

## 目录

```text
crates/ebookcraft-core/   纯 Rust 领域模型 + 工作区存储（无 UI、无 HTTP）
crates/ebookcraft-app/    GPUI 桌面壳（Markdown 导入 + 编辑/标注/版本 + EPUB 构建）
sidecar/                  Node 书坊构建服务（token 保护，复用 UV Reader workshop）
docs/                     架构、数据模型
```

后续会加入：

```text
crates/ebookcraft-app/    WebView2 内嵌预览、完整精修工作台、安装包
```

## 命令

以下命令在 `uvreader/ebookcraft/` 下运行。

需要 Rust 1.85+（edition 2024）。

```powershell
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
```

离线环境加 `--offline`；依赖已在本机 cargo 缓存中。

启动桌面壳：

```powershell
cargo run --release -p ebookcraft-app
```

> 本机若缺少 Direct3D 调试层，debug 构建可能在初始化图形时报
> `DXGI_ERROR_NOT_FOUND`；用 release 构建验证 UI。正常开发仍可就应用逻辑跑
> `cargo check -p ebookcraft-app`。

默认工作区是 `%LOCALAPPDATA%\EbookCraft\workspace`。启动后在首页点击「+ 新建电子书」，
选择 `.md` 或 `.pdf`。Markdown 直接生成草稿；PDF 会创建制作任务并自动识别、成书。

EPUB/PDF 需要 Node 22+ 和旁边的 UV Reader 仓库（默认 `D:\projects\uvreader`，含 `jszip` 与 `pdfjs-dist`）。
数字 PDF 的文字层解析和 Markdown→EPUB 不依赖 Python；扫描 PDF 或回退 MinerU 时还需要运行中的 UV Reader 引擎（PyMuPDF / MinerU）。应用会自动启动 `sidecar/build-server.mjs`，
生成随机 token，并把 `QBR_ENGINE_*` 环境传给 sidecar。默认端口被占用时会自动选择空闲端口，
不会复用其他实例的 sidecar。

```powershell
$env:QBR_UVREADER_ROOT = "D:\projects\uvreader"
$env:QBR_ENGINE_URL = "http://127.0.0.1:8760"
$env:QBR_ENGINE_TOKEN = "<engine token>"
$env:EBOOKCRAFT_NODE = "C:\Program Files\nodejs\node.exe"
cargo run --release -p ebookcraft-app
```

制作完成后，`book.epub` 写入版本目录，`preview/index.html` 可在浏览器打开。
导出对话框会把所选版本的 `book.epub` 复制到指定目录并打开该文件夹。
内嵌 WebView2 预览、数学公式排版、任务暂停、PDF/Word 导出和安装包尚未实现。

需要多项目、版本和任务状态的演示数据时：

```powershell
$env:EBOOKCRAFT_WORKSPACE = "$env:TEMP\ebookcraft-demo"
cargo run -p ebookcraft-core --example seed_demo -- $env:EBOOKCRAFT_WORKSPACE
cargo run --release -p ebookcraft-app
```

`seed_demo` 只是开发夹具，不是产品功能。

## 设计约束

- Windows 是 v1 唯一目标平台。
- 核心 crate 不依赖 GPUI、WebView、HTTP 或 Node。
- 所有 JSON 写入必须走原子替换；不允许直接 `fs::write` 覆盖状态文件。
- 密码等秘密不进入项目/任务 JSON，只在一次任务运行期内存在。
- sidecar 只监听 127.0.0.1，并要求 Bearer token；构建输出只写任务指定目录。
- 项目目录以稳定 ID 命名，显示名可以随意改，不影响磁盘布局。
- 未知的更高 schema 版本必须拒绝加载，而不是猜测字段。

## 文档

- [`docs/architecture.md`](docs/architecture.md)
- [`docs/data-model.md`](docs/data-model.md)
- [`docs/ui-framework.md`](docs/ui-framework.md)
- [`docs/mvp-plan.md`](docs/mvp-plan.md)

原型与验证记录：

- `D:\projects\ebookcraft-mvp\docs\product-design.md`
- `D:\projects\ebookcraft-mvp\docs\validation-pdf-mapping.md`
- `D:\projects\ebookcraft-mvp\docs\tech-research-rust-pdf-markdown.md`
