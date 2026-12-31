import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePdfStore } from "../stores/pdfStore";
import { useLibraryStore } from "../stores/libraryStore";
import { useConfigStore } from "../stores/configStore";
import { useUiStore } from "../stores/uiStore";
import { readerAccess, ReaderAccessContext } from "../lib/readerVersion";
import type { TextBlock } from "../types";
import { findBlocks, jumpTo, outline, takeJump } from "../lib/readerNavigation";
import { IgnoredBlocks, useTranslationReview } from "../lib/translationReview";
import ReaderToolbar from "./ReaderToolbar";
import ReaderTabs from "./ReaderTabs";
import NotebookPanel from "./reader/NotebookPanel";
import TranslationPanel from "./reader/TranslationPanel";
import QuestionPanel from "./reader/QuestionPanel";
import ReaderIcon from "./reader/ReaderIcon";
import ReflowPreviewButton from "./reader/ReflowPreview";
import { PanelResize, usePanelWidth } from "./reader/PanelResize";
import "./reader/workspace.css";

const tools = [
  ["目录", "outline", "文章目录"], ["搜索", "search", "全文搜索"],
  ["批注", "marker", "高亮与批注"], ["翻译", "languages", "译文管理"], ["问答", "chat", "论文问答"],
] as const;
type Tool = typeof tools[number][0];

export default function ReaderWorkspace({blocks, children}: {blocks: TextBlock[]; children: ReactNode}) {
  const { sessionKey, filePath, pages, isLoading, file, result } = usePdfStore();
  const id = sessionKey?.split("_")[0] || "";
  const meta = useLibraryStore(s => s.docs.find(d => d.doc_id === id));
  const config = useConfigStore(s => s.config);
  const version = meta?.translation_versions?.find(v => v.id === result?.active_version);
  const access = useMemo(() => readerAccess(config, version, isLoading, filePath),
    [config, version, isLoading, filePath]);
  const mode = useUiStore(s => s.readerMode);
  const [panel, selectPanel] = useState<Tool | null>(null);
  const lastPanel = useRef<Tool>("目录");
  const sidebar = usePanelWidth();
  const scrollPanel = useRef<HTMLDivElement>(null);
  const setPanel = (next: Tool | null) => {
    if (next) lastPanel.current = next;
    selectPanel(next);
  };
  const [focus, setFocus] = useState(0);
  const [page, setPage] = useState("");
  const [message, setMessage] = useState("");
  const pageCount = pages.length || meta?.page_count || 0;
  const review = useTranslationReview(blocks, id, result?.active_version);
  const missing = isLoading ? 0 : review.missing.length;
  const openFind = () => {
    setPanel("搜索");
    setFocus(n => n + 1);
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openFind();
      } else if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector('[role="dialog"]')) setPanel(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  useEffect(() => {
    setMessage("");
    if (scrollPanel.current) scrollPanel.current.scrollTop = 0;
  }, [panel, id]);
  useEffect(() => {
    setPage("");
    const target = takeJump(filePath || id);
    if (target) jumpTo(target);
  }, [filePath, id]);

  const go = (p: number, blockId?: number) => {
    setMessage(jumpTo({page:p, blockId}) ? "" : "本页暂无可定位的段落");
  };
  return (
    <ReaderAccessContext.Provider value={access}>
      <ReaderToolbar>
        <button className="read-tool reader-toggle" aria-label="阅读工具" aria-expanded={!!panel}
          aria-controls="reading-tools" onClick={() => setPanel(panel ? null : lastPanel.current)} title="阅读工具">
          <ReaderIcon name="sidebar" size={18}/><span>阅读工具</span>
        </button>
        <button className="read-tool" aria-label="搜索全文" title="搜索全文 (Ctrl+F)" onClick={openFind}>
          <ReaderIcon name="search" size={18}/>
        </button>
        {id && filePath && !isLoading && meta?.file_exists !== false &&
          <ReflowPreviewButton docId={id} count={pageCount} study/>}
        {missing > 0 && <button className="read-tool reader-missing" title="查看待译段落" onClick={() => setPanel("翻译")}>{missing} 段待译</button>}
      </ReaderToolbar>
      <ReaderTabs />
      <div className="relative flex min-h-0 flex-1">
        {panel && sidebar.screen < 820 && <button aria-label="收起侧栏" className="absolute inset-0 z-20 bg-slate-950/15" onClick={() => setPanel(null)}/>}
        <aside hidden={!panel} id="reading-tools" className="reader-aside" style={{width:sidebar.width}} aria-label="阅读工具">
          <nav aria-label="工具切换" className="reader-sections">
            {tools.map(([t,icon,title]) => <button key={t} aria-pressed={t === panel} title={title}
              onClick={() => t === "搜索" ? openFind() : setPanel(t)}>
              <ReaderIcon name={icon} size={19}/>{t}
            </button>)}
          </nav>
          <div className="reader-heading">
            <h2>{tools.find(([t]) => t === panel)?.[2]}</h2>
            {panel === "目录" && id && filePath && !isLoading &&
              <ReflowPreviewButton docId={id} count={pageCount} compact />}
            <button aria-label="关闭阅读工具" title="关闭 (Esc)" className="read-tool" onClick={() => setPanel(null)}>
              <ReaderIcon name="close" size={18}/>
            </button>
          </div>
          <div className="reader-tool-body" key={id} ref={scrollPanel}>
            {panel === "目录" && <form className="reader-jump" onSubmit={e => { e.preventDefault(); go(Number(page) - 1); }}>
              <ReaderIcon name="page" size={16}/><label htmlFor="jump-page">页码</label>
              <input type="number" required min="1" max={pageCount || undefined} value={page} onChange={e => setPage(e.target.value)}
                id="jump-page" className="w-16 rounded-md border border-slate-200 bg-transparent px-2 py-1 text-center dark:border-slate-600"/>
              <span>{pageCount ? "/ " + pageCount : ""}</span>
              <button className="read-tool ml-auto">跳转<ReaderIcon name="enter" size={15}/></button>
            </form>}
            {message && <p role="status" className="mb-3 text-xs text-amber-600">{message}</p>}
            {panel && panel !== "批注" && !blocks.length && (
              <p className="read-hint">当前为排版对照 PDF，可在目录按页跳转或直接划词。切换到重排版并完成提取后可使用全文工具。</p>
            )}
            {panel === "目录" && blocks.length > 0 && <Outline blocks={blocks} go={go}/>}
            {panel === "搜索" && blocks.length > 0 && <Find blocks={blocks} focus={focus} go={go}/>}
            <NotebookPanel key={id} id={id} mode={mode} title={meta?.title || file?.name || "论文"}
              show={panel === "批注"} open={() => setPanel("批注")} go={go} />
            {blocks.length > 0 && <>
              <TranslationPanel key={review.scope} show={panel === "翻译"} review={review} doc={meta} go={go}/>
              <div hidden={panel !== "问答"}><QuestionPanel blocks={blocks} go={go}/></div>
            </>}
          </div>
          <PanelResize {...sidebar}/>
        </aside>
        <IgnoredBlocks.Provider value={review.ignored}>
          <div className="flex min-w-0 flex-1 flex-col">{children}</div>
        </IgnoredBlocks.Provider>
      </div>
    </ReaderAccessContext.Provider>
  );
}

