#!/usr/bin/env python3
"""Push the daily income loop's money and leads into the AIMoney cockpit.

    pythonw.exe scripts/push_cockpit.py --in payload.json --out result.json
        [--api https://aimoney.pages.dev] [--dry-run]
        [--payments payment-alert-reader-verification.json] [--local-jobs]

The payload is {"money": [...], "leads": [...]} in the fields the API takes
(normalizeMoney and normalizeLead in worker/src/lib.js). Money goes first
because it matters most: POST /api/money, then POST /api/leads, each in
batches of 50 (--batch-size, at most 200), then GET /api/today. The result
file gets {ok, money, leads, today, report, errors, ...}. The exit code is 1
when a request failed or a money event was refused, so money that should
count never goes missing quietly; refused leads only show in leads.rejected.

--payments adds the Lemon Squeezy sales and refunds the LEVITIN payment
watcher verified, with the amounts copied exactly. --local-jobs adds open
roles from freelance_automation's job files (rules at local_job_leads) and
reads Braintrust directly from its public jobs list so its country rule is
kept. --expire-days N moves the loop's own new leads that no source has shown
for N days to expired, as the worker does for its sources (expire_stale).
--dry-run checks everything and writes what it would send without touching the
cockpit API (with --local-jobs, Braintrust's public list is still read).

The admin token comes from AIMONEY_ADMIN_TOKEN, else from the ADMIN_TOKEN
line of the repo's .dev.vars. It only travels in the Authorization header:
it is never printed or written, and the result is scrubbed of it.
Standard library only, so pythonw can run it without a console window.
"""
from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import http.client
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEV_VARS = ROOT / ".dev.vars"
DEFAULT_API = "https://aimoney.pages.dev"
JOBS_DIR = Path("C:/coding-projects/automation/freelance_automation/data/jobs")
MAX_BATCH = 200      # the API refuses bigger batches
BATCH = 50           # default: well inside the free plan's 10 ms CPU per request
TIMEOUT = 30.0       # seconds per request
MAX_EXPIRE = 100     # expiry PATCHes per run; the rest wait for the next run
RETRY_DELAY = 2.0    # one retry after a network error, a 5xx or a 429: the lead
                     # upsert and the money dedupe make a repeated request harmless

LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")

LEAD_KINDS = ("labeling", "study", "bounty", "consulting", "gig")
MONEY_KINDS = ("income", "refund", "fee", "transfer")
# Only these keys are sent, so a stray mail body in the payload never leaves.
LEAD_FIELDS = ("source", "kind", "external_id", "title", "url", "pay_text",
               "pay_usd", "hourly_usd", "hours", "fit", "fit_note", "deadline")
MONEY_FIELDS = ("source", "kind", "amount_cents", "currency", "occurred_at",
                "evidence", "external_id", "line")


def one_line(v) -> str:
    return re.sub(r"\s+", " ", "" if v is None else str(v)).strip()


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def iso_z(t: dt.datetime) -> str:
    return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_time(v) -> dt.datetime | None:
    """ISO 8601 (2026-10-16, 2026-10-16T09:30:00Z) or a mail Date header.
    A time without a zone is UTC, as in the Workers runtime."""
    s = one_line(v)
    if not s:
        return None
    try:
        t = dt.datetime.fromisoformat(s)
    except ValueError:
        try:
            t = email.utils.parsedate_to_datetime(s)
        except (TypeError, ValueError, IndexError):
            return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=dt.timezone.utc)
    return t.astimezone(dt.timezone.utc)


def read_token(environ=None, dev_vars=None) -> tuple[str, str]:
    """(token, where it came from). The value is never logged."""
    env = os.environ if environ is None else environ
    token = (env.get("AIMONEY_ADMIN_TOKEN") or "").strip()
    if token:
        return token, "AIMONEY_ADMIN_TOKEN"
    path = Path(DEV_VARS if dev_vars is None else dev_vars)
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError:
        return "", "missing"
    for line in text.splitlines():
        m = re.match(r"\s*(?:export\s+)?ADMIN_TOKEN\s*=\s*(.*)$", line)
        if not m:
            continue
        value = m.group(1).strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1].strip()
        else:
            value = re.split(r"\s+#", value, maxsplit=1)[0].strip()
        if value:
            return value, ".dev.vars"
    return "", "missing"


def check_api(api: str) -> str:
    """The base address, or ValueError. The token only goes to https, or to
    plain http on this machine (the tests' fake server)."""
    base = one_line(api).rstrip("/")
    if base.endswith("/api"):
        base = base[:-4]
    parts = urllib.parse.urlsplit(base)
    local = parts.hostname in LOCAL_HOSTS
    if parts.scheme != "https" and not (parts.scheme == "http" and local):
        raise ValueError(f"--api must be an https:// address, got {base or 'nothing'}")
    if not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("--api must be a plain address such as https://aimoney.pages.dev")
    return base


# ---- checks before anything is sent (mirror worker/src/lib.js, a bit stricter) ----

def _number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def check_lead(x):
    """(lead, None, warnings) or (None, error, []). The API files an unknown
    kind as gig and drops a bad deadline, so those only warn."""
    if not isinstance(x, dict):
        return None, "a lead must be a JSON object", []
    lead = {k: x[k] for k in LEAD_FIELDS if x.get(k) not in (None, "")}
    lead["source"] = one_line(lead.get("source")).lower()
    if not lead["source"]:
        return None, "source is required", []
    if not one_line(lead.get("title")):
        return None, "title is required", []
    url = one_line(lead.get("url"))
    if url and not url.lower().startswith("https://"):
        return None, "url must be an https:// link", []
    warnings = [] if url else ["no link"]
    kind = lead.get("kind")
    if kind is not None and kind not in LEAD_KINDS:
        warnings.append(f"kind {kind!r} is not one of {', '.join(LEAD_KINDS)}, so the cockpit files it as gig")
    fit = lead.get("fit")
    if fit is not None and not (_number(fit) and 1 <= fit <= 10):
        warnings.append("fit should be a number from 1 to 10")
    if "deadline" in lead and not re.match(r"\d{4}-\d{2}-\d{2}", str(lead["deadline"])):
        warnings.append("deadline is dropped unless it is YYYY-MM-DD")
    return lead, None, warnings


def check_money(x, now=None):
    """(event, None, warnings) or (None, error, []). Stricter than the API
    where a slip would count wrong money: the currency must be given (the
    API would assume USD), kind must be known and a negative amount needs
    kind refund or fee."""
    if not isinstance(x, dict):
        return None, "a money event must be a JSON object", []
    ev = {k: x[k] for k in MONEY_FIELDS if x.get(k) not in (None, "")}
    source = one_line(ev.get("source")).lower()
    if not source:
        return None, "source is required", []
    if not one_line(ev.get("evidence")):
        return None, "evidence is required: money only counts with a receipt", []
    amount = ev.get("amount_cents")
    if not _number(amount) or (isinstance(amount, float) and not amount.is_integer()):
        return None, "amount_cents must be a whole number of cents (USD 12.50 is 1250)", []
    amount = int(amount)
    if amount == 0:
        return None, "amount_cents must not be 0", []
    if abs(amount) > 50_000_000:
        return None, "amount_cents is too large (cents, not dollars?)", []
    kind = ev.get("kind", "income")
    if kind not in MONEY_KINDS:
        return None, f"kind must be one of {', '.join(MONEY_KINDS)}", []
    if amount < 0 and kind not in ("refund", "fee"):
        return None, "a negative amount needs kind refund or fee", []
    currency = one_line(ev.get("currency")).upper()
    if not re.fullmatch(r"[A-Z]{3}", currency):
        return None, "currency is required as a three-letter code such as USD or NOK", []
    when = parse_time(ev.get("occurred_at"))
    if when is None:
        return None, "occurred_at must be a date such as 2026-10-16 or 2026-10-16T09:30:00Z", []
    if when > (now or utc_now()) + dt.timedelta(minutes=5):
        return None, "occurred_at is in the future", []
    ev.update(source=source, kind=kind, amount_cents=amount, currency=currency, occurred_at=iso_z(when))
    warnings = [] if one_line(ev.get("external_id")) else ["no external_id, so source, timestamp, kind, amount and currency identify a receipt; evidence wording changes do not create another event"]
    return ev, None, warnings


