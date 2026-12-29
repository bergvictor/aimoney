/* AIMoney Lab dashboard. Reads are public except the Today tab (money and
   leads); writes and Today need the admin token (Pages env ADMIN_TOKEN),
   kept in localStorage after one entry. */
"use strict";

const $ = (sel, el = document) => el.querySelector(sel);

// Browser storage can be blocked (private windows, site-data settings): every
// read and write goes through a try, so a blocked store never stops the page.
function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, value); return true; } catch { return false; }
}
function storageRemove(key) {
  try { localStorage.removeItem(key); } catch { /* blocked: nothing was stored */ }
}

const state = {
  opportunities: [], experiments: [], runs: [], meta: {},
  statusFilter: "", detail: null, reviewOnly: false, reviewList: [], zeroOnly: false,
  vettedNoExpOnly: false, vettedNoExpList: [],
  showDroppedInAll: false,
  openArchiveGroups: new Set(),
  health: {},
  apiFailures: [],
  token: storageGet("aimoney_admin") || "",
  today: null, todayError: null,
  opportunitiesLoaded: false,
  topBrief: null,
  products: null, productsError: false, productsLoaded: false,
};

let metaLoaded = false; // /api/meta is deploy-static: fetch once per boot, reuse state.meta

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Only plain web links become hrefs: collector, agent and model output can
// carry javascript: or data: URLs, which esc() alone does not stop.
const safeUrl = (u) => {
  const s = String(u ?? "").trim();
  return /^https?:\/\/\S+$/i.test(s) ? s : "";
};

const API_READ_TIMEOUT_MS = 15000;
const API_WRITE_TIMEOUT_MS = 25000;
// Pure: reads fail fast, writes wait longer; opts.timeoutMs overrides (tests).
const apiTimeoutMs = (opts = {}) => {
  const override = Number(opts.timeoutMs);
  if (Number.isFinite(override) && override > 0) return override;
  const method = String(opts.method || "GET").toUpperCase();
  return (method === "GET" || method === "HEAD") ? API_READ_TIMEOUT_MS : API_WRITE_TIMEOUT_MS;
};

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const { timeoutMs: _timeoutIgnored, ...fetchOpts } = opts;
  const timeoutMs = apiTimeoutMs(opts);
  const ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
  const timeoutErr = () => {
    const e = new Error(`request timed out after ${Math.round(timeoutMs / 1000)}s`);
    e.name = "TimeoutError";
    return e;
  };
  const doFetch = async () => {
    const r = await fetch(path, { ...fetchOpts, headers, ...(ctrl ? { signal: ctrl.signal } : {}) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      // Callers read the status (a 401 means a wrong token) and the body (the
      // money ledger's rejected reasons ride a 400 that has no error key).
      const err = new Error((body && body.error) || `HTTP ${r.status}`);
      err.status = r.status;
      err.body = body;
      throw err;
    }
    return body;
  };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !ctrl) return doFetch();
  let timer = null;
  try {
    const timeoutP = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { ctrl.abort(); } catch { /* already settled: race below still rejects */ }
        reject(timeoutErr());
      }, timeoutMs);
    });
    try {
      return await Promise.race([doFetch(), timeoutP]);
    } catch (e) {
      if (e && e.name === "AbortError") throw timeoutErr();
      throw e;
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// An open modal dialog sits in the top layer and makes the page behind it
// inert, so a toast in <body> would show behind it: while the dialog is open
// the toast lives inside it, and the dialog's close listener (modals block)
// moves it back to <body>.
function placeToast(t) {
  const dlg = $("#modal");
  const host = dlg && dlg.open ? dlg : document.body;
  if (t && t.parentNode !== host) host.appendChild(t);
}

function toast(msg, action = null) {
  const t = $("#toast");
  placeToast(t);
  t.textContent = msg;
  if (action && action.label && typeof action.onClick === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn small ghost toast-action";
    btn.textContent = action.label;
    btn.addEventListener("click", () => { t.classList.add("hidden"); action.onClick(); });
    t.appendChild(document.createTextNode(" "));
    t.appendChild(btn);
  }
  t.classList.remove("hidden");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.add("hidden"), 3200);
}

const money = (lo, hi) => {
  if (!lo && !hi) return "—";
  const f = (n) => n >= 1000 ? `$${(n / 1000).toFixed(n % 1000 ? 1 : 0)}k` : `$${n}`;
  return lo && hi && lo !== hi ? `${f(lo)}–${f(hi)}` : f(hi || lo);
};

// Precise dollars from integer cents: always fixed-2dp ($10.50, never $10.5).
// Separate from money(), which formats $/mo ranges with k-suffixes.
const moneyCents = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;
// Drawer money honesty (audit 2026-09-26-round1 Task 1): pre-money rows omit
// revenue_cents/spent_cents, so `|| 0` printed $0.00 for unknown. Missing or
// non-numeric cents render as "unknown"; only real zeros print $0.00.
const moneyCentsOrUnknown = (cents) => {
  if (cents === null || cents === undefined || cents === "") return "unknown";
  const n = Number(cents);
  return Number.isFinite(n) ? moneyCents(n) : "unknown";
};

// One reader for every amount a human types (Win, the experiment modal,
// Record money): 500, 500,50, 1 200, 1,200.50, 1.200,50, $500, kr 500 and
// 500,- all read as money. A mark before exactly three digits groups
// thousands; a mark before one or two digits starts the cents. Returns whole
// cents, or null for text that is no amount, so a typo stops the save
// instead of storing $0 (Number("500,50") is NaN). Negative input is null:
// refunds and fees are a kind, not a sign. Pure.
const MONEY_MARKS_RE = /^(?:(?:us\$|\$|usd|nok|kr\.?|eur|€|gbp|£)\s*)+|(?:\s*(?:\$|usd|nok|kr\.?|eur|€|gbp|£))+$/gi;
const parseMoneyInput = (text) => {
  const s = String(text ?? "").replace(/[  ]/g, " ").replace(/\s+/g, " ").trim()
    .replace(MONEY_MARKS_RE, "").replace(/[.,]-$/, "").trim();
  const m = /^(?:(\d{1,3}(?:([ ,.'])\d{3})(?:\2\d{3})*)|(\d+))?(?:([.,])(\d{1,2}))?$/.exec(s);
  if (!m || (m[1] === undefined && m[3] === undefined && m[5] === undefined)) return null;
  if (m[2] && m[4] && m[2] === m[4]) return null; // "1,200,50": one mark cannot group and split
  const whole = Number((m[1] || m[3] || "0").replace(/[ ,.']/g, ""));
  const cents = whole * 100 + Number((m[5] || "0").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
};
const moneyInputError = (label, raw) =>
  `${label} "${String(raw).slice(0, 40)}" is not an amount. Type it like 500, 500,50, 1 200 or $500.`;

const groupThousands = (n, sep) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, sep);
// Ledger amounts in their own currency, never converted: NOK the Norwegian
// way (1 234,56 kr), USD as $1,234.56, any other currency with its code.
const fmtMoney = (cents, currency) => {
  const n = Math.round(Number(cents));
  if (!Number.isFinite(n)) return "unknown";
  const cur = String(currency || "USD").toUpperCase();
  const sign = n < 0 ? "-" : "";
  const whole = groupThousands(Math.floor(Math.abs(n) / 100), cur === "NOK" ? " " : ",");
  const frac = String(Math.abs(n) % 100).padStart(2, "0");
  if (cur === "NOK") return `${sign}${whole},${frac} kr`;
  if (cur === "USD") return `${sign}$${whole}.${frac}`;
  return `${sign}${cur} ${whole}.${frac}`;
};
// A {currency: cents} bag as formatted parts, USD and NOK first, so totals
// in several currencies sit side by side instead of being summed.
const CURRENCY_ORDER = ["USD", "NOK", "EUR", "GBP"];
const currencyRank = (c) => (CURRENCY_ORDER.includes(c) ? CURRENCY_ORDER.indexOf(c) : CURRENCY_ORDER.length);
const currencyParts = (bag) => Object.keys(bag && typeof bag === "object" ? bag : {})
  .sort((a, b) => currencyRank(a) - currencyRank(b) || a.localeCompare(b))
  .map((c) => fmtMoney(bag[c], c));

const meter = (v) => {
  v = Math.max(1, Math.min(10, Number(v) || 1));
  return `<span class="meter"><b>${v}</b> <span>${"●".repeat(v)}${"○".repeat(10 - v)}</span></span>`;
};

const STATUS_LABELS = Object.freeze({
  idea: Object.freeze({
    backlog: "Next",
    researching: "Checking",
    testing: "Trying now",
    scaling: "Running",
    paused: "On hold",
    killed: "Dropped",
  }),
  experiment: Object.freeze({
    planned: "Planned",
    running: "Running",
    won: "Worked",
    lost: "Did not work",
    paused: "On hold",
  }),
  job: Object.freeze({
    new: "New",
    applied: "Applied",
    doing: "Working on it",
    won: "Got it",
    lost: "Not this time",
    skipped: "Skipped",
    expired: "Closed",
  }),
});

function statusLabel(s, kind = "idea") {
  const raw = String(s ?? "").trim();
  if (!raw) return "";
  const table = STATUS_LABELS[kind] || STATUS_LABELS.idea;
  if (Object.prototype.hasOwnProperty.call(table, raw)) return table[raw];
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

const statusPill = (s, kind = "idea") =>
  `<span class="pill st-${esc(s)}">${esc(statusLabel(s, kind))}</span>`;

function cleanReasonText(raw) {
  let s = String(raw ?? "").replace(/\s+/g, " ").trim();
  s = s.replace(/^(?:stopped|paused|dropped|on hold)\.\s*/i, "").trim();
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function ideaReason(o, brief = null) {
  const fromBrief = cleanReasonText((brief && brief.summary) ?? (o && o.brief_summary));
  if (fromBrief) return fromBrief;
  const fromOneLiner = cleanReasonText(o && o.one_liner);
  if (fromOneLiner) return fromOneLiner;
  return "No reason was written down.";
}

function formatNoteLine(line) {
  const m = /^(\s*)\[(\d{4}-\d{2}-\d{2})\s+([^\s\]]+)\](?:\s*(.*))$/.exec(line);
  if (!m) return line;
  const [, , day, rawWord, tail] = m;
  const key = rawWord.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(STATUS_LABELS.idea, key)) return line;
  const label = STATUS_LABELS.idea[key].toLowerCase();
  const body = String(tail || "").trim().replace(/^(?:stopped|paused)\.\s*/i, "").trim();
  return body ? `${day}, ${label}: ${body}` : `${day}, ${label}`;
}

function formatNotesForDisplay(notes) {
  const raw = String(notes ?? "");
  if (!raw.trim()) return "";
  return raw.split(/\r?\n/).map(formatNoteLine).join("\n").trim();
}

const byNewestUpdated = (a, b) =>
  String((b && b.updated_at) || "").localeCompare(String((a && a.updated_at) || "")) ||
  (Number(b && b.id) - Number(a && a.id));

/* ---- tabs (deep-linkable via ?tab=today|priority|experiments|research) ---- */
// Start (data-tab="today") is the default: public plan, live sites and archive
// for everyone; money and open jobs above them when signed in.
const TAB_NAMES = ["today", "priority", "experiments", "research"];
let activeTabName = "today";
function updateCollectorPill() {
  const collectorPill = $("#today-collector-status");
  if (!collectorPill) return;
  const show = activeTabName === "today" && Boolean(state.token) && Boolean(state.today) && !(state.todayError && state.todayError.auth);
  collectorPill.classList.toggle("hidden", !show);
  if (show) {
    const c = state.today.collector;
    collectorPill.textContent = c ? `job search: ${c.status || "unknown"}` : "job search: no run yet";
  }
}
function syncAdminButton() {
  const btn = $("#btn-admin");
  if (btn) btn.textContent = state.token ? "Signed in" : "Sign in";
}
function activateTab(name, push) {
  if (!TAB_NAMES.includes(name)) return;
  activeTabName = name;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  for (const n of TAB_NAMES) $(`#tab-${n}`).classList.toggle("hidden", n !== name);
  // The masthead formula explains opportunity scores; Start ranks jobs by
  // its own score, explained in place.
  const formula = $(".formula");
  if (formula) formula.classList.toggle("hidden", name === "today");
  for (const selector of ["#agent-pill", "#btn-run"]) { const el = $(selector); if (el) el.classList.toggle("hidden", name === "today"); }
  updateCollectorPill();
  if (push) {
    const url = new URL(location.href);
    url.searchParams.set("tab", name);
    history.replaceState(null, "", url);
  }
}
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    activateTab(tab.dataset.tab, true);
    // Runs refetch only where they are shown: actions skip them, so opening
    // the Research tab re-reads the log (+health for its noise line).
    if (tab.dataset.tab === "research") refreshTargets({ opportunities: false, experiments: false }).catch(() => {});
    // Today re-reads its private summary whenever it opens, so a lead moved
    // on the phone shows on the laptop without a reload.
    if (tab.dataset.tab === "today") refreshToday().catch(() => {});
  });
});
activateTab(new URLSearchParams(location.search).get("tab") || "today", false);

/* ---- start tab: public plan, live sites, archive + private money/jobs ---- */
// The default tab shows the public plan, online sites, and paused/stopped ideas
// without sign-in. Money and jobs belong to the owner, so /api/today needs the
// admin token even to read, and nothing private enters browser storage.
const TODAY_LOCKED_NOTE = "Enter the admin token to see your money and open jobs.";
const TODAY_REFUSED_NOTE = "The saved token no longer works. Enter the admin token again.";
const TODAY_COLLECT_REFRESH_MS = 10000; // the collector runs in the worker's waitUntil
const PRODUCTS_RETRY_MS = 1500;
let todaySeq = 0; // a slow answer never paints over a newer one (token change, double tap)
let scrollTopAfterSignIn = false;
let topBriefSeq = 0;
let topBriefFetchedId = null;
let productsSeq = 0;

// API pay_basis and hourly_estimate_usd retain source/estimate provenance.
// Older responses use the same cautious fallback as the shared library.
const LEAD_KIND_HOURS = { labeling: 10, study: 1, bounty: 8, consulting: 40, gig: 10 };
const LEAD_KIND_FALLBACK_HOURLY = { labeling: 30, study: 40, bounty: 20, consulting: 80, gig: 25 };
const leadHourlyEstimate = (l) => {
  const kind = Object.keys(LEAD_KIND_HOURS).includes(l && l.kind) ? l.kind : "gig";
  const annual = /(?:per\s+year|\/\s*(?:year|yr)|annually|annual salary)\b/i.test(String(l && l.pay_text || "")) ? Number(l && l.pay_usd) || 0 : 0;
  if (annual > 0) return { usd: annual / 2000, known: false, stated: false, basis: "Estimate: annual pay over 2,000 assumed working hours" };
  const hourly = Number(l && l.hourly_usd) || 0;
  if (hourly > 0) return { usd: hourly, known: true, stated: true, basis: "Hourly pay as the source states it" };
  const pay = Number(l && l.pay_usd) || 0;
  const hours = Number(l && l.hours) || 0;
  if (pay > 0 && hours > 0) return { usd: pay / hours, known: true, stated: false, basis: `Estimate: $${pay} over ${hours} h` };
  if (pay > 0 && kind !== "consulting") {
    return { usd: pay / LEAD_KIND_HOURS[kind], known: false, stated: false, basis: `Estimate: $${pay} over ${LEAD_KIND_HOURS[kind]} h, typical for ${kind}` };
  }
  return { usd: LEAD_KIND_FALLBACK_HOURLY[kind], known: false, stated: false, basis: `Guess: no pay stated, so a typical ${kind} rate, counted at half weight in the score` };
};

const usdWhole = (n) => `$${groupThousands(Math.round(Number(n) || 0), ",")}`;

// Plain https addresses become links with the host name as text;
// everything else is escaped so untrusted text never becomes markup.
function linkifyText(text) {
  const s = String(text ?? "");
  const re = /https:\/\/[^\s<>"'`]+/gi;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    out += esc(s.slice(last, m.index));
    let raw = m[0];
    let tail = "";
    while (raw.length > 8 && /[.,;:!?)\]}]$/.test(raw)) {
      const ch = raw.slice(-1);
      if (ch === ")" && (raw.match(/\(/g) || []).length >= (raw.match(/\)/g) || []).length) break;
      tail = ch + tail;
      raw = raw.slice(0, -1);
    }
    let href = safeUrl(raw);
    let host = "";
    if (href) {
      try {
        const u = new URL(href);
        if (u.protocol === "https:" && u.hostname) host = u.hostname;
        else href = "";
      } catch { href = ""; }
    }
    out += href && host
      ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(host)}</a>${esc(tail)}`
      : esc(m[0]);
    last = m.index + m[0].length;
  }
  return out + esc(s.slice(last));
}

function monthlyRangeText(lo, hi) {
  const whole = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };
  const a = whole(lo);
  const b = whole(hi);
  if (!a && !b) return "";
  if (!a && b) return `up to ${usdWhole(b)} a month`;
  if (a && !b) return `from ${usdWhole(a)} a month`;
  if (a === b) return `${usdWhole(a)} a month`;
  return `${usdWhole(a)} to ${usdWhole(b)} a month`;
}

function parseStepsList(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  let lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length === 1 && /(?:^|\s)2\.\s/.test(lines[0])) {
    lines = lines[0].split(/\s+(?=\d+\.\s)/).map((s) => s.trim()).filter(Boolean);
  }
  return lines.map((s) => s.replace(/^(?:\d+[.)]\s*|[-*•]\s*)/, "").trim()).filter(Boolean);
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function shortDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  if (!m) return "";
  const mon = SHORT_MONTHS[Number(m[2]) - 1];
  const day = Number(m[3]);
  return mon && day ? `${day} ${mon}` : "";
}
function shortDayTime(iso) {
  const s = String(iso || "");
  const day = shortDay(s);
  const time = /(?:T|\s)(\d{2}:\d{2})/.exec(s);
  if (day && time) return `${day} ${time[1]}`;
  return day || "";
}
const isSourceOld = (iso, now = Date.now()) => {
  const ms = Date.parse(String(iso || ""));
  return Number.isFinite(ms) && (now - ms) > 14 * 86400000;
};
function checkedAgoText(iso, now = Date.now()) {
  const ms = Date.parse(String(iso || ""));
  if (!Number.isFinite(ms)) return "";
  const mins = Math.max(0, Math.floor((now - ms) / 60000));
  if (mins < 1) return "Checked just now";
  if (mins === 1) return "Checked 1 minute ago";
  if (mins < 60) return `Checked ${mins} minutes ago`;
  const hrs = Math.floor(mins / 60);
  return hrs === 1 ? "Checked 1 hour ago" : `Checked ${hrs} hours ago`;
}
function planSourcesList(raw) {
  return briefList(raw).map((s) => {
    if (typeof s !== "object") return linkifyText(s);
    const href = safeUrl(s.url);
    if (href) {
      let fallback = href;
      try { fallback = new URL(href).hostname || href; } catch { /* keep href */ }
      return `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(s.title || fallback)}</a>`;
    }
    return s.title ? esc(s.title) : "";
  }).filter(Boolean);
}
const leadPayHtml = (l) => {
  if (l.pay_text) return esc(l.pay_text);
  const bits = [];
  if (Number(l.pay_usd) > 0) bits.push(usdWhole(l.pay_usd));
  if (Number(l.hourly_usd) > 0) bits.push(`${usdWhole(l.hourly_usd)}/h`);
  if (Number(l.hours) > 0) bits.push(`about ${Number(l.hours)} h`);
  return bits.length ? esc(bits.join(" · ")) : "pay not stated";
};
const leadRateHtml = (l) => {
  const est = leadHourlyEstimate(l);
  const provenance = { stated_hourly: "Source hourly rate", stated_duration: "Rate from stated pay and duration", estimated_duration: "Estimate using assumed duration", estimated_rate: "Estimated rate; hourly pay unverified", estimated_annual_hours: "Estimate using 2,000 annual working hours" }[l.pay_basis];
  const converted = /£|GBP|€|EUR|NOK|\bkr\b/i.test(String(l.pay_text || ""));
  const range = /\d\s*(?:-|–|to)\s*(?:[$£€]|[A-Z]{3})?\s*\d/i.test(String(l.pay_text || ""));
  const rate = `${usdWhole(est.usd)}/h`;
  const label = est.stated && !converted && !range ? rate : `≈ ${rate}${converted ? " converted" : range ? " midpoint" : est.known ? "" : " guess"}`;
  const basis = converted ? "Approximate USD conversion for ranking; original source pay is shown above" : range ? "Midpoint of the stated range for ranking; not a promised rate" : est.basis;
  return `<span class="mono" title="${esc(basis)}">${esc(label)}</span>${provenance ? ` <span class="muted">(${esc(provenance)})</span>` : ""}`;
};
const leadFitHtml = (l) =>
  `<span class="lead-fit"${l.fit_note ? ` title="${esc(l.fit_note)}"` : ""}>fit ${esc(l.fit)}/10</span>`;
const leadDatesHtml = (l, today) => {
  const bits = [];
  const due = String(l.deadline || "").slice(0, 10);
  if (due) bits.push(due < today ? `<span class="lead-due passed">deadline ${esc(due)} passed</span>` : `<span class="lead-due">due ${esc(due)}</span>`);
  const found = String(l.found_at || "").slice(0, 10);
  if (found) bits.push(`found ${esc(found)}`);
  return bits.join(" · ");
};
// Collector and source links are untrusted: only http(s) becomes a link.
const leadTitleHtml = (l) => {
  const href = safeUrl(l.url);
  return href ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(l.title)}</a>` : esc(l.title);
};

