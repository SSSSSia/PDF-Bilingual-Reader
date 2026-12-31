import asyncio
from copy import deepcopy
import os
from pathlib import Path
import re
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import docs_index
from config import settings
from pipeline.layout_guard import damaged, guard_pages
from pipeline.versions import (
    REFLOW_VERSION,
    block_key,
    make_version,
    merge_glossary,
    read_snapshot,
    translation_profile,
    write_snapshot,
)
from ocr import vlm_parse
from ocr.layout_model import LayoutProvider, ordered_model_path
from ocr.reflow import repair_page
from ocr.siliconflow import OCR_CONCURRENCY, call_ocr, split_into_blocks
from ocr.structure import STANDALONE, promote_titles
from ocr.textlayer import (
    extract_pages,
    page_evidence,
    count_pages,
    MIN_TEXT_CHARS,
    _GENERIC_HEADINGS,
)
from translate.base import translate_batch, translate_text
from translate.providers.openai_compat import TranslationAuthError, TranslationAuthGuard
from translate import sanitize
from cache.file_cache import (
    file_hash,
    ocr_key,
    ocr_profile,
    read_cache,
    write_cache,
)

# 最大并发翻译块组数（每组一次合并请求）。8 并发 × 10 段/组，
# 免费档实测可承载；失败自动逐条回退，不影响正确性。
MAX_CONCURRENCY = 8

# 文本层提取结果在 OCR 缓存中的伪模型名（与视觉模型缓存隔离）。
# v2：提取内容增加 HTML 清理（<br>/<sup>/注释），旧缓存含脏数据需失效。
# v3：图片策略改为图表区域快照（矢量图/碎栅格统一截图插回），markdown 内容变化。
# v4：图表内部文字 redact 剔除（不再与快照图重复），markdown 内容变化。
# v5：表格也按快照处理，markdown 变化。
# v6：快照按类型命名（tab_*/fig_*），sidecar 记录 kind 与源 PDF，markdown 变化。
# v7：修复快照目录未创建导致 save 全部静默失败（首跑新文件无图无快照，TOG 实测）。
# v8：区域合并加空隙容差（图内文字行隔开的绘图簇不再把一张图拆成多条横带）。
# v9：清理 <u> 下划线标签，markdown 内容变化。
# v10：快照区域外扩 3pt（表格右缘数字被裁，Table 5 实测），快照内容变化。
# v11：表格快照吸收上方表头行且 redact 与快照同区域（表头在正文残留被
#      pymupdf4llm 再识别成小 markdown 表格，用户看到"表头翻译两遍"）。
# v12：双栏页列感知阅读顺序重排（左栏→右栏；实测反馈"原文不全"：
#      pymupdf4llm 按 y 带交错输出，段落续文被排离原段且页末脚注挡住
#      旧版跨页合并），markdown 段落顺序变化。
# v13：插图锚定收紧（caption 须带标点，正文 "Table 4 illustrates" 不再
#      误当锚点）且改在列重排**前**执行（重排打乱第 k↔第 k 配对，实测
#      Figure 3 快照配到 Table 4 caption），图片段随 caption 一起重排。
# v15：伪标题降级——大字号强调句
#      （研究问句等）被 pymupdf4llm 误判成 # 标题：巨字渲染+模型当标题
#      翻一半。句子型标题降级为粗体段落，旧缓存需失效重提。
# v16：斜体误判上标还原（ⁱⁿⁱtⁱal→initial 等） + 跨栏粘连段拆分
#      （EMNLP 版首页"摘要混在单位行"实测）。
# v16→v17：textlayer 降级规则收窄（句法证据 +
# 页 0 首标题豁免）与跨栏拆分标题段豁免——两处变更都改变提取产物，
# 旧文本层缓存必须整体失效重建；翻译缓存按 text_hash 键控，未变化文本
# 命中旧译文，仅标题等变化块重译一次
# v17→v18：pymupdf 1.28.2→1.26.4 / pymupdf4llm
# 1.28.2→0.0.27，提取产物回归 classic 基线，旧文本层缓存整体失效重建
# v18→v19：数字页主路线换
# 「快照+遮罩 → PaddleOCR-VL 整页结构化解析 → 交叉校验降级」（公式定界
# LaTeX/复杂版式完整度提升，见 docs/VLM结构化解析对比.md），textlayer
# 变为降级路径；翻译缓存按 text_hash 键控，未变化文本免重译
# v19→v20：DocLayout-YOLO 区域
# 接入——abandon 遮罩+truth 扣除+输出剔除（版权/venue 段不再混入）、
# title 提升编号定级（标题层级恢复）、table/figure 并入快照候选（无框表
# 不再碎行混正文）；提取产物结构性变化，旧文本层缓存整体失效重建
# v20→v21：①列感知重排三处修复——段落
# ↔块匹配锚定（表格残块子串垃圾命中）、少数失配段跟随邻段（单字符措辞
# 漂移不再令整页放弃重排）、版面 plain text 区域作栏判定兜底（右栏整栏
# 一块的首页判得出双栏），标题/引言乱序根治；②快照区域版面仲裁
# ——带边框的 prompt 示例框不再被误判图表
# 快照吞掉正文。翻译缓存按 text_hash 键控，未变化文本免重译
# v21→v22：①交叉校验
# F1→查全率/精确率双阈值（数学页 LaTeX 命令字母膨胀不再误杀——
# p4 公式页 F1 0.895 被拒而查全率 0.9994，实测 29 页分布校准） + 退化输出
# （只回页码）一次性重试；②快照注释边界收夹——被卷进快照的 Figure/Table
# 注释及其后正文放回文本流（图1 实测：注释被遮罩致图甩
# 页尾/注释未译），守卫保证不切割模型图表区域（维持现状）；
# 受影响页产物变化，旧缓存失效重建
# v23：按行校对双栏、跨栏标题、段落缩进，保留 v22 整篇快照供切回。
# v24：恢复可核实的页末断词符。旧分段和快照仍用对应版本回读。
# v26：按原始字形恢复小型大写标题，并对公式密集的双栏页按区域提取。
# v27：逐栏核对与公式边界修正。翻译前隔离不可靠的段落。
TEXT_LAYER_MODEL = REFLOW_VERSION
_LEGACY_LAYOUT = "text-layer-v22"
_OLD_LAYOUTS = (_LEGACY_LAYOUT, "text-layer-v23", "text-layer-v24", "text-layer-v25", "text-layer-v26")

# 视觉 OCR 缓存版本后缀。v2：OCR 结果顶部插入整页快照（扫描页图片/表格可见），
# 旧缓存无快照需失效——会使扫描页重跑一次视觉 OCR（产生一次 API 调用）。
VISION_CACHE_SUFFIX = "@v2"


def _guard_dir(pdf_hash: str) -> Path:
    return Path(settings.cache_dir) / "images" / pdf_hash[:16] / TEXT_LAYER_MODEL


def _single_block(page: int, text: str) -> dict:
    return {
        "block_id": 0,
        "page": page,
        "original": text,
        "translated": "",
        "position": {"y_start": 0, "y_end": 0},
    }

_jobs: dict[str, dict] = {}

# ── job 生命周期──────────────────────────────────────────
# 旧实现 _jobs 只增不减：每处理一份 PDF 就多一条含全部页面文本的记录，
# 长期运行必然内存泄漏。策略：容量上限 + TTL 淘汰，且只淘汰已完成的 job
#（运行中/轮询中的一律保留，前端 30 分钟轮询窗口内的任务绝不被淘汰）。
MAX_JOBS = 50
JOB_TTL_SECONDS = 2 * 60 * 60  # 完成后保留 2 小时，供前端/调试复查

# 子集：全局翻译任务并发上限（前端 translationManager 本就收口
# 为 1，此守卫防多客户端/绕过前端场景叠加；超出后端直接拒绝并提示）
MAX_RUNNING_JOBS = 2


class PipelineBusyError(ValueError):
    """同时运行的不同翻译任务已达上限。"""


def running_job_count() -> int:
    return sum(1 for j in _jobs.values() if j.get("status") == "running" and not j.get("_cancel"))


