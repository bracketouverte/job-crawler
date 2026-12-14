"""Run from matcher with python3 -m unittest test_quotes."""
import json
import sys
import tempfile
import unittest
from types import ModuleType
from unittest.mock import patch

from ad_quotes import normalize_quote_items, posting_quote_source, verified_quote

# The analyzers import these clients at startup. The tested paths use neither.
with patch.dict(sys.modules, {"requests": ModuleType("requests"), "yaml": ModuleType("yaml")}):
    import ensemble_runner as ensemble
    import job_fit_analyzer as single


class QuoteTests(unittest.TestCase):
    def test_found(self):
        self.assertEqual(verified_quote("Own delivery.", "Role: Own delivery."), "Own delivery.")

    def test_typography_returns_original_excerpt(self):
        text = 'Ship “user‑first” tools\n• Measure users’ needs.'
        self.assertEqual(verified_quote('SHIP "user-first" tools measure users\' needs.', text), text)

    def test_invented_or_partial_word(self):
        self.assertEqual(verified_quote("Own sales", "Own delivery"), "")
        self.assertEqual(verified_quote("paid", "unpaid"), "")

    def test_empty_or_overlong(self):
        for quote in (None, "", " • ", "a" * 201):
            self.assertEqual(verified_quote(quote, "a" * 201), "")
        self.assertEqual(verified_quote("Own sales", "Own" + " " * 200 + "sales"), "")

    def test_only_original_ad_copy(self):
        record = {"jd_text": "Technical tools mentioned: SQL\n\nJob description:\nOwn delivery.",
                  "ad_text": "Own delivery."}
        self.assertEqual(verified_quote("SQL", posting_quote_source(record)), "")
        record["ad_text"] = "Text outside the prompt"
        self.assertEqual(posting_quote_source(record), "")

    def test_normalized_analysis(self):
        jd = "Own delivery. SQL required."
        raw = {
            "evidence": [{"requirement": "SQL", "ad_quote": "sql required."}],
            "gaps": [{"gap": "SQL", "ad_quote": "SQL optional."}],
            "requirement_match": [{"requirement": "delivery", "ad_quote": "Own delivery."}],
            "blockers": [{"text": "No SQL", "ad_quote": "SQL required."}, "No degree"],
        }
        actual = single.normalize_analysis_result(normalize_quote_items(raw, jd))
        actual = single.apply_match_guardrails(actual, {"_jd_text": jd})
        baseline = single.normalize_analysis_result({"blockers": ["No SQL", "No degree"]})
        self.assertEqual(actual["evidence"][0]["ad_quote"], "SQL required.")
        self.assertEqual(actual["gaps"][0]["ad_quote"], "")
        self.assertEqual(actual["blockers"], ["No SQL", "No degree"])
        self.assertEqual(actual["blocker_quotes"], {"No SQL": "SQL required."})
        self.assertEqual(actual["requirement_match"][0]["ad_quote"], "Own delivery.")
        self.assertEqual(actual["score"], baseline["score"])

    def test_ensemble_synthesis_and_demotion(self):
        jd = "Own delivery. A degree is preferred. Familiarity with Jira"
        blocker = "Hard requirement unmet: Jira"
        result = {"scorecard": {key: {"score": 3} for key in single.SCORING_DIMENSIONS}, "verdict": "yes"}
        scorer = {
            "forces": [{"text": "Delivery", "ad_quote": "Own delivery."}],
            "faiblesses": [{"text": "Degree gap", "ad_quote": "A degree is preferred."},
                           {"text": blocker, "ad_quote": "Familiarity with Jira"},
                           {"text": "Sales gap", "ad_quote": "Invented scorer quote"}],
            "blockers": [],
        }
        synthesis = {
            "forces": ["Delivery"],
            "faiblesses": ["Sales gap", "Advanced degree gap", "Tool ramp-up: Jira",
                           {"text": "DEGREE  gap", "ad_quote": "Invented synthesis quote"}],
            "blockers": [{"text": blocker, "ad_quote": ""}],
        }

        def respond(model, system, user, **kwargs):
            if system.startswith(ensemble.SCORER_SYSTEM):
                return json.dumps({**result, **scorer})
            first = user.split(" ---\n", 1)[1]
            received, _ = json.JSONDecoder().raw_decode(first)
            self.assertEqual(received["faiblesses"][1], scorer["faiblesses"][1])
            self.assertEqual(received["faiblesses"][2]["ad_quote"], "")
            self.assertNotIn("_quotes", received)
            return json.dumps({**result, **synthesis})

        job = json.dumps({"jd_text": jd, "manual_jd": True})
        with patch.object(ensemble, "call_model", side_effect=respond), \
                patch.object(ensemble, "strip_json", side_effect=json.loads), \
                patch.object(ensemble, "build_match_context", return_value={}):
            _, row, status = ensemble._process_one_job(0, job, "", None, "test", None)
        self.assertEqual(status, "ok", row)
        analysis = row["analysis"]
        self.assertEqual(analysis["evidence"][0]["ad_quote"], "Own delivery.")
        self.assertEqual({g["gap"]: g["ad_quote"] for g in analysis["gaps"]}, {
            "Sales gap": "", "Advanced degree gap": "", "DEGREE  gap": "A degree is preferred.",
            "Tool ramp-up: Jira": "Familiarity with Jira",
        })
        self.assertEqual(analysis["blockers"], [])
        self.assertEqual(len(analysis["gaps"]), 4)

    def test_cached_synthesis_recovers_verified_scorer_quote(self):
        jd = "Own delivery."
        base = {"scorecard": {key: {"score": 3} for key in single.SCORING_DIMENSIONS},
                "verdict": "yes", "blockers": []}

        def respond(model, system, user, **kwargs):
            forces = [{"text": "Delivery", "ad_quote": jd}] if system.startswith(ensemble.SCORER_SYSTEM) else ["Delivery"]
            return json.dumps({**base, "forces": forces})

        with tempfile.TemporaryDirectory(dir=".") as cache, \
                patch.object(ensemble, "call_model", side_effect=respond) as call, \
                patch.object(ensemble, "strip_json", side_effect=json.loads), \
                patch.object(ensemble, "build_match_context", return_value={}):
            args = {"cache_dir": cache, "job_id": "ad-quotes-v2|test"}
            ensemble.ensemble_analyze(jd, "", "test", **args)
            call.reset_mock()
            result, _ = ensemble.ensemble_analyze(jd, "", "test", **args)
            call.assert_not_called()
            self.assertEqual(result["_quotes"]["forces"], {"Delivery": jd})


if __name__ == "__main__":
    unittest.main()
