"""已译表格只在当前阅读版本内复用；打开文献不能启动翻译。"""
from pathlib import Path

import pytest

from ocr import figtranslate
from pipeline.versions import translation_profile


CFG = {
    "model": "reader",
    "api_url": "https://a.example/v1",
    "source_language": "en",
    "target_language": "zh",
    "terms": {"node": "节点"},
}


def table(directory, config=CFG, name="tab_p3_2.png"):
    directory.mkdir(parents=True, exist_ok=True)
    original = directory / name
    original.write_bytes(b"table")
    profile = translation_profile(config)["id"]
    translated = original.with_suffix(f".zh.{figtranslate.OVERLAY_VERSION}.{profile}.png")
    translated.write_bytes(b"translated")
    return original, translated


def lookup(root, original, version, config=CFG):
    return figtranslate.cached_table_translation(
        f"![Table]({original.as_posix()})", str(root), version, config
    )


@pytest.mark.parametrize("ocr,legacy", [(None, False), ({}, False), ({"model": "ocr"}, True)])
def test_reopen_table_uses_only_matching_local_overlay(tmp_path, monkeypatch, ocr, legacy):
    def unexpected(*args, **kwargs):
        pytest.fail("reading a cached table cannot submit translation")

    for name in ("translate_figure", "translate_text", "translate_batch"):
        monkeypatch.setattr(figtranslate, name, unexpected)
    version = translation_profile(CFG, ocr, legacy_layout=legacy)
    original, translated = table(tmp_path / "资料 (3)")
    before = translated.stat().st_mtime_ns
    assert lookup(tmp_path, original, version, {**CFG, "api_key": ""}) == f"![Table]({translated.as_posix()})"
    assert translated.stat().st_mtime_ns == before
    translated.rename(translated.with_name("tab_p3_2.zh.v1.png"))
    assert lookup(tmp_path, original, version) is None


@pytest.mark.parametrize("changes", [
    {"api_url": "https://b.example/v1"}, {"provider": "other"}, {"model": "second"},
    {"target_language": "de"}, {"source_language": "es"}, {"terms": {"node": "结点"}},
])
def test_table_from_another_profile_is_not_used(tmp_path, changes):
    original, _ = table(tmp_path)
    other = translation_profile({**CFG, **changes}, {"model": "ocr"})
    assert lookup(tmp_path, original, other) is None


def test_table_rejects_unknown_version_forged_reference_and_outside_cache(tmp_path):
    root = tmp_path / "cache"
    original, _ = table(root)
    current = translation_profile(CFG, {})
    for version in ({}, {"id": "legacy"}, {**current, "service_id": ""}):
        assert lookup(root, original, version) is None
    for directory, name in [(root, "fig_p3_2.png"), (tmp_path / "cache-copy", "tab_p3_2.png")]:
        other, _ = table(directory, name=name)
        assert lookup(root, other, current) is None
    for raw in ("", "not a table", "![x](tab_p3_2.png)", "![x](bad\x00name/tab_p2_2.png)",
                f"Initial text ![x]({original.as_posix()})"):
        assert figtranslate.cached_table_translation(raw, str(root), current, CFG) is None


def test_table_rejects_redirected_overlay(tmp_path, monkeypatch):
    root = tmp_path / "cache"
    original, overlay = table(root)
    # Windows 非管理员账户不一定能创建符号链接，直接模拟文件系统解析结果。
    resolve = Path.resolve
    monkeypatch.setattr(Path, "resolve", lambda path, **kw:
                        tmp_path / overlay.name if path == overlay else resolve(path, **kw))
    assert lookup(root, original, translation_profile(CFG)) is None
