import type { ReflowPreview, StudyJoin } from "./bridge";

type Block = ReflowPreview["blocks"][number];
export type FlowPage = ReflowPreview & {checkedWith?:number};
export type FlowLocation = {page:number; index:number};
export type FlowRow = FlowLocation & {
  block:Block;
  next?:number;
  separated?:boolean;
  blank?:boolean;
};

/** 只在当前文献及版本的弹窗缓存内复用。没有连接也可能是已经核对过的结果。 */
export function cachedNeighbor(center:FlowPage, other?:FlowPage) {
  if (!other || center.page_count !== other.page_count || Math.abs(other.page-center.page)!==1) return;
  if (other.checkedWith===center.page || center.checkedWith===other.page) return other;
}

/** 只接纳当前窗口边缘的结果，过期请求不能把远处的页面插进正文。 */
export function appendFlowPage(pages:ReflowPreview[], page:ReflowPreview, focus:number) {
  const n = page.page;
  if (!pages.length) return [page];
  if (n !== pages[0].page-1 && n !== pages[pages.length-1].page+1) return pages;
  const result = n < pages[0].page ? [page,...pages] : [...pages,page];
  if (result.length > 4) {
    if (focus-result[0].page > result[result.length-1].page-focus) result.shift();
    else result.pop();
  }
  return result;
}

function eligible(b:Block) {
  return b.boxes.length>0 && !b.figure && !b.ambiguous && !b.level && !b.translation && b.match_id == null;
}

/** 只有两边的原始文字、页号和边界都仍然一致时才能折叠，保留两个原页定位入口。 */
function validateJoin(a:ReflowPreview, b:ReflowPreview):StudyJoin | undefined {
  const proof = b.join?.page === a.page ? b.join : a.join;
  const index = a.blocks.length-1;
  const left = a.blocks[index], right = b.blocks[0];
  if (!proof || proof.page !== a.page || proof.index !== index || b.page !== a.page+1
      || !left || !right || !eligible(left) || !eligible(right)
      || left.text !== proof.left || right.text !== proof.right) return;
  const complete = left.text.endsWith("-") ? left.text.slice(0,-1)+right.text : left.text+" "+right.text;
  return proof.text === complete ? proof : undefined;
}

export function flowRows(pages:ReflowPreview[], separated:ReadonlySet<number> = new Set()) {
  const rows:FlowRow[] = [];
  let skipFirst = false;
  for (const [p, data] of pages.entries()) {
    const {page,blocks} = data;
    if (!blocks.length) {
      rows.push({page,index:0,blank:true,block:{text:"本页无文字层",figure:true,level:0,boxes:[]}});
    }
    const start = skipFirst ? 1 : 0;
    skipFirst = false;
    for (let i=start;i<blocks.length;i++) {
      const row:FlowRow = {page,index:i,block:blocks[i]};
      const proof = i === blocks.length-1 && pages[p+1] && validateJoin(data, pages[p+1]);
      if (proof && !separated.has(page)) {
        row.next = page+1;
        row.block = {...row.block,text:proof.text,match_id:proof.match_id,
          translation:proof.translation,translation_source:proof.translation_source};
        skipFirst = true;
      } else if (proof) row.separated = true;
      rows.push(row);
    }
  }
  return rows;
}

export function flowIndex(rows:FlowRow[], page:number, index:number) {
  return rows.findIndex(r => (r.page === page && r.index === index) || (r.next === page && index === 0));
}

export function applyFlowTranslation(pages:ReflowPreview[], row:FlowRow, translation:string) {
  const at = pages.findIndex(p => p.page === row.page);
  const page = pages[at];
  if (!page) return pages;
  const fields = {translation, translation_source:"selection" as const};
  if (row.next != null) {
    const other = pages[at+1];
    const proof = other && validateJoin(page, other);
    if (!proof || proof.text !== row.block.text || proof.translation) return pages;
    return pages.map(p => p.join === proof ? {...p,join:{...proof, ...fields}} : p);
  }
  const source = page.blocks[row.index];
  if (!source || source.text !== row.block.text || source.translation) return pages;
  const blocks = page.blocks.map(b => b === source ? {...b,...fields} : b);
  return pages.map(p => p === page ? {...p,blocks} : p);
}
