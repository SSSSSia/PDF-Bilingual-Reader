"""重排版任务生命周期及版本快照回归。文件与缓存均在 tmp_path，禁用真实模型调用。"""

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

import docs_index
from cache.file_cache import file_hash
from config import settings
from pipeline import layout, processor
from pipeline.versions import block_key, make_version
from translate import glossary


@pytest.fixture()
def paper(tmp_path, monkeypatch):
    path = tmp_path / "test.pdf"
    path.write_bytes(b"mock pdf")
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    monkeypatch.setattr(settings, "_mtime", -1)
    monkeypatch.setattr(settings, "ocr_config", {"api_key": "mock-ocr", "model": "vision"})
    monkeypatch.setattr(settings, "translate_config", {
        "api_key": "mock-key", "model": "A", "target_language": "zh", "source_language": "en",
    })
    monkeypatch.setattr(processor, "_jobs", {})
    monkeypatch.setattr(processor, "_extract_doc_title", lambda *_: "Paper title")
    monkeypatch.setattr(processor, "_ensure_title_heading", lambda *_: None)
    monkeypatch.setattr(layout, "attach_block_bboxes", lambda *_: None)
    monkeypatch.setattr(glossary, "build_glossary", AsyncMock(return_value={"graph": "图表"}))
    texts = ["A graph represents data.", "This section describes an experiment."]

    async def extract(*_):
        return [{"page": 0, "blocks": [processor._single_block(0, "\n\n".join(texts))]}]

    monkeypatch.setattr(processor, "_load_or_run_ocr", extract)
    monkeypatch.setattr(processor, "translate_text", AsyncMock(side_effect=RuntimeError("mock")))
    monkeypatch.setattr(processor, "translate_batch", AsyncMock(return_value=["译文一", "译文二"]))
    return str(path), texts


def test_layout_guard_skips_damaged_blocks_before_glossary_and_retry(paper):
    import pymupdf

    path, texts = paper
    with pymupdf.open() as pdf:
        page = pdf.new_page()
        page.insert_text((50, 50), "Only the PDF knows the original glyph.")
        pdf.save(path)
    texts.insert(1, "The derivative of � is unreadable.")
    processor.translate_batch.return_value = ["段落一", "段落二"]
    result = asyncio.run(_translate(path))
    assert result["status"] == "done"
    assert result["stats"]["tr_total"] == 2
    assert result["stats"]["tr_failed"] == 0
    assert result["stats"]["guarded_blocks"] == 1
    assert all("�" not in str(c.args[0]) for c in processor.translate_batch.await_args_list)
    assert "�" not in glossary._sample_text(glossary.build_glossary.await_args.args[0])
    guarded = result["pages"][0]
    assert guarded["blocks"][1]["keep_original"] and not guarded["blocks"][1]["translated"]
    assert guarded["layout_guard"]["reason"] == "glyph"
    with pymupdf.open(guarded["layout_guard"]["image"]) as img:
        assert img.page_count == 1
    saved = asyncio.run(processor.open_cached_doc(file_hash(path), 1, path))
    assert saved["pages"][0]["layout_guard"] == guarded["layout_guard"]


def test_damaged_text_is_a_merge_barrier():
    page = processor._split_page({"page": 0, "blocks": [{"original":
        "The experiment depends on\n\nthe � equation\n\nand this is the next sentence."}]})
    assert len(processor._merge_cross_page([page])[0]["blocks"]) == 3


def test_unreadable_page_is_kept_without_any_translation_requests(paper):
    path, texts = paper
    texts[:] = ["The estimate is �.", "A second error is (cid:205)."]
    result = asyncio.run(_translate(path))
    assert result["status"] == "done"
    assert result["stats"]["guarded_pages"] == 1
    assert result["stats"]["tr_total"] == result["stats"]["tr_failed"] == 0
    assert all(b["keep_original"] for b in result["pages"][0]["blocks"])
    processor.translate_batch.assert_not_awaited()
    processor.translate_text.assert_not_awaited()
    glossary.build_glossary.assert_not_awaited()


async def _result(start):
    for _ in range(200):
        status = await processor.get_pipeline_status(start["job_id"])
        if status["status"] != "running":
            return status
        await asyncio.sleep(0.005)
    pytest.fail("模拟任务未结束")


