"""无需联网。模拟鉴权失败，覆盖术语、批翻、缺段补发及并发队列。"""

import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest

import docs_index
from config import settings
from pipeline import layout, processor
from translate import glossary
from translate.providers import openai_compat as provider


def _ok(value):
    return httpx.Response(200, json={"choices": [{"message": {"content": value}}]})


@pytest.fixture()
def client(monkeypatch):
    mock = AsyncMock()
    monkeypatch.setattr(provider, "_get_client", lambda: mock)
    return mock


@pytest.mark.parametrize("status", [401, 403])
@pytest.mark.parametrize("count", [1, 10, 17])
def test_batch_does_not_split_or_repeat_after_denial(client, status, count):
    client.post.return_value = httpx.Response(status, text="secret-service-message")
    with pytest.raises(RuntimeError, match=f"HTTP {status}") as exc:
        asyncio.run(provider.OpenAICompatProvider().translate_batch(
            ["A paragraph."] * count, "en", "zh", {"api_key": "test"}
        ))
    assert client.post.await_count == 1
    assert "secret-service-message" not in str(exc.value)


def test_denial_during_missing_id_repair_aborts_other_repairs(client):
    client.post.side_effect = [
        _ok('[{"id":0,"translation":"完成"}]'), httpx.Response(403),
    ]
    with pytest.raises(RuntimeError, match="HTTP 403"):
        asyncio.run(provider.OpenAICompatProvider().translate_batch(
            ["A.", "B.", "C."], "en", "zh", {"api_key": "test"}
        ))
    assert client.post.await_count == 2


def test_non_auth_error_keeps_existing_split_retry(client):
    client.post.side_effect = [httpx.Response(503), _ok("甲"), _ok("乙")]
    result = asyncio.run(provider.OpenAICompatProvider().translate_batch(
        ["A.", "B."], "en", "zh", {"api_key": "test"}
    ))
    assert result == ["甲", "乙"]
    assert client.post.await_count == 3


@pytest.fixture()
def paper(tmp_path, monkeypatch):
    path = tmp_path / "paper.pdf"
    path.write_bytes(b"mock")
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({
        "ocr": {"api_key": "test"},
        "translate": {
            "api_key": "test", "model": "mock", "source_language": "en", "target_language": "zh",
        },
    }), encoding="utf-8")
    monkeypatch.setattr(settings, "config_path", str(cfg))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(settings, "_mtime", -1)
    monkeypatch.setattr(settings, "ocr_config", {})
    monkeypatch.setattr(settings, "translate_config", {})
    monkeypatch.setattr(processor, "_jobs", {})
    monkeypatch.setattr(processor, "_extract_doc_title", lambda *_: "")
    monkeypatch.setattr(layout, "attach_block_bboxes", lambda *_: None)
    text = "\n\n".join(f"Paragraph {i} about renewable energy." for i in range(41))
    pages = [{"page": 0, "blocks": [processor._single_block(0, text)]}]
    monkeypatch.setattr(processor, "_load_or_run_ocr", AsyncMock(return_value=pages))
    return str(path)


async def _run(path):
    start = await processor.run_pipeline(path)
    for _ in range(200):
        status = await processor.get_pipeline_status(start["job_id"])
        if status["status"] != "running":
            return status
        await asyncio.sleep(0.005)
    pytest.fail("鉴权失败后未及时停止")


def test_denial_in_glossary_prevents_text_requests(client, paper):
    client.post.return_value = httpx.Response(401, text="sensitive")
    result = asyncio.run(_run(paper))
    assert result["status"] == "failed" and "401" in result["error"]
    assert "sensitive" not in result["error"]
    assert client.post.await_count == 1
    assert result["stats"]["tr_failed"] == result["stats"]["tr_total"] > 0
    assert docs_index.load_index(settings.data_dir)[0]["status"] == "failed"


def test_denial_aborts_in_flight_and_queued_chunks(client, paper, monkeypatch):
    monkeypatch.setattr(glossary, "build_glossary", AsyncMock(return_value={}))
    monkeypatch.setattr(processor, "MAX_CONCURRENCY", 2)
    stopped = []

    async def request(*args, **kwargs):
        if client.post.await_count == 1:
            try:
                await asyncio.sleep(5)
            finally:
                stopped.append(True)
        return httpx.Response(403)

    client.post.side_effect = request
    result = asyncio.run(_run(paper))
    assert result["status"] == "failed" and "403" in result["error"]
    assert stopped and client.post.await_count == 2


def test_new_attempt_has_fresh_guard_and_denial_preserves_previous_version(client, paper, monkeypatch):
    monkeypatch.setattr(glossary, "build_glossary", AsyncMock(return_value={}))
    monkeypatch.setattr(processor, "MAX_CONCURRENCY", 1)

    async def success(*args, **kwargs):
        text = kwargs["json"]["messages"][1]["content"]
        if "JSON 数组" in text:
            return _ok(json.dumps([{"id": i, "translation": "译文"} for i in range(10)]))
        return _ok("译文")

    client.post.side_effect = success
    first = asyncio.run(_run(paper))
    assert first["status"] == "done"
    settings.translate_config["model"] = "another"
    client.post.reset_mock()
    client.post.side_effect = None
    client.post.return_value = httpx.Response(401)
    denied = asyncio.run(_run(paper))
    assert denied["status"] == "failed" and client.post.await_count == 1
    assert docs_index.load_index(settings.data_dir)[0]["active_version"] == first["active_version"]
    settings.translate_config["api_key"] = "replaced"
    client.post.side_effect = success
    retry = asyncio.run(_run(paper))
    assert retry["status"] == "done"
    assert retry["active_version"] != first["active_version"]
