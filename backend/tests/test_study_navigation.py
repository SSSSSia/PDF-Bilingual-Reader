"""文内导航必须能在本机定位到原 PDF 的同一处文字。"""

from unittest.mock import AsyncMock

import pymupdf
import pytest
from fastapi.testclient import TestClient

import docs_index
import main
import reading
from config import settings


def make_paper(path, *, toc=False, pages=4):
    with pymupdf.open() as pdf:
        p = pdf.new_page(width=600, height=720)
        p.insert_text((48, 54), "Daylight and Shade", fontname="hebo", fontsize=20)
        # 按 y 交错绘制，下一节在左栏下部，右栏顶部是第三节。
        for i in range(2):
            for x, text in (
                (44, "1 Methods" if not i else "2 Findings"),
                (320, "3 Discussion" if not i else "3.1 Limitations"),
            ):
                y = 90 + 136 * i
                p.insert_text((x, y), text, fontname="hebo", fontsize=14)
                for j in range(4):
                    p.insert_text(
                        (x, y + 24 + 14 * j),
                        f"Ordinary body line {i + 1}.{j + 1} with shade and light.",
                        fontsize=10,
                    )
        p = pdf.new_page(width=600, height=720)
        p.insert_text((44, 72), "4 Observations across", fontname="hebo", fontsize=15)
        p.insert_text((44, 91), "Several Areas", fontname="hebo", fontsize=15)
        p.insert_text((44, 126), "A canopy appears beside a CANOPY.", fontsize=11)
        p.insert_text((44, 150), "An inter-", fontsize=11)
        p.insert_text((44, 164), "national study of surface", fontsize=11)
        p.insert_text((44, 178), "temperature began in late spring.", fontsize=11)
        p.insert_text((44, 204), "Read [A+B] as a literal expression.", fontsize=11)
        p.insert_text((44, 232), "在两侧分别测量光照", fontname="china-s", fontsize=11)
        p.insert_text((44, 246), "强度和温度。", fontname="china-s", fontsize=11)
        p = pdf.new_page(width=600, height=720)
        p.insert_text((48, 120), "Third page under the canopy.", fontsize=11)
        p.set_rotation(90)
        pdf.new_page()
        for i in range(4, pages):
            p = pdf.new_page()
            p.insert_text((40, 92), f"Study on page {i + 1}.", fontsize=12)
        if toc:
            pdf.set_toc(
                [
                    [1, "Methods", 1],
                    [2, "Findings", 1],
                    [2, "Findings", 1],
                    [1, "Observations across Several Areas", 2],
                    [2, "Web", -1, {"kind": pymupdf.LINK_URI, "uri": "https://example.invalid/"}],
                    [1, "Blank page", 4],
                ]
            )
        pdf.save(path)


@pytest.fixture
def lookup(tmp_path, monkeypatch):
    root = tmp_path / "data"
    monkeypatch.setattr(settings, "config_path", str(root / "config.json"))
    monkeypatch.setattr(reading, "translate_text", AsyncMock(side_effect=AssertionError("paid")))
    monkeypatch.setattr(reading, "local_regions", AsyncMock(side_effect=AssertionError("layout model")))
    client = TestClient(main.app)

    def register(**kwargs):
        path = tmp_path / f"study-{len(docs_index.load_index(str(root)))}.pdf"
        make_paper(path, **kwargs)
        doc = client.post("/api/library/local", data={"file_path": str(path)}).json()["doc"]
        url = f"/api/docs/{doc['doc_id']}/study-navigation"
        return lambda **body: client.post(url, json=body), doc

    yield register
    reading.translate_text.assert_not_awaited()
    reading.local_regions.assert_not_awaited()


def get(post, query="", **args):
    result = post(mode="search", query=query, **args) if query else post(**args)
    assert result.status_code == 200, result.text
    return result.json()