def test_refresh_before_guard_reuse_only_matching_running_config(paper, tmp_path):
    path, _ = paper
    (tmp_path / "config.json").write_text(json.dumps({
        "ocr": settings.ocr_config, "translate": settings.translate_config,
    }), encoding="utf-8")
    settings.translate_config = {}

    async def check():
        first = await processor.run_pipeline(path)
        again = await processor.run_pipeline(path)
        assert first["job_id"].startswith(file_hash(path)[:16] + "_")
        assert again["reused"] and again["job_id"] == first["job_id"]
        settings.translate_config["model"] = "B"
        changed = await processor.run_pipeline(path)
        assert not changed["reused"] and changed["job_id"] != first["job_id"]
        assert (await processor.run_pipeline(path))["reused"]
        settings.translate_config["model"] = "C"
        with pytest.raises(processor.PipelineBusyError):
            await processor.run_pipeline(path)
        await asyncio.gather(_result(first), _result(changed))
        assert {call.args[3]["model"] for call in processor.translate_batch.await_args_list} == {"A", "B"}
        assert len(docs_index.load_index(settings.data_dir)[0]["translation_versions"]) == 2

    asyncio.run(check())


def test_failed_can_retry_and_partial_reruns_only_missing(paper):
    path, texts = paper
    processor.translate_batch.return_value = ["", ""]
    first = asyncio.run(_translate(path))
    assert first["status"] == "failed" and first["error"]
    assert first["stats"]["tr_failed"] == 2
    assert docs_index.load_index(settings.data_dir)[0]["status"] == "failed"

    processor.translate_batch.side_effect = [["译文一", ""], [""]]
    partial = asyncio.run(_translate(path))
    assert partial["job_id"] != first["job_id"]
    assert partial["status"] == "done"
    assert partial["stats"]["tr_success"] == partial["stats"]["tr_failed"] == 1
    processor.translate_batch.reset_mock()
    processor.translate_batch.side_effect = [["译文二"]]
    complete = asyncio.run(_translate(path))
    assert complete["status"] == "done"
    assert complete["stats"]["tr_failed"] == 0
    assert complete["stats"]["tr_cache_hit"] == 1
    assert processor.translate_batch.await_count == 1
    assert processor.translate_batch.await_args.args[0] == [texts[1]]
    assert complete["active_version"] == partial["active_version"]
    assert len(docs_index.load_index(settings.data_dir)[0]["translation_versions"]) == 1
    processor.translate_batch.reset_mock()
    glossary.build_glossary.reset_mock()
    cached = asyncio.run(_translate(path))
    assert cached["stats"]["tr_cache_hit"] == 2
    assert cached["status"] == "done"
    processor.translate_batch.assert_not_awaited()
    glossary.build_glossary.assert_not_awaited()


async def _translate(path):
    return await _result(await processor.run_pipeline(path))


def test_pipeline_keeps_standalone_addresses_out_of_translation_and_retry(paper):
    path, texts = paper
    addresses = ["[a.smith@uni-example.edu ]", "1234–1240.\nhttps://doi.org/10.1234/JOURNAL.2024.001"]
    texts.extend(addresses)
    result = asyncio.run(_translate(path))
    assert result["status"] == "done"
    assert result["stats"]["tr_total"] == result["stats"]["tr_success"] == 2
    assert result["stats"]["tr_failed"] == 0
    assert processor.translate_batch.await_args.args[0] == texts[:2]
    processor.translate_text.assert_not_awaited()
    blocks = result["pages"][0]["blocks"]
    kept = [block for block in blocks if block.get("keep_original")]
    assert len(kept) == 2 and all(not block["translated"] for block in kept)
    assert " ".join(kept[1]["original"].split()) == addresses[1].replace("\n", " ")
    assert glossary._sample_text(result["pages"]) == "\n\n".join(texts[:2])
    processor.translate_batch.reset_mock()
    assert asyncio.run(_translate(path))["stats"]["tr_cache_hit"] == 2
    processor.translate_batch.assert_not_awaited()


def test_address_only_document_does_not_call_models(paper):
    path, texts = paper
    texts[:] = ["[contact@example.org ]"]
    result = asyncio.run(_translate(path))
    assert result["status"] == "done"
    assert result["stats"]["tr_total"] == result["stats"]["tr_failed"] == 0
    processor.translate_batch.assert_not_awaited()
    processor.translate_text.assert_not_awaited()
    glossary.build_glossary.assert_not_awaited()


def test_cancel_stops_queued_translations_and_prevents_reinsertion(paper, monkeypatch):
    path, texts = paper
    texts.extend(f"This is paragraph number {i}." for i in range(20))
    monkeypatch.setattr(processor, "MAX_CONCURRENCY", 1)

    async def cancel_after_first(batch, *_):
        job_id = next(iter(processor._jobs))
        assert processor.cancel_job(job_id)
        docs_index.delete_doc(settings.data_dir, file_hash(path)[:16])
        return ["译文"] * len(batch)

    processor.translate_batch.side_effect = cancel_after_first
    status = asyncio.run(_translate(path))
    assert status["status"] == "failed" and "取消" in status["error"]
    assert processor.translate_batch.await_count == 1
    assert processor.translate_text.await_count == 0
    assert not docs_index.load_index(settings.data_dir)


