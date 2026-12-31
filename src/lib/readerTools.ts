import type { Note } from "./bridge";

export interface TextAnchor { x: number; top: number; bottom: number }

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

// 给浮层留出安全边距。空间不足时，选取原文上下空间较大的一边。
export function placeTools(anchor: TextAnchor, w: number, h: number, vw: number, vh: number,
  reader?: Pick<DOMRect,"left" | "top" | "right" | "bottom">) {
  const left = reader && reader.right - reader.left >= w + 16 ? reader.left : 0;
  const top = reader && reader.bottom - reader.top >= h + 16 ? reader.top : 0;
  const right = Math.min(vw,reader?.right ?? vw);
  const bottom = Math.min(vh,reader?.bottom ?? vh);
  const above = anchor.top - h - 10;
  const below = anchor.bottom + 10;
  const preferAbove = above >= top + 8 || (below + h > bottom - 8 && anchor.top - top > bottom - anchor.bottom);
  return {
    left: clamp(Math.round(anchor.x - w / 2), left + 8, right - w - 8),
    top: clamp(Math.round(preferAbove ? above : below), top + 8, bottom - h - 8),
  };
}

export function panelWidth(viewport: number, preferred?: number) {
  const auto = clamp(Math.round(viewport * 0.29), 298, 354);
  const max = viewport < 820 ? Math.min(420, viewport - 36) : Math.min(460, Math.round(viewport * 0.39));
  return Math.min(max, Math.max(282, Number.isFinite(preferred) ? Math.round(preferred!) : auto));
}

export const colors = {yellow:"黄", green:"绿", blue:"蓝", pink:"粉"};
export const palette = Object.keys(colors) as Note["color"][];

export function filterNotes(notes: Note[], query: string, color: Note["color"] | "all") {
  const key = query.trim().toLowerCase();
  return notes.filter(n => (color === "all" || n.color === color) &&
    (!key || n.quote.toLowerCase().includes(key) || n.text.toLowerCase().includes(key)));
}
