import type { Note, NotePart, PageBox, ReflowPreview, SourceLine } from "./bridge";

type Page = ReflowPreview;
type Side = "original" | "translated";
type Glyph = {char:string; line:number; box:PageBox};
type Mapping = {key:string; starts:number[]; ends:number[]};
export type SelectionNote = Pick<Note,"quote"|"page"|"side"|"parts"|"blockId"|"start"|"end">;
export type Span = {source:Page; index:number; offset:number; length:number};
export type Painted = {start:number; end:number; note:Note};
type Geometry = {glyphs:Glyph[]; maps:Mapping[]; bindings:WeakMap<Page["blocks"][number],Alignment>};
type Binding = {body:Mapping; page:Mapping; at:number};
type Alignment = {body:Mapping; full?:Binding};
export type MarkIndex = Map<number,Note[]>;

const cache = new WeakMap<SourceLine[],Geometry>();

/** 正文按 UTF-16 切片，原页按字形切片。合字、组合音标和补充平面码点要整体映射。 */
export function mapText(text:string, positions?:number[]):Mapping {
  const result:Mapping = {key:"",starts:[],ends:[]};
  for (const match of text.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const piece = match[0], i = match.index!;
    const plain = piece.normalize("NFKC").replace(/[\s\u00ad\u200b\ufeff]/gu,"");
    result.key += plain;
    for (let j=0;j<plain.length;j++) {
      result.starts.push(positions ? positions[i] : i);
      result.ends.push(positions ? positions[i+piece.length-1]+1 : i+piece.length);
    }
  }
  return result;
}

function geometry(source:Page):Geometry|undefined {
  const lines=source.lines;
  if (!lines?.length) return;
  const existing=cache.get(lines);
  if (existing) return existing;
  const glyphs:Glyph[]=[];
  for (const [line,{text,boxes}] of lines.entries()) {
    const letters=Array.from(text);
    if (letters.length!==boxes.length) continue;
    letters.forEach((char,i)=>glyphs.push({char,line,box:boxes[i]}));
  }
  function map(dropDash:boolean) {
    let raw="";
    const positions:number[]=[];
    for (const [i,g] of glyphs.entries()) {
      if (dropDash && /[-‐]/u.test(g.char) && glyphs[i+1] && glyphs[i+1].line!==g.line) continue;
      raw+=g.char;
      for (let k=0;k<g.char.length;k++) positions.push(i);
    }
    return mapText(raw,positions);
  }
  const maps=[map(false)];
  if (lines.some(l=>/[-‐]$/u.test(l.text))) maps.push(map(true));
  const geo:Geometry={glyphs,maps,bindings:new WeakMap()};
  cache.set(lines,geo);
  return geo;
}

function contains(box:PageBox, target:PageBox) {
  const x=(target[0]+target[2])/2, y=(target[1]+target[3])/2;
  return x>=box[0]-.001 && x<=box[2]+.001 && y>=box[1]-.001 && y<=box[3]+.001;
}

function within(geo:Geometry,boxes:PageBox[],first:number,last:number) {
  return boxes.some(b=>contains(b,geo.glyphs[first].box))
    && boxes.some(b=>contains(b,geo.glyphs[last].box));
}

const letter=/[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}]/u;
function insideWord(key:string,k:number) {
  return k>0 && k<key.length && letter.test(key[k-1]) && letter.test(key[k]);
}

function scriptBoundary(a:PageBox,b:PageBox) {
  const h=a[3]-a[1], other=b[3]-b[1], larger=Math.max(h,other);
  const shift=Math.abs(a[1]+a[3]-b[1]-b[3])/2;
  return Math.min(h,other)<.86*larger && shift>.12*larger;
}

/** 归一化去掉了排版空格。局部匹配仍须核对词内、词首和词尾，避免把两词拼成一个。 */
function sameBoundaries(geo:Geometry,body:Mapping,i:number,j:number,page:Mapping,at:number) {
  for (let k=i;k<=j;k++) {
    const n=at+k-i;
    const joined=insideWord(body.key,k) && body.starts[k]<=body.ends[k-1];
    let printed=false;
    if (insideWord(page.key,n)) {
      const left=page.ends[n-1]-1, right=page.starts[n];
      if (geo.glyphs[left].line===geo.glyphs[right].line) {
        // 紧贴正文的脚注编号或上下标不一定含有空格。
        printed=right<=left+1 && !scriptBoundary(geo.glyphs[left].box,geo.glyphs[right].box);
      }
      else printed=right===left+2 && /[-‐]/.test(geo.glyphs[left+1].char);
    }
    if (joined!==printed) return false;
  }
  return true;
}

