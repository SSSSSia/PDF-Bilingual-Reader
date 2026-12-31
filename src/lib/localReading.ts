import type { DocMeta } from "../types";
import { importLocalPdf } from "./bridge";
import type { PdfSource } from "./importQueue";

export type LocalResult = { name: string } & (
  | { doc: DocMeta; existing: boolean }
  | { error: string }
);

/** 每次只复制一篇，停止时等已提交的那一篇完成，保留逐篇结果。 */
export async function addLocalFiles(
  files: PdfSource[],
  folder: string | undefined,
  report: (result: LocalResult) => void,
  stopped: () => boolean,
) {
  for (const source of files) {
    if (stopped()) break;
    const name = source.name;
    let row: LocalResult;
    try {
      if (!/\.pdf$/i.test(name)) throw new Error("只支持 PDF 文件");
      row = { name, ...await importLocalPdf(source, folder) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      row = { name, error: reason.replace(/^后端请求失败:\s*/, "") };
    }
    report(row);
  }
}
