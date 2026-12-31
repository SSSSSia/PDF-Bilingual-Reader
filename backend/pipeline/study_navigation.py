"""原页精读的按需目录和查找。只打开本机文献，不渲染图像，不落盘全文或检索词。"""

from itertools import islice
import re
import unicodedata

import pymupdf

from ocr.reflow import Line, column_gutter, page_lines, reading_lines, relative_boxes
from ocr.textlayer import collect_font_evidence, structure_lines

BATCH_PAGES = 12
BATCH_ENTRIES = 80
_CJK = re.compile(r"[\u3400-\u9fff\u3040-\u30ff]")
_DROP = str.maketrans("", "", "\u00ad\u200b\ufeff")
_SURROGATE = re.compile(r"[\ud800-\udfff]")


def pdf_unicode(text):
    """个别字体映射表返回 UTF-16 单元。组合有效字符，残缺单元保留替代符。"""
    if not _SURROGATE.search(text):
        return text
    return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def display_glyphs(raw):
    """一个字形可能对应几个字母，也可能由两个 UTF-16 单元组成。"""
    glyphs = []
    i = 0
    while i < len(raw):
        glyph = raw[i]
        char = glyph["c"]
        i += 1
        if "\ud800" <= char <= "\udbff" and i < len(raw) and "\udc00" <= raw[i]["c"] <= "\udfff":
            rect = pymupdf.Rect(glyph["bbox"]) | pymupdf.Rect(raw[i]["bbox"])
            glyph = {"c": pdf_unicode(char + raw[i]["c"]), "bbox": tuple(rect)}
            i += 1
        elif _SURROGATE.search(char):
            glyph = {**glyph, "c": pdf_unicode(char)}
        x, y, r, b = glyph["bbox"]
        if glyphs and x == r and not char.isspace():
            left, top, right, bottom = glyphs[-1]["bbox"]
            if (left < right and abs(right-x) < .05 and abs(top-y) < .1 and abs(bottom-b) < .1
                    and not glyphs[-1]["c"].isspace()):
                glyph = {**glyph, "bbox": glyphs[-1]["bbox"]}
        glyphs.append(glyph)
    return glyphs


def _bookmarks(pdf):
    try:
        entries = pdf.get_toc(simple=False)
    except (ValueError, RuntimeError, IndexError):
        return []
    seen = set()
    result = []
    for depth, title, number, link in entries:
        # FitH/FitV 和命名目标也可能解析为 LINK_NAMED。只使用已解析的库内页码。
        if (
            link.get("kind") not in (pymupdf.LINK_GOTO, pymupdf.LINK_NAMED)
            or not 1 <= number <= len(pdf)
            or link.get("file")
            or link.get("uri")
        ):
            continue
        text = pdf_unicode(" ".join(title.split()))[:320]
        key = (text, number, depth)
        if not text or key in seen:
            continue
        seen.add(key)
        result.append({"text": text, "page": number - 1, "level": min(6, max(1, depth)), "boxes": []})
    return result


def _headings(page):
    source = page_lines(page)
    rows = structure_lines(page, source)
    gutter = column_gutter(rows, page.cropbox.width)
    groups = []
    collect_font_evidence(page, page.number == 0, pdf_lines=rows, gutter=gutter, heading_groups=groups)
    order = {id(line): i for i, line in enumerate(reading_lines(rows, gutter))}
    hits = []
    for level, group in sorted(groups, key=lambda g: order[id(g[1][0])]):
        boxes = relative_boxes(page.rect, page.rotation_matrix, [line.box for line in group])
        if boxes:
            hits.append(
                {
                    "text": pdf_unicode(" ".join(line.text for line in group)),
                    "page": page.number,
                    "level": level,
                    "boxes": boxes,
                }
            )
    return hits, bool(source)


def _fold(text):
    return unicodedata.normalize("NFKC", text).casefold().translate(_DROP)


def _glyphs(page):
    """保留每个原始字形的矩形。只使用文字层，跳过重叠印刷的重复行。"""
    lines, chars, seen = [], [], set()
    flags = pymupdf.TEXTFLAGS_RAWDICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    for block in page.get_text("rawdict", flags=flags)["blocks"]:
        for row in block.get("lines", ()):
            glyphs = display_glyphs([g for s in row["spans"] for g in s["chars"]])
            text = "".join(g["c"] for g in glyphs).strip()
            key = (text, *(round(n, 1) for n in row["bbox"]))
            if not text or key in seen:
                continue
            seen.add(key)
            size = max(s["size"] for s in row["spans"])
            lines.append(Line(text, pymupdf.Rect(row["bbox"]), size, False, block["number"], len(chars)))
            chars.append(glyphs)
    gutter = column_gutter(structure_lines(page, lines), page.cropbox.width)
    return reading_lines(lines, gutter), chars, gutter


def selectable_lines(page):
    """精读原页划词所需的字框。按阅读顺序传递码点，缩放或旋转时不用再猜文本宽度。"""
    rows, chars, _ = _glyphs(page)
    # 超大工程图等异常页面仍可看原图、识别正文，避免一次发送数十万字框。
    if sum(map(len, chars)) > 32_000:
        return []
    bounds, rotation = page.rect, page.rotation_matrix
    result = []
    for row in rows:
        letters, boxes = [], []
        for glyph in chars[row.order]:
            char = glyph["c"]
            rect = (pymupdf.Rect(glyph["bbox"]) * rotation) & bounds
            if rect.is_empty or not char:
                continue
            box = [round(n / size, 5) for n, size in zip(
                rect, (bounds.width, bounds.height, bounds.width, bounds.height)
            )]
            if box[0] >= box[2] or box[1] >= box[3]:
                continue
            letters.append(char)
            boxes.extend([box] * len(char))
        if letters:
            result.append({"text": "".join(letters), "boxes": boxes})
    return result


