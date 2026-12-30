# EbookCraft MVP 实施方案

> 状态：实现中（2026-12-30）；Windows 可用 MVP 已跑通 PDF/Markdown/TXT 三条闭环
> 目标：Windows 10/11 x64 的可安装 MVP
> 依据：`ebookcraft-core` 存储/任务/版本/标注/diff，`ebookcraft-app` GPUI 界面，以及 `sidecar/build-server.mjs` 的 PDF 提取与 EPUB 构建能力。原型 `D:\projects\ebookcraft-mvp` 只作行为参考。

## 1. MVP 定义

MVP 不是“功能尽可能多”，而是让一个真实用户在一台干净的 Windows 电脑上完成一条完整链路：

```text
安装 EbookCraft
→ 导入 PDF、Markdown 或 TXT
→ 自动提取/成书
→ 在任务中心看到进度和结果
→ 原文 ↔ 成书对照精修
→ 编辑、标注、版本
→ 构建并预览 EPUB
→ 导出版本
```

### MVP 必须包含

- Windows 10/11 x64 安装包，不要求用户预装 Node。
- 统一的 GPUI 设计系统与页面框架：token、组件、页面壳、完整状态、键盘焦点。
- Markdown 导入、编辑、自动保存、标注、版本、差异、恢复。
- PDF 导入：数字 PDF、扫描 PDF、加密 PDF、旋转页、页码范围。
- 单并发重任务队列：任务可见、可取消、失败可重试、重启可恢复。
- 源页映射：文本优先、点击定位、查看原页 + bbox。
- EPUB 构建：版本目录写入 `book.epub`，内嵌预览可读。
- 至少 10 本真实书稿的回归验证。

### MVP 不包含

- macOS / Linux。
- 云同步、多人协作、账号系统。
- 插件市场、复杂封面设计器、排版模板市场。
- 自动更新（MVP 可手动下载新版本）。
- AI 润色作为主链路（翻译/对照作为可选内置能力，复用 UV Reader 书坊；未配置 AI 时规则检查、引用识别与简繁转换仍可用，模型/密钥不随包分发，不阻塞 MVP）。

## 2. 当前基线

已完成并验证：

| 模块 | 状态 |
|---|---|
| 项目 / 任务 / 版本 / 任务事件模型 | 完成 |
| 原子写入、schema 版本、未来版本拒绝 | 完成 |
| Markdown / TXT 新建/导入（TXT 自动解码 UTF-8/UTF-16/GB18030）、工作草稿、首个快照 | 完成 |
| GPUI Markdown 编辑器、1.8s 自动保存 | 完成 |
| 标注扫描/定位/插入/重排/删除 | 完成 |
| 版本差异、恢复（追加新快照） | 完成 |
| PDF 预处理 → MinerU → source-map → 分章 Markdown → EPUB | 完成，已用真实书稿验证 |
| 作者 / 语言 / 页码范围 / 制作质量（标准/快速） | 完成；高质量模型待接入 |
| token 保护的 EPUB 构建 sidecar | 完成 |
| EPUB + 浏览器 preview 产物 | 完成 |
| Home / 新建电子书 / 任务中心按设计稿实现 | 完成 |
| 任务工作区（运行中/已完成/失败）：原文页+bbox / 结构 / 问题 + 纸面成书预览 + 页面胶片条 + 真实任务操作 | 完成 |
| 精修工作台：可拖动三栏 + 原文/标注/问题/结构 + Markdown 编辑器（查找/撤销/重做/格式）+ 纸面成书预览（对照/缩放/脚注） | 完成；原页 hayro 渲染 + 同页多块 bbox 点击 + 按行差异重算映射已接入 |
| 出版检查：LLM 优先（`/v2/ai/review`，校验块 ID/原文引用/偏移行号），规则回退（`core::checks`：标题残留 Markdown 转义、未连接脚注、标注校验） | 完成；AI 结果绑定草稿哈希，支持运行中/完成/过期/失败与重新检查；任务工作区计数仍用规则 |
| 导出对话框：文件名 / 保存目录 / EPUB3 / PDF / DOCX / 出版检查（有最新 AI 结果时 AI+规则，否则规则） | 完成；PDF/DOCX 经 DocVortex 或书坊引擎转换 |
| 预览图片与公式排版 | 完成；常用结构与矩阵/cases/array 轻量排版，自动列宽对齐未做 |
| 设置页（工作区 / 默认输出目录 / sidecar 真实状态 / AI 连接配置与测试 / 维护信息） | 完成；API Key 仅本次运行内存 |
| 构建/提取任务 LLM 优先引用识别（可选 `aiConfig`，校验块/标记/目标/锚点，失败回退 `reference-links.js`） | 完成 |
| 翻译与对照（复用 UV Reader 书坊）：仅译文 / 上下对照 / 左右对照 / 文白对照 / 简繁转换、术语表、逐行对齐；项目保存安全设置，AI Key 仅内存 | 完成（配置 AI 后可用；浏览器预览显示双语对照，侧边/上下样式由 EPUB CSS 控制） |
| LLM 优先提取修复与目录修复（prompt 增强 `extraction-repair-*` / `navigation-repair-*`：OCR/注码/标题/表格/列表/公式与目录跳转，严格校验后应用，失败回退原结果） | 完成，mock SSE 回归通过 |
| PDF 默认提取（数字 PDF） | native 文本层解析（pdfjs，无 Python）→ Markdown + source-map；扫描件自动回退 MinerU |
| 88 个 Rust 测试（app 25 + core 39 + 集成 24）+ 20 个 sidecar 契约/单元测试 + 13 个真实 sidecar E2E、clippy/fmt | 通过 |
| 真实 PDF 回归（`scripts/regression-real-pdfs.mjs`）：Downloads 114 个 PDF 的提取 → source-map → EPUB/preview → `check:epub` | 114 个 PDF：91 个原生文本层 + 22 个 MinerU 回退 + 1 个加密 PDF 预期密码拒绝。最终代码重建 113 个 EPUB：112 个通过结构/目录/注释链接校验；1 个真实目录顺序异常（《光学》「习题」跳到 chapter-070 后又回到 chapter-030「2.21 给出波函数」）需人工/LLM精修，2 个 OCR 异体字提示（曹颙/曹顒、3.6.7 γ）。目录 5895 条目标全部解析到文件/锚点；5 本含注释书共 551 组 noteref↔backlink 全部双向配对；106 条内部链接无断链。修复：云端 MinerU `*_content_list.json`、公式渲染引擎 Python、纯文本 Markdown 转义、`\*` 标题/目录清理、公式内注码 `mathKey` 归一、Polish 公式内注码误识别、Markdown 假链接、OCR 美元符号误当公式、孤立公式分隔符误报 |

