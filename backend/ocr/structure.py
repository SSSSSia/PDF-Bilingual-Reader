"""重排、视觉解析和切块共用的 Markdown 结构边界。"""
import re
import unicodedata

HEADING = re.compile(r"^#{1,6}[ \t]+")
FENCE = re.compile(r"^(`{3,}|~{3,}|\$\$|\\\[)")
STANDALONE = re.compile(
    r"^(?:#{1,6}\s|!\[Formula\]\(|`{3,}|~{3,}|\$\$|\\\[|(\*\*|_)[^\n]{1,120}\1$"
    r"|(?=[\d*.+-])[\s\d*_.+±%()-]{5,}$)"
)
IMAGE = re.compile(r"^!\[[^\]]*\]\([^)]+\)$")


# 页脚噪音：纯页码/罗马页码/Page N of N
# 包括带卷号和冒号的期刊页码。
_NOISE_BLOCK = re.compile(
    r"^(?:\d{1,4}|[ivxlcdm]{1,8}|page\s*\d+(?:\s*(?:of|/)\s*\d+)?|\d{1,4}:\d{1,3})$",
    re.IGNORECASE,
)

# 页眉作者行：
# 仅"单姓 + et al."的极短行才算——带逗号/缩写的引用条目（"Smith J, et al."）
# 不匹配，防止误杀参考文献
_RUNNING_HEAD = re.compile(r"^[A-Z][a-zA-Z\-']{1,20}\s+et\s+al\.?$")

# 页眉/页脚固定文案（实测反馈"跨页合并把 'Published as a conference paper
# at ICLR 2024' 吸进正文"）：论文模板每页重复的出版声明/arXiv
# 标识。短块 + 特征短语才判页脚——正文里讨论这些短语的整段不受影响。
# 增补 ACM 期刊页脚（"J. ACM, Vol. 37, No. 4, Article 111.
# Publication date: September 2024."，每页重复，实测挡住跨页续段合并）
_FOOTER_PAT = re.compile(
    r"published\s+as\s+a\s+conference\s+paper"
    r"|arxiv[:\s]*\d{4}\.\d{4,5}"
    r"|proceedings\s+of\s+the\s+\d{2,}"
    r"|all\s+rights\s+reserved"
    r"|©\s*\d{4}"
    r"|j\.\s*[a-z]{2,10},\s*vol\.\s*\d+"
    r"|publication\s+date\s*:",
    re.IGNORECASE,
)
_FOOTER_MAX_CHARS = 140


def is_page_noise(block: str) -> bool:
    """断词和切块共用同一判断。只匹配独立的短段，排除正文中提及这些短语的情况。"""
    return bool(
        _NOISE_BLOCK.match(re.sub(r"\s+", "", block))
        or (len(block) < 60 and _RUNNING_HEAD.match(block))
        or (len(block) < _FOOTER_MAX_CHARS and _FOOTER_PAT.search(block))
    )


def norm(s: str) -> str:
    """只用于比对，兼容全角编号、连字和中文，输出仍用原 Markdown。"""
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", s or "").lower())


def markdown_blocks(md: str) -> list[str]:
    """普通行按空行分段，ATX 标题独立成段，代码/展示公式中的空行原样保留。"""
    out: list[str] = []
    pending: list[str] = []
    closing = ""

    def flush():
        if pending:
            out.append("\n".join(pending).strip())
            pending.clear()

    for line in md.splitlines():
        t = line.strip()
        if closing:
            pending.append(line)
            if (t.endswith(closing) if closing in ("$$", r"\]") else
                    t.startswith(closing) and not t.strip(closing[0])):
                closing = ""
                flush()
        elif not t:
            flush()
        elif m := FENCE.match(t):
            flush()
            pending.append(line)
            opening = m[1]
            closing = r"\]" if opening == r"\[" else opening
            if len(t) >= len(opening) + len(closing) and t.endswith(closing):
                closing = ""
                flush()
        elif HEADING.match(t) or IMAGE.fullmatch(t):
            flush()
            out.append(t)
        else:
            pending.append(line)
    flush()
    return out


def norm_split(body: str, target: str) -> tuple[str, str] | None:
    """必须完整匹配标题，且截止处是词边界。防止把 Calibration-like 拆成两段。"""
    pos = 0
    for i, c in enumerate(body):
        chunk = norm(c)
        if not target.startswith(chunk, pos):
            return None
        pos += len(chunk)
        if pos == len(target):
            end = i + 1
            break
    else:
        return None
    if body.startswith(("**", "__", "_", "*")):
        mark = re.match(r"^(\*{1,2}|_{1,2})", body)[1]
        if not body.startswith(mark, end):
            return None
        end += len(mark)
    if end < len(body) and body[end] not in ":：" and not body[end].isspace():
        return None
    return body[:end], body[end:].strip()


def promote_titles(md: str, titles: list) -> str:
    """把已定位的标题从正文中分离。按长度匹配，保留短正文及原有 Markdown。"""
    if not md or not titles:
        return md
    by_key = {t: level for t, _, level in titles if t}
    ordered = sorted(by_key, key=len, reverse=True)
    out: list[str] = []
    blocks = markdown_blocks(md)
    complete = {norm(block) for block in blocks}
    for block in blocks:
        if HEADING.match(block) or block.startswith(("!", "|", ">", "```", "~~~", "$$", r"\[")):
            out.append(block)
            continue
        key = norm(block)
        if key in by_key:
            out.append("#" * by_key[key] + " " + block)
            continue
        for target in ordered:
            if target in complete or len(target) < 6 or not key.startswith(target):
                continue
            split = norm_split(block, target)
            if split and split[1]:
                head, rest = split
                head = " ".join(head.splitlines())
                if rest.startswith((":", "：")):
                    head, rest = head + rest[0], rest[1:].lstrip()
                out.extend(["#" * by_key[target] + " " + head, rest])
                complete.add(target)
                break
        else:
            out.append(block)
    return "\n\n".join(out)
