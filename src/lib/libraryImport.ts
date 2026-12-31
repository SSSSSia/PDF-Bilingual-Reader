import { open as tauriOpen } from "@tauri-apps/plugin-dialog";
import { isTauri, listRunningExports, listRunningTranslations, uploadFile } from "./bridge";
import { currentTranslationKey, startTranslation } from "./translationManager";
import { useSessionsStore } from "../stores/sessionsStore";
import { useBabelDocStore } from "../stores/babeldocStore";
import { useConfigStore } from "../stores/configStore";
import { createImportQueue, UnconfirmedSubmission, type PdfSource } from "./importQueue";
import { queueStorage } from "./queueStorage";

export function droppedPdfs(files: FileList): PdfSource[] {
  return Array.from(files, (file) => ({ name: file.name, file }));
}

/** 只选取文件。浏览器文件到队首才上传，取消确认不会留下孤立副本。 */
export async function pickPdfs(multiple: boolean): Promise<PdfSource[]> {
  if (isTauri()) {
    const selected = await tauriOpen({
      title: "选择 PDF 文件",
      filters: [{ name: "PDF", extensions: ["pdf"] }],
      multiple,
    });
    if (!selected) return [];
    return (Array.isArray(selected) ? selected : [selected]).map((path) => ({
      path, name: path.split(/[\\/]/).pop() || path,
    }));
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf,.pdf";
    input.multiple = multiple;
    input.hidden = true;
    document.body.appendChild(input);
    input.onchange = input.oncancel = () => {
      resolve(input.files ? droppedPdfs(input.files) : []);
      input.remove();
    };
    input.click();
  });
}

export async function resolvePdf(item: PdfSource) {
  return "file" in item ? uploadFile(item.file) : item;
}

export function ensureConfigured(babeldoc = false) {
  const { configLoaded, config } = useConfigStore.getState();
  if (!configLoaded) throw new Error("配置仍在加载，请稍后再试");
  if (!config?.translate?.api_key?.trim()) throw new Error("请先在设置中配置翻译 API Key，再添加文章");
  if (!babeldoc && !config?.ocr?.api_key?.trim()) throw new Error("重排版还需要在设置中配置 OCR API Key");
}

/** 复用现有轮询，不为队列再请求一份全量进度。失败信息在状态之后写入快照。 */
function waitUntilFinished(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    function check() {
      const session = useSessionsStore.getState().getByKey(key);
      if (session?.job?.status === "running") return;
      unsubscribe();
      if (session?.job?.status === "done") resolve();
      else if (!session) reject(new Error("当前任务已取消"));
      else reject(new Error(session.job?.error || session.snapshot.error || "翻译失败"));
    }
    const unsubscribe = useSessionsStore.subscribe(() => queueMicrotask(check));
    check();
  });
}

function occupied() {
  return !!currentTranslationKey() || useBabelDocStore.getState().phase === "running";
}

export const useImportQueue = createImportQueue(async (item, markSubmitted) => {
  ensureConfigured();
  // 后端可在刷新后继续运行。尤其是上次轮询超时后重试，避免重叠发起付费任务。
  const [running, exports] = await Promise.all([listRunningTranslations(), listRunningExports()]);
  if (running.length || exports.length) throw new Error("已有任务进行中，请完成后继续队列");
  const { path, name } = await resolvePdf(item);
  if (occupied()) throw new Error("已有任务进行中，请完成后继续队列");
  await markSubmitted();
  if (occupied()) throw new Error("已有任务进行中，请完成后继续队列");
  const result = await startTranslation(path, name, { background: true });
  if (!result.ok) {
    if (result.uncertain) throw new UnconfirmedSubmission(result.reason);
    throw new Error(result.reason);
  }
  // 立即订阅，避免命中缓存的任务在写入任务 ID 期间已经完成并换成文献 ID。
  await Promise.all([waitUntilFinished(result.sessionKey), markSubmitted(result.key)]);
}, occupied, queueStorage());
