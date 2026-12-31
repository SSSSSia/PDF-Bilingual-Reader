"""离线备份 CLI。与桌面程序共用归档格式及校验，运行只需 Python 标准库。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from library_archive import MANIFEST, backup, main, restore

if __name__ == "__main__":
    main()
