"""连续精读的接缝只取相邻页首尾，不改变单页结果和已保存的版本。"""

import asyncio
from unittest.mock import AsyncMock

import pymupdf
import pytest
from fastapi.testclient import TestClient

import docs_index
import main
import reading
from cache.file_cache import read_cache, write_cache, ocr_key, ocr_profile
from config import settings
from pipeline import processor, versions
from pipeline import reflow_preview as preview
from pipeline.versions import write_snapshot

DOC = "c" * 64
LEFT = "Light levels were measured in the"
RIGHT = "garden at the beginning of each day."
JOINED = LEFT + " " + RIGHT


def page(number, text, top, **kwargs):
    return {
        "page": number,
        "blocks": [
            {"text": text, "level": 0, "figure": False, "boxes": [[0.11, top, 0.4, top + 0.05]], **kwargs}
        ],
    }


def test_cross_page_join_keeps_both_halves_and_source_indices():
    a = page(2, LEFT, 0.81)
    a["blocks"].insert(0, page(2, "1 Measurements", 0.1, level=2)["blocks"][0])
    b = page(3, RIGHT, 0.08)
    j = preview.study_join(a, b)
    assert j["page"] == 2 and j["index"] == 1
    assert (j["left"], j["right"], j["text"]) == (LEFT, RIGHT, JOINED)
    assert a["blocks"][-1]["text"] == LEFT and b["blocks"][0]["text"] == RIGHT
    assert (
        preview.study_join(
            page(1, "Plants were monitored through the win-", 0.78), page(2, "ter, until late March.", 0.16)
        )["text"]
        == "Plants were monitored through the winter, until late March."
    )
    assert preview.study_join(
        page(1, "We used the measurements of", 0.74), page(2, "NASA satellites and surface sensors.", 0.15)
    )["text"].endswith("of NASA satellites and surface sensors.")


@pytest.mark.parametrize(
    "prev,following",
    [
        (page(0, LEFT + ".", 0.79), page(1, RIGHT, 0.1)),
        (page(0, LEFT, 0.8), page(2, RIGHT, 0.1)),
        (page(1, LEFT, 0.8), page(0, RIGHT, 0.1)),
        (page(0, LEFT, 0.8), page(1, RIGHT, 0.1, level=2)),
        (page(0, LEFT, 0.8, level=1), page(1, RIGHT, 0.1)),
        (page(0, LEFT, 0.8), page(1, RIGHT, 0.1, figure=True)),
        (page(0, LEFT, 0.8, ambiguous=True), page(1, RIGHT, 0.1)),
        (page(0, LEFT, 0.8), page(1, RIGHT, 0.1, boxes=[])),
        (page(0, LEFT, 0.8), page(1, RIGHT, 0.8)),
        (page(0, LEFT, 0.12), page(1, RIGHT, 0.1)),
        (page(0, LEFT, 0.8, translation="第一段"), page(1, RIGHT, 0.1)),
        (page(0, LEFT, 0.8), page(1, RIGHT, 0.1, translation="第二段")),
        (page(0, LEFT, 0.8), {"page": 1, "blocks": []}),
        (page(0, LEFT, 0.8), page(1, "Figure 2: a diagram of the system", 0.1)),
        (page(0, LEFT, 0.8), page(1, "- another item on a list", 0.1)),
        (page(0, "Table 3: The series of", 0.8), page(1, RIGHT, 0.1)),
        (page(0, "label 10.3 11.4 2.2", 0.8), page(1, RIGHT, 0.1)),
        (page(0, "A complete independent observation", 0.8), page(1, "Next paragraph.", 0.1)),
        (page(0, "we take a measurement of", 0.8), page(1, "x = 2 + 3", 0.1)),
    ],
)
def test_unsafe_boundaries_keep_independent_rows(prev, following):
    assert preview.study_join(prev, following) is None


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(
        settings,
        "translate_config",
        {
            "model": "offline-flow",
            "api_url": "http://127.0.0.1:1",
            "api_key": "",
            "source_language": "en",
            "target_language": "zh",
        },
    )
    path = tmp_path / "source.pdf"
    with pymupdf.open() as pdf:
        a = pdf.new_page(width=460, height=600)
        a.insert_text((45, 66), "1 Methods", fontsize=15, fontname="hebo")
        a.insert_text((45, 497), LEFT)
        b = pdf.new_page(width=460, height=600)
        b.insert_text((45, 65), RIGHT)
        b.insert_text((45, 180), "Values remained stable.", fontsize=11)
        pdf.new_page(width=460, height=600)
        pdf.save(path)
    docs_index.upsert_doc(
        settings.data_dir,
        {
            "file_path": str(path),
            "page_count": 3,
            "doc_id": DOC[:16],
            "pdf_hash": DOC,
            "active_version": "combined",
            "translation_versions": [{"id": "combined"}, {"id": "separate"}, {"id": "changed"}],
        },
    )
    for version, txt in [
        ("combined", JOINED),
        ("separate", LEFT),
        ("changed", JOINED.replace("each", "every")),
    ]:
        write_snapshot(
            settings.cache_dir,
            DOC,
            version,
            {
                "pages": [
                    {"page": 0, "blocks": [{"original": txt, "translated": "完整的历史译文", "block_id": 7}]}
                ]
            },
        )
    monkeypatch.setattr(reading, "translate_text", AsyncMock(side_effect=AssertionError("no online calls")))
    return TestClient(main.app), f"/api/docs/{DOC[:16]}/reflow-preview"


