import { useState } from "react";
import { startTranslation } from "../../lib/translationManager";
import { useConfigStore } from "../../stores/configStore";
import { usePdfStore } from "../../stores/pdfStore";
import { useSessionsStore } from "../../stores/sessionsStore";
import ReflowPreviewButton from "../reader/ReflowPreview";

/**
 * BabelDOC 上传文档的重排版引导卡：
 * 上传时选了「原版对照」的文档只跑了 BabelDOC 生成（对照视图可用），
 * 切到重排版左右对照/紧跟/点击翻译时（尚无重排版内容）展示本卡——
 * 与普通文档「原版对照按需生成」同一交互范式：点按钮补跑自研翻译管线
 * （后台会话轮询，当前页签显示进度），完成后就地换入重排版内容，
 * 四种模式即全部可用。
 */
export default function BabeldocRewriteGate() {
  const config = useConfigStore(s => s.config);
  const missing = [
    !config?.translate?.api_key?.trim() && "翻译",
    !config?.ocr?.api_key?.trim() && "OCR",
  ].filter(Boolean).join("和");
  const sessionKey = usePdfStore((s) => s.sessionKey);
  const filePath = usePdfStore((s) => s.filePath);
  const fileName = usePdfStore((s) => s.file?.name ?? "");
  const job = useSessionsStore((s) => s.sessions.find(x => x.key === sessionKey)?.job);
  const [launchError, setLaunchError] = useState<{ key: string | null; reason: string } | null>(null);
  const error = launchError?.key === sessionKey ? launchError.reason : job?.error;

  const start = async () => {
    if (missing) return;
    setLaunchError(null);
    if (!filePath || !sessionKey) {
      setLaunchError({ key: sessionKey, reason: "源 PDF 缺失，无法运行重排版翻译" });
      return;
    }
    const result = await startTranslation(filePath, fileName || "文档", { background: true });
    if (!result.ok) setLaunchError({ key: sessionKey, reason: result.reason });
  };

  if (job?.status === "running") {
    const progress = Math.round(job.progress);
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6">
        <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 text-center dark:border-slate-700 dark:bg-slate-800">
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            重排版翻译进行中
          </p>
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-700">
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-500 dark:bg-blue-500"
              style={{ width: `${Math.min(100, Math.max(2, progress))}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            {progress}% · 也可从标题栏页签查看进度
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6">
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 text-center dark:border-slate-700 dark:bg-slate-800">
        <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
          该文档以上传时选择的「原版对照」模式生成
        </p>
        <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          可先在本地预览原文的分栏、段落和标题。整篇翻译会消耗模型额度，已有原版对照会保留。
        </p>
        {error && (
          <p role="alert" className="mt-3 text-xs text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {missing && (
          <p role="status" className="read-hint mt-3">
            已保存的原版对照可离线阅读。运行重排版翻译前，请在设置中填写{missing} API Key。
          </p>
        )}
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {sessionKey && filePath && <ReflowPreviewButton docId={sessionKey} />}
          <button disabled={!!missing} onClick={() => void start()} className="btn-primary">
            运行重排版翻译
          </button>
        </div>
      </div>
    </div>
  );
}
