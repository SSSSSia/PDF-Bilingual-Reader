import { useState } from "react";
import { getLocalData, isTauri, manageLibrary, type LibraryAction } from "../lib/bridge";
import { useImportQueue } from "../lib/libraryImport";
import { currentTranslationKey } from "../lib/translationManager";
import { estimateCost, type LocalData, type Usage } from "../lib/usage";
import ConfirmDialog from "./common/ConfirmDialog";

function bytes(n: number) {
  if (n < 1024) return `${n} B`;
  const i = Math.min(3, Math.floor(Math.log2(n) / 10));
  return `${(n / 1024 ** i).toFixed(1)} ${["B", "KB", "MB", "GB"][i]}`;
}

function UsageRow({ row, current }: { row: Usage; current: boolean }) {
  const key = `pdf-reader.rates.${row.service_id}.${row.model}`;
  const [rates, setRates] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) || "null");
      if (Array.isArray(saved) && saved.length === 2 && saved.every(v => typeof v === "string")) return saved;
    } catch { /* 没有可用的本地价格 */ }
    return ["", ""];
  });
  const cost = estimateCost(row, rates[0], rates[1]);

  return (
    <div className="space-y-2 border-t border-slate-200 py-3 dark:border-slate-700">
      <p className="break-all font-medium">{row.model} · {current ? "当前服务" : "服务"} {row.service_id.slice(0, 8)}</p>
      <p className="tabular-nums">
        成功 {row.requests.toLocaleString()} 次 · 输入 {row.input.toLocaleString()} · 输出 {row.output.toLocaleString()} Token
        {row.missing > 0 && `（${row.missing} 次未返回用量，已从估算中排除）`}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        {["输入单价", "输出单价"].map((label, i) => (
          <label key={label} className="text-xs">
            {label}
            <input type="number" min="0" step="any" value={rates[i]} placeholder="每百万 Token"
              className="mt-1 block w-32 rounded-md border border-slate-300 bg-transparent p-1.5 dark:border-slate-600"
              onChange={e => {
                const next = [...rates];
                next[i] = e.target.value;
                setRates(next);
                try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* 只在本次查看中使用 */ }
              }} />
          </label>
        ))}
        <output className="pb-1 font-medium">
          {row.requests === row.missing ? "暂无可估算用量" : cost === null ? "填入单价后估算" :
            `预估费用 ${cost.toLocaleString(undefined, { maximumFractionDigits: 8 })}`}
        </output>
      </div>
    </div>
  );
}

export default function LocalDataPanel() {
  const [data, setData] = useState<LocalData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [confirm, setConfirm] = useState(false);
  async function run(action?: LibraryAction) {
    if (busy) return;
    setBusy(true);
    setError("");
    setResult("");
    try {
      if (action) {
        const message = await manageLibrary(action, () =>
          !!(useImportQueue.getState().active || currentTranslationKey()));
        if (!message) return;
        setResult(message);
      }
      setData(await getLocalData());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="card space-y-3 p-4 text-sm text-slate-700 dark:text-slate-200"
      onToggle={e => { if (e.currentTarget.open && !data) void run(); }}>
      <summary className="cursor-pointer font-medium">用量统计与本地数据</summary>
      <div className="flex items-center justify-between">
        <h2 className="font-medium">文献库存储</h2>
        <button className="btn-secondary" onClick={() => void run()} disabled={busy}>
          {busy ? "处理中…" : "刷新统计"}
        </button>
      </div>
      {data && (
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {([["库内原件", data.files], ["批注", data.notes], ["缓存合计", data.cache],
            ["其中可清理", data.temporary]] as const).map(([name, value]) => (
            <div key={name} className="rounded-md bg-slate-100 p-2 dark:bg-slate-800">
              <dt className="text-xs">{name}</dt>
              <dd className="mt-1 font-medium tabular-nums">{bytes(value)}</dd>
            </div>
          ))}
        </dl>
      )}
      {isTauri() ? <>
        <div className="flex flex-wrap gap-2">
          <button className="btn-secondary" disabled={busy} onClick={() => void run("backup")}>备份到 ZIP</button>
          <button className="btn-secondary" disabled={busy} onClick={() => void run("restore")}>恢复到空目录</button>
          <button className="btn-secondary" disabled={busy || !data?.temporary} onClick={() => setConfirm(true)}>清理过期临时文件</button>
        </div>
        <p className="text-xs leading-relaxed">
          备份包含库内 PDF、索引、批注与阅读缓存，不含 API 配置和用量统计。恢复到单独的空文件夹，不会切换或覆盖当前库。操作期间请保持应用打开并暂停编辑。
        </p>
      </> : <p className="text-xs">请在桌面版中备份文献库、恢复到空目录或清理临时文件。</p>}
      {result && <p className="whitespace-pre-wrap break-all text-emerald-600" role="status">{result}</p>}
      {error && <p className="whitespace-pre-wrap break-all text-red-500" role="alert">{error}</p>}
      <h2 className="font-medium">翻译服务用量</h2>
      <p className="text-xs leading-relaxed">
        从此版本起累计 OpenAI 兼容接口返回的用量，含问答，不含 OCR 和排版对照。按同一币种的每百万 Token 单价估算，实际费用以服务商账单为准。
      </p>
      {data?.usage.length === 0 && <p>暂无用量记录</p>}
      {data?.usage.map(row => <UsageRow key={row.service_id + row.model} row={row}
        current={row.service_id === data.current_service} />)}
      <ConfirmDialog open={confirm} title="清理过期临时文件？" danger
        description={`仅清理缓存中超过 24 小时的 .tmp 文件，预计释放 ${bytes(data?.temporary || 0)}。保留 PDF、译文和批注。`}
        confirmText="清理" onCancel={() => setConfirm(false)}
        onConfirm={() => { setConfirm(false); void run("cleanup"); }} />
    </details>
  );
}
