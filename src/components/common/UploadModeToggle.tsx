import type { DragEventHandler } from "react";
import { useUiStore, type UploadMode } from "../../stores/uiStore";

const OPTIONS: {
  value: UploadMode;
  title: string;
  desc: string;
  badge?: string;
  features: string[];
}[] = [
  {
    value: "typeset",
    title: "重排版",
    desc: "原文与译文逐段对照，支持紧跟阅读",
    badge: "默认",
    features: ["批量翻译", "导出 Markdown"],
  },
  {
    value: "babeldoc",
    title: "原版对照",
    desc: "保留原排版，生成双语对照 PDF",
    badge: "推荐",
    features: ["单篇翻译", "仅支持英译中"],
  },
  {
    value: "local",
    title: "本地阅读",
    desc: "保存原文，直接精读或稍后翻译",
    features: ["支持多选", "无需 API Key"],
  },
];

/**
 * 添加方式选择卡（添加文章页 / 主页空状态）。
 * 记住上次选择；主页与添加页上传均按当前选中模式分流。
 * 不提供页头常驻切换——它看起来像文献筛选器，而文献库并不按模式分类。
 */
export default function UploadModeToggle({onLocalDrop}: {onLocalDrop: DragEventHandler<HTMLButtonElement>}) {
  const uploadMode = useUiStore((s) => s.uploadMode);
  const setUploadMode = (m: UploadMode) => useUiStore.getState().setUploadMode(m);
  return (
    <div
      role="radiogroup"
      aria-label="添加方式"
      className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2.5"
    >
      {OPTIONS.map((o) => {
        const active = uploadMode === o.value;
        return (
          <button
            key={o.value}
            role="radio"
            aria-checked={active}
            onDragOver={o.value === "local" ? e => {e.preventDefault(); e.stopPropagation();} : undefined}
            onDrop={o.value === "local" ? onLocalDrop : undefined}
            onClick={() => setUploadMode(o.value)}
            className={`flex flex-col rounded-xl border-2 p-3 text-left transition-colors duration-150 ${
              active
                ? "border-blue-500 bg-blue-50/60 dark:border-blue-400 dark:bg-blue-900/20"
                : "border-slate-200 bg-white hover:border-blue-300 dark:border-slate-700 dark:bg-slate-800 dark:hover:border-blue-500"
            }`}
          >
            <span className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className={`h-4 w-4 shrink-0 rounded-full border-2 transition-colors duration-150 ${
                  active
                    ? "border-blue-600 bg-blue-600 ring-2 ring-white ring-inset dark:border-blue-400 dark:bg-blue-400 dark:ring-slate-800"
                    : "border-slate-300 bg-white dark:border-slate-500 dark:bg-slate-700"
                }`}
              />
              <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {o.title}
              </span>
              {o.badge && (
                <span className="rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-900/50 dark:text-blue-300">
                  {o.badge}
                </span>
              )}
            </span>
            <span className="mt-1.5 block text-xs leading-snug text-slate-600 dark:text-slate-300">
              {o.desc}
            </span>
            <span className="mt-auto block pt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              {o.features.join(" · ")}
            </span>
          </button>
        );
      })}
    </div>
  );
}
