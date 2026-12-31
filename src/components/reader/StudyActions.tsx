import { useEffect, useRef, useState } from "react";
import { translateSelection } from "../../lib/bridge";
import { jumpTo } from "../../lib/readerNavigation";
import { studyRequest } from "../../lib/study";
import { useConfigStore } from "../../stores/configStore";
import ReaderIcon from "./ReaderIcon";
import type { StudyBlockData } from "./StudyBlock";
import { useStudyMarks } from "./StudyNotebook";

type Props = {
  page:number; index:number; count:number; block:StudyBlockData;
  picked:string | null; onClear:()=>void;
  locate:(i:number)=>void; onLocate?:()=>void; onTranslated:(text:string)=>void;
  positionLabel?:string; canGoBack?:boolean; canGoNext?:boolean;
};

export default function StudyActions({page, index, count, block, picked, onClear, locate, onLocate, onTranslated,
  positionLabel, canGoBack, canGoNext}: Props) {
  const hasKey = useConfigStore(s => !!s.config?.translate.api_key?.trim());
  const selection=useStudyMarks()?.selection;
  const excerpt=picked ?? selection?.quote;
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [snippet, setSnippet] = useState<{source:string; text:string}>();
  const [notice, setNotice] = useState("");
  useEffect(() => {
    setNotice("");
  }, [picked]);
  useEffect(() => {
    if (notice !== "已复制") return;
    const id = window.setTimeout(() => setNotice(""), 1800);
    return () => window.clearTimeout(id);
  }, [notice]);
  const text = picked === null || block.figure ? "" : picked || block.text;
  const request = studyRequest(text);
  const result = picked && snippet?.source === picked ? snippet.text : "";
  const stored = picked==="" && block.translation;
  const hint = picked===null && selection?.side==="translated" ? "已选译文，可高亮或写批注"
    : picked === null ? "如需翻译，请在同一段原文内选择文字"
    : block.figure ? "取自 PDF 原页"
    : busy ? "正在翻译所选文字…"
    : stored ? (block.translation_source === "version" ? "来自已保存的译文版本" : "已保存的单段译文")
    : !request ? "超过 2,000 字，请选中其中一部分"
    : !hasKey ? "离线阅读 · 翻译需先配置 API Key"
    : result ? "选文翻译" : `仅发送${picked ? "选文" : "本段"}，可能消耗 API 额度`;

  async function copy(value:string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice("已复制");
    } catch {
      setNotice("复制失败，请手动选择后按 Ctrl+C");
    }
  }

  async function translate() {
    if (!request || !hasKey || stored || inFlight.current) return;
    inFlight.current = true;
    setNotice("");
    setBusy(true);
    try {
      const {translated} = await translateSelection(request);
      if (picked) setSnippet({source:picked, text:translated});
      else onTranslated(translated);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "本次翻译失败，请重试");
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  return <footer className="study-actions" onMouseDown={e => {
    if (e.target instanceof Element && e.target.closest("button")) e.preventDefault();
  }}>
    {picked !== "" && <div className="study-extract">
      <div>
        <p className="truncate" title={excerpt}>{excerpt || "请选择原文或译文中的一段文字"}</p>
        {result && <p role="status">{result}</p>}
      </div>
      <button className="read-tool" aria-label="清除选文" onClick={onClear}><ReaderIcon name="close" size={15}/></button>
    </div>}
    <div className="study-bar">
      <div className="flex items-center tabular-nums">
        <button className="read-tool" title="上一项 (↑)" aria-label="上一项" disabled={!(canGoBack ?? index>0)}
          onClick={() => locate(index-1)}><ReaderIcon name="up"/></button>
        <span>{positionLabel ?? `${index+1} / ${count}`}</span>
        <button className="read-tool" title="下一项 (↓)" aria-label="下一项" disabled={!(canGoNext ?? index+1<count)}
          onClick={() => locate(index+1)}><ReaderIcon name="down"/></button>
      </div>
      <span className="study-hint" aria-live="polite">{notice || hint}</span>
      <div className="study-buttons">
        {text && <button className="read-tool" onClick={() => copy(text)}>
          <ReaderIcon name="copy" size={15}/>{picked ? "复制选文" : "复制原文"}
        </button>}
        {stored || result ? <button className="read-tool" onClick={() => copy(stored || result)}>
          复制译文
        </button> : text && <button className="read-tool study-translate" disabled={!request || busy || !hasKey}
          onClick={translate} title={hint}>
          <ReaderIcon name="languages" size={16}/>{busy ? "翻译中…" : picked ? "翻译选文" : "翻译本段"}
        </button>}
        {onLocate && <button className="read-tool study-jump" onClick={() => {
          if (jumpTo({page,blockId:block.match_id})) onLocate();
          else setNotice("阅读器暂时无法定位这一页");
        }}><ReaderIcon name="enter" size={15}/>在阅读器中定位</button>}
      </div>
    </div>
  </footer>;
}
