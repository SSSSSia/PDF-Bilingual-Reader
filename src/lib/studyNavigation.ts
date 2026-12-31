import type { ReflowPreview, StudyEntry } from "./bridge";

type Block = ReflowPreview["blocks"][number];
type Box = Block["boxes"][number];

function covers([x,y,r,b]:Box, [l,t,right,bottom]:Box) {
  const area = Math.max(0, Math.min(r,right)-Math.max(x,l)) * Math.max(0,Math.min(b,bottom)-Math.max(y,t));
  return area > .45*(right-l)*(bottom-t);
}

function key(s:string) {
  return s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function withoutNumber(s:string) {
  return key(s.replace(/^(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)*|[IVXLCDM]+)[.)、]?\s+/u, ""));
}

/** 书签可能省略章号。原文有坐标时要能与目标行相交，不能把另一个同名段落当成这一处。 */
export function locateStudyEntry(blocks:Block[], entry:StudyEntry):number|undefined {
  const text = key(entry.text);
  const rows = blocks.map((b,i) => ({b,i}));
  if (entry.boxes.length) {
    const area = rows.filter(({b}) => b.boxes.some(box => covers(box,entry.boxes[0])));
    const aligned = area.filter(({b}) => !b.figure && text && key(b.text).includes(text));
    if (aligned.length === 1) return aligned[0].i;
    if (area.length === 1 && (area[0].b.figure || (!text && area[0].b.text.includes(entry.text)))) return area[0].i;
    if (area.length || !text) return;
    const missing = rows.filter(({b}) => !b.boxes.length && !b.figure && key(b.text).includes(text));
    if (missing.length === 1 && rows.filter(({b}) => key(b.text).includes(text)).length === 1) return missing[0].i;
    return;
  }
  if (!entry.level || !text) return;
  const label = withoutNumber(entry.text);
  const exact = rows.filter(({b}) => !b.figure && key(b.text) === text);
  if (exact.length === 1) return exact[0].i;
  const matched = rows.filter(({b}) => b.level && label && withoutNumber(b.text) === label);
  return matched.length === 1 ? matched[0].i : undefined;
}

function fold(s:string) {
  return s.normalize("NFKC").toLowerCase().replace(/[\u00ad\u200b\ufeff]/g,"").replace(/\s+/gu," ");
}

/** 返回可安全切片的 UTF-16 偏移。相同词用前后文区分，无法区分时只标注原页。 */
export function studyMark(text:string, entry:StudyEntry):[number,number]|undefined {
  if (entry.level) return;
  const term = fold(entry.text);
  if (!term) return;
  let normalized = "", at = 0;
  const starts:number[] = [], ends:number[] = [];
  for (const [c] of text.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const add = fold(c);
    if (add !== " " || !normalized.endsWith(" ")) {
      normalized += add;
      for (let i=0; i<add.length; i++) {
        starts.push(at);
        ends.push(at+c.length);
      }
    }
    at += c.length;
  }
  const before = fold(entry.before || ""), after = fold(entry.after || "");
  let best = -1, range:[number, number]|undefined;
  for (let i=normalized.indexOf(term); i>=0; i=normalized.indexOf(term,i+term.length)) {
    const end = i + term.length;
    let left=0, right=0;
    while (left<before.length && normalized[i-left-1] === before[before.length-left-1]) left++;
    while (right<after.length && normalized[end+right] === after[right]) right++;
    if (left+right === best) range = undefined;
    if (left+right > best) {
      best = left+right;
      range = [starts[i], ends[end-1]];
    }
  }
  return range;
}
