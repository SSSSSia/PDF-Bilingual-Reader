"""本地重排与精读。仅对用户选择的页做分析，绝不写入译文、任务或持久图片缓存。"""
import asyncio
import base64
from collections import Counter, OrderedDict
from copy import deepcopy
import logging
import os
import re
import tempfile
import unicodedata

import pymupdf

from cache.file_cache import ocr_key, read_cache, text_hash
from ocr import layout_model, vlm_parse
from ocr.reflow import physical_text_boxes, relative_boxes
from ocr.textlayer import MIN_TEXT_CHARS
from pipeline.layout import attach_block_bboxes
from pipeline.processor import _BLOCK_TERMINAL, _merge_cross_page, _split_page
from pipeline.study_excerpts import find_excerpts, use_excerpts
from pipeline.study_navigation import pdf_unicode, selectable_lines
from pipeline.versions import block_key, read_snapshot
from translate import sanitize


def _plain_text(md: str) -> str:
    # 精读显示纯文本。先隔离公式，避免 Markdown 把两个下标之间的文字当成斜体。
    parts = re.split(r"(\\\(.+?\\\))", md, flags=re.S)
    for i, text in enumerate(parts):
        if i % 2:
            value = re.sub(r"\\(?:mathrm|mathcal)\{([a-zA-Z]+)\}", r"\1", text[2:-2])
            value = value.replace(r"\{", "{").replace(r"\}", "}")
            if "\\" not in value:
                parts[i] = re.sub(r"([_^])\{([A-Za-z0-9])\}", r"\1\2", value)
            continue
        text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
        text = re.sub(r"(?<!\w)_([^\n_]+)_(?!\w)", r"\1", text)
        text = re.sub(r"(?<!\w)\*\*([^\n*]+)\*\*(?!\w)", r"\1", text)
        parts[i] = text.replace(r"\#", "#")
    return " ".join("".join(parts).split())


def selection_key(text: str, cfg: dict) -> str:
    """精读与划词使用同一条缓存。服务、模型、语向和术语均参与构键。"""
    return text_hash("selection:v1:" + block_key(sanitize.normalize_math_letters(text), cfg))


def _saved_text(value) -> str:
    if not isinstance(value, str) or value.lstrip().startswith("!["):
        return ""
    return _plain_text(re.sub(r"^#{1,6}\s+", "", value.strip()))


def _version_matches(doc, version_id, cache_dir, pages):
    pdf_hash = doc.get("pdf_hash")
    matched = {p: {} for p in pages}
    if version_id and pdf_hash and any(
        isinstance(v, dict) and v.get("id") == version_id for v in doc.get("translation_versions") or []
    ):
        data = read_snapshot(cache_dir, pdf_hash, version_id)
        for pg in (data or {}).get("pages", []):
            if not isinstance(pg, dict) or pg.get("page") not in matched:
                continue
            by_text = matched[pg["page"]]
            for item in pg.get("blocks") or []:
                if not isinstance(item, dict):
                    continue
                key = unicodedata.normalize("NFC", _saved_text(item.get("original")))
                if key:
                    by_text[key] = None if key in by_text else item
    return matched


def _annotate_blocks(blocks, matched, cache_dir, cfg):
    """仅做同页双向唯一的全文匹配，不按段号、模糊前缀或相似度猜测译文。"""
    blocks = [b for b in blocks if b["text"] and not b.get("figure")]
    counts = Counter(unicodedata.normalize("NFC", b["text"]) for b in blocks)
    for b in blocks:
        text = b["text"]
        key = unicodedata.normalize("NFC", text)
        if counts[key] > 1:
            b["ambiguous"] = True
        item = matched.get(key) if counts[key] == 1 and not b.get("ambiguous") else None
        if item:
            if isinstance(item.get("block_id"), int) and item["block_id"] >= 0:
                b["match_id"] = item["block_id"]
            translated = _saved_text(item.get("translated"))
            if translated:
                b.update(translation=translated, translation_source="version")
                continue
        # 对照 PDF 没有段落快照。用户主动翻译过相同文字时仍可离线回读。
        if len(text) <= 2000:
            cached = read_cache(cache_dir, selection_key(text, cfg))
            translated = cached.get("translated") if isinstance(cached, dict) else None
            if isinstance(translated, str) and translated.strip():
                b.update(translation=translated.strip(), translation_source="selection")


def _vertical(box, rotation):
    """标注与原页截图同向，判断段落是否靠近页边时转回 PDF 文字层的方向。"""
    x0, y0, x1, y1 = box
    if rotation == 90:
        return 1 - x1, 1 - x0
    if rotation == 180:
        return 1 - y1, 1 - y0
    if rotation == 270:
        return x0, x1
    return y0, y1