尚未完成：

- 原生文本层提取的复杂版面/表格/公式/扫描 OCR 与整页扫描图恢复（当前回退 MinerU）
- （已完成）原页多块 bbox/点击交互、重算原页映射（行差异对齐，必要时保存版本）
- WebView2 内嵌预览
- 自包含打包（Node、workshop、PDF 引擎）、安装器、签名
- 真实书稿矩阵 QA
- 任务暂停、SSE 客户端接入（sidecar SSE 已提供）、queued 任务自动重排
- Preview 页面、最小窗口与键盘焦点专项验收

## 3. 目标架构

```text
┌──────────────────────────────────────────────┐
│ ebookcraft-app (GPUI + WebView2)             │
│ Home / Task Center / Editor / Source / Preview│
│ TaskRunner（单并发队列、恢复、取消、重试）    │
└───────────────┬──────────────────────────────┘
                │ 本地 HTTP + SSE + token
┌───────────────▼──────────────────────────────┐
│ sidecar (Node, bundled)                      │
│ 通用任务 API：extract / build / source-map    │
│ 串行执行、事件流、产物校验                    │
└───────────────┬──────────────────────────────┘
                │ 本地 HTTP
┌───────────────▼──────────────────────────────┐
│ UV Reader engine（可选组件）                  │
│ PyMuPDF 预处理 + MinerU 提取                  │
└──────────────────────────────────────────────┘

ebookcraft-core：项目 / 任务 / 版本 / 源页映射 / 标注 / diff
```

边界不变：

- app 拥有项目/任务/版本状态；sidecar 无状态。
- sidecar 只写任务指定目录；`book.epub` 由 app 复制进版本目录。
- 长任务不阻塞 UI 线程，sidecar 事件驱动任务更新。

## 4. 关键决策

### D0. UI 技术栈（已确认）

- 保持 **GPUI + gpui-kit**，不把主界面改成 Web UI。
- MVP 内新增正式设计系统、页面壳、组件库，并把 `main.rs` 拆成 `app.rs` + `ui/` + `screens/`。
- WebView2 只用于成书预览。
- 具体规格见 [`ui-framework.md`](ui-framework.md)。
- 2026-12-10 已按 `D:\projects\ebookcraft-mvp\design` 完成 Home / 新建电子书 / 任务中心三屏；`settings` 为配套页面。
- 2026-12-29 已按 `design/mockup.html` 补齐任务工作区（运行中/已完成）、导出对话框和精修纸面预览等全部页面状态；不支持的路径（任务暂停、PDF 导出）不放假按钮。