function formattedBinding(geo:Geometry,block:Page["blocks"][number],body:Mapping) {
  if (!block.boxes.length || (body.key.match(/[\p{L}\p{N}]/gu)?.length ?? 0)<8) return;
  const page=geo.maps[0];
  const markup=/[\[\]*_`\\~]/;
  let first=/^[-•]\s+/u.test(block.text) ? 1 : 0;
  while (first<body.key.length && markup.test(body.key[first])) first++;
  const head=body.key[first];
  let found:Binding|undefined;
  for (let at=page.key.indexOf(head);at>=0;at=page.key.indexOf(head,at+1)) {
    if (!block.boxes.some(b=>contains(b,geo.glyphs[page.starts[at]].box))) continue;
    const left:number[]=[],right:number[]=[];
    let i=first,j=at;
    while (i<body.key.length) {
      if (body.key[i]===page.key[j]) { left.push(i++); right.push(j++); }
      else if (markup.test(body.key[i])) i++;
      // 同一段可同时包含保留的复合词连字符和去掉的换行断词。绝不跳过行内负号。
      else if (/[-‐]/u.test(page.key[j]) && j+1<page.key.length &&
          geo.glyphs[page.starts[j]].line!==geo.glyphs[page.starts[j+1]].line) j++;
      else break;
    }
    if (i<body.key.length || !block.boxes.some(b=>contains(b,geo.glyphs[page.ends[j-1]-1].box))) continue;
    if (found) return;
    const subset=(map:Mapping,indices:number[]):Mapping=>({key:indices.map(n=>map.key[n]).join(""),
      starts:indices.map(n=>map.starts[n]),ends:indices.map(n=>map.ends[n])});
    found={body:subset(body,left),page:subset(page,right),at:0};
  }
  return found;
}

/** 先核对整段。只在有原页区域佐证时尝试忽略重排补入的引文括号或格式标记。 */
function alignment(geo:Geometry,block:Page["blocks"][number]) {
  const cached=geo.bindings.get(block);
  if (cached) return cached;
  const body=mapText(block.text);
  const result:Alignment={body};
  geo.bindings.set(block,result);
  if (!body.key) return result;
  const singleWord=!/\s/.test(block.text.trim()) && letter.test(body.key);
  for (const page of geo.maps) {
    let full:Binding|undefined;
    for (let at=page.key.indexOf(body.key);at>=0;at=page.key.indexOf(body.key,at+1)) {
      if (block.boxes.length && !within(geo,block.boxes,page.starts[at],page.ends[at+body.key.length-1]-1)) continue;
      if (singleWord && !sameBoundaries(geo,body,0,body.key.length,page,at)) continue;
      if (full) return result;
      full={body,page,at};
    }
    if (full) { result.full=full; return result; }
  }
  if (!singleWord || /[\[\]*_`\\~]/.test(body.key)) result.full=formattedBinding(geo,block,body);
  return result;
}

/** 选段转换为规范化文本下标，end 为开区间。 */
function interval(map:Mapping,start:number,end:number) {
  const i=map.ends.findIndex(n=>n>start);
  let j=map.starts.length;
  while (j>0 && map.starts[j-1]>=end) j--;
  return i>=0 && j>i ? {i,j} : undefined;
}

/** 公式或部分行缺失时局部核对，要求两个方向都能唯一找回选段。 */
function bestMatch(from:string,i:number,j:number,to:string,accept?:(at:number)=>boolean) {
  const key=from.slice(i,j);
  if (!key) return;
  let best:number|undefined, score=-1, runnerUp=-1;
  for (let at=to.indexOf(key); at>=0; at=to.indexOf(key,at+1)) {
    if (accept && !accept(at)) continue;
    let left=0, right=0;
    while (left<40 && left<i && left<at && from[i-1-left]===to[at-1-left]) left++;
    while (right<40 && j+right<from.length && from[j+right]===to[at+key.length+right]) right++;
    const n=left+right;
    if (n>score) { best=at; runnerUp=score; score=n; }
    else runnerUp=Math.max(runnerUp,n);
  }
  if (key.length+score<6 || (runnerUp>=0 && (score<5 || score-runnerUp<3))) return;
  return best;
}

