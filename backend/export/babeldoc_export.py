"""BabelDOC 双语 PDF 导出服务。

职责：
- POST /api/export/babeldoc          启动导出任务（子进程跑 babeldoc_worker.py）
- GET  /api/export/babeldoc/{job_id} 查询进度（内存任务表，不落盘）
- DELETE /api/export/babeldoc/{job_id} 取消（kill 子进程）

设计要点：
- 隔离：BabelDOC 依赖重（onnx 等），装在项目根 .venv-babeldoc 独立 venv；
  子进程用该 venv 的 python 跑 worker，与主后端环境完全隔离。
- 幂等缓存：产物目录 <cache>/babeldoc/<pdf_hash>/<服务与模型标识>/，
  dual PDF 已存在即视为命中，直接返回 done（复用 产物零成本重开）。
- 同一文件、模型、服务已有 running 任务时幂等返回该任务。
- 安全：api_key 仅经 argv 传给 worker 子进程（BabelDOC 不支持环境变量读取），
  本模块所有日志/异常/任务表均不含 key。
- 进度协议：worker stdout 逐行 JSON（见 babeldoc_worker.py 模块注释），
  主后端只做转发聚合，不解析 BabelDOC 内部结构。
"""

import asyncio
import json
import logging
import os
import re
import subprocess
import sys
import time
import uuid

logger = logging.getLogger("pdf-reader.export")

# 任务在内存中的生命周期 = 后端进程生命周期；重启后 GET 404，前端提示重新导出即可
# （产物本身落盘缓存，重启后重新"导出"同一 PDF 会瞬时命中缓存返回 done）
_jobs: dict[str, dict] = {}

_PUMP_TASKS: dict[str, asyncio.Task] = {}

_STATUS = ("pending", "running", "done", "error", "cancelled")
# 全局 worker 并发上限（实测单 worker RSS 峰值 ~1.5GB；原 2 为 裁剪
# 后保留值）。既定决策收到 1：前端单任务模型 + 任务可见性按
# 「正在生成的那一篇」呈现，同时只跑一篇语义最清晰，内存最稳
_MAX_WORKERS = 1


def list_running_exports() -> list[dict]:
    """运行中导出任务列表：App 启动时据此静默重接管。"""
    return [
        {
            "job_id": jid,
            "file_path": j.get("file_path") or "",
            "progress": j.get("progress", 0),
        }
        for jid, j in _jobs.items()
        if j["status"] in ("pending", "running")
    ]


def _project_root() -> str:
    # __file__ = <root>/backend/export/babeldoc_export.py → 上溯三层到项目根
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _venv_python() -> str | None:
    """BabelDOC 独立 venv 的 python 路径（开发态项目 venv）；未安装返回 None。"""
    if sys.platform == "win32":
        p = os.path.join(_project_root(), ".venv-babeldoc", "Scripts", "python.exe")
    else:
        p = os.path.join(_project_root(), ".venv-babeldoc", "bin", "python")
    return p if os.path.isfile(p) else None


def venv_python(data_dir: str | None = None) -> str | None:
    """运行时 python 解析链：
    1. 开发态项目 venv .venv-babeldoc；
    2. 随包运行时：与后端 exe 同级的 babeldoc-runtime/（tauri resources 安装位，
       PyInstaller sys.executable 恒指 exe 本体，打包态即安装目录）；
    3. 数据目录 <data_dir>/babeldoc-runtime/（保留扩展位）。"""
    p = _venv_python()
    if p:
        return p
    from export import babeldoc_runtime

    candidates = [os.path.dirname(os.path.abspath(sys.executable))]
    if data_dir:
        candidates.append(data_dir)
    for parent in candidates:
        p = babeldoc_runtime.runtime_python(parent)
        if p:
            return p
    return None


def _worker_path() -> str:
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "babeldoc_worker.py")


def _model_slug(model: str) -> str:
    """模型名转安全目录名：Qwen/Qwen3-8B -> Qwen_Qwen3-8B"""
    return re.sub(r"[^A-Za-z0-9._-]", "_", model) or "default"


def _output_dir(cache_dir: str, pdf_hash: str, config: dict) -> str:
    from cache.file_cache import service_id, text_hash

    model = (config.get("model") or "").strip()
    profile = text_hash(service_id(config) + ":" + model)[:20]
    return os.path.join(cache_dir, "babeldoc", pdf_hash, f"v2-{profile}-{_model_slug(model)[:32]}")


