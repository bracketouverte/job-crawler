#!/usr/bin/env python3
"""
Ensemble fit analyzer: runs 3 scorer models in parallel per JD, then synthesizes
with DeepSeek. Accepts the same --jobs-jsonl / --results-jsonl interface as
job_fit_analyzer.py so server.ts can call it as a drop-in replacement.
"""
import os, sys, json, time, re, argparse, concurrent.futures, hashlib
from pathlib import Path
import requests

try:
    from ad_quotes import TEXT_GROUPS, add_gap_once, normalize_quote_items, posting_quote_source, with_inline_quotes
    from matching_intelligence import (
        build_match_context,
        build_match_context_from_profile_data,
        build_profile_text,
        foreign_location,
        format_match_context,
    )
    from profile_source import load_profile
    from model_pool import (
        MIN_SCORERS, SCORERS, SYNTHESIZER, InvalidAnswer, ModelUnavailable, check_analysis, read_content, with_fallbacks,
    )
except ImportError:  # pragma: no cover - package import path
    from .ad_quotes import TEXT_GROUPS, add_gap_once, normalize_quote_items, posting_quote_source, with_inline_quotes
    from .matching_intelligence import (
        build_match_context,
        build_match_context_from_profile_data,
        build_profile_text,
        foreign_location,
        format_match_context,
    )
    from .profile_source import load_profile
    from .model_pool import (
        MIN_SCORERS, SCORERS, SYNTHESIZER, InvalidAnswer, ModelUnavailable, check_analysis, read_content, with_fallbacks,
    )

BASE_DIR = Path(__file__).parent
DEFAULT_PROFILE_DIR = os.environ.get("CAREER_OPS_DIR") or "career-ops"

API_KEY = os.environ.get("NVIDIA_API_KEY", "").strip()


DEFAULT_NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1"


def chat_completions_url():
    explicit_url = (
        os.environ.get("NVIDIA_CHAT_COMPLETIONS_URL")
        or os.environ.get("NVIDIA_NIM_CHAT_COMPLETIONS_URL")
    )
    if explicit_url:
        return explicit_url.strip().rstrip("/")

    base_url = (
        os.environ.get("NVIDIA_BASE_URL")
        or os.environ.get("NVIDIA_NIM_BASE_URL")
        or DEFAULT_NVIDIA_BASE_URL
    ).strip().rstrip("/")
    if base_url.endswith("/chat/completions"):
        return base_url
    return f"{base_url}/chat/completions"


CHAT_COMPLETIONS_URL = chat_completions_url()

_PRE_SCORING_CHECKS = """
=== PRE-SCORING CHECKS (apply before assigning dimension scores) ===

Check A — Employment model:
- If the hiring company is a consulting, professional services, or staffing/contracting firm where the candidate would be embedded at external client sites → cap target_alignment at 2.0. Add to blockers: "Job type: consulting/professional services — not a target employment model."

Check B — Domain match:
- Identify the primary industry domain the role requires (e.g. healthcare, fintech, logistics). Check whether the CV shows direct experience in that domain.
- If domain experience is a must-have AND the candidate has none → cap relevant_experience at 2.0. Add to blockers: "Domain mismatch: role requires [domain] experience — candidate has none."
- Transferable/adjacent experience belongs only in mitigation, never raises a capped score.

Check C — Explicit must-have requirements with no CV evidence:
- Identify requirements phrased as hard requirements: "X+ years of [specific skill/function]", "required", "must have", "experience with [specific platform/domain]".
- For each, verify direct CV evidence — not adjacent, not transferable, but actual matching experience.
- 2+ unmet hard requirements → reduce requirements_coverage by 1.0 per gap (floor 1.0). Add each to blockers.
- 1 unmet hard requirement → reduce requirements_coverage by 0.75. Add to gaps with severity: high.
- Do NOT use transferable skills to satisfy a hard requirement. Example: "3+ years managing eCommerce websites" is NOT satisfied by B2B SaaS experience.

Culture-fit guard — apply before finalizing any blocker:
- If a requirement uses language indicating personal passion or values — "passionate about", "love", "care about", "genuine interest in", "enthusiasm for", "excited by", "belief in", "connects with" — it is a CULTURE FIT signal, NOT a hard requirement.
- Never create a hard blocker from a culture-fit signal. Add it to gaps with blocker: false, severity: low. This applies even if the JD says "required".

Check D — Geographic eligibility:
- Use the structured match context supplied with the JD. It was extracted generically from the candidate profile and JD.
- If matches.location.status is incompatible → cap workplace_fit at 1.5 and add a blocker with the structured reason.
- If matches.location.status is compatible → do not invent geographic blockers.
- Do not infer job location from compensation notes. Compensation geography is not the same as work eligibility.
- Excluded regions only block the candidate if they overlap the candidate's extracted region(s).

Check E — Niche domain screening risk:
- Identify whether this role is in a specialist niche where recruiters screen on domain fluency BEFORE technical fit.
- Niche domains: cannabis/regulated substances, ad tech/programmatic/identity resolution/addressability, trucking/fleet/telematics/IoT logistics, wellness coaching platforms requiring personal passion, investment banking/capital markets/buy-side research, legaltech, govtech, edtech platforms explicitly requiring coding PMs.
- Trigger ONLY when ALL THREE: (1) role is clearly in one of these niches, (2) JD signals domain fluency as differentiator via niche-specific terminology, (3) candidate has NO direct niche experience.
- If triggered → reduce target_alignment by 0.75 (subtract, don't cap). Add to gaps with blocker: false, severity: medium: "Niche domain gap: [domain] — recruiter screening risk." Do NOT add to blockers.
- When in doubt, do NOT trigger.

=== END PRE-SCORING CHECKS ===
"""

