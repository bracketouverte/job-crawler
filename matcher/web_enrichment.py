"""
Web enrichment for job analysis — 3 sources:
  1. Direct HTML fetch  — Greenhouse/Lever "About [Company]" block (~1s, free)
  2. Glassdoor          — reviews + culture summary via Windows Chrome (cookies required)
  3. Levels.fyi         — comp data via Windows Chrome (SPA)

All results are cached in state/enrichment-cache.json (TTL: 15 days).
Returns a plain string suitable for injection into LLM prompts.

Usage:
    from web_enrichment import enrich
    context = enrich(source_key, job_url, glassdoor_url=None, levels_url=None)
    # context is "" if nothing found, or a "## Company context\\n..." block
"""
import json
import os
import re
import time
from pathlib import Path

import requests

# ── Config ────────────────────────────────────────────────────────────────────
_STATE_DIR    = Path(os.environ.get("WEB_ENRICHMENT_STATE_DIR", Path(__file__).parent / "state"))
_CACHE_FILE   = _STATE_DIR / "enrichment-cache.json"
_CACHE_TTL    = 15 * 86400   # 15 days in seconds
_HTTP_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
}

# ── Cache ─────────────────────────────────────────────────────────────────────
def _load_cache() -> dict:
    try:
        return json.loads(_CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}

def _save_cache(cache: dict) -> None:
    _STATE_DIR.mkdir(parents=True, exist_ok=True)
    _CACHE_FILE.write_text(json.dumps(cache, ensure_ascii=False, indent=2), encoding="utf-8")

def _cache_get(cache: dict, key: str) -> str | None:
    entry = cache.get(key)
    if not entry:
        return None
    if time.time() - entry.get("ts", 0) > _CACHE_TTL:
        return None
    return entry.get("value", "")

def _cache_set(cache: dict, key: str, value: str) -> None:
    cache[key] = {"ts": int(time.time()), "value": value}

# ── Source 1: Direct HTML fetch (Greenhouse/Lever static pages) ───────────────
def _fetch_about_block(job_url: str, source_key: str) -> str:
    """Extract 'About [Company]' / 'Who We Are' block from a static job page."""
    try:
        r = requests.get(job_url, headers=_HTTP_HEADERS, timeout=10, allow_redirects=True)
        if r.status_code != 200 or "error=true" in r.url:
            return ""
        html = r.text
        # Strip to plain text with newlines at block elements
        text = re.sub(r"<(br|p|div|li|h[1-6]|tr|td)[^>]*>", "\n", html, flags=re.IGNORECASE)
        text = re.sub(r"</[^>]+>", "", text)
        text = re.sub(r"<[^>]+>", "", text)
        text = re.sub(r"&nbsp;", " ", text)
        text = re.sub(r"&amp;", "&", text)
        text = re.sub(r"&#\d+;|&[a-z]+;", " ", text)
        text = re.sub(r"[ \t]+", " ", text)
        text = re.sub(r"\n{3,}", "\n\n", text)

        patterns = [
            rf"(?i)(about\s+{re.escape(source_key)})",
            r"(?i)(who we are)",
            r"(?i)(about us\b)",
            r"(?i)(our mission)",
            r"(?i)(our company)",
        ]
        for pat in patterns:
            m = re.search(pat, text)
            if m:
                snippet = text[m.start(): m.start() + 700].strip()
                snippet = re.sub(r"\s+", " ", snippet)
                if len(snippet) > 80:
                    return snippet[:600]

        # Fallback: first paragraph with >25 words
        for para in text.split("\n\n"):
            para = para.strip()
            if len(para.split()) > 25:
                return re.sub(r"\s+", " ", para)[:500]

    except Exception:
        pass
    return ""

# ── Public API ────────────────────────────────────────────────────────────────
def enrich(
    source_key: str,
    job_url: str,
    company_name: str | None = None,
    extra_context: str = "",
) -> str:
    """
    Fetch and cache enrichment context for a job.
    - Direct HTML fetch (About block) always runs — free, ~1s, no browser needed.
    - extra_context: pre-fetched Glassdoor/Levels text, injected by the caller (viewer TS).
    Returns a prompt-ready string (empty if nothing found).
    """
    cache = _load_cache()
    cache_key = f"{source_key}|{job_url}"
    # Only use cache when no extra_context supplied (browser fetch bypasses cache TTL)
    if not extra_context:
        cached = _cache_get(cache, cache_key)
        if cached is not None:
            return cached

    parts = []
    company = company_name or source_key

    about = _fetch_about_block(job_url, source_key)
    if about:
        parts.append(f"About {company} (from job page):\n{about}")

    if extra_context and extra_context.strip():
        parts.append(extra_context.strip())

    result = "## Company context\n\n" + "\n\n".join(parts) if parts else ""

    if not extra_context:
        _cache_set(cache, cache_key, result)
        _save_cache(cache)
    return result


if __name__ == "__main__":
    import sys
    args = sys.argv[1:]
    if len(args) < 2:
        print("Usage: web_enrichment.py <source_key> <job_url>")
        sys.exit(1)
    out = enrich(args[0], args[1])
    print(out or "(no enrichment found)")
