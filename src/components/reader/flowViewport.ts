import {flowIndex, type FlowLocation, type FlowRow} from "../../lib/studyFlow";

export function item(root:HTMLElement, index:number) {
  return root.querySelector<HTMLElement>(`li[data-row="${index}"]`);
}

/** 用靠近上部的阅读行确定当前页。滚到底时包含最后一行，短页也能滚到。 */
export function rowAt(root:HTMLElement, atEnd:boolean) {
  const nodes = root.querySelectorAll<HTMLElement>("li[data-row]");
  if (!nodes.length) return null;
  if (atEnd && root.scrollTop>1 && root.scrollHeight-root.clientHeight-root.scrollTop<2) {
    return nodes[nodes.length-1];
  }
  const y = root.getBoundingClientRect().top + Math.min(110,root.clientHeight*.27);
  let lo = 0, hi = nodes.length-1;
  while (lo<hi) {
    const mid = (lo+hi)>>1;
    if (nodes[mid].getBoundingClientRect().bottom<y) lo=mid+1;
    else hi=mid;
  }
  return nodes[lo];
}

type Anchor = FlowLocation & {top:number};
export function captureFlowAnchor(root:HTMLElement):Anchor | undefined {
  const el = rowAt(root,false);
  if (!el) return;
  return {
    page:Number(el.dataset.page), index:Number(el.dataset.index),
    top:el.getBoundingClientRect().top - root.getBoundingClientRect().top,
  };
}

/** 之前插入一页或窗口释放旧页时，阅读行在视区里的位置保持不变。 */
export function restoreFlowAnchor(root:HTMLElement, rows:FlowRow[], anchor:Anchor) {
  const i = flowIndex(rows,anchor.page,anchor.index);
  const el = item(root,i);
  if (el) root.scrollTop += el.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.top;
}

export function revealRow(root:HTMLElement, index:number, focus=false) {
  const el = item(root,index);
  if (!el) return;
  if (focus) el.querySelector<HTMLElement>(".study-block")?.focus({preventScroll:true});
  const hit = el.querySelector(".study-original mark, .study-ink-target");
  if (hit) {
    hit.scrollIntoView({block:"center"});
    return;
  }
  el.scrollIntoView({block:el.clientHeight>root.clientHeight ? "start" : "nearest"});
}