def test_cancel_before_scheduling_releases_job_and_allows_retry(paper):
    path, _ = paper

    async def check():
        start = await processor.run_pipeline(path)
        assert processor.cancel_job(start["job_id"])
        cancelled = await _result(start)
        assert cancelled["status"] == "failed" and "取消" in cancelled["error"]
        assert processor.running_job_count() == 0
        assert "_configs" not in processor._jobs[start["job_id"]]
        glossary.build_glossary.assert_not_awaited()
        processor.translate_batch.assert_not_awaited()
        assert (await _translate(path))["status"] == "done"

    asyncio.run(check())


def test_retry_rejects_repeated_echo_and_fused_output(paper):
    path, texts = paper
    processor.translate_batch.return_value = [texts[0], "第一段\n\n第二段\n\n第三段"]
    status = asyncio.run(_translate(path))
    assert status["status"] == "failed"
    assert status["stats"]["tr_failed"] == 2
    assert all(not b["translated"] for b in status["pages"][0]["blocks"])


def test_versions_preserve_profile_and_custom_title_after_failure(paper, tmp_path):
    path, texts = paper
    pdf_hash = file_hash(path)
    first = asyncio.run(_translate(path))
    docs_index.rename_doc(settings.data_dir, pdf_hash[:16], "自定义标题")
    docs_index.set_doc_folder(settings.data_dir, pdf_hash[:16], "research")
    settings.translate_config["terms"] = {"graph": "图"}
    processor.translate_batch.reset_mock()
    processor.translate_batch.return_value = ["图表示数据。"]
    second = asyncio.run(_translate(path))
    assert processor.translate_batch.await_count == 1
    args = processor.translate_batch.await_args.args
    assert args[0] == [texts[0]]
    assert args[3]["glossary"]["graph"] == "图"
    assert first["active_version"] != second["active_version"]
    settings.translate_config.update(model="B", terms={})
    processor.translate_batch.return_value = ["", ""]
    assert asyncio.run(_translate(path))["status"] == "failed"
    doc = docs_index.get_doc(settings.data_dir, pdf_hash[:16])
    assert doc["status"] == "done" and doc["title"] == "自定义标题"
    assert doc["folder_id"] == "research" and doc["doc_title"] == "Paper title"
    assert doc["active_version"] == second["active_version"]
    assert len(doc["translation_versions"]) == 2
    current = asyncio.run(processor.open_cached_doc(pdf_hash, 1, ""))
    historical = asyncio.run(processor.open_cached_doc(
        pdf_hash, 1, "", version=doc["translation_versions"][1],
    ))
    assert current["pages"][0]["blocks"][0]["translated"] == "图表示数据。"
    assert historical["pages"][0]["blocks"][0]["translated"] == "译文一"
    for entry in tmp_path.rglob("*.json"):
        assert "mock-key" not in entry.read_text(encoding="utf-8")


def test_cache_and_version_ids_are_scoped_to_endpoint_without_credentials(paper):
    cfg = {**settings.translate_config, "provider": "openai", "api_url": "https://api.example/v1"}

    def keys(config):
        version = make_version(config, {"tr_total": 1, "tr_failed": 0})
        assert block_key("example", version) == block_key("example", config)
        return block_key("example", config), version["id"]

    same = dict(cfg, api_key="another-key",
                api_url="HTTPS://alice:my-pass@API.EXAMPLE:443/v1/?api_key=secret#private")
    assert keys(same) == keys(cfg)
    version = make_version(same, {"tr_total": 1, "tr_failed": 0})
    assert all(x not in json.dumps(version) for x in (
        "alice", "my-pass", "another-key", "api.example", "secret", "private",
    ))
    for changed in [
        dict(cfg, api_url="https://other.example/v1"),
        dict(cfg, api_url="https://api.example/other"),
        dict(cfg, api_url="https://api.example:8080/v1"),
        dict(cfg, provider="other"),
        dict(cfg, source_language="fr"),
    ]:
        assert all(a != b for a, b in zip(keys(changed), keys(cfg)))