def list_running_jobs() -> list[dict]:
    """运行中任务列表：前端 F5 刷新丢失 job_id 后，
    据此发现后端仍在跑的任务并自动重接管（attach）。"""
    return [
        {
            "job_id": jid,
            "file_path": j.get("file_path") or "",
            "progress": j.get("progress", 0),
        }
        for jid, j in _jobs.items()
        if j.get("status") == "running" and not j.get("_cancel")
    ]


def _evict_jobs() -> None:
    now = time.time()
    # TTL：超期且已完成
    expired = [
        jid
        for jid, j in _jobs.items()
        if j["status"] in ("done", "failed")
        and j.get("finished_at")
        and now - j["finished_at"] > JOB_TTL_SECONDS
    ]
    for jid in expired:
        del _jobs[jid]
    # 容量：超额时淘汰最旧已完成的
    if len(_jobs) > MAX_JOBS:
        finished = sorted(
            (jid for jid, j in _jobs.items() if j["status"] in ("done", "failed")),
            key=lambda jid: _jobs[jid].get("finished_at") or 0,
        )
        for jid in finished:
            if len(_jobs) <= MAX_JOBS:
                break
            del _jobs[jid]


async def run_pipeline(file_path: str, display_name: str | None = None) -> dict:
    """
    启动一次处理任务。
    - 同一文件和配置只复用仍在运行的任务。已结束任务重试时仅复用有效段落。
    - 返回 job_id，由前端轮询 get_pipeline_status 获取结果。
    - file_path 通常是文献库副本（上传即入库）：display_name
      保留用户原始文件名作标题（库副本以哈希命名，basename 不可展示）；
      返回 file_path 让前端会话采用库内路径（原文件此后可移动）。
    """
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"文件不存在: {file_path}")

    settings.refresh()
    # 无 Key fail-fast：
    # 缺任一 Key 直接拒绝启动，不让任务跑起来再失败——管线各环节的
    # per-block 容错（_translate_chunk 减半重试/单段落空、figtranslate
    # 保留原文）会把异常吞成空译文，表现为"翻译完成却没有译文"的静默错误。
    if not (settings.ocr_config.get("api_key") or "").strip():
        raise ValueError("OCR API Key 未配置，请先在设置中配置后再翻译")
    if not (settings.translate_config.get("api_key") or "").strip():
        raise ValueError("翻译 API Key 未配置，请先在设置中配置后再翻译")

    _evict_jobs()

    pdf_hash = file_hash(file_path)
    configs = (settings.ocr_config, settings.translate_config)
    for jid, existing in _jobs.items():
        if (
            existing["status"] == "running"
            and not existing.get("_cancel")
            and existing.get("_pdf_hash") == pdf_hash
            and existing.get("_configs") == configs
        ):
            return {
                "job_id": jid,
                "status": "running",
                "progress": existing["progress"],
                "file_path": existing["file_path"],
                "reused": True,
            }

    if running_job_count() >= MAX_RUNNING_JOBS:
        raise PipelineBusyError(f"已有 {MAX_RUNNING_JOBS} 个翻译任务进行中，请等待完成后再试")

    job_id = f"{pdf_hash[:16]}_{uuid.uuid4().hex}"
    _jobs[job_id] = {
        "_pdf_hash": pdf_hash,
        # 从启动到收尾使用同一配置，切模型不会把后半篇写进另一套缓存。
        "_configs": deepcopy(configs),
        "status": "running",
        "progress": 0,
        "pages": [],
        "error": None,
        # F5 后前端丢 job_id，凭 file_path 在 running 列表里发现并重接管
        "file_path": file_path,
        "stats": {
            "ocr_cache_hit": 0,
            "ocr_total": 0,
            "tr_cache_hit": 0,
            "tr_total": 0,
            "tr_failed": 0,
            "tr_success": 0,
            # VLM 主路线页数 / 交叉校验降级页数（前端进度页可见）
            "vlm_pages": 0,
            "vlm_fallback": 0,
        },
    }

    asyncio.create_task(_process_pipeline(file_path, job_id, pdf_hash, display_name))

    # 扩展：上传即入库——此前翻译完成才登记，
    # 进行中的文档在文献库"消失"（F5/关开应用后无从发现）。早期登记的
    # doc_id 与完成时一致（pdf_hash[:16]），完成 upsert 按 doc_id 原地补全。
    try:
        previous = docs_index.get_doc(settings.data_dir, pdf_hash[:16]) or {}
        if previous.get("status") != "done":
            previous["pending_profile"] = translation_profile(settings.translate_config, settings.ocr_config)
        docs_index.upsert_doc(
            settings.data_dir,
            {
                **previous,
                "doc_id": pdf_hash[:16],
                "title": previous.get("title") or os.path.splitext(
                    os.path.basename(display_name or file_path)
                )[0],
                "file_path": os.path.abspath(file_path),
                "pdf_hash": pdf_hash,
                "file_mtime": int(os.path.getmtime(file_path)),
                # 重译尚未成功前，继续保留上一版可读状态。
                "status": "done" if previous.get("status") == "done" else "translating",
            },
        )
    except Exception as e:
        print(f"[docs_index] 早期登记失败（不阻断主链路）: {e}")

    return {
        "job_id": job_id,
        "status": "running",
        "progress": 0,
        "file_path": file_path,
        "reused": False,
    }


def _record_stopped(job: dict, status: str) -> None:
    """仅更新尚未完成且没有同文献在跑的条目。不能覆盖成功版本或复活已删文献。"""
    pdf_hash = job.get("_pdf_hash")
    if not pdf_hash or any(
        other is not job and other.get("_pdf_hash") == pdf_hash
        and other["status"] == "running" and not other.get("_cancel")
        for other in _jobs.values()
    ):
        return
    try:
        doc = docs_index.get_doc(settings.data_dir, pdf_hash[:16])
        if doc and doc.get("status") == "translating":
            docs_index.upsert_doc(settings.data_dir, {**doc, "status": status})
    except OSError as err:
        print(f"[docs_index] 记录任务状态时出错: {err}")


def cancel_job(job_id: str) -> bool:
    """请求取消进行中的翻译任务（删除文献联动）。

    置标记并取消等待中的异步任务（包括批量请求内部的重试）。
    标记覆盖任务尚未调度或恰好从等待恢复的情况，取消后停止调度并标记中断。
    """
    job = _jobs.get(job_id)
    if not job or job["status"] != "running" or job.get("_cancel"):
        return False
    job["_cancel"] = True
    task = job.get("_task")
    if task is not None and not task.done():
        task.cancel()
    _record_stopped(job, "interrupted")
    return True


def _check_cancelled(job: dict) -> None:
    if job.get("_cancel"):
        raise asyncio.CancelledError


async def _run_translation_group(guard: TranslationAuthGuard, action, arguments) -> None:
    """保留普通段落失败的补翻机会。鉴权被拒时收回在途与等待信号量的任务。"""
    tasks = []

    async def run_one(args):
        try:
            guard.check()
            await action(*args)
        except TranslationAuthError as exc:
            guard.status_code = exc.status_code
            for task in tasks:
                if task is not asyncio.current_task() and not task.done():
                    task.cancel()

    for args in arguments:
        tasks.append(asyncio.create_task(run_one(args)))
    await asyncio.gather(*tasks, return_exceptions=True)
    guard.check()


def _split_page(page: dict, *, legacy_layout: bool = False) -> dict:
    """将一页 OCR 结果（整页 markdown 单个 block）切成段/句级多个 block。"""
    src_blocks = page.get("blocks", [])
    full_text = src_blocks[0]["original"] if src_blocks else ""
    parts = split_into_blocks(full_text, legacy_layout=legacy_layout)
    blocks = [
        {
            "block_id": i,
            "page": page["page"],
            "original": p,
            "translated": "",
            "position": {"y_start": 0, "y_end": 0},
        }
        for i, p in enumerate(parts)
    ]
    return {"page": page["page"], "blocks": blocks}