def _edge(page: dict, *, tail: bool):
    if not page["blocks"]:
        return None
    block = page["blocks"][-1 if tail else 0]
    if (not block["boxes"] or block["level"] or block["figure"] or block.get("ambiguous")
            or block.get("translation") or block.get("match_id") is not None):
        return None
    text = block["text"]
    if ("\ufffd" in text or re.match(r"^(?:[-*+•]\s|\[\d+\]|\d+[.)]\s|`|~~~|\\\[|\$|\|)", text)
            or len(re.findall(r"[^\W\d_]+", text)) < 2 or (tail and text.endswith(_BLOCK_TERMINAL))):
        return None
    heights = [_vertical(box, page.get("rotation", 0)) for box in block["boxes"]]
    # 两页交界处需分别有落在下部和上部的行，保守放弃页面中间的断句。
    if tail and max(end for _, end in heights) < .6:
        return None
    if not tail and min(start for start, _ in heights) > .4:
        return None
    return block


def study_join(previous: dict, following: dict) -> dict | None:
    """只连接紧邻两页的末段与首段，保留两边原块供逐页核对。"""
    if following["page"] != previous["page"] + 1:
        return None
    a, b = _edge(previous, tail=True), _edge(following, tail=False)
    if not a or not b:
        return None
    left, right = a["text"], b["text"]
    # 复用全文管线的句尾、断词和结构边界规则，仅在副本上判断，不可跨越图表或标题。
    pair = _merge_cross_page([
        {"page": previous["page"], "blocks": [{"original": left}]},
        {"page": following["page"], "blocks": [{"original": right}]},
    ])
    if pair[1]["blocks"]:
        return None
    merged = pair[0]["blocks"][0]["original"]
    if any(block["text"] == merged for block in previous["blocks"]):
        return None
    return {"page": previous["page"], "index": len(previous["blocks"])-1,
            "left": left, "right": right, "text": merged}


def attach_study(result: dict, doc: dict, version_id: str | None, cache_dir: str, cfg: dict,
                 join_with: int | None = None, data_dir: str = ""):
    """相邻页只使用已在本机的区域数据。不重复推理、渲染或保存相邻页的正文。"""
    page = result["page"]
    pages = (page,) if join_with is None else (page, join_with)
    matched = _version_matches(doc, version_id, cache_dir, pages)
    cfg = {"source_language": "en", "target_language": "zh", **cfg}
    def prepare(pg):
        _annotate_blocks(pg["blocks"], matched[pg["page"]], cache_dir, cfg)
        use_excerpts(pg["blocks"], pg.pop("_excerpts", []))

    prepare(result)
    if join_with is None or not _edge(result, tail=join_with > page):
        return
    try:
        path = doc["file_path"]
        regions, _ = _cached_regions(path, doc.get("pdf_hash", ""), join_with, cache_dir, data_dir)
        neighbor = preview_page(path, join_with, regions, render=False, study=True)
        prepare(neighbor)
        before, after = (neighbor, result) if join_with < page else (result, neighbor)
        joint = study_join(before, after)
        if joint:
            _annotate_blocks([joint], matched[before["page"]], cache_dir, cfg)
            result["join"] = joint
    except Exception:
        logging.getLogger(__name__).warning("相邻页无法核对，保留独立段落，页码 %s", join_with, exc_info=True)


# 最近翻看的少量页面仅记住版面坐标，避免每次回翻都重新启动本地推理进程。
_recent_regions = OrderedDict()
_MAX_RECENT = 12


def _signature(path: str):
    stat = os.stat(path)
    return os.path.abspath(path), stat.st_mtime_ns, stat.st_size


def _cached_regions(path: str, pdf_hash: str, pno: int, cache_dir: str, data_dir: str):
    model = layout_model.ordered_model_path(data_dir)
    if pdf_hash:
        for engine in (layout_model.ORDERED_CACHE_MODEL, layout_model.LAYOUT_CACHE_MODEL):
            hit = read_cache(cache_dir, ocr_key(pdf_hash, pno, engine))
            if isinstance(hit, dict) and hit.get("regions"):
                return layout_model.dedupe_regions(hit["regions"]), None
            if engine == layout_model.ORDERED_CACHE_MODEL and model:
                break  # 已有本地排序模型，优先于旧版区域缓存
    if not model:
        return None, None
    try:
        key = (cache_dir, pdf_hash, pno, _signature(path), _signature(model))
    except OSError:
        return None, None
    if key in _recent_regions:
        _recent_regions.move_to_end(key)
        return deepcopy(_recent_regions[key]), None
    return None, key


def _has_layout_text(path: str, pno: int) -> bool:
    # 版面进程会直接跳过稀疏页。在加载运行时和模型前就做同样的检查。
    with pymupdf.open(path) as pdf:
        return len(pdf[pno].get_text("text").strip()) >= MIN_TEXT_CHARS