### D1. PDF 提取组件如何交付（必须先定）

候选：

1. **外置 PDF 组件，首次使用引导安装**（推荐 MVP）
   - 主安装包小，sidecar + Node 自带。
   - 首次导入 PDF 时检测 UV Reader engine；缺失则提供“安装 PDF 组件”。
   - 组件可独立更新，MinerU/模型不进入主安装包。
   - 缺点：首次 PDF 使用需要下载/安装。
2. 主安装包内置引擎
   - 开箱即用，但体积、更新、模型许可和签名成本显著增加。
3. 只支持数字 PDF（PyMuPDF 文本层），扫描 PDF 后续
   - 包最小，但产品承诺缺一半，不建议作为最终 MVP。

**建议：MVP 选 1；如果必须离线开箱即用，再评估 2。**

### D2. 内嵌预览

使用 WebView2，嵌入 GPUI 窗口：

- 构建完成后加载 `preview/index.html`。
- 章节导航、图片、脚注链接只读。
- WebView2 不存在时回退系统浏览器。
- 预览页禁用远程导航/脚本，只允许本地资源。

### D3. 任务 API

把当前 `/v2/builds` 泛化为 `/v2/tasks`：

```text
POST /v2/tasks { taskId, kind: "extract"|"build", input, outputDir, title }
GET  /v2/tasks/:id
GET  /v2/tasks/:id/events (SSE)
POST /v2/tasks/:id/cancel
GET  /v2/health
```

- `taskId` 是幂等键。
- `extract.input`：source、pages、password（只在本地请求体内，不落盘）、model、extractMode（`auto` 默认先原生文本层再回退 MinerU；`native` / `mineru` 可强制）。
- `build.input`：markdownPath；任务顶层可选 `translation` 与内存 `aiConfig`（翻译/对照/简繁转换）。
- 保留 `/v2/builds` 到 app 迁移完成，随后删除。
- SSE 断线可重连；app 保留轮询 fallback 和心跳超时。

### D4. 源页映射新鲜度

源页映射依赖 Markdown 字节偏移，编辑后偏移会变化。

策略：

- 提取完成时生成 `source-map.json` 存入版本目录。
- 工作草稿编辑后，映射标记为 stale（比较 `draftHash`）。
- 版本保存/构建前通过 sidecar `POST /v2/source-map` 重新生成。
- UI 显示“映射已过期”，不静默使用旧偏移。

### D5. 单实例与任务恢复

- app 使用工作区锁文件/命名互斥量，防止两个实例写同一工作区。
- 启动时：
  - `running/queued` → `interrupted`
  - 用户可一键“重新排队”或自动恢复 queued 任务（建议自动恢复 queued，running 需确认）。
- sidecar 崩溃/超时：任务标记失败，保留日志，可重试。
- sidecar 子进程必须 app 退出时结束，不能留下孤儿构建。

## 5. 数据模型与 API 变更

尽量不升 schema；优先使用可选字段。

```text
Task:
  sidecarJobId       保留，值 = taskId
  artifacts.sourceMap 已有，提取任务写入
  summary.mapped/unmatched 已有
  stage/label 继续用于进度

TaskEvent:
  已有 progress/log/artifact/failed
  增加可选 percent 字段时保持 default
```

新增纯逻辑（core）：

```text
TaskQueue        单并发选择、排序、下一任务
TaskRecovery     启动时扫描 + 中断恢复
WorkspaceScan    跨项目任务列表（任务中心用）
```

不建议把 sidecar 状态持久化进 core；sidecar 仍是可重建的运行时。

## 6. 实施阶段

估算按 1 名全栈开发者、全职投入，含测试和文档；不包含等待外部许可/签名的时间。

### 阶段 0：范围与决策（3–5 天）

- [ ] 确认 D1 PDF 组件交付方式
- [ ] 确认 PyMuPDF / MinerU / WebView2 许可与再分发方式
- [ ] 冻结 MVP 任务 API 和 SSE 契约
- [ ] 确认 UI 框架组件清单与页面状态（`docs/ui-framework.md`）
- [ ] 准备真实书稿测试集：中文/英文、数字/扫描、加密、旋转、多栏、表格、100–500 页
- [ ] 确定安装器方案（建议 Inno Setup，按用户安装）
- [ ] 确定单实例锁与工作区锁

