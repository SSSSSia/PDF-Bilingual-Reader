import type { PDFDocumentLoadingTask } from "pdfjs-dist";
import { convertFileSrc } from "./bridge";
import { createThumbnailCache } from "./thumbnailCache";
// 与 usePdfThumbnails 同源：worker 作为本地资源打包（仅本地使用约束）
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

/**
 * 渲染 PDF 第一页为 dataURL。
 * 失败返回 null（调用方显示占位样式）；用完即销毁文档句柄，不驻留内存。
 */
async function renderFirstPage(
  filePath: string,
  maxSide: number,
): Promise<string | null> {
  let task: PDFDocumentLoadingTask | undefined;
  try {
    const pdfjsLib = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    task = pdfjsLib.getDocument({ url: convertFileSrc(filePath) });
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const { width, height } = page.getViewport({ scale: 1 });
    const scale = maxSide / Math.max(width, height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    await page.render({ canvas, viewport }).promise;
    return canvas.toDataURL("image/png");
  } catch (e) {
    console.warn("首页缩略图渲染失败:", filePath, e);
    return null;
  } finally {
    try {
      await task?.destroy();
    } catch {
      /* 忽略销毁异常 */
    }
  }
}

export const getThumbnail = createThumbnailCache(renderFirstPage);
