# EbookCraft UI 框架规格（MVP）

> 状态：已落地（2026-12-29 按 `mockup.html` 补齐全部页面）
> 范围：MVP 内完成，技术栈保持 GPUI + gpui-kit，不重写为 Web UI。
> 设计基准：`D:\projects\ebookcraft-mvp\design`（`mockup.html` 全部屏幕）。
> 目标：把桌面壳收口成可复用、可测试、可扩展的 GPUI 界面。

## 1. 决策

- **技术栈不变**：GPUI + gpui-kit；WebView2 只用于成书预览，不承担主界面。
- **单窗口、浅色主题**：MVP 不做暗色/多窗口/主题市场，但 token 预留主题切换。
- **组件优先**：页面不直接写颜色和间距，统一走 token + 组件。
- **状态完整**：每个页面必须定义 loading / empty / error / disabled 状态。
- **阅读优先**：工具条和状态信息克制，正文/编辑区优先。
- **可访问性**：可见标签、键盘焦点顺序、错误可恢复；不必要的 hover tooltip 默认关闭。

## 2. 应用结构

```text
crates/ebookcraft-app/src/
  main.rs              # 仅启动（9 行）
  app.rs               # AppState：项目/任务/版本/选中项/动作/任务工作区快照
  sidecar.rs           # sidecar 进程 + HTTP 客户端
  source_page.rs       # hayro 后台原页渲染（2x、5 页 LRU、bbox）
  ui/
    mod.rs
    theme.rs           # 唯一颜色 token
    components.rs      # PageShell / 空状态 / 书封 / 状态标签 / 进度条 / toggle_pill / count_badge
    preview.rs         # Markdown 预览块 + LaTeX 文本化 + 双语对照块
    preview_html.rs    # 解析构建产物预览 HTML（qbr-pair / qbr-book-side）
    book_page.rs       # 共享纸面成书页（精修与任务工作区）
    markdown.rs        # 编辑器格式纯函数
    util.rs            # 相对时间、短 ID、封面配色、阶段进度、打开路径
  app/screens/
    mod.rs
    home.rs            # Home、项目详情、共享页头
    new_project.rs     # 新建电子书表单
    tasks.rs           # 任务中心
    workspace.rs       # 运行中/已完成/失败任务工作区
    export.rs          # 导出对话框
    settings.rs        # 设置
    editor.rs          # 三栏精修工作台
    diff.rs            # 版本差异
    gallery.rs         # 组件展示
```

规则：

- `main.rs` 不包含业务状态和页面布局。
- `ui/theme.rs` 是唯一允许出现十六进制颜色的文件；组件和页面只引用 token。
- `screens/*` 只负责布局和事件绑定，数据操作走 `Store` / `SidecarClient`。
- `app.rs` 持有跨页面状态，页面不复制 `Store` 或项目列表。
- 任务中心、Home 的进行中任务直接复用 core 的任务状态，不再维护第二套任务模型。

### 2.1 已落地

- `main.rs` 缩到 9 行；`app.rs` 保留状态、动作、构建/任务/版本/任务工作区快照逻辑。
- `home` / `new_project` / `tasks` / `workspace` / `export` / `settings` / `editor` / `diff` / `gallery` 已拆出。
- 按 `mockup.html` 实现首页、任务中心、运行中/已完成任务工作区、精修、新建、导出和设置：hero + 拖放区、书封卡片、筛选标签、任务行操作、双栏原文/成书 + 页面胶片条、三栏精修 + 纸面预览、导出对话框。
- 新建表单已有书名、作者、语言、制作范围、制作质量、高级设置（PDF 密码）与右对齐操作区；选择 PDF 时显示页数。
- 精修工作台：左侧原文/标注/问题/结构页签，中间 Markdown 编辑器（查找/撤销/重做/格式/链接/图片/脚注/状态栏），右侧纸面成书预览（对照高亮/缩放/脚注/本地图片）；两处分隔条可拖动改列宽。
- 任务工作区：原文页（hayro 渲染 + 同页多块 bbox，或 Markdown 原文）/结构/问题，生成中 shimmer 与已完成成书页，底部页面胶片条；真实取消/重试/重新生成/精修/打开文件夹/导出。
- 出版检查集中在 `core::checks::publish_issues`，精修问题页签、任务工作区与导出对话框共用。
- `ui/book_page.rs` 供精修与任务工作区复用纸面成书页（含左右/上下对照与页首译名）；`ui/preview.rs` 把 Markdown 解析为预览块并支持本地图片，`ui/math.rs` 将 LaTeX 子集/MathML 排成轻量公式布局；`ui/preview_html.rs` 把构建预览 HTML 解析成双语预览块；`ui/markdown.rs` 提供格式纯函数与单元测试。
- `ui/theme.rs` 收敛设计稿 token；页面/组件不出现散落 hex。
- `ui/components.rs` 提供 `PageShell`、空状态、统计卡、通知、表单字段、`book_cover`、`status_chip`、`task_progress`、`toggle_pill`、`count_badge`。
- `ui/util.rs` 提供相对时间、短 ID、封面配色、阶段进度、耗时、系统打开路径。
- `EBOOKCRAFT_UI_GALLERY=1` 打开组件展示页。

