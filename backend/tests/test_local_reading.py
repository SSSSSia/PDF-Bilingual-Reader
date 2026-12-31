"""未翻译文献可以独立入库和精读。全程只使用临时目录和合成 PDF。"""

from pathlib import Path
from unittest.mock import AsyncMock

import pymupdf
import pytest
from fastapi.testclient import TestClient

import docs_index
import main
import reading
from cache.file_cache import file_hash
from config import settings

ENDPOINT = "/api/library/local"


def make_pdf(path, locked=False):
    with pymupdf.open() as pdf:
        pdf.new_page().insert_text((50, 80), "Reading outside the network.", fontsize=13)
        pdf.new_page()
        pdf.save(
            path,
            **(
                {"encryption": pymupdf.PDF_ENCRYPT_AES_256, "user_pw": "demo", "owner_pw": "demo-owner"}
                if locked
                else {}
            ),
        )
    return path


@pytest.fixture()
def local(tmp_path, monkeypatch):
    root = tmp_path / "temporary"
    monkeypatch.setattr(settings, "config_path", str(root / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(root / "cache"))
    monkeypatch.setattr(settings, "translate_config", {"api_key": ""})
    monkeypatch.setattr(settings, "ocr_config", {"api_key": ""})
    monkeypatch.setattr(reading, "translate_text", AsyncMock(side_effect=AssertionError("no translation")))
    monkeypatch.setattr(reading, "local_regions", AsyncMock(return_value=None))
    return TestClient(main.app), make_pdf(tmp_path / "新的研究.PDF"), root


def add(client, path, folder=""):
    return client.post(ENDPOINT, data={"file_path": str(path), "folder_id": folder})


def test_read_local_without_credentials_after_source_has_moved(local):
    c, path, root = local
    folder = docs_index.add_folder(str(root), "精读")
    response = add(c, path, folder["folder_id"])
    assert response.status_code == 200, response.text
    info = response.json()
    doc = info["doc"]
    assert not info["existing"] and doc["status"] == "local"
    assert doc["title"] == "新的研究" and doc["page_count"] == 2 and doc["folder_id"] == folder["folder_id"]
    assert doc["file_exists"] and "reader" not in doc and not doc.get("pending_profile")
    assert Path(doc["file_path"]) == root / "files" / (file_hash(str(path)) + ".pdf")
    assert Path(doc["file_path"]).read_bytes() == path.read_bytes()
    path.rename(path.parent / "changed.pdf")
    assert docs_index.recover_interrupted(str(root)) == 0
    assert c.get("/api/docs").json()["docs"] == [doc]
    page = c.get(f"/api/docs/{doc['doc_id']}/reflow-preview?study=1").json()
    assert page["blocks"][0]["text"] == "Reading outside the network."
    assert c.get("/api/local-data").json()["usage"] == []
    reading.translate_text.assert_not_awaited()


def test_browser_upload_and_desktop_import_share_one_file_and_preserve_name(local):
    c, path, root = local
    result = c.post(ENDPOINT, files={"file": ("first.report.pdf", path.read_bytes(), "application/pdf")})
    assert result.status_code == 200, result.text
    assert result.json()["doc"]["title"] == "first.report"
    second = add(c, path).json()
    assert second["existing"] and second["doc"] == result.json()["doc"]
    assert len(docs_index.load_index(str(root))) == 1
    assert len(list((root / "files").iterdir())) == 1


@pytest.mark.parametrize(
    "extra",
    [
        {"status": "done", "active_version": "v", "translation_versions": [{"id": "v", "model": "m"}]},
        {"reader": "babeldoc", "status": "done"},
        {"status": "translating", "pending_profile": {"id": "translation"}},
        {"status": "interrupted", "pending_profile": {"id": "translation"}},
    ],
)
def test_duplicate_preserves_metadata_order_and_existing_translations(local, extra):
    c, path, root = local
    existing = add(c, path).json()["doc"]
    data = docs_index.get_doc(str(root), existing["doc_id"])
    data.update(extra, title="手动改名", folder_id="old", translated_at="2024-02-03 09:23:01")
    docs_index.upsert_doc(str(root), data)
    docs_index.upsert_doc(str(root), {"doc_id": "next", "title": "Newer"})
    index = Path(docs_index.index_path(str(root)))
    before = index.read_bytes()
    new_folder = docs_index.add_folder(str(root), "另一个归档")
    again = add(c, path, new_folder["folder_id"]).json()
    assert again["existing"] and again["doc"]["title"] == "手动改名"
    assert again["doc"]["folder_id"] == "old" and again["doc"]["status"] == extra["status"]
    assert index.read_bytes() == before
    source = Path(data["file_path"])
    source.unlink()
    assert add(c, path).json()["doc"]["file_exists"]
    assert source.read_bytes() == path.read_bytes()
    assert docs_index.get_doc(str(root), existing["doc_id"])["title"] == "手动改名"


@pytest.mark.parametrize(
    "invalid", ["missing", "not_pdf", "broken", "both", "empty", "locked", "stale_folder", "wrong_ext"]
)
def test_invalid_pdf_does_not_leave_files_or_records(local, invalid):
    c, path, root = local
    if invalid == "stale_folder":
        response = add(c, path, "removed")
    elif invalid == "both":
        response = c.post(
            ENDPOINT, data={"file_path": str(path)}, files={"file": ("a.pdf", path.read_bytes())}
        )
    elif invalid == "missing":
        response = add(c, path.parent / "absent.pdf")
    elif invalid == "locked":
        response = add(c, make_pdf(path.parent / "locked.pdf", True))
    else:
        name = "file.txt" if invalid == "wrong_ext" else "file.pdf"
        data = {
            "not_pdf": b"unrelated",
            "broken": b"%PDF-1.4 fake",
            "empty": b"",
            "wrong_ext": path.read_bytes(),
        }[invalid]
        response = c.post(ENDPOINT, files={"file": (name, data)})
    assert response.status_code in {400, 409, 422}, response.text
    assert response.json()["detail"] and response.status_code != 404
    assert not docs_index.load_index(str(root))
    assert not list((root / "files").glob("*"))
    assert path.exists()


def test_local_doc_can_be_translated_explicitly_and_removed_without_touching_source(local):
    c, path, root = local
    initial = add(c, path).json()["doc"]
    moved = c.post("/api/library/import", json={"file_path": initial["file_path"], "title": "changed"}).json()
    assert moved["doc_id"] == initial["doc_id"]
    after = docs_index.get_doc(str(root), initial["doc_id"])
    assert (
        after["title"] == initial["title"]
        and after["reader"] == "babeldoc"
        and after["status"] == "translating"
    )
    assert c.post("/api/docs/delete", json={"doc_id": initial["doc_id"]}).is_success
    assert path.exists() and not Path(initial["file_path"]).exists()


def test_index_failure_rolls_back_only_new_copy(local, monkeypatch):
    c, path, root = local

    def unavailable(*_):
        raise OSError("out of space")

    monkeypatch.setattr(docs_index, "upsert_doc", unavailable)
    assert add(c, path).status_code == 500
    assert not list((root / "files").glob("*"))
    kept = root / "files" / (file_hash(str(path)) + ".pdf")
    kept.write_bytes(path.read_bytes())
    assert add(c, path).status_code == 500
    assert kept.read_bytes() == path.read_bytes()


@pytest.mark.parametrize("bad", [b"[broken", b"{}", b"[null]", b"\xff"])
def test_invalid_index_is_not_replaced_on_import(local, bad):
    c, path, root = local
    root.mkdir(exist_ok=True)
    index = Path(docs_index.index_path(str(root)))
    index.write_bytes(bad)
    response = add(c, path)
    assert response.status_code == 409
    assert index.read_bytes() == bad
    assert not list((root / "files").glob("*"))


def test_existing_mismatched_copy_is_not_overwritten(local):
    c, path, root = local
    res = add(c, path).json()["doc"]
    index = Path(docs_index.index_path(str(root)))
    before = index.read_bytes()
    copy = Path(res["file_path"])
    copy.write_bytes(b"conflict")
    assert add(c, path).status_code == 409
    assert copy.read_bytes() == b"conflict" and index.read_bytes() == before


def test_local_path_requires_absolute_filename_and_preserves_modified_time(local, monkeypatch):
    import os

    c, path, root = local
    monkeypatch.chdir(path.parent)
    assert add(c, path.name).status_code == 400
    os.utime(path, (1666000000, 1666000000))
    doc = add(c, path).json()["doc"]
    assert doc["file_mtime"] == int(path.stat().st_mtime)
