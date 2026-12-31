import json
from pathlib import Path

import pytest

from tools import reflow_benchmark as bench


def block(text, level=0, figure=False):
    return dict(text=text, level=level, figure=figure, boxes=[[0.2, 0.3, 0.6, 0.4]])


def sample():
    ref = {
        "documents": {"doc": {}},
        "pages": {"doc-4": {"heads": ["1. Plan", "1.1 Route"], "join": ["our sam-", "ple"],
                            "eq": {"2": [0.5, 0.35]}}},
        "baseline": {"missing_glyph": ["doc-5"], "blocks": 6, "located": 6},
    }
    blocks = [block("1 Plan", 2), block("1.1 Route", 3), block("Our sample."), block("公式快照", figure=True)]
    rows = [("doc-4", dict(page=3, blocks=blocks)), ("doc-5", dict(page=4, blocks=[block("�")])),
            ("doc-6", dict(page=5, blocks=[block("ok")]))]
    return rows, ref


def test_fixed_manifest_has_24_documents_and_18_annotated_pages():
    docs, pages = bench.REFERENCE["documents"], bench.REFERENCE["pages"]
    assert (len(docs), len(pages)) == (24, 18)
    assert all(not Path(d["path"]).is_absolute() and len(d["sha256"]) == 64 for d in docs.values())
    assert set(pages) <= {f"{d}-{n}" for d in docs for n in bench.PAGES}
    assert sum(len(p["heads"]) for p in pages.values()) == 33
    assert sum(bool(p["join"]) for p in pages.values()) == 12
    assert sum(len(p["eq"]) for p in pages.values()) == 11


def test_score_compares_normalized_heading_order_and_single_block_joins():
    rows, ref = sample()
    report = bench.evaluate(rows, ref)
    assert report["regressions"] == {}
    assert report["counts"]["joined"] == report["counts"]["covered"] == 1
    blocks = rows[0][1]["blocks"]
    blocks[:2] = reversed(blocks[:2])
    blocks[2:3] = [block("our sam-"), block("ple")]
    report = bench.evaluate(rows, ref)
    assert report["counts"]["matched_headings"] == 2
    assert report["regressions"] == {"headings": ["doc-4"], "split": ["doc-4"]}


def test_formula_number_requires_exactly_one_snapshot_even_if_a_table_overlaps():
    rows, ref = sample()
    blocks = rows[0][1]["blocks"]
    blocks.append(block("图表快照", figure=True))
    assert bench.evaluate(rows, ref)["counts"]["covered"] == 1
    blocks.append(block("公式快照", figure=True))
    assert bench.evaluate(rows, ref)["regressions"]["uncovered"] == ["doc-4:2"]
    blocks[:] = [b for b in blocks if b["text"] != "公式快照"]
    assert bench.evaluate(rows, ref)["counts"]["covered"] == 0


def test_gains_elsewhere_cannot_mask_new_missing_glyph_or_location_regression():
    rows, ref = sample()
    rows[1][1]["blocks"] = [block("fixed")]
    rows[2][1]["blocks"] = [dict(block("�"), boxes=[])]
    assert bench.evaluate(rows, ref)["regressions"] == {"missing_glyph": ["doc-6"], "location_rate": True}
    rows[2][1]["blocks"] = []
    assert bench.evaluate(rows, ref)["regressions"] == {"empty": ["doc-6"]}


def test_incomplete_and_duplicate_sets_rejected():
    rows, ref = sample()
    for invalid in (rows[:-1], rows + rows[:1], [("doc-5", rows[0][1])] + rows[1:]):
        with pytest.raises(ValueError):
            bench.evaluate(invalid, ref)


def test_raw_uses_only_supplied_pdf_and_checks_file_and_page(tmp_path):
    record = tmp_path / "doc-4.raw.json"
    record.write_text(json.dumps(dict(page=3, path=r"Z:\moved\sample.pdf", regions=[1])))
    assert bench._read_regions(tmp_path, "doc-4", Path("local/sample.pdf"), 3) == [1]
    for filename, index in [("other.pdf", 3), ("sample.pdf", 4)]:
        with pytest.raises(ValueError):
            bench._read_regions(tmp_path, "doc-4", Path(filename), index)


def test_check_mode_sets_exit_status(monkeypatch):
    rows, ref = sample()
    rows[0][1]["blocks"] = []
    original = bench.evaluate
    monkeypatch.setattr(bench, "_rows", lambda args: rows)
    monkeypatch.setattr(bench, "evaluate", lambda results: original(results, ref))
    monkeypatch.setattr(bench.sys, "argv", ["bench", "--parsed", "."])
    assert bench.main() == 0
    monkeypatch.setattr(bench.sys, "argv", ["bench", "--parsed", ".", "--check"])
    assert bench.main() == 1
