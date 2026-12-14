import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAshbyJob } from "./ashby.js";
import { normalizeBambooJob } from "./bamboohr.js";
import { normalizeGreenhouseJob } from "./greenhouse.js";
import { normalizeLeverJob } from "./lever.js";
import { normalizeSmartRecruitersJob } from "./smartrecruiters.js";
import { normalizeTeamtailorJob } from "./teamtailor.js";
import { normalizeWorkableJob } from "./workable.js";
import { normalizeWorkdayJob, parseWorkdayPostedAt } from "./workday.js";

const fetchedAt = "2026-04-15T00:00:00.000Z";

test("normalizes Ashby jobs", () => {
  const job = normalizeAshbyJob("acme", {
    id: "abc",
    title: "Engineer",
    location: "Remote",
    employmentType: "FullTime",
    department: "Engineering",
    workplaceType: "Remote",
    publishedAt: "2026-04-10T09:00:00.000Z",
    jobUrl: "https://jobs.ashbyhq.com/acme/abc"
  }, fetchedAt);

  assert.equal(job.provider, "ashby");
  assert.equal(job.job_id, "abc");
  assert.equal(job.department, "Engineering");
  assert.equal(job.office, "Remote");
  assert.equal(job.updated_at, "2026-04-10T09:00:00.000Z");
  assert.equal(job.job_url, "https://jobs.ashbyhq.com/acme/abc");
});

test("normalizes BambooHR jobs", () => {
  const job = normalizeBambooJob("acme", {
    id: 42,
    jobOpeningName: "Designer",
    location: "Paris",
    departmentLabel: "Product"
  }, fetchedAt);

  assert.equal(job.job_id, "42");
  assert.equal(job.department, "Product");
  assert.equal(job.job_url, "https://acme.bamboohr.com/careers/42/detail");
});

test("normalizes Greenhouse jobs", () => {
  const job = normalizeGreenhouseJob("acme", {
    id: 123,
    title: "PM",
    location: { name: "NYC" },
    absolute_url: "https://boards.greenhouse.io/acme/jobs/123",
    departments: [{ name: "Product" }],
    offices: [{ name: "HQ" }],
    language: "en"
  }, fetchedAt);

  assert.equal(job.job_id, "123");
  assert.equal(job.department, "Product");
  assert.equal(job.office, "HQ");
});

test("normalizes Lever jobs", () => {
  const job = normalizeLeverJob("acme", {
    id: "abc",
    text: "Account Executive",
    hostedUrl: "https://jobs.lever.co/acme/abc",
    categories: { location: "London", commitment: "Full-time", team: "Sales" },
    createdAt: 1760000000000
  }, fetchedAt);

  assert.equal(job.title, "Account Executive");
  assert.equal(job.employment_type, "Full-time");
  assert.equal(job.department, "Sales");
});

test("normalizes SmartRecruiters jobs", () => {
  const job = normalizeSmartRecruitersJob("smartco", {
    id: "744000000000000",
    name: "Senior Engineer",
    location: { city: "New York", region: "NY", country: "United States", remote: true },
    typeOfEmployment: { label: "Full-time" },
    department: { label: "Engineering" },
    releasedDate: "2026-04-14T12:00:00.000Z",
    updatedDate: "2026-04-15T12:00:00.000Z"
  }, fetchedAt);

  assert.equal(job.provider, "smartrecruiters");
  assert.equal(job.job_id, "744000000000000");
  assert.equal(job.title, "Senior Engineer");
  assert.equal(job.location, "New York, NY, United States");
  assert.equal(job.employment_type, "Full-time");
  assert.equal(job.department, "Engineering");
  assert.equal(job.office, "Remote");
  assert.equal(job.updated_at, "2026-04-15T12:00:00.000Z");
  assert.equal(job.job_url, "https://jobs.smartrecruiters.com/smartco/744000000000000");
});

