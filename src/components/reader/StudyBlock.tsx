import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { ReflowPreview, StudyEntry } from "../../lib/bridge";
import { studyMark } from "../../lib/studyNavigation";
import { sourceCrop } from "../../lib/study";
import ReaderIcon from "./ReaderIcon";
import { rangesFor, type Span } from "../../lib/studyMarks";
import { useStudyMarks } from "./StudyNotebook";

export type StudyBlockData = ReflowPreview["blocks"][number];

function Illustration({block, image}: {block:StudyBlockData; image?:HTMLImageElement}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const crop = image && sourceCrop(block.boxes[0], image.naturalWidth, image.naturalHeight);
  useLayoutEffect(() => {
    if (!canvas.current || !image || !crop) return;
    const {x,y,width,height} = crop;
    canvas.current.getContext("2d")?.drawImage(image, x,y,width,height, 0,0,width,height);
  }, [image, block]);
  if (!crop) return <em><ReaderIcon name="page" size={15}/>
    {image ? "请在 PDF 原页查看" : "正在载入原图…"}</em>;
  return <canvas className="study-illustration" role="img" aria-label={block.text} ref={canvas}
    width={crop.width} height={crop.height}/>;
}

type Props = {
  spans:Span[];
  hit?:StudyEntry;
  block:StudyBlockData; index:number; active:boolean; image?:HTMLImageElement;
  bilingual:boolean; onSelect:()=>void;
  row?:number; page?:number; children?:ReactNode;
};

export default function StudyBlock({block, index, active, image, bilingual, onSelect, row, page, children, hit, spans}: Props) {
  const notebook=useStudyMarks()!;
  const range = hit && !hit.note && active ? studyMark(block.text,hit) : undefined;
  function painted(text:string,side:"original"|"translated") {
    const ranges=rangesFor(spans,side,text,notebook.marks);
    const decorate=(from:number,to:number) => {
      const selected=ranges.filter(r=>r.end>from && r.start<to);
      if (!selected.length) return text.slice(from,to);
      const edges=new Set([from,to]);
      for (const r of selected) {
        edges.add(Math.max(from,r.start));
        edges.add(Math.min(to,r.end));
      }
      const stops=[...edges].sort((a,b)=>a-b);
      return stops.slice(1).map((end,i)=>{
        const start=stops[i];
        const matches=selected.filter(r=>r.start<=start && r.end>=end);
        const note=(matches.find(r=>r.note.id===hit?.note?.id) ?? matches[0])?.note;
        const word=text.slice(start,end);
        return !note ? word : <span key={start} data-ink={note.color} data-note-id={note.id}
          className={"study-ink"+(note.id===hit?.note?.id ? " study-ink-target" : "")}
          title={note.text || "编辑这条高亮"} onClick={e=>{
            e.stopPropagation();
            if (window.getSelection()?.isCollapsed) notebook.edit(note);
          }}>{word}</span>;
      });
    };
    if (!range || side!=="original") return decorate(0,text.length);
    return <>{decorate(0,range[0])}<mark>{decorate(...range)}</mark>{decorate(range[1],text.length)}</>;
  }
  return <li data-index={index} data-row={row} data-page={page} className={block.level ? "study-heading" : undefined}>
    {children}
    <div className="study-block" role="button" tabIndex={active ? 0 : -1}
      aria-pressed={active} data-level={block.level} onClick={onSelect}
      onKeyDown={e => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}>
      <span className="study-number" aria-hidden="true">{String(index+1).padStart(2, "0")}</span>
      <div className="min-w-0">
        {block.figure ? <Illustration block={block} image={image}/> : <>
          <div className="study-original">{painted(block.text,"original")}</div>
          {bilingual && block.translation && <div className="study-translation"
            title={block.translation_source === "version" ? "所选版本的译文" : "单段翻译缓存"}>
            {painted(block.translation,"translated")}
          </div>}
        </>}
      </div>
    </div>
    {block.extracted && <details className="study-excerpt">
      <summary onClick={onSelect}>部分符号未能还原，查看提取文字</summary>
      <p>{block.extracted}</p>
    </details>}
  </li>;
}