// The moves a lead can make from where it stands: new leads get Applied or
// Skip; work in progress gets Doing (once), Won or Lost. Won only marks the
// lead: money is recorded when the payout lands, with its receipt.
const LEAD_ACTIONS = {
  new: [["applied", statusLabel("applied", "job"), ""], ["skipped", "Skip", " ghost"]],
  applied: [["doing", statusLabel("doing", "job"), ""], ["won", statusLabel("won", "job"), ""], ["lost", statusLabel("lost", "job"), " ghost"]],
  doing: [["won", statusLabel("won", "job"), ""], ["lost", statusLabel("lost", "job"), " ghost"]],
};
const LEAD_MOVE_COPY = {
  applied: [`Mark ${statusLabel("applied", "job").toLowerCase()}`, `Marked ${statusLabel("applied", "job").toLowerCase()}`],
  skipped: ["Skip it", statusLabel("skipped", "job")],
  doing: [`Mark as ${statusLabel("doing", "job").toLowerCase()}`, `Marked as ${statusLabel("doing", "job").toLowerCase()}`],
  won: [`Mark as "${statusLabel("won", "job")}"`, `Marked as "${statusLabel("won", "job")}". Record the money when the payout arrives, with its receipt.`],
  lost: [`Mark as "${statusLabel("lost", "job")}"`, `Marked as "${statusLabel("lost", "job")}"`],
};

const todayLeadHtml = (l, rank, today, review = false) => {
  const id = Number(l.id);
  let acts = (LEAD_ACTIONS[l.status] || []).filter(([status]) => !review || status === "skipped").map(([status, label, cls]) =>
    `<button class="btn small${cls}" type="button" data-today-act="lead" data-id="${id}" data-status="${status}">${esc(label)}</button>`).join(" ");
  if (review && l.kind === "study" && (!l.eligibility || l.eligibility.status === "unknown")) acts = `<button class="btn small" type="button" data-today-act="eligibility" data-id="${id}">Review eligibility</button> ` + acts;
  const lastNote = String(l.notes || "").split("\n").map((s) => s.trim()).filter((s) => s && !/^\[eligibility:/.test(s)).pop() || "";
  const dates = leadDatesHtml(l, today);
  return `
    <li class="lead" data-lead-id="${id}">
      <div class="lead-title">${rank ? `<span class="rank">${rank}</span> ` : ""}${leadTitleHtml(l)}${l.status === "new" ? "" : ` ${statusPill(l.status, "job")}`}</div>
      <div class="lead-meta muted">${esc(l.source)} · ${esc(l.kind)} · ${leadPayHtml(l)}</div>
      <div class="lead-meta muted">${leadRateHtml(l)} · score <b class="mono">${esc(l.score)}</b> · ${leadFitHtml(l)}${dates ? ` · ${dates}` : ""}</div>
      ${l.eligibility ? `<div class="lead-meta muted">${esc(l.eligibility.reason)}</div>` : ""}
      ${lastNote ? `<div class="lead-note muted">Note: ${esc(lastNote.slice(0, 160))}</div>` : ""}
      <div class="lead-actions">${acts}</div>
    </li>`;
};

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthLabel = (ym) => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ""));
  const i = m ? Number(m[2]) - 1 : -1;
  return i >= 0 && i < 12 ? `${MONTH_NAMES[i]} ${m[1]}` : String(ym || "");
};
const moneyPartsHtml = (bag, empty) => {
  const parts = currencyParts(bag);
  return parts.length ? parts.map((p) => `<span class="money">${esc(p)}</span>`).join(" · ") : `<span class="muted">${esc(empty)}</span>`;
};
const MONEY_KIND_PILL = {
  refund: `<span class="pill st-lost">refund</span>`,
  fee: `<span class="pill st-paused">fee</span>`,
  transfer: `<span class="pill st-planned" title="Money moving between accounts: listed, never counted">transfer</span>`,
};

function todayMoneyHtml(t) {
  const m = (t && t.money) || {};
  const bySource = m.by_source_this_month && typeof m.by_source_this_month === "object" ? m.by_source_this_month : {};
  const sources = Object.keys(bySource).sort();
  const events = Array.isArray(t.recent_money) ? t.recent_money.slice(0, 8) : [];
  const stat = (label, month, bag, empty, cls) =>
    `<div class="stat${cls}"><span class="stat-label">${label}${month ? ` · ${esc(monthLabel(month))}` : ""}</span><span class="stat-value">${moneyPartsHtml(bag, empty)}</span></div>`;
  return `
    <section class="today-block" aria-labelledby="today-money-h">
      <div class="today-head"><h2 id="today-money-h">Money received</h2>
        <button class="btn small" type="button" data-today-act="record">Record money</button></div>
      <p class="muted today-lede">Only money with a receipt counts. Every amount stays in the currency it was paid in.</p>
      <div class="stat-row">
        ${stat("This month", m.month, m.this_month, "nothing yet", " stat-main")}
        ${stat("Last month", m.previous_month, m.last_month, "nothing", "")}
        ${stat("All time", "", m.all_time, "nothing yet", "")}
      </div>
      <h3>This month by source</h3>
      ${sources.length
        ? `<ul class="by-source">${sources.map((s) => `<li><b>${esc(s)}</b> <span>${moneyPartsHtml(bySource[s], "")}</span></li>`).join("")}</ul>`
        : `<p class="muted">No money recorded this month yet.</p>`}
      <h3>Latest money</h3>
      ${events.length ? `<div class="table-wrap"><table class="ledger money-table">
        <thead><tr><th>Date</th><th>Source</th><th class="num">Amount</th><th>Evidence</th></tr></thead>
        <tbody>${events.map((e) => `
          <tr><td class="mono">${esc(String(e.occurred_at || "").slice(0, 10))}</td>
            <td>${esc(e.source)}${MONEY_KIND_PILL[e.kind] ? ` ${MONEY_KIND_PILL[e.kind]}` : ""}${e.line ? ` <span class="muted">· ${esc(e.line)}</span>` : ""}</td>
            <td class="num money">${esc(fmtMoney(e.amount_cents, e.currency))}</td>
            <td class="muted evidence" title="${esc(e.evidence)}">${esc(String(e.evidence || "").slice(0, 160))}</td></tr>`).join("")}</tbody>
      </table></div>` : `<p class="muted">No money recorded yet. Record a payout when it lands, with its receipt.</p>`}
    </section>`;
}

const leadCanRecommend = (l, today) => l.eligibility ? l.eligibility.status === "confirmed" :
  l.kind !== "study" && Number(l.fit) >= 6 && Boolean(safeUrl(l.url)) && (!l.deadline || l.deadline >= today);

function todayLeadsHtml(t, today) {
  const leads = (Array.isArray(t.leads) ? t.leads : []).filter((l) => leadCanRecommend(l, today));
  const counts = t.lead_counts && typeof t.lead_counts === "object" ? t.lead_counts : {};
  const countLine = ["new", "applied", "doing"].filter((s) => Number(counts[s]) > 0).map((s) => `${Number(counts[s])} ${statusLabel(s, "job").toLowerCase()}`).join(" · ");
  return `
    <section class="today-block" aria-labelledby="today-leads-h">
      <div class="today-head"><h2 id="today-leads-h">Open paid work</h2>${countLine ? `<span class="muted mono">${esc(countLine)}</span>` : ""}</div>
      <p class="muted today-lede">Best first. The score is the pay per hour times how well the work fits. Unclear pay counts half.</p>
      ${leads.length
        ? `<ul class="lead-list">${leads.map((l, i) => todayLeadHtml(l, i + 1, today)).join("")}</ul>` +
          (Number(counts.new) > leads.length ? `<p class="muted">Showing the top ${leads.length} of ${Number(counts.new)} new leads.</p>` : "")
        : `<p class="muted">No new paid work right now. Job search adds listings when it runs, or search below.</p>`}
    </section>`;
}

function todayReviewHtml(t, today) {
  const candidates = [...(Array.isArray(t.needs_review) ? t.needs_review : []), ...(Array.isArray(t.leads) ? t.leads.filter((l) => !leadCanRecommend(l, today)) : [])];
  const rows = [...new Map(candidates.map((l) => [l.id, l])).values()];
  if (!rows.length) return "";
  return `<section class="today-block" aria-labelledby="today-review-h">
    <div class="today-head"><h2 id="today-review-h">Check before spending time</h2></div>
    <p class="muted">Not recommended yet. Look up the country rule, the deadline and how they pay before you spend time.</p>
    <ul class="lead-list">${rows.map((l) => todayLeadHtml(l, null, today, true)).join("")}</ul></section>`;
}

function todayProgressHtml(t, today) {
  const rows = Array.isArray(t.in_progress) ? t.in_progress : [];
  return `
    <section class="today-block" aria-labelledby="today-progress-h">
      <div class="today-head"><h2 id="today-progress-h">In progress</h2></div>
      ${rows.length
        ? `<p class="muted today-lede">${esc(statusLabel("won", "job"))} only marks the lead. Record the money when the payout arrives, with its receipt.</p>` +
          `<ul class="lead-list">${rows.map((l) => todayLeadHtml(l, 0, today)).join("")}</ul>`
        : `<p class="muted">Nothing applied for or in progress yet.</p>`}
    </section>`;
}

const todaySignInHtml = (refused) =>
  `<div class="today-signin"><span>${esc(refused
    ? "The saved token no longer works. Sign in again to see your money and open jobs."
    : "Your money and open jobs are private.")}</span>` +
  `<button class="btn small ghost" type="button" data-today-act="admin">Sign in</button></div>`;

function todayNeedsYourTimeHtml() {
  const head = `<div class="today-head"><h2 id="today-time-h">Needs your time</h2></div>`;
  if (!state.opportunitiesLoaded) {
    return `<section class="today-block" aria-labelledby="today-time-h">${head}<p class="muted">Loading the plan...</p></section>`;
  }
  const top = topOpportunity(state.opportunities);
  if (!top) {
    const msg = (state.apiFailures || []).includes("/api/opportunities")
      ? "Could not load the plan right now."
      : "No active plan right now.";
    return `<section class="today-block" aria-labelledby="today-time-h">${head}<p class="muted">${esc(msg)}</p></section>`;
  }
  const fullBrief = state.topBrief && Number(state.topBrief.id) === Number(top.id) ? state.topBrief.brief : null;
  const range = monthlyRangeText(top.est_monthly_low, top.est_monthly_high);
  const capital = String(top.capital_needed || "").trim();
  const time = String(top.time_to_first_dollar || "").trim();
  const facts = [
    range ? `<li>${esc(range)}</li>` : "",
    capital ? `<li>Cost to start: ${esc(capital)}</li>` : "",
    time ? `<li>First money: ${esc(time)}</li>` : "",
  ].filter(Boolean);
  const steps = parseStepsList((fullBrief && fullBrief.first_steps) || top.brief_first_steps || "");
  const summary = String((fullBrief && fullBrief.summary) || top.brief_summary || "").trim();
  const risks = String((fullBrief && fullBrief.risks) || "").trim();
  const sources = fullBrief ? planSourcesList(fullBrief.sources_json) : [];
  const next = (state.opportunities || [])
    .filter((o) => isActionableIdea(o) && Number(o.id) !== Number(top.id))
    .sort((a, b) => (b.score || 0) - (a.score || 0))
    .slice(0, 6);
  const nextHtml = next.length ? `
      <h3 class="today-subhead">Then, in this order</h3>
      <ol class="line-list next-list">${next.map((o) => {
        const nextRange = monthlyRangeText(o.est_monthly_low, o.est_monthly_high);
        const step = parseStepsList(o.brief_first_steps)[0] || "";
        return `<li>
          <div class="next-head"><button class="link-btn" type="button" data-today-act="line" data-id="${Number(o.id)}">${esc(o.title)}</button>${nextRange ? ` <span class="muted mono">${esc(nextRange)}</span>` : ""}</div>
          ${o.one_liner ? `<div class="muted">${linkifyText(o.one_liner)}</div>` : ""}
          ${step ? `<div class="muted">First step: ${linkifyText(step)}</div>` : ""}
        </li>`;
      }).join("")}</ol>` : "";
  return `
    <section class="today-block" aria-labelledby="today-time-h">
      ${head}
      <h3 class="today-subhead">Do this first</h3>
      <h4 class="plan-title">${esc(top.title)}</h4>
      ${top.one_liner ? `<p class="plan-one-liner muted">${linkifyText(top.one_liner)}</p>` : ""}
      ${facts.length ? `<ul class="plan-facts muted">${facts.join("")}</ul>` : ""}
      ${steps.length ? `<ol class="plan-steps">${steps.map((s) => `<li>${linkifyText(s)}</li>`).join("")}</ol>` : ""}
      ${summary ? `<h4 class="plan-label">Why this one</h4><p class="plan-prose">${linkifyText(summary)}</p>` : ""}
      ${risks ? `<h4 class="plan-label">Know this</h4><p class="plan-prose">${linkifyText(risks)}</p>` : ""}
      ${sources.length ? `<h4 class="plan-label">Sources</h4><ul class="plan-sources">${sources.map((s) => `<li>${s}</li>`).join("")}</ul>` : ""}
      <p class="plan-actions"><button class="btn small" type="button" data-today-act="line" data-id="${Number(top.id)}">Open the full plan</button></p>
      ${nextHtml}
    </section>`;
}

const PRODUCT_STATE_LABEL = {
  up: ["Up", "st-scaling"],
  down: ["Not answering", "st-error"],
  unknown: ["Not checked", "st-paused"],
};
function partnerClicksText(info) {
  if (!info || typeof info !== "object") return "";
  const clicks = info.clicks;
  const days = info.days;
  if (typeof clicks !== "number" || !Number.isInteger(clicks) || clicks < 0) return "";
  if (typeof days !== "number" || !Number.isInteger(days) || days <= 0) return "";
  const unit = days === 1 ? "day" : "days";
  if (clicks === 0) return `No clicks in ${days} ${unit}`;
  if (clicks === 1) return `1 click in ${days} ${unit}`;
  return `${clicks} clicks in ${days} ${unit}`;
}
function todayProductItemHtml(p, apify, partnerClicks) {
  const href = safeUrl(p && p.url);
  const name = href
    ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(p.name)}</a>`
    : esc(p && p.name);
  const [label, cls] = PRODUCT_STATE_LABEL[p && p.state] || PRODUCT_STATE_LABEL.unknown;
  const price = typeof (p && p.price) === "string" ? p.price.trim() : "";
  const hasApify = p && p.id === "apify" && apify && typeof apify.tools === "number" && Number.isFinite(apify.tools)
    && typeof apify.tools_used_30d === "number" && Number.isFinite(apify.tools_used_30d);
  const apifyText = hasApify ? `${Number(apify.tools)} tools, ${Number(apify.tools_used_30d)} of them used in the last 30 days` : "";
  const clicksText = p && p.id === "partner-links" ? partnerClicksText(partnerClicks) : "";
  const meta = [price, apifyText, clicksText].filter(Boolean);
  return `<li>
    <div class="product-row"><b>${name}</b> <span class="pill ${cls}">${label}</span></div>
    ${p && p.text ? `<div class="muted">${esc(p.text)}</div>` : ""}
    ${meta.length ? `<div class="muted product-meta">${esc(meta.join(" · "))}</div>` : ""}
  </li>`;
}
function todaySelfProductsHtml() {
  const head = `<div class="today-head"><h2 id="today-self-h">Runs by itself</h2></div>` +
    `<p class="muted today-lede">Online now, with no work from you. They earn only when someone finds them.</p>`;
  if (!state.productsLoaded) {
    return `<section class="today-block" aria-labelledby="today-self-h">${head}<p class="muted">Checking the sites...</p></section>`;
  }
  if (state.productsError || !state.products) {
    return `<section class="today-block" aria-labelledby="today-self-h">${head}<p class="muted">Could not check the sites right now.</p></section>`;
  }
  const list = Array.isArray(state.products.products) ? state.products.products : [];
  const self = list.filter((p) => p && p.group === "self");
  const apify = state.products.apify;
  const partnerClicks = state.products.partner_clicks;
  const checked = checkedAgoText(state.products.checked_at);
  return `
    <section class="today-block" aria-labelledby="today-self-h">
      ${head}
      ${self.length ? `<ul class="line-list product-list">${self.map((p) => todayProductItemHtml(p, apify, partnerClicks)).join("")}</ul>` : `<p class="muted">Nothing listed here right now.</p>`}
      ${checked ? `<p class="muted product-checked">${esc(checked)}</p>` : ""}
    </section>`;
}
function todayOtherProductsHtml() {
  if (!state.productsLoaded || state.productsError || !state.products) return "";
  const list = Array.isArray(state.products.products) ? state.products.products : [];
  const work = list.filter((p) => p && p.group === "work");
  const demos = list.filter((p) => p && p.group === "demo");
  if (!work.length && !demos.length) return "";
  const apify = state.products.apify;
  const partnerClicks = state.products.partner_clicks;
  return `
    <section class="today-block" aria-labelledby="today-other-products-h">
      <div class="today-head"><h2 id="today-other-products-h">What is online besides</h2></div>
      ${work.length ? `<h3>Paid work, one order at a time</h3><ul class="line-list product-list">${work.map((p) => todayProductItemHtml(p, apify, partnerClicks)).join("")}</ul>` : ""}
      ${demos.length ? `<h3>Demos</h3><ul class="line-list product-list">${demos.map((p) => todayProductItemHtml(p, apify, partnerClicks)).join("")}</ul>` : ""}
    </section>`;
}

function todayArchiveItemHtml(o) {
  const reason = ideaReason(o);
  return `<li>
    <button class="link-btn" type="button" data-today-act="line" data-id="${Number(o.id)}">${esc(o.title)}</button>
    <div class="muted">${linkifyText(reason)}</div>
  </li>`;
}
function todayArchiveGroupHtml(status, id) {
  const items = (state.opportunities || [])
    .filter((o) => o && o.status === status)
    .sort(byNewestUpdated);
  if (!items.length) return "";
  const isOpen = state.openArchiveGroups.has(status);
  const heading = `${statusLabel(status, "idea")} (${items.length})`;
  const listId = `${id}-list`;
  return `
    <section class="today-block" aria-labelledby="${id}">
      <div class="today-head">
        <h2 id="${id}">
          <button class="archive-head-btn" type="button" data-today-act="archive-toggle" data-group="${esc(status)}" aria-expanded="${isOpen ? "true" : "false"}" aria-controls="${listId}">
            <span class="archive-chevron" aria-hidden="true">▸</span>
            <span>${esc(heading)}</span>
          </button>
        </h2>
      </div>
      ${isOpen ? `<ul id="${listId}" class="line-list">${items.map(todayArchiveItemHtml).join("")}</ul>` : `<ul id="${listId}" class="line-list hidden"></ul>`}
    </section>`;
}
function todayArchiveHtml() {
  return todayArchiveGroupHtml("paused", "today-paused-h") +
    todayArchiveGroupHtml("killed", "today-killed-h");
}

function todayCollectorHtml(t) {
  const c = t && t.collector;
  let line = "Job search has not run yet.";
  let detailsHtml = "";
  if (c && typeof c === "object") {
    const when = shortDayTime(c.finished_at || c.started_at);
    const added = Number(c.added) || 0;
    const jobsText = added === 1 ? "1 new job" : added > 1 ? `${added} new jobs` : "no new jobs";
    const ok = c.status === "ok";
    line = `Last run ${esc(when || "at an unknown time")}, ${jobsText}.` +
      (ok ? "" : " Some sources did not answer.");
    if (!ok) {
      const raw = String(c.error || c.status || "").trim();
      if (raw) {
        detailsHtml = `<details class="job-details"><summary>Details</summary><p class="muted mono">${esc(raw)}</p></details>`;
      }
    }
  }
  const sources = Array.isArray(t && t.sources) ? t.sources : [];
  const sourcesHtml = sources.length
    ? `<ul class="source-list">${sources.map((s) => {
      const day = shortDay(s && s.last_seen);
      const old = isSourceOld(s && s.last_seen);
      return `<li>${esc(s && s.source)}, last seen ${esc(day || "unknown")}${old ? ` <span class="pill st-paused">old</span>` : ""}</li>`;
    }).join("")}</ul>`
    : "";
  return `
    <section class="today-block" aria-labelledby="today-collector-h">
      <div class="today-head"><h2 id="today-collector-h">Job search</h2>
        <button class="btn small ghost" type="button" data-today-act="collect">Search for jobs now</button></div>
      <p class="muted">${line}</p>
      ${detailsHtml}
      ${sourcesHtml}
    </section>`;
}

const TODAY_SLOTS = ["private-top", "public-self", "public-plan", "public-other", "public-archive", "private-bottom"];
function ensureTodaySlots() {
  const root = $("#today-root");
  if (!root) return null;
  const slots = {};
  let complete = true;
  for (const name of TODAY_SLOTS) {
    const el = root.querySelector(`[data-today-slot="${name}"]`);
    if (!el) { complete = false; break; }
    slots[name] = el;
  }
  if (complete) return slots;
  root.innerHTML = "";
  for (const name of TODAY_SLOTS) {
    const div = document.createElement("div");
    div.dataset.todaySlot = name;
    root.appendChild(div);
    slots[name] = div;
  }
  return slots;
}

function toggleArchiveGroup(group) {
  if (!group) return;
  if (state.openArchiveGroups.has(group)) state.openArchiveGroups.delete(group);
  else state.openArchiveGroups.add(group);
  renderTodayArchive();
  const next = $(`#today-root button[data-today-act="archive-toggle"][data-group="${group}"]`);
  if (next && typeof next.focus === "function") next.focus();
}

