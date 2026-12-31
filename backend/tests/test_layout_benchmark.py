from tools.layout_benchmark import evaluate, match


def test_overlaps_are_one_to_one_and_count_missing_or_extra_boxes():
    first, second = [0, 0, 100, 10], [0, 10, 100, 20]
    assert match([first, second], [[0, 0, 96, 10], first, [0, 10, 40, 20]]) == [(0, 1)]
    assert match([first, first], [first]) == [(0, 0)]
    assert match([first], [[0, 0, 50, 10]]) == [(0, 0)]


def test_order_compares_only_matched_same_page_title_and_text():
    def truth(cat, y, n, ignored=False):
        return dict(category_type=cat, order=n, poly=[0, y, 10, y, 10, y+8, 0, y+8], ignore=ignored)

    def prediction(label, y, n):
        return dict(label=label, order=n, conf=.9, bbox=[0, y, 10, y+8])

    page = {"layout_dets": [truth("title", 0, 1), truth("text_block", 12, 2),
                           truth("text_block", 30, 3), truth("text_block", 42, 4),
                           truth("title", 50, 5, True)]}
    boxes = [prediction("title", 0, 20), prediction("plain text", 12, 10),
             prediction("plain text", 30, 30), prediction("title", 42, 50)]
    score = evaluate([(page, boxes), (page, [])])
    assert score["title"]["tp"] == 1 and score["title"]["pred"] == 2
    assert score["title"]["gt"] == 2 and score["title"]["f1"] == .5
    assert score["text_block"]["tp"] == 2 and score["text_block"]["gt"] == 6
    assert score["order"] == dict(correct=2, pairs=3, perfect_pages=0, pages=1)


def test_display_math_match_does_not_change_order_comparison():
    page = {"layout_dets": [
        dict(category_type=k, order=i, poly=[0, 0, 10, 0, 10, 10, 0, 10])
        for i, k in enumerate(("title", "equation_isolated"))
    ]}
    pred = [dict(label=k, order=i, bbox=[0, 0, 10, 10], conf=.9)
            for i, k in enumerate(("title", "display_formula", "inline_formula"))]
    score = evaluate([(page, pred)])
    assert score["equation_isolated"]["tp"] == score["equation_isolated"]["pred"] == 1
    assert score["order"]["pairs"] == 0
    pred[1]["label"] = "isolate_formula"
    assert evaluate([(page, pred)])["equation_isolated"]["tp"] == 1
