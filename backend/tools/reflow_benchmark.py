"""固定公开论文的本地重排回归。输入本地 PDF 和区域框，或复核历史预览结果。"""
import argparse
from collections import Counter
import contextlib
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
from ocr.structure import norm  # noqa: E402

REFERENCE = json.loads(Path(__file__).with_name("reflow_reference.json").read_bytes())
PAGES = (4, 5, 6)  # PDF 页序，从 1 开始


def _has_number(blocks, center):
    x, y = center
    return sum(
        any(left <= x <= right and top <= y <= bottom for left, top, right, bottom in block["boxes"])
        for block in blocks if block["figure"] and block["text"] == "公式快照"
    ) == 1


def evaluate(rows, reference=REFERENCE):
    """所有固定页检查定位、缺字和缺页。标注页另核对标题、跨栏续句与编号中心。"""
    counts = Counter(dict.fromkeys([
        "pages", "empty", "missing_glyph", "blocks", "located", "annotated", "ordered_headings",
        "headings", "predicted_headings", "matched_headings", "joins", "joined", "numbers", "covered",
    ], 0))
    issues = {name: [] for name in ("empty", "missing_glyph", "headings", "split", "uncovered")}
    remaining = {f"{key}-{i}" for key in reference["documents"] for i in PAGES}
    for key, row in rows:
        if key not in remaining or row["page"] != int(key.split("-")[-1]) - 1:
            raise ValueError(f"页码不符、重复或不在固定集内 {key}")
        remaining.remove(key)
        blocks = row["blocks"]
        counts.update(pages=1, blocks=len(blocks), located=sum(bool(b["boxes"]) for b in blocks))
        if not any(b["text"].strip() and not b["figure"] for b in blocks):
            issues["empty"].append(key)
        if any("\ufffd" in b["text"] for b in blocks):
            issues["missing_glyph"].append(key)
        if key not in reference["pages"]:
            continue
        ref = reference["pages"][key]
        expected = list(map(norm, ref["heads"]))
        actual = [norm(b["text"]) for b in blocks if b["level"]]
        counts.update(annotated=1, headings=len(expected), predicted_headings=len(actual),
                      matched_headings=sum((Counter(expected) & Counter(actual)).values()))
        if actual != expected:
            issues["headings"].append(key)
        if ref["join"]:
            counts["joins"] += 1
            pair = "".join(map(norm, ref["join"]))
            if not any(pair in norm(b["text"]) for b in blocks if not b["figure"]):
                issues["split"].append(key)
        for label, center in ref["eq"].items():
            counts["numbers"] += 1
            if not _has_number(blocks, center):
                issues["uncovered"].append(f"{key}:{label}")
    if remaining:
        raise ValueError(f"固定集缺页 {sorted(remaining)}")
    counts.update(empty=len(issues["empty"]), missing_glyph=len(issues["missing_glyph"]),
                  ordered_headings=counts["annotated"] - len(issues["headings"]),
                  joined=counts["joins"] - len(issues["split"]), covered=counts["numbers"] - len(issues["uncovered"]))
    base = reference["baseline"]
    # 旧错修复不能抵消同类新错。定位按比例比较，段落合并后总块数会变化。
    regressions = {}
    for name, keys in issues.items():
        new = sorted(set(keys) - set(base.get(name, [])))
        if new:
            regressions[name] = new
    if counts["located"] * base["blocks"] < counts["blocks"] * base["located"]:
        regressions["location_rate"] = True
    return {"counts": dict(counts), "issues": issues, "regressions": regressions}


def _predict(worker, pdf, model):
    """仅向独立推理环境传入已存在的本地权重，避免自动下载或在主后端加载 ONNX。"""
    cmd = [worker, "-B", BACKEND / "ocr/layout_worker.py", pdf, ",".join(str(i - 1) for i in PAGES), model]
    run = subprocess.run(cmd, capture_output=True, timeout=300, encoding="utf-8", errors="replace",
                         env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    lines = [json.loads(line) for line in run.stdout.splitlines() if line.strip()]
    if run.returncode or not lines or not lines[-1].get("done"):
        raise ValueError(f"版面推理失败 {pdf.name} {lines[-1].get('error', '') if lines else run.stderr[-200:]}")
    return {row["page"]: row["regions"] for row in lines[:-1]}


def _read_regions(raw, key, pdf, index):
    item = json.loads((raw / f"{key}.raw.json").read_bytes())
    # 历史输出可能带有绝对路径。只核对文件名，始终从命令行指定的测试集打开文件。
    if item["page"] != index or item["path"].replace("\\", "/").split("/")[-1] != pdf.name:
        raise ValueError(f"区域文件与 PDF 不匹配 {key}")
    return item["regions"]


def _rows(args):
    for name, doc in REFERENCE["documents"].items():
        if args.parsed:
            for page in PAGES:
                key = f"{name}-{page}"
                row = json.loads((args.parsed / f"{key}.parsed.json").read_bytes())
                if row["key"] != key:
                    raise ValueError(f"历史预览文件与页码不符 {key}")
                yield key, row
            continue

        from ocr.layout_model import dedupe_regions
        from pipeline.reflow_preview import preview_page

        pdf = args.pdfs / doc["path"]
        if hashlib.sha256(pdf.read_bytes()).hexdigest() != doc["sha256"]:
            raise ValueError(f"PDF 与标注版本不一致 {doc['path']}")
        predicted = {} if args.raw else _predict(args.worker, pdf, args.model)
        for page in PAGES:
            key, index = f"{name}-{page}", page - 1
            raw = _read_regions(args.raw, key, pdf, index) if args.raw else predicted[index]
            if not raw:
                raise ValueError(f"缺少版面检测结果 {key}")
            yield key, preview_page(str(pdf), index, dedupe_regions(raw), render=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--parsed", type=Path, help="复核已有 *.parsed.json")
    inputs.add_argument("--pdfs", type=Path, help="固定公开论文的根目录，含 acl 和 other 子目录")
    parser.add_argument("--raw", type=Path, help="复用 *.raw.json 版面结果")
    parser.add_argument("--worker", type=Path, help="独立推理环境的 Python")
    parser.add_argument("--model", type=Path, help="本地 PP-DocLayoutV3 inference.onnx")
    parser.add_argument("--check", action="store_true", help="较基线退步时退出码为 1")
    args = parser.parse_args()
    if args.parsed or args.raw:
        if (args.parsed and args.raw) or args.worker or args.model:
            parser.error("请选择一种输入模式，详见 reflow_benchmark.md")
    elif not (args.worker and args.worker.is_file() and args.model and args.model.is_file()):
        parser.error("--pdfs 需要 --raw 或现有的 --worker 和 --model")
    try:
        with contextlib.redirect_stdout(None):
            report = evaluate(_rows(args))
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
        parser.error(str(error))
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return int(args.check and bool(report["regressions"]))


if __name__ == "__main__":
    sys.exit(main())
