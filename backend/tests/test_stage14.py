"""阶段 14 仅使用临时文件，本地生成 PDF，替换外部进程及 HTTP 传输。"""
import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pymupdf
import pytest
from fastapi.testclient import TestClient

import main
from cache.file_cache import file_hash
from config import settings
from export import babeldoc_export as dual
from translate.providers import openai_compat as compat


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(dual, "_jobs", {})
    monkeypatch.setattr(dual, "venv_python", lambda *_: "test-runtime")
    return tmp_path


A = dict(api_key="dummy-key", api_url="https://a.example/v1", model="model-x")
B = dict(A, api_url="https://b.example/v1")


def make_pdf(path):
    with pymupdf.open() as pdf:
        pdf.new_page()
        pdf.save(path)


def test_dual_cache_is_scoped_to_provider_and_model(local, monkeypatch):
    pdf = local / "a.pdf"
    make_pdf(pdf)
    commands = []

    def worker(cmd, **kw):
        commands.append(cmd)
        raise OSError("stop before a live request")

    monkeypatch.setattr(dual.subprocess, "Popen", worker)
    def start(cfg):
        return asyncio.run(dual.start_export(str(pdf), cfg, settings.cache_dir))

    start(A)
    first = commands[0]
    out = Path(first[first.index("--output-dir") + 1])
    make_pdf(out / "a.dual.pdf")
    same = asyncio.run(dual.check_cached(str(pdf), dict(A, api_key="rotated"), settings.cache_dir))
    assert same["cached"] and Path(same["dual_path"]) == out / "a.dual.pdf"
    other = asyncio.run(dual.check_cached(str(pdf), B, settings.cache_dir))
    assert not other["cached"] and not other["dual_path"]
    assert Path(other["alternate_path"]) == out / "a.dual.pdf"
    assert not start(B)["cached"]
    second = commands[1]
    assert second[second.index("--service-id")+1] != first[first.index("--service-id")+1]
    assert "dummy-key" not in str(out)


def test_old_dual_only_available_as_explicit_local_choice(local):
    pdf = local / "b.pdf"
    make_pdf(pdf)
    legacy = local / "cache" / "babeldoc" / file_hash(str(pdf)) / "model-x"
    legacy.mkdir(parents=True)
    make_pdf(legacy / "old.dual.pdf")
    for config in [A, {}]:
        probe = asyncio.run(dual.check_cached(str(pdf), config, settings.cache_dir))
        assert not probe["cached"] and not probe["dual_path"]
        assert Path(probe["alternate_path"]) == legacy / "old.dual.pdf"


def test_reimport_keeps_successful_dual_readable(local):
    import docs_index
    pdf = local / "file.pdf"
    make_pdf(pdf)
    info = asyncio.run(main.api_library_import({"file_path": str(pdf)}))
    doc = docs_index.get_doc(str(local), info["doc_id"])
    docs_index.upsert_doc(str(local), {**doc, "status": "done"})
    asyncio.run(main.api_library_import({"file_path": str(pdf)}))
    assert docs_index.get_doc(str(local), info["doc_id"])["status"] == "done"


def test_meter_uses_actual_usage_not_estimated_tokens(local, monkeypatch):
    monkeypatch.setattr(settings, "translate_config", B)
    def reply(usage):
        return httpx.Response(200, json={
            "choices": [{"message": {"content": "译文"}}], "usage": usage,
        })
    replies = [reply({"prompt_tokens": 10, "completion_tokens": 5}), reply(None),
               reply({"prompt_tokens": 6, "completion_tokens": 3})]
    client = AsyncMock()
    client.post.side_effect = replies
    monkeypatch.setattr(compat, "_get_client", lambda: client)
    for cfg in [A, A, B]:
        assert asyncio.run(compat.OpenAICompatProvider().translate("private text", "en", "zh", cfg)) == "译文"
    r = TestClient(main.app).get("/api/local-data")
    assert r.status_code == 200
    rows = r.json()["usage"]
    assert sorted((x["input"], x["output"], x["missing"]) for x in rows) == [(6,3,0),(10,5,1)]
    assert sum(x["requests"] for x in rows) == 3
    assert len({x["service_id"] for x in rows}) == 2
    assert r.json()["current_service"] == next(x["service_id"] for x in rows if x["requests"] == 1)
    for secret in ["private text", "dummy-key", "a.example", "译文"]:
        assert secret not in r.text
        assert secret.encode() not in (local / "usage.sqlite3").read_bytes()


def test_meter_io_failure_does_not_retry_translation(local, monkeypatch):
    (local / "usage.sqlite3").mkdir()
    client = AsyncMock()
    client.post.return_value = httpx.Response(200, json={"choices": [{"message": {"content": "译文"}}]})
    monkeypatch.setattr(compat, "_get_client", lambda: client)
    assert asyncio.run(compat.OpenAICompatProvider().translate("text", "en", "zh", A)) == "译文"
    assert client.post.await_count == 1


def test_storage_only_cleans_expired_temporary_files(local):
    import local_data
    cache = local / "cache"
    cache.mkdir()
    stale = cache / "old.tmp"
    fresh = cache / "new.tmp"
    snapshot = cache / "snapshot.json"
    for p in [stale, fresh, snapshot]:
        p.write_bytes(b"123")
    os.utime(stale, (time.time()-172800,)*2)
    os.utime(snapshot, (time.time()-172800,)*2)
    assert TestClient(main.app).get("/api/local-data").json()["temporary"] == 3
    assert local_data.cleanup(cache) == 3
    assert not stale.exists() and fresh.exists() and snapshot.exists()
    assert local_data.cleanup(cache) == 0


def test_desktop_archive_command_round_trip(local):
    (local / "docs_index.json").write_text("[]", encoding="utf8")
    (local / "config.json").write_text('{"api_key":"never-export"}', encoding="utf8")
    target = local.parent / (local.name+"-restored")
    archive = local.parent / (local.name+".zip")
    # 直接调用归档入口，不能启动 8000 端口上的应用服务。
    for action, root in [("backup", local), ("restore", target)]:
        r = subprocess.run([sys.executable, "-B", str(Path(main.__file__)), "--library",
                            action, "--data-dir", str(root), "--archive", str(archive)],
                           env={**os.environ, "PYTHONIOENCODING": "gbk"}, capture_output=True, timeout=15)
        assert r.returncode == 0, r.stderr
        assert "已" in r.stdout.decode("utf-8")
    assert json.loads((target / "docs_index.json").read_text()) == []
    assert not (target / "config.json").exists()


def test_cleanup_command_only_targets_cache(local):
    (local / "cache").mkdir()
    for path in [local / "old.tmp", local / "cache" / "old.tmp"]:
        path.write_bytes(b"old")
        os.utime(path, (time.time() - 172800,) * 2)
    r = subprocess.run([sys.executable, "-B", str(Path(main.__file__)), "--library",
                        "cleanup", str(local)], capture_output=True, timeout=15)
    assert r.returncode == 0, r.stderr
    assert (local / "old.tmp").exists() and not (local / "cache" / "old.tmp").exists()
