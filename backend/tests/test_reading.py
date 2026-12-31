"""阅读工具集成回归。只使用 tmp_path 和模拟的翻译服务。"""

from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

import docs_index
import main
import reading
from config import settings
from pipeline.progress import ProgressFeed
from pipeline.versions import make_version, read_snapshot, write_snapshot
from translate import base, sanitize

client = TestClient(main.app)
HASH = "e" * 40
ID = HASH[:16]


@pytest.fixture
def paper(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(settings, "translate_config", {
        "model": "B", "source_language": "en", "target_language": "zh",
    })
    history = []
    for name in ("B", "A"):
        version = make_version(
            {**settings.translate_config, "model": name, "terms": {"Memory": "记忆"}},
            {"tr_total": 2, "tr_failed": 1},
        )
        history.append(version)
        blocks = [
            {"page": 0, "block_id": 0, "original": "Memory and computation", "translated": "认知" + name},
            {"page": 0, "block_id": 1, "original": "Memory is important.", "translated": ""},
        ]
        write_snapshot(settings.cache_dir, HASH, version["id"], {
            "doc_title": "Memory", "pages": [{"page": 0, "blocks": blocks}],
            "terms": {"Memory": "记忆"},
        })
    docs_index.upsert_doc(settings.data_dir, {
        "doc_id": ID, "pdf_hash": HASH, "page_count": 1, "title": "Test",
        "active_version": history[0]["id"], "translation_versions": history,
        "file_path": str(tmp_path / "missing.pdf"),
    })
    return history


@pytest.mark.parametrize("source", [
    "[user.name+lab@uni-example.edu ]", "<mailto:author@example.org>",
    "[author@example.org](mailto:author@example.org)",
    "https://example.org/path?a=1&b=2", "www.example.org",
    "10.1234/ABC.2023.001", "DOI: 10.55555/abc-123", "doi.org/10.1234/abc",
    "https://doi.org/\n10.1016/j.2024.001", "# ［name＠example.org ］",
    "12345–12350.\nhttps://doi.org/10.1234/JOURNAL.2024.001",
    "pp. 42 — 53, doi: 10.1000/example", "10-99.https://doi.org/10.1234/a.b",
])
def test_standalone_metadata_needs_no_translation(source, monkeypatch):
    service = AsyncMock(return_value="应跳过")
    monkeypatch.setattr(base, "translate_text", service)
    result = client.post("/api/block/translate", json={"original": source})
    assert result.json() == {"keep_original": True, "translated": ""}
    service.assert_not_awaited()


@pytest.mark.parametrize("source", [
    "Contact author@example.org for details.", "author@example.org (lead author)",
    "[Dataset description](https://example.org/data)", "Read https://example.org/",
    "https://example.org/ is our project website.", "https://example.org/。这是正文。",
    "10.1234/example — a comment", "pp. 42–53. See doi: 10.1234/example.",
    "12345–12350.\nhttps://doi.org/10.1234/example\nAdditional findings.",
    "A title", "2 - 3", "",
])
def test_prose_with_addresses_still_needs_translation(source):
    assert not sanitize.is_standalone_metadata(source)


def test_old_snapshot_marks_only_missing_metadata_without_rewriting(paper):
    version_id = paper[0]["id"]
    blocks = [
        {"original": "[author@example.org ]", "translated": ""},
        {"original": "14–19.\nhttps://doi.org/10.1234/example", "translated": ""},
        {"original": "author@example.org", "translated": "作者邮箱"},
        {"original": "See https://example.org/ for details.", "translated": ""},
    ]
    snapshot = {"pages": [{"page": 0, "blocks": blocks}]}
    write_snapshot(settings.cache_dir, HASH, version_id, snapshot)
    opened = client.post("/api/docs/open", json={"doc_id": ID}).json()
    assert opened["pages"][0]["blocks"] == [
        {**blocks[0], "keep_original": True}, {**blocks[1], "keep_original": True}, *blocks[2:]
    ]
    assert read_snapshot(settings.cache_dir, HASH, version_id)["pages"] == snapshot["pages"]


def test_switch_version_search_and_manual_repair(paper, monkeypatch):
    chosen, old = (v["id"] for v in paper)
    opened = client.post("/api/docs/open", json={"doc_id": ID, "version_id": old})
    assert opened.json()["pages"][0]["blocks"][0]["translated"] == "认知A"
    assert not opened.json()["file_exists"]
    assert client.post("/api/docs/open", json={"doc_id": ID, "version_id": "missing"}).status_code == 404
    service = AsyncMock(return_value="记忆很重要。")
    monkeypatch.setattr(base, "translate_text", service)
    req = dict(doc_id=ID, version_id=old, page=0, block_id=1, original="Memory is important.")
    assert client.post("/api/block/translate", json=req).status_code == 409
    service.assert_not_awaited()
    req["version_id"] = chosen
    assert client.post("/api/block/translate", json=req).status_code == 200
    assert service.await_args.args[3]["glossary"] == {"Memory": "记忆"}
    result = client.post("/api/docs/open", json={"doc_id": ID}).json()
    assert result["doc"]["translation_versions"][0]["tr_failed"] == 0
    assert result["pages"][0]["blocks"][1]["translated"] == "记忆很重要。"
    assert client.post("/api/docs/search", json={"query": "很重要"}).json() == [
        {"doc_id": ID, "page": 0, "block_id": 1, "snippet": "记忆很重要。"}
    ]
    assert len(client.post("/api/docs/search", json={"query": "MEMORY"}).json()) == 2
    assert client.post("/api/docs/search", json={"query": "认知A"}).json() == []
    service.return_value = ""
    assert client.post("/api/block/translate", json=req).status_code == 502
    assert client.post("/api/docs/open", json={"doc_id": ID}).json()["pages"] == result["pages"]


@pytest.mark.parametrize("legacy", [False, True])
def test_snapshot_readable_but_no_repair_on_unknown_or_mismatched_service(paper, monkeypatch, legacy):
    doc = docs_index.get_doc(settings.data_dir, ID)
    if legacy:
        doc["translation_versions"][0].pop("service_id", None)
        docs_index.upsert_doc(settings.data_dir, doc)
    else:
        settings.translate_config["api_url"] = "https://other.example/v1"
    request = dict(doc_id=ID, version_id=paper[0]["id"])
    opened = client.post("/api/docs/open", json=request).json()
    assert opened["pages"][0]["blocks"][0]["translated"] == "认知B"
    assert opened["doc"]["translation_versions"][0]["compatible"] is False
    assert client.get("/api/docs").json()["docs"][0]["translation_versions"][0]["compatible"] is False
    assert "compatible" not in docs_index.get_doc(settings.data_dir, ID)["translation_versions"][0]
    service = AsyncMock(return_value="不可写入")
    monkeypatch.setattr(base, "translate_text", service)
    request.update(page=0, block_id=1, original="Memory is important.")
    result = client.post("/api/block/translate", json=request)
    assert result.status_code == 409
    service.assert_not_awaited()


def test_notes_persist_and_detect_stale_writes(paper):
    url = f"/api/notes/{ID}"
    book = client.get(url).json()
    assert book == {"revision": 0, "notes": []}
    note = dict(id="x", page=0, blockId=1, quote="Memory", text="测试", color="blue")
    book["notes"].append(note)
    saved = client.put(url, json=book)
    assert saved.json()["revision"] == 1
    assert client.put(url, json=book).status_code == 409
    assert client.get(url).json()["notes"] == [note]
    assert client.put(url, json={"revision": 1, "notes": []}).json()["notes"] == []
    assert client.get("/api/notes/no-such-id").status_code == 400


def test_question_references_are_checked_against_excerpts(paper, monkeypatch):
    service = AsyncMock(return_value="发现 [1]，不支持 [3]，[1]。")
    monkeypatch.setattr(reading, "translate_text", service)
    args = {"question": "为什么？", "excerpts": [{"page": 0, "block_id": 1, "text": "Source"}]}
    assert client.post("/api/reader/ask", json=args).json()["references"] == [1]
    assert "Source" in service.await_args.args[0]
    args["excerpts"] *= 9
    assert client.post("/api/reader/ask", json=args).status_code == 422
    assert service.await_count == 1


def test_incremental_poll_same_count_edits_and_resync():
    feed = ProgressFeed()
    block = {"page": 0, "block_id": 0, "original": "hello", "translated": "甲"}
    job = dict(job_id="job", status="running", pages=[{"page": 0, "blocks": [block]}])
    assert feed.response(job, None) == job
    first = feed.response(job, 0)
    assert first["pages"]
    noop = feed.response(job, first["revision"])
    assert noop["patches"] == [] and "pages" not in noop
    block["translated"] = "乙"
    changed = feed.response(job, first["revision"])
    assert changed["patches"] == [block] and "pages" not in changed
    assert feed.response(job, first["revision"])["pages"] == job["pages"]
    fresh = feed.response(job, 0)
    job["pages"][0]["blocks"].clear()
    assert feed.response(job, fresh["revision"])["pages"] == job["pages"]