def load_payload(path):
    """({"money": [...], "leads": [...]}, None) or ({}, error)."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return {}, f"payload file not found: {path}"
    except (OSError, ValueError) as e:
        return {}, f"payload file unreadable ({type(e).__name__}): {path}"
    if not isinstance(data, dict):
        return {}, 'the payload must be a JSON object {"money": [...], "leads": [...]}'
    money = data.get("money", data.get("events", []))
    leads = data.get("leads", [])
    if not isinstance(money, list) or not isinstance(leads, list):
        return {}, "money and leads must be lists"
    return {"money": money, "leads": leads}, None


# ---- Lemon Squeezy events from the LEVITIN payment watcher (--payments) ----

def payment_money(path):
    """(events, warnings, error). Each verified sale or refund becomes one
    money event with the watcher's exact amount; the watcher's event_id is
    the dedupe key, so a rerun never counts a sale twice."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as e:
        return [], [], f"payments file unreadable ({type(e).__name__}): {path}"
    state = data.get("state") if isinstance(data, dict) else None
    events = state.get("events") if isinstance(state, dict) else None
    if not isinstance(events, list):
        return [], [], f"payments file has no state.events list: {path}"
    warnings = []
    if data.get("ok") is not True:
        warnings.append("the payment watcher file does not say ok; its events were still used, check the watcher")
    if state.get("existing_verified_sales_summary"):
        warnings.append("the watcher holds a summary of sales from before it started; add those only from their own receipts")
    out = []
    for e in events:
        kind = e.get("kind") if isinstance(e, dict) else None
        if kind not in ("new_live_paid_order", "refund_observed"):
            warnings.append(f"payment event of kind {kind!r} skipped")
            continue
        refund = kind == "refund_observed"
        order = one_line(e.get("order_id"))
        ref = one_line(e.get("dashboard_reference"))
        evidence = (f"Lemon Squeezy order {order} {'refund' if refund else 'sale'}, verified "
                    f"{one_line(e.get('verified_at'))} by the LEVITIN payment watcher" + (f" ({ref})" if ref else ""))
        out.append({
            "source": "lemonsqueezy",
            "kind": "refund" if refund else "income",
            "amount_cents": e.get("amount_minor"),
            "currency": e.get("currency"),
            # the provider's own time beats the watcher's sync time
            "occurred_at": e.get("provider_updated_at") or e.get("verified_at"),
            "evidence": evidence,
            "external_id": one_line(e.get("event_id")) or f"lemonsqueezy:{order}:{'refund' if refund else 'paid'}",
            "line": one_line(e.get("stream_id")),
        })
    return out, warnings, None


# ---- open roles from freelance_automation's job files (--local-jobs) ----
# The worker collects some of these sources itself. The bidding marketplaces
# are left out: the 12 Oct review found Upwork without Connects and
# Freelancer.com and Guru usable by hand only, with mostly tiny fixed prices.
# The other lists are job boards: from those only contract AI-labeling roles
# count, because a permanent job is the job search's business, not side work.
WORKER_SOURCES = {"mercor", "alignerr", "user-interviews", "userinterviews", "github-bounty", "kons", "finn"}
SKIP_SOURCES = {"freelancer", "upwork", "guru"}
CONSULTING_SOURCES = {"cinode", "rightpeoplegroup", "keyman", "verama", "brainville", "witted", "freelancermap", "emagine"}
GIG_SOURCES = {"braintrust", "peopleperhour"}
MAX_AGE = dt.timedelta(days=3)
PER_SOURCE = 25
MAX_JOBS = 120
MIN_GIG_HOURLY = 25  # USD; below this a gig is not worth his hour
MIN_FIXED_PAY = 300  # USD; lowest project or task pay for Braintrust
USD_PER = {"USD": 1.0, "GBP": 1.3, "EUR": 1.15, "NOK": 0.095}  # ranking rates, as in lib.js

BRAINTRUST_API_URL = "https://app.usebraintrust.com/api/jobs/?page=1&page_size=100"
BRAINTRUST_HOST = "app.usebraintrust.com"
BRAINTRUST_PATH = "/api/jobs"
BRAINTRUST_MAX_PAGES = 5
BRAINTRUST_TIMEOUT = 20.0
BRAINTRUST_MAX_BYTES = 3 * 1024 * 1024
BRAINTRUST_MIN_JOBS = 20
BRAINTRUST_MAX_HOURS = 35
BRAINTRUST_UA = "job-list-reader/1.0"
BRAINTRUST_WORLD_CUSTOM = frozenset({"anywhere", "worldwide", "global"})
BRAINTRUST_OTHER_ROLES = frozenset({
    "design",
    "marketing",
    "content creation",
    "finance & accounting",
    "healthcare & medicine",
    "legal",
    "sales",
    "recruitment & hr",
    "project & program management",
})
_BRAINTRUST_PURPOSE = re.compile(
    r"\bai\s+(?:training|annotation|evaluations?|benchmarking|dataset\s+review)\b|\bhuman\s+data\b",
    re.I,
)
_BRAINTRUST_EXTRA_SKILLS = {
    "ai": re.compile(r"\bartificial\s+intelligence\b", re.I),
    "web": re.compile(r"\bnext\.?js\b", re.I),
}

_FULL_TIME = re.compile(r"full[ _-]?time|permanent|unbefristet|festanst|fast stilling|\bfte\b", re.I)
_CONTRACT = re.compile(r"contract|freelanc|part[ _-]?time|hourly|temporary|\bgig\b", re.I)
_SALARY = re.compile(r"/\s*(?:yr|year|annum|mo|month)\b|\bper\s+(?:year|annum|month)\b|\bannual|\byearly\b|\bmonthly\b|\bp\.?a\.?$", re.I)
_HOURLY = re.compile(r"\(hourly\)|/\s*(?:hr|hour|h)\b|\b(?:per|an?)\s+hour\b|\bhourly\b", re.I)
_CODE = re.compile(r"\b(USD|EUR|GBP|NOK|SEK|DKK|CHF|CAD|AUD|NZD|SGD|HKD|INR|PLN|MXN|BRL|ZAR|JPY)\b", re.I)
_SYMBOLS = {"£": "GBP", "€": "EUR", "₹": "INR", "$": "USD"}
_AMOUNT = re.compile(r"(\d{1,3}(?:[,   ]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?([kK])(?![A-Za-z]))?")
_LABELING = re.compile(
    r"annotat|\bai (?:trainer|tutor|training|evaluation|evaluator|reasoning|safety|rater)"
    r"|\b(?:llm|model|code|search|response) (?:evaluat|rater|quality rat)"
    r"|\brater\b|data label|\blabel(?:l)?ing\b|\brlhf\b|red[- ]?team|\bbenchmark\b|\bfor ai\b|prompt (?:writer|engineer)",
    re.I)
_LANG_WORK = re.compile(r"transcri|translat|linguist|language (?:associate|expert|specialist|annotator)|bilingual|locali[sz]ation", re.I)
_MY_LANG = re.compile(r"norwegian|norsk|bokm[aå]l|nynorsk|russian|scandinavian|nordic", re.I)
_OTHER_LANG = re.compile(
    r"\b(?:spanish|dutch|german|french|italian|portuguese|japanese|korean|chinese|mandarin|cantonese|arabic|hindi"
    r"|turkish|polish|swedish|danish|finnish|greek|hebrew|thai|vietnamese|indonesian|tagalog|czech|hungarian"
    r"|romanian|ukrainian)\b", re.I)
_US_ONLY = re.compile(r"\bUSA?\b")  # case-sensitive, so "us" in a sentence does not count
_REGION_LOCK = re.compile(r"\b(?:latam|latin america|north america|canada|india|philippines|brazil|mexico|apac|uk only)\b", re.I)
_REGION_OK = re.compile(r"\b(?:europe|emea|international|global|worldwide|anywhere|norway|nordic|scandinavia)\b", re.I)
_CLEARANCE = re.compile(r"\bsc[ -]?clear|\(sc\b|\bsc/|^sc\b|nppv|\bdv[ -]?clear|security clearance|\bclearance\b", re.I)
_SKILLS = {
    "python": re.compile(r"python|fastapi|django|flask|pandas", re.I),
    "data": re.compile(r"\bdata\b|analytics|analyst|\bbi\b|power ?bi|\bsql\b|\betl\b|dashboard|reporting|statistic", re.I),
    "ai": re.compile(r"\bai\b|\bllm|gen ?ai|machine learning|\bml\b|\bnlp\b|chatbot|\bagent", re.I),
    "automation": re.compile(r"automat|integration|\bapi\b|scrap|selenium|workflow|\brpa\b", re.I),
    "web": re.compile(r"react|javascript|typescript|full[- ]?stack|front[- ]?end|back[- ]?end|node\.?js", re.I),
}
_CODING = re.compile(r"\bcod(?:e|ing|er)\b|software|program|python|\bstem\b|math|engineer", re.I)
_NORWAY = re.compile(r"norw|norge|norsk|oslo|remote", re.I)

