import type { Note, NotePart, PageBox } from "./bridge";
import { mapText } from "./studyMarks";

function halfBoxes(boxes:PageBox[],side:0|1):PageBox[] {
  return boxes.map(([x,y,r,b])=>[(side+x)/2,y,(side+r)/2,b]);
}

function overlaps(a:PageBox,b:PageBox) {
  const wide=Math.min(a[2],b[2])-Math.max(a[0],b[0]);
  const high=Math.min(a[3],b[3])-Math.max(a[1],b[1]);
  return wide>.55*Math.min(a[2]-a[0],b[2]-b[0]) && high>.45*Math.min(a[3]-a[1],b[3]-b[1]);
}

/** 左右合版的 PDF 有自己的文字层。文字和原页位置必须同时吻合，不预设哪边是原文。 */
function verifyPair(layer:HTMLElement) {
  const runs:{node:Text;start:number;end:number}[]=[];
  const walker=document.createTreeWalker(layer,NodeFilter.SHOW_TEXT);
  let text="";
  for (let node=walker.nextNode();node;node=walker.nextNode()) {
    if (node.parentElement?.closest("[data-ghost]")) continue;
    const start=text.length;
    text+=(node as Text).data;
    runs.push({node:node as Text,start,end:text.length});
  }
  const page=mapText(text), bounds=layer.getBoundingClientRect();
  return (part:NotePart) => {
    const key=mapText(part.quote).key;
    if (!key || !bounds.width || !bounds.height) return;
    const sides=[halfBoxes(part.boxes,0),halfBoxes(part.boxes,1)];
    let found:PageBox[]|undefined;
    for (let at=page.key.indexOf(key);at>=0;at=page.key.indexOf(key,at+1)) {
      const start=page.starts[at], end=page.ends[at+key.length-1];
      const rects:PageBox[]=[];
      for (const run of runs) {
        if (run.end<=start) continue;
        if (run.start>=end) break;
        const range=document.createRange();
        range.setStart(run.node,Math.max(0,start-run.start));
        range.setEnd(run.node,Math.min(run.end,end)-run.start);
        if (!range.toString().trim()) continue;
        for (const r of range.getClientRects()) {
          if (!r.width || !r.height) continue;
          rects.push([(r.left-bounds.left)/bounds.width,(r.top-bounds.top)/bounds.height,
            (r.right-bounds.left)/bounds.width,(r.bottom-bounds.top)/bounds.height]);
        }
      }
      for (const boxes of sides) {
        if (!boxes.every(b=>rects.some(r=>overlaps(b,r))) || !rects.every(r=>boxes.some(b=>overlaps(b,r)))) continue;
        if (found) return;
        found=boxes;
      }
    }
    return found;
  };
}

/** 图层仅在原页可见时创建，保留 PDF.js 的文字节点及原生选区。 */
export function pagePainter(row:HTMLElement) {
  const host=row.querySelector<HTMLElement>("[data-reader-ink]");
  if (!host) return;
  const paired=host.dataset.readerInk==="pair";
  const layer=paired && row.querySelector<HTMLElement>(".textLayer[data-ready]");
  if (paired && !layer) return;
  const verify=layer ? verifyPair(layer) : undefined;
  const page=Number(row.dataset.readAnchor)-1;
  return (note:Note)=>{
    if (!note.parts || note.side==="translated") return false;
    const parts=note.parts.filter(p=>p.page===page);
    let drawn=0;
    for (const part of parts) {
      if (!part.boxes.length) continue;
      const boxes=verify ? verify(part) : part.boxes;
      if (!boxes) continue;
      for (const [l,t,r,b] of boxes) {
        const ink=document.createElement("span");
        ink.dataset.noteId=note.id;
        ink.dataset.ink=note.color;
        Object.assign(ink.style,{left:l*100+"%",top:t*100+"%",width:(r-l)*100+"%",height:(b-t)*100+"%"});
        host.append(ink);
      }
      drawn++;
    }
    return drawn>0 && drawn===parts.length;
  };
}