# ── 跨页/跨栏段落续接合并────────────────
# 块切分按页/栏边界切断段落 → 残文两处显示。旧版只合并「前页末块+后页
# 首块」，但页末常是脚注/页眉等结构性块，真正被切断的段落在中间，永远
# 轮不到合并；跨栏切分（左栏底→右栏顶）同理。
# 升级为对整个文档块序列做续段合并：
#   A 未完结（末尾无终止符）时，向后跳过「可跳结构块」（图表快照/caption/
#   脚注/表格行/列表，≤8 个）找合并目标；章节标题（# ##）是硬边界——
#   跨过标题续接几乎必错，遇到即放弃。目标满足其一才合并：小写开头
#   （跨页续文最常见形态）；A 以连字符结尾且目标小写连读（断词跨边界）；
#   A 以虚词结尾且目标大写开头（"rich sources of | AD knowledge" 形态）。
#   合并归属 A 的页。
# caption（"Table 5: ..."）必须带标点才判结构块——"Table 4 illustrates"
# 是正文段落，不能误伤。
_BLOCK_TERMINAL = tuple(".!?:。！？：；;\"')]）】")
_STRUCT_START = re.compile(
    r"^(#{1,6}\s|\||!\[|[-*+]\s|\d+[.)]\s|>"
    r"|(?:Figure|Fig\.?|Tab\.?|Table|图|表)\s*\d+\s*[:：.])",
    re.IGNORECASE,
)
_MERGE_SKIP_MAX = 8  # 最多跳过的结构块数（图表密集页实测需 4+）
# 列表项可作为合并源（不能当合并目标）：列表项段落跨页续写
# （"- We delineate ... discussing both" + 次页 "the progress and ..."），
# 一刀切排除会让列表项永远残缺
_LIST_ITEM = re.compile(r"^[-*+]\s")
_TABLE_CAPTION = re.compile(r"^(?:Table|Tab\.?|表)\s*\d+\s*[:：.]", re.I)
_TABLE_NUMBERS = re.compile(r"\b\d+(?:\.\d+)?\b")
# 英文虚词结尾 = 句子被拦腰切断的强信号（介词/冠词/连词/限定词收尾）
_FUNCTION_TAIL = re.compile(
    r"\b(of|the|and|in|to|a|an|for|with|on|by|at|from|or|as|its|their|his|her|"
    r"our|these|those|this|that|which|who|whose|whom|also|be|is|are|was|were|"
    r"been|than|then|into|over|under|between|through|during|without|within|"
    r"along|across|after|before|above|below|about|when|while|but)\s*$",
    re.IGNORECASE,
)


def _is_plain(t: str) -> bool:
    """可参与续段合并的正文块：非图片、非结构块（标题/列表/表格/caption/脚注）。"""
    return bool(t) and not _PURE_IMAGE.match(t) and not _STRUCT_START.match(t)


def _merge_barrier(text: str) -> bool:
    if damaged(text) or STANDALONE.match(text) or sanitize.is_standalone_metadata(text):
        return True
    # 短表格行（方法名 + 多列数值）不是正文的断句。
    if len(text) <= 120 and len(_TABLE_NUMBERS.findall(text)) >= 3:
        return sum(c.isdigit() for c in text) >= .5 * sum(c.isalpha() for c in text)
    return False


def _merge_cross_page(pages: list) -> list:
    """全文续段合并（原地修改 pages，返回同一引用）。"""
    # 平铺序列持有引用：合并 = A 追加目标文本 + 目标从所属页移除
    seq: list[tuple[dict, dict]] = [
        (pg, b) for pg in pages for b in pg.get("blocks", [])
    ]
    i = 0
    last_source = -1
    while i < len(seq):
        if last_source != i:
            last_page = seq[i][0]["page"]
            last_source = i
        o1 = (seq[i][1].get("original") or "").strip()
        if (
            seq[i][1].get("layout_issue") or _merge_barrier(o1)
            or (not _is_plain(o1) and not _LIST_ITEM.match(o1))
            or o1.endswith(_BLOCK_TERMINAL)
        ):
            i += 1
            continue
        # 向后找合并目标：可跳结构块（图表/caption/脚注等）透明越过，
        # 章节标题 = 硬边界（跨标题续接必错，放弃 A），最多跳 8 个
        j = i + 1
        while j < len(seq):
            # 不能跨过整页缺失的识别结果。长段落连续跨页时以最后一次吸收的页为准。
            if seq[j][0]["page"] > last_page + 1:
                j = len(seq)
                break
            oj = (seq[j][1].get("original") or "").strip()
            if seq[j][1].get("layout_issue") or _merge_barrier(oj) or j - i > _MERGE_SKIP_MAX:
                j = len(seq)  # 硬边界或跳太远：放弃
                break
            if _is_plain(oj):
                break
            j += 1
        if j >= len(seq):
            i += 1
            continue
        # 无框表格的最后一个单元格可能只有一两个词。其前有成排数值，
        # 其后是表注时，不能跨过表注吸收后面的正文续句。
        if (j > i + 1 and len(o1) <= 120
                and _TABLE_CAPTION.match(seq[i+1][1].get("original") or "")
                and len(_TABLE_NUMBERS.findall(o1 + " " + (
                    seq[i-1][1].get("original", "") if i else ""
                ))) >= 3):
            i += 1
            continue
        o2 = (seq[j][1].get("original") or "").strip()
        if o1.endswith("-"):
            joinable = bool(re.match(r"^[a-z]", o2))  # 断词只接小写连读
        elif re.match(r"^[a-z]", o2):
            joinable = True
        else:
            joinable = bool(re.match(r"^[A-Z]", o2)) and bool(
                _FUNCTION_TAIL.search(o1)
            )
        if not joinable:
            i += 1
            continue
        merged = (o1[:-1] + o2) if o1.endswith("-") else (o1 + " " + o2)
        seq[i][1]["original"] = merged
        pg_b, b_b = seq[j]
        last_page = pg_b["page"]
        pg_b["blocks"].remove(b_b)
        seq.pop(j)
        # 不 i+=1：合并后 A 仍可能未完结（连环续段），下一轮继续找
    return pages


# 纯图片块（图表快照插入产生的 ![Figure](path)）：
# 原文块=原图快照；译文块=译制图（原排版+图内文字译文，见 ocr/figtranslate.py）
_PURE_IMAGE = re.compile(r"^\s*!\[[^\]]*\]\([^)]+\)\s*$")
# 从图片引用中提取本地路径
_IMG_PATH = re.compile(r"^\s*!\[[^\]]*\]\(([^)]+)\)\s*$")

# 图表"译制图"开关。
# figtranslate.py 实现保留，置 True 可重新启用（左右对照=左原图右译图）。
FIGURE_TRANSLATION_ENABLED = False


async def _translate_figure_block(original_md: str, file_path: str, t_cfg: dict) -> str | None:
    """对图表快照块生成译制图。失败返回 None（前端回退显示原图）。"""
    from ocr.figtranslate import translate_figure

    m = _IMG_PATH.match(original_md)
    if not m:
        return None
    png = m.group(1)
    sidecar = png + ".json"
    if not os.path.isfile(sidecar):
        return None
    try:
        zh = await translate_figure(sidecar, file_path, t_cfg)
        if zh and os.path.isfile(zh):
            return f"![Figure]({zh.replace(os.sep, '/')})"
    except Exception as e:
        print(f"[figure] 译制图生成失败（回退原图）: {e}")
    return None


# 通用章节名（不区分大小写）：标题提取时跳过，防止「Abstract」这类
# 被 pymupdf4llm 误判成顶级标题的章节头混进文档标题
# 通用节名词汇（标题几何证据/作者抑制共用）已移至提取层 ocr/textlayer.py
# ，此处导入使用；_is_generic_heading 保留多级编号
# 章节头直接判非标题的文档标题语义。


def _extract_doc_title(pages: list, file_path: str | None = None) -> str:
    """论文标题（管线与缓存重建共用）。

    标题根治：**几何证据优先**——第 1 页字号最大、最靠上的连续行
    就是标题（学术排版铁律，对任何版式成立；PDF metadata 互证），文本启发式
    降为兜底。历史上的两级优先级（首个 # 标题块 / 首个正文块）保留为
    file_path 缺失或几何检测失败时的回退。
    """
    if file_path:
        try:
            from ocr.title_detect import detect_title

            t = detect_title(file_path)
            if t and not damaged(t) and not sanitize.is_standalone_metadata(t):
                return t
        except Exception as e:  # noqa: BLE001 —— 几何检测失败回退文本启发式
            print(f"[title] 几何检测失败，回退文本启发式: {e}")
    if not pages:
        return ""
    first = pages[0]
    # 优先级 1：# 标题块（跳过通用章节名 / 编号章节头）
    for block in first["blocks"]:
        m = re.match(r"^#\s+(.{4,120})$", (block.get("original") or "").strip())
        if not m:
            continue
        text = m.group(1).strip()
        if damaged(text) or _is_generic_heading(text) or sanitize.is_standalone_metadata(text):
            continue
        return text
    # 优先级 2：首页首个正文块（跳过标题块/图片/结构块/通用名）
    for block in first["blocks"]:
        text = (block.get("original") or "").strip()
        if not text or len(text) > 300 or text.startswith("#"):
            continue
        if _PURE_IMAGE.match(text) or not _is_plain(text):
            continue
        if damaged(text) or _is_generic_heading(text) or sanitize.is_standalone_metadata(text):
            continue
        return text
    return ""


