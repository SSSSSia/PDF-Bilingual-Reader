import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { usePdfStore } from "../stores/pdfStore";
import { useUiStore } from "../stores/uiStore";
import { useLibraryStore } from "../stores/libraryStore";
import { useSessionsStore } from "../stores/sessionsStore";
import { useConfigStore } from "../stores/configStore";
import {
  startTranslation,
  attach,
  currentTranslationKey,
  abandonTranslation,
  EXTRACT_DONE,
} from "../lib/translationManager";
import ConfirmDialog from "./common/ConfirmDialog";
import UploadModeToggle from "./common/UploadModeToggle";
import { startBabeldocUpload, openBabeldocDoc } from "../lib/babeldocUpload";
import { useBabelDocStore } from "../stores/babeldocStore";
import {
  openFileDialog,
  uploadFile,
  isTauri,
  openDoc,
  listRunningTranslations,
  renameDoc,
  cancelPipeline,
} from "../lib/bridge";
import { useDocThumbnails } from "../hooks/useDocThumbnails";
import type { DocMeta } from "../types";
import LoadingSpinner from "./common/LoadingSpinner";

/** 文献库每页条数。0 = 全部放在一页。偏好走 localStorage，不进 config.json。 */
const LIBRARY_PAGE_SIZE_KEY = "pdf-reader.libraryPageSize";
const LIBRARY_PAGE_SIZES = [12, 24, 48] as const;

function loadLibraryPageSize(): number {
  try {
    const raw = localStorage.getItem(LIBRARY_PAGE_SIZE_KEY);
    if (raw === "all") return 0;
    const n = Number(raw);
    if ((LIBRARY_PAGE_SIZES as readonly number[]).includes(n)) return n;
  } catch {
    /* localStorage 不可用 → 默认 12 */
  }
  return 12;
}

function saveLibraryPageSize(n: number): void {
  try {
    localStorage.setItem(LIBRARY_PAGE_SIZE_KEY, n === 0 ? "all" : String(n));
  } catch {
    /* 持久化失败不影响本页翻页 */
  }
}

/** 页码按钮：总页数少时全列，多时只留当前页前后和首尾。 */
function pageWindow(current: number, total: number): (number | "gap")[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const items: (number | "gap")[] = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) items.push("gap");
  for (let i = start; i <= end; i++) items.push(i);
  if (end < total - 1) items.push("gap");
  items.push(total);
  return items;
}

/**
 * 文献库：
 * - 左侧边栏（Layout/Sidebar）负责导航与文件夹分组，本页负责网格内容；
 * - /folder/:folderId 进入文件夹视图（标题为文件夹名，仅显示归档文献）；
 * - 卡片：小尺寸居中首页缩略图 + 两行标题 + 元信息，hover 出「⋯」移动菜单；
 * - 空状态保留整块拖拽上传区；有文献后仍支持整页拖入 PDF；
 * - 翻译进度内联显示，OCR 完成自动进入阅读页；点击卡片缓存秒开。
 */

