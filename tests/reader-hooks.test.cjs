const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { act } = React;

// 直接加载源文件和真实 React DOM 生命周期。用最小容器代替 WebView，不读写用户数据。
function load(file, imports = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../src", file + ".ts"), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  Function("require", "exports", js)((id) => imports[id] ?? require(id), exports);
  return exports;
}
const storage = load("lib/readingPosition");
const position = load("hooks/useReadingPosition", { "../lib/readingPosition": storage });
const { usePdfPageBoxes } = load("hooks/usePdfPageBoxes", { "./useReadingPosition": position });
const { usePageVisibility } = load("hooks/useLazyPage");

global.IS_REACT_ACT_ENVIRONMENT = true;
const timers = new Map();
let nextTimer = 0;
const schedule = (fn) => { timers.set(++nextTimer, fn); return nextTimer; };
const cancel = (id) => timers.delete(id);
global.requestAnimationFrame = schedule;
global.cancelAnimationFrame = cancel;
global.window = {
  HTMLIFrameElement: class {},
  setTimeout: schedule,
  clearTimeout: cancel,
};
window.window = window;
global.document = window.document = Object.assign(new EventTarget(), { nodeType: 9 });
const values = new Map();
global.localStorage = {
  getItem: (key) => values.get(key),
  setItem: (key, value) => values.set(key, value),
};

function mount(t, run) {
  const root = createRoot(Object.assign(new EventTarget(), {
    nodeType: 1, ownerDocument: document, tagName: "DIV", firstChild: null, textContent: "",
  }));
  function Hook(props) { run(props); return null; }
  t.after(() => {
    act(() => root.unmount());
    values.clear();
    timers.clear();
  });
  return (props) => act(() => { root.render(React.createElement(Hook, props)); });
}

function scrollArea(anchorIds) {
  const area = new EventTarget();
  area.scrollTop = 0;
  area.getBoundingClientRect = () => ({ top: 0 });
  area.scroll = (top) => { area.scrollTop = top; area.dispatchEvent(new Event("scroll")); };
  const nodes = anchorIds.map((id, i) => ({
    dataset: { readAnchor: id },
    getBoundingClientRect() {
      const top = 100 * i - area.scrollTop;
      return { top, bottom: top + 100, height: 100 };
    },
  }));
  area.querySelectorAll = () => nodes;
  area.querySelector = (selector) => nodes.find(({dataset: {readAnchor: id}}) =>
    selector.includes('="' + id + '"]') ||
    (id.includes("-") && selector.includes('^="' + id.split("-")[0] + '-"]')));
  return area;
}

test("同路由 A→B→A 不会串写位置，包括滚动后 150ms 内切换", (t) => {
  const ref = { current: scrollArea(["0-1", "3-2", "8-6"]) };
  const render = mount(t, ({ doc }) => position.useReadingPosition(ref, doc, true));
  const a = storage.readingPosKey("A", "parallel-inline");
  const b = storage.readingPosKey("B", "parallel-inline");
  storage.saveReadingPos(a, { anchor: "3-2", ratio: 0.3 });
  storage.saveReadingPos(b, { anchor: "8-6", ratio: 0.8 });
  render({ doc: a });
  assert.equal(ref.current.scrollTop, 88);
  render({ doc: b });
  assert.equal(ref.current.scrollTop, 238);
  assert.deepEqual(storage.loadReadingPos(a), { anchor: "3-2", ratio: 0.3 });
  ref.current.scroll(193);
  render({ doc: a });
  assert.equal(ref.current.scrollTop, 88);
  assert.deepEqual(storage.loadReadingPos(b), { anchor: "8-6", ratio: 0.35 });
});

test("跨模式共享页码，保留各自的段内比例，重排页号从 0 开始", (t) => {
  const blocks = scrollArea(["0-3", "1-0", "2-5", "2-9"]);
  const pdf = scrollArea(["1", "2", "3"]);
  const ref = { current: blocks };
  const render = mount(t, ({ mode }) =>
    position.useReadingPosition(ref, storage.readingPosKey("sample.pdf", mode), true));
  render({ mode: "parallel-bilingual" });
  blocks.scroll(290);
  ref.current = pdf;
  render({ mode: "original_click" });
  assert.equal(pdf.scrollTop, 158);
  pdf.scroll(200);
  ref.current = blocks;
  render({ mode: "parallel-bilingual" });
  assert.equal(blocks.scrollTop, 290);
  ref.current = pdf;
  render({ mode: "original_click" });
  assert.equal(pdf.scrollTop, 200);
  pdf.scroll(58);
  ref.current = blocks;
  render({ mode: "parallel-bilingual" });
  assert.equal(blocks.scrollTop, 58);
});

test("重排预览跟随可见页，引导页从同一文献的共享页码恢复", t => {
  const root = scrollArea(["0-1", "1-3", "2-4"]);
  const old = document.querySelector;
  t.after(() => { document.querySelector = old; });
  document.querySelector = () => root;
  root.scroll(200);
  assert.equal(position.visibleReadingPage("active.pdf"), 3);
  document.querySelector = () => null;
  storage.saveReadingPos(storage.readingPosKey("active.pdf", "last-page"), {anchor: "8", ratio: 0});
  assert.equal(position.visibleReadingPage("active.pdf"), 8);
  assert.equal(position.visibleReadingPage("unread.pdf"), 1);
});