def test_page_rotation_is_undone_before_comparing_edge_positions():
    a = {**page(0, LEFT, 0.15, boxes=[[0.10, 0.08, 0.15, 0.51]]), "rotation": 90}
    b = {**page(1, RIGHT, 0.85, boxes=[[0.55, 0.85, 0.9, 0.93]]), "rotation": 180}
    assert preview.study_join(a, b)["text"] == JOINED
    assert preview.study_join({**a, "rotation": 270}, b) is None
    assert preview.study_join(a, {**b, "rotation": 0}) is None


def test_sparse_and_empty_pages_skip_the_installed_layout_worker(library, tmp_path, monkeypatch):
    client, url = library
    model = tmp_path / "layout.onnx"
    model.write_bytes(b"available")
    monkeypatch.setattr(preview.layout_model, "ordered_model_path", lambda _: str(model))
    spawned = []

    def forbidden(*args, **kwargs):
        spawned.append(args)
        raise AssertionError("sparse pages need no worker")

    monkeypatch.setattr(preview.layout_model, "LayoutProvider", forbidden)
    first = client.get(url, params={"page": 0, "study": 1})
    blank = client.get(url, params={"page": 2, "study": 1, "join_with": 1})
    assert not spawned
    assert first.json()["blocks"][-1]["text"] == LEFT
    assert blank.json()["blocks"] == [] and blank.json()["image"]


def test_disconnected_reader_releases_worker_before_next_page(library, tmp_path, monkeypatch):
    path = tmp_path / "many.pdf"
    with pymupdf.open() as pdf:
        pdf.new_page().insert_text((20, 50), (LEFT + "\n") * 12)
        pdf.save(path)
    model = tmp_path / "layout.onnx"
    model.write_bytes(b"available")
    monkeypatch.setattr(preview.layout_model, "ordered_model_path", lambda _: str(model))
    monkeypatch.setattr(docs_index, "get_doc", lambda *_: {"file_path": str(path), "page_count": 1})
    events = []

    class Provider:
        def __init__(self, *_):
            self.ordered_path = str(model)

        async def start(self, pages):
            events.append("start")

        async def regions(self, page):
            try:
                await asyncio.sleep(8)
            finally:
                events.append("stop")

        async def close(self):
            events.append("close")

    class Request:
        async def is_disconnected(self):
            return "start" in events

    monkeypatch.setattr(preview.layout_model, "LayoutProvider", Provider)
    with pytest.raises(reading.HTTPException) as cancelled:
        asyncio.run(asyncio.wait_for(reading.reflow_preview(DOC[:16], Request()), 2))
    assert cancelled.value.status_code == 499
    assert events == ["start", "stop", "close"]
    assert not reading._preview_slot.locked()


