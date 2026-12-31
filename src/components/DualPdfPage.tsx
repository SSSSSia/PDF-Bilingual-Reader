import { useEffect, useCallback, memo, useRef, useState, type CSSProperties } from "react";
import { Link, useNavigate } from "react-router-dom";
import { TextLayer, type PDFDocumentProxy } from "pdfjs-dist";
import { usePdfStore } from "../stores/pdfStore";
import { useBabelDocStore } from "../stores/babeldocStore";
import { useConfigStore } from "../stores/configStore";
import { logFrontend } from "../lib/bridge";
import { useUiStore, effectiveZoom } from "../stores/uiStore";
import { usePdfPageBoxes } from "../hooks/usePdfPageBoxes";
import { usePageVisibility, type ReportSize } from "../hooks/useLazyPage";
import { usePdfDocument } from "../hooks/usePdfDocument";
import { useReadingPosition } from "../hooks/useReadingPosition";
import { readingPosKey } from "../lib/readingPosition";
import LoadingSpinner from "./common/LoadingSpinner";

/**
 * 排版对照页。
 *
 * 取代的自绘 overlay 对照（OriginalBilingualPage 退役）——
 * 「排版完全对齐」直接由 BabelDOC 产物保证：进入本模式**不自动启动**
 * （实测反馈+实测：与主翻译并发曾把内存榨尽致 WebView2 崩溃
 * 重载）——主翻译进行中显示门禁卡（完成后自动放行），空闲时显示确认
 * 卡，点「开始生成」才触发导出；完成后 pdfjs
 * 应用内连续渲染 dual PDF（同页并排英中对照），不再跳系统阅读器。
 * 注意：BabelDOC 有独立解析/翻译管线，首次生成需整篇翻译（无法复用
 * 现有翻译缓存）；同文档第二次起走 BabelDOC 内部缓存秒开。
 * 缩放沿用原版机制（fit-width × zoom，缺省 70%，Ctrl+滚轮/工具栏通用）。
 */
/** 路径归一化（Windows 大小写/分隔符差异不敏感），用于任务-文档归属比对 */
const normPath = (p: string) => p.replace(/[\\/]+/g, "/").toLowerCase();

