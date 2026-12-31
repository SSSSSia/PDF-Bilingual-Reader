import { useEffect, useRef, useState } from "react";
import type { PdfSource } from "../lib/importQueue";
import { addLocalFiles, type LocalResult } from "../lib/localReading";
import { useLibraryStore } from "../stores/libraryStore";
import { ReflowDialog } from "./reader/ReflowPreview";

type Props = { files: PdfSource[]; folderId?: string; close: (added: boolean) => void };

export default function LocalImportDialog({ files, folderId, close }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const stop = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [rows, setRows] = useState<LocalResult[]>([]);
  const [done, setDone] = useState(false);
  const [warning, setWarning] = useState("");

  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    let alive = true;
    // 在下一微任务才提交，首次挂载被撤销时不重复复制。
    void Promise.resolve().then(async () => {
      let refresh = false;
      await addLocalFiles(files, folderId, row => {
        if ("doc" in row) refresh = true;
        if (alive) setRows(prev => [...prev, row]);
      }, () => !alive || stop.current);
      if (refresh) {
        try {
          await useLibraryStore.getState().fetchAll();
        } catch {
          if (alive) setWarning("文献已保存，列表刷新失败，请稍后重新打开文献库。");
        }
      }
      if (alive) setDone(true);
    });
    return () => { alive = false; dialog.close(); };
  }, [files, folderId]);

  const current = rows[0];
  if (done && !warning && files.length === 1 && current && "doc" in current) {
    const {doc} = current;
    return <ReflowDialog docId={doc.doc_id} count={doc.page_count}
      versionId={doc.active_version} study close={() => close(true)} />;
  }

  const added = rows.filter(r => "doc" in r && !r.existing).length;
  const existing = rows.filter(r => "doc" in r && r.existing).length;
  const failed = rows.length - added - existing;
  const remaining = files.length - rows.length;
  function finish() {
    if (done) close(added + existing > 0);
    else if (remaining > 1) {
      stop.current = true;
      setStopping(true);
    }
  }

  return (
    <dialog ref={modal} aria-label="本地阅读" onCancel={e => { e.preventDefault(); finish(); }}
      className="m-auto w-[min(28rem,92vw)] rounded-xl bg-white p-5 text-slate-800 shadow-xl backdrop:bg-black/40 dark:bg-slate-800 dark:text-slate-100">
      <h2 className="font-semibold">{done ? "本地阅读" : "正在添加到文献库"}</h2>
      <div role="status" className="mt-2 text-sm text-slate-600 dark:text-slate-300">
        {done ? `新增 ${added} 篇 · 已在库 ${existing} 篇 · 失败 ${failed} 篇`
          + (remaining ? ` · 已跳过 ${remaining} 篇` : "") :
          stopping ? "完成当前文件后停止" : remaining ?
            <p className="truncate">{rows.length + 1} / {files.length} · {files[rows.length].name}</p> : "正在刷新文献库…"}
      </div>
      {!done && <progress className="mt-4 h-1.5 w-full accent-blue-600" value={rows.length} max={files.length}/>}
      {done && <ul className="mt-3 max-h-[42vh] divide-y overflow-y-auto text-sm dark:divide-slate-700">
        {rows.map((row, i) => (
          <li key={i} className="py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate" title={row.name}>{row.name}</span>
              {"doc" in row && <span className="shrink-0 text-xs text-slate-500 dark:text-slate-300">
                {row.existing ? "已在库" : "已添加"}
              </span>}
            </div>
            {"error" in row && <p className="mt-1 break-words text-xs text-red-600 dark:text-red-300">{row.error}</p>}
            {"doc" in row && row.existing && row.doc.title !== row.name.replace(/\.pdf$/i, "") &&
              <p className="truncate text-xs text-slate-500 dark:text-slate-300">库内名称 · {row.doc.title}</p>}
          </li>
        ))}
      </ul>}
      {warning && <p role="alert" className="text-sm text-amber-600 dark:text-amber-300">{warning}</p>}
      {(done || (remaining > 1 && !stopping)) &&
        <div className="mt-4 flex justify-end">
          <button onClick={finish} className={done ? "btn-primary" : "btn-secondary"}>
            {done ? "完成" : "停止后续添加"}
          </button>
        </div>}
    </dialog>
  );
}