def _neighbors(a, b, gutter):
    """相邻行需同栏、有横向交集、字级与行距相近，不能用另一段或一栏拼出短语。"""
    x, y = a.box, b.box
    if gutter is not None and ((x.x0 >= gutter, x.x1 <= gutter) != (y.x0 >= gutter, y.x1 <= gutter)):
        return False
    return (
        a.size > 0
        and 0.8 <= b.size / a.size <= 1.25
        and 0.4 <= (y.y0 - x.y0) / a.size <= 1.9
        and max(x.x0, y.x0) < min(x.x1, y.x1)
    )


def _passages(lines, chars, gutter, keep_dash):
    """把显示字形对应到行号和字框。断词两种拼写都可查，中文换行不加空格。"""
    passage = []
    previous = None
    for line in lines:
        if previous and not _neighbors(previous, line, gutter):
            yield passage
            passage = []
        if passage:
            c = passage[-1][0]
            if c in "-‐" and len(passage) > 1 and passage[-2][0].isalpha() and line.text[0].isalpha():
                if not keep_dash:
                    passage.pop()
            elif c != "\u00ad" and not (_CJK.match(c) and _CJK.match(line.text[0])):
                passage.append((" ", None, None))
        for g in chars[line.order]:
            c = g["c"]
            if c.isspace():
                if not passage or passage[-1][0] == " ":
                    continue
                c = " "
            passage.append((c, line.order, g["bbox"]))
        while passage and passage[-1][0] == " ":
            passage.pop()
        previous = line
    if passage:
        yield passage


def _context(text, start, end):
    left, right = max(start - 44, 0), min(len(text), end + 60)
    if left and text[left - 1 : left + 1].isascii() and text[left - 1 : left + 1].isalnum():
        space = text.find(" ", left, min(start, left + 16))
        if space >= 0:
            left = space + 1
    if right < len(text) and text[right - 1 : right + 1].isascii() and text[right - 1 : right + 1].isalnum():
        space = text.rfind(" ", max(end, right - 16), right)
        if space >= 0:
            right = space
    return ("…" if left else "") + text[left:start], text[end:right] + ("…" if right < len(text) else "")


def _hits(page, passages, needle):
    bounds, rotate = page.rect, page.rotation_matrix
    for passage in passages:
        original = "".join(c for c, _, _ in passage)
        folded = _fold(original)
        if needle not in folded:
            continue
        # ß、合字等可能展开成多个字符。保留原文切片和每行各自的精确位置。
        mapping = []
        if not original.isascii():
            parts = []
            i = 0
            while i < len(passage):
                stop = i + 1
                while stop < len(passage) and unicodedata.combining(passage[stop][0]):
                    stop += 1
                part = _fold(original[i:stop])
                parts.append(part)
                mapping.extend([(i, stop)] * len(part))
                i = stop
            folded = "".join(parts)
        start, previous = 0, -1
        while (found := folded.find(needle, start)) >= 0:
            start = found + len(needle)
            left = mapping[found][0] if mapping else found
            right = mapping[start - 1][1] if mapping else start
            if left < previous:
                continue
            previous = right
            rects = {}
            for _, line, box in passage[left:right]:
                if box is not None:
                    rects.setdefault(line, pymupdf.Rect()).include_rect(box)
            boxes = relative_boxes(bounds, rotate, rects.values())
            if boxes:
                before, after = _context(original, left, right)
                yield {
                    "page": page.number,
                    "level": 0,
                    "text": original[left:right],
                    "boxes": boxes,
                    "before": before,
                    "after": after,
                }


def scan_pdf(path, *, mode, query="", page=0, offset=0):
    """游标按页码、页内已读条数推进。内存只保留一页字形及一批小片段。"""
    search = mode == "search"
    needle = " ".join(_fold(query).split())
    if search and not needle:
        raise ValueError("查找内容为空")
    with pymupdf.open(path) as pdf:
        if not 0 <= page < len(pdf):
            raise IndexError("页码超出范围")
        entries = []
        result = {
            "kind": "search" if search else "headings",
            "entries": entries,
            "page_count": len(pdf),
            "next": None,
            "empty_pages": 0,
            "failed_pages": 0,
        }
        if mode == "outline" and page == 0:
            bookmarks = _bookmarks(pdf)
            if bookmarks:
                end = offset + BATCH_ENTRIES
                return {
                    **result,
                    "kind": "bookmarks",
                    "entries": bookmarks[offset:end],
                    "next": {"page": 0, "offset": end} if end < len(bookmarks) else None,
                }
        stop = min(page + BATCH_PAGES, len(pdf))
        for pno in range(page, stop):
            skip = offset if pno == page else 0
            room = BATCH_ENTRIES - len(entries)
            if room == 0:
                result["next"] = {"page": pno, "offset": 0}
                return result
            try:
                current = pdf[pno]
                if search:
                    lines, chars, gutter = _glyphs(current)
                    has_text = bool(lines)
                    passages = _passages(lines, chars, gutter, "-" in needle or "‐" in needle)
                    hits = _hits(current, passages, needle)
                else:
                    hits, has_text = _headings(current)
                batch = list(islice(hits, skip, skip + room + 1))
            except (ValueError, RuntimeError, IndexError, OverflowError):
                result["failed_pages"] += 1
                continue
            if not has_text:
                result["empty_pages"] += 1
            entries.extend(batch[:room])
            if len(batch) > room:
                result["next"] = {"page": pno, "offset": skip + room}
                return result
        if stop < len(pdf):
            result["next"] = {"page": stop, "offset": 0}
        return result
