# EbookCraft / 纽扣排版

Windows 优先的电子书生产工具。目标是把 PDF / EPUB / DOCX / Office / 图片 / Markdown / TXT 源稿变成可校对、可批注、可导出的
EPUB，并把“任务、原文、成书、版本”放在同一个工作区里。

**当前状态：Windows 可用 MVP。** 已有：

- `ebookcraft-core`：项目 / 任务 / 版本 / 源页映射 / 标注 / 出版检查规则 + 工作区存储 + 测试
- `ebookcraft-app`：GPUI 壳，按设计稿实现首页、任务中心、运行中/已完成任务工作区（原文/结构/问题 + 成书预览 + 页面胶片条）、三栏精修工作台（原文/标注/问题/结构/翻译/书籍 + Markdown 编辑器 + 纸面成书预览 + 修复标题层级 / 导入 Markdown / 另存 Markdown）、新建、导出、**书坊工具箱（「工具」页：OCR 文字层与可搜索 PDF、文档互转、独立内容提取、题库与答题页、图片打包与电子书互转、工具链检测与引擎维护，支持多文件批量）**与设置；支持 PDF / EPUB / DOCX / Office / 图片 / Markdown / TXT 来源，自动保存、版本差异与恢复、重新生成、封面/排版/目录设置、可选 AI 配置（LLM 优先出版检查）与 EPUB 导出
- `sidecar/build-server.mjs`：token 保护的本地书坊服务（PDF 提取 / EPUB、DOCX、图片离线提取 / Office/HTML/OFD 经 DocVortex 或引擎转换 / Markdown、TXT→EPUB / 浏览器预览 / LLM 优先出版检查与引用识别 / 书坊同源翻译与双语对照 / 简繁转换 / 封面与排版目录设置 / 通用 `kind:"tool"` 工具栏）；模板封面在纯 Node 下生成 SVG（无需 Electron），数字 PDF 默认走 `native-extract.mjs` 的内置文本层解析，不依赖 Python，扫描件/无文本层自动回退 MinerU 引擎（可选 `EBOOKCRAFT_MINERU_SOURCE=local|cloud`，默认由引擎先本地后云端；构建用本机引擎 Python 的 `latex2mathml` 渲染公式）
- `docs/`：架构、数据模型

已经跑通第一条正式闭环：

```text
新建电子书（PDF）
  → 可复制文字：native 文本层解析（pdfjs，无 Python）→ Markdown + source-map
     或扫描件：预处理（加密 / 旋转）→ MinerU 引擎 → Markdown + source-map
  → EPUB + preview
  → 版本目录 book.epub
  → 任务中心（状态 / 取消 / 打开工作区 / 预览 / EPUB / 导出）

新建项目（Markdown / TXT）
  → TXT 自动识别 UTF-8 / UTF-16 / GB18030 编码
  → 工作草稿 project/draft.md
  → 打开草稿编辑（1.8 秒自动保存）
  → 标注面板（扫描 / 点击定位 / 插入 / 重排 / 删除）
  → 保存版本 versions/<ver_id>/draft.md（manual-save）
  → 版本差异（+N / -M 行）
  → 恢复历史版本（追加新的 manual-save 快照）
  → 构建 EPUB
  → book.epub 写入版本目录 + 浏览器预览

新建项目（EPUB / DOCX / Office / 图片）
  → EPUB：按书脊顺序提取章节、正文、列表/表格与图片为可编辑 Markdown 草稿
  → DOCX：提取标题层级、段落、粗斜体、编号/项目列表、表格与图片
  → Office / HTML / OFD：经 UV Reader DocVortex（引擎优先，本机 CLI 回退）转换
  → 图片（PNG / JPG / GIF / WebP / SVG）：作为整页插图导入为图片书稿
  → 与 PDF 相同进入提取任务、版本目录、精修与 EPUB 构建流程

翻译与对照（新建表单或精修「翻译」页签，可选）
  → 仅译文 / 上下对照 / 左右对照 / 简繁转换（本机）
  → 文言文白话对照、术语表、逐行对齐（诗歌）
  → 复用 UV Reader 书坊翻译管线生成 EPUB + 浏览器预览
  → 译文/对照结果写入版本 book.epub；AI Key 仍只在内存

封面、排版与目录（新建表单或精修「书籍」页签，可选）
  → 封面：模板生成（暖纸 / 纸白 / 青瓷 / 夜墨）/ 不要封面 / 书内首图 / 指定图片
  → 模板封面在 sidecar 内生成 1600×2400 SVG；支持副标题与 contain / cover 适配
  → 正文排版：首行缩进 0–4em、段间距 0–2em、标题左对齐 / 居中
  → 目录：自定义目录标题、目录层级 1–3、是否去掉书首印刷目录
  → 可选 EPUB 书籍标识（ISBN / URN）；设置保存在项目中，重新生成后生效

书坊工具箱（顶栏「工具」，多文件批量串行执行，可取消并打开结果）
  → 文字层：为扫描 PDF 生成 OCR 文字层缓存，或导出插入真文字层的 <源名>.uvtext.pdf
  → 格式转换：通用文档互转（DocVortex / 引擎）、PDF 文本型快速转换、
    PDF 公式优先（MinerU → DOCX/HTML/PDF）、扫描版式重建 PDF
  → 内容提取：PDF / EPUB / DOCX / Office / OFD / HTML / 图片 / Markdown / TXT →
    <源名>.md / .html / .json / .audit.json + .assets/（数字源离线可用）
  → 题库与答题页：LLM 优先题库提取（JSON/Markdown/审计，规则回退）；
    AI 答题页 / 普通答题页（单文件 HTML，AI 排版，需配置 AI）
  → 图片打包：CBZ / EPUB / PDF；电子书互转：EPUB/MOBI/AZW3/KFX → AZW3 / MOBI / KFX；
    EPUB 体检（复用 check-epub，检查章节/图片/公式/目录/脚注链接并写 <源名>.check.json）
  → 工具链：Calibre / DocVortex / Python / OCR 路径保存与检测，引擎健康检查、
    安装/更新书坊引擎、安装/移除引擎 DocVortex 组件
```

