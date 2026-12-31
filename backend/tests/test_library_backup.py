"""从临时构造的文献库验证备份、恢复及边界。"""

import json
from pathlib import Path
import runpy
import stat
import subprocess
import sys
from zipfile import ZipFile, ZipInfo

import pytest

cli = Path(__file__).resolve().parents[2] / "scripts" / "library_backup.py"
script = runpy.run_path(str(cli))
backup, restore = script["backup"], script["restore"]


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(value, bytes):
        path.write_bytes(value)
    else:
        path.write_text(json.dumps(value), encoding="utf-8")


def _read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def test_backup_round_trip_through_empty_dir(tmp_path):
    src, dst = tmp_path / "源", tmp_path / "新目录"
    dst.mkdir()
    archive = tmp_path / "save.zip"
    pdf = src / "files" / "paper.pdf"
    image = src / "cache" / "images" / "fig.png"
    cache = Path("cache", "ab", "translation.json")
    _write(pdf, b"PDF")
    _write(image, b"PNG")
    _write(src / "docs_index.json", [{"file_path": str(pdf), "active_version": "v1"}])
    _write(src / "folders.json", [{"name": "papers"}])
    _write(src / "notes" / "paper.json", {"notes": [{"text": "正文"}]})
    _write(src / cache, {"pages": [{"original": f"![Figure]({image.as_posix()})"}]})
    _write(src / "cache" / "babeldoc" / "paper.dual.pdf", b"dual")
    for path in [
        "config.json", "config.json.bak", ".env", "logs/trace.json", "cache/keys.json",
        "cache/babeldoc/worker.log", "cache/config.json", "cache/runtime/model.json",
        "cache/ab/temporary.tmp", "runtime/lib/manifest.json",
    ]:
        _write(src / path, b"not for backup")
    assert backup(src, archive) == 7
    with ZipFile(archive) as z:
        assert z.testzip() is None
        assert all(b"not for backup" not in z.read(n) for n in z.namelist())
    assert restore(dst, archive) == 7
    assert _read(dst / "docs_index.json")[0]["file_path"] == str(dst / "files" / "paper.pdf")
    assert _read(dst / cache)["pages"][0]["original"] == f"![Figure]({dst.as_posix()}/cache/images/fig.png)"
    assert (dst / "cache" / "babeldoc" / "paper.dual.pdf").read_bytes() == b"dual"
    assert _read(dst / "notes" / "paper.json") == _read(src / "notes" / "paper.json")
    assert _read(dst / "folders.json") == [{"name": "papers"}]
    with pytest.raises(ValueError):
        restore(dst, archive)
    with pytest.raises(FileExistsError):
        backup(src, archive)
    assert _read(src / "docs_index.json")[0]["file_path"] == str(pdf)


def test_rejects_unexpected_config_data_and_removes_partial_archive(tmp_path):
    src, archive = tmp_path / "src", tmp_path / "saved.zip"
    _write(src / "docs_index.json", [])
    _write(src / "cache" / "ab" / "old.json", {"service": {"api_key": "test-only"}})
    with pytest.raises(ValueError, match="凭据"):
        backup(src, archive)
    assert not archive.exists()


def test_relocates_native_windows_and_markdown_paths(tmp_path):
    archive, dst = tmp_path / "save.zip", tmp_path / "restored"
    with ZipFile(archive, "w") as z:
        z.writestr(script["MANIFEST"], json.dumps({"format": 1, "root": r"D:\Old Reader"}))
        z.writestr("docs_index.json", json.dumps([{"file_path": r"D:\Old Reader\files\paper.pdf"}]))
        z.writestr("cache/pages.json", json.dumps({"md": "![Figure](D:/Old Reader/cache/images/a.png)"}))
    assert restore(dst, archive) == 2
    assert _read(dst / "docs_index.json")[0]["file_path"] == str(dst / "files" / "paper.pdf")
    assert _read(dst / "cache" / "pages.json")["md"] == f"![Figure]({dst.as_posix()}/cache/images/a.png)"


