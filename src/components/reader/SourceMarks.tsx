import { useRef, useState, type ReactNode, type PointerEvent, type MouseEvent } from "react";
import { glyphAt, sourceSelection, type SelectionNote } from "../../lib/studyMarks";
import type { PageBox, ReflowPreview, StudyEntry } from "../../lib/bridge";
import { useStudyMarks } from "./StudyNotebook";

function position([x,y,r,b]:PageBox) {
  return {left:x*100+"%",top:y*100+"%",width:(r-x)*100+"%",height:(b-y)*100+"%"};
}
function boxesAt(note:SelectionNote|undefined,page:number) {
  return note?.parts?.flatMap(p=>p.page===page ? p.boxes : []) ?? [];
}

export type PickSource=(index:number,text:string)=>()=>void;

export default function SourceMarks({data,zoom,hit,children,onPick}:{
  data:ReflowPreview; zoom:number; hit?:StudyEntry; children:ReactNode;
  onPick?:PickSource;
}) {
  const notebook=useStudyMarks();
  const active=useRef<{pointer:number; first:number; x:number; y:number; last?:number}>();
  const blockClick=useRef(false);
  const [drag,setDrag]=useState<SelectionNote>();
  const notes=notebook?.marks.get(data.page) ?? [];
  const enabled=!!notebook && !!data.lines?.length;

  function start(e:PointerEvent<HTMLDivElement>) {
    blockClick.current=false;
    if (!enabled || !e.isPrimary || e.button!==0 || e.pointerType==="touch") return;
    const rect=e.currentTarget.getBoundingClientRect();
    const first=glyphAt(data,(e.clientX-rect.left)/rect.width,(e.clientY-rect.top)/rect.height);
    if (first==null) return;
    active.current={pointer:e.pointerId,first,x:e.clientX,y:e.clientY};
    // 将捕获留在原段落按钮，短按仍能选段。移出纸面再松开也能结束拖选。
    (e.target as Element).setPointerCapture(e.pointerId);
  }
  function move(e:PointerEvent<HTMLDivElement>) {
    const state=active.current;
    if (!state || e.pointerId!==state.pointer || !e.buttons) return;
    if (state.last==null && Math.hypot(e.clientX-state.x,e.clientY-state.y)<3) return;
    const rect=e.currentTarget.getBoundingClientRect();
    const last=glyphAt(data,(e.clientX-rect.left)/rect.width,(e.clientY-rect.top)/rect.height,true);
    if (last==null || last===state.last) return;
    state.last=last;
    setDrag(sourceSelection(data,state.first,last));
  }
  function cancel() {active.current=undefined;setDrag(undefined);}
  function finish(e:PointerEvent<HTMLDivElement>) {
    const state=active.current;
    if (!state || e.pointerId!==state.pointer) return;
    cancel();
    if (state.last==null) return;
    blockClick.current=true;
    const selected=sourceSelection(data,state.first,state.last);
    if (!selected) {
      notebook?.warn("选文过长或没有文字，请缩小选区");
      return;
    }
    const rect=e.currentTarget.getBoundingClientRect();
    const boxes=boxesAt(selected,data.page);
    if (!boxes.length) return;
    const index=selected.parts?.[0]?.index;
    const clear=index!=null ? onPick?.(index,selected.quote) : undefined;
    const top=Math.min(...boxes.map(b=>b[1])), bottom=Math.max(...boxes.map(b=>b[3]));
    notebook?.pick(selected,{x:rect.left+rect.width*(boxes[0][0]+boxes[0][2])/2,
      top:rect.top+rect.height*top,bottom:rect.top+rect.height*bottom},clear,
      selected.side==="original" || !selected.quote.includes("\n"));
  }
  function click(e:MouseEvent<HTMLDivElement>) {
    if (blockClick.current) {
      blockClick.current=false;
      e.preventDefault(); e.stopPropagation(); return;
    }
    if (!notebook || !notes.length || !e.detail) return;
    const rect=e.currentTarget.getBoundingClientRect();
    const x=(e.clientX-rect.left)/rect.width,y=(e.clientY-rect.top)/rect.height;
    const note=notes.find(n=>boxesAt(n,data.page).some(b=>x>=b[0] && y>=b[1] && x<=b[2] && y<=b[3]));
    if (note) {e.stopPropagation();notebook.edit(note);}
  }

  return <div className={"relative shadow-sm"+(enabled ? " study-selectable" : "")} style={{width:zoom*100+"%"}}
    onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={cancel}
    onLostPointerCapture={cancel} onClickCapture={click}>
    {children}
    {notes.map(n=>n.side==="translated" ? null : boxesAt(n,data.page).map((r,i)=>
      <span key={n.id+":"+i} data-ink={n.color} data-note-id={n.id} aria-hidden="true"
        className={"study-source-ink"+(hit?.note?.id===n.id ? " study-source-target" : "")} style={position(r)}/>))}
    {boxesAt(drag ?? notebook?.selection,data.page).map((r,i)=>
      <span className="study-source-drag" key={i} aria-hidden="true" style={position(r)}/>)}
  </div>;
}
