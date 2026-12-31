import { useRef, useState, type DragEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useUiStore } from "../stores/uiStore";
import { useBabelDocStore } from "../stores/babeldocStore";
import { useLibraryStore } from "../stores/libraryStore";
import { currentTranslationKey, startTranslation, useTranslationNotice } from "../lib/translationManager";
import { startBabeldocUpload } from "../lib/babeldocUpload";
import { droppedPdfs, ensureConfigured, pickPdfs, resolvePdf, useImportQueue } from "../lib/libraryImport";
import type { PdfSource } from "../lib/importQueue";
import ConfirmDialog from "./common/ConfirmDialog";
import LocalImportDialog from "./LocalImportDialog";

/** 添加页与文献库共享选择、校验和确认流程。单篇保留原来的自动打开行为。 */
export function useLibraryImport(
  onError: (message: string | null) => void,
  onSingle?: (isBabeldoc: boolean) => void,
  folderId?: string,
) {
  const navigate = useNavigate();
  const [isDragging, setIsDragging] = useState(false);
  const [batch, setBatch] = useState<PdfSource[]>([]);
  const [local, setLocal] = useState<PdfSource[]>([]);
  const busy = useRef(false);

  async function select(dropped?: FileList, mode = useUiStore.getState().uploadMode) {
    if (busy.current || batch.length || local.length) return;
    busy.current = true;
    try {
      const babeldoc = mode === "babeldoc";
      const files = dropped ? droppedPdfs(dropped) : await pickPdfs(!babeldoc);
      if (!files.length) return;
      onError(null);
      if (mode === "local") {
        setLocal(files);
        return;
      }
      if (files.some((f) => !/\.pdf$/i.test(f.name))) throw new Error("请选择 PDF 文件，未添加任何文件");
      ensureConfigured(babeldoc);
      const queue = useImportQueue.getState();
      if (babeldoc && files.length > 1) throw new Error("原版对照一次可添加一篇。批量翻译请选择重排版");
      if (!babeldoc && (files.length > 1 || queue.active || queue.pending.length || currentTranslationKey())) {
        await queue.restore();
        const state = useImportQueue.getState();
        if (!state.ready) throw new Error(state.storageError || "无法读取本地队列");
        setBatch(files);
        return;
      }
      if (queue.active || currentTranslationKey() || useBabelDocStore.getState().phase === "running") {
        throw new Error("已有翻译任务进行中，请完成后再添加");
      }
      const { path, name } = await resolvePdf(files[0]);
      if (currentTranslationKey() || useBabelDocStore.getState().phase === "running") {
        throw new Error("已有翻译任务进行中，请完成后再添加");
      }
      if (babeldoc) {
        const error = await startBabeldocUpload(path, name);
        if (error) throw new Error(error);
        onSingle?.(true);
        navigate("/reader/bilingual");
      } else {
        const result = await startTranslation(path, name);
        if (!result.ok) throw new Error(result.reason);
        if (onSingle) onSingle(false);
        else navigate("/");
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  function handleDrop(e: DragEvent, localOnly = false) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    // React portal 仍然向上冒泡。精读窗内误放的文件不能交给背后的翻译入口。
    if (e.target instanceof Element && e.target.closest("dialog,[role=dialog]")) return;
    void select(e.dataTransfer.files, localOnly ? "local" : undefined);
  }

  const batchDialog = local.length ? (
    <LocalImportDialog files={local} folderId={folderId} close={success => {
      setLocal([]);
      if (success && !onSingle) navigate(folderId ? `/folder/${folderId}` : "/");
    }} />
  ) : (
    <ConfirmDialog
      open={batch.length > 0}
      title={`加入 ${batch.length} 篇文献到重排版队列？`}
      description="按顺序在后台翻译，每篇使用开始时的模型设置，可能消耗 API 额度。等待项会保存在本机，拖入的文件会暂存副本。刷新或退出后，需在文献库确认继续。"
      confirmText="加入队列"
      onConfirm={() => {
        useImportQueue.getState().add(batch);
        setBatch([]);
        if (!onSingle) navigate("/");
      }}
      onCancel={() => setBatch([])}
    >
      <ol className="mt-3 max-h-40 list-inside list-decimal overflow-auto text-sm text-slate-700 dark:text-slate-300">
        {batch.map((f, i) => <li key={i} className="truncate" title={f.name}>{f.name}</li>)}
      </ol>
    </ConfirmDialog>
  );
  return { isDragging, setIsDragging, handleBrowse: () => void select(),
    handleLocalBrowse: () => void select(undefined, "local"), handleDrop, batchDialog,
    readingLocally: !!local.length };
}

export function QueueResumeDialog({ open, close }: { open: boolean; close: () => void }) {
  const count = useImportQueue((s) => s.restored ? s.pending.length : 0);
  return (
    <ConfirmDialog
      open={open && count > 0}
      title={`继续翻译上次等待中的 ${count} 篇文献？`}
      description="将先检查后台任务，再按当前模型和语言设置依次翻译，可能消耗 API 额度。选择稍后处理，可在文献库核对和调整等待项。"
      confirmText="确认继续"
      cancelText="稍后处理"
      onConfirm={() => { close(); useImportQueue.getState().resume(); }}
      onCancel={close}
    />
  );
}

export function ImportQueuePanel() {
  const { active, pending, completed, paused, error, storageError, restored, ready, submitted, pause, resume, clear, remove, restore } = useImportQueue();
  const { message } = useTranslationNotice();
  const previousDone = useLibraryStore((s) =>
    !!submitted?.jobId && restored && s.docs.some((doc) => doc.last_completed_job === submitted.jobId),
  );
  const [confirm, setConfirm] = useState(false);
  if (!active && !pending.length && !completed && !storageError && !restored && !message) return null;
  const done = !active && !pending.length;
  const hasQueue = !done || completed > 0 || restored;
  const status = restored ? "上次的重排版队列" : done ? "队列已结束"
    : paused ? (active ? "当前篇完成后暂停" : "队列已暂停")
      : active ? "重排版队列" : "等待当前任务完成";
  return (
    <section aria-label="重排版队列" className="card mt-5 px-4 py-3 text-sm">
      {message && <p role="status" className="text-amber-700 dark:text-amber-300">{message}</p>}
      {storageError && (
        <p role="alert" className="break-words text-red-600 dark:text-red-400">
          {storageError}
          {!ready && <button className="ml-2 underline" onClick={() => void restore()}>重新读取</button>}
          {ready && done && <button className="ml-2 underline" onClick={clear}>重试清空</button>}
        </p>
      )}
      {hasQueue && <div className="flex flex-wrap items-center justify-between gap-2">
        <p aria-live="polite" className="font-medium text-slate-800 dark:text-slate-200">
          {status}
          <span className="ml-3 font-normal text-slate-500 dark:text-slate-400">
            已完成 {completed + Number(previousDone)} 篇{!done && ` · 等待 ${pending.length} 篇`}
          </span>
        </p>
        <div className="flex items-center gap-3">
          {!!pending.length && (
            <button className="font-medium text-blue-600 dark:text-blue-400" onClick={restored ? () => setConfirm(true) : paused ? resume : pause}>
              {restored ? "恢复队列" : error ? "重试并继续" : paused ? "继续队列" : "暂停队列"}
            </button>
          )}
          {(pending.length > 0 || done) && (
            <button className="text-slate-500 hover:underline dark:text-slate-400" onClick={clear}>
              {done ? "关闭" : "清空等待项"}
            </button>
          )}
        </div>
      </div>}
      {restored && (
        <p role="status" className="mt-2 text-slate-600 dark:text-slate-300">
          {submitted && (previousDone
            ? `「${submitted.name}」已完成，译文可在文献库打开。`
            : `「${submitted.name}」可能已提交，请在文献库核对进度。恢复队列不会重发这一篇。`)}
          {!!pending.length && "等待项已暂停，确认后再继续。"}
        </p>
      )}
      <QueueResumeDialog open={confirm} close={() => setConfirm(false)} />
      {active && <p className="mt-1 truncate text-slate-500 dark:text-slate-400">正在处理 {active.name}</p>}
      {error && <p role="alert" className="mt-2 break-words text-red-600 dark:text-red-400">{submitted?.name || pending[0]?.name} · {error}</p>}
      {!!pending.length && (
        <details className="mt-2 text-slate-600 dark:text-slate-300" open={!!error}>
          <summary className="cursor-pointer text-xs">查看等待项</summary>
          <ol className="mt-1 max-h-40 overflow-auto">
            {pending.map((item, index) => (
              <li key={index} className="flex items-center justify-between gap-3 py-1">
                <span className="truncate" title={item.name}>{index + 1}. {item.name}</span>
                <button className="shrink-0 text-xs hover:underline" onClick={() => remove(index)} aria-label={`移除 ${item.name}`}>移除</button>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