async def _read_regions(provider, pno, disconnected):
    if disconnected is None:
        return await provider.regions(pno)
    task = asyncio.create_task(provider.regions(pno))
    try:
        # 仅中止可回收的独立推理进程，不在 PyMuPDF 线程仍访问文档时释放预览锁。
        while not task.done():
            await asyncio.wait((task,), timeout=.25)
            if not task.done() and await disconnected():
                return None
        return task.result()
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def local_regions(path: str, pdf_hash: str, pno: int, cache_dir: str, data_dir: str,
                        *, disconnected=None):
    """预览仅复用区域缓存或随包本地模型。绝不在此触发旧模型首次联网下载。"""
    hit, key = _cached_regions(path, pdf_hash, pno, cache_dir, data_dir)
    if key is None:
        return hit
    if not await asyncio.to_thread(_has_layout_text, path, pno):
        return None
    with tempfile.TemporaryDirectory(prefix="pdf-layout-") as tmp:
        provider = layout_model.LayoutProvider(path, pdf_hash, tmp, data_dir)
        if not provider.ordered_path:
            return None
        try:
            await provider.start([pno])
            regions = await asyncio.wait_for(_read_regions(provider, pno, disconnected), timeout=25)
            if regions:
                _recent_regions[key] = deepcopy(regions)
                if len(_recent_regions) > _MAX_RECENT:
                    _recent_regions.popitem(last=False)
            return regions
        except Exception as exc:
            print(f"[reflow] 本地模型暂不可用，按 PDF 文字层预览: {exc}")
            return None
        finally:
            await provider.close()


def preview_page(path: str, pno: int, layout_regions=None, *, render: bool = True, study: bool = False,
                 selectable: bool = False) -> dict:
    with pymupdf.open(path) as pdf:
        if pno < 0 or pno >= len(pdf):
            raise IndexError("页码超出范围")
        page = pdf[pno]
        bounds, rotate = page.rect, page.rotation_matrix
        result = {
            "page": pno, "page_count": len(pdf), "columns": 0, "blocks": [],
            "layout": "text", "rotation": page.rotation,
        }
        if render:
            scale = min(2, 1600 / max(bounds.width, bounds.height, 1))
            pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
            image = base64.b64encode(pix.tobytes("jpeg", jpg_quality=89)).decode("ascii")
            result["image"] = "data:image/jpeg;base64," + image
        if not page.get_text("text").strip():
            return result
        if render and study and selectable:
            try:
                result["lines"] = selectable_lines(page)
            except (RuntimeError, ValueError, IndexError, KeyError, TypeError):
                logging.warning("第 %d 页字形数据不可用，保留原图和段落", pno + 1)
    with tempfile.TemporaryDirectory(prefix="pdf-reflow-") as tmp:
        md, prep = vlm_parse.local_page(path, pno, tmp, layout_regions)
        snapshots = dict(zip(prep["refs"], prep["regions"]))
        snapshots.update((eq.text, eq.box) for eq in prep.get("equations", []))
    if prep["lines"]:
        result["columns"] = 2 if prep["gutter"] is not None else 1
        if any(line.region_order is not None for line in prep["lines"]):
            result["layout"] = "ordered"
    pg = _split_page({"page": pno, "blocks": [{"original": md}]})
    _merge_cross_page([pg])
    attach_block_bboxes(path, [pg])
    physical = physical_text_boxes(prep["lines"], prep["gutter"])
    # 由 PDF 字形恢复上下标后，整段不再与扁平文字层相等。只用逐字相同且唯一的区域。
    by_region = {order: text for order, text in prep.get("math_blocks", [])}
    math_boxes = {by_region[r["order"]]: pymupdf.Rect(r["bbox"])
                  for r in prep.get("layout_regions") or [] if r.get("order") in by_region}
    totals = Counter(_saved_text(b["original"]) for b in pg["blocks"])
    seen = Counter()

    def relative(rects):
        return relative_boxes(bounds, rotate, rects)

    for b in pg["blocks"]:
        text = b["original"]
        ambiguous = False
        heading = re.match(r"^(#{1,6})\s+", text)
        level = len(heading[1]) if heading else 0
        figure = text.startswith("![")
        if figure:
            rects = [snapshots[text]] if text in snapshots else []
            label = "公式快照" if text.startswith("![Formula](") else "图表快照"
        else:
            rects = [pymupdf.Rect(s["bbox"]) for s in b["bboxes"] if s["page"] == pno]
            label = pdf_unicode(_saved_text(text))
            hits = physical.get(label, ())
            if len(hits) > 1:
                # 同一栏内完全相同的多段可按纵坐标定位，不能据此挑选旧译文。
                ambiguous = True
                same_column = max(r.x0 for r in hits) < min(r.x1 for r in hits)
                rects = [hits[seen[label]]] if same_column and totals[label] == len(hits) else []
            elif len(hits) == 1 and totals[label] == 1:
                rects = hits
            elif text in math_boxes and totals[label] == 1:
                rects = [math_boxes[text]]
            seen[label] += 1
        block = {"text": label, "level": level, "boxes": relative(rects), "figure": figure}
        if ambiguous:
            block["ambiguous"] = True
        result["blocks"].append(block)
    if study and result["blocks"]:
        excerpts = find_excerpts(result["blocks"], prep["lines"], layout_regions)
        result["_excerpts"] = [
            (first, stop, box) for first, stop, rect in excerpts for box in relative([rect])
        ]
    return result
