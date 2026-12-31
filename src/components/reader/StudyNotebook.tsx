import { createContext, useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Note, StudyEntry } from "../../lib/bridge";
import { notesByPage, quoteSelection, type SelectionNote, type Span, type MarkIndex } from "../../lib/studyMarks";
import type { TextAnchor } from "../../lib/readerTools";
import { useNotebook } from "./useNotebook";
import { NotebookContent, SavedHighlight } from "./NotebookPanel";
import { SelectionPopup, type Picked } from "./SelectionTools";
import ReaderIcon from "./ReaderIcon";
import "./studyNotes.css";

type SelectionResult = { value:SelectionNote; anchor:TextAnchor; row:number; single:boolean };
type Tools = {
  marks:MarkIndex;
  selection?:SelectionNote;
  pick:(value:SelectionNote,anchor:TextAnchor,clear?:()=>void,single?:boolean)=>void;
  edit:(note:Note)=>void;
  warn:(message:string)=>void;
};
export const StudyMarks = createContext<Tools|undefined>(undefined);
export const useStudyMarks = () => useContext(StudyMarks);

/** 只从正文容器读取文字。选区跨段也不把段号、图注按钮、另一语言混进摘录。 */
export function captureSelection(root:HTMLOListElement, getSpans:(row:number)=>Span[]):SelectionResult|null|undefined {
  const selection=window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range=selection.getRangeAt(0);
  const bodyOf=(node:Node)=>(node instanceof Element ? node : node.parentElement)
    ?.closest<HTMLElement>(".study-original,.study-translation");
  const first=bodyOf(range.startContainer), last=bodyOf(range.endContainer);
  if (!first || !last || !root.contains(first) || !root.contains(last)) return null;
  const translated=first.classList.contains("study-translation");
  if (translated!==last.classList.contains("study-translation")) return null;
  const bodies=Array.from(root.querySelectorAll<HTMLElement>(translated ? ".study-translation" : ".study-original"));
  const firstRow=bodies.indexOf(first), lastRow=bodies.indexOf(last);
  if (firstRow<0 || lastRow<firstRow) return null;
  const values:SelectionNote[]=[];
  let row:number|undefined;
  for(const body of bodies.slice(firstRow,lastRow+1)) {
    const parent=body.closest<HTMLElement>("li[data-index]");
    if (!parent) return null;
    const at=Number(parent.dataset.row ?? parent.dataset.index);
    const text=body.textContent ?? "";
    const cursor=range.cloneRange();
    cursor.selectNodeContents(body);
    let from=0, to=text.length;
    if (body===first) {
      cursor.setEnd(range.startContainer,range.startOffset);
      from=cursor.toString().length;
    }
    if (body===last) {
      cursor.setEnd(range.endContainer,range.endOffset);
      to=cursor.toString().length;
    }
    if (!text.slice(from,to).trim()) continue;
    if (to-from>6000) throw new Error("选文超过 6000 字，请分段标记");
    const n=quoteSelection(getSpans(at),translated ? "translated" : "original",text,from,to);
    if (!n) return null;
    row??=at;
    values.push(n);
  }
  if (row==null || !values.length) return null;
  const value:SelectionNote=values.length===1 ? values[0] : {
    page:values[0].page,side:values[0].side,quote:values.map(v=>v.quote).join("\n"),
    parts:values.flatMap(v=>v.parts ?? []),
  };
  const pane=root.getBoundingClientRect();
  const line=Array.from(range.getClientRects()).find(r=>r.width && r.bottom>=pane.top && r.top<pane.bottom)
    ?? range.getBoundingClientRect();
  const anchor={x:line.left+line.width/2,top:line.top,bottom:Math.min(pane.bottom,range.getBoundingClientRect().bottom)};
  return {value,row,anchor,single:values.length===1};
}

