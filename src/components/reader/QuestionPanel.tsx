import { useMemo, useState } from "react";
import { askPaper } from "../../lib/bridge";
import { excerptsFor, manualExcerpts, MAX_EXCERPTS, type Excerpt } from "../../lib/readerNavigation";
import { useConfigStore } from "../../stores/configStore";
import { usePdfStore } from "../../stores/pdfStore";
import type { PanelProps } from "../ReaderWorkspace";

export default function QuestionPanel(props: PanelProps) {
  const session = usePdfStore(s => s.sessionKey || s.filePath);
  const version = usePdfStore(s => s.result?.active_version);
  // 切换版本时整组问答状态一起卸载。旧请求即使晚到也无法引用新正文。
  return <QuestionForm key={JSON.stringify([session, version])} {...props} />;
}

const sameBlock = (a: Excerpt, b: Excerpt) => a.page === b.page && a.block_id === b.block_id;
const location = (b: Excerpt) => `第 ${b.page + 1} 页 · 第 ${b.block_id + 1} 段`;
const PAGE_SIZE = 5;

interface PickerProps extends PanelProps {
  chosen: Excerpt[];
  toggle: (source: Excerpt) => void;
  busy: boolean;
}

function SourcePicker({ blocks, chosen, toggle, busy, go }: PickerProps) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState("");
  const [offset, setOffset] = useState(0);
  const matches = useMemo(() => manualExcerpts(blocks, query, page ? Number(page) - 1 : undefined),
    [blocks, query, page]);
  const start = offset < matches.length ? offset : 0;
  return <div className="space-y-2">
    <div className="flex gap-2">
      <input type="search" className="input-field h-9 min-w-0 flex-1 px-2.5 text-[13px]" aria-label="筛选原文或译文"
        placeholder="原文或译文关键词" value={query} maxLength={500}
        onChange={e => { setQuery(e.target.value); setOffset(0); }} />
      <input type="number" className="input-field h-9 w-[4.5rem] px-2 text-[13px]" aria-label="按页码筛选" placeholder="页码"
        min={1} value={page} onChange={e => { setPage(e.target.value); setOffset(0); }} />
    </div>
    {matches.length === 0 && <p className="read-hint">没有匹配段落，请更换关键词或页码。</p>}
    <div key={JSON.stringify([query, page, start])} className="max-h-60 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
    {matches.slice(start, start + PAGE_SIZE).map(b => {
      const checked = chosen.some(item => sameBlock(item, b));
      return <div key={b.page + "-" + b.block_id} className="flex items-start gap-1 py-2">
        <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-xs leading-5">
          <input type="checkbox" className="mt-1 shrink-0 accent-blue-600" checked={checked}
            disabled={busy || (!checked && chosen.length >= MAX_EXCERPTS)} onChange={() => toggle(b)} />
          <span className="min-w-0">
            <span className={checked ? "text-blue-600 dark:text-blue-400" : "read-hint"}>{location(b)}</span>
            <span className="line-clamp-2 break-words">{b.text}</span>
          </span>
        </label>
        <button className="read-tool h-7 w-7 px-0 text-slate-500 hover:text-blue-600 dark:text-slate-400"
          onClick={() => go(b.page, b.block_id)} title="定位原文" aria-label={`定位${location(b)}`}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
            <path d="M4 12 12 4M5 4h7v7"/>
          </svg>
        </button>
      </div>;
    })}
    </div>
    {matches.length > PAGE_SIZE && <div className="flex items-center justify-between">
      <button className="read-tool" disabled={!start} onClick={() => setOffset(start - PAGE_SIZE)}>上一组</button>
      <span className="read-hint">{start + 1}–{Math.min(start + PAGE_SIZE, matches.length)} / {matches.length}</span>
      <button className="read-tool" disabled={start + PAGE_SIZE >= matches.length}
        onClick={() => setOffset(start + PAGE_SIZE)}>下一组</button>
    </div>}
  </div>;
}