def _alternate(out_dir: str, file_path: str) -> str:
    """不同配置的对照只能由用户手动打开。旧版文件也保留此入口。"""
    try:
        with os.scandir(os.path.dirname(out_dir)) as entries:
            candidates = sorted(
                (item.stat().st_mtime, item.path) for item in entries
                if item.is_dir(follow_symlinks=False) and item.path != out_dir
            )
        for _, folder in reversed(candidates):
            found = _find_cached_dual(folder, file_path)
            if found:
                return found
    except OSError:
        pass
    return ""


def _dual_valid(dual_path: str, file_path: str | None = None) -> bool:
    """产物内容有效性：原文可译而译文零中文字符 → 无效。

    拦截「翻译全部失败仍落缓存」的坏产物——实测 401 Key 失效时 BabelDOC
    对段落级失败逐段回退保留原文，静默产出纯原文 PDF（2026-10-14 用户
    实证「翻译后没有译文」且换 Key 后仍命中坏缓存）。worker 侧同款校验
    兜新产物，本函数兜存量坏缓存：判无效即视为未命中，重新生成时
    worker 重跑前清理会顺带删掉坏文件。校验自身异常一律按有效放行
    （宁误开不误重翻）。
    """
    try:
        import re

        import pymupdf
    except Exception:  # noqa: BLE001 —— 缺依赖时放弃校验
        return True
    try:
        if file_path and os.path.isfile(file_path):
            src = pymupdf.open(file_path)
            if sum(len(page.get_text()) for page in src) < 200:
                return True  # 纯扫描件/近空文档：本来就没有译文可言
        doc = pymupdf.open(dual_path)
        for page in doc:
            if re.search(r"[\u4e00-\u9fff]", page.get_text()):
                return True
        return False
    except Exception:  # noqa: BLE001
        return True


def _find_cached_dual(out_dir: str, file_path: str | None = None) -> str | None:
    """命中缓存：目录里已有 *.dual.pdf 即返回（BabelDOC 命名 <stem>.<wm>.<lang>.dual.pdf）。
    零译文的坏产物判未命中（见 _dual_valid），交由重新生成覆盖。"""
    if not os.path.isdir(out_dir):
        return None
    for name in sorted(os.listdir(out_dir)):
        if name.endswith(".dual.pdf"):
            path = os.path.join(out_dir, name)
            if _dual_valid(path, file_path):
                return path
    return None


def _find_cached_mono(out_dir: str) -> str:
    if not os.path.isdir(out_dir):
        return ""
    for name in sorted(os.listdir(out_dir)):
        if name.endswith(".mono.pdf"):
            return os.path.join(out_dir, name)
    return ""


def _public(job: dict) -> dict:
    """对外序列化：剔除内部字段；任何情况下都不携带 api_key。"""
    return {
        k: v
        for k, v in job.items()
        if not k.startswith("_") and k != "api_key"
    }


def get_status(job_id: str) -> dict | None:
    job = _jobs.get(job_id)
    return _public(job) if job else None


async def cancel(job_id: str) -> bool:
    job = _jobs.get(job_id)
    if not job:
        return False
    if job["status"] in ("done", "error", "cancelled"):
        return True
    proc: subprocess.Popen | None = job.get("_proc")
    if proc and proc.poll() is None:
        try:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        except OSError:
            logger.exception("取消导出任务失败 job_id=%s", job_id)
    job["status"] = "cancelled"
    job["finished_at"] = time.time()
    job["message"] = "已取消"
    _sync_card(job, "interrupted")
    return True


def _finish_register(job: dict) -> None:
    """新生成与缓存命中共用完成登记。"""
    if job.get("status") not in ("error", "cancelled"):
        _sync_card(job, "done")


