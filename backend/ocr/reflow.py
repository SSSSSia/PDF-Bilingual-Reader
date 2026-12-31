"""用 PDF 行坐标修复阅读顺序。只切分能逐行对齐的原文，绝不从 PDF 补写内容。"""
from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass
from statistics import median
import re
import unicodedata

import pymupdf

from ocr.small_caps import restore_heading_spaces, small_caps_text
from ocr.structure import HEADING, IMAGE, STANDALONE, is_page_noise, markdown_blocks, norm

_NUMBER = re.compile(r"^(?:\d{1,3}(?:\.\d+)*[.)]?|[IVX]+\.|[A-Z](?:\.\d+)*\.?)$")
_ATOMIC = re.compile(
    r"^(?:[|>]|[+*-]\s|!\[|`{3}|~~~|\$\$|\\\[|\[\d+\]|"
    r"(?:Figure|Fig\.?|Table|Tab\.?|图|表)\s*\d+\s*[:：.])", re.I
)
_CJK = re.compile(r"[\u3400-\u9fff\u3040-\u30ff]")


@dataclass
class Line:
    text: str
    box: pymupdf.Rect
    size: float
    bold: bool
    block: int
    order: int = 0
    region_order: int | None = None
    paragraph_start: bool = False
    region_role: str | None = None
    small_caps: bool = False

    def __post_init__(self):
        self.key = norm(self.text)


def relative_boxes(bounds, rotate, rects):
    """原文坐标先旋转再裁到可见页，统一映射至预览图的 0–1 坐标。"""
    boxes = []
    for r in rects:
        box = (r * rotate) & bounds
        if not box.is_empty:
            boxes.append([round(n / size, 5) for n, size in zip(
                box, (bounds.width, bounds.height, bounds.width, bounds.height)
            )])
    return boxes


def physical_text_boxes(lines: list[Line], gutter: float | None = None) -> dict:
    """单行或同栏整块的完整文字 → 原页位置。同位置叠印只计一次。"""
    by_text = defaultdict(dict)
    groups = defaultdict(list)

    def add(text, box):
        key = " ".join(text.split())
        if key:
            by_text[key][tuple(round(x) for x in box)] = box

    for line in lines:
        add(line.text, line.box)
        column = 0 if gutter is None else (1 if line.box.x1 <= gutter else
                                          2 if line.box.x0 >= gutter else 0)
        groups[line.block, column].append(line)
    for group in groups.values():
        if len(group) < 2:
            continue
        box = pymupdf.Rect()
        for line in group:
            box |= line.box
        add(" ".join(l.text for l in sorted(group, key=lambda l: l.order)), box)
    return {key: sorted(boxes.values(), key=lambda r: (r.y0, r.x0)) for key, boxes in by_text.items()}


def page_lines(page, exclude=()) -> list[Line]:
    """按行取字形和坐标，不解码图片。同一 PDF 文本块可以含有左右两栏。"""
    flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    lines = []
    for block in page.get_text("dict", flags=flags)["blocks"]:
        if block["type"] != 0:
            continue
        for row in block["lines"]:
            if row.get("dir", (1, 0))[0] < .9:
                continue
            rect = pymupdf.Rect(row["bbox"])
            if any((rect & r).get_area() >= .6 * rect.get_area() for r in exclude):
                continue
            spans = [s for s in row["spans"] if s["text"].strip() and s["size"] > 0]
            if not spans:
                continue
            counts = [len(s["text"].strip()) for s in spans]
            bold = sum(n for n, s in zip(counts, spans)
                       if s["flags"] & 16 or "bold" in s["font"].lower())
            caps = small_caps_text(spans)
            line = Line(caps or " ".join(s["text"].strip() for s in spans), rect,
                        max(s["size"] for s in spans), bold >= .8 * sum(counts),
                        block["number"], len(lines), small_caps=caps is not None)
            if line.key:
                lines.append(line)
    # 只合并同一基线上、彼此相邻的独立编号与标题。并排的两节不能合成一个标题。
    lines.sort(key=lambda l: (l.box.y0, l.box.x0))
    gutter = column_gutter(lines, page.cropbox.width) if any(_NUMBER.fullmatch(l.text) for l in lines) else None
    joined = []
    for line in lines:
        if joined:
            prev = joined[-1]
            if (_NUMBER.fullmatch(prev.text) and not _NUMBER.fullmatch(line.text)
                    and not (gutter is not None and prev.box.x1 <= gutter <= line.box.x0)
                    and abs(line.box.y0 - prev.box.y0) <= 2
                    and -1 <= line.box.x0 - prev.box.x1 <= 3 * line.size):
                joined[-1] = Line(prev.text + " " + line.text, prev.box | line.box,
                                  line.size, line.bold, line.block, prev.order, small_caps=line.small_caps)
                continue
        joined.append(line)
    return joined