def test_following_page_reads_exact_saved_translation_in_both_directions(library, tmp_path, monkeypatch):
    client, url = library

    def snapshot():
        return {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}

    before = snapshot()
    infer = AsyncMock(return_value=None)
    monkeypatch.setattr(reading, "local_regions", infer)
    for p, q in [(0, 1), (1, 0)]:
        response = client.get(url, params={"page": p, "study": 1, "version_id": "combined", "join_with": q})
        assert response.status_code == 200
        result = response.json()
        assert result["page"] == p and result["image"].startswith("data:image/jpeg")
        assert "join" in result, result["blocks"]
        info = result["join"]
        assert info["text"] == JOINED and info["match_id"] == 7
        assert info["translation"] == "完整的历史译文" and info["translation_source"] == "version"
        assert all("translation" not in b for b in result["blocks"])
    assert infer.await_count == 2, "相邻页只用已分析的版面，不能重复启动模型"
    assert snapshot() == before
    reading.translate_text.assert_not_awaited()


def test_closed_or_independent_boundary_never_extracts_neighbor(library, monkeypatch):
    client, url = library
    opened = []
    real = preview.preview_page

    def spy(*args, **kwargs):
        opened.append(args[1])
        return real(*args, **kwargs)

    monkeypatch.setattr(preview, "preview_page", spy)
    for args in ("page=1&join_with=2", "page=0&join_with=1&version_id=separate"):
        result = client.get(url + "?study=1&" + args)
        assert result.status_code == 200 and "join" not in result.json()
    assert opened == []


def test_study_link_is_opt_in_strictly_adjacent_and_keeps_both_versions_safe(library):
    client, url = library
    for params in (
        "",
        "?study=1",
        "?page=1&study=1&version_id=combined",
        "?page=1&study=1&join_with=2",
        "?page=2&study=1&join_with=1",
        "?page=1&study=1&join_with=0&version_id=separate",
    ):
        result = client.get(url + params)
        assert result.status_code == 200
        assert "join" not in result.json()
    for q in (-1, 0, 2, 3):
        assert client.get(url + f"?page=0&study=1&join_with={q}").status_code == 400
    assert client.get(url + "?page=1&join_with=0").status_code == 400
    for v in ("unknown", "changed", ""):
        info = client.get(url + f"?page=1&study=1&join_with=0&version_id={v}").json()["join"]
        assert info["text"] == JOINED and "translation" not in info and "match_id" not in info


def test_study_whole_paragraph_manual_translation_reopens_offline(library):
    client, url = library
    reading.translate_text.side_effect = None
    reading.translate_text.return_value = "每天在花园里测量光照。"
    settings.translate_config["api_key"] = "placeholder"
    assert client.post("/api/reader/translate", json={"text": JOINED}).status_code == 200
    settings.translate_config["api_key"] = ""
    res = client.get(url + "?page=1&study=1&join_with=0").json()
    assert res["join"]["translation"] == "每天在花园里测量光照。"
    assert res["join"]["translation_source"] == "selection"
    assert reading.translate_text.await_count == 1
    assert not client.get(url + "?study=1").json()["blocks"][-1].get("translation")


def test_terminal_hyphen_removed_by_text_extractor_is_proved_by_the_pdf(library):
    from ocr.textlayer import extract_pages
    from pipeline.processor import _split_page, _merge_cross_page

    client, url = library
    source = docs_index.get_doc(settings.data_dir, DOC[:16])["file_path"]
    with pymupdf.open() as doc:
        for y, t in [
            (505, "Observations were recorded throughout the win-"),
            (55, "ter season to measure the temperature."),
        ]:
            page = doc.new_page(width=460, height=600)
            if y > 100:
                page.insert_textbox(
                    (40, 80, 418, 260),
                    "We used one meter for each morning observation. All results were shared with "
                    "the two independent groups at the end of the month.",
                    fontsize=12,
                )
            page.insert_text((40, y), t, fontsize=12)
            if y < 100:
                page.insert_textbox(
                    (40, 180, 418, 380),
                    "The final set of readings was taken at the eastern edge of the field. "
                    "There was enough light for the procedure to finish.",
                    fontsize=12,
                )
        doc.save(source)
    full = "Observations were recorded throughout the winter season to measure the temperature."
    data = client.get(url + "?page=1&study=1&join_with=0").json()
    assert data["join"]["text"] == full
    assert data["join"]["left"].endswith("win-")
    pages = [
        _split_page({"page": i, "blocks": [{"original": s}]})
        for i, s in enumerate(extract_pages(source, [0, 1]))
    ]
    assert _merge_cross_page(pages)[0]["blocks"][-1]["original"] == full


