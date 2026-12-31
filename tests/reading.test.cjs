const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");

function load(name, modules = {}) {
  const src = readFileSync(join(__dirname, "../src/lib", name.endsWith(".tsx") ? name : name + ".ts"), "utf8");
  const result = ts.transpileModule(src, { compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  } });
  const api = {};
  new Function("exports", "require", result.outputText)(api, id => modules[id] ?? require(id));
  return api;
}

const { mergeProgress } = load("progress");
const navigation = load("readerNavigation");

test("重排图注与引用按语境排版，不改正文、链接、公式或批注偏移", () => {
  const {isCaption, articleReferences} = load("articleTypography");
  for (const text of ["Figure 4: Example.", "**Fig. 3b.** Details.", "表 2：样本", "TABLE IV. Comparison"]) {
    assert.ok(isCaption(text), text);
  }
  for (const text of ["Figure 3 shows the results.", "Table 1 lists all data.", "图2展示了结果。", "2022 measurements."]) {
    assert.equal(isCaption(text), false, text);
  }
  const paragraph = "See Figure 2b and [1, 3–7] (Smith et al., 2022; Jones, 2023a). We used 2024 samples.";
  const leaf = value => ({type: "text", value});
  const element = (tagName, value) => ({type:"element",tagName,children:[leaf(value)]});
  const p = element("p", paragraph);
  const special = ["a","code","pre","math"].map(tag => element(tag, "[1]"));
  p.children.push(...special);
  articleReferences()({type:"root",children:[p]});
  const children = p.children.slice(0,-special.length);
  assert.deepEqual(children.filter(x => x.tagName === "span").map(x=>x.children[0].value),
    ["2b", "[1, 3–7]", "2022", "2023a"]);
  assert.equal(children.map(x=>x.value ?? x.children[0].value).join(""), paragraph);
  assert.ok(special.every(node=>node.children[0].type === "text"));
});

test("精读高亮只覆盖第二个重复词，原页反向拖选可回到同一词", () => {
  const m = load("studyMarks");
  const p = samplePage(["light and light", "other words"], ["light and light", "other words"]);
  const spans = m.spanFor(p,0);
  const note = m.quoteSelection(spans,"original",p.blocks[0].text,9,15);
  assert.equal(note.quote,"light");
  assert.equal(note.start,10);
  assert.equal(note.blockId,41);
  assert.equal(note.parts[0].start,10);
  assert.equal(note.parts[0].boxes.length,1);
  assert.ok(note.parts[0].boxes[0][0]>.24);
  const picked=m.sourceSelection(p,14,10);
  assert.equal(picked.quote,"light");
  assert.equal(picked.parts[0].start,10);
  assert.deepEqual(picked.parts[0].boxes,note.parts[0].boxes);
  assert.equal(m.glyphAt(p,.31,.12),10);
  assert.equal(m.glyphAt(p,.95,.9),undefined);
  assert.ok(m.sameMark(note,picked));
  const other=m.quoteSelection(spans,"original",p.blocks[0].text,0,5);
  assert.equal(m.sameMark(note,other),false);
});

function samplePage(lines, texts, page=0) {
  return {page, page_count:3, lines:lines.map((text,row)=>({
    text,boxes:Array.from(text,(_,i)=>[.1+i*.02,.1+row*.1,.12+i*.02,.14+row*.1])
  })),blocks:texts.map((text,i)=>({index:i,text,level:0,figure:false,match_id:41+i,
    boxes:[[.09,.09+i*.1,.9,.15+(texts.length===1 ? lines.length-1 : i)*.1]]}))};
}

test("段中有未还原公式也能核对附近的原文，重复短语必须匹配前后文和原页区域",()=>{
  const m=load("studyMarks");
  const body="When $x$ is zero the light is blue. At midday the light is green.";
  const p=samplePage(["When π is zero the light","is blue. At midday the light is green."],[body]);
  const i=body.lastIndexOf("light");
  const note=m.quoteSelection(m.spanFor(p,0),"original",body,i,i+5);
  assert.equal(note.parts[0].boxes.length,1);
  assert.equal(note.parts[0].boxes[0][1],.2);
  const raw=p.lines[0].text.length+p.lines[1].text.indexOf("light");
  const reverse=m.sourceSelection(p,raw,raw+4);
  assert.ok(m.sameMark(note,reverse));
  const bad=samplePage(["Light","Middle","Light"],["Two missing words Light"]);
  assert.deepEqual(m.quoteSelection(m.spanFor(bad,0),"original",bad.blocks[0].text,18,23).parts[0].boxes,[]);
  const wrong=samplePage(["Other","A quoted phrase"],["Missing quoted phrase","A quoted phrase"]);
  assert.deepEqual(m.quoteSelection(m.spanFor(wrong,0),"original",wrong.blocks[0].text,8,21).parts[0].boxes,[]);
});

test("可见的合字只有一个物理框，原页拖选不会只复制一半",()=>{
  const m=load("studyMarks"), p=samplePage(["office time"],["office time"]);
  p.lines[0].boxes[3]=p.lines[0].boxes[2].slice();
  assert.equal(m.sourceSelection(p,0,2).quote,"offi");
  assert.equal(m.sourceSelection(p,3,5).quote,"fice");
});

