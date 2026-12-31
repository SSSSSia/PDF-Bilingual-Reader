import { useLayoutEffect, useRef, type RefObject } from "react";
import {
  loadReadingPos,
  readingPosKey,
  saveReadingPos,
  type ReadingAnchor,
} from "../lib/readingPosition";

// 与工具栏跳页的上边距一致，避免目标页前的空隙被记入上一页。
const VIEW_PAD = 42;

// PDF 以 1 开始，重排锚点为从 0 开始的 page-block_id。
// 保留各模式的精确锚点，跨模式仅共享页码，避免把段内比例误用作页内比例。
function pageOf(anchor: string) {
  const [page, block] = anchor.split("-", 2);
  return Number(page) + (block === undefined ? 0 : 1);
}

function sharedKey(key: string) {
  const separator = key.indexOf("::");
  return separator < 0 ? null : "last-page" + key.slice(separator);
}

export function readingPage(key: string | null): number {
  if (!key) return 1;
  const shared = sharedKey(key);
  const pos = (shared && loadReadingPos(shared)) || loadReadingPos(key);
  const page = pos && pageOf(pos.anchor);
  return page && Number.isInteger(page) && page > 0 ? page : 1;
}

function measure(el: HTMLElement): ReadingAnchor | null {
  const nodes = el.querySelectorAll<HTMLElement>("[data-read-anchor]");
  if (!nodes.length) return null;
  const viewTop = el.getBoundingClientRect().top + VIEW_PAD;
  // 页、段均按阅读顺序纵向排列。只测对数个矩形，避免滚到底部逐块触发布局。
  let lo = 0;
  let hi = nodes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (nodes[mid].getBoundingClientRect().bottom > viewTop + 2) hi = mid;
    else lo = mid + 1;
  }
  const hit = nodes[lo];
  const r = hit.getBoundingClientRect();
  const anchor = hit.dataset.readAnchor;
  if (!anchor || r.height < 8) return null;
  const ratio = Math.min(1, Math.max(0, (viewTop - r.top) / r.height));
  return { anchor, ratio: Math.round(ratio * 1000) / 1000 };
}

/** 预览优先跟随视口。对照文档的引导页没有滚动容器，回退到上次阅读页。 */
export function visibleReadingPage(path: string | null) {
  const root = document.querySelector<HTMLElement>("[data-reader-scroll]");
  const pos = root && measure(root);
  return pos ? pageOf(pos.anchor) : readingPage(path ? readingPosKey(path, "last-page") : null);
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

function restore(el: HTMLElement, key: string) {
  const saved = loadReadingPos(key);
  const page = readingPage(key);
  if (saved && pageOf(saved.anchor) === page && place(el, saved)) return saved;
  const first = el.querySelector<HTMLElement>(
    `[data-read-anchor="${page}"], [data-read-anchor^="${page - 1}-"]`,
  );
  const anchor = first?.dataset.readAnchor;
  if (!anchor || page === 1) {
    el.scrollTop = 0;
    return null;
  }
  const pos = { anchor, ratio: 0 };
  return place(el, pos) ? pos : null;
}

/** 在同一次布局 effect 中保存和恢复，保证换页签时旧监听先把旧文档写完。 */
export function useReadingPosition(
  ref: RefObject<HTMLElement | null>,
  storageKey: string | null,
  ready: boolean,
  pageBoxes?: readonly unknown[] | null,
  pageScale?: number,
): void {
  const reposition = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !storageKey || !ready) return;
    let latest = restore(el, storageKey);
    let appliedTop = el.scrollTop;
    let dirty = false;
    let timer = 0;
    const persist = () => {
      if (!latest || !dirty) return;
      saveReadingPos(storageKey, latest);
      const key = sharedKey(storageKey);
      const page = pageOf(latest.anchor);
      if (key && Number.isInteger(page) && page > 0)
        saveReadingPos(key, { anchor: String(page), ratio: 0 });
      dirty = false;
    };
    const onScroll = () => {
      if (el.scrollTop === appliedTop) return;
      appliedTop = el.scrollTop;
      const pos = measure(el);
      if (!pos) return;
      latest = pos;
      dirty = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(persist, 150);
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") persist();
    };
    // 后台修正页高、打开侧栏或缩放 PDF 时，保持视口内的阅读锚点。
    reposition.current = () => {
      if (latest && place(el, latest)) appliedTop = el.scrollTop;
    };
    // 重排正文的 content-visibility 占位会在首帧后被真实段落高度替换。
    const frame = latest ? requestAnimationFrame(() => {
      if (!dirty && el.scrollTop === appliedTop) reposition.current?.();
    }) : 0;
    el.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("visibilitychange", onHide);
    return () => {
      reposition.current = null;
      if (frame) cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      persist();
      el.removeEventListener("scroll", onScroll);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [ref, storageKey, ready]);

  useLayoutEffect(() => {
    if (pageBoxes) reposition.current?.();
  }, [pageBoxes, pageScale]);
}
