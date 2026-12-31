import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useUiStore } from "../stores/uiStore";
import UploadModeToggle from "./common/UploadModeToggle";
import { useLibraryImport } from "./LibraryImport";

/**
 * 添加文章页与文献库共用导入逻辑。本地阅读直接入库，翻译任务由后台管理。
 */
export default function AddArticlePage() {
  const [localError, setLocalError] = useState<string | null>(null);
  const uploadMode = useUiStore((s) => s.uploadMode);
  const folderId = useLocation().state?.folderId as string | undefined;
  const { handleDrop, handleBrowse, isDragging, setIsDragging, batchDialog } =
    useLibraryImport(setLocalError, undefined, folderId);

  return (
    <div className="mx-auto max-w-3xl pt-8">
      {batchDialog}
      <Link
        to={folderId ? `/folder/${folderId}` : "/"}
        className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-sm font-medium text-slate-500 transition-colors duration-150 hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
      >
        ← {folderId ? "返回文件夹" : "返回文献库"}
      </Link>

      <h1 className="mt-8 text-center text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100 sm:text-3xl">
        添加文献至你的阅读列表
      </h1>

      <div className="card mt-8 p-4 sm:p-5">
        <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
          选择添加方式
        </p>
        <div className="mt-3">
          <UploadModeToggle onLocalDrop={e=>handleDrop(e,true)}/>
        </div>

        <p className="mt-5 flex items-center gap-1.5 border-t border-slate-100 pt-4 text-sm font-medium text-slate-700 dark:border-slate-700 dark:text-slate-300">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-4 w-4"
            aria-hidden="true"
          >
            <path d="M12 16V4M7 9l5-5 5 5" />
            <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
          </svg>
          选择本地文件
        </p>

        <div
          role="button"
          tabIndex={0}
          aria-label="拖入或选择 PDF 文件"
          aria-describedby="article-import-hint"
          onClick={handleBrowse}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              handleBrowse();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`mt-3 flex h-64 cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed transition-colors duration-150 sm:h-72 ${
            isDragging
              ? "border-blue-500 bg-blue-50 dark:border-blue-400 dark:bg-blue-900/20"
              : "border-slate-300 hover:border-blue-400 dark:border-slate-600 dark:hover:border-blue-500"
          }`}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-10 w-10 text-slate-300 dark:text-slate-600"
            aria-hidden="true"
          >
            <path d="M14.5 3H7a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 7 21h10a1.5 1.5 0 0 0 1.5-1.5V7L14.5 3z" />
            <path d="M14.5 3v4h4" />
            <circle cx="12" cy="13" r="2.5" />
            <path d="M12 11.5v3M10.75 13h2.5" />
          </svg>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            将 PDF 拖放到这里，或{" "}
            <span className="font-medium text-blue-600 hover:underline dark:text-blue-400">
              点击选择
            </span>
          </p>
          <p id="article-import-hint" className="text-xs text-slate-600 dark:text-slate-300">
            {uploadMode === "local"
              ? "单篇直接打开，多篇批量入库 · 不发起翻译"
              : uploadMode === "babeldoc"
              ? "一次选择一篇 PDF · 生成后自动打开原版对照"
              : "可多选或拖入多篇 PDF · 确认后依次翻译"}
          </p>
        </div>

        {localError && (
          <div
            role="alert"
            className="mt-3 text-sm text-red-600 dark:text-red-400"
          >
            <p>{localError}</p>
            {/API Key/.test(localError) && (
              <Link
                to="/config"
                className="mt-1 inline-block font-medium text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
              >
                前往设置 →
              </Link>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