def test_internal_bookmarks_preserve_outline_depth_and_ignore_external_actions(lookup):
    post, _ = lookup(toc=True)
    result = get(post)
    assert result["kind"] == "bookmarks" and result["next"] is None
    assert [(e["level"], e["text"], e["page"]) for e in result["entries"]] == [
        (1, "Methods", 0),
        (2, "Findings", 0),
        (1, "Observations across Several Areas", 1),
        (1, "Blank page", 3),
    ]
    assert "example.invalid" not in str(result)
    assert get(post, mode="headings")["kind"] == "headings"


def test_headings_follow_columns_instead_of_the_drawing_order(lookup):
    post, _ = lookup()
    result = get(post)
    assert result["kind"] == "headings" and result["empty_pages"] == 1
    assert [e["text"] for e in result["entries"]] == [
        "Daylight and Shade",
        "1 Methods",
        "2 Findings",
        "3 Discussion",
        "3.1 Limitations",
        "4 Observations across Several Areas",
    ]
    assert len(result["entries"][-1]["boxes"]) == 2
    assert result["entries"][4]["level"] > result["entries"][3]["level"]
    assert all(e["boxes"] for e in result["entries"])


def test_fit_width_destination_is_a_page_bookmark_even_if_exposed_as_named(tmp_path):
    from pipeline.study_navigation import scan_pdf

    path = tmp_path / "fit.pdf"
    with pymupdf.open() as pdf:
        pdf.new_page()
        pdf.new_page()
        pdf.set_toc([[1, "Internal target", 2], [1, "External file", 1]])
        xref, external = [item[3]["xref"] for item in pdf.get_toc(simple=False)]
        pdf.xref_set_key(external, "A", "<< /S /GoToR /F (elsewhere.pdf) /D [0 /Fit] >>")
        pdf.xref_set_key(xref, "A", "null")
        pdf.xref_set_key(xref, "Dest", f"[{pdf.page_xref(1)} 0 R /FitH 650]")
        pdf.save(path)
    data = scan_pdf(path, mode="outline")
    assert data["kind"] == "bookmarks"
    assert [(e["text"], e["page"]) for e in data["entries"]] == [("Internal target", 1)]


def test_every_literal_occurrence_gets_a_distinct_original_box_in_rotated_coordinates(lookup):
    post, doc = lookup()
    result = get(post, "CaNopy")
    assert result["kind"] == "search" and result["page_count"] == 4
    assert result["empty_pages"] == 1 and result["next"] is None
    assert [(e["page"], e["text"]) for e in result["entries"]] == [
        (1, "canopy"),
        (1, "CANOPY"),
        (2, "canopy"),
    ]
    left, right, last = result["entries"]
    assert "appears beside" in left["after"] and "beside" in right["before"]
    assert left["boxes"][0][2] < right["boxes"][0][0]
    with pymupdf.open(doc["file_path"]) as pdf:
        page = pdf[2]
        box = page.search_for("canopy")[0] * page.rotation_matrix
        assert last["boxes"][0] == pytest.approx(
            [box.x0 / 720, box.y0 / 600, box.x1 / 720, box.y1 / 600], abs=1e-5
        )


def test_wrapped_words_and_phrases_but_no_accidental_column_or_paragraph_join(lookup):
    post, _ = lookup()
    for query, lines in [
        ("international", 2),
        ("inter-national", 2),
        ("study  of\nsurface temperature", 2),
        ("光照强度", 2),
        ("[a+b]", 1),
    ]:
        result = get(post, query)["entries"]
        assert len(result) == 1, query
        assert result[0]["page"] == 1 and len(result[0]["boxes"]) == lines, query
    for query in (".*", "1 Methods 3 Discussion", "CANOPY. An inter", "light. 3 Discussion"):
        assert not get(post, query)["entries"]
    rows = get(post, "shade")["entries"][1:]
    assert len(rows) == 16
    assert all((r["boxes"][0][0] < 0.5) == (i < 8) for i, r in enumerate(rows))


