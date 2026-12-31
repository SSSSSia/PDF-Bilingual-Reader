import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { visibleReadingPage } from "../../hooks/useReadingPosition";
import { previewReflow, type ReflowPreview, type StudyEntry } from "../../lib/bridge";
import { locateStudyEntry } from "../../lib/studyNavigation";
import { noteIndex } from "../../lib/studyMarks";
import { StudyMarks, useStudyNotebook } from "./StudyNotebook";
import { readStudyPosition, saveStudyPosition } from "../../lib/study";
import type { FlowPage } from "../../lib/studyFlow";
import { usePdfStore } from "../../stores/pdfStore";
import { useLibraryStore } from "../../stores/libraryStore";
import ReaderIcon from "./ReaderIcon";
import PageSource, { type ZoomProps } from "./PageSource";
import StudyPage from "./StudyPage";
import StudyFlow from "./StudyFlow";
import StudyNavigator, {type NavView} from "./StudyNavigator";
import "./reflow.css";
import "./study.css";

type Props = { docId: string; count?: number; compact?: boolean; study?: boolean };

export default function ReflowPreviewButton({docId, count, compact, study}: Props) {
  const [start, setStart] = useState<number>();
  const versionId = usePdfStore(s => s.result?.active_version);
  const total = useLibraryStore(s => s.docs.find(d => d.doc_id === docId)?.page_count);
  const pages = count || total || 0;
  function open() {
    const current = visibleReadingPage(usePdfStore.getState().filePath);
    setStart(Math.max(1, pages ? Math.min(current, pages) : current));
  }
  return <>
    {study ? <button type="button" className="read-tool study-open" onClick={open}
      aria-label="原页精读" title="原页精读 · 对照本页原文和已保存的译文">
      <ReaderIcon name="study" size={18}/><span>精读</span>
    </button> : <button type="button" className={compact ? "read-tool reflow-open" : "btn-secondary"} onClick={open}
      title="对照 PDF 原页检查阅读顺序、段落和标题，无需 API Key">
      <ReaderIcon name="preview" size={16}/>预览重排
    </button>}
    {start !== undefined && <ReflowDialog key={docId + ":" + versionId} docId={docId}
      count={pages} start={start} study={study} versionId={versionId} close={() => setStart(undefined)}/>}
  </>;
}

type DialogProps = Props & { start?: number; versionId?: string; close: () => void };

