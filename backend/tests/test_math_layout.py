"""回归合成双栏公式页，内容流有意先写入右栏。"""
from pathlib import Path

import pymupdf
import pytest

from ocr import display_math, vlm_parse
from ocr.structure import markdown_blocks


def area(i, role, *bbox):
    return {"order": i, "role": role, "label": role, "conf": 0.98, "bbox": list(bbox)}


def sample(tmp_path):
    path = tmp_path / "columns.pdf"
    with pymupdf.open() as doc:
        page = doc.new_page(width=500, height=520)
        for x, y, text, size in (
            (270, 60, "Right column follows both left equations.", 10),
            (270, 72, "Here we set out the final observations.", 10),
            (270, 84, "All the measurements were retained.", 10),
            (30, 60, "We describe the first measurement.", 10),
            (30, 72, "Samples were taken before sunset.", 10),
            (30, 84, "The following relation holds.", 10),
            (95, 110, "F = m a", 10), (211, 110, "(1)", 10),
            (30, 140, "Each value", 10), (85, 140, "X", 10), (92, 142, "i", 7),
            (98, 140, "enters the second relation.", 10),
            (30, 158, "and", 10),
            (96, 168, "Y = X + 3", 10), (211, 168, "(2)", 10),
        ):
            page.insert_text((x, y), text, fontsize=size)
        doc.save(path)
    regs = [
        area(2, "text", 28, 48, 230, 99),
        area(4, "display_formula", 90, 98, 140, 113),
        area(5, "formula_number", 210, 98, 226, 113),
        area(6, "text", 28, 128, 230, 146),
        area(7, "inline_formula", 84, 128, 96, 145),
        area(9, "text", 28, 147, 49, 161),
        area(10, "display_formula", 95, 155, 153, 172),
        area(11, "formula_number", 210, 155, 226, 172),
        area(12, "text", 268, 48, 490, 88),
    ]
    return path, regs


def test_equations_keep_numbers_when_boxes_touch_but_characters_do_not(tmp_path):
    path, regs = sample(tmp_path)
    with pymupdf.open(path) as pdf:
        eqs = display_math.snapshot_equations(pdf[0], regs, [], 250, tmp_path, 2)
    assert [eq.region_order for eq in eqs] == [4, 10]
    assert all(eq.box.x1 >= 226 for eq in eqs)
    assert all(Path(eq.text.split("](")[1][:-1]).is_file() for eq in eqs)


def test_local_math_keeps_subscript_and_body_once_in_column_order(tmp_path):
    path, regs = sample(tmp_path)
    md, _ = vlm_parse.local_page(str(path), 0, str(tmp_path), regs)
    parts = markdown_blocks(md)
    assert md.count("Each value") == md.count("Right column") == 1
    assert r"\(X_{i}\)" in md
    assert md.count("![Formula]") == 2
    assert parts[0].startswith("We describe")
    assert parts[1].startswith("![Formula]") and parts[2].startswith("Each value")
    assert parts[3] == "and" and parts[4].startswith("![Formula]")
    assert parts[5].startswith("Right column")


def test_preview_retains_math_labels_and_physical_region(tmp_path):
    from pipeline.reflow_preview import _plain_text, preview_page

    assert _plain_text(r"Results \(X^{\mathrm{tab}}_{i}\) and \(Y^{\mathrm{eq}}_{j}\).") == (
        "Results X^{tab}_i and Y^{eq}_j."
    )
    path, regs = sample(tmp_path)
    block = preview_page(str(path), 0, regs, render=False)["blocks"][2]
    assert block["text"] == "Each value X_i enters the second relation."
    assert block["boxes"] == [[.056, .24615, .46, .28077]]


def test_nested_indices_remain_on_their_own_operator():
    from ocr.math_layout import _math

    # A lower index can contain both a superscript and a subscript of its own.
    # The top of the nested superscript is close to the formula's main baseline.
    run = [dict(size=size, origin=(1, y), text=t, font="Serif") for t, size, y in (
        ("⋃", 10, 50), ("X", 7, 53), ("a", 5, 50.3), ("i", 5, 55), ("Y", 10, 50),
    )]
    assert _math(run) == "⋃_{X^{a}_{i}}Y"


def test_distinct_operators_resolved_from_explicit_encoding():
    from ocr.math_layout import _encoding

    table = _encoding(b"dup 34 /uniontext put\ndup 35 /mapsto put\ndup 57 /unrelated put")
    assert table == {34: "⋃", 35: "↦"}


def test_computer_modern_roman_text_is_not_a_formula():
    from ocr.math_layout import _paragraph

    spans = [dict(text=t, font="CMR10", size=10, bbox=(x, 60, x + 10, 70), origin=(x, 68))
             for x, t in enumerate(["A", "change", "of", "units", "is", "possible."])]
    assert _paragraph(spans, []) == "A change of units is possible."


def test_breaks_preserve_compounds_used_elsewhere_on_same_page(tmp_path):
    from ocr.math_layout import ordered_math_blocks

    path, regs = sample(tmp_path)
    with pymupdf.open(path) as pdf:
        page = pdf[0]
        page.insert_text((30, 225), "Each location uses a well-", fontsize=10)
        page.insert_text((30, 237), "defined list of observa-", fontsize=10)
        page.insert_text((30, 249), "tions. Earlier well-defined values remain.", fontsize=10)
        regs.append(area(13, "text", 28, 210, 235, 255))
        eqs = display_math.snapshot_equations(page, regs, [], 250, tmp_path, 2)
        result = dict(ordered_math_blocks(page, regs, 250, eqs, {}))
        assert result[13] == "Each location uses a well-defined list of observations. Earlier well-defined values remain."


@pytest.mark.parametrize("omission", ["body", "equation", "unsupported"])
def test_incomplete_layout_refuses_to_replace_text(tmp_path, omission):
    from ocr.math_layout import ordered_math_blocks

    path, regs = sample(tmp_path)
    with pymupdf.open(path) as pdf:
        eqs = display_math.snapshot_equations(pdf[0], regs, [], 250, tmp_path, 2)
        if omission == "body":
            regs = regs[:-1]
        if omission == "equation":
            eqs.pop()
        if omission == "unsupported":
            regs.append(area(14, "table", 280, 170, 400, 265))
        assert ordered_math_blocks(pdf[0], regs, 250, eqs, {}) == []
