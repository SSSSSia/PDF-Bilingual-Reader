import { createContext, useMemo, useState } from "react";
import type { TextBlock } from "../types";
import { textBlocks } from "./readerNavigation";

export const IgnoredBlocks = createContext<ReadonlySet<string>>(new Set());

export function reviewScope(docId: string, version?: string) {
  return "reader:ignored:" + JSON.stringify([docId, version ?? null]);
}

// 同一位置的原文可能因重新提取而改变。仅保存位置和指纹，不复制论文正文。
export function ignoreId(block: TextBlock) {
  let hash = 2166136261;
  for (let i = 0; i < block.original.length; i++) {
    hash = Math.imul(hash ^ block.original.charCodeAt(i), 16777619);
  }
  return [block.page, block.block_id, block.original.length, hash].join(".");
}

export function keepOriginal(block: TextBlock, ignored: ReadonlySet<string>) {
  return !!block.keep_original || (ignored.size > 0 && ignored.has(ignoreId(block)));
}

export function summarizeTranslation(blocks: TextBlock[], ignored: ReadonlySet<string>) {
  const missing: TextBlock[] = [];
  const kept: TextBlock[] = [];
  let translated = 0;
  for (const block of textBlocks(blocks)) {
    if (block.translated?.trim()) translated++;
    else if (keepOriginal(block, ignored)) kept.push(block);
    else missing.push(block);
  }
  return { missing, kept, translated, total: translated + missing.length };
}

function loadIgnored(scope: string) {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(scope) ?? "[]");
    if (Array.isArray(ids)) return new Set<string>(ids.filter(id => typeof id === "string"));
  } catch { /* 浏览器可能禁用本地存储。 */ }
  return new Set<string>();
}

export function useTranslationReview(blocks: TextBlock[], docId: string, version?: string) {
  const scope = reviewScope(docId, version);
  const saved = useMemo(() => loadIgnored(scope), [scope]);
  const [changed, setChanged] = useState<{scope: string; ids: Set<string>; unsaved: boolean}>();
  const current = changed?.scope === scope ? changed : undefined;
  const ignored = current?.ids ?? saved;
  const summary = useMemo(() => summarizeTranslation(blocks, ignored), [blocks, ignored]);

  function setIgnored(rows: TextBlock[], ignore: boolean) {
    const ids = new Set(ignored);
    for (const row of rows) {
      if (row.keep_original) continue;
      if (ignore) ids.add(ignoreId(row));
      else ids.delete(ignoreId(row));
    }
    let unsaved = !docId;
    if (docId) {
      try {
        if (ids.size) localStorage.setItem(scope, JSON.stringify([...ids]));
        else localStorage.removeItem(scope);
      } catch { unsaved = true; }
    }
    setChanged({scope, ids, unsaved});
  }
  return {...summary, scope, ignored, setIgnored, unsaved: current?.unsaved};
}
