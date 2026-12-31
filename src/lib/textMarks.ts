import { useEffect } from "react";
import type { Note } from "./bridge";
import { readerAnchors } from "./studyMarks";
import { pagePainter } from "./pageInk";
import "./textMarks.css";

type SelectionAnchor = Pick<Note, "page" | "blockId" | "quote" | "start" | "end" | "side">;
const rowSelector = "[data-read-anchor]";
const bodySelector = "[data-read-side] .prose, .textLayer";

function element(node: Node) {
  return node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
}

function sideOf(body: Element) {
  return body.closest<HTMLElement>("[data-read-side]")?.dataset.readSide ?? "pdf";
}

/** 按渲染后的 UTF-16 偏移定位，Markdown 标记和段落操作按钮不算入偏移。 */
export function locateSelection(range: Range): SelectionAnchor | null {
  if (range.collapsed) return null;
  const first = element(range.startContainer);
  const last = element(range.endContainer);
  const reader = first?.closest("[data-reader-scroll]");
  if (!reader || reader !== last?.closest("[data-reader-scroll]")) return null;
  const key = first?.closest<HTMLElement>(rowSelector)?.dataset.readAnchor;
  if (!key || !/^(?:[1-9]\d*|\d+-\d+)$/.test(key)) return null;
  const [page, blockId] = key.split("-").map(Number);
  const raw = range.toString();
  const selection = document.getSelection();
  // Selection 会跳过 PDF 中不可选的残留层，并保留用户复制时的段落换行。
  const visible = selection?.rangeCount && selection.getRangeAt(0) === range ? selection.toString() : raw;
  const quote = visible.trim().slice(0, 6000).replace(/[\ud800-\udbff]$/, "");
  if (!quote) return null;
  const anchor = { page: blockId == null ? page - 1 : page, blockId, quote };
  const body = first?.closest(bodySelector);
  if (!body || body !== last?.closest(bodySelector)) return anchor;
  const side = sideOf(body);
  if (side !== "original" && side !== "translated" && side !== "pdf") return anchor;
  if (!raw.trimStart().startsWith(quote)) return anchor;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(body);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length + raw.length - raw.trimStart().length;
  return { ...anchor, start, end: start + quote.length, side };
}

/** 内容发生变化或旧批注只有段落位置时，保留侧标，避免涂到其他同名词。 */
export function rangeForNote(body: Element, note: SelectionAnchor): Range | null {
  const { start, end, quote, side } = note;
  if (start == null || end == null || start < 0 || end <= start ||
      end - start !== quote.length || side !== sideOf(body)) return null;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node as Text).data.length;
    if (offset <= start && start < next) range.setStart(node, start - offset);
    if (end <= next) {
      range.setEnd(node, end - offset);
      return range.toString() === quote ? range : null;
    }
    offset = next;
  }
  return null;
}

/** 仅维护当前阅读器的原生高亮。文本层回收或单段重译后只重新定位对应锚点。 */
export function useTextMarks(notes: Note[], mode: string) {
  useEffect(() => {
    if (!notes.length) return;
    const registry = typeof Highlight !== "undefined" && typeof CSS !== "undefined" ? CSS.highlights : null;
    const colors = new Map<Note["color"], Highlight>();
    const byRow = readerAnchors(notes,mode);

    const active = new Map<HTMLElement, Map<Range, Highlight>>();
    const clearRow = (row: HTMLElement) => {
      active.get(row)?.forEach((paint, range) => paint.delete(range));
      active.delete(row);
      row.querySelector("[data-reader-ink]")?.replaceChildren();
      delete row.dataset.markFallback;
    };
    const paintRow = (row: HTMLElement) => {
      clearRow(row);
      const group = byRow.get(row.dataset.readAnchor ?? "");
      if (!group || !row.isConnected || !row.closest("[data-reader-scroll]")) return;
      const ranges = new Map<Range, Highlight>();
      const bodies = Array.from(row.querySelectorAll(bodySelector));
      const paintPage = group.some(n=>n.parts?.length) ? pagePainter(row) : undefined;
      for (const note of group) {
        if (paintPage?.(note)) continue;
        const body = registry && bodies.find(b => sideOf(b) === note.side);
        const range = body && rangeForNote(body, note);
        if (!range || !registry) {
          row.dataset.markFallback ??= note.color;
          continue;
        }
        let paint = colors.get(note.color);
        if (!paint) {
          paint = new Highlight();
          colors.set(note.color, paint);
          registry.set("reader-" + note.color, paint);
        }
        paint.add(range);
        ranges.set(range, paint);
      }
      active.set(row, ranges);
    };

    const touched = new Set<HTMLElement>();
    const collect = (node: Node) => {
      if (!(node instanceof HTMLElement)) return;
      if (node.matches(rowSelector)) touched.add(node);
      else node.querySelectorAll<HTMLElement>(rowSelector).forEach(row => touched.add(row));
    };
    const observer = new MutationObserver(changes => {
      for (const change of changes) {
        const parent = element(change.target);
        const row = parent?.closest<HTMLElement>(rowSelector);
        if (row) {
          if (byRow.has(row.dataset.readAnchor ?? "") && !parent?.closest(".selBars,[data-reader-ink]")) touched.add(row);
        } else {
          change.addedNodes.forEach(collect);
          change.removedNodes.forEach(collect);
        }
      }
      touched.forEach(paintRow);
      touched.clear();
    });
    // 首次加载对照 PDF 时滚动容器可能尚未挂载。
    observer.observe(document.body, { childList: true, characterData: true, subtree: true,
      attributes:true, attributeFilter:["data-ready"] });
    document.querySelectorAll<HTMLElement>("[data-reader-scroll] [data-read-anchor]").forEach(row => {
      if (byRow.has(row.dataset.readAnchor ?? "")) paintRow(row);
    });
    return () => {
      observer.disconnect();
      active.forEach((_, row) => clearRow(row));
      colors.forEach((_, color) => registry?.delete("reader-" + color));
    };
  }, [notes, mode]);
}