def bind_regions(lines: list[Line], regions) -> dict[int, list[Line]]:
    """把模型检测框与文字层对齐。同一行只属于一个区域，缺失的框不生成新文字。"""
    boxes = []
    for r in regions or []:
        if (not isinstance(r.get("order"), int) or r.get("label") in ("abandon", "table", "figure")
                or r.get("role") in ("inline_formula", "formula_number")
                or len(r.get("bbox") or []) != 4):
            continue
        rect = pymupdf.Rect(r["bbox"])
        if not rect.is_empty:
            boxes.append((rect, r["order"], r.get("role"), r.get("conf", 1.)))
    bound = defaultdict(list)
    if not boxes:
        return bound
    for line in lines:
        area = max(1, line.box.get_area())
        matches = [
            ((line.box & rect).get_area() / area, conf, order, role)
            for rect, order, role, conf in boxes if rect.intersects(line.box)
        ]
        if not matches:
            continue
        fraction, _, order, role = max(matches, key=lambda m: m[:2])
        if fraction < .5:
            continue
        line.region_order = order
        line.region_role = role
        line.paragraph_start = not bound[order] and role in ("text", "abstract", "reference_content")
        bound[order].append(line)
    return bound


def column_gutter(lines: list[Line], width: float) -> float | None:
    """两侧均需有数行宽度足够、纵向重叠的正文。优先使用实际留白，兼容偏心栏沟。"""
    if width <= 0:
        return None
    rows = [l.box for l in lines if len(l.key) >= 9 and l.box.width >= .16 * width]
    right = [r for r in rows if .43 * width <= r.x0 <= .63 * width and r.x1 > .66 * width]
    if len(right) < 3:
        return None
    # 居中的署名、短标题也可能落在这个范围。以大多数正文的起点估计右栏边界。
    edge = median(r.x0 for r in right)
    left = [r for r in rows if r.x0 < .34 * width and r.x1 <= edge - 2]
    if len(left) < 3:
        return None
    lo = max(min(r.y0 for r in group) for group in (left, right))
    hi = min(max(r.y1 for r in group) for group in (left, right))
    if any(sum(lo <= r.y0 < hi for r in group) < 2 for group in (left, right)):
        return None
    gutter = min(edge - 1, max(width * .5, max(r.x1 for r in left) + 1))
    # 三栏和表格中的中列会在正文旁同时穿过拟定的分隔线。
    if sum(1 for r in rows if r.x0 < gutter < r.x1
           and any(abs(r.y0 - other.y0) < 2 for other in left + right)) >= 3:
        return None
    return gutter


def _column(rect, gutter):
    if gutter is None or rect.x1 <= gutter:
        return 0
    if rect.x0 >= gutter:
        return 1
    return -1  # 跨过栏沟的独占行


def inset_passage(rows: list[Line], lines: list[Line], gutter: float | None, body: float) -> bool:
    """前文以冒号引出、结束后退回原边距的同字号缩进段。只在同栏内核实。"""
    if len(rows) < 2 or not body or not rows[-1].text.rstrip("”’\"'）)").endswith(tuple("。！？.?!")):
        return False
    start, end = rows[0].box, rows[-1].box
    col = _column(start, gutter)
    if col < 0 or any(
        r.bold or abs(r.size - body) > body * .06 or _column(r.box, gutter) != col
        or abs(r.box.x0 - start.x0) > body * .6 for r in rows
    ):
        return False
    nearby = [ln for ln in lines if _column(ln.box, gutter) == col
              and abs(ln.box.x0 - start.x0) <= 4 * body]
    before = max((ln for ln in nearby if ln.box.y1 <= start.y0),
                 key=lambda ln: ln.box.y1, default=None)
    after = min((ln for ln in nearby if ln.box.y0 >= end.y1),
                key=lambda ln: (ln.box.y0, ln.box.x0), default=None)
    return bool(before and after and before.text.endswith((":", "："))
                and start.y0 - before.box.y1 < 4 * body and after.box.y0 - end.y1 < 4 * body
                and start.x0 - before.box.x0 >= body
                and abs(before.box.x0 - after.box.x0) <= .6 * body)


