"""从真实 PDF 行坐标到阅读块。使用内置字体，离线重现双栏串行和标题粘连。"""
from collections import Counter
import asyncio
import base64
from unittest.mock import AsyncMock

import pymupdf
import pytest
from fastapi.testclient import TestClient

import docs_index
import main
from cache.file_cache import ocr_key, ocr_profile, read_cache, write_cache
from config import settings
from ocr import textlayer, vlm_parse
from ocr.siliconflow import split_into_blocks
from pipeline import processor
from pipeline.versions import block_key, translation_profile, write_snapshot
from pipeline.layout import attach_block_bboxes
from pipeline.processor import _merge_cross_page, _split_page


def _write(tmp_path, rows):
    path = str(tmp_path / "paper.pdf")
    with pymupdf.open() as doc:
        page = doc.new_page(width=600, height=740)
        for x, y, text, size, font in rows:
            page.insert_text((x, y), text, fontsize=size, fontname=font)
        doc.save(path)
    return path


@pytest.fixture
def paper(tmp_path):
    rows = [(136, 50, "Measuring Light in Urban Gardens", 19, "hebo")]
    for y, left, right, size in [
        (92, "1 Introduction", "2 Study Design", 13),
        (116, "Sunlight reaching an urban garden", "Two sensors at opposite ends measure", 10),
        (129, "varies greatly throughout the day.", "how much light reaches the soil.", 10),
        (151, "The first site faces the rising sun.", "The second site is shaded by a wall.", 10),
        (178, "1.1 Main Questions", "2.1 Calibration", 12),
        (201, "How quickly does the ground warm?", "We measure the bias for each sensor.", 10),
        (300, "3.1 Early Observations", "3.2 Late Observations", 12),
        (320, "The morning readings peak at ten.", "The evening readings decline slowly.", 10),
        (342, "Light reaches the edge of the plot.", "Trees block the last rays of the sun.", 10),
    ]:
        if y == 300:
            rows.append((189, 258, "3 Results Across the Two Sites", 15, "hebo"))
        for x, txt in [(46, left), (320, right)]:
            rows.append((x, y, txt, size, "hebo" if size > 10 else "helv"))
    rows.append((165, 393, "4 Discussion and Conclusions", 16, "hebo"))
    return _write(tmp_path, rows), [r[2] for r in rows]


def _blocks(md):
    return [b["original"].replace("**", "") for b in
            _split_page({"page": 0, "blocks": [{"original": md}]})["blocks"]]


def _characters(md):
    return Counter(c for c in md if c.isalnum())


@pytest.mark.parametrize("source", ["textlayer", "single_newlines", "row_fragments", "one_paragraph"])
def test_interleaved_rows_become_sections_and_paragraphs(paper, source):
    path, lines = paper
    if source == "textlayer":
        with pymupdf.open(path) as doc:
            md = textlayer.extract_page_md(doc, path, 0, None, [], [])
    else:
        # 版面模型只认出了论文标题，其余节标题须从原页补齐。
        prep = vlm_parse._prepare(path, 0, None, [
            {"label": "title", "bbox": [100, 22, 500, 57], "conf": .95},
        ])
        sep = {"single_newlines": "\n", "row_fragments": "\n\n", "one_paragraph": " "}[source]
        md = vlm_parse._finalize_md(prep, sep.join(lines))
        assert vlm_parse._finalize_md(prep, md) == md
    assert _characters(md) == _characters("".join(lines))
    assert _blocks(md) == [
        "# " + lines[0], "## " + lines[1], lines[3] + " " + lines[5], lines[7],
        "### " + lines[9], lines[11],
        "## " + lines[2], lines[4] + " " + lines[6], lines[8],
        "### " + lines[10], lines[12],
        "## " + lines[13],
        "### " + lines[14], lines[16], lines[18],
        "### " + lines[15], lines[17], lines[19], "## " + lines[20],
    ]


def test_two_simultaneous_headings_do_not_become_one(paper):
    path, _ = paper
    with pymupdf.open(path) as doc:
        ev = textlayer.collect_font_evidence(doc[0], True)
    heads = dict(ev["headings"])
    assert heads["1introduction"] == heads["2studydesign"] == 2
    assert heads["11mainquestions"] == heads["21calibration"] == 3