_QUOTE_RULE = """
ad_quote = the exact sentence of the ad that states the requirement this item is about; "" if the ad does not state it. Keep excerpts under 200 characters."""

SCORER_SYSTEM = """You are a senior technical recruiting evaluator. Evaluate the job posting against the candidate profile.
""" + _PRE_SCORING_CHECKS + """
Return ONLY valid JSON, no markdown, no explanation:
{
  "archetype": {"primary": "...", "secondary": "..."},
  "role_summary": {"domain": "...", "seniority": "...", "remote_policy": "...", "tldr": "..."},
  "scorecard": {
    "core_skills": {"score": 4.0, "reason": "..."},
    "relevant_experience": {"score": 4.0, "reason": "..."},
    "target_alignment": {"score": 4.0, "reason": "..."},
    "seniority_fit": {"score": 4.0, "reason": "..."},
    "workplace_fit": {"score": 4.0, "reason": "..."},
    "requirements_coverage": {"score": 4.0, "reason": "..."}
  },
  "forces": [{"text": "SQL experience", "ad_quote": "You will analyze customer data with SQL."}],
  "faiblesses": [{"text": "Limited payroll experience", "ad_quote": "Payroll experience is preferred."}],
  "tool_match": [{"tool": "...", "profile_evidence": "...", "strength": "direct", "importance": "important"}],
  "blockers": [{"text": "Outside hiring region", "ad_quote": "Applicants must live in Europe."}],
  "verdict": "yes",
  "remarques": "..."
}
Scores 1.0-5.0.""" + _QUOTE_RULE

SYNTHESIS_SYSTEM = """You are a senior technical recruiting evaluator synthesizing multiple independent analyses of the same candidate + job.
""" + _PRE_SCORING_CHECKS + """
Synthesis rules:
- If models agree on a score (within 0.5), use that score.
- If models diverge, reason through which is most accurate; explain in the reason field.
- A model that ignored a pre-scoring check (e.g. scored high despite an unmet must-have) is wrong — override it.
- Merge forces/faiblesses/blockers: keep unique insights and their supporting ad quotes, remove duplicates.
- Write remarques integrating the best insight from each model.

Return ONLY valid JSON, no markdown, no explanation:
{
  "archetype": {"primary": "...", "secondary": "..."},
  "role_summary": {"domain": "...", "seniority": "...", "remote_policy": "...", "tldr": "..."},
  "scorecard": {
    "core_skills": {"score": 4.0, "reason": "..."},
    "relevant_experience": {"score": 4.0, "reason": "..."},
    "target_alignment": {"score": 4.0, "reason": "..."},
    "seniority_fit": {"score": 4.0, "reason": "..."},
    "workplace_fit": {"score": 4.0, "reason": "..."},
    "requirements_coverage": {"score": 4.0, "reason": "..."}
  },
  "forces": [{"text": "SQL experience", "ad_quote": "You will analyze customer data with SQL."}],
  "faiblesses": [{"text": "Limited payroll experience", "ad_quote": "Payroll experience is preferred."}],
  "tool_match": [{"tool": "...", "profile_evidence": "...", "strength": "direct", "importance": "important"}],
  "blockers": [{"text": "Outside hiring region", "ad_quote": "Applicants must live in Europe."}],
  "verdict": "yes",
  "remarques": "..."
}
Scores 1.0-5.0.""" + _QUOTE_RULE