界面按 `D:\projects\ebookcraft-mvp\design\mockup.html` 实现：首页 hero + 拖放区 + 最近项目卡 + 进行中任务条，任务中心带筛选标签与按状态变化的行操作（取消 / 重试 / 继续精修 / 导出 / 打开 / 查看原因），运行中与已完成任务共用同一工作区（可拖动双栏：原文页或 Markdown 原文 / 结构 / 问题，纸面成书预览与生成中 shimmer，底部页面胶片条），新建表单按来源显示文件信息与解析说明（PDF 还显示页数、制作范围 / 制作质量 / 密码），支持 EPUB / DOCX / Office / 图片并提示各自提取方式，导出对话框选择文件名与保存目录、格式（EPUB 3 / PDF / DOCX）并展示出版检查：EPUB 直接复制版本 `book.epub`；PDF / DOCX 由 sidecar 的 `export-document` 把当前版本 Markdown 与相对图片资源暂存到工具缓存后经 DocVortex 或书坊引擎转换，完成后清理暂存并打开目标文件夹。设置页显示工作区、默认输出目录、真实 sidecar 状态与维护信息。PDF 文件名带空格时会先复制到任务缓存的安全路径，避免 MinerU 的本地 CLI 解析失败；任务开始前可选择 OCR 档位：极速（flash）、快速（basic，默认）、标准（standard）和高精度（advanced）。点击「开始制作」后会直接进入实时预览页面；任务完成后，任务工作区和精修页标题栏的「精修」都是模式开关（进入/退出精修，退出前自动保存并回到原任务预览）。

返回项目后会用草稿指纹和当前版本对比，显示「草稿有未保存版本」或「已同步当前版本」。

