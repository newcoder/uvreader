"""引擎的作业类型与同步接口实现。

E1 先搬两样(证明契约能跑通):
- `/v1/math`(同步):LaTeX → MathML,从应用的 math-render.py helper 原样搬过来;
- `/v1/jobs kind=text-layer`:PDF → 每页纯文本(PyMuPDF),给「文字层 / 可搜索 PDF」用。
E2 再把 extract / convert / pdf-text / outline / redact / images-to-pdf / ebook-convert 搬进来。
"""
from __future__ import annotations

import json
import logging
import os
import re
import sys
import time
from pathlib import Path

from .jobs import Job, report_progress
from .layout_pdf import run_layout_pdf
from .mineru import local_kit_problem, local_service_healthy

# ── LaTeX → MathML(同步接口)──────────────────────────────────────────

_TAG_RE = re.compile(r"\\tag\{[^}]*\}")
_ENV_RE = re.compile(r"\\(begin|end)\{(aligned|align|array|matrix|pmatrix|bmatrix|cases)\}")
_EMPTY_FONT_RE = re.compile(r"\\(mathbb|mathcal|mathfrak|mathbf|mathsf|mathtt|mathit|mathrm)\s*\{\s*\}")
_DANGLING_AFTER_GROUP_RE = re.compile(r"}\s*(?=[_^]\s*\{)")
_DANGLING_SCRIPT_RE = re.compile(r"(?<![\\\w}\]])[_^]\s*\{([^{}]*)\}")
_LEADING_SCRIPT_RE = re.compile(r"^\s*[_^]\s*\{([^{}]*)\}\s*")


def clean_latex(latex: str) -> str:
    """与应用的 Python helper 一致:去掉 \\tag 与环境外壳、清掉 &。"""
    text = _TAG_RE.sub("", str(latex or ""))
    text = _ENV_RE.sub("", text)
    return text.replace("&", "").strip()


def repair_latex(cleaned: str) -> str:
    """上游把字体命令的字母丢成空壳(\\mathbb { })时,补方块并清悬空上下标(重试路径)。"""
    text = _EMPTY_FONT_RE.sub(r"\\square", cleaned)
    text = _DANGLING_AFTER_GROUP_RE.sub("", text)
    text = _DANGLING_SCRIPT_RE.sub("", text)
    return _LEADING_SCRIPT_RE.sub("", text).strip()


def render_math(items: list[str]) -> dict[str, str]:
    """逐条转 MathML;失败时重试一次(修复),再失败给空串(应用侧回退原文)。"""
    from latex2mathml.converter import convert

    out: dict[str, str] = {}
    for latex in items or []:
        cleaned = clean_latex(latex)
        try:
            out[latex] = convert(cleaned)
            continue
        except Exception:  # noqa: BLE001 —— 换修复后的写法再试一次
            pass
        try:
            out[latex] = convert(repair_latex(cleaned))
        except Exception:  # noqa: BLE001 —— 两条都失败:交给应用回退
            out[latex] = ""
    return out


# ── 文字层(PDF → 每页纯文本)──────────────────────────────────────────

def run_text_layer(job: Job) -> dict:
    """与应用的 text-layer 脚本一致:PyMuPDF 逐页取文本,写成 JSON 文件。"""
    import fitz

    source = str(job.args.get("source") or "")
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到 PDF:{source}")
    out_path = str(job.args.get("out") or "").strip() or str(Path(source).with_suffix(".text-layer.json"))
    report_progress(job, label="读取文字层…")
    doc = fitz.open(source)
    try:
        total = doc.page_count
        pages: list[str] = []
        for index, page in enumerate(doc, start=1):
            if job.cancelled():
                raise RuntimeError("已取消")
            pages.append(page.get_text())
            report_progress(job, done=index, total=total)
    finally:
        doc.close()
    target = Path(out_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(pages, ensure_ascii=False), encoding="utf-8")
    return {"pages": len(pages), "path": str(target), "chars": sum(len(page) for page in pages)}


# ── PDF 自带大纲(/v1/jobs kind=outline)────────────────────────────────

