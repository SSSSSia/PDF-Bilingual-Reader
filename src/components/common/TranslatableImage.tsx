import { useContext, useLayoutEffect, useRef, useState } from "react";
import MarkdownText from "./MarkdownText";
import { translateFigureImage } from "../../lib/bridge";
import { currentReaderAccess, ReaderAccessContext } from "../../lib/readerVersion";

/** 表格快照的图片路径标记（提取时表格命名 tab_*，图命名 fig_*） */
const TABLE_IMG = /(?:^|\/)tab_p\d+_\d+\.png$/i;

/** 用图片路径去重，避免中英文替代文字不同就把同一张图显示两次。 */
function imagePath(md: string) {
  const src = md.trim().match(/^!\[[^\]]*\]\((.+)\)$/)?.[1] ?? "";
  return src.trim().replace(/^<(.+)>$/, "$1").replace(/\\/g, "/");
}

function FigurePreview({ image, dismiss }: { image: HTMLImageElement; dismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const center = useRef([0.5, 0.5]);
  const [scale, setScale] = useState<number | null>(null);

  function zoom(factor: number) {
    const fit = picture.current!.clientWidth / image.naturalWidth;
    setScale(s => Math.max(0.01, Math.min(5, (s ?? fit) * factor)));
  }

  useLayoutEffect(() => {
    const modal = dialog.current!;
    // 阻止阅读器根节点的 Ctrl + 滚轮改变全文字号。
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.stopPropagation();
      event.preventDefault();
      zoom(event.deltaY < 0 ? 1.25 : 0.8);
    };
    modal.showModal();
    modal.addEventListener("wheel", wheel, {passive: false});
    return () => {
      modal.removeEventListener("wheel", wheel);
      modal.close();
    };
  }, []);

  // 连续放大时保留当前视野中心，便于查看宽表右侧和底部的细节。
  useLayoutEffect(() => {
    const view = picture.current!.parentElement!;
    view.scrollLeft = center.current[0] * view.scrollWidth - view.clientWidth / 2;
    view.scrollTop = center.current[1] * view.scrollHeight - view.clientHeight / 2;
  }, [scale]);

  return (
    <dialog ref={dialog} aria-label="图表预览"
      className="m-auto h-[90vh] w-[94vw] overflow-hidden rounded-xl bg-white p-0 text-slate-700 shadow-xl backdrop:bg-slate-950/60 dark:bg-slate-900 dark:text-slate-200"
      onCancel={e => { e.preventDefault(); dismiss(); }}
      onClick={e => { if (e.target === e.currentTarget) dismiss(); }}
      onKeyDown={e => {
        if (!["+", "=", "-", "0"].includes(e.key)) return;
        e.stopPropagation();
        e.preventDefault();
        if (e.key === "0") setScale(null);
        else zoom(e.key === "-" ? 0.8 : 1.25);
      }}>
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-center gap-1 px-2 py-1.5 text-sm">
          <span className="mr-auto hidden pl-2 font-medium sm:block">图表预览</span>
          <button className="read-tool" aria-label="缩小图表" title="缩小 (−)" onClick={() => zoom(0.8)}>−</button>
          <button className="read-tool" aria-pressed={scale === null} onClick={() => setScale(null)}>适应窗口</button>
          <button className="read-tool" aria-pressed={scale === 1} onClick={() => setScale(1)}>原始大小</button>
          <button className="read-tool" aria-label="放大图表" title="放大 (+)" onClick={() => zoom(1.25)}>＋</button>
          <button className="read-tool ml-auto" aria-label="关闭预览" title="关闭预览 (Esc)" onClick={dismiss}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5">
              <path d="M3 3l10 10M3 13 13 3"/>
            </svg>
          </button>
        </div>
        <div className="flex min-h-0 flex-1 overflow-auto overscroll-contain bg-slate-100 [container-type:size] dark:bg-slate-950"
          tabIndex={0} onScroll={({currentTarget: view}) => {
            center.current = [(view.scrollLeft + view.clientWidth / 2) / view.scrollWidth,
              (view.scrollTop + view.clientHeight / 2) / view.scrollHeight];
          }}>
          <img ref={picture} alt={image.alt} src={image.currentSrc || image.src}
            className="m-auto h-auto max-w-none shrink-0 bg-white"
            style={{width: scale === null
              ? `min(100%, ${100 * image.naturalWidth / image.naturalHeight}cqh, ${image.naturalWidth * 5}px)`
              : image.naturalWidth * scale}} />
        </div>
      </div>
    </dialog>
  );
}