尚未完成：WebView2 Preview 页面、最小窗口专项验收、任务暂停、回收站恢复 UI 与自动清理。

## 3. 设计 token

与设计稿一致：

```text
背景
  app_bg        #f5f2ec
  panel_bg      #fbf9f5
  card_bg       #fffefa
  active_bg     #eeeae2
文字
  ink           #1f2522
  muted         #737a73
  faint         #9ca39b
边框
  line          #e3ded4
  line_strong   #d3ccc0
  dash_line     #cfc7b9
状态
  green         #2f6b5a
  green_soft    #e9f1ec
  green_line    #cfded7
  amber         #ad6b16
  amber_soft    #fbf0dc
  red           #b42318
  red_soft      #fbe9e7
封面
  warm          #8b5c45
  blue          #3e576d
```

排版/尺寸：

```text
hero 44 / page title 30 / section 13 / body 14 / meta 11–12
spacing 2 / 4 / 8 / 10 / 12 / 14 / 18 / 22 / 26 / 36 / 48
radius 6 / 8 / 12 / 14 / 16 / full
window 1360 × 860
editor side panel 360
task/source side panel 360–420
```

标题使用 `SimSun`（设计稿的阅读衬线），界面使用 `Microsoft YaHei`。MVP 只交付浅色主题；`theme.rs` 使用语义常量，后续可加 dark token。

## 4. 组件清单

| 组件 | 用途 | 当前来源 |
|---|---|---|
| `PageShell` | header + content + footer，统一背景/间距 | `ui/components.rs` |
| `AppHeader` | 品牌、项目/任务/设置导航、任务运行点、帮助、头像 | `home.rs::header()` |
| `book_cover` | 竖排书名封面、按项目 ID 稳定配色 | `ui/components.rs` |
| `status_chip` | 任务状态/可检查标签 | `ui/components.rs` |
| `task_progress` | 阶段进度条（粗粒度，不是页数伪造） | `ui/components.rs` |
| `ProjectCard` | 封面、项目名、章节/字符、状态、更新时间 | `home.rs::home_overview()` |
| `TaskRow` | 封面、标题、阶段/统计、进度、预览/EPUB/打开 | `tasks.rs` |
| `SourceCard` | 文件摘要、类型徽标、大小、更换 | `new_project.rs` |
| `FilterChips` | 全部/运行中/需要检查/已完成/失败 | `tasks.rs` |
| `Segmented` | 范围/质量/语言选择 | `new_project.rs::option_chip()` |
| `FormField` | 标签 + Input + 错误 | `new_project.rs::field_row()` |
| `EmptyState` | 无项目/无版本/无任务/无标注 | `ui/components.rs` |
| `AnnotationRow` | 编号、摘要、章节、选中态 | `editor.rs` |
| `DiffRow` | 双行号、+/- 色块 | `diff.rs` |

不重新实现 gpui-kit 已有的 Button/Input/Label/Scrollable；只做 token 化包装和组合组件。

## 5. 页面

