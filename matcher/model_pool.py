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
import re
import time
from pathlib import Path

import requests

CONFIG = json.loads((Path(__file__).parent / "models.json").read_text(encoding="utf-8"))


def _csv_env(name):
    return [m.strip() for m in os.environ.get(name, "").split(",") if m.strip()]


POOL = CONFIG["pool"]
# Below this many independent opinions, an "ensemble" score is not comparable to the others.
MIN_SCORERS = CONFIG["min_scorers"]
SCORECARD_DIMENSIONS = (
    "core_skills", "relevant_experience", "target_alignment",
    "seniority_fit", "workplace_fit", "requirements_coverage",
)


class ModelUnavailable(RuntimeError):
    """The model is gone or not served for this account: retrying cannot help."""


class InvalidAnswer(ValueError):
    """The model answered, but not with something usable: use another one."""


def with_fallbacks(preferred):
    """Preferred models first, then the rest of the pool in order. Each model once."""
    return list(dict.fromkeys([*preferred, *POOL]))


def choose_scorers(override):
    """The override or the head of the pool, completed from the pool up to MIN_SCORERS."""
    chosen = list(dict.fromkeys(override or POOL[: CONFIG["scorers"]]))
    return with_fallbacks(chosen)[: max(len(chosen), MIN_SCORERS)]


SCORERS = choose_scorers(_csv_env("NVIDIA_ENSEMBLE_SCORERS"))
SYNTHESIZER = os.environ.get("NVIDIA_ENSEMBLE_SYNTHESIZER", "").strip() or POOL[0]


def check_response(response, model):
    """Like raise_for_status(), but tells a retired model from a transient error."""
    code = response.status_code
    if code in (404, 410) or (code == 400 and "DEGRADED" in response.text):
        raise ModelUnavailable(f"{model} unavailable (HTTP {code})")
    response.raise_for_status()


def read_content(response, model):
    """The final answer of a chat completion, or an exception: never a partial or empty one."""
    check_response(response, model)
    try:
        choice = response.json()["choices"][0]
        finish_reason, content = choice.get("finish_reason"), choice["message"].get("content")
    except (ValueError, LookupError, TypeError, AttributeError) as e:
        raise InvalidAnswer(f"{model} answer malformed: {type(e).__name__}") from e
    if finish_reason == "length":
        raise InvalidAnswer(f"{model} answer truncated")
    if not isinstance(content, str) or not content.strip():
        raise InvalidAnswer(f"{model} answer empty")
    return content


def check_analysis(parsed):
    """Return the analysis if it holds a real score, so that no default can stand in for one."""
    scorecard = parsed.get("scorecard") if isinstance(parsed, dict) else None
    if not isinstance(scorecard, dict):
        raise InvalidAnswer("invalid analysis: no scorecard")
    for name in SCORECARD_DIMENSIONS:
        dimension = scorecard.get(name)
        score = dimension.get("score") if isinstance(dimension, dict) else None
        if isinstance(score, bool) or not isinstance(score, (int, float)) or not 1 <= score <= 5:
            raise InvalidAnswer(f"invalid analysis: {name} score is {score!r}")
    # Wording varies between models ("maybe"...): only its presence is checked.
    if not isinstance(parsed.get("verdict"), str) or not parsed["verdict"].strip():
        raise InvalidAnswer("invalid analysis: no verdict")
    blockers = parsed.get("blockers")
    # Each blocker lowers the score or the verdict: an empty one must not count
    if not isinstance(blockers, list) or not all(isinstance(b, (str, dict)) and b and str(b).strip() for b in blockers):
        raise InvalidAnswer("invalid analysis: no valid blockers list")
    return parsed


def probe(model, url, headers):
    """One tiny request. state: ok | dead (retired) | down (overload, timeout, unusable answer...)."""
    started = time.time()
    payload = {
        "model": model,
        "max_tokens": 4000,  # reasoning models think before answering
        "messages": [{"role": "user", "content": 'Return only this JSON: {"ok": true}'}],
    }
    try:
        response = requests.post(url, headers=headers, json=payload, timeout=90)
        content = read_content(response, model)
        if not re.search(r'"ok"\s*:\s*true', content):
            raise InvalidAnswer(f"unexpected answer: {content[:80]}")
        state, error = "ok", None
    except ModelUnavailable as e:
        state, error = "dead", str(e)
    except Exception as e:
        state, error = "down", f"{type(e).__name__}: {e}"[:200]
    return {"state": state, "error": error, "seconds": round(time.time() - started, 1)}


def main():
    from ensemble_runner import API_KEY, CHAT_COMPLETIONS_URL

    headers = {"Authorization": f"Bearer {API_KEY}"}
    scoring = with_fallbacks(SCORERS)
    models = list(dict.fromkeys([*scoring, SYNTHESIZER]))
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        states = dict(zip(models, executor.map(lambda m: probe(m, CHAT_COMPLETIONS_URL, headers), models)))
    try:
        catalogue_url = CHAT_COMPLETIONS_URL.removesuffix("/chat/completions") + "/models"
        response = requests.get(catalogue_url, headers=headers, timeout=30)
        response.raise_for_status()
        catalogue = sorted({m["id"] for m in response.json()["data"]})
    except Exception:
        catalogue = None  # informative only: never block scoring on it
    # A synthesizer outside the pool never scores: it does not count.
    usable = sum(states[m]["state"] == "ok" for m in scoring)
    print(json.dumps({"models": states, "usable": usable, "min_scorers": MIN_SCORERS, "catalogue": catalogue}))


if __name__ == "__main__":
    main()