function renderTodayPrivate() {
  const slots = ensureTodaySlots();
  if (!slots) return;
  updateCollectorPill();
  const err = state.todayError;
  if (!state.token) {
    slots["private-top"].innerHTML = todaySignInHtml(false);
    slots["private-bottom"].innerHTML = "";
    return;
  }
  if (err && err.auth) {
    slots["private-top"].innerHTML = todaySignInHtml(true);
    slots["private-bottom"].innerHTML = "";
    return;
  }
  if (!state.today) {
    slots["private-top"].innerHTML = err
      ? `<div class="today-card"><p>Could not load Today: ${esc(err.message)}. See the banner above and retry.</p></div>`
      : `<p class="muted">Loading your money and open jobs...</p>`;
    slots["private-bottom"].innerHTML = "";
    return;
  }
  // A failed refresh keeps the last answer on screen, marked, never blanked.
  const t = state.today;
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(new Date());
  slots["private-top"].innerHTML =
    (err ? `<p class="today-stale">Could not refresh (${esc(err.message)}). Showing what loaded at ${esc(String(t.time || "").slice(11, 16) || "an earlier time")} UTC.</p>` : "") +
    todayMoneyHtml(t) + todayLeadsHtml(t, today) + todayProgressHtml(t, today) + todayReviewHtml(t, today);
  slots["private-bottom"].innerHTML = todayCollectorHtml(t);
}

function renderTodayPlan() {
  const slots = ensureTodaySlots();
  if (!slots) return;
  slots["public-plan"].innerHTML = todayNeedsYourTimeHtml();
}

function renderTodayProducts() {
  const slots = ensureTodaySlots();
  if (!slots) return;
  slots["public-self"].innerHTML = todaySelfProductsHtml();
  slots["public-other"].innerHTML = todayOtherProductsHtml();
}

function renderTodayArchive() {
  const slots = ensureTodaySlots();
  if (!slots) return;
  const slot = slots["public-archive"];
  const next = todayArchiveHtml();
  if (slot.innerHTML !== next) slot.innerHTML = next;
}

function renderToday() {
  renderTodayPrivate();
  renderTodayPlan();
  renderTodayProducts();
  renderTodayArchive();
}

async function loadTopBrief() {
  const top = topOpportunity(state.opportunities);
  if (!top) {
    state.topBrief = null;
    topBriefFetchedId = null;
    return;
  }
  const id = Number(top.id);
  const cached = getCachedDetail(id);
  if (cached) {
    state.topBrief = { id, brief: (Array.isArray(cached.briefs) && cached.briefs[0]) || null };
    topBriefFetchedId = id;
    renderTodayPlan();
    return;
  }
  if (topBriefFetchedId === id) return;
  topBriefFetchedId = id;
  const seq = ++topBriefSeq;
  try {
    const d = await api(`/api/opportunities/${id}`);
    if (seq !== topBriefSeq) return;
    if (d && d.opportunity) setCachedDetail(id, d);
    state.topBrief = { id, brief: (d && Array.isArray(d.briefs) && d.briefs[0]) || null };
    renderTodayPlan();
  } catch {
    // Keep the shortened list texts when the full brief fails.
  }
}

async function refreshProducts() {
  const seq = ++productsSeq;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const d = await api("/api/products");
      if (seq !== productsSeq) return;
      state.products = d && typeof d === "object" && Array.isArray(d.products) ? d : null;
      state.productsError = !state.products;
      break;
    } catch {
      if (seq !== productsSeq) return;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, PRODUCTS_RETRY_MS));
        if (seq !== productsSeq) return;
        continue;
      }
      state.productsError = !state.products;
    }
  }
  state.productsLoaded = true;
  renderTodayProducts();
}

async function refreshToday() {
  const seq = ++todaySeq;
  // Like refreshTargets: only the flag for the fetch about to run clears.
  state.apiFailures = (state.apiFailures || []).filter((f) => f !== "/api/today");
  if (!state.token) {
    scrollTopAfterSignIn = false;
    state.today = null;
    state.todayError = null;
    renderTodayPrivate();
    renderApiErrors();
    return;
  }
  if (!state.today) renderTodayPrivate();
  let loaded = false;
  try {
    const d = await api("/api/today");
    if (seq !== todaySeq) return;
    state.today = d && typeof d === "object" ? d : {};
    state.todayError = null;
    loaded = true;
  } catch (e) {
    if (seq !== todaySeq) return;
    scrollTopAfterSignIn = false;
    if (e && e.status === 401) {
      // A wrong token is no outage: the sign-in line says so and offers the modal.
      state.today = null;
      state.todayError = { auth: true };
    } else {
      state.todayError = { message: String((e && e.message) || "request failed") };
      state.apiFailures.push("/api/today");
    }
  }
  renderTodayPrivate();
  renderApiErrors();
  if (loaded && scrollTopAfterSignIn) {
    scrollTopAfterSignIn = false;
    if (activeTabName === "today" && typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(0, 0);
    }
  }
}

function todayTokenRefused(msg) {
  state.today = null;
  state.todayError = { auth: true };
  renderTodayPrivate();
  toast(msg || "The saved token no longer works. Enter it again.");
}

const findTodayLead = (id) => {
  const t = state.today || {};
  return [...(Array.isArray(t.leads) ? t.leads : []), ...(Array.isArray(t.in_progress) ? t.in_progress : []), ...(Array.isArray(t.needs_review) ? t.needs_review : [])]
    .find((l) => Number(l.id) === Number(id)) || null;
};

// Inline confirm row for a lead move (the inlinePostMortem pattern): an
// optional short note rides along with the status. Empty confirms with no
// note; Cancel or Esc leaves the lead as it is. One open row per lead.
function inlineLeadNote(container, { confirmText, onSubmit }) {
  if (!container) return false;
  const open = container.querySelector(".lead-note-row");
  if (open) open.remove();
  const row = document.createElement("div");
  row.className = "pm-inline lead-note-row";
  const input = document.createElement("input");
  input.type = "text";
  input.dataset.leadNote = "1";
  input.placeholder = "Short note (optional)";
  input.setAttribute("aria-label", "Short note (optional)");
  input.maxLength = 200;
  const ok = document.createElement("button");
  ok.type = "button";
  ok.className = "btn small";
  ok.textContent = confirmText;
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn small ghost";
  cancel.textContent = "Cancel";
  const cleanup = () => row.remove();
  const submit = () => { const note = input.value.trim(); cleanup(); onSubmit(note); };
  ok.addEventListener("click", (ev) => { ev.stopPropagation(); submit(); });
  cancel.addEventListener("click", (ev) => { ev.stopPropagation(); cleanup(); });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    if (ev.key === "Escape") { ev.preventDefault(); cleanup(); }
  });
  row.appendChild(input);
  row.appendChild(ok);
  row.appendChild(cancel);
  container.appendChild(row);
  input.focus();
  return true;
}

function openLeadMove(id, status, anchor) {
  const copy = LEAD_MOVE_COPY[status];
  if (!copy) return;
  const lead = findTodayLead(id);
  if (!lead) { toast("That lead is no longer loaded. Refresh Today and try again."); return; }
  const card = (anchor && anchor.closest && anchor.closest("[data-lead-id]")) || (anchor && anchor.parentElement);
  inlineLeadNote(card, { confirmText: copy[0], onSubmit: (note) => moveLead(lead, status, note) });
}

