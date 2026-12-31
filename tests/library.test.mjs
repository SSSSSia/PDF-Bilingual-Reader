import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

// 与 CI 使用的 Node 20 兼容，不依赖原生的 TypeScript 类型擦除。
const require = createRequire(import.meta.url);
function load(name, imports = {}, globals = {}) {
  const file = name.endsWith(".tsx") ? name : `${name}.ts`;
  const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  Function("require", "exports", ...Object.keys(globals), outputText)(
    (id) => imports[id] ?? require(id), exports, ...Object.values(globals),
  );
  return exports;
}
const { createImportQueue, UnconfirmedSubmission } = load("lib/importQueue");
const { createThumbnailCache } = load("lib/thumbnailCache");

const files = ["a", "b", "c"].map((id) => ({ name: id + ".pdf", path: id + ".pdf" }));

test("本地阅读只提交一份文件或路径，目录随请求传入，错误保留原因", async () => {
  const calls = [];
  const { importLocalPdf } = load("lib/bridge", {}, { fetch: async (url, init) => {
    assert.equal(url, "http://localhost:8000/api/library/local");
    assert.equal(init.method, "POST");
    calls.push(Object.fromEntries(init.body.entries()));
    return calls.length === 3
      ? Response.json({detail: "PDF 需要密码"}, {status: 400})
      : Response.json({doc: {status: "local"}, existing: false});
  }});
  assert.equal((await importLocalPdf(files[0], "folder")).doc.status, "local");
  const file = new File(["pdf"], "第二篇.pdf");
  await importLocalPdf({file, name: file.name});
  assert.deepEqual(calls[0], {file_path: "a.pdf", folder_id: "folder"});
  assert.deepEqual(Object.keys(calls[1]), ["file"]);
  assert.equal(calls[1].file.name, file.name);
  await assert.rejects(importLocalPdf(files[1]), /需要密码/);
});

test("本地阅读批量顺序添加，跳过非 PDF，失败继续，停止后不再处理下一篇", async () => {
  const seen = [], done = [];
  const { addLocalFiles } = load("lib/localReading", {"./bridge": {
    importLocalPdf: async (f, folder) => {
      seen.push([f.name, folder]);
      if (f === files[0]) throw Error("文件损坏");
      return {doc: {title: "库内原名"}, existing: true};
    },
  }});
  await addLocalFiles([files[0], {name:"b.txt", path:"b.txt"}, files[1], files[2]],
    "group", row => done.push(row), () => done.length === 3);
  assert.deepEqual(seen, [["a.pdf", "group"], ["b.pdf","group"]]);
  assert.equal(done.length, 3);
  assert.match(done[0].error, /文件损坏/);
  assert.match(done[1].error, /PDF/);
  assert.equal(done[2].doc.title, "库内原名");
  assert.equal(done[2].existing, true);
});

test("本地阅读可作为添加偏好，旧偏好和默认模式不变", () => {
  for (const [value, expected] of [["local","local"], ["babeldoc","babeldoc"], [null,"typeset"], ["??","typeset"]]) {
    const {useUiStore} = load("stores/uiStore", {}, {localStorage: {getItem: k => k.endsWith("uploadMode") ? value : null}});
    assert.equal(useUiStore.getState().uploadMode, expected);
  }
});

function mockTranslation(statuses, running = [], docs = []) {
  const { createStore } = require("zustand/vanilla");
  const events = [];
  let attempts = 0;
  let time = 0;
  const pdf = load("stores/pdfStore").usePdfStore;
  const sessions = load("stores/sessionsStore", {
    "./pdfStore": { usePdfStore: pdf }, "../lib/constants": { EXTRACT_DONE: 30 },
  }).useSessionsStore;
  const library = createStore(() => ({ docs, fetchAll: async () => {} }));
  const manager = load("lib/translationManager", {
    "./bridge": {
      runPipeline: async () => {
        events.push("start");
        const key = ++attempts === 1 ? "paper_job" : `paper_job_${attempts}`;
        return JSON.stringify({ job_id: key, status: "running" });
      },
      getPipelineStatus: async (key, revision) => {
        events.push(["status", revision]);
        const status = statuses.shift();
        if (status instanceof Error) throw status;
        if (!status) return new Promise(() => {});
        time += status.elapsed || 0;
        return JSON.stringify({ job_id: key, ...status });
      },
      listRunningTranslations: async () => {
        events.push("running");
        return running;
      },
      listDocs: async () => ({ docs }),
      openDoc: async () => {
        events.push("open");
        return { pages: [{ page: 9, blocks: [] }] };
      },
    },
    "./progress": load("lib/progress"),
    "./constants": { EXTRACT_DONE: 30 },
    "../stores/pdfStore": { usePdfStore: pdf },
    "../stores/sessionsStore": { useSessionsStore: sessions },
    "../stores/libraryStore": { useLibraryStore: library },
  }, {
    Date: { now: () => time },
    setTimeout(fn, delay) {
      if (delay === 45_000) return;
      time += delay;
      queueMicrotask(fn);
    },
  });
  return { events, pdf, manager, sessions };
}

