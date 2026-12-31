/** 缓存以 PDF 内容和目标尺寸为键，改名、归档、切页时复用。 */
export function createThumbnailCache(
  render: (path: string, maxSide: number) => Promise<string | null>,
  capacity = 72,
) {
  const cache = new Map<string, string>();
  const running = new Map<string, Promise<string | null>>();
  return (hash: string, path: string, maxSide: number) => {
    const key = `${hash}:${maxSide}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return Promise.resolve(hit);
    }
    const pending = running.get(key);
    if (pending) return pending;
    const task = render(path, maxSide)
      .then((url) => {
        if (url) {
          cache.set(key, url);
          if (cache.size > capacity) cache.delete(cache.keys().next().value!);
        }
        return url;
      })
      .finally(() => running.delete(key));
    running.set(key, task);
    return task;
  };
}