async function moveLead(lead, status, note) {
  if (!state.token) { openAdminModal(TODAY_LOCKED_NOTE); return; }
  const body = { status };
  if (note) {
    // PATCH replaces notes whole, so a note appends to the notes this card
    // loaded; unknown notes refuse instead of overwriting them.
    if (typeof lead.notes !== "string") { toast("Not saved: this lead's notes did not load. Refresh Today and try again."); return; }
    body.notes = `${lead.notes}${lead.notes ? "\n" : ""}[${new Date().toISOString().slice(0, 10)} ${status}] ${note}`.slice(-4000);
  }
  try {
    await api(`/api/leads/${lead.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    toast(LEAD_MOVE_COPY[status][1]);
    await refreshToday();
  } catch (e) {
    if (e && e.status === 401) return todayTokenRefused();
    toast(`Update failed: ${e.message}`);
  }
}

// The 502 the API returns when the worker refuses or is down carries the
// worker's own status; name it so a failed trigger says where it failed.
const workerStatusBit = (e) =>
  (e && e.body && Number(e.body.worker_status) > 0) ? ` (worker answered ${Number(e.body.worker_status)})` : "";

async function collectLeadsNow(btn) {
  if (!state.token) { openAdminModal(TODAY_LOCKED_NOTE); return; }
  if (btn) { btn.disabled = true; btn.textContent = "Searching..."; }
  try {
    const r = await api("/api/run?job=leads", { method: "POST" });
    toast(`Searching for jobs${r && r.reason ? `: ${r.reason}` : ""}. This page refreshes in ${TODAY_COLLECT_REFRESH_MS / 1000} s.`);
    // Delayed only: the run happens after the 202, so an immediate refresh
    // would repaint the old list.
    setTimeout(() => { refreshToday().catch(() => {}); }, TODAY_COLLECT_REFRESH_MS);
  } catch (e) {
    if (e && e.status === 401) return todayTokenRefused();
    toast(`Job search failed: ${e.message}${workerStatusBit(e)}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Search for jobs now"; }
  }
}

const moneyRejections = (body) =>
  (body && Array.isArray(body.rejected) && body.rejected.length)
    ? body.rejected.map((r) => String((r && r.error) || "rejected")).join("; ") : "";

// Record money: one ledger row per payout that has landed. Evidence is
// required (the API refuses without it), the amount reads through the shared
// parser, and the date is the day it arrived, sent as a plain date so the
// month never shifts with the time zone.
function openStudyEligibility(id) {
  if (!state.token) { openAdminModal(TODAY_LOCKED_NOTE); return; }
  const lead = findTodayLead(id);
  if (!lead || lead.kind !== "study") return;
  const f = showModal(`<h3>Confirm study eligibility</h3>
    <p><b>${esc(lead.title)}</b></p>
    <p class="muted">${leadTitleHtml({ ...lead, title: "Read the source requirements" })}. Confirm only after checking that Norway is eligible and you meet every participant requirement. The study may still reject a screener.</p>
    <label><input id="m-eligible" type="checkbox" required> I checked the source and meet its location and participant requirements.</label>
    <label>Suitability after checking (6–10)<input id="m-eligibility-fit" type="number" min="6" max="10" required value="${Math.max(6, Math.min(10, Number(lead.fit) || 6))}"></label>
    <p class="muted">This adds the study to recommendations. It does not submit an application or record income.</p>
    <div class="actions"><button class="btn ghost" data-modal-cancel="1" type="button">Cancel</button>
      <button class="btn" id="m-confirm-eligibility" type="submit">Confirm eligibility</button></div>`);
  f.addEventListener("submit", async (ev) => {
    if (ev.submitter && ev.submitter.id !== "m-confirm-eligibility") return;
    ev.preventDefault();
    const fit = Number($("#m-eligibility-fit").value);
    if (!$("#m-eligible").checked || !Number.isInteger(fit) || fit < 6 || fit > 10) { toast("Check the requirements and confirm a suitability score from 6 to 10 first."); return; }
    const save = $("#m-confirm-eligibility");
    save.disabled = true;
    try {
      await api(`/api/leads/${lead.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ eligibility: "confirmed", fit }) });
      $("#modal").close();
      toast("Eligibility confirmed. No application sent.");
      await refreshToday();
    } catch (e) {
      if (e && e.status === 401) return todayTokenRefused();
      toast(`Eligibility was not saved: ${e.message}`);
    } finally { save.disabled = false; }
  });
}

function openMoneyModal() {
  if (!state.token) { openAdminModal(TODAY_LOCKED_NOTE); return; }
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const f = showModal(`
    <h3>Record money</h3>
    <p class="muted">Only money with a receipt counts. Record a payout once it has landed, in the currency it was paid in.</p>
    <div class="row">
      <label>Amount<input id="m-amount" required inputmode="decimal" autocomplete="off" placeholder="500, 500,50 or 1 200"></label>
      <label>Currency<select id="m-currency">${["USD", "NOK", "EUR", "GBP"].map((c) => `<option>${c}</option>`).join("")}</select></label>
      <label>Date received<input id="m-date" type="date" required value="${day}" max="${day}"></label>
      <label>Kind<select id="m-kind">
        <option value="income">Income</option>
        <option value="refund">Refund (counts negative)</option>
        <option value="fee">Fee (counts negative)</option>
        <option value="transfer">Transfer (listed, never counted)</option></select></label>
    </div>
    <label>Source<input id="m-msource" required maxlength="40" placeholder="mercor, apify, respondent"></label>
    <label>Evidence<input id="m-evidence" required maxlength="500" placeholder="Payout email 14 Oct, order or payout id"><span class="muted">Required. Only money with a receipt counts, so name the email, order id or payout id.</span></label>
    <label>What earned it (optional)<input id="m-line" maxlength="80" placeholder="lead:12 or a product slug"></label>
    <div class="actions">
      <button class="btn ghost" data-modal-cancel="1" type="button">Cancel</button>
      <button class="btn" id="m-save" value="default" type="submit">Record</button>
    </div>`);
  f.addEventListener("submit", async (ev) => {
    if (ev.submitter && ev.submitter.id !== "m-save") return;
    ev.preventDefault();
    const raw = $("#m-amount").value.trim();
    const cents = parseMoneyInput(raw);
    if (cents === null) { toast(moneyInputError("Amount", raw)); return; }
    if (cents <= 0) { toast("The amount must be more than 0."); return; }
    const source = $("#m-msource").value.trim();
    const evidence = $("#m-evidence").value.trim();
    const occurredAt = $("#m-date").value;
    if (!source || !evidence || !occurredAt) { toast("Source, date and evidence are required: only money with a receipt counts."); return; }
    const currency = $("#m-currency").value;
    const kind = $("#m-kind").value;
    const line = $("#m-line").value.trim();
    const event = { source, amount_cents: cents, currency, occurred_at: occurredAt, evidence, kind, ...(line ? { line } : {}) };
    const save = $("#m-save");
    if (save) save.disabled = true;
    try {
      const r = await api("/api/money", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
      });
      const rejected = moneyRejections(r);
      if (rejected) { toast(`Not recorded: ${rejected}`); return; }
      $("#modal").close();
      toast(Number(r && r.inserted) > 0
        ? `Recorded ${kind === "income" ? "" : `${kind} `}${fmtMoney(cents, currency)} from ${source}`
        : "Already in the ledger, nothing added.");
      await refreshToday();
    } catch (e) {
      if (e && e.status === 401) { todayTokenRefused("The saved token no longer works, so nothing was recorded. Enter it again."); return; }
      const rejected = moneyRejections(e && e.body);
      toast(rejected ? `Not recorded: ${rejected}` : `Record failed: ${e.message}`);
    } finally {
      if (save) save.disabled = false;
    }
  });
}

// One delegated listener: Today repaints wholesale on every refresh.
const todayRoot = $("#today-root");
if (todayRoot) todayRoot.addEventListener("click", (ev) => {
  const b = ev.target && ev.target.closest ? ev.target.closest("button[data-today-act]") : null;
  if (!b) return;
  const act = b.dataset.todayAct;
  if (act === "admin") openAdminModal(state.todayError && state.todayError.auth ? TODAY_REFUSED_NOTE : TODAY_LOCKED_NOTE);
  else if (act === "record") openMoneyModal();
  else if (act === "collect") collectLeadsNow(b);
  else if (act === "line") openDrawer(Number(b.dataset.id));
  else if (act === "eligibility") openStudyEligibility(Number(b.dataset.id));
  else if (act === "lead") openLeadMove(Number(b.dataset.id), b.dataset.status, b);
  else if (act === "archive-toggle") toggleArchiveGroup(b.dataset.group);
});

/* ---- zero-spend starter: hero strip + $0 filter (read-only) ---- */
// A row is zero-spend when capital_needed reads as $0: "$0…" in any spacing,
// or a bare "0", "free", or "none" (case-insensitive; the model writes verbatim).
const isZeroSpend = (o) =>
  /^\s*(\$0|0\b|free\b|none\b)/i.test(String((o && o.capital_needed) || ""));

const isActionableIdea = (o) =>
  Boolean(o) && o.status !== "killed" && o.status !== "paused" && o.status !== "scaling";

const topOpportunity = (opps) =>
  (opps || []).filter(isActionableIdea).sort((a, b) => (b.score || 0) - (a.score || 0))[0] || null;

const firstStepsFirstLine = (brief) =>
  String((brief && brief.first_steps) || "").split("\n").map((s) => s.trim()).filter(Boolean)[0] || "";

// "Start here today" strip: the #1-by-score opportunity with its $/mo range,
// capital to start, and the brief's first next action. The list payload
// already carries the latest brief's first_steps per row (brief_first_steps),
// so the strip reads it directly with no detail fetch. The button deep-links
// into the drawer via openDrawer. When the top pick still carries UNREVIEWED,
// the strip also shows Vet/Kill reusing vetOpportunity / killOpportunity
// (same toasts + refresh); vetted picks keep the drawer link only.
function renderStartHere() {
  const el = $("#start-here");
  if (!el) return;
  const top = topOpportunity(state.opportunities);
  if (!top) {
    // A failed opps fetch must not wipe the last-good cached strip (painted
    // synchronously at boot): keep it until live data wins. Without a cache
    // the strip stays hidden, exactly as today.
    if ((state.apiFailures || []).includes("/api/opportunities")) return;
    el.classList.add("hidden"); el.innerHTML = ""; return;
  }
  paintStartHere(el, top, "");
}

// Single strip painter (round6 Task 2): the live render above and the
// last-good-cache boot paint share this one builder, so copy, buttons, and
// the Vet/Kill gate cannot drift between the two. `top` is the live #1 pick
// or the cached snapshot row (same normalized fields); the cached site
// passes its stale mark, live passes "". The gate is computed once here via
// isNeedsReview — the snapshot bit was saved from the same predicate.
function paintStartHere(el, top, staleMark) {
  const excerpt = firstStepsFirstLine({ first_steps: top.brief_first_steps });
  const nextAction = excerpt || "No brief yet — open the drawer for facts.";
  const needsReview = isNeedsReview(top);
  el.classList.remove("hidden");
  el.innerHTML =
    `<div style="background:var(--green-wash);border:1px solid var(--green);border-radius:8px;padding:10px 12px;margin-bottom:12px">` +
    `<p style="margin:0 0 4px"><b>Start here today:</b> ${esc(top.title)}${staleMark}</p>` +
    `<p class="muted" style="margin:0 0 8px;font-size:13px"><span class="mono">${money(top.est_monthly_low, top.est_monthly_high)}/mo</span>` +
    ` · <span>Capital: ${esc(top.capital_needed || "—")}</span>` +
    ` · <span>Next: ${esc(nextAction)}</span></p>` +
    `<p style="margin:0"><button id="start-here-open" class="btn small" type="button">Open in drawer</button>` +
    (needsReview ? ` <button id="start-here-vet" class="btn small" type="button">Vet</button> <button id="start-here-kill" class="btn small ghost" type="button">Drop</button>` : "") +
    `</p>` +
    `</div>`;
  $("#start-here-open").addEventListener("click", () => openDrawer(top.id));
  if (needsReview) {
    $("#start-here-vet").addEventListener("click", () => vetOpportunity(top.id));
    $("#start-here-kill").addEventListener("click", (ev) => killOpportunity(top.id, ev.currentTarget));
  }
}

/* ---- priority list ---- */
function renderLedger() {
  updateStatusChips();
  renderStartHere();
  if (state.reviewOnly) return renderReview();
  if (state.vettedNoExpOnly) return renderVettedNoExp();
  const zeroMatch = (o) => !state.zeroOnly || isZeroSpend(o);
  const max = Math.max(1, ...state.opportunities.map((o) => o.score || 0));
  if (!state.statusFilter) {
    const active = state.opportunities.filter((o) => o && o.status !== "killed" && zeroMatch(o));
    const dropped = state.opportunities.filter((o) => o && o.status === "killed" && zeroMatch(o)).sort(byNewestUpdated);
    if (!active.length && !dropped.length) {
      $("#ledger-body").innerHTML = state.apiFailures.includes("/api/opportunities")
        ? `<tr><td colspan="10" class="muted">Could not load the priority list — see the banner above and retry.</td></tr>`
        : `<tr><td colspan="10" class="muted">Nothing here. The next run may add some, or add one yourself.</td></tr>`;
    } else {
      const activeHtml = active.map((o, i) => ledgerRowHtml(o, i, max)).join("");
      const droppedCount = dropped.length;
      const droppedNoun = droppedCount === 1 ? "idea" : "ideas";
      const toggleHtml = droppedCount
        ? `<tr class="dropped-toggle-row"><td colspan="10"><div class="dropped-toggle-bar"><span class="muted">${droppedCount} dropped ${droppedNoun}. Most were news or other people's projects, not offers.</span> <button id="ledger-dropped-toggle" class="btn small ghost" type="button" aria-expanded="${state.showDroppedInAll ? "true" : "false"}">${state.showDroppedInAll ? "Hide them" : "Show them"}</button></div></td></tr>`
        : "";
      const droppedHtml = droppedCount && state.showDroppedInAll
        ? dropped.map((o, i) => ledgerRowHtml(o, i, max, " row-dropped")).join("")
        : "";
      $("#ledger-body").innerHTML = activeHtml + toggleHtml + droppedHtml;
    }
  } else {
    let rows = state.opportunities.filter((o) => o && o.status === state.statusFilter && zeroMatch(o));
    if (state.statusFilter === "killed") rows = rows.slice().sort(byNewestUpdated);
    $("#ledger-body").innerHTML = rows.length ? rows.map((o, i) => ledgerRowHtml(o, i, max)).join("")
      : (state.apiFailures.includes("/api/opportunities")
        ? `<tr><td colspan="10" class="muted">Could not load the priority list — see the banner above and retry.</td></tr>`
        : `<tr><td colspan="10" class="muted">Nothing here. The next run may add some, or add one yourself.</td></tr>`);
  }
  document.querySelectorAll("#ledger-body tr.row").forEach((tr) => {
    tr.addEventListener("click", () => openDrawer(Number(tr.dataset.id)));
  });
}

// Plain ledger row (shared by the full list above and the vetted-no-experiment
// filter below): one template, so the filtered rows read identical to the same
// rows unfiltered — same cells, same badges, same drawer click.
const ledgerRowHtml = (o, i, max, extraClass = "") => `
    <tr class="row${extraClass}" data-id="${o.id}">
      <td class="num rank">${i + 1}</td>
      <td><div class="opp-title">${esc(o.title)} <span class="cat muted">· ${esc(o.category)}</span></div>
        <div class="opp-sub">${esc((o.status === "paused" || o.status === "killed") ? ideaReason(o) : (o.one_liner || ""))}</div>${testingBadge(o)}${testingIdleBadge(o)}</td>
      <td>${statusPill(o.status, "idea")}</td>
      <td class="score-cell"><span class="score-num">${esc(o.score)}</span>${noBriefBadge(o)}
        <div class="score-bar"><i style="width:${Math.round(100 * (o.score || 0) / max)}%"></i></div></td>
      <td class="meter-col">${meter(o.value)}</td><td class="meter-col">${meter(o.effort)}</td>
      <td class="meter-col">${meter(o.confidence)}</td><td class="meter-col">${meter(o.fit)}</td>
      <td class="num money">${money(o.est_monthly_low, o.est_monthly_high)}</td>
      <td class="muted">${esc(o.time_to_first_dollar || "—")}</td>
    </tr>`;

// Vetted-no-experiment filter view (audit 2026-09-26-round2 Task 3): the
// health probe's vetted-without-experiment rows through the shared ledger
// template above, with a notice row naming the filter and its Clear button.
// Score bars scale against the full list so they match the unfiltered view.
function renderVettedNoExp() {
  const rows = state.vettedNoExpList.filter((o) => !state.zeroOnly || isZeroSpend(o));
  const max = Math.max(1, ...state.opportunities.map((o) => o.score || 0));
  const notice = `<tr class="filter-notice"><td colspan="10" class="muted">Showing ${rows.length} vetted without experiments <button id="vetted-noexp-clear" class="btn small ghost" type="button">Clear</button></td></tr>`;
  $("#ledger-body").innerHTML = notice + (rows.length ? rows.map((o, i) => ledgerRowHtml(o, i, max)).join("")
    : (state.apiFailures.includes("/api/opportunities")
      ? `<tr><td colspan="10" class="muted">Could not load the priority list — see the banner above and retry.</td></tr>`
      : `<tr><td colspan="10" class="muted">None — every vetted row has an experiment.</td></tr>`));
  document.querySelectorAll("#ledger-body tr.row").forEach((tr) => {
    tr.addEventListener("click", () => openDrawer(Number(tr.dataset.id)));
  });
  const clear = $("#vetted-noexp-clear");
  if (clear) clear.addEventListener("click", () => setVettedNoExpFilter(false));
}

// Vetted-no-experiment list refresh: unlike the review queue this filter
// cannot derive client-side (list rows carry no notes), so while it is open
// every refresh re-fetches it — a just-logged experiment drops its row from
// the view on the next paint. Best-effort: a failed re-fetch keeps the last
// list (the banner already names any opps outage from the main fetch).
async function refreshVettedNoExpList() {
  if (!state.vettedNoExpOnly) return;
  try {
    const d = await api("/api/opportunities?vetted_no_experiment=1&limit=200");
    state.vettedNoExpList = (d && d.opportunities) || [];
  } catch { /* keep the last list */ }
}

// Review decision line: capital + next action + source under each review row,
// so the vet-vs-kill call needs no drawer round-trip. Next hides when the row
// has no brief (brief_first_steps is null-safe from the list API); the source
// falls back to plain text when no URL is stored.
const reviewDecisionLine = (o) => {
  const next = firstStepsFirstLine({ first_steps: o.brief_first_steps });
  const href = safeUrl(o.source_url);
  const source = href
    ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">source</a>`
    : esc(o.source || "");
  const parts = [`Capital: ${esc(o.capital_needed || "—")}`];
  if (next) parts.push(`Next: ${esc(next)}`);
  if (source) parts.push(source);
  return `<div class="review-decision muted">${parts.join(" · ")}</div>`;
};

// Review brief line: the latest brief summary under the decision line, so the
// vet-vs-kill call needs no drawer round-trip. Bare rows read "No brief yet"
// (unproven, not empty); the excerpt is null-safe from the list API.
const reviewBriefLine = (o) => {
  const s = String(o.brief_summary || "").replace(/\s+/g, " ").trim().slice(0, 200);
  return `<div class="review-brief muted">${esc(s || "No brief yet")}</div>`;
};

function renderReview() {
  const rows = state.reviewList.filter((o) => !state.zeroOnly || isZeroSpend(o));
  const max = Math.max(1, ...rows.map((o) => o.score || 0));
  $("#ledger-body").innerHTML = rows.length ? rows.map((o, i) => `
    <tr class="row" data-id="${o.id}" tabindex="0" data-review-row="${o.id}" title="V vets this row · K asks why to drop it">
      <td class="num rank">${i + 1}</td>
      <td><div class="opp-title">${esc(o.title)} <span class="cat muted">· ${esc(o.category)}</span></div>
        <div class="opp-sub">${esc((o.status === "paused" || o.status === "killed") ? ideaReason(o) : (o.one_liner || ""))}</div>
        ${reviewDecisionLine(o)}
        ${reviewBriefLine(o)}
        <div class="review-actions">
          <button class="btn small" data-vet="${o.id}" type="button">Vet</button>
          <button class="btn small" data-vet-starter="${o.id}" type="button">Vet &amp; log starter</button>
          <button class="btn small ghost" data-kill="${o.id}" type="button">Drop</button>
        </div></td>
      <td>${statusPill(o.status, "idea")}</td>
      <td class="score-cell"><span class="score-num">${esc(o.score)}</span>${noBriefBadge(o)}
        <div class="score-bar"><i style="width:${Math.round(100 * (o.score || 0) / max)}%"></i></div></td>
      <td class="meter-col">${meter(o.value)}</td><td class="meter-col">${meter(o.effort)}</td>
      <td class="meter-col">${meter(o.confidence)}</td><td class="meter-col">${meter(o.fit)}</td>
      <td class="num money">${money(o.est_monthly_low, o.est_monthly_high)}</td>
      <td class="muted">${esc(o.time_to_first_dollar || "—")}</td>
    </tr>`).join("")
    : (state.apiFailures.includes("/api/opportunities")
      ? `<tr><td colspan="10" class="muted">Could not load the review queue — see the banner above and retry.</td></tr>`
      : `<tr><td colspan="10" class="muted">Review queue empty. Every proposal has been vetted or dropped.</td></tr>`);
  document.querySelectorAll("#ledger-body tr.row").forEach((tr) => {
    tr.addEventListener("click", () => openDrawer(Number(tr.dataset.id)));
  });
  document.querySelectorAll("[data-vet]").forEach((b) => {
    b.addEventListener("click", (ev) => { ev.stopPropagation(); vetOpportunity(Number(b.dataset.vet)); });
  });
  document.querySelectorAll("[data-vet-starter]").forEach((b) => {
    b.addEventListener("click", (ev) => { ev.stopPropagation(); vetAndLogStarter(Number(b.dataset.vetStarter)); });
  });
  document.querySelectorAll("[data-kill]").forEach((b) => {
    b.addEventListener("click", (ev) => { ev.stopPropagation(); killOpportunity(Number(b.dataset.kill), b); });
  });
}

// Review queue derivation (pure): the main list payload already carries every
// field the chip needs (needs_review, created_at), so the oldest-first queue is
// filtered + sorted client-side with no second fetch. Rows without a parseable
// date sort first, matching the server's oldest ASC on empty strings.
// Review-bit check (F2): list rows carry needs_review (0/1) instead of full
// notes. The bit wins when present; notes are the fallback for detail rows
// and pre-change payloads still in flight.
const isNeedsReview = (o) =>
  o && o.needs_review !== undefined && o.needs_review !== null
    ? Number(o.needs_review) === 1
    : String((o && o.notes) || "").includes("UNREVIEWED");

const deriveReviewList = (opps) =>
  (opps || []).filter(isNeedsReview).sort((a, b) => (Date.parse(a.created_at || "") || 0) - (Date.parse(b.created_at || "") || 0));

async function refreshReview() {
  // Client-side first: identical rows with no round-trip. The unreviewed
  // endpoint stays only as a fallback when the main list hit its limit=200
  // and may hide unreviewed rows past the truncation point.
  let rows = deriveReviewList(state.opportunities);
  try {
    if (state.opportunities.length >= 200) {
      const r = await api("/api/opportunities?unreviewed=1&sort=oldest&limit=200");
      rows = r.opportunities || rows;
    }
  } catch { /* keep the client-side rows */ }
  state.reviewList = rows;
  const el = $("#review-count");
  // On an opps-fetch failure the shell keeps its … placeholder (a 0 here
  // would fabricate an empty queue); the error banner names the failure.
  if (el && !(state.apiFailures || []).includes("/api/opportunities")) el.textContent = state.reviewList.length;
  const ageEl = $("#review-age");
  // Mirror the count guard above: on an opps-fetch failure keep the last-good
  // cached age instead of wiping it to "".
  if (ageEl && !(state.apiFailures || []).includes("/api/opportunities")) ageEl.textContent = oldestReviewAge();
  updateReviewChipTitle();
}

const fmtAgeH = (h) =>
  h < 1 ? " · oldest <1h" : h < 24 ? ` · oldest ${Math.floor(h)}h` : ` · oldest ${Math.floor(h / 24)}d`;

// Oldest unreviewed age for the review chip: prefer /api/health, fall back
// to the oldest row of the already-fetched oldest-first review list.
function oldestReviewAge() {
  if (!state.reviewList.length) return "";
  const h = state.health && state.health.oldest_unreviewed_age_h;
  if (typeof h === "number" && Number.isFinite(h)) return fmtAgeH(h);
  const ms = Date.parse(state.reviewList[0].created_at || "");
  if (!Number.isFinite(ms)) return "";
  return fmtAgeH((Date.now() - ms) / 3600000);
}

// Review chip tooltip: append the without-briefs count from the
// already-fetched health payload so the evidence gap is visible pre-click.
function updateReviewChipTitle() {
  const chip = document.querySelector('.filters .chip[data-review="1"]');
  if (!chip) return;
  const n = state.health && state.health.bare_without_brief;
  chip.title = (typeof n === "number" && Number.isFinite(n))
    ? `${state.reviewList.length} need review · ${n} without briefs`
    : `${state.reviewList.length} need review`;
}

// Backlog pill bit (pure, self-contained for tests): "N to review · oldest
// Xd" from a health-shaped object. "" when the backend never reported a
// count (old backends keep today's pill); the age hides at 0 or when the
// backend never reported it. Same age buckets as fmtAgeH.
const reviewBacklogBit = (health) => {
  const n = health && health.unreviewed;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  const h = health && health.oldest_unreviewed_age_h;
  const age = (n > 0 && typeof h === "number" && Number.isFinite(h))
    ? (h < 1 ? " · oldest <1h" : h < 24 ? ` · oldest ${Math.floor(h)}h` : ` · oldest ${Math.floor(h / 24)}d`)
    : "";
  return `${n} to review${age}`;
};

// Last-verdict pill bit (pure, self-contained for tests): "last verdict Xd
// ago" from a health-shaped object, preferring last_verdict and falling back
// to last_vetted so a kill-heavy clearing still dates its verdict. "never
// vetted" when the backend explicitly reports null (the stall shows its
// verdict age); "" when the backend never reported the keys (old backends
// keep today's pill), when the verdict probe failed (unknown stays unknown —
// the pill tooltip already names failing probes), or when the date is
// unparseable. Day buckets: today / 1d / Nd.
const verdictRecencyBit = (health, now) => {
  if (!health || typeof health !== "object") return "";
  if (Array.isArray(health.health_probe_failures) && health.health_probe_failures.includes("last_vetted")) return "";
  const hasVerdict = Object.prototype.hasOwnProperty.call(health, "last_verdict");
  const hasVetted = Object.prototype.hasOwnProperty.call(health, "last_vetted");
  if (!hasVerdict && !hasVetted) return "";
  const date = health.last_verdict || health.last_vetted || null;
  if (date === null || date === undefined) return "never vetted";
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms)) return "";
  const days = Math.floor((Number(now ?? Date.now()) - ms) / 86400000);
  if (days <= 0) return "last verdict today";
  return `last verdict ${days}d ago`;
};

// Inline one-line post-mortem row: replaces blocking prompt() with an in-page
// input + Confirm/Cancel so a phone keeps context. Empty confirms cancel with
// the row untouched; the API closure gate (result + post_mortem required)
// stays unchanged. Returns false when a row is already open.
function inlinePostMortem(container, { label, placeholder, confirmText, onSubmit, cancelToast }) {
  if (!container) return false;
  if (container.querySelector("[data-pm-input]")) return false;
  const row = document.createElement("div");
  row.className = "pm-inline";
  const input = document.createElement("input");
  input.type = "text";
  input.dataset.pmInput = "1";
  input.placeholder = placeholder || label || "Short reason";
  input.setAttribute("aria-label", label || "Short reason");
  input.maxLength = 200;
  const ok = document.createElement("button");
  ok.type = "button";
  ok.className = "btn small";
  ok.textContent = confirmText || "Confirm";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn small ghost";
  cancel.textContent = "Cancel";
  const cleanup = () => row.remove();
  cancel.addEventListener("click", (ev) => { ev.stopPropagation(); cleanup(); toast(cancelToast); });
  const submit = () => {
    const pm = input.value;
    if (!pm || !pm.trim()) { cleanup(); toast(cancelToast); return; }
    cleanup();
    onSubmit(pm);
  };
  ok.addEventListener("click", (ev) => { ev.stopPropagation(); submit(); });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    if (ev.key === "Escape") { ev.preventDefault(); cleanup(); toast(cancelToast); }
  });
  row.appendChild(input);
  row.appendChild(ok);
  row.appendChild(cancel);
  container.appendChild(row);
  input.focus();
  return true;
}
// Inline $ + one-line close-as-won row: mirrors inlinePostMortem with an added
// human-entered revenue input, so a win costs the same single click as a loss.
// Empty lines cancel with the row untouched. Revenue and spend read through
// parseMoneyInput: unreadable text toasts and keeps the row open (it used to
// store $0 for "500,50", "1,200" or "$500"), and an empty field sends no key,
// so a win never overwrites an amount recorded earlier. The source truncates
// to 120 chars like the modal; empty sends none (no via bit). Returns false
// when a row is already open.
function inlineWinClose(container, { label, placeholder, confirmText, onSubmit, cancelToast }) {
  if (!container) return false;
  if (container.querySelector("[data-pm-input]")) return false;
  const row = document.createElement("div");
  row.className = "pm-inline";
  const amount = document.createElement("input");
  amount.type = "text";
  amount.dataset.winAmount = "1";
  amount.placeholder = "Revenue $ received (optional, e.g. 500)";
  amount.setAttribute("aria-label", "Revenue in dollars");
  amount.inputMode = "decimal";
  const spend = document.createElement("input");
  spend.type = "text";
  spend.dataset.winSpend = "1";
  spend.placeholder = "Spend $ (optional)";
  spend.setAttribute("aria-label", "Spend in dollars");
  spend.inputMode = "decimal";
  const source = document.createElement("input");
  source.type = "text";
  source.dataset.winSource = "1";
  source.placeholder = "Revenue source (optional)";
  source.setAttribute("aria-label", "Revenue source");
  source.maxLength = 120;
  const input = document.createElement("input");
  input.type = "text";
  input.dataset.pmInput = "1";
  input.placeholder = placeholder || label || "Short reason";
  input.setAttribute("aria-label", label || "Short reason");
  input.maxLength = 200;
  const ok = document.createElement("button");
  ok.type = "button";
  ok.className = "btn small";
  ok.textContent = confirmText || "Confirm";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn small ghost";
  cancel.textContent = "Cancel";
  const cleanup = () => row.remove();
  cancel.addEventListener("click", (ev) => { ev.stopPropagation(); cleanup(); toast(cancelToast); });
  const submit = () => {
    const pm = input.value;
    if (!pm || !pm.trim()) { cleanup(); toast(cancelToast); return; }
    const amountRaw = amount.value.trim();
    const revenueCents = amountRaw === "" ? null : parseMoneyInput(amountRaw);
    if (amountRaw !== "" && revenueCents === null) { toast(moneyInputError("Revenue", amountRaw)); amount.focus(); return; }
    const revenueSource = source.value.trim().slice(0, 120);
    const spendRaw = spend.value.trim();
    const spentCents = spendRaw === "" ? null : parseMoneyInput(spendRaw);
    if (spendRaw !== "" && spentCents === null) { toast(moneyInputError("Spend", spendRaw)); spend.focus(); return; }
    cleanup();
    onSubmit(pm, revenueCents, revenueSource, spentCents);
  };
  ok.addEventListener("click", (ev) => { ev.stopPropagation(); submit(); });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    if (ev.key === "Escape") { ev.preventDefault(); cleanup(); toast(cancelToast); }
  });
  amount.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    if (ev.key === "Escape") { ev.preventDefault(); cleanup(); toast(cancelToast); }
  });
  spend.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    if (ev.key === "Escape") { ev.preventDefault(); cleanup(); toast(cancelToast); }
  });
  source.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    if (ev.key === "Escape") { ev.preventDefault(); cleanup(); toast(cancelToast); }
  });
  row.appendChild(amount);
  row.appendChild(spend);
  row.appendChild(source);
  row.appendChild(input);
  row.appendChild(ok);
  row.appendChild(cancel);
  container.appendChild(row);
  amount.focus();
  return true;
}

function cleanUnreviewed(notes) {
  return String(notes || "").replace(/UNREVIEWED,?\s*/g, "").trim();
}

// Shared vetted tag (finding 6): the [YYYY-MM-DD vetted] tag is the health
// contract vetted_last_7d counts, so both Vet paths build it here — one edit
// point, no silent divergence.
function vettedNotes(notes) {
  const day = new Date().toISOString().slice(0, 10);
  return `${cleanUnreviewed(notes)}\n[${day} vetted] Human vetted; cap lifted.`.trim().slice(-8000);
}