test("normalizes Teamtailor RSS items", () => {
  const job = normalizeTeamtailorJob("acme", {
    title: "Support",
    link: "https://acme.teamtailor.com/jobs/1",
    guid: "1",
    pubDate: "Wed, 15 Apr 2026 12:00:00 GMT",
    "teamtailor:department": "CX",
    "teamtailor:location": "Remote"
  }, fetchedAt);

  assert.equal(job.job_id, "1");
  assert.equal(job.updated_at, "2026-04-15T12:00:00.000Z");
});

test("decodes only standard XML entities and valid numeric references once in Teamtailor labels", () => {
  const job = normalizeTeamtailorJob("acme", {
    title: "R&amp;D &lt;Lead&gt; &quot;A&quot; &amp;lt; &custom;",
    "tt:locations": { "tt:location": { "tt:name": "L&apos;Ha&#255;" } },
    "tt:department": "Tools &#x1F527; &#0; &#xD800; &#x110000;"
  }, fetchedAt);

  assert.equal(job.title, 'R&D <Lead> "A" &lt; &custom;');
  assert.equal(job.location, "L'Haÿ");
  assert.equal(job.department, "Tools 🔧 &#0; &#xD800; &#x110000;");
});

test("normalizes Workday jobs", () => {
  const job = normalizeWorkdayJob(
    { tenant: "acme", shard: "wd5", site: "careers" },
    "acme/wd5/careers",
    {
      title: "Analyst",
      externalPath: "/job/TORONTO-CAN/Analyst_R1",
      locationsText: "Toronto",
      jobId: "R1",
      timeType: "Full time"
    },
    fetchedAt
  );

  assert.equal(job.job_id, "R1");
  assert.equal(job.job_url, "https://acme.wd5.myworkdayjobs.com/en-US/careers/job/Analyst_R1");
});

test("normalizes Workday relative posted dates", () => {
  assert.equal(parseWorkdayPostedAt("Posted Today", fetchedAt), "2026-04-15T00:00:00.000Z");
  assert.equal(parseWorkdayPostedAt("Posted Yesterday", fetchedAt), "2026-04-14T00:00:00.000Z");
  assert.equal(parseWorkdayPostedAt("Posted 30+ Days Ago", fetchedAt), "2026-03-16T00:00:00.000Z");
});

test("normalizes Workable jobs", () => {
  const job = normalizeWorkableJob("peaksware", {
    title: "Product Manager",
    shortcode: "ABC123",
    employment_type: "Full-time",
    telecommuting: true,
    department: "Product",
    url: "https://apply.workable.com/j/ABC123",
    published_on: "2026-04-24",
    city: "Louisville",
    state: "Colorado",
    country: "United States",
    locations: [{ city: "Louisville", region: "Colorado", country: "United States" }]
  }, fetchedAt);

  assert.equal(job.provider, "workable");
  assert.equal(job.job_id, "ABC123");
  assert.equal(job.department, "Product");
  assert.equal(job.location, "Louisville, Colorado, United States");
  assert.equal(job.office, "Remote");
  assert.equal(job.updated_at, "2026-04-24");
});