def test_a_hyphen_is_not_invented_for_ambiguous_or_unrelated_source_lines():
    from ocr.reflow import Line, repair_page

    text = "The observations continued into the spring"

    def ln(value, y):
        return Line(value, pymupdf.Rect(20, y, 340, y + 12), 11, False, y, y)

    assert repair_page(text, [ln(text + "-", 80)], None, {}) == text + "-"
    assert repair_page(text, [ln(text + "-", 80), ln(text, 140)], None, {}) == text
    assert repair_page(text, [ln("Another line covering the spring-", 80)], None, {}) == text
    assert repair_page("## " + text, [ln(text + "-", 80)], None, {}) == "## " + text
    assert repair_page(text, [ln(text + " -", 80)], None, {}) == text


@pytest.mark.parametrize("footer", ["42", "Page 2 of 10", "iv", "All rights reserved\n\n9"])
def test_break_is_preserved_before_a_filtered_page_footer(footer):
    from ocr.reflow import Line, repair_page
    from ocr.siliconflow import split_into_blocks

    text = "The next step was a detailed measure"
    line = Line(text + "-", pymupdf.Rect(30, 770, 400, 785), 11, False, 1)
    restored = repair_page(text + "\n\n" + footer, [line], None, {})
    assert split_into_blocks(restored) == [text + "-"]
    assert restored.endswith(footer)  # 此处不负责删除页脚
    for barrier in ("## Other data", "![Figure](sample.png)", "Another paragraph."):
        original = text + "\n\n" + barrier + "\n\n" + footer
        assert repair_page(original, [line], None, {}).startswith(text + "\n\n")


def test_recheck_boundary_after_model_drops_a_nonstandard_footer():
    from ocr.reflow import Line
    from ocr import vlm_parse
    from ocr.structure import norm

    text = "We measured temperature and humid"
    line = Line(text + "-", pymupdf.Rect(30, 770, 400, 785), 11, False, 1)
    footer = "Some recurring small print at the bottom of each sheet."
    prep = {"refs": [], "lines": [line], "gutter": 250, "layout_ok": True, "abandon_norms": [norm(footer)]}
    assert vlm_parse._finalize_md(prep, text + "\n\n" + footer) == text + "-"
    prep["abandon_norms"] = []
    assert vlm_parse._finalize_md(prep, text + "\n\n" + footer) == text + "\n\n" + footer


@pytest.mark.parametrize(
    "variant",
    [
        "quotation",
        "bold",
        "numbered",
        "outline",
        "other_column",
        "flush",
        "new_section",
        "doc_title",
    ],
)
def test_model_title_after_introductory_colon_needs_independent_evidence(tmp_path, variant):
    from ocr import vlm_parse
    from ocr.structure import markdown_blocks, norm

    path = str(tmp_path / "fieldwork.pdf")
    lead = "The survey included this question" + ("." if variant == "new_section" else ":")
    quote = ["When can a stream change direction", "after a period of heavy rain?"]
    if variant == "numbered":
        quote[0] = "2.3 " + quote[0]
    tail = "Survey participants wrote their replies on a separate sheet of paper."
    x = 50 if variant == "flush" else 74
    prev = 331 if variant == "other_column" else 50
    with pymupdf.open() as doc:
        page = doc.new_page(width=600, height=720)
        page.insert_text((prev, 85), lead, fontsize=11)
        page.insert_text(
            (x, 116), "\n".join(quote), fontsize=11, fontname="hebo" if variant == "bold" else "helv"
        )
        page.insert_text((50, 162), tail, fontsize=11)
        if variant == "outline":
            doc.set_toc([[1, " ".join(quote), 1]])
        doc.save(path)
    regions = [
        {"label": "plain text", "role": "text", "bbox": [prev, 68, prev + 220, 89], "order": 0},
        {
            "label": "title",
            "role": "doc_title" if variant == "doc_title" else "paragraph_title",
            "bbox": [x - 2, 100, x + 220, 138],
            "order": 1,
        },
        {"label": "plain text", "role": "text", "bbox": [47, 140, 486, 180], "order": 2},
    ]
    prep = vlm_parse._prepare(path, 0, None, regions)
    original = "\n\n".join((lead, " ".join(quote), tail))
    for md in (vlm_parse._finalize_md(prep, original), vlm_parse._textlayer_fallback(path, 0, None, prep)):
        blocks = [v for v in markdown_blocks(md) if norm(v) == norm(" ".join(quote))]
        assert len(blocks) == 1, md
        assert blocks[0].startswith("#") == (variant != "quotation"), md


