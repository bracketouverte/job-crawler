"""Discover ATS companies in the Common Crawl CDX indexes."""
import argparse
from bisect import bisect_left
from collections import defaultdict
import fcntl
import gzip
from http.client import HTTPException, IncompleteRead
import json
import os
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT / "crawler/output/discovery"
PROVIDERS = ("ashby", "bamboohr", "greenhouse", "icims", "lever", "smartrecruiters",
             "teamtailor", "workable", "workday")
BOARDS = {
    "jobs.ashbyhq.com": "ashby",
    "jobs.lever.co": "lever", "jobs.eu.lever.co": "lever",
    "boards.greenhouse.io": "greenhouse", "job-boards.greenhouse.io": "greenhouse",
    "boards.eu.greenhouse.io": "greenhouse", "job-boards.eu.greenhouse.io": "greenhouse",
    "jobs.smartrecruiters.com": "smartrecruiters", "careers.smartrecruiters.com": "smartrecruiters",
    "apply.workable.com": "workable",
}
# What a career page calls when it shows the jobs on its own site.
APIS = {
    "boards-api.greenhouse.io": ("greenhouse", ["v1", "boards"]),
    "api.lever.co": ("lever", ["v0", "postings"]), "api.eu.lever.co": ("lever", ["v0", "postings"]),
    "api.ashbyhq.com": ("ashby", ["posting-api", "job-board"]),
    "api.smartrecruiters.com": ("smartrecruiters", ["v1", "companies"]),
}
SUBDOMAINS = ("teamtailor.com", "bamboohr.com", "icims.com")
PREFIXES = [",".join(reversed(h.split("."))) + ")" for h in BOARDS] + [
    ",".join(reversed(h.split("."))) + "," for h in (*SUBDOMAINS, "myworkdayjobs.com", "myworkdaysite.com")]
RESERVED = re.compile(r"www|app|api|support|help|static|assets|cdn|sitemap.*|embed|j|jobs|careers|login|"
                      r".*\.(?:js|css|png|xml|txt|ico|php)", re.I)
WORKDAY_FIELDS = ("tenant", "shard", "site")


def key(provider, slug):
    slug = slug.casefold()
    return re.sub(r"^(?:careers-)+", "", slug).lstrip("-") if provider == "icims" else slug


def parse_url(url):
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
    except ValueError:
        return None
    path = [unquote(segment) for segment in parts.path.split("/") if segment]
    provider = BOARDS.get(host)
    if host in APIS and path[:2] == APIS[host][1]:
        provider, path = APIS[host][0], path[2:]
    if provider and path:
        slug = path[0]
        if provider == "greenhouse" and slug == "embed":
            slug = parse_qs(parts.query).get("for", [""])[0]
        if provider == "workable" and slug == "api":
            if path[:4] == ["api", "v1", "widget", "accounts"] and len(path) >= 5:
                slug = path[4]
            elif len(path) >= 5 and path[1] in ("v2", "v3") and path[2] == "accounts" and path[4] == "jobs":
                slug = path[3]
            elif path[:2] == ["api", "v3"] and len(path) >= 4 and path[3] == "jobs":
                slug = path[2]
    elif host.endswith((".myworkdayjobs.com", ".myworkdaysite.com")):
        if path and re.fullmatch(r"[a-z]{2}(?:[-_][a-zA-Z]{2,4})?", path[0]):
            path = path[1:]
        labels = host.split(".")
        if host.endswith(".myworkdayjobs.com") and len(labels) == 4 and path:
            tenant, shard, site = labels[0], labels[1], path[0]
        elif host.endswith(".myworkdaysite.com") and len(labels) == 3 and len(path) >= 3 and path[0] == "recruiting":
            tenant, shard, site = path[1], labels[0], path[2]
        else:
            return None
        if (re.fullmatch(r"wd\d+", shard) and re.fullmatch(r"[\w-]+", tenant)
                and re.fullmatch(r"[\w-]+", site) and site.lower() not in {"job", "wday"}):
            return "workday", f"{tenant}/{shard}/{site}"
        return None
    else:
        # A company may own several labels before the provider domain.
        labels = host.rsplit(".", 2)
        if len(labels) != 3:
            return None
        slug, domain = labels[0], ".".join(labels[1:])
        if domain not in SUBDOMAINS:
            return None
        provider = domain.split(".")[0]
        if provider == "icims":
            slug = key(provider, slug)
    if len(slug) < 70 and re.fullmatch(r"[\w-]+(?:\.[\w-]+)*", slug) and not RESERVED.fullmatch(slug):
        return provider, slug
    return None