# Trades outside software, data, automation and language work. Kept identical
# to OTHER_PROFESSION_ALLOW / OTHER_PROFESSION_TERMS in worker/src/leads.js.
OTHER_PROFESSION_ALLOW = (
    "software architect", "data architect", "solution architect", "solutions architect",
    "cloud architect", "systems architect", "system architect", "enterprise architect",
    "platform architect", "technical architect", "network architect", "application architect",
    "integration architect", "ai architect", "ml architect", "it architect",
)
OTHER_PROFESSION_TERMS = (
    "dermatologist", "dermatology", "physician", "physicians", "doctor", "doctors",
    "nurse", "nurses", "nursing", "clinician", "clinicians", "clinical", "medical",
    "medicine", "mental health", "therapist", "therapists", "therapy", "psychologist",
    "psychologists", "psychiatrist", "psychiatrists", "psychiatry", "pharmacist",
    "pharmacists", "pharmacy", "dentist", "dentists", "dental", "orthodontist",
    "optometrist", "radiologist", "radiology", "oncologist", "oncology", "cardiologist",
    "cardiology", "neurologist", "neurology", "pediatrician", "pediatricians",
    "pediatric", "paediatric", "surgeon", "surgeons", "surgery", "anesthesiologist",
    "gynecologist", "obstetrician", "midwife", "paramedic", "paramedics", "veterinarian",
    "veterinarians", "veterinary", "dietitian", "nutritionist", "physiotherapist",
    "physical therapist", "chiropractor", "pathologist", "urologist", "ophthalmologist",
    "endocrinologist", "podiatrist", "audiologist", "speech pathologist",
    "healthcare provider", "healthcare worker", "healthcare clinician",
    "lege", "sykepleier", "sykepleiere", "tannlege",
    "caregiver", "caregivers", "social worker", "social workers", "childcare",
    "eldercare", "home care", "counselor", "counselors", "counsellor", "counsellors",
    "caseworker", "hospice", "personal care", "foster care",
    "lawyer", "lawyers", "attorney", "attorneys", "paralegal", "paralegals",
    "litigator", "litigation", "legal", "law", "juris doctor", "barrister", "solicitor",
    "notary", "magistrate", "advokat", "jurist", "patent attorney", "patent agent",
    "accounting", "accountant", "accountants", "bookkeeper", "bookkeepers", "bookkeeping",
    "quickbooks", "xero", "cpa", "cfa", "actuary", "actuarial", "auditor", "auditors",
    "tax preparer", "tax specialist", "tax advisor", "tax accountant", "taxation",
    "investment banking", "private equity", "equity research", "wealth management",
    "financial advisor", "financial planner", "mortgage", "underwriter",
    "claims adjuster", "revisor", "regnskapsfører", "regnskap",
    "teacher", "teachers", "teaching", "professor", "professors", "lecturer", "lecturers",
    "kindergarten", "elementary school", "high school", "middle school", "k-12",
    "school counselor", "special education", "curriculum developer", "curriculum designer",
    "classroom", "educator", "educators", "lærer",
    "salon", "barber", "hairstylist", "hairdresser", "esthetician", "aesthetician",
    "cosmetologist", "cosmetology", "makeup artist", "manicurist", "nail technician",
    "massage therapist", "spa manager", "spa therapist", "front-desk", "front desk",
    "receptionist", "concierge", "hotel manager", "housekeeper", "housekeeping",
    "bartender", "barista", "waiter", "waitress", "sommelier", "flight attendant",
    "travel agent", "event planner", "wedding planner", "florist", "frisør",
    "chef", "chefs", "line cook", "prep cook", "sous chef", "head cook", "culinary",
    "baker", "bakery", "pastry", "butcher", "restaurant manager", "restaurant server",
    "restaurant staff", "food service", "catering", "caterer", "kitchen manager",
    "food safety", "food scientist", "kokk",
    "architect", "architectural", "building architecture", "interior architecture",
    "landscape architecture", "interior visualization", "interior design",
    "interior designer", "urban planner", "urban planning", "civil engineer",
    "civil engineering", "structural engineer", "structural engineering",
    "construction", "carpenter", "carpentry", "plumber", "plumbing", "electrician",
    "bricklayer", "masonry", "roofer", "roofing", "welder", "welding", "hvac",
    "machinist", "millwright", "surveyor", "surveying", "real estate", "realtor",
    "property manager", "quantity surveyor", "site superintendent", "tømrer",
    "rørlegger", "elektriker", "snekker", "byggeleder", "bygningsarkitekt",
    "landskapsarkitekt", "interiørarkitekt",
    "mechanic", "mechanics", "mechanical engineer", "mechanical engineering",
    "automotive", "crash testing", "cfd", "meshing", "finite element", "fea",
    "aerospace", "aeronautical", "avionics", "chemical engineer", "chemical engineering",
    "petroleum engineer", "mining engineer", "nuclear engineer", "biomedical engineer",
    "marine engineer", "metallurgy", "metallurgist", "geotechnical", "industrial engineer",
    "manufacturing engineer", "cnc", "robotics hardware", "electromechanical",
    "mechatronics", "mekaniker", "bilmekaniker",
    "ic design", "rtl design", "rtl verification", "rtl & verification", "asic", "fpga",
    "verilog", "systemverilog", "vhdl", "vlsi", "semiconductor", "semiconductors",
    "pcb", "printed circuit", "embedded hardware", "analog design", "mixed-signal",
    "rf engineer", "silicon verification", "microelectronics", "chip design",
    "cobol", "fortran", "mainframe",
    "3d artist", "3d product", "3d modeling", "3d modeler", "3d animation",
    "visualization artist", "visualization specialist", "blender", "cad", "autocad",
    "solidworks", "maya", "cinema 4d", "houdini", "editorial", "document designer",
    "deck designer", "graphic designer", "graphic design", "visual designer",
    "brand designer", "motion designer", "motion graphics", "illustrator",
    "graphic illustration", "book illustration", "animator", "character animation",
    "2d animation", "video editor", "video editing", "videographer", "photographer",
    "photography", "photo editor", "art director", "creative director", "copywriter",
    "copywriting", "journalist", "journalism", "screenwriter", "filmmaker", "film editor",
    "fashion designer", "fashion design", "industrial designer", "packaging designer",
    "instructional designer", "lighting designer", "jewelry designer", "floral designer",
    "presentation designer", "sound designer", "voice actor", "voiceover", "voice-over",
    "music", "music production", "musician", "musicians", "composer", "songwriter",
    "audio engineer", "mixing engineer", "mastering engineer", "music producer",
    "music theory", "vocalist", "singer", "dj", "orchestra", "pianist", "guitarist",
    "violinist", "drummer",
    "salesperson", "sales rep", "sales representative", "sales manager", "sales associate",
    "sales executive", "sales specialist", "account executive", "business development rep",
    "sdr", "bdr", "cold caller", "telemarketer", "marketer", "marketers",
    "digital marketer", "marketing manager", "marketing specialist", "marketing coordinator",
    "content marketer", "growth marketer", "email marketer", "brand manager",
    "social media manager", "seo specialist", "media buyer", "recruiter", "recruiting",
    "talent acquisition", "human resources", "hr manager", "hr generalist",
    "customer support", "customer service", "call center", "retail sales",
    "retail associate", "retail manager", "retail clerk", "cashier", "store manager",
    "merchandiser", "warehouse worker", "warehouse associate", "warehouse manager",
    "warehouse operator", "forklift", "truck driver", "delivery driver", "courier",
    "salgsleder", "salgskonsulent", "selger", "selgere",
    "intern", "internship", "internships", "apprentice", "apprenticeship",
    "australian english", "british english", "canadian english", "indian english",
    "irish english", "new zealand english", "south african english",
    "singaporean english", "scottish english",
)
OWN_WORK_TERMS = (
    "software engineer", "software engineers", "software developer", "software developers",
    "web developer", "web developers", "app developer", "app developers",
    "data scientist", "data scientists", "data engineer", "data engineers",
    "data analyst", "data analysts", "analytics engineer", "analytics engineers",
    "machine learning engineer", "machine learning engineers",
    "ml engineer", "ml engineers", "ai engineer", "ai engineers",
    "backend", "back-end", "frontend", "front-end",
    "full-stack", "full stack", "fullstack", "devops",
    "python", "typescript", "javascript",
    "utvikler", "utviklere", "systemutvikler", "dataingeniør", "dataanalytiker",
)
_LETTER = r"a-z0-9\u00c0-\u024f\u0400-\u04ff"
_ENTRY_LEVEL_RE = re.compile(
    rf"(?<![{_LETTER}])(?:intern|internship|internships|apprentice|apprenticeship)(?![{_LETTER}])"
)
_OWN_WORK_RE = re.compile(
    rf"(?<![{_LETTER}])(?:{'|'.join(re.escape(t) for t in OWN_WORK_TERMS)})(?![{_LETTER}])"
)
_OTHER_PROFESSION_ALLOW_RE = re.compile(
    rf"(?<![{_LETTER}])(?:{'|'.join(re.escape(t) for t in OTHER_PROFESSION_ALLOW)})(?![{_LETTER}])"
)
_OTHER_PROFESSION_RE = re.compile(
    rf"(?<![{_LETTER}])(?:{'|'.join(re.escape(t) for t in OTHER_PROFESSION_TERMS)})(?![{_LETTER}])"
)