def _is_generic_heading(text: str) -> bool:
    """去强调符后比对通用章节名；多级编号章节头（"2.1.2 X"）直接判非标题。"""
    if re.match(r"^\d+(\.\d+)+\s", text.replace("*", "").strip()):
        return True
    norm = text.replace("*", "").replace("_", "").strip()
    norm = norm.rstrip(":：").strip()
    norm = re.sub(r"^\d+(\.\d+)*\s+", "", norm).lower()
    return norm in _GENERIC_HEADINGS


def _norm_title(s: str) -> str:
    """标题比对归一化：只留字母/数字/中日韩，忽略大小写、标点、空白与记号。"""
    return re.sub(r"[^0-9A-Za-z\u4e00-\u9fff]+", "", s).lower()


def _ensure_title_heading(pages: list, doc_title: str) -> None:
    """页 0 标题块矫正：几何证据认定的标题若在首页
    以纯文本块存在（textlayer 降级/拆分历史误伤形态），提升为 "# " 标题块
    ——读者看到的与证据认定的一致。必须在页眉剔除之前调用（裸标题块
    与 doc_title 相同会被 _remove_running_header 当页眉吃掉）。"""
    if not doc_title:
        return
    nt = _norm_title(doc_title)
    if len(nt) < 8:
        return
    for b in pages[0]["blocks"]:
        text = (b.get("original") or "").strip()
        if not text or text.startswith("#"):
            continue
        nb = _norm_title(text)
        if not nb:
            continue
        matched = (
            nb == nt
            or (len(nt) >= 15 and nb.startswith(nt))
            or (len(nb) >= 15 and nt.startswith(nb))
        )
        if matched:
            b["original"] = "# " + text
            print(f"[title] 页0标题块矫正为 heading：{text[:60]!r}")
            return


def _remove_running_header(pages: list, doc_title: str) -> None:
    """剔除与文档标题相同的页眉运行标题块（原地修改，管线与缓存重建共用）。

    真标题块带 "# " 前缀不受影响；比对时去掉 markdown 强调符
    （标题块是 "# **Title**" 而页眉是裸文本）。
    """
    if not doc_title:
        return
    dt_cmp = doc_title.replace("*", "").strip()
    for page in pages:
        page["blocks"] = [
            b
            for b in page["blocks"]
            if (b.get("original") or "").strip().replace("*", "") != dt_cmp
        ]


def _upgrade_cached_page(file_path: str, pno: int, cached: dict, image_dir: str, regions=None) -> dict:
    """仅新任务升级旧页。模型结果保留原有内容和图片，文本层可直接在本地重提。"""
    import pymupdf

    if len(cached["blocks"]) != 1:
        return cached
    try:
        if regions and cached.get("source") == "textlayer":
            md, _ = vlm_parse.local_page(file_path, pno, image_dir, regions)
        elif regions:
            # 原模型页已有图表引用，沿用原文和图片，不重新提交识别或重复插图。
            prep = vlm_parse._prepare(file_path, pno, None, regions)
            md = vlm_parse._finalize_md(prep, cached["blocks"][0]["original"])
        elif cached.get("source") == "textlayer":
            md = extract_pages(file_path, [pno], image_dir)[0]
        else:
            with pymupdf.open(file_path) as pdf:
                lines, gutter, fonts = page_evidence(pdf[pno], pno == 0)
            original = cached["blocks"][0]["original"]
            md = repair_page(original, lines, gutter, dict(fonts.get("headings", [])))
            md = promote_titles(md, [(key, "", level) for key, level in fonts.get("sections", [])])
        if md:
            return {**cached, "blocks": [_single_block(pno, md)]}
    except Exception as exc:
        print(f"[reflow] p{pno+1} 本地升级失败，沿用已缓存的识别结果: {exc}")
    return cached


