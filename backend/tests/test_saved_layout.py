"""旧版文献仅修正阅读时的显示。"""
from copy import deepcopy

from pipeline.saved_layout import align_rows


def _block(index, original, translation="已保存"):
    return {"block_id": index, "page": 0, "original": original, "translated": translation}


def test_ordered_formula_recovery_keeps_identifiers_and_never_guesses():
    saved = [
        _block(3, "A single light source illuminates every room."),
        _block(4, "L = �"),
        _block(5, "L = �. The three curves intersect after noon.", "L = �。三条曲线在中午之后相交。"),
        _block(6, "![Formula](/temp/eq_p001_003.png)"),
        _block(7, "where _z_ [low]"),
        _block(8, "where z denotes the distance from the sensor."),
    ]
    old = deepcopy(saved)
    rows = [(1, saved[0]["original"]), (3, saved[3]["original"]),
            (6, "where $z$ denotes the distance from the sensor."),
            (8, "![Formula](/temp/eq_p001_008.png)"),
            (10, "$L$ = 3. The three curves intersect after noon.")]
    fixed = align_rows(saved, rows)
    assert [r.get("block_id") for r in fixed] == [3, 6, 8, None, 5]
    assert fixed[-1]["suspect"]
    assert not fixed[2].get("suspect")
    assert saved == old


def test_ambiguous_or_unrelated_translation_is_not_attached():
    saved = [_block(1, "The two lines cross near noon."), _block(2, "The two lines cross near noon.")]
    fixed = align_rows(saved, [(9, "The two lines cross near noon."), (10, "Results are provided below.")])
    assert all("block_id" not in row for row in fixed)
    assert all("translated" not in row for row in fixed)


def test_tex_decorations_do_not_change_the_translation_match():
    saved = [_block(0, "The quantities x and y denote hours of sunlight.")]
    restored = r"The quantities \(\mathcal{X}\) and \(\mathrm{Y}\) denote hours of sunlight."
    assert align_rows(saved, [(2, restored)])[0]["block_id"] == 0


def test_keep_separate_saved_translation_for_label_if_body_was_rejoined():
    a = _block(1, "_Example 2 (Shaded garden):_", "例 2（背阴花园）")
    b = _block(2, "The east wall limits direct sunlight.", "东墙挡住直射阳光。")
    fixed = align_rows([a, b], [(12, "Example 2 (Shaded garden): The east wall limits direct sunlight.")])
    assert [r["block_id"] for r in fixed] == [1, 2]
    assert fixed[1]["original"] == b["original"]


def test_legacy_translation_with_repeated_numbered_formula_is_collapsed():
    a = _block(2, "(15)\n_u_ = x + y, where q denotes collected measurements.",
               "(15)\n_u_ = x + y, 其中 q 表示测量值。")
    fixed = align_rows([a], [(3, "where q denotes collected measurements.")])
    assert fixed[0]["suspect"]


def test_refresh_only_keys_for_new_italic_titles():
    from pipeline.versions import block_key

    cfg = {"model":"sample", "source_language":"en", "target_language":"zh"}
    old = dict(cfg, reflow_version="text-layer-v25")
    assert block_key("### _B. Light in an Urban Garden_", old) != block_key("### _B. Light in an Urban Garden_", cfg)
    assert block_key("An unchanged observation.", old) == block_key("An unchanged observation.", cfg)
