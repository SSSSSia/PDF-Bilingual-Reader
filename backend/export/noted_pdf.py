"""把已保存的高亮和笔记写入独立 PDF。源文件始终以只读方式打开。"""
from collections import defaultdict
import logging
from pathlib import Path
import tempfile

from fastapi import HTTPException
from fastapi.responses import FileResponse
import pymupdf
from starlette.background import BackgroundTask

from cache.file_cache import file_hash


_INKS = {
    "yellow": (1, .82, .16),
    "green": (.28, .82, .49),
    "blue": (.30, .63, 1),
    "pink": (1, .46, .63),
}


def _rect(page, box):
    # 显示时按旋转后的裁切页归一化，PDF 批注使用未旋转的裁切页坐标。
    x, y, r, b = box
    w, h = page.rect.width, page.rect.height
    return pymupdf.Rect(x*w, y*h, r*w, b*h) * page.derotation_matrix


def _annotate(pdf, notes):
    by_page = defaultdict(list)
    for note in notes:
        if not note.parts:
            by_page[note.page].append((note, [], note.quote))
            continue
        groups = defaultdict(list)
        for part in note.parts:
            groups[part.page].append(part)
        for number, parts in groups.items():
            # 只标出已核对到原页的字形。译文和位置缺失的部分放页边便签。
            boxes = [box for p in parts for box in p.boxes] if note.side != "translated" else []
            unplaced = [p.quote for p in parts if note.side == "translated" or not p.boxes]
            by_page[number].append((note, boxes, "\n".join(unplaced)))
    if any(n < 0 or n >= len(pdf) for n in by_page):
        raise HTTPException(409, "部分批注的页码超出原文范围，请先核对文献")
    highlighted, comments = 0, 0
    for number, entries in by_page.items():
        page = pdf[number]
        visible = page.rect
        slots = max(1, int((visible.height - 24) // 24))
        margin = 0
        for note, boxes, unplaced in entries:
            if boxes:
                annotation = page.add_highlight_annot([_rect(page, box) for box in boxes])
                annotation.set_colors(stroke=_INKS[note.color])
                annotation.set_info(title="PDF 双语阅读器", content=note.text)
                annotation.update()
                highlighted += 1
            if unplaced:
                side = "译文" if note.side == "translated" else "摘录"
                text = f"{side} · {unplaced}"
                if note.text:
                    text += "\n\n" + note.text
                # 按可见页的左上角开始排列。位置未知时不推断某个相同词。
                x = min(visible.width*.85, 6+24*(margin // slots))
                y = min(visible.height*.85, 6+24*(margin % slots))
                point = pymupdf.Point(x, y) * page.derotation_matrix
                annotation = page.add_text_annot(point, text, icon="Comment")
                annotation.set_info(title="PDF 双语阅读器")
                annotation.set_colors(stroke=_INKS[note.color])
                annotation.update()
                margin += 1
                comments += 1
    return highlighted, comments


def annotated_pdf_response(doc, notes):
    # Windows 的 TemporaryFile 持有独占句柄，MuPDF 需要独立打开输出路径。
    folder = tempfile.TemporaryDirectory(prefix="pdf-notes-")
    output = Path(folder.name) / "reading-notes.pdf"
    try:
        path = doc["file_path"]
        if doc.get("pdf_hash") and file_hash(path) != doc["pdf_hash"]:
            raise HTTPException(409, "库内 PDF 已变化，请先核对文献，避免标错位置")
        with pymupdf.open(path) as pdf:
            if not pdf.is_pdf or pdf.needs_pass:
                raise HTTPException(422, "无法读取 PDF，请确认原文完整且已解锁")
            highlighted, comments = _annotate(pdf, notes)
            pdf.save(output, deflate=True, encryption=pymupdf.PDF_ENCRYPT_KEEP)
        if not output.stat().st_size:
            raise OSError("未生成 PDF")
        return FileResponse(
            output, media_type="application/pdf", background=BackgroundTask(folder.cleanup),
            headers={
                "Content-Disposition": 'attachment; filename="reading-notes.pdf"',
                "Cache-Control": "no-store",
                "X-Note-Highlights": str(highlighted),
                "X-Note-Comments": str(comments),
            },
        )
    except HTTPException:
        folder.cleanup()
        raise
    except Exception as exc:
        folder.cleanup()
        logging.exception("导出批注 PDF 失败 doc_id=%s", doc.get("doc_id"))
        raise HTTPException(422, "无法生成批注副本，原 PDF 未更改，请检查原文和磁盘空间") from exc
