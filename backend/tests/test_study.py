"""原页精读只读用户所选版本和服务隔离的单段缓存，翻页不触发在线翻译。"""
import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import pymupdf
import pytest
from fastapi.testclient import TestClient

import docs_index
import main
import reading
from config import settings
from pipeline import reflow_preview as preview
from pipeline.versions import write_snapshot


ORIGINAL = "The recorded value was 21.4 degrees."
DOC = "b" * 64


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(settings, "translate_config", {
        "model": "offline-example", "api_url": "https://example.invalid/v1",
        "api_key": "", "source_language": "en", "target_language": "zh",
    })
    path = tmp_path / "study.pdf"
    with pymupdf.open() as pdf:
        for _ in range(2):
            page = pdf.new_page(width=460, height=640)
            page.insert_text((30, 55), "1 Results", fontsize=14, fontname="hebo")
            page.insert_text((30, 96), ORIGINAL)
        pdf.save(path)
    doc = {"doc_id": DOC[:16], "pdf_hash": DOC, "file_path": str(path), "page_count": 2,
           "title": "Study", "active_version": "new", "translation_versions": [
               {"id": "first"}, {"id": "new"}, {"id": "lost"},
           ]}
    docs_index.upsert_doc(settings.data_dir, doc)
    for version, text in [("first", "旧译"), ("new", "新译")]:
        write_snapshot(settings.cache_dir, DOC, version, {"pages": [
            {"page": 0, "blocks": [
                {"block_id": 8, "original": "## **1 Results**", "translated": "## 1 结果"},
                {"block_id": 3, "original": ORIGINAL.replace("value was", "value\nwas"), "translated": text},
            ]},
            {"page": 1, "blocks": [
                {"block_id": 3, "original": ORIGINAL.replace("21.4", "24.1"), "translated": "不应出现"}
            ]},
        ]})
    monkeypatch.setattr(reading, "translate_text", AsyncMock(side_effect=AssertionError("network")))
    return TestClient(main.app), f"/api/docs/{DOC[:16]}/reflow-preview"