export default function DualPdfPage() {
  const {
    filePath: sessionPath,
    sessionKey,
    isLoading,
    progress: mainProgress,
  } = usePdfStore();
  const bdoc = useBabelDocStore();
  const configured = useConfigStore(s => !!s.config?.translate.api_key.trim());
  const navigate = useNavigate();

  // 本页归属文档的路径：活跃会话的文件路径；F5 重接管时会话为空 → 回落
  // 任务自带路径（此时两者同源）。会话存在但源文件缺失 → 空串。
  const docPath = normPath(
    sessionPath || (sessionKey ? "" : bdoc.filePath || ""),
  );

  // babeldocStore 是全局单例（同时只记录一个任务的状态）：仅当任务路径与
  // 本页文档一致时才采信，否则一律按 idle 处理——否则切换文档后会把
  // 上一篇的 dualPath/进度渲染到这一篇（实测：打开
  // 的对照，显示的却是 论文）
  const mine = docPath !== "" && normPath(bdoc.filePath ?? "") === docPath;
  const phase = mine ? bdoc.phase : "idle";
  const progress = mine ? bdoc.progress : 0;
  const stage = mine ? bdoc.stage : "";
  const dualPath = mine ? bdoc.dualPath : "";
  const jobId = mine ? bdoc.jobId : null;
  const error = mine ? bdoc.error : "";

  const backToBilingual = () => {
    // 必须同步复位 readerMode，否则仍停留在原版形态（"暂不"点击无反应根因）
    const ui = useUiStore.getState();
    ui.setReaderMode("parallel");
    ui.setMode("bilingual");
    navigate("/reader/bilingual");
  };

  // 进入模式（无任务态）时静默探测缓存：命中直接打开，未命中才弹确认卡。
  // 修复 回归——应用重启后内存态清空，已生成文档也被要求重新生成，
  // 用户误以为"没保存"。探测以本页文档为准（缓存命中会把任务状态切到本篇）。
  const [probing, setProbing] = useState(false);
  useEffect(() => {
    if (phase !== "idle" || !docPath || isLoading || bdoc.phase === "running") return;
    let cancelled = false;
    setProbing(true);
    void (async () => {
      let hit = false;
      try {
        hit = await useBabelDocStore.getState().probeCached(docPath);
      } catch {
        /* 探测失败按未缓存处理，确认卡兜底 */
      }
      if (!cancelled && !hit) setProbing(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [phase, docPath, isLoading, bdoc.phase === "running"]);

  if (!docPath) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center py-20 text-center">
        <p className="mb-4 text-slate-600 dark:text-slate-300">
          请先打开一篇 PDF
        </p>
        <Link to="/" className="btn-primary">
          返回首页
        </Link>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <div
          role="alert"
          className="max-w-lg rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300"
        >
          <p className="mb-3 font-medium">排版对照生成失败</p>
          <p className="mb-4 break-all text-xs opacity-80">{error}</p>
          <div className="flex gap-2">
            <button
              className="btn-secondary"
              disabled={!configured}
              onClick={() => {
                bdoc.clearError();
                void bdoc.start(docPath);
              }}
            >
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!dualPath && phase === "running") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 text-center dark:border-slate-700 dark:bg-slate-800">
          <p className="mb-1 text-sm font-medium text-slate-900 dark:text-slate-100">
            正在生成排版对照
          </p>
          <p className="mb-4 text-xs text-slate-500 dark:text-slate-400">
            正在重新解析并翻译整篇（首次较慢，之后同文档秒开）
            {stage ? ` · ${stage}` : ""}
          </p>
          <div
            className="mb-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
            style={{ height: 6 }}
          >
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-300"
              style={{ width: `${Math.max(2, Math.round(progress))}%` }}
            />
          </div>
          <p className="mb-4 text-xs tabular-nums text-slate-500 dark:text-slate-400">
            {Math.round(progress)}%
          </p>
          {jobId && (
            <button
              className="btn-secondary"
              onClick={() => void useBabelDocStore.getState().cancel(jobId)}
            >
              取消
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!dualPath && isLoading && phase === "idle") {
    // 主翻译进行中：门禁——BabelDOC worker 与主翻译并发会内存耗尽
    // ；翻译完成后
    // 本卡自动变为「开始生成」确认卡
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 text-center dark:border-slate-700 dark:bg-slate-800">
          <p className="mb-1 text-sm font-medium text-slate-900 dark:text-slate-100">
            排版对照待主翻译完成后生成
          </p>
          <p className="mb-4 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            此模式由 BabelDOC 独立管线对整篇 PDF 重新解析并翻译（首跑数分钟、
            消耗模型额度，同文档之后秒开）。与主翻译同时运行会争抢内存
            （实测导致应用崩溃重载），主翻译完成后即可开始。
          </p>
          <div
            className="mb-1 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
            style={{ height: 6 }}
          >
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-300"
              style={{ width: `${Math.max(2, Math.round(mainProgress))}%` }}
            />
          </div>
          <p className="mb-4 text-xs tabular-nums text-slate-500 dark:text-slate-400">
            主翻译进度 {Math.round(mainProgress)}%
          </p>
          <button className="btn-secondary" onClick={backToBilingual}>
            返回重排版
          </button>
        </div>
      </div>
    );
  }

  if (!dualPath && phase === "idle" && probing && bdoc.phase !== "running") {
    // 缓存探测中（命中会直接进入渲染分支）
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <LoadingSpinner />
      </div>
    );
  }

  if (!dualPath) {
    // idle：显式确认后才启动。
    // 别的文档对照任务进行中：排队卡显示该任务的真实进度（
    // 改进 2——静态文案读起来像「暂停」，实际在跑且看得到）；同时只运行
    // 一个生成任务（worker 并发 1，内存守卫）
    const busyElsewhere = bdoc.phase === "running" && !mine;
    const busyName = (bdoc.filePath || "").split(/[\\/]/).pop() || "";
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 text-center dark:border-slate-700 dark:bg-slate-800">
          {busyElsewhere ? (
            <>
              <p className="mb-1 text-sm font-medium text-slate-900 dark:text-slate-100">
                另一篇文档的排版对照正在生成
              </p>
              <p
                className="mb-4 truncate text-xs text-slate-500 dark:text-slate-400"
                title={busyName}
              >
                {busyName} · {Math.round(bdoc.progress)}%
              </p>
              <div
                role="progressbar"
                aria-valuenow={Math.round(bdoc.progress)}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mb-4 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
                style={{ height: 6 }}
              >
                <div
                  className="h-full rounded-full bg-blue-600 transition-all duration-300"
                  style={{
                    width: `${Math.max(2, Math.round(bdoc.progress))}%`,
                  }}
                />
              </div>
              <p className="text-xs leading-relaxed text-slate-400 dark:text-slate-500">
                完成后即可开始本篇（同时只运行一个生成任务，避免内存争抢）。
                可点击标题栏的「对照生成中」回到那篇查看。
              </p>
            </>
          ) : (
            <>
              <p className="mb-1 text-sm font-medium text-slate-900 dark:text-slate-100">
                {mine && bdoc.alternatePath ? "找到其他配置生成的对照 PDF" : "这篇文献尚未生成排版对照"}
              </p>
              {mine && bdoc.alternatePath && <button className="btn-secondary my-3"
                onClick={() => bdoc.openAlternate(docPath)}>直接阅读已有对照（免费）</button>}
              <p className="mb-4 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                {configured ? "使用当前翻译服务生成新对照需要重新解析和翻译整篇 PDF，可能消耗额度。"
                  : "已有对照可以离线阅读。生成新对照前，请在设置中配置翻译服务。"}
              </p>
              <div className="flex justify-center">
                {configured ? <button
                  className="btn-primary"
                  onClick={() => void bdoc.start(docPath)}
                >
                  开始生成
                </button> : <Link to="/config" className="btn-primary">前往设置</Link>}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  return <DualPdfViewer dualPath={dualPath} docPath={docPath} />;
}

type SelRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

/**
 * 同一栏、同一基线的选区碎片合成一条高亮。
 * 栏已在调用方按页中线拆开，这里只按垂直中心聚类，行内横向全部并成一条
 * （词间隙、碎 span 缝都补上）。行距约 1.2 倍字高，中心距阈值 0.55 倍
 * 不会把相邻两行粘成一块。
 */
function mergeLineRects(rects: SelRect[]): SelRect[] {
  if (!rects.length) return [];
  const heights = rects.map((r) => r.height).sort((a, b) => a - b);
  const medH = heights[heights.length >> 1] || 1;
  const items = rects
    .filter((r) => r.height <= medH * 2.5 && r.height >= medH * 0.35)
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const lines: SelRect[][] = [];
  for (const r of items) {
    const cy = (r.top + r.bottom) / 2;
    let placed = false;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 3; i--) {
      const line = lines[i];
      const centers = line.map((x) => (x.top + x.bottom) / 2).sort((a, b) => a - b);
      const hs = line.map((x) => x.height).sort((a, b) => a - b);
      const mid = centers[centers.length >> 1];
      const h = hs[hs.length >> 1] || medH;
      if (Math.abs(cy - mid) <= h * 0.55) {
        line.push(r);
        placed = true;
        break;
      }
    }
    if (!placed) lines.push([r]);
  }
  return lines.map((line) => {
    const hs = line.map((r) => r.height).sort((a, b) => a - b);
    const med = hs[hs.length >> 1] || medH;
    const band = line.filter((r) => r.height <= med * 1.8 && r.height >= med * 0.45);
    const use = band.length ? band : line;
    const left = Math.min(...line.map((r) => r.left));
    const right = Math.max(...line.map((r) => r.right));
    const top = Math.min(...use.map((r) => r.top));
    const bottom = Math.max(...use.map((r) => r.bottom));
    return {
      left,
      right,
      top,
      bottom,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
    };
  });
}

/** 把当前选区画成按行合并的高亮条。条挂在页面缩放层内，坐标除以缩放比
 *  回到布局空间，手势拉伸时跟文字一起变。复制仍走原生选区。 */
function paintSelectionBars(root: HTMLElement): void {
  const layers = root.querySelectorAll<HTMLElement>(".selBars");
  layers.forEach((el) => el.replaceChildren());
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const anchor = node.nodeType === 1 ? node : node.parentElement;
  if (!anchor || !root.contains(anchor)) return;
  const rects = [...range.getClientRects()].filter(
    (r) => r.width > 0.4 && r.height > 0.4,
  );
  if (!rects.length) return;
  for (const host of root.querySelectorAll<HTMLElement>("[data-sel-host]")) {
    const hb = host.getBoundingClientRect();
    if (hb.width < 2 || hb.height < 2 || host.offsetWidth < 2) continue;
    const mine = rects.filter((r) => {
      const cx = (r.left + r.right) / 2;
      const cy = (r.top + r.bottom) / 2;
      return cx >= hb.left - 1 && cx <= hb.right + 1 && cy >= hb.top - 1 && cy <= hb.bottom + 1;
    });
    if (!mine.length) continue;
    const mid = hb.left + hb.width / 2;
    const left = mine.filter((r) => (r.left + r.right) / 2 < mid);
    const right = mine.filter((r) => (r.left + r.right) / 2 >= mid);
    const bars = [...mergeLineRects(left), ...mergeLineRects(right)];
    const layer = host.querySelector(".selBars");
    if (!layer) continue;
    const sx = hb.width / host.offsetWidth;
    const sy = hb.height / host.offsetHeight;
    if (!(sx > 0.01) || !(sy > 0.01)) continue;
    for (const b of bars) {
      const d = document.createElement("div");
      d.className = "selBar";
      d.style.left = `${(b.left - hb.left) / sx}px`;
      d.style.top = `${(b.top - hb.top) / sy}px`;
      d.style.width = `${b.width / sx}px`;
      d.style.height = `${b.height / sy}px`;
      layer.appendChild(d);
    }
  }
}

/** dual PDF 连续渲染：fit-width × zoom，懒渲染（IntersectionObserver 预载 600px）。
 * 缩放两相：liveZoom 驱动页面列宽与位图 transform 拉伸（实时跟手），
 * renderScale（定稿值）驱动 canvas 重栅格——停顿后视口附近页变清晰 */
type TextPage = {
  layer: Element;
  L: Element[];
  R: Element[];
  first: Element;
  last: Element;
};

function DualPdfViewer({ dualPath, docPath }: { dualPath: string; docPath: string }) {
  const zoomRaw = useUiStore((s) => s.zoom);
  const readerMode = useUiStore((s) => s.readerMode);
  const liveZoom = effectiveZoom(zoomRaw, readerMode);
  // renderZoom 为 null（本会话尚未缩放过/重置后）→ 定稿值就是当前实时值
  const renderScale = useUiStore((s) => s.renderZoom) ?? liveZoom;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [wrapW, setWrapW] = useState(0);
  const { pdf, error } = usePdfDocument(dualPath);
  const storageKey = readingPosKey(docPath, "original_bilingual");
  const { boxes, report } = usePdfPageBoxes(pdf, storageKey);
  useReadingPosition(wrapRef, storageKey, !!boxes, boxes, liveZoom);
  const textIndex = useRef<TextPage[] | null>(null);
  const invalidateIndex = useCallback(() => {
    textIndex.current = null;
  }, []);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setWrapW(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 拖选（WPS 式几何选区，实验页验证于 2026-09-28）：文字层 span 绝对定位，
  // 浏览器默认拖选在空白落点（栏间/行距/页边距）无法几何映射终点，按 DOM 序
  // 乱卷（跑飞 + 拖动中闪烁的根源）——完全接管手势：锚点与终点都由指针坐标
  // 几何映射成「span + 字符 offset」。落点映射 v2 为页面+半区感知（v1 全局
  // 最近 span，指针穿栏间缝/拖过本栏文字尽头时会意外跳到对侧栏，选区瞬间
  // 膨胀成整页——用户实测）：
  // - 定页（指针 y 所在渲染页带内，页外取最近页）→ 定侧（x < 本页中线 →
  //   左栏）→ 本侧池内最近 span；
  // - 锚点不跨侧：按下在哪半栏锚点就在哪半栏，空白按下不漂移；
  // - 终点越出本侧文字范围（上/下超过 1.5 行高）时按阅读流处理：对侧在该
  //   高度有文字则续入对栏（本栏拖到底自动接上译文栏），整页文字都在一侧
  //   则封顶本页阅读序首/末 span（拖到页底空白不误卷下一页）；
  // - 选区 = 锚点/终点之间阅读序全含（dual 页文字层 DOM 序即阅读序：每页
  //   左栏原文块在前、右栏译文块在后，实验确认）——刻意拖过中线/跨页 =
  //   「本栏剩余 + 对栏从头到落点」（WPS 语义，用户确认保留）。
  // 复制仍是原生 selection；可见高亮改由 paintSelectionBars 按行合并
  // （::selection 透明，避免每个 span 一条碎蓝）。双击选词（中文整段英文
  // 按词）、单击收起、Escape 清除。文字层渲染或卸载时才使索引失效。
  useEffect(() => {
    const root = wrapRef.current;
    if (!root) return;
    let dragging = false;
    let moved = false;
    let downX = 0;
    let downY = 0;
    let lastX = 0;
    let lastY = 0;
    let anchor: { node: Text; offset: number } | null = null;
    let focus: { node: Text; offset: number } | null = null;

    const buildIndex = () => {
      const list: TextPage[] = [];
      for (const layer of root.querySelectorAll(".textLayer[data-ready]")) {
        const spans = [...layer.querySelectorAll<Element>("span")].filter(
          (s) =>
            (s.textContent ?? "").length > 0 &&
            !s.hasAttribute("data-ghost"), // 幽灵标记层不参与落点映射
        );
        if (!spans.length) continue;
        const lr = layer.getBoundingClientRect();
        const midX = lr.left + lr.width / 2;
        const L: Element[] = [];
        const R: Element[] = [];
        for (const s of spans) {
          const r = s.getBoundingClientRect();
          // 栏判定边缘优先（左栏行止于中线前、右栏行起于中线后）；跨中线
          // 宽盒（免责声明等整行拉伸 span，实测 left 可达 -162）退回中心
          const side: "L" | "R" =
            r.right <= midX + 1
              ? "L"
              : r.left >= midX - 1
                ? "R"
                : r.left + r.width / 2 < midX
                  ? "L"
                  : "R";
          (side === "L" ? L : R).push(s);
        }
        list.push({ layer, L, R, first: spans[0], last: spans[spans.length - 1] });
      }
      textIndex.current = list;
      return list;
    };
    const pages = () => textIndex.current ?? buildIndex();
    const dist = (r: DOMRect, x: number, y: number) =>
      Math.hypot(
        Math.max(r.left - x, 0, x - r.right),
        Math.max(r.top - y, 0, y - r.bottom),
      );
    const nearestIn = (pool: Element[], x: number, y: number) => {
      let best: Element | null = null;
      let bestD = Infinity;
      for (const s of pool) {
        const d = dist(s.getBoundingClientRect(), x, y);
        if (d < bestD) {
          bestD = d;
          best = s;
        }
      }
      return { best, bestD };
    };
    // 指针 → 文字位置：定页定侧后本侧池内最近 span + 字符 offset（二分：最大
    // 的 i 使 [0,i) 右缘 <= x）。终点落在尾部空格区时收紧到末个非空格字符；
    // 竖排/空文本退化为 span 边界。
    const posAt = (
      x: number,
      y: number,
      mode: "anchor" | "focus",
    ): { node: Text; offset: number } | null => {
      const list = pages();
      if (!list.length) return null;
      let pg: TextPage | null = null;
      for (const p of list) {
        const r = p.layer.getBoundingClientRect();
        if (y >= r.top - 24 && y <= r.bottom + 24) {
          pg = p;
          break;
        }
      }
      if (!pg) {
        let bd = Infinity;
        for (const p of list) {
          const r = p.layer.getBoundingClientRect();
          const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
          if (d < bd) {
            bd = d;
            pg = p;
          }
        }
      }
      if (!pg) return null;
      const lr = pg.layer.getBoundingClientRect();
      const midX = lr.left + lr.width / 2;
      const side = x < midX ? "L" : "R";
      let pool = side === "L" ? pg.L : pg.R;
      if (!pool.length) pool = [...pg.L, ...pg.R];
      let { best, bestD } = nearestIn(pool, x, y);
      if (mode === "anchor" && bestD > 80) return null;
      if (mode === "focus" && best) {
        // 终点越出本侧文字范围 → 阅读流延续（对栏同高度有文字）或封顶本页
        const rs = pool.map((s) => s.getBoundingClientRect());
        const top = Math.min(...rs.map((r) => r.top));
        const bottom = Math.max(...rs.map((r) => r.bottom));
        const lineH = Math.max(8, ...rs.map((r) => r.height));
        if (y < top - lineH * 1.5 || y > bottom + lineH * 1.5) {
          const other = side === "L" ? pg.R : pg.L;
          let flow: Element | null = null;
          if (other.length) {
            const o = nearestIn(other, x, y);
            if (o.best) {
              const orb = o.best.getBoundingClientRect();
              if (y >= orb.top - lineH * 1.5 && y <= orb.bottom + lineH * 1.5)
                flow = o.best;
            }
          }
          best = flow ?? (y < top ? pg.first : pg.last);
        }
      }
      const first = best?.firstChild;
      if (!first || first.nodeType !== 3) return null;
      const t = first as Text;
      const len = t.length;
      if (!len) return null;
      const r = best!.getBoundingClientRect();
      let off: number;
      if (r.height > r.width * 2.5) {
        off = y <= r.top + r.height / 2 ? 0 : len;
      } else {
        let lo = 0;
        let hi = len;
        const probe = document.createRange();
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          probe.setStart(t, 0);
          probe.setEnd(t, mid);
          if (probe.getBoundingClientRect().right <= x) lo = mid;
          else hi = mid - 1;
        }
        off = lo;
      }
      const s = t.data;
      let k = len - 1;
      while (k >= 0 && /\s/.test(s[k])) k--;
      if (off > k + 1) off = k + 1;
      return { node: t, offset: off };
    };
    const before = (
      a: { node: Text; offset: number },
      b: { node: Text; offset: number },
    ) =>
      a.node === b.node
        ? a.offset <= b.offset
        : !!(a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING);
    const apply = () => {
      if (!anchor || !focus || !anchor.node.isConnected || !focus.node.isConnected)
        return;
      const sel = window.getSelection();
      if (!sel) return;
      const [s, e] = before(anchor, focus) ? [anchor, focus] : [focus, anchor];
      sel.setBaseAndExtent(s.node, s.offset, e.node, e.offset);
    };
    let moveFrame = 0;
    const updateFocus = () => {
      moveFrame = 0;
      if (!dragging) return;
      focus = posAt(lastX, lastY, "focus");
      apply();
    };
    const scheduleFocus = () => {
      if (dragging && !moveFrame) moveFrame = requestAnimationFrame(updateFocus);
    };
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      downX = lastX = e.clientX;
      downY = lastY = e.clientY;
      if (e.target instanceof Element && e.target.closest("button")) return;
      const start = posAt(downX, downY, "anchor");
      if (!start) return;
      e.preventDefault();
      dragging = true;
      moved = false;
      anchor = focus = start;
    };
    const onMove = (e: PointerEvent) => {
      lastX = e.clientX;
      lastY = e.clientY;
      if (!dragging) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 3) moved = true;
      scheduleFocus();
    };
    const onUp = () => {
      if (!dragging) return;
      if (moveFrame) {
        cancelAnimationFrame(moveFrame);
        updateFocus();
      }
      dragging = false;
      if (!moved) {
        window.getSelection()?.removeAllRanges();
        anchor = focus = null;
      }
    };
    const onDbl = (e: MouseEvent) => {
      const p = posAt(e.clientX, e.clientY, "anchor");
      if (!p) return;
      e.preventDefault();
      const s = p.node.data;
      const ws = (c: string) => /\s/.test(c);
      let a = p.offset;
      let b = p.offset;
      while (a > 0 && !ws(s[a - 1])) a--;
      while (b < s.length && !ws(s[b])) b++;
      anchor = { node: p.node, offset: a };
      focus = { node: p.node, offset: b };
      apply();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") window.getSelection()?.removeAllRanges();
    };
    let raf = 0;
    const schedulePaint = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        paintSelectionBars(root);
      });
    };
    root.addEventListener("mousedown", onDown);
    root.addEventListener("dblclick", onDbl);
    document.addEventListener("pointermove", onMove, { passive: true });
    // 确保批注工具读取选区前，最后一帧的指针落点已提交。
    document.addEventListener("mouseup", onUp, true);
    document.addEventListener("keydown", onKey);
    document.addEventListener("selectionchange", schedulePaint);
    root.addEventListener("scroll", scheduleFocus, { passive: true });
    const ro = new ResizeObserver(schedulePaint);
    ro.observe(root);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (moveFrame) cancelAnimationFrame(moveFrame);
      ro.disconnect();
      root.removeEventListener("mousedown", onDown);
      root.removeEventListener("dblclick", onDbl);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("mouseup", onUp, true);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("selectionchange", schedulePaint);
      root.removeEventListener("scroll", scheduleFocus);
    };
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        ref={wrapRef}
        data-reader-scroll=""
        className="min-h-0 flex-1 overflow-auto bg-slate-200 dark:bg-slate-950"
      >
        {error && (
          <div
            role="alert"
            className="mx-auto mt-6 max-w-2xl rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800/60 dark:bg-red-900/20 dark:text-red-300"
          >
            排版对照渲染失败：{error}
          </div>
        )}
        {(!pdf || !boxes) && !error && (
          <div className="py-20 text-center text-sm text-slate-500 dark:text-slate-400">
            正在加载双语 PDF…
          </div>
        )}
        {pdf && boxes && (
          <div
            className="mx-auto px-4 pb-16 pt-3"
            style={{
              width: wrapW > 0 ? (wrapW - 48) * liveZoom + 32 : undefined,
            }}
          >
            {boxes.map(({ height: h }, i) => (
              <LazyPageCanvas
                key={i}
                pdf={pdf}
                pageNo={i + 1}
                report={report}
                invalidateIndex={invalidateIndex}
                scale={renderScale}
                liveZoom={liveZoom}
                reserveH={Math.floor(h * renderScale) * (liveZoom / renderScale)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** 幽灵 span 标记：BabelDOC dual 产物的文字层不可控——混着「画布上看不见
 *  的旧版残留」（重排前旧段落/旧译文、模板水印，涂蓝显形为重影）与「同文本
 *  双套」（BabelDOC 写两遍文字、横向错位几 px～十几 px，拖选涂出双份错位蓝
 *  条且选区文本双份膨胀，2026-10-14 用户截图）。
 *  以画布位图为真值，只依两条结构性证据标记（不删除——可逆、且 posAt 与
 *  原生选区经 data-ghost + user-select:none 双通道跳过）：
 *  ① span 盒内零墨迹：被覆盖/未绘制的铁证 → 标记；
 *  ② 与另一 span 交叠 ≥30%（以较小盒计）：正常排版 span 间交叠≈0（跨行盒
 *     分离、同行水平相邻不重叠），大交叠只来自重复层/叠行 → 保留墨迹采样
 *     多的一方（可见者），另一方标记。
 *  位图自检：全页暗像素占比 <0.3% 视为渲染未就绪/异常，整轮放弃。
 *  已知边界：BabelDOC 把部分文字转曲成图形（无文本对象）时，那些行天然
 *  不在任何文字层里，拖选无法覆盖——非本函数职责，产物特性。 */
function markGhostSpans(
  container: HTMLElement,
  canvas: HTMLCanvasElement,
  dpr: number
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx || canvas.width * canvas.height > 40_000_000) return;
  let img: ImageData;
  try {
    img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    return;
  }
  const W = img.width;
  const D = img.data;
  let darkTotal = 0;
  for (let i = 0; i < D.length; i += 4) {
    if (Math.max(D[i], D[i + 1], D[i + 2]) < 200) darkTotal++;
  }
  if (darkTotal < W * img.height * 0.003) return; // 位图不可信，放弃
  const cvr = canvas.getBoundingClientRect();
  const info: {
    s: HTMLSpanElement;
    r: DOMRect;
    dark: number;
    ghost: boolean;
  }[] = [];
  for (const s of [...container.querySelectorAll("span")]) {
    if (!(s.textContent || "").trim()) {
      s.remove();
      continue;
    }
    const r = s.getBoundingClientRect();
    const x0 = Math.max(0, Math.floor((r.x - cvr.x) * dpr));
    const y0 = Math.max(0, Math.floor((r.y - cvr.y) * dpr));
    const w = Math.max(1, Math.floor(r.width * dpr));
    const h = Math.max(1, Math.floor(r.height * dpr));
    const nx = Math.min(8, Math.max(2, Math.floor(w / 3)));
    const ny = Math.min(6, Math.max(2, Math.floor(h / 3)));
    let dark = 0;
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        const px = x0 + Math.floor(((ix + 0.5) * w) / nx);
        const py = y0 + Math.floor(((iy + 0.5) * h) / ny);
        if (px < 0 || py < 0 || px >= W || py >= img.height) continue;
        const o = (py * W + px) * 4;
        if (Math.max(D[o], D[o + 1], D[o + 2]) < 200) dark++;
      }
    }
    info.push({ s, r, dark, ghost: false });
  }
  for (const c of info) {
    if (c.dark === 0) {
      c.s.setAttribute("data-ghost", "1");
      c.ghost = true;
    }
  }
  const alive = info.filter((c) => !c.ghost);
  for (let i = 0; i < alive.length; i++) {
    const a = alive[i];
    if (a.ghost) continue;
    for (let j = i + 1; j < alive.length; j++) {
      const b = alive[j];
      if (b.ghost) continue;
      const ix = Math.max(0, Math.min(a.r.right, b.r.right) - Math.max(a.r.x, b.r.x));
      const iy = Math.max(0, Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.y, b.r.y));
      if (ix * iy >= 0.3 * Math.min(a.r.width * a.r.height, b.r.width * b.r.height)) {
        const victim = a.dark >= b.dark ? b : a;
        victim.s.setAttribute("data-ghost", "1");
        victim.ghost = true;
      }
    }
  }
}

/** 单页懒渲染 canvas + 透明文本层：进入视口附近才 raster，缩放变化重渲染。
 *  文本层与 canvas 像素对齐（透明文字），使排版对照可以拖选/复制——
 *  BabelDOC 产物是排版 PDF，canvas 栅格图本身无文字可选 */

const LazyPageCanvas = memo(function LazyPageCanvas({
  pdf,
  pageNo,
  scale,
  liveZoom,
  reserveH,
  report,
  invalidateIndex,
}: {
  pdf: PDFDocumentProxy;
  report: ReportSize;
  invalidateIndex: () => void;
  pageNo: number;
  /** 定稿渲染值（uiStore.renderZoom 相），手势期间不变 */
  scale: number;
  /** 实时值（uiStore.zoom 相）：驱动位图 transform 拉伸 */
  liveZoom: number;
  /** 栅格完成前的布局高度（与 rendered.h × factor 同一公式），滚动几何不随懒渲染跳动 */
  reserveH: number;
}) {
  const { holderRef: wrapRef, near: visible } = usePageVisibility(true);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  // 最近一次渲染落位时的 CSS 尺寸与所用 scale：手势拉伸 factor 的基准。
  // 与 canvas CSS 同步设置（渲染启动时），保证 transform 基准恒与位图一致
  const [rendered, setRendered] = useState<{
    w: number;
    h: number;
    scale: number;
  } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = textRef.current;
    if (!visible || !canvas || !container) return;
    setFailed(false);
    let cancelled = false;
    let renderTask: { promise: Promise<unknown>; cancel: () => void } | null =
      null;
    let textLayer: TextLayer | null = null;
    (async () => {
      try {
        const page = await pdf.getPage(pageNo);
        if (cancelled) return;
        report(pageNo, page.getViewport({ scale: 1 }));
        const dpr = window.devicePixelRatio || 1;
        const vp = page.getViewport({ scale: scale * dpr });
        canvas.width = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        const cssW = Math.floor(vp.width / dpr);
        const cssH = Math.floor(vp.height / dpr);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        // 拉伸基准随位图同步落位（渲染启动即更新，此刻 liveZoom==scale，
        // factor 收敛为 1，无视觉跳变；位图重绘期间的短暂空白与旧版一致）
        setRendered((r) =>
          r && r.w === cssW && r.h === cssH && r.scale === scale
            ? r
            : { w: cssW, h: cssH, scale }
        );
        const rt = page.render({ canvas, viewport: vp });
        renderTask = rt;
        await rt.promise;
        if (cancelled) return;
        // 容器宽高由 TextLayer.render 自理（基于 --total-scale-factor，
        // 见 JSX 贴合层注释），这里只清旧 span
        container.replaceChildren();
        try {
          textLayer = new TextLayer({
            textContentSource: page.streamTextContent(),
            container,
            viewport: page.getViewport({ scale }),
          });
          await textLayer.render();
          if (cancelled) return;
          // 修剪 span 尾部空格：两端对齐行的提取文本在行尾带一串填充空格
          // （有时是整段纯空格 span）——透明文字层里不可见，但被 ::selection
          // 涂蓝时显形为"每行高亮右端超出固定一截"。剪掉后空盒塌缩、对齐/
          // 命中不受影响（span 几何由 pdfjs 定死，剪的是尾部，前缀不动），
          // 复制文本也更干净（实测 p2/p3 各 37/31 个 span 带尾部空格）
          for (const s of container.querySelectorAll<HTMLSpanElement>("span")) {
            const t = s.firstChild;
            if (t && t.nodeType === 3) {
              const text = t as Text;
              if (/\s$/.test(text.data)) text.data = text.data.replace(/\s+$/, "");
            }
          }
          // 幽灵剔除：BabelDOC 产物含不可见旧版文字/水印，涂蓝显形为重影
          markGhostSpans(container, canvas, dpr);
          container.dataset.ready = "";
          invalidateIndex();
        } catch (e) {
          if (cancelled) return;
          // 文本层失败不能静默：图片照常显示但无法选字，用户无从反馈、
          // 我们无从诊断——真实错误落 frontend.log（dev/安装包均持久化）
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`TextLayer render failed (p${pageNo})`, e);
          logFrontend("error", `TextLayer 渲染失败 p${pageNo}: ${msg}`);
        }
      } catch (e) {
        if (cancelled) return;
        setFailed(true);
        console.error(`对照渲染 p${pageNo} 失败:`, e);
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      canvas.width = canvas.height = 0;
      delete container.dataset.ready;
      container.replaceChildren();
      invalidateIndex();
    };
  }, [visible, pdf, pageNo, scale, report, invalidateIndex, attempt]);

  // 手势拉伸：位图与文字层整体 transform 缩放（origin 顶心，页面列已按
  // liveZoom 定宽，视觉居中不变）；wrapper 显式高度占住缩放后的布局空间，
  // 后续页面不被叠压。factor=1（定稿/未渲染）时完全还原
  const factor = rendered ? liveZoom / rendered.scale : 1;

  return (
    <div
      ref={wrapRef}
      data-read-anchor={String(pageNo)}
      className="mb-4 flex justify-center"
      style={{ height: reserveH }}
    >
      {visible && (
        /* 贴合层：宽度由 canvas 撑起；pdfjs v6 TextLayer.render 会整体
            重写 textLayer 的 inline style，其宽高公式依赖 --total-scale-factor
            等变量——变量必须挂在 textLayer 之外（本层），经继承生效，
            挂在 textLayer 自身会被 render() 抹掉（实测文字层整体塌缩错位、
            有 span 但全部偏出画布，拖选无命中） */
        <div
          data-sel-host=""
          className="relative inline-block"
          style={
            {
              "--total-scale-factor": String(scale),
              "--scale-round-x": "1px",
              "--scale-round-y": "1px",
              transform: factor !== 1 ? `scale(${factor})` : undefined,
              transformOrigin: "top center",
            } as CSSProperties
          }
        >
          <canvas
            ref={canvasRef}
            className="bg-white shadow-sm"
          />
          <div className="selBars" aria-hidden="true" />
          <div data-reader-ink="pair" aria-hidden="true"/>
          <div
            ref={textRef}
            className="textLayer absolute inset-0"
            aria-hidden="true"
          />
          {failed && (
            <div role="alert" className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white text-sm text-slate-700">
              第 {pageNo} 页加载失败
              <button type="button" className="btn-secondary" onClick={() => retry((n) => n + 1)}>重试本页</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