async def _load_or_run_ocr(file_path: str, pdf_hash: str, config: dict, job: dict) -> list:
    """混合提取 + 页级流式挂载：

    1. 数字页主路线：PaddleOCR-VL 整页结构化解析（快照→遮罩→解析→
       交叉校验，bag<阈值/空输出/API 失败整页回退 textlayer——最坏=现状，
       详见 ocr/vlm_parse.parse_page_verified）；
    2. 扫描页（无文本层）：先挂空占位（保持页序对齐），提取循环结束后
       统一走视觉 OCR（只调这些页），结果原地替换占位；
    3. 逐页挂载渐进呈现：缓存命中毫秒级；VLM 页并发受限（免费档保守值），
       任务一次性创建、按页序 await——首页就绪即挂载，前端页序稳定；
    4. 两类结果统一按页缓存（伪模型名隔离），重跑同一文件秒开。

    关闭 VLM 或未配置密钥时，数字页仍可在本地用已安装的排序模型、
    PDF 文字层及书签提取。扫描页沿用视觉 OCR 路线。
    """
    cache_dir = settings.cache_dir
    vision_model = config.get("model", "")
    profile = ocr_profile(config)

    # 页数探测（毫秒级）
    total_pages = await asyncio.to_thread(count_pages, file_path)
    job["stats"]["ocr_total"] = total_pages
    # 兼容最小 job dict（smoke 工具直调本函数时不带新计数键）
    job["stats"].setdefault("vlm_pages", 0)
    job["stats"].setdefault("vlm_fallback", 0)

    # 渐进挂载：job_pages 与最终结果同一列表，前端轮询即见逐页增长
    job_pages: list = [{"page": i, "blocks": []} for i in range(total_pages)]
    job["pages"] = job_pages
    job["progress"] = 8

    # 旧快照中的图表不能被新版的截图范围覆盖。
    image_dir = os.path.join(cache_dir, "images", pdf_hash[:16], TEXT_LAYER_MODEL)
    os.makedirs(image_dir, exist_ok=True)  # 图表快照的落盘目录（曾漏建致快照全灭）
    pages: list = [None] * total_pages
    vision_pages: list[int] = []

    vlm_cfg = config.get("vlm") or {}
    vlm_enabled = vlm_cfg.get("enabled", True) and bool(config.get("api_key"))
    # 配置键沿用 bag_threshold（历史名），语义=交叉校验查全率阈值
    bag_threshold = float(vlm_cfg.get("bag_threshold", 0.90))
    sem = asyncio.Semaphore(vlm_parse.CONCURRENCY)
    pending: dict[int, asyncio.Task] = {}
    vlm_todo: list[int] = []
    local_todo: dict[int, dict | None] = {}
    data_dir = os.path.dirname(os.path.abspath(cache_dir))
    has_order_model = bool(ordered_model_path(data_dir))

    for i in range(total_pages):
        _check_cancelled(job)
        # 最终产物缓存命中 → 直接挂载（VLM/降级来源随缓存记录，供 stats）
        page_key = ocr_key(pdf_hash, i, TEXT_LAYER_MODEL, profile)
        cached = read_cache(cache_dir, page_key)
        if not (cached and cached.get("blocks")):
            for previous in reversed(_OLD_LAYOUTS):
                old = read_cache(cache_dir, ocr_key(pdf_hash, i, previous, profile))
                if old and old.get("blocks"):
                    break
            if old and old.get("blocks"):
                if has_order_model:
                    local_todo[i] = old
                    continue
                cached = await asyncio.to_thread(_upgrade_cached_page, file_path, i, old, image_dir)
                if cached is not old:
                    write_cache(cache_dir, page_key, cached)
        if cached and cached.get("blocks"):
            pages[i] = {"page": i, "blocks": cached["blocks"]}
            job_pages[i] = pages[i]
            job["stats"]["ocr_cache_hit"] += 1
            if cached.get("source") == "textlayer":
                job["stats"]["vlm_fallback"] += 1
            else:
                job["stats"]["vlm_pages"] += 1
            continue
        # 已识别的扫描页先回填，不再重复渲染或发给版面模型。
        vcached = read_cache(
            cache_dir, ocr_key(pdf_hash, i, vision_model + VISION_CACHE_SUFFIX, profile)
        )
        if vcached and vcached.get("blocks"):
            pages[i] = {"page": i, "blocks": vcached["blocks"]}
            job_pages[i] = pages[i]
            job["stats"]["ocr_cache_hit"] += 1
        elif vlm_enabled:
            vlm_todo.append(i)  # 先收集，provider 就绪后再建任务（见下）
        elif has_order_model:
            local_todo[i] = None
        else:
            md = (await asyncio.to_thread(extract_pages, file_path, [i], image_dir))[0]
            if md:  # 有文本层
                blocks = [_single_block(i, md)]
                write_cache(
                    cache_dir,
                    ocr_key(pdf_hash, i, TEXT_LAYER_MODEL, profile),
                    {"blocks": blocks, "source": "textlayer"},
                )
                pages[i] = {"page": i, "blocks": blocks}
                job_pages[i] = pages[i]
            else:
                vision_pages.append(i)

    # 一篇文献共享一个本地模型进程，数字页和旧页升级按需读取同一份结构。
    # （子进程跑随包 babeldoc 运行时，缓存优先）。必须在建页任务**之前**
    # start——regions 依赖 start 创建的页级 future，早于 start 调用会
    # 恒 None（竞态防复发）。任何失败都只是退回无版面信号行为。
    layout = None
    job["stats"].setdefault("layout_pages", 0)
    if vlm_todo or local_todo:
        layout = LayoutProvider(
            file_path,
            pdf_hash,
            cache_dir,
            data_dir=data_dir,
        )
        try:
            await layout.start(sorted([*vlm_todo, *local_todo]))
        except asyncio.CancelledError:
            await layout.close()
            raise
        except Exception as e:  # noqa: BLE001 —— 版面信号是增强，不是依赖
            print(f"[layout] 版面模型启动失败（降级为无版面信号）: {e}")
            layout = None
        if layout is not None:
            print(
                f"[layout] 版面模型 status={layout.status} "
                f"cached={layout.stats['cached']} model={layout.stats['model']}"
                + (f" reason={layout.fail_reason}" if layout.fail_reason else "")
            )
    for i in vlm_todo:
        # 全部页任务先行创建，第二循环按页序 await（并发由 sem 闸住）
        pending[i] = asyncio.create_task(
            vlm_parse.parse_page_verified(
                file_path,
                i,
                pdf_hash,
                image_dir,
                config,
                cache_dir,
                recall_threshold=bag_threshold,
                sem=sem,
                layout=layout,
            )
        )

    # 按页序等待 VLM 任务：首页就绪即挂载（页级流式），失败传播前先取消
    # 其余任务（防孤儿任务与「exception never retrieved」噪音）
    try:
        for i in range(total_pages):
            _check_cancelled(job)
            if i in local_todo:
                regions = await layout.regions(i) if layout is not None else None
                old = local_todo[i]
                if old is not None:
                    upgraded = await asyncio.to_thread(
                        _upgrade_cached_page, file_path, i, old, image_dir, regions
                    )
                    if upgraded is not old:
                        write_cache(cache_dir, ocr_key(pdf_hash, i, TEXT_LAYER_MODEL, profile), upgraded)
                    job["stats"]["ocr_cache_hit"] += 1
                    counter = "vlm_fallback" if old.get("source") == "textlayer" else "vlm_pages"
                    job["stats"][counter] += 1
                    pages[i] = {"page": i, "blocks": upgraded["blocks"]}
                else:
                    md, prep = await asyncio.to_thread(vlm_parse.local_page, file_path, i, image_dir, regions)
                    if md and (len(md) >= MIN_TEXT_CHARS or prep["refs"]):
                        blocks = [_single_block(i, md)]
                        write_cache(cache_dir, ocr_key(pdf_hash, i, TEXT_LAYER_MODEL, profile),
                                    {"blocks": blocks, "source": "textlayer"})
                        pages[i] = {"page": i, "blocks": blocks}
                    else:
                        vision_pages.append(i)
                if pages[i] is not None:
                    job_pages[i] = pages[i]
            if pages[i] is not None or i not in pending:
                job["progress"] = 8 + int((i + 1) / total_pages * 22)
                continue
            res = await pending[i]
            if res.get("scanned"):
                vision_pages.append(i)  # 保持占位，循环后分批做视觉 OCR
            else:
                blocks = [_single_block(i, res["md"] or "")]
                write_cache(
                    cache_dir,
                    ocr_key(pdf_hash, i, TEXT_LAYER_MODEL, profile),
                    {"blocks": blocks, "source": res["source"], "bag": res.get("bag")},
                )
                if res["source"] == "vlm":
                    job["stats"]["vlm_pages"] += 1
                else:
                    job["stats"]["vlm_fallback"] += 1
                    print(
                        f"[vlm] p{i + 1}: 交叉校验降级文本层 "
                        f"reason={res.get('fallback_reason')} bag={res.get('bag')}"
                    )
                pages[i] = {"page": i, "blocks": blocks}
                job_pages[i] = pages[i]
            job["progress"] = 8 + int((i + 1) / total_pages * 22)
    except (asyncio.CancelledError, Exception):
        for t in pending.values():
            t.cancel()
        await asyncio.gather(*pending.values(), return_exceptions=True)
        raise
    finally:
        if layout is not None:
            job["stats"]["layout_pages"] = layout.stats["used"]
            job["stats"]["layout_status"] = layout.status
            await layout.close()

    # 按并发上限分批渲染并落盘，中断后保留整批已完成页，避免整本扫描件 PNG 常驻内存。
    for start in range(0, len(vision_pages), OCR_CONCURRENCY):
        _check_cancelled(job)
        vis = await call_ocr(
            file_path, config, only_pages=vision_pages[start : start + OCR_CONCURRENCY],
            page_image_dir=image_dir,
        )
        for p in vis:
            pages[p["page"]] = p
            job_pages[p["page"]] = p  # 占位时序即页序，索引对齐
            write_cache(
                cache_dir,
                ocr_key(pdf_hash, p["page"], vision_model + VISION_CACHE_SUFFIX, profile),
                {"blocks": p["blocks"]},
            )

    result = [p for p in pages if p is not None]
    if not result:
        raise ValueError("PDF 未解析出任何页面内容")
    return result


def _restore_standalone_metadata(block: dict, t_cfg: dict, *, legacy: bool = False) -> bool:
    """独立地址不参加翻译和重试，已有译文仍按原缓存键保留。"""
    original = block["original"]
    if not sanitize.is_standalone_metadata(original):
        return False
    cached = read_cache(settings.cache_dir, block_key(original, t_cfg, legacy=legacy))
    translated = (cached or {}).get("translated") or ""
    if translated.strip():
        block["translated"] = translated
    else:
        block["keep_original"] = True
    return True