test("BambooHR gives the place and the work mode", () => {
  const none = { city: null, state: null };
  const noAts = { country: null, state: null, province: null, city: null };
  const cases: Array<[Record<string, unknown>, string | null, string | null]> = [
    [{ location: { city: "Macon", state: "Georgia" }, atsLocation: noAts, locationType: "0" }, "Macon, Georgia", null],
    [{ location: { city: "Saint Louis", state: "Missouri" }, atsLocation: noAts, locationType: "2" }, "Saint Louis, Missouri", "Hybrid"],
    [{ location: none, atsLocation: { country: "United States", state: "Missouri", province: null, city: "St. Louis" }, locationType: "1" }, "St. Louis, Missouri, United States", "Remote"],
    [{ location: none, atsLocation: { country: "Canada", state: null, province: "Ontario", city: "Toronto" }, locationType: "1" }, "Toronto, Ontario, Canada", "Remote"],
    [{ location: none, atsLocation: { ...noAts, country: "Spain" }, locationType: "1" }, "Spain", "Remote"],
    [{ location: none, atsLocation: noAts, locationType: "1" }, null, "Remote"],
    [{ location: { city: "Bangalore", state: null }, atsLocation: noAts, locationType: 2 }, "Bangalore", "Hybrid"],
    [{ location: { city: " ", state: "Georgia" }, locationType: "0", isRemote: null }, "Georgia", null],
    [{ location: { city: "Boise", state: "Idaho" }, locationType: "0", isRemote: true }, "Boise, Idaho", "Remote"],
    [{ location: none, atsLocation: noAts, locationType: "0" }, null, null],
    [{ location: "Paris" }, "Paris", null],
    [{ location: null, atsLocation: null }, null, null],
    [{}, null, null]
  ];
  for (const [job, place, mode] of cases) {
    const { location, office } = normalizeBambooJob("acme", { id: 1, jobOpeningName: "PM", ...job }, fetchedAt);
    assert.deepEqual([location, office], [place, mode], JSON.stringify(job));
  }
});

test("Teamtailor gives every place and the work mode", () => {
  const at = (city: string, country: string, name = "") => ({ "tt:name": name, "tt:address": "1 Main Street", "tt:zip": "111", "tt:city": city, "tt:country": country });
  const cases: Array<[Record<string, unknown>, string | null, string | null]> = [
    [{ remoteStatus: "none", "tt:locations": { "tt:location": at("Oslo", "Norway", "HQ") } }, "Oslo, Norway", null],
    [{ remoteStatus: "hybrid", "tt:locations": { "tt:location": at("Toulouse", "France") } }, "Toulouse, France", "Hybrid"],
    [{ remoteStatus: "fully", "tt:locations": { "tt:location": at("United States", "United States") } }, "United States", "Remote"],
    [{ remoteStatus: "onsite", "tt:locations": { "tt:location": [at("Lyon", "France"), at("Paris", "France")] } }, "Lyon, France; Paris, France", null],
    [{ remoteStatus: "none", "tt:locations": { "tt:location": [at("Lyon", "France"), at("Lyon", "France", "Second office")] } }, "Lyon, France", null],
    [{ remoteStatus: "none", "tt:locations": { "tt:location": at("", "", "Dubai office") } }, "Dubai office", null],
    [{ remoteStatus: "fully", "tt:locations": "" }, null, "Remote"],
    [{ remoteStatus: "fully" }, null, "Remote"],
    [{ remoteStatus: "none", "tt:locations": "" }, null, null],
    [{ "teamtailor:location": "Toronto", remoteStatus: "fully" }, "Toronto", "Remote"],
    [{}, null, null]
  ];
  for (const [item, place, mode] of cases) {
    const { location, office } = normalizeTeamtailorJob("acme", { title: "PM", guid: "1", ...item }, fetchedAt);
    assert.deepEqual([location, office], [place, mode], JSON.stringify(item));
  }
  const department: Record<string, unknown> = { "tt:department": "Product" };
  assert.equal(normalizeTeamtailorJob("acme", { title: "PM", guid: "1", ...department }, fetchedAt).department, "Product");
});

test("Ashby combines visible salary tiers and lists secondary locations", () => {
  const salary = { compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: 125000, maxValue: 140000 };
  const input = {
    location: "London", secondaryLocations: [{ location: "Berlin" }, { location: "London" }],
    workplaceType: "", isRemote: true,
    compensation: { compensationTiers: [
      { components: [{ ...salary, compensationType: "Bonus", minValue: 5000 }, salary] },
      { components: [{ ...salary, maxValue: 141000 }, { ...salary, currencyCode: "EUR", minValue: 80000 }] }
    ] }
  };
  const job = normalizeAshbyJob("acme", input, fetchedAt);
  assert.equal(job.compensation, "USD 125000 - 141000 per year");
  assert.equal(job.location, "London; Berlin");
  assert.equal(job.office, "Remote");
  const hidden = normalizeAshbyJob("acme", {
    ...input, workplaceType: "Hybrid", shouldDisplayCompensationOnJobPostings: false
  }, fetchedAt);
  assert.equal(hidden.office, "Hybrid");
  assert.equal(hidden.compensation, null);
});

