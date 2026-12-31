"""用临时 PDF 回读原页坐标、原生批注与旧笔记。"""

import copy

from fastapi.testclient import TestClient
import pymupdf
import pytest

import docs_index
import main
from cache.file_cache import file_hash
from config import settings
from pipeline.reflow_preview import preview_page

client = TestClient(main.app)


def sample_pdf(path, rotation=0):
    with pymupdf.open() as doc:
        page = doc.new_page(width=460, height=580)
        page.insert_text((40, 100), "A little shade under the tree.", fontsize=14)
        page.insert_text((40, 121), "More shade at noon.", fontsize=14)
        page.insert_text((260, 100), "Other column.", fontsize=14)
        page.add_text_annot((40, 210), "Existing note")
        page.set_cropbox(pymupdf.Rect(12, 16, 440, 570))
        page.set_rotation(rotation)
        page = doc.new_page(width=460, height=580)
        page.insert_text((40, 60), "The next morning.", fontsize=14)
        doc.set_toc([[1, "Section one", 1], [1, "Section two", 2]])
        doc.save(path)


@pytest.fixture
def source(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    monkeypatch.setattr(settings, "cache_dir", str(tmp_path / "cache"))
    path = tmp_path / "源文件.pdf"
    sample_pdf(path)
    digest = file_hash(str(path))
    key = digest[:16]
    docs_index.upsert_doc(str(tmp_path), dict(doc_id=key, file_path=str(path), pdf_hash=digest,
                                               status="local", title="shade", page_count=2))
    return path, key, f"/api/notes/{key}"


def sample_note(**kw):
    note = dict(id="first", page=0, quote="shade", text="核查这里的树荫", color="blue", side="original")
    note.update(kw)
    return note


def part(page=0, quote="shade", boxes=None, **kw):
    return dict(page=page, quote=quote, boxes=boxes or [], **kw)


def save(url, notes, revision=0):
    return client.put(url, json={"revision": revision, "notes": notes})


def exported(url, rev=1):
    return client.post(url + "/pdf", json={"revision": rev})


def test_note_fragments_round_trip_and_legacy_offsets(source):
    path, doc_id, url = source
    parts = [
        part(0, "shade", [[.1, .2, .25, .24]], index=1, blockId=19, start=4, before="the ", after=" here"),
        part(1, "morning", [[.1, .1, .22, .14]], index=0, start=9),
    ]
    notes = [sample_note(quote="shade morning", parts=parts),
             sample_note(id="old", blockId=8, start=7, end=12)]
    assert save(url, notes).status_code == 200
    assert client.get(url).json() == {"revision": 1, "notes": notes}
    assert save(url, []).status_code == 409
    update = copy.deepcopy(notes)
    del update[0]["parts"]
    update[0]["text"] = "旧界面编辑"
    assert save(url, update, 1).json()["notes"][0]["parts"] == parts


@pytest.mark.parametrize("parts", [
    [], [part(1)], [part(-1)], [part(0, "")], [part(0, boxes=[[.1, .1, 1.2, 1]])],
    [part(0, boxes=[[.5, .2, .1, .4]])], [part(0, start=-1)], [part(0, blockId=-1)],
    [part(0), part(2), part(1)], [part(0, boxes=[[.1,.2,.3,.4]]*513)],
])
def test_malformed_positions_leave_existing_notes_unchanged(source, parts):
    path, doc_id, url = source
    assert save(url, [sample_note(parts=parts)]).status_code == 422
    assert client.get(url).json() == {"revision": 0, "notes": []}


@pytest.mark.parametrize("angle", [0, 90, 180, 270])
def test_character_map_and_native_pdf_export_are_rotation_safe(tmp_path, monkeypatch, angle):
    monkeypatch.setattr(settings, "config_path", str(tmp_path / "config.json"))
    path = tmp_path / "input.pdf"
    sample_pdf(path, angle)
    data = path.read_bytes()
    digest = file_hash(str(path))
    doc_id = digest[:16]
    docs_index.upsert_doc(str(tmp_path), dict(doc_id=doc_id, pdf_hash=digest, status="local",
                                            file_path=str(path), page_count=2, title="Rotation"))
    url = f"/api/notes/{doc_id}"
    assert "lines" not in preview_page(str(path), 0, study=False)
    assert "lines" not in preview_page(str(path), 0, study=True)
    page = preview_page(str(path), 0, study=True, selectable=True)
    assert "lines" in page
    row = next(line for line in page["lines"] if "More shade" in line["text"])
    assert len(row["boxes"]) == len(row["text"])
    start = row["text"].index("shade")
    selected = row["boxes"][start:start + 5]
    box = [fn(r[i] for r in selected) for i,fn in enumerate((min,min,max,max))]
    note = sample_note(parts=[part(boxes=[box], index=0, start=5)])
    assert save(url, [note]).status_code == 200
    result = exported(url)
    assert result.status_code == 200, result.content[:200]
    assert result.content.startswith(b"%PDF-")
    assert int(result.headers["content-length"]) == len(result.content)
    assert result.headers["content-type"] == "application/pdf"
    assert "attachment" in result.headers["content-disposition"]
    assert result.headers["cache-control"] == "no-store"
    assert result.headers["x-note-highlights"] == "1"
    assert result.headers["x-note-comments"] == "0"
    with pymupdf.open(stream=result.content, filetype="pdf") as doc:
        assert len(doc) == 2 and len(doc.get_toc()) == 2
        first = doc[0]
        assert first.rotation == angle
        old, new = list(first.annots())
        assert old.info["content"] == "Existing note"
        assert new.type[1] == "Highlight"
        assert new.info["content"] == note["text"]
        assert len(new.vertices) == 4
        original = first.search_for("shade")[-1]
        restored = pymupdf.Quad(new.vertices).rect
        assert all(abs(a-b)<.03 for a,b in zip(original,restored))
        assert new.colors["stroke"][2] > new.colors["stroke"][0]
    assert path.read_bytes() == data
    assert client.get(url).json()["revision"] == 1


def test_multi_page_annot_and_unplaced_quotes_export_as_comments(source):
    path, doc_id, url = source
    parts = [part(0, "tree.", [[.28, .13, .38, .17]]), part(1,"The next", [[.09,.08,.25,.12]])]
    notes = [sample_note(quote="tree. The next", parts=parts),
             sample_note(id="legacy", quote="shade", side="original", text="old"),
             sample_note(id="translated", side="translated", quote="树影", text="译文思考",
                         parts=[part(0, "树影", [[.1,.2,.4,.3]])])]
    assert save(url, notes).status_code == 200
    result = exported(url)
    assert result.status_code == 200
    assert result.headers["x-note-highlights"] == "2"
    assert result.headers["x-note-comments"] == "2"
    with pymupdf.open(stream=result.content, filetype="pdf") as doc:
        first, second = doc[0], doc[1]
        assert [a.type[1] for a in first.annots()].count("Highlight") == 1
        comments = [a.info["content"] for a in first.annots() if a.type[1] == "Text"]
        assert any("树影" in t and "译文思考" in t for t in comments)
        assert any("shade" in t and "old" in t for t in comments)
        assert [a.type[1] for a in second.annots()] == ["Highlight"]


def test_no_export_without_current_book_and_unchanged_pdf(source):
    path, doc_id, url = source
    assert exported(url, 0).status_code == 400
    assert save(url, [sample_note()]).status_code == 200
    assert exported(url, 0).status_code == 409
    assert client.post(url+"/pdf", json={"revision": 1, "path":str(path)}).status_code == 422
    path.write_bytes(path.read_bytes()+b"\n%changed")
    assert exported(url).status_code == 409
    path.unlink()
    assert exported(url).status_code == 404


def test_out_of_bounds_notes_cannot_be_silently_lost(source):
    path, doc_id, url = source
    assert save(url, [sample_note(page=50)]).status_code == 200
    assert exported(url).status_code == 409


def test_blank_page_and_unavailable_glyphs_still_produce_a_preview(tmp_path,monkeypatch):
    path = tmp_path / "blank.pdf"
    with pymupdf.open() as doc:
        doc.new_page()
        doc.save(path)
    result = preview_page(str(path), 0, study=True, selectable=True)
    assert result["image"] and not result.get("lines")


def test_raw_ligatures_and_utf16_halves_keep_all_visible_letters_and_valid_json():
    from pipeline.study_navigation import display_glyphs
    data = [dict(c=ch, bbox=(x, 20, right, 32)) for ch,x,right in [
        ("f",2,10),("i",10,10),("\ud835",10,15),("\udc47",15,21),
        ("\ud835",21,26),("x",26,33),("\udc38",33,40)]]
    out = display_glyphs(data)
    assert "".join(g["c"] for g in out) == "fi𝑇\ufffdx\ufffd"
    assert tuple(out[0]["bbox"]) == tuple(out[1]["bbox"]) == (2,20,10,32)
    assert tuple(out[2]["bbox"]) == (10,20,21,32)
    assert data[2]["c"] == "\ud835"


def test_zero_width_glyph_does_not_borrow_an_unrelated_box():
    from pipeline.study_navigation import display_glyphs
    source = [dict(c="x", bbox=(5, 20, 10, 32)), dict(c="x", bbox=(42, 20, 42, 32))]
    assert display_glyphs(source)[1]["bbox"] == source[1]["bbox"]