def fetch(url, start=0, size=None):
    """Complete a short response by requesting the missing suffix."""
    data = bytearray()
    ranged = size is not None
    for attempt in range(14):
        time.sleep(1 if attempt == 0 else 5 * attempt)
        offset = start + len(data)
        headers = {"User-Agent": "job-crawler"}
        if ranged or data:
            end = "" if size is None else start + size - 1
            headers["Range"] = f"bytes={offset}-{end}"
        try:
            with urlopen(Request(url, headers=headers), timeout=240) as response:
                if "Range" in headers:
                    match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+|\*)",
                                         response.headers.get("Content-Range", ""))
                    if response.status != 206 or not match or int(match[1]) != offset:
                        raise ValueError(f"Invalid Content-Range for {url} at {offset}")
                    if size is None and match[3] != "*":
                        size = int(match[3]) - start
                elif response.headers.get("Content-Length") is not None:
                    size = int(response.headers["Content-Length"])
                try:
                    data.extend(response.read())
                except IncompleteRead as exc:
                    data.extend(exc.partial)
                    raise
                if size is None or len(data) == size:
                    return data
                if len(data) > size:
                    raise ValueError(f"Response exceeds requested size for {url}")
                raise IncompleteRead(b"", size - len(data))
        except (HTTPException, URLError, TimeoutError, ConnectionError) as exc:
            if isinstance(exc, HTTPError) and exc.code not in (408, 429, 500, 502, 503, 504):
                raise
            if attempt == 13:
                raise
            print(f"{url}: {exc}; retrying at byte {start + len(data)}", file=sys.stderr, flush=True)


def atomic_write(path, data):
    tmp = NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with tmp:
            tmp.write(data)
        os.chmod(tmp.name, path.stat().st_mode & 0o777 if path.exists() else 0o644)
        if os.geteuid() == 0:  # from the viewer's container: the file stays the user's
            owner = (path if path.exists() else path.parent).stat()
            os.chown(tmp.name, owner.st_uid, owner.st_gid)
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def cached(path, url, start=0, size=None):
    if not path.exists():
        atomic_write(path, fetch(url, start, size))
    return path


def archive_companies(crawl, cache):
    base = f"https://data.commoncrawl.org/cc-index/collections/{crawl}/indexes/"
    cache.mkdir(parents=True, exist_ok=True)
    index = cached(cache / "cluster.idx", base + "cluster.idx")
    lines = index.read_bytes().splitlines()
    keys = [line.split(b" ", 1)[0] for line in lines]
    blocks = set()
    for prefix in PREFIXES:
        p = prefix.encode()
        # The block starting immediately before the prefix may also contain matches.
        begin = max(0, bisect_left(keys, p) - 1)
        blocks.update(lines[begin:bisect_left(keys, p + b"\xff")])
    for line in sorted(blocks):
        _, name, offset, size, *_ = line.decode().split("\t")
        block = cached(cache / f"{name}-{offset}", base + name, int(offset), int(size))
        invalid = 0
        with gzip.open(block, "rb") as rows:
            for row in rows:
                try:
                    record = json.loads(row.split(b" ", 2)[2])
                    url = record["url"]
                    if not isinstance(url, str):
                        raise ValueError("Missing URL")
                except (IndexError, KeyError, TypeError, ValueError):
                    invalid += 1
                    continue
                company = parse_url(url)
                if company:
                    yield company
        if invalid:
            print(f"{block}: {invalid} invalid CDX rows", file=sys.stderr)


def json_lines(path):
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)


def exclusions(root):
    result = defaultdict(set)
    path = root / "crawler/state/exclude.jsonl"
    if path.exists():
        for row in json_lines(path):
            provider = row.get("provider") or row["ats"]
            result[provider].add(key(provider, row.get("source_key") or row["identifier"]))
    return result


def source_file(path, provider):
    if not path.exists():
        return {"provider": provider, "companies": []}
    doc = json.loads(path.read_bytes())
    if doc["provider"] != provider or not isinstance(doc["companies"], list):
        raise ValueError(f"Invalid source file: {path}")
    return doc