def split_physical_blocks(page, logical_starts=()) -> list:
    """原版对照的锚点也要分栏，防止同一原始块的矩形覆盖两栏。"""
    raw = page.get_text("blocks")
    if not any(b[4].strip().count("\n") for b in raw):
        return raw
    lines = page_lines(page)
    gutter = column_gutter(lines, page.cropbox.width)
    starts = _paragraph_starts(lines, gutter)
    # 同字号的节与小节可能属于同一个 PDF 文本块。已确认的逻辑段首也是切分证据。
    starts.update(key[:22] for key in logical_starts if len(key) >= 4 or _CJK.search(key))
    grouped = defaultdict(list)
    for line in lines:
        grouped[line.block].append(line)
    out = []
    for b in raw:
        group = grouped[b[5]]
        if len(group) <= 1:
            out.append(b)
            continue
        # 保留每段的联合矩形，避免长段逐行挂载后触发坐标数上限。
        runs = []
        # 同栏内保留 PDF 流顺序，按 y 重排会把上下标移到词外甚至行末。
        for line in sorted(group, key=lambda l: (_column(l.box, gutter), l.order)):
            prev = runs[-1][-1] if runs else None
            separate_row = prev and line.box.y0 - prev.box.y0 > .65 * max(line.size, prev.size)
            if (not prev or _column(prev.box, gutter) != _column(line.box, gutter)
                    or line.key[:22] in starts or _ATOMIC.match(line.text)
                    or (separate_row and (abs(prev.size - line.size) > 1.5 or prev.bold != line.bold))
                    or line.box.y0 - prev.box.y0 > line.size * 1.8):
                runs.append([])
            runs[-1].append(line)
        if len(runs) == 1:
            out.append(b)
            continue
        for run in runs:
            box = pymupdf.Rect()
            for line in run:
                box |= line.box
            out.append((*box, "\n".join(l.text for l in run), *b[5:]))
    return out


def _empty_table_shell(block: str, raw_key: str) -> bool:
    """图内网格可能被输出为空表。仅丢弃无正文、且表头在文字层完全不存在的占位表。"""
    rows = block.splitlines()
    if (not raw_key or len(rows) < 3 or not rows[0].startswith("|")
            or "-" not in rows[1] or not re.fullmatch(r"[|:\s-]+", rows[1])
            or any(not re.fullmatch(r"\s*\|[|\s]*", row) for row in rows[2:])):
        return False
    headers = [norm(c) for c in rows[0].split("|") if c.strip()]
    return all(h and h not in raw_key for h in headers)


