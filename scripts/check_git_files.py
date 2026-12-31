"""检查 Git 索引，也可在本地提交前运行。仅依赖 Python 和 Git。"""

import os
from pathlib import Path
import subprocess
import sys


MAX_SIZE = 10 * 1024 * 1024


def indexed_files(root, *options):
    data = subprocess.check_output(["git", "ls-files", "-z", *options], cwd=root)
    return (entry for entry in data.split(b"\0") if entry)


def violations(root):
    # 仅读取项目规则，不受开发者个人全局忽略配置影响。
    ignored = set(indexed_files(root, "-ci", "--exclude-from=.gitignore"))
    for record in indexed_files(root, "--format=%(objectsize) %(path)"):
        size, _, name = record.partition(b" ")
        if name in ignored:
            yield f"项目已忽略的文件被跟踪了 {os.fsdecode(name)!r}"
        elif size.isdigit() and int(size) > MAX_SIZE:
            yield f"超过 10 MiB 的文件 {os.fsdecode(name)!r} ({int(size)} bytes)"


if __name__ == "__main__":
    errors = list(violations(Path(__file__).resolve().parents[1]))
    if errors:
        print(*errors, sep="\n", file=sys.stderr)
        sys.exit("请从 Git 暂存区移除这些文件。安装包应作为 Release 附件发布。")