def _sync_card(job: dict, status: str) -> None:
    """仅同步最新一次 BabelDOC 导入，普通导出和已完成的文献不受影响。"""
    data_dir = job.get("_data_dir")
    if not data_dir:
        return
    try:
        import docs_index

        pdf_hash = job.get("pdf_hash")
        if pdf_hash:
            doc = docs_index.get_doc(data_dir, pdf_hash[:16])
        elif job.get("file_path"):
            # 配置、运行时或源文件检查失败，尚无内容哈希，按入库路径定位。
            path = os.path.normcase(os.path.abspath(job["file_path"]))
            doc = next((d for d in docs_index.load_index(data_dir)
                        if os.path.normcase(d.get("file_path") or "") == path), None)
            pdf_hash = (doc or {}).get("pdf_hash")
        else:
            return
        if (not doc or doc.get("reader") != "babeldoc" or doc.get("active_version")
                or doc.get("status") in ("done", status)):
            return
        # 任务按创建顺序插入。旧子进程的延迟退出、重复启动被拒都不能改写新任务。
        latest = next((j for j in reversed(_jobs.values())
                       if j.get("_data_dir") == data_dir and j.get("pdf_hash") == pdf_hash), None)
        if latest:
            if job.get("job_id"):
                if latest["job_id"] != job["job_id"]:
                    return
            elif (latest["status"] in ("pending", "running")
                  or latest.get("created_at", 0) >= job["created_at"]):
                return
        docs_index.upsert_doc(data_dir, {**doc, "status": status})
    except Exception:  # 登记失败不影响导出结果本身
        logger.exception("BabelDOC 文献状态同步失败 job_id=%s", job.get("job_id"))


async def start_export(
    file_path: str, translate_config: dict, cache_dir: str, data_dir: str = ""
) -> dict:
    """启动（或命中缓存/幂等复用）一个 BabelDOC 导出任务。失败抛 ValueError/FAQ。"""
    started = time.time()
    try:
        return await _start_export(file_path, translate_config, cache_dir, data_dir)
    except (OSError, ValueError):
        _sync_card({"_data_dir": data_dir, "file_path": file_path, "created_at": started}, "failed")
        raise


