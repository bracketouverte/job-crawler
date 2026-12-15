"""
Web enrichment for job analysis — 3 sources:
  1. Direct HTML fetch  — Greenhouse/Lever "About [Company]" block (~1s, free)
  2. Glassdoor reviews  — via Brave Search snippets (no browser required)
  3. Levels.fyi comp    — via Brave Search snippets (no browser required)

All results are cached in state/enrichment-cache.json (TTL: 15 days).
Returns a plain string suitable for injection into LLM prompts.

Usage:
    from web_enrichment import enrich
    context = enrich(source_key, job_url, company_name=None)
    # context is "" if nothing found, or a "## Company context\n..." block
"""
import json
import os
import re
import time
import urllib.parse
from pathlib import Path

import requests

# ── Config ────────────────────────────────────────────────────────────────────
_STATE_DIR    = Path(os.environ.get("WEB_ENRICHMENT_STATE_DIR", Path(__file__).parent / "state"))
_CACHE_FILE   = _STATE_DIR / "enrichment-cache.json"
_CACHE_TTL    = 15 * 86400   # 15 days in seconds

_BRAVE_KEY    = os.environ.get("BRAVE_SEARCH_API", "")
_BRAVE_URL    = "https://api.search.brave.com/res/v1/web/search"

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

        for para in text.split("\n\n"):
            para = para.strip()
            if len(para.split()) > 25:
                return re.sub(r"\s+", " ", para)[:500]

    except Exception:
        pass
    return ""

# ── Sources 2 & 3: Brave Search snippets (Glassdoor + Levels.fyi) ─────────────
def _strip_html(text: str) -> str:
    text = re.sub(r"<[^>]+>", "", text)
    text = text.replace("&quot;", '"').replace("&amp;", "&").replace("&#x27;", "'").replace("&lt;", "<").replace("&gt;", ">")
    return text

def _brave_search(query: str, count: int = 5) -> list[dict]:
    """Return Brave web search results [{title, url, description}]."""
    if not _BRAVE_KEY:
        return []
    try:
        r = requests.get(
            _BRAVE_URL,
            headers={"Accept": "application/json", "X-Subscription-Token": _BRAVE_KEY},
            params={"q": query, "count": count, "result_filter": "web"},
            timeout=8,
        )
        if r.status_code == 200:
            return r.json().get("web", {}).get("results", [])
    except Exception:
        pass
    return []

def _fetch_glassdoor_snippets(company_name: str) -> str:
    """Pull Glassdoor review snippets from Brave Search."""
    results = _brave_search(f"{company_name} glassdoor reviews culture", count=5)
    parts = []
    for result in results:
        url = result.get("url", "")
        if "glassdoor.com" not in url:
            continue
        desc = _strip_html(result.get("description", "")).strip()
        if desc and len(desc) > 30:
            parts.append(desc)
    return " | ".join(parts[:3]) if parts else ""

def _fetch_levels_snippets(company_name: str) -> str:
    """Pull Levels.fyi comp snippets from Brave Search."""
    results = _brave_search(f"{company_name} levels.fyi salaries compensation", count=5)
    parts = []
    for result in results:
        url = result.get("url", "")
        if "levels.fyi" not in url:
            continue
        desc = _strip_html(result.get("description", "")).strip()
        if desc and len(desc) > 30:
            parts.append(desc)
    return " | ".join(parts[:2]) if parts else ""

# ── Public API ────────────────────────────────────────────────────────────────
def enrich(
    source_key: str,
    job_url: str,
    company_name: str | None = None,
    force_refresh: bool = False,
) -> str:
    """
    Fetch and cache enrichment context for a job.
    Sources: Direct HTML + Glassdoor snippets + Levels.fyi snippets (last two via Brave Search).
    Returns "## Company context\\n..." or "" if nothing found.
    """
    cache = _load_cache()
    cache_key = f"{source_key}|{job_url}"
    if not force_refresh:
        cached = _cache_get(cache, cache_key)
        if cached is not None:
            return cached

    parts = []
    company = company_name or source_key

    about = _fetch_about_block(job_url, source_key)
    if about:
        parts.append(f"About {company} (from job page):\n{about}")

    if _BRAVE_KEY:
        gd = _fetch_glassdoor_snippets(company)
        if gd:
            parts.append(f"Glassdoor ({company}):\n{gd}")

        lvl = _fetch_levels_snippets(company)
        if lvl:
            parts.append(f"Levels.fyi ({company}):\n{lvl}")

    result = "## Company context\n\n" + "\n\n".join(parts) if parts else ""
    _cache_set(cache, cache_key, result)
    _save_cache(cache)
    return result


if __name__ == "__main__":
    import sys
    args = [a for a in sys.argv[1:] if a != "--force-refresh"]
    force = "--force-refresh" in sys.argv[1:]
    if len(args) < 2:
        print("Usage: web_enrichment.py <source_key> <job_url> [company_name] [--force-refresh]")
        sys.exit(1)
    out = enrich(args[0], args[1], company_name=args[2] if len(args) > 2 else None, force_refresh=force)
    print(out or "(no enrichment found)")
