"""精读用的行内公式原图片段。位置证据只用于显示，不能据此推断任何译文。"""

from collections import defaultdict
from difflib import SequenceMatcher
import re

import pymupdf

from ocr.structure import norm


def _fragment(block):
    if block["figure"] or block["level"] or block.get("ambiguous"):
        return False
    # 公式上下标有时各自提取成一段，其中只有非常短的等式主体能单独定位。
    return not block["boxes"] or (len(block["text"]) <= 20 and bool(re.search(r"[=±∑∫≤≥]", block["text"])))


def _excerpt(parts, preceding, groups, formulas):
    text = "".join(b["text"] for b in parts)
    if "\ufffd" not in text or len(parts) > 8 or len(text) > 1800:
        return None
    # 尾部可能还有几段游离上下标。用可读的长段落核对末行，排除相同尾句的区域。
    longest = max((norm(b["text"]) for b in parts), key=len)
    if len(longest) < 20:
        return None
    hits = [(source, lines) for source, lines in groups if source.endswith(longest[-18:])]
    if len(hits) != 1:
        return None
    source, lines = hits[0]
    # 模型框可能同时包含上一段，必须在实际行尾找到分界。
    if preceding and preceding["boxes"] and not preceding["figure"]:
        tail = norm(preceding["text"])[-18:]
        if len(tail) == 18 and source.count(tail) == 1:
            end = source.index(tail) + len(tail)
            offset = 0
            for i, line in enumerate(lines):
                offset += len(line.key)
                if offset >= end:
                    if offset != end:
                        return None
                    source, lines = source[end:], lines[i + 1 :]
                    break
    if not lines or len(source) > 1800:
        return None
    # 不允许短句因整组相似度高而被吞掉。数学符号只按原页呈现。
    for part in parts:
        readable = norm(part["text"])
        if "\ufffd" not in part["text"] and readable and readable[-18:] not in source:
            return None
    # 行内公式的上下标会改变少量字符顺序。正文和候选区域必须大部分一致。
    if SequenceMatcher(None, source, norm(text), autojunk=False).ratio() < 0.8:
        return None
    box = pymupdf.Rect()
    for line in lines:
        box |= line.box
    inline = [f for f in formulas if not f.is_empty and (box & f).get_area() >= 0.6 * f.get_area()]
    if not inline:
        return None
    for f in inline:
        box |= f
    return box


def _pad(rect, lines):
    # 同栏行距很小时，固定外扩会把上下两行的半截字形带进来。
    top = bottom = 2.0
    for line in lines:
        box = line.box
        if box.x1 <= rect.x0 or box.x0 >= rect.x1:
            continue
        if box.y1 <= rect.y0:
            top = min(top, (rect.y0 - box.y1) / 3)
        elif box.y0 >= rect.y1:
            bottom = min(bottom, (box.y0 - rect.y1) / 3)
    return rect + (-2, -top, 2, bottom)


def find_excerpts(blocks, lines, regions):
    """仅输出候选范围和未旋转的 PDF 坐标，不修改块或文字。"""
    if not any("\ufffd" in b["text"] for b in blocks):
        return []
    formulas = [
        pymupdf.Rect(r["bbox"])
        for r in regions or []
        if r.get("role") == "inline_formula" and len(r.get("bbox") or []) == 4
    ]
    if not formulas:
        return []
    by_region = defaultdict(list)
    for line in lines:
        if line.region_order is not None and line.region_role == "text":
            by_region[line.region_order].append(line)
    groups = [("".join(ln.key for ln in rows), rows) for rows in by_region.values()]
    result = []
    i = 0
    while i < len(blocks):
        first = i
        if _fragment(blocks[i]):
            while i < len(blocks) and _fragment(blocks[i]):
                i += 1
        else:
            # 已有定位的正文也可能丢失数学符号，但其自身边界可靠，始终独立核对。
            block = blocks[i]
            i += 1
            if block["level"] or block["figure"] or block.get("ambiguous") or "\ufffd" not in block["text"]:
                continue
        rect = _excerpt(blocks[first:i], blocks[first - 1] if first else None, groups, formulas)
        if rect:
            result.append((first, i, _pad(rect, lines)))
    return result


def use_excerpts(blocks, excerpts):
    """在译文匹配完成后折叠损坏片段。保留原提取内容，不覆盖任何已有配对。"""
    for first, stop, box in reversed(excerpts):
        group = blocks[first:stop]
        if any(b.get("match_id") is not None or b.get("translation") for b in group):
            continue
        blocks[first:stop] = [
            {
                "level": 0,
                "text": "原页片段",
                "figure": True,
                "boxes": [box],
                "extracted": "\n\n".join(b["text"] for b in group),
            }
        ]
