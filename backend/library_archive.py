"""文献库离线备份与恢复。关闭应用后运行，数据库、译文、批注均只在本地处理。"""

import argparse
import hashlib
import json
import os
import shutil
import stat
import sys
import tempfile
from pathlib import Path, PurePosixPath, PureWindowsPath
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile

MANIFEST = "library-backup.json"
INDEX = {"docs_index.json", "folders.json"}
DIRECTORIES = {"files", "notes", "cache"}
EXCLUDED = {"config", "settings", "log", "logs", "runtime", "credentials", "secrets", "keys", "api_key"}


def _allowed(name: str) -> bool:
    if name in INDEX:
        return True
    parts = name.split("/")
    if len(parts) < 2 or parts[0] not in DIRECTORIES:
        return False
    if any(part.split(".")[0].lower() in EXCLUDED for part in parts[1:]):
        return False
    ext = Path(name).suffix.lower()
    if parts[0] == "files":
        return ext == ".pdf"
    if parts[0] == "notes":
        return ext == ".json"
    return ext in {".json", ".png", ".jpg", ".jpeg", ".pdf"}


def _check_name(name: str) -> None:
    # 仅接受统一的 ZIP 相对路径，Windows 盘符、设备名、数据流及反斜杠均禁止。
    for part in name.split("/"):
        if (
            not part or part.startswith(".") or part.endswith((".", " "))
            or any(c in part for c in '\\:<>"|?*\x00')
            or PureWindowsPath(part).is_reserved()
        ):
            raise ValueError(f"无效归档路径 {name!r}")
    if not _allowed(name):
        raise ValueError(f"非文献库文件 {name!r}")


def _link(path: Path) -> bool:
    # Windows junction 也不可跟随。
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _files(root: Path):
    def fail(error):
        raise error

    for base, dirs, files in os.walk(root, onerror=fail):
        folder = Path(base)
        dirs[:] = [
            d for d in dirs if (folder != root or d in DIRECTORIES)
            and d.lower() not in EXCLUDED and not d.startswith(".") and not _link(folder / d)
        ]
        for filename in files:
            path = folder / filename
            name = path.relative_to(root).as_posix()
            if filename.startswith(".") or not _allowed(name) or _link(path) or not path.is_file():
                continue
            _check_name(name)
            yield name, path


def _check_json_fields(obj: dict) -> dict:
    # 正常的文献库记录不需要凭据。遇到意外混入的服务配置时拒绝生成归档。
    if any(k.lower() in {"api_key", "apikey", "access_token", "password"} for k in obj):
        raise ValueError("数据中存在疑似凭据字段")
    return obj


def _check_index(data) -> list:
    if not isinstance(data, list) or not all(isinstance(doc, dict) for doc in data):
        raise ValueError("docs_index.json 格式错误，应为文献记录列表")
    if any(not isinstance(doc.get("translation_versions") or [], list) for doc in data):
        raise ValueError("docs_index.json 的译文版本记录应为列表")
    return data


def _is_snapshot(data) -> bool:
    return isinstance(data, dict) and isinstance(data.get("pages"), list) and bool(data["pages"])


def _warn_missing(docs: list, source: str, available: set[str]) -> None:
    """按归档实际内容核对。历史外部文件不随库迁移，不访问索引指向的外部路径。"""
    root = PureWindowsPath(source) if PureWindowsPath(source).drive else PurePosixPath(source)
    for doc in docs:
        title = doc.get("title") or doc.get("doc_id") or "未命名文献"
        path = type(root)(str(doc.get("file_path") or ""))
        if path.is_relative_to(root / "files"):
            name = path.relative_to(root).as_posix()
            if name.casefold() not in available:
                print(f"警告：归档缺少「{title}」的库内原件 {name}", file=sys.stderr)
        versions = {
            v.get("id") for v in (doc.get("translation_versions") or [])
            if isinstance(v, dict) and isinstance(v.get("id"), str)
        }
        if isinstance(doc.get("active_version"), str):
            versions.add(doc["active_version"])
        for version in sorted(versions):
            # 与 pipeline.versions._snapshot_key 和 cache.file_cache.text_hash 保持一致。
            key = f"reading-snapshot:v1:{doc.get('pdf_hash', '')}:{version}"
            digest = hashlib.sha1(key.encode("utf-8") + b"\0").hexdigest()
            name = f"cache/{digest[:2]}/{digest}.json"
            if name not in available:
                print(f"警告：归档缺少「{title}」的译文版本快照 {version}（{name}）", file=sys.stderr)


