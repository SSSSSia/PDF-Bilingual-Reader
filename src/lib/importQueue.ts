import { create } from "zustand";

export type PdfSource = { name: string; path: string } | { name: string; file: File };

export interface QueueSnapshot {
  pending: PdfSource[];
  // 后端可能已收到启动请求。即使还没拿到 jobId，重启也不可把它当作等待项。
  submitted: { name: string; jobId?: string } | null;
  completed: number;
}

export interface QueueStorage {
  read: () => Promise<QueueSnapshot | undefined>;
  write: (snapshot: QueueSnapshot) => Promise<void>;
}

export class UnconfirmedSubmission extends Error {}

interface QueueState extends QueueSnapshot {
  active: PdfSource | null;
  paused: boolean;
  error: string | null;
  storageError: string | null;
  ready: boolean;
  restored: boolean;
  restore: () => Promise<void>;
  add: (items: PdfSource[]) => void;
  pause: () => void;
  resume: () => void;
  remove: (index: number) => void;
  clear: () => void;
}

/** 串行队列。只在显式添加或恢复时启动，切路由不影响队列。
 * 失败项留在队首，避免重试产生额外调用。暂停、清空只影响尚未开始的文件。 */
export function createImportQueue(
  run: (item: PdfSource, markSubmitted: (jobId?: string) => Promise<void>) => Promise<void>,
  blocked: () => boolean = () => false,
  storage?: QueueStorage,
) {
  return create<QueueState>((set, get) => {
    let restoring: Promise<void> | undefined;
    let writes = Promise.resolve();
    function storageFailure(error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      set({ paused: true, storageError: `队列未能保存，已暂停。请检查本地存储后重试（${reason}）。` });
    }

    function persist() {
      const { pending, active, completed, submitted } = get();
      // 正在做本地预处理的文件仍属等待项。启动请求发出前，先落盘移出等待项。
      const snapshot = { pending: active && !submitted ? [active, ...pending] : pending, submitted, completed };
      const write = writes.then(() => storage?.write(snapshot));
      writes = write.then(() => set({ storageError: null }), storageFailure);
      return write;
    }

    function syncAndRun() {
      if (storage) void persist().then(drain, () => {});
      else void drain();
    }

    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    function stopWaiting() {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    async function drain() {
      const { active, paused, pending } = get();
      if (active || paused || !pending.length) return;
      // 上一篇的终态先到，文献库刷新和任务锁释放稍后完成。
      // 仅在有待处理项时检查本地状态，不额外轮询后端。
      if (blocked()) {
        if (!wakeTimer) {
          wakeTimer = setTimeout(() => {
            wakeTimer = undefined;
            void drain();
          }, 500);
        }
        return;
      }
      stopWaiting();
      const [item, ...rest] = pending;
      set({ active: item, pending: rest });
      try {
        await run(item, async (jobId) => {
          set({ submitted: { name: item.name, jobId } });
          if (!storage) return;
          // 第一次写入失败时严禁提交。第二次只是补充 ID，已运行的任务继续跟踪。
          if (jobId) await persist().catch(() => {});
          else await persist();
        });
      } catch (e) {
        if (e instanceof UnconfirmedSubmission && get().submitted) {
          // 启动请求可能在后端继续执行。保留提交标记，避免“继续队列”时再次投递。
          set({ active: null, paused: true, restored: true, error: e.message });
          return;
        }
        set((s) => ({
          active: null,
          submitted: null,
          pending: [item, ...s.pending],
          paused: true,
          error: e instanceof Error ? e.message : String(e),
        }));
        if (storage) void persist();
        return;
      }
      set((s) => ({ active: null, submitted: null, completed: s.completed + 1 }));
      syncAndRun();
    }

    return {
      pending: [],
      active: null,
      submitted: null,
      paused: false,
      completed: 0,
      error: null,
      storageError: null,
      ready: !storage,
      restored: false,
      async restore() {
        if (!storage || get().ready) return;
        if (!restoring) {
          restoring = storage.read().then((saved) => {
            if (saved && (saved.pending.length || saved.submitted)) {
              set({ ...saved, paused: true, restored: true, ready: true, storageError: null });
            } else {
              set({ ready: true, storageError: null, paused: false });
            }
          }).catch(() => {
            set({ storageError: "无法读取上次队列。请检查本地存储后重试，单篇导入仍可使用。" });
          }).finally(() => { restoring = undefined; });
        }
        await restoring;
      },
      add(items) {
        if (!items.length || !get().ready) return;
        const { pending, active, restored } = get();
        if (!pending.length && !active && !restored) set({ completed: 0, paused: false });
        set({ pending: [...pending, ...items] });
        syncAndRun();
      },
      pause() {
        stopWaiting();
        set({ paused: true });
      },
      resume() {
        if (!get().ready) return;
        set((s) => ({
          restored: false, paused: false, error: null, submitted: s.active ? s.submitted : null,
        }));
        syncAndRun();
      },
      remove(index) {
        set((s) => ({
          pending: s.pending.filter((_, i) => i !== index),
          error: index === 0 ? null : s.error,
          restored: s.restored && (!!s.submitted || s.pending.length > 1),
        }));
        if (storage) void persist();
      },
      clear() {
        stopWaiting();
        set((s) => ({
          pending: [], paused: false, error: null, restored: false,
          submitted: s.active ? s.submitted : null, completed: s.active ? s.completed : 0,
        }));
        if (storage) void persist();
      },
    };
  });
}