def clean_text_fragments(md: str, raw_blocks: list, lines=()) -> str:
    """仅清理文字层提取器的可核实重复和断词。视觉识别结果不经过这一步。"""
    if not raw_blocks or not md:
        return md
    raw = "\n".join(b[4] for b in raw_blocks)
    # 某些段落包含强调或链接，不能逐行拆开重组。原文行末连字符仍能证实断词。
    broken = set(re.findall(r"([A-Za-z]+)[-\u00ad]\s*\n\s*([a-z]+)", raw))

    def repair_word(match):
        if (match[1], match[2]) in broken:
            return match[1] + match[2]
        return match[0]

    def compact(text):
        # 保留标点、大小写和数学符号。只忽略提取器用于上下标和强调的标记。
        return re.sub(r"[\s*_\[\]]", "", unicodedata.normalize("NFKC", text))

    parts = markdown_blocks(md)
    if any(p.startswith("|") for p in parts):
        raw_key = norm(raw)
        parts = [p for p in parts if not _empty_table_shell(p, raw_key)]
    source = [compact(b[4]) for b in raw_blocks]
    keys = [compact(b) for b in parts]
    # 有重叠的上标可能在别的栏又被单独输出。只移除完整段落已包含且超过
    # PDF 实际出现次数的多余片段，不能因正文提到标题而去掉标题。
    for i in sorted(range(len(parts)), key=lambda i: -len(parts[i])):
        block, key = parts[i], keys[i]
        # 整行被提取两次时，要求它在原始文本中只出现一次，另一次位于更长
        # 的段内。独立短标签和原文中确实重复的行均不删除。
        unique_row = (20 <= len(key) <= 140 and key in source
                      and sum(s.count(key) for s in source) == 1)
        if (not key or len(key) > 140 or ("[" not in block and not unique_row) or "](" in block
                or HEADING.match(block) or _ATOMIC.match(block) or (key in source and not unique_row)):
            continue
        if not any(len(other) > len(key) and key in other for other in keys):
            continue
        expected = sum(s.count(key) for s in source)
        if expected and sum(s.count(key) for s in keys) > expected:
            parts[i] = keys[i] = ""
    if broken:
        for i, block in enumerate(parts):
            if not (_ATOMIC.match(block) or HEADING.match(block) or "`" in block or "$" in block):
                parts[i] = re.sub(r"\b([A-Za-z]+)\n([a-z]+)\b", repair_word, block)
    # 上下标常使提取器插入多余空段。合并必须在同一原始块，或同一正文区域内
    # 找到连续的原始字形。此处用 PDF 内容流顺序，避免按 y 排序把上下标换位。
    groups = defaultdict(list)
    for line in sorted(lines, key=lambda ln: ln.order):
        if line.region_order is not None and line.region_role in ("text", "abstract"):
            groups[line.region_order].append(line.text)
    runs = [compact("".join(group)) for group in groups.values()]
    kept = []
    for block in filter(None, parts):
        prev = kept[-1] if kept else ""
        variable = re.match(r"^_[^\s_]+_(?:\s|$)", block)
        if (prev and ((block[:1].islower() and "[" in prev[-80:]) or variable)
                and not (_ATOMIC.match(prev) or STANDALONE.match(prev)
                         or _ATOMIC.match(block) or STANDALONE.match(block))
                and not compact(prev[-20:]).endswith((".", "?", "!", ":", "。", "？", "！", "："))):
            end = compact(prev[-80:])[-24:]
            start = compact(block[:80])[:24]
            boundary = end + start
            if (min(len(end), len(start)) >= 8 and sum(boundary in s for s in source) == 1
                    or len(end) >= 8 and len(start) >= 2 and sum(boundary in s for s in runs) == 1):
                kept[-1] += " " + block
                continue
        kept.append(block)
    return "\n\n".join(kept)


@dataclass
class _Piece:
    text: str
    line: Line | None
    source: int
    exact: bool = False


def _chunks(body: str, matched: list[Line]) -> list[str] | None:
    """归一化仅用于定位。截取原始片段，保留大小写、标点和图文内容。"""
    if len(matched) == 1:
        return [body]
    if any(c in body for c in ("$", "`", "[", "]", "|", "_", "\\", "*")):
        return None
    result = []
    start = 0
    # NFKC 可令一个 PDF 连字展开为多个字母，不能直接用归一化下标切原串。
    pos = 0
    for line in matched[:-1]:
        n = 0
        while n < len(line.key) and pos < len(body):
            n += len(norm(body[pos]))
            pos += 1
        if n != len(line.key):
            return None
        while pos < len(body) and not body[pos].isspace() and not norm(body[pos]):
            pos += 1
        if pos >= len(body):
            return None
        if not body[pos].isspace() and not _CJK.search(body[pos - 1:pos + 1]):
            return None
        result.append(body[start:pos].strip())
        start = pos
    result.append(body[start:].strip())
    return result


def _locate(block, source, index, headings):
    """整段无法完整对应时，仅尝试定位段首，保留整个段落及其 Markdown。"""
    if IMAGE.fullmatch(block) or block.startswith(("```", "~~~", "$$", r"\[")):
        return [_Piece(block, None, source)]
    key = norm(re.sub(r"\[([^]]+)\]\([^)]+\)", r"\1", block))
    if not key:
        return [_Piece(block, None, source)]
    pos = 0
    matches = []
    while pos < len(key):
        candidates = [l for l in index[key[pos]] if key.startswith(l.key, pos)]
        if not candidates:
            break
        line = max(candidates, key=lambda l: len(l.key))
        if sum(l.key == line.key for l in candidates) > 1:
            break
        matches.append(line)
        pos += len(line.key)
    anchor = matches[0] if matches else None
    if not anchor and len(key) >= 12:
        hits = [l for l in index[key[0]] if l.key.startswith(key[:24])]
        if len(hits) == 1:
            anchor = hits[0]
    if key in headings and not _ATOMIC.match(block):
        return [_Piece("#" * headings[key] + " " + HEADING.sub("", block), anchor, source)]
    if pos != len(key) or _ATOMIC.match(block):
        return [_Piece(block, anchor, source)]
    body = block
    if all(l.key in headings for l in matches):
        # pymupdf4llm 有时把同一行左右两个标题包在同一对 ** 里。
        body = HEADING.sub("", body).replace("**", "").strip()
    elif HEADING.match(block) and matches[0].key not in headings:
        return [_Piece(block, anchor, source)]
    parts = _chunks(body, matches)
    if not parts:
        return [_Piece(block, anchor, source)]
    pieces = []
    for text, line in zip(parts, matches):
        level = headings.get(line.key)
        if level:
            text = "#" * level + " " + HEADING.sub("", text)
        pieces.append(_Piece(text, line, source, True))
    return pieces


