"""结构信号来自独立的版面模型或 PDF 目录。测试不依赖权重和外部服务。"""
import asyncio
from pathlib import Path

import pymupdf
import pytest

from cache.file_cache import read_cache, write_cache, ocr_key
from ocr import layout_model, layout_worker, reflow, vlm_parse
from ocr.structure import markdown_blocks
from pipeline import processor, reflow_preview


def test_model_order_keeps_raw_role_and_uses_model_order_instead_of_detection_score():
    rows = [
        [22, .96, 320, 66, 520, 155, 160],
        [17, .89, 35, 50, 240, 68, 85],
        [22, .95, 35, 75, 250, 204, 120],
        [6, .85, 24, 20, 570, 44, 4],
        [22, .35, 320, 66, 520, 155, 161],
        [17, .92, 30, 80, 29, 99, 7],
    ]
    regs = layout_model.dedupe_regions(layout_worker.ordered_regions(rows))
    assert [(r["label"], r["role"], r["order"]) for r in regs] == [
        ("title", "doc_title", 4), ("title", "paragraph_title", 85),
        ("plain text", "text", 120), ("plain text", "text", 160),
    ]


def test_bundled_ordered_layout_cache_is_distinct_from_yolo(tmp_path, monkeypatch):
    pdf_hash = "abc"
    model_dir = tmp_path / "models" / "PP-DocLayoutV3"
    model_dir.mkdir(parents=True)
    weights = model_dir / "inference.onnx"
    weights.write_bytes(b"placeholder")
    provider = layout_model.LayoutProvider("sample.pdf", pdf_hash, str(tmp_path), str(tmp_path))
    assert Path(provider.ordered_path) == weights
    assert provider.cache_model != layout_model.LAYOUT_CACHE_MODEL
    old = {"regions": [{"label": "title", "conf": .99, "bbox": [1, 1, 100, 100]}]}
    write_cache(str(tmp_path), ocr_key(pdf_hash, 0, layout_model.LAYOUT_CACHE_MODEL), old)
    calls = []

    async def spawn(_python, pages):
        calls.extend(pages)
        raise RuntimeError("runtime unavailable")

    monkeypatch.setattr(provider, "_resolve_runtime_python", lambda: "fake")
    monkeypatch.setattr(provider, "_spawn", spawn)
    asyncio.run(provider.start([0]))
    assert calls == [0] and asyncio.run(provider.regions(0)) is None
    assert read_cache(str(tmp_path), ocr_key(pdf_hash, 0, layout_model.LAYOUT_CACHE_MODEL)) == old


def _sample(tmp_path, rows, outline=None):
    path = str(tmp_path / "blocks.pdf")
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=640, height=800)
        for x, y, text in rows:
            page.insert_text((x, y), text, fontsize=10)
        if outline:
            pdf.set_toc(outline)
        pdf.save(path)
    return path


