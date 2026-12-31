"""用电子版 PDF 的文字层生成 Markdown，结合原页字形、书签和版面区域修正结构。

图表在本地生成快照。混排、缺字或无文字层页面仍可能需要视觉识别。
"""
import os
import re
import unicodedata
from bisect import bisect_right
from collections import Counter

import pymupdf
from ocr.structure import FENCE, markdown_blocks, norm as _md_norm, promote_titles
from ocr.reflow import clean_text_fragments, page_lines, column_gutter, physical_text_boxes, repair_page
from ocr.display_math import snapshot_equations
from ocr.math_layout import ordered_math_blocks
from ocr.ruled_tables import ruled_tables

# pymupdf/pymupdf4llm 版本钉扎在 1.26.4/0.0.27：
# pymupdf4llm≥1.28 引入的 Layout 引擎（onnx 版面模型）有两个致命问题——
# ① helper 链无条件硬导入 onnxruntime，PyInstaller onefile 冻结环境原生
#    段错误（msvcp140 运行库冲突类，collect-all 也压不住），打包版后端
#    启动即崩（白屏+门禁卡死事故根因）；② 输出结构与全部 textlayer 清洗
#    规则的调优基线（classic 管线）不同。0.0.27 天然 classic、无 onnxruntime
#    依赖。sys.modules 桩防 pymupdf 侧未来自动导入 layout。
import sys as _sys

_sys.modules.setdefault("pymupdf.layout", None)

import pymupdf4llm  # noqa: E402

# 文本层字符数低于该阈值视为"无有效文本层"（扫描页/纯图片页），回退视觉 OCR
MIN_TEXT_CHARS = 120

_IMG_REF = re.compile(r"!\[([^\]]*)\]\(([^)]+)\)")
_HTML_COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)
_BR_TAG = re.compile(r"<br\s*/?>", re.IGNORECASE)
_SUP_TAG = re.compile(r"<sup>(.*?)</sup>", re.IGNORECASE | re.DOTALL)
_SUB_TAG = re.compile(r"<sub>(.*?)</sub>", re.IGNORECASE | re.DOTALL)
# 下划线标签：markdown 无下划线语法，
# 裸 HTML 会原样露出 → 只剥标签保留内容
_U_TAG = re.compile(r"</?u>", re.IGNORECASE)

# ── 双栏页列感知阅读顺序重排──────────
# pymupdf4llm 按 y 带交错输出左右栏（右栏顶部的段落续文
# 被排到摘要之前，还与 Abstract 头粘连）。标准双栏页的真实阅读顺序是
# 左栏自上而下 → 右栏自上而下。判定保守：段落→原始块文本前缀匹配须
# 命中大多数（少数措辞漂移段跟随邻段，见函数内）、左右两侧各 ≥3 个
# 窄块、x 范围有干净分栏沟，否则原样返回。
_MD_NORM_ALPHA = re.compile(r"[^a-z]+")
_COL_WIDE = 0.55  # 块宽超过页宽此比例视为通栏（标题/摘要横排）
# 纯图片引用段（快照锚定插入的 ![Figure](path) 单段）
_IMG_ONLY = re.compile(r"^\s*!\[[^\]]*\]\([^)]+\)\s*$")


def _match_block(h: str, norms: list[str], norms_alpha: list[str]) -> int | None:
    """markdown 段落头 → 原始块下标。先按字母数字匹配，失败退字母级
    （上/下标转换会把 1 变 ¹、n 变 ⁿ，数字级匹配必失败，作者行实测）。

    匹配语义锚定：段落头包含于块内（h in t），或段落以块文本开头
    （h.startswith(t[:24])，VLM 把短块与后继块粘成一段的实测形态）。
    反例禁入：无锚定的子串包含会让表格残块（"C %"→norm 后单字符"c"）
    匹配几乎所有段落（ 6 段全配到一个 w=17 的残块上，
    排序 key 全为垃圾坐标）；<4 字符的头/块过短，宁可不配（跟随邻段）。"""
    if len(h) < 4:
        if len(h) >= 2 and re.search(r"[\u3400-\u9fff]", h) and norms.count(h) == 1:
            return norms.index(h)
        return None
    for i, t in enumerate(norms):
        if t == h:
            return i
    if len(h) > 24:
        # 同页两段开头雷同，先比较完整原文，再回退到前缀窗口。
        for i, t in enumerate(norms):
            if t and (h in t or (len(t) > 24 and h.startswith(t))):
                return i
        h = h[:24]
    ha = _MD_NORM_ALPHA.sub("", h.lower())
    for i, t in enumerate(norms):
        if t and (h in t or (len(t) >= 4 and h.startswith(t[:24]))):
            return i
    if len(ha) >= 12:
        for i, t in enumerate(norms_alpha):
            if t and (ha in t or (len(t) >= 4 and ha.startswith(t[:24]))):
                return i
    return None