def run_outline(job: Job) -> dict:
    """PDF 书签:[{level, title, page}];扫描件也常带(与有没有文字层无关)。"""
    import fitz

    source = str(job.args.get("source") or "")
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到 PDF:{source}")
    report_progress(job, label="读取大纲…")
    doc = fitz.open(source)
    try:
        entries: list[dict] = []
        for item in doc.get_toc(simple=True):
            try:
                level, title, page = int(item[0]), str(item[1]).strip(), int(item[2])
            except Exception:  # noqa: BLE001 —— 单条坏了跳过,别丢整份大纲
                continue
            if title:
                entries.append({"level": level, "title": title, "page": page})
    finally:
        doc.close()
    return {"count": len(entries), "entries": entries}


# ── 图片 → PDF(/v1/jobs kind=images-to-pdf)────────────────────────────

def run_images_to_pdf(job: Job) -> dict:
    """每张图一页,尺寸按 150dpi 换算(不重采样;与应用里的脚本一致)。"""
    from PIL import Image

    images = [str(item) for item in (job.args.get("images") or []) if str(item).strip()]
    out_path = str(job.args.get("out") or "").strip()
    if not images:
        raise ValueError("没有图片")
    if not out_path:
        raise ValueError("没有输出路径")
    pages = []
    total = len(images)
    for index, path in enumerate(images, start=1):
        if job.cancelled():
            raise RuntimeError("已取消")
        report_progress(job, done=index - 1, total=total, label=f"读图 {index}/{total}")
        image = Image.open(path)
        if image.mode != "RGB":
            image = image.convert("RGB")
        image.info["dpi"] = (150, 150)
        pages.append(image)
    target = Path(out_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    pages[0].save(str(target), "PDF", save_all=True, append_images=pages[1:], dpi=(150, 150), resolution=150.0)
    report_progress(job, done=total, total=total)
    return {"path": str(target), "pages": len(pages)}


# ── 通用:跑外部命令(进度心跳 / 取消 / 超时)──────────────────────────

def run_process(job: Job, command: str, args: list[str], *, cwd: str | None = None,
                env: dict | None = None, timeout: float = 1800.0, label: str = "") -> tuple[int, str]:
    """跑一个外部命令:每隔一会儿检查取消并报进度,取消/超时都 kill。返回 (退出码, 输出尾部)。"""
    import subprocess

    report_progress(job, label=label or "运行中…")
    try:
        child = subprocess.Popen(  # noqa: S603 —— 命令与参数都由引擎自己构造
            [command, *args], cwd=cwd or None, env=env or None,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
        )
    except FileNotFoundError as exc:
        raise RuntimeError(f"找不到命令:{command}({exc})") from exc
    deadline = time.time() + max(5.0, float(timeout))
    output = ""
    try:
        while True:
            if job.cancelled():
                child.kill()
                raise RuntimeError("已取消")
            if time.time() > deadline:
                child.kill()
                raise RuntimeError(f"命令超时:{command}")
            try:
                chunk, _ = child.communicate(timeout=1.0)
                output += chunk or ""
                break
            except subprocess.TimeoutExpired:
                continue
        return child.returncode or 0, output
    finally:
        if child.poll() is None:
            try:
                child.kill()
            except Exception:  # noqa: BLE001
                pass


# ── PDF 红标清理(/v1/jobs kind=redact)──────────────────────────────────

def run_redact(job: Job) -> dict:
    """按页面矩形擦除(文字 / 图片 / 矢量一起),产出干净副本;与应用里的脚本一致。"""
    import fitz

    source = str(job.args.get("source") or "")
    out_path = str(job.args.get("out") or "").strip()
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到 PDF:{source}")
    if not out_path:
        raise ValueError("没有输出路径")
    grouped: dict[int, list] = {}
    for item in job.args.get("rects") or []:
        try:
            page_number = int(item.get("page") or 0)
            box = [float(value) for value in (item.get("rect") or [])]
        except Exception:  # noqa: BLE001 —— 单条坏了跳过
            continue
        if page_number > 0 and len(box) == 4:
            grouped.setdefault(page_number, []).append(box)
    report_progress(job, label="擦除页眉页脚 / 水印…")
    doc = fitz.open(source)
    try:
        total = len(grouped)
        for index, (page_number, boxes) in enumerate(grouped.items(), start=1):
            if job.cancelled():
                raise RuntimeError("已取消")
            report_progress(job, done=index - 1, total=total)
            if not 1 <= page_number <= doc.page_count:
                continue
            page = doc[page_number - 1]
            for box in boxes:
                page.add_redact_annot(fitz.Rect(box))
            page.apply_redactions(
                images=fitz.PDF_REDACT_IMAGE_PIXELS,
                graphics=fitz.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
                text=fitz.PDF_REDACT_TEXT_REMOVE,
            )
        target = Path(out_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        doc.save(str(target), garbage=3, deflate=True)
    finally:
        doc.close()
    removed = sum(len(boxes) for boxes in grouped.values())
    report_progress(job, done=len(grouped), total=len(grouped))
    return {"path": str(target), "removed": removed}


# ── PDF → Doc JSON(pdf_tool;kind=extract)──────────────────────────────

def _pdf_tool_script(config: dict) -> Path:
    """pdf_tool 的位置:配置优先,没配就用引擎自带的(打包时放进 <engine_root>/pdf_tool)。"""
    directory = str(config.get("pdfToolDir") or "").strip()
    candidates = []
    if directory:
        candidates.append(Path(directory))
    bundled = Path(__file__).resolve().parents[1] / "pdf-tool"
    if bundled.exists():
        candidates.append(bundled)
    if not candidates:
        raise RuntimeError("没有 pdf_tool:引擎包里没带,配置里也没填 pdfToolDir")
    for candidate in candidates:
        script = candidate / "pdf_tool" / "pdf_to_doc.py"
        if script.exists():
            return script
        # 自带的可能是仓库根(pdf_tool/pdf_to_doc.py 的上一层就是根)
        script = candidate / "pdf_to_doc.py"
        if script.exists():
            return script
    raise RuntimeError(f"目录里没有 pdf_tool/pdf_to_doc.py:{candidates[0]}")


def run_extract(job: Job) -> dict:
    """跑 pdf_tool 的 `pdf_to_doc.py --mode mineru --formats json`(与应用同一套参数与环境)。"""
    from .config import load_config

    config = load_config()
    script = _pdf_tool_script(config)
    source = str(job.args.get("source") or "")
    out_dir = str(job.args.get("outDir") or "").strip()
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到 PDF:{source}")
    if not out_dir:
        raise ValueError("没有输出目录")
    # 产物目录先建出来(真 pdf_tool 会自建;这样 stub / 只读场景也稳)
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    python = str(job.args.get("python") or config.get("python") or "").strip() or sys.executable
    mode = str(job.args.get("mode") or "mineru").strip() or "mineru"
    formats = str(job.args.get("formats") or "json").strip() or "json"
    model = str(job.args.get("model") or config.get("mineruModel") or "").strip()
    pages = str(job.args.get("pages") or "").strip()
    requested_source = str(job.args.get("mineruSource") or "").strip().lower()
    token = str(config.get("mineruToken") or "").strip()
    configured_url = str(config.get("mineruLocalUrl") or "").strip()
    local_exe = str(config.get("mineruLocalExe") or "").strip()

    # Local-first: a working local service/CLI must win over a cloud token in
    # auto mode. Cloud is used only when it was requested explicitly or when no
    # local MinerU is available. A dead local service is not handed to
    # pdf_tool; the verified CLI remains usable instead.
    local_url_ok = bool(configured_url) and local_service_healthy(configured_url)
    local_exe_ok = False
    if local_exe:
        problem = local_kit_problem(local_exe)
        if problem:
            # A copied venv can still exist while its base Python is gone.
            # Passing it to pdf_tool would fail every extraction with exit 103.
            logging.getLogger(__name__).warning(
                "ignoring unusable mineruLocalExe %s: %s", local_exe, problem
            )
        else:
            local_exe_ok = True

    if requested_source in ("local", "cloud"):
        effective_source = requested_source
    elif local_url_ok or local_exe_ok:
        effective_source = "local"
    elif token:
        effective_source = "cloud"
    else:
        effective_source = ""

    env = dict(os.environ)
    # 与应用的约定一致:地址 / 令牌 / 本地程序走环境;中文报错按 UTF-8 出来。
    env["MINERU_LOCAL_URL"] = configured_url if local_url_ok else ""
    if token:
        env["MINERU_TOKEN"] = token
    if local_exe_ok:
        env["MINERU_LOCAL_CMD"] = local_exe
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    args = [str(script), "--pdf", source, "--mode", mode, "--formats", formats, "--out-dir", out_dir]
    if model:
        args.extend(["--mineru-model", model])
    if effective_source:
        args.extend(["--mineru-source", effective_source])
    if pages:
        args.extend(["--pages", pages])
    mineru_tier = str(job.args.get("mineruTier") or "").strip().lower()
    if mineru_tier in ("basic", "standard", "advanced", "flash"):
        args.extend(["--mineru-tier", mineru_tier])
    mineru_max_pages = job.args.get("mineruMaxPages")
    if mineru_max_pages not in (None, ""):
        try:
            max_pages = int(mineru_max_pages)
        except (TypeError, ValueError):
            max_pages = 0
        if max_pages > 0:
            # Cloud MinerU uploads one file per chunk, so avoid hundreds of
            # tiny uploads there; local MinerU streams each finished chunk from
            # one long-lived CLI process and can safely use page-sized chunks.
            if effective_source == "cloud":
                max_pages = max(max_pages, 10)
            args.extend(["--mineru-max-pages", str(max_pages)])
    # 应用里勾“忽略缓存重新提取”时，必须把 --force 传下去；pdf_tool 的
    # convert CLI 用 --force 重跑 MinerU 分卷（它没有 --split-force）。
    refresh = job.args.get("refresh", job.args.get("force"))
    if refresh is True or refresh == 1 or str(refresh).lower() in ("1", "true"):
        args.append("--force")
    code, output = run_process(job, python, args, cwd=str(config.get("pdfToolDir") or "").strip() or None,
                               env=env, timeout=float(job.args.get("timeoutMs") or 1800_000) / 1000.0,
                               label="pdf_tool 提取中…")
    if code != 0:
        raise RuntimeError(f"pdf_tool 退出码 {code}:{output.strip()[-300:]}")
    produced = sorted(str(path.name) for path in Path(out_dir).glob("*_doc.json"))
    return {"outDir": out_dir, "produced": produced, "log": output.strip()[-400:]}


# ── 文档互转(DocVortex;kind=convert)──────────────────────────────────

def _docvortex_commands(config: dict) -> list[list[str]]:
    """DocVortex 的调用方式(按可用性排序):配置路径 → PATH 上的 CLI → `python -c` 调入口 → runpy 版。

    实测真装的 DocVortex(包)用 `python -m docvortex` 会报 `No module named docvortex.__main__`
    (它没有 __main__),console_scripts 入口是 `docvortex.cli:main`,所以 `-c` 那条是真装时唯一
    可靠的;最后一条用 runpy 等价于 `-m`,给「模块形态」的旧装法兜底。两条都先把**组件目录**
    塞进子进程的 sys.path —— 可选组件装在 <bundle>/components,而 embeddable 的 ._pth 会忽略
    PYTHONPATH,只能这样传。
    """
    import shutil

    components = str(Path(__file__).resolve().parents[1] / "components")
    custom = str(config.get("docvortexPath") or "").strip()
    python = str(config.get("python") or "").strip() or sys.executable
    commands: list[list[str]] = []
    if custom:
        commands.append([custom])
    found = shutil.which("docvortex") or shutil.which("docvortex.exe")
    if found:
        commands.append([found])
    commands.append([python, "-c", f"import sys; sys.path.insert(0, {components!r}); from docvortex.cli import main; sys.exit(main())"])
    return commands


def run_convert(job: Job) -> dict:
    """跑 DocVortex 的 `convert <源> --format <目标> --output <产物> --overwrite`。"""
    from .config import load_config

    config = load_config()
    source = str(job.args.get("source") or "")
    out_path = str(job.args.get("out") or "").strip()
    target_format = str(job.args.get("format") or "markdown").strip()
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到源文件:{source}")
    if not out_path:
        raise ValueError("没有输出路径")
    parse_mode = str(job.args.get("parseMode") or "").strip()
    base = ["convert", source, "--format", target_format, "--output", out_path, "--overwrite"]
    if parse_mode:
        base.extend(["--parse-mode", parse_mode])
    last_error = ""
    for command in _docvortex_commands(config):
        code, output = run_process(job, command[0], [*command[1:], *base], timeout=1800.0, label="DocVortex 转换中…")
        if code == 0 and Path(out_path).exists():
            return {"out": out_path, "log": output.strip()[-400:]}
        # Keep the actual error from the CLI. The old runpy fallback reported
        # "No module named docvortex.__main__" and hid why the conversion
        # really failed (for a PDF: no readable text / unsupported input).
        last_error = f"退出码 {code}:{output.strip()[-500:]}"
    raise RuntimeError(f"DocVortex 转换失败:{last_error}")


# ── 文本型提取(kind=pdf-text)──────────────────────────────────────────

def run_pdf_text(job: Job) -> dict:
    """跑引擎自带的 pdf_text.py(与应用同一份脚本):结构化行 / 图区 / 家具判定都在里面。"""
    source = str(job.args.get("source") or "")
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到 PDF:{source}")
    base = Path(str(job.args.get("workDir") or Path(source).parent))
    base.mkdir(parents=True, exist_ok=True)
    out_file = base / "pdf-text.json"
    assets_dir = base / "assets"
    script = Path(__file__).with_name("scripts") / "pdf_text.py"
    code, output = run_process(
        job, sys.executable, [str(script), source, str(out_file), str(assets_dir)],
        timeout=float(job.args.get("timeoutMs") or 300_000) / 1000.0,
        label="读取文本结构…",
    )
    if code != 0:
        raise RuntimeError(f"文本型提取失败(退出码 {code}):{output.strip()[-300:]}")
    if not out_file.exists():
        raise RuntimeError("没有生成文本结构文件")
    pages = json.loads(out_file.read_text(encoding="utf-8"))
    if not isinstance(pages, list) or not pages:
        raise RuntimeError("PDF 没有文本页")
    return {"path": str(out_file), "pages": len(pages)}


def run_install_component(job: Job) -> dict:
    """装 / 卸白名单里的可选组件(见 components.py;白名单写死在引擎里)。

    `action`: `install`(默认)或 `remove`。装完 / 卸完都清能力缓存,下一次 `/v1/health` 立刻反映。
    """
    from . import components
    from .capabilities import reset_cache
    from .config import load_config

    name = str(job.args.get("name") or "")
    action = str(job.args.get("action") or "install").strip().lower()
    if action == "remove":
        result = components.uninstall_component(load_config(), name)
        reset_cache()
        if result["existed"] and not result["removed"]:
            raise RuntimeError(f"卸载没删干净(文件被占用?):{result['target']}")
        return {"removed": result["removed"], "target": result["target"]}
    if action != "install":
        raise ValueError(f"未知操作:{action}(install / remove)")
    result = components.install_component(
        load_config(),
        name,
        report=lambda row: report_progress(job, label=str(row.get("label") or "安装中…")),
        should_cancel=job.cancelled,
    )
    reset_cache()  # 装完让下一次 /v1/health 立刻反映出来
    return {"installed": result["installed"], "target": result["target"], "tail": result["log"][-4:]}


def calibre_command(config: dict) -> list[str] | None:
    """Calibre 的 ebook-convert:配置 → 常见安装位置 → PATH(与应用侧 calibreCandidates 同一套)。"""
    import shutil

    custom = str(config.get("calibrePath") or "").strip()
    if custom and Path(custom).exists():
        return [custom]
    candidates: list[Path] = []
    if os.name == "nt":
        for root in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
            if root:
                candidates.append(Path(root) / "Calibre2" / "ebook-convert.exe")
                candidates.append(Path(root) / "Programs" / "Calibre2" / "ebook-convert.exe")
    elif sys.platform == "darwin":
        candidates.append(Path("/Applications/calibre.app/Contents/MacOS/ebook-convert"))
    else:
        candidates.append(Path("/opt/calibre/ebook-convert"))
        candidates.append(Path("/snap/bin/ebook-convert"))
    for candidate in candidates:
        if candidate.exists():
            return [str(candidate)]
    found = shutil.which("ebook-convert") or shutil.which("ebook-convert.exe")
    return [found] if found else None


def run_ebook_convert(job: Job) -> dict:
    """Calibre 的 ebook-convert(EPUB/MOBI/AZW3 → AZW3/MOBI…):与应用侧同一套参数与候选。"""
    from .config import load_config

    source = str(job.args.get("source") or "")
    out = str(job.args.get("out") or "")
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到源文件:{source}")
    if not out:
        raise ValueError("没有给输出路径")
    command = calibre_command(load_config())
    if not command:
        raise RuntimeError("找不到 Calibre 的 ebook-convert:装上 Calibre,或在引擎配置里填 calibrePath")
    extra = [str(arg) for arg in (job.args.get("extraArgs") or [])]
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    code, output = run_process(
        job, command[0], [*command[1:], source, out, *extra],
        label="Calibre 转换中…",
        timeout=float(job.args.get("timeoutMs") or 1_200_000) / 1000.0,
    )
    if code != 0:
        raise RuntimeError(f"Calibre 转换失败(退出码 {code}):{output.strip()[-300:]}")
    if not Path(out).exists():
        raise RuntimeError("Calibre 没有生成输出文件")
    return {"out": out, "bytes": Path(out).stat().st_size}


def boko_command(config: dict) -> list[str] | None:
    """boko(单文件 Rust 转换器):配置 → PATH。"""
    import shutil

    custom = str(config.get("bokoPath") or "").strip()
    if custom and Path(custom).exists():
        return [custom]
    found = shutil.which("boko") or shutil.which("boko.exe")
    return [found] if found else None


def run_boko_convert(job: Job) -> dict:
    """boko 的 `convert <输入> <输出>`:格式按扩展名推断,可用 --from/--to 覆盖。

    实测(v0.5.0 / Windows,单文件 exe):EPUB→AZW3 0.1s、EPUB→KFX <1s、AZW3→EPUB ✓;
    **MOBI 只读不写**(boko 自己报 "MOBI output is not supported; use .azw3 instead"),
    所以 MOBI 仍走 Calibre。KFX 只有 boko 能写(Calibre 那条要 Kindle Previewer)。
    """
    from .config import load_config

    source = str(job.args.get("source") or "")
    out = str(job.args.get("out") or "")
    if not source or not Path(source).exists():
        raise FileNotFoundError(f"找不到源文件:{source}")
    if not out:
        raise ValueError("没有给输出路径")
    if Path(out).suffix.lower() == ".mobi":
        raise ValueError("boko 不能写 MOBI(它只读 MOBI):MOBI 请用 Calibre 转")
    command = boko_command(load_config())
    if not command:
        raise RuntimeError("找不到 boko:装上 boko(单文件程序,官方有各平台预编译),或在引擎配置里填 bokoPath")
    extra: list[str] = []
    if job.args.get("from"):
        extra += ["--from", str(job.args["from"])]
    if job.args.get("to"):
        extra += ["--to", str(job.args["to"])]
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    code, output = run_process(
        job, command[0], [*command[1:], "convert", source, out, *extra],
        label="boko 转换中…",
        timeout=float(job.args.get("timeoutMs") or 600_000) / 1000.0,
    )
    if code != 0:
        raise RuntimeError(f"boko 转换失败(退出码 {code}):{output.strip()[-300:]}")
    if not Path(out).exists():
        raise RuntimeError("boko 没有生成输出文件")
    return {"out": out, "bytes": Path(out).stat().st_size}


# 作业类型注册表(**必须放文件末尾**:函数得先定义出来,否则 NameError)。
JOB_KINDS = {
    "text-layer": run_text_layer,
    "outline": run_outline,
    "images-to-pdf": run_images_to_pdf,
    "redact": run_redact,
    "extract": run_extract,
    "convert": run_convert,
    "layout-pdf": run_layout_pdf,
    "pdf-text": run_pdf_text,
    "install-component": run_install_component,
    "ebook-convert": run_ebook_convert,
    "boko-convert": run_boko_convert,
}
