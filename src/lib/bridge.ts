/**
 * Tauri / 浏览器 双模桥接层。
 *
 * 生产环境（打包后的 exe）运行在 Tauri 内，前端通过 `invoke` 与 Rust 后端通信；
 * 开发环境若用纯浏览器 `npm run dev` 做人工测试（本机无法编译 Rust 时），
 * 则自动改用 `fetch` 直连本地 Python 后端（默认 http://localhost:8000）。
 *
 * 设计约定：
 * - 所有函数对调用方返回**与 Tauri 命令一致的形态**（如 run_pipeline 返回 JSON 字符串），
 * 这样上层调用方（translationManager / configStore 等）无需感知运行环境。
 * - 共享阅读与文献库接口在两种环境均走本地 HTTP，外部服务只由后端调用。
 * - 是否 Tauri 以 `__TAURI_INTERNALS__` 是否存在判定。
 */
import { invoke, convertFileSrc as tauriConvertFileSrc } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { DocMeta, FolderMeta, LibraryData, OpenDocResult } from "../types";
import type { LocalData } from "./usage";
import type { PdfSource } from "./importQueue";

const API_BASE = "http://localhost:8000";

export function isTauri(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

/** 用系统默认浏览器（Tauri 内为 shell.open，浏览器内为新标签页）打开外部链接。 */
export async function openExternal(url: string): Promise<void> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
  } else {
    window.open(url, "_blank", "noopener");
  }
}

/** fetch 包装：非 2xx 一律抛错（fetch 对 4xx/5xx 默认不 reject，会导致静默失败） */
async function apiFetch(url: string, init?: RequestInit): Promise<unknown> {
  const r = await fetch(url, init);
  if (!r.ok) {
    let detail = `HTTP ${r.status}`;
    try {
      const body = await r.json();
      if (body?.detail) detail = String(body.detail);
    } catch {
      /* 非 JSON 响应，保留状态码 */
    }
    throw Object.assign(new Error(`后端请求失败: ${detail}`), { status: r.status });
  }
  return r.json();
}

export function getLocalData() {
  return apiFetch(`${API_BASE}/api/local-data`) as Promise<LocalData>;
}

/** 本机入库只经这一个请求，文件流不经通用上传/翻译暂存区。 */
export function importLocalPdf(source: PdfSource, folderId?: string) {
  const body = new FormData();
  if ("file" in source) body.set("file", source.file);
  else body.set("file_path", source.path);
  if (folderId) body.set("folder_id", folderId);
  return apiFetch(`${API_BASE}/api/library/local`, { method: "POST", body }) as Promise<{
    doc: DocMeta;
    existing: boolean;
  }>;
}

export type LibraryAction = "backup" | "restore" | "cleanup";

export async function manageLibrary(action: LibraryAction, isBusy: () => boolean) {
  if (!isTauri()) throw new Error("请在桌面端操作文献库");
  const filters = [{ name: "文献库备份", extensions: ["zip"] }];
  let archive: string | null = null;
  let destination: string | null = null;
  if (action === "backup") {
    archive = await saveDialog({ title: "将文献库备份到新文件", filters,
      defaultPath: `文献库-${new Date().toISOString().slice(0, 10)}.zip` });
    if (!archive) return null;
  } else if (action === "restore") {
    archive = await openDialog({ title: "选择文献库备份", multiple: false, filters });
    if (!archive) return null;
    destination = await openDialog({ title: "选择用于恢复的空文件夹", directory: true, multiple: false });
    if (!destination) return null;
  }
  const [jobs, exports] = await Promise.all([listRunningTranslations(), listRunningExports()]);
  if (jobs.length || exports.length || isBusy()) throw new Error("请等当前导入和翻译任务完成后再试");
  const result = await invoke<string>("library_maintenance", { action, archive, destination });
  return [result, destination || archive].filter(Boolean).join("\n");
}

/**
 * 按需生成表格译制图。
 * 传入表格快照 PNG 的绝对路径，返回译制图 markdown（![Table](zh路径)）。
 * 后端有文件级缓存：同一张表重复点击直接返回已生成的译制图。
 */