test("原版对照补跑重排使用原标签，切换同名文献后只更新原文献", async () => {
  const pages = [{ page: 1, blocks: [{ block_id: 1 }] }];
  const { sessions, pdf, manager } = mockTranslation([
    { status: "running", progress: 20, pages: [{ page: 0, blocks: [] }] },
    { status: "done", progress: 100, pages },
  ], [], [{ doc_id: "paper", file_path: "paper.pdf", title: "同名" }]);
  const open = (key) => sessions.getState().register({
    key, title: "同名", reader: "babeldoc", kind: "doc",
    snapshot: { filePath: key + ".pdf", fileName: "同名.pdf", currentPage: 0, pages: [], result: null, error: null },
  });
  open("paper");
  open("pap");
  sessions.getState().activate("paper");
  const seen = [];
  sessions.subscribe(({ sessions: tabs }) => {
    assert.deepEqual(tabs.map(t => t.key), ["paper", "pap"]);
    if (tabs[0].job?.status === "running") {
      seen.push(tabs[0].job.progress);
      assert.equal(tabs[0].job.id, manager.currentTranslationKey());
      assert.equal(tabs[0].snapshot.pages.length, 0);
    }
  });
  const launch = manager.startTranslation("paper.pdf", "同名.pdf", { background: true });
  sessions.getState().activate("pap");
  await launch;
  await tick();
  assert.ok(seen.includes(20));
  assert.equal(pdf.getState().sessionKey, "pap");
  assert.deepEqual(pdf.getState().pages, []);
  assert.equal(sessions.getState().getByKey("pap").job, undefined);
  sessions.getState().activate("paper");
  assert.deepEqual(pdf.getState().pages, pages);
  assert.equal(pdf.getState().result.job_id, "paper_job");
  assert.equal(sessions.getState().getByKey("paper").reader, "babeldoc");
});

test("重排失败保留对照并允许原标签重试，完成不依赖文献库刷新", async () => {
  const pages = [{ page: 2, blocks: [] }];
  const { sessions, pdf, manager } = mockTranslation([
    { status: "failed", error: "服务暂不可用", progress: 40, pages },
    { status: "done", progress: 100, pages },
  ]);
  sessions.getState().register({
    key: "paper", title: "文章", reader: "babeldoc", kind: "doc",
    snapshot: { filePath: "paper.pdf", fileName: "文章.pdf", currentPage: 4, pages: [], result: null, error: null },
  });
  sessions.getState().activate("paper");
  const start = async () => {
    assert.ok((await manager.startTranslation("paper.pdf", "文章.pdf", { background: true })).ok);
    await tick();
    assert.equal(sessions.getState().sessions.length, 1);
    assert.equal(pdf.getState().sessionKey, "paper");
    assert.equal(manager.currentTranslationKey(), null);
    return sessions.getState().getByKey("paper");
  };
  const failed = await start();
  assert.equal(failed.job.status, "failed");
  assert.equal(failed.job.error, "服务暂不可用");
  assert.deepEqual(pdf.getState().pages, []);
  assert.equal(pdf.getState().currentPage, 4);
  const done = await start();
  assert.equal(done.job.status, "done");
  assert.notEqual(done.job.id, failed.job.id);
  assert.equal(done.job.error, undefined);
  assert.deepEqual(pdf.getState().pages, pages);
  assert.equal(pdf.getState().currentPage, 4);
});