export function ReflowDialog({docId, count = 0, start, versionId, study: initial, close}: DialogProps) {
  const root = useRef<HTMLDialogElement>(null);
  const [checkpoint] = useState(() => readStudyPosition(docId, count));
  const positions = useRef(new Map<number, number>(checkpoint ? [[checkpoint.page, checkpoint.index]] : []));
  const [study, setStudy] = useState(!!initial);
  const [total, setTotal] = useState(count);
  const [page, setPage] = useState(start || checkpoint?.page || 1);
  const [continuous,setContinuous] = useState(false);
  const [separate,setSeparate] = useState<Set<number>>(() => new Set());
  const [flowPage,setFlowPage] = useState<number>();
  const [flowId,restartFlow] = useState(0);
  const visiblePage = continuous ? flowPage ?? page : page;
  const [draft, setDraft] = useState(String(page));
  const [zoom, setZoom] = useState(1);
  const [font, setFont] = useState(16);
  const [solo, setSolo] = useState(false);
  const [bilingual, setBilingual] = useState(true);
  const [resumePage, setResumePage] = useState(checkpoint?.page);
  const pendingPage = useRef<number>();
  const [navigation, showNavigation] = useState<NavView>();
  const [destination, setDestination] = useState<StudyEntry>();
  const [origin, setOrigin] = useState<{page:number; index:number}>();
  // 完整页只保留在当前弹窗。版本、文献变化会重建弹窗，关闭即释放。
  const recent = useRef(new Map<string, FlowPage>());
  const key = (study ? "study:" : "preview:") + page;
  const [loaded, setLoaded] = useState<{key:string; data?:ReflowPreview; error?:string}>();
  const [attempt, retry] = useState(0);
  const paperTitle=useLibraryStore(s=>s.docs.find(d=>d.doc_id===docId)?.title) || "文献";
  const notes=useStudyNotebook(study ? docId : "",paperTitle,root,key+":"+flowId,closeNavigation,entry=>{
    if (entry.note?.side==="translated") setBilingual(true);
    jump(entry.page+1,entry);
  });
  const data = loaded?.key === key ? loaded.data : undefined;
  const error = loaded?.key === key ? loaded.error : undefined;
  const hit = destination && destination.page===data?.page && study ? destination : undefined;
  const hitIndex = hit && data ? hit.note ? noteIndex(data,hit.note) : locateStudyEntry(data.blocks,hit) : undefined;
  const initialIndex = hit ? hitIndex ?? 0 : positions.current.get(page);
  const unlinked = !!hit && hitIndex===undefined;
  const canLocate = start !== undefined && !!document.querySelector("[data-reader-scroll]");
  const canResume = study && !origin && data && resumePage && resumePage !== visiblePage && (!total || resumePage <= total);
  const title = study ? "原页精读" : "重排预览";
  useLayoutEffect(() => {
    const dialog = root.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  // 翻到首尾页会禁用按钮，重试也会移除按钮。焦点留在弹窗，方向键才能继续翻页。
  useLayoutEffect(() => {
    if (document.activeElement?.closest(".study-navigation,.study-notes")) return;
    root.current?.focus({preventScroll:true});
  }, [key, attempt, flowId]);
  useLayoutEffect(() => {
    if (!hit) return;
    if (unlinked) setSolo(false);
    positions.current.set(page, hitIndex ?? 0);
    setResumePage(page);
    saveStudyPosition(docId,page,hitIndex ?? 0);
  },[hit,hitIndex,page,docId,unlinked]);
  useEffect(() => {
    const cache = recent.current;
    const saved = cache.get(key);
    function show(result: ReflowPreview) {
      cache.delete(key);
      cache.set(key, result);
      if (cache.size > 4) cache.delete(cache.keys().next().value!);
      setLoaded({key, data:result});
      setTotal(result.page_count);
      if (study && pendingPage.current === page) {
        pendingPage.current = undefined;
        const index = positions.current.get(page) ?? 0;
        saveStudyPosition(docId, page, index < result.blocks.length ? index : 0);
        setResumePage(page);
      }
    }
    if (saved) {
      show(saved);
      return;
    }
    const controller = new AbortController();
    previewReflow(docId, page-1, controller.signal, study ? {study, versionId} : undefined).then(result => {
      if (!controller.signal.aborted) show(result);
    }).catch(e => {
      if (!controller.signal.aborted) setLoaded({key, error:e instanceof Error ? e.message : String(e)});
    });
    return () => controller.abort();
  }, [page, docId, versionId, study, key, attempt]);

  function move(target: number) {
    if (!Number.isInteger(target) || target < 1 || (total && target > total)) return;
    setDraft(String(target));
    if (visiblePage === target) return;
    setDestination(undefined);
    if (continuous) {
      setFlowPage(undefined);
      restartFlow(id=>id+1);
    }
    if (page === target) {
      record(positions.current.get(target) ?? 0);
      return;
    }
    // 仅在精读里主动翻页且成功显示后记录，顺序预览、失败和取消不改进度。
    pendingPage.current = study ? target : undefined;
    setPage(target);
  }
  function record(index: number, atPage=page) {
    setDestination(undefined);
    positions.current.set(atPage, index);
    setResumePage(atPage);
    saveStudyPosition(docId, atPage, index);
  }
  function closeNavigation() {
    showNavigation(undefined);
    root.current?.focus({preventScroll:true});
  }
  function jump(target:number, entry?:StudyEntry) {
    if (target<1 || (total && target>total)) return;
    // 一个查找会话只保留一次出发点，同页不同结果也必须重新定位。
    if (entry) setOrigin(from=>from ?? {page:visiblePage,index:positions.current.get(visiblePage) ?? 0});
    else if (origin) {
      positions.current.set(origin.page,origin.index);
      setOrigin(undefined);
      closeNavigation();
    }
    setDestination(entry);
    pendingPage.current = entry ? undefined : target;
    setFlowPage(undefined);
    setPage(target);
    setDraft(String(target));
    restartFlow(id=>id+1);
    if (target===page) retry(n=>n+1);
  }
  function cachePage(result:FlowPage) {
    const cache = recent.current;
    const slot = "study:"+(result.page+1);
    cache.delete(slot);
    cache.set(slot,result);
    if (cache.size>4) cache.delete(cache.keys().next().value!);
  }
  function leaveFlow() {
    if (!continuous) return;
    setPage(visiblePage);
    setDraft(String(visiblePage));
    const slot = "study:"+visiblePage;
    const saved = recent.current.get(slot);
    if (saved) setLoaded({key:slot,data:saved});
    setContinuous(false);
    setFlowPage(undefined);
    restartFlow(id=>id+1);
  }
  function rememberTranslation(index:number, translation:string) {
    // 翻译返回前若已翻页，只更新原页的临时副本。
    const saved = recent.current.get(key);
    if (!saved || !data || saved.blocks[index]?.text !== data.blocks[index].text) return;
    const updated = {...saved, blocks:saved.blocks.map((b, i) => i === index
      ? {...b, translation, translation_source:"selection" as const} : b)};
    recent.current.set(key, updated);
    setLoaded(prev => prev?.key === key ? {key, data:updated} : prev);
  }
  function dismissLayer() {
    if (study && notes.escape()) return;
    if (navigation) closeNavigation();
    else if (notes.canClose()) close();
  }
  return createPortal(<dialog ref={root} className={"reflow-preview" + (study ? " studying" : "")}
    aria-label={title} onCancel={e => {e.preventDefault();dismissLayer();}}
    onKeyDownCapture={e=>{
      // WebView 连续收到 Escape 时可能发出不可取消的 cancel。先在按键阶段逐层关闭，保护草稿。
      if (e.key!=="Escape" || e.nativeEvent.isComposing) return;
      e.preventDefault();e.stopPropagation();
      if (!e.repeat) dismissLayer();
    }}
    onPointerDownCapture={e=>{if (study) notes.outside(e.target);}}
    onCopy={e=>{
      const selection=notes.context.selection;
      if (!study || !selection || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement ||
          (e.target instanceof Element && e.target.closest(".study-notes,.reader-selection,.study-navigation"))) return;
      e.clipboardData.setData("text/plain",selection.quote);
      e.preventDefault();
    }}
    onClick={e=>{
      // 点击落定后才收起导航，避免抬起鼠标前控件就随布局移动。
      if (navigation && e.target instanceof Element && !e.target.closest(".study-navigation,.study-nav-trigger")) {
        showNavigation(undefined);
      } else if (e.target===root.current && notes.canClose()) close();
    }}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.target instanceof Element && e.target.closest(".study-notes,.reader-selection")) return;
      if (e.ctrlKey || e.metaKey) {
        if (study && e.key.toLowerCase()==="f") {
          e.preventDefault();
          if (notes.draft) return;
          notes.hide();
          showNavigation({mode:"search"});
        }
        if (["=", "+", "-", "0"].includes(e.key)) {
          e.preventDefault();
          if (study && solo) setFont(e.key === "0" ? 16 : Math.max(13, Math.min(24, font + (e.key === "-" ? -1 : 1))));
          else setZoom(e.key === "0" ? 1 : Math.max(1, Math.min(3, zoom + (e.key === "-" ? -.5 : .5))));
        }
        return;
      }
      if (e.target instanceof HTMLInputElement || e.shiftKey || e.altKey
          || (e.target instanceof Element && e.target.closest(".study-navigation"))) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        move(visiblePage + (e.key === "ArrowLeft" ? -1 : 1));
      }
    }}>
    <StudyMarks.Provider value={study ? notes.context : undefined}>
    <header>
      <div className="study-start">
        <h2><ReaderIcon name={study ? "study" : "preview"} size={19}/>{title}</h2>
        {study && <button type="button" className="read-tool study-nav-trigger" aria-label="文内导航"
          aria-expanded={!!navigation} title="目录与查找 (Ctrl+F)"
          disabled={notes.draft} onClick={()=>{notes.hide();navigation ? closeNavigation() : showNavigation({mode:"outline"});}}>
          <ReaderIcon name="outline" size={16}/><span>目录与查找</span>
        </button>}
        {study && notes.trigger}
        {study && origin && <button className="read-tool study-back" aria-label={`返回第 ${origin.page} 页`}
          title={`返回第 ${origin.page} 页原阅读位置`} onClick={()=>jump(origin.page)}>
          <ReaderIcon name="enter" size={15}/><span>返回第 {origin.page} 页</span>
        </button>}
        {canResume && <button className="study-resume" onClick={() => move(resumePage)}>
          继续第 {resumePage} 页
        </button>}
      </div>
      <form className="flex items-center gap-1.5 tabular-nums" onSubmit={e => {e.preventDefault(); move(Number(draft));}}>
        <button type="button" className="read-tool rotate-180" aria-label="上一页" disabled={visiblePage <= 1} onClick={() => move(visiblePage-1)}>
          <ReaderIcon name="right"/>
        </button>
        <input type="number" min="1" max={total || undefined} required aria-label="预览页码" value={draft}
          onFocus={e => e.target.select()} onChange={e => setDraft(e.target.value)} onBlur={() => setDraft(String(visiblePage))}/>
        <span>{total ? "/ " + total : "页"}</span>
        <button type="button" className="read-tool" aria-label="下一页" disabled={!total || visiblePage >= total} onClick={() => move(visiblePage+1)}>
          <ReaderIcon name="right"/>
        </button>
      </form>
      <div className="flex items-center justify-self-end gap-1">
        {study && total>1 && <button type="button" className="read-tool flow-toggle" aria-label="连续阅读"
          aria-pressed={continuous} onClick={() => continuous ? leaveFlow() : setContinuous(true)}
          title={continuous ? "改回单页阅读" : "在本机准备相邻页，连续滚动阅读"}>
          <ReaderIcon name="flow" size={16}/><span>连续阅读</span>
        </button>}
        <button className="read-tool study-switch" onClick={() => {
          if (!notes.canClose()) return;
          leaveFlow();
          setDestination(undefined);
          showNavigation(undefined);
          setOrigin(undefined);
          pendingPage.current = undefined;
          setStudy(!study);
        }}>
          <ReaderIcon name={study ? "preview" : "study"} size={15}/>{study ? "查看顺序" : "进入精读"}
        </button>
        <button type="button" className="read-tool" aria-label={"关闭"+title} title="关闭 (Esc)"
          onClick={()=>{if (notes.canClose()) close();}}>
          <ReaderIcon name="close" size={19}/>
        </button>
      </div>
    </header>
    {study && <StudyNavigator docId={docId} page={visiblePage} view={navigation}
      show={view=>view ? showNavigation(view) : closeNavigation()}
      jump={entry=>jump(entry.page+1,entry)} clearHit={()=>setDestination(undefined)}/>}
    {error ? <div className="reflow-status">
      <p role="alert">{error}</p>
      <button className="btn-secondary" onClick={() => {setLoaded(undefined); retry(n=>n+1);}}>重试</button>
    </div> : !data ? <div className="reflow-status" role="status">正在本地分析第 {page} 页…</div>
      : study && continuous ? <StudyFlow key={key+":"+flowId} data={data}
        docId={docId} versionId={versionId} cachePage={cachePage} initialIndex={initialIndex}
        hit={hit} unlinked={unlinked}
        readPage={n=>recent.current.get("study:"+(n+1))} separate={separate} setSeparate={setSeparate}
        zoom={zoom} setZoom={setZoom} font={font} setFont={setFont} solo={solo} setSolo={setSolo}
        bilingual={bilingual} setBilingual={setBilingual} onLocate={canLocate && !notes.draft ? close : undefined}
        record={at=>{
          setFlowPage(at.page+1);
          setDraft(String(at.page+1));
          record(at.index,at.page+1);
        }}/>
      : study ? <StudyPage key={key+":"+flowId} data={data} zoom={zoom} setZoom={setZoom}
        initialIndex={initialIndex} hit={hit} unlinked={unlinked}
        font={font} setFont={setFont} solo={solo} setSolo={setSolo} bilingual={bilingual} setBilingual={setBilingual}
        record={record} rememberTranslation={rememberTranslation} onLocate={canLocate && !notes.draft ? close : undefined}/>
      : <Comparison data={data} key={key} zoom={zoom} setZoom={setZoom}/>}
    {!study && <footer>{data?.layout === "ordered" ? "本机版面模型已参与分析" : "预览仅在本机运行"}，不消耗额度。整篇翻译还会处理跨页续段，视觉识别结果可能有所不同。</footer>}
    {study && notes.layers}
    </StudyMarks.Provider>
  </dialog>, document.body);
}