function QuestionForm({ blocks, go }: PanelProps) {
  const hasKey = useConfigStore(s => !!s.config?.translate.api_key?.trim());
  const [question, setQuestion] = useState("");
  const [manual, setManual] = useState(false);
  const [chosen, setChosen] = useState<Excerpt[]>([]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Excerpt[]>();
  const [response, setResponse] = useState<Awaited<ReturnType<typeof askPaper>>>();
  const [error, setError] = useState("");
  // 进度更新或手动重译可能改变关键词排序。引用编号必须对应发送时的原文。
  const sources = useMemo(() => sent ?? (manual ? chosen : excerptsFor(blocks, question)),
    [blocks, question, sent, manual, chosen]);
  const canSend = hasKey && !busy && !!question.trim() && sources.length > 0;

  function resetAnswer() {
    setError("");
    setResponse(undefined);
    setSent(undefined);
  }

  function toggle(source: Excerpt) {
    if (busy) return;
    resetAnswer();
    setChosen(prev => prev.some(item => sameBlock(item, source))
      ? prev.filter(item => !sameBlock(item, source))
      : prev.length < MAX_EXCERPTS ? [...prev, source] : prev);
  }

  async function ask() {
    if (!canSend) return;
    setSent(sources);
    setBusy(true);
    setError("");
    setResponse(undefined);
    try {
      const r = await askPaper(question.trim(), sources);
      setResponse({ ...r, references: r.references.filter(i => Number.isInteger(i) && i >= 1 && i <= sources.length) });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return <div className="min-w-0 space-y-4 text-[13px]">
    <div>
      <textarea placeholder="例如，实验对照组如何设置？" aria-label="向论文提问"
        className="input-field block h-24 min-h-24 resize-y py-2.5 text-[13px] leading-6" rows={3}
        maxLength={500} value={question} disabled={busy} onChange={e => {
          setQuestion(e.target.value);
          resetAnswer();
        }} />
      {question.length >= 450 && <p className="read-hint mt-1 text-right tabular-nums">
        还可输入 {500 - question.length} 字
      </p>}
    </div>
    <section className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="font-medium">参考原文</h3>
        {manual && <span className="read-hint tabular-nums">已选 {chosen.length} / {MAX_EXCERPTS} 段</span>}
      </div>
      <div role="group" aria-label="摘录来源" className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
        {[false, true].map(pick => <button key={String(pick)}
          className={`h-8 rounded-md text-xs font-medium transition-colors ${manual === pick
            ? "bg-white text-blue-600 shadow-sm dark:bg-slate-700 dark:text-blue-300"
            : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"}`}
          disabled={busy} aria-pressed={manual === pick} onClick={() => {
            if (manual === pick) return;
            setManual(pick);
            resetAnswer();
          }}>{pick ? "手动选段" : "自动匹配"}</button>)}
      </div>
      {manual ? <SourcePicker blocks={blocks} chosen={chosen} busy={busy} toggle={toggle} go={go}/>
        : !sources.length && <p className="read-hint" role="status">{question.trim()
          ? "没有找到相关段落。请换用论文中的关键词，或手动选段。"
          : `输入问题后，自动匹配最多 ${MAX_EXCERPTS} 段原文。`}</p>}

      {sources.length > 0 && <details className="group">
        <summary className="flex cursor-pointer list-none items-center justify-between py-1 text-xs font-medium text-blue-600 dark:text-blue-400">
          <span>{sent ? "本次提问的原文" : "将发送的原文"} · {sources.length} 段</span>
          <svg aria-hidden="true" className="transition-transform group-open:rotate-180" width="16" height="16"
            viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m4 6 4 4 4-4"/></svg>
        </summary>
        <p className="read-hint mb-1 mt-2">每段最多 1600 字。仅译文命中时按相对位置截取原文，请核对。</p>
        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {sources.map((b, i) => <details className="py-2 text-xs leading-5" key={b.page + "-" + b.block_id}>
            <summary className="cursor-pointer">[{i+1}] {location(b)}</summary>
            <p className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words">{b.text}</p>
            <div className="mt-1 flex justify-between">
              <button className="read-tool" onClick={() => go(b.page, b.block_id)}>定位原文 ↗</button>
              {manual && <button className="read-tool" disabled={busy} onClick={() => toggle(b)}>移除</button>}
            </div>
          </details>)}
        </div>
      </details>}
    </section>
    <div className="space-y-2.5">
      {!hasKey ? <p className="read-hint">请先在设置中填写翻译 API Key。离线时仍可查找和预览原文。</p>
        : !!sources.length && <p className="read-hint">问题和摘录会发送至当前翻译服务，可能消耗额度。</p>}
      <button className="btn-primary h-9 w-full text-[13px]" disabled={!canSend} onClick={() => void ask()}>
        {busy ? "回答中…" : "发送问题"}
      </button>
      {error && <p role="alert" className="break-words text-xs text-red-500">{error}</p>}
    </div>
    {response && sent && <div className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-700" aria-live="polite">
      <h3 className="font-medium">回答</h3>
      <p className="whitespace-pre-wrap break-words leading-6">{response.answer}</p>
      {response.references.length ? <>
        <p className="read-hint">引用原文 · 点击定位</p>
        {response.references.map(i => {
          const b = sent[i - 1];
          return <button key={i} className="read-row" onClick={() => go(b.page, b.block_id)}>
            <span className="text-xs font-medium text-blue-600 dark:text-blue-400">[{i}] {location(b)} ↗</span>
            <span className="mt-1 line-clamp-2">{b.text}</span>
          </button>;
        })}
      </> : <p className="read-hint">回答未标明有效出处，请展开原文摘录核对。</p>}
    </div>}
  </div>;
}
