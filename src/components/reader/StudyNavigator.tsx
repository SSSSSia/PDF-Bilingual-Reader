import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { studyNavigation, type StudyEntry, type StudyNavMode, type StudyResults } from "../../lib/bridge";
import ReaderIcon from "./ReaderIcon";
import "./studyNav.css";

export type NavView = { mode: StudyNavMode };
type Props = {
  docId: string;
  view?: NavView;
  page: number;
  show: (view?:NavView) => void;
  jump: (entry: StudyEntry) => void;
  clearHit: () => void;
};
type ResultState = { key:string; data?:StudyResults; error?:string; loading:boolean };

function useResults(docId:string, mode:StudyNavMode, query:string, open:boolean) {
  const search = mode==="search";
  const key = JSON.stringify([docId,mode,query]);
  const enabled = open && (!search || !!query);
  const cache = useRef<ResultState>();
  const [state, setState] = useState<ResultState>();
  const [range, setRange] = useState({key, limit:160});
  const limit = range.key===key ? range.limit : 160;
  const [attempt, retry] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const {signal} = controller;
    let data = cache.current?.key === key ? cache.current.data : undefined;
    function update(loading:boolean, error?:string) {
      if (signal.aborted) return;
      cache.current = {key, data, loading, error};
      setState(cache.current);
    }
    async function read() {
      try {
        while (!signal.aborted && (!data || data.next) && (data?.entries.length ?? 0) < limit) {
          const cursor = data?.next ?? {page:0,offset:0};
          const batch = await studyNavigation(docId,mode,query,cursor,signal);
          if (signal.aborted) return;
          if (batch.next && (batch.next.page < cursor.page ||
              (batch.next.page === cursor.page && batch.next.offset <= cursor.offset))) {
            throw new Error("读取位置没有前进，请重新打开文献");
          }
          data = data ? {
            ...batch,
            entries:[...data.entries,...batch.entries],
            empty_pages:data.empty_pages+batch.empty_pages,
            failed_pages:data.failed_pages+batch.failed_pages,
          } : batch;
          update(!!data.next);
        }
        update(false);
      } catch(e) {
        update(false,e instanceof Error ? e.message : String(e));
      }
    }
    update(true);
    const timer = window.setTimeout(read,search && !data ? 240 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  },[docId, enabled, key, mode, query, limit, attempt, search]);

  const result = enabled && state?.key===key ? state : {key, loading:enabled};
  return {...result, loadMore:()=>setRange({key,limit:limit+160}), retry:()=>retry(n=>n+1)};
}

