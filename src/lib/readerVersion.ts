import { createContext } from "react";
import { useLibraryStore } from "../stores/libraryStore";
import { usePdfStore } from "../stores/pdfStore";
import { useConfigStore } from "../stores/configStore";
import { useSessionsStore } from "../stores/sessionsStore";
import { translateBlock } from "./bridge";
import { mergeProgress } from "./progress";
import type { AppConfig, TextBlock, TranslationVersion } from "../types";

const pending = new Map<string, { original: string; request: Promise<boolean> }>();

/** 整个工作区只订阅一次配置与当前版本，段落按钮共享同一份可用性判断。 */
export function readerAccess(
  config: AppConfig | null,
  version: TranslationVersion | undefined,
  isLoading: boolean,
  filePath: string | null,
) {
  const loading = isLoading ? "全文翻译进行中，请稍后再试" : "";
  const readOnly = !version?.service_id
    ? "旧版译文未记录服务来源，当前只读。可从文献库重新翻译。"
    : "";
  const translate = config?.translate;
  const translationIssue = !translate?.api_key?.trim()
    ? "离线阅读。已保存的译文仍可查看，补译需要在设置中填写翻译 API Key。"
    : loading || readOnly || (version?.compatible === false || version?.model !== translate.model
      ? "当前翻译服务或模型与阅读版本不同。请切回原配置，或从文献库重新翻译。"
      : "");
  const recognitionIssue = !config?.ocr?.api_key?.trim()
    ? "公式识别需要在设置中填写 OCR API Key。"
    : loading || readOnly || (!filePath ? "缺少源 PDF，无法识别公式。" : "");
  return { translationIssue, recognitionIssue, filePath };
}

export const ReaderAccessContext = createContext(readerAccess(null, undefined, false, null));

/** 确认补译后可能换过设置，多段任务的每次请求都重新检查。 */
export function currentReaderAccess() {
  const { isLoading, filePath } = usePdfStore.getState();
  return readerAccess(useConfigStore.getState().config, currentVersion().version, isLoading, filePath);
}

export function currentVersion() {
  const { sessionKey, result } = usePdfStore.getState();
  const id = sessionKey?.split("_")[0];
  const doc = useLibraryStore.getState().docs.find(d => d.doc_id === id);
  // 文献库的最新版本可能来自另一个任务，始终使用这份正文打开时的版本。
  const selected = result?.active_version;
  return { id, selected, version: doc?.translation_versions?.find(v => v.id === selected) };
}

/** 在请求发出前固定文献和版本。异步返回时不能把译文贴到另一个页签。 */
export function translationTarget() {
  const { sessionKey } = usePdfStore.getState();
  const { id, selected, version } = currentVersion();
  const cfg = useConfigStore.getState().config?.translate;
  const isCurrent = () => sessionKey === usePdfStore.getState().sessionKey &&
    selected === currentVersion().selected;
  async function send(b: TextBlock, original: string) {
    const text = await translateBlock(original, version?.source_language ?? cfg?.source_language ?? "en",
      version?.target_language ?? cfg?.target_language ?? "zh",
      id && selected ? {doc_id:id, version_id:selected, page:b.page, block_id:b.block_id} : undefined);
    if (text !== null && !text.trim()) throw new Error("服务没有返回译文");
    const active = isCurrent();
    if (!active && sessionKey === usePdfStore.getState().sessionKey) return false;
    const sessions = useSessionsStore.getState();
    const state = active ? usePdfStore.getState() : sessionKey && sessions.getByKey(sessionKey)?.snapshot;
    if (!state || state.result?.active_version !== selected) return false;
    const current = state.pages.find(p => p.page === b.page)?.blocks.find(x => x.block_id === b.block_id);
    if (!current || current.original !== b.original) return false;
    const updated = text === null ? {...current, keep_original:true} : {...current, original, translated:text};
    const pages = mergeProgress(state.pages, {patches: [updated]});
    const patch = {pages, result: state.result && {...state.result, pages}};
    if (active) usePdfStore.setState(patch);
    if (sessionKey) sessions.updateSnapshot(sessionKey, patch);
    return text !== null;
  }
  async function submit(b: TextBlock, original = b.original) {
    if (!isCurrent()) throw new Error("阅读文献或版本已切换");
    if (sessionKey !== id && !selected) throw new Error("当前翻译任务尚未生成可补译的版本，请先完成全文翻译");
    const { translationIssue } = currentReaderAccess();
    if (translationIssue) throw new Error(translationIssue);
    const key = JSON.stringify([sessionKey, selected, b.page, b.block_id]);
    const inFlight = pending.get(key);
    if (inFlight) {
      if (inFlight.original !== original) throw new Error("该段已有其他翻译请求，请稍后重试");
      return inFlight.request;
    }
    const request = send(b, original).finally(() => pending.delete(key));
    pending.set(key, {original, request});
    return request;
  }
  return { submit, isCurrent };
}