@pytest.mark.parametrize("name", [
    "cache/../../escape.pdf", "cache/../config.json", "C:/files/paper.pdf",
    r"files\..\escape.pdf", "/files/a.pdf", "files/CON.pdf", "cache/a:stream.json",
    "config.json", "notes/link.json", "cache/bad.json",
])
def test_rejects_unsafe_and_damaged_archives_before_commit(tmp_path, name):
    archive, dst = tmp_path / "save.zip", tmp_path / "restored"
    with ZipFile(archive, "w") as z:
        z.writestr(script["MANIFEST"], json.dumps({"format": 1, "root": "/original"}))
        z.writestr("docs_index.json", "[]")
        entry = ZipInfo(name)
        if name == "notes/link.json":
            entry.external_attr = stat.S_IFLNK << 16
        z.writestr(entry, b"invalid" if name == "cache/bad.json" else b"{}")
    with pytest.raises(ValueError):
        restore(dst, archive)
    assert not dst.exists()
    assert not (tmp_path / "escape.pdf").exists()


def test_cli_warns_for_missing_references_and_keeps_valid_versions(tmp_path):
    from pipeline.versions import read_snapshot, write_snapshot

    src, dst = tmp_path / "src", tmp_path / "dst"
    archive = tmp_path / "paper.zip"
    pdf_hash = "a" * 40
    data = {"pages": [{"page": 0, "blocks": []}], "terms": {"graph": "图"}}
    write_snapshot(str(src / "cache"), pdf_hash, "ok", data)
    write_snapshot(str(src / "cache"), pdf_hash, "empty", {"pages": []})
    _write(src / "docs_index.json", [
        {"title": "文献一", "file_path": str(src / "files" / "missing.pdf"),
         "pdf_hash": pdf_hash, "active_version": "lost",
         "translation_versions": [{"id": "lost"}, {"id": "ok"}, {"id": "empty"}]},
        {"title": "文献二", "file_path": str(src / "files" / "valid.pdf")},
        {"title": "旧版外部引用", "file_path": str(tmp_path / "external.pdf")},
    ])
    _write(src / "files" / "valid.pdf", b"PDF")
    note = {"notes": [{"text": str(src / "files" / "valid.pdf")}]}
    _write(src / "notes" / "paper.json", note)
    for command, directory in (("backup", src), ("restore", dst)):
        # 独立运行命令行，禁止加载 site-packages 和用户目录。
        result = subprocess.run(
            [sys.executable, "-I", "-S", "-X", "utf8", str(cli), command,
             "--data-dir", str(directory), "--archive", str(archive)],
            check=True, capture_output=True, encoding="utf-8", cwd=tmp_path,
        )
        assert "文献一" in result.stderr and "files/missing.pdf" in result.stderr
        assert result.stderr.count("版本快照 lost") == 1
        assert "版本快照 empty" in result.stderr
        assert "版本快照 ok" not in result.stderr
        assert "文献二" not in result.stderr and "旧版外部引用" not in result.stderr
    assert read_snapshot(str(dst / "cache"), pdf_hash, "ok") == data
    assert _read(dst / "notes" / "paper.json") == note


@pytest.mark.parametrize("existing", [True, False])
def test_restore_commit_failure_keeps_target_empty_or_absent(tmp_path, monkeypatch, existing):
    src, dst = tmp_path / "src", tmp_path / "target"
    archive = tmp_path / "save.zip"
    _write(src / "docs_index.json", [])
    _write(src / "files" / "paper.pdf", b"PDF")
    if existing:
        dst.mkdir()
    assert backup(src, archive) == 2

    def fail_commit(staging, target):
        assert target == dst
        assert (staging / "docs_index.json").exists()
        assert (staging / "files" / "paper.pdf").exists()
        raise PermissionError("busy")

    with monkeypatch.context() as patch:
        patch.setattr(Path, "rename", fail_commit)
        with pytest.raises(PermissionError, match="busy"):
            restore(dst, archive)
    assert dst.exists() == existing
    assert not existing or not any(dst.iterdir())
    assert restore(dst, archive) == 2
    assert (dst / "files" / "paper.pdf").read_bytes() == b"PDF"