export async function translateFigureImage(path: string): Promise<string> {
  const data = (await apiFetch(`${API_BASE}/api/figure/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  })) as { translated: string };
  return data.translated;
}

/**
 * 单块手动翻译/重翻。
 * 后端与全文管线同链路（公式保护→翻译→还原→清理），结果写回同一
 * 缓存 key，重开文档不丢。sidecar 后端 HTTP 双模可用（同 translateFigureImage）。
 */
export async function translateBlock(
  original: string,
  sourceLang: string,
  targetLang: string,
  version?: { doc_id: string; version_id: string; page: number; block_id: number },
): Promise<string | null> {
  const data = (await apiFetch(`${API_BASE}/api/block/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      original,
      source_lang: sourceLang,
      target_lang: targetLang,
      ...version,
    }),
  })) as { translated: string; keep_original?: boolean };
  return data.keep_original ? null : data.translated;
}

/**
 * 块级公式识别。
 * 传入文件路径 + 页号 + bbox（首段坐标），后端裁剪区域渲染后送视觉模型
 * （PaddleOCR-VL）转 LaTeX，结果按 (pdf_hash,page,bbox,model) 缓存幂等。
 */
export async function recognizeBlockFormula(
  filePath: string,
  page: number,
  bbox: [number, number, number, number],
): Promise<{ latex: string; cached: boolean }> {
  const data = (await apiFetch(`${API_BASE}/api/block/formula`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_path: filePath, page, bbox }),
  })) as { latex: string; cached: boolean };
  return data;
}

/**
 * 主页"已翻译文章"列表：读后端持久化文档索引。
 * Tauri/浏览器双模都直连本地后端（索引只在后端，无需走 Rust 命令）。
 */
export async function listDocs(): Promise<LibraryData> {
  const data = (await apiFetch(`${API_BASE}/api/docs`)) as Partial<LibraryData>;
  return { docs: data.docs ?? [], folders: data.folders ?? [] };
}

/** POST JSON 的小助手（文件夹管理等简单写操作共用） */
async function postJson(url: string, body: unknown): Promise<void> {
  await apiFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 新建文件夹 */
export async function createFolder(name: string): Promise<FolderMeta> {
  const data = (await apiFetch(`${API_BASE}/api/folders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  })) as { folder: FolderMeta };
  return data.folder;
}

/** 重命名文件夹 */
export async function renameFolder(folderId: string, name: string): Promise<void> {
  await postJson(`${API_BASE}/api/folders/rename`, { folder_id: folderId, name });
}

/** 删除文件夹（其中文档自动回到未分类） */
export async function deleteFolder(folderId: string): Promise<void> {
  await postJson(`${API_BASE}/api/folders/delete`, { folder_id: folderId });
}

/** 移动文档到文件夹（folderId=null 表示移出归未分类） */
export async function moveDoc(docId: string, folderId: string | null): Promise<void> {
  await postJson(`${API_BASE}/api/docs/move`, { doc_id: docId, folder_id: folderId });
}

/** 改文献显示名（仅索引标题，不动源文件） */
export async function renameDoc(docId: string, title: string): Promise<void> {
  await postJson(`${API_BASE}/api/docs/rename`, { doc_id: docId, title });
}

/** 删除文献：移除索引条目 + 快照图缓存 + 库内源副本。
 * 提取/翻译缓存按内容寻址保留——重新上传同一文件立即命中恢复。 */
export async function deleteDoc(docId: string): Promise<void> {
  await postJson(`${API_BASE}/api/docs/delete`, { doc_id: docId });
}

/**
 * 前端日志上报（崩溃/未捕获异常）：落到后端 logs/frontend.log。
 * 打包 exe 后没有控制台，这是排查崩溃的主要线索。静默失败（日志上报
 * 本身绝不能再抛错干扰主流程）。
 */
export function logFrontend(level: "info" | "error", message: string): void {
  apiFetch(`${API_BASE}/api/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ level, message }),
  }).catch(() => {
    /* 上报失败静默忽略 */
  });
}

/**
 * 重开已翻译文档：按 doc_id 让后端从缓存重建会话，
 * 零翻译 API 调用、秒开。源文件缺失时 file_exists=false（原版模式禁用）。
 */