export function useStudyNotebook(id:string,title:string,root:RefObject<HTMLDialogElement>,
  pageKey:string, closeNavigation:()=>void, jump:(entry:StudyEntry)=>void) {
  const [opened,show]=useState(false);
  const [picked,select]=useState<Picked>();
  const [discard,confirmDiscard]=useState(false);
  const [message,warn]=useState("");
  const clearPicked=useRef<()=>void>();
  const drawer=useRef<HTMLElement>(null);
  function open() {
    closeNavigation();
    show(true);
  }
  const model=useNotebook(id,title,open);
  const marks=useMemo(()=>notesByPage(model.notes),[model.notes]);

  function hideSelection(clear=true) {
    if (clear) {
      clearPicked.current?.();
      if (picked) window.getSelection()?.removeAllRanges();
    }
    clearPicked.current=undefined;
    select(undefined);
  }
  function pick(value:SelectionNote,anchor:TextAnchor,clear?:()=>void,single=true) {
    if ((value.parts?.length ?? 0)>128 || value.quote.length>6000 ||
        (value.parts?.reduce((n,p)=>n+p.boxes.length,0) ?? 0)>512) {
      warn("选择范围过大，请分段标记");
      return;
    }
    if (!model.book) { open(); return; }
    if (!model.draft) show(false);
    clearPicked.current=clear;
    select({anchor,note:{...value,id:crypto.randomUUID(),color:model.color,text:""},truncated:false,
      markOnly:!single || value.side==="translated"});
  }
  function edit(note:Note) {
    if (picked || model.busy) return;
    model.edit(note);
  }
  function closeDrawer() {
    if (model.busy) return;
    if (model.remove) {model.setRemove(undefined);return;}
    if (discard) {confirmDiscard(false);return;}
    if (model.dirty) {confirmDiscard(true);return;}
    model.setDraft(undefined);
    show(false);
    root.current?.focus({preventScroll:true});
  }
  function escape() {
    if (picked) {hideSelection();return true;}
    if (opened) {closeDrawer();return true;}
    return false;
  }
  function canClose() {
    if (model.busy) {warn("正在保存，请稍候");return false;}
    if (model.dirty) {show(true);confirmDiscard(true);return false;}
    return true;
  }
  function go(note:Note) {
    const part=note.parts?.[0];
    jump({page:note.page,level:0,text:part?.quote ?? note.quote,boxes:part?.boxes ?? [],note});
    model.setRemove(undefined);
    show(false);
  }
  function outside(target:EventTarget|null) {
    if (!(target instanceof Element) || target.closest(".reader-selection")) return;
    if (picked) hideSelection(!target.closest(".study-actions"));
    if (opened && !target.closest(".study-notes,.study-notes-trigger") && !model.draft && !model.busy) {
      show(false); model.setRemove(undefined);
    }
  }
  useEffect(()=>{
    select(undefined);
    clearPicked.current=undefined;
    if (!id) {show(false); model.setDraft(undefined); confirmDiscard(false);}
  },[pageKey,id]);
  useEffect(()=>{
    if (!model.draft) confirmDiscard(false);
  },[model.draft]);
  useEffect(()=>{
    if (!message) return;
    const timer=setTimeout(()=>warn(""),4000);
    return ()=>clearTimeout(timer);
  },[message]);
  useEffect(()=>{
    if (!picked) return;
    const close=()=>hideSelection(false);
    const wheel=(event:WheelEvent)=>{
      if (event.target instanceof Element && event.target.closest(".study-list,.reflow-source")) close();
    };
    window.addEventListener("resize",close);
    root.current?.addEventListener("wheel",wheel);
    const host=root.current;
    return ()=>{window.removeEventListener("resize",close); host?.removeEventListener("wheel",wheel);};
  },[picked]);
  const trigger=<button className="read-tool study-notes-trigger" type="button" aria-label="精读笔记"
    aria-expanded={opened} title="高亮与批注" onClick={()=>opened ? closeDrawer() : open()}>
    <ReaderIcon name="note" size={16}/><span>笔记</span>
    {!!model.notes.length && <small>{model.notes.length}</small>}
  </button>;
  const layers=<>
    {opened && <aside className="study-notes" ref={drawer} aria-label="精读笔记" onKeyDown={e=>e.stopPropagation()}>
      <div className="study-note-header">
        <ReaderIcon name="marker" size={16}/><h3>{model.draft ? "编辑批注" : "高亮与批注"}</h3>
        <button className="read-tool" title="关闭笔记 (Esc)" aria-label="关闭笔记" onClick={closeDrawer}>
          <ReaderIcon name="close" size={16}/></button>
      </div>
      {discard && <div role="alert" className="note-confirm">
        <p>放弃尚未保存的批注？</p>
        <button className="read-tool" onClick={()=>{confirmDiscard(false);drawer.current?.querySelector("textarea")?.focus();}}>继续编辑</button>
        <button className="read-tool" onClick={()=>{confirmDiscard(false);model.setDraft(undefined);show(false);}}>放弃草稿</button>
      </div>}
      <div className="study-note-body" hidden={discard}>
        <NotebookContent model={model} go={go}/>
      </div>
    </aside>}
    {picked && <SelectionPopup key={picked.note.id} {...picked} study color={model.color}
      disabled={model.busy || !model.book} editing={!!model.draft} mark={model.mark} edit={model.edit}
      close={()=>hideSelection()}/>}
    {message ? <div className="reader-saved" role="status">{message}</div> :
      model.undo && <SavedHighlight model={model}/>}
  </>;
  return {context:{marks,pick,edit,selection:picked?.note,warn},layers,trigger,escape,canClose,outside,opened,
    draft:!!model.draft, hide:()=>{if(!model.draft)show(false);hideSelection();}};
}
