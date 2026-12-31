"""只收集当前 Tauri 版本的 Windows 安装包。此脚本不联网、不发布。"""

import hashlib
import json
from pathlib import Path
import re
import shutil
import tempfile


def prepare_release(root):
    tauri = root / "src-tauri"
    config = json.loads((tauri / "tauri.conf.json").read_text(encoding="utf-8"))
    version = config["version"]
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError(f"无效的正式版版本号 {version!r}")
    bundle = tauri / "target" / "release" / "bundle"
    dest = root / "build" / "release" / f"v{version}"
    if dest.exists():
        raise FileExistsError(f"请先检查已有产物，未覆盖 {dest}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    sums = []
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        stage = Path(temp) / "assets"
        stage.mkdir()
        for directory, suffix in (("nsis", "x64-setup.exe"), ("msi", "x64_zh-CN.msi")):
            name = f"{config['productName']}_{version}_{suffix}"
            if Path(name).name != name:
                raise ValueError("安装包文件名不能包含路径")
            source = bundle / directory / name
            if not source.is_file() or source.is_symlink() or not source.stat().st_size:
                raise ValueError(f"缺少有效安装包 {source}")
            target = stage / f"PDF-Bilingual-Reader_{version}_{suffix}"
            digest = hashlib.sha256()
            with source.open("rb") as src, target.open("xb") as out:
                while chunk := src.read(1024 * 1024):
                    digest.update(chunk)
                    out.write(chunk)
            sums.append(f"{digest.hexdigest()}  {target.name}\n")
        (stage / "SHA256SUMS.txt").write_bytes("".join(sums).encode("ascii"))
        stage.rename(dest)
    return dest


if __name__ == "__main__":
    print(prepare_release(Path(__file__).resolve().parents[1]))