test("重新接管重排时桌面只显示一个文献标签，切回后标签与引导卡显示同一进度", async () => {
  const { createElement } = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { events, sessions, pdf, manager } = mockTranslation([{ status: "running", progress: 24 }]);
  const api = sessions.getState();
  api.register({
    key: "paper", title: "文章", reader: "babeldoc", kind: "doc",
    snapshot: { filePath: "paper.pdf", fileName: "文章.pdf", currentPage: 2, pages: [], result: null, error: null },
  });
  api.activate("paper");
  assert.ok(manager.attach("paper_job", "paper.pdf").ok);
  await tick();
  const deps = {
    "react-router-dom": { Link: () => null, useLocation: () => ({pathname: "/reader/bilingual"}), useNavigate: () => {} },
    // SSR 默认读取 Zustand 初始快照，显式选择当前已接管的状态。
    "../../stores/pdfStore": { usePdfStore: select => select(pdf.getState()) },
    "../../stores/sessionsStore": { useSessionsStore: select => select(sessions.getState()) },
    "../../stores/uiStore": {}, "../../stores/configStore": { useConfigStore: () => ({}) },
    "../../stores/babeldocStore": { useBabelDocStore: () => ({}) },
    "../../lib/translationManager": manager,
    "../reader/ReflowPreview": { default: () => null },
  };
  const TitleBar = load("components/common/TitleBar.tsx", deps, {window: {__TAURI_INTERNALS__: {}}}).default;
  const Gate = load("components/common/BabeldocRewriteGate.tsx", deps).default;
  const title = renderToStaticMarkup(createElement(TitleBar));
  assert.equal(title.match(/role="tab"/g)?.length, 1);
  assert.match(title, /aria-selected="true"/);
  assert.match(title, /翻译中 24%/);
  api.register({
    key: "another", title: "另一篇", kind: "doc",
    snapshot: { filePath: "another.pdf", fileName: "另一篇.pdf", currentPage: 0, pages: [], result: null, error: null },
  });
  api.activate("another");
  assert.equal(api.close("another"), "paper");
  assert.equal(pdf.getState().currentPage, 2);
  assert.equal(pdf.getState().isLoading, false);
  assert.match(renderToStaticMarkup(createElement(Gate)), /24%/);
  assert.equal(events.includes("start"), false);
  manager.abandonTranslation("paper_job");
});

test("a long paper still finishes after 30 minutes with progress", async () => {
  const { pdf, manager } = mockTranslation([
    { status: "running", progress: 40, revision: 1, elapsed: 20 * 60_000 },
    { status: "running", progress: 80, revision: 2, elapsed: 20 * 60_000 },
    { status: "done", progress: 100, pages: [{ page: 0, blocks: [] }] },
  ]);
  await manager.startTranslation("paper.pdf", "paper.pdf");
  await tick();
  assert.equal(pdf.getState().error, null);
  assert.equal(pdf.getState().result?.status, "done");
});

test("reconnect checks running jobs, resynchronizes all pages and never resubmits", async () => {
  const { events, pdf, manager } = mockTranslation([
    { status: "running", progress: 35, revision: 42 },
    ...Array(4).fill(new Error("offline")),
    { status: "done", progress: 100, pages: [{ page: 3, blocks: [] }] },
  ], [{ job_id: "paper_job", file_path: "paper.pdf", progress: 75 }]);
  await manager.startTranslation("paper.pdf", "paper.pdf");
  await tick();
  assert.deepEqual(events.filter((e) => e === "start"), ["start"]);
  assert.ok(events.includes("running"));
  assert.deepEqual(events.filter(Array.isArray).at(-1), ["status", 0]);
  assert.equal(pdf.getState().error, null);
  assert.equal(pdf.getState().pages[0].page, 3);
});

test("an evicted job is restored only from its exact successful document record", async () => {
  for (const completedKey of ["paper_job", "other"]) {
    const { events, pdf, manager } = mockTranslation([{ status: "unknown" }], [], [
      { doc_id: "paper", file_path: "paper.pdf", status: "done", last_completed_job: completedKey },
    ]);
    await manager.startTranslation("paper.pdf", "paper.pdf");
    await tick();
    assert.ok(events.includes("running"));
    assert.equal(events.includes("open"), completedKey === "paper_job");
    assert.equal(pdf.getState().result?.status === "done", completedKey === "paper_job");
    assert.equal(events.filter((e) => e === "start").length, 1);
  }
});

