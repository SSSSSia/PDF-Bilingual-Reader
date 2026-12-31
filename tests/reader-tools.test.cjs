const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

function load(file, deps = {}, globals = {}) {
  const src = readFileSync(join(__dirname, "..", "src", "lib", file + ".ts"), "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const api = {};
  Function("exports","require",...Object.keys(globals),outputText)(
    api, id => deps[id] ?? require(id), ...Object.values(globals));
  return api;
}

test("划词翻译只提交所选文字，不能提交整段或写入阅读版本", async () => {
  const requests = [];
  const {translateSelection} = load("bridge", {
    "@tauri-apps/api/core":{}, "@tauri-apps/plugin-dialog":{},
  }, {
    fetch: async (url, init) => {
      requests.push([new URL(url).pathname, JSON.parse(init.body)]);
      return {ok:true,json: async () => ({translated:"记忆",cached:true})};
    },
  });
  assert.equal(typeof translateSelection, "function");
  await translateSelection("memory");
  assert.deepEqual(requests,[["/api/reader/translate",{text:"memory"}]]);
});

test("精读只请求指定文献、版本、当前页与字框，原预览不附带版本或字框", async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const {previewReflow} = load("bridge", {
    "@tauri-apps/api/core":{}, "@tauri-apps/plugin-dialog":{},
  }, { fetch: async (url, init) => {
    assert.equal(init.signal, signal);
    assert.equal(init.cache, "no-store");
    assert.ok(!init.body && (!init.method || init.method === "GET"));
    calls.push(new URL(url));
    return {ok:true,json:async () => ({})};
  }});
  await previewReflow("ab/c", 4, signal);
  await previewReflow("ab/c", 5, signal, {study:true});
  await previewReflow("ab/c", 6, signal, {study:true, versionId:"旧&版+1"});
  await previewReflow("ab/c", 1, signal, {study:true, versionId:"saved",joinWith:0});
  assert.equal(calls[0].pathname, "/api/docs/ab%2Fc/reflow-preview");
  assert.deepEqual(calls.map(u=>Object.fromEntries(u.searchParams)), [
    {page:"4"}, {page:"5",study:"1",selectable:"1"}, {page:"6",study:"1",selectable:"1",version_id:"旧&版+1"},
    {page:"1",study:"1",selectable:"1",version_id:"saved",join_with:"0"},
  ]);
});

test("桌面导出只向原生命令交付文献、修订号与用户选择的路径，取消保存不触发写入",async()=>{
  let chosen=null;
  const calls=[],id="abcdef0123456789";
  const {saveAnnotatedPdf}=load("bridge",{
    "@tauri-apps/api/core":{invoke:async(...args)=>{calls.push(args);return [2,1];}},
    "@tauri-apps/plugin-dialog":{save:async options=>{
      assert.equal(options.defaultPath,"甲_乙-阅读批注.pdf");
      return chosen;
    }},
  },{window:{__TAURI_INTERNALS__:{}},fetch:()=>assert.fail("桌面导出不应经浏览器下载")});
  await saveAnnotatedPdf(id,12,"甲/乙.pdf");
  assert.deepEqual(calls,[]);
  chosen="D:\\草稿\\读书摘录.pdf";
  assert.deepEqual(await saveAnnotatedPdf(id,12,"甲/乙.pdf"),[2,1]);
  assert.deepEqual(calls,[["export_noted_pdf",{doc_id:id,revision:12,path:chosen}]]);
});

test("浏览器导出按文献修订号取快照，冲突时不创建空 PDF",async()=>{
  let called=false;
  const {saveAnnotatedPdf}=load("bridge",{
    "@tauri-apps/api/core":{}, "@tauri-apps/plugin-dialog":{},
  },{window:{},fetch:async(url,init)=>{
    called=true;
    assert.equal(new URL(url).pathname,"/api/notes/abcdef0123456789/pdf");
    assert.equal(init.method,"POST");
    assert.deepEqual(JSON.parse(init.body),{revision:27});
    return {ok:false,status:409,json:async()=>({detail:"批注已更新"})};
  }});
  await assert.rejects(saveAnnotatedPdf("abcdef0123456789",27,"题目"),/批注已更新/);
  assert.ok(called);
});

function flowPage(page, ...texts) {
  return {page, page_count:20, blocks:texts.map(text=>({text,boxes:[[0,0,1,1]],level:0,figure:false}))};
}