**退出条件**：D1 有书面结论；测试书稿目录和验收清单固定。

### 阶段 1：UI 框架与模块化（7–10 天）

> 进行中（2026-12-10）：`main.rs` → `app.rs` + `app/screens/*`、theme/components/util、UI Gallery、Task Center、三栏精修工作台与简化预览已完成；原页渲染与 WebView2 预览待建。

- [ ] 行为等价拆分 `main.rs` → `app.rs` + `ui/` + `screens/`
- [ ] `ui/theme.rs` token 收口，页面不再写散落颜色
- [ ] `PageShell`、`AppHeader`、`Sidebar`、`Notice`、`EmptyState`、`FormField`
- [ ] `ProjectCard`、`TaskRow`、`StatusBadge`、`AnnotationRow`、`DiffRow`、`BuildBanner`
- [ ] 迁移 Home、New Project、Editor、Diff 到新组件
- [ ] 状态矩阵：loading / empty / error / disabled / stale / busy
- [ ] 最小窗口 1100×720、键盘焦点、错误恢复
- [ ] 开发组件展示页（`EBOOKCRAFT_UI_GALLERY=1`）+ 截图基线
- [ ] UIAutomation 冒烟覆盖现有页面

**退出条件**：所有现有页面走统一 `PageShell`/token，grep 不到散落 hex；UIA 冒烟通过；后续页面可直接组合组件。详见 [`ui-framework.md`](ui-framework.md)。

### 阶段 2：任务基础设施与任务中心（6–8 天）

> 进行中（2026-12-29）：跨项目任务中心、取消、打开项目/预览/EPUB、单实例工作区锁、`/v2/tasks` + SSE + 旧接口兼容、任务中心失败/中断任务一键重试、运行中/已完成/失败任务工作区（原文/结构/问题 + 纸面成书预览 + 页面胶片条）已完成；任务暂停、SSE 客户端接入与 queued 自动重排待补。

- [x] sidecar `/v2/tasks` 通用任务、SSE、取消、心跳
- [x] `/v2/builds` 迁移到 `/v2/tasks`，当前构建功能回归（旧接口保留兼容）
- [x] app `TaskRunner`：单并发、queued/running、cancel、retry
- [x] app 任务中心：跨项目列表、状态筛选、需要检查判定、打开草稿/工作区/预览
- [x] 任务工作区：运行中实时进度、已完成检查与导出、失败原因与重试、页面胶片条
- [x] 启动恢复：running/queued → interrupted；任务中心可一键重试（新建 parent 关联任务）
- [ ] queued 任务启动时自动重排
- [ ] 任务日志 JSONL 接 SSE 事件（sidecar SSE 已具备）
- [x] 契约测试：401、幂等、坏路径、坏 JSON、SSE、旧接口兼容、密码不泄漏
- [x] LLM 优先出版检查 `/v2/ai/review` / 连接测试 `/v2/ai/test` / 构建引用 AI（mock SSE 验证校验、回退与密钥不泄漏）
- [ ] 契约测试：取消运行中任务、超时、心跳断线

**退出条件**：构建任务在任务中心可观察、可取消、失败可重试；重启不出现永久 running。

### 阶段 3：PDF 导入与提取（10–15 天）

> 已完成主链路（2026-12-10）：PDF 导入表单、sidecar extract、MinerU → Markdown/source-map → EPUB 已跑通（twocol.pdf：14 页、16 章、26 图）。文件名含空格时会先复制到任务缓存的安全路径。真实书稿矩阵、重试和扫描/加密/旋转专项待补。

- [x] PDF 导入向导：文件、书名、作者、语言、页码、密码、质量、项目创建
- [x] 数字 PDF 原生文本层提取（pdfjs，无 Python）+ source-map + 图片导出/基础双栏；无文本层自动回退 MinerU
- [x] 提取/构建任务传递内存 `aiConfig`，构建步骤 LLM 优先识别参考文献与引用标记（规则回退）
- [x] sidecar `extract` 任务：预处理 → engine MinerU → markdown/content_list（回退链路）
- [x] 复用 `preprocess_pdf.py`：加密、`/Rotate` 归零、失败快速返回
- [x] 复用 `source-map.mjs`：有页码/无页码两种映射
- [x] 提取成功：`adopt_draft` + source-map 写入版本
- [x] 失败：明确阶段、错误、可重试；密码不落日志/JSON
- [ ] 真实 PDF 矩阵回归（见阶段 7）

