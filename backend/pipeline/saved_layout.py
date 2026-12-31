"""为旧快照附加只读排版。原文、旧译、段号和原页坐标仍由快照负责。"""
from difflib import SequenceMatcher
import logging
from pathlib import Path
import re

import pymupdf

from cache.file_cache import ocr_key, read_cache
from ocr.layout_model import ORDERED_CACHE_MODEL
from ocr.reflow import page_lines
from ocr.small_caps import restore_heading_spaces
from pipeline.versions import REFLOW_VERSION

log = logging.getLogger(__name__)
_EQUATION = re.compile(r"^!\[Formula\]\(.*/eq_p(\d+_\d+)\.png\)$")
_PROSE = re.compile(r"[a-zA-Z]{2,}|[\u3400-\u9fff]")
_NOISY = re.compile(r"\ufffd|(?:\[[^\]\n]{1,6}\][\s_*,]*){3,}")
_SPLIT_CAPS = re.compile(r"\b[A-Z][ \t]+[A-Z]{2}")


def _key(text):
    return re.sub(r"[\s*_#]", "", text).casefold()


def _words(text):
    # TeX 命令属于排版信息，不能当成原文用词参与译文定位。
    plain = re.sub(r"\\[a-zA-Z]+", " ", text.replace("-\n", ""))
    return _PROSE.findall(plain.casefold())


def _preserve_labels(blocks, ordered):
    # 模型常把行首的定义、示例等标签并入正文。仅在前后两段均有原文证据时拆回。
    labels = {(_key(a["original"]), _key(b["original"]))
              for a, b in zip(blocks, blocks[1:]) if ":" in a["original"]}
    for _, text in ordered:
        prefix, colon, rest = text.partition(":")
        if colon and rest and len(prefix) < 160 and (_key(prefix + colon), _key(rest)) in labels:
            yield prefix + colon
            yield rest.lstrip()
        else:
            yield text


def align_rows(blocks, ordered):
    """只按原文证据配对。编号相同的公式、唯一的全文匹配、足够长且唯一的正文匹配。"""
    sources = []
    for block in blocks:
        text = block["original"].strip()
        equation = _EQUATION.fullmatch(text)
        sources.append((block, equation, _key(text), _words(text)))
    rows = []
    for text in _preserve_labels(blocks, ordered):
        row = {"original": text}
        rows.append(row)
        equation = _EQUATION.fullmatch(text)
        key = _key(text)
        words = _words(text)
        scores = []
        for block, old_eq, old_key, old_words in sources:
            if equation or old_eq:
                if not (equation and old_eq and equation[1] == old_eq[1]):
                    continue
                score = 1
            elif key and key == old_key:
                score = 1
            elif min(len(words), len(old_words)) >= 4:
                # 不用字符串位置或段号猜译文。跳过候选过短、词序明显不符的段落。
                matcher = SequenceMatcher(None, words, old_words, autojunk=False)
                if matcher.quick_ratio() < .72:
                    continue
                score = matcher.ratio()
                if score < .72:
                    continue
            else:
                continue
            scores.append((score, block))
        scores.sort(key=lambda pair: -pair[0])
        if not scores or (len(scores) > 1 and scores[0][0] - scores[1][0] < .1):
            continue
        block = scores[0][1]
        row["block_id"] = block["block_id"]
        if (_NOISY.search(block.get("translated") or "") or "\ufffd" in block["original"]
                or (re.match(r"^\(\d+\)\s*\n", block["original"]) and not text.startswith("("))):
            row["suspect"] = True
    # 两段指向同一份旧译时均保留原页，避免重复显示一段译文。
    seen = {}
    for row in rows:
        index = row.get("block_id")
        if index is None:
            continue
        if index in seen:
            seen[index].pop("block_id", None)
            del row["block_id"]
        else:
            seen[index] = row
    return rows


def _recover_math(page, blocks, previous, cache_dir, pdf_hash):
    """只读已有版面坐标，缺少模型结果时不启动模型，也不重新调用 OCR。"""
    from ocr.display_math import snapshot_equations
    from ocr.math_layout import ordered_math_blocks
    from ocr.textlayer import page_evidence

    hit = read_cache(cache_dir, ocr_key(pdf_hash, page.number, ORDERED_CACHE_MODEL))
    regions = (hit or {}).get("regions") or []
    if not regions or any(r.get("role") in ("image", "table", "chart") for r in regions):
        return None
    if not re.fullmatch(r"[0-9a-f]{16,64}", pdf_hash):
        return None
    directory = Path(cache_dir) / "images" / pdf_hash[:16] / (REFLOW_VERSION + "-view")
    directory.mkdir(parents=True, exist_ok=True)
    _, gutter, fonts = page_evidence(page, page.number == 0)
    equations = snapshot_equations(page, regions, [], gutter, str(directory), 3)
    if not equations:
        return None
    ordered = ordered_math_blocks(page, regions, gutter, equations, dict(fonts.get("headings", [])))
    if not ordered:
        return None
    rows = align_rows(blocks, ordered)
    # 旧快照可能已把页首的续段归到上一页，避免接缝处出现两份。
    if previous and len(rows) > 1 and "block_id" not in rows[0]:
        start = _key(rows[0]["original"])
        if len(start) > 25 and _key(previous[-1]["original"]).endswith(start):
            rows.pop(0)
    prose = [r for r in rows if not r["original"].startswith("![") and len(_words(r["original"])) >= 5]
    if not prose or sum("block_id" in r for r in prose) < .7 * len(prose):
        return None
    return rows


def prepare_reading(pages, file_path, pdf_hash, cache_dir, version, config):
    """旧版显示修正与译表缓存不回写版本，缺少原件时仍能离线打开。"""
    from ocr.figtranslate import cached_table_translation

    candidates = []
    for i, page in enumerate(pages):
        blocks = page.get("blocks", [])
        caps = []
        noisy = False
        has_figure = False
        for block in blocks:
            text = block.get("original") or ""
            if text.startswith("!["):
                if not _EQUATION.fullmatch(text):
                    has_figure = True
                if "tab_p" in text and block.get("translated") in (text, "", None):
                    cached = cached_table_translation(text, cache_dir, version, config)
                    if cached:
                        block["translated"] = cached
            elif text[:12].isupper() and _SPLIT_CAPS.search(text[:240]):
                caps.append(block)
            if _NOISY.search(text):
                noisy = True
        if not page.get("layout_guard") and (caps or (noisy and not has_figure)):
            candidates.append((i, caps, noisy and not has_figure))
    if not candidates or not file_path or not Path(file_path).is_file():
        return
    try:
        with pymupdf.open(file_path) as pdf:
            for i, caps, math in candidates:
                data = pages[i]
                try:
                    page = pdf[data["page"]]
                    if caps:
                        lines = page_lines(page)
                        for block in caps:
                            fixed = restore_heading_spaces(block["original"], lines)
                            if fixed != block["original"]:
                                block["display_original"] = fixed
                    if math and version.get("reflow_version") != REFLOW_VERSION:
                        previous = pages[i - 1]["blocks"] if i else []
                        rows = _recover_math(page, data["blocks"], previous, cache_dir, pdf_hash)
                        if rows:
                            data["reading_rows"] = rows
                except Exception:
                    log.warning("第 %s 页无法核对版面，沿用旧快照", data.get("page"), exc_info=True)
    except Exception:
        log.warning("原页不可用，沿用已保存的排版", exc_info=True)