### Home
- 顶部导航：项目 / 任务 / 设置；右侧帮助与头像。
- 左：`EBOOKCRAFT` 眉题、两行衬线主标题、说明、`+ 新建电子书` / `查看任务`。
- 右：虚线拖放区，支持拖入 PDF/Markdown/TXT，也可选择文件。
- 最近项目：三列竖排书封卡片，显示章节/字符、当前状态；右侧「全部项目 →」。
- 进行中的任务：封面、任务类型、阶段、已用时间、阶段进度、打开任务。
- 空状态与工作区错误条。

### New Project
- 居中卡片，标题「新建电子书」+ 说明。
- 文件摘要：PDF/MD/TXT 徽标、文件名、大小、自动识别提示、更换。
- 书名、作者、语言（简体/繁体/English）。
- 制作范围：全部页面 / 指定页码（显示页码输入）。
- 制作质量：标准（VLM）/ 快速（pipeline）/ 高质量（接入后开放）。
- 翻译与对照：不翻译 / 仅译文 / 上下对照 / 左右对照 / 简繁转换；目标语言、文言文（文白对照）、逐行对齐、术语表。
- 高级设置：PDF 密码；密码只进单次任务，不落盘。
- 错误提示与右对齐「取消 / 开始制作」。

### Task Center
- 跨项目任务列表，按创建时间倒序。
- 筛选：全部 / 运行中 / 需要检查 / 已完成 / 失败，带计数。
- 每行：竖排封面、项目名、来源/章节/映射/耗时、运行中进度条、状态标签、预览/EPUB/取消/打开。
- 底部无状态栏；空闲时显示空状态。

### Settings
- 工作区路径、打开工作区、刷新。
- 本地 sidecar 状态、引擎地址、令牌是否配置。
- AI 出版检查与翻译：按 UV Reader 的服务分类/模型预设选择服务，支持接口地址、API Key、思考模式与连接测试；初始参数读取 UV Reader 当前配置（只读解密到内存），可手动重新读取或编辑，不写回磁盘。
- 版本与产品说明。不展示假的开关。

### Editor / 精修工作台
- 顶部：`← 精修`、项目名、精修状态、保存草稿/保存版本/构建 EPUB/打开 EPUB。
- 三栏使用 `h_resizable`：左右分隔条可拖动改宽度，带最小/最大宽度约束。
- 左栏：`原文 / 标注 / 问题 / 结构 / 翻译` 页签。
  - 原文：当前页、映射统计、按页文本块；点击块跳到草稿位置，命中块高亮。
  - 标注：插入/重排/删除、scope 切换、标注列表。
  - 问题：标注校验问题，点击定位。
  - 结构：Markdown 标题大纲，按层级缩进，点击跳转。
  - 翻译：选择仅译文/上下对照/左右对照/简繁转换、目标语言、文言文、逐行对齐、术语表；保存后重新生成生效。长篇书稿自动分块翻译并缓存，任务标签显示「翻译 i/N 块」，可取消，AI 翻译允许最长 24 小时。
- 中栏：格式工具条（B / I / H2 / 引用 / 列表）+ 带行号的 Markdown 编辑器。
- 右栏：`成书预览`，衬线正文、标题/段落/引用/列表；本地图片按版本目录解析并渲染；`$...$` 行内公式转为可读文本，独立公式（含分数、根号、上下标、矩阵/cases/array、多行对齐）与 MathML 以 GPUI 轻量排版显示。标为“简化预览”。
- 底栏：行号、字数、标注数、问题数、保存状态。
- 无 source-map、历史映射、草稿改动时都有明确提示。
- 未保存离开保护仍由草稿自动保存承担。

### Diff
- 版本信息、+N/-M、恢复按钮。
- 旧/新行号、新增/删除色块。
- 大 diff 截断提示。

### Source（已并入精修左栏）
- 从当前/最近带 source-map 的版本读取映射。
- 按页显示文本块，标题/正文/图片/表格分类，当前块高亮。
- 点击块跳到草稿对应字节位置。
- 草稿改动或映射来自历史版本时显示偏移警告。
- 「查看原页」按需切换到 hayro 后台渲染的 PDF 原页，叠加同页全部 bbox：红框为光标块、蓝框为其它块，点击任意框跳到草稿对应位置；可翻页。