test("重排补入的标记符不应阻止整段恢复原页位置",()=>{
  const m=load("studyMarks"), text="A note [1] and a **claim**.";
  const p=samplePage(["A note 1 and a claim."],[text]);
  const note=m.quoteSelection(m.spanFor(p,0),"original",text,0,text.length);
  assert.equal(note.parts[0].boxes.length,1);
  assert.equal(note.parts[0].boxes[0][0],.1);
});

test("精读高亮对照列表项、印刷引文括号与混合断词，不能删去任意标点",()=>{
  const m=load("studyMarks");
  const text="- A self-made official reports [2] and [a] note.";
  const p=samplePage(["A self-","made offi-","cial reports [2] and a note."],[text]);
  const all=m.quoteSelection(m.spanFor(p,0),"original",text,0,text.length);
  assert.equal(all.parts[0].boxes.length,3);
  const i=text.indexOf("official"), start=p.lines[0].text.length+5;
  assert.ok(m.sameMark(m.quoteSelection(m.spanFor(p,0),"original",text,i,i+8),
    m.sourceSelection(p,start,start+8)));
  const negative=samplePage(["A score is 10."],["A score is -10."]);
  assert.deepEqual(m.quoteSelection(m.spanFor(negative,0),"original","A score is -10.",0,15).parts[0].boxes,[]);
});

test("精读高亮不跨段猜测短选文，旧译文不能借同名文本转移到新版本",()=>{
  const m=load("studyMarks");
  const p=samplePage(["One day in May"],["Three days in June"]);
  assert.deepEqual(m.quoteSelection(m.spanFor(p,0),"original",p.blocks[0].text,11,13).parts[0].boxes,[]);
  p.blocks[0].translation="五月的一天";
  const before=m.quoteSelection(m.spanFor(p,0),"translated","五月的一天",0,2);
  const after=samplePage(["One day in May"],["One day in May"]);
  after.blocks[0].translation="五月的一天";
  after.blocks[0].match_id=61;
  assert.equal(m.noteIndex(after,before),undefined);
  assert.deepEqual(m.rangesFor(m.spanFor(after,0),"translated","五月的一天",m.notesByPage([before])),[]);
});

test("按原页字框区分完全相同的两段，缺少可靠坐标时不误标", () => {
  const m=load("studyMarks"),p=samplePage(["Same text","Same text"],["Same text","Same text"]);
  const n=m.quoteSelection(m.spanFor(p,1),"original","Same text",0,4);
  assert.equal(n.parts[0].boxes[0][1],.2);
  assert.equal(m.noteIndex(p,n),1);
  const changed=samplePage(["Same text","Same text"],["Same text","Same text"]);
  changed.blocks.reverse();
  assert.equal(m.noteIndex(changed,n),0);
  const missing=samplePage(["Same text","Same text"],["Same text","Same text"]);
  missing.blocks.forEach(b=>b.boxes=[]);
  const unclear=m.quoteSelection(m.spanFor(missing,0),"original","Same text",0,4);
  assert.deepEqual(unclear.parts[0].boxes,[]);
  assert.equal(m.noteIndex(missing,{page:0,quote:"Same",side:"original"}),undefined);
});

test("高亮支持跨行断词、中文、合字、组合字符和 UTF-16 偏移", () => {
  const m=load("studyMarks"), text="An official network 中文 café 🐋";
  const p=samplePage(["An oﬃcial net-","work 中文 cafe\u0301 🐋"],[text]);
  const n=m.quoteSelection(m.spanFor(p,0),"original",text,3,text.length);
  assert.equal(n.quote,"official network 中文 café 🐋");
  assert.equal(n.parts[0].boxes.length,2);
  assert.equal(n.parts[0].start,3);
  assert.equal(n.end,text.length);
  const tail=m.quoteSelection(m.spanFor(p,0),"original",text,text.length-2,text.length);
  assert.equal(tail.parts[0].boxes.length,1);
  assert.equal(tail.parts[0].boxes[0][1],.2);
  assert.equal(m.quoteSelection(m.spanFor(p,0),"original",text,text.length-1,text.length),undefined);
});

test("跨页精读按两页原文保存，同一笔记拆开、合并后仍只涂对应片段", () => {
  const m=load("studyMarks"),p=samplePage(["before the net-"],["before the net-"]);
  const q=samplePage(["work is ready"],["work is ready"],1);
  const text="before the network is ready";
  const spans=m.spanFor(p,0,q);
  const note=m.quoteSelection(spans,"original",text,11,18);
  assert.equal(note.quote,"network");
  assert.deepEqual(note.parts.map(a=>[a.page,a.quote,a.boxes.length]),[[0,"net",1],[1,"work",1]]);
  assert.equal(note.blockId,undefined);
  const dict=m.notesByPage([{...note,id:"ab",color:"blue"}]);
  const left=m.rangesFor(m.spanFor(p,0),"original",p.blocks[0].text,dict);
  const right=m.rangesFor(m.spanFor(q,0),"original",q.blocks[0].text,dict);
  const joined=m.rangesFor(spans,"original",text,dict);
  assert.equal(p.blocks[0].text.slice(left[0].start,left[0].end),"net");
  assert.equal(q.blocks[0].text.slice(right[0].start,right[0].end),"work");
  assert.equal(joined.length,1);
  assert.equal(text.slice(joined[0].start,joined[0].end),"network");
  const last=m.quoteSelection(spans,"original",text,19,21);
  assert.equal(last.page,1);
  assert.equal(last.parts[0].start,5);
});