test("Greenhouse separates publication from updates and reads cents before metadata", () => {
  const job = normalizeGreenhouseJob("acme", {
    first_published: "2024-05-07", updated_at: "2026-10-22",
    pay_input_ranges: [{ min_cents: 5900, max_cents: 8850, currency_type: "USD", title: "Compensation Range" }],
    metadata: [
      { name: "Compensation Range Type", value: "Hourly" },
      { name: "Compensation Range", value: { unit: "USD", min_value: "60.0" } }
    ]
  }, fetchedAt);
  assert.equal(job.posted_at, "2024-05-07");
  assert.equal(job.updated_at, "2026-10-22");
  assert.equal(job.compensation, "USD 59 - 88.5 per hour");
  assert.equal(normalizeGreenhouseJob("acme", { updated_at: "2026-10-22" }, fetchedAt).posted_at, null);
});

test("Greenhouse never reports salary labels as amounts", () => {
  for (const value of ["Hourly", "Posting Salary Range (USD)", null, { min_value: "75000" }, { unit: "USD" }]) {
    const metadata = [{ name: "Posting Salary Range (USD)", value }];
    assert.equal(normalizeGreenhouseJob("acme", { metadata }, fetchedAt).compensation, null);
  }
});

test("Lever uses all locations and ignores unspecified workplace type", () => {
  const job = normalizeLeverJob("acme", {
    categories: { location: "Chicago, IL", allLocations: ["Chicago, IL", "Detroit, MI"] },
    salaryRange: { max: 81600, currency: "EUR", interval: "per-year-salary" },
    workplaceType: "unspecified"
  }, fetchedAt);
  assert.equal(job.location, "Chicago, IL; Detroit, MI");
  assert.equal(job.compensation, "EUR 81600 per year");
  assert.equal(job.office, null);
});

test("SmartRecruiters identifies hybrid jobs", () => {
  const job = normalizeSmartRecruitersJob("acme", { location: { remote: false, hybrid: true } }, fetchedAt);
  assert.equal(job.office, "Hybrid");
});

test("Greenhouse reads currency ranges without inventing a pay period", () => {
  const range = { name: "Desired Salary Range", value: { unit: "USD", min_value: "75000.0", max_value: "90000.0" } };
  const job = normalizeGreenhouseJob("acme", { metadata: [range] }, fetchedAt);
  assert.equal(job.compensation, "USD 75000 - 90000");
  const metadata = [range, { name: "Compensation Range Type", value: "Annually" }];
  assert.equal(normalizeGreenhouseJob("acme", { metadata }, fetchedAt).compensation, "USD 75000 - 90000 per year");
  const text = [{ name: "Salary", value: "$120,000" }];
  assert.equal(normalizeGreenhouseJob("acme", { metadata: text }, fetchedAt).compensation, "$120,000");
});

test("Ashby keeps only amounts in the first salary period", () => {
  for (const unit of ["MONTH", "WEEK", "DAY"]) {
    const salary = { compensationType: "Salary", interval: "1 " + unit, currencyCode: "USD", minValue: 1000 };
    const compensation = { summaryComponents: [salary, { ...salary, interval: "1 YEAR", maxValue: 120000 }] };
    const job = normalizeAshbyJob("acme", { compensation }, fetchedAt);
    assert.equal(job.compensation, `USD 1000 per ${unit.toLowerCase()}`);
  }
});