function Comparison({data, zoom, setZoom}: ZoomProps & {data: ReflowPreview}) {
  const {blocks} = data;
  const [selected, select] = useState(() => blocks.findIndex(b => b.boxes.length > 0));
  const content = useRef<HTMLOListElement>(null);
  const headings = blocks.filter(b => b.level).length;
  const paragraphs = blocks.filter(b => !b.level && !b.figure).length;
  return <div className="reflow-compare">
    <PageSource data={data} selected={selected} zoom={zoom} setZoom={setZoom} onSelect={i => {
      select(i);
      content.current?.children[i]?.scrollIntoView({block:"nearest"});
    }}/>
    <section aria-label="阅读顺序">
      <h3>阅读顺序<span>{headings} 个标题 · {paragraphs} 段正文</span></h3>
      {blocks.length ? <ol ref={content}>
        {blocks.map((b, i) => <li key={i} data-index={i}>
          <button type="button" className="reflow-block" data-level={b.level} aria-pressed={selected === i}
            onClick={() => select(i)} title={b.boxes.length ? "在左侧原页定位" : "这部分文字未能匹配到原页坐标"}>
            <span>{String(i+1).padStart(2, "0")}</span>
            {b.figure ? <em><ReaderIcon name="page" size={15}/>{b.text}</em> : <span>{b.text}</span>}
          </button>
        </li>)}
      </ol> : <p className="reflow-status">这一页没有可重排的文字。扫描件或整页图片需要先做文字识别。</p>}
    </section>
  </div>;
}
