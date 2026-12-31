"""独立划词翻译与高亮位置的离线回归测试。"""

import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

import main
import reading
from cache.file_cache import read_cache, write_cache
from config import settings
from pipeline.versions import block_key

client = TestClient(main.app)
URL = "/api/reader/translate"


@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(settings, "translate_config", {
        "api_url": "https://a.example/v1", "api_key": "test-key", "model": "x",
        "source_language": "en", "target_language": "zh",
        "terms": {"Memory": "记忆", "Unused": "无关术语"},
    })
    mock = AsyncMock(return_value="记忆")
    monkeypatch.setattr(reading, "translate_text", mock)
    return mock


def test_selection_cache_never_reads_or_overwrites_paragraphs(service):
    cfg = settings.translate_config
    key = block_key("Memory", cfg)
    write_cache(settings.cache_dir, key, {"translated": "整段译文"})
    first = client.post(URL, json={"text": " Memory "})
    assert first.json() == {"translated": "记忆", "cached": False}
    assert service.await_args.args[:3] == ("Memory", "en", "zh")
    assert service.await_args.args[3]["glossary"] == {"Memory": "记忆"}
    assert "glossary" not in cfg
    assert read_cache(settings.cache_dir, key) == {"translated": "整段译文"}
    cfg["api_key"] = "rotated"
    assert client.post(URL, json={"text": "Memory"}).json() == {"translated": "记忆", "cached": True}
    assert service.await_count == 1
    for name, value in (
        ("api_url", "https://b.example/v1"), ("model", "y"),
        ("source_language", "fr"), ("target_language", "de"), ("terms", {"Memory": "存储"}),
    ):
        cfg[name] = value
        assert not client.post(URL, json={"text": "Memory"}).json()["cached"]
    assert service.await_count == 6


def test_selection_requires_text_and_key_before_translation(service):
    for text in ("", "   ", "字" * 2001, None):
        assert client.post(URL, json={"text": text}).status_code == 422
    settings.translate_config["api_key"] = "  "
    assert client.post(URL, json={"text": "Memory"}).status_code == 400
    service.assert_not_awaited()


def test_selection_does_not_cache_failures_or_expose_error_payload(service):
    service.side_effect = [RuntimeError("test-key"), "   ", "记忆"]
    for _ in range(2):
        res = client.post(URL, json={"text": "Memory"})
        assert res.status_code == 502
        assert "test-key" not in res.text
    assert client.post(URL, json={"text": "Memory"}).json()["translated"] == "记忆"


def test_disk_error_still_returns_translation_without_retry(service, monkeypatch):
    def unavailable(*args):
        raise OSError("no disk space")

    monkeypatch.setattr(reading, "write_cache", unavailable)
    response = client.post(URL, json={"text": "字" * 2000})
    assert response.json() == {"translated": "记忆", "cached": False}
    assert service.await_count == 1


def test_cancelling_first_waiter_does_not_drop_shared_translation(service):
    async def scenario():
        started = asyncio.Event()
        release = asyncio.Event()

        async def delayed(*args):
            started.set()
            await release.wait()
            return "记忆"

        service.side_effect = delayed
        selection = reading.Selection(text="Memory")
        first = asyncio.create_task(reading.translate_selection(selection))
        await asyncio.wait_for(started.wait(), 2)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        release.set()
        return await reading.translate_selection(selection)

    assert asyncio.run(scenario())["translated"] == "记忆"
    assert not reading._selection_jobs
    assert service.await_count == 1


def test_same_selection_shared_in_flight(service):
    async def delayed(*args):
        await asyncio.sleep(0.02)
        return "记忆"

    async def concurrent():
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            return await asyncio.gather(*(ac.post(URL, json={"text": "Memory"}) for _ in range(3)))

    service.side_effect = delayed
    responses = asyncio.run(concurrent())
    assert [r.json().get("translated") for r in responses] == ["记忆"] * 3
    assert service.await_count == 1


def test_note_anchor_round_trip_and_legacy_shape(service):
    url = "/api/notes/abcdef0123456789"
    old = dict(id="1", page=0, blockId=0, quote="Memory", text="", color="green")
    current = dict(old, id="2", start=0, end=6, side="translated")
    notes = [old, current]
    assert client.put(url, json={"revision": 0, "notes": notes}).json()["notes"] == notes
    assert client.get(url).json()["notes"] == notes
    for bad in ({"start": -1}, {"end": 0}, {"start": 7}, {"side": "other"}):
        assert client.put(url, json={"revision": 1, "notes": [{**current, **bad}]}).status_code == 422
