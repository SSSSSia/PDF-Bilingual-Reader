import { create } from "zustand";
import { runPipeline, getPipelineStatus, listRunningTranslations, listDocs, openDoc } from "./bridge";
import { mergeProgress } from "./progress";
import { usePdfStore } from "../stores/pdfStore";
import { useSessionsStore } from "../stores/sessionsStore";
import { useLibraryStore } from "../stores/libraryStore";
import type { PipelineResult, PageResult } from "../types";

/**
 * 翻译管理器：轮询循环从 useOcr（组件闭包）迁到
 * 模块级后台任务——翻译进行中用户可自由切换/打开其他文献（会话快照交换），
 * 轮询结果写会话注册表，仅当该会话是当前活跃会话时才镜像到 pdfStore。
 *
 * 并发策略：同一时间跟踪 1 个重排版任务，批量导入由文献库队列串行启动。
 */

const POLL_INTERVAL_MS = 2500;
const STALL_NOTICE_MS = 30 * 60 * 1000;
const MAX_RECONNECT_MS = 30_000;
export const useTranslationNotice = create<{ message: string }>(() => ({ message: "" }));

function notify(message = "") {
  if (useTranslationNotice.getState().message !== message) useTranslationNotice.setState({ message });
}

/**
 * 提取阶段完成阈值：定义已下沉到 lib/constants.ts（sessionsStore 关闭
 * 自动激活也用，避免反向 import 成环），此处 re-export 保持既有引用不变。
 */
export { EXTRACT_DONE } from "./constants";

let runningKey: string | null = null;
let starting = false;

// 重新接管同一任务时，旧请求即使后来才返回也不能再写入会话。
let pollGeneration = 0;

/** 当前进行中的翻译会话 key（文献库进度卡/页签用） */
export function currentTranslationKey(): string | null {
  return runningKey;
}

/**
 * 放弃跟踪翻译任务（删除文献时调用）：轮询下轮退出、runningKey 复位；
 * 会话移除由调用方 close 完成（页签/进度卡随会话消失）。
 * 后端任务取消经 cancelPipeline 另行请求，二者失败互不阻塞。
 */
export function abandonTranslation(jobKey: string): void {
  if (runningKey !== jobKey) return;
  runningKey = null;
  pollGeneration++;
  notify();
}

