"""相邻栏、分式和正文检测框交叠时，独立公式应保留且不遮住正文。"""
import pymupdf
import pytest

from ocr.display_math import _conflicts, snapshot_equations


def _region(role, rank, box):
    return {"role": role, "order": rank, "bbox": box}


def test_other_equations_last_glyph_straddles_gutter(tmp_path):
    with pymupdf.open() as doc:
        page = doc.new_page(width=480, height=660)
        page.insert_text((120, 90), "h = t")
        page.insert_text((237, 90), "8")
        page.insert_text((310, 90), "v = s")
        page.insert_text((321, 109), "+ d")
        page.insert_text((422, 100), "(2)")
        regions = [_region("display_formula", 1, [118, 77, 245, 95]),
                   _region("display_formula", 2, [306, 77, 343, 114]),
                   _region("formula_number", 3, [420, 87, 437, 104])]
        anchors = snapshot_equations(page, regions, [], 240, tmp_path, 2)
        right, = [a for a in anchors if a.region_order == 2]
        assert right.box.x0 > 240 and right.box.x1 > 430
        # 无邻栏公式作证时，夹在两栏中间的字仍作为潜在正文处理。
        assert not snapshot_equations(page, regions[1:], [], 240, tmp_path, 2)


@pytest.mark.parametrize("overlap", ["empty", "prose", "figure", "title"])
def test_fraction_and_nearby_text_boundary(tmp_path, overlap):
    with pymupdf.open() as doc:
        page = doc.new_page(width=480, height=660)
        page.insert_text((32, 65), "The measured duration is given")
        page.insert_text((32, 80), "by")
        page.insert_text((108, 103), "T =")
        page.insert_text((143, 95), "L")
        page.insert_text((143, 111), "V")
        page.insert_text((400, 103), "(12)")
        page.draw_line((136, 99), (154, 99))
        role = {"title": "paragraph_title", "figure": "image"}.get(overlap, "text")
        regions = [_region(role, 1, [30, 52, 220, 84]),
                   _region("display_formula", 2, [106, 81, 156, 116]),
                   _region("formula_number", 3, [396, 90, 424, 107])]
        if overlap == "prose":
            page.insert_text((108, 84), "the")
        result = snapshot_equations(page, regions, [], None, tmp_path, 2)
        if overlap == "empty":
            eq, = result
            assert eq.box.y0 >= 79 and eq.box.x1 >= 420
        else:
            assert not result


def test_missing_delimiters_require_paired_glyphs_in_same_formula():
    crop = pymupdf.Rect(60, 82, 200, 110)
    blocked = [(pymupdf.Rect(30, 30, 240, 85), True)]
    words = [(pymupdf.Rect(90, 75, 96, 86), "\ufffd")]
    assert _conflicts(crop, blocked, words)
    words.append((pymupdf.Rect(148, 75, 154, 86), "\ufffd"))
    assert not _conflicts(crop, blocked, words)
    words.append((pymupdf.Rect(100, 75, 130, 86), "text"))
    assert _conflicts(crop, blocked, words)