def log(msg):
    # One write per line: the viewer parses them, and scorers log from parallel threads
    print(f"{msg}\n", end="", file=sys.stderr, flush=True)


# build_profile_text is imported from matching_intelligence


def strip_json(content):
    from json_repair import repair_json
    content = re.sub(r"^```(?:json)?\s*", "", content.strip())
    content = re.sub(r"\s*```$", "", content.strip())
    # Nemotron thinking=on often prefixes the JSON block with prose — skip to first {
    brace = content.find("{")
    if brace > 0:
        content = content[brace:]
    try:
        return json.loads(content)
    except json.JSONDecodeError:
        # Fall back to json_repair for Nemotron artifacts (trailing commas, bare newlines in strings, etc.)
        repaired = repair_json(content, return_objects=True)
        if isinstance(repaired, dict):
            return repaired
        raise ValueError(f"json_repair could not recover a dict from response")


def parse_analysis(raw, source):
    """strip_json() plus a validity check: it happily repairs a partial answer."""
    return check_analysis(normalize_quote_items(strip_json(raw), source))


# Reasoning models spend 4-8k tokens thinking before the JSON; a lower limit truncates them.
MAX_OUTPUT_TOKENS = 12000


def call_model(model, system, user_content, max_tokens=MAX_OUTPUT_TOKENS, temperature=0.2, retries=3):
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user_content},
        ],
        "temperature": temperature,
        "max_tokens": max_tokens,
    }
    headers = {"Authorization": f"Bearer {API_KEY}", "Content-Type": "application/json"}
    for attempt in range(1, retries + 1):
        try:
            r = requests.post(CHAT_COMPLETIONS_URL, headers=headers, json=payload, timeout=180)
            return read_content(r, model)
        except (ModelUnavailable, InvalidAnswer, requests.exceptions.Timeout):
            raise  # retrying costs minutes for nothing: let the caller use another model
        except Exception as e:
            if attempt == retries:
                raise
            wait = attempt * 2
            log(f"[ensemble] {model.split('/')[-1]} | attempt {attempt}/{retries} failed: {e} | retrying in {wait}s")
            time.sleep(wait)


def score_to_100(scorecard):
    weights = {
        "core_skills": 0.25,
        "relevant_experience": 0.25,
        "target_alignment": 0.20,
        "seniority_fit": 0.10,
        "workplace_fit": 0.10,
        "requirements_coverage": 0.10,
    }
    weighted = sum(scorecard.get(k, {}).get("score", 3.0) * w for k, w in weights.items())
    return int(round(((weighted - 1.0) / 4.0) * 100.0))


def infer_recommendation(score_5):
    if score_5 >= 4.5: return "apply_now"
    if score_5 >= 4.0: return "worth_applying"
    if score_5 >= 3.5: return "only_if_strategic"
    return "do_not_apply"


def score_100_to_5(score):
    return round(max(1.0, min(5.0, 1.0 + (4.0 * float(score) / 100.0))), 1)


def remove_location_false_positives(analysis):
    terms = ("geographic mismatch", "location mismatch", "state exclusion", "country mismatch")
    for key in ("blockers", "faiblesses"):
        analysis[key] = [item for item in analysis.get(key, []) if not any(term in str(item).lower() for term in terms)]
    analysis["gaps"] = [
        item for item in analysis.get("gaps", [])
        if not any(term in str(item.get("gap", "")).lower() for term in terms)
    ]