export type StartResult =
  | { ok: true; key: string; sessionKey: string }
  | { ok: false; reason: string; uncertain?: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** job_id = doc_id + "_" + UUID。已有文献复用原标签，轮询和取消仍用完整任务编号。 */
function trackOpenDocument(jobId: string, filePath: string, background = false) {
  const [docId, suffix] = jobId.split("_", 2);
  const sessions = useSessionsStore.getState();
  if (!docId || !suffix || sessions.getByKey(docId)?.kind !== "doc") return;
  sessions.updateJob(docId, { id: jobId, progress: 0, status: "running" });
  if (!background && usePdfStore.getState().sessionKey !== docId) sessions.activate(docId);
  void poll(jobId, filePath, docId);
  return docId;
}

/**
 * 启动翻译并后台跟踪进度。
 * 前置：调用方已确认无进行中任务（本函数二次防御）。
 * 副作用：停靠当前活跃会话（captureActive）→ pdfStore 切换为新的翻译会话
 * （OCR 完成 pages 渐进回传，MainPage 既有 auto-navigate 体验保持不变）。
 */
export async function startTranslation(
  filePath: string,
  fileName: string,
  opts?: { background?: boolean },
): Promise<StartResult> {
  if (runningKey || starting) {
    return {
      ok: false,
      reason: "已有翻译任务进行中，请等待完成后再添加新任务",
    };
  }
  starting = true;
  let start: PipelineResult;
  try {
    const startStr = (await runPipeline(filePath, fileName)) as string;
    start = JSON.parse(startStr) as PipelineResult;
  } catch (e) {
    // 浏览器桥接已经收到明确的非 2xx 响应，保留可操作的失败原因。
    if (e instanceof Error && e.message.startsWith("后端请求失败:")) {
      return { ok: false, reason: e.message };
    }
    // 连接在启动响应前断开时，后台可能已接到请求，不能把它重新放回等待项。
    return { ok: false, uncertain: true, reason: "无法确认任务是否已启动，请先检查文献库和后台进度。" };
  } finally {
    starting = false;
  }
  if (start.status === "failed") {
    return { ok: false, reason: start.error ?? "流水线启动失败" };
  }
  if (!start.job_id) {
    // FastAPI 错误体（{"detail": "..."}）：Rust 转发层对非 2xx 也原样
    // 回传响应体，需在此显式识别，否则用户只能看到泛化的 job_id 提示
    if (start.detail) {
      return { ok: false, reason: start.detail };
    }
    return { ok: false, uncertain: true, reason: "后端未返回 job_id，无法跟踪处理进度" };
  }

  const sessions = useSessionsStore.getState();
  const libPath = start.file_path || filePath;
  const key = start.job_id;
  runningKey = key;
  const docId = trackOpenDocument(key, libPath, opts?.background);
  if (docId) return { ok: true, key, sessionKey: docId };
  if (!opts?.background) {
    sessions.captureActive();
    // 请求成功后才换入新会话，启动失败不清空正在阅读的文章。
    usePdfStore.setState({
      file: { name: fileName, size: 0, type: "application/pdf", path: libPath } as unknown as File,
      filePath: libPath, sessionKey: key, isLoading: true, progress: 0,
      currentPage: 0, pages: [], result: null, error: null,
    });
  }
  sessions.register({
    key,
    title: fileName.replace(/\.pdf$/i, ""),
    kind: "job",
    snapshot: {
      filePath: libPath,
      fileName,
      pages: [],
      currentPage: 0,
      result: null,
      error: null,
    },
    job: { id: key, progress: 0, status: "running" },
  });
  void poll(key, libPath);
  return { ok: true, key, sessionKey: key };
}

/**
 * 重接管仍在运行的翻译任务：F5 整页重载后前端 job_id 丢失，
 * 由 App 启动时的 running 列表发现后调用。复用 poll 循环；会话注册表在
 * 刷新后已清空，此处重新注册（镜像语义与 startTranslation 一致）。
 * 约束：不改 run_pipeline 幂等逻辑——后端 job 一直在跑，接管只是"续看"。
 */
export function attach(
  jobId: string,
  filePath: string,
  title?: string,
): { ok: true } | { ok: false; reason: string } {
  if (runningKey || starting) {
    return { ok: false, reason: "已有翻译任务进行中，无法重复接管" };
  }
  runningKey = jobId;
  if (trackOpenDocument(jobId, filePath)) return { ok: true };
  const sessions = useSessionsStore.getState();
  const pdf = usePdfStore.getState();

  sessions.captureActive(); // F5 后无活跃会话，此为 no-op

  pdf.setLoading(true);
  pdf.setProgress(0);
  pdf.setError(null);
  pdf.setResult(null);
  pdf.setPages([]); // 首次 poll 的 diff 会因结构变化整表灌入后端已有 pages
  const fileName = (title || filePath.split(/[\\/]/).pop() || filePath).replace(
    /\.pdf$/i,
    "",
  );
  pdf.setFile({
    name: `${fileName}.pdf`,
    size: 0,
    type: "application/pdf",
    path: filePath,
  } as any);
  pdf.setFilePath(filePath);
  pdf.setSessionKey(jobId);

  sessions.register({
    key: jobId,
    title: fileName,
    kind: "job",
    snapshot: {
      filePath,
      fileName,
      pages: [],
      currentPage: 0,
      result: null,
      error: null,
    },
    job: { id: jobId, progress: 0, status: "running" },
  });
  void poll(jobId, filePath);
  return { ok: true };
}

/** 任务记录可能已因后端重启或 TTL 消失。只认相同任务写入的版本，不能拿早前译文冒充成功。 */
async function recoverCompleted(key: string): Promise<PipelineResult | null> {
  const { docs } = await listDocs();
  const doc = docs.find((d) => d.last_completed_job === key && d.status === "done");
  if (!doc) return null;
  const { pages } = await openDoc(doc.doc_id, doc.active_version);
  return { job_id: key, pages, active_version: doc.active_version, status: "done", progress: 100 };
}

/** 限制单次状态查询的等待时间，不限制后端处理整篇论文的时间。 */
async function statusRead<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("进度查询超时")), 45_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** 后台轮询：断线时保留会话及已读页，恢复只发查询，不重新提交翻译。 */
async function poll(key: string, filePath: string, sessionKey = key): Promise<void> {
  const generation = ++pollGeneration;
  let lastChange = Date.now();
  let lastProgress = 0;
  let revision = 0;
  let pages: PageResult[] = [];
  let errorCount = 0;
  notify();

  while (generation === pollGeneration) {
    let status: PipelineResult;
    try {
      const statusStr = await statusRead(getPipelineStatus(key, revision));
      if (generation !== pollGeneration) return;
      status = JSON.parse(statusStr) as PipelineResult;
      if (!["running", "failed", "done", "unknown"].includes(status.status) || status.job_id !== key) {
        throw new Error("进度响应与任务不匹配");
      }
      if (status.status === "unknown") {
        const running = await statusRead(listRunningTranslations());
        if (generation !== pollGeneration) return;
        if (running.some((job) => job.job_id === key)) throw new Error("等待任务进度同步");
        const completed = await statusRead(recoverCompleted(key));
        if (generation !== pollGeneration) return;
        if (!completed) {
          fail(key, "后台已无此任务，未发现对应的完成记录。请检查文献库，尚未重新提交。", sessionKey);
          return;
        }
        status = completed;
      }
      errorCount = 0;
    } catch {
      if (generation !== pollGeneration) return;
      errorCount += 1;
      revision = 0;
      // 状态列表只含正在执行的任务。查不到也可能刚完成，必须继续核对原任务 ID。
      notify("暂时无法获取翻译进度，正在重新连接。已保留当前内容，不会重新提交。");
      if (errorCount >= 3) {
        const running = await statusRead(listRunningTranslations()).catch(() => []);
        if (generation !== pollGeneration) return;
        const match = running.find((job) => job.job_id === key);
        if (match) {
          notify(`后台仍在翻译（${Math.round(match.progress)}%），正在恢复阅读内容。`);
        }
      }
      await sleep(Math.min(MAX_RECONNECT_MS, POLL_INTERVAL_MS * 2 ** (errorCount - 1)));
      continue;
    }

    const progress = Math.min(100, status.progress ?? 0);
    if (progress !== lastProgress || revision !== (status.revision ?? 0)) {
      lastChange = Date.now();
      lastProgress = progress;
    }
    const stalled = status.status === "running" && Date.now() - lastChange >= STALL_NOTICE_MS;
    notify(stalled ? "后台任务仍在运行，已超过 30 分钟没有新进度，将继续跟踪。" : "");
    const sessions = useSessionsStore.getState();
    if (status.status === "running") {
      sessions.updateJob(sessionKey, { id: key, progress, status: "running" });
    }

    // 首次、断线或结构变化回传全量，其余响应只包含发生变化的块。
    const previous = pages;
    pages = mergeProgress(pages, status);
    revision = status.revision ?? 0;
    // 仅新建翻译会话渐进展示。补跑保留原文和当前版本，成功后一次换入。
    if (sessionKey === key) {
      if (pages !== previous) sessions.updateSnapshot(key, { pages });
      const active = usePdfStore.getState();
      if (active.sessionKey === key) {
        if (pages !== previous) active.setPages(pages);
        if (progress !== active.progress) active.setProgress(progress);
      }
    }
    status = { ...status, pages, patches: undefined };

    if (status.status === "done") {
      const snapshot = { pages, result: status, error: null };
      sessions.updateJob(sessionKey, { id: key, progress: 100, status: "done" }, snapshot);
      if (usePdfStore.getState().sessionKey === sessionKey) {
        usePdfStore.setState({ ...snapshot, progress: 100, isLoading: false });
      }
      await refreshLibrary(filePath, sessionKey === key ? key : undefined);
      if (generation === pollGeneration) runningKey = null;
      return;
    }
    if (status.status === "failed") {
      fail(key, status.error ?? "处理失败，请重试", sessionKey);
      void useLibraryStore.getState().fetchAll().catch(() => {});
      return;
    }

    await sleep(stalled ? 10_000 : POLL_INTERVAL_MS);
  }
}

function fail(key: string, message: string, sessionKey: string): void {
  notify();
  const sessions = useSessionsStore.getState();
  const prev = sessions.getByKey(sessionKey)?.job?.progress ?? 0;
  sessions.updateJob(sessionKey, { id: key, progress: prev, status: "failed", error: message },
    sessionKey === key ? { error: message } : undefined);
  runningKey = null;
  if (sessionKey !== key) return;
  const pdf = usePdfStore.getState();
  if (pdf.sessionKey === key) {
    pdf.setError(message);
    pdf.setLoading(false);
  }
}

/** 翻译完成后：刷新文献库列表；会话 key 从 job_id 对齐到 doc_id（与文献库一致） */
async function refreshLibrary(filePath: string, key?: string): Promise<void> {
  try {
    await statusRead(useLibraryStore.getState().fetchAll());
    if (!key) return;
    const doc = useLibraryStore
      .getState()
      .docs.find((d) => d.file_path === filePath);
    if (doc) {
      useSessionsStore.getState().rekey(key, doc.doc_id, doc.title);
    }
  } catch {
    /* 刷新失败不影响翻译结果（文献库下次进入会重新拉取） */
  }
}