test("译文批注和旧笔记不会涂在无关文字上，文字改变后拒绝原偏移", () => {
  const m=load("studyMarks"),p=samplePage(["a tree"],["a tree"]);
  p.blocks[0].translation="树旁的树";
  const spans=m.spanFor(p,0);
  const note=m.quoteSelection(spans,"translated","树旁的树",3,4);
  assert.equal(note.side,"translated");
  assert.deepEqual(note.parts[0].boxes,[]);
  const dict=m.notesByPage([{...note,id:"z",color:"green"}]);
  assert.equal(m.rangesFor(spans,"original","a tree",dict).length,0);
  assert.equal(m.rangesFor(spans,"translated","树旁的树",dict)[0].start,3);
  assert.equal(m.rangesFor(spans,"translated","树旁的花",dict).length,0);
  const old={page:0,quote:"tree",side:"original",blockId:41,start:2,end:6};
  assert.equal(m.noteIndex(p,old),0);
  assert.equal(m.rangesFor(spans,"original","a tree",m.notesByPage([old]))[0].start,2);
});

test("跨页精读的同一条笔记能在普通阅读器的两页和两个段落上各自定位",()=>{
  const m=load("studyMarks"),p=samplePage(["days of rain"],["days of rain"]);
  const q=samplePage(["and light returned"],["and light returned"],1);
  q.blocks[0].match_id=99;
  const text="days of rain and light returned";
  const note={...m.quoteSelection(m.spanFor(p,0,q),"original",text,8,22),color:"green",id:"n",text:"摘录"};
  assert.equal(note.quote,"rain and light");
  assert.deepEqual(note.parts.map(p=>p.blockId),[41,99]);
  const reader=m.readerAnchors([note],"parallel");
  assert.deepEqual([...reader.keys()],["0-41","1-99"]);
  assert.equal(reader.get("0-41")[0].quote,"rain");
  assert.equal(reader.get("1-99")[0].quote,"and light");
  assert.equal(reader.get("1-99")[0].end,9);
  assert.equal(reader.get("1-99")[0].color,"green");
  assert.deepEqual([...m.readerAnchors([note],"original_click").keys()],["1","2"]);
  assert.deepEqual([...m.readerAnchors([note],"original_bilingual").keys()],["1","2"]);
  const old={page:2,quote:"a phrase",side:"pdf"};
  assert.equal(m.readerAnchors([old],"original_bilingual").get("3")[0],old);
});

test("精读高亮只在原页和笔记不变时复用定位，选文末行移位需要重新核对",()=>{
  const m=load("studyMarks"),text="Spring comes and goes";
  const p=samplePage(["Spring comes","and goes"],[text]);
  const note=m.quoteSelection(m.spanFor(p,0),"original",text,0,text.length);
  const marks=m.notesByPage([note]);
  const ranges=source=>m.rangesFor(m.spanFor(source,0),"original",text,marks);
  assert.equal(ranges(p).length,1);
  assert.equal(ranges(p).length,1);
  const changed=samplePage(["Spring comes","and goes"],[text]);
  changed.lines[1].boxes=changed.lines[1].boxes.map(([x,y,r,b])=>[x+.25,y,r+.25,b]);
  assert.equal(ranges(changed).length,0);
  assert.equal(m.noteIndex(changed,note),undefined);
  assert.equal(ranges(p).length,1);
});

test("精读高亮的局部匹配不跨空格拼成新词，也不把完整词定位到另一长词内部",()=>{
  const m=load("studyMarks");
  function probe(raw,text,key){
    const p=samplePage([raw],[text]);
    const i=text.indexOf(key);
    return m.quoteSelection(m.spanFor(p,0),"original",text,i,i+key.length).parts[0].boxes;
  }
  assert.deepEqual(probe("Under-cover stage","Cost for covers.","covers"),[]);
  assert.deepEqual(probe("A warm light","We saw warmlight.","warmlight"),[]);
  assert.deepEqual(probe("The stronger result","Only strong changes.","strong"),[]);
  assert.deepEqual(probe("An inflight sample","Observe flight.","flight"),[]);
  assert.deepEqual(probe("An inflight sample","flight","flight"),[]);
  assert.deepEqual(probe("A warm light","warmlight","warmlight"),[]);
  assert.equal(probe("A warm light","We saw warm light.","warm light").length,1);
  assert.equal(probe("A warm light","We saw warm light.","arm lig").length,1);
  assert.equal(probe("The strongest result","We saw strongest winds.","strong").length,1);
  const p=samplePage(["One shining path"],["We saw a shining path."]);
  assert.equal(m.sourceSelection(p,4,10).quote,"shining");
  assert.equal(m.sourceSelection(p,4,10).side,"original");
});