def test_next_cursor_never_drops_or_repeats_an_occurrence(lookup, monkeypatch):
    import pipeline.study_navigation as nav

    monkeypatch.setattr(nav, "BATCH_PAGES", 2)
    monkeypatch.setattr(nav, "BATCH_ENTRIES", 3)
    post, _ = lookup(pages=7)
    for query, expected in [("light", 17), ("Study", 4), ("not found", 0), ("", 6)]:
        items, seen, empty = [], set(), 0
        cursor = {}
        while True:
            part = get(post, query, **cursor)
            assert len(part["entries"]) <= 3
            items.extend(part["entries"])
            empty += part["empty_pages"]
            if not part["next"]:
                break
            cursor = part["next"]
            key = (cursor["page"], cursor["offset"])
            assert key not in seen
            seen.add(key)
        assert len(items) == expected and empty == 1, query
        assert len({(e["page"], str(e["boxes"])) for e in items}) == len(items)
    post, _ = lookup(toc=True)
    result = get(post)
    assert len(result["entries"]) == 3
    assert get(post, **result["next"])["entries"][0]["text"] == "Blank page"


def test_invalid_queries_and_missing_source_do_not_mutate_the_library(lookup):
    from pathlib import Path

    post, doc = lookup()
    index = Path(docs_index.index_path(settings.data_dir))
    before = index.read_bytes()
    for args in (
        {"page": -1},
        {"page": 4},
        {"offset": -1},
        {"mode": "search", "query": "   "},
        {"mode": "search", "query": "X" * 161},
        {"mode": "invalid"},
        {"file_path": "other.pdf"},
    ):
        assert post(**args).status_code in {400, 422}, args
    Path(doc["file_path"]).unlink()
    assert post().status_code == 404 and index.read_bytes() == before


def test_regular_face_title_hanging_continuation_and_separate_generic_heading(tmp_path):
    from pipeline.study_navigation import scan_pdf
    from ocr.textlayer import page_evidence

    path = tmp_path / "font.pdf"
    with pymupdf.open() as pdf:
        p = pdf.new_page(width=600, height=760)
        p.insert_text((148, 65), "A Field Study of Wind and Rain\nin a Coastal Environment", fontsize=20)
        p.insert_text((205, 120), "First Author, Second Author", fontsize=12)
        p.insert_text((44, 155), "1.1 Comparing Daily", fontsize=14, fontname="hebo")
        p.insert_text((67, 172), "Measurements and Results", fontsize=14, fontname="hebo")
        p.insert_text((44, 216), "1.2 Experimental", fontsize=14, fontname="hebo")
        p.insert_text((67, 233), "Methods", fontsize=14, fontname="hebo")
        for i in range(5):
            p.insert_text(
                (45, 268 + i * 15),
                "Samples from several locations were recorded during the summer.",
                fontsize=11,
            )
        p.insert_text((44, 380), "Results", fontsize=14, fontname="hebo")
        p.insert_text((44, 397), "Discussion", fontsize=14, fontname="hebo")
        pdf.save(path)
        _, _, evidence = page_evidence(p, True)
    outline = scan_pdf(path, mode="outline")["entries"]
    assert [e["text"] for e in outline] == [
        "A Field Study of Wind and Rain in a Coastal Environment",
        "1.1 Comparing Daily Measurements and Results",
        "1.2 Experimental Methods",
        "Results",
        "Discussion",
    ]
    assert ("afieldstudyofwindandraininacoastalenvironment", 1) in evidence["headings"]
    assert ("12experimentalmethods", 3) in evidence["sections"]


