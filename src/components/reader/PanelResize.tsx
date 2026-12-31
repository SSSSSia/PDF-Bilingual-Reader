import { useEffect, useRef, useState } from "react";
import { panelWidth } from "../../lib/readerTools";

const pref = "pdf-reader.toolWidth";

export function usePanelWidth() {
  const [screen, setScreen] = useState(window.innerWidth);
  const [width, setWidth] = useState(() => {
    try { return Number.parseFloat(localStorage.getItem(pref) ?? ""); }
    catch { return NaN; }
  });
  useEffect(() => {
    const resize = () => setScreen(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  return { width: panelWidth(screen, width), setWidth, screen };
}

export function PanelResize({width, setWidth, screen}: ReturnType<typeof usePanelWidth>) {
  const drag = useRef<{x: number; width: number}>();
  const save = (w: number) => {
    setWidth(w);
    try {
      if (Number.isFinite(w)) localStorage.setItem(pref, String(w));
      else localStorage.removeItem(pref);
    } catch { /* 阅读偏好可以只在本次会话生效 */ }
  };
  return <div className="reader-splitter" role="separator" tabIndex={0}
    aria-label="调整侧栏宽度" aria-orientation="vertical" aria-valuenow={width}
    aria-valuemin={panelWidth(screen,0)} aria-valuemax={panelWidth(screen,9999)}
    title="拖动调整宽度，双击还原"
    onDoubleClick={() => save(NaN)}
    onKeyDown={e => {
      if (e.key === "Enter" || e.key === "Home") save(NaN);
      else if (e.key === "ArrowLeft" || e.key === "ArrowRight")
        save(panelWidth(screen, width + (e.key === "ArrowLeft" ? -16 : 16)));
      else return;
      e.preventDefault();
    }}
    onPointerDown={e => {
      if (e.button !== 0) return;
      drag.current = {x:e.clientX,width};
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e => {
      if (drag.current && e.currentTarget.hasPointerCapture(e.pointerId))
        setWidth(panelWidth(screen,drag.current.width + e.clientX - drag.current.x));
    }}
    onLostPointerCapture={() => { if (drag.current) save(width); drag.current=undefined; }}
  />;
}