def is_other_profession(text: str) -> bool:
    low = (text or "").lower()
    if _ENTRY_LEVEL_RE.search(low):
        return True
    if _OWN_WORK_RE.search(low):
        return False
    clean = _OTHER_PROFESSION_ALLOW_RE.sub(" ", low)
    return bool(_OTHER_PROFESSION_RE.search(clean))


def job_pay(salary, job_type="") -> dict:
    """Pay as the job files state it ("$75-90 USD (hourly)", "$34/hr",
    "$1.3K", "31-31 USD/hour"), in whole USD for ranking. parsePay in lib.js
    misses "(hourly)", so the collector sends hourly_usd itself (an explicit
    rate wins over the parsed one). {"salary": True} marks a yearly or
    monthly salary, which is employment; {"unrankable": True} a currency the
    API would misread (it takes any "$" or "kr" for USD or NOK); {} unknown."""
    s = one_line(salary)
    if not s:
        return {}
    if _SALARY.search(s):
        return {"salary": True}
    nums = [float(re.sub(r"[,   ]", "", m.group(1))) * (1000 if m.group(2) else 1) for m in _AMOUNT.finditer(s)]
    code = _CODE.search(s)
    cur = code.group(1).upper() if code else next((c for sym, c in _SYMBOLS.items() if sym in s), "")
    if not nums or not cur:
        return {}
    if cur not in USD_PER:
        return {"unrankable": True} if ("$" in s or re.search(r"\bkr\b", s, re.I)) else {}
    usd = int((min(nums[:2]) + max(nums[:2])) / 2 * USD_PER[cur] + 0.5)  # half up, as Math.round
    if _HOURLY.search(s) or job_type.strip().lower() == "hourly":
        return {"hourly_usd": usd}
    return {"pay_usd": usd}


def _skills(title) -> list[str]:
    return [name for name, rx in _SKILLS.items() if rx.search(title)]


def _job_fit(kind, source, title, lang, skills=None):
    """Fit 1-10 from the title alone, capped at 9 so a 10 stays a human call."""
    skills = _skills(title) if skills is None else list(skills)
    if kind == "labeling":
        fit = 6 + (2 if lang else 0) + (1 if _CODING.search(title) else 0)
    elif kind == "consulting":
        fit = 5 + min(3, len(skills)) + (1 if _NORWAY.search(title) else 0)
    else:
        fit = 4 + min(3, len(skills))
    matched = (["his language"] if lang else []) + skills
    return min(9, fit), f"auto from the {source} list" + (f": {', '.join(matched)}" if matched else "")


def job_lead(source, job, now, skills=None):
    """(lead, None) or (None, reason). The reason "closed or old" is not
    counted in the stats: most of every list is closed."""
    if not isinstance(job, dict) or job.get("status") != "open":
        return None, "closed or old"
    seen = parse_time(job.get("last_seen"))
    if seen is None or now - seen > MAX_AGE:
        return None, "closed or old"
    title = one_line(job.get("title"))
    url = one_line(job.get("url"))
    if not title or not url.lower().startswith("https://"):
        return None, "no title or https link"
    job_type = one_line(job.get("job_type"))
    if job.get("full_time") is True or _FULL_TIME.search(job_type):
        return None, "full-time employment"
    if (_US_ONLY.search(title) or _REGION_LOCK.search(title)) and not _REGION_OK.search(title):
        return None, "region he cannot work from"
    if _CLEARANCE.search(title):
        return None, "security clearance"
    if is_other_profession(title):
        return None, "another profession"
    pay = job_pay(job.get("salary"), job_type)
    if pay.get("salary"):
        return None, "a salary, so employment"
    if pay.get("unrankable"):
        return None, "pay in a currency the cockpit cannot rank"
    lang = bool(_MY_LANG.search(title))
    board = source not in CONSULTING_SOURCES and source not in GIG_SOURCES
    fixed_gig = job_type.strip().lower() in ("fixed_project", "per_task")
    if fixed_gig and pay.get("pay_usd", 0) < MIN_FIXED_PAY:
        return None, f"pay under USD {MIN_FIXED_PAY}"
    matched_skills = _skills(title) if skills is None else list(skills)
    if _LABELING.search(title) or (_LANG_WORK.search(title) and lang):
        if _OTHER_LANG.search(title) and not lang:
            return None, "needs a language he does not list"
        if board and not _CONTRACT.search(job_type):
            return None, "job board role without a contract type"
        kind = "labeling"
    elif source in CONSULTING_SOURCES and matched_skills:
        kind = "consulting"
    elif source in GIG_SOURCES and matched_skills:
        if not fixed_gig:
            if not pay.get("hourly_usd"):
                return None, "gig without an hourly rate"
            if pay["hourly_usd"] < MIN_GIG_HOURLY:
                return None, f"gig under USD {MIN_GIG_HOURLY} an hour"
        kind = "gig"
    else:
        return None, "not labeling, consulting or a skills match"
    fit, note = _job_fit(kind, source, title, lang, skills=matched_skills)
    lead = {"source": source, "kind": kind, "external_id": one_line(job.get("id") or url)[:300],
            "title": title[:300], "url": url[:500], "pay_text": one_line(job.get("salary"))[:200],
            "fit": fit, "fit_note": note}
    lead.update(pay)
    return lead, None


def local_job_leads(jobs_dir=JOBS_DIR, now=None, skip_sources=()):
    """(leads, stats) for open roles in freelance_automation's
    <source>_jobs.json files: status open and last seen in the last 3 days,
    then AI-labeling and expert roles, consulting assignments and well-paid
    hourly gigs that match his skills. Full-time jobs, salaries, region-locked
    and clearance roles are left out. At most 25 per list and 120 in all,
    best fit first, then newest."""
    now = now or utc_now()
    stats = {"files": 0, "open_recent": 0, "added": 0, "by_source": {}, "skipped": {}, "skipped_lists": {}}
    folder = Path(jobs_dir)
    if not folder.is_dir():
        stats["error"] = f"jobs folder not found: {folder}"
        return [], stats
    extra_skip = {one_line(s).lower() for s in (skip_sources or ())}

    def count(reason, n=1):
        stats["skipped"][reason] = stats["skipped"].get(reason, 0) + n

    chosen = []  # (fit, first_seen, lead)
    for path in sorted(folder.glob("*_jobs.json")):
        source = path.name[: -len("_jobs.json")].lower().replace("_", "-")
        if source in WORKER_SOURCES or source in SKIP_SOURCES:
            stats["skipped_lists"][source] = "the worker collects it" if source in WORKER_SOURCES else "bidding marketplace"
            continue
        if source in extra_skip:
            stats["skipped_lists"][source] = "read directly from source"
            continue
        try:
            jobs = json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            stats["skipped_lists"][source] = "unreadable"
            continue
        if not isinstance(jobs, list):
            stats["skipped_lists"][source] = "not a list"
            continue
        stats["files"] += 1
        picked = {}
        for job in jobs:
            lead, why = job_lead(source, job, now)
            if why == "closed or old":
                continue
            stats["open_recent"] += 1
            if lead is None:
                count(why)
                continue
            picked.setdefault(lead["external_id"], (lead["fit"], one_line(job.get("first_seen")), lead))
        best = sorted(picked.values(), key=lambda t: (t[0], t[1]), reverse=True)
        if len(best) > PER_SOURCE:
            count("over the per-list cap", len(best) - PER_SOURCE)
        chosen.extend(best[:PER_SOURCE])
    chosen.sort(key=lambda t: (t[0], t[1]), reverse=True)
    if len(chosen) > MAX_JOBS:
        count("over the total cap", len(chosen) - MAX_JOBS)
    leads = [lead for _, _, lead in chosen[:MAX_JOBS]]
    for lead in leads:
        stats["by_source"][lead["source"]] = stats["by_source"].get(lead["source"], 0) + 1
    stats["added"] = len(leads)
    return leads, stats