def test_study_only_reuses_verified_text_on_requested_page_and_version(library, tmp_path):
    client, url = library
    def snapshot():
        return {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    before = snapshot()
    response = client.get(url, params={"study": True, "version_id": "first"})
    assert response.status_code == 200, response.text[:100]
    first = response.json()
    assert [b["text"] for b in first["blocks"]] == ["1 Results", ORIGINAL]
    assert [(b.get("translation"), b.get("match_id")) for b in first["blocks"]] == [
        ("1 结果", 8), ("旧译", 3),
    ]
    assert first["blocks"][1]["translation_source"] == "version"
    second = client.get(url + "?study=1&version_id=new").json()
    assert second["blocks"][1]["translation"] == "新译"
    for query in ("", "?version_id=new", "?study=1", "?study=1&version_id=new&page=1",
                  "?study=1&version_id=lost", "?study=1&version_id=unknown"):
        res = client.get(url + query)
        assert res.status_code == 200
        assert all(not b.get("translation") for b in res.json()["blocks"])
    assert snapshot() == before
    reading.translate_text.assert_not_awaited()


def test_identical_text_on_either_side_and_changed_math_are_not_guessed(library):
    client, url = library
    def get(*rows):
        write_snapshot(settings.cache_dir, DOC, "first", {"pages": [
            {"page": 0, "blocks": [{"original": row, "translated": f"译文 {i}", "block_id": i}
                                   for i, row in enumerate(rows)]}
        ]})
        return client.get(url + "?study=1&version_id=first").json()["blocks"][1]
    assert get(ORIGINAL).get("match_id") == 0
    assert not get(ORIGINAL, ORIGINAL).get("translation")
    for changed in (ORIGINAL.lower(), ORIGINAL.replace("21.4", "214"), ORIGINAL.replace("21.4", "−21.4"),
                    ORIGINAL.replace("21.4", "2¹.4"), ORIGINAL + " Next sentence."):
        assert not get(changed).get("translation")
    path = docs_index.get_doc(settings.data_dir, DOC[:16])["file_path"]
    with pymupdf.open() as doc:
        page = doc.new_page(width=460, height=640)
        for y, text in [(55, "1 Results"), (96, ORIGINAL), (190, ORIGINAL)]:
            page.insert_text((30, y), text)
        doc.save(path)
    result = get(ORIGINAL)
    assert not result.get("translation")
    blocks = client.get(url + "?study=1&version_id=first").json()["blocks"]
    assert [b["text"] for b in blocks] == ["1 Results", ORIGINAL, ORIGINAL]
    assert blocks[1]["boxes"][0][1] < blocks[2]["boxes"][0][1]
    assert not blocks[2].get("translation")


def test_math_operators_are_not_markdown_emphasis():
    assert preview._plain_text("**Value** x**2 and a_b_c") == "Value x**2 and a_b_c"
    assert preview._plain_text("a**2 + b**2") == "a**2 + b**2"


def test_reopening_analyzed_pages_skips_model_retrying_only_failed_or_changed_pages(tmp_path, monkeypatch):
    path = tmp_path / "input.pdf"
    def save_pdf(text):
        with pymupdf.open() as pdf:
            for _ in range(3):
                pdf.new_page().insert_text((25, 40), (text + "\n") * 12)
            pdf.save(path)
    save_pdf("A day in May.")
    model = tmp_path / "local.onnx"
    model.write_bytes(b"local")
    monkeypatch.setattr(preview.layout_model, "ordered_model_path", lambda _: str(model))
    calls = []

    class Provider:
        def __init__(self, *_):
            self.ordered_path = str(model)

        async def start(self, pages):
            calls.extend(pages)

        async def regions(self, page):
            if page == 2 and calls.count(2) == 1:
                raise RuntimeError("temporary")
            return [{"order": page}]

        async def close(self):
            pass

    monkeypatch.setattr(preview.layout_model, "LayoutProvider", Provider)
    def read(page):
        return asyncio.run(preview.local_regions(str(path), DOC, page, str(tmp_path), str(tmp_path)))

    read(0)[0]["order"] = 5
    assert read(0) == [{"order": 0}]
    assert read(1) == [{"order": 1}]
    assert not read(2)
    assert read(2) == [{"order": 2}]
    save_pdf("Another day in the summer.")
    read(0)
    model.write_bytes(b"new model")
    read(0)
    assert calls == [0, 1, 2, 2, 0, 0]
    assert set(tmp_path.iterdir()) == {model, path}


def test_explicit_paragraph_request_can_be_read_again_offline_without_patching_version(library):
    client, url = library
    cfg = settings.translate_config
    cfg["api_key"] = "placeholder"
    reading.translate_text.side_effect = None
    reading.translate_text.return_value = "记录值为 21.4 度。"
    res = client.post("/api/reader/translate", json={"text": ORIGINAL})
    assert res.status_code == 200
    cfg["api_key"] = ""
    data = client.get(url + "?study=1").json()
    block = data["blocks"][1]
    assert (block.get("translation"), block.get("translation_source")) == ("记录值为 21.4 度。", "selection")
    assert client.get(url + "?study=1&version_id=first").json()["blocks"][1]["translation"] == "旧译"
    assert "translation" not in client.get(url).json()["blocks"][1]
    cfg["model"] = "other"
    assert not client.get(url + "?study=1").json()["blocks"][1].get("translation")
    assert reading.translate_text.await_count == 1


def test_untranslated_import_needs_no_api_key_or_reflow_job(library):
    client, url = library
    docs_index.upsert_doc(settings.data_dir, {
        "doc_id": DOC[:16], "pdf_hash": DOC, "file_path": docs_index.get_doc(
            settings.data_dir, DOC[:16])["file_path"],
        "reader": "babeldoc", "page_count": 2, "status": "interrupted",
    })
    before = list(Path(settings.cache_dir).rglob("*"))
    result = client.get(url + "?study=1&page=1")
    assert result.status_code == 200
    assert result.json()["blocks"][-1]["text"] == ORIGINAL
    assert docs_index.get_doc(settings.data_dir, DOC[:16])["status"] == "interrupted"
    assert list(Path(settings.cache_dir).rglob("*")) == before
    reading.translate_text.assert_not_awaited()
