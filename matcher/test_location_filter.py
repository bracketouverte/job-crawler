import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import ensemble_runner
from matching_intelligence import foreign_location

PROFILE = {"profile.yml": "candidate:\n  location: Miami, FL\nlocation:\n  country: United States\n  city: Miami, FL\n  visa_status: Canada PR\n"}


class ForeignLocationTest(unittest.TestCase):
    def check(self, *locations, profile=PROFILE["profile.yml"]):
        return foreign_location(list(locations), profile)

    def test_other_country_is_ruled_out(self):
        for location in ("United Kingdom - Remote", "Remote Canada", "Remote - India", "Remote - Europe", "Canada (Remote)", "Remote, Colombia",
                         "Berlin, Germany; Dublin, Ireland", "London, England - United Kingdom", "Germany, Canada or the U.K.",
                         "Singapore, Orchard Road, Singapore"):
            self.assertIsNotNone(self.check(location), location)

    def test_any_doubt_goes_to_the_models(self):
        for location in ("", None, "Remote", "Remote - US or EU", "Remote - Americas, Remote EU", "Anywhere; Europe", "Miami, FL; London, UK",
                         "New York or Remote (Canada)", "Remote – New England", "Boston or London, UK", "Boston, London, UK", "U.S. / Canada",
                         "U.S./Canada", "United States, Canada", "Canada, United States", "Canada; Remote", "Georgia", "Toronto, ON, CA",
                         "North America, Europe", "Texas, Mexico", "Mexico City / Remote", "Canada, Boston", "NYC, Remote - Canada", "Remote - Excluding: Canada", "Not Canada", "Remote (non Europe)",
                         "USA, UK", "US-Remote, Canada", "Canada, Texas, Canada", "Canada, Boston, UK"):
            self.assertIsNone(self.check(location), location)

    def test_every_known_location_must_agree(self):
        self.assertIsNotNone(self.check("Toronto, Canada", "Remote Canada", None))
        self.assertIsNone(self.check("Toronto, Canada", "Remote - US or Canada"))
        self.assertIsNone(self.check("Toronto, Canada", None, "United States"))

    def test_unclear_profile_rules_nothing_out(self):
        for profile in ("", "candidate: Mike", "location: Miami", "location: {country: Atlantis}", "location: [US]", ": bad: yaml:",
                        "candidate: {location: Paris France}\nlocation: {country: United States}", "candidate:\n  location: Miami, FL",
                        "candidate: {location: 'Miami, FL'}\nlocation: {country: Canada}"):
            self.assertIsNone(self.check("Remote Canada", profile=profile), profile)


class BatchTest(unittest.TestCase):
    def test_models_are_called_only_for_possible_locations(self):
        jobs = [{"provider": "p", "source_key": "s", "job_id": str(i), "title": "PM", "location": location, "jd_text": "text"}
                for i, location in enumerate(("Remote Canada", "Remote - US", "Remote Canada", "Remote Canada"))]
        jobs[2]["manual_jd"], jobs[3]["parse_error"] = True, "closed"
        with tempfile.TemporaryDirectory() as root, patch.object(ensemble_runner, "ensemble_analyze", side_effect=RuntimeError("called")) as models:
            source, results = Path(root, "in.jsonl"), Path(root, "out.jsonl")
            source.write_text("\n".join(map(json.dumps, jobs)), encoding="utf-8")
            ensemble_runner.process_batch(source, results, "", PROFILE, "claude-ensemble")
            rows = [json.loads(line) for line in results.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(models.call_count, 3)
        self.assertEqual((rows[0]["ruled_out_by_location"], rows[0]["analysis"]["score_5"], rows[0]["analysis"]["verdict"]), (True, 1.0, "no"))
        self.assertEqual(rows[1]["status"], "error")


if __name__ == "__main__":
    unittest.main()