def _locate_by_region(pieces, lines):
    """上下标或公式会使单行定位失败。整段首尾都只匹配同一模型区域时补上位置。"""
    groups = defaultdict(list)
    for line in sorted(lines, key=lambda ln: ln.order):
        if line.region_order is not None and line.region_role in (
                "text", "abstract", "footnote", "vision_footnote", "figure_title"):
            groups[line.region_order].append(line)
    anchors = defaultdict(list)
    for group in groups.values():
        key = "".join(l.key for l in group)
        if len(key) >= 24:
            anchors[(key[:12], key[-12:])].append(group[0])
    if not anchors:
        return
    for p in pieces:
        if p.line or IMAGE.fullmatch(p.text) or STANDALONE.match(p.text) or _ATOMIC.match(p.text):
            continue
        key = norm(p.text)
        hits = anchors.get((key[:12], key[-12:]))
        if len(key) >= 24 and hits and len(hits) == 1:
            p.line = hits[0]


def _order(pieces, gutter):
    """通栏行切分上下阅读区，每个区先左后右。无法定位的内容不单独移动。"""
    located = [p.line for p in pieces if p.line]
    expected = sum(p.line is not None or not IMAGE.fullmatch(p.text) for p in pieces)
    if not located or len(located) * 3 < 2 * expected:
        return pieces
    columns = [_column(l.box, gutter) for l in located]
    ranks = [line.region_order for line in located if line.region_order is not None]
    model_order = len(set(ranks)) >= 2 and len(ranks) * 3 >= 2 * expected
    if gutter is None and not model_order:
        # 跨页或跨栏信息不足时，只有每段都唯一定位、横向有共同交集的单栏可按 y 纠正。
        if (len(located) < 3 or len(located) != expected
                or max(l.box.x0 for l in located) >= min(l.box.x1 for l in located)
                or len({l.box.y0 for l in located}) != len(located)):
            return pieces
    elif gutter is not None and min(columns.count(0), columns.count(1)) < 2 and not model_order:
        return pieces
    # 标题下双栏排列的作者和单位要在摘要之前读完，不能混进右栏正文。
    breaks = sorted(l.box.y0 for l, col in zip(located, columns) if col == -1)
    breaks.extend(l.box.y0 - .5 * l.size for l in located if l.key in ("abstract", "摘要"))
    breaks.sort()
    keys = []
    for p in pieces:
        if p.line and model_order and gutter is None:
            order = p.line.region_order
            keys.append((order, p.line.box.y0, p.line.box.x0) if order is not None else None)
        elif p.line:
            r = p.line.box
            # 栏沟明确时不能让模型在两栏之间来回跳。区内有完整信号才按预测次序读。
            order = p.line.region_order if model_order and len(ranks) == len(located) else 0
            keys.append((bisect_right(breaks, r.y0), _column(r, gutter), order, r.y0, r.x0))
        else:
            keys.append(None)
    # 图片跟随后面的图注，其余未定位段跟随前一段。稳定排序保留局部顺序。
    for i in range(len(keys) - 2, -1, -1):
        if pieces[i].line is None and IMAGE.fullmatch(pieces[i].text):
            keys[i] = keys[i+1]
    last = next(k for k in keys if k is not None)
    for i, key in enumerate(keys):
        last = keys[i] = key or last
    return [pieces[i] for i in sorted(range(len(keys)), key=keys.__getitem__)]


def reading_lines(lines: list[Line], gutter: float | None) -> list[Line]:
    """导航和重排共享分区、通栏与分栏顺序，保留原行与字形的对应关系。"""
    return [p.line for p in _order([_Piece(line.text, line, i) for i, line in enumerate(lines)], gutter)]


