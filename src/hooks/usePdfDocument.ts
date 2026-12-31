import { useEffect, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { convertFileSrc } from "../lib/bridge";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

type DocumentResult = {
  path: string;
  pdf: pdfjsLib.PDFDocumentProxy | null;
  error: string | null;
};

/** 换文档的那次渲染就隐藏旧句柄，防止拿上一份 PDF 的页框恢复新文档进度。 */
export function usePdfDocument(filePath: string | null) {
  const [result, setResult] = useState<DocumentResult | null>(null);

  useEffect(() => {
    setResult(null);
    if (!filePath) return;
    let cancelled = false;
    let task: ReturnType<typeof pdfjsLib.getDocument> | undefined;
    (async () => {
      try {
        task = pdfjsLib.getDocument({ url: convertFileSrc(filePath) });
        const pdf = await task.promise;
        if (!cancelled) setResult({ path: filePath, pdf, error: null });
      } catch (e) {
        if (!cancelled)
          setResult({
            path: filePath,
            pdf: null,
            error: e instanceof Error ? e.message : String(e),
          });
      }
    })();
    return () => {
      cancelled = true;
      // 文档还在下载时也要终止 worker 和网络请求。
      void task?.destroy().catch(() => {});
    };
  }, [filePath]);

  return result?.path === filePath ? result : { pdf: null, error: null };
}
