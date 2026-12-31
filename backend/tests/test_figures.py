"""图表区域快照回归测试。

依赖 test_ocr/GraphRAG-Bench.pdf 或 PDF_READER_FIGURE_SAMPLE 指定的本地文件
（arXiv:2506.02404v3，LaTeX 导出、矢量图表 +
页码页眉），验证：
1. 矢量图表（matplotlib 导出，轴标签为真实文本）能被检测并截图落盘；
2. 快照引用按「图在上、caption 在下」锚定插回 markdown；
3. 无竖线的表格各生成一张快照，表注和节标题仍可独立阅读；
4. 页码噪音块（独立纯数字行）被 split_into_blocks 过滤。
"""

import os
import re
import tempfile

import pytest

from ocr.siliconflow import split_into_blocks
from ocr.textlayer import extract_pages

_PDF = os.environ.get("PDF_READER_FIGURE_SAMPLE") or os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    "test_ocr",
    "GraphRAG-Bench.pdf",
)

requires_sample = pytest.mark.skipif(not os.path.isfile(_PDF), reason="缺测试样张 PDF")


def test_figure_overlay_and_line_cache_are_service_specific(tmp_path, monkeypatch):
    import asyncio
    import json
    from pathlib import Path
    from unittest.mock import AsyncMock
    pytest.importorskip("PIL")
    from ocr import figtranslate

    image = tmp_path / "fig.png"
    image.write_bytes(b"image")
    pdf = tmp_path / "document.pdf"
    pdf.write_bytes(b"pdf")
    sidecar = tmp_path / "fig.png.json"
    sidecar.write_text(json.dumps({
        "page": 0, "png": str(image), "pdf": str(pdf), "region": [1, 2, 3, 4],
        "lines": [{"text": "First label", "translated": "不明来源的旧译文"}],
    }), encoding="utf-8")
    monkeypatch.setattr(figtranslate, "_render_textless_bg", lambda *_: True)
    monkeypatch.setattr(figtranslate, "_overlay_text", lambda bg, lines, region, dest:
                        Path(dest).write_text(lines[0]["translated"], encoding="utf-8"))
    translate = AsyncMock(side_effect=[["甲"], ["乙"]])
    monkeypatch.setattr(figtranslate, "translate_batch", translate)
    results = []
    for host in ("a", "b", "a"):
        cfg = {"api_url": f"https://{host}.example", "model": "m"}
        path = asyncio.run(figtranslate.translate_figure(str(sidecar), t_cfg=cfg))
        results.append(Path(path).read_text(encoding="utf-8"))
    assert results == ["甲", "乙", "甲"]
    assert translate.await_count == 2


_IMG_REF = re.compile(r"!\[[^\]]*\]\(([^)]+)\)")


@requires_sample
def test_figure_snapshots_extracted(tmp_path):
    """page9（1-based）有两个矢量图（Figure 2/3），应快照出 2 个 PNG 引用。"""
    pages = extract_pages(_PDF, page_nums=[8], image_dir=str(tmp_path))
    assert pages[0], "page9 应有有效文本层"
    refs = _IMG_REF.findall(pages[0])
    assert len(refs) == 2, f"期望 2 个图引用，实际 {len(refs)}"
    for p in refs:
        assert os.path.isfile(p), f"快照文件不存在: {p}"
        assert os.path.getsize(p) > 10_000, f"快照疑似空图: {p}"


@requires_sample
def test_figure_inserted_above_caption():
    """快照应插在对应 Figure caption 之前（图在上、注在下）。"""
    import tempfile

    with tempfile.TemporaryDirectory() as d:
        pages = extract_pages(_PDF, page_nums=[8], image_dir=d)
    md = pages[0] or ""
    m_img = md.find("![")
    m_cap = md.find("Figure 2:")
    assert 0 <= m_img < m_cap, "图片引用应位于 Figure 2 caption 之前"