def test_original_anchors_do_not_include_the_other_column(paper):
    path, lines = paper
    blocks = [{"original": t} for t in [lines[1], lines[2], lines[3]+" "+lines[5], lines[4]+" "+lines[6]]]
    attach_block_bboxes(path, [{"page": 0, "blocks": blocks}])
    for i, b in enumerate(blocks):
        assert b["bboxes"]
        for s in b["bboxes"]:
            assert s["bbox"][0] >= 310 if i % 2 else s["bbox"][2] < 300


def test_wide_blocks_split_column_bands_even_without_line_data():
    raw = []
    for y in [80, 120, 165, 270, 310, 355]:
        for x, label in [(45, "Left"), (320, "Right")]:
            raw.append((x, y, x + 222, y+13, f"{label} paragraph number {y}"))
    raw.append((45, 213, 554, 239, "Section spanning both columns"))
    md = "\n\n".join(r[4] for r in reversed(raw))
    assert textlayer._column_reading_order(raw, md).split("\n\n") == [
        raw[i][4] for i in (0, 2, 4, 1, 3, 5, 12, 6, 8, 10, 7, 9, 11)
    ]


def test_chinese_headings_and_wrapped_paragraphs(tmp_path):
    rows = [
        (40, 55, "摘要", 14, "china-s"),
        (40, 78, "太阳在清晨升起时，庭院边缘的树木", 10, "china-s"),
        (40, 92, "最先受到光照。", 10, "china-s"),
        (40, 121, "2.1.1 实验设置", 13, "china-s"),
        (40, 144, "我们将传感器分别布置在庭院两端。", 10, "china-s"),
        (40, 173, "不同区域的温度变化存在显著差异。", 10, "china-s"),
    ]
    path = _write(tmp_path, rows)
    prep = vlm_parse._prepare(path, 0, None, [])
    md = vlm_parse._finalize_md(prep, "\n".join(r[2] for r in rows))
    assert _blocks(md) == [
        "## 摘要", rows[1][2]+rows[2][2], "#### 2.1.1 实验设置", rows[4][2], rows[5][2],
    ]


def test_promote_titles_requires_complete_title_and_keeps_short_body():
    title = "2.1 Calibration"
    titles = [(textlayer._md_norm(title), title, 3)]
    for md in ["2.1 Calibration The bias is low.", "**2.1 Calibration** The bias is low."]:
        assert _blocks(vlm_parse._promote_titles(md, titles)) == ["### 2.1 Calibration", "The bias is low."]
    for md in ["2.1", "2.1 Calibrations were performed.", "2.1 Calibration-like procedures are faster."]:
        assert vlm_parse._promote_titles(md, titles) == md


def test_no_blank_lines_around_heading_and_fenced_code():
    code = "```python\n# keep this comment\n\nvalue = 4\n```"
    math = "$$\nA+B\n\n= C\n$$"
    text = "Previous text.\n### 2.1 Calibration\nNext paragraph.\n\n" + code + "\n\n" + math
    assert split_into_blocks(text) == [
        "Previous text.", "### 2.1 Calibration", "Next paragraph.", code, math
    ]


@pytest.mark.parametrize("barrier", [
    "### 2.1 Calibration", "#### 2.1.1 Setup", "###### Appendix",
    "**Further Analysis**", "_Datasets._", "```py\nvalues = []\n```", "$$\nx=y\n$$",
])
def test_never_merge_through_a_subheading_or_formula(barrier):
    lines = ["The examples in the", barrier, "next section are independent."]
    p = {"page": 0, "blocks": [{"original": t} for t in lines]}
    _merge_cross_page([p])
    assert [b["original"] for b in p["blocks"]] == lines


def test_never_jump_over_a_missing_page():
    pg = [{"page": i, "blocks": [{"original": t}]} for i,t in
          [(0, "Our first example is"), (2, "a different experiment.")]]
    _merge_cross_page(pg)
    assert len(pg[1]["blocks"]) == 1


