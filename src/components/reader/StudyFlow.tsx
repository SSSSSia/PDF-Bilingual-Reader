import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {flowIndex, flowRows, type FlowLocation, type FlowRow} from "../../lib/studyFlow";
import {captureFlowAnchor, restoreFlowAnchor, revealRow, rowAt} from "./flowViewport";
import {useFlowImages, useFlowPages, type FlowInput} from "./useFlowPages";
import PageSource from "./PageSource";
import StudyActions from "./StudyActions";
import { captureSelection, useStudyMarks } from "./StudyNotebook";
import { spanFor } from "../../lib/studyMarks";
import StudyBlock from "./StudyBlock";
import { StudyOptions, UnlinkedHit, type StudyStyle } from "./StudyPage";

type Props = StudyStyle & FlowInput & {
  initialIndex?:number;
  separate:Set<number>;
  setSeparate:Dispatch<SetStateAction<Set<number>>>;
  record:(location:FlowLocation)=>void;
  onLocate?:()=>void;
};

export default function StudyFlow(props:Props) {
  const {data, initialIndex=0, record, font, solo, setSolo, bilingual, setBilingual, hit, unlinked} = props;
  const [at,setAt] = useState({page:data.page,index:initialIndex<data.blocks.length ? initialIndex : 0});
  const [picked,setPicked] = useState<string|null>("");
  const {separate, setSeparate} = props;
  const notebook=useStudyMarks()!;
  const list = useRef<HTMLOListElement>(null);
  const anchor = useRef<ReturnType<typeof captureFlowAnchor>>();
  const jump = useRef<number>();
  const programmatic = useRef<number>();
  const firstPaint = useRef(true);
  function capture() {
    if (list.current) anchor.current = captureFlowAnchor(list.current);
  }
  const flow = useFlowPages(props,at.page,capture);
  const {pages,first,last} = flow;
  const images = useFlowImages(pages,capture);
  const rows = useMemo(() => flowRows(pages,separate),[pages,separate]);
  const active = Math.max(0,flowIndex(rows,at.page,at.index));
  const current = rows[active];
  const source = pages.find(p => p.page === at.page) ?? pages[0];
  const sourceIndex = current.next === source.page ? 0 : current.index;
  const end = data.page_count-1;
  function spans(row:FlowRow) {
    return spanFor(pages.find(p=>p.page===row.page)!,row.index,pages.find(p=>p.page===row.next));
  }

  function activate(i:number, page=rows[i]?.page, show=false, focus=false) {
    const row = rows[i];
    if (!row) return;
    if (jump.current != null) {
      // 等待边缘页时已另选段落，较晚返回的结果只能补充内容，不能夺回阅读位置。
      jump.current = undefined;
      flow.cancelRequest();
    }
    const next = {page,index:row.next===page ? 0 : row.index};
    setPicked("");
    setAt(next);
    record(next);
    if (list.current) {
      // 点击前可能还有一帧滚动事件排队。显式选择优先，等滚动位置再次变化才跟随。
      if (show) revealRow(list.current,i,focus);
      programmatic.current = list.current.scrollTop;
    }
  }
  function request(page:number) {
    if (page<0 || page>end) return;
    // 边缘按钮会在加载时移除，把方向键焦点留在当前弹窗。
    list.current?.closest("dialog")?.focus({preventScroll:true});
    jump.current = page;
    flow.request(page);
  }
  function step(i:number) {
    if (i<0) return request(first-1);
    if (i>=rows.length) return request(last+1);
    activate(i,rows[i].page,true,true);
  }

  useLayoutEffect(() => {
    const root = list.current;
    if (!root) return;
    const go = jump.current;
    if (go != null && flow.failures.has(go)) jump.current = undefined;
    const target = go != null && pages.find(p=>p.page===go);
    if (target) {
      jump.current = undefined;
      const index = target.page < at.page ? Math.max(0,target.blocks.length-1) : 0;
      activate(flowIndex(rows,target.page,index),target.page,true,true);
    } else if (firstPaint.current) {
      firstPaint.current = false;
      revealRow(root, active);
    } else if (anchor.current) {
      restoreFlowAnchor(root,rows,anchor.current);
    }
    anchor.current = undefined;
    programmatic.current = root.scrollTop;
  },[rows,images,flow.failures]);

  useLayoutEffect(() => {
    const root = list.current;
    if (!root) return;
    const show = () => {
      const selected = root.querySelector<HTMLElement>('.study-block[aria-pressed="true"]');
      const el = selected?.closest<HTMLElement>("li[data-row]");
      if (el) revealRow(root,Number(el.dataset.row));
      programmatic.current = root.scrollTop;
    };
    show();
    const observer = new ResizeObserver(show);
    observer.observe(root);
    return () => observer.disconnect();
  },[font,solo,bilingual]);

  useEffect(() => {
    const dialog = list.current?.closest("dialog");
    function key(e:KeyboardEvent) {
      if (e.target instanceof Element && e.target.closest(".study-navigation,.study-notes,.reader-selection,textarea")) return;
      if (e.target instanceof HTMLInputElement || e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return;
      if (e.key==="ArrowUp" || e.key==="ArrowDown") {
        e.preventDefault();
        step(active+(e.key==="ArrowDown" ? 1 : -1));
      }
    }
    dialog?.addEventListener("keydown",key);
    return () => dialog?.removeEventListener("keydown",key);
  });

  function follow() {
    const root = list.current;
    if (!root || picked || picked===null) return;
    if (programmatic.current!=null && Math.abs(root.scrollTop-programmatic.current)<1) return;
    programmatic.current = undefined;
    const selected = window.getSelection();
    if (selected && !selected.isCollapsed && root.contains(selected.anchorNode)) return;
    const el = rowAt(root,true);
    if (!el) return;
    const i = Number(el.dataset.row);
    if (i !== active) activate(i);
  }

  function pickText() {
    try {
      const choice=captureSelection(list.current!,i=>spans(rows[i]));
      if (!choice) return setPicked(choice===null ? null : "");
      const {row,anchor,value}=choice;
      if (row!==active || unlinked || value.page!==source.page) activate(row,value.page);
      setPicked(choice.single && value.side==="original" ? value.quote : null);
      notebook.pick(value,anchor,()=>setPicked(""),choice.single);
    } catch(e) {
      notebook.warn(e instanceof Error ? e.message : "无法定位选文");
      setPicked(null);
    }
  }
  function split(row:FlowRow) {
    capture();
    list.current?.closest("dialog")?.focus({preventScroll:true});
    setPicked("");
    setSeparate(prev => {
      const next = new Set(prev);
      if (next.has(row.page)) next.delete(row.page);
      else next.add(row.page);
      return next;
    });
  }
  function edge(n:number) {
    if (n<0 || n>end) return null;
    const error = flow.failures.get(n);
    return <li className="flow-edge">
      {flow.pending===n ? <span role="status">正在本机准备第 {n+1} 页…</span>
        : <button className="read-tool" title={error} onClick={()=>request(n)}>
            {error ? `第 ${n+1} 页加载失败，重试` : `继续阅读第 ${n+1} 页`}
          </button>}
    </li>;
  }

  return <>
    <div className={"reflow-compare study-compare" + (solo ? " study-solo" : "")}>
      <PageSource key={source.page} data={source} selected={unlinked ? -1 : sourceIndex} showPage hit={hit}
        onSelect={index => activate(flowIndex(rows,source.page,index),source.page,true)}
        onPick={(i,text)=>{
          activate(flowIndex(rows,source.page,i),source.page,true);
          setPicked(text);
          return ()=>setPicked("");
        }}
        zoom={props.zoom} setZoom={props.setZoom} hidden={solo}/>
      <section aria-label="连续精读">
        <h3>
          <span className="study-count">第 {source.page+1} 页 · 连续阅读</span>
          <StudyOptions font={font} setFont={props.setFont} hasTranslation={rows.some(r=>r.block.translation)}
            bilingual={bilingual} setBilingual={setBilingual} solo={solo} setSolo={setSolo}/>
        </h3>
        <ol ref={list} className="study-list flow-list" style={{fontSize:font}} onScroll={follow}
          onMouseUp={pickText} onKeyUp={e => {if (e.shiftKey) pickText();}}>
          {edge(first-1)}
          {rows.map((r,i) => <Fragment key={r.page+"-"+r.index}>
            {(!i || rows[i-1].page!==r.page) && <li className="flow-divider">
              <span>第 {r.page+1} 页</span>
            </li>}
            {r.blank ? <li data-row={i} data-page={r.page} data-index={0} className="flow-blank">
              <button className="study-block" aria-pressed={i===active} onClick={()=>{
                if (solo) setSolo(false);
                activate(i);
              }}>
                <img src={pages.find(pg=>pg.page===r.page)?.image} alt={`第 ${r.page+1} 页原图`}/>
                <span>本页没有可重排的文字，点击查看原页</span>
              </button>
            </li> : <StudyBlock block={r.block} spans={spans(r)} row={i} page={r.page} index={r.index} active={!unlinked && active===i} hit={hit}
              image={images.get(r.page)} bilingual={bilingual} onSelect={()=>{
                if (window.getSelection()?.isCollapsed) activate(i);
              }}>
              {r.next != null ? <div className="flow-link">
                <span>跨页段落</span>
                {[r.page,r.next].map(page => <button key={page} aria-pressed={active===i && page===source.page}
                  aria-label={`查看跨页段落的第 ${page+1} 页`} onClick={() => {
                    if (solo) setSolo(false);
                    activate(i,page,true);
                  }}>第 {page+1} 页</button>)}
                <button className="flow-separate" onClick={()=>split(r)}>拆开段落</button>
              </div> : r.separated && <div className="flow-link">
                <span>已按原页拆开</span><button onClick={()=>split(r)}>重新衔接</button>
              </div>}
            </StudyBlock>}
          </Fragment>)}
          {edge(last+1)}
        </ol>
      </section>
    </div>
    {unlinked ? <UnlinkedHit hit={hit}/> : <StudyActions key={current.page+"-"+current.index+"-"+(current.next ?? "")}
      page={source.page} block={current.page===source.page ? current.block : {...current.block,match_id:undefined}}
      index={active} count={rows.length} picked={picked}
      positionLabel={current.next!=null ? `第 ${current.page+1}–${current.next+1} 页` :
        current.blank ? `第 ${source.page+1} 页` : `${sourceIndex+1} / ${source.blocks.length}`}
      canGoBack={active>0 || first>0} canGoNext={active+1<rows.length || last<end}
      onClear={() => {window.getSelection()?.removeAllRanges(); setPicked("");}} locate={step}
      onLocate={props.onLocate} onTranslated={text=>{flow.translated(current,text); setBilingual(true);}}/>}
  </>;
}
