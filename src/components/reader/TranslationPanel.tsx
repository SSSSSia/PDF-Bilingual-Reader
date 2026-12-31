import { useContext, useEffect, useRef, useState } from "react";
import { usePdfStore } from "../../stores/pdfStore";
import { useLibraryStore } from "../../stores/libraryStore";
import { useUiStore } from "../../stores/uiStore";
import { openDoc } from "../../lib/bridge";
import type { useTranslationReview } from "../../lib/translationReview";
import { ReaderAccessContext, translationTarget } from "../../lib/readerVersion";
import type { DocMeta, TextBlock } from "../../types";
import type { PanelProps } from "../ReaderWorkspace";
import ConfirmDialog from "../common/ConfirmDialog";

function reflowLabel(value?: string) {
  if (!value) return "旧版重排";
  const version = /^text-layer-(v\d+)$/.exec(value)?.[1];
  return version ? `新版重排 ${version}` : "新版重排";
}

type Props = Pick<PanelProps, "go"> & {
  doc?: DocMeta;
  show: boolean;
  review: ReturnType<typeof useTranslationReview>;
};

export default function TranslationPanel({review, doc, go, show}: Props) {
  const {result, isLoading, sessionKey} = usePdfStore();
  const { translationIssue } = useContext(ReaderAccessContext);
  const versionId = result?.active_version;
  const unfinished = !versionId && (sessionKey?.includes("_") ||
    doc?.status === "interrupted" || doc?.status === "failed");
  const versions = doc?.translation_versions ?? [];
  const version = versions.find(v => v.id === versionId);
  const stats = version?.stats ?? result?.stats;
  const {missing, kept, translated, total} = review;
  const [busy, setBusy] = useState<"switch" | "retry" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const stop = useRef(false);
  useEffect(() => () => { stop.current = true; }, []);
  async function switchVersion(next: string) {
    if (!doc || busy || isLoading) return;
    setBusy("switch"); setMessage("");
    try {
      const { pages } = await openDoc(doc.doc_id, next);
      if (usePdfStore.getState().sessionKey !== sessionKey) return;
      const stats = versions.find(v => v.id === next)?.stats;
      usePdfStore.setState({pages, error:null, result:{job_id:sessionKey || doc.doc_id, status:"done",
        progress:100, pages, active_version:next, stats}});
      useUiStore.getState().setReaderMode("parallel");
    } catch (e) { setMessage(String(e)); }
    finally { setBusy(null); }
  }
  // 与单段重译走同一条路径，只提交仍然为空的段落。中断时保留已写入的结果。
  async function retry() {
    setConfirm(false);
    if (busy || isLoading || unfinished || translationIssue || !missing.length) return;
    const target = translationTarget();
    stop.current = false;
    setBusy("retry");
    let count = 0;
    try {
      for (const block of missing) {
        if (stop.current || !target.isCurrent()) break;
        const current = usePdfStore.getState().pages.find(p => p.page === block.page)
          ?.blocks.find(b => b.block_id === block.block_id);
        if (!current || current.original !== block.original || current.keep_original || current.translated?.trim()) continue;
        setMessage(`补译中 · ${count} / ${missing.length}`);
        if (await target.submit(current)) count++;
      }
      setMessage(`已补译 ${count} 段`);
    } catch (e) {
      setMessage(`已补译 ${count} 段，后续请求已暂停。${String(e)}`);
    } finally {
      setBusy(null);
      void useLibraryStore.getState().fetchAll().catch(() => {});
    }
  }
  if (!show) return null;
  const complete = (total > 0 || kept.length > 0) && !missing.length && !isLoading && !unfinished;
  const locked = !!busy || isLoading;
  function change(rows: TextBlock[], ignore: boolean) {
    if (locked) return;
    setMessage("");
    review.setIgnored(rows, ignore);
  }
  function row(block: TextBlock, retained: boolean) {
    return <div className="flex items-start gap-2" key={block.page + "-" + block.block_id}>
      <button className="read-row min-w-0 flex-1 py-2" onClick={() => go(block.page, block.block_id)}>
        <span className="read-hint">第 {block.page + 1} 页 ↗</span>
        <span className="mt-1 line-clamp-2 break-words">{block.original}</span>
      </button>
      {block.keep_original ? <span className="read-hint mr-2 mt-2 shrink-0">
        {block.layout_issue === "order" ? "栏序" : block.layout_issue === "glyph" ? "缺字" : "自动"}
      </span>
        : <button className="read-tool mt-1 shrink-0 text-xs" disabled={locked}
            title={retained ? "重新列为待译段落" : "只在此版本保留原文，可随时恢复"}
            onClick={() => change([block], !retained)}>{retained ? "恢复" : "忽略"}</button>}
    </div>;
  }
  return <div className="min-w-0 space-y-5 text-[13px]">
    <section className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-medium">翻译进度</h3>
        <span className="read-hint tabular-nums">{total ? `${translated} / ${total} 段已译` : isLoading ? "正在提取" : "无需翻译"}</span>
      </div>
      {total > 0 && <div role="progressbar" aria-label="已翻译段落" aria-valuemin={0} aria-valuemax={total}
        aria-valuenow={translated} className="h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
        <div className={`h-full rounded-full transition-[width] ${complete ? "bg-emerald-500" : "bg-blue-600 dark:bg-blue-400"}`}
          style={{width: `${100 * translated / total}%`}} />
      </div>}
      {complete && <button disabled className="inline-flex items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-400">
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <circle cx="10" cy="10" r="8" /><path d="m6 10 3 3 5-6" />
        </svg>
        没有待补译段落
      </button>}
    </section>
    {(!!versions.length || stats) && !isLoading && <section className="min-w-0 space-y-2">
      {!!versions.length && <>
        <label className="flex items-center justify-between font-medium" htmlFor="reader-version">
          阅读版本<span className="read-hint font-normal">共 {versions.length} 份</span>
        </label>
        <div className="relative">
          <select className="input-field h-9 min-w-0 max-w-full cursor-pointer text-ellipsis text-[13px] disabled:cursor-default"
            id="reader-version" value={versionId ?? ""} title={version?.model} disabled={!!busy}
            onChange={e => void switchVersion(e.target.value)}>
            {!versionId && <option value="" disabled>选择已保存的版本</option>}
            {versions.map(v => <option key={v.id} value={v.id}>
              {v.model} · {v.source_language} → {v.target_language} · {reflowLabel(v.reflow_version)} · {v.service_id?.slice(0, 8) || "旧版"} · {v.translated_at}
            </option>)}
          </select>
          {/* 收起时只显示模型与语向，展开后仍可按服务和时间辨认同名版本。 */}
          {version && <span aria-hidden="true" className="pointer-events-none absolute inset-y-px left-2 right-8 flex items-center gap-2 bg-white pl-1 dark:bg-slate-900">
            <span className="min-w-0 flex-1 truncate">{version.model}</span>
            <span className="read-hint max-w-[45%] truncate">{version.source_language} → {version.target_language}</span>
          </span>}
        </div>
      </>}
      {(version || stats) && <details className="group text-xs leading-5">
        <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-slate-500 hover:text-blue-600 dark:text-slate-400 dark:hover:text-blue-400">
          版本详情
          <svg aria-hidden="true" className="transition-transform group-open:rotate-180" width="14" height="14"
            viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m4 6 4 4 4-4"/></svg>
        </summary>
        <div className="mt-2 space-y-1 break-words rounded-lg bg-slate-50 p-3 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          {version && <>
            <p className="break-all">{version.model} · {version.service_id?.slice(0, 8) || "旧版"}</p>
            <p>{version.source_language} → {version.target_language} · {version.term_count || 0} 条自定义术语</p>
            <p>{reflowLabel(version.reflow_version)} · {version.translated_at}</p>
          </>}
          {stats && <p>缓存命中 {stats.tr_cache_hit ?? 0} 段 · 识别降级 {stats.vlm_fallback ?? 0} 页</p>}
          <p className="read-hint">切换只影响当前阅读会话。</p>
        </div>
      </details>}
    </section>}
    <div className="space-y-2.5 empty:hidden">
      {!!missing.length && !unfinished && !isLoading && translationIssue && <p role="status" className="read-hint">{translationIssue}</p>}
      {busy === "switch" ? <p className="read-hint" role="status">正在打开选中的译文…</p>
        : unfinished && !isLoading ? <p className="read-hint">本次翻译未完成，仅显示已缓存的内容。可在文献库的「⋯」菜单中继续或重试。</p>
        : busy === "retry" ? <button className="btn-secondary h-9 w-full text-[13px]" onClick={() => {stop.current = true;}}>停止后续补译</button>
        : !complete && <button className="btn-primary h-9 w-full text-[13px]" disabled={isLoading || !missing.length || !!translationIssue} onClick={() => setConfirm(true)}>
          {isLoading ? "正在翻译" : missing.length ? `补译缺失的 ${missing.length} 段` : "没有待补译段落"}
        </button>}
      {!!message && <p className="read-hint" role="status">{message}</p>}
    </div>
    {!!missing.length && <section className="border-t border-slate-200 pt-4 dark:border-slate-700">
      <div className="mb-1 flex items-center justify-between">
        <h3 className="font-medium">待译段落</h3>
        {missing.length > 1 && <button className="read-tool text-xs" disabled={locked}
          title="仅忽略当前版本的待译段落，可随时恢复" onClick={() => change(missing, true)}>全部忽略</button>}
      </div>
      <div className="-mx-2 divide-y divide-slate-100 dark:divide-slate-800">
        {missing.map(block => row(block, false))}
      </div>
    </section>}
    {!!kept.length && <details className="border-t border-slate-200 pt-3 dark:border-slate-700">
      <summary className="cursor-pointer font-medium">保留原文 · {kept.length} 段</summary>
      <p className="read-hint my-2">独立的邮箱、链接等自动保留。手动忽略的段落可随时恢复。
        {kept.some(b => b.layout_issue) && "缺字或栏序存疑的段落可在原页核对。"}</p>
      {kept.filter(b => !b.keep_original).length > 1 && <button className="read-tool text-xs"
        disabled={locked} onClick={() => change(kept, false)}>恢复全部忽略</button>}
      <div className="-mx-2 divide-y divide-slate-100 dark:divide-slate-800">
        {kept.map(block => row(block, true))}
      </div>
    </details>}
    {review.unsaved && <p role="status" className="read-hint">本地存储不可用，忽略设置仅在当前阅读时生效。</p>}
    <ConfirmDialog open={confirm} title="补译缺失段落？" description={`向当前翻译服务提交 ${missing.length} 段原文，可能消耗额度。已完成的译文会保留。`}
      confirmText="开始补译" onCancel={() => setConfirm(false)} onConfirm={() => void retry()} />
  </div>;
}