def _continues(a: _Piece, b: _Piece, gutter) -> bool:
    if not a.exact or not b.exact or STANDALONE.match(a.text) or STANDALONE.match(b.text):
        return False
    x, y = a.line, b.line
    if x.region_role and y.region_role and x.region_role != y.region_role:
        return False
    if _column(x.box, gutter) != _column(y.box, gutter):
        return False
    if abs(x.size - y.size) > max(.8, .1 * x.size):
        return False
    if y.paragraph_start and a.text.endswith((".", "?", "!", "。", "？", "！", "”")):
        return False
    step = (y.box.y0 - x.box.y0) / x.size
    # 段前空白、首行缩进和字号切换是强分段证据。
    if not .6 <= step <= 1.65 or y.box.x0 - x.box.x0 > .75 * x.size:
        return False
    if x.block == y.block or a.source == b.source:
        return True
    return not a.text.endswith((".", "!", "?", "。", "！", "？", ":", "："))


def _join(a, b):
    if a.endswith(("-", "\u00ad")) and b[:1].islower():
        return a[:-1] + b
    if _CJK.search(a[-1:]) or _CJK.search(b[:1]):
        return a + b
    return a + " " + b


def _flowing_edges(lines, gutter):
    """没有大小写续句线索时，要求 PDF 内容流也从写满的左栏转到顶格的右栏。"""
    body = sorted((l for l in lines if l.region_role == "text"), key=lambda l: l.order)
    left = [l for l in body if _column(l.box, gutter) == 0]
    right = [l for l in body if _column(l.box, gutter) == 1]
    if min(len(left), len(right)) < 3:
        return set()
    edge = max(l.box.x1 for l in left)
    start = min(l.box.x0 for l in right)
    return {
        (x.region_order, y.region_order) for x, y in zip(body, body[1:])
        if x.order < y.order and x.region_order != y.region_order
        and 0 <= edge - x.box.x1 <= x.size and 0 <= y.box.x0 - start <= .5 * y.size
        and x.box.y0 > y.box.y0 and x.box.x1 <= gutter <= y.box.x0
    }


def _column_continuation(left: str, right: str, flowing: bool) -> bool:
    """两栏交界处只认明确的续句，或跨栏后才闭合的括号。"""
    if left.endswith((".", "?", "!", ":", ";", "。", "？", "！", "：", "；", "”", '"')):
        return False
    if right[:1].islower():
        return True
    if flowing and (right[:1].isupper() or _CJK.match(right)
                    or re.match(r"^_[a-zA-Z]\b[^_\n]*_\s", right)):
        return True
    for start, end in (("(", ")"), ("（", "）"), ("[", "]"), ("【", "】")):
        # 只看栏尾尚未闭合的括号，段中较早的列表编号 1)、2) 与它无关。
        if (left.rfind(start) > left.rfind(end) and end in right
                and start not in right.split(end, 1)[0]):
            return True
    return False


def _join_across_columns(blocks, anchors, gutter, endings, lines):
    """图注、脚注保留为独立块。标题、未知块和普通正文均会中断候选续句。"""
    result = []
    pending = None
    edges = _flowing_edges(lines, gutter)
    for pos, (text, line) in enumerate(zip(blocks, anchors)):
        if (IMAGE.fullmatch(text) and not STANDALONE.match(text)) or (line and line.region_role in (
                "footnote", "vision_footnote", "figure_title") and not HEADING.match(text)):
            result.append(text)
            continue
        if (not line or line.region_role != "text" or STANDALONE.match(text) or is_page_noise(text)
                or _ATOMIC.match(text)):
            pending = None
            result.append(text)
            continue
        column = _column(line.box, gutter)
        if pending and column == 1:
            idx, start = pending
            pending = None
            first = result[idx]
            flowing = (start.region_order, line.region_order) in edges
            # 低定位覆盖率下可能仍是横向交错顺序。后面还有同区左栏正文时，
            # 不能拿右栏首词续接左栏中段，尤其不能将两个无关的词粘成一个。
            interleaved = any(other is not None and other.region_role == "text"
                              and _column(other.box, gutter) == 0
                              and other.box.y0 > start.box.y0 for other in anchors[pos + 1:])
            if (not interleaved and abs(line.size - start.size) <= max(.8, .1 * start.size)
                    and _column_continuation(first, text, flowing)):
                if (endings and text[:1].islower() and first[-1:].isalpha()
                        and norm(first).endswith(tuple(endings))):
                    result[idx] = first + text
                else:
                    result[idx] = _join(first, text)
                continue
        pending = (len(result), line) if column == 0 else None
        result.append(text)
    return result