function localPosition(geo:Geometry,boxes:PageBox[],body:Mapping,i:number,j:number,page:Mapping) {
  const at=bestMatch(body.key,i,j,page.key,n=>within(geo,boxes,page.starts[n],page.ends[n+j-i-1]-1)
    && sameBoundaries(geo,body,i,j,page,n));
  if (at!=null && bestMatch(page.key,at,at+j-i,body.key)===i) return at;
}

function collectBoxes(glyphs:Glyph[],first:number,last:number,map?:Mapping) {
  const boxes:PageBox[]=[];
  let line=-1;
  function include(g:Glyph) {
    if (g.line!==line) {
      boxes.push([...g.box]);
      line=g.line;
    } else {
      const b=boxes[boxes.length-1], c=g.box;
      b[0]=Math.min(b[0],c[0]); b[1]=Math.min(b[1],c[1]);
      b[2]=Math.max(b[2],c[2]); b[3]=Math.max(b[3],c[3]);
    }
  }
  // 重排选文只覆盖已选字形，跳过未出现在选文里的行末断词符。直接拖选原页则保留原样。
  for (let i=first;i<=last;i++) {
    if (!map) include(glyphs[i]);
    else for (let n=map.starts[i];n<map.ends[i];n++) include(glyphs[n]);
  }
  return boxes;
}

function sourceBoxes(source:Page,index:number,start:number,end:number):PageBox[] {
  const geo=geometry(source),block=source.blocks[index];
  if (!geo || !block || block.figure) return [];
  const {body,full}=alignment(geo,block);
  const span=interval(full?.body ?? body,start,end);
  if (!span) return [];
  const {i,j}=span;
  if (full) return collectBoxes(geo.glyphs,full.at+i,full.at+j-1,full.page);
  if (block.boxes.length) for (const page of geo.maps) {
    const at=localPosition(geo,block.boxes,body,i,j,page);
    if (at!=null) return collectBoxes(geo.glyphs,at,at+j-i-1,page);
  }
  return [];
}

/** 合并仅用于显示。未改动的两份原文决定拆开时各自保留的摘录。 */
export function spanFor(source:Page,index:number,next?:Page):Span[] {
  const left=source.blocks[index].text;
  if (!next) return [{source,index,offset:0,length:left.length}];
  const dash=left.endsWith("-");
  return [
    {source,index,offset:0,length:left.length-(dash ? 1 : 0)},
    {source:next,index:0,offset:left.length+(dash ? -1 : 1),length:next.blocks[0].text.length},
  ];
}

function partFor(span:Span,side:Side,body:string,start:number,end:number):NotePart|undefined {
  const raw=body.slice(start,end);
  start+=raw.length-raw.trimStart().length;
  const quote=raw.trim();
  if (!quote) return;
  const {source,index}=span;
  const before=body.slice(Math.max(0,start-48),start).replace(/^[\udc00-\udfff]/,"");
  const after=body.slice(start+quote.length,start+quote.length+48).replace(/[\ud800-\udbff]$/,"");
  return {page:source.page,index,blockId:source.blocks[index].match_id,start,quote,before,after,
    boxes:side==="original" ? sourceBoxes(source,index,start,start+quote.length) : []};
}

export function quoteSelection(spans:Span[],side:Side,text:string,start:number,end:number):SelectionNote|undefined {
  if (!spans.length || start<0 || end>text.length || end<=start) return;
  const quote=text.slice(start,end).trim();
  if (!quote || quote.length>6000 || /^[\udc00-\udfff]|[\ud800-\udbff]$/.test(quote)) return;
  const parts:NotePart[]=[];
  if (side==="translated") {
    const part=partFor(spans[0],side,text,start,end);
    if (part) parts.push(part);
  } else for (const span of spans) {
    const body=span.source.blocks[span.index].text;
    if (body.slice(0,span.length)!==text.slice(span.offset,span.offset+span.length)) return;
    const left=Math.max(0,start-span.offset), right=Math.min(span.length,end-span.offset);
    if (right<=left) continue;
    const part=partFor(span,side,body,left,right);
    if (part) parts.push(part);
  }
  if (!parts.length) return;
  const anchor:SelectionNote={page:parts[0].page,side,quote,parts};
  if (spans.length===1) {
    const first=spans[0], id=first.source.blocks[first.index].match_id;
    if (id!=null) {
      anchor.blockId=id;
      anchor.start=parts[0].start!;
      anchor.end=anchor.start+quote.length;
    }
  }
  return anchor;
}

