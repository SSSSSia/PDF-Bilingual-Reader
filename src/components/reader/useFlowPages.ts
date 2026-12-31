import {useEffect, useRef, useState} from "react";
import {previewReflow, type ReflowPreview} from "../../lib/bridge";
import {appendFlowPage, applyFlowTranslation, cachedNeighbor, type FlowPage, type FlowRow} from "../../lib/studyFlow";

export type FlowInput = {
  docId:string;
  versionId?:string;
  data:ReflowPreview;
  cachePage:(data:FlowPage)=>void;
  readPage:(page:number)=>FlowPage | undefined;
};

/** 先准备阅读方向的相邻页。只有用户进入新页或明确点选边缘才继续向外加载。 */
export function useFlowPages(input: FlowInput, current:number, beforeChange:()=>void) {
  const {docId,versionId,data} = input;
  const [pages, setPages] = useState(() => {
    const prev = cachedNeighbor(data,input.readPage(data.page-1));
    const next = cachedNeighbor(data,input.readPage(data.page+1));
    return [...(prev ? [prev] : []), data, ...(next ? [next] : [])];
  });
  const [failures,setFailures] = useState<Map<number,string>>(() => new Map());
  const [wanted,want] = useState<number>();
  const first = pages[0].page, last = pages[pages.length-1].page;
  const active = Math.max(first, Math.min(current,last));
  const candidates = [wanted, active+1, active-1];
  const pending = candidates.find((p): p is number => p != null && p>=0 && p<data.page_count &&
    (p===first-1 || p===last+1) && !failures.has(p));
  const neighbor = pending == null ? undefined : pending<first ? first : last;
  const latest = useRef({beforeChange, ...input});
  latest.current = {beforeChange, ...input};

  useEffect(() => {
    if (pending == null || neighbor == null) return;
    const controller = new AbortController();
    const {signal} = controller;
    const edge = pending<first ? pages[0] : pages[pages.length-1];
    const cached = cachedNeighbor(edge,latest.current.readPage(pending));
    const load = cached ? Promise.resolve(cached)
      : previewReflow(docId,pending,signal,{study:true,versionId,joinWith:neighbor})
          .then(page => ({...page,checkedWith:neighbor}));
    load.then(page => {
      if (signal.aborted) return;
      if (page.page !== pending || page.page_count !== data.page_count) throw Error("文献页数已变化，请重新打开");
      latest.current.beforeChange();
      setPages(old => appendFlowPage(old,page,neighbor));
      want(n => n === pending ? undefined : n);
    }).catch(error => {
      if (signal.aborted) return;
      setFailures(old => new Map(old).set(pending,error instanceof Error ? error.message : "相邻页加载失败"));
      want(n => n === pending ? undefined : n);
    });
    return () => controller.abort();
  }, [docId, versionId, pending, neighbor, data.page_count]);

  // 连续和单页共用弹窗内的临时结果，关闭后不保留原页图像。
  useEffect(() => {
    for (const page of pages) latest.current.cachePage(page);
  }, [pages]);

  function request(n:number) {
    if (n<0 || n>=data.page_count || (n!==first-1 && n!==last+1)) return;
    setFailures(old => {
      const remaining = new Map(old);
      remaining.delete(n);
      return remaining;
    });
    want(n);
  }

  function translated(row:FlowRow,text:string) {
    latest.current.beforeChange();
    setPages(old => applyFlowTranslation(old,row,text));
  }

  return {pages,first,last,pending,request,failures,translated,cancelRequest:()=>want(undefined)};
}

/** 只为含有图表的可见窗口页面保留截图解码结果。 */
export function useFlowImages(pages: ReflowPreview[], beforeChange:()=>void) {
  const [images,setImages] = useState(() => new Map<number, HTMLImageElement>());
  const capture = useRef(beforeChange);
  capture.current = beforeChange;
  useEffect(() => {
    let live = true;
    const illustrated = pages.filter(p => p.blocks.some(b => b.figure));
    const keep = new Set(illustrated.map(p => p.page));
    setImages(old => new Map([...old].filter(([p]) => keep.has(p))));
    for (const page of illustrated) {
      if (images.has(page.page)) continue;
      const img = new Image();
      img.onload = () => {
        if (!live) return;
        capture.current();
        setImages(old => new Map(old).set(page.page,img));
      };
      img.src = page.image;
    }
    return () => { live = false; };
  },[pages]);
  return images;
}
