import { memo, useContext, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { usePdfStore } from "../stores/pdfStore";
import { useUiStore } from "../stores/uiStore";
import { useSessionsStore } from "../stores/sessionsStore";
import { useZoomWheel } from "../hooks/useZoomWheel";
import type { PageResult, TextBlock } from "../types";
import MarkdownText from "./common/MarkdownText";
import TranslatableImage from "./common/TranslatableImage";
import BlockTranslateButton from "./common/BlockTranslateButton";
import FormulaButton from "./common/FormulaButton";
import ReaderWorkspace from "./ReaderWorkspace";
import OriginalReader from "./OriginalReader";
import DualPdfPage from "./DualPdfPage";
import BabeldocRewriteGate from "./common/BabeldocRewriteGate";
import { useBabelDocStore } from "../stores/babeldocStore";
import { useReadingPosition } from "../hooks/useReadingPosition";
import { readingPosKey } from "../lib/readingPosition";
import { isCaption } from "../lib/articleTypography";
import { translatedMarkdown } from "../lib/readerNavigation";
import { IgnoredBlocks, keepOriginal } from "../lib/translationReview";
import "./reader/article.css";

function EmptyTranslation({block}: {block: TextBlock}) {
  const ignored = useContext(IgnoredBlocks);
  return <span className="italic text-slate-400 dark:text-slate-500">
    {keepOriginal(block, ignored) ? "保留原文" : "待翻译…"}
  </span>;
}

const isPureImage = (t: string) => /^\s*!\[[^\]]*\]\([^)]+\)\s*$/.test(t);

