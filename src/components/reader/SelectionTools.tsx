import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useConfigStore } from "../../stores/configStore";
import { translateSelection, type Note } from "../../lib/bridge";
import { colors, palette, placeTools, type TextAnchor } from "../../lib/readerTools";
import { locateSelection } from "../../lib/textMarks";
import ReaderIcon from "./ReaderIcon";
import "./selection.css";

type Color = Note["color"];
export type Picked = { anchor: TextAnchor; note: Note; truncated: boolean; markOnly?:boolean };
interface Props {
  color: Color;
  disabled: boolean;
  editing: boolean;
  mark: (note: Note) => void;
  edit: (note: Note) => void;
}

export function Swatches({value, choose}: {value:Color; choose:(color:Color)=>void}) {
  return <div className="reader-swatches" role="group" aria-label="高亮颜色">
    {palette.map(c => <button key={c} type="button" data-ink={c} aria-pressed={value === c}
      aria-label={colors[c]+"色"} title={colors[c]+"色"} onClick={() => choose(c)}>
      {value === c && <ReaderIcon name="check" size={15}/>}
    </button>)}
  </div>;
}

// 不修改正文中的文本节点。监听双击以兼容 PDF 文字层的自定义选词。
export default function SelectionTools(props: Props) {
  const [picked, setPicked] = useState<Picked>();
  useEffect(() => {
    const hide = () => setPicked(undefined);
    const inside = (target: EventTarget | null) => target instanceof Element && !!target.closest(".reader-selection");
    const capture = (e: MouseEvent | KeyboardEvent) => {
      if (inside(e.target)) return;
      if (e instanceof KeyboardEvent) {
        if (e.key === "Escape" && document.querySelector(".reader-selection") && !document.querySelector("dialog[open]")) {
          e.preventDefault();
          hide();
          return;
        }
        if (e.type !== "keyup" || !e.shiftKey || !/^(Arrow|End|Home)/.test(e.key)) return;
      } else if (e.button !== 0 || !(e.target instanceof Element) || !e.target.closest("[data-reader-scroll]")) return;
      const sel = window.getSelection();
      if (!sel?.rangeCount || sel.isCollapsed) return hide();
      const range = sel.getRangeAt(0);
      const position = locateSelection(range);
      if (!position) return hide();
      const bounds = range.getBoundingClientRect();
      const line = Array.from(range.getClientRects()).find(r => r.width && r.height && r.bottom >= 0);
      const x = line ? line.left + line.width / 2 : bounds.left + bounds.width / 2;
      const note = {...position, id:crypto.randomUUID(), text:"", color:props.color};
      setPicked({note, truncated:sel.toString().trim().length > 6000,
        anchor:{x,top:bounds.top,bottom:bounds.bottom}});
    };
    const dismiss = (e:Event) => { if (!inside(e.target)) hide(); };
    document.addEventListener("mouseup", capture);
    document.addEventListener("dblclick", capture);
    document.addEventListener("keydown", capture);
    document.addEventListener("keyup", capture);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", hide);
    return () => {
      document.removeEventListener("mouseup", capture);
      document.removeEventListener("dblclick", capture);
      document.removeEventListener("keydown", capture);
      document.removeEventListener("keyup", capture);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", hide);
    };
  }, [props.color]);

  return picked ? createPortal(<SelectionPopup key={picked.note.id} {...props} {...picked}
    close={() => { setPicked(undefined); window.getSelection()?.removeAllRanges(); }}/>, document.body) : null;
}