@requires_sample
def test_table_page_snapshotted_as_figure():
    """第 7 页的两张三线表各自紧贴表注，且不吞掉中间的节标题。"""
    with tempfile.TemporaryDirectory() as d:
        pages = extract_pages(_PDF, page_nums=[6], image_dir=d)
        md = pages[0] or ""
        refs = _IMG_REF.findall(md)
        assert len(refs) >= 2, f"两个表格应产生至少 2 个快照引用，实际 {len(refs)}"
        for p in refs:
            assert os.path.isfile(p), f"快照文件不存在: {p}"
        md = md.replace("**", "")
        assert "75.71" not in md and "73.58" not in md
        assert "BM-25 and TF-IDF" in md  # 表格外引用这些方法名的正文必须保留
        assert md.index(refs[0]) < md.index("Table 3:") < md.index("### 4.3")
        assert md.index("### 4.3") < md.index(refs[1]) < md.index("Table 4:")


def test_booktabs_caption_in_same_text_block_stays_in_both_reading_paths(tmp_path):
    """表格与注释在同一 PDF 块时，只应剔除单元格，保留两个锚点和中间的标题。"""
    import pymupdf
    from ocr import vlm_parse

    path = str(tmp_path / "two-tables.pdf")
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=600, height=750)
        page.insert_text((80, 50), "These data come from an independent experiment.", fontsize=10)
        for i, y in enumerate((80, 215), 1):
            for offset in (0, 14, 56):
                page.draw_line((80, y + offset), (520, y + offset), width=.6)
            for row in range(4):
                for x, value in [(88, f"Sample-{i}-{row}"), (220, "48.2"), (405, "99.7")]:
                    page.insert_text((x, y + 10 + row * 14), value, fontsize=10)
            page.insert_text((156, y + 66), f"Table {i}: The measurements.", fontsize=10)
        page.insert_text((80, 190), "4.3 Evaluation", fontsize=12, fontname="hebo")
        page.insert_text((80, 315), "We also tested a second method in every case.", fontsize=10)
        pdf.save(path)
    prep = vlm_parse._prepare(path, 0, str(tmp_path / "images"), [])
    assert len(prep["refs"]) == 2
    assert all("/tab_" in ref for ref in prep["refs"])
    assert "Sample-" not in prep["truth"]
    assert prep["truth"].count("The measurements.") == 2
    for md in (
        vlm_parse._textlayer_fallback(path, 0, str(tmp_path / "images"), prep),
        vlm_parse._finalize_md(prep, "\n\n".join(prep["truth"].splitlines())),
    ):
        md = md.replace("**", "")
        assert "Sample-" not in md
        assert md.index(prep["refs"][0]) < md.index("Table 1:") < md.index("### 4.3 Evaluation")
        assert md.index("### 4.3 Evaluation") < md.index(prep["refs"][1]) < md.index("Table 2:")
        assert md.index("Table 2:") < md.index("We also tested")


def test_horizontal_section_dividers_do_not_swallow_prose():
    import pymupdf
    from ocr.textlayer import _figure_regions

    with pymupdf.open() as pdf:
        page = pdf.new_page(width=600, height=750)
        for y in (80, 97, 185):
            page.draw_line((80, y), (520, y), width=.6)
        page.insert_text((80, 93), "4.3 Evaluation", fontname="hebo", fontsize=11)
        for y in (120, 133, 146, 159):
            page.insert_text((80, y), "The numbered section contains paragraphs and no table.", fontsize=10)
        assert not _figure_regions(page)


def test_page_number_noise_filtered():
    """独立页码行（纯数字 / Page x of y）不应成为翻译块。"""
    blocks = split_into_blocks("Introduction\n2\nPage 3 of 12\nMethods")
    joined = "\n".join(blocks)
    assert "Introduction" in joined and "Methods" in joined
    assert not any(b.strip() in {"2", "Page 3 of 12"} for b in blocks)


# ── v2 几何配对 + 重排守卫修复──────────────