def test_ordered_model_handles_many_columns_when_two_column_geometry_is_inconclusive(tmp_path):
    # 坐标、检测输出和 OCR 输入各有自己的顺序，只有 order 给出完整栏序。
    rows = [(x, y, f"Section {j} contains part {k}.")
            for k, y in enumerate((60, 100)) for j, x in enumerate((44, 225, 420))]
    regs = [{"label": "plain text", "role": "text", "bbox": [x, y-11, x+161, y+4],
             "conf": .9, "order": i % 3 * 2 + i // 3}
            for i, (x, y, _) in enumerate(rows)]
    prep = vlm_parse._prepare(_sample(tmp_path, rows), 0, None, regs[::-1])
    md = "\n\n".join(r[2] for r in rows)
    assert markdown_blocks(vlm_parse._finalize_md(prep, md)) == [rows[i][2] for i in (0,3,1,4,2,5)]


def test_model_separates_distinct_flush_left_paragraphs_without_font_or_gap(tmp_path):
    rows = [
        (60, 135, "The first finding comes from the full trial."),
        (60, 147, "The control group confirms this estimate."),
        (60, 159, "There are still two open questions."),
    ]
    regs = [{"label": "plain text", "role": "text", "order": i,
             "bbox": [59, y-10, 401, y+1]} for i, y in enumerate((135,147,159))]
    path = _sample(tmp_path, rows)
    prep = vlm_parse._prepare(path, 0, None, regs)
    expected = [r[2] for r in rows]
    assert markdown_blocks(vlm_parse._finalize_md(prep, " ".join(expected))) == expected
    assert markdown_blocks(vlm_parse._textlayer_fallback(path, 0, None, prep)) == expected


def test_outline_supplies_hierarchy_only_for_titles_that_actually_exist(tmp_path):
    rows = [(50, 80, "Measuring Conditions"),
            (50, 144, "Late observations"),
            (50, 172, "A later reading gave us twice the precision.")]
    path = _sample(tmp_path, rows, [[1, "Measuring Conditions", 1],
                                    [2, "Late observations", 1], [2, "Absent text", 1]])
    prep = vlm_parse._prepare(path, 0, None, [])
    raw = "\n\n".join(row[2] for row in rows)
    for md in [vlm_parse._finalize_md(prep, raw), vlm_parse._textlayer_fallback(path, 0, None, prep)]:
        assert markdown_blocks(md) == ["## Measuring Conditions", "### Late observations", rows[-1][2]]


def test_wrapped_unnumbered_bookmark_with_an_interleaved_other_column(tmp_path):
    rows = [(40, 65, "Estimating distance"), (340, 65, "The other column"),
            (40, 78, "from two observations"), (40, 101, "We compared our estimates.")]
    path = _sample(tmp_path, rows, [[1, "Estimating distance from two observations", 1],
                                    [2, "Estimating distance The other column", 1]])
    prep = vlm_parse._prepare(path, 0, None, [])
    assert prep["sections"] == [("estimatingdistancefromtwoobservations", 2)]
    md = vlm_parse._finalize_md(prep, "\n\n".join(rows[i][2] for i in (0, 2, 3, 1)))
    assert markdown_blocks(md)[0] == "## Estimating distance from two observations"


def test_unnumbered_bookmarks_for_an_appendix_override_the_detected_level(tmp_path):
    rows = [(40, 72, "A"), (66, 72, "Experiment settings"), (40, 102, "A.1"),
            (66, 102, "Sensor spacing"), (40, 134, "A much longer gap was sufficient.")]
    path = _sample(tmp_path, rows, [[1, "Experiment settings", 1], [2, "Sensor spacing", 1]])
    regions = [{"label": "title", "role": "paragraph_title", "conf": .98,
                "order": i, "bbox": [35, y-13, 194, y+5]} for i, y in enumerate((72, 102))]
    prep = vlm_parse._prepare(path, 0, None, regions)
    assert dict(prep["sections"]) == {"aexperimentsettings": 2, "a1sensorspacing": 3}
    for md in [vlm_parse._finalize_md(prep, "A Experiment settings\n\nA.1 Sensor spacing"),
               vlm_parse._textlayer_fallback(path, 0, None, prep)]:
        assert [b for b in markdown_blocks(md) if b.startswith("#")] == [
            "## A Experiment settings", "### A.1 Sensor spacing",
        ]


def test_bookmark_never_reconstructs_title_from_distant_or_ambiguous_rows(tmp_path):
    rows = [(40, 70, "A quiet morning"), (40, 160, "at the observatory"),
            (40, 200, "Overview here"), (340, 235, "Overview here")]
    path = _sample(tmp_path, rows, [[1, "A quiet morning at the observatory", 1],
                                    [1, "Overview here", 1]])
    assert not vlm_parse._prepare(path, 0, None, [])["sections"]


def test_an_isolated_letter_in_one_column_cannot_number_a_heading_in_the_other(tmp_path):
    rows = [(x, y, "The measurements were first recorded here.")
            for y in (60, 80, 140, 160) for x in (40, 332)]
    rows += [(312, 115, "A"), (332, 115, "View from above")]
    prep = vlm_parse._prepare(_sample(tmp_path, rows), 0, None, [])
    assert prep["gutter"] is not None
    assert {"A", "View from above"} <= {ln.text for ln in prep["lines"]}


def test_single_centered_line_cannot_shift_the_gutter_through_body_lines(tmp_path):
    rows = [(280, 40, "One centered line above the text with details")]
    for i in range(5):
        rows.extend([(42, 90 + 20*i, "Left column text contains many words for comparison today."),
                     (332, 88 + 20*i, "Right column text is shorter.")])
    path = _sample(tmp_path, rows)
    with pymupdf.open(path) as pdf:
        page = pdf[0]
        lines = reflow.page_lines(page)
        gutter = reflow.column_gutter(lines, page.rect.width)
    assert max(ln.box.x1 for ln in lines if ln.text.startswith("Left")) < gutter < 332


def _columns_with_note(left, right, role="footnote", previous_raw=None):
    entries = [
        (40, 440, previous_raw or left, "text"), (40, 505, "A separate note.", role),
        (310, 50, "Chart showing measurements.", "figure_title"), (310, 88, right, "text"),
        (310, 184, "New material.", "text"),
    ]
    lines = [reflow.Line(t, pymupdf.Rect(x, y, x+180, y+12), 10, False, i)
             for i, (x, y, t, _) in enumerate(entries)]
    reflow.bind_regions(lines, [
        dict(order=i, role=r, label="plain text" if r=="text" else r, bbox=list(lines[i].box))
        for i, (_, _, _, r) in enumerate(entries)
    ])
    pieces = [left, entries[1][2], "![Figure](sample.png)", entries[2][2], right, entries[4][2]]
    md = reflow.repair_page("\n\n".join(pieces), lines, 280, {})
    return markdown_blocks(md), pieces


@pytest.mark.parametrize("first,second,original,joined", [
    ("The depth was measured", "using a floating ruler.", None,
     "The depth was measured using a floating ruler."),
    ("Several independent studies (West,", "2018) confirmed this.", None,
     "Several independent studies (West, 2018) confirmed this."),
    ("Stages 1) and 2) were repeated (see", "2019) for details.", None,
     "Stages 1) and 2) were repeated (see 2019) for details."),
    ("We observed the temper", "ature changes for a week.", "We observed the temper-",
     "We observed the temperature changes for a week."),
])
def test_cross_column_body_can_continue_past_footnotes_and_captions(first, second, original, joined):
    out, chunks = _columns_with_note(first, second, previous_raw=original)
    assert out == [joined, *chunks[1:4], chunks[-1]]


def test_never_merge_across_an_unrelated_body_block_or_completed_sentence():
    for first, second, role in [
        ("The depth was measured", "using the prior setup.", "text"),
        ("We stopped.", "a separate graph follows.", "footnote"),
        ("We compared two data sets", "2020 measurements were repeated.", "footnote"),
        ("A completed study (phase one)", "2020 results (phase two).", "footnote"),
        ("The report (preliminary", "2020 results (phase two).", "footnote"),
    ]:
        out, chunks = _columns_with_note(first, second, role)
        assert out == chunks


def test_generated_empty_table_shell_does_not_remove_printed_headers_or_real_cells():
    shell = "|Slot A|Slot B|\n|--|--|\n|||\n| | |"
    real = shell + "\n|day|night|"
    source = [(0, 0, 100, 90, "Temperature records were kept.")]
    assert reflow.clean_text_fragments(shell + "\n\nReport", source) == "Report"
    assert reflow.clean_text_fragments(real, source) == real
    assert reflow.clean_text_fragments(shell, [(0, 0, 100, 90, "Slot A\nSlot B")]) == shell


def test_inline_variables_can_continue_in_a_new_pdf_block_in_same_paragraph():
    part1 = "We compute the parameters from A"
    part2 = "_i_ and the observed counts."
    raw = [(20, 40, 320, 53, part1), (20, 54, 320, 67, "i and the observed counts.")]
    lines = [reflow.Line(row[4], pymupdf.Rect(row[:4]), 10, False, i, order=i,
                        region_order=2, region_role="text") for i, row in enumerate(raw)]
    md = part1 + "\n\n" + part2
    assert reflow.clean_text_fragments(md, raw, lines) == part1 + " " + part2
    lines[1].region_order = 3
    assert reflow.clean_text_fragments(md, raw, lines) == md
    lines[1].region_order = 2
    lines[1].region_role = "figure_title"
    assert reflow.clean_text_fragments(md, raw, lines) == md
    lines[1].region_role = "text"
    changed = md.replace("observed", "expected")
    assert reflow.clean_text_fragments(changed, raw, lines) == changed


def test_role_change_is_a_boundary_even_when_pdf_text_rows_are_close():
    first = "The analysis continues"
    second = "an explanatory note"
    lines = [
        reflow.Line(first, pymupdf.Rect(20, 60, 220, 71), 10, False, 0,
                    region_order=1, region_role="text"),
        reflow.Line(second, pymupdf.Rect(20, 72, 220, 83), 10, False, 0,
                    region_order=2, region_role="footnote"),
    ]
    md = first + "\n\n" + second
    assert reflow.repair_page(md, lines, None, {}) == md


def test_section_words_on_a_body_baseline_are_not_independent_headings():
    from ocr.textlayer import collect_font_evidence

    rows = [("Summary", 40, 100, 45, True), ("Our results follow.", 112, 268, 45, False),
            ("Discussion", 40, 112, 80, True), ("We used a second sample.", 40, 264, 99, False)]
    lines = [reflow.Line(s, pymupdf.Rect(x, y, x1, y+11), 10, bold, i)
             for i, (s, x, x1, y, bold) in enumerate(rows)]
    fonts = collect_font_evidence(None, body_size=10, pdf_lines=lines)
    assert fonts["sections"] == [("discussion", 2)]


@pytest.mark.parametrize("full,flush,ordered", [
    (True, True, True), (False, True, True), (True, False, True), (True, True, False),
])
def test_column_wrap_without_lowercase_requires_geometry_and_pdf_order(full, flush, ordered):
    a, b = "The instrument was connected to", "Port C. All readings were stored."
    rows = [(35, 75, 265, "Survey of the site.", 1), (35, 120, 265, "We set up the tent.", 2),
            (35, 490, 265 if full else 181, a, 3), (315 if flush else 337, 70, 542, b, 4),
            (315, 195, 540, "Another observation.", 5), (315, 240, 542, "Final notes.", 6)]
    lines = [reflow.Line(t, pymupdf.Rect(x, y, end, y+10), 10, False, i,
                         order=i if ordered else 10-i, region_role="text", region_order=i)
             for x, y, end, t, i in rows]
    out = markdown_blocks(reflow.repair_page("\n\n".join(l.text for l in lines), lines, 295, {}))
    assert (a + " " + b in out) == (full and flush and ordered)
    assert len(out) == len(rows) - int(full and flush and ordered)


def test_multiline_note_needs_unambiguous_matching_at_both_ends():
    before = "The first reading was taken"
    after = "from a separate gauge."
    note = "Marker notation x² differs\nfrom the recorded value."
    printed = note.replace("x²", "x")
    rows = [(before, 40, 487, "text", 3), (printed.splitlines()[0], 40, 535, "footnote", 5),
            (printed.splitlines()[1], 40, 548, "footnote", 5), (after, 333, 65, "text", 4)]
    lines = [reflow.Line(t, pymupdf.Rect(x, y, x+195, y+11), 10, False, i,
                         order=i, region_role=role, region_order=r)
             for i, (t, x, y, role, r) in enumerate(rows)]
    md = "\n\n".join((before, note, after))
    assert markdown_blocks(reflow.repair_page(md, lines, 300, {})) == [before+" "+after, note]
    changed = md.replace("recorded value", "independent value")
    assert reflow.repair_page(changed, lines, 300, {}) == changed


def test_preserve_fences_across_blank_lines_during_cleanup_and_ignore_code_headings():
    from ocr import textlayer

    for start, end in [("```", "```"), ("~~~py", "~~~"), ("$$", "$$"), (r"\[", r"\]")]:
        snippet = f"{start}\n    first()\n\nRepeated footer\n\n# Comment\n\n{end}"
        raw = snippet + "\n\nRepeated footer\n\n## Section\n\nNew text."
        cleaned = textlayer._split_glued_columns(raw)
        assert markdown_blocks(cleaned) == [snippet, "Repeated footer", "## Section", "New text."]
        assert markdown_blocks(vlm_parse._drop_abandon_paragraphs(cleaned, ["repeatedfooter"])) == [
            snippet, "## Section", "New text.",
        ]
        assert textlayer.apply_font_evidence(snippet, {"headings": [("repeatedfooter", 2)]}) == snippet


def test_same_structure_reaches_local_text_and_vlm_with_unnumbered_model_title(tmp_path):
    rows = [(50, 64, "Under unusually clear skies"),
            (50, 94, "Three faint stars were visible over the mountains.")]
    path = _sample(tmp_path, rows)
    regs = [{"label": "title", "role": "paragraph_title", "conf": .95,
             "order": 0, "bbox": [45, 50, 240, 69]}]
    prep = vlm_parse._prepare(path, 0, None, regs)
    for md in [vlm_parse._finalize_md(prep, "\n\n".join(r[2] for r in rows)),
               vlm_parse._textlayer_fallback(path, 0, None, prep)]:
        assert markdown_blocks(md) == ["## " + rows[0][2], rows[1][2]]


def test_preview_uses_cached_regions_read_only_and_never_downloads_weights(tmp_path, monkeypatch):
    path = _sample(tmp_path, [(40, 70, "Studies on a clear night"),
                             (40, 118, "We monitored the temperature all night.")])
    cache = str(tmp_path / "cache")
    cfg = {"label": "title", "role": "paragraph_title", "conf": .98,
           "order": 10, "bbox": [35, 54, 276, 73]}
    write_cache(cache, ocr_key("doc", 0, layout_model.ORDERED_CACHE_MODEL), {"regions":[cfg]})
    starts = []

    async def forbidden(*args):
        starts.append(args)
        raise AssertionError("no model downloads during offline previews")

    monkeypatch.setattr(layout_model.LayoutProvider, "_spawn", forbidden)
    before = list(Path(cache).rglob("*.json"))
    regs = asyncio.run(reflow_preview.local_regions(path, "doc", 0, cache, str(tmp_path)))
    assert regs == [cfg]
    result = reflow_preview.preview_page(path, 0, regs)
    assert result["layout"] == "ordered" and result["blocks"][0]["level"] == 2
    assert not asyncio.run(reflow_preview.local_regions(path, "other", 0, cache, str(tmp_path)))
    assert not starts and before == list(Path(cache).rglob("*.json"))


def test_old_ocr_and_offline_pipeline_share_ordered_regions(tmp_path, monkeypatch):
    from cache.file_cache import ocr_profile

    rows = [(60, 82, "Early and late occurrences"), (60, 122, "This part of the trial was blind."),
            (60, 142, "The team conducting the measurements did not know the original result.")]
    path = _sample(tmp_path, rows)
    cache = str(tmp_path / "cache")
    monkeypatch.setattr(processor.settings, "cache_dir", cache)
    folder = tmp_path / "models" / "PP-DocLayoutV3"
    folder.mkdir(parents=True)
    (folder / "inference.onnx").write_bytes(b"test")
    model = {"label": "title", "role": "paragraph_title", "conf": .98,
             "order": 10, "bbox": [55, 65, 240, 88]}
    for doc_id in ("previous", "new"):
        write_cache(cache, ocr_key(doc_id, 0, layout_model.ORDERED_CACHE_MODEL), {"regions":[model]})
        if doc_id == "previous":
            write_cache(cache, ocr_key(doc_id, 0, "text-layer-v22", ocr_profile({})), {
                "source": "vlm", "blocks": [processor._single_block(0, "\n\n".join(r[2] for r in rows))],
            })
        job = {"stats": {"ocr_cache_hit": 0}, "pages": []}
        pages = asyncio.run(processor._load_or_run_ocr(path, doc_id, {}, job))
        assert job["stats"]["layout_pages"] == 1
        assert markdown_blocks(pages[0]["blocks"][0]["original"])[0] == "## " + rows[0][2]