**退出条件**：数字、扫描、加密、旋转 PDF 都能进入编辑器；source-map 生成并可在 app 读取。当前数字 PDF 已验证，其余类型随矩阵补齐。

### 阶段 4：源页对照与原页查看（7–10 天）

> 已实现（2026-12-29）：左侧原文/标注/问题/结构页签；问题页签接入 `core::checks::publish_issues`（标题转义、脚注断链、标注校验）并可点击定位编辑器；原文按页读取 source-map、点击块跳转草稿；「查看原页」用 hayro 后台渲染 PDF 原页（2× 缩放、5 页 LRU 磁盘缓存）并叠加当前段落 bbox，可翻页；三栏带 Markdown 编辑器（查找/撤销/重做/状态栏）与纸面成书预览（对照/缩放/脚注）。任务工作区复用同一套原页与成书页渲染。多块 bbox 交互和编辑后映射重算待做。

- [x] 源页文本优先列表，按页分组，当前块高亮
- [x] 点击文本块定位编辑器字节偏移
- [x] 原文/标注/问题/结构页签与问题/标题大纲
- [x] 问题页签 LLM 优先出版检查（AI 建议优先 + 同线规则去重/回退，运行/完成/过期/失败状态与重新检查）
- [ ] 回到光标
- [x] 查看原页：hayro 后台渲染 + 5 页 LRU
- [x] bbox 0–1000 叠加，200% DPI 对齐（同页多块，光标块高亮）
- [x] 映射 stale 提示
- [x] 重算原页映射（按行差异对齐，必要时自动保存版本）
- [x] 无 source-map 时的降级说明
- [x] 原页多块 bbox/点击交互

**退出条件**：真实中文 PDF 上点击文本可定位编辑器；原页 bbox 与段落对齐；编辑后不会静默错位。

### 阶段 5：内嵌预览与导出（5–7 天）

> 精修右栏已有纸面成书预览（`ui/book_page.rs` + `ui/preview.rs`），支持本地图片、常用公式轻量排版、脚注、对照高亮和缩放；导出对话框支持 EPUB / PDF / DOCX 并打开目标文件夹。WebView2 与最终 EPUB 排版预览仍未接入。

- [x] 简化/纸面 Markdown 阅读预览（非 WebView2）
- [x] 本地图片按版本/项目/源文件目录解析并渲染
- [x] 行内/块级公式与常见 LaTeX 命令转可读文本
- [x] 常用公式排版（GPUI 轻量布局：分数、根号、上下标、重音、符号、矩阵/cases/array、多行对齐；自动列宽对齐未支持）
- [ ] 接入 WebView2（gpui-webview），预览页隐藏/显示生命周期
- [ ] 构建完成自动加载 preview/index.html
- [ ] 章节导航、图片、脚注链接
- [x] 导出 EPUB 到用户选择位置（自选目录 + 文件名，复制版本 EPUB）
- [ ] 无 WebView2 时回退浏览器预览
- [ ] 预览刷新与版本切换
- [x] PDF / DOCX 导出（导出页格式卡片；`export-document` 经 DocVortex / 书坊引擎转换）

**退出条件**：构建后不离开 app 即可读成书；导出的 EPUB 可被常见阅读器打开。

### 阶段 6：自包含打包（10–15 天）

- [ ] sidecar 打包：workshop + JSZip + Node 运行时
- [ ] app 内 sidecar 生命周期、随机 token、随机端口、单实例
- [ ] PDF 组件检测/安装（按 D1）
- [ ] 安装器、开始菜单、卸载清理
- [ ] 日志目录、崩溃恢复、残留临时文件清理
- [ ] 代码签名（如有证书）
- [ ] 干净 Windows 虚拟机 smoke

**退出条件**：干净 Windows 环境安装后可完成 Markdown 全链路；PDF 组件按方案可用。

### 阶段 7：真实书稿 QA 与硬化（5–10 天）

- [ ] 10+ 本真实书：中文/英文、数字/扫描、加密、旋转、多栏、表格、图片
- [ ] 100–500 页性能与内存
- [ ] 长任务反复构建、sidecar 不泄漏进程
- [ ] 非 ASCII 路径、超长路径、只读目录、磁盘满
- [ ] schema 迁移/损坏文件/中断恢复
- [ ] 打包后的端到端回归

**退出条件**：验收清单全部通过；无 P0/P1 数据丢失或静默错误。

