// AIMoney shared pure helpers (worker). Imported by src/index.js so the
// scoring/triage math is unit-testable without Workers bindings.

export const clamp10 = (v, d = 5) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : d;
};

export const slugify = (s) =>
  String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 80);

// Priority score. MUST match the README formula via effectiveScore below
// (the API imports effectiveScore from here; its scoreOf copy is deduped):
//   score = 100 * (value * confidence * fit) / (effort + 1)
export const scoreOf = (o) =>
  Math.round(100 * ((o.value * o.confidence * o.fit) / (o.effort + 1)) * 10) / 10;

// Honest agent cap (F3): while a row carries the UNREVIEWED marker its
// EFFECTIVE score is clamped below the human seeds that matter. Single
// shared implementation used by both the worker and the API.
export const UNREVIEWED_MARKER = "UNREVIEWED";
export const UNREVIEWED_SCORE_CAP = 6000;

export function isUnreviewed(opp) {
  const notes = typeof opp === "string" ? opp : (opp && opp.notes) || "";
  return String(notes).includes(UNREVIEWED_MARKER);
}

export function effectiveScore(o) {
  const s = scoreOf(o);
  return isUnreviewed(o) ? Math.min(s, UNREVIEWED_SCORE_CAP) : s;
}

// Constant-time admin-token compare (F8): the same ADMIN_TOKEN value guards
// the API and the worker, so both import this shared implementation instead of
// `!==` (which leaks timing information about the secret). Lengths compare
// first, then every charCode pair XORs into one accumulator.
export function tokensMatch(got, want) {
  const g = String(got || "");
  const w = String(want || "");
  if (!g || !w || g.length !== w.length) return false;
  let diff = 0;
  for (let i = 0; i < w.length; i++) diff |= w.charCodeAt(i) ^ g.charCodeAt(i);
  return diff === 0;
}

// Evidence append (F4): keep the NEWEST max chars, not the oldest.
// Mirrors the SQL fix `substr(notes || ?, -8000)` in worker/src/index.js.
// Pinned JS spec of that SQL idiom (no shipped importer; the lib suite pins the rule).
export function appendKeepNewest(notes, addition, max = 8000) {
  const combined = String(notes || "") + String(addition || "");
  return combined.length <= max ? combined : combined.slice(-max);
}

// The triage model replies with one JSON object per line (NDJSON). A hard
// token cap truncates ARRAY output into unparseable garbage (proven live:
// every verdict lost); with NDJSON a cut tail only loses the last lines.
// Mistral escapes underscores in keys (opportunity\_id) — invalid JSON that
// fails every parse. `\_` can never be valid JSON, so stripping the slash is
// always safe and strictly increases parseability.
export const repairJson = (s) => String(s || "").replace(/\\_/g, "_");

export function parseJsonLines(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    // Extract the first {...} span per line: models number ("1. {...}"),
    // bullet ("- {...}"), fence, or trail prose after the object.
    const m = line.match(/\{.*\}/);
    if (!m) continue;
    try {
      const v = JSON.parse(repairJson(m[0]));
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(v);
    } catch {
      continue; // truncated tail line: drop it, keep the rest
    }
  }
  return out;
}

// ---- Money cockpit (2026-10-16) ----
// The goal is money actually received. Leads are paid work Victor can pick
// up (labeling and expert roles, paid studies, cash bounties, consulting);
// the Today tab ranks them by what an hour of his time is likely to earn.
// Money events are amounts a provider confirmed, each with its receipt.
export const LEAD_KINDS = ["labeling", "study", "bounty", "consulting", "gig"];
export const LEAD_STATUSES = ["new", "applied", "doing", "won", "lost", "skipped", "expired"];
export const MONEY_KINDS = ["income", "refund", "fee", "transfer"];

// Rough USD rates for RANKING ONLY (October 2026). The money ledger keeps
// every amount in its own currency and never converts.
const USD_PER = { USD: 1, GBP: 1.3, EUR: 1.15, NOK: 0.095 };
function currencyOf(raw) {
  const c = String(raw || "").toUpperCase().replace(/\.$/, "");
  if (c === "$" || c === "US$" || c === "USD") return "USD";
  if (c === "£" || c === "GBP") return "GBP";
  if (c === "€" || c === "EUR") return "EUR";
  if (c === "KR" || c === "NOK") return "NOK";
  return "";
}

// "1,200" / "1 200" / "1.200" -> 1200, "9.50" / "9,50" -> 9.5, k -> x1000.
// A separator followed by exactly three digits is a thousands separator.
export function parseAmount(raw, k) {
  const s = String(raw || "").replace(/[  ]/g, " ").trim()
    .replace(/(\d)[ ,.](?=\d{3}(?:\D|$))/g, "$1").replace(",", ".");
  const n = Number.parseFloat(s);
  if (!Number.isFinite(n)) return 0;
  return k ? n * 1000 : n;
}

