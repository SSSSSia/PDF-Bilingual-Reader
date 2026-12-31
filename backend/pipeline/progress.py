"""轮询的增量表示。保留最近一次已返回的段落状态，客户端落后时重发整份。"""

from collections import OrderedDict


class ProgressFeed:
    def __init__(self, limit: int = 4):
        self.limit = limit
        self._latest = OrderedDict()
        self._revision = 0

    def response(self, result: dict, since: int | None) -> dict:
        if since is None or result["status"] == "unknown":
            return result
        job_id = result["job_id"]
        pages = result.get("pages") or []
        # 块内的坐标数组在标注时会整体替换。保留浅拷贝即可发现原地的译文和标记变化。
        current = {
            (p["page"], b["block_id"]): dict(b)
            for p in pages for b in p["blocks"]
        }
        shape = tuple((p["page"], p.get("layout_guard"), tuple(b["block_id"] for b in p["blocks"]))
                      for p in pages)
        previous = self._latest.pop(job_id, None)
        payload = dict(result)
        if previous and since == previous[0] and shape == previous[1]:
            patches = [b for key, b in current.items() if b != previous[2][key]]
            payload.pop("pages", None)
            payload["patches"] = patches
            if not patches:
                payload["revision"] = since
                self._latest[job_id] = previous
                return payload
        self._revision += 1
        payload["revision"] = self._revision
        self._latest[job_id] = (self._revision, shape, current)
        while len(self._latest) > self.limit:
            self._latest.popitem(last=False)
        return payload