test("精读高亮区分排版断词和保留连字符，贴身的上标按实际字形分界",()=>{
  const m=load("studyMarks"), joined=samplePage(["cat-","alog"],["catalog"]);
  const word=m.quoteSelection(m.spanFor(joined,0),"original","catalog",0,7);
  assert.equal(word.parts[0].boxes[0][2],joined.lines[0].boxes[2][2]);
  const kept=samplePage(["user-","made"],["user-made"]);
  const compound=m.quoteSelection(m.spanFor(kept,0),"original","user-made",0,9);
  assert.equal(compound.parts[0].boxes[0][2],kept.lines[0].boxes[4][2]);
  const foot=samplePage(["1Although the"],["Note [1] Although the rest"]);
  foot.lines[0].boxes[0]=[.1,.092,.12,.113];
  const key=m.quoteSelection(m.spanFor(foot,0),"original",foot.blocks[0].text,9,17);
  assert.equal(key.parts[0].boxes.length,1);
  assert.equal(key.parts[0].boxes[0][0],foot.lines[0].boxes[1][0]);
});

test("精读导航按原页框区分重名章节和相同段落，书签只能命中唯一标题", () => {
  const { locateStudyEntry } = load("studyNavigation");
  const first = { text:"1 Findings", level:2, boxes:[[.12,.1,.45,.14]] };
  const second = { text:"2 Findings", level:2, boxes:[[.12,.3,.45,.34]] };
  const body = { text:"Additional findings", level:0, boxes:[[.12,.36,.45,.42]] };
  const b = {text:"Findings", level:1, page:0, boxes:[]};
  assert.equal(locateStudyEntry([body,second],b),1);
  assert.equal(locateStudyEntry([first,body,second],b),undefined);
  assert.equal(locateStudyEntry([first,body,second],{...b,text:"2 Findings"}),2);
  assert.equal(locateStudyEntry([first,second],{...b,boxes:[[.15,.31,.3,.33]]}),1);
  const hit={...b,level:0,text:"findings",boxes:[[.15,.38,.3,.41]]};
  assert.equal(locateStudyEntry([first,second,body],hit),2);
  assert.equal(locateStudyEntry([first,second],hit),undefined);
  assert.equal(locateStudyEntry([{...body,text:"other paragraph"}],hit),undefined);
  assert.equal(locateStudyEntry([{...body,boxes:[]},{...body,boxes:[]}],hit),undefined);
  assert.equal(locateStudyEntry([],hit),undefined);
});

test("精读导航高亮只取对应词，支持同段重复、连字、软断词和 Unicode 偏移", () => {
  const { studyMark } = load("studyNavigation");
  const s = "🔆 One canopy and another CANOPY.";
  const hit={text:"CANOPY",level:0,before:"another ",after:".",page:0,boxes:[]};
  assert.deepEqual(studyMark(s,hit),[s.lastIndexOf("CANOPY"),s.length-1]);
  assert.equal(studyMark(s,{...hit,before:"",after:""}),undefined);
  assert.deepEqual(studyMark("A ﬁne day",{...hit,text:"fine"}),[2,5]);
  assert.deepEqual(studyMark("A cafe\u0301",{...hit,text:"café"}),[2,7]);
  assert.deepEqual(studyMark("Inter\u00adnational",{...hit,text:"international"}),[0,14]);
  assert.deepEqual(studyMark("A+ [x] test",{...hit,text:"A+ [x]"}),[0,6]);
  assert.equal(studyMark(s,{...hit,text:"Omitted"}),undefined);
});

test("译文沿用原文的标题层级，普通段落、公式和多段译文保持原样", () => {
  const translated = navigation.translatedMarkdown;
  assert.equal(translated("### 1.2 Setup", "实验设置"), "### 实验设置");
  assert.equal(translated("## Results", "# **结果**"), "## **结果**");
  assert.equal(translated("#### 2.1.1 Notes", "#### 说明"), "#### 说明");
  assert.equal(translated("**Keywords**", "关键词"), "关键词");
  assert.equal(translated("## Results", "实验结果\n\n后续说明"), "实验结果\n\n后续说明");
  assert.equal(translated("## Setup", "$$x+y$$"), "$$x+y$$");
  assert.equal(translated("## Setup", "![Figure](sample.png)"), "![Figure](sample.png)");
});
const { textBlocks, findBlocks, outline, excerptsFor, manualExcerpts, requestReaderJump, takeJump } = navigation;
const a = { page: 0, block_id: 0, original: "# **Abstract**", translated: "摘要" };
const b = { page: 0, block_id: 1, original: "DNN Method", translated: "DNN 方法" };
const c = { page: 1, block_id: 0, original: "## Results", translated: "实验结果" };
const pages = [{ page: 0, blocks: [a, b] }, { page: 1, blocks: [c] }];

