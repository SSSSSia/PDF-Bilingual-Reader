import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Note } from "../../lib/bridge";
import { colors, filterNotes, palette } from "../../lib/readerTools";
import { useTextMarks } from "../../lib/textMarks";
import { usePdfStore } from "../../stores/pdfStore";
import ReaderIcon from "./ReaderIcon";
import SelectionTools, { Swatches } from "./SelectionTools";
import { pageLabel, useNotebook, type NoteController } from "./useNotebook";
import "./notebook.css";

interface Props {
  id: string;
  title: string;
  mode: string;
  show: boolean;
  open: () => void;
  go: (page: number, blockId?: number) => void;
}

export default function NotebookPanel({id, title, mode, show, open, go}: Props) {
  const model=useNotebook(id,title,open);
  const version=usePdfStore(s=>s.result?.active_version);
  useTextMarks(model.notes,mode);
  return <>
    <SelectionTools key={mode+version} color={model.color} disabled={model.busy || !model.book}
      editing={model.editing} mark={model.mark} edit={model.edit}/>
    {model.undo && createPortal(<SavedHighlight model={model}/>,document.body)}
    {show && <NotebookContent model={model} go={n=>go(n.page,n.blockId ?? n.parts?.[0]?.blockId)}/>}
  </>;
}

export function SavedHighlight({model}:{model:NoteController}) {
  return <div className="reader-saved" role="status">
    <ReaderIcon name="check" size={16}/><span>已高亮</span>
    <button disabled={model.busy} onClick={model.undo}>撤销</button>
  </div>;
}

