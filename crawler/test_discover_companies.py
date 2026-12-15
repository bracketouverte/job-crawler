import gzip
from http.client import IncompleteRead
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

if __package__:
    from . import discover_companies as discovery
else:
    import discover_companies as discovery


class DiscoveryTests(unittest.TestCase):
    def test_urls(self):
        cases = {
            "jobs.ashbyhq.com/Acme.ai/123": ("ashby", "Acme.ai"),
            "jobs.lever.co/Acme/job": ("lever", "Acme"),
            "jobs.eu.lever.co/Acme": ("lever", "Acme"),
            "boards.greenhouse.io/embed/job_board?for=Example": ("greenhouse", "Example"),
            "job-boards.eu.greenhouse.io/Example/jobs/123": ("greenhouse", "Example"),
            "jobs.smartrecruiters.com/SmartCo/job": ("smartrecruiters", "SmartCo"),
            "division.acme.teamtailor.com/jobs": ("teamtailor", "division.acme"),
            "acme.bamboohr.com/careers": ("bamboohr", "acme"),
            "careers-careers-acme.icims.com/jobs/1": ("icims", "acme"),
            "apply.workable.com/Acme/j/1": ("workable", "Acme"),
            "apply.workable.com/api/v3/Acme/jobs": ("workable", "Acme"),
            "apply.workable.com/api/v1/widget/accounts/Acme": ("workable", "Acme"),
            "apply.workable.com/api/v2/accounts/Acme/jobs/1": ("workable", "Acme"),
            "acme.wd5.myworkdayjobs.com/en-US/External/job/1": ("workday", "acme/wd5/External"),
            "wd5.myworkdaysite.com/recruiting/acme/Jobs": ("workday", "acme/wd5/Jobs"),
            "boards-api.greenhouse.io/v1/boards/acme/departments": ("greenhouse", "acme"),
            "api.lever.co/v0/postings/acme?mode=json": ("lever", "acme"),
            "api.ashbyhq.com/posting-api/job-board/acme": ("ashby", "acme"),
            "api.lever.co/v0": None,
            "jobs.lever.co/robots.txt": None,
            "jobs.lever.co/%2Fjobs": None,
            "jobs.lever.co": None,
            "apply.workable.com/j/123": None,
            "boards.notgreenhouse.io/Acme": None,
            "acme.bamboohr.com.example.org": None,
            "acme.wd5.myworkdayjobs.com/wday/cxs/foo": None,
        }
        for url, expected in cases.items():
            with self.subTest(url=url):
                self.assertEqual(discovery.parse_url("https://" + url), expected)

    def test_links(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "sources").mkdir()
            (root / "crawler/state").mkdir(parents=True)
            lever, exclude = root / "sources/lever.json", root / "crawler/state/exclude.jsonl"
            lever.write_text('{"provider": "lever", "companies": [{"identifier": "Known"}, {"identifier": "closed"}]}')
            exclude.write_text('{"provider": "lever", "source_key": "closed"}\n{"ats": "ashby", "identifier": "other"}\n')
            urls = [f"https://jobs.lever.co/{name}" for name in ("known", "closed", "New/1", "new/2")] + ["https://example.com/"]
            before = lever.read_text()

            def known(save):
                return {row["company"]: row["known"] for row in discovery.from_links(urls, save, root)}

            self.assertEqual(known(False), {"known": True, "closed": False, "New": False})
            self.assertEqual(lever.read_text(), before)
            known(True)
            self.assertEqual(known(False), {"known": True, "closed": True, "New": True})
            self.assertEqual(len(json.loads(lever.read_text())["companies"]), 3)
            self.assertEqual([json.loads(line) for line in exclude.read_text().splitlines()],
                             [{"ats": "ashby", "identifier": "other"}])

    def test_resumes_range_after_503_and_short_reads(self):
        def response(start, end, data):
            stream = io.BytesIO(data)
            stream.status = 206
            stream.headers = {"Content-Range": f"bytes {start}-{end}/100"}
            return stream

        interrupted = response(10, 15, b"")
        interrupted.read = unittest.mock.Mock(side_effect=IncompleteRead(b"ab", 4))
        answers = [HTTPError("https://test", 503, "busy", {}, None), interrupted,
                   response(12, 15, b"cd"), response(14, 15, b"ef")]
        with patch.object(discovery, "urlopen", side_effect=answers) as get, patch.object(discovery.time, "sleep") as sleep:
            self.assertEqual(discovery.fetch("https://test", 10, 6), b"abcdef")
        self.assertEqual([call.args[0].get_header("Range") for call in get.call_args_list],
                         ["bytes=10-15", "bytes=10-15", "bytes=12-15", "bytes=14-15"])
        delays = [call.args[0] for call in sleep.call_args_list]
        self.assertEqual(delays, sorted(delays))

    def setUp(self):
        temp = TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sources = self.root / "sources"
        self.sources.mkdir()
        state = self.root / "crawler/state"
        state.mkdir(parents=True)
        (state / "exclude.jsonl").write_text('{"ats":"icims","identifier":"Careers-Hidden"}\n')

    def test_find_filters_and_reuses_cached_blocks(self):
        work = self.root / "discovery"
        discovery.write_json(self.sources / "icims.json", {
            "provider": "icims", "companies": [{"identifier": "careers-Existing"}]})
        urls = ["careers-hidden.icims.com", "existing.icims.com", "careers-new.icims.com",
                "new.icims.com", "acme.wd5.myworkdayjobs.com/External"]
        block = gzip.compress(b"bad row\n" + b"".join(
            b"key time " + json.dumps({"url": "https://" + u}).encode() + b"\n" for u in urls))
        index = f"aaa 20260101\tcdx.gz\t25\t{len(block)}\t1\n".encode()
        crawls = json.dumps([{"id": f"CC-MAIN-2026-{n}"} for n in (10, 20, 30)]).encode()
        with patch.object(discovery, "ROOT", self.root), patch.object(discovery, "WORK", work), patch.object(
                discovery, "fetch", side_effect=[crawls, index, block, index, block, crawls]) as fetch:
            discovery.find(2)
            discovery.find(2)
        self.assertEqual(fetch.call_count, 6)
        self.assertIn("CC-MAIN-2026-30", fetch.call_args_list[1].args[0])
        self.assertIn("CC-MAIN-2026-20", fetch.call_args_list[3].args[0])
        self.assertEqual(fetch.call_args_list[2].args[1:], (25, len(block)))
        candidates = work / "candidates"
        self.assertEqual(json.loads((candidates / "icims.json").read_text())["companies"], [{"identifier": "new"}])
        self.assertEqual(json.loads((candidates / "workday.json").read_text())["companies"],
                         [{"tenant": "acme", "shard": "wd5", "site": "External"}])

    def test_add_preserves_fields_order_and_is_idempotent(self):
        path = self.sources / "icims.json"
        doc = {"provider": "icims", "url_template": "custom", "companies": [
            {"identifier": "Careers-Z", "note": "keep"}, {"identifier": "A"}], "extra": 42}
        discovery.write_json(path, doc)
        report = self.root / "report.json"
        report.write_text('{"failures":[{"provider":"icims","source_key":"BAD"}]}')
        jobs = self.root / "jobs.jsonl"
        rows = [("icims", slug) for slug in ("Z", "a", "new", "careers-careers-New", "careers-bad", "hidden")]
        rows.extend([("lever", "Bad"), ("workday", "acme/wd5/External")])
        jobs.write_text("".join(json.dumps({"provider": p, "source_key": k}) + "\n" for p, k in rows))
        discovery.add(report, jobs, self.root)
        doc["companies"].append({"identifier": "new"})
        self.assertEqual(json.loads(path.read_bytes()), doc)
        self.assertEqual(json.loads((self.sources / "lever.json").read_bytes())["companies"], [{"identifier": "Bad"}])
        self.assertFalse((self.sources / "ashby.json").exists())
        self.assertEqual(json.loads((self.sources / "workday.json").read_bytes())["companies"],
                         [{"tenant": "acme", "shard": "wd5", "site": "External"}])
        with patch.object(discovery, "write_json") as write:
            discovery.add(report, jobs, self.root)
            write.assert_not_called()

    def test_failed_replace_leaves_source_intact(self):
        path = self.sources / "lever.json"
        path.write_bytes(b"original\n")
        with patch.object(discovery.os, "replace", side_effect=OSError("replace failed")):
            with self.assertRaises(OSError):
                discovery.atomic_write(path, b"replacement\n")
        self.assertEqual(path.read_bytes(), b"original\n")
        self.assertEqual(list(self.sources.iterdir()), [path])


if __name__ == "__main__":
    unittest.main()
