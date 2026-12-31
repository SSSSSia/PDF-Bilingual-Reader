"""两栏分别读取时的证据、完整性和跨栏接续。"""
import pymupdf
import pytest

from ocr import reflow, textlayer


def columns():
    return [reflow.Line(f"The {name} field contains sample {num}.",
                        pymupdf.Rect(x, y, x + 225, y + 10), 10, False, i * 3 + num,
                        order=i * 3 + num, region_order=i * 3 + num, region_role="text")
            for i, (x, name) in enumerate([(45, "western"), (320, "eastern")])
            for num, y in enumerate((54, 120, 480))]


@pytest.mark.parametrize("case", ["clean", "spanning", "missing", "extra", "ordered", "short"])
def test_only_retry_an_interleaved_complete_pair(monkeypatch, case):
    lines = columns()
    groups = ["\n\n".join(line.text for line in group) for group in (lines[:3], lines[3:])]
    regions = [{"label": "plain text", "bbox": list(line.box)} for line in lines]
    original = "\n\n".join(lines[i].text for i in (0, 3, 1, 4, 2, 5))
    if case == "spanning":
        regions.append(dict(label="title", bbox=[80, 15, 440, 27]))
    if case == "ordered":
        original = "\n\n".join(groups)
    if case == "short":
        original += "\n\nSafeguard"
    calls = []

    def extract(*_, margins, **kwargs):
        calls.append(margins)
        side = int(margins[0] > 0)
        if case == "missing" and side:
            return [{"text": groups[side].split("\n")[0]}]
        if case == "extra" and side:
            return [{"text": groups[side] + "\n\n" + lines[3].text}]
        return [{"text": groups[side]}]

    monkeypatch.setattr(textlayer.pymupdf4llm, "to_markdown", extract)
    with pymupdf.open() as doc:
        p = doc.new_page(width=590, height=800)
        for line in lines:
            p.insert_text(line.box.bl, line.text, fontsize=10)
        if case == "short":
            p.insert_text((320, 510), "Safeguard", fontsize=10)
        out = textlayer._column_retry(doc, 0, original, lines, 290, regions)
    assert out == ("\n\n".join(groups) if case == "clean" else original)
    if case in ("spanning", "ordered"):
        assert not calls


def test_cross_column_join_with_marked_variable_requires_pdf_adjacency():
    lines = columns()
    lines[2].text = "A successful reading requires"
    lines[3].text = "_x ∈S_ . The total is positive."
    blocks = [line.text for line in lines]
    result = reflow._join_across_columns(blocks, lines, 290, set(), lines)
    assert result[2] == blocks[2] + " " + blocks[3]
    lines[2].order = 7
    assert reflow._join_across_columns(blocks, lines, 290, set(), lines) == blocks


def test_mid_column_left_fragment_does_not_absorb_early_right_column():
    lines = columns()
    pieces = [lines[i] for i in (0, 3, 1, 2, 4, 5)]
    blocks = ["The western field shows varia", "during the summer.", *[line.text for line in pieces[2:]]]
    assert reflow._join_across_columns(blocks, pieces, 290, set(), lines) == blocks


def test_remove_only_duplicate_with_unique_source_evidence():
    part = "The sample contained four markers"
    whole = part + " under normal conditions."
    raw = [(0, 0, 0, 0, part), (0, 0, 0, 0, "under normal conditions.")]
    text = part + "\n\n" + whole
    assert reflow.clean_text_fragments(text, raw) == whole
    assert reflow.clean_text_fragments(text, raw + [raw[0]]) == text
