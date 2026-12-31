"""把已经下载的官方 PP-DocLayoutV3 文件校验并复制到后端资源或数据目录。"""
import argparse
import hashlib
from pathlib import Path
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from ocr.layout_worker import ORDERED_REVISION, ORDERED_SHA256

FILES = {
    "inference.onnx": ORDERED_SHA256,
    "inference.yml": "506fcfac13b3b546ae40d7886b44126420f392adb694e3f8bb6a6286a1f90fdc",
    "LICENSE.txt": "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
}
NOTICE = f"""PP-DocLayoutV3_onnx by PaddlePaddle
https://huggingface.co/PaddlePaddle/PP-DocLayoutV3_onnx/tree/{ORDERED_REVISION}
Original unmodified inference.onnx and inference.yml.
SHA-256 (inference.onnx) {ORDERED_SHA256}
Apache License, Version 2.0. See LICENSE.txt.
https://www.apache.org/licenses/LICENSE-2.0.txt
"""


def prepare(source: Path, root: Path) -> Path:
    if not root.is_dir():
        raise FileNotFoundError(f"目标根目录不存在 {root}")
    destination = root / "models" / "PP-DocLayoutV3"
    with tempfile.TemporaryDirectory(dir=root) as scratch:
        temp = Path(scratch)
        for name, expected in FILES.items():
            path = temp / name
            shutil.copyfile(source / name, path)
            with path.open("rb") as f:
                actual = hashlib.file_digest(f, "sha256").hexdigest()
            if actual != expected:
                raise ValueError(f"{name} 校验失败，未替换目标文件。请确认模型版本和文件换行符")
        (temp / "NOTICE.txt").write_text(NOTICE, encoding="utf-8")
        destination.mkdir(parents=True, exist_ok=True)
        for name in ("LICENSE.txt", "NOTICE.txt", "inference.yml", "inference.onnx"):
            (temp / name).replace(destination / name)
    return destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="包含 inference.onnx、inference.yml 和 LICENSE.txt")
    parser.add_argument("root", type=Path, help="pdf-backend-od 或本地数据目录")
    args = parser.parse_args()
    print(prepare(args.source, args.root))
