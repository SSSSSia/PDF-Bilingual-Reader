import type { QueueSnapshot, QueueStorage } from "./importQueue";

/** IndexedDB 可直接保存 File，避免转成 base64 并塞入同步存储。
 * 仅保留等待项和在途任务标记，清空、成功或删除时一并释放相应文件。 */
export function queueStorage(): QueueStorage {
  let revision = 0;
  function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const db = indexedDB.open("pdf-reader-imports", 1);
      let blocked = false;
      db.onupgradeneeded = () => db.result.createObjectStore("queue");
      db.onerror = () => reject(db.error);
      db.onblocked = () => {
        blocked = true;
        reject(new Error("请关闭其他阅读窗口后重试"));
      };
      db.onsuccess = () => blocked ? db.result.close() : resolve(db.result);
    });
  }

  return {
    async read() {
      const db = await open();
      try {
        const { saved, version } = await new Promise<{ saved?: QueueSnapshot; version: number }>(
          (resolve, reject) => {
            const tx = db.transaction("queue");
            const store = tx.objectStore("queue");
            const state = store.get("snapshot");
            const version = store.get("revision");
            tx.oncomplete = () => resolve({ saved: state.result, version: version.result || 0 });
            tx.onabort = () => reject(tx.error);
          },
        );
        revision = version;
        if (!saved) return;
        const { pending, submitted, completed } = saved;
        if (!Number.isSafeInteger(completed) || completed < 0 ||
          (submitted && typeof submitted.name !== "string")) throw new Error("队列记录格式错误");
        if (!Array.isArray(pending) || !pending.every((item) =>
          item && typeof item.name === "string" && /\.pdf$/i.test(item.name) &&
          ("path" in item ? typeof item.path === "string" && /\.pdf$/i.test(item.path) : item.file instanceof File)
        )) throw new Error("等待项格式错误");
        return { pending, submitted, completed };
      } finally {
        db.close();
      }
    },
    async write(snapshot) {
      const db = await open();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction("queue", "readwrite");
          const store = tx.objectStore("queue");
          const version = store.get("revision");
          let failure: unknown;
          version.onsuccess = () => {
            try {
              // 同一队列被另一个窗口推进后，旧窗口不可覆盖或再次提交其中的文件。
              if ((version.result || 0) !== revision) throw new Error("队列已在其他窗口更新，请刷新");
              if (snapshot.pending.length || snapshot.submitted) store.put(snapshot, "snapshot");
              else store.delete("snapshot");
              store.put(revision + 1, "revision");
            } catch (e) {
              failure = e;
              tx.abort();
            }
          };
          tx.oncomplete = () => { revision++; resolve(); };
          tx.onabort = () => reject(failure || tx.error);
        });
      } finally {
        db.close();
      }
    },
  };
}