test("on relaunch only waiting paths and files are restored, without restarting a submitted job", async () => {
  let saved;
  const storage = { read: async () => saved, write: async (value) => { saved = value; } };
  const calls = [];
  const submit = async (item, mark) => {
    await mark();
    calls.push(item.name);
    await mark("job1");
    await new Promise(() => {});
  };
  const queue = createImportQueue(submit, () => false, storage);
  await queue.getState().restore();
  const dropped = { name: "drop.pdf", file: new File(["PDF"], "drop.pdf") };
  queue.getState().add([files[0], files[1], dropped]);
  await tick();
  assert.deepEqual(calls, ["a.pdf"]);
  assert.equal(saved.submitted.jobId, "job1");
  const next = createImportQueue(submit, () => false, storage);
  await next.getState().restore();
  assert.equal(next.getState().paused, true);
  assert.equal(next.getState().restored, true);
  assert.deepEqual(next.getState().pending.map((f) => f.name), ["b.pdf", "drop.pdf"]);
  assert.equal(await next.getState().pending[1].file.text(), "PDF");
  assert.deepEqual(calls, ["a.pdf"]);
  next.getState().resume();
  await tick();
  assert.deepEqual(calls, ["a.pdf", "b.pdf"]);
});

test("failed persistence never submits a file with an outdated waiting list on disk", async () => {
  const calls = [];
  const storage = {
    read: async () => undefined,
    write: async () => { throw new Error("QuotaExceededError"); },
  };
  const queue = createImportQueue(async (item, mark) => {
    await mark();
    calls.push(item);
  }, () => false, storage);
  await queue.getState().restore();
  queue.getState().add(files);
  await tick();
  assert.deepEqual(calls, []);
  assert.equal(queue.getState().paused, true);
  assert.equal(queue.getState().pending.length, 3);
  assert.match(queue.getState().storageError, /QuotaExceededError/);
});

test("a lost launch response is not added back to the waiting list after a restart", async () => {
  let saved;
  const storage = { read: async () => saved, write: async (value) => { saved = value; } };
  const attempts = [];
  const run = async (item, mark) => {
    await mark();
    attempts.push(item.name);
    if (item === files[0]) throw new UnconfirmedSubmission("lost response");
    await mark("complete");
  };
  const queue = createImportQueue(run, () => false, storage);
  await queue.getState().restore();
  queue.getState().add(files);
  await tick();
  assert.equal(queue.getState().restored, true);
  assert.equal(saved.submitted.name, "a.pdf");
  const other = createImportQueue(run, () => false, storage);
  await other.getState().restore();
  other.getState().remove(1);
  await tick();
  assert.deepEqual(saved.pending, [files[1]]);
  other.getState().resume();
  await tick();
  assert.deepEqual(attempts, ["a.pdf", "b.pdf"]);
  assert.equal(saved.submitted, null);
  assert.deepEqual(saved.pending, []);
});

test("disabling persistence while marking a submission prevents the POST", async () => {
  const attempts = [];
  const queue = createImportQueue(async (item, mark) => {
    await mark();
    attempts.push(item.name);
  }, () => false, {
    read: async () => undefined,
    write: async (saved) => { if (saved.submitted) throw new Error("storage offline"); },
  });
  await queue.getState().restore();
  queue.getState().add(files);
  await tick();
  assert.deepEqual(attempts, []);
  assert.deepEqual(queue.getState().pending, files);
  assert.match(queue.getState().error, /storage offline/);
});

