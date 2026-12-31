"""补足没有竖线、无法从相交线网格识别的论文表格。"""
import re

import pymupdf

_CAPTION = re.compile(r"^(?:Table|Tab\.?|表)\s*\d+\s*[:：.]", re.I)


def _rules(page):
    """同一表的上下边和表头横线通常等宽，PDF 中可能是细长的实心矩形。"""
    by_extent = {}
    for path in page.get_drawings():
        r = path["rect"]
        if r.height > 1.5 or r.width < .18 * page.cropbox.width:
            continue
        # 用 2pt 量化吸收坐标舍入误差。仅记录横线，不把每条绘图路径变成候选框。
        key = (round(r.x0 / 2), round(r.x1 / 2))
        by_extent.setdefault(key, []).append(r)
    for group in by_extent.values():
        if len(group) < 3:
            continue
        ys = []
        for r in sorted(group, key=lambda r: r.y0):
            if not ys or r.y0 - ys[-1] > 2:
                ys.append((r.y0 + r.y1) / 2)
        if len(ys) >= 3:
            yield group[0].x0, group[0].x1, ys


def _cells(rows, left, right):
    """按基线统计每行分离的单元格，避免把两段普通文字之间的分隔线当作表格。"""
    groups, captions = [], []
    for y, x0, x1, text in rows:
        if x1 <= left or x0 >= right:
            continue
        if _CAPTION.match(text):
            captions.append(y)
        if x0 < left - 2 or x1 > right + 2:
            continue
        if not groups or y - groups[-1][0] > 2:
            groups.append((y, []))
        groups[-1][1].append((x0, x1))
    # 粗体、上标等会使同行最右侧的数字稍高，在 y 排序中提前。
    counts = []
    for y, cells in groups:
        edge, count = left - 6, 0
        for x0, x1 in sorted(cells):
            if x0 - edge > 3:
                count += 1
            edge = max(edge, x1)
        counts.append((y, count))
    return counts, captions


def ruled_tables(page) -> list[pymupdf.Rect]:
    """至少三条横线、紧邻的表头和多行多列。表注不能被两张等宽表夹进同一个框。"""
    groups = list(_rules(page))
    if not groups:
        return []
    flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    rows = []
    for block in page.get_text("dict", flags=flags)["blocks"]:
        for line in block.get("lines", []):
            text = "".join(s["text"] for s in line["spans"]).strip()
            if text:
                x0, y0, x1, y1 = line["bbox"]
                rows.append(((y0 + y1) / 2, x0, x1, text))
    rows.sort()
    found = []
    for left, right, ys in groups:
        counts, captions = _cells(rows, left, right)
        runs = [[ys[0]]]
        for a, b in zip(ys, ys[1:]):
            if (any(a < y < b for y in captions)
                    or not any(a < y < b and n >= 2 for y, n in counts)):
                runs.append([])
            runs[-1].append(b)
        for run in runs:
            if len(run) < 3 or run[1] - run[0] > 36 or run[-1] - run[0] < 20:
                continue
            top, bottom = run[0], run[-1]
            has_caption = any(0 < max(top - y, y - bottom) < 36 for y in captions)
            # 无表注时，两个并排文本栏不足以证明这里是表格。
            minimum = 2 if has_caption else 3
            if sum(top < y < bottom and n >= minimum for y, n in counts) >= 2:
                found.append(pymupdf.Rect(left, top, right, bottom))
    return found
