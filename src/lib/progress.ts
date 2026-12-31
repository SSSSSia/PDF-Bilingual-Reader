import type { PageResult, TextBlock } from "../types";

/** 增量中的每个块是完整替换，未改动的页面、段落沿用原引用。 */
export function mergeProgress(
  pages: PageResult[],
  next: { pages?: PageResult[]; patches?: TextBlock[] },
): PageResult[] {
  if (next.pages) return next.pages;
  if (!next.patches?.length) return pages;
  const updates = new Map<number, Map<number, TextBlock>>();
  for (const b of next.patches) {
    if (!updates.has(b.page)) updates.set(b.page, new Map());
    updates.get(b.page)!.set(b.block_id, b);
  }
  return pages.map((p) => {
    const changes = updates.get(p.page);
    return changes
      ? { ...p, blocks: p.blocks.map((b) => changes.get(b.block_id) ?? b) }
      : p;
  });
}