// Review detail prefetch (audit 2026-09-20-round3 Task 1; round5 Task 1
// re-arms the focused row itself): each V/K verdict costs a detail GET plus
// the PATCH. The detail GET for row N+1 is predictable — the review queue is
// oldest-first and verdicts advance in order — so verdicting row N prefetches
// row N+1 in the background, and focusing row N re-arms N itself plus N+1
// (the post-refresh focus lands after the wholesale wipe, so the next verdict
// costs only its PATCH). The cache holds
// notes only (never rendered), goes stale after 5 min, and is dropped
// wholesale on every opportunities refresh; a failed PATCH keeps the row
// visible with the existing "<Action> failed" toast, exactly as today.
const DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const detailCache = new Map(); // id -> { notes, detail, at }
function getCachedDetailNotes(id, now = Date.now()) {
  const hit = detailCache.get(id);
  if (!hit) return null;
  if (!Number.isFinite(hit.at) || now - hit.at > DETAIL_CACHE_TTL_MS) { detailCache.delete(id); return null; }
  return hit.notes;
}
function setCachedDetailNotes(id, notes, now = Date.now()) {
  const prev = detailCache.get(id);
  detailCache.set(id, { notes: String(notes ?? ""), detail: prev ? prev.detail : null, at: now });
}
function getCachedDetail(id, now = Date.now()) {
  const hit = detailCache.get(id);
  if (!hit || !hit.detail) return null;
  if (!Number.isFinite(hit.at) || now - hit.at > DETAIL_CACHE_TTL_MS) { detailCache.delete(id); return null; }
  return hit.detail;
}
function setCachedDetail(id, detail, now = Date.now()) {
  const notes = detail && detail.opportunity ? detail.opportunity.notes : "";
  detailCache.set(id, { notes: String(notes ?? ""), detail, at: now });
}
// Invalidation: one id after its verdict commits (the row left the queue),
// everything when a refresh replaces the list rows.
function invalidateDetailCache(id) {
  if (id === undefined || id === null) detailCache.clear();
  else detailCache.delete(id);
}
// Next review id after `id` in the oldest-first queue, or null at the end.
function nextReviewId(id) {
  const ids = (state.reviewList || []).map((o) => o.id);
  const at = ids.indexOf(id);
  return at === -1 || at + 1 >= ids.length ? null : ids[at + 1];
}
// Fire-and-forget: reads are public, so no token gate; failures stay silent
// (the verdict fetch below is the honest path and keeps its toast). Never
// awaited — the verdict must stay one round trip on a cache hit.
function prefetchReviewDetail(id) {
  if (id === null || id === undefined) return;
  if (getCachedDetailNotes(id) !== null) return;
  api(`/api/opportunities/${id}`).then((d) => {
    if (d && d.opportunity) setCachedDetail(id, d);
  }).catch(() => {});
}

// Detail-before-write (F2): list rows no longer ship notes, so Vet, Starter,
// and Kill share one token-gated detail fetch that stashes full notes on the
// list row for the write below. Returns the row, or null (after the modal or
// a "<Action> failed" toast) when the caller must return early. The
// prefetch cache above serves repeat/focused rows; the post-write refresh
// replaces the row and drops the cache.
async function fetchDetailForWrite(id, actionLabel) {
  if (!state.token) { openAdminModal("Enter the admin token first."); return null; }
  const o = state.reviewList.find((x) => x.id === id) || state.opportunities.find((x) => x.id === id);
  // Cold-boot guard (audit 2026-09-20-round5 Task 2): the last-good strip
  // renders tappable Vet/Kill before the first refresh fills the lists. A
  // tap then is unloaded, not failed — say so and return before the wasted
  // GET instead of vanishing silently. The token gate above stays first.
  if (!o) { toast("List still loading — try again in a moment."); return null; }
  prefetchReviewDetail(nextReviewId(id)); // verdicting N warms N+1; never awaited
  const cached = getCachedDetailNotes(id);
  if (cached !== null) {
    if (o) o.notes = cached;
    return o || null;
  }
  try {
    const d = await api(`/api/opportunities/${id}`);
    if (o && d && d.opportunity) {
      o.notes = d.opportunity.notes || "";
      setCachedDetailNotes(id, o.notes);
    }
    return o || null;
  } catch (e) { toast(`${actionLabel} failed: ${e.message}`); return null; }
}

// Writes build notes from the row fetchDetailForWrite filled, passed through:
// a refresh while the detail GET (or the post-mortem typing) is in flight
// swaps the list rows for note-less copies, and notes built from undefined
// would wipe the real ones. Unknown notes refuse instead of writing.
const notesUnknown = (o) => !o || typeof o.notes !== "string";
const findListRow = (id) => state.reviewList.find((x) => x.id === id) || state.opportunities.find((x) => x.id === id);

async function vetOpportunity(id) {
  const row = await fetchDetailForWrite(id, "Vet");
  if (!row) return;
  return vetOpportunityInner(id, row);
}

async function vetOpportunityInner(id, row = null) {
  if (!state.token) return openAdminModal("Enter the admin token first.");
  const o = row || findListRow(id);
  if (!o) return;
  if (notesUnknown(o)) { toast("Vet failed: the notes did not load, so nothing was written. Try again."); return; }
  const notes = vettedNotes(o.notes);
  const orderBefore = state.reviewList.map((x) => x.id);
  try {
    await api(`/api/opportunities/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ notes }),
    });
    toast(`Vetted. Log the experiment or move to ${statusLabel("testing", "idea")}.`, { label: "Log experiment", onClick: () => openExperimentModal(null, id) });
    await refreshTargets({ experiments: false, runs: false });
    await refreshReview();
    if (state.reviewOnly) renderLedger();
    advanceReviewFocus(id, orderBefore);
  } catch (e) { toast(`Vet failed: ${e.message}`); }
}

// One-tap Vet & log starter: vets the row, POSTs a planned starter experiment
// prefilled from the row (name/hypothesis/metric; every field stays editable
// via Update), and flips the row to testing — the same three calls the human
// makes today (Vet PATCH, Log experiment POST, admin status PATCH), composed
// behind one tap. Token-gated like vetOpportunity; the toast carries a Start
// shortcut for the created experiment. Human-pressed, one decision.
// Planned-starter resume (audit 2026-09-20-round4 Task 1): a tap that dies
// after the POST leaves a planned starter behind, and createExperiment
// enforces no name uniqueness — so a retry resumes the starter it finds
// instead of POSTing a second identical row. Pure scan: matches a planned
// experiment for this row carrying the exact starter name; running/won/lost
// rows never match (a retry resumes only the unstarted row it may have left,
// never a live experiment).
const findPlannedStarter = (experiments, opportunityId, starterName) =>
  (experiments || []).find((e) =>
    String(e.opportunity_id) === String(opportunityId) &&
    e.status === "planned" &&
    String(e.name || "") === String(starterName)) || null;

// State first (fresh after any refresh), one GET when the in-memory list
// misses: the failed tap never refreshed, so state.experiments cannot see
// the starter it just left. A failed GET aborts the tap with the existing
// "Starter failed" toast — never POST blind.
async function findStarterForResume(id, starterName) {
  const inState = findPlannedStarter(state.experiments, id, starterName);
  if (inState) return inState;
  const d = await api(`/api/experiments?opportunity_id=${id}`);
  return findPlannedStarter((d && d.experiments) || [], id, starterName);
}

// Missing-money-column hint (audit 2026-09-20-round3 Task 3): experiment
// writes against a pre-money D1 503 with `missing column: revenue_cents` (or
// spent_cents). Pure: map exactly those two to the same migration one-liner
// the health banner shows, so the write failure names the fix; everything
// else — revenue_source, timeouts, HTTP errors — passes through byte-identical
// (an empty suffix). Shared by the five experiment-write catches below
// (starter, Start, Lose, Win, modal save); opportunity writes never hint.
const missingMoneyColumnHint = (msg) =>
  /missing column:\s*(revenue_cents|spent_cents)\b/.test(String(msg ?? ""))
    ? " — schema migration disabled (set ALLOW_SCHEMA_MIGRATION=1 to add missing columns)"
    : "";

// $0 starter templates (audit 2026-09-26-round2 Task 2): the three queued
// drafts define exact modal values for their seed rows, so Vet & log starter
// prefills those instead of the generic name/metric/target when the row slug
// matches. Every field stays editable via Update; unknown slugs keep the
// generic prefill byte-identical. Values copied from the drafts (name/metric
// from "Logging it", hypothesis from "Hypothesis"); each target is the
// draft's own 1+ bar (named in "Logging it" for the channel/SERP censuses,
// in the Decide step for the buyer-signal census, whose Logging section
// names no target). The drafts stay the source of truth — content tests pin
// the copy word-for-word.
const STARTER_TEMPLATES = {
  "digital-products-prompts": {
    name: "Buyer-signal census: 10 prompt niches",
    hypothesis: "At least one of 10 reviewed prompt-pack niches shows two or more independent paying-buyer signals visible on public pages alone (a marketplace listing with visible sales or reviews, a public \"I paid for X\" post, a priced competitor with a changelog younger than 90 days). Falsified if zero niches pass.",
    metric: "passing niches (0–10)",
    target: "1+ passing niches",
  },
  "faceless-youtube-ai": {
    name: "Channel census: 10 faceless niches",
    hypothesis: "At least one of 10 reviewed faceless niches shows two or more independent monetization signals visible on public pages alone (a channel with visible subscriber counts and a steady upload cadence, a video description carrying affiliate links or a sponsor mention, a niche with three or more active channels uploading in the last 30 days). Falsified if zero niches pass.",
    metric: "passing niches (0–10)",
    target: "1+ passing niches",
  },
  "ai-seo-content-sites": {
    name: "SERP census: 10 programmatic niches",
    hypothesis: "At least one of 10 reviewed programmatic niches shows two or more independent traffic-monetization signals visible on public pages alone (a ranking page with visible affiliate links or display ads, a keyword whose top results include two or more thin programmatic pages, a niche with a public traffic estimate attached to a monetized page). Falsified if zero niches pass.",
    metric: "passing niches (0–10)",
    target: "1+ passing niches",
  },
};

// Modal starter prefill (audit 2026-09-26-round3 Task 1): the generic
// Log-experiment modal shares the draft values with Vet & log starter. Pure
// over the opportunity list + selected id: a template slug returns the
// draft's exact name/hypothesis/metric/target, anything else returns blanks.
// Never touches status — the owner flips to testing in the drawer.
function modalStarterPrefill(opps, oppId) {
  const o = (opps || []).find((x) => String(x.id) === String(oppId));
  const t = o ? STARTER_TEMPLATES[o.slug] : null;
  if (!t) return { name: "", hypothesis: "", metric: "", target: "" };
  return { name: t.name, hypothesis: t.hypothesis, metric: t.metric, target: t.target };
}

async function vetAndLogStarter(id) {
  const row = await fetchDetailForWrite(id, "Starter");
  if (!row) return;
  return vetAndLogStarterInner(id, row);
}

async function vetAndLogStarterInner(id, row = null) {
  if (!state.token) return openAdminModal("Enter the admin token first.");
  // Same notes rule as Vet (inline: the starter block is also tested alone).
  const o = row || state.reviewList.find((x) => x.id === id) || state.opportunities.find((x) => x.id === id);
  if (!o) return;
  if (typeof o.notes !== "string") { toast("Starter failed: the notes did not load, so nothing was written. Try again."); return; }
  const notes = vettedNotes(o.notes);
  const template = STARTER_TEMPLATES[o.slug] || null;
  const starterName = (template ? template.name : `Starter: ${o.title}`).slice(0, 200);
  const starterHypothesis = String(template ? template.hypothesis : (o.one_liner || firstStepsFirstLine({ first_steps: o.brief_first_steps }) || `Smallest paid test of ${o.title}`)).slice(0, 8000);
  const orderBefore = state.reviewList.map((x) => x.id);
  try {
    await api(`/api/opportunities/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ notes }),
    });
    // Retry-safe: resume the planned starter a failed tap left behind
    // instead of POSTing a second identical row.
    const resumed = await findStarterForResume(id, starterName);
    const created = resumed || await api("/api/experiments", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        opportunity_id: id, name: starterName, hypothesis: starterHypothesis,
        status: "planned", metric: template ? template.metric : "replies; revenue",
        target: template ? template.target : `First $ toward ${money(o.est_monthly_low, o.est_monthly_high)}/mo`,
      }),
    });
    await api(`/api/opportunities/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "testing" }),
    });
    toast(`Vetted. Starter logged, moved to ${statusLabel("testing", "idea")}.`, { label: "Start", onClick: () => startExperiment(created.id) });
    await refreshTargets({ runs: false });
    await refreshReview();
    if (state.reviewOnly) renderLedger();
    advanceReviewFocus(id, orderBefore);
  } catch (e) { toast(`Starter failed: ${e.message}${missingMoneyColumnHint(e.message)}`); }
}

async function killOpportunity(id, anchorEl) {
  const row = await fetchDetailForWrite(id, "Drop");
  if (!row) return;
  return killOpportunityInner(id, anchorEl, row);
}

async function killOpportunityInner(id, anchorEl, row = null) {
  if (!state.token) return openAdminModal("Enter the admin token first.");
  const killContainer = (anchorEl ? (anchorEl.closest(".review-actions") || anchorEl.closest(".card") || anchorEl.parentElement) : null) || document.querySelector("#ledger-body") || document.body;
  const doKill = async (pm) => {
  // (cancel handled by inline row: empty still cancels, row untouched)
  const o = row || findListRow(id);
  if (!o) return;
  if (notesUnknown(o)) { toast("Drop failed: the notes did not load, so nothing was written. Try again."); return; }
  const day = new Date().toISOString().slice(0, 10);
  const notes = `${cleanUnreviewed(o.notes)}\n[${day} killed] ${pm.trim()}`.trim().slice(-8000);
  const orderBefore = state.reviewList.map((x) => x.id);
  try {
    await api(`/api/opportunities/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "killed", notes }),
    });
    toast("Dropped. The reason is saved.");
    await refreshTargets({ experiments: false, runs: false });
    await refreshReview();
    if (state.reviewOnly) renderLedger();
    advanceReviewFocus(id, orderBefore);
    if (state.detail) openDrawer(state.detail.opportunity.id);
  } catch (e) { toast(`Drop failed: ${e.message}`); }
  };
  inlinePostMortem(killContainer, { label: "Why drop it?", placeholder: "Why drop it?", confirmText: "Drop", onSubmit: (pm) => doKill(pm), cancelToast: "Drop cancelled. Write a short reason first." });
}

/* ---- review triage mode: V/K + auto-advance (one human verdict per keypress) ---- */
// The queue drains one verdict at a time: V vets the focused review row and
// focuses the next unreviewed row; K opens the inline post-mortem on the
// focused row, and Confirm kills + advances while Cancel/Esc keeps the row
// (the inline row owns cancel). Both keys reuse vetOpportunity /
// killOpportunity, so the token gate, toasts, and refreshes are unchanged and
// the buttons and drawer paths are untouched. Nothing here vets without a
// keypress: no timer, no loop over the queue, no bulk call.
function focusedReviewId() {
  const el = document.activeElement;
  const tr = el && el.closest ? el.closest('#ledger-body tr.row[data-id]') : null;
  return tr ? Number(tr.dataset.id) : null;
}

// Next focus target after a verdict (pure over the refreshed review list):
// the first remaining row after the verdict id in the pre-verdict order,
// else the first remaining row, else null for the empty-queue line.
function nextReviewIdAfter(orderBefore, verdictId) {
  const ids = orderBefore || [];
  const remaining = new Set((state.reviewList || []).map((o) => o.id));
  const start = ids.indexOf(verdictId);
  for (let i = start + 1; i < ids.length; i++) {
    if (remaining.has(ids[i])) return ids[i];
  }
  for (const id of ids) {
    if (remaining.has(id)) return id;
  }
  return null;
}

function focusReviewRow(id) {
  if (id === null || id === undefined) {
    const cell = document.querySelector("#ledger-body td");
    if (cell) { cell.tabIndex = -1; cell.focus(); }
    return;
  }
  const tr = document.querySelector(`#ledger-body tr.row[data-id="${id}"]`);
  if (tr) tr.focus();
  prefetchReviewDetail(id); // focusing N re-arms N itself post-refresh; never awaited
  prefetchReviewDetail(nextReviewId(id)); // focusing N warms N+1; never awaited
}

function advanceReviewFocus(verdictId, orderBefore) {
  if (!state.reviewOnly) return;
  focusReviewRow(nextReviewIdAfter(orderBefore, verdictId));
}

function handleReviewKey(ev) {
  if (!state.reviewOnly) return;
  // Holding V or K auto-repeats keydown: only the first press is a verdict.
  if (!ev || ev.repeat || ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const t = ev.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
  if (t && t.closest && (t.closest(".pm-inline") || t.closest("dialog") || t.closest("#drawer"))) return;
  const key = String(ev.key || "").toLowerCase();
  if (key !== "v" && key !== "k") return;
  const id = focusedReviewId();
  if (id === null || id === undefined || Number.isNaN(id)) return;
  ev.preventDefault();
  if (key === "v") { vetOpportunity(id); return; }
  const tr = document.querySelector(`#ledger-body tr.row[data-id="${id}"]`);
  killOpportunity(id, (tr && tr.querySelector(".review-actions")) || tr);
}
document.addEventListener("keydown", handleReviewKey);

document.querySelectorAll(".filters .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    if (chip.dataset.zero) {
      state.zeroOnly = !state.zeroOnly;
      chip.classList.toggle("active", state.zeroOnly);
      renderLedger();
      return;
    }
    document.querySelectorAll(".filters .chip").forEach((c) => { if (!c.dataset.zero) c.classList.remove("active"); });
    chip.classList.add("active");
    const zeroChip = document.querySelector('.filters .chip[data-zero="1"]');
    if (zeroChip) zeroChip.classList.toggle("active", !!state.zeroOnly);
    if (chip.dataset.review) {
      state.reviewOnly = true;
      state.vettedNoExpOnly = false;
      state.statusFilter = "";
      refreshReview().then(renderLedger);
      return;
    }
    state.reviewOnly = false;
    state.vettedNoExpOnly = false;
    state.statusFilter = chip.dataset.status;
    renderLedger();
  });
});

function updateStatusChips() {
  const chips = document.querySelectorAll(".filters .chip[data-status]");
  const loaded = state.opportunitiesLoaded && !(state.apiFailures || []).includes("/api/opportunities");
  const opps = state.opportunities || [];
  chips.forEach((chip) => {
    const st = chip.dataset.status;
    const label = st === "" ? "All" : statusLabel(st, "idea");
    const chosen = !state.reviewOnly && !state.vettedNoExpOnly && state.statusFilter === st;
    chip.setAttribute("aria-pressed", chosen ? "true" : "false");
    if (!loaded) {
      chip.textContent = label;
      chip.classList.remove("hidden");
      return;
    }
    const count = st === ""
      ? opps.filter((o) => o && o.status !== "killed").length
      : opps.filter((o) => o && o.status === st).length;
    chip.textContent = `${label} ${count}`;
    chip.classList.toggle("hidden", st !== "" && count === 0 && !chosen);
  });
}

const ledgerBodyEl = $("#ledger-body");
if (ledgerBodyEl) ledgerBodyEl.addEventListener("click", (ev) => {
  const toggle = ev.target && ev.target.closest ? ev.target.closest("#ledger-dropped-toggle") : null;
  if (!toggle) return;
  ev.stopPropagation();
  state.showDroppedInAll = !state.showDroppedInAll;
  renderLedger();
  const next = $("#ledger-dropped-toggle");
  if (next && typeof next.focus === "function") next.focus();
});

// Filter switch behind the week-line button and the notice Clear button
// (audit 2026-09-26-round2 Task 3): opening fetches the server-side list and
// jumps to the Priority tab (the filter owns the view, so review/status
// chips deactivate); closing restores the full list. A failed open keeps the
// empty list with its toast — never a fabricated full one. Lives after the
// chip handler so the handler keeps the file's first chip-query literal,
// which test slices use as a block boundary.
async function setVettedNoExpFilter(on) {
  state.vettedNoExpOnly = !!on;
  if (on) {
    state.reviewOnly = false;
    state.statusFilter = "";
    document.querySelectorAll(".filters .chip").forEach((c) => { if (!c.dataset.zero) c.classList.remove("active"); });
    try {
      const d = await api("/api/opportunities?vetted_no_experiment=1&limit=200");
      state.vettedNoExpList = (d && d.opportunities) || [];
    } catch (e) {
      state.vettedNoExpList = [];
      toast(`Filter failed: ${e.message}`);
    }
    activateTab("priority", true);
  }
  renderLedger();
  renderExperiments();
}

/* ---- experiments board ---- */
const EXP_COLS = ["running", "planned", "won", "lost", "paused"].map((s) => [s, statusLabel(s, "experiment")]);

