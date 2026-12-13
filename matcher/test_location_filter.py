import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import ensemble_runner
from matching_intelligence import foreign_location

US = {"countries": ["US"], "regions": ["FL"]}
PROFILE = {"profile.yml": "candidate:\n  location: Miami, FL\nlocation:\n  country: United States\n  city: Miami, FL\n"}


class ForeignLocationTest(unittest.TestCase):
    def test_other_country_is_ruled_out(self):
        for location in ("United Kingdom - Remote", "Remote Canada", "Remote - India", "Remote - Europe", "Poland - Remote"):
            self.assertIsNotNone(foreign_location(location, US), location)

    def test_any_doubt_goes_to_the_models(self):
        for location in ("", None, "Remote", "Remote - US or EU", "Remote - Americas, Remote EU", "Anywhere; Europe", "Miami, FL; London, UK",
                         "New York or Remote (Canada)", "Remote, Colombia", "Remote - Global (Germany)"):
            self.assertIsNone(foreign_location(location, US), location)

    def test_unknown_home_country_rules_nothing_out(self):
        self.assertIsNone(foreign_location("Remote Canada", {"countries": []}))


class BatchTest(unittest.TestCase):
    def test_models_are_called_only_for_possible_locations(self):
        jobs = [{"provider": "p", "source_key": "s", "job_id": str(i), "title": "PM", "location": location, "jd_text": "text"}
                for i, location in enumerate(("Remote Canada", "Remote - US"))]
        with tempfile.TemporaryDirectory() as root, patch.object(ensemble_runner, "ensemble_analyze", side_effect=RuntimeError("called")) as models:
            source, results = Path(root, "in.jsonl"), Path(root, "out.jsonl")
            source.write_text("\n".join(map(json.dumps, jobs)), encoding="utf-8")
            ensemble_runner.process_batch(source, results, "", PROFILE, "claude-ensemble")
            rows = [json.loads(line) for line in results.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(models.call_count, 1)
        self.assertEqual((rows[0]["status"], rows[0]["analysis"]["score_5"], rows[0]["analysis"]["verdict"]), ("ok", 1.0, "no"))
        self.assertEqual(rows[1]["status"], "error")


if __name__ == "__main__":
    unittest.main()