### Preview（纸面成书预览 + 双语对照）
- 默认直接渲染 Markdown 标题、段落、引用、列表、本地图片和公式可读文本，不是 EPUB 最终排版。
- 当项目启用了翻译/简繁转换且当前版本存在已生成构建预览时，右栏解析 `preview/chapter-*.html` 的 `qbr-pair` / `qbr-book-side` / `qbr-title-translation`，显示与 EPUB 一致的左右或上下对照、仅译文与译名；草稿与已构建版本不一致时显示「译文待更新」并回退到实时原文预览，重新生成成功后自动刷新。
- 生成中的翻译/简繁任务会由 workshop 在 `live-preview/<taskId>/` 持续写入前若干章（每完成一个相关分块更新一次）；任务工作区与精修成书预览每 500ms 检查清单更新时间并刷新，显示「双语对照 · 实时」/「译文预览 · 实时」，无需等全书 EPUB 完成；任务失败/取消后回退到已保存的最终预览。
- 图片按 source-map 版本目录 → 项目目录 → 源文件目录顺序查找；构建预览里的 data URL 图片会解码到临时文件后显示。
- 公式支持 `$...$` 行内文本化与 `$$...$$` / `\[...\]` 的 GPUI 轻量排版（分数、根号、上下标、重音、符号、矩阵/cases/array、多行对齐；自动列宽对齐未支持）。
- WebView2 内嵌预览仍未接入；浏览器预览仍从项目详情打开。

## 6. 状态与反馈

每个页面必须覆盖：

```text
loading     首次加载/构建中
empty       没有项目/版本/任务/标注
error       可恢复错误 + 具体动作
disabled    无草稿/无版本/无 sidecar/无 PDF 引擎
stale       映射过期/草稿有未保存版本
busy        单任务构建中，其他操作可继续但需提示
```

工具提示策略：

- 不使用 hover tooltip 重复可见文字或图标标签。
- 需要解释的图标保留 `aria-label`/隐藏文本。
- 只有破坏性操作或不可见状态才加 tooltip。

## 7. 导航与状态

```text
AppState {
  store, projects, project_meta, selected_project, detail,
  screen flags, draft, diff, task_filter,
  sidecar, build_outcome, produce
}
```

- 当前用 `show_tasks` / `show_settings` / `project_open` / `show_new_project` 切换；后续收敛为显式 `Screen` 枚举，避免布尔互相覆盖。
- 返回栈只保留一层（Home/Task Center → 详情 → 编辑/预览）。
- 进入编辑器前保存草稿；离开时若有未保存修改先自动保存。
- 构建/任务中心与编辑器共享同一任务状态，避免两套轮询。

## 8. 验收标准

- [x] `main.rs` 只保留启动和窗口装配，页面在 `screens/`。
- [x] 所有页面颜色来自 `ui/theme.rs`，grep 不到散落 hex。
- [x] Home / New Project / Task Center 使用统一背景、页头与间距。
- [x] 每个页面有 empty/error/disabled 状态。
- [ ] 最小窗口 1100×720 下无横向溢出，标注/任务侧栏可用。
- [ ] 键盘 Tab 顺序、Enter/Esc、焦点可见。
- [ ] 任务中心可重试/暂停构建任务。
- [ ] WebView2 预览可打开/关闭，不影响编辑器状态。
- [ ] UIAutomation 冒烟覆盖：新建、编辑、标注、版本、构建、预览。
- [x] 组件展示页（开发用）可在 `EBOOKCRAFT_UI_GALLERY=1` 打开。

## 9. 实施顺序

1. 行为等价拆分 `main.rs` → `app.rs` + `screens/` + `ui/`。
2. 建 token、PageShell、AppHeader、Notice、EmptyState。
3. 迁移 Home、New Project；补状态和最小窗口验证。
4. 迁移 Editor、Diff；标注行/Diff 行组件化。
5. 新增 Task Center（已实现，继续补重试/暂停）。
6. 新增 Source（PDF 阶段接入）。
7. 新增 Preview（WebView2 阶段接入）。
8. UI gallery + 截图基线 + UIA 冒烟。

预计 **7–10 个工作日**，与任务中心/PDF 阶段可部分重叠。
