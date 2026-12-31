import { useEffect, useState, type RefObject } from "react";
import type { DocMeta } from "../types";
import { getThumbnail } from "../lib/pdfThumb";

/** 分页时仅传入当前页，“全部”模式仅保留视口附近的位图，避免滚动后积累整库图片。 */
export function useDocThumbnails(
  docs: DocMeta[],
  grid: RefObject<HTMLUListElement>,
  lazy: boolean,
) {
  const [thumbs, setThumbs] = useState<Record<string, string>>({});

  useEffect(() => {
    const byId = new Map(
      docs.filter((d) => d.file_exists !== false && d.file_path).map((d) => [d.doc_id, d]),
    );
    const near = new Set<string>();
    const waiting = new Set<string>();
    const pending = new Set<string>();
    let disposed = false;
    setThumbs({});

    function drain() {
      while (!disposed && pending.size < 3 && waiting.size) {
        const id = waiting.values().next().value!;
        waiting.delete(id);
        const doc = byId.get(id)!;
        pending.add(id);
        void getThumbnail(doc.pdf_hash || id, doc.file_path, 360)
          .then((url) => {
            if (url && !disposed && near.has(id)) {
              setThumbs((prev) => ({ ...prev, [id]: url }));
            }
          })
          .finally(() => {
            pending.delete(id);
            drain();
          });
      }
    }

    let observer: IntersectionObserver | undefined;
    if (lazy && grid.current && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        if (disposed) return;
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.docId!;
          if (!byId.has(id)) continue;
          if (entry.isIntersecting) {
            near.add(id);
            if (!pending.has(id)) waiting.add(id);
          } else if (near.delete(id)) {
            waiting.delete(id);
            setThumbs((prev) => {
              if (!prev[id]) return prev;
              const next = { ...prev };
              delete next[id];
              return next;
            });
          }
        }
        drain();
      }, { rootMargin: "400px 0px" });
      for (const card of grid.current.children) observer.observe(card);
    } else {
      for (const id of byId.keys()) {
        near.add(id);
        waiting.add(id);
      }
      drain();
    }
    return () => {
      disposed = true;
      observer?.disconnect();
    };
  }, [docs, grid, lazy]);

  return thumbs;
}
