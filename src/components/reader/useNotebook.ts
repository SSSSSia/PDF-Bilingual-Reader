import { useEffect, useRef, useState } from "react";
import { notebook, saveAnnotatedPdf, type Note, type Notebook } from "../../lib/bridge";
import { colors, palette } from "../../lib/readerTools";
import { sameMark } from "../../lib/studyMarks";
import { saveMarkdown } from "../../utils/export";

const colorKey = "pdf-reader.highlightColor";
const eventName = "reader:notes-updated";
const empty:Note[] = [];
function defaultColor(): Note["color"] {
  try { return palette.find(c => c === localStorage.getItem(colorKey)) ?? "yellow"; }
  catch { return "yellow"; }
}

export function pageLabel(n:Note) {
  const end=n.parts?.[n.parts.length-1]?.page;
  return end!=null && end>n.page ? `第 ${n.page+1}–${end+1} 页` : `第 ${n.page+1} 页`;
}

function markdown(notes:Note[],title:string) {
  const lines=notes.map(n=>`## ${pageLabel(n)} · ${colors[n.color]}色\n\n> ${n.quote.replace(/\n/g, "\n> ")}\n\n${n.text}`);
  return "# " + title + " · 阅读笔记\n\n" + lines.join("\n\n");
}

/** 同文献的阅读器与精读共用一份修订号。先完成落盘，再通知同窗口的其他视图。 */
export function useNotebook(id:string, title:string, open:()=>void) {
  const [book,setBook] = useState<Notebook>();
  const [draft,setDraft] = useState<Note>();
  const [remove,setRemove] = useState<Note>();
  const [color,choose] = useState(defaultColor);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [notice,notify] = useState("");
  const [undo,setUndo] = useState<Note[]>();
  const [attempt,reload] = useState(0);
  const notes=book?.notes ?? empty;
  const pending=useRef(false);
  const alive=useRef(false);
  const original=useRef<Note>();

  useEffect(()=>{
    if (!/^[a-f0-9]{16}$/.test(id)) return;
    let active=true;
    alive.current=true;
    notebook(id).then(next=>{
      if (!active) return;
      setBook(prev=>prev && prev.revision>next.revision ? prev : next);
      setError("");
    }).catch(e=>{ if(active) setError(String(e)); })
      .finally(()=>{if (active && attempt) setBusy(false);});
    return ()=>{ active=false; alive.current=false; };
  },[id,attempt]);

  useEffect(()=>{
    const changed=(event:Event)=>{
      const detail=(event as CustomEvent<{id:string; book:Notebook; source:object}>).detail;
      if(detail.source===alive || detail.id!==id || detail.book.revision<=(book?.revision ?? -1)) return;
      setUndo(undefined);
      setRemove(undefined);
      setBook(detail.book);
      setError("");
    };
    window.addEventListener(eventName,changed);
    return ()=>window.removeEventListener(eventName,changed);
  },[id,book]);

  useEffect(()=>{
    if (!undo) return;
    const timeout=setTimeout(()=>setUndo(undefined),4500);
    return ()=>clearTimeout(timeout);
  },[undo]);

  function remember(c:Note["color"]) {
    choose(c);
    try {localStorage.setItem(colorKey,c);} catch { /* 仅当前会话 */ }
  }
  function edit(n:Note) {
    if (draft) { open(); return; }
    const existing=notes.find(prev=>prev.id===n.id) ?? notes.find(prev=>sameMark(prev,n));
    const current=existing ? {...existing,parts:existing.parts ?? n.parts,
      text:existing.text || n.text} : n;
    original.current=existing;
    setDraft(current);
    setUndo(undefined);
    setRemove(undefined);
    notify("");
    open();
  }
  async function save(next:Note[],action:"edit"|"mark"|"delete"|"undo") {
    if (pending.current || busy || !book) return;
    pending.current=true;
    setBusy(true);
    setUndo(undefined);
    setError(""); notify("");
    try {
      const saved=await notebook(id,{revision:book.revision,notes:next});
      if (alive.current) {
        setBook(saved);
        if (action==="edit") setDraft(undefined);
        if (action==="mark") setUndo(notes);
      }
      window.dispatchEvent(new CustomEvent(eventName,{detail:{id,book:saved,source:alive}}));
    } catch(e) {
      if (alive.current) {setError(String(e)); open();}
    } finally {
      pending.current=false;
      if (alive.current) {setBusy(false);setRemove(undefined);}
    }
  }
  function mark(n:Note) {
    remember(n.color);
    const same=notes.find(old=>sameMark(old,n));
    if (same && same.id===draft?.id) {
      setDraft({...draft,color:n.color}); open(); return;
    }
    const next=same ? notes.map(old=>old===same ? {...old,color:n.color,parts:old.parts ?? n.parts} : old) : [n,...notes];
    void save(next,"mark");
  }
  // 重新加载只更新已保存的快照。保留草稿及开始编辑时的版本，防止误覆盖另一窗口的更改。
  const initial=original.current;
  const current=draft && (initial ? notes.find(n=>n.id===initial.id) : notes.find(n=>sameMark(n,draft)));
  const conflict=draft && (initial ? !current || current.text!==initial.text || current.color!==initial.color ||
    current.page!==initial.page || current.quote!==initial.quote || current.side!==initial.side ||
    current.start!==initial.start || current.blockId!==initial.blockId ||
    JSON.stringify(current.parts)!==JSON.stringify(initial.parts) : !!current) ? {current} : undefined;
  function commit(copy=false) {
    if (!draft || (conflict && !copy)) return;
    remember(draft.color);
    const note=copy ? {...draft,id:crypto.randomUUID()} : draft;
    void save([note,...notes.filter(n=>n.id!==note.id)],"edit");
  }
  async function download(pdf:boolean) {
    if (!book || pending.current) return;
    setBusy(true); pending.current=true; setError(""); notify("");
    try {
      if (pdf) {
        const result=await saveAnnotatedPdf(id,book.revision,title);
        if (result) notify(`已导出 PDF 副本 · ${result[0]} 处高亮 · ${result[1]} 条便签`);
      } else if (await saveMarkdown(markdown(notes,title),title+"-批注.md")) {
        notify("已导出全部笔记");
      }
    } catch(e) {setError(String(e));}
    finally {pending.current=false; setBusy(false);}
  }
  const dirty=!!draft && (draft.text!==(original.current?.text ?? "") ||
    (!!original.current && draft.color!==original.current.color));
  return {notes,book,editing:!!draft,busy,color,error,notice,draft,setDraft,dirty,conflict,remove,setRemove,
    mark,edit,commit,download,undo:undo ? ()=>void save(undo,"undo") : undefined,
    erase:()=>{if (remove) void save(notes.filter(n=>n.id!==remove.id),"delete");},
    refresh:()=>{setUndo(undefined);setRemove(undefined);setBusy(true);reload(a=>a+1);}};
}
export type NoteController=ReturnType<typeof useNotebook>;