// Stale-first age chip for open experiments (days_in_status from the API).
const ageChip = (e) =>
  (e.status === "planned" || e.status === "running") && Number.isFinite(e.days_in_status)
    ? ` <span class="age-chip" title="Days in ${esc(statusLabel(e.status, "experiment"))}">${e.days_in_status}d</span>` : "";

// Stalest open (planned/running) non-orphaned experiment by days_in_status,
// or null when every open card is fresh, closed, or orphaned.
const stalestOpenExp = (exps) => {
  const open = (exps || []).filter((e) =>
    (e.status === "planned" || e.status === "running") && !e.orphaned &&
    Number.isFinite(e.days_in_status));
  open.sort((a, b) => b.days_in_status - a.days_in_status);
  return open[0] || null;
};

// Fallback decisions/week from the already-loaded experiments list (no new
// request): won/lost rows with ended_at inside 7d. Mirrors the API's
// decisions_last_7d window so the header stays honest when the decisions probe
// fails; health numbers win whenever present (see renderExperiments).
const fallbackDecisions = (exps) => {
  const cutoff = Date.now() - 7 * 86400000;
  let n = 0;
  for (const e of (exps || [])) {
    if (e.status !== "won" && e.status !== "lost") continue;
    const ms = Date.parse(String(e.ended_at || ""));
    if (Number.isFinite(ms) && ms >= cutoff) n++;
  }
  return n;
};

// Nudge deep-link (read-only): switch to the Experiments tab and
// highlight/scroll to the stalest card so the next move is one tap away.
// No auto-transitions — the human still presses Start.
function focusNudgeCard(nudge) {
  activateTab("experiments", true);
  const card = document.querySelector(`#board .card[data-id="${nudge.id}"]`);
  if (!card) return;
  card.scrollIntoView({ block: "nearest" });
  card.style.borderColor = "var(--green)";
  card.style.borderWidth = "2px";
}

// One-click Start for planned experiments: a single PATCH to running (the API
// stamps started_at; won/lost still require result + post-mortem). Token-gated
// like vetOpportunity; orphaned cards never render the button.
// First candidate to start: 'Spec-ad sprint: 10 brands, 10 free ads'
// (d1/seed.sql) — a human still presses it.
async function startExperiment(id) {
  if (!state.token) return openAdminModal("Enter the admin token first.");
  try {
    await api(`/api/experiments/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "running" }),
    });
    toast("Experiment started");
    await refreshTargets({ opportunities: false, runs: false });
  } catch (e) { toast(`Start failed: ${e.message}${missingMoneyColumnHint(e.message)}`); }
}

// One-click Lose for planned/running experiments: one inline input for the
// post-mortem line, then a single PATCH to lost sending that line as both
// result and post_mortem so the API closure gate holds unchanged. Token-gated
// like startExperiment; orphaned cards never render the button; an empty
// inline line cancels with the row untouched. Human-pressed, one decision.
async function loseExperiment(id, anchorEl) {
  if (!state.token) return openAdminModal("Enter the admin token first.");
  const loseContainer = (anchorEl ? (anchorEl.closest(".card") || anchorEl.closest(".review-actions") || anchorEl.parentElement) : null) || document.querySelector("#board") || document.body;
  const doLose = async (pm) => {
  // (cancel handled by inline row: empty still cancels, row untouched)
  try {
    await api(`/api/experiments/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "lost", result: pm.trim(), post_mortem: pm.trim() }),
    });
    toast(`Experiment marked as ${statusLabel("lost", "experiment")}.`);
    await refreshTargets({ runs: false });
  } catch (e) { toast(`Close failed: ${e.message}${missingMoneyColumnHint(e.message)}`); }
  };
  inlinePostMortem(loseContainer, { label: "Why did it not work?", placeholder: "Short reason why it did not work", confirmText: statusLabel("lost", "experiment"), onSubmit: (pm) => doLose(pm), cancelToast: "Close cancelled. Write a short reason first." });
}

// One-click Win for planned/running experiments: one inline $ amount, one
// optional spend, one optional source line, one inline line, then a single
// PATCH to won sending that line as both result and post_mortem, plus the
// human-entered amount as revenue_cents and the source as revenue_source
// when they were typed, so the API closure gate holds unchanged (ended_at
// stamped by the API). Token-gated like loseExperiment; orphaned cards never
// render the button; an empty inline line cancels with the row untouched;
// unreadable amounts keep the row open. Empty money or source fields send no
// key, so the API keeps the row's existing values: an amount entered in the
// modal earlier is never clobbered. Human-pressed, one decision.
// Old-schema honesty (audit 2026-09-20-round7 Task 2): experiment writes
// against a table missing revenue_source retry without it and name the loss
// in `dropped` — the success toast then says so instead of smiling.
const droppedSourceOf = (saved) =>
  !!(saved && Array.isArray(saved.dropped) && saved.dropped.includes("revenue_source"));
const droppedSourceSuffix = " — revenue source dropped (needs the revenue_source migration: Cloudflare secrets + redeploy, then re-enter it)";

async function winExperiment(id, anchorEl) {
  if (!state.token) return openAdminModal("Enter the admin token first.");
  const winContainer = (anchorEl ? (anchorEl.closest(".card") || anchorEl.closest(".review-actions") || anchorEl.parentElement) : null) || document.querySelector("#board") || document.body;
  const doWin = async (pm, revenueCents, revenueSource, spentCents) => {
  // (cancel handled by inline row: empty still cancels, row untouched)
  try {
    const saved = await api(`/api/experiments/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "won", result: pm.trim(), post_mortem: pm.trim(),
        ...(revenueCents === null || revenueCents === undefined ? {} : { revenue_cents: revenueCents }),
        ...(revenueSource ? { revenue_source: revenueSource } : {}),
        ...(spentCents === null || spentCents === undefined ? {} : { spent_cents: spentCents }) }),
    });
    toast(`Experiment marked as ${statusLabel("won", "experiment")}.` + (droppedSourceOf(saved) ? droppedSourceSuffix : ""));
    await refreshTargets({ runs: false });
  } catch (e) { toast(`Close failed: ${e.message}${missingMoneyColumnHint(e.message)}`); }
  };
  inlineWinClose(winContainer, { label: "What happened? (short note)", placeholder: "Short note on what happened", confirmText: statusLabel("won", "experiment"), onSubmit: (pm, revenueCents, revenueSource, spentCents) => doWin(pm, revenueCents, revenueSource, spentCents), cancelToast: "Close cancelled. Write a short note first." });
}

function renderExperiments() {
  const exps = state.experiments;
  $("#exp-count").textContent = exps.length || "";
  const running = exps.filter((e) => e.status === "running").length;
  const won = exps.filter((e) => e.status === "won").length;
  const healthDecisions = state.health && typeof state.health.decisions_last_7d === "number" ? state.health.decisions_last_7d : null;
  const vetted = state.health && typeof state.health.vetted_last_7d === "number" ? state.health.vetted_last_7d : null;
  const vettedNoExp = state.health && typeof state.health.vetted_no_experiment === "number" ? state.health.vetted_no_experiment : null;
  const revenue = state.health && typeof state.health.revenue_last_7d === "number" ? state.health.revenue_last_7d : null;
  const revenueTotal = state.health && typeof state.health.revenue_total === "number" ? state.health.revenue_total : null;
  const spentTotal = state.health && typeof state.health.spent_total === "number" ? state.health.spent_total : null;
  // Fallback: when the decisions probe fails (null), count decisions from the
  // already-loaded list so the week line and the stall nudge survive the
  // outage — but only when that list actually loaded. A failed experiments
  // fetch leaves state.experiments as [], and counting that 0 would present
  // unknown as zero, so the double failure stays null (the guard and the
  // nudge below already handle null). Health wins whenever present; no new
  // request is made.
  const expsFailed = state.apiFailures.includes("/api/experiments");
  const decisions = healthDecisions !== null ? healthDecisions : (expsFailed ? null : fallbackDecisions(exps));
  let summary = exps.length
    ? `${exps.length} experiments · ${running} ${statusLabel("running", "experiment").toLowerCase()} · ${won} ${statusLabel("won", "experiment").toLowerCase()}`
    : (state.apiFailures.includes("/api/experiments")
      ? "Could not load experiments — see the banner above and retry."
      : "No experiments yet.");
  if (decisions !== null && vetted !== null) {
    let conv = `${decisions} decisions this week · ${vetted} vetted this week → ${exps.length} total experiments`;
    if (revenue !== null) conv += ` · ${moneyCents(revenue)} revenue this week`;
    if (revenueTotal !== null) conv += ` · ${moneyCents(revenueTotal)} lifetime`;
    if (spentTotal !== null) conv += ` · ${moneyCents(spentTotal)} spent`;
    summary = `${summary} · ${conv}`;
  }
  // Vetted-no-experiment filter button (audit 2026-09-26-round2 Task 3): the
  // week-line count renders as a button that filters the Priority ledger to
  // those rows (server-side — list rows carry no notes). Hidden at 0 or when
  // the week line itself is null-guarded away; otherwise the summary paints
  // byte-identical to the text-only shape.
  const vettedBtn = (decisions !== null && vetted !== null && vettedNoExp !== null && vettedNoExp > 0)
    ? ` · <button id="exp-vetted-noexp" class="btn small ghost" type="button" aria-pressed="${state.vettedNoExpOnly ? "true" : "false"}" title="Show these rows on the Priority list">${vettedNoExp} vetted, no experiment</button>`
    : "";
  // Stall nudge (read-only): when the week has zero decisions, name the
  // stalest open card with its age so the next move is one click away.
  // No auto-transitions — the human still owns every status move.
  const nudge = (decisions === 0) ? stalestOpenExp(exps) : null;
  const summaryEl = $("#exp-summary");
  if (nudge) {
    const startBtn = nudge.status === "planned" ? ` <button id="exp-nudge-start" class="btn small" type="button">Start it</button>` : "";
    summaryEl.innerHTML = `${esc(summary)}${vettedBtn} · <span class="nudge">Nudge: &ldquo;${esc(nudge.name)}&rdquo; has been ${esc(statusLabel(nudge.status, "experiment").toLowerCase())} ${nudge.days_in_status}d <button id="exp-nudge-open" class="btn small ghost" type="button">Show it</button>${startBtn}</span>`;
    $("#exp-nudge-open").addEventListener("click", () => focusNudgeCard(nudge));
    if (nudge.status === "planned") $("#exp-nudge-start").addEventListener("click", () => startExperiment(nudge.id));
    if (vettedBtn) $("#exp-vetted-noexp").addEventListener("click", () => setVettedNoExpFilter(!state.vettedNoExpOnly));
  } else if (vettedBtn) {
    summaryEl.innerHTML = `${esc(summary)}${vettedBtn}`;
    $("#exp-vetted-noexp").addEventListener("click", () => setVettedNoExpFilter(!state.vettedNoExpOnly));
  } else {
    summaryEl.textContent = summary;
  }
  $("#board").innerHTML = EXP_COLS.map(([st, label]) => {
    const list = exps.filter((e) => e.status === st)
      .sort((a, b) => (b.days_in_status ?? -1) - (a.days_in_status ?? -1));
    return `<div class="column"><h3>${esc(label)} (${list.length})</h3>` +
      (list.map((e) => `
        <div class="card" data-id="${e.id}" data-opp="${e.opportunity_id}"${e.orphaned ? ` data-orphan="1"` : ""}>
          <h4>${esc(e.name)}</h4>
          <p>${e.orphaned ? `<span class="pill st-error">orphaned</span> ` : ""}${esc(e.opportunity_title || "(opportunity deleted)")}${e.metric ? ` · ${esc(e.metric)}` : ""}${ageChip(e)}${runningMismatchBadge(e)}${e.revenue_cents > 0 ? ` · <span class="mono">${moneyCents(e.revenue_cents)} rev</span>${e.revenue_source ? ` via ${esc(e.revenue_source)}` : ""}` : ""}${e.spent_cents > 0 ? ` · <span class="mono">${moneyCents(e.spent_cents)} spent</span>` : ""}</p>
          <div class="meta">${statusPill(e.status, "experiment")}
            <span class="muted mono">${esc(e.result ? `→ ${e.result.slice(0, 40)}` : (e.target || ""))}</span></div>
          ${e.status === "planned" && !e.orphaned ? `<p style="margin:6px 0 0"><button class="btn small" data-start-exp="${e.id}" type="button">Start</button></p>` : ""}
          ${(e.status === "planned" || e.status === "running") && !e.orphaned ? `<p style="margin:6px 0 0"><button class="btn small" data-win-exp="${e.id}" type="button">${esc(statusLabel("won", "experiment"))}</button> <button class="btn small ghost" data-lose-exp="${e.id}" type="button">${esc(statusLabel("lost", "experiment"))}</button></p>` : ""}
        </div>`).join("") || `<p class="muted">—</p>`) + `</div>`;
  }).join("");
  document.querySelectorAll("#board .card").forEach((c) => {
    c.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-start-exp]")) return;
      if (ev.target.closest("[data-lose-exp]")) return;
      if (ev.target.closest("[data-win-exp]")) return;
      if (c.dataset.orphan === "1") return toast("Orphaned experiment — its opportunity was deleted.");
      openDrawer(Number(c.dataset.opp), Number(c.dataset.id));
    });
  });
}

/* ---- research log ---- */
// Stale-running badge (audit 2026-09-20-round3 Task 2 / F5): a manual triage
// run that overruns 30s dies in waitUntil and strands its `running` row
// until the worker's 30-min reaper. The log flags such rows read-only —
// no status writes; the worker reaper keeps owning transitions.
const STALE_RUN_MINUTES = 30; // mirrors worker STUCK_RUN_MINUTES
const isStaleRunning = (run, now = Date.now()) => {
  if (!run || run.status !== "running") return false;
  const ms = Date.parse(String(run.started_at || ""));
  return Number.isFinite(ms) && now - ms > STALE_RUN_MINUTES * 60 * 1000;
};
function renderRuns() {
  const runs = state.runs;
  const last = runs[0];
  const pill = $("#agent-pill");
  const dbDown = state.health && state.health.db && state.health.db !== "up";
  if (dbDown) {
    $("#agent-text").textContent = "agent: db down";
    pill.classList.remove("ok");
    pill.classList.add("bad");
    pill.title = "Database unreachable (health.db != up)";
  } else if (last) {
    const noise = state.health && typeof state.health.noise_24h === "number" ? state.health.noise_24h : null;
    const swept = state.health && typeof state.health.swept_total === "number" ? state.health.swept_total : null;
    const backlogBit = reviewBacklogBit(state.health);
    const verdictBit = verdictRecencyBit(state.health, Date.now());
    const inflowPaused = state.health && state.health.inflow_paused === true;
    pill.title = noise !== null ? "Latest research run: +" + last.added + "/" + last.updated + " " + String.fromCharCode(183) + " " + noise + " noise" : "Latest research run";
    if (swept !== null) pill.title += " · " + swept + " swept";
    const probeFails = probeFailures();
    if (probeFails.length) pill.title += " · failing probes: " + probeFails.map((p) => probeLabel(p, probeDetailMap())).join(", ");
    if (backlogBit) pill.title += " · " + backlogBit;
    if (verdictBit) pill.title += " · " + verdictBit;
    if (inflowPaused) pill.title += " · inflow paused";
    const when = last.finished_at || last.started_at || "";
    $("#agent-text").textContent =
      `agent: ${last.status} · +${last.added}/${last.updated}/${last.briefs} · ${when.slice(0, 16).replace("T", " ")}`;
    if (noise !== null) $("#agent-text").textContent += " " + String.fromCharCode(183) + " " + noise + " noise";
    if (swept !== null) $("#agent-text").textContent += " " + String.fromCharCode(183) + " " + swept + " swept";
    if (backlogBit) $("#agent-text").textContent += " " + String.fromCharCode(183) + " " + backlogBit;
    if (verdictBit) $("#agent-text").textContent += " " + String.fromCharCode(183) + " " + verdictBit;
    if (inflowPaused) $("#agent-text").textContent += " " + String.fromCharCode(183) + " inflow paused";
    pill.classList.toggle("ok", last.status === "ok");
    pill.classList.toggle("bad", last.status === "error");
    const runsTab = document.querySelector("#tab-research");
    let runsSummary = document.querySelector("#runs-summary");
    if (!runsSummary && runsTab) {
      runsSummary = document.createElement("p");
      runsSummary.id = "runs-summary";
      runsSummary.className = "muted";
      const wrap = runsTab.querySelector(".table-wrap");
      if (wrap) runsTab.insertBefore(runsSummary, wrap);
    }
    if (runsSummary) {
      runsSummary.textContent = noise !== null ? "Last run +" + last.added + "/" + last.updated + " " + String.fromCharCode(183) + " " + noise + " noise in 24h" + (swept !== null ? " " + String.fromCharCode(183) + " " + swept + " swept" : "") : "";
    }
  }
  $("#runs-body").innerHTML = runs.length ? runs.map((r) => `
    <tr><td class="mono">#${r.id} ${esc(r.agent)}</td><td>${esc(r.trigger)}</td>
      <td class="mono">${esc((r.finished_at || "—").slice(0, 16).replace("T", " "))}</td>
      <td>${r.status === "ok" ? `<span class="pill st-scaling">ok</span>`
        : r.status === "running" ? `<span class="pill st-testing">running</span>${isStaleRunning(r) ? ` <span class="pill st-paused" title="Running past the 30-min reaper window — likely stranded, the worker reaps it">stale?</span>` : ""}`
        : `<span class="pill st-error">error</span>`}</td>
      <td class="num">${r.signals_seen}</td><td class="num">${r.added}</td>
      <td class="num">${r.updated}</td><td class="num">${r.briefs}</td>
      <td class="num">${r.ai_calls}</td>
      <td class="muted">${esc((r.error || "").slice(0, 80))}</td></tr>`).join("")
    : (state.apiFailures.includes("/api/runs")
      ? `<tr><td colspan="10" class="muted">Could not load the research log — see the banner above and retry.</td></tr>`
      : `<tr><td colspan="10" class="muted">No research runs recorded. Idea research runs only when enabled.</td></tr>`);
}

// Review jump: the pill mirrors the backlog count, so clicking it (or
// Enter/Space on the focused pill) opens the Needs-review filter on the
// Priority tab. Read-only: reuses the review chip's own click handler.
function jumpToReviewQueue() {
  activateTab("priority", true);
  const chip = document.querySelector('.filters .chip[data-review="1"]');
  if (chip) chip.click();
  else { state.reviewOnly = true; state.vettedNoExpOnly = false; refreshReview().then(renderLedger); }
}
const agentPillJump = $("#agent-pill");
if (agentPillJump) {
  agentPillJump.addEventListener("click", jumpToReviewQueue);
  agentPillJump.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); jumpToReviewQueue(); }
  });
}

/* ---- detail drawer ---- */
// Brief lists are model output: numbers_json can parse to a text value (the
// prompt asks the model to say so when it lacks facts), an object, or a list
// holding nulls. A list renders item by item, a text value as one item, and
// anything else as nothing, so a bad brief never closes the drawer.
const briefList = (raw) => {
  let v;
  try { v = JSON.parse(raw || "[]"); } catch { return []; }
  if (typeof v === "string") v = v.trim() ? [v] : [];
  return Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined) : [];
};
const briefNumberLine = (n) => {
  if (typeof n !== "object") return `• ${esc(n)}`;
  return n.claim ? `• ${esc(n.claim)}${n.source ? ` — ${esc(n.source)}` : ""}` : "";
};
const briefSourceLine = (s) => {
  if (typeof s !== "object") return esc(s);
  const href = safeUrl(s.url);
  return href ? `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(s.title || href)}</a>` : esc(s.title || s.url || "");
};
function briefHtml(b, opts = {}) {
  if (!b) return "";
  const summary = opts && opts.skipSummary ? "" : String(b.summary || "").trim();
  const whatWorks = String(b.what_works || "").trim();
  const nums = briefList(b.numbers_json).map(briefNumberLine).filter(Boolean);
  const risks = String(b.risks || "").trim();
  const firstSteps = String(b.first_steps || "").trim();
  const srcs = briefList(b.sources_json).map(briefSourceLine).filter(Boolean);
  if (!summary && !whatWorks && !nums.length && !risks && !firstSteps && !srcs.length) return "";
  const meta = [
    b.version ? `brief v${esc(b.version)}` : "",
    b.author ? esc(b.author) : "",
    b.created_at ? esc(String(b.created_at).slice(0, 10)) : "",
  ].filter(Boolean).join(" · ");
  return [
    summary ? `<p class="prose">${esc(summary)}</p>` : "",
    whatWorks ? `<h3>What works</h3><p class="prose">${esc(whatWorks)}</p>` : "",
    nums.length ? `<h3>Numbers</h3><p class="prose">${nums.join("\n")}</p>` : "",
    risks ? `<h3>Risks</h3><p class="prose">${esc(risks)}</p>` : "",
    firstSteps ? `<h3>First steps</h3><p class="prose">${esc(firstSteps)}</p>` : "",
    srcs.length ? `<h3>Sources</h3><p class="prose">${srcs.join("\n")}</p>` : "",
    meta ? `<p class="muted mono">${meta}</p>` : "",
  ].filter(Boolean).join("\n");
}

// Drawer skills (audit 2026-09-20-round4 Task 3): skills_needed is
// writer-stringified JSON, but hand/legacy rows can carry anything.
// Parse-or-empty mirroring the brief numbers/sources parses above —
// malformed (or non-list) JSON renders "—" instead of bricking the drawer
// into the "Could not open" toast.
const parseSkillsList = (raw) => {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v : [];
  } catch { return []; }
};

async function openDrawer(id, focusExp = null) {
  try {
    const d = await api(`/api/opportunities/${id}`);
    state.detail = d;
    if (d && d.opportunity) setCachedDetail(Number(id), d);
    const o = d.opportunity;
    const b = d.briefs && d.briefs[0];
    const isStoppedOrHeld = o.status === "paused" || o.status === "killed";
    const reasonText = isStoppedOrHeld ? ideaReason(o, b) : "";
    const topReason = isStoppedOrHeld
      ? `<div class="drawer-reason"><b>Reason:</b> ${esc(reasonText)}</div>`
      : "";
    const skipBriefSummary = isStoppedOrHeld && Boolean(b) && (!cleanReasonText(b.summary) || cleanReasonText(b.summary) === reasonText);
    const briefBody = briefHtml(b, { skipSummary: skipBriefSummary });
    const displayNotes = formatNotesForDisplay(o.notes);
    $("#drawer-slug").textContent = o.slug;
    $("#drawer-body").innerHTML = `
      <p>${statusPill(o.status, "idea")} <span class="muted">· ${esc(o.category)} · score </span><b class="mono">${esc(o.score)}</b>${String(o.notes || "").includes("UNREVIEWED") ? ' <span class="muted">(capped — unreviewed)</span>' : ""}</p>
      ${String(o.notes || "").includes("UNREVIEWED") ? '<div class="review-actions"><button class="btn small" id="drawer-vet" type="button">Vet</button> <button class="btn small ghost" id="drawer-kill" type="button">Drop</button></div>' : ""}
      <h2>${esc(o.title)}</h2>
      ${topReason}
      <p class="muted">${esc(o.one_liner || "")}</p>
      <h3>Facts</h3>
      <dl class="kv">
        <dt>Revenue range</dt><dd class="mono">${money(o.est_monthly_low, o.est_monthly_high)}/mo</dd>
        <dt>Time to first $</dt><dd>${esc(o.time_to_first_dollar || "—")}</dd>
        <dt>Capital needed</dt><dd>${esc(o.capital_needed || "—")}</dd>
        <dt>Skills</dt><dd>${esc(parseSkillsList(o.skills_needed).join(", ") || "—")}</dd>
        <dt>Value/effort/conf/fit</dt><dd class="mono">${o.value} / ${o.effort} / ${o.confidence} / ${o.fit}</dd>
        <dt>Source</dt><dd>${safeUrl(o.source_url) ? `<a href="${esc(safeUrl(o.source_url))}" target="_blank" rel="noreferrer">${esc(o.source)}</a>` : esc(o.source)}</dd>
      </dl>
      ${displayNotes ? `<h3>Notes</h3><p class="prose">${esc(displayNotes)}</p>` : ""}
      ${briefBody ? `<h3>Research brief</h3>${briefBody}` : ""}
      <h3>Experiments (${d.experiments.length})</h3>
      <p class="muted" style="font-size:12.5px">Closing as ${esc(statusLabel("won", "experiment"))} or ${esc(statusLabel("lost", "experiment"))} needs a result and a short reason. Dates are added automatically.</p>
      ${d.experiments.length ? d.experiments.map((e) => `
        <div class="card" data-exp="${e.id}" ${focusExp === e.id ? `style="border-color:var(--green)"` : ""}>
          <h4>${esc(e.name)}</h4>
          <p>${esc(e.hypothesis || "")}</p>
          <div class="meta">${statusPill(e.status, "experiment")}<span class="muted mono">${esc(e.result || e.target || "")}</span> <span class="muted mono">${moneyCentsOrUnknown(e.revenue_cents)} rev / ${moneyCentsOrUnknown(e.spent_cents)} spent${e.revenue_source ? ` via ${esc(e.revenue_source)}` : ""}${e.ended_at ? ` · ended ${esc(String(e.ended_at).slice(0, 10))}` : ""}</span></div>
          ${e.post_mortem ? `<p><b>What happened:</b> ${esc(e.post_mortem)}</p>` : ""}
          <p style="margin-top:6px"><button class="btn small ghost" data-edit-exp="${e.id}" type="button">Update</button></p>
        </div>`).join("") : `<p class="muted">None yet.</p>`}
      <div id="admin-zone"></div>`;
    document.querySelectorAll("[data-edit-exp]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openExperimentModal(d.experiments.find((e) => e.id === Number(btn.dataset.editExp)));
      });
    });
    const drawerVet = $("#drawer-vet");
    if (drawerVet) drawerVet.addEventListener("click", (ev) => { ev.stopPropagation(); vetOpportunity(o.id).then(() => { if (state.detail) openDrawer(o.id); }); });
    const drawerKill = $("#drawer-kill");
    if (drawerKill) drawerKill.addEventListener("click", (ev) => { ev.stopPropagation(); killOpportunity(o.id, ev.currentTarget); });
    renderAdminZone();
    $("#drawer").classList.remove("hidden");
    $("#drawer-scrim").classList.remove("hidden");
  } catch (e) { toast(`Could not open: ${e.message}`); }
}

function closeDrawer() {
  $("#drawer").classList.add("hidden");
  $("#drawer-scrim").classList.add("hidden");
  state.detail = null;
}
$("#drawer-close").addEventListener("click", closeDrawer);
$("#drawer-scrim").addEventListener("click", closeDrawer);

// Suggested (never auto-applied) confidence/value delta from the most recent
// closed experiment: won nudges +1/+1, lost nudges −1/−1, clamped 1–10.
// Returns null when nothing closed yet, nothing would change, or the notes
// already carry the applied line for that outcome: applying re-renders the
// drawer from the new scores, which used to offer the same nudge again and
// again. Notes written before the line named the experiment id still count.
const rescoreAppliedLine = (s) => `Applied outcome suggestion from "${s.name}" (${s.status}, experiment ${s.id})`;
const suggestRescore = (o, experiments) => {
  const closed = (experiments || []).filter((e) => e.status === "won" || e.status === "lost");
  if (!closed.length) return null;
  closed.sort((a, b) => String(b.ended_at || b.updated_at || "").localeCompare(String(a.ended_at || a.updated_at || "")));
  const last = closed[0];
  const notes = String((o && o.notes) || "");
  if (notes.includes(rescoreAppliedLine(last)) || notes.includes(`Applied outcome suggestion from "${last.name}" (${last.status}):`)) return null;
  const delta = last.status === "won" ? 1 : -1;
  const confidence = Math.min(10, Math.max(1, Number(o.confidence) + delta));
  const value = Math.min(10, Math.max(1, Number(o.value) + delta));
  if (confidence === Number(o.confidence) && value === Number(o.value)) return null;
  return { from: { value: Number(o.value), confidence: Number(o.confidence) }, to: { value, confidence }, status: last.status, name: last.name, id: last.id };
};

function renderAdminZone() {
  const z = $("#admin-zone");
  if (!z || !state.detail) return;
  const o = state.detail.opportunity;
  const suggestion = suggestRescore(o, state.detail.experiments || []);
  const suggestHtml = suggestion ? `
    <div style="margin-top:12px;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--wash);font-size:13px">
      <b>Suggested rescore</b> from &ldquo;${esc(suggestion.name)}&rdquo; (${esc(statusLabel(suggestion.status, "experiment"))}):
      value ${suggestion.from.value}→${suggestion.to.value}, confidence ${suggestion.from.confidence}→${suggestion.to.confidence}.
      <button class="btn small" id="az-apply-suggest" type="button">Apply suggestion</button>
    </div>` : "";
  z.innerHTML = state.token ? `
    ${suggestHtml}
    <h3>Re-optimize (admin)</h3>
    <div class="admin-grid">
      <label>Status
        <select id="az-status">${["backlog", "researching", "testing", "scaling", "paused", "killed"]
          .map((s) => `<option value="${s}" ${s === o.status ? "selected" : ""}>${esc(statusLabel(s, "idea"))}</option>`).join("")}</select></label>
      <label>Value 1–10<input id="az-value" type="number" min="1" max="10" value="${o.value}"></label>
      <label>Effort 1–10<input id="az-effort" type="number" min="1" max="10" value="${o.effort}"></label>
      <label>Confidence 1–10<input id="az-conf" type="number" min="1" max="10" value="${o.confidence}"></label>
      <label>Fit 1–10<input id="az-fit" type="number" min="1" max="10" value="${o.fit}"></label>
      <label>$/mo low–high<input id="az-money" value="${o.est_monthly_low || ""},${o.est_monthly_high || ""}" placeholder="500,5000"></label>
    </div>
    <label style="display:block;margin-top:8px;font-size:13px;color:var(--muted)">Append note
      <textarea id="az-note" placeholder="What did you learn?"></textarea></label>
    <div style="display:flex;gap:8px;margin-top:10px">
      <button class="btn small" id="az-save" type="button">Save + rescore</button>
      <button class="btn small ghost" id="az-exp" type="button">Log experiment</button>
    </div>`
    : `<p class="muted" style="margin-top:16px">Enter the admin token (top-right) to re-score, change status, or log experiments.</p>`;
  if (!state.token) return;
  $("#az-save").addEventListener("click", async () => {
    try {
      const [lo, hi] = $("#az-money").value.split(",").map((x) => Number(x.trim()) || 0);
      const note = $("#az-note").value.trim();
      const azStatus = $("#az-status").value;
      if (azStatus === "killed" && o.status !== "killed") {
        const azContainer = $("#admin-zone") || $("#drawer-body") || document.body;
        const doAzKill = async (pm) => {
        // (cancel handled by inline row: empty still cancels, row untouched)
        const day = new Date().toISOString().slice(0, 10);
        const killedNotes = `${cleanUnreviewed(o.notes)}\n[${day} killed] ${pm.trim()}${note ? `\n[${day} you] ${note}` : ""}`.trim().slice(-8000);
        try {
          const r = await api(`/api/opportunities/${o.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              status: "killed",
              value: Number($("#az-value").value), effort: Number($("#az-effort").value),
              confidence: Number($("#az-conf").value), fit: Number($("#az-fit").value),
              est_monthly_low: lo, est_monthly_high: hi, notes: killedNotes,
            }),
          });
          toast("Dropped. The reason is saved.");
          await refreshTargets({ experiments: false, runs: false });
          openDrawer(o.id);
        } catch (e) { toast(`Save failed: ${e.message}`); }
        };
        inlinePostMortem(azContainer, { label: "Why drop it?", placeholder: "Why drop it?", confirmText: "Drop", onSubmit: (pm) => doAzKill(pm), cancelToast: "Drop cancelled. Write a short reason first." });
        return;
      }
      const r = await api(`/api/opportunities/${o.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: $("#az-status").value,
          value: Number($("#az-value").value), effort: Number($("#az-effort").value),
          confidence: Number($("#az-conf").value), fit: Number($("#az-fit").value),
          est_monthly_low: lo, est_monthly_high: hi,
          ...(note ? { notes: `${o.notes || ""}\n[${new Date().toISOString().slice(0, 10)} you] ${note}`.slice(-8000) } : {}),
        }),
      });
      toast(`Saved — new score ${r.score}`);
      await refreshTargets({ experiments: false, runs: false });
      openDrawer(o.id);
    } catch (e) { toast(`Save failed: ${e.message}`); }
  });
  $("#az-exp").addEventListener("click", () => openExperimentModal(null, o.id));
  const applySuggest = $("#az-apply-suggest");
  if (applySuggest && suggestion) applySuggest.addEventListener("click", async () => {
    applySuggest.disabled = true; // one PATCH per tap; the re-render hides it
    try {
      const day = new Date().toISOString().slice(0, 10);
      const r = await api(`/api/opportunities/${o.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          value: suggestion.to.value,
          confidence: suggestion.to.confidence,
          notes: `${o.notes || ""}\n[${day} rescore] ${rescoreAppliedLine(suggestion)}: value ${suggestion.from.value}→${suggestion.to.value}, confidence ${suggestion.from.confidence}→${suggestion.to.confidence}.`.slice(-8000),
        }),
      });
      toast(`Suggested rescore applied — new score ${r.score}`);
      await refreshTargets({ experiments: false, runs: false });
      openDrawer(o.id);
    } catch (e) { applySuggest.disabled = false; toast(`Rescore failed: ${e.message}`); }
  });
}