async def _process_pipeline(
    file_path: str, job_id: str, pdf_hash: str, display_name: str | None = None
):
    job = _jobs[job_id]
    stats = job["stats"]
    job["_task"] = asyncio.current_task()
    fig_jobs: list[tuple] = []
    text_blocks: list[dict] = []
    try:
        _check_cancelled(job)
        ocr_cfg, translate_cfg = job["_configs"]

        # ---- 阶段 1：OCR（0% ~ 30%）----
        job["progress"] = 5
        pages = await _load_or_run_ocr(file_path, pdf_hash, ocr_cfg, job)
        _check_cancelled(job)
        # 把每页「整块 markdown」切成段/句级 block（对照粒度，见决策），
        # 切块发生在 OCR 缓存读取之后，因此不动 OCR 缓存粒度。
        pages = [_split_page(p) for p in pages]
        # 论文标题（几何证据优先，文本启发式兜底）提前到合并前提取：页眉运行
        # 标题剔除必须发生在合并之前，防止裸标题行被当成续段合并目标误接
        doc_title = _extract_doc_title(pages, file_path)
        # 页0标题块矫正（提升为 # heading）必须在页眉剔除之前
        _ensure_title_heading(pages, doc_title)
        # 页眉运行标题（ACM/期刊版式每页重复的裸标题行，每页
        # 一块、还被模型回声成"假译文"）：与文档标题相同的块剔除。
        # 真标题块带 "# " 前缀不受影响；比对时去掉 markdown 强调符
        # （标题块是 "# **Title**" 而页眉是裸文本）
        _remove_running_header(pages, doc_title)
        await asyncio.to_thread(guard_pages, pages, file_path, _guard_dir(pdf_hash))
        if pages and pages[0].get("layout_guard", {}).get("reason") == "order":
            doc_title = ""
        stats["guarded_blocks"] = sum(p.get("layout_guard", {}).get("count", 0) for p in pages)
        stats["guarded_pages"] = sum("layout_guard" in p for p in pages)
        # 跨页段落合并：紧跟模式不再把跨页同段显示成两块残文
        pages = _merge_cross_page(pages)
        # 原版对照模式：为每个最终块标注页面坐标 bbox，
        # 前端 pdfjs 原版渲染后按坐标叠加高亮/译文浮层。前缀匹配失败
        # （公式碎块/图内文字/扫描页）→ None，只是不高亮，不损失内容。
        try:
            from pipeline.layout import attach_block_bboxes

            await asyncio.to_thread(attach_block_bboxes, file_path, pages)
        except Exception as e:  # 原版模式是增值能力，绝不阻断主链路
            print(f"[layout] bbox 标注失败（原版模式降级为无坐标）: {e}")
        job["progress"] = 30

        # ---- 阶段 2：翻译（30% ~ 100%）----
        _check_cancelled(job)
        auth = TranslationAuthGuard()
        t_cfg = dict(translate_cfg, _auth_guard=auth)
        target_lang = t_cfg.get("target_language", "en")
        source_lang = t_cfg.get("source_language", "zh")
        # 论文标题随术语表一起注入提示词（合并前已提取）
        if doc_title:
            t_cfg["doc_title"] = doc_title

        # 先收集所有需要翻译的 block（跳过空白、纯图片与已缓存的）
        # 元组第 4 位 = 该块所处的当前小节标题（注入系统
        # 提示词做术语消歧的近端语境，随块顺序滚动更新）
        pending: list[tuple] = []  # (page, block, cache_key, section)
        cur_section = ""
        for page in pages:
            for block in page["blocks"]:
                original = (block.get("original") or "").strip()
                # 数学字母区规范化：𝒩→N、𝑥→x，翻译模型与
                # 公式保护都不再被怪字符干扰；在缓存键计算前做，全文管线
                # 与单块重翻键一致。改动会使旧缓存自然失效重翻（期望行为）
                original = sanitize.normalize_math_letters(original)
                block["original"] = original
                if not original or block.get("layout_issue"):
                    block["translated"] = ""
                    if original.startswith("#"):
                        cur_section = ""
                    continue
                if _restore_standalone_metadata(block, t_cfg):
                    continue
                if original.startswith("#"):
                    cur_section = original.lstrip("#").strip()[:80]
                if _PURE_IMAGE.match(original):
                    # 图表块：译文=原图（图表不做翻译）。
                    # 译制图功能默认关闭（FIGURE_TRANSLATION_ENABLED），开启时
                    # 走"译制图"管线并并发调度（串行 await 曾把进度堵在 30%）。
                    block["translated"] = original
                    if FIGURE_TRANSLATION_ENABLED:
                        key = block_key(original, t_cfg)
                        cached = read_cache(settings.cache_dir, key)
                        if cached and cached.get("translated"):
                            block["translated"] = cached["translated"]
                            stats["tr_cache_hit"] += 1
                            stats["tr_total"] += 1
                        else:
                            stats["tr_total"] += 1
                            fig_jobs.append(
                                (
                                    block,
                                    key,
                                    asyncio.create_task(
                                        _translate_figure_block(
                                            original, file_path, t_cfg
                                        )
                                    ),
                                )
                            )
                    continue
                # 公式密集块：数学碎片翻译毫无意义，译文=原文。
                # formula_hint 标记（前端出「式」按钮按需 OCR 识别 LaTeX）；
                # 识别过的块直接回填 LaTeX
                if sanitize.is_formula_block(original):
                    block["translated"] = original
                    block["formula_hint"] = True
                    bbox = block.get("bbox")
                    if bbox:
                        from ocr.formula import load_cached_formula

                        cached_latex = load_cached_formula(
                            pdf_hash,
                            page["page"],
                            bbox,
                            ocr_cfg,
                            settings.cache_dir,
                        )
                        if cached_latex:
                            block["translated"] = cached_latex
                    continue
                # 数学密集混合块：散文+行内公式，行内数学在
                # 提取层已拍平（◆/𝑥/_x_^），照常翻译救不回结构——只打标，
                # 前端出「式」按钮走视觉重识别，识别结果替换原文后自动重译
                if sanitize.has_heavy_math(original):
                    block["formula_hint"] = True
                    block["math_mixed"] = True
                text_blocks.append(block)
                key = block_key(original, t_cfg)
                cached = read_cache(settings.cache_dir, key)
                if (
                    cached
                    and cached.get("translated")
                    # 历史缓存中的回声条目视为未翻译：重新走翻译+补翻，
                    # 避免英文原文被当译文常年展示
                    and not sanitize.is_echo(
                        original, cached["translated"], target_lang
                    )
                    # 融合条目（批量翻译时整批译文塞进单段）同样重翻：
                    # 标题块译文曾带摘要/引言/方法全文
                    and not sanitize.is_fused_translation(
                        original, cached["translated"]
                    )
                ):
                    block["translated"] = cached["translated"]
                    stats["tr_cache_hit"] += 1
                    stats["tr_total"] += 1
                else:
                    pending.append((page, block, key, cur_section))
                    stats["tr_total"] += 1

        total = max(len(pending), 1)
        done = 0
        # 并发按块组计，每组至多 10 段。
        sem = asyncio.Semaphore(MAX_CONCURRENCY)

        # 提前挂载 pages：block 对象是引用，翻译过程中前端轮询即可渐进看到已完成的译文
        job["pages"] = pages

        # 全文命中时也跳过自动术语提取，避免重跑已完成任务重复请求。
        auto = {}
        if pending:
            from translate.glossary import build_glossary

            auto = await build_glossary(pages, t_cfg, settings.cache_dir, pdf_hash)
            _check_cancelled(job)
            # 术语提取对一般异常会降级为直译，凭据错误则直接停止。
            auth.check()
        t_cfg["glossary"] = merge_glossary(auto, t_cfg.get("terms"))

        async def _translate_chunk(chunk: list[tuple], advance: bool = True):
            nonlocal done
            async with sem:
                _check_cancelled(job)
                texts = [b["original"] for _, b, _, _ in chunk]
                # 小节语境注入：取块组内最靠后的非空小节
                # （最接近本批结尾的阅读位置）；浅拷贝配置避免并发污染
                section = next(
                    (s for _, _, _, s in reversed(chunk) if s), ""
                )
                cfg = dict(t_cfg, section=section) if section else t_cfg
                # 公式保护：LaTeX 定界式 + 数学碎片 token 占位后
                # 送翻（正文照常翻译），译文回来再原样还原
                protected = [sanitize.protect_formulas(t) for t in texts]
                try:
                    outs = await translate_batch(
                        [p for p, _ in protected],
                        source_lang,
                        target_lang,
                        cfg,
                    )
                    if len(outs) != len(texts):
                        raise ValueError(
                            f"译文数量不匹配: 期望 {len(texts)} 得到 {len(outs)}"
                        )
                except TranslationAuthError:
                    raise
                except Exception:
                    # 批量失败：逐条回退，宁可慢不可丢
                    outs = []
                    for p, _restore in protected:
                        _check_cancelled(job)
                        try:
                            outs.append(
                                await translate_text(
                                    p, source_lang, target_lang, cfg
                                )
                            )
                        except TranslationAuthError:
                            raise
                        except Exception as e:
                            print(f"[translate] 单段翻译失败: {e}")
                            outs.append("")
                for (_, block, key, _s), (p, restore), translated in zip(
                    chunk, protected, outs
                ):
                    block["translated"] = sanitize.strip_stray_emphasis(
                        restore(
                            sanitize.strip_prompt_echo(
                                translated or "", t_cfg.get("doc_title")
                            )
                        )
                    )
                    # 回声（模型原样照抄原文）不落缓存：否则下轮缓存命中
                    # 直接展示英文原文当译文，且永远绕过补翻（
                    # 参考文献整节回声落缓存）
                    # 融合译文同样不落缓存：标题块吞正文的单段膨胀形态
                    # 曾落缓存，此后每轮命中每轮展示（ToG 摘要实测
                    # 晚）
                    _orig = block.get("original") or ""
                    if block["translated"].strip() and not sanitize.is_echo(
                        _orig,
                        block["translated"],
                        target_lang,
                    ) and not sanitize.is_fused_translation(
                        _orig,
                        block["translated"],
                    ):
                        write_cache(settings.cache_dir, key, {"translated": block["translated"]})
                    if advance:
                        done += 1
                        # 钳制在 99：补翻等后置阶段不应把进度顶过 100
                        # （实测"进度条卡出 100% 还在加"——补翻轮复用
                        # 本函数把 done 二次累加所致）
                        job["progress"] = min(
                            99, 30 + int(done / total * 70)
                        )

        chunks = [
            pending[i : i + 10] for i in range(0, len(pending), 10)
        ]

        # 等本轮所有批次收尾后再补翻，防止首个异常导致同一段并行重试。
        await _run_translation_group(auth, _translate_chunk, ((c,) for c in chunks))
        _check_cancelled(job)

        # 失败块补翻一轮（用户截图反馈"待翻译…"残留）：瞬时故障（限流/
        # 网络抖动）导致的空译文，重试一次即可恢复；仍失败保持留空不阻塞。
        # 回声块（DualR 实测 29 个）同样补翻：模型原样返回原文（参考文献/
        # 表题等），用户看到英文即"没翻译"——清空译文后与新提示词重翻。
        # 融合块（ToG 实测：标题块吞正文单段膨胀）一并清空补翻。
        def _needs_retry(block: dict) -> bool:
            orig = block.get("original") or ""
            trans = block.get("translated") or ""
            return (
                not trans.strip()
                or sanitize.is_echo(orig, trans, target_lang)
                or sanitize.is_fused_translation(orig, trans)
            )

        retry = [
            (page, block, key, section)
            for page, block, key, section in pending
            if _needs_retry(block)
        ]
        for _, block, _, _ in retry:
            orig = block.get("original") or ""
            trans = block.get("translated") or ""
            if sanitize.is_echo(orig, trans, target_lang) or sanitize.is_fused_translation(orig, trans):
                block["translated"] = ""  # 清空回声/融合，让补翻重写并回写缓存
        if retry:
            print(
                f"[translate] {len(retry)} 个块译文为空/回声，补翻一轮"
            )
            retry_chunks = [retry[i : i + 10] for i in range(0, len(retry), 10)]
            # advance=False：补翻不重复计入进度。
            await _run_translation_group(
                auth, _translate_chunk, ((c, False) for c in retry_chunks)
            )
            _check_cancelled(job)
            for _, block, _, _ in retry:
                if _needs_retry(block):
                    block["translated"] = ""

        # 译制图任务收尾：与文本翻译并发执行，文本翻完这里等它们落盘。
        # 任何一个失败只影响那一张图（block 停留在回退原图），不阻断。
        if fig_jobs:
            print(f"[figure] 等待 {len(fig_jobs)} 张译制图生成…")
            fig_outs = await asyncio.gather(
                *[t for _, _, t in fig_jobs], return_exceptions=True
            )
            for (block, key), out in zip(fig_jobs, fig_outs):
                if isinstance(out, str) and out:
                    block["translated"] = out
                    write_cache(settings.cache_dir, key, {"translated": out})
                elif isinstance(out, Exception):
                    print(f"[figure] 译制图任务失败（回退原图）: {out}")

        # 公式自动后处理：文本翻译完成后
        # 对 formula_hint 块自动跑视觉识别——纯公式块结果直接进译文位；数学
        # 密集混合块识别结果（英文正文+$..$）替换原文并自动单块重译。识别按
        # 内容寻址缓存幂等（重跑零成本）；失败块保留现状，可手动「式」重试。
        fx_targets = [
            (page, block)
            for page in pages
            for block in page["blocks"]
            if block.get("formula_hint")
            and (block.get("bboxes") or block.get("bbox"))
        ]
        if fx_targets:
            print(f"[formula] 公式后处理：{len(fx_targets)} 个公式块")
            from ocr.formula import recognize_block_formula

            fx_sem = asyncio.Semaphore(2)

            async def _fx_one(page: dict, block: dict) -> None:
                async with fx_sem:
                    segs = block.get("bboxes") or [
                        {"page": page["page"], "bbox": block["bbox"]}
                    ]
                    parts: list[str] = []
                    for seg in segs:
                        _check_cancelled(job)
                        try:
                            r = await recognize_block_formula(
                                file_path,
                                pdf_hash,
                                seg["page"],
                                seg["bbox"],
                                ocr_cfg,
                                settings.cache_dir,
                            )
                            parts.append(r["latex"].strip())
                        except Exception as e:
                            print(f"[formula] 段识别失败（块保留原状）: {e}")
                            return
                    md = "\n\n".join(p for p in parts if p)
                    if not md or damaged(md):
                        return
                    # 混合块判定与前端同阈值：识别结果含足量正文 → 重译
                    words = len(re.findall(r"[A-Za-z]{2,}", md))
                    if words < 10:
                        block["translated"] = md
                        return
                    _check_cancelled(job)
                    key = block_key(md, t_cfg)
                    cached = read_cache(settings.cache_dir, key)
                    if cached and not _needs_retry({"original": md, **cached}):
                        block.update(original=md, translated=cached["translated"])
                        return
                    protected_md, restore_md = sanitize.protect_formulas(md)
                    try:
                        translated = await translate_text(
                            protected_md, source_lang, target_lang, t_cfg
                        )
                        translated = sanitize.strip_stray_emphasis(
                            restore_md(
                                sanitize.strip_prompt_echo(
                                    translated or "", t_cfg.get("doc_title")
                                )
                            )
                        )
                        if not _needs_retry({"original": md, "translated": translated}):
                            block.update(original=md, translated=translated)
                            write_cache(settings.cache_dir, key, {"translated": translated})
                    except TranslationAuthError:
                        raise
                    except Exception as e:
                        print(f"[formula] 混合块重译失败（保留原段落）: {e}")

            await _run_translation_group(auth, _fx_one, fx_targets)

        _check_cancelled(job)
        # 仅统计需翻译的正文，图表、纯公式保留原样不算译文。
        stats["tr_failed"] = sum(_needs_retry(block) for block in text_blocks)
        stats["tr_success"] = len(text_blocks) - stats["tr_failed"]
        if text_blocks and not stats["tr_success"]:
            raise ValueError(
                f"全部 {len(text_blocks)} 个段落翻译失败，请检查翻译服务、模型和 API Key 后重试"
            )
        version = make_version(t_cfg, stats, ocr_cfg)
        await asyncio.to_thread(
            write_snapshot, settings.cache_dir, pdf_hash, version["id"],
            {"doc_title": doc_title, "pages": pages, "terms": t_cfg.get("terms") or {}},
        )
        # 快照持久化后再切换活动版本。重新读取最新索引，保留翻译期间的改名和归档。
        _check_cancelled(job)
        previous = docs_index.get_doc(settings.data_dir, pdf_hash[:16]) or {}
        previous.pop("reader", None)  # 完成重排后可直接打开该版本
        previous.pop("pending_profile", None)
        history = [
            v for v in previous.get("translation_versions", []) if v["id"] != version["id"]
        ]
        docs_index.upsert_doc(
            settings.data_dir,
            {
                **previous,
                "doc_id": pdf_hash[:16],
                "doc_title": doc_title,
                "title": previous.get("title") or os.path.splitext(
                    os.path.basename(display_name or file_path)
                )[0],
                "file_path": os.path.abspath(file_path),
                "pdf_hash": pdf_hash,
                "page_count": len(pages),
                "file_mtime": int(os.path.getmtime(file_path)),
                "status": "done",
                "last_completed_job": job_id,
                "translated_at": version["translated_at"],
                "tr_failed": stats["tr_failed"],
                "translation_versions": [version, *history],
                "active_version": version["id"],
            },
        )
        job.update(pages=pages, status="done", progress=100, active_version=version["id"])
    except asyncio.CancelledError:
        job.update(status="failed", error="已取消")
        if not job.get("_cancel"):
            _record_stopped(job, "interrupted")
            raise
    except Exception as e:
        job["status"] = "failed"
        job["error"] = str(e)
        if isinstance(e, TranslationAuthError):
            stats["tr_success"] = sum(
                bool((b.get("translated") or "").strip()) for b in text_blocks
            )
            stats["tr_failed"] = len(text_blocks) - stats["tr_success"]
        if not job.get("_cancel"):
            _record_stopped(job, "failed")
    finally:
        job["finished_at"] = time.time()
        job.pop("_configs", None)
        job.pop("_task", None)
        if fig_jobs:
            for _, _, task in fig_jobs:
                task.cancel()
            await asyncio.gather(*(t for _, _, t in fig_jobs), return_exceptions=True)


