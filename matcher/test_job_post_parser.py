"""Parser tests, no network: docker compose run --rm --entrypoint python matcher -m unittest test_job_post_parser"""
import unittest
from unittest import mock

import job_post_parser as parser

KNOWN = "<h3>Responsibilities</h3><ul><li>Own the roadmap</li></ul><h3>Requirements</h3><ul><li>5 years in product</li></ul>"
UNKNOWN = "<h3>You Have</h3><ul><li>5 years in product</li></ul>"


class ParserTest(unittest.TestCase):
    def greenhouse(self, content, *ids, url="https://careers.example.com/jobs?gh_jid=42"):
        with mock.patch.object(parser, "fetch_json", return_value={"title": "PM", "content": content}) as api, \
                mock.patch.object(parser, "fetch_text", side_effect=AssertionError("company site fetched")):
            return parser.parse_url(url, *ids), api.call_args.args[0]

    def test_greenhouse_uses_catalog_identifiers(self):
        _, called = self.greenhouse(KNOWN, "greenhouse", "acme", "42")
        self.assertEqual(called, "https://boards-api.greenhouse.io/v1/boards/acme/jobs/42?content=true")

    def test_greenhouse_url_alone_still_works(self):
        _, called = self.greenhouse(KNOWN, url="https://job-boards.greenhouse.io/acme/jobs/42")
        self.assertIn("/boards/acme/jobs/42", called)

    def test_full_text_only_when_a_section_is_missing(self):
        self.assertIsNone(self.greenhouse(KNOWN, "greenhouse", "acme", "42")[0]["full_text"])
        self.assertIn("5 years in product", self.greenhouse(UNKNOWN, "greenhouse", "acme", "42")[0]["full_text"])

    def test_lever_lists_reach_the_full_text(self):
        job = {"id": "x", "text": "PM", "descriptionPlain": "Intro",
               "lists": [{"text": "How You'll Make An Impact", "content": "<li>Own the roadmap</li>"}]}
        with mock.patch.object(parser, "fetch_json", return_value=[job]):
            text = parser.parse_url("https://jobs.lever.co/acme/x", "lever", "acme", "x")["full_text"]
        self.assertIn("Intro", text)
        self.assertIn("Own the roadmap", text)

    def test_lever_html_only_description(self):
        job = {"id": "x", "text": "PM", "descriptionPlain": "", "description": "<p>Own the roadmap</p>", "lists": []}
        with mock.patch.object(parser, "fetch_json", return_value=[job]):
            self.assertIn("Own the roadmap", parser.parse_url("https://jobs.lever.co/acme/x")["full_text"])


if __name__ == "__main__":
    unittest.main()
