import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReflowPreview, StudyEntry } from "../../lib/bridge";
import PageSource, { type ZoomProps } from "./PageSource";
import StudyBlock from "./StudyBlock";
import StudyActions from "./StudyActions";
import { captureSelection, useStudyMarks } from "./StudyNotebook";
import { spanFor } from "../../lib/studyMarks";
import ReaderIcon from "./ReaderIcon";

export type StudyStyle = ZoomProps & {
  hit?:StudyEntry; unlinked?:boolean;
  font:number; setFont:(n:number)=>void;
  solo:boolean; setSolo:(on:boolean)=>void;
  bilingual:boolean; setBilingual:(on:boolean)=>void;
};

type Props = StudyStyle & {
  data:ReflowPreview; initialIndex?:number;
  record:(index:number)=>void;
  rememberTranslation:(index:number, text:string)=>void;
  onLocate?:()=>void;
};

export function StudyOptions({font,setFont,bilingual,setBilingual,solo,setSolo,hasTranslation}:
  Omit<StudyStyle, keyof ZoomProps> & {hasTranslation:boolean}) {
  return <div className="study-options">
    <button className="read-tool" aria-label="缩小精读字号" disabled={font <= 13}
      onClick={() => setFont(font-1)}>A−</button>
    <button className="read-tool" aria-label="放大精读字号" disabled={font >= 24}
      onClick={() => setFont(font+1)}>A+</button>
    {hasTranslation && <button className="read-tool" aria-pressed={bilingual}
      aria-label="显示译文" title={bilingual ? "隐藏译文" : "显示译文"}
      onClick={() => setBilingual(!bilingual)}><ReaderIcon name="languages" size={15}/>译文</button>}
    <button className="read-tool" aria-pressed={solo} onClick={() => setSolo(!solo)}
      title={solo ? "恢复原页对照" : "隐藏左侧原页，专注阅读"}>
      <ReaderIcon name={solo ? "preview" : "page"} size={15}/>{solo ? "对照原页" : "单栏"}
    </button>
  </div>;
}

export default function StudyPage({data, initialIndex=0, zoom, setZoom, solo, setSolo, font, setFont,
  bilingual, setBilingual, record, rememberTranslation, onLocate, hit, unlinked}: Props) {
  const {blocks} = data;
  const [index, select] = useState(initialIndex < blocks.length ? initialIndex : 0);
  const [image, setImage] = useState<HTMLImageElement>();
  const [picked, setPicked] = useState<string | null>("");
  const notebook=useStudyMarks()!;
  const list = useRef<HTMLOListElement>(null);
  const current = blocks[index];
  const alone = solo && !!current;
  const translated = blocks.filter(b => b.translation).length;

  function locate(i:number, focus=false) {
    if (!blocks[i]) return;
    setPicked("");
    select(i);
    record(i);
    const item = list.current?.children[i];
    if (focus) item?.querySelector<HTMLElement>(".study-block")?.focus({preventScroll:true});
    item?.scrollIntoView({block:"nearest"});
  }

  useLayoutEffect(() => {
    const container = list.current;
    if (!container) return;
    const show = () => {
      const mark = container.querySelector(".study-original mark, .study-ink-target");
      (mark ?? container.children[index])?.scrollIntoView({block:mark ? "center" : "nearest"});
    };
    show();
    const observer = new ResizeObserver(show);
    observer.observe(container);
    return () => observer.disconnect();
  }, [index, font, alone, bilingual, image]);

  useEffect(() => {
    const dialog = list.current?.closest("dialog");
    function key(e: KeyboardEvent) {
      if (e.target instanceof Element && e.target.closest(".study-navigation,.study-notes,.reader-selection,textarea")) return;
      if (e.target instanceof HTMLInputElement || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        locate(index + (e.key === "ArrowDown" ? 1 : -1), true);
      }
    }
    dialog?.addEventListener("keydown", key);
    return () => dialog?.removeEventListener("keydown", key);
  });

  function pickText() {
    try {
      const choice=captureSelection(list.current!,i=>spanFor(data,i));
      if (!choice) return setPicked(choice===null ? null : "");
      const {row,anchor,value}=choice;
      select(row);
      record(row);
      setPicked(choice.single && value.side==="original" ? value.quote : null);
      notebook.pick(value,anchor,()=>setPicked(""),choice.single);
    } catch(e) {
      notebook.warn(e instanceof Error ? e.message : "无法定位选文");
      setPicked(null);
    }
  }

  return <>
    <div className={"reflow-compare study-compare" + (alone ? " study-solo" : "")}>
      <PageSource data={data} selected={unlinked ? -1 : index} onSelect={locate} onReady={setImage} hit={hit}
        onPick={(i,text)=>{locate(i);setPicked(text);return ()=>setPicked("");}}
        zoom={zoom} setZoom={setZoom} hidden={alone}/>
      <section aria-label="逐段精读">
        <h3>
          <span className="study-count">{translated > 0
            ? `本页译文 ${translated} / ${blocks.filter(b => !b.figure).length}`
            : current ? `本页共 ${blocks.length} 项` : "原文"}</span>
          {current && <StudyOptions font={font} setFont={setFont} hasTranslation={translated>0}
            bilingual={bilingual} setBilingual={setBilingual} solo={alone} setSolo={setSolo}/>}
        </h3>
        {current ? <ol ref={list} className="study-list" style={{fontSize:font}}
          onMouseUp={pickText} onKeyUp={e => {if (e.shiftKey) pickText();}}>
          {blocks.map((b, i) => <StudyBlock key={i} index={i} block={b} spans={spanFor(data,i)} active={!unlinked && i === index} image={image} hit={hit}
            bilingual={bilingual} onSelect={() => {
              if (!window.getSelection()?.isCollapsed) return;
              setPicked("");
              select(i);
              record(i);
            }}/>)}
        </ol> : <p className="reflow-status">这一页没有可重排的文字。可以查看左侧原页，或翻到下一页。</p>}
      </section>
    </div>
    {unlinked ? <UnlinkedHit hit={hit}/> :
    current ? <StudyActions key={index} block={current} page={data.page} index={index} count={blocks.length}
      picked={picked} onClear={() => {window.getSelection()?.removeAllRanges(); setPicked("");}}
      locate={locate} onLocate={onLocate} onTranslated={text => {
        rememberTranslation(index,text);
        setBilingual(true);
      }}/> : <footer>当前仅显示 PDF 原页，未发起在线识别。</footer>}
  </>;
}

export function UnlinkedHit({hit}:{hit?:StudyEntry}) {
  return <footer role="status">{hit?.note
    ? "已定位至批注所在页，当前正文没有可核实的对应段落。"
    : hit?.boxes.length
    ? "已在 PDF 原页标出位置，未能对应到唯一段落。"
    : "已定位到书签所在页，未能确定具体段落。"}</footer>;
}