def backup(data_dir: Path, archive: Path) -> int:
    root = data_dir.resolve(strict=True)
    if not root.is_dir() or not any((root / part).exists() for part in INDEX | DIRECTORIES):
        raise ValueError("未找到文献库，请检查 --data-dir")
    if archive.suffix.lower() != ".zip" or archive.resolve().is_relative_to(root):
        raise ValueError("请在文献库之外指定一个全新的 .zip 文件")
    archive.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    docs = []
    available = set()
    # 独占创建，出错时只清理本次创建的半成品。
    with archive.open("xb") as dest:
        try:
            with ZipFile(dest, "w", ZIP_DEFLATED, compresslevel=3) as z:
                z.writestr(MANIFEST, json.dumps({"format": 1, "root": str(root)}))
                for name, path in _files(root):
                    if path.suffix.lower() == ".json":
                        # 写入刚校验过的同一份数据，避免生成无法恢复的备份。
                        raw = path.read_bytes()
                        try:
                            data = json.loads(raw, object_hook=_check_json_fields)
                            if name == "docs_index.json":
                                docs = _check_index(data)
                            elif _is_snapshot(data):
                                available.add(name.casefold())
                        except ValueError as exc:
                            raise ValueError(f"{name} 不能备份，请检查文件。{exc}") from exc
                        z.writestr(name, raw)
                    else:
                        z.write(path, name)
                        if name.startswith("files/") and z.getinfo(name).file_size:
                            available.add(name.casefold())
                    count += 1
                if not count:
                    raise ValueError("文献库中没有可备份的文件")
        except BaseException:
            dest.close()
            archive.unlink(missing_ok=True)
            raise
    _warn_missing(docs, str(root), available)
    return count


def _relocate(value, source: str, target: Path):
    """索引与图表元数据用本机路径，正文里的 Markdown 图片链接用正斜杠。"""
    if isinstance(value, list):
        return [_relocate(item, source, target) for item in value]
    if isinstance(value, dict):
        return {k: _relocate(v, source, target) for k, v in value.items()}
    if isinstance(value, str):
        if value.startswith(source + "\\"):
            return str(target.joinpath(*value[len(source) + 1:].split("\\")))
        return value.replace(source.replace("\\", "/") + "/", target.as_posix() + "/")
    return value


def restore(data_dir: Path, archive: Path) -> int:
    if data_dir.is_symlink() or (data_dir.exists() and (
        _link(data_dir) or not data_dir.is_dir() or any(data_dir.iterdir())
    )):
        raise ValueError("恢复目标必须是不存在的目录或空目录")
    target = data_dir.resolve()
    with ZipFile(archive) as z:
        names = set()
        for info in z.infolist():
            name = info.orig_filename
            if name.casefold() in names or stat.S_ISLNK(info.external_attr >> 16):
                raise ValueError(f"重复文件或链接 {name!r}")
            names.add(name.casefold())
            if name != MANIFEST:
                _check_name(name)
        if MANIFEST not in z.namelist() or len(names) < 2:
            raise ValueError("归档缺少文献库清单或内容")
        meta = json.loads(z.read(MANIFEST))
        if (
            not isinstance(meta, dict) or meta.get("format") != 1
            or not isinstance(meta.get("root"), str) or not meta["root"]
        ):
            raise ValueError("无法识别的文献库备份格式")
        # 同盘暂存，校验所有 ZIP 条目和 JSON 后才向目标目录交付。
        docs = []
        available = set()
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=target.parent) as temp:
            staging = Path(temp)
            for info in z.infolist():
                if info.filename == MANIFEST:
                    continue
                path = staging / info.filename
                if not path.resolve().is_relative_to(staging):
                    raise ValueError("归档路径超出目标目录")
                path.parent.mkdir(parents=True, exist_ok=True)
                with z.open(info) as src, path.open("xb") as out:
                    if path.suffix.lower() == ".json":
                        data = json.load(src)
                        if info.filename == "docs_index.json":
                            docs = _check_index(data)
                        elif _is_snapshot(data):
                            available.add(info.filename.casefold())
                        if not info.filename.startswith("notes/"):
                            data = _relocate(data, meta["root"], target)
                        out.write(json.dumps(data, ensure_ascii=False).encode("utf-8"))
                    else:
                        shutil.copyfileobj(src, out)
                        if info.filename.startswith("files/") and info.file_size:
                            available.add(info.filename.casefold())
            _warn_missing(docs, meta["root"], available)
            # 一次目录重命名提交全部内容。Windows 不允许覆盖空目录，
            # 仅移除经复查仍为空的目标，提交失败则恢复空目录，方便重试。
            existed = target.exists()
            if target.is_symlink() or (existed and (
                _link(target) or not target.is_dir() or any(target.iterdir())
            )):
                raise ValueError("恢复目标已变化，请重新选择空目录")
            if existed and os.name == "nt":
                target.rmdir()
            try:
                staging.rename(target)
            except BaseException:
                if existed and not target.exists():
                    target.mkdir(exist_ok=True)
                raise
    return len(names) - 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("backup", "restore"))
    parser.add_argument("--data-dir", type=Path, required=True, help="备份源目录或恢复目标空目录")
    parser.add_argument("--archive", type=Path, required=True, help="本地 ZIP 路径")
    opts = parser.parse_args()
    try:
        action = backup if opts.command == "backup" else restore
        count = action(opts.data_dir, opts.archive)
    except (OSError, ValueError, BadZipFile, RuntimeError) as exc:
        parser.error(str(exc))
    print(f"已{'备份' if action == backup else '恢复'} {count} 个文件")


if __name__ == "__main__":
    main()
