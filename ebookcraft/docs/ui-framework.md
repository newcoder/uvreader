# EbookCraft UI 框架规格（MVP）

> 状态：规划稿（2026-12-10）
> 范围：MVP 内完成，技术栈保持 GPUI + gpui-kit，不重写为 Web UI。
> 目标：把当前单文件、样式分散的壳，收口成可复用、可测试、可扩展的桌面 UI 框架。

## 1. 决策

- **技术栈不变**：GPUI + gpui-kit；WebView2 只用于成书预览，不承担主界面。
- **单窗口、浅色主题**：MVP 不做暗色/多窗口/主题市场，但 token 预留主题切换。
- **组件优先**：页面不直接写颜色和间距，统一走 token + 组件。
- **状态完整**：每个页面必须定义 loading / empty / error / disabled 状态。
- **阅读优先**：工具条和状态信息克制，正文/编辑区优先。
- **可访问性**：可见标签、键盘焦点顺序、错误可恢复；不必要的 hover tooltip 默认关闭。

## 2. 应用结构

当前 `crates/ebookcraft-app/src/main.rs` 已经包含 Home、新建项目、编辑器、差异、构建等逻辑，继续加页面会失控。MVP 内拆为：

```text
crates/ebookcraft-app/src/
  main.rs              # 仅启动、窗口、全局快捷键
  app.rs               # AppState：项目/任务/版本/选中项/动作
  sidecar.rs           # sidecar 进程 + HTTP 客户端
  ui/
    mod.rs
    theme.rs           # 唯一颜色/间距/字体 token
    components.rs      # PageShell / 空状态 / 统计卡 / 通知 / 表单
    util.rs            # 相对时间、短 ID、打开路径
  app/screens/
    mod.rs
    home.rs
    new_project.rs
    editor.rs
    diff.rs
    gallery.rs
    task_center.rs     # 待建
    source.rs          # 待建
    preview.rs         # 待建
```

规则：

- `main.rs` 不包含业务状态和页面布局。
- `ui/theme.rs` 是唯一允许出现十六进制颜色的文件；组件和页面只引用 token。
- `screens/*` 只负责布局和事件绑定，不直接读写文件；数据操作仍走 `Store` / `TaskRunner` / `SidecarClient`。
- `app.rs` 持有跨页面状态，页面不复制 `Store` 或项目列表。
- 先做行为等价重构，再新增 Task Center / Source / Preview 页面。

## 2.1 已落地（2026-12-10）

- `main.rs` 缩到 9 行，只负责模块声明和 `app::run()`。
- `app.rs` 保留状态、动作、构建/任务/版本逻辑；页面在 `app/screens/`。
- 已拆出 `home` / `new_project` / `editor` / `diff` / `gallery`。
- `ui/theme.rs` 收敛全部颜色；页面/组件中不再出现 `rgb(0x...)`。- `ui/components.rs` 提供 `PageShell`、空状态、统计卡、通知、表单字段。
- `ui/util.rs` 提供相对时间、短 ID、任务状态色、系统打开路径。
- `EBOOKCRAFT_UI_GALLERY=1` 打开组件展示页（截图见 `docs/assets/app-ui-gallery.png`）。

尚未完成：Task Center / Source / Preview 页面、最小窗口 1100×720 验收、完整状态矩阵、键盘焦点专项测试。

## 3. 设计 token

从当前 app 已使用的颜色收敛：

```text
背景
  app_bg        #f6f3ec
  panel_bg      #fbf9f4
  card_bg       #ffffff
文字
  ink           #2b2a26
  muted         #6d675b
  faint         #8a8578
边框
  line          #e3dccd
状态
  green         #2f6b4f
  green_soft    #eaf0e9
  amber         #a3641a
  red           #b0442f
  red_soft      #fbeeea
```

排版/尺寸：

```text
text_xs 12 / text_sm 14 / text_lg 18 / text_xl 22
spacing 4 / 8 / 12 / 16 / 20 / 24
radius 6 / 8 / 12 / full
window min 1100 × 720
editor side panel 360
task/source side panel 360–420
```

MVP 只交付浅色主题；`theme.rs` 用结构体而不是散落常量，后续可加 dark token。

## 4. 组件清单