def test_same_named_model_reaches_new_service_and_keeps_old_version(paper):
    path, _ = paper
    settings.translate_config.update(api_url="https://a.example/v1")
    first = asyncio.run(_translate(path))
    settings.translate_config.update(api_url="https://b.example/v1")
    processor.translate_batch.return_value = ["服务乙一", "服务乙二"]
    second = asyncio.run(_translate(path))
    assert second["stats"]["tr_cache_hit"] == 0
    assert first["active_version"] != second["active_version"]
    assert processor.translate_batch.await_count == 2
    # 自动术语抽取同时按服务隔离。
    assert glossary.build_glossary.await_count == 2
    doc = docs_index.load_index(settings.data_dir)[0]
    assert doc["last_completed_job"] == second["job_id"]
    assert len(doc["translation_versions"]) == 2
    old = asyncio.run(processor.open_cached_doc(
        file_hash(path), 1, "", version=doc["translation_versions"][1]
    ))
    assert old["pages"][0]["blocks"][0]["translated"] == "译文一"
    assert "example" not in json.dumps(doc)
    settings.translate_config.update(api_url="https://a.example/v1/", api_key="replacement")
    third = asyncio.run(_translate(path))
    assert third["active_version"] == first["active_version"]
    assert processor.translate_batch.await_count == 2


def test_cancel_persists_interruption_and_retry_reuses_finished_blocks(paper, monkeypatch):
    path, texts = paper
    texts.extend(f"This is paragraph number {i}." for i in range(10))
    monkeypatch.setattr(processor, "MAX_CONCURRENCY", 1)

    async def check():
        entered = asyncio.Event()

        async def stop_at_second_chunk(batch, *_):
            if len(batch) == 10:
                return ["已有译文"] * len(batch)
            entered.set()
            await asyncio.sleep(10)

        processor.translate_batch.side_effect = stop_at_second_chunk
        first = await processor.run_pipeline(path)
        await asyncio.wait_for(entered.wait(), timeout=2)
        assert processor.cancel_job(first["job_id"])
        assert docs_index.load_index(settings.data_dir)[0]["status"] == "interrupted"
        assert not processor.list_running_jobs()
        assert (await _result(first))["status"] == "failed"
        processor._jobs.clear()  # 新进程只有磁盘缓存
        processor.translate_batch.reset_mock()
        processor.translate_batch.side_effect = None
        retry = await _translate(path)
        assert retry["status"] == "done"
        assert retry["stats"]["tr_cache_hit"] == 10
        assert processor.translate_batch.await_args.args[0] == texts[-2:]
        assert docs_index.load_index(settings.data_dir)[0]["status"] == "done"

    asyncio.run(check())


def test_automatic_glossary_cache_isolated_by_service(tmp_path, monkeypatch):
    cfg = {"model": "A", "target_language": "zh", "api_url": "https://a.example"}
    pages = [{"blocks": [{"original": "Content for extracting a glossary. " * 10}]}]
    service = AsyncMock(side_effect=['{"foo": "甲"}', '{"foo": "乙"}'])
    monkeypatch.setattr(glossary, "translate_text", service)
    assert asyncio.run(glossary.build_glossary(pages, cfg, str(tmp_path), "hash")) == {"foo": "甲"}
    cfg["api_url"] = "https://b.example"
    assert asyncio.run(glossary.build_glossary(pages, cfg, str(tmp_path), "hash")) == {"foo": "乙"}
    assert service.await_count == 2


def test_retranslation_ignores_legacy_key_but_preserves_readable_history(paper):
    from cache.file_cache import write_cache
    from pipeline.versions import write_snapshot

    path, texts = paper
    pdf_hash = file_hash(path)
    legacy = {"id": "old", "model": "A", "source_language": "en", "target_language": "zh"}
    docs_index.upsert_doc(settings.data_dir, {
        "doc_id": pdf_hash[:16], "pdf_hash": pdf_hash, "title": "标题", "status": "done",
        "translation_versions": [legacy], "active_version": "old", "file_path": path,
    })
    write_snapshot(settings.cache_dir, pdf_hash, "old", {
        "pages": [{"page": 0, "blocks": [{"original": texts[0], "translated": "历史译文"}]}]
    })
    for text in texts:
        old_key = block_key(text, legacy, legacy=True)
        write_cache(settings.cache_dir, old_key, {"translated": "未记录来源的译文"})
    result = asyncio.run(_translate(path))
    assert result["status"] == "done" and result["stats"]["tr_cache_hit"] == 0
    assert processor.translate_batch.await_count == 1
    doc = docs_index.load_index(settings.data_dir)[0]
    assert doc["translation_versions"][1] == legacy
    assert doc["last_completed_job"] == result["job_id"]
    assert doc["title"] == "标题"
    old = asyncio.run(processor.open_cached_doc(pdf_hash, 1, "", legacy))
    assert old["pages"][0]["blocks"][0]["translated"] == "历史译文"
