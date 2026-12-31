"""独立公式在文字层重排中保留原貌和阅读位置，不改变视觉解析。"""
from pathlib import Path

import pymupdf
import pytest

from ocr import vlm_parse
from ocr.structure import markdown_blocks
from pipeline import processor, reflow_preview


def _region(role, order, box):
    return dict(role=role, order=order, label="plain text" if role == "text" else role,
                bbox=box, conf=.9)


def _example(tmp_path):
    path = str(tmp_path / "example.pdf")
    with pymupdf.open() as doc:
        page = doc.new_page(width=500, height=740)
        # PDF 内容流故意与阅读顺序相反。
        for x, y, s in [(35, 188, "where the units are constant."),
                        (390, 130, "(4)"), (120, 130, "K = V / T"),
                        (35, 70, "An inline symbol V appears in the relation")]:
            page.insert_text((x, y), s, fontsize=11)
        doc.save(path)
    regs = [_region("text", 1, [32, 55, 268, 74]),
            _region("inline_formula", 2, [110, 57, 129, 73]),
            _region("display_formula", 3, [117, 117, 174, 135]),
            _region("formula_number", 4, [389, 117, 408, 135]),
            _region("text", 5, [32, 171, 268, 192])]
    return path, regs


def test_local_display_formula_is_one_anchor_between_sentences(tmp_path):
    path, regs = _example(tmp_path)
    original = Path(path).read_bytes()
    blocks = reflow_preview.preview_page(path, 0, regs)["blocks"]
    assert [b["text"] for b in blocks] == [
        "An inline symbol V appears in the relation", "公式快照", "where the units are constant.",
    ]
    assert all(b["boxes"] for b in blocks)
    formula = blocks[1]
    assert formula["figure"] and not formula["level"]
    x0, y0, x1, y1 = formula["boxes"][0]
    assert x0 * 500 <= 120 and x1 * 500 >= 404  # 含右侧编号
    assert 75 < y0 * 740 < 130 < y1 * 740 < 170
    md, _ = vlm_parse.local_page(path, 0, str(tmp_path / "snapshots"), regs)
    ref = markdown_blocks(md)[1]
    assert ref.startswith("![Formula](") and Path(ref.split("](")[1][:-1]).is_file()
    assert Path(path).read_bytes() == original


def test_vlm_keeps_equation_and_does_not_mask_the_region(tmp_path):
    path, regs = _example(tmp_path)
    prep = vlm_parse._prepare(path, 0, str(tmp_path / "images"), regs)
    assert not prep["refs"] and not prep["regions"]
    md = "An inline symbol V appears in the relation\n\n$$K = V / T$$\n\nwhere the units are constant."
    assert "$$K = V / T$$" in vlm_parse._finalize_md(prep, md)


def test_merging_across_formula_would_move_its_explanation_before_it():
    before, after = "This term is given by", "where x denotes the input."
    texts = [before, "![Formula](eq.png)", after]
    page = dict(page=0, blocks=[dict(original=t) for t in texts])
    processor._merge_cross_page([page])
    assert [b["original"] for b in page["blocks"]] == texts


@pytest.mark.parametrize("blocked", ["overlap", "save_error", "inline_only"])
def test_uncertain_formula_keeps_text_and_cannot_hide_body(tmp_path, blocked, monkeypatch):
    path, regs = _example(tmp_path)
    if blocked == "overlap":
        regs[2]["bbox"][1] = 55  # 错把上一整行也圈进了公式
    elif blocked == "inline_only":
        del regs[2]
    else:
        def fail(*args):
            raise OSError("no space")

        monkeypatch.setattr(pymupdf.Pixmap, "save", fail)
    md, _ = vlm_parse.local_page(path, 0, str(tmp_path / "images"), regs)
    assert "![Formula]" not in md
    assert "An inline symbol V" in md and "where the units" in md and "K = V / T" in md


def test_adjacent_prose_limits_padding_without_losing_formula(tmp_path):
    path, regs = _example(tmp_path)
    regs[2]["bbox"][3] = 170
    result = reflow_preview.preview_page(path, 0, regs)
    assert [b["text"] for b in result["blocks"]][1:] == ["公式快照", "where the units are constant."]


def test_false_display_detections_cannot_hide_prose_or_an_inline_expression(tmp_path):
    from ocr.display_math import snapshot_equations

    with pymupdf.open() as doc:
        page = doc.new_page(width=480, height=700)
        page.insert_text((40, 90), "A single line of prose.", fontsize=11)
        page.insert_text((40, 140), "We use", fontsize=11)
        page.insert_text((100, 140), "A = B", fontsize=11)
        page.insert_text((150, 140), "in this example.", fontsize=11)
        regs = [_region("display_formula", 1, [36, 76, 164, 94]),
                _region("display_formula", 2, [95, 126, 135, 144])]
        assert not snapshot_equations(page, regs, [], None, tmp_path, 2)


def test_adjacent_column_number_is_never_absorbed(tmp_path):
    from ocr.display_math import snapshot_equations

    with pymupdf.open() as doc:
        page = doc.new_page(width=480, height=700)
        page.insert_text((40, 90), "F = m a", fontsize=12)
        page.insert_text((290, 90), "(3)", fontsize=12)
        regs = [_region("display_formula", 1, [36, 75, 98, 96]),
                _region("formula_number", 3, [286, 75, 312, 96])]
        eq, = snapshot_equations(page, regs, [], 240, tmp_path, 2)
        assert eq.box.x1 < 240