# ---- Braintrust public jobs list ----

_SKILL_LABELS = {
    "python": "Python",
    "data": "data",
    "ai": "AI",
    "automation": "automation",
    "web": "web",
}


def _valid_braintrust_url(url) -> bool:
    if not isinstance(url, str):
        return False
    s = url.strip()
    if not s or any(c.isspace() or ord(c) < 32 for c in s):
        return False
    try:
        parts = urllib.parse.urlsplit(s)
        port = parts.port
    except ValueError:
        return False
    return (
        parts.scheme == "https"
        and (parts.hostname or "").lower() == BRAINTRUST_HOST
        and port is None
        and parts.username is None
        and parts.password is None
        and parts.path in (BRAINTRUST_PATH, BRAINTRUST_PATH + "/")
    )


class _BraintrustRedirect(urllib.request.HTTPRedirectHandler):
    # Follow redirects only when they stay on Braintrust's own jobs endpoint.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        try:
            target = urllib.parse.urljoin(req.full_url, newurl)
        except ValueError:
            return None
        if not _valid_braintrust_url(target):
            return None
        return super().redirect_request(req, fp, code, msg, headers, target)


_BRAINTRUST_OPENER = urllib.request.build_opener(_BraintrustRedirect)


def _read_bounded(fp, max_bytes: int) -> bytes | None:
    chunks = []
    total = 0
    while True:
        chunk = fp.read(min(65536, max_bytes + 1 - total))
        if not chunk:
            return b"".join(chunks)
        total += len(chunk)
        if total > max_bytes:
            return None
        chunks.append(chunk)


def _braintrust_job_id(job) -> str | None:
    if not isinstance(job, dict):
        return None
    raw = job.get("id")
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int) and raw > 0:
        return str(raw)
    if isinstance(raw, str):
        s = raw.strip()
        if re.fullmatch(r"[1-9]\d*", s):
            return s
    return None