test("连续精读连接相邻页首尾，保留两个原位置、标题和插图，支持临时拆开", () => {
  const {flowRows, flowIndex} = load("studyFlow");
  const a=flowPage(3,"Methods","One joined");
  const b=flowPage(4,"paragraph.","图表快照","Next paragraph.");
  a.blocks[0].level=2;
  b.blocks[1].figure=true;
  const proof = {page:3,index:1,left:"One joined",right:"paragraph.",text:"One joined paragraph.",
    translation:"完整的译文",translation_source:"version",match_id:6};
  for(const reverse of [false,true]) {
    const pages=reverse?[{...a,join:proof},b]:[a,{...b,join:proof}];
    const rows=flowRows(pages);
    assert.deepEqual(rows.map(r=>r.block.text),["Methods","One joined paragraph.","图表快照","Next paragraph."]);
    assert.equal(rows[1].block.translation,"完整的译文");
    assert.equal(rows[1].block.match_id,6);
    assert.equal(rows[1].next,4);
    assert.equal(rows[2].block.figure,true);
    assert.equal(flowIndex(rows,3,1),1);
    assert.equal(flowIndex(rows,4,0),1);
    assert.equal(flowIndex(rows,4,1),2);
    assert.equal(flowIndex(rows,5,0),-1);
    const split=flowRows(pages,new Set([3]));
    assert.equal(split.length,5);
    assert.equal(split[1].block.text,"One joined");
    assert.equal(split[2].block.text,"paragraph.");
    assert.ok(split.every(r=>!r.block.translation));
  }
  assert.equal(a.blocks[1].text,"One joined");
  assert.equal(b.blocks.length,3);
});

test("连续精读拒绝过期衔接、错页、已独立翻译和图文冲突，空白页仍有入口", () => {
  const {flowRows, flowIndex}=load("studyFlow");
  const a=flowPage(0,"The exam-"), b=flowPage(1,"ple finishes.");
  const join={page:0,index:0,left:"The exam-",right:"ple finishes.",text:"The example finishes."};
  const verified={...b,join};
  assert.equal(flowRows([a,verified])[0].block.text,"The example finishes.");
  for(const bad of [
    {...verified,page:2}, {...verified,join:{...join,index:4}}, {...verified,join:{...join,text:"mismatch"}},
    {...verified,join:{...join,right:"wrong text"}},
    ...[{translation:"本页译文"},{text:"changed."},{level:1},{figure:true},{ambiguous:true},{boxes:[]}]
      .map(patch=>({...verified,blocks:[{...b.blocks[0],...patch}]})),
  ]) assert.equal(flowRows([a,bad]).length,2);
  const scan=flowRows([a,flowPage(1),flowPage(2,"Visible")]);
  assert.ok(scan[1].blank);
  assert.equal(flowIndex(scan,1,0),1);
  assert.equal(scan[2].block.text,"Visible");
});

test("窗口仅复用同一份文献中已经核对过的相邻页，包括确认无需连接的页面", () => {
  const {cachedNeighbor}=load("studyFlow");
  const a=flowPage(0,"Page one"), b=flowPage(1,"Page two");
  const checked={...b,checkedWith:0};
  assert.equal(cachedNeighbor(a,checked),checked);
  assert.equal(cachedNeighbor(checked,a),a);
  assert.equal(cachedNeighbor(a,b),undefined);
  assert.equal(cachedNeighbor(a,undefined),undefined);
  assert.equal(cachedNeighbor(a,{...checked,page_count:12}),undefined);
  assert.equal(cachedNeighbor(a,{...checked,page:3}),undefined);
  assert.equal(cachedNeighbor(a,{...checked,checkedWith:2}),undefined);
});

test("连续精读的滚动窗口大小有上限，反向加入和离线回翻按页排序", () => {
  const {appendFlowPage, flowRows}=load("studyFlow");
  let pages=[flowPage(0,"Page 0")];
  for(let n=1;n<20;n++) {
    pages=appendFlowPage(pages,flowPage(n,"Page "+n),n-1);
    assert.ok(pages.length<=4);
    assert.equal(pages.at(-1).page,n);
  }
  assert.deepEqual(pages.map(p=>p.page),[16,17,18,19]);
  pages=appendFlowPage(pages,flowPage(15,"First"),16);
  assert.deepEqual(pages.map(p=>p.page),[15,16,17,18]);
  assert.equal(flowRows(pages)[0].block.text,"First");
  assert.deepEqual(appendFlowPage(pages,flowPage(4),16),pages);
});

test("连续精读的异步译文只写回原始段落或对应跨页记录，翻页后不能写入邻段", () => {
  const {flowRows, applyFlowTranslation}=load("studyFlow");
  const a=flowPage(2,"Intro","The first"), b=flowPage(3,"sentence.","Other text");
  b.join={page:2,index:1,left:"The first",right:"sentence.",text:"The first sentence."};
  const pages=[a,b], rows=flowRows(pages);
  const translated=applyFlowTranslation(pages,rows[1],"第一句。");
  assert.equal(flowRows(translated)[1].block.translation,"第一句。");
  assert.ok(!translated[0].blocks[1].translation && !translated[1].blocks[0].translation);
  assert.equal(flowRows(pages)[1].block.translation,undefined);
  const single=applyFlowTranslation(translated,rows[2],"其他文字");
  assert.equal(single[1].blocks[1].translation,"其他文字");
  const changed=[a, flowPage(3,"new text","other")];
  assert.equal(applyFlowTranslation(changed,rows[1],"旧译"),changed);
  assert.equal(applyFlowTranslation(changed,rows[2],"旧译"),changed);
});