async def _start_export(
    file_path: str, translate_config: dict, cache_dir: str, data_dir: str
) -> dict:
    file_path = (file_path or "").strip()
    if not file_path or not os.path.isfile(file_path):
        raise ValueError("文件不存在")
    if not file_path.lower().endswith(".pdf"):
        raise ValueError("仅支持 PDF 文件")

    api_url = (translate_config.get("api_url") or "").strip().rstrip("/")
    api_key = (translate_config.get("api_key") or "").strip()
    model = (translate_config.get("model") or "").strip()
    if not api_url or not api_key or not model:
        raise ValueError("API 配置不完整（api_url / api_key / model），请先在设置中完成配置")

    # 局部变量不得与模块级 venv_python 同名（同名赋值会把函数内该名字
    # 整体变为局部变量，RWS 调用即 UnboundLocalError——重构
    # 引入，导出启动恒 500，人工验收首次实测发现）
    runtime_python = venv_python(os.path.dirname(os.path.abspath(cache_dir)))
    if not runtime_python:
        raise ValueError(
            "BabelDOC 运行时缺失（正常安装包内自带）——请重新下载完整版安装包"
        )

    from cache.file_cache import file_hash, service_id

    pdf_hash = await asyncio.to_thread(file_hash, file_path)
    service = service_id(translate_config)
    out_dir = _output_dir(cache_dir, pdf_hash, translate_config)

    # 缓存命中：产物已存在且内容有效（零译文坏产物判未命中，走重新生成）
    cached_dual = await asyncio.to_thread(_find_cached_dual, out_dir, file_path)
    if cached_dual:
        job_id = uuid.uuid4().hex
        job = {
            "job_id": job_id,
            "status": "done",
            "progress": 100.0,
            "stage": "",
            "message": "缓存命中",
            "cached": True,
            "file_path": file_path,
            "pdf_hash": pdf_hash,
            "model": model,
            "dual_path": cached_dual,
            "mono_path": _find_cached_mono(out_dir),
            "created_at": time.time(),
            "finished_at": time.time(),
            "_data_dir": data_dir,
        }
        _jobs[job_id] = job
        logger.info("BabelDOC 缓存命中 file=%s model=%s", os.path.basename(file_path), model)
        _finish_register(job)
        return _public(job)

    # 幂等：同一份 PDF 使用同一服务和模型才可以重接管。
    for job in _jobs.values():
        if (
            job["pdf_hash"] == pdf_hash
            and job["model"] == model
            and job.get("_service_id") == service
            and job["status"] in ("pending", "running")
        ):
            return _public(job)

    # 子集（裁剪后保留）：全局 worker 并发上限。实测单 worker
    # RSS 峰值 ~1.5GB，并发叠加是 内存耗尽崩溃的同源风险；
    # 超限直接拒绝（前端错误卡提示可读），不做复杂排队
    running = sum(1 for j in _jobs.values() if j["status"] in ("pending", "running"))
    if running >= _MAX_WORKERS:
        raise ValueError(
            f"已有 {running} 个排版对照任务进行中（上限 {_MAX_WORKERS}），"
            "请等待完成或取消后再试"
        )

    os.makedirs(out_dir, exist_ok=True)
    job_id = uuid.uuid4().hex
    job = {
        "job_id": job_id,
        "status": "pending",
        "progress": 0.0,
        "stage": "启动中",
        "message": "",
        "cached": False,
        "_service_id": service,
        "file_path": file_path,
        "pdf_hash": pdf_hash,
        "model": model,
        "dual_path": "",
        "mono_path": "",
        "log_path": os.path.join(out_dir, "worker.log"),
        "created_at": time.time(),
        "finished_at": None,
        "_data_dir": data_dir,
    }
    _jobs[job_id] = job
    _sync_card(job, "translating")

    # worker 诊断日志直接落盘（关键：绝不能用 PIPE 且不读——BabelDOC 日志
    # 写满 64KB 管道缓冲后 worker 会永久阻塞在 stderr 写上，表现为"假死"
    # 卡在某个百分比。真实论文 1h 不完成即此根因，实证
    # cache.v1.db-wal 在 19:41 后停止增长而进程存活）。
    log_path = os.path.join(out_dir, "worker.log")
    # 每次尝试截断重写（原为追加）：报错尾片段只含本次内容——追加模式下
    # 重试会把上次尝试的同款错误拼进 message（用户看到「重复两遍且开头截断」）
    log_fh = None
    cmd = [
        runtime_python,
        _worker_path(),
        "--input", file_path,
        "--output-dir", out_dir,
        "--base-url", api_url,
        "--service-id", service,
        "--api-key", api_key,   # 仅进 argv，绝不写日志/任务表
        "--model", model,
        "--qps", "6",           # 429：BabelDOC 内部 tenacity 重试兜底 + worker 应用层 qps 减半重跑（②）
        "--max-pages-per-part", "200",  # ③：大文档分批（未超页数不分批），进度/产物自动聚合合并
        "--lang-in", "en",      # 范围：英文学术论文 → 中文
        "--lang-out", "zh",
    ]
    try:
        log_fh = open(log_path, "w", encoding="utf-8")
        # 子进程强制 UTF-8 stdio：随包 runtime python 缺省按 ANSI（中文系统
        # GBK）写 stderr，而本端按 UTF-8 解码 worker.log——安装目录含中文时
        # 诊断信息整行变 U+FFFD（用户看到的 ◆◆◆）；顺带固定 stdout NDJSON
        # 的中文不走管道 locale 编码。
        child_env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=log_fh,
            cwd=_project_root(),
            env=child_env,
        )
    except (OSError, ValueError) as e:
        if log_fh:
            log_fh.close()
        job["status"] = "error"
        job["finished_at"] = time.time()
        job["message"] = f"无法启动 BabelDOC 子进程: {e}"
        _sync_card(job, "failed")
        logger.exception("BabelDOC 子进程启动失败 job_id=%s", job_id)
        return _public(job)

    job["_proc"] = proc
    job["_log_fh"] = log_fh
    job["status"] = "running"
    logger.info(
        "BabelDOC 导出启动 job_id=%s file=%s model=%s（key 已隐去）",
        job_id, os.path.basename(file_path), model,
    )
    _PUMP_TASKS[job_id] = asyncio.create_task(_pump(job, proc))
    return _public(job)