_CONSULTING_SIGNALS = (
    "billable hours", "client delivery", "client engagement", "placed at client",
    "work at client", "on-site at client", "client-facing delivery", "consulting firm",
    "professional services firm", "staffing firm", "accenture", "mckinsey", "deloitte",
    "bcg", "bain", "kpmg", "pwc", "ernst & young", "big 4", "boutique consulting",
)


_TOOL_BLOCKER_PATTERNS = re.compile(
    r'\b(unmet hard requirement|hard requirement unmet|missing.*tool|tooling gap|no.*experience with|lacks.*experience with)\b',
    re.IGNORECASE,
)
_SOFTENED_TOOL_PATTERN = re.compile(
    r'(?:tools?\s+(?:like|such as|including)|familiarity with|experience with tools like)\s+(\w[\w\s\-\.]+)',
    re.IGNORECASE,
)


def _remove_softened_tool_blockers(analysis, jd_text):
    """Strip tool-name blockers when the JD uses softening language for that tool."""
    jd_lower = (jd_text or "").lower()
    softened_tools = set()
    for m in _SOFTENED_TOOL_PATTERN.finditer(jd_lower):
        softened_tools.update(w.strip() for w in m.group(1).split(",") if len(w.strip()) > 2)
    if not softened_tools:
        return
    kept_blockers = []
    demoted = []
    for b in analysis.get("blockers", []):
        b_lower = str(b).lower()
        if _TOOL_BLOCKER_PATTERNS.search(b_lower) and any(tool in b_lower for tool in softened_tools):
            demoted.append(b)
        else:
            kept_blockers.append(b)
    if not demoted:
        return
    analysis["blockers"] = kept_blockers
    for b in demoted:
        gap_text = str(b).replace("Unmet hard requirement: ", "Tool ramp-up: ").replace("Hard requirement unmet: ", "Tool ramp-up: ")
        add_gap_once(analysis, {"gap": gap_text, "severity": "low", "blocker": False,
                                "ad_quote": analysis.get("blocker_quotes", {}).get(b, ""),
                                "mitigation": "JD uses softening language ('tools like X') — direct tool experience not strictly required."})


def _remove_consulting_false_positive(analysis, jd_text):
    """Strip Check A blocker if the JD contains no explicit consulting signals."""
    consulting_blocker_prefix = "job type: consulting"
    blockers = analysis.get("blockers", [])
    has_blocker = any(consulting_blocker_prefix in str(b).lower() for b in blockers)
    if not has_blocker:
        return
    jd_lower = (jd_text or "").lower()
    if any(sig in jd_lower for sig in _CONSULTING_SIGNALS):
        return
    analysis["blockers"] = [b for b in blockers if consulting_blocker_prefix not in str(b).lower()]
    analysis["gaps"] = [
        g for g in analysis.get("gaps", [])
        if consulting_blocker_prefix not in str(g.get("gap", "")).lower()
    ]
    scorecard = analysis.get("scorecard") or {}
    target = scorecard.get("target_alignment")
    if isinstance(target, dict) and float(target.get("score", 5.0) or 5.0) <= 2.0:
        target["score"] = 3.5
        target["reason"] = "[Guardrail] Check A false positive removed — no explicit consulting signals in JD."


