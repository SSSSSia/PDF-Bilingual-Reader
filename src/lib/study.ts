import { loadReadingPos, readingPosKey, saveReadingPos } from "./readingPosition";

export type StudyPosition = { page: number; index: number };

/** 页码从 1 起，段落序号从 0 起。与原版阅读器的滚动位置独立。 */
export function readStudyPosition(docId: string, count: number): StudyPosition | null {
  const pos = loadReadingPos(readingPosKey(docId, "study"));
  if (!pos || !/^\d+-\d+$/.test(pos.anchor)) return null;
  const [page, index] = pos.anchor.split("-").map(Number);
  if (!Number.isSafeInteger(page) || page < 1 || (count > 0 && page > count)
      || !Number.isSafeInteger(index)) return null;
  return {page, index};
}

export function saveStudyPosition(docId: string, page: number, index: number) {
  saveReadingPos(readingPosKey(docId, "study"), {anchor: `${page}-${index}`, ratio: 0});
}

/** 坐标已经按 PDF 旋转方向归一化。用源图实际尺寸向外取整，保留公式的边缘笔画。 */
export function sourceCrop(box: readonly number[] | undefined, w: number, h: number) {
  if (!box || box.length !== 4 || !box.every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const [l,t,r,b] = box;
  if (l >= r || t >= b) return null;
  const x = Math.max(0, Math.floor(l*w));
  const y = Math.max(0, Math.floor(t*h));
  const width = Math.min(w, Math.ceil(r*w)) - x;
  const height = Math.min(h, Math.ceil(b*h)) - y;
  return width > 0 && height > 0 ? {x, y, width, height} : null;
}

export function studyRequest(value: string) {
  const text = value.trim();
  return text && Array.from(text).length <= 2000 ? text : null;
}