const NUM = String.raw`\d{1,3}(?:[ ,. ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const CUR = String.raw`US\$|\$|USD|£|GBP|€|EUR|NOK|kr\.?`;
const HOURLY = String.raw`\s*(?:\/\s*|per\s+|pr\.?\s*|an?\s+)(?:hours?|hrs?|h|timen?|t)\b`;
const MONEY_BEFORE = new RegExp(`(${CUR})\\s?(${NUM})(\\s?[kK]\\b)?(?:\\s*(?:-|–|to)\\s*(?:${CUR})?\\s?(${NUM})(\\s?[kK]\\b)?)?(${HOURLY})?`, "gi");
const MONEY_AFTER = new RegExp(`(?<![\\w$£€.,])(${NUM})(\\s?[kK]\\b)?(?:\\s*(?:-|–|to)\\s*(${NUM})(\\s?[kK]\\b)?)?\\s?(${CUR})(?![a-z])(${HOURLY})?`, "gi");

// Pay text comes in every shape: "$40-60/hr", "USD 1,200", "£9.00/hr",
// "kr 950 per time", "$5k bounty", "$150 for 60 minutes". Returns whole USD
// (ranking only) for the job and per hour, plus hours when a duration is
// stated; zeros mean unknown. Pure for tests.
export function parsePay(text) {
  // ",-" is the Norwegian whole-krone suffix ("1 100,- pr. time").
  const s = String(text || "").replace(/[  ]/g, " ").replace(/(\d),-/g, "$1");
  let fixed = 0;
  let hourly = 0;
  const take = (cur, n1, k1, n2, k2, perHour) => {
    const rate = USD_PER[currencyOf(cur)];
    if (!rate) return;
    const lo = parseAmount(n1, k1);
    const hi = n2 ? parseAmount(n2, k2 || k1) : lo;
    const usd = ((lo + hi) / 2) * rate;
    if (!(usd > 0)) return;
    if (perHour) hourly = Math.max(hourly, usd);
    else fixed = Math.max(fixed, usd);
  };
  for (const m of s.matchAll(MONEY_BEFORE)) take(m[1], m[2], m[3], m[4], m[5], m[6]);
  for (const m of s.matchAll(MONEY_AFTER)) take(m[5], m[1], m[2], m[3], m[4], m[6]);
  let hours = 0;
  const min = /(\d+(?:[.,]\d+)?)\s*(?:minutes|minutter|mins|min)\b/i.exec(s);
  const hr = /(\d+(?:[.,]\d+)?)\s*(?:hours|hour|hrs|timer)\b/i.exec(s);
  if (min) hours = parseAmount(min[1]) / 60;
  else if (hr) hours = parseAmount(hr[1]);
  if (!hourly && fixed && hours > 0) hourly = fixed / hours;
  return { pay_usd: Math.round(fixed), hourly_usd: Math.round(hourly), hours: Math.round(hours * 100) / 100 };
}

// Ranking: expected USD per hour of Victor's time, times fit/10. Known pay
// counts in full; unknown pay falls back to a cautious per-kind rate at half
// weight, so a guess never outranks a real number at the same fit. A
// consulting contract's total value is not his hourly pay, so consulting
// needs an hourly rate or stated hours to count as known.
const DEFAULT_HOURS = { labeling: 10, study: 1, bounty: 8, consulting: 40, gig: 10 };
const FALLBACK_HOURLY = { labeling: 30, study: 40, bounty: 20, consulting: 80, gig: 25 };
export function leadHourly(l) {
  const kind = LEAD_KINDS.includes(l && l.kind) ? l.kind : "gig";
  const hourly = Number(l && l.hourly_usd) || 0;
  if (hourly > 0) return { usd: hourly, known: true };
  const pay = Number(l && l.pay_usd) || 0;
  const hours = Number(l && l.hours) || 0;
  if (pay > 0 && hours > 0) return { usd: pay / hours, known: true };
  if (pay > 0 && kind !== "consulting") return { usd: pay / DEFAULT_HOURS[kind], known: true };
  return { usd: FALLBACK_HOURLY[kind], known: false };
}
export function leadScore(l) {
  const { usd, known } = leadHourly(l);
  return Math.round(usd * (clamp10(l && l.fit, 5) / 10) * (known ? 1 : 0.5) * 10) / 10;
}

const oneLine = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);

// One lead from any collector or the daily loop, cleaned to the leads
// columns. null when it lacks a source or title, or links anywhere but the
// web. Pay fields fall back to what parsePay reads from pay_text.
export function normalizeLead(x) {
  const o = x && typeof x === "object" ? x : {};
  const source = oneLine(o.source, 40).toLowerCase();
  const title = oneLine(o.title, 300);
  const url = oneLine(o.url, 500);
  if (!source || !title) return null;
  if (url && !/^https?:\/\//i.test(url)) return null;
  const pay_text = oneLine(o.pay_text, 200);
  const parsed = parsePay(pay_text);
  const whole = (v) => Math.max(0, Math.round(Number(v) || 0));
  const h = Number(o.hours);
  return {
    source,
    kind: LEAD_KINDS.includes(o.kind) ? o.kind : "gig",
    external_id: oneLine(o.external_id || url || title, 300),
    title,
    url,
    pay_text,
    pay_usd: whole(o.pay_usd) || parsed.pay_usd,
    hourly_usd: whole(o.hourly_usd) || parsed.hourly_usd,
    hours: Number.isFinite(h) && h > 0 ? Math.round(h * 100) / 100 : parsed.hours,
    fit: clamp10(o.fit, 5),
    fit_note: oneLine(o.fit_note, 300),
    deadline: /^\d{4}-\d{2}-\d{2}/.test(String(o.deadline || "")) ? String(o.deadline).slice(0, 10) : "",
  };
}

// Lead upsert shared by the API and the worker's collectors: a collector
// refreshes what the source says (title, pay, fit, seen_at) but never a
// human's status or notes. A lead that had expired comes back as new when a
// source lists it again.
export const LEAD_UPSERT_SQL = `INSERT INTO leads (source, kind, external_id, title, url, pay_text,
  pay_usd, hourly_usd, hours, fit, fit_note, deadline) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(source, external_id) DO UPDATE SET kind = excluded.kind, title = excluded.title,
  url = excluded.url, pay_text = excluded.pay_text, pay_usd = excluded.pay_usd,
  hourly_usd = excluded.hourly_usd, hours = excluded.hours, fit = excluded.fit,
  fit_note = excluded.fit_note, deadline = excluded.deadline,
  status = CASE WHEN leads.status = 'expired' THEN 'new' ELSE leads.status END,
  seen_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`;
export const leadUpsertArgs = (l) => [l.source, l.kind, l.external_id, l.title, l.url, l.pay_text,
  l.pay_usd, l.hourly_usd, l.hours, l.fit, l.fit_note, l.deadline];

// One money event, validated. Money only counts with a receipt, so evidence
// is required. Refunds and fees are stored negative. amount_cents is in the
// event's own currency; more than 50,000,000 is rejected as a likely
// dollars-for-cents mistake. Returns { value } or { error }.
export function normalizeMoney(x) {
  const o = x && typeof x === "object" ? x : {};
  const source = oneLine(o.source, 40).toLowerCase();
  if (!source) return { error: "source is required" };
  const evidence = oneLine(o.evidence, 500);
  if (!evidence) return { error: "evidence is required: money only counts with a receipt" };
  const amount = Number(o.amount_cents);
  if (!Number.isInteger(amount) || amount === 0) return { error: "amount_cents must be a non-zero whole number of cents" };
  if (Math.abs(amount) > 50000000) return { error: "amount_cents is too large (cents, not dollars?)" };
  const kind = MONEY_KINDS.includes(o.kind) ? o.kind : "income";
  const amount_cents = kind === "refund" || kind === "fee" ? -Math.abs(amount) : Math.abs(amount);
  const currency = oneLine(o.currency || "USD", 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { error: "currency must be a three-letter code" };
  const t = Date.parse(String(o.occurred_at || ""));
  if (!Number.isFinite(t)) return { error: "occurred_at must be a date" };
  const occurred_at = new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  return { value: {
    occurred_at, source, line: oneLine(o.line, 80), kind, amount_cents, currency, evidence,
    external_id: oneLine(o.external_id || `${occurred_at}|${amount_cents}|${currency}|${evidence}`, 300),
  } };
}

// Money totals per currency (never converted) for this month, last month and
// all time, plus this month by source. Transfers move money that was already
// counted, so they are listed but never summed. Months are UTC. Pure.
export function moneyTotals(events, now = new Date()) {
  const d = new Date(now);
  const thisMonth = d.toISOString().slice(0, 7);
  const lastMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const out = { month: thisMonth, previous_month: lastMonth, this_month: {}, last_month: {}, all_time: {}, by_source_this_month: {} };
  const add = (bag, cur, cents) => { bag[cur] = (bag[cur] || 0) + cents; };
  for (const e of events || []) {
    if (!e || e.kind === "transfer") continue;
    const cents = Number(e.amount_cents) || 0;
    const cur = e.currency || "USD";
    const month = String(e.occurred_at || "").slice(0, 7);
    add(out.all_time, cur, cents);
    if (month === thisMonth) {
      add(out.this_month, cur, cents);
      add(out.by_source_this_month[e.source] || (out.by_source_this_month[e.source] = {}), cur, cents);
    } else if (month === lastMonth) {
      add(out.last_month, cur, cents);
    }
  }
  return out;
}
