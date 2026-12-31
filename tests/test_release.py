"""在临时仓库验证发布文件选择和防误提交规则。"""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from scripts.check_git_files import MAX_SIZE, violations
from scripts.prepare_release import prepare_release


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        tauri = self.root / "src-tauri"
        self.bundle = tauri / "target/release/bundle"
        for kind in ("nsis", "msi"):
            (self.bundle / kind).mkdir(parents=True)
        config = {"productName": "测试阅读器", "version": "2.3.4"}
        (tauri / "tauri.conf.json").write_text(json.dumps(config), encoding="utf-8")
        (self.bundle / "nsis/测试阅读器_2.3.4_x64-setup.exe").write_bytes(b"exe")
        (self.bundle / "msi/测试阅读器_1.0.0_x64_zh-CN.msi").write_bytes(b"old")

    def test_only_current_build_and_checksums(self):
        (self.bundle / "msi/测试阅读器_2.3.4_x64_zh-CN.msi").write_bytes(b"msi")
        (self.bundle / "other.txt").write_text("ignore", encoding="utf-8")
        dest = prepare_release(self.root)
        expected = {"PDF-Bilingual-Reader_2.3.4_x64-setup.exe": b"exe",
                    "PDF-Bilingual-Reader_2.3.4_x64_zh-CN.msi": b"msi"}
        self.assertEqual({p.name for p in dest.iterdir()}, {*expected, "SHA256SUMS.txt"})
        lines = (dest / "SHA256SUMS.txt").read_text(encoding="ascii").splitlines()
        self.assertEqual(lines, [f"{hashlib.sha256(data).hexdigest()}  {name}"
                                 for name, data in expected.items()])
        for name, data in expected.items():
            self.assertEqual((dest / name).read_bytes(), data)
        with self.assertRaises(FileExistsError):
            prepare_release(self.root)

    def test_no_partial_release_or_fallback_to_old_msi(self):
        with self.assertRaises(ValueError):
            prepare_release(self.root)
        self.assertFalse((self.root / "build/release/v2.3.4").exists())

    def test_git_index_even_after_force_add(self):
        def git(*args):
            return subprocess.check_output(["git", *args], cwd=self.root)

        git("init", "-q")
        shutil.copyfile(Path(__file__).resolve().parents[1] / ".gitignore", self.root / ".gitignore")
        names = ["阅读器.exe", "setup.MSI", "a.exe.part1", "a.exe.002"]
        for name in names:
            (self.root / name).write_bytes(b"binary")
        (self.root / "normal file.py").write_bytes(b"")
        git("add", ".")
        self.assertEqual(list(violations(self.root)), [])
        with (self.root / "large data.bin").open("wb") as out:
            out.truncate(MAX_SIZE + 1)
        git("add", "-f", "--", *names, "large data.bin")
        errors = list(violations(self.root))
        self.assertEqual(len(errors), len(names) + 1)
        for name in [*names, "large data.bin"]:
            self.assertIn(name, "\n".join(errors))
