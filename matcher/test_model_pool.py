"""Guardrail tests, no network: docker compose run --rm --entrypoint python matcher -m unittest -v test_model_pool"""
import json
import tempfile
import unittest
from unittest import mock

import ensemble_runner as runner
import job_fit_analyzer as single
import model_pool

GOOD = json.dumps({
    "scorecard": {d: {"score": 4.0, "reason": "x"} for d in model_pool.SCORECARD_DIMENSIONS},
    "verdict": "yes", "blockers": [],
})
CUT = {"finish_reason": "length", "message": {"content": GOOD}}  # complete-looking, yet truncated
PROFILE = {f: "" for f in ("profile.yml", "portals.yml", "cv.md", "_profile.md")}


class FakeApi:
    """Stands in for requests.post: behaviour maps a model to an HTTP code, a content, a choice, or the whole list of choices."""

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
            choice = outcome if isinstance(outcome, dict) else {"finish_reason": "stop", "message": {"content": outcome}}
            response.json.return_value = {"choices": outcome if isinstance(outcome, list) else [choice]}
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

    def analyze(self, behaviour, **kwargs):
        api = FakeApi(behaviour)
        with mock.patch("ensemble_runner.requests.post", api):
            synthesis, _ = runner.ensemble_analyze("Remote PM role", "profile", "job", profile_data=PROFILE, **kwargs)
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

    def test_unusable_answers_are_not_scores(self):
        off_scale = GOOD.replace("4.0", "8")
        for answer in (CUT, off_scale, GOOD.replace("4.0", "true"), GOOD.replace("4.0", "NaN"),
                       GOOD.replace("[]", "[null]"), GOOD.replace("[]", "[{}]"), GOOD.replace("[]", '[" "]'), "{}", "", None, []):
            with self.subTest(answer=answer):
                models, calls = self.analyze({"c": answer})
                self.assertEqual(models["scorers"], ["a", "b", "d"])

    def test_unusual_verdict_is_accepted(self):
        models, _ = self.analyze({"c": GOOD.replace('"yes"', '"maybe"')})
        self.assertEqual(models["scorers"], ["a", "b", "c"])

    def test_synthesis_reaches_the_end_of_the_pool(self):
        models, _ = self.analyze({"a": 410, "b": 410, "c": 410})
        self.assertEqual(models, {"scorers": ["d", "e"], "synthesizer": "d"})

    def test_scorers_outside_the_pool_can_synthesize(self):
        with mock.patch("ensemble_runner.SCORERS", ["x", "y"]):
            models, _ = self.analyze({m: 410 for m in "abcde"})
        self.assertEqual(models, {"scorers": ["x", "y"], "synthesizer": "x"})

    def test_same_job_id_in_two_sources_does_not_share_its_cache(self):
        jobs = [json.dumps({"provider": "p", "source_key": s, "job_id": "1", "title": s, "jd_text": f"Role at {s}"}) for s in "AB"]
        with tempfile.TemporaryDirectory() as tmp, mock.patch("ensemble_runner.ensemble_analyze", side_effect=RuntimeError) as analyze:
            for i, line in enumerate(jobs):
                runner._process_one_job(i, line, "", PROFILE, "t", tmp)
        paths = {runner._scorer_cache_path("", c.kwargs["job_id"], "a") for c in analyze.call_args_list}
        self.assertEqual(len(paths), 2)

    def test_cache_is_checked_and_synthesis_matches_its_scorers(self):
        with tempfile.TemporaryDirectory() as tmp:
            def analyze(behaviour):
                return self.analyze(behaviour, cache_dir=tmp, job_id="j")
            analyze({"c": 503})
            models, calls = analyze({"c": 503})
            self.assertEqual((models["scorers"], set(calls)), (["a", "b", "d"], {"c"}))  # all from cache
            models, calls = analyze({})
            self.assertEqual(models["scorers"], ["a", "b", "c"])
            self.assertEqual(calls.count("a"), 1)  # synthesized again: it came from a, b, d
            runner._scorer_cache_path(tmp, "j", "b").write_text("{}")
            _, calls = analyze({})
            self.assertIn("b", calls)

    def test_override_never_lowers_the_number_of_opinions(self):
        self.assertEqual(model_pool.MIN_SCORERS, 2)
        for override in (["x"], ["x", "x"]):
            self.assertEqual(model_pool.choose_scorers(override), ["x", "a"])
        self.assertEqual(model_pool.choose_scorers([]), ["a", "b", "c"])

    def test_single_model_falls_back_and_never_invents_a_score(self):
        def fit(behaviour, models):
            with mock.patch("job_fit_analyzer.requests.post", FakeApi(behaviour)):
                return single.calculate_fit("Remote PM role", "system", "key", models)
        self.assertEqual(fit({"a": 410, "b": [], "c": CUT}, ["a", "b", "c", "d"])["models"]["scorers"], ["d"])
        failed = fit({"a": None}, ["a"])
        self.assertTrue(failed["erreur"])
        self.assertEqual(failed["score"], 0)

    def test_too_few_scorers_fails_instead_of_scoring(self):
        with self.assertRaisesRegex(RuntimeError, "^Not enough scorers"):
            self.analyze({"b": 410, "c": 410, "d": 410, "e": 410})

    def test_transient_error_is_retried_and_is_not_death(self):
        _, calls = self.analyze({"b": 503})
        self.assertEqual(calls.count("b"), 3)
        with mock.patch("model_pool.requests.post", FakeApi({"a": '{"ok": true}', "b": 503, "c": 410, "d": None})):
            self.assertEqual(model_pool.probe("a", "u", {})["state"], "ok")
            self.assertEqual(model_pool.probe("d", "u", {})["state"], "down")
            self.assertEqual(model_pool.probe("b", "u", {})["state"], "down")
            self.assertEqual(model_pool.probe("c", "u", {})["state"], "dead")


if __name__ == "__main__":
    unittest.main()