def apply_match_guardrails(analysis, match_context):
    location = ((match_context or {}).get("matches") or {}).get("location") or {}
    status = location.get("status")
    reason = str(location.get("reason") or "").strip()
    scorecard = analysis.get("scorecard") or {}
    workplace = scorecard.get("workplace_fit")

    if status == "compatible":
        remove_location_false_positives(analysis)
        if isinstance(workplace, dict) and float(workplace.get("score", 3.0) or 3.0) < 4.0:
            workplace["score"] = 4.0
            workplace["reason"] = reason or "Structured location check found the role compatible."
    elif status == "incompatible":
        blocker = f"Geographic mismatch: {reason}" if reason else "Geographic mismatch"
        if blocker not in analysis.get("blockers", []):
            analysis.setdefault("blockers", []).append(blocker)
        if isinstance(workplace, dict):
            workplace["score"] = min(float(workplace.get("score", 3.0) or 3.0), 1.5)
            workplace["reason"] = reason or "Structured location check found the role incompatible."
        if not any(item.get("gap") == blocker for item in analysis.get("gaps", [])):
            analysis.setdefault("gaps", []).append({"gap": blocker, "severity": "high", "blocker": True, "mitigation": ""})

    _remove_consulting_false_positive(analysis, (match_context or {}).get("_jd_text", ""))
    _remove_softened_tool_blockers(analysis, (match_context or {}).get("_jd_text", ""))

    if not analysis.get("tool_match"):
        analysis["tool_match"] = [
            {
                "tool": item.get("tool", ""),
                "profile_evidence": item.get("profile_evidence", ""),
                "strength": "direct" if item.get("status") == "direct" else "missing",
                "importance": "important",
            }
            for item in (((match_context or {}).get("matches") or {}).get("technical_tools") or [])[:16]
        ]

    analysis["match_context"] = match_context
    analysis["score"] = score_to_100(scorecard)
    analysis["score_5"] = score_100_to_5(analysis["score"])
    analysis["application_recommendation"] = infer_recommendation(analysis["score_5"])
    if analysis.get("blockers"):
        analysis["verdict"] = "no" if analysis["score"] < 65 else "with_adjustments"
    if status == "incompatible":
        analysis["verdict"] = "no"
        analysis["application_recommendation"] = "do_not_apply"
    return analysis


def _scorer_cache_path(cache_dir, job_id, model):
    return Path(cache_dir) / (hashlib.sha256(f"{job_id}\n{model}".encode()).hexdigest() + ".json")