PDF 项目打开草稿后进入精修工作台：三栏宽度可以用分隔条拖动；左侧「原文 / 标注 / 问题 / 结构 / 翻译 / 书籍」页签，原文按页显示 source-map 文本块并可打开原页（hayro 后台渲染 + 当前页全部识别块 bbox；红框为光标所在块、蓝框为其它块，点击任意框跳到对应草稿位置；结构页签提供「重算原页映射」按行差异对齐已改动草稿并在需要时自动保存版本），问题页签同时给出精修建议（配置 AI 时优先由模型做出版检查，规则只补充未覆盖的同线问题；未配置或失败时回退规则：标题残留 Markdown 转义、未连接的 Markdown 脚注、标注校验）；中间是 Markdown 编辑器（格式 / 链接 / 图片 / 脚注工具、查找、撤销/重做、行号与状态栏）；右侧是纸面成书预览，支持对照高亮、缩放、脚注与本地图片；已完成翻译/简繁转换的版本会直接读取构建产物 `preview/` 的 `qbr-pair` / `qbr-book-side` 结构，按与 EPUB 一致的方式显示左右/上下对照或仅译文（草稿改动后显示「译文待更新」并回退到实时原文预览，重新生成后自动刷新）；生成过程中也会读取 `live-preview/<任务ID>/`：翻译按分块刷新开头章节（显示「双语对照 · 实时」），普通重新生成/提取构建阶段立即写入源文预览，原生 PDF 提取每 15 页、MinerU 每完成一个分块都会刷新预览（显示「实时预览」），并同步更新左侧原文页和底部页面导航条的当前页位置；成书预览的续页不再重复显示书名页眉，不用等全书构建完成。预览会识别 `$...$`、`$$...$$` 与常见 LaTeX 公式：行内公式转为可读文本，独立成行公式按分数、根号、上下标、重音、符号、矩阵/cases/array（`matrix`/`pmatrix`/`bmatrix`/`vmatrix`/`cases`/`array`）和多行对齐进行 GPUI 轻量排版，构建预览里的 MathML 表格也会解析成同一结构。点击原文段落或原页识别块跳到草稿对应位置，映射来自历史版本或草稿已改动时会显示偏移警告；「重算原页映射」会按行差异更新 bbox 对应的 Markdown 偏移。任务工作区的「精修」是模式 toggle：点击进入精修工作台，再点一次同一开关会保存并回到原来的任务预览（从项目页进入精修时则回到项目页）。

AI 功能是可选的，默认不启用；未配置或请求失败时自动回退规则：

- **LLM 优先出版检查**：在「设置 → AI 出版检查」填写服务 ID（默认 `custom`；OpenCode Go 填 `opencode-go`）、API 地址、模型和 API Key（也可用 `EBOOKCRAFT_AI_ID`、`EBOOKCRAFT_AI_BASE`、`EBOOKCRAFT_AI_MODEL`、`EBOOKCRAFT_AI_KEY` 预填）。精修「问题」页签把书稿按文本块编号交给模型，模型返回的问题必须绑定有效块 ID 与原文精确引用，sidecar 校验并重算字节偏移/行号后才展示，无法核验的条目会被丢弃；AI 建议优先，规则只补充 AI 未覆盖的同线问题。页签顶部显示 AI 运行中 / 已完成 / 已过期 / 失败状态与「重新检查」。导出对话框在当前书稿有最新 AI 结果时同样显示 AI + 规则检查，否则回退规则检查。任务工作区和任务中心的「需要检查」计数仍使用 `core::checks` 规则结果（AI 结果不持久化）。
- **LLM 优先引用识别**：EPUB 构建（以及 PDF 提取后的构建）在配置 AI 时先调用 UV Reader 的 `citation-ai.js` 识别参考文献条目与正文引用标记（范围、多目标、OCR 损坏标记），逐条校验块 ID、标记原文、目标和锚点后才写入 HTML；未配置或失败时回退 UV Reader 的确定性 `reference-links.js`。
- **LLM 优先提取修复与目录修复**：配置 AI 时，提取/构建先由 `sidecar/extraction-repair.mjs` 按文本块发送 prompt（OCR 错字、注码、标题、列表、表格、公式），模型只能返回绑定精确块 ID 与原文 quote 的修复操作，sidecar 校验后应用；构建时 `sidecar/navigation-repair.mjs` 校对目录条目与正文章节，校验章节存在、顺序单调、不编造标题后替换导航；任何失败或无效操作都保留原始提取/规则结果。Prompt 统一在仓库根目录 `prompts/` 中维护，与 UV Reader 共用同一份（提取修复 prompt 同时供 UV Reader 的 `ai-clean` 使用）。
- **LLM 优先注释注码修复**：上标注码常因 OCR 丢失、变成普通数字/带圈数字（如 ㉓）或吞进公式上标；`sidecar/note-marker-repair.mjs` 把仍缺正文注码的注释和附近正文块交给模型，只接受绑定注释/文本块、原文唯一精确 quote 的插入或“仅移动/还原注码”的替换，校验失败或模型失败保留原文。构建管线 `polish-markdown.js` 同时解析 Markdown 引用块脚注（含 `（第 N 页）` 与紧贴文字的编号）、连续编号缺号、带圈/全角/Unicode 上标数字，并在无 AI 或模型未修复时自动恢复 OCR 压平的正文注码，剩余歧义留在精修报告里；书内与 EPUB 中均生成双向 `qbr-noteref` / `qbr-backlink` 跳转。
- **翻译与双语对照（复用书坊）**：新建电子书表单和精修左栏「翻译」页签可设置处理方式——仅译文、上下对照、左右对照、简繁转换（本机），并支持自动/指定目标语言、文言文白话对照、术语表、逐行对齐（诗歌）。项目只持久化安全的翻译设置；翻译/对照需要先在「设置 → AI 出版检查与翻译」配置 AI，sidecar 复用 UV Reader 书坊的翻译管线生成 EPUB 和浏览器预览（上下/左右对照），构建结果会返回翻译方向与段数；任务工作区与精修「成书预览」也会解析构建预览 HTML，显示同样的中英左右/上下对照（若生成的是仅译文则显示译文）；翻译进行中会边完成分块边写入成品前若干章到 `live-preview/<任务ID>/` 并自动刷新两处预览，全书完成后切换为最终 EPUB 预览。简繁转换不需要 AI，转换完成写 EPUB 前也会先刷新预览。书坊交互默认单次 120 万字上限；EbookCraft 对长篇书稿放宽到 5000 万字，沿用书坊的分块调用与逐块缓存（每块最多 40 段 / 16000 字，缓存保存在版本构建目录的 `cache/` 下，失败重试可续译），AI 翻译任务最长等待 24 小时并显示「翻译 i/N 块」进度，可随时取消。
- **AI 配置按 UV Reader 服务预设**：设置页提供与 UV Reader 相同的服务分类、模型列表、接口地址、API Key 与思考模式（OpenCode Go、DeepSeek、Kimi、通义千问、OpenRouter、OpenAI、Gemini、Ollama、LM Studio、自定义兼容接口）。首次启动会自动读取本机 UV Reader 的 `%APPDATA%\uvreader-desktop\data\data.json`、`secrets.json`（Windows DPAPI + OSCrypt 只读解密到内存）和当前服务/模型/接口/Key/思考开关作为初始参数；可点「从 UV Reader 读取」重新载入，也可用 `EBOOKCRAFT_AI_ID / BASE / MODEL / KEY` 覆盖。EbookCraft 目前只在本次运行内存保存这些参数，不写回 UV Reader。
- **密钥不落盘**：API Key 只保存在本次运行内存，不写入项目/任务 JSON 或日志；sidecar 在请求结束、错误和结果中擦除密钥。

