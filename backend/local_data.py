"""本机文件占用与翻译服务用量。只保存按服务、模型累计的计数。"""

import logging
import os
import sqlite3
import time
from contextlib import closing
from pathlib import Path

from fastapi import APIRouter, HTTPException

from cache.file_cache import service_id
from config import settings
from library_archive import _link

router = APIRouter(prefix="/api")
log = logging.getLogger("pdf-reader.usage")


def record_usage(config: dict, model: str, usage: dict | None) -> None:
    if not settings.data_dir:
        return
    amounts = [(usage or {}).get(k) for k in ("prompt_tokens", "completion_tokens")] if isinstance(usage, dict) else []
    known = len(amounts) == 2 and all(type(n) is int and 0 <= n < 2**60 for n in amounts)
    incoming, outgoing = amounts if known else (0, 0)
    try:
        with closing(sqlite3.connect(Path(settings.data_dir) / "usage.sqlite3", timeout=2)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS usage (
                service_id TEXT, model TEXT, requests INTEGER, input INTEGER,
                output INTEGER, missing INTEGER, PRIMARY KEY(service_id, model)
            )""")
            db.execute("""INSERT INTO usage VALUES (?, ?, 1, ?, ?, ?)
                ON CONFLICT(service_id, model) DO UPDATE SET
                requests=requests+1, input=input+excluded.input, output=output+excluded.output,
                missing=missing+excluded.missing""",
                (service_id(config), model, incoming, outgoing, int(not known)))
    except (OSError, sqlite3.Error, ValueError, OverflowError):
        # 统计失败不得触发重试，否则会为同一段再次付费。
        log.warning("翻译用量未能写入本地统计")


def _files(root: Path):
    if not root.is_dir() or _link(root):
        return
    for base, dirs, files in os.walk(root):
        folder = Path(base)
        dirs[:] = [name for name in dirs if not _link(folder / name)]
        for name in files:
            p = folder / name
            try:
                if not _link(p) and p.is_file():
                    yield p, p.stat()
            except FileNotFoundError:
                continue


def _expired(p: Path, stat: os.stat_result) -> bool:
    return p.suffix.lower() == ".tmp" and time.time() - stat.st_mtime > 86400


def cleanup(cache: Path) -> int:
    freed = 0
    for p, stat in _files(cache):
        if _expired(p, stat):
            try:
                p.unlink()
                freed += stat.st_size
            except FileNotFoundError:
                continue
    return freed


@router.get("/local-data")
def local_data():
    root = Path(settings.data_dir)
    usage = []
    db_file = root / "usage.sqlite3"
    if db_file.is_file():
        try:
            with closing(sqlite3.connect(db_file, timeout=2)) as db:
                db.row_factory = sqlite3.Row
                usage = [dict(row) for row in db.execute("SELECT * FROM usage ORDER BY requests DESC")]
        except sqlite3.Error as exc:
            raise HTTPException(503, "用量统计暂时不可读，请稍后刷新") from exc
    sizes = {"files": 0, "cache": 0, "notes": 0, "temporary": 0}
    for directory in ("files", "cache", "notes"):
        for path, stat in _files(root / directory):
            sizes[directory] += stat.st_size
            if directory == "cache" and _expired(path, stat):
                sizes["temporary"] += stat.st_size
    return {**sizes, "usage": usage, "current_service": service_id(settings.translate_config)}