test("增量覆盖相同页与块号的旧译文，保留其他页和段落的引用", () => {
  const updated = { ...a, translated: "论文摘要" };
  const next = mergeProgress(pages, { patches: [updated] });
  assert.equal(next[0].blocks[0], updated);
  assert.equal(next[0].blocks[1], b);
  assert.equal(next[1], pages[1]);
  assert.equal(pages[0].blocks[0].translated, "摘要");
  assert.equal(mergeProgress(next, { patches: [] }), next);
});

test("断线后以最新全文为准，允许页数减少或清空", () => {
  const reset = [pages[1]];
  assert.equal(mergeProgress(pages, { pages: reset, patches: [a] }), reset);
  assert.deepEqual(mergeProgress(pages, { pages: [] }), []);
});

test("中英文搜索忽略大小写，原译文同时命中只计一个段落", () => {
  assert.deepEqual(findBlocks([a, b, c], " dnn "), [
    { page: 0, blockId: 1, side: "original", before: "", match: "DNN", after: " Method" },
  ]);
  const [hit] = findBlocks([a, b, c], "结果");
  assert.equal(hit.side, "translated");
  assert.equal(hit.page, 1);
  assert.equal(hit.before, "实验");
  assert.deepEqual(findBlocks([a], "   "), []);
});

test("目录保留标题层次，补译跳过纯公式、图片和空段落", () => {
  assert.deepEqual(outline([a, b, c]).map(t => [t.depth, t.label, t.page]),
    [[1, "Abstract", 0], [2, "Results", 1]]);
  const mixed = { ...b, math_mixed: true, formula_hint: true };
  assert.deepEqual(textBlocks([{original: " ![figure](x)"}, {original: " "},
    {original: "x", formula_hint: true}, mixed, c]), [mixed, c]);
});

test("问答按原译文相关度排列，只发有依据的段落，不拿零分段落凑数", () => {
  const blocks = Array.from({length: 12}, (_, i) => ({ ...a, page: i + 4, original: "x".repeat(1900) }));
  const excerpts = excerptsFor([...blocks, c, b], "DNN 实验结果");
  assert.equal(excerpts.length, 2);
  assert.deepEqual(excerpts[0], {page: 1, block_id: 0, text: "## Results"});
  assert.equal(excerpts[1].text, b.original);
  assert.deepEqual(excerptsFor([a, b, c], "细胞分裂"), []);
  assert.deepEqual(excerptsFor([a, b, c], "？"), []);
  assert.deepEqual(excerptsFor([{ ...a, original: "This is the abstract" }], "What is the p-value?"), []);
});

test("长段落以命中位置截取原文，限制八段及每段 1600 字", () => {
  const blocks = Array.from({length: 12}, (_, i) => ({
    ...a, page: i, original: "a".repeat(3000) + " DNN " + "b".repeat(1800),
  }));
  const excerpts = excerptsFor(blocks, "dnn");
  assert.equal(excerpts.length, 8);
  assert.ok(excerpts.every(e => e.text.includes("DNN") && e.text.length <= 1600));
  const end = { ...b, original: "a".repeat(3500) + " final analysis", translated: "甲".repeat(2000) + "最终分析" };
  assert.match(excerptsFor([end], "最终分析")[0].text, /final analysis/);
});

test("手动按页或原译文选段，返回可核对的原文及真实位置", () => {
  const long = { ...b, original: "a".repeat(3300) + " intervention group" };
  assert.deepEqual(manualExcerpts([a, b, c], "", 1), [{page: 1, block_id: 0, text: c.original}]);
  assert.deepEqual(manualExcerpts([a, b, c], "方法", 0), [{page: 0, block_id: 1, text: b.original}]);
  assert.deepEqual(manualExcerpts([a, b, c], "方法", 1), []);
  assert.match(manualExcerpts([long], "intervention")[0].text, /intervention/);
});