项目详情提供两步确认的「移到回收站」，会把项目目录移到工作区 `.trash/`（不会直接删除，运行中的制作/构建任务会阻止移动），可在「设置 → 维护」打开回收站手动找回。还不能做 WebView2 内嵌预览、自动列宽对齐等高级数学排版、任务暂停；原页已支持后台渲染、同页多块 bbox 叠加与点击跳转，并可按行差异重算映射。原生 PDF 文本层提取支持文字/标题段落、内嵌图片导出和基础双栏阅读顺序；文字稀疏的整页插图/扉页（如 OCR 层只有页眉页码）会保留整页图片，密集文字页的整页背景会按亮度/饱和度与连通区域自动裁出插画并排在正文后，大图优先用 JPEG 控制体积；但复杂版面/表格/公式/扫描 OCR 仍需 MinerU（默认会回退；本地 MinerU 默认按页分块，每识别完一页就把成书预览刷新为该页内容，顶部进度条显示百分比和已用时间；任务开始前可在新建项目和失败任务重试处选择 OCR 档位：自动（auto，默认）/ 极速（flash）/ 快速（basic）/ 标准（standard）/ 高精度（advanced）；自动档先采样前几页（默认 3 页，`EBOOKCRAFT_OCR_AUTO_SAMPLE_PAGES` 可调）评估正文有效率/乱码、公式 LaTeX 完整性、表格结构、文本块碎片化和文字覆盖量，再按 flash → basic → standard → advanced 选择达到质量阈值的最低成本档位，采样块在按页分块时直接复用于后续整本识别，任务结果中的 `autoOcr` 记录采样页、各档质量分与最终选择；快速档走 OCR/版面混合模型，比标准 VLM 快约 3–4 倍；`EBOOKCRAFT_MINERU_PAGE_BATCH` 可调每块页数，`EBOOKCRAFT_MINERU_TIER` 可强制 auto/flash/basic/standard/advanced（显式档位优先）；同一处也可选择是否「使用 OCR 缓存」（默认启用，失败任务的「重试任务」处也可切换），关闭后本次忽略已有缓存重新识别；MinerU OCR 结果按源文件 + OCR 档位缓存在项目 `cache/ocr/` 下（不同档位互不共用缓存），任务中断或取消后重试会跳过已完成的分页分块继续识别，设置 `EBOOKCRAFT_REFRESH_OCR=1` 可强制重新识别；最长等待 4 小时，与 UV Reader 一致）；`EBOOKCRAFT_EXTRACT_MODE=auto|native|mineru` 可切换模式。EPUB / DOCX 为纯 Node 离线提取；其他 Office/HTML/OFD 格式需要本机 DocVortex 或已配置的书坊引擎；图片目前作为整页插图导入，文字 OCR 提取在后续批次。可运行的原型在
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
crates/ebookcraft-app/    GPUI 桌面壳（Markdown/TXT 导入 + 编辑/标注/版本 + EPUB 构建）
sidecar/                  Node 书坊构建服务（token 保护，复用 UV Reader workshop）
docs/                     架构、数据模型
```

后续会加入：

```text
crates/ebookcraft-app/    WebView2 内嵌预览
scripts/                  Windows 自包含安装包（Node + sidecar + UV Reader 运行时）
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