// 保持原文、译文和批注锚点在同一行，切换模式只改变排版。
const ReflowRow = memo(function ReflowRow({ block, inline, restored }: {
  block: TextBlock; inline: boolean; restored?: NonNullable<PageResult["reading_rows"]>[number];
}) {
  const anchor = `${block.page}-${block.block_id}`;
  const original = restored?.original || block.display_original || block.original;
  const translated = block.translated?.trim();
  if (isPureImage(original)) {
    return <figure data-read-anchor={anchor} className="article-figure">
      <TranslatableImage md={restored ? original : translated || original} parallelOriginal={inline ? undefined : original}
        onTranslated={md => {
          const reader = usePdfStore.getState();
          const current = reader.pages.find(p => p.page === block.page);
          // 翻译完成时可能已切换文献或版本，不能把译表挂到同页同号的其他表格。
          if (current?.blocks.includes(block)) reader.updateBlockTranslated(block.page, block.block_id, md);
        }} />
    </figure>;
  }
  const heading = original.match(/^\s*(#{1,6})\s/)?.[1].length;
  const formula = block.formula_hint && !block.math_mixed && translated === block.original.trim();
  return (
    <div data-read-anchor={anchor} data-section={heading}
      data-caption={isCaption(original) || undefined}
      className={formula ? "article-formula" : "article-row"}>
      <div data-read-side="original" className="group relative">
        {!block.layout_issue && (!restored || original === block.original || heading) && <span className="absolute right-0 top-0 z-10 flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          {block.formula_hint ? <FormulaButton block={block} /> : <BlockTranslateButton block={block} />}
        </span>}
        {block.layout_issue && <div className="article-risk-label">提取结果存疑，已跳过翻译</div>}
        <MarkdownText article text={original} />
      </div>
      {!formula && (translated ? (
        <div data-read-side="translated">
          {restored?.suspect ? <details className="article-suspect">
            <summary>旧译文中的公式可能有误，展开核对</summary>
            <MarkdownText article text={translatedMarkdown(original, block.translated)} />
          </details> : <MarkdownText article text={translatedMarkdown(original, block.translated)} />}
        </div>
      ) : !inline && !block.keep_original && <div className="article-placeholder">
        <EmptyTranslation block={block} />
      </div>)}
    </div>
  );
});

function GuardedPage({page, inline, guard}: {
  page: PageResult; inline: boolean; guard: NonNullable<PageResult["layout_guard"]>;
}) {
  const [inspect, setInspect] = useState(false);
  const [failed, setFailed] = useState(false);
  const image = !failed && guard.image;
  const showOriginal = !!image && !inspect;
  const rows = page.blocks.filter(b => !isPureImage(b.original) &&
    (b.layout_issue || (!b.keep_original && (!b.formula_hint || b.math_mixed))));
  const paired = rows.some(b => !b.layout_issue);
  return <>
    <div className="article-recovery">
      <span>第 {page.page + 1} 页 · {guard.reason === "order"
        ? "检测到双栏交错，本页未自动翻译"
        : `${guard.count} 段含缺字，已跳过翻译`}{!image && " · 原页图像不可用"}</span>
      {image && <button data-restore-page={showOriginal ? page.page : undefined}
        onClick={() => setInspect(!inspect)}>{showOriginal ? "核对分段" : "返回原页对照"}</button>}
    </div>
    {showOriginal ? (
      <section className="article-guard" data-paired={paired}>
        <figure data-read-anchor={page.page + 1} onErrorCapture={() => setFailed(true)}>
          <TranslatableImage md={`![第 ${page.page + 1} 页原文](<${image}>)`} interactive={false} />
        </figure>
        {paired && <div>
          {rows.map((b, index) => b.layout_issue
            ? (!rows[index - 1]?.layout_issue && <div key={b.block_id} className="article-risk-label">
                此处有缺字，请对照原页
              </div>)
            : <div key={b.block_id} data-read-anchor={`${b.page}-${b.block_id}`}>
                <div data-read-side="translated">
                  {b.translated?.trim() ? <MarkdownText article text={translatedMarkdown(b.original, b.translated)} />
                    : <EmptyTranslation block={b} />}
                </div>
              </div>)}
        </div>}
      </section>
    ) : page.blocks.map(block => <ReflowRow key={block.block_id} block={block} inline={inline} />)}
  </>;
}

const ArticlePage = memo(function ArticlePage({page, inline}: {page: PageResult; inline: boolean}) {
  const [saved, setSaved] = useState(false);
  if (page.layout_guard) return <GuardedPage page={page} inline={inline} guard={page.layout_guard} />;
  const rows = page.reading_rows;
  if (!rows?.length) return page.blocks.map(block =>
    <ReflowRow key={block.block_id} block={block} inline={inline} />);
  const source = new Map(page.blocks.map(b => [b.block_id, b]));
  return <>
    <div className="article-recovery">
      <span>第 {page.page + 1} 页 · {saved ? "已保存的分段" : "已按原页校正公式和阅读顺序"}</span>
      <button data-restore-page={saved ? undefined : page.page} onClick={() => setSaved(!saved)}>
        {saved ? "返回校正版" : "查看原分段"}
      </button>
    </div>
    {saved ? page.blocks.map(b => <ReflowRow key={b.block_id} block={b} inline={inline} />)
      : rows.map((row, index) => {
        const block = row.block_id == null ? undefined : source.get(row.block_id);
        if (block) return <ReflowRow key={block.block_id} block={block} inline={inline} restored={row}/>;
        // 新找回的公式或原文没有旧段号，不能挪用其他段落的翻译和批注。
        return <div className="article-recovered" key={"source-" + index}>
          {isPureImage(row.original) ? <TranslatableImage md={row.original} interactive={false}/>
            : <MarkdownText article text={row.original} />}
        </div>;
      })}
  </>;
});

export default function BilingualPage({inline = false}: {inline?: boolean}) {
  const { pages, isLoading, progress, error, file, sessionKey } = usePdfStore();
  const readerMode = useUiStore((s) => s.readerMode);
  // 用户未手动设置过缩放（null）时，重排版缺省 100%（排版基准）
  const zoom = useUiStore((s) => s.zoom) ?? 1;
  const zoomRef = useZoomWheel<HTMLDivElement>();
  const blocks = useMemo(() => pages.flatMap((p) => p.blocks), [pages]);
  // F5 后会话清空，但 BabelDOC 任务已被静默重接管：此时
  // 不显示无会话门禁，直接呈现排版对照视图（进度/产物），否则用户卡在
  // 「请先上传 PDF」门禁页
  const babeldocActive = useBabelDocStore(
    (s) => s.phase === "running" || s.phase === "done",
  );
  // 上传即对照文档（reader=babeldoc）：无会话门禁豁免；切到重排版/
  // 点击翻译形态且尚未跑重排版翻译时展示引导卡（点按钮补跑）。
  // 对照模式本身不在此列（直接呈现 DualPdfPage）；
  // 判断必须先于 babeldocActive 兜底分支——否则对照任务 done 态恒真，
  // 引导卡永远轮不到（实测：点重排版两态仍停留在对照页面）
  const isBabeldocDoc = useSessionsStore((s) =>
    sessionKey ? s.getByKey(sessionKey)?.reader === "babeldoc" : false,
  );
  const showRewriteGate =
    isBabeldocDoc &&
    blocks.length === 0 &&
    readerMode !== "original_bilingual";

  if (blocks.length === 0 && !babeldocActive && !isBabeldocDoc) {
    return (
      <div className="py-20 text-center">
        <div
          className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg bg-slate-100 text-2xl dark:bg-slate-800"
          aria-hidden="true"
        >
          📄
        </div>
        <p className="mb-4 text-slate-600 dark:text-slate-300">
          请先上传 PDF 并完成识别
        </p>
        <Link to="/" className="btn-primary">
          返回首页
        </Link>
      </div>
    );
  }

  return (
    /* 阅读页=纵向 flex 壳层（工具栏/页签/进度 shrink-0，内容通顶滚动） */
    <div ref={zoomRef} className="flex h-full min-h-0 flex-col">
      <ReaderWorkspace blocks={blocks}>

      {error && (
        <div
          role="alert"
          className="mx-4 mb-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300"
        >
          {error}
        </div>
      )}

      {/* 引导卡最先判定（babeldoc 兜底分支会吞掉重排版形态）；
          原版PDF 组：点击翻译=pdfjs 原样渲染 + 块坐标译文浮层；
          左右对照=左渲染右译文锚定对照；翻译进度见底部状态条。
          无会话但 BabelDOC 重接管运行中 → 直接呈现对照视图（F5 恢复） */}
      {showRewriteGate ? (
        <BabeldocRewriteGate />
      ) : readerMode === "original_bilingual" ||
        (blocks.length === 0 && babeldocActive && !isLoading) ? (
        <DualPdfPage />
      ) : readerMode === "original_click" ? (
        <OriginalReader />
      ) : (
        <BilingualReflow pages={pages} zoom={zoom} inline={inline} />
      )}

      </ReaderWorkspace>
      {/* 翻译进行中：底部状态条（实测反馈：顶部通栏进度条不美观，
          移到窗口底边零遮挡；与工具栏同视觉语言，翻译完成即消失） */}
      {isLoading && (
        <div
          role="status"
          aria-label="翻译进度"
          className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-4 dark:border-slate-700 dark:bg-slate-900"
        >
          <span className="truncate text-xs text-slate-500 dark:text-slate-400">
            正在翻译「{(file?.name ?? "").replace(/\.pdf$/i, "")}」，已完成的段落实时显示…
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <div className="h-1 w-28 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
              <div
                className="h-full rounded-full bg-blue-600 transition-all duration-300"
                style={{ width: `${Math.max(2, Math.round(progress))}%` }}
              />
            </div>
            <span className="w-9 text-right text-xs tabular-nums text-slate-500 dark:text-slate-400">
              {Math.round(progress)}%
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/** 两种布局各自记住阅读位置，原版 PDF 分支不挂载此滚动层。 */
function BilingualReflow({pages, zoom, inline}: {pages: PageResult[]; zoom: number; inline: boolean}) {
  const ref = useRef<HTMLDivElement>(null);
  const docId = usePdfStore(s => s.filePath || s.sessionKey);
  const version = usePdfStore(s => s.result?.active_version);
  const mode = inline ? "parallel-inline" : "parallel-bilingual";
  useReadingPosition(ref, docId ? readingPosKey(docId, mode) : null, pages.some(p => p.blocks.length > 0));
  return (
    <div ref={ref} data-reader-scroll className="article-scroll min-h-0 flex-1 overflow-y-auto">
      <article className="reader-article" data-layout={inline ? "inline" : "parallel"}
        style={{ "--reader-zoom": zoom } as CSSProperties}>
        {!inline && <header className="article-labels" aria-hidden="true"><span>原文</span><span>译文</span></header>}
        {pages.map(page => <ArticlePage key={`${docId}-${version}-${page.page}`} page={page} inline={inline} />)}
      </article>
    </div>
  );
}