test("a stale second window cannot replace the first window's queue or restore cleared entries", async () => {
  // 仅替换 IndexedDB 事件循环，使用实际 queueStorage 的版本核对和读写逻辑。
  const rows = new Map();
  const db = {
    transaction() {
      let aborted = false;
      const callbacks = [];
      const store = {
        get(key) {
          const req = { result: rows.get(key) };
          callbacks.push(() => req.onsuccess?.());
          return req;
        },
        put(value, key) { rows.set(key, value); },
        delete(key) { rows.delete(key); },
      };
      const tx = {
        objectStore: () => store,
        abort() { aborted = true; },
      };
      queueMicrotask(() => {
        for (const fn of callbacks) fn();
        if (aborted) tx.onabort();
        else tx.oncomplete();
      });
      return tx;
    },
    close() {},
  };
  const indexedDB = { open: () => {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  const { queueStorage } = load("lib/queueStorage", {}, { indexedDB });
  const first = queueStorage();
  const stale = queueStorage();
  await first.read();
  await stale.read();
  const saved = { pending: files, submitted: null, completed: 0 };
  await first.write(saved);
  await assert.rejects(() => stale.write(saved), /其他窗口/);
  assert.deepEqual(await queueStorage().read(), saved);
  await first.write({ ...saved, pending: [] });
  assert.equal(await queueStorage().read(), undefined);
});

test("batch import waits for each job, preserves pause and permits removing a waiting file", async () => {
  const started = [];
  let finish;
  const queue = createImportQueue((file) => new Promise((resolve) => {
    started.push(file.name);
    finish = resolve;
  }));
  const { add, pause, resume, remove } = queue.getState();
  assert.equal(started.length, 0);
  add(files.slice(0, 2));
  add(files.slice(2));
  resume();
  assert.deepEqual(started, ["a.pdf"]);
  pause();
  finish();
  await tick();
  assert.equal(queue.getState().active, null);
  assert.equal(queue.getState().pending.length, 2);
  remove(0);
  resume();
  assert.deepEqual(started, ["a.pdf", "c.pdf"]);
  finish();
  await tick();
  assert.equal(queue.getState().completed, 2);
});

test("a failed PDF stays at the head until explicit retry, even after another file is added", async () => {
  const attempts = [];
  const queue = createImportQueue(async (file) => {
    attempts.push(file.name);
    if (attempts.length === 1) throw new Error("offline");
  });
  queue.getState().add(files.slice(0, 2));
  await tick();
  queue.getState().add(files.slice(2));
  assert.equal(queue.getState().error, "offline");
  assert.equal(queue.getState().paused, true);
  assert.equal(queue.getState().pending[0].name, "a.pdf");
  assert.equal(attempts.length, 1);
  queue.getState().resume();
  await tick();
  assert.deepEqual(attempts, ["a.pdf", "a.pdf", "b.pdf", "c.pdf"]);
  assert.equal(queue.getState().error, null);
  assert.equal(queue.getState().completed, 3);
});

test("other running jobs block the queue, and a cleared or paused queue stays idle", async () => {
  let busy = true;
  const started = [];
  const queue = createImportQueue(async (file) => { started.push(file); }, () => busy);
  const { add, pause, clear } = queue.getState();
  add(files);
  assert.equal(queue.getState().active, null);
  pause();
  busy = false;
  await tick();
  assert.equal(started.length, 0);
  clear();
  await tick();
  assert.equal(started.length, 0);
  add(files);
  clear();
  await tick();
  assert.deepEqual(started, [files[0]]);
});

test("queue waits until the previous job has finished refreshing its session", async () => {
  let busy = false;
  const started = [];
  const queue = createImportQueue(async (item) => {
    started.push(item);
    busy = true;
  }, () => busy);
  queue.getState().add(files.slice(0, 2));
  await tick();
  assert.deepEqual(started, [files[0]]);
  busy = false;
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(started, files.slice(0, 2));
});

test("thumbnail cache shares work by content and size, evicts least recently used, retries failures", async () => {
  const renders = [];
  const load = createThumbnailCache(async (path, size) => {
    renders.push([path, size]);
    return path === "missing" ? null : "image:" + path;
  }, 2);
  const a = load("a", "path1", 360);
  const b = load("a", "path2", 360);
  assert.equal(a, b);
  assert.equal(await b, "image:path1");
  await load("a", "path1", 240);
  await load("a", "changed", 360);
  await load("b", "path3", 360);
  await load("a", "changed", 360);
  await load("a", "path1", 240);
  assert.deepEqual(renders, [["path1", 360], ["path1", 240], ["path3", 360], ["path1", 240]]);
  assert.equal(await load("c", "missing", 360), null);
  assert.equal(await load("c", "restored", 360), "image:restored");
});

test("the all-documents grid only renders nearby cards and releases off-screen images", async (t) => {
  let notify;
  let cleanup;
  let thumbs;
  const rendered = [];
  const observer = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class {
    constructor(fn) { notify = fn; }
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    cleanup?.();
    globalThis.IntersectionObserver = observer;
  });
  const { useDocThumbnails } = load("hooks/useDocThumbnails", {
    react: {
      useState: (initial) => [initial, (patch) => {
        thumbs = typeof patch === "function" ? patch(thumbs) : patch;
      }],
      useEffect: (fn) => { cleanup = fn(); },
    },
    "../lib/pdfThumb": { getThumbnail: async (hash) => {
      rendered.push(hash);
      return "data:" + hash;
    } },
  });
  const docs = Array.from({ length: 500 }, (_, i) => ({
    doc_id: String(i), pdf_hash: String(i), file_exists: i !== 42, file_path: i + ".pdf",
  }));
  const children = docs.map((doc) => ({ dataset: { docId: doc.doc_id } }));
  useDocThumbnails(docs, { current: { children } }, true);
  assert.deepEqual(rendered, []);
  notify([41, 42, 43].map((id) => ({ target: children[id], isIntersecting: true })));
  await tick();
  assert.deepEqual(rendered, ["41", "43"]);
  notify([{ target: children[41], isIntersecting: false }]);
  assert.deepEqual(thumbs, { 43: "data:43" });
});

test("desktop multi-selection and dropped files share one queue with deferred uploads", async () => {
  const { createStore } = require("zustand/vanilla");
  const sessions = createStore(() => ({ getByKey: () => ({ job: { status: "running" } }) }));
  const calls = [];
  const config = { translate: {api_key: "fake"}, ocr: {api_key: ""} };
  const { pickPdfs, droppedPdfs, useImportQueue, ensureConfigured } = load("lib/libraryImport", {
    "@tauri-apps/plugin-dialog": { open: async ({ multiple }) => {
      assert.equal(multiple, true);
      return ["D:\\papers\\a.pdf", "D:/papers/b.pdf"];
    } },
    "./bridge": {
      isTauri: () => true,
      listRunningExports: async () => [],
      listRunningTranslations: async () => [],
      uploadFile: async ({ name }) => {
        calls.push("upload " + name);
        return { name, path: "copied.pdf" };
      },
    },
    "./translationManager": {
      currentTranslationKey: () => null,
      startTranslation: async (path, name, options) => {
        assert.equal(options.background, true);
        calls.push("start " + name);
        const sessionKey = name.replace(/\.pdf$/, "");
        sessions.setState({ getByKey: key => key === sessionKey ? { job: { status: "running" } } : undefined });
        return { ok: true, key: path, sessionKey };
      },
    },
    "../stores/sessionsStore": { useSessionsStore: sessions },
    "../stores/babeldocStore": { useBabelDocStore: createStore(() => ({ phase: "idle" })) },
    "../stores/configStore": { useConfigStore: createStore(() => ({ configLoaded: true, config })) },
    "./importQueue": { createImportQueue },
    "./queueStorage": { queueStorage: () => undefined },
  });
  assert.doesNotThrow(() => ensureConfigured(true));
  assert.throws(() => ensureConfigured(), /OCR/);
  config.ocr.api_key = "fake";
  const selected = await pickPdfs(true);
  assert.deepEqual(selected.map((s) => s.name), ["a.pdf", "b.pdf"]);
  const dropped = droppedPdfs([{ name: "c.pdf" }]);
  assert.deepEqual(calls, []);
  useImportQueue.getState().add([selected[0], ...dropped]);
  await tick();
  assert.deepEqual(calls, ["start a.pdf"]);
  sessions.setState({ getByKey: () => ({ job: { status: "done" } }) });
  await tick();
  assert.deepEqual(calls, ["start a.pdf", "upload c.pdf", "start c.pdf"]);
  sessions.setState({ getByKey: () => ({ job: { status: "failed" }, snapshot: { error: "test" } }) });
  await tick();
  assert.equal(useImportQueue.getState().error, "test");
  assert.equal(useImportQueue.getState().completed, 1);
});