def fetch_braintrust_jobs(
    opener=None,
    timeout: float = BRAINTRUST_TIMEOUT,
    max_pages: int = BRAINTRUST_MAX_PAGES,
    max_bytes: int = BRAINTRUST_MAX_BYTES,
) -> tuple[list[dict], bool, str | None]:
    """(jobs, complete, warning). Reads every page of Braintrust's public list
    within page, time and size limits. Returns complete=True only when every
    page was read and the number of distinct jobs matches count."""
    active_opener = _BRAINTRUST_OPENER if opener is None else opener
    headers = {"Accept": "application/json", "User-Agent": BRAINTRUST_UA}
    url = BRAINTRUST_API_URL
    visited = set()
    jobs_by_id: dict[str, dict] = {}
    expected_count = None

    def fail(reason: str):
        return list(jobs_by_id.values()), False, f"{reason}, so Braintrust was skipped in this run."

    for page in range(1, max_pages + 1):
        visited.add(url)
        req = urllib.request.Request(url, method="GET", headers=headers)
        try:
            with active_opener.open(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                if status != 200:
                    return fail(f"Braintrust returned HTTP {status} on page {page}")
                final_url = resp.geturl() if hasattr(resp, "geturl") else None
                if final_url and not _valid_braintrust_url(final_url):
                    return fail(f"Braintrust redirected to another address on page {page}")
                raw = _read_bounded(resp, max_bytes)
        except urllib.error.HTTPError as e:
            if 300 <= e.code < 400:
                return fail(f"Braintrust redirected to another address on page {page}")
            return fail(f"Braintrust returned HTTP {e.code} on page {page}")
        except (TimeoutError, urllib.error.URLError, http.client.HTTPException, OSError) as e:
            reason = getattr(e, "reason", None) or e
            if isinstance(e, TimeoutError) or isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
                return fail(f"Braintrust timed out on page {page}")
            return fail(f"Could not reach Braintrust on page {page}")

        if raw is None:
            return fail(f"Braintrust page {page} was larger than 3 MB")
        try:
            data = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            return fail(f"Braintrust returned invalid JSON on page {page}")
        if not isinstance(data, dict) or not isinstance(data.get("results"), list):
            return fail(f"Braintrust returned an unexpected response on page {page}")
        count = data.get("count")
        if not isinstance(count, int) or isinstance(count, bool) or count < 0:
            return fail(f"Braintrust returned an unexpected count on page {page}")
        if expected_count is None:
            expected_count = count
        elif count != expected_count:
            return fail(f"Braintrust job count changed from {expected_count} to {count} during the read")

        for item in data["results"]:
            jid = _braintrust_job_id(item)
            if jid is None:
                return fail(f"Braintrust returned a job without a valid id on page {page}")
            jobs_by_id[jid] = item

        next_url = data.get("next")
        if next_url is None or next_url == "":
            break
        if not isinstance(next_url, str) or not _valid_braintrust_url(next_url):
            return fail(f"Braintrust returned an unexpected next page link on page {page}")
        next_clean = next_url.strip()
        if next_clean in visited:
            return fail(f"Braintrust returned a repeated page link on page {page}")
        if page == max_pages:
            return fail(f"Braintrust had more than {max_pages} pages")
        url = next_clean

    jobs = list(jobs_by_id.values())
    if expected_count is None or len(jobs) != expected_count:
        return fail(f"Braintrust reported {expected_count} jobs but returned {len(jobs)} different jobs")
    return jobs, True, None


def braintrust_location(job) -> tuple[bool, str]:
    """(open_to_norway, note_or_reason). Empty locations means anywhere.
    A location that cannot be understood does not open a job."""
    if not isinstance(job, dict) or "locations" not in job:
        return False, "only for other countries"
    locations = job["locations"]
    if not isinstance(locations, list):
        return False, "only for other countries"
    if len(locations) == 0:
        return True, "Open to people everywhere."
    has_no = False
    has_world = False
    has_europe = False
    for entry in locations:
        if not isinstance(entry, dict):
            continue
        country = entry.get("country")
        if isinstance(country, str) and country.strip().upper() == "NO":
            has_no = True
        custom = entry.get("custom_location")
        if isinstance(custom, str):
            low = custom.strip().lower()
            if low in BRAINTRUST_WORLD_CUSTOM:
                has_world = True
            elif low == "europe":
                has_europe = True
    if has_no:
        return True, "Open to people in Norway."
    if has_world:
        return True, "Open to people everywhere."
    if has_europe:
        return True, "Open to people in Europe."
    return False, "only for other countries"


def _parse_usd(value) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        n = float(value)
    elif isinstance(value, str):
        s = value.strip().replace(",", "")
        if not s:
            return None
        try:
            n = float(s)
        except ValueError:
            return None
    else:
        return None
    return n if math.isfinite(n) and n > 0 else None


def _fmt_usd(amount: float) -> str:
    rounded = round(amount, 2)
    if rounded.is_integer():
        return f"{int(rounded):,}"
    return f"{rounded:,.2f}"


def braintrust_pay_text(job) -> tuple[str, str]:
    """(pay_text, job_type_for_lead) for a Braintrust API job."""
    lo = _parse_usd(job.get("budget_minimum_usd"))
    hi = _parse_usd(job.get("budget_maximum_usd"))
    nums = [n for n in (lo, hi) if n is not None]
    if nums:
        a, b = min(nums), max(nums)
        amount = f"${_fmt_usd(a)}" if a == b else f"${_fmt_usd(a)}\u2013{_fmt_usd(b)}"
    else:
        amount = ""
    payment_type = one_line(job.get("payment_type")).lower()
    if payment_type == "hourly":
        return (f"{amount} an hour" if amount else ""), "hourly"
    if payment_type == "fixed_project":
        return (f"{amount} for the project" if amount else ""), "fixed_project"
    if payment_type == "per_task":
        return (f"{amount} per task" if amount else ""), "per_task"
    if payment_type in ("annual", "yearly", "salary", "monthly"):
        unit = "per month" if payment_type == "monthly" else "per year"
        return (f"{amount} {unit}" if amount else ""), payment_type
    return amount, "freelance"


def _braintrust_full_time_hours(job) -> bool:
    hours = job.get("expected_hours_per_week") if isinstance(job, dict) else None
    return (
        isinstance(hours, (int, float))
        and not isinstance(hours, bool)
        and math.isfinite(hours)
        and hours >= BRAINTRUST_MAX_HOURS
    )


def _braintrust_role_name(job) -> str:
    role = job.get("role") if isinstance(job, dict) else None
    if isinstance(role, dict) and isinstance(role.get("name"), str):
        return one_line(role["name"]).lower()
    return ""


def _braintrust_skill_names(job) -> list[str]:
    raw = job.get("main_skills") if isinstance(job, dict) else None
    if not isinstance(raw, list):
        return []
    names = []
    for item in raw:
        if isinstance(item, dict) and isinstance(item.get("name"), str):
            name = one_line(item["name"])
            if name:
                names.append(name)
    return names


def _braintrust_skills(title: str, skill_names: list[str]) -> list[str]:
    # Strip purpose phrases like "AI Evaluation" and "Human Data" so they do
    # not count as AI or data skills by themselves.
    clean = _BRAINTRUST_PURPOSE.sub(" ", " | ".join([title, *skill_names]))
    found = []
    for name, rx in _SKILLS.items():
        extra = _BRAINTRUST_EXTRA_SKILLS.get(name)
        if rx.search(clean) or (extra and extra.search(clean)):
            found.append(name)
    return found


def _braintrust_why(title: str, kind: str, lang: bool, skills: list[str]) -> str:
    parts = []
    if lang:
        low = title.lower()
        if re.search(r"norwegian|norsk|bokm[aå]l|nynorsk", low):
            parts.append("Norwegian")
        elif "russian" in low:
            parts.append("Russian")
        else:
            parts.append("Nordic language")
    for name in skills:
        parts.append(_SKILL_LABELS[name])
    if not parts:
        parts.append("Labeling" if kind == "labeling" else "Freelance work")
    first = parts[0]
    if first and first[0].islower():
        parts[0] = first[0].upper() + first[1:]
    return ", ".join(parts)


def braintrust_job_lead(job, now, location_note: str | None = None):
    """(lead, None) or (None, reason) for one Braintrust API job."""
    if location_note is None:
        is_open, location_note = braintrust_location(job)
        if not is_open:
            return None, location_note
    jid = _braintrust_job_id(job)
    if jid is None:
        return None, "no valid job id"
    bt_job_type = one_line(job.get("job_type")).lower()
    if bt_job_type != "freelance":
        return None, "full-time employment" if bt_job_type == "direct_hire" else "not freelance"
    if _braintrust_full_time_hours(job):
        return None, "full-time employment"
    payment_type = one_line(job.get("payment_type")).lower()
    if payment_type in ("annual", "yearly", "salary", "monthly"):
        return None, "a salary, so employment"
    title = one_line(job.get("title"))
    if not title:
        return None, "no title or https link"
    lang = bool(_MY_LANG.search(title))
    if _braintrust_role_name(job) in BRAINTRUST_OTHER_ROLES and not lang:
        return None, "another profession"
    bt_skills = _braintrust_skills(title, _braintrust_skill_names(job))
    is_lang_labeling = lang and bool(_LABELING.search(title) or _LANG_WORK.search(title))
    if not bt_skills and not is_lang_labeling:
        return None, "another profession"
    pay_text, lead_job_type = braintrust_pay_text(job)
    mapped = {
        "id": f"bt_{jid}",
        "title": title,
        "url": f"https://app.usebraintrust.com/jobs/{jid}/",
        "salary": pay_text,
        "job_type": lead_job_type,
        "status": "open",
        "first_seen": one_line(job.get("created")),
        "last_seen": iso_z(now),
        "full_time": False,
    }
    lead, why = job_lead("braintrust", mapped, now, skills=bt_skills)
    if lead is None:
        return None, why
    lead["fit_note"] = f"{_braintrust_why(lead['title'], lead['kind'], lang, bt_skills)}. {location_note}"
    return lead, None


def braintrust_leads(
    now=None,
    opener=None,
    timeout: float = BRAINTRUST_TIMEOUT,
    max_pages: int = BRAINTRUST_MAX_PAGES,
    max_bytes: int = BRAINTRUST_MAX_BYTES,
) -> tuple[list[dict], dict, str | None]:
    """(leads, stats, warning) from Braintrust's public API."""
    now = now or utc_now()
    jobs, complete, warning = fetch_braintrust_jobs(opener=opener, timeout=timeout, max_pages=max_pages, max_bytes=max_bytes)
    stats = {
        "complete": complete,
        "read": len(jobs),
        "open_to_norway": 0,
        "checked": 0,
        "sent": 0,
        "expired": 0,
        "skipped": {},
    }
    if not complete:
        return [], stats, warning

    def count(reason, n=1):
        stats["skipped"][reason] = stats["skipped"].get(reason, 0) + n

    picked = {}
    for job in jobs:
        is_open, loc_note = braintrust_location(job)
        if not is_open:
            count(loc_note)
            continue
        stats["open_to_norway"] += 1
        lead, why = braintrust_job_lead(job, now, location_note=loc_note)
        if lead is None:
            count(why)
            continue
        picked.setdefault(lead["external_id"], (lead["fit"], one_line(job.get("created")), lead))

    best = sorted(picked.values(), key=lambda t: (t[0], t[1]), reverse=True)
    if len(best) > PER_SOURCE:
        count("over the per-list cap", len(best) - PER_SOURCE)
    leads = [lead for _, _, lead in best[:PER_SOURCE]]
    stats["checked"] = len(leads)
    if len(jobs) < BRAINTRUST_MIN_JOBS:
        warning = f"Braintrust returned only {len(jobs)} jobs, so old Braintrust leads were not expired."
    return leads, stats, warning


# ---- HTTP ----

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # A followed redirect would carry the Authorization header wherever it points.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)
# This machine is never reached through a system proxy (the tests' fake API).
_LOCAL_OPENER = urllib.request.build_opener(_NoRedirect, urllib.request.ProxyHandler({}))


def _parse(raw: bytes):
    text = raw.decode("utf-8", "replace")
    try:
        return json.loads(text)
    except ValueError:
        return {"text": one_line(text)[:300]}


def http_json(method, url, token, body=None, timeout=TIMEOUT):
    """(status, parsed body). An HTTP error status is returned, not raised; a
    network failure that survives one retry raises OSError."""
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    headers = {"Accept": "application/json", "User-Agent": "aimoney-push-cockpit/1.0"}
    if data is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    opener = _LOCAL_OPENER if urllib.parse.urlsplit(url).hostname in LOCAL_HOSTS else _OPENER
    for attempt in (1, 2):
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with opener.open(req, timeout=timeout) as r:
                return r.status, _parse(r.read())
        except urllib.error.HTTPError as e:
            try:
                parsed = _parse(e.read())
            except (OSError, http.client.HTTPException):
                parsed = None
            if (e.code >= 500 or e.code == 429) and attempt == 1:
                time.sleep(RETRY_DELAY)
                continue
            return e.code, parsed
        except (OSError, http.client.HTTPException) as e:
            if attempt == 1:
                time.sleep(RETRY_DELAY)
                continue
            reason = getattr(e, "reason", None) or e
            raise OSError(f"no answer ({type(reason).__name__}: {reason})") from None
    raise AssertionError("unreachable")


def _brief(body) -> str:
    if isinstance(body, dict):
        return one_line(body.get("error") or body.get("text") or "")[:300]
    return ""


def _http_error(method, path, status, body) -> str:
    detail = _brief(body)
    hint = ""
    if status == 401:
        hint = " (the admin token was refused: AIMONEY_ADMIN_TOKEN or the ADMIN_TOKEN in .dev.vars does not match the server's)"
    elif status == 503 and "token" in detail.lower():
        hint = " (the server has no ADMIN_TOKEN set)"
    elif status == 404:
        hint = " (is the money cockpit deployed?)"
    elif 300 <= status < 400:
        hint = " (redirect refused, so the token is not sent anywhere else)"
    return f"{method} {path}: HTTP {status}" + (f" {detail}" if detail else "") + hint


def _stops(status, body) -> bool:
    # A refused or missing token fails every later call the same way.
    return status in (401, 403) or (status == 503 and "token" in _brief(body).lower())


def _batches(items, size):
    for i in range(0, len(items), size):
        yield items[i:i + size]


def expire_stale(call, result, days, now, *, skip_sources=(), braintrust_keep_ids=None) -> bool:
    """Leads this loop pushed that no source has shown for `days` days go to
    expired, as the worker does for its own sources after 14 days, so closed
    roles and old invites leave Today; a lead listed again comes back as new.
    When braintrust_keep_ids is given (after a complete Braintrust read of at
    least 20 jobs), any new Braintrust row not in that set also expires right
    away. Only status new, among the 200 best ranked (far more than Today
    shows), never a worker source or a lead typed in by hand. False when later
    calls would fail the same way."""
    status, body = call("GET", f"/api/leads?status=new&limit={MAX_BATCH}", None, 0)
    if status is None:
        return False
    if status != 200 or not isinstance(body, dict) or not isinstance(body.get("leads"), list):
        result["errors"].append(_http_error("GET", "/api/leads", status, body))
        return not _stops(status, body)
    cutoff = now - dt.timedelta(days=days) if days > 0 else None
    keep = WORKER_SOURCES | {"manual"} | {one_line(s).lower() for s in skip_sources}
    to_expire = []
    seen_ids = set()
    for l in body["leads"]:
        if not isinstance(l, dict):
            continue
        row_id = l.get("id")
        if not isinstance(row_id, int) or isinstance(row_id, bool) or row_id in seen_ids:
            continue
        row_status = one_line(l.get("status")).lower()
        if row_status and row_status != "new":
            continue
        src = one_line(l.get("source")).lower()
        expire_bt = (
            braintrust_keep_ids is not None
            and src == "braintrust"
            and one_line(l.get("external_id")) not in braintrust_keep_ids
        )
        expire_age = (
            cutoff is not None
            and src not in keep
            and (parse_time(l.get("seen_at")) or now) < cutoff
        )
        if expire_bt or expire_age:
            seen_ids.add(row_id)
            to_expire.append(l)
    for l in to_expire[:MAX_EXPIRE]:
        path = f"/api/leads/{l['id']}"
        status, body = call("PATCH", path, {"status": "expired"}, 1)
        if status is None:
            return False
        if status == 200:
            result["expired"].append({"id": l["id"], "source": l.get("source"), "title": one_line(l.get("title"))[:120],
                                      "seen_at": l.get("seen_at")})
            if one_line(l.get("source")).lower() == "braintrust" and isinstance(result.get("braintrust"), dict):
                result["braintrust"]["expired"] = int(result["braintrust"].get("expired") or 0) + 1
            continue
        result["errors"].append(_http_error("PATCH", path, status, body))
        if _stops(status, body):
            return False
    return True


def push(api, token, money, leads, result, timeout=TIMEOUT, batch=BATCH, expire_days=0, now=None, braintrust_expiry=None):
    """POST money, then leads, then (with expire_days or complete Braintrust
    read) expire old or absent leads, then GET today, filling result in place.
    money and leads are lists of (origin, index, item)."""
    sent_bt_ids = set()
    bt_post_failed = False

    def call(method, path, body, items):
        try:
            status, parsed = http_json(method, api + path, token, body, timeout)
        except OSError as e:
            result["requests"].append({"method": method, "path": path, "items": items, "status": None})
            result["errors"].append(f"{method} {path}: {e}")
            return None, None
        result["requests"].append({"method": method, "path": path, "items": items, "status": status})
        return status, parsed

    def send(path, key, items, done_key, take):
        nonlocal bt_post_failed
        for chunk in _batches(items, batch):
            status, body = call("POST", path, {key: [it for _, _, it in chunk]}, len(chunk))
            if status is None:
                if path == "/api/leads" and any(o == "braintrust" for o, _, _ in chunk):
                    bt_post_failed = True
                return False  # unreachable: later calls would only wait for the same timeout
            # 400 with counts is the API's "every event refused" answer, not a failure
            if status in (200, 400) and isinstance(body, dict) and done_key in body:
                take(chunk, body)
                continue
            if path == "/api/leads" and any(o == "braintrust" for o, _, _ in chunk):
                bt_post_failed = True
            result["errors"].append(_http_error("POST", path, status, body))
            if _stops(status, body):
                return False
        return True

    def take_money(chunk, body):
        m = result["money"]
        m["sent"] += len(chunk)
        m["inserted"] += int(body.get("inserted") or 0)
        m["duplicates"] += int(body.get("duplicates") or 0)
        for r in body.get("rejected") or []:
            i = r.get("index") if isinstance(r, dict) else r
            if isinstance(i, int) and 0 <= i < len(chunk):
                origin, index, _ = chunk[i]
                m["rejected"].append({"from": origin, "index": index, "error": one_line(r.get("error") if isinstance(r, dict) else "") or "refused by the API"})

    def take_leads(chunk, body):
        ls = result["leads"]
        ls["sent"] += len(chunk)
        ls["upserted"] += int(body.get("upserted") or 0)
        rejected_indexes = set()
        for i in body.get("rejected") or []:
            if isinstance(i, int) and 0 <= i < len(chunk):
                rejected_indexes.add(i)
                origin, index, _ = chunk[i]
                ls["rejected"].append({"from": origin, "index": index, "error": "refused by the API"})
        for idx, (origin, _, item) in enumerate(chunk):
            if idx in rejected_indexes:
                continue
            if origin == "braintrust" and isinstance(result.get("braintrust"), dict):
                result["braintrust"]["sent"] = int(result["braintrust"].get("sent") or 0) + 1
            if one_line(item.get("source")).lower() == "braintrust":
                ext_id = one_line(item.get("external_id"))
                if ext_id:
                    sent_bt_ids.add(ext_id)

    if not send("/api/money", "events", money, "inserted", take_money):
        return
    if not send("/api/leads", "leads", leads, "upserted", take_leads):
        return
    bt_active = bool(braintrust_expiry and braintrust_expiry.get("active"))
    bt_expire = bool(braintrust_expiry and braintrust_expiry.get("expire_missing") and not bt_post_failed)
    if expire_days > 0 or bt_expire:
        result["expired"] = []
        if not expire_stale(
            call,
            result,
            expire_days,
            now or utc_now(),
            skip_sources={"braintrust"} if bt_active else (),
            braintrust_keep_ids=sent_bt_ids if bt_expire else None,
        ):
            return
    status, body = call("GET", "/api/today", None, 0)
    # Only a real summary may feed the report: a 200 that is not one (a static
    # fallback page) must not read as "no money yet this month".
    if status == 200 and isinstance(body, dict) and isinstance(body.get("money"), dict):
        result["today"] = body
        result["report"] = build_report(body, result.get("braintrust"))
    elif status == 200:
        result["errors"].append("GET /api/today: HTTP 200 without a money summary (is the money cockpit deployed?)")
    elif status is not None:
        result["errors"].append(_http_error("GET", "/api/today", status, body))


# ---- result ----

def cents_text(cents) -> str:
    c = int(cents or 0)
    return ("-" if c < 0 else "") + f"{abs(c) / 100:,.2f}"


def amounts(bag) -> str:
    return ", ".join(f"{cur} {cents_text(c)}" for cur, c in sorted((bag or {}).items()))


def build_report(today, braintrust=None) -> dict:
    """What the loop's report leads with: money this month, the top 5 leads."""
    money = today.get("money") or {}
    leads = [l for l in (today.get("leads") or []) if isinstance(l, dict)]
    report = {
        "month": money.get("month"),
        "money_this_month": amounts(money.get("this_month")) or "no money yet this month",
        "money_last_month": amounts(money.get("last_month")) or "none",
        "by_source_this_month": {src: amounts(bag) for src, bag in (money.get("by_source_this_month") or {}).items()},
        "top_leads": [{k: l.get(k) for k in ("title", "pay_text", "url", "source", "kind", "fit", "score")} for l in leads[:5]],
        "lead_counts": today.get("lead_counts"),
        "collector": today.get("collector"),
    }
    if isinstance(braintrust, dict):
        report["braintrust"] = {
            "read": int(braintrust.get("read") or 0),
            "open_to_norway": int(braintrust.get("open_to_norway") or 0),
            "sent": int(braintrust.get("sent") or 0),
            "expired": int(braintrust.get("expired") or 0),
        }
    return report


def scrub(obj, secret):
    """Belt and braces: no string in the result may contain the token."""
    if not secret:
        return obj
    if isinstance(obj, str):
        return obj.replace(secret, "[admin token]")
    if isinstance(obj, list):
        return [scrub(v, secret) for v in obj]
    if isinstance(obj, dict):
        return {scrub(k, secret): scrub(v, secret) for k, v in obj.items()}
    return obj


def write_json(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _say(message, err=False):
    stream = sys.stderr if err else sys.stdout
    if stream is None:  # pythonw has no console
        return
    try:
        print(message, file=stream)
    except (OSError, ValueError):
        pass


def _accept(origin, items, check, out, rejected, warnings, label):
    for i, x in enumerate(items):
        item, error, warns = check(x)
        if error:
            rejected.append({"from": origin, "index": i, "error": error})
            continue
        out.append((origin, i, item))
        warnings.extend(f"{origin} {label} {i}: {w}" for w in warns)


def run(args, token, now, result):
    try:
        api = check_api(args.api)
    except ValueError as e:
        result["errors"].append(str(e))
        return
    result["api"] = api
    money, leads = [], []
    check_m = lambda x: check_money(x, now)  # noqa: E731
    payload, error = load_payload(args.inp)
    if error:
        result["errors"].append(error)  # the other sources still go
    _accept("payload", payload.get("money", []), check_m, money, result["money"]["rejected"], result["warnings"], "money event")
    _accept("payload", payload.get("leads", []), check_lead, leads, result["leads"]["rejected"], result["warnings"], "lead")
    if args.payments:
        events, warns, error = payment_money(args.payments)
        if error:
            result["errors"].append(error)
        result["warnings"].extend(warns)
        result["payments"] = {"events": len(events)}
        _accept("payments", events, check_m, money, result["money"]["rejected"], result["warnings"], "money event")
        if any(o == "payload" and one_line(e.get("source")).lower() == "lemonsqueezy" for o, _, e in money):
            result["warnings"].append("Lemon Squeezy money is in the payload too: the watcher already covers sales, so check none is counted twice")
    braintrust_expiry = None
    if args.local_jobs:
        found, stats = local_job_leads(args.jobs_dir, now, skip_sources={"braintrust"})
        result["local_jobs"] = stats
        if stats.get("error"):
            result["warnings"].append(stats["error"])
        _accept("local-jobs", found, check_lead, leads, result["leads"]["rejected"], result["warnings"], "lead")
        bt_found, bt_stats, bt_warning = braintrust_leads(now=now)
        result["braintrust"] = bt_stats
        if bt_warning:
            result["warnings"].append(bt_warning)
        _accept("braintrust", bt_found, check_lead, leads, result["leads"]["rejected"], result["warnings"], "lead")
        bt_stats["checked"] = sum(1 for o, _, _ in leads if o == "braintrust")
        braintrust_expiry = {
            "active": True,
            "expire_missing": bool(bt_stats["complete"] and bt_stats["read"] >= BRAINTRUST_MIN_JOBS),
        }
    result["money"]["checked"] = len(money)
    result["leads"]["checked"] = len(leads)
    size = max(1, min(MAX_BATCH, int(args.batch_size)))
    expire_days = max(0, int(args.expire_days))
    if args.dry_run:
        notes = []
        if expire_days:
            notes.append(f"new loop leads not shown for {expire_days} days")
        if braintrust_expiry and braintrust_expiry["expire_missing"]:
            notes.append("new Braintrust leads absent from today's list")
        expiry = [{"method": "GET", "path": f"/api/leads?status=new&limit={MAX_BATCH}",
                   "note": f"then PATCH {' and '.join(notes)} to expired"}] if notes else []
        result["would_send"] = (
            [{"method": "POST", "path": "/api/money", "body": {"events": [e for _, _, e in c]}} for c in _batches(money, size)]
            + [{"method": "POST", "path": "/api/leads", "body": {"leads": [l for _, _, l in c]}} for c in _batches(leads, size)]
            + expiry + [{"method": "GET", "path": "/api/today"}])
        return
    if not token:
        result["errors"].append("no admin token: set AIMONEY_ADMIN_TOKEN or put ADMIN_TOKEN in the repo's .dev.vars")
        return
    push(api, token, money, leads, result, args.timeout, size, expire_days, now, braintrust_expiry=braintrust_expiry)


def summary_line(r) -> str:
    m, ls = r["money"], r["leads"]
    bt = r.get("braintrust")
    if r["dry_run"]:
        line = (f"aimoney dry run: {m.get('checked', 0)} money events and {ls.get('checked', 0)} leads would be sent, "
                f"{len(m['rejected'])} money and {len(ls['rejected'])} leads refused, {len(r['errors'])} errors")
        if isinstance(bt, dict):
            line += (f"; braintrust {bt.get('read', 0)} read, {bt.get('open_to_norway', 0)} open to Norway, "
                     f"{bt.get('checked', 0)} would be sent, {bt.get('expired', 0)} expired")
        return line
    line = (f"aimoney push {'ok' if r['ok'] else 'FAILED'}: money {m['inserted']} new, {m['duplicates']} repeats, "
            f"{len(m['rejected'])} refused; leads {ls['upserted']} upserted, {len(ls['rejected'])} refused; "
            f"{len(r['errors'])} errors")
    if isinstance(bt, dict):
        line += (f"; braintrust {bt.get('read', 0)} read, {bt.get('open_to_norway', 0)} open to Norway, "
                 f"{bt.get('sent', 0)} sent, {bt.get('expired', 0)} expired")
    return line


def _parser():
    p = argparse.ArgumentParser(description="Push money events and paid-work leads into the AIMoney cockpit.")
    p.add_argument("--in", dest="inp", required=True, help='payload JSON: {"money": [...], "leads": [...]}')
    p.add_argument("--out", required=True, help="result JSON to write")
    p.add_argument("--api", default=DEFAULT_API, help=f"cockpit address (default {DEFAULT_API})")
    p.add_argument("--dry-run", action="store_true", help="check and write what would be sent without writing to the cockpit")
    p.add_argument("--payments", help="the LEVITIN payment watcher's payment-alert-reader-verification.json")
    p.add_argument("--local-jobs", action="store_true", help="add open roles from freelance_automation's job files")
    p.add_argument("--jobs-dir", default=str(JOBS_DIR), help="folder of <source>_jobs.json files (default: freelance_automation's)")
    p.add_argument("--expire-days", type=int, default=0,
                   help="expire the loop's new leads no source has shown for this many days (default 0: off)")
    p.add_argument("--timeout", type=float, default=TIMEOUT, help="seconds per request (default 30)")
    p.add_argument("--batch-size", type=int, default=BATCH, help=f"items per POST, at most {MAX_BATCH} (default {BATCH})")
    return p


def main(argv=None) -> int:
    args = _parser().parse_args(argv)
    now = utc_now()
    token, where = read_token()
    result = {
        "ok": False, "dry_run": bool(args.dry_run), "time": iso_z(now), "api": None, "token": where,
        "money": {"checked": 0, "sent": 0, "inserted": 0, "duplicates": 0, "rejected": []},
        "leads": {"checked": 0, "sent": 0, "upserted": 0, "rejected": []},
        "expired": None, "today": None, "report": None, "requests": [], "warnings": [], "errors": [],
    }
    try:
        run(args, token, now, result)
    except Exception as e:  # never end without a result file
        result["errors"].append(f"unexpected {type(e).__name__}: {e}")
    result["ok"] = not result["errors"] and not result["money"]["rejected"]
    clean = scrub(result, token)
    try:
        write_json(args.out, clean)
    except OSError as e:
        _say(scrub(f"could not write {args.out}: {e}", token), err=True)
        return 1
    _say(summary_line(clean))
    return 0 if clean["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