test("精读的页码、段落单独记忆，过期页码和损坏位置不跳转", () => {
  const data = new Map();
  const localStorage = { getItem:k=>data.get(k), setItem:(k,v)=>data.set(k,v) };
  const positions = load("readingPosition", {}, {localStorage});
  const {readStudyPosition, saveStudyPosition} = load("study", {"./readingPosition":positions});
  const original = positions.readingPosKey("abc","last-page");
  positions.saveReadingPos(original, {anchor:"7",ratio:0.1});
  saveStudyPosition("abc", 6, 2);
  assert.deepEqual(readStudyPosition("abc", 6), {page:6,index:2});
  assert.deepEqual(readStudyPosition("abc", 0), {page:6,index:2});
  assert.deepEqual(positions.loadReadingPos(original), {anchor:"7",ratio:0.1});
  assert.equal(readStudyPosition("abc", 5), null);
  assert.equal(readStudyPosition("xyz", 6), null);
  for(const anchor of ["0-3","3--1","2","6.7-2","2-4-6","1-99999999999999999999"]) {
    positions.saveReadingPos(positions.readingPosKey("abc","study"),{anchor,ratio:0});
    assert.equal(readStudyPosition("abc", 6), null);
  }
});

test("精读截图按原图像素裁切，不拉伸或接纳损坏坐标", () => {
  const {sourceCrop} = load("study", {"./readingPosition":{}});
  assert.deepEqual(sourceCrop([0.1,0.2,0.9,0.75],1600,1000), {x:160,y:200,width:1280,height:550});
  assert.deepEqual(sourceCrop([-.1,.252,1.1,.749],100,100), {x:0,y:25,width:100,height:50});
  for (const box of [undefined,[1,0,1,1],[.6,.2,.1,1],[.2,NaN,.6,.8],[.1,0,.4]]) {
    assert.equal(sourceCrop(box,400,800),null);
  }
  assert.equal(sourceCrop([0,0,1,1],0,0),null);
});

test("精读仅允许翻译选中的完整文字，受接口码点上限约束且不截断", () => {
  const {studyRequest} = load("study", {"./readingPosition":{}});
  assert.equal(studyRequest("  term\n"),"term");
  assert.equal(studyRequest("𝛂".repeat(2000)),"𝛂".repeat(2000));
  assert.equal(studyRequest("𝛂".repeat(2001)),null);
  assert.equal(studyRequest("  "),null);
});

test("选区浮层在顶端向下展开，靠近右下角时让开选区并保持可见", () => {
  const {placeTools} = load("readerTools");
  const place = (x,top,bottom) => placeTools({x,top,bottom},300,130,900,600);
  const top = place(0,9,34);
  assert.ok(top.left>=8 && top.top>34 && top.top+130<=592);
  const end = place(890,550,580);
  assert.ok(end.left+300<=892 && end.top+130<550);
  const large = place(450,-150,790);
  assert.ok(large.top>=8 && large.top+130<=592);
  assert.equal(large.left,300);
  const inside = placeTools({x:370,top:100,bottom:120},300,60,1200,600,{left:354,top:60,right:1200,bottom:600});
  assert.ok(inside.left>=362 && inside.top>120, "不覆盖工具侧栏或顶部工具条");
});

test("切换屏幕时约束侧栏宽度，窄屏保留两栏正文的空间", () => {
  const {panelWidth} = load("readerTools");
  assert.ok(panelWidth(900,500) <= 360);
  assert.ok(panelWidth(900,120) >= 270);
  assert.equal(panelWidth(1400,410),410);
  assert.ok(Number.isFinite(panelWidth(1152,NaN)));
  assert.ok(panelWidth(1440) > panelWidth(900));
});

test("批注筛选同时匹配正文、笔记与颜色，保留原来的顺序", () => {
  const {filterNotes} = load("readerTools");
  const a={quote:"Memory",text:"",color:"yellow"};
  const b={quote:"Example",text:"Memory is important",color:"blue"};
  const c={quote:"Other",text:"",color:"yellow"};
  assert.deepEqual(filterNotes([a,b,c],"  mEmoRY ","all"),[a,b]);
  assert.deepEqual(filterNotes([a,b,c],"memory","yellow"),[a]);
  assert.deepEqual(filterNotes([a,b,c],"","yellow"),[a,c]);
});
