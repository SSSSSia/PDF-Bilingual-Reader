const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");

function moduleFor(name,doc={}) {
  const source=readFileSync(join(__dirname,"../src/lib",name+".ts"),"utf8");
  const out=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}});
  const api={};
  new Function("exports","require","document","NodeFilter",out.outputText)(
    api,path=>moduleFor(path,doc),doc,{SHOW_TEXT:4});
  return api;
}

const { outputText } = ts.transpileModule(
  readFileSync(join(__dirname, "../src/lib/textMarks.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
);

// 模拟一个含粗体和重复短语的 Markdown 段落，两个词分别落在不同文本节点。
function fixture() {
  const root = {};
  const row = { dataset: { readAnchor: "2-9" } };
  const prose = {
    dataset: { readSide: "original" },
    closest: selector => selector === "[data-read-anchor]" ? row :
      selector === "[data-reader-scroll]" ? root : prose,
  };
  const nodes = ["red fox ", "red", " fox", " tail"].map(data => ({ data, parentElement: prose }));
  const range = {
    startContainer: nodes[1], endContainer: nodes[2], startOffset: 0, endOffset: 4,
    toString() {
      const text = nodes.map(n => n.data).join("");
      const offset = (node, index) => nodes.slice(0, nodes.indexOf(node)).reduce((a, n) => a + n.data.length, index);
      return text.slice(offset(this.startContainer, this.startOffset), offset(this.endContainer, this.endOffset));
    },
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
    selectNodeContents() { this.setStart(nodes[0], 0); this.setEnd(nodes[3], 5); },
    cloneRange() { return { ...this }; },
  };
  const doc = {
    createRange: () => range.cloneRange(),
    createTreeWalker: () => { const iter = nodes.values(); return { nextNode: () => iter.next().value }; },
    getSelection: () => null,
  };
  const api = {};
  new Function("exports", "require", "document", "NodeFilter", "Node", outputText)(
    api, () => ({}), doc, { SHOW_TEXT: 4 }, { ELEMENT_NODE: 1 },
  );
  return { ...api, range, nodes, prose, row, doc };
}

test("划词记录渲染后的精确位置，恢复 Markdown 跨标签的第二处同名词组", () => {
  const { locateSelection, rangeForNote, range, nodes, prose } = fixture();
  const note = locateSelection(range);
  assert.deepEqual(note, { page: 2, blockId: 9, quote: "red fox", side: "original", start: 8, end: 15 });
  const match = rangeForNote(prose, note);
  assert.equal(match.startContainer, nodes[1]);
  assert.equal(match.startOffset, 0);
  assert.equal(match.endContainer, nodes[2]);
  assert.equal(match.endOffset, 4);
});

test("另一栏、失效偏移、旧版记录或内容变化不能涂错字", () => {
  const { locateSelection, rangeForNote, range, nodes, prose } = fixture();
  const note = locateSelection(range);
  assert.equal(rangeForNote(prose, { ...note, side: "translated" }), null);
  assert.equal(rangeForNote(prose, { ...note, start: -1 }), null);
  assert.equal(rangeForNote(prose, { ...note, end: 1000 }), null);
  assert.equal(rangeForNote(prose, { quote: "red fox" }), null);
  nodes[1].data = "big";
  assert.equal(rangeForNote(prose, note), null);
});

test("空选区跳过，跨段保留起点与摘录，不能把整段当作同一条命中", () => {
  const { locateSelection, range, nodes } = fixture();
  assert.equal(locateSelection({ ...range, collapsed: true }), null);
  nodes[2].parentElement = { closest: selector => selector === "[data-reader-scroll]"
    ? nodes[1].parentElement.closest(selector) : null };
  assert.deepEqual(locateSelection(range), { page: 2, blockId: 9, quote: "red fox" });
});

test("PDF 页号转换为零基，截断不拆开 Unicode 代理对", () => {
  const { locateSelection, range, nodes, row } = fixture();
  row.dataset.readAnchor = "7";
  nodes[1].data = "x".repeat(5999) + "🤖";
  const note = locateSelection(range);
  assert.equal(note.page, 6);
  assert.equal(note.blockId, undefined);
  assert.equal(note.quote, "x".repeat(5999));
});

test("同段可有多处高亮，卸载时保留外部高亮，旧内核退回侧标", () => {
  const { locateSelection, range, prose, row, doc } = fixture();
  const note = { ...locateSelection(range), color: "yellow" };
  const notes = [note, { ...note, start: 0, end: 7 }];
  Object.assign(row, { isConnected: true, closest: () => ({}), querySelectorAll: () => [prose], querySelector:()=>null });
  doc.querySelectorAll = () => [row];
  const css = { highlights: new Map([["search", new Set()]]) };
  const api = {};
  let clear;
  class Observer { observe() {} disconnect() {} }
  new Function("exports", "require", "document", "NodeFilter", "CSS", "Highlight", "MutationObserver", outputText)(
    api, name=>name.startsWith("./") && !name.endsWith(".css") ? moduleFor(name,doc)
      : ({ useEffect: fn => { clear = fn(); } }), doc, { SHOW_TEXT: 4 }, css, Set, Observer,
  );
  api.useTextMarks(notes, "parallel");
  assert.equal(css.highlights.get("reader-yellow").size, 2);
  assert.equal(row.dataset.markFallback, undefined);
  clear();
  assert.deepEqual([...css.highlights.keys()], ["search"]);
  delete css.highlights;
  api.useTextMarks(notes, "parallel");
  assert.equal(row.dataset.markFallback, "yellow");
  clear();
  assert.equal(row.dataset.markFallback, undefined);
});

test("原版对照按文字和坐标核对左右半页，重名和位置不符时不猜测",()=>{
  const {doc,nodes,range}=fixture(),inks=[];
  const host={dataset:{readerInk:"pair"},append:e=>inks.push(e)};
  const layer={getBoundingClientRect:()=>({width:1000,height:1000,left:0,top:0})};
  const row={dataset:{readAnchor:"1"},querySelector:s=>s.includes("textLayer")?layer:host};
  nodes.forEach(n=>n.parentElement={closest:()=>null});
  nodes[0].data="red fox";
  nodes.splice(1);
  const box=left=>({left,right:left+80,top:200,bottom:230,width:80,height:30});
  range.getClientRects=function(){return [box(this.startContainer.left)]};
  doc.createElement=()=>({dataset:{},style:{}});
  const {pagePainter}=moduleFor("pageInk",doc);
  const note={page:0,quote:"red fox",parts:[{page:0,quote:"red fox",boxes:[[.2,.2,.36,.23]]}],side:"original",color:"blue",id:"a"};
  nodes[0].left=600;
  assert.equal(pagePainter(row)(note),true);
  assert.equal(inks[0].style.left,"60%");
  assert.equal(inks[0].dataset.ink,"blue");
  nodes[0].left=340;
  assert.equal(pagePainter(row)(note),false);
  nodes[0].left=600;
  nodes.push({...nodes[0],left:100});
  assert.equal(pagePainter(row)(note),false);
  assert.equal(pagePainter(row)({...note,side:"translated"}),false);
  assert.equal(inks.length,1);
});