def ensemble_analyze(jd_text, profile_text, job_label, profile_data=None, cache_dir=None, job_id=None, company_context="", ad_text=None):
    if profile_data:
        match_context = build_match_context_from_profile_data(jd_text, profile_data)
    else:
        match_context = build_match_context(jd_text, profile_text)
    match_context["_jd_text"] = jd_text
    source = jd_text if ad_text is None else ad_text
    system_with_profile = SCORER_SYSTEM + "\n\nCandidate profile:\n" + profile_text
    context_block = f"\n\n{company_context.strip()}" if company_context and company_context.strip() else ""
    user_msg = (
        "Structured candidate/JD match context:\n\n"
        f"{format_match_context(match_context)}\n\n"
        f"Analyze this job posting:\n\n{jd_text}{context_block}"
    )

    # Phase 1: parallel scoring — skip models with a cached result from a previous attempt
    if cache_dir:
        Path(cache_dir).mkdir(parents=True, exist_ok=True)

    def run_scorer(model):
        if cache_dir and job_id:
            cp = _scorer_cache_path(cache_dir, job_id, model)
            if cp.exists():
                try:
                    cached = check_analysis(json.loads(cp.read_text(encoding="utf-8")))
                    cached = normalize_quote_items(with_inline_quotes(cached), source)
                    sc = cached.get("scorecard", {})
                    avg = round(sum(v.get("score", 0) for v in sc.values()) / max(len(sc), 1), 2)
                    dim_str = " ".join(f"{k[:4]}={v.get('score')}" for k, v in sc.items())
                    verdict = cached.get("verdict", "?")
                    blockers = len(cached.get("blockers", []))
                    log(f"[ensemble] {job_label} | scorer {model.split('/')[-1]} | avg={avg} verdict={verdict} blockers={blockers} | {dim_str} (cached)")
                    return model, cached
                except Exception:
                    pass  # corrupt or invalid cache — re-run
        raw = call_model(model, system_with_profile, user_msg)
        parsed = parse_analysis(raw, source)
        if cache_dir and job_id:
            cp = _scorer_cache_path(cache_dir, job_id, model)
            cp.write_text(json.dumps(parsed, ensure_ascii=False), encoding="utf-8")
        sc = parsed.get("scorecard", {})
        avg = round(sum(v.get("score", 0) for v in sc.values()) / max(len(sc), 1), 2)
        dim_str = " ".join(f"{k[:4]}={v.get('score')}" for k, v in sc.items())
        verdict = parsed.get("verdict", "?")
        blockers = len(parsed.get("blockers", []))
        log(f"[ensemble] {job_label} | scorer {model.split('/')[-1]} | avg={avg} verdict={verdict} blockers={blockers} | {dim_str}")
        return model, parsed

    # Each scorer that fails is replaced by the next model of the pool
    scorer_results, failed = [], set()
    candidates = with_fallbacks(SCORERS)
    while candidates and len(scorer_results) < len(SCORERS):
        missing = len(SCORERS) - len(scorer_results)
        batch, candidates = candidates[:missing], candidates[missing:]
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(batch)) as pool:
            futures = {pool.submit(run_scorer, m): m for m in batch}
            for f in concurrent.futures.as_completed(futures):
                model = futures[f]
                try:
                    _, parsed = f.result()
                    scorer_results.append({"model": model, "result": parsed})
                except Exception as e:
                    failed.add(model)
                    log(f"[ensemble] {job_label} | scorer {model.split('/')[-1]} | error: {e}")

    if len(scorer_results) < MIN_SCORERS:
        raise RuntimeError(f"Not enough scorers: {len(scorer_results)} answered, {MIN_SCORERS} required")

    # Phase 2: synthesis — also cacheable, as long as it comes from these very analyses
    scorer_results.sort(key=lambda r: r["model"])
    scorer_quotes = {}
    for scorer in scorer_results:
        for excerpts in scorer["result"]["_quotes"].values():
            for label, quote in excerpts.items():
                scorer_quotes.setdefault(" ".join(label.casefold().split()), quote)
    inputs = hashlib.sha256(json.dumps(scorer_results, sort_keys=True).encode()).hexdigest()
    synth_cache_path = (_scorer_cache_path(cache_dir, job_id, "synthesis") if cache_dir and job_id else None)
    synthesis = None
    if synth_cache_path and synth_cache_path.exists():
        try:
            cached = check_analysis(json.loads(synth_cache_path.read_text(encoding="utf-8")))
            if cached.get("_inputs") == inputs:
                synthesis = normalize_quote_items(with_inline_quotes(cached), source)
                log(f"[ensemble] {job_label} | synthesis (cached)")
        except Exception:
            synthesis = None

    if synthesis is None:
        analyses_text = ""
        for i, r in enumerate(scorer_results, 1):
            analyses_text += f"\n\n--- Analysis {i} ({r['model'].split('/')[-1]}) ---\n"
            analyses_text += json.dumps(with_inline_quotes(r["result"]), ensure_ascii=False)

        synth_user = (
            "Structured candidate/JD match context:\n\n"
            f"{format_match_context(match_context)}\n\n"
            f"Job posting:\n\n{jd_text}{context_block}\n\nIndependent analyses to synthesize:{analyses_text}"
        )
        synth_system = SYNTHESIS_SYSTEM + "\n\nCandidate profile:\n" + profile_text

        # Then the models that just answered; those that just failed come last
        answered = [r["model"] for r in scorer_results]
        synth_candidates = sorted(with_fallbacks([SYNTHESIZER, *answered]), key=lambda m: m in failed)
        for synth_model in synth_candidates:
            log(f"[ensemble] {job_label} | synthesizing with {synth_model.split('/')[-1]}…")
            synth_raw = ""
            try:
                synth_raw = call_model(synth_model, synth_system, synth_user, temperature=0.1)
                synthesis = parse_analysis(synth_raw, source)
                synthesis.update(_synthesizer=synth_model, _inputs=inputs)
                if synth_cache_path:
                    synth_cache_path.write_text(json.dumps(synthesis, ensure_ascii=False), encoding="utf-8")
                break
            except Exception as e:
                synthesis = None
                log(f"[ensemble] {job_label} | synthesis failed with {synth_model.split('/')[-1]}: {e}")
                if synth_raw:
                    log(f"[ensemble] {job_label} | synthesis raw (first 3000 chars): {synth_raw[:3000]}".replace("\n", "↵"))
        if synthesis is None:
            raise RuntimeError(f"Synthesis failed with {len(synth_candidates)} models")
        log(f"[ensemble] {job_label} | synthesis done")

    for group in TEXT_GROUPS:
        for label in synthesis.get(group, []):
            key = " ".join(label.casefold().split())
            if key in scorer_quotes:
                synthesis["_quotes"][group].setdefault(label, scorer_quotes[key])
    synthesis["_models"] = {
        "scorers": [r["model"] for r in scorer_results],
        "synthesizer": synthesis.pop("_synthesizer", None),
    }
    return synthesis, match_context