export default function MainPage() {
  const { folderId } = useParams();
  const { pages, isLoading, error, result, setError } = usePdfStore();
  const { mode, uploadMode } = useUiStore();
  const { docs, folders, loaded, fetchAll, moveDoc, deleteDoc } =
    useLibraryStore();
  const sessions = useSessionsStore((s) => s.sessions);
  // 进行中的翻译任务：与"当前活跃阅读会话"解耦
  const runningJob = sessions.find((s) => s.job?.status === "running");
  const navigate = useNavigate();
  const [isDragging, setIsDragging] = useState(false);
  // 跳转时机由「全部翻译完成」提前到「pages 就绪（OCR 完成）」。
  // 用 ref 保证同一文件只跳一次；处理新文件时重置。
  const navigatedRef = useRef(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  // 删除文献的二次确认目标（null = 弹窗关闭）
  const [deletingDoc, setDeletingDoc] = useState<DocMeta | null>(null);
  // 重新翻译确认目标（按当前设置里的模型重跑；模型未变则命中旧译文）
  const [retranslateDoc, setRetranslateDoc] = useState<DocMeta | null>(null);
  // 本次重跑哪一条：双语对照 = BabelDOC 对照 PDF；重排版 = 自研管线
  const [retranslateWhich, setRetranslateWhich] = useState<
    "babeldoc" | "typeset"
  >("babeldoc");
  // 扩展：打开文献时发现后端仍在翻译 → 提示接管
  const [attachPrompt, setAttachPrompt] = useState<{
    jobId: string;
    filePath: string;
    title: string;
    progress: number;
    doc: DocMeta;
  } | null>(null);
  // 打开文献遇「提取缓存已不存在」（TEXT_LAYER_MODEL 版本熔断/缓存清空）
  // → 确认后重新提取并复用译文缓存
  const [reextract, setReextract] = useState<{ doc: DocMeta } | null>(null);
  const [query, setQuery] = useState("");
  const [pageSize, setPageSize] = useState(loadLibraryPageSize);
  const [page, setPage] = useState(1);
  const gridRef = useRef<HTMLUListElement>(null);
  // 「移动到文件夹」菜单当前展开的文档（null = 关闭）
  const [menuDoc, setMenuDoc] = useState<DocMeta | null>(null);
  // 行内重命名——卡片标题变输入框
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const thumbs = useDocThumbnails(docs);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  useEffect(() => {
    if (renamingId) renameInputRef.current?.select();
  }, [renamingId]);

  const startRename = (doc: DocMeta) => {
    setMenuDoc(null);
    setRenameDraft(doc.title);
    setRenamingId(doc.doc_id);
  };

  const commitRename = async () => {
    const docId = renamingId;
    const title = renameDraft.trim();
    setRenamingId(null);
    if (!docId || !title) return;
    try {
      await renameDoc(docId, title);
      await fetchAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // 自动跳转时机（实测反馈：原「pages 首次非空」跳太早——后端
  // 逐页提取，多页文档首次 page 就绪仅 progress≈8-10，落进阅读页时原文
  // 还在一页页长、布局持续跳动）。改为等提取阶段完成（progress≥EXTRACT_DONE，
  // 原文排版定型）才进入；此后译文仍逐段流入，边译边读不变。
  // 仅「本页挂载时 pages 为空 → 变就绪」才触发：用户翻译途中主动回到
  // 文献库（挂载时已就绪）不会被弹回阅读页。
  const pagesWereEmptyRef = useRef(pages.length === 0);
  // extractReady 含「已 done」分支：缓存全命中的重提取秒级完成，首轮 poll
  // 即 done（isLoading 已置 false、无 running 态会话），只认 running 会错过
  // 跳转窗口（2026-09-16 用户实测重提取不跳转）
  const extractReady =
    (!!runningJob && (runningJob.job?.progress ?? 0) >= EXTRACT_DONE) ||
    !!result;
  useEffect(() => {
    if (
      (isLoading || result) &&
      extractReady &&
      pages.length > 0 &&
      pagesWereEmptyRef.current &&
      !navigatedRef.current
    ) {
      navigatedRef.current = true;
      navigate(mode === "inline" ? "/reader/inline" : "/reader/bilingual");
    }
  }, [isLoading, result, extractReady, pages, mode, navigate]);

  const handlePath = async (selected: string, displayName?: string) => {
    if (!selected.toLowerCase().endsWith(".pdf")) {
      return;
    }
    // 无 Key 前置拦截：configLoaded 三态防启动误报，
    // 后端 run_pipeline 入口也会 fail-fast，这里省一次无效上传。
    // 错误文案含"API Key"→ 下方错误卡自动出现"前往设置"引导按钮。
    const { configLoaded, isConfigured } = useConfigStore.getState();
    if (configLoaded && !isConfigured) {
      setError("请先在设置中配置 API Key，再添加文章");
      return;
    }
    // 同一时间仅 1 个翻译任务（后端支持并发，先按当前需求收口）；
    // 翻译不再占用阅读会话——进行中可自由打开其他文献
    if (currentTranslationKey()) {
      setError("已有翻译任务进行中，请等待完成后再添加新任务");
      return;
    }
    // 优先用调用方透传的原始文件名：拖拽/浏览器上传落库后路径是
    // <sha1>.pdf 副本，从路径拆只能得到哈希串
    const fileName = displayName || selected.split(/[\\/]/).pop() || selected;
    // 跟随添加页选定的翻译模式（localStorage 记忆）：BabelDOC 对照
    // 不走自研管线，入库后直接对照生成（完成就地渲染）
    if (useUiStore.getState().uploadMode === "babeldoc") {
      // 生成器与主翻译并发是内存耗尽风险（DualPdfPage 门禁同口径）
      if (currentTranslationKey()) {
        setError("已有翻译任务进行中，BabelDOC 对照需等待其完成后再添加");
        return;
      }
      navigatedRef.current = true; // 不走 pages 就绪 effect（该 effect 只服务重排版管线）
      const err = await startBabeldocUpload(selected, fileName);
      if (err) {
        setError(err);
        return;
      }
      navigate("/reader/bilingual");
      return;
    }
    // 不 await 轮询完成：跳转仍由上方 pages 就绪 effect 驱动；
    // 轮询在 translationManager 后台进行，MainPage 卸载不受影响。
    navigatedRef.current = false;
    pagesWereEmptyRef.current = true; // 本页发起的新翻译：pages 就绪后自动跳转
    const r = await startTranslation(selected, fileName);
    if (!r.ok) setError(r.reason);
  };

  const handleBrowse = async () => {
    const picked = await openFileDialog();
    if (!picked) return;
    await handlePath(picked.path, picked.name);
  };

  // HTML5 拖拽上传（主通道）：drop 的 File 走字节流上传（/api/upload 落库）
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const dropped = e.dataTransfer.files?.[0];
    if (!dropped) return;
    // 非 PDF 明确告知（与添加页同文案），静默忽略会让用户以为拖拽没反应
    if (!dropped.name.toLowerCase().endsWith(".pdf")) {
      setError("仅支持 PDF 文件");
      return;
    }
    const up = await uploadFile(dropped);
    if (up) await handlePath(up.path, up.name);
  };

  /** 点击进度卡进入翻译会话：若当前活跃会话不是这一篇，
   * 先快照停靠当前会话并换入翻译会话，再导航——不打断正在读的文献。 */
  const handleProgressClick = () => {
    if (!runningJob) return;
    // 提取未完成（原文未排版定型）时进入只会看到不完整空页，禁止
    if ((runningJob.job?.progress ?? 0) < EXTRACT_DONE) return;
    if (usePdfStore.getState().sessionKey !== runningJob.key) {
      useSessionsStore.getState().activate(runningJob.key);
    }
    navigatedRef.current = true;
    navigate(mode === "inline" ? "/reader/inline" : "/reader/bilingual");
  };

  /** 打开已翻译文章：已有页签直接激活；否则停靠当前会话
   * → 缓存重建秒开 → 注册新会话。翻译进行中不再互斥（轮询已后台化）。 */
  const handleOpenDoc = async (
    doc: DocMeta,
    opts?: { skipAttachCheck?: boolean },
  ) => {
    if (openingId) return;
    const sessions = useSessionsStore.getState();
    // BabelDOC 上传模式文档：无自研管线缓存，不走 openDoc 重建；
    // 对照视图打开（缓存命中秒开，任务丢失由生成页确认卡兜底重生成）
    if (doc.reader === "babeldoc") {
      if (!doc.file_exists) {
        setError("源 PDF 已不在库内，无法打开对照视图");
        return;
      }
      openBabeldocDoc(doc.file_path, doc.doc_id, doc.title);
      navigatedRef.current = true;
      navigate("/reader/bilingual");
      return;
    }
    // 已是该活跃会话（或内存中装的就是这一篇但未登记）→ 直接回阅读页
    if (usePdfStore.getState().sessionKey === doc.doc_id) {
      navigatedRef.current = true;
      navigate(mode === "inline" ? "/reader/inline" : "/reader/bilingual");
      return;
    }
    // 已有页签 → 快照交换激活
    if (sessions.getByKey(doc.doc_id)) {
      sessions.activate(doc.doc_id);
      navigatedRef.current = true;
      navigate(mode === "inline" ? "/reader/inline" : "/reader/bilingual");
      return;
    }
    setOpeningId(doc.doc_id);
    setMenuDoc(null);
    setError(null);
    // 扩展：该文档的翻译仍在后端运行（上传后 F5/关开应用场景）
    // → 提示接管继续，而非按"已完成"打开（此刻缓存只有部分页）
    if (!opts?.skipAttachCheck) {
      const running = await listRunningTranslations().catch(() => []);
      const hit = running.find(
        (r) =>
          r.file_path.toLowerCase() === doc.file_path.toLowerCase() ||
          r.file_path.split(/[\\/]/).pop()?.toLowerCase() ===
            doc.file_path.split(/[\\/]/).pop()?.toLowerCase(),
      );
      if (hit) {
        setOpeningId(null);
        setAttachPrompt({
          jobId: hit.job_id,
          filePath: doc.file_path,
          title: doc.title,
          progress: Math.round(hit.progress),
          doc,
        });
        return;
      }
    }
    try {
      const r = await openDoc(doc.doc_id);
      // 停靠当前活跃会话（可能是另一篇文献，也可能是翻译中的任务）
      sessions.captureActive();
      const pdf = usePdfStore.getState();
      pdf.setFile({
        name: `${doc.title}.pdf`,
        size: 0,
        type: "application/pdf",
        path: r.file_exists ? doc.file_path : "",
      } as any);
      // 源文件缺失：filePath 置 null（原版模式/式按钮自动禁用），对照/紧跟纯缓存可用
      pdf.setFilePath(r.file_exists ? doc.file_path : null);
      pdf.setPages(r.pages);
      pdf.setResult(null);
      pdf.setCurrentPage(0);
      pdf.setError(null);
      pdf.setLoading(false);
      pdf.setProgress(0);
      pdf.setSessionKey(doc.doc_id);
      sessions.register({
        key: doc.doc_id,
        title: doc.title,
        kind: "doc",
        reader: doc.reader,
        snapshot: {
          filePath: r.file_exists ? doc.file_path : null,
          fileName: `${doc.title}.pdf`,
          pages: r.pages,
          currentPage: 0,
          result: null,
          error: null,
        },
      });
      navigatedRef.current = true; // 直接导航，避免 pages effect 重复跳转
      navigate(mode === "inline" ? "/reader/inline" : "/reader/bilingual");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 提取缓存失效且源文件路径在：给一键重提取入口，点卡片不再死路
      if (msg.includes("提取缓存") && doc.file_path) {
        setReextract({ doc });
      } else {
        setError(msg);
      }
    } finally {
      setOpeningId(null);
    }
  };

  const currentFolder = folderId
    ? folders.find((f) => f.folder_id === folderId)
    : undefined;

  const folderDocs = useMemo(
    () =>
      folderId ? docs.filter((d) => d.folder_id === folderId) : docs,
    [docs, folderId],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return folderDocs;
    return folderDocs.filter((d) => d.title.toLowerCase().includes(q));
  }, [folderDocs, query]);

  const pageCount =
    pageSize === 0 || filtered.length === 0
      ? 1
      : Math.ceil(filtered.length / pageSize);
  const safePage = Math.min(page, pageCount);
  const visibleDocs = useMemo(() => {
    if (pageSize === 0) return filtered;
    const start = (safePage - 1) * pageSize;
    return filtered.slice(start, start + pageSize);
  }, [filtered, pageSize, safePage]);

  const goPage = (n: number) => {
    setPage(Math.min(pageCount, Math.max(1, n)));
    gridRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  useEffect(() => {
    setPage(1);
  }, [folderId]);

  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  const hasDocs = folderDocs.length > 0;

  return (
    <div
      className="relative mx-auto max-w-5xl"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={handleDrop}
    >
      {/* 整页拖入提示层（有文献时拖拽反馈；空状态由大拖拽区自行高亮） */}

      {isDragging && hasDocs && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-blue-500 bg-blue-50/80 dark:border-blue-400 dark:bg-blue-900/30">
          <p className="text-sm font-medium text-blue-600 dark:text-blue-300">
            松开即可开始翻译
          </p>
        </div>
      )}

      {/* 页头：标题 + 添加文章按钮 */}

      <header className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
          {currentFolder ? currentFolder.name : "文献库"}
        </h1>
        <button
          onClick={() => navigate("/add")}
          className="btn-primary inline-flex items-center gap-1.5"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            className="h-4 w-4"
            aria-hidden="true"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
          添加文章
        </button>
      </header>

      {/* 空状态：整块拖拽上传区作主视觉（入口不丢弃）；文件夹不存在单独提示 */}

      {loaded && folderId && !currentFolder && (
        <p className="mt-10 text-center text-sm text-slate-500 dark:text-slate-400">
          该文件夹不存在或已被删除。
        </p>
      )}
      {loaded && !folderId && !hasDocs && (
        <div>
          {/* 翻译模式选择：与添加页同款卡片，主页上传同样按所选模式分流 */}
          <p className="mt-8 text-sm font-medium text-slate-700 dark:text-slate-300">
            选择翻译模式
          </p>
          <div className="mt-3">
            <UploadModeToggle />
          </div>
          <div
            role="button"
            tabIndex={0}
            aria-label="拖入或选择 PDF 文件开始翻译"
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
            className={`mt-5 flex cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-16 text-center transition-colors duration-150 sm:py-20 ${
              isDragging
                ? "border-blue-500 bg-blue-50 dark:border-blue-400 dark:bg-blue-900/20"
                : "border-slate-300 hover:border-blue-400 hover:bg-white dark:border-slate-600 dark:hover:border-blue-500 dark:hover:bg-slate-800/60"
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-12 w-12 text-slate-300 dark:text-slate-600"
              aria-hidden="true"
            >
              <path d="M14.5 3H7a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 7 21h10a1.5 1.5 0 0 0 1.5-1.5V7L14.5 3z" />
              <path d="M14.5 3v4h4" />
              <path d="M12 11v6M9.5 14.5 12 17l2.5-2.5" />
            </svg>
            <p className="text-base font-medium text-slate-900 dark:text-slate-100">
              {isDragging ? "松开即可开始翻译" : "将 PDF 拖放到这里"}
            </p>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              或点击选择文件 ·{" "}
              {uploadMode === "babeldoc"
                ? "生成完成后自动打开对照视图"
                : "翻译完成后自动加入文献库"}
            </p>
          </div>
        </div>
      )}

      {!loaded && (
        <div className="mt-8">
          <LoadingSpinner text="加载文献库…" />
        </div>
      )}

      {/* 计数 + 搜索行：有文献，或文件夹视图（空文件夹也显示，避免整页空白） */}

      {(hasDocs || (loaded && currentFolder)) && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <p className="shrink-0 text-sm text-slate-500 dark:text-slate-400">
              共 {folderDocs.length} 篇文献
            </p>
            {hasDocs && (
              <label className="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400">
                每页
                <select
                  aria-label="每页文献数量"
                  value={pageSize === 0 ? "all" : String(pageSize)}
                  onChange={(e) => {
                    const next = e.target.value === "all" ? 0 : Number(e.target.value);
                    setPageSize(next);
                    saveLibraryPageSize(next);
                    setPage(1);
                  }}
                  className="input-field !w-[5.5rem]"
                >
                  {LIBRARY_PAGE_SIZES.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                  <option value="all">全部</option>
                </select>
              </label>
            )}
          </div>
          <div className="relative w-56 sm:w-64">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-slate-500"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="搜索文献"
              aria-label="搜索文献"
              className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-blue-400"
            />
          </div>
        </div>
      )}

      {/* 翻译进行中：内联进度卡（后台轮询驱动，与活跃阅读会话解耦；
          提取完成（progress≥30，原文排版定型）后才可点击进入阅读页） */}
      {runningJob && runningJob.job && (
        <div
          role="button"
          tabIndex={0}
          onClick={handleProgressClick}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              handleProgressClick();
            }
          }}
          title={
            runningJob.job.progress >= EXTRACT_DONE
              ? "点击进入阅读页（翻译继续中，可边译边读）"
              : "正在结构化解析原文（公式/版式识别），完成后自动进入"
          }
          className={`card mt-5 px-4 py-3.5 animate-fade-in transition-colors duration-150 ${
            runningJob.job.progress >= EXTRACT_DONE
              ? "cursor-pointer hover:border-blue-400 dark:hover:border-blue-500"
              : "cursor-default"
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 truncate text-sm text-slate-700 dark:text-slate-300">
              {runningJob.job.progress >= EXTRACT_DONE
                ? "正在翻译："
                : "结构化解析原文："}
              <span className="font-medium text-slate-900 dark:text-slate-100">
                {runningJob.snapshot.fileName}
              </span>
              {runningJob.job.progress >= EXTRACT_DONE && (
                <span className="ml-2 text-xs text-blue-600 dark:text-blue-400">
                  点击进入 →
                </span>
              )}
            </p>
            <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
              {Math.round(runningJob.job.progress)}%
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={Math.round(runningJob.job.progress)}
            aria-valuemin={0}
            aria-valuemax={100}
            className="mt-2.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
            style={{ height: 6 }}
          >
            <div
              className="h-full rounded-full bg-blue-600 transition-all duration-300"
              style={{
                width: `${Math.max(2, Math.round(runningJob.job.progress))}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* 文献网格：小尺寸居中首页缩略图卡片（3 列） */}

      {hasDocs && filtered.length > 0 && (
        <ul
          ref={gridRef}
          className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
        >
          {visibleDocs.map((d) => (
            <li key={d.doc_id} className="group relative">
              {/* 卡片主体（div+role：内部还要放「⋯」按钮，避免 button 嵌套） */}

              <div
                role="button"
                tabIndex={0}
                onClick={() => void handleOpenDoc(d)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    void handleOpenDoc(d);
                  }
                }}
                title={
                  d.file_exists === false
                    ? "源 PDF 已移动/删除：对照与紧跟模式可用，原版模式不可用"
                    : "打开已翻译文件"
                }
                className={`card h-full cursor-pointer p-3 transition-colors duration-150 hover:border-slate-400 dark:hover:border-slate-500 ${
                  openingId ? "cursor-wait opacity-60" : ""
                }`}
              >
                {/* 缩略图：小尺寸居中（白边留白），不再整卡满铺。
                    reader=babeldoc 仅驱动打开行为（直进对照视图），
                    不做视觉分类标记（与文献库不按模式分类的口径一致） */}

                <div className="flex h-44 items-center justify-center overflow-hidden rounded-lg bg-slate-100 p-3 dark:bg-slate-800">
                  {thumbs[d.doc_id] ? (
                    <img
                      src={thumbs[d.doc_id]}
                      alt=""
                      className="max-h-full max-w-full rounded-sm object-contain shadow-sm ring-1 ring-slate-200 dark:ring-slate-700"
                      draggable={false}
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-1.5 text-slate-400 dark:text-slate-500">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="h-9 w-9"
                        aria-hidden="true"
                      >
                        <path d="M14.5 3H7a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 7 21h10a1.5 1.5 0 0 0 1.5-1.5V7L14.5 3z" />
                        <path d="M14.5 3v4h4" />
                      </svg>
                      <span className="text-xs font-medium tracking-wide">
                        {d.file_exists === false ? "源文件缺失" : "PDF"}
                      </span>
                    </div>
                  )}
                </div>
                {/* 标题（两行截断） + 元信息；行内重命名态切换为输入框 */}

                <div className="px-1 pb-1 pt-2.5">
                  {renamingId === d.doc_id ? (
                    <input
                      ref={renameInputRef}
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void commitRename();
                        if (e.key === "Escape") setRenamingId(null);
                      }}
                      onBlur={() => void commitRename()}
                      onClick={(e) => e.stopPropagation()}
                      maxLength={100}
                      className="w-full rounded-md border border-blue-500 px-1.5 py-1 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:bg-slate-800 dark:text-slate-100"
                      aria-label="重命名文献"
                    />
                  ) : (
                    <p
                      className="line-clamp-2 min-h-[2.5em] text-sm font-medium leading-snug text-slate-900 dark:text-slate-100"
                      title={d.title}
                    >
                      {d.title}
                    </p>
                  )}
                  <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                    {d.reader === "babeldoc" && d.status !== "done"
                      ? "对照生成中…"
                      : `${d.translated_at}${d.page_count ? ` · ${d.page_count} 页` : ""}`}
                  </p>
                </div>
              </div>

              {/* 「⋯」移动到文件夹菜单（hover 显现；阻止冒泡不触发打开） */}

              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuDoc(menuDoc?.doc_id === d.doc_id ? null : d);
                }}
                title="操作"
                aria-label={`${d.title} 的操作`}
                className={`absolute right-4 top-4 z-10 rounded-md bg-white/90 p-1 text-slate-500 shadow-sm ring-1 ring-slate-200 transition-opacity duration-150 hover:text-slate-800 dark:bg-slate-900/90 dark:ring-slate-700 dark:hover:text-slate-100 ${
                  menuDoc?.doc_id === d.doc_id
                    ? "opacity-100"
                    : "opacity-0 group-hover:opacity-100"
                }`}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  className="h-4 w-4"
                  aria-hidden="true"
                >
                  <circle cx="5" cy="12" r="1.6" />
                  <circle cx="12" cy="12" r="1.6" />
                  <circle cx="19" cy="12" r="1.6" />
                </svg>
              </button>
              {menuDoc?.doc_id === d.doc_id && (
                <>
                  {/* 点击菜单外区域关闭 */}

                  <div
                    className="fixed inset-0 z-20"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuDoc(null);
                    }}
                  />
                  <div className="absolute right-4 top-11 z-30 w-44 rounded-lg border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        startRename(d);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-slate-700 transition-colors duration-150 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      >
                        <path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
                      </svg>
                      重命名
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuDoc(null);
                        if (d.file_exists === false) {
                          setError("源 PDF 已不在库内，无法重新翻译");
                          return;
                        }
                        setRetranslateWhich(
                          d.reader === "babeldoc" ? "babeldoc" : "typeset",
                        );
                        setRetranslateDoc(d);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-slate-700 transition-colors duration-150 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      >
                        <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
                        <path d="M3 21v-5h5" />
                        <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" />
                        <path d="M21 3v5h-5" />
                      </svg>
                      重新翻译
                    </button>
                    <div className="my-1 border-t border-slate-100 dark:border-slate-700" />
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuDoc(null);
                        setDeletingDoc(d);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-red-600 transition-colors duration-150 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/25"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                      >
                        <path d="M3 6h18" />
                        <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
                        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                        <path d="M10 11v6M14 11v6" />
                      </svg>
                      删除文献
                    </button>
                    <p className="px-3 py-1.5 text-xs font-semibold text-slate-400 dark:text-slate-500">
                      移动到文件夹
                    </p>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void moveDoc(d.doc_id, null).then(() => setMenuDoc(null));
                      }}
                      className="flex w-full items-center justify-between px-3 py-1.5 text-left text-sm text-slate-700 transition-colors duration-150 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700"
                    >
                      未分类
                      {!d.folder_id && (
                        <span className="text-xs text-blue-600 dark:text-blue-400">✓</span>
                      )}
                    </button>
                    {folders.map((f) => (
                      <button
                        key={f.folder_id}
                        onClick={(e) => {
                          e.stopPropagation();
                          void moveDoc(d.doc_id, f.folder_id).then(() =>
                            setMenuDoc(null),
                          );
                        }}
                        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-sm text-slate-700 transition-colors duration-150 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        <span className="min-w-0 truncate">{f.name}</span>
                        {d.folder_id === f.folder_id && (
                          <span className="shrink-0 text-xs text-blue-600 dark:text-blue-400">✓</span>
                        )}
                      </button>
                    ))}
                    {folders.length === 0 && (
                      <p className="px-3 py-1.5 text-xs text-slate-400 dark:text-slate-500">
                        尚无文件夹，可在左侧新建
                      </p>
                    )}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {hasDocs && filtered.length > 0 && pageSize !== 0 && pageCount > 1 && (
        <nav
          aria-label="文献分页"
          className="mt-4 flex flex-wrap items-center justify-between gap-3"
        >
          <p className="text-sm text-slate-500 dark:text-slate-400">
            第 {(safePage - 1) * pageSize + 1}–{Math.min(safePage * pageSize, filtered.length)} 篇
          </p>
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              className="btn-secondary h-8 px-2.5 text-xs"
              disabled={safePage <= 1}
              onClick={() => goPage(safePage - 1)}
            >
              上一页
            </button>
            {pageWindow(safePage, pageCount).map((item, i) =>
              item === "gap" ? (
                <span
                  key={`gap-${i}`}
                  className="px-1 text-sm text-slate-400"
                  aria-hidden="true"
                >
                  …
                </span>
              ) : (
                <button
                  key={item}
                  type="button"
                  aria-label={`第 ${item} 页`}
                  aria-current={item === safePage ? "page" : undefined}
                  onClick={() => goPage(item)}
                  className={`h-8 min-w-8 rounded-lg px-2 text-sm tabular-nums transition-colors duration-150 ${
                    item === safePage
                      ? "bg-blue-600 font-medium text-white"
                      : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                  }`}
                >
                  {item}
                </button>
              ),
            )}
            <button
              type="button"
              className="btn-secondary h-8 px-2.5 text-xs"
              disabled={safePage >= pageCount}
              onClick={() => goPage(safePage + 1)}
            >
              下一页
            </button>
          </div>
        </nav>
      )}

      {/* 空文件夹：虚线空态提示（计数/搜索行已在上方显示） */}

      {loaded && currentFolder && !hasDocs && (
        <div className="mt-6 flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-300 px-6 py-14 text-center dark:border-slate-600">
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
            <path d="M4 5h5l2 2.5h9V19a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 3 19V6.5A1.5 1.5 0 0 1 4.5 5z" />
          </svg>
          <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
            该文件夹暂无文献
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            在文献库中点击卡片右上角「⋯」即可将文献移入
          </p>
        </div>
      )}

      {/* 搜索/过滤无结果 */}

      {hasDocs && filtered.length === 0 && (
        <p className="mt-10 text-center text-sm text-slate-500 dark:text-slate-400">
          {query.trim()
            ? `没有匹配「${query}」的文献`
            : "该文件夹暂无文献 · 通过卡片右上角「⋯」归档"}
        </p>
      )}

      {openingId && (
        <div className="mt-4 animate-fade-in">
          <LoadingSpinner text="正在打开…" />
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-800/60 dark:bg-red-900/20 animate-fade-in"
        >
          <p className="text-sm text-red-700 dark:text-red-300">
            {String(error)}
          </p>
          {/* Key 平时不再打扰；仅认证类失败时才引导进入设置 */}

          {/401|403|api[ _-]?key|认证|unauthorized|invalid[ _-]?key/i.test(
            String(error),
          ) && (
            <button
              onClick={() => navigate("/config")}
              className="mt-2 text-sm font-medium text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
            >
              前往设置检查 API Key →
            </button>
          )}
        </div>
      )}

      {/* 扩展：打开文献时发现翻译仍在跑 → 提示接管 */}

      <ConfirmDialog
        open={attachPrompt !== null}
        title="检测到未完成的翻译"
        description={
          attachPrompt
            ? `「${attachPrompt.title}」仍在后台翻译中（当前 ${attachPrompt.progress}%）。继续后将恢复进度与实时译文；选择「直接打开」可先查看已翻译部分，不打断后台任务。`
            : ""
        }
        confirmText="继续翻译"
        cancelText="直接打开"
        onConfirm={() => {
          if (!attachPrompt) return;
          // 提取未完成（排版未定型）时只接管不进入：主页进度卡的自动跳转
          // 会在 ≥EXTRACT_DONE 时兜底入场
          const ready = attachPrompt.progress >= EXTRACT_DONE;
          const r = attach(attachPrompt.jobId, attachPrompt.filePath);
          setAttachPrompt(null);
          if (r.ok && ready) {
            navigatedRef.current = true;
            navigate(mode === "inline" ? "/reader/inline" : "/reader/bilingual");
          }
        }}
        onCancel={() => {
          const p = attachPrompt;
          setAttachPrompt(null);
          if (p) void handleOpenDoc(p.doc, { skipAttachCheck: true });
        }}
      />

      {/* 提取缓存失效（应用升级熔断/缓存清空）→ 确认后重新提取 */}

      <ConfirmDialog
        open={reextract !== null}
        title={`「${reextract?.doc.title ?? ""}」的提取缓存已失效`}
        description="应用升级后需要重新提取原文排版。将复用已有译文，只有变化的段落（如标题）会重新翻译，几乎不产生新费用。需要源文件仍在原位置。"
        confirmText="重新提取并打开"
        onConfirm={() => {
          const doc = reextract?.doc;
          setReextract(null);
          if (!doc?.file_path) return;
          const { configLoaded, isConfigured } = useConfigStore.getState();
          if (configLoaded && !isConfigured) {
            setError("请先在设置中配置 API Key，再添加文章");
            return;
          }
          if (currentTranslationKey()) {
            setError("已有翻译任务进行中，请等待完成后再添加新任务");
            return;
          }
          navigatedRef.current = false;
          pagesWereEmptyRef.current = true;
          void startTranslation(
            doc.file_path,
            `${doc.title}.pdf`,
          ).then((r) => {
            if (!r.ok) setError(r.reason);
          });
        }}
        onCancel={() => setReextract(null)}
      />

      {/* 重新翻译：每次自选重跑哪一条。缓存键含模型，
          换过模型才会真正请求接口；没换则秒开已有译文。另一条不动。 */}

      <ConfirmDialog
        open={retranslateDoc !== null}
        wide
        title={`重新翻译「${retranslateDoc?.title ?? ""}」`}
        description="按设置里当前的模型重做所选的那一份。模型或目标语言与上次相同则沿用已有结果，不重复计费。另一份保持不动。"
        confirmText="重新翻译"
        cancelText="取消"
        onConfirm={() => {
          const doc = retranslateDoc;
          const which = retranslateWhich;
          setRetranslateDoc(null);
          if (!doc?.file_path) return;
          const { configLoaded, isConfigured } = useConfigStore.getState();
          if (configLoaded && !isConfigured) {
            setError("请先在设置中配置 API Key，再重新翻译");
            return;
          }
          if (currentTranslationKey()) {
            setError("已有翻译任务进行中，请等待完成后再重新翻译");
            return;
          }
          if (useBabelDocStore.getState().phase === "running") {
            setError("已有对照生成任务进行中，请等待完成或取消后再重新翻译");
            return;
          }
          // 丢掉这篇的旧阅读会话，避免页签仍停在换模型前的译文上
          useSessionsStore.getState().remove(doc.doc_id);
          if (which === "babeldoc") {
            navigatedRef.current = true;
            void useBabelDocStore
              .getState()
              .start(doc.file_path, { force: true })
              .then(() => {
                const bdoc = useBabelDocStore.getState();
                if (bdoc.phase === "error") {
                  setError(bdoc.error || "重新翻译启动失败");
                  return;
                }
                openBabeldocDoc(doc.file_path, doc.doc_id, doc.title);
                navigate("/reader/bilingual");
              });
            return;
          }
          navigatedRef.current = false;
          pagesWereEmptyRef.current = true;
          void startTranslation(doc.file_path, `${doc.title}.pdf`).then((r) => {
            if (!r.ok) setError(r.reason);
          });
        }}
        onCancel={() => setRetranslateDoc(null)}
      >
        <div
          role="radiogroup"
          aria-label="重新翻译的内容"
          className="mt-3 space-y-2"
        >
          {(
            [
              {
                id: "babeldoc" as const,
                title: "双语对照",
                desc: "重新生成原版排版的对照 PDF",
              },
              {
                id: "typeset" as const,
                title: "重排版",
                desc: "重新提取并翻译，左右对照、紧跟和点击翻译共用这一份",
              },
            ] as const
          ).map((o) => {
            const active = retranslateWhich === o.id;
            return (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setRetranslateWhich(o.id)}
                className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors duration-150 ${
                  active
                    ? "border-blue-500 bg-blue-50/70 dark:border-blue-400 dark:bg-blue-900/20"
                    : "border-slate-200 hover:border-blue-300 dark:border-slate-600 dark:hover:border-blue-500"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 ${
                    active
                      ? "border-blue-600 bg-blue-600 ring-2 ring-white ring-inset dark:border-blue-400 dark:bg-blue-400 dark:ring-slate-800"
                      : "border-slate-300 bg-white dark:border-slate-500 dark:bg-slate-700"
                  }`}
                />
                <span>
                  <span className="block text-sm font-medium text-slate-900 dark:text-slate-100">
                    {o.title}
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    {o.desc}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </ConfirmDialog>

      {/* 删除文献：二次确认（清理索引条目/快照图/库内副本，翻译缓存保留） */}

      <ConfirmDialog
        open={deletingDoc !== null}
        title={`删除「${deletingDoc?.title ?? ""}」`}
        description="将从文献库移除该文章，并清理其快照图与库内文件副本。翻译缓存仍保留——重新上传同一 PDF 可立即恢复，但文献本身不可恢复。"
        confirmText="删除"
        cancelText="取消"
        onConfirm={() => {
          const d = deletingDoc;
          setDeletingDoc(null);
          if (!d) return;
          // 联动取消进行中的翻译任务：页签/进度卡随会话移除，后端在
          // 页边界停机且不回写索引（否则任务完成后已删文献会重新出现）
          const jobSess = useSessionsStore
            .getState()
            .sessions.find(
              (s) =>
                s.kind === "job" &&
                s.key.startsWith(d.doc_id) &&
                s.job?.status === "running",
            );
          if (jobSess) {
            cancelPipeline(jobSess.key).catch(() => {
              /* 取消失败不阻塞删除：后端最多跑完这次任务（缓存照常） */
            });
            abandonTranslation(jobSess.key);
            useSessionsStore.getState().close(jobSess.key);
          }
          void deleteDoc(d.doc_id).catch((e) =>
            setError(e instanceof Error ? e.message : String(e)),
          );
        }}
        onCancel={() => setDeletingDoc(null)}
      />
    </div>
  );
}