test("问答发送须有 Key 和证据，手动选段可定位，旧请求不会串到其他版本或文献", async t => {
  const React = require("react");
  const { createRoot } = require("react-dom/client");
  const { jsx } = require("react/jsx-runtime");
  const { act } = React;
  const pdf = { sessionKey: "A", result: { active_version: "v1" } };
  let key = "  ";
  const calls = [];
  const jumps = [];
  const nodes = [];
  // 跳过实际 DOM，只保留面板控件和回调，状态及组件 key 仍由 React 管理。
  function capture(tag, props, id) {
    if (typeof tag !== "string" && tag !== React.Fragment) return jsx(tag, props, id);
    nodes.push({ tag, ...props });
    const children = React.Children.toArray(props.children).filter(React.isValidElement);
    return jsx(React.Fragment, { children }, id);
  }
  const Panel = load("../components/reader/QuestionPanel.tsx", {
    "react/jsx-runtime": { jsx: capture, jsxs: capture, Fragment: React.Fragment },
    "../../lib/readerNavigation": navigation,
    "../../lib/bridge": { askPaper: (q, sources) => new Promise(resolve => calls.push({ q, sources, resolve })) },
    "../../stores/pdfStore": { usePdfStore: select => select(pdf) },
    "../../stores/configStore": { useConfigStore: select => select({ config: {translate: {api_key: key}} }) },
  }).default;
  global.IS_REACT_ACT_ENVIRONMENT = true;
  global.window = { HTMLIFrameElement: class {} };
  const root = createRoot(Object.assign(new EventTarget(), {
    nodeType: 1, ownerDocument: new EventTarget(), tagName: "DIV", firstChild: null, textContent: "",
  }));
  t.after(() => {
    act(() => root.unmount());
    delete global.window;
    delete global.IS_REACT_ACT_ENVIRONMENT;
  });
  const render = (blocks = [a, b, c]) => {
    nodes.length = 0;
    act(() => root.render(React.createElement(Panel, {blocks, go: (...args) => jumps.push(args)})));
  };
  const button = label => nodes.findLast(n => n.tag === "button" && n.children === label);
  const input = () => nodes.findLast(n => n.tag === "textarea");
  const ask = (value) => act(() => input().onChange({target: {value}}));

  render();
  ask("DNN");
  assert.ok(nodes.some(n => typeof n.children === "string" && n.children.includes("翻译 API Key")));
  assert.equal(button("发送问题").disabled, true);
  act(() => button("发送问题").onClick());
  assert.equal(calls.length, 0);
  key = "test-key";
  render();
  ask("未知关键词");
  assert.equal(button("发送问题").disabled, true);
  act(() => button("手动选段").onClick());
  act(() => nodes.findLast(n => n.type === "checkbox").onChange());
  act(() => button("发送问题").onClick());
  assert.deepEqual(calls[0].sources, [{page: 1, block_id: 0, text: c.original}]);
  render([b, c, a]);
  await act(async () => calls[0].resolve({answer: "回答 [1]", references: [1, 9]}));
  act(() => nodes.findLast(n => n.className === "read-row").onClick());
  assert.deepEqual(jumps, [[1, 0]]);

  act(() => button("发送问题").onClick());
  pdf.result.active_version = "v2";
  render();
  await act(async () => calls[1].resolve({answer: "旧回答", references: [1]}));
  assert.equal(input().value, "");
  assert.ok(!nodes.some(n => n.children === "旧回答" || n.className === "read-row"));
  ask("DNN");
  assert.equal(button("发送问题").disabled, false);
  pdf.sessionKey = "B";
  render();
  assert.equal(input().value, "");
  assert.equal(button("发送问题").disabled, true);
});

test("待跳转位置只供对应文件使用一次", () => {
  requestReaderJump("A", 8, 0);
  const target = takeJump("A");
  assert.equal(target.page, 8);
  assert.equal(target.blockId, 0);
  assert.equal(takeJump("A"), null);
  requestReaderJump("A", 8);
  assert.equal(takeJump("B"), null);
});

function setupVersions() {
  const active = { sessionKey: "A", result: { active_version: "old" }, pages };
  const parked = { ...active };
  const config = {translate: {api_key: "test", model: "reader"}, ocr: {api_key: "test"}};
  const version = {id: "old", model: "reader", source_language: "zh", target_language: "en",
    compatible: true, service_id: "test-origin"};
  const calls = [];
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  const api = load("readerVersion", {
    "../stores/pdfStore": { usePdfStore: {
      getState: () => active, setState: patch => Object.assign(active, patch),
    } },
    "../stores/configStore": { useConfigStore: { getState: () => ({config}) } },
    "../stores/sessionsStore": { useSessionsStore: { getState: () => ({
      getByKey: key => key === "A" && { snapshot: parked },
      updateSnapshot: (key, patch) => { if (key === "A") Object.assign(parked, patch); },
    }) } },
    "../stores/libraryStore": { useLibraryStore: { getState: () => ({
      docs: [{doc_id: "A", active_version: "new", translation_versions: [version]}],
    }) } },
    "./bridge": { translateBlock: (...args) => { calls.push(args); return response; } },
    "./progress": { mergeProgress },
  });
  return { api, active, parked, calls, finish, config, version };
}

test("补译提交前再次核对 Key、服务来源和模型，旧缓存只读", async () => {
  const { api, config, version, active, calls, finish } = setupVersions();
  finish("不应发送");
  const target = api.translationTarget();
  config.translate.api_key = "   ";
  await assert.rejects(target.submit(b), /离线阅读/);
  config.translate.api_key = "test";
  version.compatible = false;
  await assert.rejects(target.submit(b, "识别后的混合公式"), /服务/);
  version.compatible = true;
  config.translate.model = "another";
  await assert.rejects(target.submit(b), /模型/);
  config.translate.model = version.model;
  delete version.service_id;
  await assert.rejects(target.submit(b), /只读/);
  active.result = null;
  await assert.rejects(api.translationTarget().submit(b), /只读/);
  assert.deepEqual(calls, []);
});