export async function openDoc(docId: string, versionId?: string): Promise<OpenDocResult> {
  return apiFetch(`${API_BASE}/api/docs/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ doc_id: docId, version_id: versionId }),
  }) as Promise<OpenDocResult>;
}

export interface StudyJoin {
  page: number;
  index: number;
  left: string;
  right: string;
  text: string;
  match_id?: number;
  translation?: string;
  translation_source?: "selection" | "version";
}

export type PageBox = [number, number, number, number];
export type SourceLine = {text: string; boxes: PageBox[]};

export interface ReflowPreview {
  page: number;
  page_count: number;
  image: string;
  lines?: SourceLine[];
  columns: number;
  layout: "ordered" | "text";
  join?: StudyJoin;
  blocks: Array<{
    text: string;
    level: number;
    figure: boolean;
    extracted?: string;
    boxes: [number, number, number, number][];
    ambiguous?: boolean;
    match_id?: number;
    translation?: string;
    translation_source?: "selection" | "version";
  }>;
}

export function previewReflow(docId: string, page: number, signal: AbortSignal,
                              options?: {study: true; versionId?: string; joinWith?: number}) {
  const query = new URLSearchParams({page: String(page)});
  if (options?.study) {
    query.set("study", "1");
    query.set("selectable", "1");
    if (options.versionId) query.set("version_id", options.versionId);
    if (options.joinWith != null) query.set("join_with", String(options.joinWith));
  }
  return apiFetch(`${API_BASE}/api/docs/${encodeURIComponent(docId)}/reflow-preview?${query}`,
    { signal, cache: "no-store" }) as Promise<ReflowPreview>;
}

export type StudyNavMode = "outline" | "headings" | "search";
export type StudyCursor = { page: number; offset: number };
export type StudyEntry = {
  page: number;
  level: number;
  text: string;
  boxes: ReflowPreview["blocks"][number]["boxes"];
  before?: string;
  after?: string;
  note?: Note;
};
export type StudyResults = {
  kind: "bookmarks" | "headings" | "search";
  page_count: number;
  entries: StudyEntry[];
  empty_pages: number;
  failed_pages: number;
  next: StudyCursor | null;
};

export function studyNavigation(docId: string, mode: StudyNavMode, query: string,
                                cursor: StudyCursor, signal: AbortSignal) {
  return apiFetch(`${API_BASE}/api/docs/${encodeURIComponent(docId)}/study-navigation`, {
    method: "POST", cache: "no-store", signal,
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({mode, query, ...cursor}),
  }) as Promise<StudyResults>;
}

export interface LibraryHit {
  doc_id: string;
  page: number;
  snippet: string;
  block_id: number;
}

export type NotePart = {
  page: number; quote: string; boxes: PageBox[];
  index?: number; blockId?: number; start?: number; before?: string; after?: string;
};
export type Note = {
  id: string; page: number; blockId?: number; quote: string; text: string;
  color: "yellow" | "green" | "blue" | "pink";
  start?: number | null;
  end?: number | null;
  side?: "original" | "translated" | "pdf" | null;
  parts?: NotePart[];
};

export function translateSelection(text: string) {
  return apiFetch(API_BASE + "/api/reader/translate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  }) as Promise<{ translated: string; cached: boolean }>;
}

export type Notebook = { revision: number; notes: Note[] };

export async function notebook(docId: string, data?: Notebook): Promise<Notebook> {
  const url = API_BASE + "/api/notes/" + encodeURIComponent(docId);
  return apiFetch(url, data ? {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  } : undefined) as Promise<Notebook>;
}

/** 只向本机提交文献和笔记版本，桌面版直接把响应流写到新的目标文件。 */
export async function saveAnnotatedPdf(docId:string, revision:number, title:string) {
  const stem = title.replace(/\.pdf$/i,"").replace(/[<>:"/\\|?*\x00-\x1f]/g,"_").slice(0,110)
    .replace(/[\ud800-\udbff]$/,"").trim() || "文献";
  const filename=stem+"-阅读批注.pdf";
  if (isTauri()) {
    const path=await saveDialog({title:"另存带批注的 PDF 副本",defaultPath:filename,
      filters:[{name:"PDF",extensions:["pdf"]}]});
    if (!path) return;
    return await invoke<[number,number]>("export_noted_pdf",{doc_id:docId,revision,path});
  }
  const response=await fetch(API_BASE+"/api/notes/"+encodeURIComponent(docId)+"/pdf",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({revision}),
  });
  if (!response.ok) {
    const body=await response.json().catch(()=>({}));
    throw new Error(body.detail || "无法生成 PDF 副本");
  }
  const blob=await response.blob();
  if (!blob.size || blob.type!=="application/pdf") throw new Error("没有收到 PDF 副本，请重试");
  const url=URL.createObjectURL(blob), link=document.createElement("a");
  link.href=url;
  link.download=filename;
  link.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),30000);
  return [Number(response.headers.get("X-Note-Highlights")),Number(response.headers.get("X-Note-Comments"))];
}

export async function askPaper(question: string, excerpts: { page: number; block_id: number; text: string }[]) {
  return apiFetch(API_BASE + "/api/reader/ask", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question, excerpts }),
  }) as Promise<{ answer: string; references: number[] }>;
}

export async function searchLibrary(query: string, signal?: AbortSignal): Promise<LibraryHit[]> {
  return apiFetch(`${API_BASE}/api/docs/search`, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  }) as Promise<LibraryHit[]>;
}

/**
 * 取消进行中的翻译任务（删除文献联动）：后端在页/阶段边界停机，
 * 不再把已删除的文献回写文献索引。任务不存在/已结束返回 ok=false。
 */
export async function cancelPipeline(jobId: string): Promise<{ ok: boolean }> {
  return apiFetch(`${API_BASE}/api/pipeline/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job_id: jobId }),
  }) as Promise<{ ok: boolean }>;
}

