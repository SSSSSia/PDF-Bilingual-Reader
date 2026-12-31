import { useCallback, useEffect, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { readingPage } from "./useReadingPosition";

type Size = { width: number; height: number };
type PageSize = Size & { pageNo: number };
type Layout = { pdf: PDFDocumentProxy; sizes: Size[] };
const BATCH = 8;

function updateSizes(layout: Layout | null, pdf: PDFDocumentProxy, pages: PageSize[]) {
  if (!layout || layout.pdf !== pdf) return layout;
  let next = layout.sizes;
  for (const { pageNo, width, height } of pages) {
    const old = next[pageNo - 1];
    if (!old || (old.width === width && old.height === height)) continue;
    if (next === layout.sizes) next = next.slice();
    next[pageNo - 1] = { width, height };
  }
  return next === layout.sizes ? layout : { pdf, sizes: next };
}

/**
 * 先取恢复页（新文档为首页）作全篇占位，随后后台小批量校正混合尺寸。
 * 跳页不依赖后台进度，可见页渲染时也会立即回报真实尺寸。
 */
export function usePdfPageBoxes(pdf: PDFDocumentProxy | null, key: string | null) {
  const [layout, setLayout] = useState<Layout | null>(null);
  const report = useCallback((pageNo: number, size: Size) => {
    const { width, height } = size;
    if (pdf) setLayout((old) => updateSizes(old, pdf, [{ pageNo, width, height }]));
  }, [pdf]);

  useEffect(() => {
    if (!pdf) {
      setLayout(null);
      return;
    }
    let cancelled = false;
    let timer = 0;
    const count = pdf.numPages;
    const first = Math.min(count, readingPage(key));
    const read = async (pageNo: number): Promise<PageSize | null> => {
      try {
        const page = await pdf.getPage(pageNo);
        const { width, height } = page.getViewport({ scale: 1 });
        if (width > 0 && height > 0) return { pageNo, width, height };
      } catch {
        // 坏页保留占位，进入视口后单页渲染组件负责提示和重试。
      }
      return null;
    };
    let cursor = 1;
    const batch = async () => {
      const pending: Promise<PageSize | null>[] = [];
      while (cursor <= count && pending.length < BATCH) {
        if (cursor !== first) pending.push(read(cursor));
        cursor++;
      }
      const pages = (await Promise.all(pending)).filter((p): p is PageSize => !!p);
      if (cancelled) return;
      setLayout((old) => updateSizes(old, pdf, pages));
      if (cursor <= count) timer = window.setTimeout(batch, 16);
    };
    void read(first).then((size) => {
      if (cancelled) return;
      const base = size ?? { width: 595, height: 842 };
      setLayout({ pdf, sizes: Array<Size>(count).fill(base) });
      if (count > 1) timer = window.setTimeout(batch, 32);
    });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pdf, key]);

  return { boxes: layout?.pdf === pdf ? layout.sizes : null, report };
}