test("忽略范围按文献、阅读版本和原文隔离，恢复后仅补译仍缺失的正文", () => {
  const review = load("translationReview", {"./readerNavigation": navigation});
  const key = review.reviewScope("A", "v1");
  assert.notEqual(key, review.reviewScope("A", "v2"));
  assert.notEqual(key, review.reviewScope("B", "v1"));
  const blank = {...b, translated:" "};
  const second = {...blank, page:blank.page+1};
  const email = {...blank, block_id:30, original:"me@example.org", keep_original:true};
  const body = [blank, second, email, {...b, translated:"已完成"}, {...blank, original:"![x](img.png)"}];
  const ids = new Set([review.ignoreId(blank)]);
  const partial = review.summarizeTranslation(body, ids);
  assert.deepEqual(partial.missing, [second]);
  assert.deepEqual(partial.kept, [blank,email]);
  assert.equal(partial.total, 2);
  assert.equal(partial.translated, 1);
  assert.deepEqual(review.summarizeTranslation(body, new Set()).missing, [blank, second]);
  const corrected = {...blank,original:blank.original+" corrected"};
  assert.deepEqual(review.summarizeTranslation([corrected], ids).missing, [corrected]);
  assert.ok(navigation.textBlocks(body).includes(email));
});

test("离线面板保留已保存版本和缺译定位，按识别与翻译能力分别禁用操作", () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { api, active, config, version } = setupVersions();
  const block = { ...b, translated: "", bbox: [10, 20, 30, 40] };
  const doc = {doc_id: "A", translation_versions: [version]};
  const mocks = {
    "../../lib/readerVersion": api,
    "../../lib/readerNavigation": navigation,
    "../../lib/bridge": {},
    "../../stores/pdfStore": {usePdfStore: (select) => select ? select(active) : active},
    "../../stores/libraryStore": {}, "../../stores/uiStore": {},
    "../../stores/configStore": {useConfigStore: select => select({config})},
    "../common/ConfirmDialog": {default: () => null},
    "./MarkdownText": {default: ({text}) => text},
    "../../lib/translationManager": {},
    "../../stores/sessionsStore": {useSessionsStore: select => select({sessions: []})},
  };
  const ReviewPanel = load("../components/reader/TranslationPanel.tsx", mocks).default;
  const {useTranslationReview} = load("translationReview", {"./readerNavigation": navigation});
  function Panel({blocks, ...props}) {
    const review = useTranslationReview(blocks, props.doc.doc_id, active.result?.active_version);
    return React.createElement(ReviewPanel, {...props, review});
  }
  const Block = load("../components/common/BlockTranslateButton.tsx", mocks).default;
  const Formula = load("../components/common/FormulaButton.tsx", mocks).default;
  const Image = load("../components/common/TranslatableImage.tsx", mocks).default;
  const studyDeps = {
    ...mocks, "../../hooks/useReadingPosition": {},
    "../../stores/libraryStore": {useLibraryStore: select => select({docs: [doc]})},
    "./ReaderIcon": load("../components/reader/ReaderIcon.tsx"),
    "../../lib/study": load("study", {"./readingPosition":load("readingPosition")}),
    "../../lib/studyFlow": load("studyFlow"),
    "../../lib/studyNavigation": load("studyNavigation"),
    "../../lib/studyMarks": load("studyMarks"), "../../lib/readerTools": load("readerTools"),
    "../../utils/export": {}, "../../lib/textMarks": {},
    "./studyNotes.css": {}, "./selection.css": {}, "./notebook.css": {},
    "./reflow.css": {}, "./study.css": {}, "./studyNav.css": {},
  };
  studyDeps["./useNotebook"]=load("../components/reader/useNotebook",studyDeps);
  for (const part of ["SelectionTools","NotebookPanel","StudyNotebook","SourceMarks","PageSource",
      "StudyBlock","StudyActions","StudyPage","StudyNavigator"]) {
    studyDeps["./"+part] = load("../components/reader/"+part+".tsx", studyDeps);
  }
  for (const part of ["useFlowPages","flowViewport"]) {
    studyDeps["./"+part] = load("../components/reader/"+part, studyDeps);
  }
  studyDeps["./StudyFlow"] = load("../components/reader/StudyFlow.tsx", studyDeps);
  const Preview = load("../components/reader/ReflowPreview.tsx", studyDeps);
  const Gate = load("../components/common/BabeldocRewriteGate.tsx", {
    ...mocks, "../reader/ReflowPreview": Preview,
  }).default;
  const table = { md: "![Table](/paper/tab_p1_2.png)" };
  const render = (component, props = {block}) => renderToStaticMarkup(
    React.createElement(api.ReaderAccessContext.Provider,
      {value: api.readerAccess(config, version, false, "A.pdf")},
      React.createElement(component, props)));
  config.translate.api_key = "";
  active.filePath = "A.pdf";
  assert.match(render(Gate), /预览重排/);
  assert.match(render(Preview.default, {docId:"A",study:true}), /原页精读/);
  const study = (value, picked="") => render(studyDeps["./StudyActions"].default, {
    block: {text:"First paragraph", ...value}, index: 0, count: 2, page: 0, picked,
  });
  assert.match(study({}), /disabled=""[^>]*>.*翻译本段/);
  assert.match(study({translation:"历史正文",translation_source:"version"}), /复制译文/);
  assert.doesNotMatch(study({figure:true}), /翻译本段/);
  assert.doesNotMatch(study({}, null), /翻译本段|翻译选文/);
  assert.match(study({}, "First"), /翻译选文/);
  const html = render(Panel, {doc, show: true, blocks: [block], go() {}});
  assert.match(html, /离线阅读/);
  assert.match(html, /<select[^>]+reader-version/);
  const editions = render(Panel, {doc: {...doc, translation_versions: [
    {...version, reflow_version:"text-layer-v24"},
    {...version, id:"prior", reflow_version:"text-layer-v23"},
    {...version, id:"legacy"},
  ]}, show:true, blocks:[block], go(){}});
  assert.match(editions, /重排 v24.*重排 v23.*旧版重排/);
  assert.doesNotMatch(editions, /text-layer-/);
  assert.match(html, /disabled=""[^>]*>补译缺失/);
  assert.match(html, /DNN Method/);
  const retained = [
    {...block, block_id: 10, original: "[author@example.org ]", keep_original: true},
    {...block, block_id: 11, original: "320–328.\nhttps://doi.org/10.1234/test.5", keep_original: true},
  ];
  const done = render(Panel, {doc, show:true, blocks:[{...block, translated:"方法"}, ...retained], go(){}});
  assert.match(done, /1 \/ 1 段已译/);
  assert.match(done, /没有待补译段落/);
  assert.match(done, /保留原文 · 2 段/);
  assert.doesNotMatch(done, /补译缺失的|待译段落|离线阅读/);
  assert.equal(render(Block, {block:retained[0]}), "");
  assert.match(render(Block), /disabled=""/);
  assert.match(render(Image, table), /disabled=""/);
  const pair = render(Image, {...table, parallelOriginal:table.md});
  assert.equal(pair.match(/aria-haspopup="dialog"/g)?.length, 1);
  assert.match(pair, /翻译此表/);
  const finished = render(Image, {md:"![Table](/paper/tab_p1_2.zh.v4.hash.png)", parallelOriginal:table.md});
  assert.equal(finished.match(/aria-haspopup="dialog"/g)?.length, 2);
  assert.doesNotMatch(finished, /翻译此表/);
  const figure = render(Image,{md:"![Figure](/paper/fig_p1_2.png)",parallelOriginal:"![图](/paper/fig_p1_2.png)"});
  assert.equal(figure.match(/aria-haspopup="dialog"/g)?.length, 1);
  assert.doesNotMatch(figure, /翻译此表/);
  assert.match(render(Gate), /disabled=""/);
  assert.match(render(Formula, {block: {...block, math_mixed: true}}), /disabled=""/);
  assert.doesNotMatch(render(Formula), /disabled=""/);
  config.translate.api_key = "test";
  config.ocr.api_key = "";
  assert.match(render(Formula), /OCR API Key/);
  assert.doesNotMatch(render(Block), /disabled=""/);
  assert.doesNotMatch(render(Image, table), /disabled=""/);
  assert.match(render(Gate), /disabled=""/);
  config.ocr.api_key = "test";
  assert.doesNotMatch(render(Gate), /disabled=""/);
  version.compatible = false;
  assert.match(render(Block), /disabled=""/);
  assert.match(render(Formula, {block: {...block, math_mixed: true}}), /disabled=""/);
});