生成 Windows 自包含安装包（内置 Node、sidecar、UV Reader 运行时；无需用户预装 Node）：

```powershell
node scripts/package-windows.mjs
```

输出 `dist/EbookCraft-<版本>-win64-setup.exe` 与 `.sha256`；已构建过 release 二进制时可加 `--skip-build`。
安装到当前用户的 `%LOCALAPPDATA%\Programs\EbookCraft`，开始菜单和桌面创建快捷方式。
扫描 PDF / MinerU 所需的书坊引擎仍可在应用「工具」页按需安装，不随安装包分发。

默认工作区是 `%LOCALAPPDATA%\EbookCraft\workspace`。启动后在首页点击「+ 新建电子书」，
选择 `.md`、`.txt` 或 `.pdf`。Markdown / TXT 直接生成可编辑草稿（TXT 自动按章节行分章成书，
支持 UTF-8 / UTF-16 / GB18030）；PDF 会创建制作任务并自动识别、成书。新建表单里可直接选择
是否翻译/对照（仅译文、上下/左右对照、简繁转换）；之后也可在精修左栏「翻译」页签修改并点
「保存翻译设置」，再点「重新生成」生效。

EPUB/PDF 需要 Node 22+ 和旁边的 UV Reader 仓库（默认 `D:\projects\uvreader`，含 `jszip` 与 `pdfjs-dist`）。
数字 PDF 的文字层解析和 Markdown/TXT→EPUB 不依赖 Python；扫描 PDF 或回退 MinerU 时还需要运行中的 UV Reader 引擎（PyMuPDF / MinerU；`EBOOKCRAFT_MINERU_SOURCE=cloud` 可指定引擎云端 MinerU）。
真实 PDF 全链路回归可用 `node scripts/regression-real-pdfs.mjs D:\rayni\Downloads --out .tmp\pdf-regression`，详见 `sidecar/README.md`。应用会自动启动 `sidecar/build-server.mjs`，
生成随机 token，并把 `QBR_ENGINE_*` 环境传给 sidecar。默认端口被占用时会自动选择空闲端口，
不会复用其他实例的 sidecar。

```powershell
$env:QBR_UVREADER_ROOT = "D:\projects\uvreader"
$env:QBR_ENGINE_URL = "http://127.0.0.1:8760"
$env:QBR_ENGINE_TOKEN = "<engine token>"
$env:EBOOKCRAFT_NODE = "C:\Program Files\nodejs\node.exe"
# 可选：预填 AI 出版检查/引用识别（也可在应用设置页填写，仅保存在内存）
$env:EBOOKCRAFT_AI_ID = "opencode-go"
$env:EBOOKCRAFT_AI_BASE = "https://api.example.com/v1"
$env:EBOOKCRAFT_AI_MODEL = "your-model"
$env:EBOOKCRAFT_AI_KEY = "<api key>"
cargo run --release -p ebookcraft-app
```

制作完成后，`book.epub` 写入版本目录，`preview/index.html` 可在浏览器打开。
导出对话框会把所选版本的 `book.epub` 复制到指定目录并打开该文件夹；选择 PDF / DOCX 时经 DocVortex 或已配置的书坊引擎从版本 Markdown 转换（需要本机 `docvortex` 或引擎的 DocVortex 组件）。
内嵌 WebView2 预览、任务暂停尚未实现；数学公式已支持常用结构与矩阵/cases/array 的轻量排版（复杂列宽自动对齐未实现）。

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
- 密码和 AI API Key 等秘密不进入项目/任务 JSON，也不写入日志；只在本次运行内存中按请求传给本机 sidecar。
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
