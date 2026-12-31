import type { TextBlock } from "../types";

export type Location = { page: number; blockId?: number };
let pending: (Location & { filePath: string; expires: number }) | undefined;

/** 文献库打开异步完成后，由对应文档的阅读器接收跳转。 */
export function requestReaderJump(filePath: string, page: number, blockId?: number) {
  pending = { filePath, page, blockId, expires: Date.now() + 30_000 };
}

export function takeJump(filePath: string) {
  const p = pending;
  pending = undefined;
  return p?.filePath === filePath && p.expires > Date.now() ? p : null;
}

let lastJump = 0;
export function jumpTo({page, blockId}: Location) {
  const root = document.querySelector<HTMLElement>("[data-reader-scroll]");
  if (!root || !Number.isInteger(page) || page < 0) return false;
  const target = blockId != null && root.querySelector<HTMLElement>(`[data-read-anchor="${page}-${blockId}"]`);
  if (blockId != null && !target) {
    // 仅存在于旧版的摘录或搜索结果，先展开该页保存的分段再定位。
    const reveal = root.querySelector<HTMLButtonElement>(`button[data-restore-page="${page}"]`);
    if (reveal) {
      reveal.click();
      requestAnimationFrame(() => { if (root.isConnected && !reveal.hasAttribute("data-restore-page")) jumpTo({page, blockId}); });
      return true;
    }
  }
  const el = target || root.querySelector<HTMLElement>(`[data-read-anchor="${page + 1}"], [data-read-anchor^="${page}-"]`);
  if (!el) return false;
  const jump = ++lastJump;
  let frames = 5;
  const scroll = () => {
    if (jump !== lastJump || !el.isConnected) return;
    root.scrollTop += el.getBoundingClientRect().top - root.getBoundingClientRect().top - 42;
    // 进入视口后各块先后从预估高度改为真实高度，需等几帧稳定。
    if (--frames > 0) requestAnimationFrame(scroll);
  };
  scroll();
  el.animate([{outline: "2px solid #3b82f6"}, {outline: "2px solid transparent"}], {duration: 1700});
  return true;
}

export function textBlocks(blocks: TextBlock[]) {
  return blocks.filter(b => b.original.trim() && !/^\s*!\[/.test(b.original)
    && (!b.formula_hint || b.math_mixed));
}

const headingPrefix = /^\s*(#{1,6})[ \t]+/;

/** 只对齐显示层级。译文、搜索索引与导出的原始 Markdown 均不改写。 */
export function translatedMarkdown(original: string, translated: string) {
  const heading = original.match(headingPrefix);
  const text = translated.trim();
  if (!heading || !text || text.includes("\n") || /^(?:\$\$|\\\[|!\[|\||```|~~~|>)/.test(text)) {
    return translated;
  }
  return heading[1] + " " + text.replace(headingPrefix, "");
}

export function outline(blocks: TextBlock[]) {
  return blocks.flatMap(b => {
    const match = (b.display_original || b.original).match(/^\s*(#{1,6})\s+(.+)/);
    return match ? [{ ...b, depth: match[1].length, label: match[2].replace(/\*\*/g, "") }] : [];
  });
}

export function findBlocks(blocks: TextBlock[], query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return blocks.flatMap(b => {
    for (const side of ["original", "translated"] as const) {
      const text = side === "original" ? b.display_original || b.original : b.translated ?? "";
      const pos = text.toLowerCase().indexOf(q);
      if (pos >= 0) {
        const start = Math.max(0, pos - 24);
        return [{ page: b.page, blockId: b.block_id, side,
          before: (start ? "…" : "") + text.slice(start, pos),
          match: text.slice(pos, pos + q.length),
          after: text.slice(pos + q.length, pos + q.length + 45) }];
      }
    }
    return [];
  });
}

export type Excerpt = { page: number; block_id: number; text: string };
export const MAX_EXCERPTS = 8;
const MAX_CHARS = 1600;

/** 与问答接口共用长度限制。截断时把命中位置放在窗口中间，省略标记也计入长度。 */
function excerpt(block: TextBlock, center: number): Excerpt {
  let text = block.original.trim();
  if (text.length > MAX_CHARS) {
    const size = MAX_CHARS - 2;
    let start = Math.max(0, Math.min(text.length - size, Math.round(center - size / 2)));
    let end = start + size;
    // 不从 UTF-16 代理对中间切开。
    if (/[\udc00-\udfff]/.test(text[start])) start++;
    if (/[\ud800-\udbff]/.test(text[end - 1])) end--;
    text = (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  }
  return { page: block.page, block_id: block.block_id, text };
}

function matchBlock(block: TextBlock, words: Set<string>) {
  const original = block.original.trim().toLowerCase();
  const translated = (block.translated ?? "").trim().toLowerCase();
  const direct: number[] = [];
  const mapped: number[] = [];
  for (const word of words) {
    const pos = original.indexOf(word);
    if (pos !== -1) {
      direct.push(pos + word.length / 2);
      continue;
    }
    const translatedPos = translated.indexOf(word);
    if (translatedPos !== -1) {
      // 只有译文命中时没有逐字对齐信息，按相对位置近似定位到原文。
      mapped.push((translatedPos + word.length / 2) / translated.length * original.length);
    }
  }
  const hits = direct.length ? direct : mapped;
  hits.sort((a, b) => a - b);
  return { block, score: direct.length + mapped.length, center: hits[hits.length >> 1] ?? 0 };
}

const stopWords = new Set(
  "an and are as at be by can did do does for from how in is it of on or that the this to was were what when where which why with".split(" "),
);

/** 本地自动匹配。没有相关证据时返回空列表，交给读者换关键词或手动选段。 */
export function excerptsFor(blocks: TextBlock[], question: string): Excerpt[] {
  const tokens = question.toLowerCase().replace(/为什么|怎么|如何|什么|哪些|是否|请问|这篇|文中/g, " ")
    .match(/[a-z0-9]{2,}|[\u3400-\u9fff]{2,}/g) ?? [];
  const words = new Set(tokens.flatMap(t => /^[\u3400-\u9fff]/.test(t)
    ? Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2))
    : stopWords.has(t) ? [] : [t]));
  if (!words.size) return [];
  return textBlocks(blocks).map(block => matchBlock(block, words))
    .filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score).slice(0, MAX_EXCERPTS)
    .map(hit => excerpt(hit.block, hit.center));
}

/** 手动挑选保留阅读顺序。空关键词允许逐页浏览，不会自动选中任何段落。 */
export function manualExcerpts(blocks: TextBlock[], query: string, page?: number): Excerpt[] {
  const q = query.trim().toLowerCase();
  const words = new Set([q]);
  return textBlocks(blocks).flatMap(block => {
    if (page != null && block.page !== page) return [];
    if (!q) return [excerpt(block, 0)];
    const hit = matchBlock(block, words);
    return hit.score ? [excerpt(block, hit.center)] : [];
  });
}