export function NotebookContent({model,go}:{model:NoteController;go:(n:Note)=>void}) {
  const {book,notes,draft,setDraft,remove,setRemove,error,busy,commit,conflict}=model;
  const [filter,setFilter]=useState(false);
  const [query,setQuery]=useState("");
  const [ink,setInk]=useState<Note["color"]|"all">("all");
  const [exporting,setExporting]=useState(false);
  const editor=useRef<HTMLTextAreaElement>(null);
  const visible=useMemo(()=>filterNotes(notes,query,ink),[notes,query,ink]);
  function resetFilter() { setFilter(false); setQuery(""); setInk("all"); }
  function download(pdf:boolean) { setExporting(false); void model.download(pdf); }
  useEffect(()=>{
    if (!notes.length || draft) { resetFilter(); setExporting(false); }
    if (draft) {
      editor.current?.closest(".reader-tool-body,.study-note-body")?.scrollTo(0,0);
      editor.current?.focus({preventScroll:true});
    }
  },[draft?.id,notes.length===0]);
  return <div className="reader-notebook">
      {model.notice && !draft && <p className="note-notice" role="status">{model.notice}</p>}
      {!book && !error && <p className="read-hint">正在读取本地笔记…</p>}
      {error && <div role="alert" className="mb-3 break-words text-xs leading-5 text-red-500">
        {error} <button className="underline" disabled={busy} onClick={model.refresh}>重新加载</button>
      </div>}
      {draft ? <div className="reader-draft" data-ink={draft.color}>
        <div className="reader-note-meta"><ReaderIcon name="page" size={15}/> {pageLabel(draft)}</div>
        <blockquote>{draft.quote}</blockquote>
        {conflict && <div className="note-conflict" role="alert">
          {conflict.current ? <>
            <strong>这条笔记在别处有更新</strong>
            <p>{colors[conflict.current.color]}色 · {conflict.current.text || "无批注"}</p>
          </> : <strong>这条笔记已在别处删除</strong>}
          <span>下方保留了你的草稿。另存不会改动其他笔记。</span>
        </div>}
        <Swatches value={draft.color} choose={color => setDraft({...draft,color})}/>
        <textarea ref={editor} className="input-field" rows={5} placeholder="写下想法（可选）"
          aria-label="批注内容" value={draft.text} maxLength={6000} disabled={busy}
          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) commit(); }}
          onChange={e => setDraft({...draft, text:e.target.value})}/>
        <div className="flex items-center justify-end gap-2">
          <button className="read-tool" disabled={busy} onClick={() => setDraft(undefined)}>{conflict ? "放弃草稿" : "取消"}</button>
          {conflict ? <button className="btn-primary" disabled={busy} onClick={()=>commit(true)}>另存为新笔记</button>
            : <button className="btn-primary" title="Ctrl + Enter" disabled={busy} onClick={()=>commit()}>保存批注</button>}
        </div>
      </div> : notes.length ? <>
        <div className="reader-note-actions">
          <span className="mr-auto">{filter ? visible.length+" / " : ""}{notes.length} 条</span>
          <button className="read-tool" aria-label="筛选批注" aria-pressed={filter} title="按文字和颜色筛选"
            onClick={() => filter ? resetFilter() : setFilter(true)}><ReaderIcon name="filter" size={16}/>筛选</button>
          <button className="read-tool" aria-label="导出笔记" title="导出全部笔记" aria-expanded={exporting}
            disabled={busy} onClick={()=>setExporting(!exporting)}>
            <ReaderIcon name="download" size={16}/>导出
          </button>
        </div>
        {exporting && <div className="note-exports">
          <button disabled={busy} onClick={()=>download(true)} aria-label="导出批注 PDF">
            <ReaderIcon name="page" size={18}/><span>带批注的 PDF<small>另存副本，无法精确定位的摘录以便签保留</small></span>
          </button>
          <button disabled={busy} onClick={()=>download(false)} aria-label="导出 Markdown">
            <ReaderIcon name="note" size={18}/><span>Markdown 笔记<small>包含全部摘录、批注、颜色与页码</small></span>
          </button>
        </div>}
        {filter && <div className="mb-4 space-y-3">
          <label className="reader-filter">
            <ReaderIcon name="search" size={16}/>
            <input type="search" autoFocus aria-label="搜索摘录或批注" placeholder="搜索摘录或批注" value={query}
              onChange={e => setQuery(e.target.value)}/>
          </label>
          <div className="flex items-center gap-3">
            <button className="read-tool" aria-pressed={ink==="all"} onClick={() => setInk("all")}>全部</button>
            <div className="reader-swatches">{palette.map(c => <button key={c} aria-label={colors[c]+"色"}
              data-ink={c} aria-pressed={ink === c} onClick={() => setInk(ink === c ? "all" : c)}>
              {ink === c && <ReaderIcon name="check" size={15}/>}
            </button>)}</div>
          </div>
        </div>}
        {!visible.length && <p className="read-hint py-4 text-center">没有匹配的摘录或批注</p>}
        {visible.map(n => <article key={n.id} data-ink={n.color} className="reader-note">
          <div className="reader-note-meta">
            <span className="reader-ink-dot" title={colors[n.color]+"色"}/>
            <button className="mr-auto" onClick={() => go(n)} title="定位摘录">
              {pageLabel(n)}{n.side === "translated" ? " · 译文" : n.side === "original" ? " · 原文" : ""}
            </button>
            <button className="read-tool" aria-label="编辑" title="编辑批注" disabled={busy} onClick={() => model.edit(n)}>
              <ReaderIcon name="note" size={15}/>
            </button>
            <button className="read-tool" aria-label="删除" title="删除批注" disabled={busy} onClick={() => setRemove(n)}>
              <ReaderIcon name="trash" size={15}/>
            </button>
          </div>
          {remove?.id===n.id && <div className="note-confirm" role="group" aria-label="确认删除">
            <p>删除这条高亮与批注？</p>
            <button className="read-tool" disabled={busy} onClick={()=>setRemove(undefined)}>取消</button>
            <button className="read-tool" disabled={busy} onClick={model.erase}>确认删除</button>
          </div>}
          <button className="reader-note-body" title="定位摘录" onClick={() => go(n)}>
            <span className="line-clamp-4">{n.quote}</span>
            {n.text && <span className="reader-note-text">{n.text}</span>}
          </button>
        </article>)}
      </> : book && <div className="reader-notes-empty">
        <div><ReaderIcon name="marker" size={23}/></div>
        <h3>还没有高亮或批注</h3>
        <p>在正文里选中文字，点「高亮」标记重点，或点「批注」记下想法。</p>
      </div>}
  </div>;
}
