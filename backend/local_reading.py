"""原文入库。路径和拖入文件共用校验流程，永不创建翻译任务。"""

import asyncio
import logging
import os
from pathlib import Path
import shutil
import tempfile
from typing import BinaryIO

import pymupdf
from fastapi import HTTPException

import docs_index
from cache.file_cache import file_hash
from library import library_dir


def _stage(source: str | BinaryIO, staged: Path) -> tuple[str, int]:
    if isinstance(source, str):
        if not os.path.isabs(source):
            raise HTTPException(400, "请使用本地 PDF 的完整路径")
        if not os.path.isfile(source):
            raise HTTPException(400, "找不到源文件，请重新选择 PDF")
        shutil.copyfile(source, staged)
        stamp = os.stat(source).st_mtime_ns
        os.utime(staged, ns=(stamp, stamp))
    else:
        with staged.open("wb") as f:
            shutil.copyfileobj(source, f, length=1024 * 1024)
    try:
        with pymupdf.open(staged) as pdf:
            if not pdf.is_pdf or not len(pdf):
                raise HTTPException(400, "请选择含有效页面的 PDF")
            if pdf.needs_pass:
                raise HTTPException(400, "PDF 需要密码，请先在本机解锁再添加")
            pdf.load_page(0)
            return file_hash(str(staged)), len(pdf)
    except (pymupdf.FileDataError, RuntimeError, ValueError, IndexError) as exc:
        raise HTTPException(400, "PDF 为空或文件损坏，无法打开") from exc


def _record(root, folder_id, name, digest, pages, staged, dest):
    """等耗时校验结束后再读取最新记录，避免覆盖刚完成的翻译、改名或移动。"""
    if folder_id and not any(f.get("folder_id") == folder_id for f in docs_index.load_folders(root)):
        raise HTTPException(409, "目标文件夹已不存在，请回文献库重新选择")
    try:
        records = docs_index.load_index(root, strict=True)
    except ValueError as exc:
        raise HTTPException(409, "文献库索引损坏，已停止添加以保护原有记录") from exc
    key = digest[:16]
    existing = next((d for d in records if d.get("doc_id") == key), None)
    if existing and existing.get("pdf_hash") not in (digest, None):
        raise HTTPException(409, "文献标识重复，请检查文献库")
    created = not dest.exists()
    if created:
        os.replace(staged, dest)
    try:
        if not existing:
            doc = {
                "doc_id": key,
                "pdf_hash": digest,
                "title": name,
                "status": "local",
                "folder_id": folder_id or None,
            }
        else:
            doc = dict(existing)
        # 同内容、同副本直接返回，不改变文献排序和已有版本。
        if doc.get("file_path") != str(dest) or doc.get("page_count") != pages or not existing:
            doc.update(
                file_path=str(dest), pdf_hash=digest, page_count=pages, file_mtime=int(dest.stat().st_mtime)
            )
            doc = docs_index.upsert_doc(root, doc)
        return {"doc": {**doc, "file_exists": True}, "existing": bool(existing)}
    except Exception:
        if created:
            dest.unlink(missing_ok=True)
        raise


async def store_local_pdf(root: str, source: str | BinaryIO, filename: str, folder_id: str | None):
    name = os.path.basename(filename.replace("\\", "/")).strip()
    if not name.lower().endswith(".pdf"):
        raise HTTPException(400, "请只选择 PDF 文件")
    try:
        directory = Path(library_dir(root)).resolve()
        with tempfile.TemporaryDirectory(dir=directory, prefix=".import-") as tmp:
            staged = Path(tmp) / "source.pdf"
            digest, pages = await asyncio.to_thread(_stage, source, staged)
            dest = directory / (digest + ".pdf")
            if dest.exists() and (
                not dest.is_file() or await asyncio.to_thread(file_hash, str(dest)) != digest
            ):
                raise HTTPException(409, "现有库内副本与源文件不一致，请先检查文献库")
            return _record(root, folder_id, name[:-4].strip() or "未命名文献", digest, pages, staged, dest)
    except OSError as exc:
        logging.exception("本地 PDF 入库失败")
        raise HTTPException(500, "无法保存本地文献，请检查文件权限和磁盘空间") from exc
