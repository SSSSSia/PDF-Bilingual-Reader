"""离线对照 OmniDocBench 学术页的区域与顺序。非官方指标，不衡量 OCR、标题层级或翻译。"""
import argparse
import itertools
import json
from pathlib import Path
from statistics import median
import sys
from time import perf_counter

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ocr.layout_model import _iou, dedupe_regions

CATEGORIES = {
    "title": {"title"},
    "text_block": {"plain text", "abstract"},
    "equation_isolated": {"display_formula", "isolate_formula"},
}


def match(truth, predictions):
    """同类框按交并比由高到低配对，阈值 0.5，每个框最多参与一次。"""
    options = [(a, b, _iou(t, p)) for a, t in enumerate(truth) for b, p in enumerate(predictions)]
    pairs = []
    seen_t, seen_p = set(), set()
    for a, b, overlap in sorted(options, key=lambda item: -item[2]):
        if overlap >= .5 and a not in seen_t and b not in seen_p:
            seen_t.add(a)
            seen_p.add(b)
            pairs.append((a, b))
    return pairs


def _bbox(poly):
    x, y = poly[::2], poly[1::2]
    return [min(x), min(y), max(x), max(y)]


def evaluate(pages):
    counts = {key: dict(gt=0, pred=0, tp=0) for key in CATEGORIES}
    order = dict(correct=0, pairs=0, perfect_pages=0, pages=0)
    for page, raw in pages:
        regions = dedupe_regions(raw)
        ranks = []
        for kind, labels in CATEGORIES.items():
            gt = [g for g in page["layout_dets"] if g["category_type"] == kind and not g.get("ignore")]
            pred = [r for r in regions if r["label"] in labels]
            pairs = match([_bbox(g["poly"]) for g in gt], [p["bbox"] for p in pred])
            counts[kind]["gt"] += len(gt)
            counts[kind]["pred"] += len(pred)
            counts[kind]["tp"] += len(pairs)
            if kind == "equation_isolated":
                continue  # 顺序指标固定比较已配对的标题与正文，不掺入独立公式。
            for a, b in pairs:
                g, p = gt[a].get("order"), pred[b].get("order")
                if g is not None and p is not None:
                    ranks.append((g, p))
        correct = [(a - b) * (x - y) > 0 for (a, x), (b, y) in itertools.combinations(ranks, 2)
                   if a != b and x != y]
        if correct:
            order["pairs"] += len(correct)
            order["correct"] += sum(correct)
            order["pages"] += 1
            order["perfect_pages"] += int(all(correct))
    for c in counts.values():
        c["precision"] = round(c["tp"] / max(c["pred"], 1), 5)
        c["recall"] = round(c["tp"] / max(c["gt"], 1), 5)
        c["f1"] = round(2 * c["tp"] / max(c["pred"] + c["gt"], 1), 5)
    return {**counts, "order": order}


def infer(args, pages):
    """必须在独立运行时显式提供两个本地权重，禁止自动下载。"""
    import cv2
    import numpy as np
    from babeldoc.docvision.doclayout import OnnxModel
    from ocr.layout_worker import OrderedLayout

    pp, yolo = OrderedLayout(str(args.pp)), OnnxModel(str(args.yolo))
    args.results.mkdir(parents=True, exist_ok=True)
    for i, page in enumerate(pages):
        name = page["page_info"]["image_path"]
        image = args.dataset / "images" / name
        bgr = cv2.imdecode(np.frombuffer(image.read_bytes(), np.uint8), cv2.IMREAD_COLOR)
        h, w = bgr.shape[:2]
        t = perf_counter()
        regions = pp.predict(bgr[:, :, ::-1], w, h)
        t1 = perf_counter()
        old = yolo.predict(bgr)[0]
        t2 = perf_counter()
        boxes = [dict(label=old.names.get(b.cls), conf=float(b.conf), bbox=list(map(float, b.xyxy)))
                 for b in old.boxes if b.conf >= .5]
        row = dict(page=i, image=name, w=w, h=h, pp=regions, yolo=boxes, tpp=t1-t, tyolo=t2-t1)
        (args.results / f"{i:03d}.json").write_text(json.dumps(row), encoding="utf-8")
        if (i + 1) % 20 == 0:
            print(f"{i+1}/{len(pages)}", file=sys.stderr, flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("dataset", type=Path, help="包含 OmniDocBench.json 与 images/ 的目录")
    ap.add_argument("results", type=Path, help="按数据集顺序的区域预测目录。默认只读评分")
    ap.add_argument("--pp", type=Path, help="指定 PP-DocLayoutV3 和 YOLO 两个权重时重新推理")
    ap.add_argument("--yolo", type=Path, help="DocLayout-YOLO 本地 ONNX")
    ap.add_argument("--by-layout", action="store_true", help="附上数据集各版式的分项结果")
    args = ap.parse_args()
    if bool(args.pp) != bool(args.yolo):
        ap.error("请同时提供两份权重，或只提供已有的预测目录")
    data = json.loads((args.dataset / "OmniDocBench.json").read_bytes())
    pages = [p for p in data if p["page_info"]["page_attribute"]["data_source"] == "academic_literature"]
    if not pages:
        ap.error("标注中没有学术页")
    if args.pp:
        infer(args, pages)
    rows = []
    for i, page in enumerate(pages):
        row = json.loads((args.results / f"{i:03d}.json").read_bytes())
        info = page["page_info"]
        if (row["page"], row["w"], row["h"], row["image"]) != (
            i, info["width"], info["height"], info["image_path"]
        ):
            raise ValueError(f"预测与标注不匹配，第 {i+1} 个样本")
        rows.append(row)
    metrics = {"pages": len(pages)}
    for key in ("yolo", "pp"):
        result = evaluate((p, r[key]) for p, r in zip(pages, rows))
        result["median_seconds"] = round(median(r["t" + key] for r in rows), 3)
        metrics[key] = result
    if args.by_layout:
        groups = {}
        for page, row in zip(pages, rows):
            layout = page["page_info"]["page_attribute"]["layout"]
            groups.setdefault(layout, []).append((page, row))
        metrics["by_layout"] = {
            name: {"pages": len(group), **{
                key: evaluate((p, r[key]) for p, r in group) for key in ("yolo", "pp")
            }} for name, group in groups.items()
        }
    print(json.dumps(metrics, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
