import { useEffect, useMemo, useState } from "react";
import { searchLibrary, type LibraryHit } from "../lib/bridge";
import type { DocMeta } from "../types";

/** 仅在用户提交全文检索时挂载，修改关键词或关闭即取消旧请求。 */
export default function LibraryResults({ query, docs, busy, onOpen, onClose }: {
  query: string;
  docs: DocMeta[];
  busy: boolean;
  onOpen: (doc: DocMeta, hit: LibraryHit) => void;
  onClose: () => void;
}) {
  const [results, setResults] = useState<LibraryHit[] | null>(null);
  const [error, setError] = useState("");
  const byId = useMemo(() => new Map(docs.map((d) => [d.doc_id, d])), [docs]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void searchLibrary(query, signal)
      .then((hits) => { if (!signal.aborted) setResults(hits); })
      .catch((e) => { if (!signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [query]);
  const hits = results?.filter((hit) => byId.has(hit.doc_id));
  return (
    <section className="card mt-4 px-4 py-3 text-sm" aria-label="全库正文检索">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-slate-500 dark:text-slate-400">
          {error || (!hits ? "正在搜索本地正文…" : hits.length
            ? `全库正文 · 显示 ${hits.length} 处匹配，每篇最多 5 处，共限 100 处`
            : "已缓存的重排版原文和译文中没有匹配内容")}
        </p>
        <button className="text-blue-600 hover:underline dark:text-blue-400" onClick={onClose}>
          返回标题搜索
        </button>
      </div>
      <ul className="divide-y divide-slate-200 dark:divide-slate-700">
        {hits?.map((hit, index) => {
          const doc = byId.get(hit.doc_id)!;
          return (
            <li key={index}>
              <button
                className="group block w-full rounded-lg px-2 py-3 text-left hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-wait dark:hover:bg-slate-800"
                onClick={() => onOpen(doc, hit)}
                disabled={busy}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-slate-900 group-hover:text-blue-600 dark:text-slate-100 dark:group-hover:text-blue-400">{doc.title}</span>
                  <span className="shrink-0 text-xs text-blue-600 dark:text-blue-400">第 {hit.page + 1} 页 →</span>
                </span>
                <span className="mt-1 block break-words text-slate-600 dark:text-slate-300">
                  <Snippet text={hit.snippet} query={query} />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Snippet({ text, query }: { text: string; query: string }) {
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark className="rounded-sm bg-amber-200 text-slate-900">{text.slice(i, i + query.length)}</mark>{text.slice(i + query.length)}</>;
}