/**
 * BabelDOC 上传模式入库：源 PDF 复制进文献库 + 登记（reader=babeldoc），
 * 返回库内路径与 doc_id。不启动自研翻译管线；对照生成随后经
 * babeldocStore.start 发起，完成由后端钩子回写 status=done。
 */
export async function importToLibrary(
  filePath: string,
  title: string
): Promise<{ path: string; doc_id: string }> {
  return apiFetch(`${API_BASE}/api/library/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_path: filePath, title }),
  }) as Promise<{ path: string; doc_id: string }>;
}

/* ---------------- BabelDOC 双语 PDF 导出 ---------------- */

export interface BabelDocJob {
  job_id: string;
  status: "pending" | "running" | "done" | "error" | "cancelled";
  progress: number;
  stage: string;
  message: string;
  cached: boolean;
  file_path: string;
  model: string;
  dual_path: string;
  mono_path: string;
}

/** 启动 BabelDOC 导出：命中缓存瞬时返回 done(cached=true) */
export async function startBabeldocExport(
  filePath: string,
): Promise<BabelDocJob> {
  return apiFetch(`${API_BASE}/api/export/babeldoc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_path: filePath }),
  }) as Promise<BabelDocJob>;
}

/** 探测该文档是否已有排版对照产物 */
export async function checkBabeldocCached(filePath: string): Promise<{
  cached: boolean;
  dual_path: string;
  mono_path: string;
  alternate_path?: string;
}> {
  return apiFetch(
    `${API_BASE}/api/export/babeldoc/cached?file_path=${encodeURIComponent(filePath)}`,
  ) as Promise<{ cached: boolean; dual_path: string; mono_path: string }>;
}

/** 查询导出任务进度 */
export async function getBabeldocStatus(
  jobId: string,
): Promise<BabelDocJob | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    return (await apiFetch(
      `${API_BASE}/api/export/babeldoc/${encodeURIComponent(jobId)}`,
      { signal: controller.signal },
    )) as BabelDocJob;
  } catch (e) {
    // 404（后端重启丢内存任务）归一为 null，其余错误照抛
    if ((e as { status?: number })?.status === 404) return null;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 取消导出任务 */
export async function cancelBabeldoc(jobId: string): Promise<void> {
  await apiFetch(`${API_BASE}/api/export/babeldoc/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
}

/** 列出运行中的排版对照导出任务 */
export async function listRunningExports(): Promise<
  Array<{ job_id: string; file_path: string; progress: number }>
> {
  return apiFetch(`${API_BASE}/api/export/babeldoc/running`) as Promise<
    Array<{ job_id: string; file_path: string; progress: number }>
  >;
}

/**
 * 等待本地后端就绪：
 * sidecar 是 66MB PyInstaller onefile，首次启动要解压引导 + Defender 全量
 * 扫描新装 exe，可能耗时数十秒；此前各页面首查失败即永挂加载态。
 * 走 Rust reqwest 探测（webview fetch 到 localhost 受系统代理/私有网络
 * 策略影响不可靠）；每 1s 一试，最长 120s。
 */
export async function waitForBackend(timeoutMs = 120_000): Promise<boolean> {
  if (!isTauri()) return true; // 浏览器 dev：后端由脚本预先拉起
  try {
    await invoke("backend_health", { timeout_ms: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

/**
 * 用系统默认程序打开本地 PDF。
 * Tauri 走 plugin-shell open（本地绝对路径）；浏览器经后端原始文件接口。
 */
export async function openLocalPdf(filePath: string): Promise<void> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(filePath);
  } else {
    window.open(
      `${API_BASE}/api/file/raw?path=${encodeURIComponent(filePath)}`,
      "_blank",
      "noopener",
    );
  }
}

/** 启动流水线，返回与 Rust run_pipeline 一致的 JSON 字符串。
 *  displayName 为原始文件名——路径可能是库内 <sha1>.pdf 副本，
 *  不透传则后端文献库标题会记成哈希串 */
export async function runPipeline(
  filePath: string,
  displayName?: string,
): Promise<string> {
  if (isTauri()) {
    return (await invoke("run_pipeline", {
      file_path: filePath,
      display_name: displayName ?? null,
    })) as string;
  }
  const r = await apiFetch(`${API_BASE}/api/pipeline/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      file_path: filePath,
      ...(displayName ? { display_name: displayName } : {}),
    }),
  });
  return JSON.stringify(r);
}

