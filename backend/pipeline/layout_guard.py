"""翻译前核对排版。仅依据本页原文字形和段落，不请求 OCR，不修改原 PDF。"""
from collections import Counter, defaultdict
from itertools import groupby
import logging
from pathlib import Path
import re

import pymupdf

from ocr.reflow import _column, column_gutter, page_lines
from ocr.structure import norm


def damaged(text: str) -> bool:
    return "\ufffd" in text or bool(re.search(r"\(cid:\d{1,6}\)", text, re.I))


def _remove_echoes(blocks, lines):
    """只去掉原页明确只有一份、提取结果却逐字重复的长段。"""
    counts = Counter(b["original"] for b in blocks)
    candidates = {t for t, n in counts.items() if n > 1 and not t.startswith(("!", "#", "|", "~~~", "```"))
                  and len(norm(t)) >= 70 and not damaged(t)}
    if not candidates:
        return
    raw = "".join(line.key for line in lines)
    # 原文第二次出现时可能在另一栏断行，不能只检查整段出现次数。
    unique = {t for t in candidates if raw.count(norm(t)) == 1 and raw.count(norm(t)[:30]) == 1}
    seen = set()
    kept = []
    for block in blocks:
        text = block["original"]
        if text in unique:
            if text in seen:
                continue
            seen.add(text)
        kept.append(block)
    blocks[:] = kept


def _interleaved(blocks, lines, width):
    """在同一通栏分区内，多个可唯一定位的长正文行反复从右栏跳回左栏。"""
    gutter = column_gutter(lines, width)
    if gutter is None:
        return False
    # 不跨越通栏标题、图表及分节文本推断。短标签、数值和不确定的行不参与。
    separators = [line.box.y0 for line in lines if _column(line.box, gutter) == -1
                  and line.box.width > width * .35]
    keys = Counter(line.key for line in lines)
    text = "".join(norm(b["original"]) for b in blocks
                   if not b["original"].startswith(("!", "#", "|")))
    bands = defaultdict(list)
    for line in lines:
        col = _column(line.box, gutter)
        key = line.key
        if col == -1 or len(key) < 26 or keys[key] != 1 or sum(c.isalpha() for c in key) < 20:
            continue
        pos = text.find(key)
        if pos < 0 or text.find(key, pos + 1) >= 0:
            continue
        bands[sum(y < line.box.y0 for y in separators)].append((pos, col, line.box.y0))
    for anchors in bands.values():
        sequence = sorted(anchors)
        turns = [col for col, _ in groupby(a[1] for a in sequence)]
        # 一次回跳可能只是图注或脚注。要求至少两次且每栏都有多行连续证据。
        if sum(a == 1 and b == 0 for a, b in zip(turns, turns[1:])) < 2:
            continue
        columns = [[y for _, c, y in sequence if c == col] for col in (0, 1)]
        if all(len(ys) >= 4 and max(ys) - min(ys) > 45 for ys in columns):
            return True
    return False


def _original_page(page, directory: Path) -> str:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"original_p{page.number + 1:04d}.png"
    scale = min(2.5, 2400 / max(page.rect.width, page.rect.height, 1))
    page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False, annots=False).save(str(path))
    return path.as_posix()


def guard_pages(pages: list, file_path: str, image_dir: Path):
    """保留分段供核对。只隔离坏段，整页串栏时才暂停该页正文的自动翻译。"""
    try:
        pdf = pymupdf.open(file_path)
    except Exception:
        pdf = None  # 缺原件时仍须拦住坏字，不能让原页渲染阻塞整篇任务。
    try:
        for result in pages:
            blocks = result["blocks"]
            if not blocks:
                continue
            page = None
            unordered = False
            if pdf is not None:
                try:
                    page = pdf[result["page"]]
                    lines = page_lines(page)
                    _remove_echoes(blocks, lines)
                    unordered = _interleaved(blocks, lines, page.cropbox.width)
                except Exception:
                    logging.warning("第 %d 页无法核对栏序", result["page"] + 1, exc_info=True)
            affected = [b for b in blocks if not re.fullmatch(r"!\[[^\]]*\]\(.+\)", b["original"])
                        and (unordered or damaged(b["original"]))]
            if not affected:
                continue
            reason = "order" if unordered else "glyph"
            for block in affected:
                block.update(keep_original=True, layout_issue=reason)
            info = result["layout_guard"] = {"reason": reason, "count": len(affected)}
            if page is not None:
                try:
                    info["image"] = _original_page(page, image_dir)
                except Exception:
                    logging.warning("第 %d 页无法保存原页，保留分段", result["page"] + 1, exc_info=True)
    finally:
        if pdf is not None:
            pdf.close()