def _join_titles(blocks, headings):
    """还原跨行标题，包括每行单独带 #、空行或强调标记的提取结果。"""
    if not headings:
        return blocks
    isolated = []
    for block in blocks:
        if _ATOMIC.match(block) or "\n" not in block:
            isolated.append(block)
            continue
        pending = []
        rows = block.splitlines()
        start = 0
        while start < len(rows):
            # 一个段落内可能连续排了多节，编号与节名也可能单独占一行。
            stop = next((end for end in range(min(start + 3, len(rows)), start, -1)
                         if norm(" ".join(rows[start:end])) in headings), None)
            if stop:
                if pending:
                    isolated.append("\n".join(pending))
                    pending.clear()
                isolated.append(" ".join(rows[start:stop]))
                start = stop
            else:
                pending.append(rows[start])
                start += 1
        if pending:
            isolated.append("\n".join(pending))
    blocks = isolated
    out = []
    i = 0
    while i < len(blocks):
        block = blocks[i]
        i += 1
        if _ATOMIC.match(block):
            out.append(block)
            continue
        rows = block.splitlines()
        # 仅使用逐字匹配的完整标题，不靠截断前缀给长段加 #。
        if len(rows) > 1 and norm(block) in headings:
            block = " ".join(HEADING.sub("", row) for row in rows)
        key = norm(block)
        if key and len(key) < 140 and key not in headings and any(k.startswith(key) for k in headings):
            combined = [HEADING.sub("", block)]
            for j in range(i, min(i+2, len(blocks))):
                if _ATOMIC.match(blocks[j]):
                    break
                combined.append(HEADING.sub("", blocks[j]))
                if norm(" ".join(combined)) in headings:
                    block = " ".join(combined)
                    i = j + 1
                    break
        out.append(block)
    return out


def _paragraph_starts(lines, gutter):
    """优先采用版面模型段首，同时利用同栏缩进和段前距补充边界。"""
    starts = {line.key[:22] for line in lines if line.paragraph_start and len(line.key) >= 10}
    previous = {}
    for line in lines:
        col = _column(line.box, gutter)
        prev = previous.get(col)
        previous[col] = line
        if not prev or len(line.key) < 10 or abs(prev.size - line.size) > 1:
            continue
        if not prev.text.endswith((".", "?", "!", "。", "？", "！", "”")):
            continue
        dy = (line.box.y0 - prev.box.y0) / line.size
        indent = (line.box.x0 - prev.box.x0) / line.size
        if .7 < dy < 3.5 and (.65 <= indent < 3 or dy > 1.65):
            starts.add(line.key[:22])
    return starts


def _split_indented(block, starts):
    """局部对齐允许段内存在超链接、断词和 OCR 差异。避免在标记内部切分。"""
    if not starts or _ATOMIC.match(block) or HEADING.match(block):
        return [block]
    key = norm(block)
    cuts = {key.find(head) for head in starts if key.count(head) == 1}
    cuts.discard(0)
    if not cuts:
        return [block]
    out = []
    start = pos = 0
    for i, c in enumerate(block):
        if pos in cuts and norm(c):
            left = block[start:i].rstrip()
            if (left.endswith((".", "?", "!", "。", "？", "！", "”"))
                    and all(left.count(mark) % 2 == 0 for mark in ("**", "_", "$", "`"))
                    and left.count("[") == left.count("]")):
                out.append(left)
                start = i
        pos += len(norm(c))
    out.append(block[start:])
    return out


def _locate_rows(block, source, index, headings):
    """单行 OCR 差异不应导致整段拒绝分栏。仅使用唯一且首尾都匹配的同一行。"""
    pieces = _locate(block, source, index, headings)
    if (len(pieces) > 1 or "\n" not in block or _ATOMIC.match(block)
            or any(c in block for c in ("$", "`", "[", "]", "|", "_", "\\", "*"))):
        return pieces
    rows = []
    for text in block.splitlines():
        text = text.strip()
        key = norm(text)
        if not key:
            return pieces
        matches = [l for l in index[key[0]] if l.key == key or (
            len(key) >= 22 and l.key.startswith(key[:9]) and l.key.endswith(key[-9:])
            and abs(len(l.key) - len(key)) < len(key) * .25
        )]
        if len(matches) != 1:
            return pieces
        rows.append(_Piece(text, matches[0], source, True))
    return rows