MAX_JOB_CONCURRENCY = int(os.environ.get("ENSEMBLE_JOB_CONCURRENCY", "1"))


def _location_rejection(reason, pipeline_tag):
    """Analysis of an ad ruled out by its location alone: same shape as a scored one, without a scorecard."""
    blocker = f"Geographic mismatch: {reason}"
    return {
        "score": 0, "score_5": 1.0, "verdict": "no", "application_recommendation": "do_not_apply",
        "role_summary": {"tldr": f"Not analyzed by the models. {reason}"},
        "gaps": [{"gap": blocker, "severity": "high", "blocker": True, "mitigation": ""}],
        "blockers": [blocker], "forces": [], "faiblesses": [], "tool_match": [],
        "pipeline": pipeline_tag, "models": [],
    }


def _process_one_job(idx, line, profile_text, profile_data, pipeline_tag, cache_dir):
    """Analyze a single job line. Returns (idx, row_dict, status)."""
    i = idx + 1
    try:
        job = json.loads(line)
    except Exception:
        log(f"[ensemble-batch] line {i} | invalid json")
        return idx, None, "invalid"

    provider = job.get("provider", "?")
    source_key = job.get("source_key", "?")
    job_id = job.get("job_id", "?")
    title = job.get("title", "?")
    job_label = f"#{i} {source_key} | {title}"
    cache_id = f"ad-quotes-v2|{provider}|{source_key}|{job_id}"
    jd_parse_error = job.get("parse_error") or None
    jd_text = job.get("jd_text", "").strip()

    if not jd_text:
        log(f"[ensemble-batch] {job_label} | empty jd_text")
        return idx, None, "empty"

    # An ad that could not be read, or whose text was pasted by hand, may say more than its location field
    reason = None if jd_parse_error or job.get("manual_jd") else foreign_location(
        [job.get("location"), job.get("catalog_location"), job.get("applicant_location")], (profile_data or {}).get("profile.yml", ""))
    if reason:
        log(f"[ensemble-batch] {job_label} | skipped, no model called | {reason}")
        return idx, {
            "provider": provider, "source_key": source_key, "job_id": job_id, "title": title,
            "status": "ok", "elapsed": 0, "ruled_out_by_location": True,
            "analysis": _location_rejection(reason, pipeline_tag),
        }, "ok"

    log(f"[ensemble-batch] {job_label} | start | jd_chars={len(jd_text)}")
    t0 = time.time()
    try:
        synthesis, match_context = ensemble_analyze(
            jd_text, profile_text, job_label, profile_data=profile_data,
            cache_dir=cache_dir, job_id=cache_id,
            company_context=job.get("company_context", ""),
            ad_text=posting_quote_source(job),
        )
        scorecard = synthesis.get("scorecard", {})
        score_100 = score_to_100(scorecard)
        score_5 = round(1.0 + (4.0 * score_100 / 100.0), 1)
        blockers = synthesis.get("blockers", [])
        quotes = synthesis["_quotes"]
        verdict = synthesis.get("verdict", "yes")
        recommendation = infer_recommendation(score_5)

        analysis = {
            "score": score_100,
            "score_5": score_5,
            "verdict": verdict,
            "application_recommendation": recommendation,
            "archetype": synthesis.get("archetype", {}),
            "role_summary": synthesis.get("role_summary", {}),
            "scorecard": scorecard,
            "tool_match": synthesis.get("tool_match", []),
            "forces": synthesis.get("forces", []),
            "evidence": [{"requirement": label, "ad_quote": quotes["forces"].get(label, "")}
                         for label in synthesis.get("forces", [])],
            "blocker_quotes": quotes["blockers"],
            "faiblesses": synthesis.get("faiblesses", []),
            "gaps": [{"gap": label, "ad_quote": quotes["faiblesses"].get(label, ""), "severity": "medium", "blocker": False, "mitigation": ""}
                     for label in synthesis.get("faiblesses", [])],
            "blockers": blockers,
            "standout_differentiator": synthesis.get("remarques", ""),
            "remarques": synthesis.get("remarques", ""),
            "pipeline": pipeline_tag,
            "models": synthesis["_models"],
            **({"jd_parse_error": jd_parse_error} if jd_parse_error else {}),
        }
        analysis = apply_match_guardrails(analysis, match_context)
        comp = job.get("compensation")
        if isinstance(comp, dict) and (comp.get("min") or comp.get("max")):
            analysis["compensation"] = comp
        score_100 = analysis["score"]
        verdict = analysis["verdict"]
        row = {
            "provider": provider,
            "source_key": source_key,
            "job_id": job_id,
            "title": title,
            "status": "ok",
            "elapsed": round(time.time() - t0, 1),
            "analysis": analysis,
            **({"jd_parse_error": jd_parse_error} if jd_parse_error else {}),
        }
        log(f"[ensemble-batch] {job_label} | done | score={score_100} verdict={verdict} elapsed={row['elapsed']}s")
        # Clean up scorer cache now that the job succeeded
        for m in [*with_fallbacks(SCORERS), "synthesis"]:
            try: _scorer_cache_path(cache_dir, cache_id, m).unlink(missing_ok=True)
            except Exception: pass
        return idx, row, "ok"
    except Exception as e:
        log(f"[ensemble-batch] {job_label} | error: {e}")
        row = {
            "provider": provider, "source_key": source_key, "job_id": job_id,
            "title": title, "status": "error", "score": 0, "verdict": "no",
            "error": str(e)[:300],
        }
        return idx, row, "error"


