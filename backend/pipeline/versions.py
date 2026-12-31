"""重排版译文版本。整篇快照负责还原阅读结果，段落缓存负责重译时复用。"""

import json
import re
import time

from cache.file_cache import ocr_profile, read_cache, service_id, text_hash, translate_key, write_cache
from translate.providers.openai_compat import PROMPT_VERSION

# 整篇译文随重排算法分版本，未变化的段落仍可复用原有译文。
REFLOW_VERSION = "text-layer-v27"


def _terms(terms: dict | None) -> dict[str, str]:
    if not isinstance(terms, dict):
        return {}
    return {
        k.strip(): v.strip() for k, v in terms.items()
        if isinstance(k, str) and isinstance(v, str) and k.strip() and v.strip()
    }


def merge_glossary(auto: dict, terms: dict | None) -> dict:
    """自定义术语排在前面，即使提示词条数受限，也优先采用用户译法。"""
    custom = _terms(terms)
    return {**custom, **{k: v for k, v in (auto or {}).items() if k not in custom}}


def _digest(value: dict) -> str:
    return text_hash(json.dumps(value, sort_keys=True, ensure_ascii=False))


def block_key(original: str, config: dict, *, legacy: bool = False) -> str:
    """按服务、模型和语向区分段落，术语只影响命中段。旧键限历史文献回读。"""
    terms = _terms(config.get("terms"))
    hits = {k: v for k, v in terms.items() if k in original}
    prompt = config.get("prompt_version", PROMPT_VERSION)
    if not legacy:
        origin = config.get("service_id") if config.get("id") else None
        prompt += f":service:{origin or service_id(config)}:from:{config.get('source_language', 'zh')}"
        # 旧版把斜体标题的首尾词当成公式保护，修复后只刷新受影响的缓存键。
        if (config.get("reflow_version", REFLOW_VERSION) in ("text-layer-v26", REFLOW_VERSION)
                and re.fullmatch(r"(?:#{1,6}\s+)?_[^_\n]+_", original.strip())):
            prompt += ":emphasis-v1"
    if hits:
        prompt += ":terms:" + _digest(hits)
    return translate_key(
        text_hash(original), config.get("target_language", "en"), config.get("model", ""), prompt
    )


def translation_profile(config: dict, ocr: dict | None = None, *, legacy_layout=False,
                        reflow_version: str | None = None) -> dict:
    """仅持久化恢复或区分版本所需的字段，不保存连接信息和术语内容。"""
    profile = {
        "service_id": service_id(config),
        "model": config.get("model", ""),
        "source_language": config.get("source_language", "zh"),
        "target_language": config.get("target_language", "en"),
        "prompt_version": PROMPT_VERSION,
    }
    if ocr is not None:
        profile.update(ocr_profile=ocr_profile(ocr), ocr_model=ocr.get("model", ""))
        if not legacy_layout:
            profile["reflow_version"] = reflow_version or REFLOW_VERSION
    terms = _terms(config.get("terms"))
    return {
        **profile,
        "id": _digest({**profile, "terms": terms})[:20],
        "term_count": len(terms),
    }


def make_version(config: dict, stats: dict, ocr: dict | None = None) -> dict:
    """同来源、模型、语向和术语表的补翻更新原版本。"""
    return {
        **translation_profile(config, ocr),
        "translated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "tr_total": stats["tr_total"],
        "tr_failed": stats["tr_failed"],
        "stats": dict(stats),
    }


def _snapshot_key(pdf_hash: str, version_id: str) -> str:
    return text_hash(f"reading-snapshot:v1:{pdf_hash}:{version_id}")


def read_snapshot(cache_dir: str, pdf_hash: str, version_id: str) -> dict | None:
    data = read_cache(cache_dir, _snapshot_key(pdf_hash, version_id))
    if isinstance(data, dict) and isinstance(data.get("pages"), list) and data["pages"]:
        return data
    return None


def write_snapshot(cache_dir: str, pdf_hash: str, version_id: str, snapshot: dict) -> None:
    write_cache(cache_dir, _snapshot_key(pdf_hash, version_id), snapshot)
