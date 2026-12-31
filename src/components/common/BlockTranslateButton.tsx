import { useContext, useState } from "react";
import { ReaderAccessContext, translationTarget } from "../../lib/readerVersion";
import type { TextBlock } from "../../types";

/**
 * 块级手动翻译按钮：
 * 悬停原文段落时显示——未翻译显示「译」，已翻译显示「重译」；
 * 点击调 /api/block/translate 单块翻译/重翻，结果就地替换显示，
 * 后端同时写回块级缓存（重开文档不丢）。
 * 全文翻译进行中禁用：后端流式回写会覆盖手动结果，等它跑完再点。
 */
export default function BlockTranslateButton({ block }: { block: TextBlock }) {
  const [state, setState] = useState<"idle" | "busy" | "err">("idle");
  const { translationIssue } = useContext(ReaderAccessContext);
  const [detail, setDetail] = useState("");
  if (block.keep_original) return null;

  const onClick = async () => {
    if (translationIssue || state === "busy") return;
    setState("busy");
    try {
      await translationTarget().submit(block);
      setState("idle");
    } catch (e) {
      setDetail(String(e));
      console.error("单块翻译失败:", e);
      setState("err");
    }
  };

  const label =
    state === "busy"
      ? "翻译中…"
      : state === "err"
        ? "重试"
        : block.translated
          ? "重译"
          : "译";
  const disabled = !!translationIssue || state === "busy";
  const title = translationIssue || (state === "err"
      ? detail || "翻译失败，请重试"
      : block.translated
        ? "重新翻译此段"
        : "翻译此段");

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`rounded border px-1.5 py-0.5 text-xs shadow-sm transition-colors ${
        state === "err"
          ? "border-red-300 bg-red-50 text-red-600 hover:bg-red-100 dark:border-red-800/60 dark:bg-red-900/30 dark:text-red-300"
          : "border-slate-200 bg-white text-slate-500 hover:border-blue-300 hover:text-blue-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-blue-500 dark:hover:text-blue-300"
      } disabled:cursor-not-allowed disabled:opacity-60`}
    >
      {label}
    </button>
  );
}