@pytest.mark.parametrize("latest", [23, 24, 25, 26])
def test_new_layout_preserves_old_pages_and_prefers_newest_available(library, monkeypatch, latest):
    doc = docs_index.get_doc(settings.data_dir, DOC[:16])
    cfg = {"model": "demo", "api_key": "dummy"}
    scope = ocr_profile(cfg)

    def key(n):
        return ocr_key(DOC, 0, "text-layer-v" + str(n), scope)

    old = {}
    for n in range(22, latest + 1):
        old[n] = {
            "source": "vlm",
            "blocks": [processor._single_block(0, f"## 1 Data\n\nRecord from revision {n}.")],
        }
        write_cache(settings.cache_dir, key(n), old[n])
    for p in (1, 2):
        write_cache(
            settings.cache_dir,
            ocr_key(DOC, p, "text-layer-v23", scope),
            {"source": "vlm", "blocks": [processor._single_block(p, "Stored text.")]},
        )
    monkeypatch.setattr(
        processor.vlm_parse, "parse_page_verified", AsyncMock(side_effect=AssertionError("OCR"))
    )
    job = {"stats": {"ocr_cache_hit": 0}, "pages": []}
    result = asyncio.run(processor._load_or_run_ocr(doc["file_path"], DOC, cfg, job))
    assert f"revision {latest}." in result[0]["blocks"][0]["original"]
    assert processor.TEXT_LAYER_MODEL == "text-layer-v27"
    assert read_cache(settings.cache_dir, key(27))["blocks"] == result[0]["blocks"]
    assert all(read_cache(settings.cache_dir, key(n)) == old[n] for n in old)
    processor.vlm_parse.parse_page_verified.assert_not_awaited()


@pytest.mark.parametrize("old_layout", ["text-layer-v23", "text-layer-v24", "text-layer-v25", "text-layer-v26"])
def test_previous_pending_task_uses_its_own_layout_identity_and_terms(tmp_path, monkeypatch, old_layout):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(settings, "ocr_config", {"model": "offline"})
    cfg = {"model": "sample", "api_url": "http://localhost:1", "terms": {"Data": "数据"}}
    monkeypatch.setattr(settings, "translate_config", cfg)
    with monkeypatch.context() as old:
        old.setattr(versions, "REFLOW_VERSION", old_layout)
        pending = versions.translation_profile(cfg, settings.ocr_config)
    fresh = versions.translation_profile(cfg, settings.ocr_config)
    assert fresh["id"] != pending["id"]
    assert versions.block_key(LEFT, fresh) == versions.block_key(LEFT, pending)
    docs_index.upsert_doc(
        settings.data_dir,
        {
            "doc_id": DOC[:16],
            "pdf_hash": DOC,
            "pending_profile": pending,
            "status": "interrupted",
            "file_path": "",
            "page_count": 1,
        },
    )
    write_cache(
        settings.cache_dir,
        ocr_key(DOC, 0, old_layout, pending["ocr_profile"]),
        {"blocks": [processor._single_block(0, "# Data\n\nA previous study.")]},
    )
    result = asyncio.run(processor.open_cached_doc(DOC, 1, ""))
    assert result["pages"][0]["blocks"][-1]["original"] == "A previous study."
    cfg["terms"]["Data"] = "其他"
    with pytest.raises(ValueError, match="术语或服务已变更"):
        asyncio.run(processor.open_cached_doc(DOC, 1, ""))
