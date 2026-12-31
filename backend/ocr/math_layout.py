"""数学密集页不在擦除公式的文字层上重新猜段落，按完整的版面区域取原字形。"""
from collections import defaultdict
from itertools import groupby
import re

import pymupdf

from ocr.reflow import _column
from ocr.small_caps import small_caps_text
from ocr.structure import is_page_noise, norm


_BODY = {"text", "paragraph_title", "doc_title", "abstract"}
_SUPPORTED = _BODY | {"display_formula", "inline_formula", "formula_number", "number"}
_FLAGS = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
_CID = pymupdf.TEXT_USE_CID_FOR_UNKNOWN_UNICODE
_SYMBOLS = {
    "uniontext": "⋃", "uniondisplay": "⋃", "intersectiontext": "⋂",
    "intersectiondisplay": "⋂", "summationtext": "∑", "summationdisplay": "∑",
    "producttext": "∏", "productdisplay": "∏", "mapsto": "↦",
}


def _spans(page, flags, inline=()):
    """当普通词与变量基底共用同一字体时，按原始字形位置切词。"""
    for block in page.get_text("rawdict", flags=flags)["blocks"]:
        for row in block.get("lines", ()):
            for span in row["spans"]:
                chars = span["chars"]
                text = "".join(c["c"] for c in chars)
                if not text.strip():
                    continue
                if " " in text.strip() and any(box.intersects(pymupdf.Rect(span["bbox"])) for _, box in inline):
                    for space, group in groupby(chars, key=lambda c: c["c"].isspace()):
                        if not space:
                            word = list(group)
                            yield {**span, "text": "".join(c["c"] for c in word), "origin": word[0]["origin"],
                                   "bbox": pymupdf.Rect(word[0]["bbox"]) | pymupdf.Rect(word[-1]["bbox"])}
                else:
                    yield {**span, "text": text}


def _encoding(data):
    return {int(cid): _SYMBOLS[label.decode()] for cid, label in
            re.findall(rb"\bdup\s+(\d{1,3})\s+/([A-Za-z]+)\s+put\b", data)
            if label.decode() in _SYMBOLS}


def _symbols(page, name):
    """无 ToUnicode 映射时只认嵌入 Type1 字体中明确写出的符号名，不按 CID 猜字母。"""
    fonts = [f for f in page.get_fonts() if f[2] == "Type1" and f[3].split("+")[-1] == name]
    if len(fonts) != 1:
        return {}
    doc, xref = page.parent, fonts[0][0]
    if doc.xref_get_key(xref, "Encoding")[0] != "null":
        return {}
    data = doc.extract_font(xref)[3].split(b"eexec", 1)[0]
    return _encoding(data)


def _center(span):
    x, y, right, bottom = span["bbox"]
    return (x + right) / 2, (y + bottom) / 2


def unreadable_math_regions(page, regions):
    """含缺码的正文区域编号，可用于附上原页裁片，避免靠残缺的公式阅读。"""
    errors = [_center(s) for s in _spans(page, _FLAGS & ~_CID) if "\ufffd" in s["text"]]
    return {r["order"] for r in regions if r.get("role") in _BODY
            and any(pymupdf.Rect(r["bbox"]).contains(pt) for pt in errors)}


def _recover_symbols(page, spans):
    broken = [s for s in spans if "\ufffd" in s["text"]]
    if not broken:
        return
    tables = {s["font"]: _symbols(page, s["font"]) for s in broken}
    encoded = {(s["font"], s["origin"]): s["text"] for s in _spans(page, _FLAGS | _CID)}
    for span in broken:
        font, text = span["font"], span["text"]
        raw = encoded.get((font, span["origin"]), "")
        if len(raw) == len(text):
            span["text"] = "".join(tables[font].get(ord(code), char) if char == "\ufffd" else char
                                   for char, code in zip(text, raw)).replace("↦→", "↦")


