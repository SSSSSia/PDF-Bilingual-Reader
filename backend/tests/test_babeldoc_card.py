"""BabelDOC 文献卡终态回归，仅使用临时目录和模拟的本地子进程。"""

import asyncio
import io
from unittest.mock import Mock

import pytest

import docs_index
from cache.file_cache import file_hash
from export import babeldoc_export as dual


@pytest.fixture
def card(tmp_path, monkeypatch):
    pdf = tmp_path / "paper.pdf"
    pdf.write_bytes(b"%PDF mock")
    doc = {
        "doc_id": file_hash(pdf)[:16], "pdf_hash": file_hash(pdf),
        "reader": "babeldoc", "status": "translating", "file_path": str(pdf),
        "title": "我的标题", "folder_id": "folder",
    }
    docs_index.upsert_doc(str(tmp_path), doc)
    monkeypatch.setattr(dual, "_jobs", {})
    monkeypatch.setattr(dual, "_PUMP_TASKS", {})
    monkeypatch.setattr(dual, "venv_python", lambda *_: "mock-runtime")
    monkeypatch.setattr(dual.subprocess, "Popen", Mock(side_effect=OSError("mock start error")))
    cfg = {"api_url": "https://example.test", "api_key": "mock", "model": "model"}
    return str(pdf), cfg, str(tmp_path / "cache"), str(tmp_path)


def _card(args):
    return docs_index.load_index(args[-1])[0]


@pytest.mark.parametrize("invalid", ["key", "runtime", "worker", "missing"])
def test_unstarted_job_marks_card_failed(card, monkeypatch, invalid):
    if invalid == "key":
        card[1]["api_key"] = ""
    elif invalid == "runtime":
        monkeypatch.setattr(dual, "venv_python", lambda *_: None)
    elif invalid == "missing":
        from pathlib import Path
        Path(card[0]).unlink()
    if invalid == "worker":
        assert asyncio.run(dual.start_export(*card))["status"] == "error"
    else:
        with pytest.raises(ValueError):
            asyncio.run(dual.start_export(*card))
    assert _card(card)["status"] == "failed"
    assert not dual.list_running_exports()


@pytest.mark.parametrize("event", [b"", b'{"type":"error","error":"test"}', b'{"type":"progress","overall":"?"}'])
def test_worker_failure_marks_card_failed(card, monkeypatch, event):
    proc = Mock(stdout=io.BytesIO(event))
    proc.wait.return_value = 3
    monkeypatch.setattr(dual.subprocess, "Popen", lambda *a, **kw: proc)

    async def check():
        job = await dual.start_export(*card)
        await dual._PUMP_TASKS[job["job_id"]]
        assert dual.get_status(job["job_id"])["status"] == "error"

    asyncio.run(check())
    assert _card(card)["status"] == "failed"


def test_cancellation_is_immediate_and_late_finish_cannot_override_retry(card, monkeypatch):
    procs = [Mock(stdout=io.BytesIO(b'{"type":"finish"}')), Mock(stdout=io.BytesIO(b""))]
    for proc in procs:
        proc.poll.return_value = None
        proc.wait.return_value = 1
    monkeypatch.setattr(dual.subprocess, "Popen", Mock(side_effect=procs))

    async def check():
        first = await dual.start_export(*card)
        assert await dual.cancel(first["job_id"])
        assert _card(card)["status"] == "interrupted"
        await dual._PUMP_TASKS[first["job_id"]]
        assert dual.get_status(first["job_id"])["status"] == "cancelled"
        second = await dual.start_export(*card)
        assert _card(card)["status"] == "translating"
        dual._finish_register({**dual._jobs[first["job_id"]], "status": "done"})
        assert _card(card)["status"] == "translating"
        await dual._PUMP_TASKS[second["job_id"]]
        assert _card(card)["status"] == "failed"
        assert _card(card)["folder_id"] == "folder"

    asyncio.run(check())


@pytest.mark.parametrize("overrides", [{"status": "done"}, {"active_version": "old"}, {"reader": None}])
def test_export_failure_does_not_downgrade_existing_or_unrelated_card(card, overrides):
    previous = {**_card(card), **overrides}
    docs_index.upsert_doc(card[-1], previous)
    assert asyncio.run(dual.start_export(*card))["status"] == "error"
    assert _card(card) == previous


def test_rejected_duplicate_cannot_change_running_doc(card, monkeypatch):
    proc = Mock(stdout=io.BytesIO(b'{"type":"finish","dual":"ok.pdf"}'))
    proc.wait.return_value = 0
    monkeypatch.setattr(dual.subprocess, "Popen", lambda *a, **kw: proc)

    async def check():
        first = await dual.start_export(*card)
        card[1]["api_key"] = ""
        with pytest.raises(ValueError):
            await dual.start_export(*card)
        assert _card(card)["status"] == "translating"
        await dual._PUMP_TASKS[first["job_id"]]
        assert _card(card)["status"] == "done"

    asyncio.run(check())
