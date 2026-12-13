#!/usr/bin/env python3
"""
LLM model pool: which models score jobs, in which order they replace each other,
and whether they still answer.

models.json is the single source of truth (also read by the viewer). Providers retire
models without notice and their catalogue lists models that cannot be called, so the
only reliable check is a real request: `python model_pool.py` prints it as JSON.
"""
import concurrent.futures
import json
import os
import time
from pathlib import Path

import requests

CONFIG = json.loads((Path(__file__).parent / "models.json").read_text(encoding="utf-8"))


def _csv_env(name):
    return [m.strip() for m in os.environ.get(name, "").split(",") if m.strip()]


POOL = CONFIG["pool"]
SCORERS = _csv_env("NVIDIA_ENSEMBLE_SCORERS") or POOL[: CONFIG["scorers"]]
SYNTHESIZER = os.environ.get("NVIDIA_ENSEMBLE_SYNTHESIZER", "").strip() or POOL[0]
# Below this many independent opinions, an "ensemble" score is not comparable to the others.
MIN_SCORERS = min(CONFIG["min_scorers"], len(SCORERS))


class ModelUnavailable(RuntimeError):
    """The model is gone or not served for this account: retrying cannot help."""


def with_fallbacks(preferred):
    """Preferred models first, then the rest of the pool in order."""
    return preferred + [m for m in POOL if m not in preferred]


def check_response(response, model):
    """Like raise_for_status(), but tells a retired model from a transient error."""
    code = response.status_code
    if code in (404, 410) or (code == 400 and "DEGRADED" in response.text):
        raise ModelUnavailable(f"{model} unavailable (HTTP {code})")
    response.raise_for_status()


def probe(model, url, headers):
    """One tiny request. state: ok | dead (retired) | down (transient: overload, timeout, 5xx...)."""
    started = time.time()
    payload = {
        "model": model,
        "max_tokens": 1000,
        "messages": [{"role": "user", "content": 'Return only this JSON: {"ok": true}'}],
    }
    try:
        response = requests.post(url, headers=headers, json=payload, timeout=90)
        check_response(response, model)
        response.json()["choices"][0]["message"]
        state, error = "ok", None
    except ModelUnavailable as e:
        state, error = "dead", str(e)
    except Exception as e:
        state, error = "down", f"{type(e).__name__}: {e}"[:200]
    return {"state": state, "error": error, "seconds": round(time.time() - started, 1)}


def main():
    from ensemble_runner import API_KEY, CHAT_COMPLETIONS_URL

    headers = {"Authorization": f"Bearer {API_KEY}"}
    models = with_fallbacks(list(dict.fromkeys([*SCORERS, SYNTHESIZER])))
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        states = dict(zip(models, executor.map(lambda m: probe(m, CHAT_COMPLETIONS_URL, headers), models)))
    try:
        catalogue_url = CHAT_COMPLETIONS_URL.removesuffix("/chat/completions") + "/models"
        response = requests.get(catalogue_url, headers=headers, timeout=30)
        response.raise_for_status()
        catalogue = sorted({m["id"] for m in response.json()["data"]})
    except Exception:
        catalogue = None  # informative only: never block scoring on it
    print(json.dumps({"models": states, "min_scorers": MIN_SCORERS, "catalogue": catalogue}))


if __name__ == "__main__":
    main()
