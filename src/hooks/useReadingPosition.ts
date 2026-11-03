import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  loadReadingPos,
  saveReadingPos,
  type ReadingAnchor,
} from "../lib/readingPosition";

/** 与测量共用同一留白，恢复后视口顶对齐上次记下的那一行。 */
const VIEW_PAD = 12;

function measure(el: HTMLElement): ReadingAnchor | null {
  const nodes = el.querySelectorAll<HTMLElement>("[data-read-anchor]");
  if (!nodes.length) return null;
  const viewTop = el.getBoundingClientRect().top + VIEW_PAD;
  let hit: HTMLElement | null = null;
  for (const n of nodes) {
    const r = n.getBoundingClientRect();
    if (r.height < 8) continue;
    hit = n;
    if (r.bottom > viewTop + 2) break;
  }
  if (!hit) return null;
  const r = hit.getBoundingClientRect();
  const anchor = hit.dataset.readAnchor;
  if (!anchor || r.height < 8) return null;
  const ratio = Math.min(1, Math.max(0, (viewTop - r.top) / r.height));
  return { anchor, ratio: Math.round(ratio * 1000) / 1000 };
}

function place(el: HTMLElement, pos: ReadingAnchor): boolean {
  const page = el.querySelector<HTMLElement>(
    `[data-read-anchor="${pos.anchor}"]`,
  );
  if (!page) return false;
  const box = page.getBoundingClientRect();
  if (box.height < 8) return false;
  const root = el.getBoundingClientRect();
  el.scrollTop = Math.max(
    0,
    el.scrollTop + (box.top - root.top) + pos.ratio * box.height - VIEW_PAD,
  );
  return true;
}

/**
 * 滚动容器记住阅读位置。
 * ready 必须在锚点已经有稳定高度之后才为 true——未栅格的 PDF 页高度为 0 时
 * 记下来的比例没有意义，恢复也会落在页顶。
 * 只在换文档或首次就绪时恢复一次，缩放不重放（比例在页内，缩放后仍指向同一处）。
 */
export function useReadingPosition(
  ref: RefObject<HTMLElement | null>,
  storageKey: string | null,
  ready: boolean,
): void {
  const restoredFor = useRef<string | null>(null);
  const seenKey = useRef<string | null>(null);
  const applying = useRef(false);
  const latest = useRef<ReadingAnchor | null>(null);

  // 绘制前恢复，避免先闪一帧页顶。换文档时先锁住 applying，
  // 否则 scrollTop=0 会让还没卸掉的滚动监听把「页顶」写进上一篇。
  useLayoutEffect(() => {
    const el = ref.current;
    if (!storageKey) return;
    if (seenKey.current !== storageKey) {
      applying.current = true;
      seenKey.current = storageKey;
      restoredFor.current = null;
      if (el) el.scrollTop = 0;
    }
    if (!el || !ready || restoredFor.current === storageKey) {
      applying.current = false;
      return;
    }
    const pos = loadReadingPos(storageKey);
    if (!pos) {
      restoredFor.current = storageKey;
      latest.current = null;
      applying.current = false;
      return;
    }
    applying.current = true;
    latest.current = pos;
    const ok = place(el, pos);
    if (ok) restoredFor.current = storageKey;
    let raf = 0;
    raf = requestAnimationFrame(() => {
      if (ok) place(el, pos);
      applying.current = false;
    });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      applying.current = false;
    };
  }, [ref, storageKey, ready]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !storageKey || !ready) return;
    latest.current = loadReadingPos(storageKey);
    let timer = 0;
    const persist = () => {
      const pos = latest.current;
      if (pos) saveReadingPos(storageKey, pos);
    };
    const onScroll = () => {
      if (applying.current) return;
      const pos = measure(el);
      if (pos) latest.current = pos;
      window.clearTimeout(timer);
      timer = window.setTimeout(persist, 150);
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") persist();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.clearTimeout(timer);
      persist();
      el.removeEventListener("scroll", onScroll);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [ref, storageKey, ready]);
}