export function glyphAt(source:Page,x:number,y:number,nearby=false) {
  const geo=geometry(source);
  if (!geo) return;
  let distance=Infinity, idx:number|undefined;
  for (const [i,{box:[l,t,r,b],char}] of geo.glyphs.entries()) {
    if (!char.trim()) continue;
    const gapX=Math.max(l-x,0,x-r), gapY=Math.max(t-y,0,y-b);
    if (!nearby && (gapX>.002 || gapY>.002)) continue;
    const d=gapX*gapX+gapY*gapY+(.0001*((x-(l+r)/2)**2+(y-(t+b)/2)**2));
    if (d<distance) {distance=d;idx=i;}
  }
  return idx;
}

export function sourceSelection(source:Page,a:number,b:number):SelectionNote|undefined {
  const geo=geometry(source);
  if (!geo || !geo.glyphs[a] || !geo.glyphs[b]) return;
  let first=Math.min(a,b),last=Math.max(a,b);
  // 一个印刷字形可能对应多个码点，拖到边缘时也要保留完整的合字。
  const shared=(x:Glyph,y:Glyph)=>x.line===y.line && x.box.every((n,i)=>n===y.box[i]);
  while (first>0 && shared(geo.glyphs[first],geo.glyphs[first-1])) first--;
  while (last+1<geo.glyphs.length && shared(geo.glyphs[last],geo.glyphs[last+1])) last++;
  if (last-first>=6000) return;
  // 先核对字形归属。匹配后复用同一份定位数据，左右两侧重复标记不会产生两条笔记。
  for (const [index,block] of source.blocks.entries()) {
    if (block.figure || (block.boxes.length && !within(geo,block.boxes,first,last))) continue;
    const {body,full}=alignment(geo,block);
    if (full) {
      const {body:normalized,page,at}=full;
      if (first<page.starts[at] || last>=page.ends[at+normalized.key.length-1]) continue;
      const cut=interval(page,first,last+1);
      if (!cut || cut.i<at || cut.j>at+normalized.key.length) continue;
      const note=quoteSelection(spanFor(source,index),"original",block.text,normalized.starts[cut.i-at],normalized.ends[cut.j-at-1]);
      if (note) return note;
    } else if (block.boxes.length) for (const page of geo.maps) {
      const cut=interval(page,first,last+1);
      if (!cut) continue;
      const i=bestMatch(page.key,cut.i,cut.j,body.key);
      if (i==null) continue;
      const j=i+cut.j-cut.i;
      if (localPosition(geo,block.boxes,body,i,j,page)!==cut.i) continue;
      const note=quoteSelection(spanFor(source,index),"original",block.text,body.starts[i],body.ends[j-1]);
      if (note) return note;
    }
  }
  let text="";
  for (let n=first;n<=last;n++) {
    const g=geo.glyphs[n];
    if (n>first && g.line!==geo.glyphs[n-1].line) text+="\n";
    text+=g.char;
  }
  const quote=text.trim();
  if (!quote || quote.length>6000) return;
  return {page:source.page,side:"pdf",quote,parts:[{page:source.page,quote,boxes:collectBoxes(geo.glyphs,first,last)}]};
}

export function sameMark(a:SelectionNote,b:SelectionNote) {
  if (a.page!==b.page || a.quote!==b.quote || a.side!==b.side) return false;
  if (a.parts && b.parts) {
    return a.parts.length===b.parts.length && a.parts.every((p,i)=>{
      const q=b.parts![i];
      if (p.page!==q.page || p.quote!==q.quote) return false;
      if (p.boxes.length && q.boxes.length) return JSON.stringify(p.boxes)===JSON.stringify(q.boxes);
      return p.index!=null && p.index===q.index && p.start===q.start && p.before===q.before && p.after===q.after;
    });
  }
  return a.start!=null && a.start===b.start && a.end===b.end && a.blockId===b.blockId;
}

export function notesByPage(notes:Note[]):MarkIndex {
  const result:MarkIndex=new Map();
  for (const note of notes) {
    for (const n of new Set(note.parts?.map(p=>p.page) ?? [note.page])) {
      const page=result.get(n) ?? [];
      page.push(note);
      result.set(n,page);
    }
  }
  return result;
}