def test_insert_figures_geo_pairs_by_proximity():
    """快照检测序与 caption markdown 序不一致时按坐标就近配对。
    ：快照序 tab→fig→tab，caption 序 Table3→Table4→Figure3，
    旧序号配对把 Figure 3 的图配到了 Table 4 caption 旁。"""
    import pymupdf

    from ocr.textlayer import _insert_figures

    raw_blocks = [
        (70, 60, 290, 74, "Table 3: results with and without retrieval."),
        (70, 187, 291, 401, "less pronounced. Furthermore, we observe more."),
        (306, 316, 535, 345, "Figure 3: The size of the knowledge graph."),
        (70, 430, 251, 443, "Table 4: results with generative construction."),
    ]
    # 快照区域 y 序：表3(80-120) → 图3(100-310，右栏) → 表4(445-507)
    regions = [
        pymupdf.Rect(73, 80, 286, 120),
        pymupdf.Rect(303, 100, 536, 310),
        pymupdf.Rect(108, 445, 251, 507),
    ]
    refs = ["![Figure](a.png)", "![Figure](b.png)", "![Figure](c.png)"]
    md = (
        "Table 3: results with and without retrieval.\n\n"
        "less pronounced. Furthermore, we observe more.\n\n"
        "Figure 3: The size of the knowledge graph.\n\n"
        "Table 4: results with generative construction."
    )
    out = _insert_figures(md, refs, snap_regions=regions, raw_blocks=raw_blocks)
    paras = [p.strip() for p in re.split(r"\n\s*\n", out) if p.strip()]
    i_t3 = next(i for i, p in enumerate(paras) if p.startswith("Table 3"))
    i_f3 = next(i for i, p in enumerate(paras) if p.startswith("Figure 3"))
    i_t4 = next(i for i, p in enumerate(paras) if p.startswith("Table 4"))
    # 每个快照紧跟自己的 caption（插入在 caption 段之前）
    assert paras[i_t3 - 1] == refs[0], f"Table 3 快照错位: {paras[i_t3 - 1]!r}"
    assert paras[i_f3 - 1] == refs[1], f"Figure 3 快照错位: {paras[i_f3 - 1]!r}"
    assert paras[i_t4 - 1] == refs[2], f"Table 4 快照错位: {paras[i_t4 - 1]!r}"


def test_column_reorder_applies_with_image_paras():
    """有快照图片段的页也必须列重排。旧守卫因图片段匹配不到坐标而整页放弃
    （死代码 glue），换栏断词的续文（右栏顶）被排在其段头（左栏底）之前，
    向前合并永远够不着。"""
    from ocr.textlayer import _column_reading_order

    raw_blocks = [
        (70, 60, 290, 74, "Table 3: results with and without retrieval."),
        (70, 187, 291, 401, "less pronounced. Furthermore, we observe more."),
        (70, 562, 291, 775, "This trade-off between coverage and accuracy un-"),
        (306, 74, 524, 98, "derscores the critical importance of denoising."),
        (306, 500, 535, 530, "Figure 3: The size of the knowledge graph."),
        (306, 540, 535, 700, "To comprehensively understand how the performance evolves."),
    ]
    # y 带交错序：derscores(74) 在最前，段头 un-(562) 反而在后
    md = (
        "derscores the critical importance of denoising.\n\n"
        "Table 3: results with and without retrieval.\n\n"
        "less pronounced. Furthermore, we observe more.\n\n"
        "This trade-off between coverage and accuracy un-\n\n"
        "![Figure](D:/x/fig_p007_01.png)\n\n"
        "Figure 3: The size of the knowledge graph.\n\n"
        "To comprehensively understand how the performance evolves."
    )
    out = _column_reading_order(raw_blocks, md)
    paras = [p.strip() for p in re.split(r"\n\s*\n", out) if p.strip()]
    i_head = next(i for i, p in enumerate(paras) if p.endswith("accuracy un-"))
    # 重排后段头（左栏底）紧跟换栏续文（右栏顶）→ 前向合并可拼接
    assert paras[i_head + 1].startswith("derscores"), (
        f"换栏续文应紧跟段头，实际: {paras[i_head + 1][:40]!r}"
    )
    # 图片段仍紧贴其 caption
    i_fig = next(i for i, p in enumerate(paras) if p.startswith("Figure 3"))
    assert paras[i_fig - 1].startswith("![Figure]"), "图片段应紧贴其 caption"