export default function StudyNavigator({docId,view,page,show,jump,clearHit}:Props) {
  const [query,setQuery] = useState("");
  const [selected,select] = useState<{key:string; index:number}>();
  const [expanded,expand] = useState(true);
  const [pending,request] = useState<{key:string; direction:number}>();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const mode = view?.mode ?? "outline";
  const search = mode==="search";
  const {key,data,error,loading,loadMore,retry} = useResults(docId,mode,search ? query.trim() : "",!!view);
  const entries = data?.entries ?? [];
  const active = key===selected?.key ? selected.index : -1;
  const visible = !search || (expanded && !!query.trim());

  useLayoutEffect(() => {
    if (!view) return;
    expand(true);
    if (view.mode==="search") {
      input.current?.focus();
      input.current?.select();
    } else root.current?.focus({preventScroll:true});
  },[view]);

  function pick(index:number) {
    const entry = entries[index];
    if (!entry) return;
    request(undefined);
    select({key,index});
    jump(entry);
    if (search) {
      expand(false);
      input.current?.focus({preventScroll:true});
    } else show();
  }

  function step(direction:number) {
    if (!entries.length) {
      if (loading) request({key,direction});
      return;
    }
    if (direction>0 && active===entries.length-1 && data?.next) {
      request({key,direction});
      if (!loading) loadMore();
      return;
    }
    pick(active < 0 ? (direction>0 ? 0 : entries.length-1)
      : (active + direction + entries.length) % entries.length);
  }


  useEffect(() => {
    if (!pending) return;
    if (pending.key!==key || !search || error || !view) {
      request(undefined);
    } else if (entries.length > active+1 || !loading) {
      request(undefined);
      if (entries.length) step(pending.direction);
    }
  },[pending,key,search,error,view,entries.length,active,loading]);

  useLayoutEffect(() => {
    if (!visible || !view) return;
    const current = list.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (current) current.scrollIntoView({block:"nearest"});
  },[visible,view,active,entries.length===0]);

  if (!view) return null;
  const info = !data ? (search ? "正在查找…" : "正在读取目录…")
    : search ? `${entries.length} 处结果`
      : `${data.kind==="bookmarks" ? "PDF 书签" : "识别标题"} · ${entries.length} 项`;
  const empty = data?.empty_pages || 0;
  const fail = data?.failed_pages || 0;
  const here = !search && entries.findIndex(e=>e.page===page-1);
  const current = active>=0 && (search || entries[active]?.page===page-1) ? active : here;
  return <div className="study-navigation" ref={root} tabIndex={-1} role="region" aria-label="文内导航">
    <div className="study-nav-strip">
      <div className="study-nav-tabs">
        <button aria-label="章节目录" aria-pressed={!search} onClick={()=>show({mode:"outline"})}>
          <ReaderIcon name="outline" size={15}/><span>目录</span>
        </button>
        <button aria-label="查找原文" aria-pressed={search} onClick={()=>show({mode:"search"})}>
          <ReaderIcon name="search" size={15}/><span>查找</span>
        </button>
      </div>
      {search ? <>
        <div className="study-query">
          <input aria-label="查找 PDF 原文" placeholder="在 PDF 原文中查找" value={query} maxLength={160}
            ref={input} spellCheck={false} autoComplete="off"
            onChange={e=>{
              setQuery(e.target.value);
              select(undefined);
              request(undefined);
              clearHit();
              expand(true);
            }}
            onKeyDown={e=>{
              if (e.nativeEvent.isComposing) return;
              if (e.key==="Enter" || e.key==="ArrowDown" || e.key==="ArrowUp") {
                e.preventDefault();
                step(e.shiftKey || e.key==="ArrowUp" ? -1 : 1);
              }
            }}/>
          <span role="status">{!!query.trim() && (error ? "失败" : !data ? "…" : active<0 ?
            `${entries.length}${data.next ? "+" : ""} 处` :
            `${active+1} / ${entries.length}${data.next ? "+" : ""}`)}</span>
        </div>
        <button className="read-tool" aria-label="上一处" title="上一处 (Shift+Enter)"
          disabled={!entries.length} onClick={()=>step(-1)}><ReaderIcon name="up"/></button>
        <button className="read-tool" aria-label="下一处" title="下一处 (Enter)"
          disabled={!entries.length} onClick={()=>step(1)}><ReaderIcon name="down"/></button>
        <button className="read-tool" aria-label="结果列表" title="结果列表" aria-expanded={visible}
          disabled={!query.trim()} onClick={()=>expand(!expanded)}><ReaderIcon name="outline"/></button>
      </> : <span className="study-nav-info" role="status">{info}</span>}
      <button className="read-tool study-nav-close" title="关闭导航 (Esc)" aria-label="关闭文内导航"
        onClick={()=>show()}><ReaderIcon name="close" size={16}/></button>
    </div>


    {visible && <div className="study-nav-menu">
      <div className="study-nav-summary">
        <span>{search ? info : data?.kind==="bookmarks" ? "按文档书签顺序" : "按版面和标题层级"}</span>
        {loading && data?.next && data.kind!=="bookmarks" &&
          <span>正在读第 {data.next.page+1} / {data.page_count} 页</span>}
        {!search && (mode==="headings" || data?.kind==="bookmarks") &&
          <button onClick={()=>show({mode:mode==="headings" ? "outline" : "headings"})}>
            {mode==="headings" ? "查看 PDF 书签" : "查看识别标题"}
          </button>}
      </div>
      <div ref={list} className="study-nav-list" aria-label={search ? "查找结果" : "目录列表"}>
        {entries.map((entry,i)=><button key={i} className="study-nav-row"
          aria-current={i===current ? "true" : undefined}
          onClick={()=>pick(i)}>
          {search ? <span>{entry.before}<mark>{entry.text}</mark>{entry.after}</span>
            : <span style={{paddingLeft:Math.max(0,Math.min(4,entry.level-(data?.kind==="bookmarks" ? 1 : 2)))*14}}
              className={entry.level <= (data?.kind==="bookmarks" ? 1 : 2) ? "font-semibold" : ""}>{entry.text}</span>}
          <small>第 {entry.page+1} 页</small>
        </button>)}
        {!loading && !error && !entries.length && <p className="study-nav-status">
          {data && empty===data.page_count ? "这份 PDF 没有可检索的文字层，请直接查看原页。"
            : search ? "未找到匹配的原文，试试更短的词。" : "未发现可用的章节标题，可切换到查找原文。"}
        </p>}
        {error && <p className="study-nav-status" role="alert">
          {error} <button onClick={retry}>重试</button>
        </p>}
        {!loading && !error && data?.next &&
          <button className="study-nav-more" onClick={loadMore}>{search ? "继续查找" : "读取更多目录"}</button>}
      </div>
      {(fail>0 || (empty>0 && empty!==data?.page_count)) && <p className="study-nav-report">
        {empty>0 && `有 ${empty} 页没有文字层`}{empty>0 && fail>0 && " · "}{fail>0 && `${fail} 页读取失败`}
      </p>}
    </div>}
  </div>;
}
