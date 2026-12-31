"""由 PDF 的字号切换和字形距离恢复小型大写标题里的单词边界。"""
from collections import defaultdict
from itertools import pairwise
import re

from ocr.structure import norm


def small_caps_text(spans: list[dict]) -> str | None:
    """只合并基线一致、字号交替的大写字母。正文、上下标和等字号行沿用原提取。"""
    if len(spans) < 2 or any(not s["text"].strip() or s["size"] <= 0 for s in spans):
        return None
    raw = "".join(s["text"] for s in spans)
    if not raw.isupper() or not re.search(r"[A-Z]{3}", raw):
        return None
    em = max(s["size"] for s in spans)
    if not .65 <= min(s["size"] for s in spans) / em <= .92:
        return None
    y = spans[0]["origin"][1]
    if any(s["flags"] & 1 or abs(s["origin"][1] - y) > .09 * em for s in spans):
        return None
    parts = [spans[0]["text"].strip()]
    joined = False
    for prev, cur in pairwise(spans):
        a, b = prev["text"][-1], cur["text"][0]
        gap = cur["bbox"][0] - prev["bbox"][2]
        if a.isspace() or b.isspace() or gap > .12 * em:
            parts.append(" ")
        elif a.isalpha() and b.isalpha() and abs(prev["size"] - cur["size"]) > .07 * em:
            joined = True
        parts.append(cur["text"].strip())
    return "".join(parts) if joined else None


_TITLE = re.compile(r"^(?:#{1,6}[ \t]+)?(\*{1,2}|_{1,2}|)([^*_$`\n]+)\1$")


def restore_heading_spaces(text: str, lines) -> str:
    """只在整行或同一 PDF 文本块逐字相符时修空格。保留 Markdown、标点和编号。"""
    if not text or not text[:12].isupper() or " " not in text:
        return text
    if not text.isupper():
        # 旧版有时将图表题注和下一段拼在一起。只在后半段也有物理行佐证时处理。
        split = re.search(r"\s+(?=\S*[a-z])", text)
        if not split or not text[:split.start()].isupper():
            return text
        suffix = norm(text[split.end():])
        if not any(len(ln.key) >= 12 and suffix.startswith(ln.key) for ln in lines):
            return text
        return restore_heading_spaces(text[:split.start()], lines) + text[split.start():]
    match = _TITLE.fullmatch(text)
    if not match:
        return text
    key = "".join(match[2].split())
    # 表号常单占一行，标题可能换行。同一页另一栏的内容不能插入。
    blocks = {ln.block for ln in lines if ln.small_caps}
    if not blocks:
        return text
    groups = defaultdict(list)
    choices, plain = set(), set()
    for line in lines:
        if line.block in blocks:
            groups[line.block].append(line)
        if not line.small_caps and "".join(line.text.split()) == key:
            plain.add(line.text)
    for group in groups.values():
        rows = sorted(group, key=lambda ln: ln.order)
        for start, first in enumerate(rows):
            if not key.startswith("".join(first.text.split())):
                continue
            value = ""
            seen_caps = False
            for other in rows[start:]:
                value = value + " " + other.text if value else other.text
                seen_caps |= other.small_caps
                compact = "".join(value.split())
                if not key.startswith(compact):
                    break
                if key == compact:
                    if seen_caps:
                        choices.add(value)
                    break
    if len(choices) != 1 or plain - choices:
        return text
    return text[:match.start(2)] + choices.pop() + text[match.end(2):]
