import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";

export type PageLayout = { scale: number; w: number; h: number; zoom: number };
export type ReportSize = (pageNo: number, size: { width: number; height: number }) => void;

type PageObserver = {
  io: IntersectionObserver;
  listeners: Map<Element, (near: boolean) => void>;
};
const observers = new WeakMap<Element, PageObserver>();

/** 每个滚动容器共享一个观察器，远页仅保留负责占位与跳页的外框。
 *  拖选跨页时先保留选区覆盖的文字层，直到收起选区方可回收。 */
export function usePageVisibility(keepSelection = false) {
  const holderRef = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = holderRef.current;
    const root = el?.closest("[data-reader-scroll]");
    if (!el || !root) return;
    let observer = observers.get(root);
    if (!observer) {
      const listeners: PageObserver["listeners"] = new Map();
      const io = new IntersectionObserver(
        (entries) => entries.forEach((e) => listeners.get(e.target)?.(e.isIntersecting)),
        { root, rootMargin: "600px 0px" },
      );
      observer = { io, listeners };
      observers.set(root, observer);
    }
    const { io, listeners } = observer;
    const release = () => {
      if (keepSelection) {
        const selection = document.getSelection();
        if (selection?.rangeCount && !selection.isCollapsed &&
            selection.getRangeAt(0).intersectsNode(el)) {
          document.addEventListener("selectionchange", release);
          return;
        }
      }
      document.removeEventListener("selectionchange", release);
      setNear(false);
    };
    listeners.set(el, (visible) => {
      if (!visible) return release();
      document.removeEventListener("selectionchange", release);
      setNear(true);
    });
    io.observe(el);
    return () => {
      document.removeEventListener("selectionchange", release);
      io.unobserve(el);
      listeners.delete(el);
      if (!listeners.size) {
        io.disconnect();
        observers.delete(root);
      }
    };
  }, [keepSelection]);
  return { holderRef, near };
}

/** 原版点击翻译，渲染与手势缩放分离。 */
export function useLazyPage(opts: {
  pdf: PDFDocumentProxy;
  pageNo: number;
  renderW: number;
  zoom: number;
  report: ReportSize;
}) {
  const { pdf, pageNo, renderW, zoom, report } = opts;
  const { holderRef, near } = usePageVisibility();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [layout, setLayout] = useState<PageLayout | null>(null);
  const [rotated, setRotated] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!near || !canvas || renderW <= 48) return;
    let cancelled = false;
    let task: { cancel(): void } | undefined;
    setFailed(false);
    (async () => {
      try {
        const page = await pdf.getPage(pageNo);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        report(pageNo, base);
        setRotated(page.rotate % 360 !== 0);
        const scale = ((renderW - 48) / base.width) * zoom;
        const viewport = page.getViewport({ scale: scale * (window.devicePixelRatio || 1) });
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const render = page.render({ canvas, viewport });
        task = render;
        await render.promise;
        if (!cancelled) {
          setLayout({ scale, w: scale * base.width, h: scale * base.height, zoom });
        }
      } catch (e) {
        if (cancelled) return;
        console.error(`原版渲染 p${pageNo} 失败:`, e);
        setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
      canvas.width = canvas.height = 0;
    };
  }, [near, pdf, pageNo, renderW, zoom, report, attempt]);

  return {
    holderRef, canvasRef, near, layout, rotated, failed,
    retry: () => retry((n) => n + 1),
  };
}
