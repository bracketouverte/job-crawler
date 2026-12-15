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

    def test_private_data_inside_kept_parts_is_removed(self):
        profile = """
candidate: {full_name: Jane Secretname, phone: "+1 (305) 555-0199", location: {city: Miami, street: SECRET}}
target_roles:
  primary: [PM, {contact: SECRET}]
  archetypes: [{name: PM, level: IC, recruiter_email: SECRET, fit: {note: SECRET}}]
location: {city: [SECRET]}
"""
        cv = ("## Work Experience\nAcme, 2009 - 2023\n### References\nJane Secretname, +1 (305) 555-0199, boss@mail.acme.com, "
              "https://acme.com/x\n# Notes\nSECRET\n## Work Experience\nSecond job\n")
        strategy = "## Hard Rules (Dealbreakers)\nNo travel. Updated 2026-01-31 after SECRET v1.2 at a.SECRET.com. Unless paid\n"
        with tempfile.TemporaryDirectory() as root:
            self.write(root, {"config/profile.yml": profile, "cv.md": cv, "modes/_profile.md": strategy})
            data = load_profile(root)
        text = "".join(data.values())
        for leak in ("SECRET", "Secretname", "555", "boss", "acme.com"):
            self.assertNotIn(leak, text)
        for kept in ("2009 - 2023", "Second job", "No travel. Unless paid", "IC"):
            self.assertIn(kept, text)

    def test_incomplete_checkout_stops_instead_of_reading_unfiltered(self):
        for files in ({"modes/_profile.md": STRATEGY, "cv.md": CV}, {"config/profile.yml": PROFILE, "cv.md": CV}):
            with tempfile.TemporaryDirectory() as root:
                self.write(root, files)
                with self.assertRaises(FileNotFoundError):
                    load_profile(root)

    def test_flat_directory_is_read_as_is(self):
        with tempfile.TemporaryDirectory() as root:
            self.write(root, {"profile.yml": "a: 1", "cv.md": "cv", "_profile.md": "p"})
            data = load_profile(root)
        self.assertEqual((data["profile.yml"], data["cv.md"]), ("a: 1", "cv"))
        self.assertIn("not found", data["portals.yml"])


if __name__ == "__main__":
    unittest.main()