async def open_cached_doc(
    pdf_hash: str, page_count: int, file_path: str, version: dict | None = None
) -> dict:
    """从缓存重建已翻译文档（主页点卡片秒开）。

    - 优先读取指定版本或最近成功版本的整篇快照，不依赖当前模型；
    - 旧文献回退到页级 OCR 缓存和段落译文缓存，不发任何翻译 API 请求；
    - 重建链路与管线同构：切块 → 标题提取/页眉剔除 → 跨页合并；
    - 个别页缓存缺失保留空占位（保持页序）；整篇提取缓存全缺时抛
      ValueError（端点转 404，引导重新翻译）；
    - 源文件存在时附坐标标注（原版模式可用）；缺失时跳过（对照/紧跟
      纯缓存 markdown 可用，原版模式由前端禁用）。

    返回 {pages, file_exists, doc_title}。
    """
    cache_dir = settings.cache_dir
    file_exists = bool(file_path) and os.path.isfile(file_path)
    pending_profile = None
    if version is None:
        doc = docs_index.get_doc(settings.data_dir, pdf_hash[:16]) or {}
        pending_profile = doc.get("pending_profile")
        versions = doc.get("translation_versions") or []
        if versions:
            version = next(
                (v for v in versions if v["id"] == doc.get("active_version")), versions[0]
            )
    if version:
        snapshot = await asyncio.to_thread(read_snapshot, cache_dir, pdf_hash, version["id"])
        if snapshot:
            from pipeline.saved_layout import prepare_reading

            await asyncio.to_thread(
                prepare_reading, snapshot["pages"], file_path, pdf_hash, cache_dir,
                version, settings.translate_config,
            )
            # 旧快照缺少保留原文标记。只修正本次阅读结果，不写回历史版本。
            for page in snapshot["pages"]:
                for block in page.get("blocks", []):
                    if not (block.get("translated") or "").strip() and sanitize.is_standalone_metadata(
                        block.get("original") or ""
                    ):
                        block["keep_original"] = True
            return {
                "pages": snapshot["pages"],
                "file_exists": file_exists,
                "doc_title": snapshot.get("doc_title", ""),
                "active_version": version["id"],
            }
        if version.get("term_count"):
            # 术语明细随快照保存，缺失时禁止把另一套词表的旧译文误作当前版本。
            raise ValueError("该术语版本的译文快照已失效，请重新翻译")

    # 只在回读历史文献时使用无来源的旧键，实际新建任务不会取用这些缓存。
    profile = version or pending_profile or {}
    legacy = not profile.get("service_id")
    ocr_scope = profile.get("ocr_profile", "")
    vision_model = profile.get("ocr_model", settings.ocr_config.get("model", ""))
    t_cfg = profile or settings.translate_config
    if not version and pending_profile and pending_profile.get("term_count"):
        current = translation_profile(
            settings.translate_config, settings.ocr_config,
            legacy_layout=not pending_profile.get("reflow_version"),
            reflow_version=pending_profile.get("reflow_version"),
        )
        if current["id"] != pending_profile["id"]:
            raise ValueError("未完成任务的术语或服务已变更，请恢复设置后继续或重新翻译")
        t_cfg = settings.translate_config

    pages: list = []
    # 旧文献缺快照时优先用旧分段回填译文。打开已存文献从不升级或请求 OCR。
    legacy_pages = set()
    layouts = ((profile["reflow_version"],) if profile.get("reflow_version")
               else (*_OLD_LAYOUTS, TEXT_LAYER_MODEL))
    for i in range(max(0, page_count)):
        for layout_version in layouts:
            cached = read_cache(cache_dir, ocr_key(pdf_hash, i, layout_version, ocr_scope))
            if cached and cached.get("blocks"):
                break
        if cached and cached.get("blocks"):
            pages.append({"page": i, "blocks": cached["blocks"]})
            if layout_version == _LEGACY_LAYOUT:
                legacy_pages.add(i)
            continue
        vcached = read_cache(
            cache_dir, ocr_key(pdf_hash, i, vision_model + VISION_CACHE_SUFFIX, ocr_scope)
        )
        if vcached and vcached.get("blocks"):
            pages.append({"page": i, "blocks": vcached["blocks"]})
            if not profile.get("reflow_version"):
                legacy_pages.add(i)
        else:
            pages.append({"page": i, "blocks": []})
    if not any(p["blocks"] for p in pages):
        raise ValueError("该文档的提取缓存已不存在，请重新翻译")

    pages = [_split_page(p, legacy_layout=p["page"] in legacy_pages) for p in pages]
    doc_title = _extract_doc_title(pages, file_path)
    _ensure_title_heading(pages, doc_title)
    _remove_running_header(pages, doc_title)
    if profile.get("reflow_version") == TEXT_LAYER_MODEL:
        await asyncio.to_thread(guard_pages, pages, file_path, _guard_dir(pdf_hash))
    pages = _merge_cross_page(pages)

    # 公式缓存按 bbox 寻址，需先恢复坐标，再查对应历史版本的 OCR 缓存。
    if file_exists:
        try:
            from pipeline.layout import attach_block_bboxes

            await asyncio.to_thread(attach_block_bboxes, file_path, pages)
        except Exception as e:  # 原版模式是增值能力，绝不阻断重开
            print(f"[docs_open] bbox 标注失败（原版模式降级为无坐标）: {e}")

    for page in pages:
        for block in page["blocks"]:
            original = sanitize.normalize_math_letters(
                (block.get("original") or "").strip()
            )
            block["original"] = original
            if not original or block.get("layout_issue"):
                block["translated"] = ""
                continue
            if _restore_standalone_metadata(block, t_cfg, legacy=legacy):
                continue
            if _PURE_IMAGE.match(original):
                block["translated"] = original  # 图表块：译文=原图快照
                continue
            if sanitize.is_formula_block(original):
                block["translated"] = original
                block["formula_hint"] = True
                bbox = block.get("bbox")
                if bbox:
                    from ocr.formula import load_cached_formula

                    cached_latex = load_cached_formula(
                        pdf_hash, page["page"], bbox, {"model": vision_model}, cache_dir,
                        profile=ocr_scope,
                    )
                    if cached_latex:
                        block["translated"] = cached_latex
                continue
            key = block_key(original, t_cfg, legacy=legacy)
            cached = read_cache(cache_dir, key)
            block["translated"] = (cached or {}).get("translated", "")

    from pipeline.saved_layout import prepare_reading

    await asyncio.to_thread(
        prepare_reading, pages, file_path, pdf_hash, cache_dir, version or {}, settings.translate_config,
    )
    return {
        "pages": pages, "file_exists": file_exists, "doc_title": doc_title,
        "active_version": (version or {}).get("id"),
    }


async def get_pipeline_status(job_id: str) -> dict:
    job = _jobs.get(job_id)
    if not job:
        return {
            "job_id": job_id,
            "status": "unknown",
            "progress": 0,
            "pages": [],
            "error": None,
        }
    return {
        "job_id": job_id,
        "status": job["status"],
        "progress": job["progress"],
        "pages": job.get("pages", []),
        "error": job.get("error"),
        "stats": job.get("stats"),
        "active_version": job.get("active_version"),
    }
