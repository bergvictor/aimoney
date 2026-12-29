// Lead collector (2026-10-16): each parser against a trimmed real response
// (fetched once on 16 Oct 2026; a few records, long texts cut), the fit
// rules, collectLeads against node:sqlite running d1/schema.sql behind a
// D1-shaped adapter with fetch stubbed, and the cron routing in scheduled().
// Run: node --test worker/src/leads.test.js
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import worker from "./index.js";
import {
  CRON_GROUPS, LEAD_SOURCES, MAX_PER_SOURCE, OTHER_PROFESSION_ALLOW, OTHER_PROFESSION_TERMS, OWN_WORK_TERMS,
  collectLeads, cronSources, isOtherProfession, leadFit, parseAlignerr, parseAlignerrDetail, parseFinn,
  parseGithubBounty, parseGithubSearch, parseKonsAssignment, parseKonsSitemap, parseMercor, parseUserInterviews,
} from "./leads.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCHEMA = readFileSync(join(ROOT, "d1/schema.sql"), "utf8");
const NOW = Date.parse("2026-10-16T12:00:00Z");
const clone = (v) => JSON.parse(JSON.stringify(v));

// ---- Trimmed real fixtures ----

// GET https://aws.api.mercor.com/work/listings-explore-page (305 listings).
const MERCOR = { listings: [
  { listingId: "list_AAABn7GObBBGIgY5X6xOHKof", title: "AI Safety Experts — English & Norwegian", description: "**Location**: Remote\n\n**Fluent Language Skills Required:** English & Norwegian. Native fluency in English and Norwegian is required for this position.", status: "active", rateMin: 48, rateMax: 62, payRateFrequency: "hourly", hoursPerWeek: 40, location: "Remote", workArrangement: "remote", eligibleLocation: [], eligibleResidenceLocation: [], ineligibleLocation: [], ineligibleResidenceLocation: [], isPrivate: false, disableApplications: false, listingDomain: "Data Analysis", postedAt: "2026-07-30T05:45:28" },
  { listingId: "list_AAABoT1vGd94TFFDINNPm6-H", title: "Pediatrician (MD)", description: "Mercor is hiring **pediatricians (MD)** on behalf of a healthcare AI partner building advanced clinical documentation tools.", status: "active", rateMin: 150, rateMax: 150, payRateFrequency: "hourly", hoursPerWeek: 10, location: "Remote", workArrangement: "remote", eligibleLocation: ["USA"], eligibleResidenceLocation: [], ineligibleLocation: [], ineligibleResidenceLocation: [], isPrivate: false, disableApplications: false, listingDomain: "Medicine", postedAt: "2026-10-15T02:40:54" },
  { listingId: "list_AAABoRnCSK6MhF7a8UVK85GA", title: "General Physician", status: "active", rateMin: 150, rateMax: 150, payRateFrequency: "hourly", location: "Remote", workArrangement: "remote", eligibleLocation: [], eligibleResidenceLocation: [], ineligibleLocation: [], ineligibleResidenceLocation: [], isPrivate: false, disableApplications: false, listingDomain: "Medicine" },
  { listingId: "list_AAABn2uCTs39FcmSt0NAnYGQ", title: "AI Safety Red Teamer", status: "active", rateMin: 70, rateMax: 84, payRateFrequency: "hourly", location: "Remote", workArrangement: "remote", eligibleLocation: ["USA", "DNK", "NOR", "SWE", "DEU", "GBR"], eligibleResidenceLocation: ["USA", "DNK", "NOR", "SWE", "DEU", "GBR"], ineligibleLocation: [], ineligibleResidenceLocation: [], isPrivate: false, disableApplications: false, listingDomain: "Data Analysis" },
  { listingId: "list_AAABoRiaKGOq5ceLrrpLR6zE", title: "Builders & Developers: Share Your AI Coding Sessions", description: "**Role Overview**\n\nMercor is partnering with a leading AI research organization to understand how people build with AI coding assistants.", status: "active", rateMin: 200, rateMax: 200, payRateFrequency: "per-task", hoursPerWeek: null, location: "Remote", workArrangement: "remote", eligibleLocation: [], eligibleResidenceLocation: [], ineligibleLocation: [], ineligibleResidenceLocation: [], isPrivate: false, disableApplications: false, listingDomain: "Software Engineering", postedAt: "2026-10-07T23:01:59" },
  { listingId: "list_AAABoGjGzv03O8zFAm9KAp7n", title: "Customer Success - Operations (India Region)", description: "Mercor’s Talent Success team is hiring!", status: "active", rateMin: 15000, rateMax: 30000, payRateFrequency: "yearly", hoursPerWeek: 40, location: "Remote", workArrangement: "remote", eligibleLocation: null, eligibleResidenceLocation: null, ineligibleLocation: null, ineligibleResidenceLocation: null, isPrivate: false, disableApplications: false, listingDomain: "Business Operations", postedAt: "2026-09-03T19:37:35" },
  { listingId: "list_AAABoBt8RxNstvLu_zBCzY6E", title: "Engineering & Software Domain Expert", description: "**Join a leading AI lab's cutting-edge GenAI team to be at the core of the AI revolution.**", status: "active", rateMin: 65, rateMax: 105, payRateFrequency: "hourly", hoursPerWeek: 40, location: "Bay Area, CA", workArrangement: "hybrid", eligibleLocation: ["USA"], eligibleResidenceLocation: null, ineligibleLocation: null, ineligibleResidenceLocation: null, isPrivate: false, disableApplications: false, listingDomain: "Software Engineering", postedAt: "2026-08-19T19:25:24" },
  { listingId: "list_AAABoKOP6g9ZUjU9LdNBCqS7", title: "Software Engineering Expert", description: "The research teams behind the best-known AI models come to Mercor for software engineering judgment they can't generate on their own.", status: "active", rateMin: 70, rateMax: 150, payRateFrequency: "hourly", hoursPerWeek: 40, location: "Remote", workArrangement: "remote", eligibleLocation: null, eligibleResidenceLocation: null, ineligibleLocation: null, ineligibleResidenceLocation: null, isPrivate: false, disableApplications: false, listingDomain: "Software Engineering", postedAt: "2026-09-15T05:35:12" },
] };

// GET https://www.alignerr.com/api/jobs?limit=60&offset=0&search=norwegian (whole response)
// and two roles from search=python (86 jobs: one role is listed once per country).
const ALIGNERR_NORWEGIAN = { jobs: [
  { id: "e2299926-b11b-4cf3-a69f-a0b6445a25e8", title: "Norwegian Language Expert", description: "Put your Norwegian expertise to work shaping the future of AI. Native speakers welcome — flexible, remote, and rewarding....", pay: "$40-120/hr", location: "Remote", applyUrl: "/jobs/e2299926-b11b-4cf3-a69f-a0b6445a25e8", category: "General", originalCategory: "LANGUAGE" },
  { id: "d90c5045-709b-48cd-b894-81bfb356ff65", title: "Norwegian Language Expert", description: "Put your Norwegian expertise to work shaping the future of AI. Native speakers welcome — flexible, remote, and rewarding....", pay: "$40-120/hr", location: "Remote", applyUrl: "/jobs/d90c5045-709b-48cd-b894-81bfb356ff65", category: "General", originalCategory: "LANGUAGE" },
], total: 2, offset: 0, limit: 60 };
const ALIGNERR_PYTHON = { jobs: [
  { id: "6a160517-8ba6-4274-afc6-09595ed302c7", title: "Principal Python Engineer — ML Infrastructure", description: "Austin's senior Python engineers: get paid to build ML infrastructure for the world's most advanced AI systems — fully remote, flexible contract with ...", pay: "$50-75/hr", location: "Remote", applyUrl: "/jobs/6a160517-8ba6-4274-afc6-09595ed302c7", category: "Coding", originalCategory: "CODING" },
  { id: "1566d003-06c1-4d65-8a3a-ddfc39320cef", title: "Finance & Python Expert — AI Model Reviewer", description: "Put your financial modeling expertise and Python skills to work teaching AI how top analysts think. Fully remote, flexible, and globally impactful....", pay: "$60-100/hr", location: "Remote", applyUrl: "/jobs/1566d003-06c1-4d65-8a3a-ddfc39320cef", category: "Stem", originalCategory: "STEM" },
  { id: "d67056f4-ec21-42b8-abd8-a2740c860e57", title: "Principal Python Engineer - ML Infrastructure", description: "Get paid to build the infrastructure powering next-gen AI — real production systems, serious Python, and fully remote contract work....", pay: "$50-75/hr", location: "Remote", applyUrl: "/jobs/d67056f4-ec21-42b8-abd8-a2740c860e57", category: "Coding", originalCategory: "CODING" },
], total: 86, offset: 0, limit: 60 };

