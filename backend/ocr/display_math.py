"""仅文字层重排使用。独立公式连同编号按原位置保留，行内公式不截图。"""
from pathlib import Path
import unicodedata

import pymupdf

from ocr.reflow import Line, _column


def _paired_delimiter(word, crop, words):
    """缺码的大号括号可能高出分式框，只认框内横向分开的同高配对。"""
    return (crop.x0 <= word.x0 and word.x1 <= crop.x1 and any(
        "\ufffd" in text and crop.x0 <= peer.x0 and peer.x1 <= crop.x1
        and (peer.x1 < word.x0 or word.x1 < peer.x0)
        and (abs(peer.y0 - word.y0) < 1 or abs(peer.y1 - word.y1) < 1)
        for peer, text in words
    ))


def _conflicts(crop, blocked, words):
    for other, is_body in blocked:
        if not crop.intersects(other):
            continue
        # 正文框通常覆盖末行短句旁的空白。只容许上下边缘的小幅重叠，
        # 且重叠处不得有正文词。公式的大括号可能缺码并带有偏高的字形框。
        edge = crop & other
        if not is_body or edge.height > min(4, .2 * min(crop.height, other.height)):
            return True
        for word, text in words:
            if not edge.intersects(word):
                continue
            center = (word.tl + word.br) / 2
            if crop.contains(center) and not other.contains(center):
                continue
            if text == "\ufffd" and _paired_delimiter(word, crop, words):
                continue
            return True
    return False


def _rectangles(page, regions, occupied, gutter, words):
    """只处理有独立位置和顺序的公式。与图表、标题或正文相交时放弃替换。"""
    blocked = [(box, False) for box in occupied]
    formulas, numbers = [], []
    for reg in regions:
        role, rank = reg.get("role"), reg.get("order")
        if len(reg.get("bbox") or []) != 4:
            continue
        box = pymupdf.Rect(reg["bbox"]) & page.rect
        if box.is_empty:
            continue
        if role == "display_formula" and isinstance(rank, int):
            formulas.append((rank, box))
        elif role == "formula_number":
            numbers.append(box)
        elif role != "inline_formula":
            blocked.append((box, role == "text"))
    # 只给同栏且纵向相邻的最近一条公式配编号。编号有时在多行公式的右下角。
    formulas.sort(key=lambda pair: pair[0])
    for num in numbers:
        choices = []
        for idx, (_, r) in enumerate(formulas):
            dy = max(r.y0 - num.y1, num.y0 - r.y1, 0.)
            if _column(r, gutter) != _column(num, gutter) or dy > num.height / 2:
                continue
            dx = max(r.x0 - num.x1, num.x0 - r.x1, 0.)
            choices.append((dy, dx, idx))
        if choices:
            formulas[min(choices)[2]][1].include_rect(num)
    # 同一组公式有时分成多行检测，截图外扩后相交则合成一块。
    grouped = []
    for rank, box in formulas:
        if grouped and grouped[-1][1].intersects(box + (-4, -4, 4, 4)):
            grouped[-1][1].include_rect(box)
        else:
            grouped.append((rank, box))
    for rank, box in grouped:
        for margin in (2, 0):
            crop = (box + (-margin, -margin, margin, margin)) & page.rect
            if _conflicts(crop, blocked, words):
                continue
            # 外扩边界可能刚好纳入上一行的短词，仍需尝试原始检测框。
            if _isolated_expression(crop, words, gutter, grouped):
                yield rank, crop
                break


def _isolated_expression(box, words, gutter, formulas=()):
    """模型框本身不足以证明是独立公式。要求存在数学符号，且同栏没有行内上下文。"""
    col = _column(box, gutter)
    expression = False
    for word, text in words:
        if not box.y0 <= (word.y0 + word.y1) / 2 <= box.y1:
            continue
        if col != -1 and _column(word, gutter) not in (col, -1):
            continue
        if not box.x0 <= (word.x0 + word.x1) / 2 <= box.x1:
            # 邻栏公式的末字偶尔探入栏沟。必须有独立的另一公式框覆盖此字，
            # 并且该框在邻栏，才能排除这条行内上下文。
            if col != -1 and _column(word, gutter) == -1:
                center = (word.tl + word.br) / 2
                if any(not r.intersects(box) and r.contains(center)
                       and int((r.x0 + r.x1) / 2 >= gutter) != col for _, r in formulas):
                    continue
            return False
        if any(unicodedata.category(c) == "Sm" for c in text):
            expression = True
    return expression


def snapshot_equations(page, regions, occupied, gutter, image_dir, scale):
    """只有成功保存的公式才可在临时副本里遮去文字，并将原图放回对应阅读位置。"""
    if not image_dir or not any(r.get("role") == "display_formula" for r in regions):
        return []
    flags = pymupdf.TEXTFLAGS_WORDS & ~pymupdf.TEXT_USE_CID_FOR_UNKNOWN_UNICODE
    words = [(pymupdf.Rect(w[:4]), w[4]) for w in page.get_text("words", flags=flags)]
    anchors = []
    for rank, box in _rectangles(page, regions, occupied, gutter, words):
        path = Path(image_dir) / f"eq_p{page.number + 1:03d}_{rank:03d}.png"
        try:
            page.get_pixmap(clip=box, matrix=pymupdf.Matrix(scale, scale)).save(str(path))
        except Exception as exc:
            print(f"[formula] {path.name} 快照保存失败，保留文字层: {exc}")
            continue
        anchors.append(Line(f"![Formula]({path.as_posix()})", box, box.height, False, -1,
                            region_order=rank, region_role="display_formula"))
    return anchors