async def _pump(job: dict, proc: subprocess.Popen) -> None:
    """读取 worker stdout 的 JSON 行，更新进度；进程结束后收敛任务状态。"""
    job_id = job["job_id"]
    last_decile = -1
    try:
        assert proc.stdout is not None
        while True:
            line = await asyncio.to_thread(proc.stdout.readline)
            if not line or job["status"] not in ("pending", "running"):
                break
            try:
                event = json.loads(line.decode("utf-8", "replace"))
            except (json.JSONDecodeError, UnicodeDecodeError):
                continue
            etype = event.get("type")
            if etype == "ready":
                job["stage"] = "加载布局模型"
                job["progress"] = 1.0
            elif etype == "progress":
                overall = float(event.get("overall") or 0)
                job["progress"] = max(job.get("progress", 0), min(99.0, overall))
                job["stage"] = str(event.get("stage") or job.get("stage") or "")
                # 子集：worker RSS 阈值告警（每 job 一次）。
                # 崩溃实证单 worker 峰值 ~1.5GB，超 2GB 即向崩溃工况演进
                rss_mb = float(event.get("rss_mb") or 0)
                if rss_mb >= 2048 and not job.get("_rss_warned"):
                    job["_rss_warned"] = True
                    logger.warning(
                        "BabelDOC worker RSS 告警 job_id=%s %.0fMB（阈值 2048MB）",
                        job_id, rss_mb,
                    )
                # 每 10% 落一行后端日志
                decile = int(job["progress"] // 10)
                if decile > last_decile:
                    last_decile = decile
                    logger.info(
                        "BabelDOC 进度 job_id=%s %s%% stage=%s",
                        job_id, round(job["progress"]), job["stage"],
                    )
            elif etype == "finish":
                job["progress"] = 100.0
                job["stage"] = ""
                job["status"] = "done"
                job["dual_path"] = str(event.get("dual") or "")
                job["mono_path"] = str(event.get("mono") or "")
                job["finished_at"] = time.time()
                logger.info("BabelDOC 导出完成 job_id=%s dual=%s", job_id, job["dual_path"])
                _finish_register(job)
            elif etype == "error":
                job["status"] = "error"
                job["message"] = str(event.get("error") or "未知错误")
                job["finished_at"] = time.time()
                _sync_card(job, "failed")
                logger.error("BabelDOC 导出失败 job_id=%s: %s", job_id, job["message"])

        # stdout 关闭 = 进程即将退出；等退出码收敛最终状态
        code = await asyncio.to_thread(proc.wait)
        if job["status"] in ("pending", "running"):
            job["status"] = "error"
            job["finished_at"] = time.time()
            if code == 0:
                job["message"] = "子进程结束但未产出结果"
            else:
                stderr_tail = _read_log_tail(job)
                job["message"] = f"子进程异常退出（code={code}）{stderr_tail}"
            logger.error("BabelDOC 导出失败 job_id=%s: %s", job_id, job["message"])
    except Exception:  # noqa: BLE001 — 泵任务兜底：任何异常都收敛为 error 而非悬空 running
        logger.exception("BabelDOC 进度泵异常 job_id=%s", job_id)
        if job["status"] in ("pending", "running"):
            job["status"] = "error"
            job["message"] = "内部错误（进度读取异常）"
            job["finished_at"] = time.time()
    finally:
        if job["status"] == "error":
            _sync_card(job, "failed")
        fh = job.pop("_log_fh", None)
        if fh:
            try:
                fh.close()
            except OSError:
                pass


def _read_log_tail(job: dict, limit: int = 400) -> str:
    """worker.log 末尾片段（诊断用；stderr 已改落盘不再走 PIPE）。

    bytes 解码 UTF-8 优先、GBK 回退：worker 已强制 PYTHONUTF8，但 python.exe
    极早期报错/CRT 输出仍可能是 ANSI（中文系统 GBK），按 UTF-8 硬解会整行
    U+FFFD；seek 边界切断多字节字符时先跳过头部残缺字节再试。
    """
    try:
        with open(job["log_path"], "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 4000))
            raw = f.read()
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = None
            for skip in (1, 2, 3):
                try:
                    text = raw[skip:].decode("utf-8")
                    break
                except UnicodeDecodeError:
                    continue
            if text is None:
                text = raw.decode("gbk", "replace")
        # bytes 读没有 universal newlines，\r\n 需手动归一（原文本模式自带）
        return text[-limit:].replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    except OSError:
        return ""


async def check_cached(file_path: str, translate_config: dict, cache_dir: str) -> dict:
    """探测文档是否已有排版对照产物。

    前端进入「原版PDF·左右对照」时先调本接口：命中则免确认直接打开，
    未命中才弹「开始生成」确认卡。只读探测，无副作用。
    """
    file_path = (file_path or "").strip()
    model = (translate_config.get("model") or "").strip()
    if not file_path or not os.path.isfile(file_path):
        return {"cached": False, "dual_path": "", "mono_path": ""}

    from cache.file_cache import file_hash

    pdf_hash = await asyncio.to_thread(file_hash, file_path)
    out_dir = _output_dir(cache_dir, pdf_hash, translate_config)
    dual = await asyncio.to_thread(_find_cached_dual, out_dir, file_path) if model else None
    return {
        "cached": bool(dual),
        "dual_path": dual or "",
        "mono_path": _find_cached_mono(out_dir) if dual else "",
        "alternate_path": "" if dual else await asyncio.to_thread(_alternate, out_dir, file_path),
    }