// 预览沿用正文图片已解析的本地 URL，包括用户刚生成的译制图。
function Figure({ text }: { text: string }) {
  const [preview, setPreview] = useState<HTMLImageElement | null>(null);
  const open = (node: HTMLElement) => {
    const image = node.querySelector("img");
    if (image?.naturalWidth) setPreview(image);
  };
  return <>
    <div role="button" tabIndex={0} aria-haspopup="dialog" title="点击放大" aria-label="放大查看图表"
      className="cursor-zoom-in"
      onClick={e => open(e.currentTarget)}
      onKeyDown={e => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open(e.currentTarget);
        }
      }}>
      <MarkdownText text={text} />
    </div>
    {preview && <FigurePreview image={preview} dismiss={() => setPreview(null)} />}
  </>;
}

/**
 * 可按需翻译的表格图片：
 * 只有点击「翻译此表」才请求译制。双栏模式左侧保留原表，
 * 右侧显示操作入口或译表。紧跟模式下直接替换图片。
 * 生成结果后端有文件级缓存，重复点击幂等。
 * interactive=false 时不显示按钮。
 */
type ImageProps = {
  md: string;
  interactive?: boolean;
  parallelOriginal?: string;
  onTranslated?: (markdown: string) => void;
};

export default function TranslatableImage(props: ImageProps) {
  return <ImageContent key={props.md} {...props} />;
}

function ImageContent({ md, interactive = true, parallelOriginal, onTranslated }: ImageProps) {
  const [text, setText] = useState(md);
  const [state, setState] = useState<"idle" | "busy" | "err" | "done">("idle");
  const [errMsg, setErrMsg] = useState("");
  const { translationIssue } = useContext(ReaderAccessContext);
  const path = imagePath(text);
  const source = parallelOriginal && imagePath(parallelOriginal);

  const hasTranslation = !!(source && path && source !== path);
  const canRequest = interactive && TABLE_IMG.test(path) && !hasTranslation && state !== "done";

  const handle = async () => {
    if (state === "busy" || translationIssue || currentReaderAccess().translationIssue) return;
    setState("busy");
    setErrMsg("");
    try {
      const translated = await translateFigureImage(path);
      const result = imagePath(translated);
      if (!result || result === path) throw new Error("未生成新的表格图片");
      setText(translated);
      setState("done");
      onTranslated?.(translated);
    } catch (e) {
      console.error("表格译制失败:", e);
      setErrMsg(e instanceof Error ? e.message : String(e));
      setState("err");
    }
  };

  const action = canRequest && (
    <div className={parallelOriginal
      ? "flex min-w-0 flex-col items-center gap-2 self-center py-3 text-center font-sans"
      : "mb-2 flex flex-col items-end gap-1 font-sans"}>
        <button
          type="button"
          onClick={handle}
          disabled={state === "busy" || !!translationIssue}
          title={
            translationIssue || (state === "err"
              ? "生成失败，点击重试"
              : "翻译表内文字并保留排版，可能消耗模型额度")
          }
          className={`rounded-md border px-3 py-1.5 text-[13px] transition-colors ${
            state === "err"
              ? "border-red-300 bg-red-50 text-red-600 hover:bg-red-100 dark:border-red-800 dark:bg-red-950 dark:text-red-400"
              : "border-slate-300 bg-white/90 text-slate-600 hover:border-blue-400 hover:text-blue-600 dark:border-slate-600 dark:bg-slate-900/90 dark:text-slate-300 dark:hover:text-blue-400"
          } disabled:cursor-not-allowed disabled:opacity-60`}
        >
          {state === "busy" ? "正在生成译表…" : state === "err" ? "重试" : "翻译此表"}
        </button>
        {state === "idle" && parallelOriginal && (
          <span className="read-hint">{translationIssue || "按需生成译表"}</span>
        )}
        {state === "err" && (
          <div role="alert" className="max-w-full break-words text-xs leading-5 text-red-600 dark:text-red-400">
            译表生成失败。{errMsg}
          </div>
        )}
    </div>
  );

  if (parallelOriginal && (hasTranslation || canRequest)) {
    return <div className="article-row figure-pair">
      <Figure text={parallelOriginal} />
      {hasTranslation ? <Figure text={text} /> : action}
    </div>;
  }

  return (
    <div className="mx-auto max-w-[36em]">
      {action}
      <Figure key={text} text={text} />
    </div>
  );
}
