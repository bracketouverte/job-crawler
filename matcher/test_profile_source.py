"""Profile loading tests: docker compose run --rm --entrypoint python matcher -m unittest test_profile_source"""
import tempfile
import unittest
from pathlib import Path

from profile_source import load_profile

PROFILE = """
candidate: {full_name: SECRET, email: SECRET, location: "Miami, FL"}
target_roles: {primary: ["Product Manager"]}  # SECRET
narrative: {exit_story: SECRET}
compensation: {target_range: SECRET, location_flexibility: "Remote US"}
location: {city: "Miami, FL", notes: SECRET}
"""
CV = "# CV -- SECRET\n**Email:** SECRET\n\n## Work Experience\n\n### Acme\n- Built it\n\n## Skills\nSQL\n\n## References\nSECRET\n"
STRATEGY = "# SECRET\n## Career Priority\nSECRET\n## Your Target Roles\nPM <!-- SECRET -->\n## Hard Rules (Dealbreakers)\nNo relocation. Added 2026-01-31 after declining SECRET #1. Unless paid\n## Networking\nSECRET\n"


class ProfileSourceTest(unittest.TestCase):
    def write(self, root, files):
        for name, text in files.items():
            path = Path(root) / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")

    def test_career_ops_checkout_keeps_only_what_scoring_needs(self):
        with tempfile.TemporaryDirectory() as root:
            self.write(root, {"config/profile.yml": PROFILE, "cv.md": CV, "modes/_profile.md": STRATEGY, "portals.yml": "SECRET"})
            data = load_profile(root)
        self.assertNotIn("SECRET", "".join(data.values()))
        for text, name in (("Miami, FL", "profile.yml"), ("Product Manager", "profile.yml"), ("Remote US", "profile.yml"),
                           ("### Acme", "cv.md"), ("SQL", "cv.md"), ("No relocation. Unless paid", "_profile.md")):
            self.assertIn(text, data[name])

    def test_flat_directory_is_read_as_is(self):
        with tempfile.TemporaryDirectory() as root:
            self.write(root, {"profile.yml": "a: 1", "cv.md": "cv", "_profile.md": "p"})
            data = load_profile(root)
        self.assertEqual((data["profile.yml"], data["cv.md"]), ("a: 1", "cv"))
        self.assertIn("not found", data["portals.yml"])


if __name__ == "__main__":
    unittest.main()