// GET https://www.userinterviews.com/api/project_listings?page[number]=1&page[size]=50
const USER_INTERVIEWS = { data: [
  { id: "457819", type: "projectListing", attributes: { applyUrl: "/projects/ZQx3uMZ4dg/apply", estimatedTime: "10 minutes", participantCompensationAmount: 10, publicDescription: "Make sure to answer all screener questions accurately and honestly to avoid issues with your submission.", publicTitle: "Subscriptions Study", locationShortString: null, compensationCurrency: "USD", applicationDeadlineAt: "2026-10-16T19:00:00-05:00", interviewTypeName: "Online", studyTypeName: "Unmoderated Task", incentive: "$10.00 via choice of dozens of digital gift cards" } },
  { id: "457753", type: "projectListing", attributes: { applyUrl: "/projects/n_d5blFtwA/apply", estimatedTime: "90 minutes", participantCompensationAmount: 150, publicDescription: "We’re looking for people who help manage day-to-day office needs to take part in an in-person user research session.", publicTitle: "Help Improve Everyday Technology in the Workplace", locationShortString: "Vancouver, WA", compensationCurrency: "USD", applicationDeadlineAt: "2026-10-21T23:59:59+08:00", interviewTypeName: "In-person", studyTypeName: "1-on-1 Interview", incentive: "$150.00 via Tango gift card" } },
  { id: "457735", type: "projectListing", attributes: { applyUrl: "/projects/LPsCGqCYWg/apply", estimatedTime: "60 minutes", participantCompensationAmount: 25, publicDescription: "Welcome to uTest, by Applause. We are a company that helps businesses test the accuracy and usability of their websites, applications, and hardware.", publicTitle: "Participants Needed for Quick Image, Voice & Video Tech Testing! [Mexico]", locationShortString: null, compensationCurrency: "USD", applicationDeadlineAt: "2026-10-19T02:15:00-05:00", interviewTypeName: "Online", studyTypeName: "Unmoderated Task", incentive: "$25.00 via PayPal" } },
  { id: "457691", type: "projectListing", attributes: { applyUrl: "/projects/GfYEZ5paaQ/apply", estimatedTime: "60 minutes", participantCompensationAmount: 50, publicDescription: "Join a fast-paced retail feedback study evaluating convenient store and quick-service food ordering experiences. Participants will visit two assigned local store locations in the target area.", publicTitle: " In-Person Quick-Service Food & Beverage Experience Study", locationShortString: null, compensationCurrency: "USD", applicationDeadlineAt: "2026-10-17T23:00:00-05:00", interviewTypeName: "Online", studyTypeName: "Unmoderated Task", incentive: "$50.00 via choice of dozens of digital gift cards" } },
  { id: "457575", type: "projectListing", attributes: { applyUrl: "/projects/RdJ9Y-WDsA/apply", estimatedTime: "30 minutes", participantCompensationAmount: 50, publicDescription: "We are contacting you today from Discuss.io to see if you qualify to participate in a paid online research study taking place on October 29.", publicTitle: "Moms of a 4 to 12-month-old baby: study about baby snacks!", locationShortString: null, compensationCurrency: "USD", applicationDeadlineAt: "2026-10-29T23:59:59-04:00", interviewTypeName: "Online", studyTypeName: "1-on-1 Interview", incentive: "$50.00 via Tango gift card" } },
  { id: "457319", type: "projectListing", attributes: { applyUrl: "/projects/dZmgaDXSeQ/apply", estimatedTime: "10 minutes", participantCompensationAmount: 100, publicDescription: "We’re conducting a research study to understand how people use online platforms and AI tools for personal usage.", publicTitle: "Looking for ChatGPT-6 Pro / Astra Users!", locationShortString: null, compensationCurrency: "USD", applicationDeadlineAt: "2026-10-19T14:45:00-05:00", interviewTypeName: "Online", studyTypeName: "Unmoderated Task", incentive: "$100.00 via choice of dozens of digital gift cards" } },
], links: {}, meta: { pagination: { currentPage: 1, perPage: 50, hasMore: false } } };

// GET https://api.github.com/search/issues?q=label:"💎 Bounty" -label:"💰 Rewarded" state:open is:issue
// (#743 came from the same search with commenter:algora-pbc[bot]; bodies cut).
const GH_743 = { html_url: "https://github.com/SecureBananaLabs/bug-bounty/issues/743", number: 743, title: "Low Handing Fruit Automation", labels: [{ name: "bug" }, { name: "help wanted" }, { name: "bounty" }, { name: "💎 Bounty" }, { name: "$700" }], state: "open", comments: 1447, assignee: null, assignees: [], author_association: "CONTRIBUTOR", body: "Automate Low Hanging fruit bug detection and issue creation recursively.", created_at: "2026-05-27T06:32:39Z" };
const GITHUB_SEARCH = { total_count: 526, incomplete_results: false, items: [
  { html_url: "https://github.com/oll4com/spaceapp/issues/65", number: 65, title: "[$450] One command to run the full SpaceApp stack from source for contributors", labels: [{ name: "enhancement" }, { name: "help wanted" }, { name: "💎 Bounty" }], state: "open", comments: 15, assignee: null, assignees: [], author_association: "OWNER", body: "## Context\n\nA contributor can build SpaceApp, run its test suites and run a simulated CLI task (`npm run smoke:offline`), but cannot easily run the **whole application from source**.", created_at: "2026-10-16T05:30:34Z" },
  { html_url: "https://github.com/tine1117/oss-hunter-livefire/issues/1", number: 1, title: "parse_duration drops the days (d) unit", labels: [{ name: "💎 Bounty" }, { name: "$50" }], state: "open", comments: 68, assignee: null, assignees: [], author_association: "OWNER", body: "## Bug\n\n`parse_duration` silently drops the **days** (`d`) unit.\n\n```python\nfrom\n```\n\n/bounty $50", created_at: "2026-06-01T14:37:16Z" },
  { html_url: "https://github.com/SecureBananaLabs/bug-bounty/issues/2850", number: 2850, title: "upload endpoint accepts empty file submissions as successful uploads", labels: [{ name: "bug" }, { name: "bounty" }, { name: "💎 Bounty" }, { name: "$780" }], state: "open", comments: 27, assignee: null, assignees: [], author_association: "NONE", body: "## Bug\n\n`POST /api/uploads` currently returns `201` with `success: true` even when the multipart request does not include a `file` field.", created_at: "2026-05-31T12:42:16Z" },
  GH_743,
] };
// GET .../issues/{n}/comments (first comments of each).
const COMMENTS_743 = [
  { user: { login: "algora-pbc[bot]", type: "Bot" }, author_association: "NONE", created_at: "2026-05-27T06:32:43Z", body: "## 💎 $700 bounty [• brianne-showed](https://algora.io/brianne-showed)\n### Steps to solve:\n1. **Start working**: Comment `/attempt #743` with your implementation plan" },
  { user: { login: "nguyenthekr92-byte", type: "User" }, author_association: "NONE", created_at: "2026-05-27T06:39:23Z", body: "I'd like to work on this bounty! 👋" },
];
const COMMENTS_65 = [
  { user: { login: "t3ratech", type: "User" }, author_association: "NONE", created_at: "2026-10-16T05:40:53Z", body: "/attempt" },
  { user: { login: "ry2811", type: "User" }, author_association: "NONE", created_at: "2026-10-16T05:44:51Z", body: "/attempt\n" },
];
const COMMENTS_2850 = [
  { user: { login: "MikeGarciaAGM", type: "User" }, author_association: "NONE", created_at: "2026-05-31T15:30:39Z", body: "/attempt #2850\n\nPlan:\n1. Reject POST /api/uploads when req.file is missing with clear 400 response." },
  { user: { login: "0xhermes-28", type: "User" }, author_association: "NONE", created_at: "2026-08-08T09:39:02Z", body: "/bounty 80" },
];

