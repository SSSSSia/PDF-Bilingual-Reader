/** 阅读位置：按文档 + 阅读形态记「锚点 + 锚点内比例」。
 *  会话快照里的 currentPage 从未被阅读器更新，且会话只在内存里，
 *  所以位置单独落 localStorage（关应用再开仍能回到原处）。 */

const STORAGE_KEY = "pdf-reader.readingPos";
const MAX_ENTRIES = 300;

export type ReadingAnchor = { anchor: string; ratio: number };

type Entry = ReadingAnchor & { t: number };

function normDoc(id: string): string {
  return id.replace(/[\\/]+/g, "/").toLowerCase();
}

/** slot 区分形态：双语对照 / 点击翻译 / 重排版左右 / 重排版紧跟，几何不同不能混用。 */
export function readingPosKey(docId: string, slot: string): string {
  return `${slot}::${normDoc(docId)}`;
}

function readMap(): Record<string, Entry> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Entry>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeMap(map: Record<string, Entry>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* 配额满或隐私模式：本会话内的滚动仍在，只是不落盘 */
  }
}

function usable(anchor: string): boolean {
  return /^[\w.-]+$/.test(anchor);
}

export function loadReadingPos(key: string): ReadingAnchor | null {
  const e = readMap()[key];
  if (!e || typeof e.anchor !== "string" || !Number.isFinite(e.ratio)) return null;
  if (!usable(e.anchor)) return null;
  return { anchor: e.anchor, ratio: Math.min(1, Math.max(0, e.ratio)) };
}

export function saveReadingPos(key: string, pos: ReadingAnchor): void {
  if (!usable(pos.anchor)) return;
  const map = readMap();
  map[key] = {
    anchor: pos.anchor,
    ratio: Math.min(1, Math.max(0, pos.ratio)),
    t: Date.now(),
  };
  const keys = Object.keys(map);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((a, b) => (map[a].t || 0) - (map[b].t || 0));
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete map[k];
  }
  writeMap(map);
}