test("长文档先展示目标页，后台分批校正混合页高，坏页保留占位", async (t) => {
  const key = storage.readingPosKey("long.pdf", "original_click");
  storage.saveReadingPos(key, { anchor: "21", ratio: 0.25 });
  const calls = [];
  const pdf = {
    numPages: 50,
    async getPage(page) {
      calls.push(page);
      if (page === 2) throw Error("broken page");
      return { getViewport: () => ({ width: 600, height: 800 + page }) };
    },
  };
  let layout;
  const render = mount(t, ({ doc }) => { layout = usePdfPageBoxes(doc, key); });
  await act(async () => { render({ doc: pdf }); });
  assert.deepEqual(calls, [21]);
  assert.equal(layout.boxes.length, 50);
  assert.equal(layout.boxes[0].height, 821);
  const [id, batch] = [...timers.entries()][0];
  timers.delete(id);
  await act(async () => { await batch(); });
  assert.equal(calls.length, 9);
  assert.equal(layout.boxes[0].height, 801);
  assert.equal(layout.boxes[1].height, 821);
  assert.equal(layout.boxes[2].height, 803);
  act(() => layout.report(45, { width: 800, height: 600 }));
  assert.equal(layout.boxes[44].height, 600);
  render({ doc: null });
  assert.equal(layout.boxes, null);
  assert.equal(timers.size, 0);
});

test("首个页框损坏不会阻塞其余页", async (t) => {
  let boxes;
  const pdf = { numPages: 5, getPage: async () => { throw Error("broken page"); } };
  const render = mount(t, () => { boxes = usePdfPageBoxes(pdf, null).boxes; });
  await act(async () => { render({}); });
  assert.equal(boxes.length, 5);
  assert.ok(boxes[0].height > 0);
});

test("滚远先保留跨页选区，取消选择后再回收该页", (t) => {
  let onIntersect;
  global.IntersectionObserver = class {
    constructor(callback) { onIntersect = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  let selected = true;
  document.getSelection = () => ({
    rangeCount: 1, isCollapsed: !selected,
    getRangeAt: () => ({ intersectsNode: () => selected }),
  });
  const root = {};
  const target = { closest: () => root };
  let state;
  const render = mount(t, () => {
    state = usePageVisibility(true);
    state.holderRef.current = target;
  });
  render({});
  act(() => onIntersect([{ target, isIntersecting: true }]));
  assert.equal(state.near, true);
  act(() => onIntersect([{ target, isIntersecting: false }]));
  assert.equal(state.near, true);
  selected = false;
  act(() => { document.dispatchEvent(new Event("selectionchange")); });
  assert.equal(state.near, false);
});

test("文档加载被切走时中断任务，晚到结果不能覆盖新文档", async (t) => {
  const jobs = [];
  const pdfjs = {
    GlobalWorkerOptions: {},
    getDocument({url}) {
      let done;
      const promise = new Promise((resolve) => { done = resolve; });
      const job = { url, done, promise, destroyed: false, async destroy() { this.destroyed = true; } };
      jobs.push(job);
      return job;
    },
  };
  const { usePdfDocument } = load("hooks/usePdfDocument", {
    "pdfjs-dist": pdfjs,
    "pdfjs-dist/build/pdf.worker.min.mjs?url": { default: "worker" },
    "../lib/bridge": { convertFileSrc: (path) => path },
  });
  let state;
  const render = mount(t, ({ file }) => { state = usePdfDocument(file); });
  render({ file: "A" });
  render({ file: "B" });
  assert.equal(jobs[0].destroyed, true);
  await act(async () => { jobs[1].done({ id: "B" }); });
  await act(async () => { jobs[0].done({ id: "A" }); });
  assert.equal(state.pdf.id, "B");
  render({ file: "A" });
  assert.equal(state.pdf, null);
  assert.equal(jobs[1].destroyed, true);
});

test("滚出预加载范围后释放画布，返回时重绘", async (t) => {
  let onIntersect;
  global.IntersectionObserver = class {
    constructor(callback) { onIntersect = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const { useLazyPage } = load("hooks/useLazyPage");
  const canvas = {};
  const target = { closest: () => ({}) };
  let count = 0;
  const report = () => {};
  const pdf = {
    async getPage() {
      return {
        rotate: 0,
        getViewport: ({scale}) => ({ width: 500 * scale, height: 800 * scale }),
        render() {
          count++;
          return { promise: Promise.resolve(), cancel() {} };
        },
      };
    },
  };
  const render = mount(t, () => {
    const state = useLazyPage({ pdf, pageNo: 1, renderW: 1048, zoom: 1, report });
    state.holderRef.current = target;
    state.canvasRef.current = state.near ? canvas : null;
  });
  render({});
  const show = async (isIntersecting) =>
    act(async () => onIntersect([{ target, isIntersecting }]));
  await show(true);
  assert.equal(canvas.width, 1000);
  await show(false);
  assert.equal(canvas.width * canvas.height, 0);
  await show(true);
  assert.equal(count, 2);
});

test("后台校正占位高度与缩放后，页内锚点仍在相同视口位置", (t) => {
  let height = 100;
  const ref = { current: scrollArea(["1", "2", "3"]) };
  for (const [i, node] of ref.current.querySelectorAll().entries()) {
    node.getBoundingClientRect = () => {
      const top = height * i - ref.current.scrollTop;
      return { top, bottom: top + height, height };
    };
  }
  const render = mount(t, ({ boxes, scale }) =>
    position.useReadingPosition(ref, "original_click::zoom", true, boxes, scale));
  render({ boxes: [], scale: 1 });
  ref.current.scroll(108);
  const boxes = [1, 2, 3];
  height = 120;
  render({ boxes, scale: 1 });
  assert.equal(ref.current.scrollTop, 138);
  height = 240;
  render({ boxes, scale: 2 });
  assert.equal(ref.current.scrollTop, 318);
});