/* ---- modals ---- */
// Every modal adds its own submit listener, and on one reused form they
// piled up: a later Save re-ran the older handlers (the wrong experiment
// PATCHed, a second experiment POSTed). A fresh form node per modal drops
// every earlier listener with the old node.
function showModal(html) {
  const old = $("#modal-form");
  const f = old.cloneNode(false);
  old.replaceWith(f);
  f.innerHTML = html;
  f.addEventListener("click", (ev) => {
    const target = ev.target;
    const cancel = target && ((target.dataset && target.dataset.modalCancel)
      ? target
      : (target.closest && target.closest("[data-modal-cancel]")));
    if (cancel) $("#modal").close("cancel");
  });
  $("#modal").showModal();
  return f;
}
$("#modal").addEventListener("close", () => placeToast($("#toast")));

// Token modal, reused by gated taps (vet/kill/start/lose): reuses the Admin
// button's showModal block, then pins the dead-end toast text as a subnote so
// a phone tap lands in the token field instead of a toast.
function openAdminModal(subnote = "") {
  const modal = $("#modal");
  if (!modal.open) $("#btn-admin").click();
  if (subnote) {
    const f = $("#modal-form");
    if (f && !f.querySelector("[data-admin-subnote]")) {
      const p = document.createElement("p");
      p.className = "muted";
      p.dataset.adminSubnote = "1";
      p.textContent = subnote;
      const h3 = f.querySelector("h3");
      if (h3 && h3.nextSibling) h3.parentNode.insertBefore(p, h3.nextSibling);
      else f.prepend(p);
    }
  }
  return $("#modal-form");
}
$("#btn-admin").addEventListener("click", () => {
  const f = showModal(`
    <h3>Sign in</h3>
    <p class="muted">Paste the admin token. It stays in this browser only.</p>
    <label>Token<input id="m-token" type="password" value="${esc(state.token)}" autocomplete="off"></label>
    <div class="actions">
      <button class="btn ghost" data-modal-cancel="1" type="button">Cancel</button>
      <button class="btn" id="m-save" value="default" type="submit">Save</button>
    </div>`);
  f.addEventListener("submit", (ev) => {
    if (ev.submitter && ev.submitter.id !== "m-save") return;
    ev.preventDefault();
    state.token = $("#m-token").value.trim();
    syncAdminButton();
    // Blocked storage still unlocks this tab; the toast says it will not stick.
    const kept = state.token ? storageSet("aimoney_admin", state.token) : (storageRemove("aimoney_admin"), true);
    $("#modal").close();
    toast(!state.token ? "Signed out"
      : kept ? "Signed in" : "Signed in for this tab only, because the browser blocks storage");
    if (state.detail) renderAdminZone();
    // Today is private: a new token loads it, no token takes it off screen.
    scrollTopAfterSignIn = Boolean(state.token) && activeTabName === "today";
    state.today = null;
    state.todayError = null;
    refreshToday().catch(() => {});
  }, { once: true });
});

$("#btn-add").addEventListener("click", () => {
  if (!state.token) return toast("Enter the admin token first.");
  const f = showModal(`
    <h3>Add opportunity</h3>
    <label>Title<input id="m-title" required maxlength="200"></label>
    <label>One-liner<input id="m-one" maxlength="500"></label>
    <div class="row">
      <label>Category<input id="m-cat" value="services" maxlength="40"></label>
      <label>Status<select id="m-status">
        ${["backlog", "researching", "testing"].map((s) => `<option value="${s}">${esc(statusLabel(s, "idea"))}</option>`).join("")}</select></label>
      <label>Value 1–10<input id="m-v" type="number" min="1" max="10" value="5"></label>
      <label>Effort 1–10<input id="m-e" type="number" min="1" max="10" value="5"></label>
      <label>Confidence 1–10<input id="m-c" type="number" min="1" max="10" value="3"></label>
      <label>Fit 1–10<input id="m-f" type="number" min="1" max="10" value="5"></label>
      <label>$/mo low–high<input id="m-money" placeholder="500,5000"></label>
      <label>Capital needed<input id="m-capital" maxlength="120" placeholder="$0"></label>
      <label>Time to first $<input id="m-first" maxlength="120" placeholder="1-2 weeks"></label>
    </div>
    <div class="actions">
      <button class="btn ghost" data-modal-cancel="1" type="button">Cancel</button>
      <button class="btn" id="m-save" value="default" type="submit">Add</button>
    </div>`);
  f.addEventListener("submit", async (ev) => {
    if (ev.submitter && ev.submitter.id !== "m-save") return;
    ev.preventDefault();
    try {
      const title = $("#m-title").value.trim();
      const [lo, hi] = $("#m-money").value.split(",").map((x) => Number(x.trim()) || 0);
      await api("/api/opportunities", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug: title.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 80),
          title, one_liner: $("#m-one").value.trim(), category: $("#m-cat").value.trim(),
          status: $("#m-status").value, value: Number($("#m-v").value),
          effort: Number($("#m-e").value), confidence: Number($("#m-c").value),
          fit: Number($("#m-f").value), source: "manual",
          est_monthly_low: lo, est_monthly_high: hi,
          capital_needed: $("#m-capital").value.trim(),
          time_to_first_dollar: $("#m-first").value.trim(),
        }),
      });
      $("#modal").close();
      toast("Added to the priority list");
      await refreshTargets({ experiments: false, runs: false });
    } catch (e) { toast(`Add failed: ${e.message}`); }
  });
});

