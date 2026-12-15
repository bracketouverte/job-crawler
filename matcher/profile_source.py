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

PROFILE_KEYS = {
    "candidate": ("location",),
    "compensation": ("location_flexibility",),
    "location": ("country", "city", "timezone", "visa_status"),
}
ARCHETYPE_KEYS = ("name", "level", "fit")
STRATEGY_SECTIONS = ("Your Target Roles", "Your Location Policy", "Hard Rules (Dealbreakers)")
CV_SECTIONS = ("Professional Summary", "Work Experience", "Projects", "Education", "Certifications", "Skills")
CONTACT = re.compile(
    r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"  # email
    r"|(?:https?://|www\.)\S+|\b(?:linkedin|github)\.com/\S+"
    r"|\+?\(?\d(?:[ ().-]{0,2}\d){8,}"  # phone: 9 digits or more, so "2009 - 2023" stays
)


def _keep_sections(text, wanted, label):
    """Keep the wanted level-2 sections. What precedes the first one (name, contacts) is dropped."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    # career-ops dates its rules and names the application behind them ("Added 2026-01-31 after declining Acme.")
    text = re.sub(r" ?\b(Added|Updated) \d{4}-\d{2}-\d{2}\b.*?(?:\.(?=\s|$)|$)", "", text, flags=re.M)
    sections = [part.strip() for part in re.split(r"^##? ", text, flags=re.M)[1:]]
    title = lambda section: section.split("\n", 1)[0].strip()
    missing = [name for name in wanted if name not in map(title, sections)]
    if missing:
        print(f"⚠️  {label}: section not found: {', '.join(missing)}", file=sys.stderr)
    return "\n\n".join(f"## {section}" for name in wanted for section in sections if title(section) == name)


def _pick(value, fields):
    """Keep the named fields that hold plain text: a nested value could carry anything."""
    if not isinstance(value, dict):
        return {}
    return {name: value[name] for name in fields if isinstance(value.get(name), (str, int, float)) and value[name]}


def _reduce_profile(data):
    kept = {key: _pick(data.get(key), fields) for key, fields in PROFILE_KEYS.items()}
    roles = data.get("target_roles")
    roles = roles if isinstance(roles, dict) else {"primary": roles}
    kept["target_roles"] = {
        "primary": [role for role in roles.get("primary") or [] if isinstance(role, str)],
        "archetypes": [_pick(item, ARCHETYPE_KEYS) for item in roles.get("archetypes") or []],
    }
    return yaml.safe_dump({key: value for key, value in kept.items() if value}, allow_unicode=True, sort_keys=False, width=1000)


def _load_career_ops(root):
    # A missing file must stop here: reading the rest unfiltered, or scoring without it, would be worse.
    read = lambda *parts: root.joinpath(*parts).read_text(encoding="utf-8")
    identity = yaml.safe_load(read("config", "profile.yml")) or {}
    data = {
        "profile.yml": _reduce_profile(identity),
        "portals.yml": "",  # search settings, no effect on the scores
        "cv.md": _keep_sections(read("cv.md"), CV_SECTIONS, "cv.md"),
        "_profile.md": _keep_sections(read("modes", "_profile.md"), STRATEGY_SECTIONS, "_profile.md"),
    }
    # Safety net, should contact details ever appear inside a section that is kept
    candidate = identity.get("candidate") if isinstance(identity.get("candidate"), dict) else {}
    private = [str(value) for key, value in candidate.items() if key not in PROFILE_KEYS["candidate"] and value and len(str(value)) > 3]
    for name, text in data.items():
        text = CONTACT.sub("[removed]", text)
        for value in private:
            text = re.sub(re.escape(value), "[removed]", text, flags=re.I)
        data[name] = text
    return data


def load_profile(profile_dir):
    root = Path(profile_dir)
    if not root.is_absolute():
        root = BASE_DIR / root

    if (root / "config").is_dir() or (root / "modes").is_dir():
        return _load_career_ops(root)

    data = {}
    for name in FILES:
        path = root / name
        if path.exists():
            data[name] = path.read_text(encoding="utf-8")
        else:
            print(f"⚠️  Missing file: {name}", file=sys.stderr)
            data[name] = f"File {name} not found"
    return data