def _restore_page_break(text: str, lines: list[Line]) -> str:
    """提取器可能提前删掉页末的断词符。仅在末行唯一且有实际字形时还原。"""
    if not text[-1:].isalpha() or STANDALONE.match(text) or _ATOMIC.match(text):
        return text

    def compact(s):
        return re.sub(r"[\s*_]", "", unicodedata.normalize("NFC", s))

    plain = compact(text)
    candidates = []
    for line in lines:
        raw = line.text.rstrip()
        end = raw.endswith(("-", "\u00ad"))
        content = raw[:-1] if end else raw
        suffix = compact(content)
        if len(suffix) >= 12 and plain.endswith(suffix):
            candidates.append((len(suffix), end and content[-1:].isalpha()))
    if candidates:
        length = max(n for n, _ in candidates)
        if [broken for n, broken in candidates if n == length] == [True]:
            return text + "-"
    return text


def restore_last_break(blocks: list[str], lines: list[Line]) -> None:
    """只看切块后仍会保留的最后一块，不能跳过标题、公式或图注。"""
    for i in range(len(blocks) - 1, -1, -1):
        if not is_page_noise(blocks[i]):
            blocks[i] = _restore_page_break(blocks[i], lines)
            return


def repair_page(md: str, lines: list[Line], gutter: float | None, headings: dict,
                *, equations: list[Line] | None = None) -> str:
    """识别有依据的行边界和标题。低置信段落、结构块及未匹配字符始终保留。"""
    if (not lines or not md) and not equations:
        return md
    index = defaultdict(list)
    for line in lines:
        if len(line.key) >= 4 or line.key in headings:
            index[line.key[0]].append(line)
    pieces = []
    starts = _paragraph_starts(lines, gutter)
    for block in _join_titles(markdown_blocks(md), headings):
        for part in _split_indented(block, starts):
            pieces.extend(_locate_rows(part, len(pieces), index, headings))
    _locate_by_region(pieces, lines)
    # 给独立公式一个真实坐标。即使整页证据不足以重排，也尽量留在下一段前。
    for eq in equations or []:
        idx = next((i for i, p in enumerate(pieces)
                    if p.line and p.line.region_order is not None
                    and p.line.region_order > eq.region_order), len(pieces))
        pieces.insert(idx, _Piece(eq.text, eq, -1))
    pieces = _order(pieces, gutter)
    out = []
    anchors = []
    prev = None
    # 提取器会清除 PDF 行末连字符，跨栏续词仍会在 Markdown 中残留空段。
    endings = {l.key for l in lines if len(l.key) >= 12 and l.text.endswith(("-", "\u00ad"))}
    for p in pieces:
        # 小写的罗马页码也可能被误当成跨栏续词。
        connect = prev and not is_page_noise(p.text) and not is_page_noise(prev.text)
        if (connect and endings and p.text[:1].islower() and out[-1][-1:].isalpha()
                and not (prev.line and p.line and prev.line.region_role and p.line.region_role
                         and _column(prev.line.box, gutter) != _column(p.line.box, gutter))
                and not (prev.line and p.line and prev.line.region_role and p.line.region_role
                         and prev.line.region_role != p.line.region_role)
                and not STANDALONE.match(out[-1]) and not _ATOMIC.match(out[-1])
                and norm(out[-1]).endswith(tuple(endings))):
            out[-1] += p.text
        elif connect and _continues(prev, p, gutter):
            out[-1] = _join(out[-1], p.text)
        else:
            out.append(p.text)
            anchors.append(p.line)
        prev = p
    if gutter is not None:
        out = _join_across_columns(out, anchors, gutter, endings, lines)
    if endings:
        restore_last_break(out, lines)
    if any(ln.small_caps for ln in lines):
        out = [restore_heading_spaces(block, lines) for block in out]
    # 表格里的井号是印在原页上的字符。只转义与 PDF 实际行首相符的字面井号。
    literal = {ln.text for ln in lines if ln.text.startswith("# ") and ln.key not in headings}
    return "\n\n".join(
        "\\" + t if any(t == s or t.startswith(s + " ") for s in literal) else t for t in out
    )
