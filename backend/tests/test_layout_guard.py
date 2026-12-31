import pymupdf

from pipeline import processor


def _check(tmp_path, text, lines):
    from pipeline.layout_guard import guard_pages
    path = tmp_path / "input.pdf"
    with pymupdf.open() as pdf:
        source = pdf.new_page(width=600, height=800)
        for left, top, line in lines:
            source.insert_text((left, top), line, fontsize=9)
        pdf.save(path)
    page = processor._split_page({"page": 0, "blocks": [{"original": "\n\n".join(text)}]})
    guard_pages([page], str(path), tmp_path / "images")
    return page


def test_duplicate_is_only_suppressed_with_unique_source(tmp_path):
    text = "Many people observe wild birds throughout the year in the mountains and record their locations."
    lines = [(30, 90, text)]
    result = _check(tmp_path, [text, text], lines)
    assert [b["original"] for b in result["blocks"]] == [text]
    repeated = _check(tmp_path, [text, text], [*lines, (30, 150, text)])
    assert [b["original"] for b in repeated["blocks"]] == [text, text]


def test_interleaved_body_columns_revert_to_page_without_hiding_clean_order(tmp_path):
    lines = [(x, 80 + 28*y, f"We count the number of samples in group {x+y}.")
             for x in (40, 320) for y in range(5)]
    texts = [t for _, _, t in lines]
    clean = _check(tmp_path, texts, lines)
    assert "layout_guard" not in clean
    mixed = _check(tmp_path, [t for pair in zip(texts[:5], texts[5:]) for t in pair], lines)
    assert mixed["layout_guard"]["reason"] == "order"
    assert all(b["keep_original"] for b in mixed["blocks"])


def test_missing_file_does_not_allow_damaged_text_to_be_translated(tmp_path):
    from pipeline.layout_guard import guard_pages
    blocks = [processor._single_block(0, "Mass � volume"), processor._single_block(0, "Healthy paragraph.")]
    page = {"page": 0, "blocks": blocks}
    guard_pages([page], str(tmp_path / "missing.pdf"), tmp_path)
    assert blocks[0]["keep_original"]
    assert not blocks[1].get("keep_original")
    assert not page["layout_guard"].get("image")


def test_keep_cache_snapshot_image_when_only_one_block_changes():
    from pipeline.progress import ProgressFeed
    page = {"page": 0, "blocks": [processor._single_block(0, "x = (cid:34)")]}
    feed = ProgressFeed()
    status = {"job_id": "test", "pages": [page], "status": "running"}
    first = feed.response(status, 0)
    page["layout_guard"] = {"reason": "glyph", "count": 1, "image": "original.png"}
    second = feed.response(status, first["revision"])
    assert second["pages"][0]["layout_guard"]["image"] == "original.png"


def test_cid_placeholders_are_not_plain_text_and_dont_merge_across_pages():
    pages = [processor._split_page({"page": i, "blocks": [{"original": t}]})
             for i, t in enumerate(["A study of", "the distance (cid:123) in meters."])]
    assert all(pg["blocks"] for pg in processor._merge_cross_page(pages))