export type PanelProps = { blocks: TextBlock[]; go: (page: number, blockId?: number) => void };

function Outline({blocks, go}: PanelProps) {
  const rows = useMemo(() => outline(blocks), [blocks]);
  const [folded, setFolded] = useState<Set<number>>(new Set());
  let hiddenBelow = 7;
  if (!rows.length) return <p className="read-hint">未识别到章节标题，可以使用页码跳转或搜索。</p>;
  return <nav aria-label="文章目录">{rows.map((b, i) => {
    if (b.depth > hiddenBelow) return null;
    const expandable = rows[i+1]?.depth > b.depth;
    hiddenBelow = expandable && folded.has(i) ? b.depth : 7;
    return <div className="flex items-start" style={{paddingLeft: Math.max(0, b.depth - 1) * 10}} key={i}>
      {expandable && <button aria-label={folded.has(i) ? "展开章节" : "折叠章节"} className="py-2 text-slate-500" onClick={() => {
        const next = new Set(folded);
        if (next.has(i)) next.delete(i); else next.add(i);
        setFolded(next);
      }}><ReaderIcon name={folded.has(i) ? "right" : "down"} size={15}/></button>}
      <button className="read-row flex justify-between gap-2" onClick={() => go(b.page, b.block_id)}>
        <span className="min-w-0">{b.label}</span><span className="shrink-0 text-xs tabular-nums text-slate-500">{b.page + 1}</span>
      </button>
    </div>;
  })}</nav>;
}

function Find({blocks, focus, go}: PanelProps & {focus: number}) {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const hits = useMemo(() => findBlocks(blocks, q), [blocks, q]);
  useEffect(() => { input.current?.select(); input.current?.focus(); }, [focus]);
  function choose(i: number) {
    if (!hits.length) return;
    const n = (i + hits.length) % hits.length;
    setIndex(n);
    go(hits[n].page, hits[n].blockId);
    document.getElementById("reader-hit-" + n)?.scrollIntoView({ block: "nearest" });
  }
  return <div className="reader-find">
    <label className="reader-filter"><ReaderIcon name="search"/>
    <input ref={input} type="search" aria-label="搜索原文和译文" placeholder="搜索原文和译文" value={q}
      onChange={e => { setQ(e.target.value); setIndex(-1); }}
      onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) choose(e.shiftKey ? (index < 0 ? -1 : index-1) : index+1); }}/>
    </label>
    <div className="my-2 flex items-center text-xs text-slate-500">
      <span className="mr-auto">{q ? hits.length + " 个匹配段落" : "Enter 定位，Shift + Enter 上一个"}</span>
      <button className="read-tool" aria-label="上一个" disabled={!hits.length} onClick={() => choose(index < 0 ? -1 : index-1)}><ReaderIcon name="up"/></button>
      <button className="read-tool" aria-label="下一个" disabled={!hits.length} onClick={() => choose(index+1)}><ReaderIcon name="down"/></button>
    </div>
    {hits.map((h,i) => <button key={i} id={"reader-hit-" + i} className="read-row" aria-current={i === index} onClick={() => choose(i)}>
      <span className="mb-1 block text-xs text-slate-500">第 {h.page+1} 页 · {h.side === "original" ? "原文" : "译文"}</span>
      {h.before}<mark className="bg-amber-200">{h.match}</mark>{h.after}
    </button>)}
  </div>;
}