function openExperimentModal(exp, defaultOpp = null) {
  if (!state.token) return toast("Enter the admin token first.");
  const isNew = !exp;
  const opps = state.opportunities;
  // Starter prefill (audit 2026-09-26-round3 Task 1): a new modal opened for
  // one of the three $0 draft rows starts with the draft's exact
  // name/hypothesis/metric/target; unknown slugs start blank, byte-identical
  // to before. Every field stays editable; status never auto-moves here.
  const pre = isNew ? modalStarterPrefill(opps, defaultOpp) : { name: "", hypothesis: "", metric: "", target: "" };
  const f = showModal(`
    <h3>${isNew ? "Log experiment" : "Update experiment"}</h3>
    <label>Opportunity
      <select id="m-opp">${opps.map((o) =>
        `<option value="${o.id}" ${String(o.id) === String(isNew ? defaultOpp : exp.opportunity_id) ? "selected" : ""}>${esc(o.title)}</option>`).join("")}</select></label>
    <label>Name<input id="m-name" required maxlength="200" value="${esc(isNew ? pre.name : (exp?.name || ""))}"></label>
    <label>Hypothesis<textarea id="m-hyp">${esc(isNew ? pre.hypothesis : (exp?.hypothesis || ""))}</textarea></label>
    <div class="row">
      <label>Status<select id="m-status">
        ${["planned", "running", "won", "lost", "paused"].map((s) =>
          `<option value="${s}" ${exp?.status === s ? "selected" : ""}>${esc(statusLabel(s, "experiment"))}</option>`).join("")}</select></label>
      <label>Budget cap<input id="m-budget" value="${esc(exp?.budget_cap || "")}"></label>
      <label>Metric<input id="m-metric" value="${esc(isNew ? pre.metric : (exp?.metric || ""))}"></label>
      <label>Target<input id="m-target" value="${esc(isNew ? pre.target : (exp?.target || ""))}"></label>
      <label>Spent (free text, not counted)<input id="m-spent" value="${esc(exp?.spent || "")}"></label>
      <label>Revenue received ($)<input id="m-revenue" inputmode="decimal" value="${esc(exp?.revenue_cents ? (exp.revenue_cents / 100) : "")}"><span class="muted">Only money actually received — counts toward lifetime revenue on save.</span></label>
      <label>Precise spend ($)<input id="m-spend" inputmode="decimal" value="${esc(exp?.spent_cents ? (exp.spent_cents / 100) : "")}"><span class="muted">Only money actually spent — counts toward lifetime spend on save.</span></label>
      <label>Revenue source<input id="m-source" maxlength="120" value="${esc(exp?.revenue_source || "")}"></label>
      <label>Result<input id="m-result" value="${esc(exp?.result || "")}"></label>
    </div>
    <label>What happened (required for ${esc(statusLabel("won", "experiment"))} / ${esc(statusLabel("lost", "experiment"))})<textarea id="m-pm">${esc(exp?.post_mortem || "")}</textarea></label>
    <div class="actions">
      <button class="btn ghost" data-modal-cancel="1" type="button">Cancel</button>
      <button class="btn" id="m-save" value="default" type="submit">${isNew ? "Log" : "Save"}</button>
    </div>`);
  f.addEventListener("submit", async (ev) => {
    if (ev.submitter && ev.submitter.id !== "m-save") return;
    ev.preventDefault();
    // Same reader as Win and Record money; unreadable text keeps the modal
    // open. The fields show the stored amounts, so empty means cleared: 0.
    const revenueRaw = $("#m-revenue").value.trim();
    const spendRaw = $("#m-spend").value.trim();
    const revenueCents = revenueRaw === "" ? 0 : parseMoneyInput(revenueRaw);
    const spentCents = spendRaw === "" ? 0 : parseMoneyInput(spendRaw);
    if (revenueCents === null) return toast(moneyInputError("Revenue", revenueRaw));
    if (spentCents === null) return toast(moneyInputError("Spend", spendRaw));
    const payload = {
      opportunity_id: Number($("#m-opp").value), name: $("#m-name").value.trim(),
      hypothesis: $("#m-hyp").value.trim(), status: $("#m-status").value,
      budget_cap: $("#m-budget").value.trim(), metric: $("#m-metric").value.trim(),
      target: $("#m-target").value.trim(), spent: $("#m-spent").value.trim(),
      result: $("#m-result").value.trim(), post_mortem: $("#m-pm").value.trim(),
      revenue_cents: revenueCents,
      spent_cents: spentCents,
      revenue_source: $("#m-source").value.trim().slice(0, 120),
    };
    try {
      const saved = isNew
        ? await api("/api/experiments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
        : await api(`/api/experiments/${exp.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      $("#modal").close();
      toast((isNew ? "Experiment logged" : "Experiment updated") + (droppedSourceOf(saved) ? droppedSourceSuffix : ""));
      await refreshTargets({ runs: false });
      if (state.detail) openDrawer(state.detail.opportunity.id);
    } catch (e) { toast(`Save failed: ${e.message}${missingMoneyColumnHint(e.message)}`); }
  });
  // Switching the opportunity dropdown to a template slug fills only the
  // fields the human left empty — typed edits are never overwritten, and
  // unknown slugs leave every field untouched.
  if (isNew) {
    const oppSel = f.querySelector("#m-opp");
    if (oppSel) oppSel.addEventListener("change", () => {
      const t = modalStarterPrefill(opps, oppSel.value);
      if (!t.name && !t.hypothesis && !t.metric && !t.target) return;
      const nameEl = f.querySelector("#m-name");
      if (nameEl && !nameEl.value) nameEl.value = t.name;
      const hypEl = f.querySelector("#m-hyp");
      if (hypEl && !hypEl.value) hypEl.value = t.hypothesis;
      const metricEl = f.querySelector("#m-metric");
      if (metricEl && !metricEl.value) metricEl.value = t.metric;
      const targetEl = f.querySelector("#m-target");
      if (targetEl && !targetEl.value) targetEl.value = t.target;
    });
  }
}
$("#btn-add-exp").addEventListener("click", () => openExperimentModal(null));

// Delegated one-click Start: board cards re-render on every refresh, so one
// #board listener covers all Start buttons (card clicks ignore the button).
$("#board").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-start-exp]");
  if (!b) return;
  ev.stopPropagation();
  startExperiment(Number(b.dataset.startExp));
});

// Delegated one-click Lose: mirrors the Start listener above (cards re-render
// on every refresh, so delegation covers all Lose buttons the same way).
$("#board").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-lose-exp]");
  if (!b) return;
  ev.stopPropagation();
  loseExperiment(Number(b.dataset.loseExp), b);
});

// Delegated one-click Win: mirrors the Lose listener above (cards re-render
// on every refresh, so delegation covers all Win buttons the same way).
$("#board").addEventListener("click", (ev) => {
  const b = ev.target.closest("[data-win-exp]");
  if (!b) return;
  ev.stopPropagation();
  winExperiment(Number(b.dataset.winExp), b);
});

/* ---- manual research trigger ---- */
// Timed like every other write (audit 2026-09-20-round3 Task 2): the POST goes
// through api() so a hung worker rejects within the 25s write timeout, the
// button restores in a finally, and the success toast renders the 202 reason
// the worker ships instead of a hardcoded sentence. Same origin: the browser
// blocks a direct worker call (it answers no CORS preflight), so the Pages
// API forwards /api/run?job=ideas with the server's token. The research cron
// is paused, so the toast promises no cron-tick briefs.
$("#btn-run").addEventListener("click", async () => {
  if (!state.token) return toast("Enter the admin token first.");
  const btn = $("#btn-run");
  btn.disabled = true;
  btn.textContent = "Triaging…";
  try {
    const body = await api("/api/run?job=ideas", { method: "POST" });
    toast(`Idea triage started — ${body.reason || "triage running"}. Watch the Research log.`);
    // Delayed refresh only: /run returns 202 while the pass runs in waitUntil,
    // so an immediate refresh would re-paint pre-run state.
    setTimeout(refresh, 45000);
  } catch (e) { toast(`Research failed: ${e.message}${workerStatusBit(e)}`); }
  finally {
    btn.disabled = false;
    btn.textContent = "Run idea triage now";
  }
});

/* ---- read-only warnings (no auto-transitions) ---- */
const testingBadge = (o) =>
  o.status === "testing" && !(Number(o.experiment_count) > 0)
    ? ` <span class="warn-badge" title="Status is ${esc(statusLabel("testing", "idea"))} but no experiments are logged">${esc(statusLabel("testing", "idea"))} · 0 experiments</span>`
    : "";

// A testing row whose experiments exist but none is running is stuck
// mid-handoff (e.g. a Vet-&-starter tap that died after the POST — a retry
// resumes it; see findStarterForResume). Read-only: the human still owns
// every status move. Empty lists stay quiet — zero experiments is
// testingBadge's case, and an unloaded list is unknown, not stuck.
const testingIdleBadge = (o) => {
  if (!o || o.status !== "testing") return "";
  const mine = (state.experiments || []).filter((e) => String(e.opportunity_id) === String(o.id));
  if (!mine.length || mine.some((e) => e.status === "running")) return "";
  return ` <span class="warn-badge" title="Status is ${esc(statusLabel("testing", "idea"))} but no experiment is running">${esc(statusLabel("testing", "idea"))} · nothing running</span>`;
};

// A score with no evidence behind it must say so: pill in the score cell
// when the row's returned brief_count is zero. Read-only.
const noBriefBadge = (o) =>
  Number(o.brief_count) === 0
    ? ` <span class="warn-badge" title="No research brief yet — score has no evidence behind it">no brief</span>`
    : "";

const runningMismatchBadge = (e) => {
  if (e.status !== "running" || e.orphaned) return "";
  const parent = state.opportunities.find((o) => String(o.id) === String(e.opportunity_id));
  return parent && parent.status === "researching"
    ? ` <span class="warn-badge" title="Experiment is ${esc(statusLabel("running", "experiment"))} but its opportunity is still ${esc(statusLabel("researching", "idea"))}">${esc(statusLabel("running", "experiment"))} exp · idea still ${esc(statusLabel("researching", "idea"))}</span>`
    : "";
};

// Partial-health honesty (audit 2026-09-20-round2 Task 3): when the API
// isolates failing probes it names them in health_probe_failures; the pill
// tooltip and the error banner surface the names plus the missing columns and the migration one-liner, so a green pill with null
// money probes still explains itself. Read-only, no new fetch.
const probeFailures = () =>
  (state.health && Array.isArray(state.health.health_probe_failures) && state.health.health_probe_failures.length)
    ? state.health.health_probe_failures.slice()
    : [];

// Schema-drift disclosure (audit 2026-09-20-round2 Task 2): the health
// payload names the missing column per probe (health_probe_detail) plus the
// overall missing list and the one-line owner fix (schema_migration). The
// banner and pill tooltip surface all three so the owner finds the
// ALLOW_SCHEMA_MIGRATION=1 switch where he actually looks. Read-only.
const probeDetailMap = () =>
  (state.health && state.health.health_probe_detail && typeof state.health.health_probe_detail === "object")
    ? state.health.health_probe_detail : {};
const schemaMissingColumns = () =>
  (state.health && Array.isArray(state.health.schema_missing_columns))
    ? state.health.schema_missing_columns.filter((c) => typeof c === "string" && c) : [];
const schemaMigrationLine = () =>
  (state.health && typeof state.health.schema_migration === "string" && state.health.schema_migration)
    ? state.health.schema_migration : "";
// Pure: pair a failing probe with its missing column when the API named one.
const probeLabel = (name, detail) =>
  (detail && typeof detail[name] === "string" && detail[name]) ? `${name} (${detail[name]})` : name;

function renderApiErrors() {
  const el = $("#api-errors");
  if (!el) return;
  const fails = state.apiFailures || [];
  const probes = probeFailures();
  const migLine = schemaMigrationLine();
  if (!fails.length && !probes.length && !migLine) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  el.classList.remove("hidden");
  const parts = [];
  if (fails.length) parts.push(`API ${fails.length === 1 ? "error" : "errors"}: ${fails.map((f) => esc(f)).join(", ")} failed to load.`);
  if (probes.length) parts.push(`Health probes failing: ${probes.map((p) => esc(probeLabel(p, probeDetailMap()))).join(", ")}.`);
  const missingCols = schemaMissingColumns();
  if (missingCols.length) parts.push(`Missing columns: ${missingCols.map((c) => esc(c)).join(", ")}.`);
  if (migLine) parts.push(`Schema migration: ${esc(migLine)}`);
  el.innerHTML = `${parts.join(" ")} <button id="api-retry" class="btn small ghost" type="button">Retry</button> <button id="api-dismiss" class="btn small ghost" type="button" aria-label="Dismiss">Dismiss</button>`;
  const retry = $("#api-retry");
  if (retry) retry.addEventListener("click", () => refresh());
  const dismiss = $("#api-dismiss");
  if (dismiss) dismiss.addEventListener("click", () => el.classList.add("hidden"));
}

/* ---- last-good cache: instant first paint, live data always wins ---- */
// The owner's first five seconds used to be placeholders ("agent: …",
// "Needs review (…"). Each successful refresh now persists the painted
// surfaces (pill run, Start-here top pick, review count/age, health bits) to
// localStorage, and boot repaints them synchronously before the first fetch.
// Parts carry their own savedAt so a scoped refresh never re-stamps data it
// did not refetch; anything older than one 6h cron tick paints with a stale
// mark. Read-only: every live render overwrites unconditionally on success,
// and a failed refresh keeps the cache (marked) instead of blanking.
const LAST_GOOD_KEY = "aimoney_last_good";
const LAST_GOOD_MAX_AGE_MS = 6 * 3600000; // one cron tick
const LAST_GOOD_STALE_MARK = " · stale";
// Pure: unknown age reads stale (never paint undated data as fresh).
const isSnapshotStale = (savedAt, now) => !(typeof savedAt === "number" && Number.isFinite(savedAt)) || (Number(now) - savedAt) > LAST_GOOD_MAX_AGE_MS;

const readLastGood = () => {
  try {
    const snap = JSON.parse(localStorage.getItem(LAST_GOOD_KEY) || "null");
    return snap && typeof snap === "object" ? snap : null;
  } catch { return null; }
};

// Merge only the parts this round actually refetched (fresh flags from
// refreshTargets); a part keeps its own savedAt so staleness stays honest.
function saveLastGood(fresh) {
  if (!fresh || (!fresh.opps && !fresh.health && !fresh.runs)) return;
  const snap = readLastGood() || {};
  const now = Date.now();
  if (fresh.health) {
    const h = state.health || {};
    snap.health = {
      noise_24h: (typeof h.noise_24h === "number" ? h.noise_24h : null),
      swept_total: (typeof h.swept_total === "number" ? h.swept_total : null),
      bare_without_brief: (typeof h.bare_without_brief === "number" ? h.bare_without_brief : null),
      unreviewed: (typeof h.unreviewed === "number" ? h.unreviewed : null),
      oldest_unreviewed_age_h: (typeof h.oldest_unreviewed_age_h === "number" ? h.oldest_unreviewed_age_h : null),
      inflow_paused: (typeof h.inflow_paused === "boolean" ? h.inflow_paused : null),
      savedAt: now,
    };
    // Verdict keys ride only when the verdict probe answered: a failed probe
    // leaves the keys absent so the cached pill paints "" (unknown), never a
    // stale "never vetted".
    const verdictProbeFailed = Array.isArray(h.health_probe_failures) && h.health_probe_failures.includes("last_vetted");
    if (!verdictProbeFailed) {
      snap.health.last_verdict = (typeof h.last_verdict === "string" ? h.last_verdict : null);
      snap.health.last_vetted = (typeof h.last_vetted === "string" ? h.last_vetted : null);
    }
  }
  if (fresh.opps) {
    const top = topOpportunity(state.opportunities);
    snap.top = top ? {
      id: top.id, title: top.title,
      est_monthly_low: top.est_monthly_low, est_monthly_high: top.est_monthly_high,
      capital_needed: top.capital_needed, brief_first_steps: top.brief_first_steps,
      needs_review: isNeedsReview(top) ? 1 : 0, savedAt: now,
    } : { id: null, savedAt: now };
    snap.review = { count: state.reviewList.length, age: oldestReviewAge(), savedAt: now };
  }
  if (fresh.runs) {
    const last = (state.runs || [])[0] || null;
    snap.run = last ? {
      status: last.status, added: last.added, updated: last.updated, briefs: last.briefs,
      finished_at: last.finished_at || "", started_at: last.started_at || "", savedAt: now,
    } : { status: null, savedAt: now };
  }
  try { localStorage.setItem(LAST_GOOD_KEY, JSON.stringify(snap)); } catch { /* private mode: boot just paints placeholders */ }
}

function paintLastGood() {
  const snap = readLastGood();
  if (!snap) return;
  // Pill: same shape as renderRuns, stale-marked past one tick.
  const run = snap.run;
  if (run && run.status && $("#agent-text")) {
    const when = String(run.finished_at || run.started_at || "").slice(0, 16).replace("T", " ");
    const noise = snap.health && typeof snap.health.noise_24h === "number" ? snap.health.noise_24h : null;
    const swept = snap.health && typeof snap.health.swept_total === "number" ? snap.health.swept_total : null;
    const cachedBacklog = reviewBacklogBit(snap.health || {});
    const cachedVerdict = verdictRecencyBit(snap.health || {}, Date.now());
    const cachedPaused = snap.health && snap.health.inflow_paused === true;
    $("#agent-text").textContent =
      `agent: ${run.status} · +${run.added}/${run.updated}/${run.briefs} · ${when}` +
      (noise !== null ? ` · ${noise} noise` : "") +
      (swept !== null ? ` · ${swept} swept` : "") +
      (cachedBacklog ? ` · ${cachedBacklog}` : "") +
      (cachedVerdict ? ` · ${cachedVerdict}` : "") +
      (cachedPaused ? " · inflow paused" : "") +
      (isSnapshotStale(run.savedAt, Date.now()) ? LAST_GOOD_STALE_MARK : "");
    const pill = $("#agent-pill");
    if (pill) pill.title = (noise !== null ? `Latest research run: +${run.added}/${run.updated} · ${noise} noise` : "Latest research run") +
      (swept !== null ? ` · ${swept} swept` : "") +
      (cachedBacklog ? ` · ${cachedBacklog}` : "") +
      (cachedVerdict ? ` · ${cachedVerdict}` : "") +
      (cachedPaused ? " · inflow paused" : "") +
      (isSnapshotStale(run.savedAt, Date.now()) ? LAST_GOOD_STALE_MARK : "");
  }
  // Review chip: count + age + tooltip, stale-marked past one tick.
  const review = snap.review;
  if (review && typeof review.count === "number") {
    const staleMark = isSnapshotStale(review.savedAt, Date.now()) ? LAST_GOOD_STALE_MARK : "";
    if ($("#review-count")) $("#review-count").textContent = review.count;
    if ($("#review-age")) $("#review-age").textContent = String(review.age || "") + staleMark;
    const chip = document.querySelector('.filters .chip[data-review="1"]');
    if (chip) {
      const bare = snap.health && typeof snap.health.bare_without_brief === "number" ? snap.health.bare_without_brief : null;
      chip.title = `${review.count} need review` + (bare !== null ? ` · ${bare} without briefs` : "") + staleMark;
    }
  }
  // Strip: same copy and actions as renderStartHere, stale-marked past one
  // tick. Vet/Kill re-fetch detail before writing, so a cached id is safe.
  const cachedTop = snap.top;
  const el = $("#start-here");
  if (cachedTop && cachedTop.id !== null && cachedTop.id !== undefined && el) {
    const staleMark = isSnapshotStale(cachedTop.savedAt, Date.now()) ? LAST_GOOD_STALE_MARK : "";
    paintStartHere(el, cachedTop, staleMark);
  }
}

/* ---- boot ---- */
// refresh() stays the full repaint (boot, banner Retry, delayed post-triage
// refresh): it delegates to refreshTargets with every endpoint enabled. The
// private Today summary loads beside it (only with a token), so the boot
// paint and the banner Retry cover it too.
async function refresh() {
  refreshToday().catch(() => {});
  refreshProducts().catch(() => {});
  return refreshTargets({});
}
// Targeted refresh: every phone action refetches only the endpoints its write
// can dirty — vet/kill/add/save/rescore touch opportunities+health, Start
// touches experiments+health, win/lose and experiment saves also touch
// opportunities (closing appends the outcome-ledger line to parent notes;
// new rows shift parent experiment counts), and runs change only on cron
// ticks or the manual trigger. Flags default to true; renders always run
// (cheap and idempotent) so a scoped fetch never leaves a stale section.
async function refreshTargets(want = {}) {
  const fetchOpps = want.opportunities !== false;
  const fetchExps = want.experiments !== false;
  const fetchRuns = want.runs !== false;
  const fetchHealth = want.health !== false;
  // Clear stale failure flags only for endpoints about to be fetched, so a
  // scoped refresh never hides an unrelated still-failing section.
  const refetching = new Set([
    ...(fetchOpps ? ["/api/opportunities"] : []),
    ...(fetchExps ? ["/api/experiments"] : []),
    ...(fetchRuns ? ["/api/runs"] : []),
    ...(fetchHealth ? ["/api/health"] : []),
  ]);
  state.apiFailures = (state.apiFailures || []).filter((f) => !refetching.has(f));
  const [opps, exps, runs, health] = await Promise.all([
    fetchOpps ? api("/api/opportunities?limit=200").catch(() => { state.apiFailures.push("/api/opportunities"); return { opportunities: [] }; }) : null,
    fetchExps ? api("/api/experiments").catch(() => { state.apiFailures.push("/api/experiments"); return { experiments: [] }; }) : null,
    fetchRuns ? api("/api/runs?limit=20").catch(() => { state.apiFailures.push("/api/runs"); return { runs: [] }; }) : null,
    fetchHealth ? api("/api/health").catch(() => { state.apiFailures.push("/api/health"); return {}; }) : null,
  ]);
  if (opps) { state.opportunities = opps.opportunities || []; invalidateDetailCache(); }
  if (opps) { state.opportunitiesLoaded = true; topBriefFetchedId = null; }
  if (exps) state.experiments = exps.experiments || [];
  if (runs) state.runs = runs.runs || [];
  if (health) state.health = health || {};
  if (!metaLoaded) {
    try { state.meta = await api("/api/meta"); metaLoaded = true; }
    catch { state.meta = {}; }
  }
  await refreshReview().catch(() => {});
  await refreshVettedNoExpList().catch(() => {});
  if (health) $("#rev").textContent = health.rev ? `rev ${health.rev}` : "";
  renderApiErrors();
  renderLedger();
  if (opps) {
    renderTodayPlan();
    renderTodayArchive();
    loadTopBrief().catch(() => {});
  }
  renderExperiments();
  renderRuns();
  // Persist the painted surfaces for the next boot's instant paint. Only the
  // parts this round actually refetched are saved (scoped refreshes merge).
  saveLastGood({
    opps: fetchOpps && !(state.apiFailures || []).includes("/api/opportunities"),
    health: fetchHealth && !(state.apiFailures || []).includes("/api/health"),
    runs: fetchRuns && !(state.apiFailures || []).includes("/api/runs"),
  });
}
// Instant first paint from the last-good cache (placeholders stay when there
// is no cache); the live refresh below always wins.
paintLastGood();
syncAdminButton();
renderToday();
refresh().catch((e) => {
  $("#ledger-body").innerHTML = `<tr><td colspan="10">API unreachable: ${esc(e.message)} — is the D1 binding attached?</td></tr>`;
});