def test_conservative_for_unrelated_and_structured_markdown(paper):
    path, _ = paper
    prep = vlm_parse._prepare(path, 0, None, [])
    md = (
        "Unknown text with **two words** in bold.\n\n| a | b |\n|---|---|\n| 3 | 4 |\n\n"
        "- First thing\n- Second thing\n\n$$\na=1\n$$\n\n"
        "```py\n# Heading in a comment\n```\n\n![Figure](plot.png)\n\nFigure 1: A plot."
    )
    assert vlm_parse._finalize_md(prep, md) == md


def test_affiliations_and_numbered_list_are_not_headings(tmp_path):
    rows = [
        (93, 38, "A Field Study of Urban Trees", 18, "hebo"),
        (94, 62, "A. Stewart and D. Lee", 12, "hebo"),
        (94, 80, "1 School of Forestry, Example University", 12, "helv"),
        (94, 96, "2 Institute for Urban Studies", 12, "helv"),
        (42, 139, "Abstract", 12, "hebo"),
        (42, 167, "Previous studies focused primarily on the growing season.", 11, "helv"),
        (42, 181, "Our study compares all four seasons over four years.", 11, "helv"),
        (42, 198, "We used the following steps to select a sample of sites.", 11, "helv"),
        (42, 215, "1. Choose a site.", 11, "helv"),
        (42, 245, "1. Introduction", 12, "helv"),
    ]
    with pymupdf.open(_write(tmp_path, rows)) as pdf:
        ev = textlayer.collect_font_evidence(pdf[0], True)
    assert dict(ev["headings"]) == {
        "afieldstudyofurbantrees": 1, "abstract": 2, "1introduction": 2
    }


def test_figure_snapshot_must_not_absorb_section_numbers(tmp_path):
    path = _write(tmp_path, [
        (306, 120, "5", 12, "hebo"), (326, 120, "Further Analysis", 12, "hebo"),
        (306, 142, "5.1", 11, "hebo"), (334, 142, "Calibration Procedure", 11, "hebo"),
        (65, 142, "Dataset", 10, "hebo"), (142, 142, "Average", 10, "hebo"),
    ])
    with pymupdf.open(path) as pdf:
        fig = pymupdf.Rect(302, 153, 530, 312)
        table = pymupdf.Rect(60, 153, 250, 312)
        textlayer._absorb_header_lines(pdf[0], fig)
        textlayer._absorb_header_lines(pdf[0], table)
        assert fig.y0 == 153
        assert table.y0 < 136


