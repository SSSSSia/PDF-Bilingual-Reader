import type { PDFDocumentProxy } from "pdfjs-dist";
import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { IgnoredBlocks, keepOriginal } from "../lib/translationReview";
import { usePdfStore } from "../stores/pdfStore";
import { useUiStore, effectiveZoom } from "../stores/uiStore";
import { usePdfPageBoxes } from "../hooks/usePdfPageBoxes";
import { usePdfDocument } from "../hooks/usePdfDocument";
import { useLazyPage, type PageLayout, type ReportSize } from "../hooks/useLazyPage";
import { useReadingPosition } from "../hooks/useReadingPosition";
import { readingPosKey } from "../lib/readingPosition";
import MarkdownText from "./common/MarkdownText";
import BlockTranslateButton from "./common/BlockTranslateButton";
import FormulaButton from "./common/FormulaButton";
import type { TextBlock } from "../types";

type BBox = [number, number, number, number];
type BBoxSeg = { page: number; bbox: BBox };
type Overlay = { block: TextBlock; bb: BBox };
const NO_OVERLAYS: Overlay[] = [];

/**
 * 原版对照模式：pdfjs 原样渲染 PDF 页面（公式/图表/
 * 双栏版式零损失），已译块按多段 bbox 高亮（断栏/跨页续段各自所在页都
 * 有高亮），点击浮层查看译文。
 *
 * 设计要点：
 * - 连续滚动逐页懒渲染：IntersectionObserver(rootMargin 600px) 触发，
 * 渲染任务可取消（task.cancel）防止快速滚动时的渲染竞态
 * - fit-width × devicePixelRatio × zoom：canvas 物理像素按 dpr 放大保证
 * 高清，CSS 尺寸按逻辑 scale 定位——overlay 坐标 = bbox(pt) × scale；
 * - bbox 为 PyMuPDF top-left 原点坐标，与 pdfjs 旋转 0° viewport 直接
 * 乘法兼容；旋转页不渲染 overlay（坐标会错位，明确提示）；
 * - bbox 缺失（公式碎块/图内文字/扫描页）只是不高亮，页面渲染零依赖匹配。
 */