test("手动重译与批量补译共用请求，切至其他文献后更新停靠的旧版本", async () => {
  const { api, active, parked, calls, finish } = setupVersions();
  const first = api.translationTarget().submit(b);
  const second = api.translationTarget().submit(b);
  assert.deepEqual(calls, [[b.original, "zh", "en", {doc_id: "A", version_id: "old", page: 0, block_id: 1}]]);
  active.sessionKey = "B";
  finish("另一个译法");
  await Promise.all([first, second]);
  assert.equal(active.pages, pages);
  assert.equal(parked.pages[0].blocks[1].translated, "另一个译法");
  assert.equal(parked.result.pages, parked.pages);
});

test("单段重译遇到保留原文响应，保留历史译文，普通空响应仍报错", async () => {
  const {api, active, finish} = setupVersions();
  const original = {...b, translated:"已有译文"};
  active.pages = [{page:b.page, blocks:[original]}];
  const request = api.translationTarget().submit(original);
  finish(null);
  assert.equal(await request, false);
  assert.equal(active.pages[0].blocks[0].translated, "已有译文");
  assert.equal(active.pages[0].blocks[0].keep_original, true);
  const other = setupVersions();
  other.finish(" ");
  await assert.rejects(other.api.translationTarget().submit(b), /没有返回译文/);
});

test("未完成的任务不能把补译写入上次成功的版本", async () => {
  const { api, active, calls } = setupVersions();
  active.sessionKey = "A_unfinished";
  active.result = null;
  const target = api.translationTarget();
  await assert.rejects(target.submit(a), /尚未生成/);
  assert.equal(calls.length, 0);
});

test("切换同篇译文后，旧请求不能覆盖当前版本", async () => {
  const { api, active, parked, finish } = setupVersions();
  const request = api.translationTarget().submit(b);
  active.result = { active_version: "new" };
  finish("旧请求返回");
  await request;
  assert.equal(active.pages, pages);
  assert.equal(parked.pages, pages);
});
