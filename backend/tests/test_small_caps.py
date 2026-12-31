"""用 PDF 原生字形构造小型大写标题，不依赖用户论文或外部模型。"""
import pymupdf

from ocr.reflow import page_lines, repair_page
from ocr.structure import norm


def _write(page, y, runs):
    x = 44
    for value, size, gap in runs:
        x += gap
        page.insert_text((x, y), value, fontsize=size)
        x += pymupdf.get_text_length(value, fontsize=size)


def test_small_caps_have_pdf_word_boundaries_in_lines_and_repaired_markdown():
    with pymupdf.open() as doc:
        page = doc.new_page()
        _write(page, 82, [("IV. D", 10, 0), ("AILY", 8, .5),
                         (" W", 10, 0), ("EATHER", 8, .5)])
        lines = page_lines(page)
        assert [line.text for line in lines] == ["IV. DAILY WEATHER"]
        broken = "IV. D AILY W EATHER"
        levels = {norm(broken): 2}
        assert repair_page(broken, lines, None, levels) == "## IV. DAILY WEATHER"
        assert repair_page("## **" + broken + "**", lines, None, levels) == "## **IV. DAILY WEATHER**"


def test_small_caps_use_only_physical_evidence_and_preserve_real_spaces():
    with pymupdf.open() as doc:
        page = doc.new_page()
        _write(page, 60, [("A", 10, 0), ("NEW", 8, 2.2), (" S", 10, 0), ("TUDY", 8, .4)])
        lines = page_lines(page)
        assert [line.text for line in lines] == ["A NEW STUDY"]
        from ocr.small_caps import restore_heading_spaces
        assert restore_heading_spaces("A NEW S TUDY", lines) == "A NEW STUDY"
        for unchanged in ("## A NEW S TUDIES", "A NEW S TUDY follows.", "$A NEW S TUDY$",
                          "![A NEW S TUDY](/path.png)", "## S TUDY"):
            assert restore_heading_spaces(unchanged, lines) == unchanged


def test_table_label_and_title_share_one_block_without_losing_roman_number():
    with pymupdf.open() as doc:
        page = doc.new_page()
        _write(page, 70, [("TABLE IV", 8, 0)])
        _write(page, 79, [("B", 8, 0), ("ASELINE DATA", 6.4, .4), (".", 8, .2)])
        lines = page_lines(page)
        assert len(lines) == 2 and lines[0].block == lines[1].block
        assert repair_page("TABLE IV B ASELINE DATA .", lines, None, {}) == "TABLE IV BASELINE DATA."


def test_unrelated_caps_do_not_authorize_other_whitespace_edits():
    from ocr.small_caps import restore_heading_spaces
    with pymupdf.open() as doc:
        page = doc.new_page()
        _write(page, 60, [("D", 10, 0), ("ESIGN", 8, .4)])
        _write(page, 90, [("ABCDEF", 10, 0)])
        _write(page, 120, [("D ESIGN", 10, 0)])
        lines = page_lines(page)
        # 另一行同字母、不同断词，不能推断待修正的一行是哪一个。
        assert restore_heading_spaces("## D ESIGN", lines) == "## D ESIGN"
        assert restore_heading_spaces("ABC DEF", lines) == "ABC DEF"


def test_caption_joined_to_prose_uses_two_physical_blocks():
    from ocr.small_caps import restore_heading_spaces
    with pymupdf.open() as doc:
        page = doc.new_page()
        _write(page, 70, [("TABLE V", 8, 0)])
        _write(page, 79, [("B", 8, 0), ("ASELINE DATA", 6.4, .4)])
        _write(page, 140, [("Average values increased by ten percent.", 10, 0)])
        lines = page_lines(page)
        text = "TABLE V B ASELINE DATA Average values increased by ten percent."
        assert restore_heading_spaces(text, lines) == text.replace("B ASE", "BASE")
        unrelated = "TABLE V B ASELINE DATA This text does not match the page."
        assert restore_heading_spaces(unrelated, lines) == unrelated