export function SelectionPopup({anchor,note,truncated,color,disabled,editing,mark,edit,close,study,markOnly}:
  Props & Picked & {close:()=>void;study?:boolean}) {
  const root = useRef<HTMLDivElement>(null);
  const [picker, setPicker] = useState(false);
  const [loading, setLoading] = useState(false);
  const [translation, setTranslation] = useState<{translated:string;cached:boolean}>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const config = useConfigStore(s => s.config?.translate);
  const unavailable = !config?.api_key?.trim() ? "离线阅读，划词翻译需配置翻译 API Key"
    : Array.from(note.quote).length > 2000 ? "请选择 2000 字以内的文字翻译" : "";
  const cannotEdit = disabled || editing;

  useLayoutEffect(() => {
    const el = root.current!;
    const place = () => {
      const rect = (study ? el.closest("dialog") : document.querySelector("[data-reader-scroll]"))?.getBoundingClientRect();
      const p = placeTools(anchor,el.offsetWidth,el.offsetHeight,window.innerWidth,window.innerHeight,rect);
      el.style.left = p.left + "px";
      el.style.top = p.top + "px";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [anchor,study]);

  async function translate() {
    if (unavailable || loading || translation) return;
    setPicker(false);
    setLoading(true);
    setError("");
    try { setTranslation(await translateSelection(note.quote)); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      window.setTimeout(() => setCopied(""), 1600);
    } catch { setError("复制失败，请选中文字后按 Ctrl+C"); }
  }
  function highlight(c:Color) { mark({...note,color:c}); close(); }
  function annotate(text = "") { edit({...note,text}); close(); }
  const resultOpen = loading || translation || error;

  return <div ref={root} role="group" aria-label="选文操作" className="reader-selection"
    onMouseDown={e => { if ((e.target as Element).closest("button")) e.preventDefault(); }}>
    {!loading && !translation && <div className="selection-actions">
      {!markOnly && <><button aria-label="划词翻译" className="selection-translate"
        disabled={!!unavailable || loading || !!translation} onClick={() => void translate()}
        title={unavailable || "仅将选中的文字发送给当前翻译服务，可能消耗额度"}>
        <ReaderIcon name="languages"/>翻译
      </button>
      <span className="selection-sep" /></>}
      <button disabled={disabled} onClick={() => highlight(color)} title={colors[color]+"色高亮"}>
        <span className="selection-marker" data-ink={color}><ReaderIcon name="marker" /></span>高亮
      </button>
      <button disabled={disabled} aria-label="选择高亮颜色" title="选择颜色并高亮" className="selection-picker"
        aria-expanded={picker} onClick={() => setPicker(!picker)}><ReaderIcon name="down" size={14}/></button>
      <button aria-label="高亮并批注" title={editing ? "请先保存正在编辑的批注" : "高亮并批注"}
        disabled={cannotEdit} onClick={() => annotate()}><ReaderIcon name="note"/>批注</button>
      <span className="selection-sep" />
      <button aria-label={study ? "复制摘录" : "复制选文"} disabled={truncated} title="复制选文" onClick={() => void copy(note.quote)}>
        <ReaderIcon name={copied === note.quote ? "check" : "copy"} size={16}/>
      </button>
    </div>}
    {picker && <Swatches value={color} choose={highlight}/>}
    {truncated && <p className="read-hint px-3 pb-1">仅保留前 6000 字，可按 Ctrl+C 复制全部。</p>}
    {!!resultOpen && <div className="selection-result">
      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
        <span className="flex items-center gap-1.5"><ReaderIcon name="languages" size={16}/>
          {loading ? "正在翻译…" : translation?.cached ? "划词翻译 · 来自缓存" : "划词翻译"}
        </span>
        <button aria-label="关闭划词翻译" onClick={close}><ReaderIcon name="close" size={16}/></button>
      </div>
      {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
      {translation && <>
        <p role="status">{translation.translated}</p>
        <div className="flex items-center justify-between">
          <button disabled={disabled} title="高亮选中的原文" onClick={() => highlight(color)}>
            <span className="selection-marker" data-ink={color}><ReaderIcon name="marker" size={15}/></span>高亮
          </button>
          <button onClick={() => void copy(translation.translated)}>
            <ReaderIcon name={copied === translation.translated ? "check" : "copy"} size={15}/>复制译文
          </button>
          <button disabled={cannotEdit || translation.translated.length > 6000}
            title={translation.translated.length > 6000 ? "译文超过批注的 6000 字上限" : "加入批注"}
            onClick={() => annotate(translation.translated)}>
            <ReaderIcon name="note" size={15}/>加入批注
          </button>
        </div>
      </>}
    </div>}
  </div>;
}
