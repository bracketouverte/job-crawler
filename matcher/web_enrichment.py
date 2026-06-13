"""
Web enrichment for job analysis — 3 sources:
  1. Direct HTML fetch  — Greenhouse/Lever "About [Company]" block (~1s, free)
  2. Glassdoor          — reviews + culture summary via Windows Chrome (cookies required)
  3. Levels.fyi         — comp data via Windows Chrome (SPA)

All results are cached in state/enrichment-cache.json (TTL: 15 days).
Returns a plain string suitable for injection into LLM prompts.

Usage:
    from web_enrichment import enrich
    context = enrich(source_key, job_url, company_name=None)
    # context is "" if nothing found, or a "## Company context\\n..." block
"""
import json
import os
import re
import time
import urllib.parse
from pathlib import Path

import requests

# ── Config ────────────────────────────────────────────────────────────────────
_STATE_DIR          = Path(os.environ.get("WEB_ENRICHMENT_STATE_DIR", Path(__file__).parent / "state"))
_CACHE_FILE         = _STATE_DIR / "enrichment-cache.json"
_CACHE_TTL          = 15 * 86400   # 15 days in seconds
_BROWSER_SERVICE    = os.environ.get("WEB_ENRICHMENT_BROWSER_SERVICE_URL", "http://127.0.0.1:7654")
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

# ── Source 2 & 3: Browser-based fetch (Glassdoor / Levels.fyi) ───────────────
def _build_glassdoor_url(company_name: str) -> str:
    q = urllib.parse.quote_plus(company_name)
    return f"https://www.glassdoor.com/Search/results.htm?keyword={q}"

def _build_levels_url(company_name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", company_name.lower()).strip("-")
    return f"https://www.levels.fyi/companies/{slug}/salaries/"

def _extract_glassdoor_text(raw: str) -> str:
    """Pull culture/review content from Glassdoor page text."""
    # Look for "Pros" / culture signals
    patterns = [
        r"(?s)(pros[\s\S]{0,1500})",
        r"(?s)(culture & values[\s\S]{0,1200})",
        r"(?s)(work.?life balance[\s\S]{0,800})",
    ]
    for pat in patterns:
        m = re.search(pat, raw, re.IGNORECASE)
        if m and len(m.group(1)) > 100:
            text = re.sub(r"\s+", " ", m.group(1)).strip()
            return text[:800]
    # Fallback: first 800 chars of non-boilerplate content
    cleaned = re.sub(r"\s+", " ", raw).strip()
    return cleaned[:800] if len(cleaned) > 100 else ""

def _extract_levels_text(raw: str, company_name: str) -> str:
    """Pull salary/comp data from Levels.fyi page text."""
    patterns = [
        rf"(?s)({re.escape(company_name)}[\s\S]{{0,1500}})",
        r"(?s)(total compensation[\s\S]{0,1200})",
        r"(?s)(base salary[\s\S]{0,800})",
    ]
    for pat in patterns:
        m = re.search(pat, raw, re.IGNORECASE)
        if m and len(m.group(1)) > 100:
            text = re.sub(r"\s+", " ", m.group(1)).strip()
            return text[:800]
    cleaned = re.sub(r"\s+", " ", raw).strip()
    return cleaned[:800] if len(cleaned) > 100 else ""

def _fetch_browser_urls(urls: list[str]) -> dict:
    """
    Call the host-side browser-fetch-service.
    Returns {url: {title, text, ok}} or {} on failure.
    """
    try:
        r = requests.post(
            f"{_BROWSER_SERVICE}/fetch",
            json={"urls": urls},
            timeout=70,
        )
        if r.status_code == 200:
            data = r.json()
            return data.get("results", {})
    except Exception as e:
        pass
    return {}

def _service_available() -> bool:
    """Quick liveness check for the browser service."""
    try:
        requests.options(f"{_BROWSER_SERVICE}/fetch", timeout=1)
        return True
    except Exception:
        # Try a HEAD — some servers respond to OPTIONS differently
        try:
            requests.head(f"{_BROWSER_SERVICE}/", timeout=1)
            return True
        except Exception:
            return False

# ── Public API ────────────────────────────────────────────────────────────────
def enrich(
    source_key: str,
    job_url: str,
    company_name: str | None = None,
    force_refresh: bool = False,
) -> str:
    """
    Fetch and cache enrichment context for a job.
    Sources (in order):
      1. Direct HTML (About block from job page) — always attempted, free
      2. Glassdoor — via browser service if available
      3. Levels.fyi — via browser service if available
    Returns a prompt-ready "## Company context\\n..." string, or "" if nothing found.
    """
    cache = _load_cache()
    cache_key = f"{source_key}|{job_url}"
    if not force_refresh:
        cached = _cache_get(cache, cache_key)
        if cached is not None:
            return cached

    parts = []
    company = company_name or source_key

    # Source 1: direct HTML
    about = _fetch_about_block(job_url, source_key)
    if about:
        parts.append(f"About {company} (from job page):\n{about}")

    # Sources 2 & 3: browser (Glassdoor + Levels) — only if service is up
    if _service_available():
        gd_url  = _build_glassdoor_url(company)
        lvl_url = _build_levels_url(company)
        fetched = _fetch_browser_urls([gd_url, lvl_url])

        gd = fetched.get(gd_url, {})
        if gd.get("ok"):
            text = _extract_glassdoor_text(gd["text"])
            if text:
                parts.append(f"Glassdoor ({company}):\n{text}")

        lvl = fetched.get(lvl_url, {})
        if lvl.get("ok"):
            text = _extract_levels_text(lvl["text"], company)
            if text:
                parts.append(f"Levels.fyi ({company}):\n{text}")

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