def _column_reading_order(raw_blocks: list, md: str, col_rects: list | None = None) -> str:
    """双栏页 markdown 段落重排为列感知顺序（raw_blocks: page.get_text('blocks')）。

    col_rects：版面模型 plain text 区域——块级栏判定
    （左右各 ≥3 窄块）失败的页（右栏整栏一个粗粒度文本块，
    VLM 输出整页乱序而重排被拦）用区域级判定兜底：剔除通栏区域后左右
    各 ≥2 且栏沟干净即确证双栏。None（textlayer 降级路径）= 仅块级判定。"""
    paras = markdown_blocks(md)
    if len(paras) < 5:
        return md
    rects = [pymupdf.Rect(b[:4]) for b in raw_blocks]
    norms = [_md_norm(b[4]) for b in raw_blocks]
    norms_alpha = [_MD_NORM_ALPHA.sub("", (b[4] or "").lower()) for b in raw_blocks]
    page_w = max(r.x1 for r in rects) if rects else 0
    keys: list[tuple[int, float, int] | None] = []
    matched: list[tuple[pymupdf.Rect, bool, bool] | None] = []  # (rect, right, wide)
    for idx, p in enumerate(paras):
        h = _md_norm(p)
        hit = _match_block(h, norms, norms_alpha) if h else None
        if hit is None:
            keys.append(None)
            matched.append(None)
            continue
        r = rects[hit]
        wide = r.width > _COL_WIDE * page_w
        right = (not wide) and r.x0 >= page_w / 2
        keys.append((1 if right else 0, r.y0, idx))
        matched.append((r, right, wide))
    # 文本段定位不到坐标：少数（≤1/3，措辞漂移/行合并实测形态）时跟随
    # 邻段排序键重排（保持原顺序局部性，不跨页乱跳）；大面积对不上
    # （数学页 LaTeX 与文本层逐字符两套表示、参考文献切段差异）说明
    # 版式未被理解，仍整体放弃（防未知版式被搅乱）。纯图片引用段
    # 无对应文本块，不计入失配统计（有快照的页全部
    # 跳过重排，换栏断词的续文永远排在其段头前面）。
    miss = [
        idx
        for idx, k in enumerate(keys)
        if k is None and not _IMG_ONLY.match(paras[idx])
    ]
    if len(miss) > max(1, len(paras) // 3):
        return md
    # 纯图片引用段（快照插在 caption 前的 ![Figure](...)）：坐标匹配不到
    # 文本，跟随其后第一个有 key 的段落（同 key + idx 更小 → 排在其前），
    # 重排时图片与 caption 不拆散
    for idx in range(len(paras)):
        if keys[idx] is None and _IMG_ONLY.match(paras[idx]):
            jdx = idx + 1
            while jdx < len(paras) and _IMG_ONLY.match(paras[jdx]):
                jdx += 1
            if jdx < len(paras) and keys[jdx] is not None:
                keys[idx] = keys[jdx]
    # 定位失败段与页末追加快照（没配到 caption 的）：跟随前一段（局部性）；
    # 页首连续失配段反向跟随后继——两者都不会留在原地挡重排
    for idx in range(1, len(paras)):
        if keys[idx] is None and keys[idx - 1] is not None:
            keys[idx] = keys[idx - 1]
    for idx in range(len(paras) - 2, -1, -1):
        if keys[idx] is None and keys[idx + 1] is not None:
            keys[idx] = keys[idx + 1]
    if any(k is None for k in keys):
        return md
    lefts = [m[0] for m in matched if m and not m[1] and not m[2]]
    rights = [m[0] for m in matched if m and m[1]]
    if (
        len(lefts) < 3
        or len(rights) < 3
        or max(r.x1 for r in lefts) > min(r.x0 for r in rights) + 5
    ):
        # 块级栏判定失败：区域级兜底（剔除通栏区域后左右各 ≥2 + 干净栏沟）。
        # 版面模型按语义切分，右栏整栏一个文本块的粗粒度 PDF 也能正确分栏
        cols = [r for r in (col_rects or []) if r.width <= _COL_WIDE * page_w]
        cl = [r for r in cols if r.x0 < page_w / 2]
        cr = [r for r in cols if r.x0 >= page_w / 2]
        if (
            not cols
            or len(cl) < 2
            or len(cr) < 2
            or max(r.x1 for r in cl) > min(r.x0 for r in cr) + 5
        ):
            return md  # 不像双栏（块级/区域级均未确证）
    # 中间的通栏标题/摘要结束上一组双栏。必须先读完上方右栏，再开始下方左栏。
    breaks = sorted({m[0].y0 for m in matched if m and m[2]})

    def order(idx):
        side, top, anchor = keys[idx]
        band = bisect_right(breaks, top)
        return band, side, top, anchor

    ordered = sorted(range(len(paras)), key=order)
    return "\n\n".join(paras[i] for i in ordered)

# 上/下标字符映射：把 <sup>12</sup> 转成 ¹²，语义不丢失且不再是裸 HTML
_SUP_MAP = str.maketrans("0123456789+-=()ni", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ")
_SUB_MAP = str.maketrans("0123456789+-=()n", "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₙ")

# caption 行锚点（图/表快照插回 markdown 的定位依据）。
# 表格也走快照（既定决策：文本表格转 markdown 必错位，
# 统一按图片处理），所以 Table/表 注同样是有效锚点
_FIG_CAPTION = re.compile(
    r"^\s*(?:Figure|Fig\.?|Table|Table\.?|图|表)\s*\d+", re.IGNORECASE | re.MULTILINE
)
# 单行图/表注匹配（redact 时豁免注文本块用）
_FIG_CAPTION_LINE = re.compile(
    r"^\s*(?:Figure|Fig\.?|Table|Table\.?|图|表)\s*\d+", re.IGNORECASE
)
# 图表区域判定阈值
_MIN_FIG_RATIO = 0.015     # 面积占页面比例下限（过滤图标/装饰线；
                           # 0.03 实测会漏小图片表格——A4 上 150x80pt 的表约 2.5%）
_MAX_FIG_RATIO = 0.92      # 上限（过滤整页背景）
_MAX_FIG_TEXT_CHARS = 2000 # 区域内文本字符上限（兜底：防整页文本框误判；
                           # 矢量图表的轴标签/图例是真实文本，实测可达 1500+）
_FIG_TEXT_COVER_MIN = 0.5  # 版面仲裁：区域内文本被模型 plain
                           # text 区域覆盖 ≥ 此比例判文本框，快照否决——
                           # 实测全语料真图真表 ≤14%、prompt 示例框 ≥60%，
                           # 0.5 落在空档中点（0.596）
_FIG_TEXT_COVER_CHARS = 200  # 仲裁参评的区域内文本下限（小区域覆盖噪声大）
_FIG_SCALE = 2.5           # 快照渲染倍率（与视觉 OCR 一致）
_MERGE_GAP = 12.0          # 区域合并空隙容差（pt）：图表内文字行把绘图簇
                           # 隔开 0~10pt，只并相交矩形会把一张图拆成多条横带
                           # （实测 9.2pt 空隙拆成 4 份）；双栏正文列距 >18pt，
                           # 12pt 不会跨栏误并


def _clean_html(md: str) -> str:
    """数据清理（实测问题：正文中残留 <br>/<sup> 等 HTML 杂质，
    react-markdown 不渲染原始 HTML，会原样露出）。
    - HTML 注释（pymupdf4llm 对隐藏文本会输出 <!-- -->）整段删除；
    - <br> 转空格（表格行内换新行会破坏表格结构，空格最安全）；
    - <sup>/<sub> 转对应 Unicode 上/下标字符；
    - 实体转义还原。"""
    md = _HTML_COMMENT.sub("", md)
    md = _BR_TAG.sub(" ", md)
    md = _U_TAG.sub("", md)
    md = _SUP_TAG.sub(lambda m: m.group(1).translate(_SUP_MAP), md)
    md = _SUB_TAG.sub(lambda m: m.group(1).translate(_SUB_MAP), md)
    md = md.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
    return md


# ── 伪标题降级────────────────────
# pymupdf4llm 的字号启发式会把论文里的大字号强调句（研究问题、引导问句——
# 排版上大号粗斜体但语义是正文）误判成 markdown 标题。双重后果：
# ① 前端 prose h1 渲染出突兀巨字；② 模型把问句当标题处理，引号内保留
# 英文只翻一半（GraphRAG-Bench 实测："Does…retrieval?"原样保留+外面拼
# "的推理能力"）。句子特征明确的"标题"降级为粗体段落：保留强调语义，
# 真标题（编号式/短语式）不受影响。
_HEADING_LINE = re.compile(r"^(#{1,6})\s+(.+?)\s*$", re.M)
# 去掉强调符号/引号/括号后的"裸文本"（保留空格供词数统计），用于句子特征判定
_HEADING_STRIP = re.compile(r"[*_`\"'\u201c\u201d\u2018\u2019()\[\]]")
# 句子结尾（允许尾随引号/括号）
_SENT_END = re.compile(r"[?！？!.\u3002][\"'\u201d\u2019)]*$")
# 数字编号开头的真标题（"1. Introduction"、"4.2 Method"）
_NUM_HEADING = re.compile(r"^\d+(\.\d+)*[.:）)]?\s")
# 句子证据词（代词/系动词/情态动词/关系与指示词），小写词面精确匹配——
# 学术标题内这些词几乎总以大写出现（""），
# 正文句子里则是小写
_SENT_EVIDENCE = re.compile(
    r"\b(we|our|ours|us|i|me|my|you|your|they|their|them|it|its|he|she|his|her"
    r"|is|are|was|were|be|been|being|am|has|have|had|do|does|did"
    r"|will|would|shall|should|can|could|may|might|must"
    r"|that|this|these|those|which|who|whose|whom|there|here)\b"
)


def _demote_sentence_headings(md: str, protect_first: bool = False) -> str:
    """把句子特征明确的 markdown 标题行降级为粗体段落。

    判定（对去符号裸文本）：
    - 以 ?/！/。 类句末标点结尾（允许尾随引号）→ 问句/感叹句，降级；
      但句号结尾需同时 ≥6 词且非数字编号开头（真标题偶带句号，
      如 "1. Introduction."——编号开头或过短的保留）；
    - ≥14 词且带句子证据（小写开头，或含小写句法证据词）才降级。
      收窄：原先 ≥14 词一律降级，把 等长学术真标题
      （普遍 >14 词）误降为粗体段——下游续段合并把无终止符的降级标题
      当未完结段链式吞掉后续块（首页粘成一整块），页眉剔除又按
      "与文档标题相同"把降级标题块整体吃掉，标题彻底丢失；
    - protect_first：首页（页 0）首个标题是论文标题的位置证据，
      豁免 ≥14 词规则（句末标点规则仍适用——真标题不以问号结尾）。
    降级产物保留原行内部的全部强调标记，只去掉行首 #。"""

    first = _HEADING_LINE.search(md) if protect_first else None

    def repl(m: re.Match) -> str:
        body = m.group(2)
        plain = _HEADING_STRIP.sub("", body)
        words = len(plain.split())
        demote = False
        if _SENT_END.search(plain):
            # 句号结尾的降级门槛更高：真标题偶带句号（如 "1. Introduction."），
            # 编号开头或 <6 词的保留
            demote = not (
                plain[-1] in ".。\u3002"
                and (_NUM_HEADING.match(plain) or words < 6)
            )
        elif words >= 14:
            is_first = first is not None and m.start() == first.start()
            demote = not is_first and (
                plain[:1].islower() or bool(_SENT_EVIDENCE.search(plain))
            )
        if not demote:
            return m.group(0)
        # body 已被 **..** 整体包裹时直接去 #（再包一层会出 **** 四星）
        if body.startswith("**") and body.endswith("**"):
            return body
        return "**" + body + "**"

    return _HEADING_LINE.sub(repl, md)


# ── 斜体误判上标还原──────────
# EMNLP 版实测：斜体排版的正文单词被 pymupdf4llm 的上标检测误判，
# 输出 Unicode 上标字符——initial→ⁱⁿⁱtⁱal、node→ⁿode、new→ⁿew、
# post-processing→post⁻processⁱⁿg、prune→pruⁿe。渲染后形如
# "post^process^ng"，既难看又毁翻译。判据：词内嵌入上标字符必是误判
# （真上标如 10¹² 跟在数字后、xⁿ 为单变量短 token），按词还原普通字符。
_SUP_CHARS = "⁰¹²³⁴⁵⁶⁷⁸⁹ⁱⁿ⁻⁺⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰʲᵏˡᵐᵒᵖʳˢᵗᵘᵛʷˣʸᶻ"
_SUP_WORD = re.compile(r"[A-Za-z]*[" + _SUP_CHARS + r"]+[A-Za-z" + _SUP_CHARS + r"]*")
_SUP_ANY = re.compile("[" + _SUP_CHARS + "]")


def _fix_italic_superscripts(md: str) -> str:
    """把词内嵌入的 Unicode 上标字符还原为普通字符（NFKC）。

    只处理「长度 ≥4、含 ≥1 个上标字符、含 ≥2 个普通字母」的词 token；
    真上标（10¹²、xⁿ、e⁰ 等短/纯数字形态）保持原样。"""

    def repl(m: re.Match) -> str:
        w = m.group(0)
        n_sup = sum(1 for ch in w if ch in _SUP_CHARS)
        letters = sum(1 for ch in w if ch.isascii() and ch.isalpha())
        if len(w) < 4 or n_sup < 1 or letters < 2:
            return w
        fixed = _SUP_ANY.sub(
            lambda c: unicodedata.normalize("NFKC", c.group(0)), w
        )
        # NFKC 把 ⁻ 映射为数学减号 −，统一回 ASCII 连字符
        return fixed.replace("\u2212", "-")

    return _SUP_WORD.sub(repl, md)


# ── 跨栏粘连段拆分──────────────
# ACL/EMNLP 双栏版首页实测：作者单位区跨栏排版，pymupdf4llm 按 y 带分组
# 会把「左栏单位行 + 行中孤立节标题（**Abstract**） + 右栏片段」合并成
# 单段，且吸进的右栏片段在页面其它位置还有完整段落（内容重复）。
# 修复：① 段中孤立已知节标题 → 拆成独立标题段（##）；② 段尾片段若在
# 其它段中完整出现（归一化 ≥45 字符）→ 截除（内容已在别处，无损失）。
_KNOWN_SECTIONS = (
    "Abstract", "Introduction", "Related Work", "Background", "Motivation",
    "Methods", "Methodology", "Approach", "Results", "Experiments",
    "Evaluation", "Discussion", "Analysis", "Conclusion", "Conclusions",
    "Limitations", "Acknowledgments", "Acknowledgements", "References",
    "Appendix", "Preliminaries",
)
_INLINE_HEADING = re.compile(
    r"^(.{40,}?)\s+(\*\*(?:" + "|".join(_KNOWN_SECTIONS) + r")\*\*)\s+(\S.*)$",
    re.S,
)
_MD_NORM_S = re.compile(r"[*_`#\s]+")
_LEADING_NUM = re.compile(r"^\d+\s*[.、)．]")
_MIN_TAIL_PLAIN = 30   # 段尾重复片段的最小归一化长度（实测案例 34/41 字符）
_MIN_TAIL_WORDS = 5
_MAX_TAIL_WORDS = 60
_MIN_FRAG_PLAIN = 30   # 独立碎片段（其它段前缀）的最小归一化长度


def _md_plain(s: str) -> str:
    return _MD_NORM_S.sub("", s).lower()


def _split_glued_columns(md: str, headings=(), lines=()) -> str:
    paras = markdown_blocks(md)
    physical = physical_text_boxes(lines)
    observed = {}
    plains = ["" if FENCE.match(p) else _md_plain(p) for p in paras]
    result: list[str] = []
    for i, para in enumerate(paras):
        if FENCE.match(para):
            result.append(para)
            continue
        others = "\n".join(plains[:i] + plains[i + 1:])
        # 1) 行中孤立节标题拆分（标题前 ≥40 字符视为粘连前文）；
        #    拆出的标题升级为 ## 与正常提取产物一致
        m = _INLINE_HEADING.match(para)
        segs = (
            [m.group(1).rstrip(), "## " + m.group(2), m.group(3)]
            if m
            else [para]
        )
        for seg in segs:
            # 已在 PDF 中找到完整原行或文本块时，物理出现次数比共享前缀/句尾更可靠。
            # 否则只改过编号的多条记录，可能各自被另一条相似记录误判为跨栏重影。
            source = " ".join(re.sub(r"^#{1,6}\s+", "", seg).split())
            if source not in physical:
                source = re.sub(r"(\*\*|__)(.+?)\1", r"\2", source)
            copies = len(physical.get(source, ()))
            if copies:
                if observed.get(source, 0) < copies:
                    result.append(seg)
                    observed[source] = observed.get(source, 0) + 1
                continue
            # 结构性标题段（# 开头）豁免规则②③：
            # ACM 引用段/页眉行里合法含有标题全文，标题段的"尾部窗口在其它
            # 段落出现"并非跨栏吸入而是正常引用——据此截除会把整段标题截空；
            # 规则③同理（标题是后续段的自然前缀情形不适用）。标题去留交给
            # 规则①（粘连拆分升级）与 processor 页眉剔除（# 前缀块豁免）。
            is_heading = seg.lstrip().startswith("#") or _md_norm(seg) in headings
            # 2) 段尾跨栏重复片段截除：尾部窗口（词数从多到少）归一化后
            #    在其它段落中完整出现 → 该片段是吸进来的右栏内容，
            #    截除（内容已在别处，无损失）；截除后前文过短则整段丢弃
            words = seg.split()
            if not is_heading and len(words) > _MIN_TAIL_WORDS:
                for w in range(min(len(words) - 1, _MAX_TAIL_WORDS),
                               _MIN_TAIL_WORDS - 1, -1):
                    tail_plain = _md_plain(" ".join(words[-w:]))
                    if len(tail_plain) < _MIN_TAIL_PLAIN:
                        continue
                    if tail_plain in others:
                        kept = " ".join(words[:-w]).rstrip()
                        seg = kept if len(_md_plain(kept)) >= 20 else ""
                        break
            plain = _md_plain(seg)
            if not plain:
                continue
            # 3) 独立碎片段去重：剥掉列表标记后是其它段落的更长前缀
            #    （y 带交错截出的残缺重复块，EMNLP 版）
            frag = _LEADING_NUM.sub("", plain)
            if not is_heading and len(frag) >= _MIN_FRAG_PLAIN:
                for j, pl in enumerate(plains):
                    if j != i and pl.startswith(frag) and len(pl) > len(frag) + 10:
                        plain = ""
                        break
            if plain and plain not in [_md_plain(x) for x in result[-3:]]:
                result.append(seg)
    return "\n\n".join(result)


def _merge_rects(rects: list, gap: float = 0.0) -> list:
    """合并相交矩形（迭代至稳定）。区域数量少，O(n²) 可接受。

    gap > 0 时把「空隙不超过 gap」的相邻矩形也并到一起（膨胀探测、
    取原矩形并集，不裁边）。必须有：图表内部的文字行不产生绘图簇，
    簇与簇之间留有几 pt 空隙——只合并相交矩形会把同一张图拆成
    多条横带。"""
    rects = [pymupdf.Rect(r) for r in rects if r and r.width > 1 and r.height > 1]
    changed = True
    while changed:
        changed = False
        out: list = []
        while rects:
            r = rects.pop()
            probe = (
                pymupdf.Rect(r.x0 - gap, r.y0 - gap, r.x1 + gap, r.y1 + gap)
                if gap > 0
                else r
            )
            for i, o in enumerate(out):
                if probe.intersects(o):
                    out[i] = o | r  # 并集（不膨胀，保住真实边界）
                    changed = True
                    break
            else:
                out.append(r)
        rects = out
    return rects


def _table_boxes(page) -> list:
    """网格表和三线表各自独立检测，部分损坏的矢量对象不应阻断正文提取。"""
    boxes = []
    try:
        boxes.extend(pymupdf.Rect(t.bbox) for t in page.find_tables().tables)
    except Exception:
        pass
    try:
        boxes.extend(ruled_tables(page))
    except Exception as exc:
        print(f"[figure] p{page.number + 1}: 三线表检测失败: {exc}")
    return boxes


def _figure_regions(
    page,
    debug: bool = False,
    extra_regions: list | None = None,
    text_regions: list | None = None,
    caption_regions: list | None = None,
    table_boxes: list | None = None,
) -> list:
    """检测页面的图/表区域（栅格图 + 矢量绘图簇 + 表格统一处理）。

    表格按图片快照。网格表和三线表的边界可从 PDF 本身获取。

    extra_regions：版面模型（DocLayout-YOLO）的 table/figure
    区域矩形，作为额外候选并入同一条漏斗（合并/面积/文本密度过滤）——
    无框表 find_tables 检不出，靠模型区域补位；与既有候选重叠时由
    _merge_rects 的空隙合并天然去重。

    text_regions：版面模型 plain text 区域，作为最终
    区域的仲裁信号——带边框的文本示例框（ICLR 附录 prompt 案例框，
    / ）的矢量矩形会被 cluster_drawings
    （有时连模型自己也低置信误判 figure/table）当图表，
    快照会吞掉整块正文（truth 扣空 → 交叉校验失明、遮罩搅乱 VLM、降级
    路径 redact 挖空文本层）。仲裁口径 = 区域内文本字符被 plain text
    区域覆盖的比例（块主体 ≥50% 在区域内即计入）——模型检测碎片化的
    附录页上矩形并集盖不满框内留白，字符覆盖才是内容口径。实测全语料
    分离度：真图真表 0~14%，prompt 框 60~100%。

    caption_regions：版面模型 figure_caption/table_caption
    区域 + 严格注释行文本块（Figure/Table N 开头、块高 ≤45pt）——注释边界
    收夹：注释被卷进快照会被遮罩（VLM 看不见 → 输出缺注释 → 快照插回无
    锚点被甩页尾），且注释后的正文跟着被吞。收夹规则
    = 注释贴近哪条边就把那条边收到注释外沿（图注在下方收底、表注在上方
    收顶，同侧多条取最保守）；守卫：收夹不得切割模型 figure/table 区域
    主体，违反即放弃收夹（跨栏合并大块此类，维持现状）。

    过滤规则：
    - 面积占比 [_MIN_FIG_RATIO, _MAX_FIG_RATIO]；
    - 区域内部文本超 _MAX_FIG_TEXT_CHARS 兜底排除（防整页文本框误判；
      注意矢量图表轴标签是真实文本，正常图表可达 1500+ 字符）；
    - text_regions 供仲裁时：内部文本 ≥_FIG_TEXT_COVER_CHARS 且覆盖
      ≥_FIG_TEXT_COVER_MIN 的区域否决（模型说这是正文）。
    返回按 y0 排序的 Rect 列表。debug=True 时打印各环节计数与跳过原因。"""
    page_area = page.rect.width * page.rect.height
    rects: list = []
    try:
        for img in page.get_images(full=True):
            rects.extend(page.get_image_rects(img[0]))
    except Exception:
        pass
    try:
        rects.extend(page.cluster_drawings())
    except Exception:
        pass
    rects.extend(_table_boxes(page) if table_boxes is None else table_boxes)
    if extra_regions:
        rects.extend(pymupdf.Rect(r) for r in extra_regions)
    merged = _merge_rects(rects, gap=_MERGE_GAP)
    # 版面仲裁用的 plain text 区域（一次性预计算；空区域剔除）
    trs = (
        [t for t in (pymupdf.Rect(x) for x in text_regions) if not t.is_empty]
        if text_regions
        else []
    )
    if debug:
        print(
            f"[figure] p{page.number + 1}: 候选rect={len(rects)} "
            f"合并后={len(merged)}"
        )
    figs = []
    for r in merged:
        r = r & page.rect  # 裁剪到页面内
        if r.is_empty:
            continue
        ratio = r.width * r.height / page_area
        if ratio < _MIN_FIG_RATIO or ratio > _MAX_FIG_RATIO:
            if debug:
                print(f"[figure] p{page.number + 1}: 跳过(面积比{ratio:.3f}) {r}")
            continue
        try:
            text_chars = len(page.get_text("text", clip=r).strip())
        except Exception:
            text_chars = 0
        if text_chars > _MAX_FIG_TEXT_CHARS:
            if debug:
                print(f"[figure] p{page.number + 1}: 跳过(文本{text_chars}过密) {r}")
            continue  # 文本过密（整页文本框），兜底排除
        if text_regions and text_chars >= _FIG_TEXT_COVER_CHARS:
            covered = 0
            for b in page.get_text("blocks", clip=r):
                n = len((b[4] if len(b) > 4 else "").strip())
                if not n:
                    continue
                br = pymupdf.Rect(b[:4])
                inter = sum((br & t).get_area() for t in trs)
                if inter >= 0.5 * max(br.get_area(), 1.0):
                    covered += n
            if covered >= _FIG_TEXT_COVER_MIN * text_chars:
                if debug:
                    print(
                        f"[figure] p{page.number + 1}: 仲裁否决(正文文本覆盖"
                        f"{covered / text_chars:.0%}) {r}"
                    )
                continue
        figs.append(r)
    figs = _clamp_by_captions(page, figs, extra_regions, caption_regions, debug)
    figs.sort(key=lambda r: (r.y0, r.x0))
    return figs


# 注释行文本块的高度上限（≈3 行）：区分真注释与以 Table N 开头的正文段
_CAPTION_BLOCK_MAX_H = 45.0


def _clamp_by_captions(
    page,
    figs: list,
    model_regions: list | None,
    caption_regions: list | None,
    debug: bool = False,
) -> list:
    """注释边界收夹：把卷进快照的注释及其后的正文放出
    遮罩/扣除——注释留在文本流里，快照插回才有锚点、注释后才翻得着。

    边界来源：模型 caption 区域（几何可靠） + 严格注释行文本块（关键词
    Figure/Table N 几何化，模型漏检注释的页兜底）。规则：注释与区域横向
    重叠 ≥50%（同栏）且贴近某条边（在该边 65% 范围内）→ 该边收到注释
    外沿 2pt；同侧多条注释取最保守（收得最少的）边界。守卫：任一模型
    figure/table 区域会被切断（主体越出新边界 >4pt）→ 该区域整体放弃
    收夹（宁可维持现状也不切错）。"""
    caps = [pymupdf.Rect(r) for r in (caption_regions or []) if not pymupdf.Rect(r).is_empty]
    for b in page.get_text("blocks"):
        t = (b[4] if len(b) > 4 else "").strip()
        r = pymupdf.Rect(b[:4])
        if t and _FIG_CAPTION_LINE.match(t) and r.height <= _CAPTION_BLOCK_MAX_H:
            caps.append(r)
    if not caps or not figs:
        return figs
    models = [pymupdf.Rect(r) for r in (model_regions or [])]
    out = []
    for r in figs:
        rw = max(r.width, 1.0)
        bots, tops = [], []
        for c in caps:
            inter = r & c
            if inter.is_empty or inter.width < 0.5 * min(rw, c.width):
                continue  # 不同栏
            if c.y0 >= r.y0 + 0.35 * r.height:
                bots.append(c.y0)  # 贴底 → 底边收到注释上方
            if c.y1 <= r.y0 + 0.65 * r.height:
                tops.append(c.y1)  # 贴顶 → 顶边收到注释下方
        y1 = min(r.y1, max(bots) - 2) if bots else r.y1
        y0 = max(r.y0, min(tops) + 2) if tops else r.y0
        if y1 - y0 <= 0.5 * r.height:
            continue  # 收得过狠（>50%），异常形态放弃
        nr = pymupdf.Rect(r.x0, y0, r.x1, y1)
        # 守卫：与区域重叠 ≥30% 的模型图表区域不得被切断
        cut = any(
            (m & r).get_area() >= 0.3 * max(m.get_area(), 1.0)
            and (m.y1 > y1 + 4 or m.y0 < y0 - 4)
            for m in models
        )
        if cut:
            if debug:
                print(f"[figure] p{page.number + 1}: 注释收夹守卫触发（会切模型区域）{r}")
            out.append(r)
        else:
            if nr != r and debug:
                print(f"[figure] p{page.number + 1}: 注释收夹 {r} -> {nr}")
            out.append(nr)
    return out


def _region_text_blocks(page, regions: list) -> list:
    """当 PDF 把表注或相邻正文与单元格编码在同一个块里时，按遮罩边界拆块。"""
    blocks = page.get_text("blocks")
    if not regions:
        return blocks
    lines_by_block = None
    out = []
    for b in blocks:
        if "\n" not in b[4].strip() or not any(pymupdf.Rect(b[:4]).intersects(r) for r in regions):
            out.append(b)
            continue
        if lines_by_block is None:
            flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
            lines_by_block = {x["number"]: x.get("lines", [])
                              for x in page.get_text("dict", flags=flags)["blocks"]}
        runs = []
        for line in lines_by_block.get(b[5], []):
            box = pymupdf.Rect(line["bbox"])
            text = "".join(s["text"] for s in line["spans"])
            inside = not _FIG_CAPTION_LINE.match(text) and any(
                (box & r).get_area() >= .6 * max(box.get_area(), 1) for r in regions
            )
            if not runs or runs[-1][0] != inside:
                runs.append([inside, box, [text]])
            else:
                runs[-1][1] |= box
                runs[-1][2].append(text)
        if len(runs) < 2:
            out.append(b)
        else:
            out.extend((*box, "\n".join(lines) + "\n", *b[5:]) for _, box, lines in runs)
    return out


def _figure_inner_text_rects(page, regions: list, raw_blocks=None) -> list:
    """返回图表区域内部的文本块 bbox。

    图/表内部的文字（表格数字、轴标签、图例）若按正文提取会变成乱码段落
    且被重复翻译——快照图已"原模原样"包含它们，文本层必须剔除。
    图注文本块（Figure N/图 N 开头）豁免，保住 _insert_figures 的锚点。"""
    out: list = []
    for b in raw_blocks if raw_blocks is not None else _region_text_blocks(page, regions):
        r = pymupdf.Rect(b[0], b[1], b[2], b[3])
        if r.is_empty:
            continue
        text = (b[4] if len(b) > 4 else "").strip()
        for reg in regions:
            inter = r & reg
            if inter.is_empty:
                continue
            # 块主体（>60% 面积）落在区域内才算图表内部文字
            if inter.get_area() < 0.6 * max(r.get_area(), 1.0):
                continue
            if _FIG_CAPTION_LINE.match(text):
                break  # 图注豁免，保留文本与锚点
            out.append(r)
            break
    return out


def _region_lines(page, region) -> list[dict]:
    """提取区域内逐行文字（bbox/字号/颜色），供"译制图"叠字用。

    坐标为页面坐标（与 region 同系）；图注行豁免——它由正文文本层
    负责翻译，不进译制图。"""
    lines: list[dict] = []
    try:
        d = page.get_text("dict", clip=region)
    except Exception:
        return lines
    for blk in d.get("blocks", []):
        if blk.get("type") != 0:
            continue  # 只取文本块
        for line in blk.get("lines", []):
            text = "".join(s.get("text", "") for s in line.get("spans", [])).strip()
            if not text or _FIG_CAPTION_LINE.match(text):
                continue
            spans = [s for s in line.get("spans", []) if s.get("text", "").strip()]
            if not spans:
                continue
            size = max(s.get("size", 10.0) for s in spans)
            color = spans[0].get("color", 0)
            lines.append(
                {
                    "text": text,
                    "bbox": [round(v, 2) for v in line["bbox"]],
                    "size": round(size, 1),
                    "color": int(color),
                }
            )
    return lines


def _absorb_header_lines(page, r) -> None:
    """把紧邻区域上方的表头文本行并入区域（原地修改 r）。

    实测（Table 2）：表格绘图簇从第一条横线开始，表头
    （MuSiQue | 2Wiki | HotpotQA | Average 及 R@2/R@5 行）悬在簇上方
    不在区域内——redact 漏掉它们，pymupdf4llm 把残余表头识别成小
    markdown 表格残留正文，用户看到表头被"翻译了两遍"。
    判定：区域上方 25pt 内的文本行，按词间隙切分 ≥2 段（表头是多列
    特征，正文行是连续长句）即并入，逐行向上直到不满足。
    """
    words = [w for w in page.get_text("words") if w[0] >= r.x0 - 6 and w[2] <= r.x1 + 6]
    for _ in range(4):  # 最多吸收 4 行（双层表头够了），防失控
        band_top = r.y0 - 25
        cands = [
            w for w in words
            if band_top <= (w[1] + w[3]) / 2 < r.y0
        ]
        if not cands:
            return
        top = min(w[1] for w in cands)
        # 该行按词间隙切段，≥2 段才算表头行
        line = sorted((w for w in cands if w[1] <= top + 3), key=lambda w: w[0])
        # 编号与节名之间的制表位也是大空隙，绝不能用来把标题吸进截图。
        if _section_level(" ".join(w[4] for w in line)) is not None:
            return
        segs = 1
        for a, b in zip(line, line[1:]):
            if b[0] - a[2] > 10:
                segs += 1
        if segs < 2:
            return
        r.y0 = top - 2


def _snapshot_figures(
    doc,
    page_num: int,
    image_dir: str,
    debug: bool = True,
    extra_regions: list | None = None,
    table_regions: list | None = None,
    text_regions: list | None = None,
    caption_regions: list | None = None,
) -> tuple[list[str], list]:
    """把页面图表区域截图为 PNG，返回 (图片引用列表, 最终区域列表)。

    区域分类：与 find_tables bbox 重叠 >50% 的判为
    表格，快照命名 tab_*；其余为图，命名 fig_*。表格的译制图改为"全文翻译
    完成后用户点按触发"（按需，不拖慢全文），sidecar 记录 kind 与源 PDF。

    extra_regions/table_regions：版面模型的 table/figure 区域
    矩形——前者并入 _figure_regions 候选（无框表补位），后者并入 table_boxes
    参与分类（模型判 table 的区域即使 find_tables 不认也命名 tab_*，
    译制图按钮的语义才成立）。text_regions：版面模型
    plain text 区域，仲裁几何候选（见 _figure_regions docstring）。

    同时落盘 sidecar JSON（<fig>.json：区域坐标 + 图内逐行文字元数据），
    供译制图叠字使用。

    返回最终区域（外扩+表头吸收后）供 redact 使用——redact 必须与快照
    同一区域，否则表头等悬在簇外的文字只进快照不被抹除，正文残留
    （pymupdf4llm 会把残余表头再识别成小 markdown 表格，用户看到
    "表头翻译了两遍"）。"""
    import json

    page = doc[page_num]
    detected = _table_boxes(page)
    table_boxes = detected + [pymupdf.Rect(r) for r in table_regions or []]
    refs: list[str] = []
    final_regions: list = []
    pad = 3.0  # 快照外扩（pt）：实测 find_tables/绘图簇 bbox 会裁掉表格右缘
    # 最后一个数字（Table 5 "77.4" 只剩半个 "5"），小外扩零风险
    for k, r0 in enumerate(
        _figure_regions(
            page,
            debug=debug,
            extra_regions=extra_regions,
            text_regions=text_regions,
            caption_regions=caption_regions,
            table_boxes=detected,
        )
    ):
        # 三线表的表注可能紧贴底线，纵向只需容纳线宽。
        bounded = any(abs(t.y0 - r0.y0) < 1 and abs(t.y1 - r0.y1) < 1
                      and abs(t.width - r0.width) < 2 for t in detected)
        vpad = .8 if bounded else pad
        r = (r0 + (-pad, -vpad, pad, vpad)) & page.rect
        # 表头吸收：表格绘图簇从第一条横线开始，表头文本行悬在簇上方
        # （见 _absorb_header_lines docstring），并入区域统一截图+redact
        if not bounded:
            _absorb_header_lines(page, r)
        kind = "figure"
        for tb in table_boxes:
            inter = r & tb
            if not inter.is_empty and inter.get_area() > 0.5 * max(r.get_area(), 1.0):
                kind = "table"
                break
        prefix = "tab" if kind == "table" else "fig"
        path = os.path.join(image_dir, f"{prefix}_p{page_num + 1:03d}_{k:02d}.png")
        try:
            pix = page.get_pixmap(
                clip=r, matrix=pymupdf.Matrix(_FIG_SCALE, _FIG_SCALE)
            )
            pix.save(path)
        except Exception as e:
            # 静默 continue 曾把整条快照管线打空且无任何日志（目录不存在
            # 时 save 必炸，TOG 论文全页无图踩坑）——必须留痕
            print(f"[figure] p{page_num + 1}: 快照保存失败 {os.path.basename(path)}: {e}")
            continue  # 单个快照失败不阻断整页
        if debug:
            print(f"[figure] p{page_num + 1}: 快照#{k}({kind}) -> {os.path.basename(path)} {r}")
        # sidecar：译制图的原料（区域 + 图内逐行文字 + 分类 + 源 PDF）
        try:
            sidecar = {
                "png": path.replace(os.sep, "/"),
                "page": page_num,
                "region": [round(v, 2) for v in list(r)],
                "lines": _region_lines(page, r),
                "kind": kind,
                "pdf": doc.name,
            }
            with open(path + ".json", "w", encoding="utf-8") as f:
                json.dump(sidecar, f, ensure_ascii=False)
        except Exception:
            pass  # sidecar 失败只影响译制图，不影响快照
        refs.append(f"![Figure]({path.replace(os.sep, '/')})")
        final_regions.append(r)
    return refs, final_regions


# 插图锚点专用：caption 在编号后必带冒号/句点。
# _FIG_CAPTION 不带标点要求，正文里 "Table 4 illustrates ..." 这类普通
# 段落也会命中，快照被插进正文中间（Table 4 快照插在
# "Table 4 illustrates" 段前、Figure 3 快照配错 caption）
_INSERT_ANCHOR = re.compile(
    r"^\s*(?:Figure|Fig\.?|Tab\.?|Table|图|表)\s*\d+\s*[:：.]",
    re.IGNORECASE | re.MULTILINE,
)


def _insert_figures(
    md: str, refs: list[str], snap_regions: list | None = None,
    raw_blocks: list | None = None,
) -> str:
    """把图快照引用插回 markdown（caption 锚定）。

    v2：几何配对。序号配对「第 k 快照（页面 y 序）↔ 第 k
    caption（markdown 序）」在两栏页上必错——caption 可能在表格上方，
    且 y 带交错输出会让 caption 的 markdown 序与快照 y 序不一致
    （快照序 tab→fig→tab，caption 序 Table3→Table4→Figure3，
    Figure 3 的图配到了 Table 4 caption 旁）。改为用 raw_blocks 里 caption
    块的坐标与快照区域做「垂直贴近 + 水平重叠」就近匹配，再按 caption
    文本在 markdown 中定位插入点。无几何信息时退回 v1 序号配对。
    """
    if not refs:
        return md
    if snap_regions and raw_blocks:
        out = _insert_figures_geo(md, refs, snap_regions, raw_blocks)
        if out is not None:
            return out
        # 几何配对完全失败（找不到任何 caption 块）→ 退回 v1 序号配对
    marks = [m.start() for m in _INSERT_ANCHOR.finditer(md)]
    # 从后往前插，避免位移
    for k in range(len(refs) - 1, -1, -1):
        ref = f"\n\n{refs[k]}\n\n"
        if k < len(marks):
            pos = marks[k]
            md = md[:pos] + ref + md[pos:]
        else:
            md = md.rstrip("\n") + "\n\n" + refs[k] + "\n"
    return md


# 快照与 caption 的最大垂直距离（pt）：caption 紧贴其图表（上/下），
# 超过这个距离基本是别的栏/别的图表的 caption
_FIG_CAP_GAP = 80.0


def _insert_figures_geo(
    md: str, refs: list[str], snap_regions: list, raw_blocks: list
) -> str | None:
    """几何配对插入。返回 None 表示一个 caption 块都没找到（调用方退回 v1）。"""
    # 1) caption 候选（raw_blocks 中命中锚点正则的块，带坐标）
    caps: list[tuple[pymupdf.Rect, str]] = []
    for b in raw_blocks:
        text = (b[4] or "").strip() if len(b) > 4 else ""
        if text and _INSERT_ANCHOR.match(text):
            caps.append((pymupdf.Rect(b[:4]), text))
    if not caps:
        return None
    # 2) 每个快照找最近 caption（垂直贴近 + 水平重叠，一对一贪心）
    pairs: list[tuple[int, int]] = []  # (快照序 k, caption 序 c)
    used: set[int] = set()
    for k, r in enumerate(snap_regions[: len(refs)]):
        best, best_gap = None, None
        for c, (cr, _) in enumerate(caps):
            if c in used:
                continue
            overlap = min(r.x1, cr.x1) - max(r.x0, cr.x0)
            if overlap <= 0.3 * max(min(cr.width, r.width), 1.0):
                continue  # 不同栏，垂直再近也不配
            if cr.y1 <= r.y0:  # caption 在区域上方（表）
                gap = r.y0 - cr.y1
            elif cr.y0 >= r.y1:  # caption 在区域下方（图）
                gap = cr.y0 - r.y1
            else:
                gap = 0.0  # 有纵向重叠（caption 被区域包住）
            if gap > _FIG_CAP_GAP:
                continue
            if best_gap is None or gap < best_gap:
                best, best_gap = c, gap
        if best is not None:
            used.add(best)
            pairs.append((k, best))
    # 3) caption 文本 → markdown 段落定位（归一化前缀互为前缀）
    inserts: list[tuple[int, str]] = []  # (md 偏移, ref)
    matched_ks: set[int] = set()
    for k, c in pairs:
        cnorm = _md_norm(caps[c][1])
        if not cnorm:
            continue
        pos = _find_para_pos(md, cnorm)
        if pos is not None:
            inserts.append((pos, refs[k]))
            matched_ks.add(k)
    # 4) 未配到 caption 的快照：追加页末（v1 行为）
    for k in range(len(refs)):
        if k not in matched_ks:
            md = md.rstrip("\n") + "\n\n" + refs[k] + "\n"
    # 5) 从后往前插，避免位移
    for pos, ref in sorted(inserts, key=lambda t: -t[0]):
        md = md[:pos] + f"\n\n{ref}\n\n" + md[pos:]
    return md


def _find_para_pos(md: str, cnorm: str) -> int | None:
    """在 markdown 中找与 caption 文本归一化后互含的段落，返回段首偏移。

    切段方式与 _column_reading_order 一致（\\n\\s*\\n），24 字符前缀互含
    容忍粗体标记/换行差异，同时不会误配 "Table 4 illustrates ..." 正文。"""
    pos = 0
    for para in re.split(r"(\n\s*\n)", md):
        if not re.fullmatch(r"\n\s*\n", para or ""):
            body = para.strip()
            if body:
                pn = _md_norm(body)
                if pn and (
                    pn.startswith(cnorm[:24]) or cnorm.startswith(pn[:24])
                ):
                    return pos + (len(para) - len(para.lstrip()))
        pos += len(para)
    return None


# 正文字号按本页字符数加权，量化到半点以吸收字体度量误差。
# 有编号或通用章节名称时，结合行距、字号和字重补全标题。
# 无编号的普通行需要更强的版式证据，首页另行排除作者和机构。
# 同栏且间距、字号一致的相邻行可以组成多行标题。
_HEAD_TITLE_RATIO = 1.15   # 页 0 文档标题的最小粗体字号比
_HEAD_L2_RATIO = 1.15     # 无编号时 ## 档
_SMALLPRINT_RATIO = 0.85  # 首页小字印刷判定
_SMALLPRINT_MIN_CHARS = 60
_SIZE_QUANT = 2.0         # 量化到 0.5pt 网格（round(size*2)/2）
_HEAD_MAX_LEN = 110       # 标题行长度上限（粗体问题条目/段首引导不提升）
_NUM_DEPTH = re.compile(r"^(\d{1,3}(?:\.\d+)*)(?:[.、]?\s+|[、.](?=[A-Z\u4e00-\u9fff])|(?=[\u4e00-\u9fff]))")

# 通用节名词汇（跨论文稳定的结构性标签，从 processor 移入提取层）：
# 页 0 作者抑制的白名单 + 文档标题提取的排除表共用
_GENERIC_HEADINGS = {
    "abstract", "summary", "keywords", "introduction", "related work",
    "background", "motivation", "preliminaries", "preliminary", "methods",
    "methodology", "method", "approach", "experiments", "experimental setup",
    "results", "evaluation", "discussion", "conclusion", "conclusions",
    "future work", "references", "acknowledgments", "acknowledgements",
    "appendix", "contributions", "overview", "contents", "摘要", "关键词",
    "引言", "背景", "方法", "实验", "结果", "讨论", "结论", "参考文献",
    "附录", "目录",
}


def _is_generic_heading_text(text: str) -> bool:
    """去编号/强调符后是否通用节名。"""
    t = _NUM_DEPTH.sub("", text.replace("*", "").strip())
    return t.rstrip(":：").strip().lower() in _GENERIC_HEADINGS


def _quant(size: float) -> float:
    return round(size * _SIZE_QUANT) / _SIZE_QUANT


def _section_level(text: str) -> int | None:
    t = unicodedata.normalize("NFKC", text).strip()
    if m := _NUM_DEPTH.match(t):
        return min(6, 2 + m[1].count("."))
    if m := re.match(r"^([A-Z](?:\.\d+)+)\.?\s+", t):
        return min(6, 2 + m[1].count("."))
    if (_is_generic_heading_text(t)
            or re.match(r"^(?:[IVX]+\.|第[一二三四五六七八九十百\d]+[章节]|[一二三四五六七八九十]+、)", t)):
        return 2
    if re.match(r"^[A-Z]\.\s+[A-Z]", t):
        return 3
    return None


def collect_font_evidence(
    page, is_first_page: bool = False, body_size: float | None = None, *, pdf_lines=None, gutter=None,
    heading_groups=None,
) -> dict:
    """标题与小字证据。若版面模型已经运行，仅用带编号或通用节名的强证据补漏。"""
    rows = pdf_lines if pdf_lines is not None else page_lines(page)
    lines = [
        dict(line=l, text=l.text, norm=l.key, size=_quant(l.size), bold=l.bold,
             y0=l.box.y0, x0=l.box.x0, x1=l.box.x1)
        for l in rows
    ]
    if not lines:
        return {"body_size": 0.0, "headings": [], "sections": [], "smallprint": []}
    if body_size is None:
        weight: dict[float, int] = {}
        for ln in lines:
            weight[ln["size"]] = weight.get(ln["size"], 0) + len(ln["norm"])
        body = max(weight, key=weight.get)
    else:
        body = _quant(body_size)

    abstract = next((ln["y0"] for ln in lines if ln["norm"] in ("abstract", "摘要")), 0)
    max_size = max(ln["size"] for ln in lines)

    def title_start(ln):
        # 部分内嵌字体没有粗体标记。只在首页上部、居中且显著大于正文时放宽字重。
        if not is_first_page or page is None or ln["size"] < max(body*1.3, max_size-.5):
            return False
        width = page.cropbox.width
        return (ln["y0"] < min(page.cropbox.height*.32, abstract or float("inf"))
                and abs((ln["x1"] + ln["x0"])/2 - width/2) < width*.10
                and ln["x1"] - ln["x0"] >= width*.28
                and len(ln["norm"]) >= 8 and "@" not in ln["text"])

    starts = [ln for ln in lines if title_start(ln)]

    def prominent_title(ln):
        # 短续行可能小写起首，单独看不足以判断。须与大标题在同一个 PDF 文本块中。
        return any(ln is first or (
            ln["line"].block == first["line"].block
            and ln["size"] == first["size"] and ln["bold"] == first["bold"]
            and abs(ln["x0"] + ln["x1"] - first["x0"] - first["x1"]) <= 2*ln["size"]
            and .55*ln["size"] < ln["y0"] - first["y0"] <= 1.75*ln["size"]
        ) for first in starts)

    def spaced_heading(ln):
        # 少数出版模板只留段前/段后空白，标题与正文用同一字体。
        # 同号无粗体时要求通用节名或多级编号，排除条目、单词和长句。
        t = ln["text"]
        if len(t) > 70 or not (_is_generic_heading_text(t) or re.match(
            r"^(?:\d{1,3}(?:\.\d+)+\s+[A-Z\u4e00-\u9fff]|第[一二三四五六七八九十百\d]+[章节])", t
        )):
            return False
        return not any(
            other is not ln and abs(other["y0"] - ln["y0"]) < 1.55 * body
            and min(ln["x1"], other["x1"]) > max(ln["x0"], other["x0"])
            for other in lines
        )

    def candidate(ln):
        t = ln["text"]
        section = _section_level(t)
        if is_first_page and section and (
            ln["y0"] < abstract - body or re.match(r"^[A-Z]\.\s", t)
        ):
            return False  # 摘要上方的编号单位、姓名缩写
        if is_first_page and not ln["bold"] and re.search(
            r"\b(?:university|department|school|institute|laborator(?:y|ies))\b|大学|学院|研究所", t, re.I
        ):
            return False
        if ln["bold"] and any(
            not other["bold"] and len(other["norm"]) >= 4 and abs(other["y0"] - ln["y0"]) < 2
            and not (gutter is not None and ln["x1"] <= gutter <= other["x0"])
            and 0 <= other["x0"] - ln["x1"] < 2.5 * body for other in lines
        ):
            return False  # 同栏同基线紧跟普通文字，即使是常见节名，也可能是段首引导词。
        return (
            ln["size"] >= body
            and (ln["bold"] or prominent_title(ln)
                 or (section and (ln["size"] >= body * 1.08 or spaced_heading(ln))))
            and not _FIG_CAPTION.match(t)
            and len(t) <= _HEAD_MAX_LEN
            and not t.endswith((".", "。", ";", "；", ",", "，"))
            and (t[0].isupper() or t[0].isdigit() or "\u4e00" <= t[0] <= "\u9fff"
                 or prominent_title(ln))
            and len(re.findall(r"[^\W\d_]", t)) >= 2
        )

    # 同一行的并排文本独立判定，不能将两栏标题相连。三个以上通常是表头。
    rows_by_y: list[list[dict]] = []
    for ln in lines:
        if candidate(ln):
            if not rows_by_y or ln["y0"] - rows_by_y[-1][0]["y0"] > 2:
                rows_by_y.append([])
            rows_by_y[-1].append(ln)
    merged: list[list[dict]] = []
    for row in rows_by_y:
        if len(row) >= 3:
            continue
        for ln in row:
            generic = _is_generic_heading_text(ln["text"]) and not _NUM_DEPTH.match(ln["text"])
            if not _section_level(ln["text"]) or generic:
                group = next((g for g in reversed(merged)
                              if min(g[-1]["x1"], ln["x1"]) > max(g[-1]["x0"], ln["x0"])), None)
                prev = group[-1] if group else None
                # 仅同栏、字号一致、上下紧邻的续行才属于多行标题。
                if (prev and not _is_generic_heading_text(prev["text"])
                        and (not generic or (_section_level(prev["text"])
                             and .65*ln["size"] <= ln["x0"] - prev["x0"] <= 5*ln["size"]))
                        and abs(ln["size"] - prev["size"]) <= .5
                        and .55 < (ln["y0"] - prev["y0"]) / ln["size"] <= 1.75):
                    group.append(ln)
                    continue
            merged.append([ln])
    largest = max((group[0]["size"] for group in merged), default=0)
    headings, sections = [], []
    for group in merged:
        size = group[0]["size"]
        text = " ".join(ln["text"] for ln in group)
        key = _md_norm(text)
        level = _section_level(text)
        if level is not None:
            sections.append((key, level))
        elif is_first_page:
            if size < body * _HEAD_TITLE_RATIO or size < largest - .5:
                continue  # 抑制首页作者和机构
            level = 1
        else:
            if len(key) < 4 or size < body * 1.05:
                continue  # 正文同号的表内强调、短标签
            level = 2 if size >= largest - .5 or size >= body * _HEAD_L2_RATIO else 3
        headings.append((key, level))
        if heading_groups is not None:
            # 提供原行以便精读目录精确定位，避免重名章节反向匹配到错误位置。
            heading_groups.append((level, [ln["line"] for ln in group]))

    # 首页小字印刷块：版权/权限声明区（合并相邻小字行为块）
    smallprint: list[str] = []
    if is_first_page:
        smalls = sorted(
            (ln for ln in lines if ln["size"] <= body * _SMALLPRINT_RATIO),
            key=lambda ln: (ln["y0"], ln["x0"]),
        )
        blocks: list[list[dict]] = []
        for ln in smalls:
            if blocks:
                prev = blocks[-1][-1]
                if ln["y0"] - prev["y0"] <= 2.2 * max(ln["size"], prev["size"]):
                    blocks[-1].append(ln)
                    continue
            blocks.append([ln])
        for blk in blocks:
            norm = _md_norm(" ".join(ln["text"] for ln in blk))
            if len(norm) >= _SMALLPRINT_MIN_CHARS:
                smallprint.append(norm)
    return {"body_size": body, "headings": headings, "sections": sections, "smallprint": smallprint}


def _outline_sections(page, lines):
    """对齐本页的 PDF 书签，可跨紧邻的同栏行。歧义或缺字时不补造标题。"""
    try:
        entries = [entry for entry in page.parent.get_toc() if entry[2] == page.number + 1]
    except Exception:
        return {}
    if not entries:
        return {}

    def forms(text):
        text = unicodedata.normalize("NFKC", text.strip())
        plain = _NUM_DEPTH.sub("", text)
        plain = re.sub(r"^(?:[A-Z](?:\.\d+)*|[IVXLCDM]+)\.?\s+", "", plain)
        return {_md_norm(text), _md_norm(plain)} - {""}

    # 书签有时省略章号。匹配时可忽略编号，输出仍保留页内原文。
    candidates = []
    for i, first in enumerate(lines):
        text, prev = first.text, first
        candidates.append((_md_norm(text), forms(text)))
        count = 1
        for ln in lines[i+1:]:
            step = (ln.box.y0 - prev.box.y0) / prev.size
            if step > 1.85 or count == 3:
                break
            if step < .55 or min(prev.box.x1, ln.box.x1) <= max(prev.box.x0, ln.box.x0):
                continue
            if abs(ln.size - first.size) > 1 or ln.bold != first.bold:
                break
            text += " " + ln.text
            candidates.append((_md_norm(text), forms(text)))
            prev = ln
            count += 1
    found = {}
    for depth, title, _ in entries:
        synonyms = forms(title)
        matches = [key for key, variants in candidates if variants & synonyms]
        if len(matches) == 1:
            found[matches[0]] = min(6, max(2, depth + 1))
    return found


def structure_lines(page, lines):
    """有相邻图注的大图框不参与标题和栏沟推断。保留原行给正文、查找和快照定位。"""
    captions = [l for l in lines if _FIG_CAPTION_LINE.match(l.text)]
    if not captions:
        return lines
    try:
        log = page.get_bboxlog()
    except (RuntimeError, ValueError, AttributeError):
        return lines
    bounds = page.rect * page.derotation_matrix
    area = bounds.get_area()
    frames = []
    for kind, box in log:
        if kind not in {"fill-image", "fill-path", "stroke-path"}:
            continue
        r = pymupdf.Rect(box)
        if not .025 * area < r.get_area() < .8 * area:
            continue
        # 绘制指令可能被裁切蒙版截断。越界底图不能作为跨栏排除正文的证据。
        if (r & bounds).get_area() < .96 * r.get_area():
            continue
        if any(r.x0 <= (c.box.x0+c.box.x1)/2 <= r.x1
               and -.3*c.size <= max(r.y0-c.box.y1, c.box.y0-r.y1) <= 2.5*c.size
               for c in captions):
            frames.append(r)
    if not frames:
        return lines
    return [l for l in lines if not any(
        r.contains((l.box.tl+l.box.br)*.5) for r in frames
    )]


def page_evidence(page, is_first_page, exclude=()) -> tuple:
    """证据采集对扫描页和异常字体可降级，不能阻断整页提取。"""
    try:
        lines = page_lines(page, exclude)
        body = structure_lines(page, lines)
        gutter = column_gutter(body, page.cropbox.width)
        fonts = collect_font_evidence(page, is_first_page, pdf_lines=body, gutter=gutter)
        outline = _outline_sections(page, lines)
        if outline:
            # 书签第一级通常是章，文档题名单独保留一级标题。
            for key, level in fonts["headings"]:
                if level == 1:
                    outline.pop(key, None)
            fonts["headings"] = list((dict(fonts["headings"]) | outline).items())
            fonts["sections"] = list((dict(fonts["sections"]) | outline).items())
        return lines, gutter, fonts
    except Exception as exc:
        print(f"[reflow] 行坐标不可用，保留块级识别结果: {exc}")
        return [], None, {}


def apply_font_evidence(md: str, evidence: dict) -> str:
    """只提升与标题完整匹配的段落，保留代码、公式和图片。"""
    headings = dict(evidence.get("headings") or [])
    smallprint = evidence.get("smallprint") or []
    if not headings and not smallprint:
        return md
    out = []
    for block in markdown_blocks(md):
        if FENCE.match(block) or block.startswith(("!", "#")):
            out.append(block)
            continue
        key = _md_norm(block)
        if len(key) >= 20 and any(
            key.startswith(s[:24]) or s.startswith(key[:24]) for s in smallprint
        ):
            continue
        if key and key in headings:
            block = "#" * headings[key] + " " + block
        out.append(block)
    return "\n\n".join(out)


def _normalize_image_refs(md: str, image_dir: str) -> str:
    """把 pymupdf4llm 生成的图片引用规整为「正斜杠绝对路径」，
    前端据此构造资源 URL（Tauri convertFileSrc / 浏览器 file/raw 接口）。"""
    def repl(m: re.Match) -> str:
        alt, src = m.group(1), m.group(2)
        base = os.path.basename(src.replace("\\", "/"))
        path = os.path.join(image_dir, base)
        if os.path.isfile(path):
            return f"![{alt}]({path.replace(os.sep, '/')})"
        return m.group(0)

    return _IMG_REF.sub(repl, md)


def count_pages(file_path: str) -> int:
    """返回 PDF 页数（纯本地毫秒级）。"""
    doc = pymupdf.open(file_path)
    try:
        return len(doc)
    finally:
        doc.close()


def _strip_broken_links(page) -> None:
    """get_links 崩溃时清空页 /Annots。

    症状：apply_redactions 删除重叠注解后可能留下悬空链接项，随后
    pymupdf4llm 遍历 page.get_links 提超链接时迭代器越界
    （IndexError），整页提取直接崩（/ ，
    均发生在 redact 副本分支；原本注解就损坏的 PDF 同理）。
    处理：get_links 正常的页不动（保留超链接提取）；崩溃的页清空
    /Annots——只丢该提取副本上的超链接/批注，正文不受影响。
    redact 分支必须在 apply_redactions 之后调用（崩溃源即其副作用）。"""
    try:
        page.get_links()
        return
    except Exception:
        pass
    try:
        page.parent.xref_set_key(page.xref, "Annots", "[]")
    except Exception:
        pass  # 仍失败则交给上层异常处理


def _column_retry(doc, pno, md, lines, gutter, regions):
    """提取器在双栏之间来回跳时，尝试沿原页空白分别读取两栏。

    只接受整页可垂直切开、每栏有独立正文证据且原有正文均保留的结果。
    跨栏图注、标题及文字位置不明时不裁切。
    """
    if gutter is None or not lines or not regions or not md:
        return md
    left = [line for line in lines if line.box.x1 <= gutter]
    right = [line for line in lines if line.box.x0 >= gutter]
    if len(left) + len(right) != len(lines) or min(len(left), len(right)) < 3:
        return md
    a, b = max(line.box.x1 for line in left), min(line.box.x0 for line in right)
    if b - a < 3:
        return md
    original = _md_norm(md)

    def anchors(group):
        return {line.key: original.find(line.key) for line in group if line.region_role == "text"
                and len(line.key) >= 20 and original.count(line.key) == 1}

    lhs, rhs = anchors(left), anchors(right)
    if (min(len(lhs), len(rhs)) < 3 or lhs.keys() & rhs.keys()
            or max(lhs.values()) < min(rhs.values())):
        return md
    page = doc[pno]
    split = (a + b) / 2
    top, bottom = 0, page.rect.height
    y0, y1 = min(line.box.y0 for line in lines), max(line.box.y1 for line in lines)
    for region in regions:
        if len(region.get("bbox") or []) != 4:
            return md
        box = pymupdf.Rect(region["bbox"])
        if region.get("label") == "abandon" and box.y1 < y0:
            top = max(top, (box.y1 + y0) / 2)
        elif region.get("label") == "abandon" and box.y0 > y1:
            bottom = min(bottom, (box.y0 + y1) / 2)
        elif box.x0 < split < box.x1:
            return md
    # 邻接的符号、孤立标点可能不在证据行中，仍不可横切。
    words = [word for word in page.get_text("words") if top <= (word[1] + word[3]) / 2 <= bottom]
    if any(word[0] < split < word[2] for word in words):
        return md
    parts = []
    for x0, x1, keys in ((0, split, lhs), (split, page.rect.width, rhs)):
        margins = (x0, top, page.rect.width - x1, page.rect.height - bottom)
        try:
            rows = pymupdf4llm.to_markdown(doc, page_chunks=True, pages=[pno], margins=margins)
        except (RuntimeError, ValueError, IndexError, TypeError):
            return md
        text = (rows[0].get("text") or "").strip() if rows else ""
        key = _md_norm(text)
        if any(key.count(k) != 1 for k in keys):
            return md
        parts.append(text)
    candidate = "\n\n".join(parts)
    # 裁剪可能漏掉没有长行锚点的短句。逐字核对原页和原提取结果共有的字母、数字。
    expected = Counter(_md_norm("".join(word[4] for word in words))) & Counter(original)
    if expected - Counter(_md_norm(candidate)):
        return md
    return candidate


def extract_page_md(
    doc,
    file_path: str,
    pno: int,
    image_dir: str | None,
    refs: list[str],
    snap_regions: list,
    *, structure: dict | None = None,
) -> str:
    """单页文本层提取（pymupdf4llm + 全部清洗/插图锚定/列序链）。

    从 extract_pages 拆出：快照由调用方先行完成并传入
    （refs/snap_regions）——VLM 主路线的降级路径与文本层路线必须共用
    同一份 _snapshot_figures 产物，遮罩、truth 扣除、redact 三者同区域
    才自洽。返回 markdown（可能为空，页有效性判定归调用方）。"""
    # 1) 提取文本：有图表区域的页在 redact 副本上提取
    page = doc[pno]
    # 提取器会实际旋转文字内容。按 PDF 原坐标处理临时文档，保留水平行和右侧页边界。
    if page.rotation:
        page.set_rotation(0)
    # 链接注解损坏的页先剥离（否则 pymupdf4llm 的 get_links 崩，见
    # _strip_broken_links；正文不受影响，只丢超链接）
    _strip_broken_links(page)
    regions = snap_regions if refs else []
    inner = _figure_inner_text_rects(page, regions) if regions else []
    equations = []
    if structure:
        lines, gutter, fonts = structure["lines"], structure["gutter"], structure["fonts"]
        equations = snapshot_equations(
            page, structure.get("layout_regions", []), regions, gutter, image_dir, _FIG_SCALE,
        )
        if equations:
            structure["equations"] = equations
            # 擦除多个公式会打散底层内容流，让 Markdown 提取器重复输出
            # 上下标，并把右栏片段混入左栏。完整的双栏区域可直接读原页。
            if not refs and not regions:
                try:
                    ordered = ordered_math_blocks(
                        page, structure.get("layout_regions", []), gutter,
                        equations, dict(fonts.get("headings", [])),
                    )
                except Exception as exc:
                    print(f"[formula] p{pno + 1} 版面区域核对失败，沿用常规提取: {exc}")
                    ordered = []
                if ordered:
                    structure["math_blocks"] = ordered
                    return "\n\n".join(text for _, text in ordered)
            inner.extend(eq.box for eq in equations)
            lines = [l for l in lines if not any(eq.box.contains((l.box.tl + l.box.br) / 2)
                                                 for eq in equations)]
    else:
        lines, gutter, fonts = page_evidence(page, pno == 0, inner)
    # redact 会把原本连续的上下标拆成多个块，出现次数须在原始文字层核对。
    source_blocks = page.get_text("blocks")
    raw_blocks = source_blocks

    def read_text(document):
        chunks = pymupdf4llm.to_markdown(document, page_chunks=True, pages=[pno])
        text = (chunks[0].get("text") or "").strip() if chunks else ""
        if not refs and structure:
            return _column_retry(document, pno, text, lines, gutter, structure.get("layout_regions"))
        return text

    if inner:
        with pymupdf.open(file_path) as doc2:
            page2 = doc2[pno]
            if page2.rotation:
                page2.set_rotation(0)
            for r in inner:
                # 遮罩与字形只要相交就会删除字符，避免擦掉贴近表格的表注。
                inset = min(1.5, r.height * .12)
                page2.add_redact_annot(r + (0, inset, 0, -inset))
            try:
                page2.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE)
            except TypeError:
                page2.apply_redactions()
            # redaction 副作用可能留下悬空链接项（见 _strip_broken_links），
            # 必须在 apply_redactions 之后、to_markdown 之前剥
            _strip_broken_links(page2)
            md = read_text(doc2)
            # 阅读顺序重排的坐标基准必须与提取源一致（redact 后的
            # 副本），且必须在 doc2 存活期内取块（close 后 page 失效）
            raw_blocks = page2.get_text("blocks")
        print(f"[figure] p{pno + 1}: redact 图内文本块 {len(inner)} 个")
    else:
        md = read_text(doc)
    if not md and not (refs or equations):
        return ""
    md = _clean_html(md)
    # 斜体误判上标还原（ⁱⁿⁱtⁱal/ⁿode/post⁻processⁱⁿg）
    md = _fix_italic_superscripts(md)
    md = clean_text_fragments(md, source_blocks, lines)
    # 伪标题降级：大字号强调句被误判成标题会巨字渲染+翻译劣化。
    # 页 0 首个标题是论文标题的位置证据，豁免长标题降级
    md = _demote_sentence_headings(md, protect_first=(pno == 0))
    # 跨栏粘连段拆分：单位行+行中 Abstract 标题+右栏片段合成一段
    if gutter is None:
        md = _split_glued_columns(md, dict(fonts.get("headings", [])), lines)
    if image_dir:
        md = _normalize_image_refs(md, image_dir)
        # 先锚定插图（此时 markdown 仍是页面 y 带顺序），再列重排。
        # v2 几何配对：用 caption 块坐标就近匹配快照区域，
        # 序号配对在双栏页上会把图配错 caption
        md = _insert_figures(md, refs, snap_regions=snap_regions, raw_blocks=raw_blocks)
    # 列重排：图片引用段跟随其 caption 同进同退
    md = repair_page(md, lines, gutter, dict(fonts.get("headings", [])), equations=equations)
    if gutter is None and not any(l.region_order is not None for l in lines):
        md = _column_reading_order(raw_blocks, md)
    return promote_titles(md, [(key, "", level) for key, level in fonts.get("sections", [])])


def extract_pages(
    file_path: str, page_nums: list[int], image_dir: str | None = None
) -> list[str | None]:
    """提取指定页的文本层 Markdown。

    page_nums 按序提取，返回等长列表；无有效文本层的页为 None。
    图片策略：
    - 不再使用 pymupdf4llm 的 write_images（栅格图常被拆成几十张碎片）；
    - 统一走 _snapshot_figures：检测「栅格图区域 + 矢量绘图簇」（合并、
      面积/文本密度过滤），高清截图后按 caption 锚定插回 markdown——
      矢量图表（LaTeX/绘图导出）也能原样显示。
    - 图表内部文字 redact 剔除：
      在文档副本上对区域内的文本块做 redaction（图注豁免），pymupdf4llm
      改在副本上提取——图内文字只存在于快照图中，不再变成乱码段落。
    单页提取约 0.5-1s（表格检测+redact 副本），上层逐页调用实现首页秒开。
    """
    doc = pymupdf.open(file_path)
    try:
        # 规整为真实长路径：调用方传入 8.3 短路径（如 TEMP 目录的 ADMINI~1）
        # 时，生成的引用在部分系统上无法解析（实测踩坑）
        if image_dir:
            image_dir = os.path.realpath(image_dir)
            # 目录必须存在：pix.save 对不存在的目录抛错，曾把整个图表
            # 快照管线静默打空（目录由调用方建时新文件首跑必炸，实测踩坑）
            os.makedirs(image_dir, exist_ok=True)
        out: list[str | None] = []
        for pno in page_nums:
            # 快照先行（渲染含图内文字，所见即所得）。最终区域（外扩+
            # 表头吸收）传给 extract_page_md——redact 必须用同一区域，
            # 否则快照里有的文字在正文残留（表头翻译两遍，实测踩坑）
            refs, snap_regions = (
                _snapshot_figures(doc, pno, image_dir) if image_dir else ([], [])
            )
            md = extract_page_md(doc, file_path, pno, image_dir, refs, snap_regions)
            # 有快照的页即使文字变短也算有效文本层（文字进了图，不回退 OCR）
            out.append(md if (len(md) >= MIN_TEXT_CHARS or refs) else None)
        return out
    finally:
        doc.close()