// GET https://kons.no/sitemap.xml (about 1,370 urls, 500 of them assignments).
const KONS_SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url>
<loc>https://www.kons.no/consultants</loc>
<lastmod>2026-10-16T15:01:23.338Z</lastmod>
<changefreq>weekly</changefreq>
<priority>0.8</priority>
</url>
<url><loc>https://www.kons.no/assignment/a02Ts00001H6UacIAF</loc><lastmod>2026-10-15T02:46:01.000Z</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>
<url><loc>https://www.kons.no/assignment/a02Ts00001IMHKJIA5</loc><lastmod>2026-10-14T20:31:57.000Z</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>
<url><loc>https://www.kons.no/assignment/a02Ts00001IKJmnIAH</loc><lastmod>2026-10-14T10:11:46.000Z</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>
<url><loc>https://www.kons.no/assignment/a02Ts00001Hi9CZIAZ</loc><lastmod>2026-10-14T02:46:03.000Z</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>
<url><loc>https://www.kons.no/assignment/a02d1000001TBlvAAG</loc><lastmod>2026-01-20T02:46:02.000Z</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>
</urlset>`;
// GET https://kons.no/assignment/a02Ts00001IMHKJIA5 (68 KB page; its JSON-LD, description cut).
const konsPage = (posting) => `<!DOCTYPE html><html lang="nb"><head><title>${posting.title} | Oppdrag | kons.no</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Kons AS (Darize Partner)","url":"https://kons.no"}</script>
<script type="application/ld+json">${JSON.stringify(posting)}</script></head><body><main></main></body></html>`;
const KONS_POSTING = { "@context": "https://schema.org", "@type": "JobPosting", title: "Delprosjektleder logistikk til FMA Luftkapasiteter",
  description: "Bakgrunn: Forsvarsmateriell Luftkapasiteter gjennomfører P1146, som anskaffer hovedkomponenter til NASAMS med tilhørende kjøretøy og samband/IKT.Krav til konsulent:Kjennskap til bruk av forsvarssektorens ERP-system SAP.Skal kunne sikkerhetsklareres til HEMMELIG/NATO SECRET.Oppdragsdetaljer:Arbeidssted: Kjeller Base. Fysisk tilstedeværelse i kundens lokaler.Kandidatfrist: 21. oktober 2026.",
  datePosted: "2026-10-15T15:03:11.000Z", validThrough: "2026-10-20T22:00:00.000Z", employmentType: "FULL_TIME",
  hiringOrganization: { "@type": "Organization", name: "Forsvarsmateriell" },
  identifier: { "@type": "PropertyValue", name: "Kons Assignment ID", value: "a02Ts00001IMHKJIA5" },
  url: "https://kons.no/assignment/a02Ts00001IMHKJIA5",
  jobLocation: { "@type": "Place", address: { "@type": "PostalAddress", addressLocality: "Kjeller Base – fysisk tilstedeværelse, noe reising", addressCountry: "Norge" } } };
const KONS_PAGE = konsPage(KONS_POSTING);
// The real page's shape with an Oslo integration brief, for the store path.
// 28 Oct falls after the clocks go back, so Kons stores it as 23:00Z.
const KONS_PAGE_OSLO = konsPage({ ...KONS_POSTING, title: "Integrasjonsutvikler til EHF og Peppol", description: "Behov: Kunden trenger en utvikler som bygger API-integrasjoner i Python mot EHF og Peppol.Arbeidssted: Oslo.",
  validThrough: "2026-10-27T23:00:00.000Z", hiringOrganization: { "@type": "Organization", name: "Statens innkrevingssentral" },
  jobLocation: { "@type": "Place", address: { "@type": "PostalAddress", addressLocality: "Oslo", addressCountry: "Norge" } } });

// GET https://www.finn.no/job/job-search-page/api/search/SEARCH_ID_JOB_FULLTIME?q=python&job_duration=8099
// (two of four docs) and one doc from q=utvikler.
const FINN = { docs: [
  { type: "job", id: "478110780", heading: "Software engineer", location: "Trondheim", canonical_url: "https://www.finn.no/job/ad/478110780", job_title: "Software engineer", published: 1791296643000, deadline: 1792187999999, company_name: "Eccera Professionals AS", locations: ["Norge", "Trøndelag", "Trondheim"] },
  { type: "job", id: "478001687", heading: "Vi er på jakt etter Senior Systemutviklere!", location: "Bergen", canonical_url: "https://www.finn.no/job/ad/478001687", job_title: "Senior Systemutvikler", published: 1791181898000, deadline: 1794869999999, company_name: "Folk AS", locations: ["Norge", "Vestland", "Bergen"] },
  { type: "job", id: "478618047", heading: "Elektronikk, Mekatronikk eller System? Finn din neste utfordring.", location: "Oslo - Ullern", canonical_url: "https://www.finn.no/job/ad/478618047", job_title: "Bli med og utvikle teknologi som gjør en forskjell", published: 1791874441000, company_name: "Akkodis Norway AS", locations: ["Norge", "Oslo", "Ullern"] },
], metadata: { result_size: { match_count: 6, group_count: 4 } } };

// ---- Parsers ----
const byId = (leads) => Object.fromEntries(leads.map((l) => [l.external_id, l]));

describe("parseMercor", () => {
  const leads = byId(parseMercor(MERCOR));
  it("reads one lead per listing with its job link and hourly pay", () => {
    assert.equal(Object.keys(leads).length, 8);
    const no = leads.list_AAABn7GObBBGIgY5X6xOHKof;
    assert.equal(no.source, "mercor");
    assert.equal(no.kind, "labeling");
    assert.equal(no.url, "https://work.mercor.com/jobs/list_AAABn7GObBBGIgY5X6xOHKof");
    assert.equal(no.pay_text, "$48-62/hr");
    assert.equal(no.hourly_usd, 55);
    assert.equal(no.fit, 10);
    assert.equal(no.fit_note, "Norwegian language, AI training and evaluation, remote.");
  });
  it("skips roles restricted to other countries, including on-site ones", () => {
    assert.deepEqual([leads["list_AAABoT1vGd94TFFDINNPm6-H"].fit, leads["list_AAABoT1vGd94TFFDINNPm6-H"].fit_note], [1, "Open only to USA."]);
    assert.equal(leads.list_AAABoBt8RxNstvLu_zBCzY6E.fit, 1);
    assert.deepEqual([leads.list_AAABoGjGzv03O8zFAm9KAp7n.fit, leads.list_AAABoGjGzv03O8zFAm9KAp7n.fit_note], [1, "Restricted to India."]);
  });
  it("keeps an EEA list that names Norway", () => {
    assert.equal(leads.list_AAABn2uCTs39FcmSt0NAnYGQ.fit, 9);
  });
  it("caps a medical credential role low", () => {
    assert.deepEqual([leads.list_AAABoRnCSK6MhF7a8UVK85GA.fit, leads.list_AAABoRnCSK6MhF7a8UVK85GA.fit_note], [2, "Needs a medical credential."]);
  });
  it("states per-task and yearly pay so ranking can read them", () => {
    assert.equal(leads.list_AAABoRiaKGOq5ceLrrpLR6zE.pay_text, "$200 per task");
    assert.equal(leads.list_AAABoRiaKGOq5ceLrrpLR6zE.fit, 7);
    assert.equal(leads.list_AAABoGjGzv03O8zFAm9KAp7n.pay_text, "$15k-30k per year");
    assert.equal(leads.list_AAABoGjGzv03O8zFAm9KAp7n.hourly_usd, undefined, "annual salary is not an advertised hourly rate");
  });
  it("drops listings that are not open or carry no usable id", () => {
    const listings = [{ ...MERCOR.listings[0], status: "closed" }, { ...MERCOR.listings[0], listingId: "../x" }, { ...MERCOR.listings[0], disableApplications: true }];
    assert.deepEqual(parseMercor({ listings }), []);
    assert.deepEqual(parseMercor(null), []);
  });
});

describe("parseAlignerr", () => {
  const leads = parseAlignerr({ jobs: [...ALIGNERR_NORWEGIAN.jobs, ...ALIGNERR_PYTHON.jobs] });
  it("keeps one lead per role although Alignerr lists it once per country", () => {
    assert.deepEqual(leads.map((l) => l.external_id), ["norwegian-language-expert", "principal-python-engineer-ml-infrastructure", "finance-python-expert-ai-model-reviewer"]);
    assert.equal(leads[0].url, "https://www.alignerr.com/jobs/e2299926-b11b-4cf3-a69f-a0b6445a25e8");
    assert.equal(leads[0].pay_text, "$40-120/hr");
  });
  it("rates the Norwegian and Python roles high and the finance one low", () => {
    assert.deepEqual(leads.map((l) => l.fit), [9, 9, 3]);
    assert.equal(leads[0].fit_note, "Norwegian language, remote.");
    assert.equal(leads[2].fit_note, "Needs a finance background.");
  });
});

describe("source suitability regressions", () => {
  it("prefers a generic Alignerr variant over a foreign landing page in either order", () => {
    const foreign = ALIGNERR_PYTHON.jobs[0];
    const generic = ALIGNERR_PYTHON.jobs[2];
    for (const jobs of [[foreign, generic], [generic, foreign]]) {
      const [lead] = parseAlignerr({ jobs });
      assert.equal(lead.fit, 9);
      assert.ok(lead.url.endsWith(generic.id));
    }
    assert.equal(parseAlignerr({ jobs: [foreign] })[0].fit, 1);
  });
  it("does not confuse talent pools, Mac-only roles or executive consulting with ready work", () => {
    for (const title of ["Data Scientist Talent Network", "Application Users - PyCharm on macOS - Code", "Generalist (Must own MacBook)"]) {
      assert.ok(leadFit({ kind: "labeling", text: title + " | Software Engineering", remote: true }).fit < 6, title);
    }
    assert.equal(leadFit({ kind: "consulting", text: "Software and data systems", role: "Fungerende avdelingsdirektør", place: "Oslo", onsite: true }).fit, 3);
  });
  it("does not turn unknown study eligibility into actionable fit", () => {
    for (const title of ["Feminine-care products", "Healthcare study", "ChatGPT user research", "Python developers research"]) {
      const fit = leadFit({ kind: "study", text: title, remote: true });
      assert.ok(fit.fit < 6, title);
      assert.match(fit.fit_note, /eligibility unverified/);
    }
  });
  it("uses restrictions in otherwise-relevant Mercor descriptions", () => {
    const listings = [{ ...MERCOR.listings[0], description: "Only residents of the United States may apply." }];
    assert.equal(parseMercor({ listings })[0].fit, 1);
  });
  it("reads Mercor application closures and excludes explicit full-time or hardware-only descriptions", () => {
    const base = { ...MERCOR.listings[0], title: "Software Engineering Expert", listingDomain: "Software Engineering" };
    const [closed] = parseMercor({ listings: [{ ...base, description: "Applications close Friday, October 16, 2026 at 12:00 p.m. Pacific." }] });
    assert.equal(closed.deadline, "2026-10-16");
    for (const description of ["This is a standing listing, not a specific job opening", "This is a full-time engagement", "You must integrate complex physical products", "Needs database-engine internals experience"]) {
      assert.ok(parseMercor({ listings: [{ ...base, description }] })[0].fit < 6);
    }
  });
  it("keeps required physical attendance outside Oslo ineligible even with home-office wording", () => {
    const html = konsPage({ ...KONS_POSTING, title: "Python-utvikler", description: "API integration", jobLocation: { address: { addressLocality: "Trondheim; hybrid med fysisk oppmøte og hjemmekontor" } } });
    assert.equal(parseKonsAssignment(html, "a02Ts00001IMHKJIA5").fit, 2);
  });
  it("withdraws a bot-funded bounty when a later bot comment cancels it", () => {
    const issue = parseGithubSearch({ items: [{ ...GH_743, comments: 3 }] })[0];
    assert.equal(parseGithubBounty(issue, [...COMMENTS_743, { user: { login: "algora-pbc[bot]" }, body: "This bounty has been cancelled." }]), null);
  });
});

describe("parseUserInterviews", () => {
  const leads = byId(parseUserInterviews(USER_INTERVIEWS));
  it("reads pay, duration, Oslo deadline and the apply link", () => {
    const s = leads["457819"];
    assert.equal(s.source, "userinterviews");
    assert.equal(s.kind, "study");
    assert.equal(s.url, "https://www.userinterviews.com/projects/ZQx3uMZ4dg/apply");
    assert.equal(s.pay_text, "$10.00 via choice of dozens of digital gift cards · 10 minutes");
    assert.equal(Math.round(s.hours * 60), 10);
    assert.equal(s.deadline, "2026-10-17"); // 19:00 Central on the 16th is 02:00 in Oslo on the 17th
    assert.deepEqual([s.fit, s.fit_note], [5, "Online study, Norway and participant eligibility unverified."]);
  });
  it("skips in-person, local and other-country studies", () => {
    assert.deepEqual([leads["457753"].fit, leads["457753"].fit_note], [1, "In person in Vancouver, WA."]);
    assert.deepEqual([leads["457735"].fit, leads["457735"].fit_note], [1, "Restricted to Mexico."]);
    assert.deepEqual([leads["457691"].fit, leads["457691"].fit_note], [1, "In person."]);
  });
  it("rates studies for an audience he is not in low, and tech audiences up", () => {
    assert.deepEqual([leads["457575"].fit, leads["457575"].fit_note], [3, "Aimed at moms."]);
    assert.equal(leads["457319"].fit, 5);
    assert.match(leads["457319"].fit_note, /eligibility unverified/);
  });
});

describe("GitHub bounties", () => {
  const issues = parseGithubSearch(GITHUB_SEARCH);
  const issue = (n) => issues.find((i) => i.number === n);
  it("reads candidate issues and skips rewarded ones", () => {
    assert.deepEqual(issues.map((i) => i.number), [65, 1, 2850, 743]);
    assert.equal(issue(743).repo, "SecureBananaLabs/bug-bounty");
    const rewarded = { items: [{ ...GH_743, labels: [{ name: "💎 Bounty" }, { name: "💰 Rewarded" }] }] };
    assert.deepEqual(parseGithubSearch(rewarded), []);
  });
  it("needs Algora's bot comment or a maintainer's /bounty $N: the label alone is dropped", () => {
    assert.equal(parseGithubBounty(issue(65), COMMENTS_65), null); // owner's title says $450, no bot, no command
    assert.equal(parseGithubBounty(issue(2850), COMMENTS_2850), null); // "/bounty 80" from a stranger
    const tine = parseGithubBounty(issue(1), []);
    assert.equal(tine.pay_text, "$50 bounty");
    assert.ok(tine.fit < 6, "an unescrowed command on a crowded issue is not worth storing");
  });
  it("reads the amount from the bot's first line and marks a crowd low", () => {
    const crowded = parseGithubBounty(issue(743), COMMENTS_743);
    assert.equal(crowded.pay_text, "$700 bounty");
    assert.equal(crowded.title, "SecureBananaLabs/bug-bounty#743: Low Handing Fruit Automation");
    assert.deepEqual([crowded.fit, crowded.fit_note], [2, "1447 comments already, crowded."]);
    const fresh = parseGithubBounty({ ...issue(743), comments: 2 }, COMMENTS_743);
    assert.deepEqual([fresh.fit, fresh.fit_note], [9, "Algora bounty, Python and automation."]);
  });
});

describe("Kons", () => {
  it("lists open assignments newest first from the sitemap priority", () => {
    assert.deepEqual(parseKonsSitemap(KONS_SITEMAP, NOW).map((e) => e.id), ["a02Ts00001IMHKJIA5", "a02Ts00001IKJmnIAH"]);
  });
  it("falls back to recent changes when no entry is marked open", () => {
    const flat = KONS_SITEMAP.replaceAll("<priority>0.7</priority>", "<priority>0.5</priority>");
    assert.deepEqual(parseKonsSitemap(flat, NOW).map((e) => e.id), ["a02Ts00001H6UacIAF", "a02Ts00001IMHKJIA5", "a02Ts00001IKJmnIAH", "a02Ts00001Hi9CZIAZ"]);
  });
  it("reads an assignment page's structured data", () => {
    const l = parseKonsAssignment(KONS_PAGE, "a02Ts00001IMHKJIA5");
    assert.equal(l.title, "Delprosjektleder logistikk til FMA Luftkapasiteter – Forsvarsmateriell");
    assert.equal(l.url, "https://kons.no/assignment/a02Ts00001IMHKJIA5");
    assert.equal(l.deadline, "2026-10-21"); // "Kandidatfrist: 21. oktober" stored as 22:00Z the day before
    assert.equal(l.kind, "consulting");
    assert.equal(l.fit, 1);
    assert.equal(l.fit_note, "Outside his field, needs security clearance, on site in Kjeller Base – fysisk tilstedeværelse….");
    assert.equal(parseKonsAssignment("<html>no data</html>", "a02Ts00001IMHKJIA5"), null);
    assert.equal(parseKonsAssignment(KONS_PAGE, "../../etc"), null);
  });
});

describe("parseFinn", () => {
  it("reads project jobs and rates on-site work outside Oslo low", () => {
    const leads = parseFinn(FINN);
    assert.deepEqual(leads.map((l) => l.external_id), ["478110780", "478001687", "478618047"]);
    assert.equal(leads[0].title, "Software engineer – Eccera Professionals AS");
    assert.equal(leads[0].url, "https://www.finn.no/job/ad/478110780");
    assert.equal(leads[0].deadline, "2026-10-16");
    assert.deepEqual([leads[0].fit, leads[0].fit_note], [2, "On site in Trondheim."]);
    assert.equal(leads[2].fit_note, "Outside his field, on site in Oslo - Ullern.");
    assert.equal(parseFinn({ docs: [...FINN.docs, FINN.docs[0]] }).length, 3, "the same ad from two searches is one lead");
  });
});

// ---- Fit rules ----
describe("leadFit", () => {
  it("rates a Norwegian expert role high", () => {
    const f = leadFit({ kind: "labeling", text: "Norwegian Language Expert | LANGUAGE", place: "Remote", remote: true });
    assert.equal(f.fit, 9);
    assert.equal(f.fit_note, "Norwegian language, remote.");
    assert.equal(leadFit({ kind: "labeling", text: "Russian Language Expert", remote: true }).fit, 9);
  });
  it("skips a US-only study", () => {
    assert.deepEqual(leadFit({ kind: "study", text: "Get paid to support Wellness Research (US Only)", remote: true }), { fit: 1, fit_note: "Restricted to the US." });
    assert.equal(leadFit({ kind: "study", text: "Quick survey for U.S. residents", remote: true }).fit, 1);
    assert.equal(leadFit({ kind: "labeling", text: "Program Lead", place: "Remote — United States", remote: true }).fit, 1);
  });
  it("rates a medical credential role low whatever else it mentions", () => {
    assert.deepEqual(leadFit({ kind: "labeling", text: "Clinical Mental Health Expert — AI Conversation Evaluation | Medicine", remote: true }), { fit: 2, fit_note: "Needs a medical credential." });
    assert.equal(leadFit({ kind: "labeling", text: "Legal Expert — Civil Litigator | Law", remote: true }).fit, 2);
  });
  it("closes roles in another language however well the rest matches", () => {
    assert.deepEqual(leadFit({ kind: "labeling", text: "AI Safety Experts — English & Danish | Data Analysis", remote: true }), { fit: 3, fit_note: "Needs Danish." });
  });
  it("counts skills up to +4 and keeps Oslo consulting, not on-site work elsewhere", () => {
    const oslo = leadFit({ kind: "consulting", text: "Python-utvikler, integrasjoner mot EHF og Peppol", place: "Oslo", onsite: true });
    assert.equal(oslo.fit, 8);
    assert.equal(oslo.fit_note, "Python and automation, software and coding, on site in Oslo.");
    assert.deepEqual(leadFit({ kind: "consulting", text: "Python-utvikler", place: "Bergen", onsite: true }), { fit: 2, fit_note: "On site in Bergen." });
    assert.equal(leadFit({ kind: "consulting", text: "Senior Python-utvikler | sikkerhetsklarering til HEMMELIG", role: "Senior Python-utvikler", place: "Oslo", onsite: true }).fit, 5);
  });
  it("matches whole words next to æ, ø and å", () => {
    assert.equal(leadFit({ kind: "consulting", text: "Dataingeniør", place: "Lillestrøm", onsite: true }).fit, 6);
    assert.equal(leadFit({ kind: "labeling", text: "Mdma researcher", remote: true }).fit, 5, "md inside a word is not a medical title");
  });
});

// ---- collectLeads against real SQL ----

// D1-shaped adapter: prepare().bind().all()/first()/run() and batch(), as in
// functions/api/cockpit.test.mjs.
function makeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const returnsRows = (sql) => /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
  const statement = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async all() { return { results: db.prepare(sql).all(...args), success: true, meta: {} }; },
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async run() {
        const r = db.prepare(sql).run(...args);
        return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      exec() { return returnsRows(sql) ? s.all() : s.run(); },
    };
    return s;
  };
  return {
    prepare: statement,
    async batch(stmts) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const st of stmts) out.push(await st.exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    sql: db,
  };
}
const rows = (DB, sql, ...args) => DB.sql.prepare(sql).all(...args).map((r) => ({ ...r })); // node:sqlite rows have no prototype
const lastRun = (DB) => rows(DB, "SELECT * FROM agent_runs ORDER BY id DESC LIMIT 1")[0];

// Routes fetch by URL prefix; a number answers with that HTTP status, an
// Error rejects. Every request is recorded with its headers.
async function withFetch(routes, fn) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: init.headers || {} });
    const hit = routes.find(([prefix]) => u.startsWith(prefix));
    if (!hit) throw new Error(`unexpected fetch ${u}`);
    const reply = typeof hit[1] === "function" ? hit[1](u) : hit[1];
    if (reply instanceof Error) throw reply;
    if (typeof reply === "number") return new Response("{}", { status: reply });
    return new Response(typeof reply === "string" ? reply : JSON.stringify(reply), { status: 200 });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = orig;
  }
}
// Synthetic detail shape paired with the trimmed real search responses.
const alignerrDetail = (job) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { job } } })}</script>`;
const alignerrPageFor = (url) => {
  const id = url.split("/").pop();
  const x = [...ALIGNERR_NORWEGIAN.jobs, ...ALIGNERR_PYTHON.jobs].find((j) => j.id === id);
  return alignerrDetail({ id, name: x.title, shortDescription: x.description, location: "Norway", countryCode: "NO", isActive: true });
};
const ALIGNERR_ROUTES = [
  ["https://www.alignerr.com/jobs/", alignerrPageFor],
  ["https://www.alignerr.com/api/jobs?limit=60&offset=0&search=norwegian", ALIGNERR_NORWEGIAN],
  ["https://www.alignerr.com/api/jobs?limit=60&offset=0&search=russian", { jobs: [], total: 0, offset: 0, limit: 60 }],
  ["https://www.alignerr.com/api/jobs?limit=60&offset=0&search=python", ALIGNERR_PYTHON],
];

