"""Guardrail tests, no network: docker compose run --rm --entrypoint python matcher -m unittest -v test_model_pool"""
import json
import unittest
from unittest import mock

import ensemble_runner as runner
import model_pool

GOOD = json.dumps({
    "scorecard": {d: {"score": 4.0, "reason": "x"} for d in runner.SCORECARD_DIMENSIONS},
    "verdict": "yes", "blockers": [],
})
PROFILE = {f: "" for f in ("profile.yml", "portals.yml", "cv.md", "_profile.md")}


class FakeApi:
    """Stands in for requests.post: behaviour maps a model to an HTTP code or a content string."""

    def __init__(self, behaviour):
        self.behaviour, self.calls = behaviour, []

    def __call__(self, url, headers, json, timeout):
        model = json["model"]
        self.calls.append(model)
        outcome = self.behaviour.get(model, GOOD)
        response = mock.Mock(status_code=200, text="")
        if isinstance(outcome, int):
            response.status_code = outcome
            response.raise_for_status.side_effect = runner.requests.HTTPError(str(outcome))
        else:
            response.json.return_value = {"choices": [{"message": {"content": outcome}}]}
        return response


class GuardrailTest(unittest.TestCase):
    def setUp(self):
        pool = ["a", "b", "c", "d", "e"]
        for target, value in (("model_pool.POOL", pool), ("ensemble_runner.SCORERS", pool[:3]),
                              ("ensemble_runner.SYNTHESIZER", "a"), ("ensemble_runner.MIN_SCORERS", 2),
                              ("ensemble_runner.time.sleep", lambda s: None)):
            patcher = mock.patch(target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def analyze(self, behaviour):
        api = FakeApi(behaviour)
        with mock.patch("ensemble_runner.requests.post", api):
            synthesis, _ = runner.ensemble_analyze("Remote PM role", "profile", "job", profile_data=PROFILE)
        return synthesis["_models"], api.calls

    def test_retired_model_is_replaced_without_retry(self):
        models, calls = self.analyze({"b": 410})
        self.assertEqual(models["scorers"], ["a", "c", "d"])
        self.assertEqual(calls.count("b"), 1)

    def test_retired_synthesizer_is_replaced(self):
        models, _ = self.analyze({"a": 404})
        self.assertEqual(models["synthesizer"], "b")

    def test_truncated_answer_is_not_a_score(self):
        models, _ = self.analyze({"c": GOOD[: len(GOOD) // 2]})
        self.assertEqual(models["scorers"], ["a", "b", "d"])

    def test_too_few_scorers_fails_instead_of_scoring(self):
        with self.assertRaisesRegex(RuntimeError, "^Not enough scorers"):
            self.analyze({"b": 410, "c": 410, "d": 410, "e": 410})

    def test_transient_error_is_retried_and_is_not_death(self):
        _, calls = self.analyze({"b": 503})
        self.assertEqual(calls.count("b"), 3)
        with mock.patch("model_pool.requests.post", FakeApi({"b": 503, "c": 410})):
            self.assertEqual(model_pool.probe("a", "u", {})["state"], "ok")
            self.assertEqual(model_pool.probe("b", "u", {})["state"], "down")
            self.assertEqual(model_pool.probe("c", "u", {})["state"], "dead")


if __name__ == "__main__":
    unittest.main()