export default function OriginalReader() {
  const filePath = usePdfStore((s) => s.filePath);
  const pages = usePdfStore((s) => s.pages);
  // 缩放手势、键盘快捷键由外层阅读页统一接管。
  const readerMode = useUiStore((s) => s.readerMode);
  const liveZoom = effectiveZoom(useUiStore((s) => s.zoom), readerMode);
  // renderZoom 为 null（本会话尚未缩放过/重置后）→ 定稿值就是当前实时值
  const renderScale = useUiStore((s) => s.renderZoom) ?? liveZoom;
  const { pdf, error } = usePdfDocument(filePath);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [wrapW, setWrapW] = useState(0);
  const docId = usePdfStore((s) => s.filePath || s.sessionKey);
  const storageKey = docId ? readingPosKey(docId, "original_click") : null;
  const { boxes, report } = usePdfPageBoxes(pdf, storageKey);
  useReadingPosition(wrapRef, storageKey, !!boxes && wrapW > 48, boxes, (wrapW - 48) * liveZoom);

  // 视口宽度跟踪（fit-width 基准）
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setWrapW(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 每页 overlay 分段索引：一个逻辑块可有多段坐标（断栏/跨页合并），
  // 跨页合并块的分段按 seg.page 挂到各自所在页（含续文页）
  const overlaysByPage = useMemo(() => {
    const m = new Map<number, Overlay[]>();
    pages.forEach((p) =>
      p.blocks.forEach((b) => {
        const segs: BBoxSeg[] =
          b.bboxes && b.bboxes.length
            ? b.bboxes
            : b.bbox
              ? [{ page: p.page, bbox: b.bbox as BBox }]
              : [];
        segs.forEach((seg) => {
          if (!seg?.bbox) return;
          const arr = m.get(seg.page) ?? [];
          arr.push({ block: b, bb: seg.bbox });
          m.set(seg.page, arr);
        });
      })
    );
    return m;
  }, [pages]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        data-reader-scroll=""
        ref={wrapRef}
        className="relative min-h-0 flex-1 overflow-auto bg-slate-200 dark:bg-slate-950"
      >
        {/* 缩放走工具栏统一控件：此处不再放重复的 ± 控件。
            「点高亮块看译文」操作提示保留为纯文字小条。 */}
        <div className="sticky left-2 top-2 z-20 w-max rounded-lg border border-slate-300 bg-white/95 px-2 py-1 text-xs text-slate-400 shadow-sm backdrop-blur-sm dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-500">
          点高亮块看译文 · 缩放用上方控件或 Ctrl+滚轮
        </div>

        {error && (
          <div
            role="alert"
            className="mx-auto mt-6 max-w-2xl rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300"
          >
            原版渲染失败：{error}
          </div>
        )}
        {(!pdf || !boxes) && !error && (
          <div className="py-20 text-center text-sm text-slate-500 dark:text-slate-400">
            正在加载 PDF…
          </div>
        )}

        {pdf && boxes && wrapW > 48 && (
          /* 页面列容器显式宽度 = fit-width × zoom（每页 CSS 宽度公式相同，
             * 可直接算出，不必等懒渲染）——滚动区域宽度由显式宽度决定，
             * 放大超宽时横向滚动必然可用（实测反馈：溢出传播
             * 在 w-full/max-w 容器链上不可靠，右侧被裁且无法滚动）。
             * zoom=1 时宽 = wrapW-16 < 容器宽，居中且完整显示。 */
          <div
            className="mx-auto px-4 pb-16 pt-3"
            style={{ width: (wrapW - 48) * liveZoom + 32 }}
          >
            {boxes.map((base, index) => {
              const reserveH = ((wrapW - 48) / base.width) * liveZoom * base.height + 28;
              return (
                <OriginalPage
                  key={index}
                  pdf={pdf}
                  pageNo={index + 1}
                  report={report}
                  overlays={overlaysByPage.get(index) ?? NO_OVERLAYS}
                  wrapW={wrapW}
                  liveZoom={liveZoom}
                  renderZoom={renderScale}
                  reserveH={reserveH}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/** 单页：懒渲染 canvas + bbox overlay（多段） + 译文浮层。
 * 缩放两相：canvas 以 renderZoom（定稿值）栅格化；手势期间 CSS 按
 * factor = liveZoom / layout.zoom 整页均匀拉伸（位图由浏览器缩放），
 * 定稿重绘完成后 layout.zoom 收敛到 liveZoom，factor 回 1 无跳变 */
const OriginalPage = memo(function OriginalPage({
  pdf,
  pageNo,
  overlays,
  wrapW,
  liveZoom,
  renderZoom,
  reserveH,
  report,
}: {
  pdf: PDFDocumentProxy;
  report: ReportSize;
  pageNo: number;
  overlays: Overlay[];
  wrapW: number;
  liveZoom: number;
  renderZoom: number;
  reserveH: number;
}) {
  // 懒渲染逻辑抽至 useLazyPage
  const { holderRef, canvasRef, near, layout, rotated, failed, retry } = useLazyPage({
    report,
    pdf,
    pageNo,
    renderW: wrapW,
    zoom: renderZoom,
  });
  const factor = layout ? (wrapW - 48) * liveZoom / layout.w : 1;
  const [selection, setSelected] = useState<Overlay | null>(null);
  const ignored = useContext(IgnoredBlocks);
  const selected = selection && overlays.find(o =>
    o.block.page === selection.block.page && o.block.block_id === selection.block.block_id &&
    o.bb.every((v, i) => v === selection.bb[i]));

  return (
    <div
      ref={holderRef}
      data-read-anchor={String(pageNo)}
      className="relative mb-6"
      style={{ height: reserveH }}
      onMouseDown={() => setSelected(null)}
    >
      {near && (
        <>
          <div
            className="relative mx-auto bg-white shadow-md dark:shadow-black/50"
            style={{ width: (wrapW - 48) * liveZoom, height: reserveH - 28 }}
          >
            <canvas
              ref={canvasRef}
              className="block h-full w-full"
            />
            {!failed && layout && <div aria-hidden="true" data-reader-ink="original"/>}
            {failed && (
              <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-slate-700">
                第 {pageNo} 页加载失败
                <button type="button" className="btn-secondary" onClick={retry}>重试本页</button>
              </div>
            )}
            {!failed && layout && !rotated && (
              <div className="absolute inset-0">
                {overlays.map((o, i) => {
                  const bb = o.bb;
                  const s = layout.scale * factor;
                  const has = !!o.block.translated?.trim();
                  return (
                    <div
                      key={`${o.block.block_id}-${i}`}
                      role="button"
                      tabIndex={0}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => setSelected({ block: o.block, bb })}
                      onKeyDown={(e) =>
                        e.key === "Enter" && setSelected({ block: o.block, bb })
                      }
                      className={`absolute rounded-[3px] transition-colors duration-100 ${
                        has
                          ? "cursor-pointer bg-blue-500/10 hover:bg-blue-500/30"
                          : "cursor-pointer bg-slate-400/5 hover:bg-slate-400/30"
                      }`}
                      style={{
                        left: bb[0] * s,
                        top: bb[1] * s,
                        width: Math.max(2, (bb[2] - bb[0]) * s),
                        height: Math.max(2, (bb[3] - bb[1]) * s),
                      }}
                      title={has ? "点击查看译文" : keepOriginal(o.block, ignored) ? "保留原文" : "未翻译"}
                    />
                  );
                })}

                {selected && (
                  <BlockCard
                    block={selected.block}
                    bb={selected.bb}
                    layout={layout}
                    factor={factor}
                    onClose={() => setSelected(null)}
                  />
                )}
              </div>
            )}

            {rotated && (
              <div className="absolute left-2 top-2 rounded bg-amber-100 px-2 py-1 text-xs text-amber-800">
                旋转页暂不支持坐标对照
              </div>
            )}
          </div>
          <div className="mt-1.5 text-center text-xs text-slate-400 dark:text-slate-500">
            第 {pageNo} 页
          </div>
        </>
      )}
    </div>
  );
});

/** 译文浮层：只显示译文，优先贴块下方，空间不足翻到上方 */
function BlockCard({
  block,
  bb,
  layout,
  factor,
  onClose,
}: {
  block: TextBlock;
  bb: BBox;
  layout: PageLayout;
  factor: number;
  onClose: () => void;
}) {
  const s = layout.scale * factor;
  const cardW = Math.min(380, Math.max(260, layout.w * factor * 0.45));
  const ignored = useContext(IgnoredBlocks);
  const retained = !block.translated?.trim() && keepOriginal(block, ignored);
  const left = Math.min(Math.max(4, bb[0] * s), Math.max(4, layout.w * factor - cardW - 4));
  const below = bb[3] * s + 6;
  const top = below + 300 > layout.h * factor ? Math.max(4, bb[1] * s - 306) : below;

  return (
    <div
      className="absolute z-30 rounded-lg border border-slate-200 bg-white/95 p-3 shadow-lg backdrop-blur-sm dark:border-slate-700 dark:bg-slate-900/95"
      style={{ left, top, width: cardW }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-blue-600 dark:text-blue-400">
          {retained ? "保留原文" : "译文"}
        </span>
        <div className="flex items-center gap-1.5">
          {/* 公式块只出「式」，其余「译/重译」 */}

          {block.formula_hint ? (
            <FormulaButton block={block} />
          ) : (
            <BlockTranslateButton block={block} />
          )}
          <button
            onClick={onClose}
            aria-label="关闭"
            className="h-6 w-6 rounded text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-300"
          >
            ×
          </button>
        </div>
      </div>
      <div className="max-h-72 overflow-y-auto text-sm leading-relaxed text-slate-900 dark:text-slate-100">
        {block.translated?.trim() || retained ? (
          <MarkdownText text={retained ? block.original : block.translated} />
        ) : (
          <span className="italic text-slate-400 dark:text-slate-500">待翻译…</span>
        )}
      </div>
    </div>
  );
}