describe("collectLeads", () => {
  it("stores good leads, logs one run row, and one failing source does not stop the others", async () => {
    const DB = makeD1();
    const r = await withFetch([["https://aws.api.mercor.com/", 503], ...ALIGNERR_ROUTES], () =>
      collectLeads({ DB }, "manual", ["mercor", "alignerr"], { now: NOW }));
    assert.equal(r.status, "ok");
    const stored = rows(DB, "SELECT source, external_id, kind, fit, status FROM leads ORDER BY external_id");
    assert.deepEqual(stored.map((l) => l.external_id), ["norwegian-language-expert", "principal-python-engineer-ml-infrastructure"]);
    assert.ok(stored.every((l) => l.source === "alignerr" && l.kind === "labeling" && l.fit >= 6 && l.status === "new"));
    const run = lastRun(DB);
    assert.equal(run.agent, "leads-v1");
    assert.equal(run.trigger, "manual");
    assert.equal(run.status, "ok");
    assert.equal(run.error, "mercor:fail:HTTP_503 alignerr:ok:2 seen:mercor=0,alignerr=5");
    assert.equal(run.signals_seen, 5); // alignerr listings fetched: 2 + 0 + 3
    assert.equal(run.added, 2);
    assert.equal(run.updated, 0);
    assert.ok(run.finished_at, "the run row is closed");
  });

  it("refreshes leads it already has without touching a human's status or notes", async () => {
    const DB = makeD1();
    const once = () => withFetch(ALIGNERR_ROUTES, () => collectLeads({ DB }, "cron", ["alignerr"], { now: NOW }));
    await once();
    DB.sql.prepare("UPDATE leads SET status = 'applied', notes = 'sent CV' WHERE external_id = 'norwegian-language-expert'").run();
    await once();
    const run = lastRun(DB);
    assert.deepEqual([run.trigger, run.added, run.updated], ["cron", 0, 2]);
    assert.deepEqual(rows(DB, "SELECT status, notes FROM leads WHERE external_id = 'norwegian-language-expert'"), [{ status: "applied", notes: "sent CV" }]);
  });

  it("expires a source's unseen or past-deadline new leads only when that source answered", async () => {
    const DB = makeD1();
    const old = "strftime('%Y-%m-%dT%H:%M:%SZ','now','-20 days')";
    const recent = "strftime('%Y-%m-%dT%H:%M:%SZ','now','-3 days')";
    DB.sql.exec(`INSERT INTO leads (source, external_id, title, status, seen_at, deadline) VALUES
      ('alignerr', 'gone-role', 'Gone role', 'new', ${old}, ''),
      ('alignerr', 'applied-role', 'Applied role', 'applied', ${old}, ''),
      ('alignerr', 'recent-role', 'Recent role', 'new', ${recent}, '2026-10-16'),
      ('alignerr', 'closed-role', 'Closed role', 'new', ${recent}, '2026-10-15'),
      ('mercor', 'list_old', 'Old Mercor role', 'new', ${old}, '')`);
    await withFetch([["https://aws.api.mercor.com/", new Error("offline")], ...ALIGNERR_ROUTES], () =>
      collectLeads({ DB }, "manual", ["mercor", "alignerr"], { now: NOW }));
    const status = Object.fromEntries(rows(DB, "SELECT external_id, status FROM leads").map((l) => [l.external_id, l.status]));
    assert.equal(status["gone-role"], "expired");
    assert.equal(status["closed-role"], "expired", "its deadline passed yesterday");
    assert.equal(status["applied-role"], "applied", "a human's status never expires");
    assert.equal(status["recent-role"], "new", "a deadline today is still open");
    assert.equal(status.list_old, "new", "mercor failed this run, so its leads stay");
    assert.equal(lastRun(DB).error, "mercor:fail:network alignerr:ok:2 expired:2 seen:mercor=0,alignerr=5");
  });

  it("says nothing was written when the write batch fails", async () => {
    const DB = makeD1();
    DB.sql.exec("DROP TABLE leads"); // a database the schema never reached
    const r = await withFetch(ALIGNERR_ROUTES, () => collectLeads({ DB }, "cron", ["alignerr"], { now: NOW }));
    assert.equal(r.status, "error");
    assert.match(lastRun(DB).error, /^alignerr:ok:2 crash:nothing written \(.*no such table: leads/);
  });

  it("keeps at most 30 leads per source, best paid first", async () => {
    const DB = makeD1();
    const listings = Array.from({ length: 40 }, (_, i) => ({ ...MERCOR.listings[0], listingId: `list_norwegian_${String(i).padStart(2, "0")}`, rateMin: 40 + i, rateMax: 40 + i }));
    const r = await withFetch([["https://aws.api.mercor.com/", { listings }]], () => collectLeads({ DB }, "cron", ["mercor"], { now: NOW }));
    assert.equal(MAX_PER_SOURCE, 30);
    assert.deepEqual([r.added, r.seen], [30, 40]);
    assert.deepEqual(rows(DB, "SELECT MIN(hourly_usd) AS lo, MAX(hourly_usd) AS hi, COUNT(*) AS n FROM leads"), [{ lo: 50, hi: 79, n: 30 }]);
    assert.equal(lastRun(DB).error, "mercor:ok:30 seen:mercor=40");
  });

  it("drops suitable leads whose deadline has passed", async () => {
    const DB = makeD1();
    await withFetch([["https://kons.no/sitemap.xml", KONS_SITEMAP], ["https://kons.no/assignment/", KONS_PAGE_OSLO]], () =>
      collectLeads({ DB }, "manual", ["kons"], { now: Date.parse("2026-10-29T12:00:00Z") }));
    assert.deepEqual(rows(DB, "SELECT external_id FROM leads"), []);
  });

  it("rechecks stored GitHub terms and drops a label without money behind it", async () => {
    const DB = makeD1();
    // A previously stored issue must have its current terms rechecked.
    DB.sql.prepare("INSERT INTO leads (source, kind, external_id, title, url, status, seen_at) VALUES ('github-bounty', 'bounty', ?, 'old', ?, 'new', '2026-09-01T00:00:00Z')")
      .run(GITHUB_SEARCH.items[1].html_url, GITHUB_SEARCH.items[1].html_url);
    const search = clone(GITHUB_SEARCH);
    search.items[3].comments = 2; // #743 as it looked when new, before the crowd
    const api = "https://api.github.com/repos/";
    const r = await withFetch([
      ["https://api.github.com/search/issues?", search],
      [`${api}SecureBananaLabs/bug-bounty/issues/743/comments`, COMMENTS_743],
      [`${api}tine1117/oss-hunter-livefire/issues/1/comments`, []],
      [`${api}oll4com/spaceapp/issues/65/comments`, COMMENTS_65],
      [`${api}SecureBananaLabs/bug-bounty/issues/2850/comments`, COMMENTS_2850],
    ], async (calls) => {
      const out = await collectLeads({ DB, GITHUB_TOKEN: "test-token" }, "cron", ["github"], { now: NOW });
      assert.ok(calls.some((c) => c.url.includes("tine1117")), "a stored issue must be rechecked");
      assert.ok(calls.filter((c) => c.url.includes("/comments")).every((c) => c.url.includes("per_page=100")));
      assert.ok(calls.every((c) => c.headers.authorization === "Bearer test-token" && /lead-collector/.test(c.headers["user-agent"])));
      return out;
    });
    const stored = rows(DB, "SELECT external_id, pay_usd, fit, seen_at FROM leads ORDER BY external_id");
    assert.deepEqual(stored.map((l) => l.external_id), [GH_743.html_url, GITHUB_SEARCH.items[1].html_url]);
    assert.equal(stored[0].pay_usd, 700);
    assert.ok(stored[1].seen_at > "2026-10-01", "the stored issue's seen_at is refreshed");
    assert.ok(stored[1].fit < 6, "stored unsuitable terms must stop ranking");
    assert.deepEqual([r.added, r.updated], [1, 1]);
    assert.equal(lastRun(DB).error, "github:ok:1 seen:github=4");
  });

  it("names a GitHub rate limit and still finishes the run", async () => {
    const DB = makeD1();
    await withFetch([["https://api.github.com/", 403], ["https://www.userinterviews.com/", USER_INTERVIEWS]], () =>
      collectLeads({ DB }, "cron", ["github", "userinterviews"], { now: NOW }));
    const run = lastRun(DB);
    assert.equal(run.status, "ok");
    assert.match(run.error, /^github:fail:HTTP_403 userinterviews:ok:0 seen:github=0,userinterviews=6$/);
  });

  it("rechecks stored Kons pages, at most 10 a run", async () => {
    const DB = makeD1();
    const ids = Array.from({ length: 13 }, (_, i) => `a02Ts00001TEST${String(i).padStart(2, "0")}A`);
    const sitemap = `<urlset>${ids.map((id, i) => `<url><loc>https://www.kons.no/assignment/${id}</loc><lastmod>2026-10-${String(15 - i).padStart(2, "0")}T10:00:00.000Z</lastmod><priority>0.7</priority></url>`).join("")}</urlset>`;
    DB.sql.prepare("INSERT INTO leads (source, kind, external_id, title, seen_at) VALUES ('kons', 'consulting', ?, 'known', '2026-10-01T00:00:00Z')").run(ids[0]);
    await withFetch([
      ["https://kons.no/sitemap.xml", sitemap],
      [`https://kons.no/assignment/${ids[1]}`, KONS_PAGE_OSLO],
      ["https://kons.no/assignment/", KONS_PAGE],
    ], async (calls) => {
      await collectLeads({ DB }, "cron", ["kons"], { now: NOW });
      const pages = calls.filter((c) => c.url.includes("/assignment/")).map((c) => c.url.split("/").pop());
      assert.deepEqual(pages, ids.slice(0, 10), "newest first, stored terms rechecked, ten at most");
    });
    const stored = rows(DB, "SELECT external_id, title, fit, deadline FROM leads WHERE title != 'known'");
    assert.deepEqual(stored, [{ external_id: ids[1], title: "Integrasjonsutvikler til EHF og Peppol – Statens innkrevingssentral", fit: 8, deadline: "2026-10-28" }]);
    assert.equal(lastRun(DB).error, "kons:ok:1 seen:kons=13");
  });

  it("skips a source when the pass's fetch budget is spent before it starts", async () => {
    const DB = makeD1();
    await withFetch([["https://aws.api.mercor.com/", MERCOR], ["https://kons.no/", KONS_SITEMAP]], () =>
      collectLeads({ DB }, "manual", ["mercor", "kons"], { now: NOW, maxFetches: 1 }));
    assert.match(lastRun(DB).error, /^mercor:ok:\d+ kons:skipped seen:mercor=8,kons=0$/);
  });

  it("expires old leads from sources outside LEAD_SOURCES even when all collectors fail, while keeping fresh, applied and failed-collector leads", async () => {
    const DB = makeD1();
    const old = "strftime('%Y-%m-%dT%H:%M:%SZ','now','-20 days')";
    const recent = "strftime('%Y-%m-%dT%H:%M:%SZ','now','-3 days')";
    DB.sql.exec(`INSERT INTO leads (source, external_id, title, status, seen_at, deadline) VALUES
      ('dataannotation', 'da-old', 'Old unseen push lead', 'new', ${old}, ''),
      ('braintrust', 'bt-deadline', 'Past deadline push lead', 'new', ${recent}, '2026-10-15'),
      ('demand-watch', 'dw-fresh', 'Fresh push lead', 'new', ${recent}, '2026-10-20'),
      ('brainville', 'bv-applied', 'Applied old push lead', 'applied', ${old}, ''),
      ('mercor', 'list_failed_old', 'Old Mercor lead', 'new', ${old}, ''),
      ('github-bounty', 'gh-failed-old', 'Old GitHub lead', 'new', ${old}, '')`);
    const r = await withFetch([["https://aws.api.mercor.com/", 503], ["https://api.github.com/", 503]], () =>
      collectLeads({ DB }, "cron", ["mercor", "github"], { now: NOW }));
    assert.equal(r.status, "error");
    assert.equal(r.expired, 2);
    const status = Object.fromEntries(rows(DB, "SELECT external_id, status FROM leads").map((l) => [l.external_id, l.status]));
    assert.equal(status["da-old"], "expired", "unseen uncollected lead must expire");
    assert.equal(status["bt-deadline"], "expired", "past-deadline uncollected lead must expire");
    assert.equal(status["dw-fresh"], "new", "fresh uncollected lead must stay new");
    assert.equal(status["bv-applied"], "applied", "applied uncollected lead must never expire");
    assert.equal(status.list_failed_old, "new", "failed collector lead must stay new");
    assert.equal(status["gh-failed-old"], "new", "failed github-bounty lead must stay new");
    assert.ok(lastRun(DB).error.includes("expired:2"), `run log must count expired uncollected leads: ${lastRun(DB).error}`);
  });

  it("finishes in error when every source fails, and throws only when no run row can open", async () => {
    const DB = makeD1();
    const r = await withFetch([["https://aws.api.mercor.com/", 500]], () => collectLeads({ DB }, "cron", ["mercor"], { now: NOW }));
    assert.equal(r.status, "error");
    assert.deepEqual([lastRun(DB).status, lastRun(DB).error], ["error", "mercor:fail:HTTP_500 seen:mercor=0"]);
    const dead = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 down"); }, run: async () => { throw new Error("D1 down"); } }) }) };
    await assert.rejects(() => collectLeads({ DB: dead }, "cron", ["mercor"]), /D1 down/);
  });
});

describe("collector reliability regressions", () => {
  it("checks the real Alignerr country fields instead of trusting the Remote search card", () => {
    const candidate = parseAlignerr(ALIGNERR_NORWEGIAN)[0];
    const job = { id: ALIGNERR_NORWEGIAN.jobs[0].id, name: candidate.title, location: "Norway", countryCode: null, isActive: true };
    assert.equal(parseAlignerrDetail(alignerrDetail(job), candidate).fit, 9);
    const abroad = parseAlignerrDetail(alignerrDetail({ ...job, location: "United States", countryCode: "US" }), candidate);
    assert.equal(abroad.fit, 4);
    assert.match(abroad.fit_note, /Norway eligibility unverified/);
    assert.equal(parseAlignerrDetail(alignerrDetail({ ...job, isActive: false }), candidate).fit, 1);
    assert.equal(parseAlignerrDetail("<html>unknown</html>", candidate), null);
  });
  it("records bad-shape HTTP 200 responses as a failure, not an empty feed", async () => {
    const DB = makeD1();
    const r = await withFetch([["https://aws.api.mercor.com/", { error: "service unavailable" }]], () => collectLeads({ DB }, "cron", ["mercor"], { now: NOW }));
    assert.equal(r.status, "error");
    assert.match(lastRun(DB).error, /mercor:fail:bad_shape/);
    assert.equal(r.source_stats[0].status, "fail");
  });
  it("records partial multi-query coverage and avoids expiring stale rows during partial coverage", async () => {
    const DB = makeD1();
    DB.sql.exec("INSERT INTO leads (source, external_id, title, seen_at) VALUES ('alignerr', 'outside-current-page', 'previous role', '2025-01-01T00:00:00Z')");
    const r = await withFetch([["https://www.alignerr.com/api/jobs?limit=60&offset=0&search=norwegian", ALIGNERR_NORWEGIAN], ["https://www.alignerr.com/jobs/", alignerrPageFor], ["https://www.alignerr.com/", 503]], () => collectLeads({ DB }, "cron", ["alignerr"], { now: NOW }));
    assert.equal(r.status, "ok");
    assert.match(lastRun(DB).error, /alignerr:partial:1 alignerr:reason:HTTP_503/);
    assert.equal(rows(DB, "SELECT status FROM leads WHERE external_id = 'outside-current-page'")[0].status, "new");
    assert.deepEqual(r.source_stats[0], { source: "alignerr", status: "partial", seen: 2, kept: 1, filtered: 0, detail_failures: 0, error: "HTTP_503" });
  });
  it("downgrades existing study matches while preserving a human's notes and applied status", async () => {
    const DB = makeD1();
    DB.sql.exec("INSERT INTO leads (source, kind, external_id, title, fit, status, notes) VALUES ('userinterviews', 'study', '457319', 'old', 9, 'applied', 'Keep this note')");
    const r = await withFetch([["https://www.userinterviews.com/", USER_INTERVIEWS]], () => collectLeads({ DB }, "cron", ["userinterviews"], { now: NOW }));
    assert.equal(r.added, 0);
    assert.equal(r.updated, 1);
    const [lead] = rows(DB, "SELECT fit, fit_note, status, notes FROM leads");
    assert.equal(lead.fit, 5);
    assert.match(lead.fit_note, /eligibility unverified/);
    assert.equal(lead.status, "applied");
    assert.equal(lead.notes, "Keep this note");
    assert.match(lastRun(DB).error, /userinterviews:ok:0 seen:userinterviews=6/);
  });
  it("preserves human-confirmed study eligibility on routine refresh but still applies explicit exclusions", async () => {
    const DB = makeD1();
    DB.sql.exec("INSERT INTO leads (source, kind, external_id, title, fit, fit_note, status, notes) VALUES ('userinterviews', 'study', '457319', 'confirmed study', 8, 'I checked the screener', 'new', '[eligibility:confirmed]')");
    const refresh = (json) => withFetch([["https://www.userinterviews.com/", json]], () => collectLeads({ DB }, "cron", ["userinterviews"], { now: NOW }));
    await refresh(USER_INTERVIEWS);
    assert.deepEqual(rows(DB, "SELECT fit, fit_note, pay_usd FROM leads"), [{ fit: 8, fit_note: "I checked the screener", pay_usd: 100 }]);
    const changed = clone(USER_INTERVIEWS);
    changed.data.find((d) => d.id === "457319").attributes.publicTitle = "Online study (US Only)";
    await refresh(changed);
    assert.equal(rows(DB, "SELECT fit FROM leads")[0].fit, 1);
  });
  it("rechecks all bounded comments and removes revoked stored bounty fit", async () => {
    const DB = makeD1();
    const item = { ...GH_743, comments: 12 };
    DB.sql.prepare("INSERT INTO leads (source, kind, external_id, title, fit, pay_usd) VALUES ('github-bounty', 'bounty', ?, 'old funded bounty', 9, 700)").run(item.html_url);
    const comments = [...COMMENTS_743, ...Array.from({ length: 9 }, () => ({ user: { login: 'someone' }, body: 'discussion' })), { user: { login: "algora-pbc[bot]" }, body: "This bounty has been removed." }];
    await withFetch([["https://api.github.com/search/", { items: [item] }], ["https://api.github.com/repos/", comments]], async (calls) => {
      await collectLeads({ DB }, "cron", ["github"], { now: NOW });
      assert.ok(calls.some((c) => c.url.endsWith("comments?per_page=100")));
    });
    const [lead] = rows(DB, "SELECT fit, fit_note, pay_usd FROM leads");
    assert.equal(lead.fit, 1);
    assert.equal(lead.pay_usd, 0);
    assert.match(lead.fit_note, /No active platform bounty/);
  });
});

// ---- Cron routing ----
const HOST_OF = { mercor: "aws.api.mercor.com", alignerr: "www.alignerr.com", userinterviews: "www.userinterviews.com", github: "api.github.com", kons: "kons.no", finn: "www.finn.no" };

describe("scheduled() routing by cron", () => {
  const tick = async (cron, env) => {
    let waited = null;
    await worker.scheduled({ cron }, env, { waitUntil(p) { waited = p; } });
    await waited;
  };
  for (const [cron, group] of Object.entries(CRON_GROUPS)) {
    it(`"${cron}" runs ${group.join(", ")} and nothing else`, async () => {
      const DB = makeD1();
      await withFetch([["https://", 503]], async (calls) => {
        await tick(cron, { DB });
        assert.deepEqual([...new Set(calls.map((c) => new URL(c.url).hostname))].sort(), group.map((s) => HOST_OF[s]).sort());
      });
      const run = lastRun(DB);
      assert.deepEqual([run.agent, run.trigger, run.status], ["leads-v1", "cron", "error"]); // every source answered 503
      assert.deepEqual(run.error.split(" ").filter((m) => !m.startsWith("seen:")).map((m) => m.split(":")[0]), group);
    });
  }
  it("an unknown cron runs nothing and says so", async () => {
    const DB = makeD1();
    const logged = [];
    const orig = console.error;
    console.error = (...a) => { logged.push(a.join(" ")); };
    try {
      await withFetch([], async (calls) => {
        await tick("0 */6 * * *", { DB });
        assert.equal(calls.length, 0);
      });
    } finally {
      console.error = orig;
    }
    assert.ok(logged.some((l) => l.startsWith("cron-unknown")));
    const run = lastRun(DB);
    assert.deepEqual([run.agent, run.status, run.error], ["leads-v1", "error", "cron:unknown:0_*/6_*_*_* nothing ran"]);
    assert.equal(cronSources("__proto__"), null);
  });
  it("POST /run?source= runs that one collector", async () => {
    const DB = makeD1();
    let waited = null;
    await withFetch([["https://kons.no/sitemap.xml", KONS_SITEMAP], ["https://kons.no/assignment/", KONS_PAGE]], async (calls) => {
      const res = await worker.fetch(new Request("http://localhost/run?job=leads&source=kons", { method: "POST", headers: { authorization: "Bearer secret" } }),
        { DB, ADMIN_TOKEN: "secret" }, { waitUntil(p) { waited = p; } });
      assert.equal(res.status, 202);
      await waited;
      assert.ok(calls.length > 0 && calls.every((c) => new URL(c.url).hostname === "kons.no"));
    });
    assert.match(lastRun(DB).error, /^kons:ok:\d+ seen:kons=2$/);
  });
  it("every collector belongs to exactly one cron group, and the deploy pins list the same crons", () => {
    const grouped = Object.values(CRON_GROUPS).flat();
    assert.deepEqual([...grouped].sort(), Object.keys(LEAD_SOURCES).sort());
    const crons = Object.keys(CRON_GROUPS).sort();
    const toml = readFileSync(join(ROOT, "worker/wrangler.toml"), "utf8");
    assert.ok(toml.split(/\r?\n/).includes(`crons = [${crons.map((c) => JSON.stringify(c)).join(", ")}]`), "worker/wrangler.toml lists other crons");
    const manifest = JSON.parse(readFileSync(join(ROOT, "deploy/worker-delivery.json"), "utf8"));
    assert.deepEqual(manifest.cloudflare.crons, crons);
    assert.ok(manifest.build.archive_paths.includes("worker/src/leads.js"), "the delivery archive must carry leads.js");
  });
});

describe("other-profession filter and parity with scripts/push_cockpit.py", () => {
  const parsePyTuple = (src, name) => {
    const start = src.indexOf(`${name} = (`);
    assert.ok(start !== -1, `push_cockpit.py lost ${name}`);
    const end = src.indexOf("\n)", start);
    assert.ok(end !== -1, `push_cockpit.py unclosed ${name}`);
    return [...src.slice(start, end).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };

  it("keeps OWN_WORK_TERMS, OTHER_PROFESSION_TERMS and OTHER_PROFESSION_ALLOW identical to scripts/push_cockpit.py", () => {
    const py = readFileSync(join(ROOT, "scripts/push_cockpit.py"), "utf8");
    assert.deepEqual(OWN_WORK_TERMS, parsePyTuple(py, "OWN_WORK_TERMS"));
    assert.deepEqual(OTHER_PROFESSION_ALLOW, parsePyTuple(py, "OTHER_PROFESSION_ALLOW"));
    assert.deepEqual(OTHER_PROFESSION_TERMS, parsePyTuple(py, "OTHER_PROFESSION_TERMS"));
  });

  const MUST_GO = [
    "Dermatologist - AI Training",
    "Mental Health Clinicians - AI Evaluation",
    "Digital IC Design Engineer, RTL & Verification for AI Training",
    "Crash Testing Engineer – OpenCourant— AI Training (Remote, Freelance)",
    "3D Product Visualization Artist – Blender + CAD - AI Training",
    "Architectural & Interior Visualization Specialist - AI Training",
    "CFD Simulation & Meshing Expert – AI Training & Evaluation",
    "Editorial, Deck & Document Designer - AI Training",
    "QuickBooks Accounting Expert - AI Evaluation",
    "COBOL & Java Migration Expert – AI Training",
    "Small-Business Bookkeeper: AI Agent Evaluation",
    "Small-Business Marketer: AI Agent Evaluation",
    "Salon Front-Desk or Salon Manager: AI Agent Evaluation",
    "Music Production Expert - Norwegian",
    "Music Production Expert - Russian",
    "Australian English Linguistic Expert",
    "AI Software Development Intern, Internship-to-Hire (Remote, Iowa-Based)",
    "Curriculum Developer",
    "Software Engineer Intern",
    "Python Developer Apprentice",
  ];

  const MUST_STAY = [
    "Applied Engineer, Evaluations Role",
    "Environment Engineer: AI Agent Evaluation",
    "Task and Run Engineer: AI Agent Evaluation",
    "Quality Lead: AI Agent Evaluation",
    "Reviewer: AI Agent Evaluation",
    "Legacy Codebase Migration Expert",
    "Open Source Maintainer / Core Contributor – Software Engineer",
    "Senior Product Evaluation Panelist – Enterprise/B2B Software (Pilot)",
    "Application Users - Linux Ubuntu 24.04 Expert - Professionals",
    "Russian Linguistic Expert",
    "Software Engineer – AI Code Evaluation (Part time)",
    "Principal Coding Annotator / LLM Evaluation Engineer",
    "Senior Software Engineer - Python / TypeScript",
    "Data & Analytics Engineer",
    "Norwegian Specialist",
    "Data Scientist",
    "Cocient | Software Engineers, Data Scientists, and experts in finance, medicine, law, science and engineering",
    "Software Engineer, Legal Tech",
    "Data Scientist – Clinical Trials",
    "Python Developer, Real Estate Data",
    "Backend Engineer, Automotive Platform",
    "Full-stack utvikler, helse og medisin (medical)",
  ];

  it("caps every must-go title to fit <= 3 (and non-credential trades to fit 3 with 'Needs another profession.')", () => {
    for (const title of MUST_GO) {
      assert.equal(isOtherProfession(title), true, `isOtherProfession must match: ${title}`);
      const res = leadFit({ kind: "labeling", text: title, role: title, remote: true });
      assert.ok(res.fit <= 3, `${title} got fit ${res.fit} (${res.fit_note})`);
      if (!/clinician|accounting/i.test(title)) {
        assert.deepEqual(res, { fit: 3, fit_note: "Needs another profession." }, title);
      }
    }
  });

  it("keeps every must-stay title untouched and allows software/data/solution architect", () => {
    for (const title of MUST_STAY) {
      assert.equal(isOtherProfession(title), false, `must-stay title falsely rejected: ${title}`);
    }
    assert.equal(leadFit({ kind: "labeling", text: "Applied Engineer, Evaluations Role", remote: true }).fit, 8);
    assert.equal(leadFit({ kind: "labeling", text: "Environment Engineer: AI Agent Evaluation", remote: true }).fit, 7);
    assert.equal(leadFit({ kind: "labeling", text: "Russian Linguistic Expert", remote: true }).fit, 9);
    assert.equal(leadFit({ kind: "labeling", text: "Norwegian Specialist", remote: true }).fit, 9);
    assert.equal(leadFit({ kind: "labeling", text: "Principal Coding Annotator / LLM Evaluation Engineer", remote: true }).fit, 9);
    assert.equal(leadFit({ kind: "labeling", text: "Senior Software Engineer - Python / TypeScript", remote: true }).fit, 9);
    assert.equal(leadFit({ kind: "labeling", text: "Data & Analytics Engineer", remote: true }).fit, 7);
    for (const okTitle of [
      "Software Architect - AI Evaluation",
      "Data Architect",
      "Solution Architect",
      "Data Warehouse Engineer",
      "AI Image and Video Judge: Spot the Flaws, Pick the Winner",
    ]) {
      assert.equal(isOtherProfession(okTitle), false, `${okTitle} must stay in`);
    }
    assert.ok(leadFit({ kind: "labeling", text: "AI Image and Video Judge: Spot the Flaws, Pick the Winner", role: "AI Image and Video Judge: Spot the Flaws, Pick the Winner", remote: true }).fit >= 5);
    for (const otherTrade of [
      "Licensed Architect - AI Training",
      "High School Teacher - AI Evaluation",
      "Executive Chef - AI Training",
      "Licensed Plumber - AI Evaluation",
      "Real Estate Broker - AI Training",
      "Social Worker - AI Evaluation",
      "Account Executive - AI Agent Evaluation",
      "Magistrate - AI Evaluation",
    ]) {
      assert.equal(isOtherProfession(otherTrade), true, `${otherTrade} must be filtered`);
      assert.deepEqual(leadFit({ kind: "labeling", text: otherTrade, role: otherTrade, remote: true }), { fit: 3, fit_note: "Needs another profession." }, otherTrade);
    }
  });
});