/** 查询流水线状态，返回与 Rust get_pipeline_status 一致的 JSON 字符串 */
export async function getPipelineStatus(jobId: string, since?: number): Promise<string> {
  if (isTauri()) {
    return (await invoke("get_pipeline_status", { job_id: jobId, since: since ?? null })) as string;
  }
  const r = await apiFetch(
    `${API_BASE}/api/pipeline/status/${encodeURIComponent(jobId)}${since == null ? "" : `?since=${since}`}`,
  );
  return JSON.stringify(r);
}

/** 列出后端仍在运行的翻译任务。
 * 与 babeldoc 三函数同理：两模式均直连本地 FastAPI（Rust 端本就转发至此）。 */
export async function listRunningTranslations(): Promise<
  Array<{ job_id: string; file_path: string; progress: number }>
> {
  return apiFetch(`${API_BASE}/api/pipeline/running`) as Promise<
    Array<{ job_id: string; file_path: string; progress: number }>
  >;
}

/** 读取配置（JSON 字符串），与 Rust load_config 一致 */
export async function loadConfig(): Promise<string> {
  if (isTauri()) {
    return (await invoke("load_config")) as string;
  }
  return JSON.stringify(await apiFetch(`${API_BASE}/api/config`));
}

/** 保存配置（参数为 JSON 字符串），与 Rust save_config 一致 */
export async function saveConfig(configStr: string): Promise<void> {
  if (isTauri()) {
    await invoke("save_config", { config_str: configStr });
    await postJson(`${API_BASE}/api/config/reload`, {});
    return;
  }
  await apiFetch(`${API_BASE}/api/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: configStr,
  });
}

/** 测试 API 连通性（经本地后端代理，规避浏览器 CORS 与 Tauri 私有网络限制） */
export interface TestSpec {
  api_url: string;
  api_key: string;
  model: string;
  mode: "text" | "ocr";
}

export async function testApiConnection(
  spec: TestSpec,
): Promise<{ status: string; model: string }> {
  if (isTauri()) {
    const r = (await invoke("test_api_connection", { spec })) as string;
    return JSON.parse(r);
  }
  return apiFetch(`${API_BASE}/api/config/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(spec),
  }) as Promise<{ status: string; model: string }>;
}

/** 将文件路径转为可访问的 URL：Tauri 用 convertFileSrc，浏览器用后端原始文件接口 */
export function convertFileSrc(filePath: string): string {
  if (isTauri()) {
    return tauriConvertFileSrc(filePath);
  }
  return `${API_BASE}/api/file/raw?path=${encodeURIComponent(filePath)}`;
}

/** 本地资源（论文插图等）→ 可访问 URL；非本地路径原样返回 */
export function assetUrl(src: string): string {
  if (/^[a-zA-Z]:[\\/]/.test(src) || src.startsWith("/")) {
    // 统一走后端静态端点：
    // Tauri asset 协议受 scope/编码/CSP 多重配置影响是显示断点高发区，
    // 后端 /api/asset 本地常驻且已做 cache_dir 路径校验，两种模式行为一致。
    return `${API_BASE}/api/asset?path=${encodeURIComponent(src)}`;
  }
  return src;
}

/** 上传文件到后端落库，返回服务端路径 + 原始文件名（title 透传用） */
export async function uploadFile(file: File): Promise<{
  path: string;
  name: string;
}> {
  const form = new FormData();
  form.append("file", file);
  const data = (await apiFetch(`${API_BASE}/api/upload`, {
    method: "POST",
    body: form,
  })) as { path: string; name?: string };
  return { path: data.path, name: data.name || file.name || "document.pdf" };
}