@pytest.mark.parametrize("sep", ["\n", "\n\n", "\n### "])
def test_wrapped_heading_is_one_outline_entry(tmp_path, sep):
    rows = [
        (50, 56, "3.3 Graph Retrieval with Context-Enhanced", 13, "hebo"),
        (75, 72, "Entity Expansion", 13, "hebo"),
        (50, 96, "We retrieve graphs using a short query for each example.", 10, "helv"),
        (50, 110, "The process takes only a few milliseconds on the device.", 10, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    md = "### **3.3** **Graph Retrieval with Context-Enhanced**" + sep + "**Entity Expansion**"
    md += "\n\n" + rows[2][2] + " " + rows[3][2]
    blocks = _blocks(vlm_parse._finalize_md(prep, md))
    assert blocks == ["### " + rows[0][2] + " " + rows[1][2], rows[2][2] + " " + rows[3][2]]


def test_indent_splits_even_when_markdown_has_links_and_minor_ocr_drift(tmp_path):
    rows = [
        (55, 74, "We discuss the available data in the work of Jones.", 11, "helv"),
        (44, 88, "These numbers are preliminary.", 11, "helv"),
        (55, 102, "Nevertheless, accurate statistics are necessary for comparison.", 11, "helv"),
        (44, 116, "We therefore also measured each parameter ourselves.", 11, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    a = "We discuss the available data in [Jones](https://example.com). These numbers are preliminary."
    b = rows[2][2] + " " + rows[3][2]
    assert _blocks(vlm_parse._finalize_md(prep, a + " " + b)) == [a, b]


def test_number_only_rows_cannot_take_following_paragraph():
    lines = ["56.5 71.0 77.6 **77.1** 70.6", "Table 3: Outcomes.", "less pronounced than before."]
    p = {"page": 0, "blocks": [{"original": t} for t in lines]}
    _merge_cross_page([p])
    assert [b["original"] for b in p["blocks"]] == lines


def test_no_line_splitting_inside_emphasis_or_code(paper):
    path, lines = paper
    prep = vlm_parse._prepare(path, 0, None, [])
    md = f"**{lines[3]} {lines[4]}**\n\n```\n{lines[1]}\n{lines[2]}\n```"
    assert vlm_parse._finalize_md(prep, md) == md


@pytest.mark.parametrize("column", ["of Samples", "Count", "N"])
def test_table_hash_is_literal_and_the_following_section_is_not_a_cell(tmp_path, column):
    rows = [
        (40, 65, "# " + column, 9, "helv"),
        (40, 84, "3.2 Baselines", 12, "hebo"),
        (40, 105, "We compare our measurements against a reference signal.", 10, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    md = "# " + column + "    100 200 500\n**total 800**\n**3.2** **Baselines**\n" + rows[2][2]
    out = _blocks(vlm_parse._finalize_md(prep, md))
    assert [b for b in out if b.startswith("#")] == ["### 3.2 Baselines"]
    assert out[-1] == rows[2][2]
    assert column in out[0]


def test_markdown_heading_with_numbers_without_literal_hash_is_preserved(tmp_path):
    path = _write(tmp_path, [(36, 50, "Of 40 stars", 12, "helv")])
    prep = vlm_parse._prepare(path, 0, None, [])
    assert vlm_parse._finalize_md(prep, "# Of 40 stars") == "# Of 40 stars"


def test_cross_column_hyphen_dropped_by_extractor(tmp_path):
    left = ["First paragraph in the left column.", "Next we examined each experiment.",
            "The difference between the two sites under-"]
    right = ["scores the importance of timing.", "Most of the tests used dry soil.",
             "These findings agree with earlier work."]
    rows = [(x, y, t, 10, "helv") for x, col in [(50, left), (320, right)]
            for y,t in zip([50,78,105], col)]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    md = "\n\n".join(t.rstrip("-") for t in left+right)
    result = vlm_parse._finalize_md(prep, md)
    p = _split_page({"page": 0, "blocks": [{"original": result}]})
    _merge_cross_page([p])
    assert p["blocks"][2]["original"].endswith("underscores the importance of timing.")


def test_table_residue_before_caption_does_not_capture_the_body():
    rows = ["Trial A 56.5 71.0 77.6 **77.1** 70.6", "knowledge retrieval",
            "Table 3: Outcomes.", "less pronounced than before."]
    pg = {"page": 0, "blocks": [{"original": t} for t in rows]}
    _merge_cross_page([pg])
    assert [b["original"] for b in pg["blocks"]] == rows


def test_duplicate_prefix_and_indented_subparagraphs_get_distinct_locations(tmp_path):
    rows = [
        (44, 108, "Our double blind experiment in November was short.", 10, "helv"),
        (44, 121, "The results were conclusive.", 10, "helv"),
        (55, 134, "Our double blind experiment in December was longer.", 10, "helv"),
        (44, 147, "All the measurements were archived.", 10, "helv"),
    ]
    path = _write(tmp_path, rows)
    blocks = [{"original": rows[i][2] + " " + rows[i+1][2]} for i in (0, 2)]
    attach_block_bboxes(path, [{"page": 0, "blocks": blocks}])
    assert blocks[1]["bbox"][1] > blocks[0]["bbox"][1] + 18


@pytest.fixture
def local_doc(tmp_path, monkeypatch, paper):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    h = "f" * 40
    docs_index.upsert_doc(settings.data_dir, {
        "doc_id": h[:16], "pdf_hash": h, "page_count": 1, "title": "Test",
        "reader": "babeldoc", "file_path": paper[0],
    })
    return h


def test_local_reflow_preview_is_read_only_and_offline(local_doc, paper, monkeypatch):
    doc_id = local_doc[:16]
    before = docs_index.get_doc(settings.data_dir, doc_id)
    for mod, name in [(processor, "call_ocr"), (vlm_parse, "parse_page_verified"),
                      (processor, "translate_text"), (processor, "translate_batch")]:
        monkeypatch.setattr(mod, name, AsyncMock(side_effect=AssertionError("network")))
    monkeypatch.setattr(settings, "init", AsyncMock())
    with TestClient(main.app) as client:
        res = client.get(f"/api/docs/{doc_id}/reflow-preview?page=0")
        assert res.status_code == 200, res.text[:120]
        data = res.json()
        assert data["page_count"] == 1 and data["page"] == 0
        assert data["columns"] == 2
        assert base64.b64decode(data["image"].split(",")[1])[:2] == b"\xff\xd8"
        assert [b["text"] for b in data["blocks"] if b["level"]] == [
            paper[1][i] for i in [0, 1, 9, 2, 10, 13, 14, 15, 20]
        ]
        assert data["blocks"][1]["boxes"][0][2] < .5
        assert all(0 <= v <= 1 for b in data["blocks"] for box in b["boxes"] for v in box)
        assert client.get(f"/api/docs/{doc_id}/reflow-preview?page=1").status_code == 400
        assert client.get(f"/api/docs/{doc_id}/reflow-preview?page=-1").status_code in (400, 422)
        assert client.get("/api/docs/decafbaddecafbad/reflow-preview").status_code == 404
        assert docs_index.get_doc(settings.data_dir, doc_id) == before


def test_scan_preview_returns_the_page_without_inventing_blocks(local_doc, paper):
    with pymupdf.open() as scan:
        scan.new_page(width=595, height=842)
        scan.save(paper[0])
    res = TestClient(main.app).get(f"/api/docs/{local_doc[:16]}/reflow-preview")
    assert res.status_code == 200
    assert res.json()["image"] and res.json()["blocks"] == []


def test_reuse_old_ocr_without_new_network_requests_or_overwriting_history(local_doc, paper, monkeypatch):
    cfg = {"model": "test-vision", "api_key": "fake"}
    profile = ocr_profile(cfg)
    old_key = ocr_key(local_doc, 0, "text-layer-v22", profile)
    raw = "\n".join(paper[1])
    job = {"stats": {"ocr_cache_hit": 0}, "pages": []}
    previous = {"source": "vlm", "blocks": [processor._single_block(0, raw)]}
    write_cache(settings.cache_dir, old_key, previous)
    monkeypatch.setattr(vlm_parse, "parse_page_verified", AsyncMock(side_effect=AssertionError("network")))
    pages = asyncio.run(processor._load_or_run_ocr(paper[0], local_doc, cfg, job))
    assert _blocks(pages[0]["blocks"][0]["original"])[1] == "## 1 Introduction"
    assert job["stats"]["ocr_cache_hit"] == 1
    assert read_cache(settings.cache_dir, old_key) == previous
    current = ocr_key(local_doc, 0, processor.TEXT_LAYER_MODEL, profile)
    assert current != old_key and read_cache(settings.cache_dir, current)
    old_version = {"id": "old", "ocr_profile": profile}
    write_snapshot(settings.cache_dir, local_doc, "old", {"pages": [{"page": 0, **previous}]})
    opened = asyncio.run(processor.open_cached_doc(local_doc, 1, paper[0], version=old_version))
    assert opened["pages"][0]["blocks"][0]["original"] == raw


def test_v22_cache_without_any_snapshot_still_opens(local_doc, paper):
    write_cache(settings.cache_dir, ocr_key(local_doc, 0, "text-layer-v22"), {
        "blocks": [processor._single_block(0, "# Title\n\nText from a previous version.")],
    })
    result = asyncio.run(processor.open_cached_doc(local_doc, 1, ""))
    assert result["pages"][0]["blocks"][1]["original"] == "Text from a previous version."


def test_v22_without_snapshot_reuses_original_combined_heading_translation(local_doc):
    cfg = {"model": "m", "target_language": "zh", "source_language": "en"}
    version = translation_profile(cfg, {}, legacy_layout=True)
    old_block = "### 2.1 Methods\nThese measurements were taken at night."
    write_cache(settings.cache_dir, ocr_key(local_doc, 0, "text-layer-v22", version["ocr_profile"]), {
        "blocks": [processor._single_block(0, "# Title\n\n" + old_block)],
    })
    translated = "### 2.1 方法\n我们在夜间测量。"
    write_cache(settings.cache_dir, block_key(old_block, cfg), {"translated": translated})
    opened = asyncio.run(processor.open_cached_doc(local_doc, 1, "", version))
    assert opened["pages"][0]["blocks"][1]["translated"] == translated


def test_v22_cached_ocr_also_recovers_heading_from_glued_paragraph(tmp_path):
    path = _write(tmp_path, [
        (50, 71, "3.2 Methodology", 12, "hebo"),
        (50, 100, "Regular measurements were taken during this year.", 10, "helv"),
    ])
    glued = "3.2 Methodology Measurements were taken this year."
    previous = {"source": "vlm", "blocks": [processor._single_block(0, glued)]}
    upgraded = processor._upgrade_cached_page(path, 0, previous, str(tmp_path))
    assert _blocks(upgraded["blocks"][0]["original"]) == [
        "### 3.2 Methodology", "Measurements were taken this year.",
    ]
    assert previous["blocks"][0]["original"] == glued


def test_version_tracks_reflow_but_block_cache_does_not():
    cfg = {"model": "model", "target_language": "zh"}
    current = translation_profile(cfg, {})
    assert current["reflow_version"] == processor.TEXT_LAYER_MODEL != "text-layer-v22"
    assert block_key("unchanged", cfg) == block_key("unchanged", current)


def test_multiple_separate_number_lines_in_one_raw_paragraph(tmp_path):
    rows = [
        (50, 90, "3 Methodology", 12, "hebo"),
        (50, 108, "3.1 Evaluation Framework", 12, "hebo"),
        (50, 135, "Each estimate is compared with two independent measurements.", 10, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    md = "3\nMethodology\n3.1\nEvaluation Framework\n\n" + rows[-1][2]
    assert _blocks(vlm_parse._finalize_md(prep, md)) == [
        "## 3 Methodology", "### 3.1 Evaluation Framework", rows[-1][2]
    ]


def test_right_wrapped_heading_can_have_a_left_heading_between_its_lines(tmp_path):
    rows = [
        (310, 80, "4.4 Study of the Measurement", 11, "hebo"),
        (40, 83, "4.3 Findings", 11, "hebo"),
        (337, 94, "Procedure", 11, "hebo"),
        (40, 111, "Our second sample gave much the same results as our first sample.", 10, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    md = "4.3 Findings\n\n4.4 Study of the Measurement\nProcedure\n\n" + rows[-1][2]
    assert _blocks(vlm_parse._finalize_md(prep, md))[:2] == [
        "### 4.3 Findings", "### 4.4 Study of the Measurement Procedure"
    ]


def test_confident_section_mislabeled_by_layout_as_table_caption(tmp_path):
    rows = [
        (55, 90, "4.5 Ablation Study", 12, "hebo"),
        (55, 133, "Table 4: Accuracy and runtime", 11, "hebo"),
        (55, 158, "We report accuracy on held out data for each of the runs.", 10, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [
        {"label":"table_caption", "bbox":[50,73,221,95]},
        {"label":"table_caption", "bbox":[50,116,266,138]},
    ])
    md = "\n\n".join(r[2] for r in rows)
    assert _blocks(vlm_parse._finalize_md(prep, md)) == [
        "### 4.5 Ablation Study", rows[1][2], rows[2][2],
    ]


def test_heading_repeated_in_body_must_not_be_removed(tmp_path):
    title = "The Spatial Properties of the Garden Sensors"
    rows = [
        (56, 90, "2.1 " + title, 11, "hebo"),
        (56, 115, title + " are documented in the previous report.", 10, "helv"),
        (56, 127, "We compare the results for several gardens on the far side of the river.", 10, "helv"),
    ]
    path = _write(tmp_path, rows)
    with pymupdf.open(path) as pdf:
        md = textlayer.extract_page_md(pdf, path, 0, None, [], [])
    assert _blocks(md)[0] == "### " + rows[0][2]
    assert md.count(title) == 2


def test_two_column_truncation_considers_row_layout(paper):
    with pymupdf.open(paper[0]) as doc:
        assert vlm_parse.two_column(doc[0])


def test_ocr_variation_in_one_line_does_not_sink_an_entire_page(paper):
    path, lines = paper
    prep = vlm_parse._prepare(path, 0, None, None)
    lines[4] = lines[4].replace("sensors", "sensorS").replace("opposite", "different")
    md = vlm_parse._finalize_md(prep, "\n".join(lines))
    assert _characters(md) == _characters("".join(lines))
    assert _blocks(md)[2] == lines[3] + " " + lines[5]
    assert _blocks(md)[7] == lines[4] + " " + lines[6]


def test_numbered_heading_in_regular_type_with_spacing_and_glued_short_body(tmp_path):
    rows = [
        (50, 64, "We measured the effect in two cities using a single sensor.", 11, "helv"),
        (50, 93, "1 Introduction", 11, "helv"),
        (50, 115, "Some text.", 11, "helv"),
        (50, 149, "1.1 Sampling Method", 11, "helv"),
        (50, 171, "We set the sampling rate without looking at the results.", 11, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    out = vlm_parse._finalize_md(prep, "1 Introduction Some text.\n\n1.1 Sampling Method We set the rate.")
    assert _blocks(out) == ["## 1 Introduction", "Some text.", "### 1.1 Sampling Method", "We set the rate."]


def test_heading_does_not_absorb_a_bold_run_in_below(tmp_path):
    rows = [
        (48, 80, "3.1 First Method", 11, "hebo"),
        (320, 83, "3.2 Second Method", 11, "hebo"),
        (48, 97, "Sample Selection", 11, "hebo"),
        (153, 97, "We selected five trees.", 11, "helv"),
        (48, 110, "We visited all the sites once per fortnight.", 11, "helv"),
        (320, 99, "Two measurements were needed for this test.", 11, "helv"),
    ]
    prep = vlm_parse._prepare(_write(tmp_path, rows), 0, None, [])
    assert dict(prep["sections"]) == {"31firstmethod": 3, "32secondmethod": 3}
    md = "3.1\nFirst Method\n\n**Sample Selection** We selected five trees."
    assert _blocks(vlm_parse._finalize_md(prep, md)) == [
        "### 3.1 First Method", "Sample Selection We selected five trees."
    ]


def test_similar_numbered_records_preserve_physical_lines_and_all_shared_endings(tmp_path):
    rows = [f"Sensor {i} was moved from the bed to the wall and checked at dawn." for i in range(1, 9)]
    path = _write(tmp_path, [(50, 70, "1 Field notes", 16, "hebo")] +
                  [(50, 120+i*54, text, 11, "helv") for i, text in enumerate(rows)])
    md, prep = vlm_parse.local_page(path, 0, str(tmp_path))
    assert all(md.count(row) == 1 for row in rows)
    # 标记和原始字体不同也不应误删，提取器额外重复的同一原始行仍可清除。
    formatted = [row.replace("Sensor", "**Sensor**") for row in rows]
    clean = textlayer._split_glued_columns("\n\n".join(formatted+[formatted[0]]),lines=prep["lines"])
    assert clean.split("\n\n") == formatted


def test_split_number_plus_glued_ocr_prose_yields_a_single_line_heading():
    key = textlayer._md_norm("3.1 Field Measurements")
    res = vlm_parse._promote_titles("3.1\nField Measurements We tested rainfall.",
                                    [(key, "3.1 Field Measurements", 3)])
    assert _blocks(res) == ["### 3.1 Field Measurements", "We tested rainfall."]


def test_superscript_fragments_checked_against_the_pdf_not_other_paragraphs_alone():
    from ocr.reflow import clean_text_fragments

    head = "The measured rate for _G_ _[max]_"
    tail = "_[max]_ _Q_ [. Next we compare the results.]"
    body = head + " _Q_ [. Next we compare the results.]"
    md = "\n\n".join([head, body, tail, "_Q_ [.]"])
    raw = [(0, 0, 200, 40, "The measured rate for Gmax\nQ. Next we compare the results.")]
    assert clean_text_fragments(md, raw) == body
    # 原文确实另有一处同样的文字，需要完整保留，包括句首片段和独立公式。
    repeated = raw + [(0, 50, 200, 70, "The measured rate for Gmax"), (0, 80, 110, 90, "Q.")]
    assert clean_text_fragments(md, repeated) == "\n\n".join([head, body, "_Q_ [.]"])
    assert clean_text_fragments(md, []) == md


def test_textlayer_uses_original_linebreak_evidence_for_words_in_styled_paragraphs():
    from ocr.reflow import clean_text_fragments

    raw = [(0, 0, 200, 40, "Our new measurements are de-\ntailed in Table 1.")]
    text = "Our **new** measurements are de\ntailed in Table 1."
    assert clean_text_fragments(text, raw) == text.replace("de\nta", "deta")
    for other in [text.replace("tailed", "noted"), "```\n" + text + "\n```", text.replace("de\n", "de\n\n")]:
        assert clean_text_fragments(other, raw) == other


def test_superscript_breaks_only_join_with_contiguous_pdf_text_in_one_block():
    from ocr.reflow import clean_text_fragments

    parts = ["After measuring the first sample _G_ _[max]_ _Q_ and",
             "_G_ _[min]_ _Q_ [, we evaluated the next]",
             "sample in the same way."]
    raw = [(0, 0, 230, 65, "After measuring the first sample Gmax\nQ and\n"
            "Gmin\nQ, we evaluated the next\nsample in the same way.")]
    assert clean_text_fragments("\n\n".join(parts), raw) == " ".join(parts)
    split = [(0, 0, 100, 20, parts[0]), (0, 40, 100, 60, parts[1])]
    separate = "\n\n".join(parts[:2])
    assert clean_text_fragments(separate, split) == separate
    # 正常句号和显式 Markdown 标题、公式均应阻止续接。
    for left, right in [(parts[0]+".", parts[1]), (parts[0], "## 3.2 Conclusions"),
                        (parts[0], "$$G = f(x)$$")]:
        md = left + "\n\n" + right
        assert clean_text_fragments(md, [(0, 0, 230, 65, left+"\n"+right)]) == md


def test_short_chinese_headings_use_exact_anchor_even_after_body_mention(tmp_path):
    path = _write(tmp_path, [
        (48, 110, "这段文字提到了摘要。", 11, "china-s"),
        (48, 155, "摘要", 13, "china-s"),
        (48, 200, "本页第一段正文。", 11, "china-s"),
    ])
    b = {"original": "## 摘要"}
    attach_block_bboxes(path, [{"page": 0, "blocks": [b]}])
    assert b["bbox"] and 135 < b["bbox"][1] < 155


def test_rotated_preview_anchors_are_clipped_after_rotation(tmp_path):
    from pipeline.reflow_preview import preview_page

    path = str(tmp_path / "rotated.pdf")
    with pymupdf.open() as doc:
        page = doc.new_page(width=500, height=800)
        page.insert_text((40, 710), "3 Results", fontsize=14, fontname="hebo")
        page.insert_text((40, 735), "We obtained three independent readings in the garden.", fontsize=10)
        page.set_rotation(90)
        doc.save(path)
    data = preview_page(path, 0)
    title = next(b for b in data["blocks"] if "3 Results" in b["text"])
    assert title["boxes"] and 0.09 < title["boxes"][0][0] < .14


def test_successive_same_size_headings_in_one_pdf_block_have_disjoint_boxes(tmp_path):
    rows = [
        (48, 90, "3 Methodology", 11, "hebo"),
        (48, 104, "3.1 Framework", 11, "hebo"),
        (48, 118, "Each run involved four independent measurements.", 10, "helv"),
    ]
    path = _write(tmp_path, rows)
    blocks = [{"original": "## 3 Methodology"}, {"original": "### 3.1 Framework"}]
    attach_block_bboxes(path, [{"page": 0, "blocks": blocks}])
    assert blocks[0]["bbox"][1] + 10 < blocks[1]["bbox"][1]
    assert blocks[0]["bbox"][3] + 10 < blocks[1]["bbox"][3]


def test_full_continuation_wins_over_a_chart_label_that_appears_first(tmp_path):
    rows = [
        (302, 78, "Daily samples", 9, "helv"),
        (48, 300, "Every monitoring station collected", 11, "helv"),
        (300, 159, "daily samples in the month of September.", 11, "helv"),
    ]
    path = _write(tmp_path, rows)
    block = {"original": rows[1][2] + " " + rows[2][2]}
    attach_block_bboxes(path, [{"page": 0, "blocks": [block]}])
    assert len(block["bboxes"]) == 2
    assert block["bboxes"][1]["bbox"][1] > 135