def process_batch(input_file, output_file, profile_text, profile_data=None, pipeline_tag="ensemble"):
    # Cache dir lives next to the input file; survives retries, cleaned up per-job on success
    cache_dir = Path(input_file).parent / ".scorer_cache"

    with open(input_file, encoding="utf-8") as f:
        lines = [l.strip() for l in f if l.strip()]

    total = len(lines)
    concurrency = max(1, min(MAX_JOB_CONCURRENCY, total))
    log(f"[ensemble-batch] start | jobs={total} concurrency={concurrency}")

    # Use a fixed-size result list to preserve JSONL output order regardless
    # of which job finishes first when concurrency > 1.
    ordered_rows = [None] * total
    succeeded = failed = 0

    if concurrency == 1:
        # Single-job path: avoids ThreadPoolExecutor overhead for the common case
        for idx, line in enumerate(lines):
            _, row, status = _process_one_job(
                idx, line, profile_text, profile_data, pipeline_tag, cache_dir
            )
            ordered_rows[idx] = row
            if status == "ok":
                succeeded += 1
            else:
                failed += 1
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
            futures = {
                pool.submit(_process_one_job, idx, line, profile_text, profile_data, pipeline_tag, cache_dir): idx
                for idx, line in enumerate(lines)
            }
            for future in concurrent.futures.as_completed(futures):
                idx, row, status = future.result()
                ordered_rows[idx] = row
                if status == "ok":
                    succeeded += 1
                else:
                    failed += 1

    with open(output_file, "w", encoding="utf-8") as out:
        for row in ordered_rows:
            if row is not None:
                out.write(json.dumps(row, ensure_ascii=False) + "\n")

    summary = {"total": total, "succeeded": succeeded, "failed": failed}
    log(f"[ensemble-batch] done | {summary}")
    return summary


def main():
    parser = argparse.ArgumentParser(description="Ensemble job fit analyzer")
    parser.add_argument("--jobs-jsonl", required=True)
    parser.add_argument("--results-jsonl", required=True)
    parser.add_argument("--profile-dir", default=DEFAULT_PROFILE_DIR)
    parser.add_argument("--pipeline", default="ensemble", help="Pipeline tag written to output (default: ensemble)")
    args = parser.parse_args()

    if not API_KEY:
        print("❌ NVIDIA_API_KEY not set", file=sys.stderr)
        sys.exit(1)

    print(f"📁 Loading profile files…")
    profile_data = load_profile(args.profile_dir)
    profile_text = build_profile_text(profile_data)

    print(f"📚 Ensemble batch: {args.jobs_jsonl}")
    print(f"🧠 Scorers: {', '.join(s.split('/')[-1] for s in SCORERS)} → {SYNTHESIZER.split('/')[-1]}")

    summary = process_batch(args.jobs_jsonl, args.results_jsonl, profile_text, profile_data=profile_data, pipeline_tag=args.pipeline)
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