def test_labels_in_captioned_diagram_do_not_become_headings_but_remain_searchable(tmp_path):
    from pipeline.study_navigation import scan_pdf

    path = tmp_path / "diagram.pdf"
    with pymupdf.open() as pdf:
        pdf.new_page()
        p = pdf.new_page(width=600, height=760)
        p.draw_rect((44, 48, 552, 205), fill=(0.98, 0.98, 0.97))
        p.insert_text((162, 78), "Signal Groups", fontsize=18, fontname="hebo")
        p.insert_text((100, 134), "Input", fontsize=14, fontname="hebo")
        p.insert_text((378, 134), "Output", fontsize=14, fontname="hebo")
        p.insert_text((118, 224), "Figure 1. A visual guide to the two diagrams.", fontsize=10)
        p.insert_text((44, 280), "2 Results", fontsize=15, fontname="hebo")
        for i in range(5):
            p.insert_text(
                (44, 310 + 15 * i), "Several observations were made in controlled environments.", fontsize=11
            )
        pdf.save(path)
    assert [e["text"] for e in scan_pdf(path, mode="outline")["entries"]] == ["2 Results"]
    assert scan_pdf(path, mode="search", query="Input")["entries"][0]["page"] == 1


def test_off_page_drawing_cannot_suppress_a_heading_in_the_opposite_column(tmp_path):
    from pipeline.study_navigation import scan_pdf

    path = tmp_path / "clipped.pdf"
    with pymupdf.open() as pdf:
        p = pdf.new_page(width=600, height=760)
        p.draw_rect((124, 48, 740, 290), fill=(1, 1, 1))
        p.insert_text((128, 90), "Abstract", fontsize=15, fontname="hebo")
        p.insert_text((327, 310), "Figure 1. An illustration.", fontsize=10)
        for i in range(5):
            p.insert_text((40, 124 + 15 * i), "An example of a short study with a figure.", fontsize=10)
        pdf.save(path)
    assert [e["text"] for e in scan_pdf(path, mode="outline")["entries"]] == ["Abstract"]


@pytest.mark.parametrize("font", ["helv", "hebo"])
def test_a_short_lowercase_title_continuation_needs_a_nearby_matching_title(tmp_path, font):
    from pipeline.study_navigation import scan_pdf

    path = tmp_path / "continuation.pdf"
    with pymupdf.open() as pdf:
        p = pdf.new_page(width=600, height=760)
        p.insert_textbox(
            (30, 40, 570, 105),
            "Seasonal Variations in the Movement\nof Clouds",
            fontname=font,
            fontsize=18,
            align=1,
        )
        p.insert_text((242, 155), "by a group", fontsize=18, fontname=font)
        for i in range(7):
            p.insert_text(
                (55, 215 + 14 * i), "A few observations about the patterns in our observations.", fontsize=11
            )
        pdf.save(path)
    entries = scan_pdf(path, mode="headings")["entries"]
    assert [e["text"] for e in entries] == ["Seasonal Variations in the Movement of Clouds"]
    assert len(entries[0]["boxes"]) == 2


def test_unicode_expansion_and_combining_marks_still_point_to_original_glyphs():
    from pipeline.study_navigation import _hits

    text = "An oﬃce in a cafe\u0301. Straße."
    glyphs = [(c, 0, (12 + i * 10, 22, 22 + i * 10, 36)) for i, c in enumerate(text)]
    with pymupdf.open() as pdf:
        p = pdf.new_page(width=420, height=200)
        for query, expected in [("office", "oﬃce"), ("café", "cafe\u0301"), ("strasse", "Straße")]:
            (hit,) = list(_hits(p, [glyphs], query))
            assert hit["text"] == expected
            assert hit["boxes"][0][0] == pytest.approx((12 + text.index(expected) * 10) / 420, abs=1e-5)
            assert hit["boxes"][0][2] == pytest.approx(
                (12 + (text.index(expected) + len(expected)) * 10) / 420, abs=1e-5
            )


def test_text_failure_on_one_page_keeps_results_from_the_remaining_pages(lookup, monkeypatch):
    from pipeline import study_navigation as nav

    post, _ = lookup()
    extract = nav._glyphs

    def partial(page):
        if page.number == 1:
            raise RuntimeError("invalid font")
        return extract(page)

    monkeypatch.setattr(nav, "_glyphs", partial)
    result = get(post, "canopy")
    assert [r["page"] for r in result["entries"]] == [2]
    assert result["failed_pages"] == 1 and result["empty_pages"] == 1