def new_entries(provider, slugs, existing, excluded):
    known = set(excluded)
    for entry in existing:
        slug = "/".join(entry[k] for k in WORKDAY_FIELDS) if provider == "workday" else entry["identifier"]
        known.add(key(provider, slug))
    entries = []
    for slug in sorted(slugs, key=lambda s: (s.casefold(), s)):
        normalized = key(provider, slug)
        if normalized and normalized not in known:
            known.add(normalized)
            if provider == "workday":
                entries.append(dict(zip(WORKDAY_FIELDS, slug.split("/"), strict=True)))
            else:
                entries.append({"identifier": normalized if provider == "icims" else slug})
    return entries


def write_json(path, doc):
    atomic_write(path, (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode())


def find(count):
    crawls = json.loads(fetch("https://index.commoncrawl.org/collinfo.json"))
    found = defaultdict(set)
    for crawl in sorted((item["id"] for item in crawls), reverse=True)[:count]:
        print(crawl, flush=True)
        for provider, slug in archive_companies(crawl, WORK / "cache" / crawl):
            found[provider].add(slug)
    dest = WORK / "candidates"
    dest.mkdir(parents=True, exist_ok=True)
    excluded = exclusions(ROOT)
    for provider in PROVIDERS:
        name = f"{provider}.json"
        doc = source_file(ROOT / "sources" / name, provider)
        doc["companies"] = new_entries(provider, found[provider], doc["companies"], excluded[provider])
        write_json(dest / name, doc)
        print(f"{provider}: {len(doc['companies'])} candidates")
    print("Do not check the Workday candidates in bulk: Workday refuses.")


def add(report, jobs, root=ROOT):
    blocked = exclusions(root)
    for row in json.loads(report.read_bytes())["failures"]:
        provider = row["provider"]
        blocked[provider].add(key(provider, row["source_key"]))
    found = defaultdict(set)
    for job in json_lines(jobs):
        found[job["provider"]].add(job["source_key"])
    # Serialize concurrent additions across the read / merge / replace.
    directory = os.open(root / "sources", os.O_RDONLY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        for provider in PROVIDERS:
            path = root / "sources" / f"{provider}.json"
            doc = source_file(path, provider)
            entries = new_entries(provider, found[provider], doc["companies"], blocked[provider])
            if entries:
                doc["companies"].extend(entries)
                write_json(path, doc)
            print(f"{provider}: {len(entries)} added")
    finally:
        os.close(directory)


def from_links(urls, save, root=ROOT):
    """The companies behind the links of a page, and whether each is crawled. With save, add the missing ones."""
    found = {}
    for url in urls:
        if company := parse_url(url):
            provider, slug = company
            found.setdefault((provider, key(provider, slug)), (slug, url))
    excluded = exclusions(root)
    result, reopened = [], set()
    directory = os.open(root / "sources", os.O_RDONLY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        for (provider, normalized), (slug, url) in found.items():
            path = root / "sources" / f"{provider}.json"
            doc = source_file(path, provider)
            entries = new_entries(provider, [slug], doc["companies"], ())
            closed = normalized in excluded[provider]
            if save and entries:
                doc["companies"].extend(entries)
                write_json(path, doc)
            if save and closed:
                reopened.add((provider, normalized))
            result.append({"provider": provider, "company": slug, "link": url, "known": not entries and not closed})
        if reopened:
            # The next crawl excludes it again if its page is still gone.
            path = root / "crawler/state/exclude.jsonl"
            rows = [row for row in json_lines(path) if (provider := row.get("provider") or row["ats"],
                    key(provider, row.get("source_key") or row["identifier"])) not in reopened]
            atomic_write(path, "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows).encode())
    finally:
        os.close(directory)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("find").add_argument("--crawls", type=int, default=1)
    merge = commands.add_parser("add")
    merge.add_argument("--report", type=Path, required=True)
    merge.add_argument("--jobs", type=Path, required=True)
    links = commands.add_parser("links", help="companies behind the links given as a JSON array on stdin")
    links.add_argument("--save", action="store_true")
    args = parser.parse_args()
    if args.command == "find":
        if args.crawls < 1:
            parser.error("--crawls must be positive")
        find(args.crawls)
    elif args.command == "links":
        print(json.dumps(from_links(json.load(sys.stdin), args.save)))
    else:
        add(args.report, args.jobs)