def _math(spans):
    """同一行内框里按字号和基线分上下标。嵌套指标使用自己的局部基线。"""
    size = max(s["size"] for s in spans)
    base = next(s["origin"][1] for s in spans if s["size"] == size)
    parts = []
    scripts = set()
    previous = ""

    def level(s):
        nonlocal previous
        if previous and s["size"] < .62 * size:
            return previous
        dy = s["origin"][1] - base
        previous = ("_" if dy > 0 else "^") if s["size"] < size * .85 and abs(dy) > size * .08 else ""
        return previous

    for op, run in groupby(spans, level):
        items = list(run)
        if op and parts and op not in scripts:
            parts.append(op + "{" + _math(items) + "}")
            scripts.add(op)
            continue
        scripts.clear()
        for s in items:
            t = s["text"].strip()
            if re.fullmatch("[A-Z]+", t) and s["font"].startswith("CMSY"):
                parts.append(r"\mathcal{" + t + "}")
            elif len(t) > 1 and t.isalpha() and not s["font"].startswith("CMMI"):
                parts.append(r"\mathrm{" + t + "}")
            else:
                parts.append(re.sub(r"([{}_#$%&])", r"\\\1", t))
    return "".join(parts)


def _paragraph(spans, inline, compounds=()):
    def formula(s):
        pt = _center(s)
        for i, box in inline:
            if box.contains(pt) or (s["size"] <= 7 and (box + (0, -1.5, 0, 1.5)).contains(pt)):
                return i
        if s["font"].startswith(("CMMI", "CMSY", "CMEX")) or (
                s["font"].startswith("CMR") and re.fullmatch(r"[\s\d()=+<>-]+", s["text"])):
            return -1
        return None

    text = ""
    for rank, group in groupby(spans, formula):
        items = list(group)
        if rank is not None and not any(re.search(r"[a-z]{9,}|[\\^]", s["text"]) for s in items):
            tokens = [r"\(" + _math(items) + r"\)"]
        else:
            tokens = [s["text"].strip() for s in items]
        for token in tokens:
            if text.endswith("-") and token[:1].islower():
                # 同页未换行的复合词可以证明连字符属于原词。
                prefix = re.search(r"[a-zA-Z]+-$", text)
                word = re.match(r"[a-zA-Z]+", token)
                keep = prefix and word and (prefix[0] + word[0]).lower() in compounds
                text = (text if keep else text[:-1]) + token
            elif not text or token[0] in ".,;:!?)" or text.endswith("("):
                text += token
            else:
                text += " " + token
    return text


def ordered_math_blocks(page, regions, gutter, equations, headings):
    """返回 (区域序号, Markdown)。任何正文漏框、跨栏或公式无快照时整页沿用常规管线。"""
    if gutter is None or len(equations) < 2 or not any(r.get("role") == "inline_formula" for r in regions):
        return []
    if any(r.get("role") not in _SUPPORTED or not isinstance(r.get("order"), int) for r in regions):
        return []
    boxes = {r["order"]: pymupdf.Rect(r["bbox"]) for r in regions}
    roles = {r["order"]: r["role"] for r in regions}
    photos = {eq.region_order: eq for eq in equations}
    if len(boxes) != len(regions) or set(photos) != {i for i, role in roles.items() if role == "display_formula"}:
        return []
    body = [i for i in boxes if roles[i] in _BODY]
    order = body + list(photos)
    if {_column(boxes[i], gutter) for i in body} != {0, 1}:
        return []
    if any(_column(boxes[i], gutter) == -1 for i in order):
        return []
    inline = [(i, boxes[i]) for i, role in roles.items() if role == "inline_formula"]
    numbers = [boxes[i] for i, role in roles.items() if role == "number"]
    spans = _spans(page, _FLAGS & ~_CID, inline)
    sections = defaultdict(list)
    for s in spans:
        pt = _center(s)
        if any(eq.box.contains(pt) for eq in equations):
            continue
        if any(box.contains(pt) for box in numbers) and is_page_noise(s["text"].strip()):
            continue
        hits = [i for i in body if boxes[i].contains(pt)]
        if len(hits) != 1:
            return []
        sections[hits[0]].append(s)
    if set(body) != set(sections):
        return []
    prose = [s for group in sections.values() for s in group]
    compounds = {w.lower() for s in prose for w in re.findall(r"[A-Za-z]+-[A-Za-z]+", s["text"])}
    _recover_symbols(page, prose)
    blocks = []
    for i in sorted(order, key=lambda key: (_column(boxes[key], gutter), key)):
        if i in photos:
            blocks.append((i, photos[i].text))
            continue
        group = sections[i]
        if any("\ufffd" in s["text"] for s in group):
            return []
        if roles[i] in {"paragraph_title", "doc_title"}:
            title = small_caps_text(group) or _paragraph(group, [])
            level = headings.get(norm(title), 1 if roles[i] == "doc_title" else 2)
            text = "#" * level + " " + title
        else:
            text = _paragraph(group, inline, compounds)
        blocks.append((i, text))
    return blocks
