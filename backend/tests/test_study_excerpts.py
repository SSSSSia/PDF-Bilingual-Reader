"""受损的文字层仅在版面、原文和行内公式都支持时提供原图片段。"""

from copy import deepcopy

import pymupdf
import pytest

from ocr.reflow import Line
from pipeline.study_excerpts import find_excerpts, use_excerpts

A = "The first reading of the instrument was stable."
B = "the value of the measure at the bottom of the path."


def block(text, *, located=False, **kwargs):
    return {
        "text": text,
        "boxes": [[0.1, 0.1, 0.9, 0.3]] if located else [],
        "level": 0,
        "figure": False,
        **kwargs,
    }


def rows(order=1, offset=0):
    return [
        Line(
            text,
            pymupdf.Rect(15, y + offset, 208, y + offset + 12),
            11,
            False,
            i,
            region_order=order,
            region_role="text",
        )
        for i, (text, y) in enumerate([(A, 139), ("D = x + y", 161), (B, 175)])
    ]


def sample():
    return [
        block(A, located=True),
        block("�"),
        block("D = x", located=True),
        block("+ y � " + B),
        block("2 Conclusion", level=2, located=True),
    ]


def detect(blocks, lines=None, formulas=True):
    regions = [{"role": "inline_formula", "bbox": [15, 159, 71, 175]}] if formulas else []
    return find_excerpts(blocks, rows() if lines is None else lines, regions)


def test_excerpt_respects_prior_text_and_preserves_all_extracted_characters():
    blocks = sample()
    original = deepcopy(blocks)
    clips = detect(blocks)
    assert len(clips) == 1 and blocks == original
    start, stop, rect = clips[0]
    assert (start, stop) == (1, 4)
    assert 151 < rect.y0 <= 159 and rect.y1 >= 187
    assert rect.contains(pymupdf.Rect(15, 159, 71, 175))
    use_excerpts(blocks, [(start, stop, [0.1, 0.5, 0.8, 0.8])])
    assert len(blocks) == 3 and blocks[0] == original[0] and blocks[-1] == original[-1]
    assert blocks[1]["figure"] and blocks[1]["boxes"] == [[0.1, 0.5, 0.8, 0.8]]
    assert blocks[1]["extracted"] == "\n\n".join(b["text"] for b in original[1:4])


def test_damaged_located_paragraph_gets_its_own_crop_without_absorbing_next_one():
    blocks = [block(A + " D = � x + y " + B, located=True)]
    following = "We also compared the number of samples at the end of the month."
    blocks += [block("� u"), block("= v " + following)]
    lines = rows() + [
        Line("u = v", pymupdf.Rect(15, 203, 80, 216), 11, False, 3, region_order=2, region_role="text"),
        Line(following, pymupdf.Rect(15, 220, 208, 233), 11, False, 4, region_order=2, region_role="text"),
    ]
    regions = [
        {"role": "inline_formula", "bbox": [15, 159, 71, 175]},
        {"role": "inline_formula", "bbox": [15, 203, 80, 216]},
    ]
    clips = find_excerpts(blocks, lines, regions)
    assert [(first, stop) for first, stop, _ in clips] == [(0, 1), (1, 3)]
    assert clips[0][2].y1 < clips[1][2].y0


def test_crop_margin_does_not_cut_into_an_adjacent_line():
    lines = rows()
    lines[0].box.y1 = 158.1
    lines.append(
        Line(
            "A separate line",
            pymupdf.Rect(15, 188, 210, 202),
            11,
            False,
            9,
            region_order=2,
            region_role="text",
        )
    )
    start, stop, box = detect(sample(), lines)[0]
    assert 158.1 < box.y0 <= 159
    assert 187 <= box.y1 < 188


def test_an_unrelated_short_unlocated_line_is_not_swallowed_by_an_excerpt():
    blocks = sample()
    blocks.insert(4, block("See below."))
    assert not detect(blocks)


@pytest.mark.parametrize(
    "reason",
    [
        "not_damaged",
        "unrelated",
        "not_unique",
        "heading",
        "missing_formula",
        "uncertain",
        "figure",
        "missing_order",
        "not_in_region",
    ],
)
def test_no_crops_without_agreement(reason):
    blocks = sample()
    lines = rows()
    if reason == "not_damaged":
        for b in blocks:
            b["text"] = b["text"].replace("�", "q")
    elif reason == "unrelated":
        blocks[3]["text"] = ("Unexpected values at the opposite station " * 4) + B[-28:]
    elif reason == "not_unique":
        lines += rows(order=2, offset=170)
    elif reason == "heading":
        blocks[2]["level"] = 3
    elif reason == "uncertain":
        blocks[3]["ambiguous"] = True
    elif reason == "figure":
        blocks[3]["figure"] = True
    elif reason == "missing_order":
        lines = rows(order=None)
    elif reason == "not_in_region":
        lines = rows(offset=215)
    assert not detect(blocks, lines, formulas=reason != "missing_formula")


@pytest.mark.parametrize("data", [{"translation": "保留原译文"}, {"match_id": 0}])
def test_no_excerpt_over_mapped_text(data):
    blocks = sample()
    blocks[3].update(data)
    original = deepcopy(blocks)
    use_excerpts(blocks, [(1, 4, [0.1, 0.5, 0.8, 0.8])])
    assert blocks == original


def test_study_excerpt_uses_rotated_page_and_only_appears_in_study(tmp_path, monkeypatch):
    from pipeline import reflow_preview as preview

    path = tmp_path / "rotated.pdf"
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=300, height=400)
        page.insert_text((12, 150), A)
        page.set_rotation(90)
        pdf.save(path)
    source = A + "\n\nD = x + y � " + B
    prep = {"refs": [], "regions": [], "lines": rows(), "gutter": None}
    regions = [{"role": "inline_formula", "bbox": [15, 159, 71, 175]}]
    monkeypatch.setattr(preview.vlm_parse, "local_page", lambda *_: (source, prep))
    monkeypatch.setattr(
        preview, "attach_block_bboxes", lambda _, pages: [b.update(bboxes=[]) for b in pages[0]["blocks"]]
    )
    plain = preview.preview_page(str(path), 0, regions)
    result = preview.preview_page(str(path), 0, regions, study=True)
    preview.attach_study(result, {}, None, str(tmp_path), {})
    assert plain["blocks"][1]["text"] == source.split("\n\n")[1] and not plain["blocks"][1]["figure"]
    assert set(plain) == set(result)
    fragment = result["blocks"][1]
    assert fragment["figure"] and fragment["extracted"] == plain["blocks"][1]["text"]
    x, y, x1, y1 = fragment["boxes"][0]
    assert 0.5 < x < 0.55 < x1 < 0.65 and 0 < y < 0.1 < 0.68 < y1 < 0.8
