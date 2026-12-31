r"""版面检测 worker——只被随包 BabelDOC 运行时执行。

主后端 ocr.layout_model.LayoutProvider 以子进程启动本脚本：
    <babeldoc-runtime-python> layout_worker.py <pdf路径> <页号,页号,...> [本地 PP-DocLayoutV3 权重]

stdout 逐行 NDJSON（每行 flush，供主后端逐页流式消费）：
    {"page": 0, "regions": [{"label": "title", "conf": 0.91,
                             "bbox": [x0, y0, x1, y1]}, ...]}
    {"done": true}          全部请求页完成
    {"error": "..."}        致命错误（导入失败/打不开 PDF 等）

- 坐标为 PDF 点（2x 渲染推理后除回，与证据工具 layout_model_quality.py
  同参数：Matrix(2,2) + predict 默认 imgsz——决策证据即此口径采集）；
- 扫描页（文本层 < 120 字符）输出空 regions 不推理——与主后端
  textlayer.MIN_TEXT_CHARS 判定同口径，省一次推理；
- stderr 自由文本（onnx 权重下载进度等），主后端只转发不打断。

**严禁在主后端 venv import 本文件的依赖**（babeldoc/onnxruntime/numpy
三件套）——onnxruntime 曾在冻结环境触发打包段错误事故（
重构路线图 §4.1），这是它独立成 worker 脚本的原因。
"""
import hashlib
import json
import math
import sys

# PaddlePaddle/PP-DocLayoutV3_onnx，类别编号与该版本的 inference.yml 对齐。
ORDERED_REVISION = "46bbdf188bb0a772c08aed74882ce7e51a8f1ea6"
ORDERED_SHA256 = "45bf71750b00739a41fc209f132eb104a4d6b5bb29483c9078164d8b87cf28ba"
_ROLES = (
    "abstract", "algorithm", "aside_text", "chart", "content", "display_formula",
    "doc_title", "figure_title", "footer", "footer_image", "footnote", "formula_number",
    "header", "header_image", "image", "inline_formula", "number", "paragraph_title",
    "reference", "reference_content", "seal", "table", "text", "vertical_text", "vision_footnote",
)
_LABELS = {
    "doc_title": "title", "paragraph_title": "title", "text": "plain text",
    "image": "figure", "chart": "figure", "figure_title": "figure_caption",
    "header": "abandon", "footer": "abandon", "number": "abandon",
}


def ordered_regions(rows) -> list[dict]:
    """模型按置信度输出框。第七列是阅读顺序，保留原始语义类别供正文和目录复用。"""
    result = []
    for row in rows:
        if len(row) != 7 or not all(math.isfinite(v) for v in row):
            continue
        cls, score, x0, y0, x1, y1, order = row
        if not 0 <= cls < len(_ROLES) or x0 >= x1 or y0 >= y1 or order < 0:
            continue
        role = _ROLES[int(cls)]
        result.append({
            "label": _LABELS.get(role, role), "role": role, "order": int(order),
            "conf": round(float(score), 4),
            "bbox": [round(float(v), 1) for v in (x0, y0, x1, y1)],
        })
    return result


class OrderedLayout:
    """只加载明确提供的本地权重，不下载、不调用云服务。依赖限于独立运行时。"""

    def __init__(self, path: str):
        digest = hashlib.sha256()
        with open(path, "rb") as fp:
            for chunk in iter(lambda: fp.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != ORDERED_SHA256:
            raise ValueError("PP-DocLayoutV3 模型文件与预期版本不符")
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = 3
        self.session = ort.InferenceSession(
            path, sess_options=options, providers=["CPUExecutionProvider"]
        )

    def predict(self, rgb, width: float, height: float) -> list[dict]:
        import cv2
        import numpy as np

        resized = cv2.resize(rgb, (800, 800), interpolation=cv2.INTER_CUBIC)
        values = resized.astype(np.float32).transpose(2, 0, 1)[None, ...] / 255.
        boxes, = self.session.run(["fetch_name_0"], {
            "image": values,
            "im_shape": np.array([[800, 800]], dtype=np.float32),
            "scale_factor": np.array([[800 / height, 800 / width]], dtype=np.float32),
        })
        return ordered_regions(boxes[boxes[:, 1] >= .5])


def _emit(obj: dict) -> None:
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def main(argv: list[str]) -> int:
    if len(argv) not in (3, 4):
        _emit({"error": f"用法: layout_worker.py <pdf> <页号串> [本地权重]，收到 {len(argv) - 1} 个参数"})
        return 2
    pdf_path, pages_arg = argv[1], argv[2]
    ordered_path = argv[3] if len(argv) == 4 else None
    try:
        pages = sorted({int(p) for p in pages_arg.split(",") if p.strip()})
    except ValueError:
        _emit({"error": f"页号串非法: {pages_arg!r}"})
        return 2

    try:
        import numpy as np
        import pymupdf
        if not ordered_path:
            from babeldoc.docvision.doclayout import OnnxModel
    except Exception as e:  # noqa: BLE001 —— 运行时缺依赖必须结构化上报
        _emit({"error": f"依赖导入失败（babeldoc 运行时不完整？）: {e}"})
        return 3

    try:
        model = OrderedLayout(ordered_path) if ordered_path else OnnxModel.from_pretrained()
        doc = pymupdf.open(pdf_path)
    except Exception as e:  # noqa: BLE001
        _emit({"error": f"模型加载/PDF 打开失败: {e}"})
        return 4

    try:
        for pno in pages:
            if pno < 0 or pno >= len(doc):
                _emit({"page": pno, "regions": []})
                continue
            page = doc[pno]
            if page.rotation:
                page.set_rotation(0)  # 与 PDF 文字层共用未旋转的坐标
            if len(page.get_text("text").strip()) < 120:  # 扫描页不推理
                _emit({"page": pno, "regions": []})
                continue
            scale = min(2, 1800 / max(page.rect.width, page.rect.height, 1)) if ordered_path else 2
            pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
            img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(
                pix.height, pix.width, pix.n
            )
            if ordered_path:
                regions = model.predict(img, page.rect.width, page.rect.height)
                _emit({"page": pno, "regions": regions})
                continue
            r = model.predict(img[:, :, ::-1])[0]
            regions = []
            for box in r.boxes:
                name = r.names.get(box.cls)
                if not name:
                    continue
                x0, y0, x1, y1 = [v / 2 for v in box.xyxy]  # 还原 PDF 坐标
                regions.append(
                    {
                        "label": name,
                        "conf": round(float(box.conf), 4),
                        "bbox": [round(float(x0), 1), round(float(y0), 1),
                                 round(float(x1), 1), round(float(y1), 1)],
                    }
                )
            _emit({"page": pno, "regions": regions})
        _emit({"done": True})
        return 0
    except Exception as e:  # noqa: BLE001 —— 推理中途异常按致命处理
        _emit({"error": f"推理失败: {e}"})
        return 5
    finally:
        doc.close()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