| 组件 | 用途 | 当前来源 |
|---|---|---|
| `PageShell` | header + content + footer，统一背景/间距 | 新 |
| `AppHeader` | 品牌、工作区、主操作、返回 | 从 `header()` 提取 |
| `Sidebar` | 项目列表/版本/任务/标注侧栏容器 | 新 |
| `ProjectCard` | 项目名、来源、当前版本、更新时间 | 从 `project_card()` 提取 |
| `StatusBadge` | Markdown/PDF、任务状态、版本状态 | 新 |
| `Button` 包装 | primary/ghost/compact 统一尺寸 | gpui-kit Button 包装 |
| `FormField` | 标签 + Input + 错误 | 新建项目表单 |
| `Notice` | 成功/失败/提示条 | 当前 notice 内联 |
| `EmptyState` | 无项目/无版本/无任务/无标注 | 当前内联 |
| `TaskRow` | 任务状态、阶段、时间、预览/EPUB | 当前内联 |
| `AnnotationRow` | 编号、摘要、章节、选中态 | 当前内联 |
| `DiffRow` | 双行号、+/- 色块 | 当前内联 |
| `BuildBanner` | 构建中/构建成功/预览入口 | 当前内联 |
| `Toolbar` | 编辑器/标注操作组 | 当前内联 |

不重新实现 gpui-kit 已有的 Button/Input/Label/Scrollable；只做 token 化包装和组合组件。

## 5. 页面

### Home
- 项目列表 + 项目详情。
- 新建项目、刷新。
- 加载问题计数。
- 空状态：引导新建项目。

### New Project
- 项目名、Markdown 路径、选择文件。
- 错误/禁用状态。
- PDF 入口在 PDF 导入阶段接入。

### Task Center（MVP 新增）
- 跨项目任务列表。
- 状态筛选：全部/进行中/失败。
- 每行：项目、类型、阶段、进度、时间、取消/重试/打开结果。
- 顶部：当前活动任务 + sidecar 状态。
- 空/错误/离线状态。

### Editor
- 顶部：项目名、保存状态、保存草稿/版本、构建。
- 工具栏：插入/重排/删除/scope。
- 编辑器 + 标注侧栏。
- 错误提示（标题行插入、空行插入等）。
- 未保存离开保护。

### Diff
- 版本信息、+N/-M、恢复按钮。
- 旧/新行号、新增/删除色块。
- 大 diff 截断提示。

### Source
- 文本优先的源页分组、当前块高亮。
- 上一页/下一页/回到光标。
- 查看原页 + bbox。
- 映射过期提示 + 重新生成。

### Preview
- WebView2 内嵌预览。
- 章节导航、刷新、返回。
- WebView2 缺失时回退浏览器。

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
  store, projects, selected_project, detail,
  screen, draft, diff, task_center,
  sidecar, runner, build_outcome
}
```

- 导航用显式 `Screen` 枚举，不靠多个 `Option` 互相覆盖。
- 返回栈只保留一层（Home/Task Center → 详情 → 编辑/预览）。
- 进入编辑器前保存草稿；离开时若有未保存修改先自动保存。
- 构建/任务中心与编辑器共享同一任务状态，避免两套轮询。

## 8. 验收标准

- [ ] `main.rs` 只保留启动和窗口装配，页面在 `screens/`。
- [ ] 所有页面颜色/间距来自 `ui/theme.rs`，grep 不到散落 hex。
- [ ] Home / New Project / Task Center / Editor / Diff 使用统一 `PageShell`。
- [ ] 每个页面有 loading/empty/error/disabled 状态。
- [ ] 最小窗口 1100×720 下无横向溢出，标注/任务侧栏可用。
- [ ] 键盘 Tab 顺序、Enter/Esc、焦点可见。
- [ ] 任务中心可取消/重试构建任务。
- [ ] WebView2 预览可打开/关闭，不影响编辑器状态。
- [ ] UIAutomation 冒烟覆盖：新建、编辑、标注、版本、构建、预览。
- [ ] 组件展示页（开发用）可在 `EBOOKCRAFT_UI_GALLERY=1` 打开。

## 9. 实施顺序

1. 行为等价拆分 `main.rs` → `app.rs` + `screens/` + `ui/`。
2. 建 token、PageShell、AppHeader、Notice、EmptyState。
3. 迁移 Home、New Project；补状态和最小窗口验证。
4. 迁移 Editor、Diff；标注行/Diff 行组件化。
5. 新增 Task Center（先用现有任务数据）。
6. 新增 Source（PDF 阶段接入）。
7. 新增 Preview（WebView2 阶段接入）。
8. UI gallery + 截图基线 + UIA 冒烟。

预计 **7–10 个工作日**，与任务中心/PDF 阶段可部分重叠，但 UI 基础必须先于 Task Center/Source/Preview 的正式布局。
