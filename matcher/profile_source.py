"""Single way to load the candidate profile, from either layout:

- a flat directory with profile.yml, portals.yml, cv.md and _profile.md, sent as is;
- a career-ops checkout (config/profile.yml, modes/_profile.md, cv.md). It holds private
  notes, so only the parts listed below are kept. Anything new stays out until added here.
"""
import re
import sys
from pathlib import Path

import yaml

BASE_DIR = Path(__file__).resolve().parent
FILES = ("profile.yml", "portals.yml", "cv.md", "_profile.md")

# None keeps the whole value.
PROFILE_KEYS = {
    "candidate": ("location",),
    "target_roles": None,
    "compensation": ("location_flexibility",),
    "location": ("country", "city", "timezone", "visa_status"),
}
STRATEGY_SECTIONS = ("Your Target Roles", "Your Location Policy", "Hard Rules (Dealbreakers)")
CV_SECTIONS = ("Professional Summary", "Work Experience", "Projects", "Education", "Certifications", "Skills")


def _keep_sections(text, wanted, label):
    """Keep the wanted level-2 sections. What precedes the first one (name, contacts) is dropped."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    # career-ops dates its rules and names the application behind them ("Added 2026-01-31 after declining Acme.")
    text = re.sub(r" ?\b(Added|Updated) \d{4}-\d{2}-\d{2}\b[^.\n]*\.?", "", text)
    sections = {part.split("\n", 1)[0].strip(): part.strip() for part in re.split(r"^## ", text, flags=re.M)[1:]}
    missing = [name for name in wanted if name not in sections]
    if missing:
        print(f"⚠️  {label}: section not found: {', '.join(missing)}", file=sys.stderr)
    return "\n\n".join(f"## {sections[name]}" for name in wanted if name in sections)


def _reduce_profile(text):
    data = yaml.safe_load(text) or {}
    kept = {}
    for key, fields in PROFILE_KEYS.items():
        value = data.get(key)
        if isinstance(value, dict) and fields:
            value = {name: value[name] for name in fields if value.get(name)}
        elif fields:
            value = None
        if value:
            kept[key] = value
    return yaml.safe_dump(kept, allow_unicode=True, sort_keys=False, width=1000)


def load_profile(profile_dir):
    root = Path(profile_dir)
    if not root.is_absolute():
        root = BASE_DIR / root

    if (root / "config" / "profile.yml").exists():
        read = lambda *parts: root.joinpath(*parts).read_text(encoding="utf-8")
        return {
            "profile.yml": _reduce_profile(read("config", "profile.yml")),
            "portals.yml": "",  # search settings, no effect on the scores
            "cv.md": _keep_sections(read("cv.md"), CV_SECTIONS, "cv.md"),
            "_profile.md": _keep_sections(read("modes", "_profile.md"), STRATEGY_SECTIONS, "_profile.md"),
        }

    data = {}
    for name in FILES:
        path = root / name
        if path.exists():
            data[name] = path.read_text(encoding="utf-8")
        else:
            print(f"⚠️  Missing file: {name}", file=sys.stderr)
            data[name] = f"File {name} not found"
    return data