## 7. 里程碑与时间

| 里程碑 | 内容 | 估算 |
|---|---|---|
| M0 | 范围、许可、组件决策、测试集 | 3–5 天 |
| M1 | UI 框架、模块化、现有页面迁移 | 7–10 天 |
| M2 | 通用任务 API + 任务中心 | 6–8 天 |
| M3 | PDF 提取与 source-map | 10–15 天 |
| M4 | 源页对照 + 原页查看 | 7–10 天 |
| M5 | WebView2 预览 + 导出 | 5–7 天 |
| M6 | 自包含打包 + 安装器 | 10–15 天 |
| M7 | 真实书稿 QA + 硬化 | 5–10 天 |

总计约 **9–13 周**（1 人全职，取决于 PDF 组件交付方式和许可/签名进度）。

## 8. 测试策略

- core：单元 + 集成，覆盖任务队列、恢复、source-map 校验、schema、原子写。
- sidecar：HTTP 契约测试（token、幂等、路径、取消、超时、事件）；AI 检查/引用识别用 mock OpenAI 兼容 SSE 服务验证校验、回退与密钥不泄漏；真实 PDF 回归用 `node scripts/regression-real-pdfs.mjs <pdf-dir> --out <dir>` 跑提取/构建/预览/`check:epub` 并输出 JSON/Markdown 报告。
- app：UIAutomation 冒烟（新建、编辑、标注、版本、构建、预览）。
- PDF 矩阵：固定书稿 + 固定验收指标（页数、文本块、映射率、失败原因）。
- 打包：干净 Windows VM；无 Node、无 UV Reader 的初始状态。
- 安全：token 不落盘、密码不写日志、sidecar 只监听 127.0.0.1、路径不逃逸工作区。

## 9. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| UI 框架范围膨胀 | 拖慢 PDF/打包 | MVP 只做现有页面 + Task Center/Source/Preview 需要的组件；组件展示页验收；不做主题市场 |
| PDF 引擎/模型体积与许可 | 无法交付/无法再分发 | M0 决策；优先外置组件；法律确认 |
| MinerU 提取质量波动 | 源页映射/成书质量 | 真实书稿矩阵；失败可回退；保留原文 |
| 编辑后 source-map 偏移 | 点击错位 | draftHash stale 标记；保存/构建前重算 |
| WebView2/GPUI 互操作 | 预览不可用 | 原型已验证；保留浏览器 fallback |
| sidecar 孤儿进程/端口占用 | 构建卡死 | 单实例、随机端口、退出清理、超时 |
| 大 PDF/长任务内存 | 崩溃 | 单并发、页码分段、LRU、超时 |
| 安装包依赖复杂 | 用户装不上 | 干净 VM 验收；组件检测与引导 |
| 路径/编码/磁盘异常 | 数据损坏 | 原子写、Unicode 测试、恢复测试 |
| AI 服务不可用或返回不可靠 | 检查中断/误报 | 未配置或失败整体回退规则；逐条校验块 ID/原文引用/锚点后才展示；密钥仅内存并擦除 |

## 10. 第一冲刺（建议接下来 10–15 个工作日）

1. 行为等价拆分 `main.rs`，落地 token、PageShell、AppHeader、Notice、EmptyState。
2. 迁移 Home / New Project / Editor / Diff，补 loading/empty/error/disabled 状态。
3. 写死任务 API/SSE 契约，新增 sidecar `/v2/tasks`，构建任务迁移。
4. app `TaskRunner` + 任务中心最小页，接管当前构建任务。
5. 启动恢复与取消/重试；补 core 队列/恢复测试。
6. 用 1 本真实中文 PDF 打通 sidecar `extract`（先不做完整 UI）。
7. 记录耗时、失败模式、source-map 质量，决定是否进入 PDF 全量。

## 11. 需要确认的决策

0. UI 技术栈：已确认 **GPUI + gpui-kit + 正式设计系统**；WebView2 只用于预览。
1. PDF 组件：外置引导安装 / 主包内置 / 先只支持数字 PDF？
2. WebView2 内嵌预览是否作为 MVP 必选？
3. 扫描 PDF 是否必须进入 MVP，还是作为 Beta 能力？
4. 安装器是否要求代码签名？是否有证书？
5. 工作区默认位置是否固定 `%LOCALAPPDATA%`，还是允许用户选择？

建议默认：外置 PDF 组件、WebView2 必选、扫描 PDF 进入 MVP、按用户安装、工作区可选。
