const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const ts = require("typescript");

function load(file, deps={}, globals={}) {
  const src = readFileSync(join(__dirname, "..", "src", file + ".ts"), "utf8");
  const {outputText} = ts.transpileModule(src, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  });
  const api = {};
  new Function("exports","require",...Object.keys(globals),outputText)(api, id => deps[id] ?? require(id), ...Object.values(globals));
  return api;
}

test("旧排版 PDF 仅允许明确选择后打开，切换配置后不能继续命中", async () => {
  const {useBabelDocStore: store} = load("stores/babeldocStore", {
    "../lib/bridge": { checkBabeldocCached: async () => ({
      cached:false, dual_path:"", alternate_path:"old.dual.pdf",
    }) },
  });
  assert.equal(await store.getState().probeCached("doc.pdf"), false);
  assert.equal(store.getState().dualPath, "");
  assert.equal(store.getState().alternatePath, "old.dual.pdf");
  store.getState().openAlternate("wrong.pdf");
  assert.equal(store.getState().dualPath, "");
  store.getState().openAlternate("doc.pdf");
  assert.equal(store.getState().dualPath, "old.dual.pdf");
  store.getState().invalidate();
  assert.equal(store.getState().dualPath, "");
  assert.equal(store.getState().phase, "idle");
});

test("迟到的旧缓存探测不能覆盖新文献或已开始的任务", async () => {
  let done;
  const old = new Promise(resolve => {done=resolve;});
  const {useBabelDocStore: store} = load("stores/babeldocStore", {
    "../lib/bridge": {checkBabeldocCached: path => path === "a"
      ? old : Promise.resolve({cached:true,dual_path:"b.dual.pdf"})},
  });
  const first = store.getState().probeCached("a");
  await store.getState().probeCached("b");
  done({cached:true,dual_path:"a.dual.pdf"});
  await first;
  assert.equal(store.getState().dualPath, "b.dual.pdf");
  store.setState({phase:"running",filePath:"c",jobId:"active"});
  await store.getState().probeCached("b");
  assert.equal(store.getState().jobId, "active");
});

test("用量估算分别计价，未填单价不能被当成免费", () => {
  const { estimateCost } = load("lib/usage");
  const row = {input:800000, output:50000};
  assert.equal(estimateCost(row, "2", "8"), 2);
  assert.equal(estimateCost(row, "0", "0"), 0);
  assert.equal(estimateCost(row, "", "8"), null);
  assert.equal(estimateCost(row, "1", "-1"), null);
  assert.equal(estimateCost(row, "bad", "1"), null);
});

test("对照任务短暂断线继续等待，不能重叠查询或让旧回复回退进度", async () => {
  let resolve, calls = 0;
  const {useBabelDocStore: store} = load("stores/babeldocStore", {
    "../lib/bridge": {getBabeldocStatus: async () => {
      calls++;
      if (calls === 1) throw new Error("offline");
      return new Promise(done => { resolve = done; });
    }},
  });
  store.setState({phase:"running", filePath:"doc.pdf", jobId:"active", progress:50});
  await store.getState()._poll();
  assert.equal(store.getState().phase, "running");
  assert.match(store.getState().stage, /重连/);
  const polling = store.getState()._poll();
  void store.getState()._poll();
  assert.equal(calls, 2);
  resolve({status:"done",dual_path:"right.pdf"});
  await polling;
  assert.equal(store.getState().dualPath, "right.pdf");
});

test("桌面文献库操作取消时不写入，忙碌时拒绝，恢复仅提交选定路径", async () => {
  const calls = [];
  const paths = ["D:/备份.zip", null, "D:/备份.zip", "D:/空目录"];
  let running = [];
  const bridge = load("lib/bridge", {
    "@tauri-apps/api/core": {invoke: async (name, args) => { calls.push([name, args]); return "完成"; }},
    "@tauri-apps/plugin-dialog": {open: async () => paths.shift(), save: async () => "D:/新备份.zip"},
  }, {
    window: { __TAURI_INTERNALS__: {} },
    fetch: async url => ({ok:true, json: async () => url.includes("pipeline") ? running : []}),
  });
  assert.equal(await bridge.manageLibrary("restore", () => false), null);
  await assert.rejects(bridge.manageLibrary("cleanup", () => true), /任务完成/);
  running = [{job_id:"running"}];
  await assert.rejects(bridge.manageLibrary("backup", () => false), /任务完成/);
  assert.equal(calls.length, 0);
  running = [];
  await bridge.manageLibrary("restore", () => false);
  await bridge.manageLibrary("backup", () => false);
  await bridge.manageLibrary("cleanup", () => false);
  assert.deepEqual(calls, [
    ["library_maintenance", {action:"restore", archive:"D:/备份.zip", destination:"D:/空目录"}],
    ["library_maintenance", {action:"backup", archive:"D:/新备份.zip", destination:null}],
    ["library_maintenance", {action:"cleanup", archive:null, destination:null}],
  ]);
});

test("进度查询只将明确的 404 视为任务丢失", async () => {
  let status = 503;
  const bridge = load("lib/bridge", {
    "@tauri-apps/api/core": {}, "@tauri-apps/plugin-dialog": {},
  }, {fetch: async () => ({ok:false,status,json:async () => ({detail: status === 404 ? "任务不存在" : "端口 4040 忙"})})});
  await assert.rejects(bridge.getBabeldocStatus("job"), /4040/);
  status = 404;
  assert.equal(await bridge.getBabeldocStatus("job"), null);
});
