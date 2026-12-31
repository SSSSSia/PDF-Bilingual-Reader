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
import { openBabeldocDoc, startBabeldocUpload } from "../lib/babeldocUpload";
import { requestReaderJump } from "../lib/readerNavigation";
import { useImportQueue } from "../lib/libraryImport";
import { useLibraryImport, ImportQueuePanel } from "./LibraryImport";
import LibraryResults from "./LibraryResults";
import { ReflowDialog } from "./reader/ReflowPreview";
import ReaderIcon from "./reader/ReaderIcon";
import { useBabelDocStore } from "../stores/babeldocStore";
import {
  type LibraryHit,
  openDoc,
  listRunningTranslations,
  renameDoc,
  cancelPipeline,
} from "../lib/bridge";
import { useDocThumbnails } from "../hooks/useDocThumbnails";
import type { DocMeta, PipelineResult } from "../types";
import LoadingSpinner from "./common/LoadingSpinner";

/** 文献库每页条数。0 = 全部放在一页。偏好走 localStorage，不进 config.json。 */
const LIBRARY_PAGE_SIZE_KEY = "pdf-reader.libraryPageSize";
const LIBRARY_PAGE_SIZES = [12, 24, 48] as const;

function retryLabel(doc: DocMeta | null) {
  if (doc?.status === "local") return "开始翻译";
  if (doc?.status === "interrupted") return doc.reader === "babeldoc" ? "重新生成对照" : "继续翻译";
  return doc?.status === "failed" ? "重试翻译" : "重新翻译";
}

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
  const canResume = runningJob?.kind === "doc" || (runningJob?.job?.progress ?? 0) >= EXTRACT_DONE;
  const navigate = useNavigate();
  // 跳转时机由「全部翻译完成」提前到「pages 就绪（OCR 完成）」。
  // 用 ref 保证同一文件只跳一次；处理新文件时重置。
  // 读者从正在补跑重排的文献返回文献库，任务完成时留在文献库。
  const navigatedRef = useRef(runningJob?.kind === "doc");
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
  const [fullText, setFullText] = useState("");
  const [pageSize, setPageSize] = useState(loadLibraryPageSize);
  const [page, setPage] = useState(1);
  const gridRef = useRef<HTMLUListElement>(null);
  // 「移动到文件夹」菜单当前展开的文档（null = 关闭）
  const [menuDoc, setMenuDoc] = useState<DocMeta | null>(null);
  const [studyDoc, setStudyDoc] = useState<DocMeta | null>(null);
  // 行内重命名——卡片标题变输入框
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void fetchAll().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [fetchAll, setError]);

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
      useSessionsStore.setState((state) => ({
        sessions: state.sessions.map((s) =>
          s.key === docId || s.key.startsWith(`${docId}_`) ? { ...s, title } : s,
        ),
      }));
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
  const { handleDrop, handleBrowse, handleLocalBrowse, isDragging, setIsDragging, batchDialog, readingLocally } =
    useLibraryImport(setError, (isBabeldoc) => {
      navigatedRef.current = isBabeldoc;
      pagesWereEmptyRef.current = !isBabeldoc;
    }, folderId);
  // extractReady 含「已 done」分支：缓存全命中的重提取秒级完成，首轮 poll
  // 即 done（isLoading 已置 false、无 running 态会话），只认 running 会错过
  // 跳转窗口（2026-09-16 用户实测重提取不跳转）
  const extractReady =
    (!!runningJob && (runningJob.job?.progress ?? 0) >= EXTRACT_DONE) ||
    !!result;
  useEffect(() => {
    if (studyDoc || readingLocally) {
      navigatedRef.current = true;
      return;
    }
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
  }, [isLoading, result, extractReady, pages, mode, navigate, studyDoc, readingLocally]);

  /** 点击进度卡进入翻译会话：若当前活跃会话不是这一篇，
   * 先快照停靠当前会话并换入翻译会话，再导航——不打断正在读的文献。 */
  const handleProgressClick = () => {
    // 新建任务要等提取完成，已有文献随时可以回到原标签。
    if (!runningJob || !canResume) return;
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
    opts?: { skipAttachCheck?: boolean; hit?: LibraryHit },
  ) => {
    if (openingId) return;
    if (doc.status === "local" && !doc.active_version) {
      if (doc.file_exists === false) setError("库内原文已丢失，请用本地阅读重新添加同一份 PDF");
      else setStudyDoc(doc);
      return;
    }
    const sessions = useSessionsStore.getState();
    // 重新接管时可能只有任务标签，不能再为同一文献打开一个空对照标签。
    if (runningJob?.kind === "job" && runningJob.job?.id.startsWith(`${doc.doc_id}_`)) {
      if (canResume) handleProgressClick();
      else setError("正在提取原文，完成后可点击进度卡进入阅读页");
      return;
    }
    // BabelDOC 上传模式文档：无自研管线缓存，不走 openDoc 重建；
    // 对照视图打开（缓存命中秒开，任务丢失由生成页确认卡兜底重生成）
    if (doc.reader === "babeldoc" && !doc.active_version && !opts?.hit) {
      if (!doc.file_exists) {
        setError("源 PDF 已不在库内，无法打开对照视图");
        return;
      }
      openBabeldocDoc(doc.file_path, doc.doc_id, doc.title);
      navigatedRef.current = true;
      navigate("/reader/bilingual");
      return;
    }
    // 检索命中时读取索引对应的版本，避免落在页签中手动选择的其他版本。
    const existing = sessions.getByKey(doc.doc_id);
    if (!opts?.hit && existing && (!doc.active_version || existing.snapshot.pages.length)) {
      if (usePdfStore.getState().sessionKey !== doc.doc_id) sessions.activate(doc.doc_id);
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
      if (runningJob?.snapshot.filePath === doc.file_path) {
        setOpeningId(null);
        if (canResume) handleProgressClick();
        else setError("正在提取原文，完成后可点击进度卡进入阅读页");
        return;
      }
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
      const r = await openDoc(doc.doc_id, opts?.hit ? doc.active_version : undefined);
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
      const opened: PipelineResult | null = r.active_version ? {
        job_id: doc.doc_id, status: "done", progress: 100, pages: r.pages, active_version: r.active_version,
      } : null;
      pdf.setResult(opened);
      pdf.setCurrentPage(0);
      pdf.setError(null);
      pdf.setLoading(false);
      pdf.setProgress(0);
      pdf.setSessionKey(doc.doc_id);
      sessions.register({
        key: doc.doc_id,
        title: doc.title,
        kind: "doc",
        reader: doc.active_version ? undefined : doc.reader,
        snapshot: {
          filePath: r.file_exists ? doc.file_path : null,
          fileName: `${doc.title}.pdf`,
          pages: r.pages,
          currentPage: 0,
          result: opened,
          error: null,
        },
      });
      if (opts?.hit) {
        useUiStore.getState().setReaderMode("parallel");
        requestReaderJump(r.file_exists ? doc.file_path : doc.doc_id, opts.hit.page, opts.hit.block_id);
      }
      navigatedRef.current = true; // 直接导航，避免 pages effect 重复跳转
      navigate(mode === "inline" ? "/reader/inline" : "/reader/bilingual");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 提取缓存失效且源文件路径在：给一键重提取入口，点卡片不再死路
      if ((msg.includes("提取缓存") || msg.includes("未完成任务")) && doc.file_path &&
          doc.file_exists !== false && ["failed", "interrupted"].includes(doc.status)) {
        setRetranslateWhich("typeset");
        setRetranslateDoc(doc);
      } else if (msg.includes("提取缓存") && doc.file_path) {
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
    return folderDocs.filter((d) =>
      d.title.toLowerCase().includes(q) || d.doc_title?.toLowerCase().includes(q),
    );
  }, [folderDocs, query]);

  const pageCount =
    pageSize === 0 || filtered.length === 0
      ? 1
      : Math.ceil(filtered.length / pageSize);
  const safePage = Math.min(page, pageCount);
  const visibleDocs = useMemo(() => {
    if (fullText) return [];
    if (pageSize === 0) return filtered;
    const start = (safePage - 1) * pageSize;
    return filtered.slice(start, start + pageSize);
  }, [filtered, pageSize, safePage, fullText]);
  const thumbs = useDocThumbnails(visibleDocs, gridRef, pageSize === 0);

  const goPage = (n: number) => {
    setPage(Math.min(pageCount, Math.max(1, n)));
    gridRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  useEffect(() => {
    setPage(1);
    setFullText("");
  }, [folderId]);

  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  const hasDocs = folderDocs.length > 0;
  const dropLabel = uploadMode === "local" ? "松开即可添加到本机，不发起翻译"
    : uploadMode === "babeldoc" ? "松开即可生成原版对照" : "松开即可开始重排版翻译";

  return (
    <div
      className="relative mx-auto max-w-5xl"
      onDragOver={(e) => {
        e.preventDefault();
        if (e.target instanceof Element && e.target.closest("dialog,[role=dialog]")) return;
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={handleDrop}
    >
      {batchDialog}
      {studyDoc && <ReflowDialog key={studyDoc.doc_id} docId={studyDoc.doc_id}
        count={studyDoc.page_count} versionId={studyDoc.active_version} study
        close={() => setStudyDoc(null)}/>}
      {/* 整页拖入提示层（有文献时拖拽反馈；空状态由大拖拽区自行高亮） */}

      {isDragging && hasDocs && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-blue-500 bg-blue-50/80 dark:border-blue-400 dark:bg-blue-900/30">
          <p className="text-sm font-medium text-blue-600 dark:text-blue-300">
            {dropLabel}
          </p>
        </div>
      )}

      {/* 页头：标题 + 添加文章按钮 */}

      <header className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto truncate text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
          {currentFolder ? currentFolder.name : "文献库"}
        </h1>
        <button
          type="button"
          className="btn-secondary inline-flex items-center gap-1.5"
          title="选择或拖入 PDF，仅添加到本机，无需 API Key"
          onClick={handleLocalBrowse}
          onDragOver={e => { e.preventDefault(); e.stopPropagation(); setIsDragging(false); }}
          onDrop={e => handleDrop(e, true)}
        >
          <ReaderIcon name="study" size={16}/>本地阅读
        </button>
        <button
          onClick={() => navigate("/add", {state:{folderId}})}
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
      <ImportQueuePanel />

      {/* 空状态：整块拖拽上传区作主视觉（入口不丢弃）；文件夹不存在单独提示 */}

      {loaded && folderId && !currentFolder && (
        <p className="mt-10 text-center text-sm text-slate-500 dark:text-slate-400">
          该文件夹不存在或已被删除。
        </p>
      )}
      {loaded && !folderId && !hasDocs && (
        <div>
          <p className="mt-8 text-sm font-medium text-slate-700 dark:text-slate-300">
            选择添加方式
          </p>
          <div className="mt-3">
            <UploadModeToggle onLocalDrop={e=>handleDrop(e,true)}/>
          </div>
          <div
            role="button"
            tabIndex={0}
            aria-label="拖入或选择 PDF 文件"
            aria-describedby="library-import-hint"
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
              {isDragging ? dropLabel : "将 PDF 拖放到这里"}
            </p>
            <p id="library-import-hint" className="text-sm text-slate-600 dark:text-slate-300">
              或点击选择文件 ·{" "}
              {uploadMode === "local" ? "单篇直接打开，多篇批量入库，不发起翻译"
                : uploadMode === "babeldoc"
                ? "一次添加一篇，生成后打开对照视图"
                : "支持多选，确认后依次翻译"}
            </p>
          </div>
        </div>
      )}

      {!loaded && !error && (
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
            {hasDocs && !fullText && (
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
          <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => {
            e.preventDefault();
            if (query.trim()) setFullText(query.trim().replace(/\s+/g, " "));
          }}>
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
                maxLength={200}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setFullText("");
                  setPage(1);
                }}
                placeholder="搜索显示名或论文题名"
                aria-label="搜索文献"
                className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-blue-400"
              />
            </div>
            <button className="btn-secondary disabled:opacity-50" disabled={!query.trim() || !!fullText} type="submit">
              搜全库正文
            </button>
          </form>
        </div>
      )}

      {/* 翻译进行中：内联进度卡（后台轮询驱动，与活跃阅读会话解耦；
          新建会话在提取完成后可进入，已有文献可随时返回） */}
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
            runningJob.kind === "doc"
              ? "点击返回文献，重排版翻译会在后台继续"
              : canResume
                ? "点击进入阅读页（翻译继续中，可边译边读）"
                : "正在结构化解析原文（公式/版式识别），完成后自动进入"
          }
          className={`card mt-5 px-4 py-3.5 animate-fade-in transition-colors duration-150 ${
            canResume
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
              {canResume && (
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

      {fullText && (
        <LibraryResults
          key={fullText}
          query={fullText}
          docs={docs}
          busy={!!openingId}
          onClose={() => setFullText("")}
          onOpen={(doc, hit) => void handleOpenDoc(doc, { hit, skipAttachCheck: true })}
        />
      )}
      {visibleDocs.length > 0 && (
        <ul
          ref={gridRef}
          className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
        >
          {visibleDocs.map((d) => (
            <li key={d.doc_id} data-doc-id={d.doc_id} className="group relative">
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
                  d.status === "local" ? (d.file_exists === false ? "请重新添加同一份 PDF" : "打开原页精读")
                  : d.file_exists === false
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
                        e.stopPropagation();
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Enter") e.currentTarget.blur();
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
                      title={d.doc_title || d.title}
                    >
                      {d.title}
                    </p>
                  )}
                  {query.trim() && d.doc_title && !d.title.toLowerCase().includes(query.trim().toLowerCase()) && (
                    <p className="line-clamp-2 text-xs text-slate-600 dark:text-slate-300">{d.doc_title}</p>
                  )}
                  <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
                    {d.status === "local" ? `本地原文 · ${d.page_count} 页`
                      : d.status === "interrupted" ? `已中断 · 可在菜单${retryLabel(d)}`
                      : d.status === "failed" ? "翻译未完成 · 可在操作菜单重试"
                      : d.reader === "babeldoc" && d.status !== "done"
                      ? "对照生成中…"
                      : d.status === "translating" ? "正在翻译…"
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
                  <div className="absolute right-4 top-11 z-30 max-h-[58vh] w-44 overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                    <button type="button" disabled={d.file_exists === false || !d.file_path}
                      title={d.file_exists === false ? "源 PDF 已不在库内" : "在本机逐页阅读，无需整篇翻译"}
                      onClick={e => {
                        e.stopPropagation();
                        setMenuDoc(null);
                        setStudyDoc(d);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-200 dark:hover:bg-slate-700">
                      <ReaderIcon name="study" size={14}/>原页精读
                    </button>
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
                          d.reader === "babeldoc" || (d.status === "local" && uploadMode === "babeldoc") ? "babeldoc" : "typeset",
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
                      {retryLabel(d)}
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

      {!fullText && hasDocs && filtered.length > 0 && pageSize !== 0 && pageCount > 1 && (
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

      {!fullText && loaded && currentFolder && !hasDocs && (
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

      {!fullText && hasDocs && filtered.length === 0 && (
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
          {!loaded && (
            <button className="btn-secondary mt-2" onClick={() => {
              setError(null);
              void fetchAll().catch((e) => setError(String(e)));
            }}>
              重新加载文献库
            </button>
          )}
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
        description="需要源文件来重新提取原文排版。可确认来源且与当前配置匹配的译文会被复用，其余内容可能产生 API 费用。"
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
          if (currentTranslationKey() || useImportQueue.getState().active || useBabelDocStore.getState().phase === "running") {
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

      {/* 仅重跑选定的处理方式，复用范围取决于当前服务和翻译设置。 */}

      <ConfirmDialog
        open={retranslateDoc !== null}
        wide
        title={`${retryLabel(retranslateDoc)}「${retranslateDoc?.title ?? ""}」`}
        description={retranslateDoc?.status === "local"
          ? "确认后会按当前设置请求翻译服务，可能产生 API 费用。仅阅读原文无需翻译。"
          : retranslateWhich === "typeset"
          ? "新版重排会重新检查分栏、段落和标题，保留已保存的旧版译文。匹配的段落会复用译文，分段变化、缺失或设置不同的内容可能需要重新请求并计费。"
          : "按当前服务和模型查找已生成的对照 PDF。未找到时将重新生成，可能产生 API 费用。"}
        confirmText={retranslateWhich === "babeldoc" ? "生成对照" : retryLabel(retranslateDoc?.reader === "babeldoc" ? null : retranslateDoc)}
        cancelText="取消"
        onConfirm={() => {
          const doc = retranslateDoc;
          const which = retranslateWhich;
          setRetranslateDoc(null);
          if (!doc?.file_path) return;
          const { configLoaded, isConfigured, config } = useConfigStore.getState();
          if (!configLoaded || (which === "babeldoc" ? !config?.translate.api_key?.trim() : !isConfigured)) {
            setError("请先在设置中配置所需的 API Key，再开始翻译");
            return;
          }
          if (currentTranslationKey() || useImportQueue.getState().active) {
            setError("已有翻译任务进行中，请等待完成后再重新翻译");
            return;
          }
          if (useBabelDocStore.getState().phase === "running") {
            setError("已有对照生成任务进行中，请等待完成或取消后再重新翻译");
            return;
          }
          if (which === "babeldoc") {
            navigatedRef.current = true;
            if (doc.status === "local") {
              void startBabeldocUpload(doc.file_path, `${doc.title}.pdf`).then(error => {
                if (error) setError(error);
                else navigate("/reader/bilingual");
              });
              return;
            }
            void useBabelDocStore
              .getState()
              .start(doc.file_path, { force: true })
              .then(() => {
                const bdoc = useBabelDocStore.getState();
                if (bdoc.phase === "error") {
                  setError(bdoc.error || "重新翻译启动失败");
                  return;
                }
                useSessionsStore.getState().remove(doc.doc_id);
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
          aria-label={retranslateDoc?.status === "local" ? "翻译方式" : "重新翻译的内容"}
          className="mt-3 space-y-2"
        >
          {(
            [
              {
                id: "babeldoc" as const,
                title: "双语对照",
                desc: "生成保留原版排版的对照 PDF",
              },
              {
                id: "typeset" as const,
                title: "重排版",
                desc: "提取并翻译，左右对照、紧跟和点击翻译共用这一份",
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
                (s.key === d.doc_id || s.key.startsWith(`${d.doc_id}_`)) &&
                s.job?.status === "running",
            );
          if (jobSess?.job) {
            cancelPipeline(jobSess.job.id).catch(() => {
              /* 取消失败不阻塞删除：后端最多跑完这次任务（缓存照常） */
            });
            abandonTranslation(jobSess.job.id);
            useSessionsStore.getState().close(jobSess.key);
          }
          void deleteDoc(d.doc_id).then(() => {
            const state = useSessionsStore.getState();
            for (const session of state.sessions) {
              if (session.key === d.doc_id || session.key.startsWith(`${d.doc_id}_`)) {
                state.close(session.key);
              }
            }
          }).catch((e) =>
            setError(e instanceof Error ? e.message : String(e)),
          );
        }}
        onCancel={() => setDeletingDoc(null)}
      />
    </div>
  );
}