/** 普通阅读器按页或按已核对的版本段落渲染。同一批注的各段在不同页面有独立偏移。 */
export function readerAnchors(notes:Note[],mode:string) {
  const rows=new Map<string,Note[]>();
  function add(n:Note) {
    const key=mode==="parallel" && n.blockId!=null ? `${n.page}-${n.blockId}` : String(n.page+1);
    const group=rows.get(key) ?? [];
    group.push(n);
    rows.set(key,group);
  }
  for (const note of notes) {
    if (!note.parts?.length) { add(note);continue; }
    if (mode!=="parallel") {
      for (const page of new Set(note.parts.map(p=>p.page))) add(page===note.page ? note : {...note,page});
      continue;
    }
    for (const part of note.parts) {
      const blockId=part.blockId ?? note.blockId;
      if (blockId==null || part.start==null) continue;
      add({...note,page:part.page,blockId,quote:part.quote,start:part.start,end:part.start+part.quote.length});
    }
  }
  return rows;
}

function atQuote(text:string,part:NotePart) {
  const i=part.start;
  if (i!=null && text.slice(i,i+part.quote.length)===part.quote
      && text.slice(0,i).endsWith(part.before ?? "") && text.slice(i+part.quote.length).startsWith(part.after ?? "")) return i;
  const start=text.indexOf(part.quote);
  return start>=0 && text.indexOf(part.quote,start+1)<0 ? start : undefined;
}

function resolve(source:Page,note:Note,part:NotePart) {
  const matches:{index:number; start:number}[]=[];
  const blockId=part.blockId ?? note.blockId;
  for (const [index,block] of source.blocks.entries()) {
    if (block.figure) continue;
    if (!part.boxes.length && blockId!=null && block.match_id!==blockId) continue;
    if (!part.boxes.length && part.index!=null && index!==part.index) continue;
    const text=note.side==="translated" ? block.translation : block.text;
    if (!text) continue;
    const start=atQuote(text,part);
    if (start==null) continue;
    if (part.boxes.length) {
      const found=sourceBoxes(source,index,start,start+part.quote.length);
      const first=part.boxes[0], last=part.boxes[part.boxes.length-1];
      if (found.length) {
        if (!contains(found[0],first) || !contains(found[found.length-1],last)) continue;
      } else if (!block.boxes.some(box=>contains(box,first)) || !block.boxes.some(box=>contains(box,last))) continue;
    }
    matches.push({index,start});
  }
  return matches.length===1 ? matches[0] : undefined;
}

type PositionedPart={part:NotePart;position:ReturnType<typeof resolve>};
// 组件按段渲染。页面、译文或笔记更新会替换相应对象，翻页后旧缓存可随对象一起回收。
const locations=new WeakMap<Page,WeakMap<Note,PositionedPart[]>>();
function placedParts(source:Page,note:Note) {
  let page=locations.get(source);
  if (!page) { page=new WeakMap();locations.set(source,page); }
  const saved=page.get(note);
  if (saved) return saved;
  const parts:NotePart[]=note.parts ?? [{page:note.page,quote:note.quote,boxes:[],start:note.start ?? undefined}];
  const placed=parts.filter(p=>p.page===source.page).map(part=>({part,position:resolve(source,note,part)}));
  page.set(note,placed);
  return placed;
}

export function noteIndex(source:Page,note:Note) {
  const first=placedParts(source,note)[0];
  if (!first) return;
  const {part,position}=first;
  if (position) return position.index;
  if (note.side==="translated" && part.index!=null && part.blockId==null && note.blockId==null && !source.blocks[part.index]?.translation) {
    // 译文尚未加载时只定位段落，不在原文上着色。
    return source.blocks[part.index] ? part.index : undefined;
  }
}

export function rangesFor(spans:Span[],side:Side,text:string,marks:MarkIndex):Painted[] {
  const result:Painted[]=[];
  for (const span of spans) {
    const source=span.source;
    for (const note of marks.get(source.page) ?? []) {
      if ((note.side==="translated")!==(side==="translated")) continue;
      for (const {part,position} of placedParts(source,note)) {
        let pos=position;
        if (side==="translated" && spans.length>1 && span===spans[0] && part.index===span.index) {
          const start=atQuote(text,part);
          if (start!=null) pos={index:span.index,start};
        }
        if (!pos || pos.index!==span.index) continue;
        const start=span.offset+pos.start, end=start+part.quote.length;
        if (text.slice(start,end)!==part.quote) continue;
        const previous=result.find(r=>r.note===note && r.end<=start && start-r.end<=1);
        if (previous) previous.end=end;
        else result.push({start,end,note});
      }
    }
  }
  return result.sort((a,b)=>a.start-b.start);
}
