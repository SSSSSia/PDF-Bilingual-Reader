import { useLayoutEffect, useRef } from "react";
import type { ReflowPreview, StudyEntry } from "../../lib/bridge";
import ReaderIcon from "./ReaderIcon";
import SourceMarks, { type PickSource } from "./SourceMarks";

export type ZoomProps = { zoom: number; setZoom: (value: number) => void };

/** 标注和截图都以同一张旋转后的原页为准，缩放只改变显示尺寸。 */
export default function PageSource({data, selected, onSelect, onPick, zoom, setZoom, onReady, hidden, showPage, hit}: ZoomProps & {
  data: ReflowPreview;
  hit?: StudyEntry;
  selected: number;
  onSelect: (i:number) => void;
  onPick?: PickSource;
  onReady?: (image: HTMLImageElement) => void;
  hidden?: boolean;
  showPage?: boolean;
}) {
  const original = useRef<HTMLDivElement>(null);
  const {blocks} = data;
  useLayoutEffect(() => {
    if (hidden || !original.current) return;
    const pane = original.current;
    if (zoom === 1) pane.scrollLeft = 0;
    const show = () => (pane.querySelector(".study-source-hit,.study-source-target") ??
      pane.querySelector('[aria-pressed="true"]'))?.scrollIntoView({
      block: hit ? "center" : "nearest", inline: zoom > 1 ? "center" : "nearest",
    });
    show();
    const observer = new ResizeObserver(show);
    observer.observe(pane);
    observer.observe(pane.firstElementChild!);
    return () => observer.disconnect();
  }, [selected, zoom, hidden, hit]);
  return <section aria-label="PDF 原页" hidden={hidden}>
    <h3>PDF 原页{showPage && ` · 第 ${data.page+1} 页`}
      <span className="reflow-zoom">
        <span>{data.columns === 2 ? "双栏" : data.columns ? "" : "无文字层"}</span>
        <button aria-label="缩小预览原页" disabled={zoom === 1} onClick={() => setZoom(zoom-.5)}>−</button>
        <button aria-label="预览原页适合宽度" title="恢复到适合宽度" onClick={() => setZoom(1)}>{zoom*100}%</button>
        <button aria-label="放大预览原页" disabled={zoom >= 3} onClick={() => setZoom(zoom+.5)}>＋</button>
      </span>
    </h3>
    <div ref={original} className="reflow-source">
      <SourceMarks data={data} zoom={zoom} hit={hit} onPick={onPick}>
        <img src={data.image} alt={`PDF 第 ${data.page+1} 页`} draggable={false}
          onLoad={e => onReady?.(e.currentTarget)}/>
        {blocks.map((b, i) => b.boxes.map(([x, y, right, bottom], j) =>
          <button key={i+"-"+j} data-index={i} type="button" tabIndex={-1}
            aria-label={`定位到阅读顺序第 ${i+1} 项`} title={`第 ${i+1} 项 · ${b.text.slice(0,65)}`}
            aria-pressed={selected === i} onClick={() => onSelect(i)}
            style={{left:x*100+"%",top:y*100+"%",width:(right-x)*100+"%",height:(bottom-y)*100+"%"}}/>
        ))}
        {!hit?.note && hit?.page===data.page && hit.boxes.map(([x,y,right,bottom],i)=>
          <span key={i} className="study-source-hit" aria-hidden="true"
            style={{left:x*100+"%",top:y*100+"%",width:(right-x)*100+"%",height:(bottom-y)*100+"%"}}/>
        )}
      </SourceMarks>
    </div>
  </section>;
}
