"""Check model excerpts against the posting before exposing them to the viewer."""
import re


_TYPOGRAPHY = str.maketrans({
    **dict.fromkeys("“”„«»", '"'), **dict.fromkeys("‘’", "'"),
    **dict.fromkeys("‐‑‒–—−", "-"), **dict.fromkeys("•◦▪‣●", " "),
})


def posting_quote_source(record):
    """Viewer jobs distinguish original ad copy from generated context in jd_text."""
    jd = record.get("jd_text") or ""
    source = record.get("ad_text", jd)
    return source if isinstance(source, str) and source in jd else ""


def verified_quote(quote, jd_text):
    if not isinstance(quote, str):
        return ""
    # Translation and list-marker removal preserve character offsets into the original.
    def comparable(text):
        return re.sub(r"(?<!\S)[*-](?=\s)", " ", text.translate(_TYPOGRAPHY))

    words = comparable(quote).split()
    if not words or len(" ".join(words)) > 200:
        return ""
    pattern = r"\s+".join(map(re.escape, words))
    if words[0][0].isalnum():
        pattern = r"(?<!\w)" + pattern
    if words[-1][-1].isalnum():
        pattern += r"(?!\w)"
    match = re.search(pattern, comparable(jd_text), re.IGNORECASE)
    if match and match.end() - match.start() <= 200:
        return jd_text[match.start():match.end()]
    return ""


TEXT_GROUPS = ("forces", "faiblesses", "blockers")


def normalize_quote_items(result, jd_text):
    """Verify inline excerpts before validation, caching or scoring."""
    if not isinstance(result, dict):
        return result
    quotes = {}
    for group in TEXT_GROUPS:
        quotes[group] = {}
        items = result.get(group)
        if not isinstance(items, list):
            if group != "blockers":
                result[group] = []
            continue
        labels = []
        for item in items:
            label = item.get("text") if isinstance(item, dict) else item
            if not isinstance(label, str):
                if group == "blockers":
                    labels.append(None)  # check_analysis rejects malformed blockers
                continue
            label = label.strip()
            labels.append(label)
            if isinstance(item, dict):
                quote = verified_quote(item.get("ad_quote"), jd_text)
                if quote:
                    quotes[group][label] = quote
        result[group] = labels
    result["_quotes"] = quotes
    for group, field in (("evidence", "requirement"), ("requirement_match", "requirement"), ("gaps", "gap")):
        items = result.get(group)
        if isinstance(items, list):
            result[group] = [
                {**item, "ad_quote": verified_quote(item.get("ad_quote"), jd_text)}
                if isinstance(item, dict) else {field: item, "ad_quote": ""}
                for item in items if isinstance(item, (str, dict))
            ]
    return result


def with_inline_quotes(result):
    """Rebuild the model-facing form from a normalized analysis."""
    inline = result.copy()
    quotes = inline.pop("_quotes")
    for group in TEXT_GROUPS:
        inline[group] = [{"text": label, "ad_quote": quotes[group].get(label, "")}
                         for label in result.get(group, [])]
    return inline


def add_gap_once(analysis, gap):
    label = gap["gap"].strip().lower()
    for existing in analysis.setdefault("gaps", []):
        if isinstance(existing, dict) and str(existing.get("gap", "")).strip().lower() == label:
            if gap.get("ad_quote") and not existing.get("ad_quote"):
                existing["ad_quote"] = gap["ad_quote"]
            return
    analysis["gaps"].append(gap)
