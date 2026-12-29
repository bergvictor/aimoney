// AIMoney Lab API — Pages Functions catch-all router (D1 backend).
// Research reads are public. Money cockpit reads and every write require the admin token.

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "vary": "Authorization" },
  });

import { clamp10, effectiveScore, tokensMatch, LEAD_KINDS, LEAD_STATUSES, LEAD_UPSERT_SQL, leadUpsertArgs, leadScore, leadHourly, leadEligibility, leadPayBasis, normalizeLead, normalizeMoney, moneyTotals } from "../../worker/src/lib.js";
import { getProductsCached } from "../lib/products.js";

// release.json is deploy-static: its revision is fetched once per isolate and
// reused by every later /api/health call (a failed fetch retries next call).
let cachedHealthRev = null;

// Self-migration switch (audit 2026-09-20-round3 Finding 1): live D1 may
// predate the money columns the health probes read. On first need — a failed
// money probe — the health handler calls ensureMoneyColumns, which compares
// PRAGMA table_info(experiments) ONLY against the columns the probes read.
// When columns are missing AND the owner set ALLOW_SCHEMA_MIGRATION=1, it
// applies exactly the ADD COLUMN statements from
// d1/migrate-2026-09-20-experiment-cents.sql, one at a time (ADD-only, no
// endpoint). Default-off: unset changes nothing; the health payload then
// names the missing columns plus the disabled line. Decided outcomes are
// cached below (at most one PRAGMA per isolate once decided); inconclusive
// answers (PRAGMA throw, empty table_info, failed ALTER) are never cached,
// so the next call retries. Tests reset via _resetSchemaMigrationForTests.
const MONEY_PROBE_COLUMNS = ["revenue_cents", "spent_cents"];
const MONEY_COLUMN_DDL = {
  revenue_cents: "ALTER TABLE experiments ADD COLUMN revenue_cents INTEGER NOT NULL DEFAULT 0",
  spent_cents: "ALTER TABLE experiments ADD COLUMN spent_cents INTEGER NOT NULL DEFAULT 0",
};
let schemaMigrationState = null;
export function _resetSchemaMigrationForTests() { schemaMigrationState = null; }

// Swept/noise split availability (audit 2026-09-26-round3 Task 3): live D1
// may predate the signals.swept column the split probes read. The first
// confirmed missing-column answer is cached per isolate (later calls skip
// the split and report the combined count); any other outcome retries next
// call. Tests reset via _resetSweptSplitForTests.
let sweptSplitUnavailable = false;
export function _resetSweptSplitForTests() { sweptSplitUnavailable = false; }

async function ensureMoneyColumns(env) {
  if (schemaMigrationState) return schemaMigrationState;
  const none = { missing: [], migrated: false, disabled: false };
  if (!env.DB) { schemaMigrationState = none; return none; }
  let have;
  try {
    const info = await env.DB.prepare("PRAGMA table_info(experiments)").all();
    have = new Set((info.results || []).map((c) => c.name));
  } catch {
    // PRAGMA unsupported or the database unreachable: leave the probes to
    // report (unset behaviour stays byte-identical to today). NOT cached:
    // a transient D1 blip is "cannot tell", and caching it would turn this
    // isolate into never-migrate, never-hint for its lifetime — the next
    // call retries the PRAGMA (round6 Task 1).
    return none;
  }
  // An empty table_info (an unknown stub shape) means "cannot tell": report
  // nothing rather than guessing the table is old. NOT cached either: an
  // empty answer may be transient too, so the next call re-checks.
  if (!have.size) { return none; }
  const missing = MONEY_PROBE_COLUMNS.filter((c) => !have.has(c));
  if (!missing.length) { schemaMigrationState = none; return none; }
  if (String(env.ALLOW_SCHEMA_MIGRATION || "") !== "1") {
    const disabled = { missing, migrated: false, disabled: true };
    schemaMigrationState = disabled;
    return disabled;
  }
  const stillMissing = [];
  for (const col of missing) {
    try {
      await env.DB.prepare(MONEY_COLUMN_DDL[col]).run();
    } catch (e) {
      // Duplicate-column means a sibling isolate already added it: no-op.
      // Any other failure keeps the column missing (the probes name it).
      const msg = String((e && e.message) || e || "");
      if (!/duplicate column|already exists/i.test(msg)) stillMissing.push(col);
    }
  }
  // A set-but-failed ALTER set is never cached (audit 2026-09-20-round8
  // Task 4): like the PRAGMA path above, an inconclusive answer retries —
  // the next call re-PRAGMAs and re-runs the missing ALTERs. The payload
  // names the failure via `failed` below instead of staying silent.
  const done = { missing: stillMissing, migrated: stillMissing.length < missing.length, disabled: false, failed: stillMissing.length > 0 };
  if (stillMissing.length) return done;
  schemaMigrationState = done;
  return done;
}

// clamp10 shared via worker/src/lib.js (round6 Task 3; local duplicate
// removed — every call site passes its default explicitly, so the shared
// (v, d = 5) signature changes nothing).

// Review-queue verdict tag (audit 2026-09-20-round4 F4): the dated marker a
// notes PATCH must append when it clears UNREVIEWED. Same shape the health
// probes count (vetted_7d SELECT, last_vetted/last_verdict parse) — a
// malformed date matches nothing, so it can never fake velocity. Month/day
// ranges are constrained (round4 Task 2): a digit-shaped-but-impossible date
// such as month 13 or day 40 is not a verdict — it 400s at the guard and
// never wins the string-max in last_vetted/last_verdict.
const VERDICT_TAG = /\[\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) (vetted|killed)\]/;

// Killed-tag tail (audit 2026-09-20-round2B Task 3): the greedy prefix makes
// group 1 everything after the LAST valid killed tag — verdict writers always
// append, so the newest verdict is the one that must carry the post-mortem.
const KILLED_TAG_TAIL = /^[\s\S]*\[\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) killed\]([\s\S]*)$/;

// Ledger money: integer cents to fixed-2dp dollars ($10.50, never $10.5).
// Mirrors public/app.js moneyCents so drawer and ledger agree.
const centsDollars = (cents) => "$" + (Number(cents) / 100).toFixed(2);
// Outcome-ledger line (round3 F6): one pure builder for both close paths
// (create-close and update-close) so the money-made-real record cannot drift
// by close path. Pure over its inputs; callers pass already-clamped cents.
export const outcomeLedgerLine = ({ day, name, status, result, revenue_cents, spent_cents, revenue_source }) => {
  const oneLine = String(result || "").replace(/\s+/g, " ").trim().slice(0, 200);
  const viaBit = revenue_source ? ` via ${revenue_source}` : "";
  const moneyBit = ` (${centsDollars(revenue_cents)} rev / ${centsDollars(spent_cents)} spent${viaBit})`;
  return `[${day} outcome] Experiment "${String(name || "").slice(0, 120)}" ${status}: ${oneLine}${moneyBit}`;
};
// effectiveScore shared via worker/src/lib.js (F3); scoreOf deduped (F6).
// (local duplicate removed; see import above)

// Experiment-write schema tolerance (audit 2026-09-20-round3 finding 3): a
// live D1 that predates 2026-09-20 lacks revenue_source, which the
// self-migration deliberately does not cover (probe-read cents only). Each
// experiment write path retries once without that column when the write
// fails naming exactly it (identical to its DEFAULT ''); when a non-empty
// source is actually dropped the 200/201 names it in `dropped` so the
// dashboard can toast the loss instead of smiling.
// $0 tolerance (audit 2026-09-26-round2 Task 1): the same pre-money table
// also lacks revenue_cents/spent_cents, and the ordered migrations always
// land cents before source — so a write that names a missing cents column
// with both cents legs zero/absent retries once without both columns
// (0 == DEFAULT 0, lossless by construction), chaining to a third shape
// without all three when the table predates the source column too. Any
// nonzero cent value still 503s naming the column, so no recorded cent is
// ever silently dropped. Any other narrow "no such column" failure answers
// 503 naming only the column — never SQL or driver text (same regex as
// health detail). The router awaits exactly these two write paths so their
// rejections land here.
const missingColumnOf = (err) => {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  // SQLite words the same fault two ways: UPDATE/SELECT say "no such column: X",
  // INSERT says "table T has no column named X". Matching only the first left the
  // $0 INSERT retry dead on the live pre-money table (POST answered 500).
  const m = /(?:no such column:\s*|has no column named\s+)([A-Za-z_][\w.]*)/i.exec(msg);
  return m ? m[1] : null;
};
function authed(request, env) {
  const want = (env.ADMIN_TOKEN || "").trim();
  if (!want) return { ok: false, reason: "writes disabled (ADMIN_TOKEN not set)" };
  const got = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!tokensMatch(got, want)) return { ok: false, reason: "bad token" };
  return { ok: true };
}

const OPP_FIELDS = ["slug", "title", "one_liner", "category", "status", "value",
  "effort", "confidence", "fit", "est_monthly_low", "est_monthly_high",
  "time_to_first_dollar", "capital_needed", "skills_needed", "source",
  "source_url", "notes"];

const OPP_STATUSES = new Set(["backlog", "researching", "testing", "scaling", "paused", "killed"]);
const EXP_STATUSES = new Set(["planned", "running", "won", "lost", "paused"]);

async function listOpportunities(env, url) {
  const status = url.searchParams.get("status") || "";
  const category = url.searchParams.get("category") || "";
  const sort = url.searchParams.get("sort") || "score";
  const unreviewedOnly = url.searchParams.get("unreviewed") === "1";
  const vettedNoExpOnly = url.searchParams.get("vetted_no_experiment") === "1";
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const where = [];
  const args = [];
  if (status && OPP_STATUSES.has(status)) { where.push("o.status = ?"); args.push(status); }
  if (category) { where.push("o.category = ?"); args.push(category); }
  if (unreviewedOnly) { where.push("o.notes LIKE '%UNREVIEWED%'"); }
  // Vetted-without-experiment filter (audit 2026-09-26-round2 Task 3): the
  // health probe's predicate verbatim (see the vetted_no_experiment probe
  // below), so the dashboard button filters to exactly the rows the
  // week-line count counts. Status/sort/limit compose as usual. Killed rows
  // are excluded (audit 2026-09-26-round3 Task 2): a vet-then-kill keeps its
  // vetted tag in notes but needs no experiment; paused stays (it can resume).
  if (vettedNoExpOnly) { where.push("o.notes LIKE '%vetted]%' AND o.status != 'killed' AND NOT EXISTS (SELECT 1 FROM experiments e WHERE e.opportunity_id = o.id)"); }
  const order = sort === "updated" ? "o.updated_at DESC" :
    sort === "oldest" ? "o.created_at ASC, o.id ASC" :
    sort === "value" ? "o.value DESC, o.score DESC" : "o.score DESC, o.updated_at DESC";
  const rows = await env.DB.prepare(
    `SELECT o.id, o.slug, o.title, o.one_liner, o.category, o.status, o.value,
       o.effort, o.confidence, o.fit, o.score, o.est_monthly_low, o.est_monthly_high,
       o.time_to_first_dollar, o.capital_needed, o.skills_needed, o.source, o.source_url,
       o.created_at, o.updated_at,
       (o.notes LIKE '%UNREVIEWED%') AS needs_review,
       (SELECT COUNT(*) FROM briefs b WHERE b.opportunity_id = o.id) AS brief_count,
       (SELECT substr(b.first_steps, 1, 300) FROM briefs b WHERE b.opportunity_id = o.id ORDER BY b.version DESC LIMIT 1) AS brief_first_steps,
       (SELECT substr(b.summary, 1, 200) FROM briefs b WHERE b.opportunity_id = o.id ORDER BY b.version DESC LIMIT 1) AS brief_summary,
       (SELECT COUNT(*) FROM experiments e WHERE e.opportunity_id = o.id) AS experiment_count
     FROM opportunities o
     ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY ${order} LIMIT ?`
  ).bind(...args, limit).all();
  // List rows carry needs_review (0/1) instead of full notes: the 8000-char
  // bodies are the single largest per-tap waste (F2). Scores still cap via
  // the bit (falling back to notes when a row still carries them), and the
  // full body is stripped before responding — writers fetch detail first.
  const capped = (rows.results || []).map((r) => {
    const { notes, ...rest } = r;
    const needsReview = r.needs_review ? true : String(notes || "").includes("UNREVIEWED");
    const score = effectiveScore({ value: r.value, effort: r.effort, confidence: r.confidence, fit: r.fit, notes: needsReview ? "UNREVIEWED" : "" });
    return { ...rest, score };
  });
  if (sort === "score") {
    capped.sort((a, b) => (b.score - a.score) || String(b.updated_at).localeCompare(String(a.updated_at)));
  }
  return json({ opportunities: capped });
}

async function getOpportunity(env, id) {
  const row = await env.DB.prepare("SELECT * FROM opportunities WHERE id = ?")
    .bind(id).first();
  if (!row) return json({ error: "not found" }, 404);
  const briefs = await env.DB.prepare(
    "SELECT * FROM briefs WHERE opportunity_id = ? ORDER BY version DESC LIMIT 5")
    .bind(id).all();
  const experiments = await env.DB.prepare(
    "SELECT * FROM experiments WHERE opportunity_id = ? ORDER BY updated_at DESC")
    .bind(id).all();
  return json({ opportunity: { ...row, score: effectiveScore(row) }, briefs: briefs.results || [], experiments: experiments.results || [] });
}

async function createOpportunity(request, env) {
  const a = authed(request, env);
  if (!a.ok) return json({ error: a.reason }, a.reason.startsWith("writes") ? 503 : 401);
  const b = await request.json().catch(() => ({}));
  if (!b.slug || !b.title) return json({ error: "slug and title required" }, 400);
  const o = {
    slug: String(b.slug).toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 80),
    title: String(b.title).slice(0, 200),
    one_liner: String(b.one_liner || "").slice(0, 500),
    category: String(b.category || "other").slice(0, 40),
    status: OPP_STATUSES.has(b.status) ? b.status : "backlog",
    value: clamp10(b.value, 5), effort: clamp10(b.effort, 5),
    confidence: clamp10(b.confidence, 5), fit: clamp10(b.fit, 5),
    est_monthly_low: Math.max(0, Number(b.est_monthly_low) || 0),
    est_monthly_high: Math.max(0, Number(b.est_monthly_high) || 0),
    time_to_first_dollar: String(b.time_to_first_dollar || "").slice(0, 120),
    capital_needed: String(b.capital_needed || "").slice(0, 120),
    skills_needed: Array.isArray(b.skills_needed) ? JSON.stringify(b.skills_needed) : "[]",
    source: String(b.source || "manual").slice(0, 40),
    source_url: String(b.source_url || "").slice(0, 500),
    notes: String(b.notes || "").slice(0, 8000),
  };
  o.score = effectiveScore(o);
  if (o.est_monthly_low > o.est_monthly_high) {
    return json({ error: "est_monthly_low must be <= est_monthly_high", field: "est_monthly_low" }, 400);
  }
  try {
    const r = await env.DB.prepare(
      `INSERT INTO opportunities (${OPP_FIELDS.join(",")}, score)
       VALUES (${OPP_FIELDS.map(() => "?").join(",")}, ?)`
    ).bind(...OPP_FIELDS.map((f) => o[f]), o.score).run();
    return json({ id: r.meta.last_row_id, score: o.score }, 201);
  } catch (e) {
    return json({ error: String(e && e.message || e).slice(0, 300) }, 400);
  }
}

async function updateOpportunity(request, env, id) {
  const a = authed(request, env);
  if (!a.ok) return json({ error: a.reason }, a.reason.startsWith("writes") ? 503 : 401);
  const cur = await env.DB.prepare("SELECT * FROM opportunities WHERE id = ?").bind(id).first();
  if (!cur) return json({ error: "not found" }, 404);
  const b = await request.json().catch(() => ({}));
  const next = { ...cur };
  // Same bounds as createOpportunity: an unbounded PATCH must not write past
  // the newest-kept idiom every other writer honors (F7).
  const OPP_TEXT_BOUNDS = { title: 200, one_liner: 500, category: 40,
    time_to_first_dollar: 120, capital_needed: 120, source: 40,
    source_url: 500, notes: 8000 };
  for (const f of Object.keys(OPP_TEXT_BOUNDS)) {
    if (b[f] !== undefined) next[f] = String(b[f]).slice(0, OPP_TEXT_BOUNDS[f]);
  }
  if (b.status !== undefined && !OPP_STATUSES.has(b.status)) {
    return json({ error: "invalid status: " + String(b.status).slice(0, 40), field: "status" }, 400);
  }
  if (b.status !== undefined && OPP_STATUSES.has(b.status)) next.status = b.status;
  for (const f of ["value", "effort", "confidence", "fit"]) {
    if (b[f] !== undefined) next[f] = clamp10(b[f], cur[f]);
  }
  for (const f of ["est_monthly_low", "est_monthly_high"]) {
    if (b[f] !== undefined) next[f] = Math.max(0, Number(b[f]) || 0);
  }
  if (next.est_monthly_low > next.est_monthly_high) {
    return json({ error: "est_monthly_low must be <= est_monthly_high", field: "est_monthly_low" }, 400);
  }
  // Tagless-clear guard (audit 2026-09-20-round4 F4): a notes PATCH that
  // drops UNREVIEWED without appending a dated verdict tag would silently
  // exit the review queue uncounted (unreviewed drops, vetted_last_7d never
  // rises, no verdict date). Reject it; the row stays untouched. The
  // dashboard never sends this shape (every cleanUnreviewed call site appends
  // a tag), so only raw-API misuse changes shape.
  if (String(cur.notes || "").includes("UNREVIEWED") &&
      !String(next.notes || "").includes("UNREVIEWED") &&
      !VERDICT_TAG.test(String(next.notes || ""))) {
    return json({ error: "clearing UNREVIEWED requires a [YYYY-MM-DD vetted] or [YYYY-MM-DD killed] verdict tag", field: "notes" }, 400);
  }
  // Killed-clear post-mortem guard (audit 2026-09-20-round2B Task 3): killed
  // rows stay on the board for their post-mortem, so a PATCH that clears
  // UNREVIEWED with a killed verdict tag must carry non-space text after the
  // tag — a bare tag 400s and the row stays queued. Reviewed-row kills and
  // every other shape pass through byte-identical (the dashboard already
  // sends tag + text on every kill, empty cancelling client-side).
  if (String(cur.notes || "").includes("UNREVIEWED") &&
      !String(next.notes || "").includes("UNREVIEWED")) {
    const killedTail = KILLED_TAG_TAIL.exec(String(next.notes || ""));
    if (killedTail && !/\S/.test(killedTail[1])) {
      return json({ error: "a [YYYY-MM-DD killed] verdict needs its one-line post-mortem after the tag", field: "notes" }, 400);
    }
  }
  if (Array.isArray(b.skills_needed)) next.skills_needed = JSON.stringify(b.skills_needed);
  next.score = effectiveScore(next);
  await env.DB.prepare(
    `UPDATE opportunities SET title=?, one_liner=?, category=?, status=?, value=?,
     effort=?, confidence=?, fit=?, score=?, est_monthly_low=?, est_monthly_high=?,
     time_to_first_dollar=?, capital_needed=?, skills_needed=?, source=?,
     source_url=?, notes=?, updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
     WHERE id=?`
  ).bind(next.title, next.one_liner, next.category, next.status, next.value,
    next.effort, next.confidence, next.fit, next.score, next.est_monthly_low,
    next.est_monthly_high, next.time_to_first_dollar, next.capital_needed,
    next.skills_needed, next.source, next.source_url, next.notes, id).run();
  return json({ id: Number(id), score: next.score });
}

async function listBriefs(env, url) {
  const opp = url.searchParams.get("opportunity_id");
  const q = opp
    ? env.DB.prepare("SELECT * FROM briefs WHERE opportunity_id = ? ORDER BY version DESC LIMIT 10").bind(opp)
    : env.DB.prepare("SELECT * FROM briefs ORDER BY id DESC LIMIT 20");
  const rows = await q.all();
  return json({ briefs: rows.results || [] });
}

async function createBrief(request, env) {
  const a = authed(request, env);
  if (!a.ok) return json({ error: a.reason }, a.reason.startsWith("writes") ? 503 : 401);
  const b = await request.json().catch(() => ({}));
  if (!b.opportunity_id) return json({ error: "opportunity_id required" }, 400);
  const briefParent = await env.DB.prepare("SELECT id FROM opportunities WHERE id = ?").bind(b.opportunity_id).first();
  if (!briefParent) return json({ error: "opportunity not found", field: "opportunity_id" }, 404);
  const cur = await env.DB.prepare(
    "SELECT COALESCE(MAX(version),0) AS v FROM briefs WHERE opportunity_id = ?")
    .bind(b.opportunity_id).first();
  const version = (cur ? cur.v : 0) + 1;
  const str = (v) => String(v || "");
  const r = await env.DB.prepare(
    `INSERT INTO briefs (opportunity_id, version, summary, what_works,
     numbers_json, risks, first_steps, sources_json, author)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).bind(b.opportunity_id, version, str(b.summary).slice(0, 8000),
    str(b.what_works).slice(0, 8000),
    typeof b.numbers_json === "string" ? b.numbers_json : JSON.stringify(b.numbers || []),
    str(b.risks).slice(0, 8000), str(b.first_steps).slice(0, 8000),
    typeof b.sources_json === "string" ? b.sources_json : JSON.stringify(b.sources || []),
    str(b.author || "manual").slice(0, 40)).run();
  await env.DB.prepare(
    "UPDATE opportunities SET updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?")
    .bind(b.opportunity_id).run();
  return json({ id: r.meta.last_row_id, version }, 201);
}

const daysSince = (iso, now) => {
  if (!iso) return null;
  const ms = Date.parse(String(iso));
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((now - ms) / 86400000));
};

// Reference timestamp for "days in status": running counts from started_at,
// closed rows from ended_at, otherwise from the last row touch. Read-only;
// the human still owns every status move.
const statusRefOf = (r) =>
  r.status === "running" ? (r.started_at || r.updated_at || r.created_at)
  : (r.status === "won" || r.status === "lost") ? (r.ended_at || r.updated_at || r.created_at)
  : (r.updated_at || r.created_at);

async function listExperiments(env, url) {
  const status = url.searchParams.get("status") || "";
  const opp = url.searchParams.get("opportunity_id") || "";
  const where = [];
  const args = [];
  if (status && EXP_STATUSES.has(status)) { where.push("e.status = ?"); args.push(status); }
  if (opp) { where.push("e.opportunity_id = ?"); args.push(opp); }
  const rows = await env.DB.prepare(
    `SELECT e.*, o.title AS opportunity_title, o.slug AS opportunity_slug
     FROM experiments e LEFT JOIN opportunities o ON o.id = e.opportunity_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY e.updated_at DESC LIMIT 100`
  ).bind(...args).all();
  const now = Date.now();
  const withAge = (rows.results || []).map((r) => ({
    ...r,
    orphaned: r.opportunity_title == null,
    days_in_status: daysSince(statusRefOf(r), now),
  }));
  return json({ experiments: withAge });
}

async function createExperiment(request, env) {
  const a = authed(request, env);
  if (!a.ok) return json({ error: a.reason }, a.reason.startsWith("writes") ? 503 : 401);
  const b = await request.json().catch(() => ({}));
  if (!b.opportunity_id || !b.name) return json({ error: "opportunity_id and name required" }, 400);
  if (b.status !== undefined && !EXP_STATUSES.has(b.status)) {
    return json({ error: `invalid status: ${String(b.status).slice(0, 40)}`, field: "status" }, 400);
  }
  const status = EXP_STATUSES.has(b.status) ? b.status : "planned";
  const parent = await env.DB.prepare("SELECT id FROM opportunities WHERE id = ?").bind(b.opportunity_id).first();
  if (!parent) return json({ error: "opportunity not found", field: "opportunity_id" }, 404);
  if (status === "won" || status === "lost") {
    const fields = {};
    if (!String(b.result || "").trim()) fields.result = "result is required to close as won/lost";
    if (!String(b.post_mortem || "").trim()) fields.post_mortem = "post_mortem is required to close as won/lost";
    if (Object.keys(fields).length) return json({ error: "result and post_mortem are required to close as won/lost", fields }, 400);
  }
  const nowIso = new Date().toISOString();
  let started_at = String(b.started_at || "");
  let ended_at = String(b.ended_at || "");
  if (status === "running" && !started_at.trim()) started_at = nowIso;
  if ((status === "won" || status === "lost") && !ended_at.trim()) ended_at = nowIso;
  const cents = (v) => Math.max(0, Math.floor(Number(v) || 0));
  const revenue_cents = cents(b.revenue_cents);
  const spent_cents = cents(b.spent_cents);
  const revenue_source = String(b.revenue_source || "").slice(0, 120);
  const str = (v) => String(v || "");
  const insertArgs = [b.opportunity_id, str(b.name).slice(0, 200), str(b.hypothesis).slice(0, 8000),
    status,
    str(b.budget_cap).slice(0, 120), str(b.spent).slice(0, 120),
    str(b.metric).slice(0, 300), str(b.target).slice(0, 300),
    str(b.result).slice(0, 8000), started_at.slice(0, 30),
    ended_at.slice(0, 30), str(b.post_mortem).slice(0, 8000), revenue_cents, spent_cents, revenue_source];
  let r;
  let dropped = null;
  try {
    r = await env.DB.prepare(
      `INSERT INTO experiments (opportunity_id, name, hypothesis, status, budget_cap,
       spent, metric, target, result, started_at, ended_at, post_mortem,
       revenue_cents, spent_cents, revenue_source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(...insertArgs).run();
  } catch (e) {
    const col = missingColumnOf(e);
    const zeroMoney = revenue_cents === 0 && spent_cents === 0;
    if (col === "revenue_source") {
      // Old-schema tolerance: retry once without revenue_source (DEFAULT '').
      try {
        r = await env.DB.prepare(
          `INSERT INTO experiments (opportunity_id, name, hypothesis, status, budget_cap,
           spent, metric, target, result, started_at, ended_at, post_mortem,
           revenue_cents, spent_cents)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(...insertArgs.slice(0, 14)).run();
      } catch (e2) {
        // Pre-money table: the source retry still names a cents column. Zero
        // cents store exactly DEFAULT 0, so retry once more without all
        // three; any nonzero cent leg rethrows naming the column (503).
        const col2 = missingColumnOf(e2);
        if ((col2 !== "revenue_cents" && col2 !== "spent_cents") || !zeroMoney) throw e2;
        r = await env.DB.prepare(
          `INSERT INTO experiments (opportunity_id, name, hypothesis, status, budget_cap,
           spent, metric, target, result, started_at, ended_at, post_mortem)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(...insertArgs.slice(0, 12)).run();
      }
      if (revenue_source) dropped = ["revenue_source"];
    } else if ((col === "revenue_cents" || col === "spent_cents") && zeroMoney) {
      // $0 tolerance: the table predates the money columns but this write
      // carries no cents, so retry once without both (0 == DEFAULT 0).
      try {
        r = await env.DB.prepare(
          `INSERT INTO experiments (opportunity_id, name, hypothesis, status, budget_cap,
           spent, metric, target, result, started_at, ended_at, post_mortem,
           revenue_source)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(...insertArgs.slice(0, 12), insertArgs[14]).run();
      } catch (e2) {
        // Truly-old table: the cents retry still names revenue_source, so
        // retry once more without all three (a non-empty source is dropped
        // and named below, exactly like the source-only path).
        if (missingColumnOf(e2) !== "revenue_source") throw e2;
        r = await env.DB.prepare(
          `INSERT INTO experiments (opportunity_id, name, hypothesis, status, budget_cap,
           spent, metric, target, result, started_at, ended_at, post_mortem)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(...insertArgs.slice(0, 12)).run();
        if (revenue_source) dropped = ["revenue_source"];
      }
    } else {
      throw e;
    }
  }
  if (status === "won" || status === "lost") {
    const day = nowIso.slice(0, 10);
    const line = outcomeLedgerLine({ day, name: b.name, status, result: b.result, revenue_cents, spent_cents, revenue_source });
    await env.DB.prepare(
      "UPDATE opportunities SET notes = substr(notes || ?, -8000), updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?"
    ).bind("\n" + line, b.opportunity_id).run();
  }
  return json({ id: r.meta.last_row_id, ...(dropped ? { dropped } : {}) }, 201);
}

async function updateExperiment(request, env, id) {
  const a = authed(request, env);
  if (!a.ok) return json({ error: a.reason }, a.reason.startsWith("writes") ? 503 : 401);
  const cur = await env.DB.prepare("SELECT * FROM experiments WHERE id = ?").bind(id).first();
  if (!cur) return json({ error: "not found" }, 404);
  const b = await request.json().catch(() => ({}));
  const next = { ...cur };
  // Same bounds as createExperiment: an unbounded PATCH must not write past
  // the newest-kept idiom every other writer honors (round3 Task 2).
  const EXP_TEXT_BOUNDS = { name: 200, hypothesis: 8000, budget_cap: 120,
    spent: 120, metric: 300, target: 300, result: 8000, started_at: 30,
    ended_at: 30, post_mortem: 8000 };
  for (const f of Object.keys(EXP_TEXT_BOUNDS)) {
    if (b[f] !== undefined) next[f] = String(b[f]).slice(0, EXP_TEXT_BOUNDS[f]);
  }
  if (b.status !== undefined && !EXP_STATUSES.has(b.status)) {
    return json({ error: `invalid status: ${String(b.status).slice(0, 40)}`, field: "status" }, 400);
  }
  if (b.status !== undefined && EXP_STATUSES.has(b.status)) next.status = b.status;
  for (const f of ["revenue_cents", "spent_cents"]) {
    if (b[f] !== undefined) next[f] = Math.max(0, Math.floor(Number(b[f]) || 0));
    else if (next[f] === undefined || next[f] === null) next[f] = 0;
  }
  const nowIso = new Date().toISOString();
  if (b.revenue_source !== undefined) next.revenue_source = String(b.revenue_source).slice(0, 120);
  else if (next.revenue_source === undefined || next.revenue_source === null) next.revenue_source = "";
  if (next.status === "running" && !String(next.started_at || "").trim()) next.started_at = nowIso;
  if (next.status === "won" || next.status === "lost") {
    const fields = {};
    if (!String(next.result || "").trim()) fields.result = "result is required to close as won/lost";
    if (!String(next.post_mortem || "").trim()) fields.post_mortem = "post_mortem is required to close as won/lost";
    if (Object.keys(fields).length) return json({ error: "result and post_mortem are required to close as won/lost", fields }, 400);
    if (!String(next.ended_at || "").trim()) next.ended_at = nowIso;
  }
  // Pre-write snapshot for the post-UPDATE ledger decision below: the UPDATE
  // mutates the stored row, so the transition test must read these, not cur.
  const wasClosed = cur.status === "won" || cur.status === "lost";
  const parentId = cur.opportunity_id;
  const updateArgs = [next.name, next.hypothesis, next.status, next.budget_cap, next.spent,
    next.metric, next.target, next.result, next.started_at, next.ended_at,
    next.post_mortem, next.revenue_cents, next.spent_cents, next.revenue_source, id];
  let dropped = null;
  // Flag only what this write actually lost: a source the request carried.
  // A PATCH without the key (or with "") intended '' and stored ''.
  const flagDroppedSource = () => {
    if (b.revenue_source !== undefined && next.revenue_source) dropped = ["revenue_source"];
  };
  try {
    await env.DB.prepare(
      `UPDATE experiments SET name=?, hypothesis=?, status=?, budget_cap=?, spent=?,
       metric=?, target=?, result=?, started_at=?, ended_at=?, post_mortem=?,
       revenue_cents=?, spent_cents=?, revenue_source=?,
       updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`
    ).bind(...updateArgs).run();
  } catch (e) {
    const col = missingColumnOf(e);
    const zeroMoney = next.revenue_cents === 0 && next.spent_cents === 0;
    if (col === "revenue_source") {
      // Old-schema tolerance: retry once without revenue_source (DEFAULT '').
      try {
        await env.DB.prepare(
          `UPDATE experiments SET name=?, hypothesis=?, status=?, budget_cap=?, spent=?,
           metric=?, target=?, result=?, started_at=?, ended_at=?, post_mortem=?,
           revenue_cents=?, spent_cents=?,
           updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`
        ).bind(...updateArgs.slice(0, 13), id).run();
      } catch (e2) {
        // Pre-money table: the source retry still names a cents column. Zero
        // cents store exactly DEFAULT 0, so retry once more without all
        // three; any nonzero cent leg rethrows naming the column (503).
        const col2 = missingColumnOf(e2);
        if ((col2 !== "revenue_cents" && col2 !== "spent_cents") || !zeroMoney) throw e2;
        await env.DB.prepare(
          `UPDATE experiments SET name=?, hypothesis=?, status=?, budget_cap=?, spent=?,
           metric=?, target=?, result=?, started_at=?, ended_at=?, post_mortem=?,
           updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`
        ).bind(...updateArgs.slice(0, 11), id).run();
      }
      flagDroppedSource();
    } else if ((col === "revenue_cents" || col === "spent_cents") && zeroMoney) {
      // $0 tolerance: the table predates the money columns but this write
      // carries no cents, so retry once without both (0 == DEFAULT 0).
      try {
        await env.DB.prepare(
          `UPDATE experiments SET name=?, hypothesis=?, status=?, budget_cap=?, spent=?,
           metric=?, target=?, result=?, started_at=?, ended_at=?, post_mortem=?,
           revenue_source=?,
           updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`
        ).bind(...updateArgs.slice(0, 11), updateArgs[13], id).run();
      } catch (e2) {
        // Truly-old table: the cents retry still names revenue_source, so
        // retry once more without all three (a carried non-empty source is
        // dropped and named below, exactly like the source-only path).
        if (missingColumnOf(e2) !== "revenue_source") throw e2;
        await env.DB.prepare(
          `UPDATE experiments SET name=?, hypothesis=?, status=?, budget_cap=?, spent=?,
           metric=?, target=?, result=?, started_at=?, ended_at=?, post_mortem=?,
           updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?`
        ).bind(...updateArgs.slice(0, 11), id).run();
        flagDroppedSource();
      }
    } else {
      throw e;
    }
  }
  // Outcome ledger (round3 Task 3): on the transition into won/lost, append
  // a one-line outcome to the parent opportunity notes (newest-kept 8000,
  // same substr idiom as the worker's evidence append) — only AFTER the
  // UPDATE above succeeds. D1 autocommits per statement, so appending first
  // left a phantom line for a still-open row when the UPDATE threw (and the
  // retry doubled it); the line is fully derivable from the closed row, so a
  // crash between UPDATE and append loses nothing unrecoverable. Score
  // untouched — the drawer offers a suggested rescore the human applies with
  // one click.
  if ((next.status === "won" || next.status === "lost") && !wasClosed && parentId) {
    const day = nowIso.slice(0, 10);
    const line = outcomeLedgerLine({ day, name: next.name, status: next.status, result: next.result, revenue_cents: next.revenue_cents, spent_cents: next.spent_cents, revenue_source: next.revenue_source });
    await env.DB.prepare(
      "UPDATE opportunities SET notes = substr(notes || ?, -8000), updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?"
    ).bind("\n" + line, parentId).run();
  }
  return json({ id: Number(id), status: next.status, ...(dropped ? { dropped } : {}) });
}

async function listRuns(env, url) {
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 20));
  const rows = await env.DB.prepare(
    "SELECT * FROM agent_runs ORDER BY id DESC LIMIT ?").bind(limit).all();
  return json({ runs: rows.results || [] });
}

// ---- Money cockpit (2026-10-16) ----
// Leads, money and the Today summary are private: reads need the admin token
// too, because they show what Victor earns and where he applies. The ledger
// only takes amounts with evidence; leads are ranked by expected USD per
// hour times fit (leadScore in worker/src/lib.js).
const LEAD_STATUS_SET = new Set(LEAD_STATUSES);
const MAX_BATCH = 200;
const RESEARCH_WORKER_DEFAULT = "https://aimoney-research.levitinvlad.workers.dev";
const byScore = (a, b) => (b.score - a.score) || String(b.seen_at).localeCompare(String(a.seen_at));
const rankedLead = (l) => ({ ...l, score: leadScore(l), eligibility: leadEligibility(l), pay_basis: leadPayBasis(l), hourly_estimate_usd: leadHourly(l).usd });

function deniedPrivate(request, env) {
  const a = authed(request, env);
  if (a.ok) return null;
  return json({ error: a.reason.startsWith("writes") ? "admin token not configured on the server" : "admin token required" }, a.reason.startsWith("writes") ? 503 : 401);
}

async function listLeads(env, url) {
  const status = url.searchParams.get("status") || "";
  const kind = url.searchParams.get("kind") || "";
  const limit = Math.min(MAX_BATCH, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const where = [];
  const args = [];
  if (status && LEAD_STATUS_SET.has(status)) { where.push("status = ?"); args.push(status); }
  if (kind && LEAD_KINDS.includes(kind)) { where.push("kind = ?"); args.push(kind); }
  const rows = await env.DB.prepare(
    `SELECT * FROM leads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY seen_at DESC, id DESC LIMIT 1000`
  ).bind(...args).all();
  const leads = (rows.results || []).map(rankedLead).sort(byScore).slice(0, limit);
  return json({ leads });
}

async function postLeads(request, env) {
  const b = await request.json().catch(() => ({}));
  const items = Array.isArray(b && b.leads) ? b.leads : (b && b.title ? [b] : []);
  if (!items.length) return json({ error: "send { leads: [...] } with at least one lead" }, 400);
  if (items.length > MAX_BATCH) return json({ error: `at most ${MAX_BATCH} leads per call` }, 400);
  const good = [];
  const rejected = [];
  items.forEach((x, i) => { const l = normalizeLead(x); if (l) good.push(l); else rejected.push(i); });
  if (good.length) await env.DB.batch(good.map((l) => env.DB.prepare(LEAD_UPSERT_SQL).bind(...leadUpsertArgs(l))));
  return json({ upserted: good.length, rejected });
}

async function patchLead(request, env, id) {
  const cur = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(id).first();
  if (!cur) return json({ error: "not found" }, 404);
  const b = await request.json().catch(() => ({}));
  if (b.status !== undefined && !LEAD_STATUS_SET.has(b.status)) {
    return json({ error: "invalid status: " + String(b.status).slice(0, 40), field: "status" }, 400);
  }
  const status = b.status !== undefined ? b.status : cur.status;
  let notes = b.notes !== undefined ? String(b.notes).slice(-4000) : cur.notes;
  if (b.eligibility !== undefined) {
    if (!["confirmed", "unknown", "ineligible"].includes(b.eligibility)) return json({ error: "invalid eligibility", field: "eligibility" }, 400);
    notes = (String(notes || "").replace(/\[eligibility:(?:confirmed|unknown|ineligible)\]/g, "").trim() + `\n[eligibility:${b.eligibility}]`).slice(-4000);
  }
  const fit = b.fit !== undefined ? clamp10(b.fit, cur.fit) : cur.fit;
  await env.DB.prepare(
    "UPDATE leads SET status = ?, notes = ?, fit = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?"
  ).bind(status, notes, fit, id).run();
  return json({ id: Number(id), status });
}

async function listMoney(env, url) {
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 100));
  const rows = await env.DB.prepare("SELECT * FROM money_events ORDER BY occurred_at DESC, id DESC").all();
  const events = rows.results || [];
  return json({ events: events.slice(0, limit), totals: moneyTotals(events) });
}

async function postMoney(request, env) {
  const b = await request.json().catch(() => ({}));
  const items = Array.isArray(b && b.events) ? b.events : (b && b.amount_cents !== undefined ? [b] : []);
  if (!items.length) return json({ error: "send { events: [...] } with at least one money event" }, 400);
  if (items.length > MAX_BATCH) return json({ error: `at most ${MAX_BATCH} events per call` }, 400);
  const good = [];
  const goodIndexes = [];
  const rejected = [];
  items.forEach((x, index) => {
    const r = normalizeMoney(x);
    if (r.value) { good.push(r.value); goodIndexes.push(index); } else rejected.push({ index, error: r.error });
  });
  let inserted = 0;
  if (good.length) {
    // A repeated provider id is idempotent only when its accounting fields
    // agree. Refuse changed amounts instead of smiling while ignoring them.
    const existing = await env.DB.batch(good.map((e) => env.DB.prepare(
      `SELECT occurred_at, kind, amount_cents, currency, external_id FROM money_events
       WHERE source = ? AND (external_id = ? OR (? = 1 AND occurred_at = ? AND kind = ? AND amount_cents = ? AND currency = ?))
       ORDER BY id LIMIT 1`
    ).bind(e.source, e.external_id, e.external_id === [e.occurred_at, e.kind, e.amount_cents, e.currency].join("|") ? 1 : 0, e.occurred_at, e.kind, e.amount_cents, e.currency)));
    const accepted = [];
    const seen = new Map();
    for (let i = 0; i < good.length; i++) {
      const e = good[i];
      const key = JSON.stringify([e.source, e.external_id]);
      const previous = ((existing[i] && existing[i].results) || [])[0] || seen.get(key);
      if (previous && ["occurred_at", "kind", "amount_cents", "currency"].some((field) => previous[field] !== e[field])) {
        rejected.push({ index: goodIndexes[i], error: "external_id already belongs to a different money event" });
      } else {
        // Recognize legacy evidence-based fallback ids without recounting a
        // historical receipt after the key format changes.
        if (previous && previous.external_id) e.external_id = previous.external_id;
        accepted.push(e); seen.set(key, e);
      }
    }
    good.length = 0;
    good.push(...accepted);
    const results = good.length ? await env.DB.batch(good.map((e) => env.DB.prepare(
      `INSERT INTO money_events (occurred_at, source, line, kind, amount_cents, currency, evidence, external_id)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(source, external_id) DO NOTHING`
    ).bind(e.occurred_at, e.source, e.line, e.kind, e.amount_cents, e.currency, e.evidence, e.external_id))) : [];
    for (const r of results || []) inserted += Number((r && r.meta && r.meta.changes) || 0);
  }
  return json({ inserted, duplicates: good.length - inserted, rejected }, rejected.length && !good.length ? 400 : 200);
}

const normalizedLeadTitle = (title) =>
  String(title || "")
    .replace(/\(\s*part[- ]?time\s*\)/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

function dedupeTodayLeads(rows) {
  const seen = new Set();
  const out = [];
  for (const l of rows) {
    const key = `${String(l.source || "").trim().toLowerCase()}\0${normalizedLeadTitle(l.title)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out;
}

async function todaySummary(env) {
  const [money, leads, lines, collector, sources] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM money_events ORDER BY occurred_at DESC, id DESC"),
    env.DB.prepare("SELECT * FROM leads WHERE status IN ('new','applied','doing') ORDER BY seen_at DESC LIMIT 1000"),
    env.DB.prepare(
      `SELECT o.id, o.slug, o.title, o.status,
         (SELECT substr(b.first_steps, 1, 300) FROM briefs b WHERE b.opportunity_id = o.id ORDER BY b.version DESC LIMIT 1) AS next_step
       FROM opportunities o WHERE o.status IN ('testing','scaling') ORDER BY o.updated_at DESC LIMIT 20`),
    env.DB.prepare("SELECT started_at, finished_at, status, added, error FROM agent_runs WHERE agent = 'leads-v1' ORDER BY id DESC LIMIT 1"),
    env.DB.prepare("SELECT source, MAX(seen_at) AS last_seen FROM leads GROUP BY source ORDER BY last_seen DESC, source ASC"),
  ]);
  const events = (money && money.results) || [];
  const open = ((leads && leads.results) || []).map(rankedLead);
  const lead_counts = {};
  for (const l of open) lead_counts[l.status] = (lead_counts[l.status] || 0) + 1;
  return json({
    money: moneyTotals(events),
    recent_money: events.slice(0, 8),
    leads: dedupeTodayLeads(open.filter((l) => l.status === "new" && l.eligibility.status === "confirmed").sort(byScore)).slice(0, 15),
    needs_review: dedupeTodayLeads(open.filter((l) => l.status === "new" && l.eligibility.status !== "confirmed").sort(byScore)).slice(0, 30),
    in_progress: open.filter((l) => l.status !== "new").sort(byScore),
    lead_counts,
    lines: (lines && lines.results) || [],
    collector: ((collector && collector.results) || [])[0] || null,
    sources: (sources && sources.results) || [],
    time: new Date().toISOString(),
  });
}

// Same-origin trigger for the worker (the dashboard used to call the worker
// directly, which the browser blocks: the worker answers no CORS preflight).
// The server adds the token, so it never leaves this origin.
async function runWorkerJob(env, url) {
  const base = String(env.RESEARCH_WORKER_URL || RESEARCH_WORKER_DEFAULT).replace(/\/+$/, "");
  const job = url.searchParams.get("job") === "ideas" ? "ideas" : "leads";
  try {
    const r = await fetch(`${base}/run?job=${job}`, {
      method: "POST", headers: { authorization: `Bearer ${String(env.ADMIN_TOKEN || "").trim()}` },
    });
    const body = await r.json().catch(() => ({}));
    return json({ ...body, job, worker_status: r.status }, r.ok ? 202 : 502);
  } catch {
    return json({ error: "research worker unreachable", job }, 502);
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const parts = (context.params.path || []).filter(Boolean);
  const method = request.method.toUpperCase();
  try {
    if (parts.length === 1 && parts[0] === "health" && method === "GET") {
      const dayAgoIso = new Date(Date.now() - 86400000).toISOString();
      // Vetted-this-week counts tag dates, not touches: the [YYYY-MM-DD vetted]
      // tag the dashboard appends is fixed-width and greppable, so the last 7
      // calendar days match inline — no migration, and a fresh touch on an
      // old-vetted row no longer fakes velocity.
      const vettedDays = [];
      for (let i = 0; i < 7; i++) vettedDays.push(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));
      // One batched round-trip for every independent health select (paired
      // scans merged: lifetime totals, unreviewed+oldest; decisions split from revenue).
      // The noise/swept split below runs as two auxiliary selects after the
      // batch (they refine the noise probe, so they cannot batch with it).
      // Lifetime totals sum every row regardless of status (recorded cents
      // are recorded cents); the weekly probe stays bound to rows closed
      // in-window via ended_at.
      // Probe names for the isolation fallback: when the batch rejects, each
      // statement re-runs individually and the failing probe is named in
      // `health_probe_failures` instead of blanking the whole report (F1).
      const healthProbeNames = ["opportunities", "unreviewed", "bare_without_brief",
        "experiments_by_status", "last_ok_run", "decisions_week",
        "revenue_week", "revenue_lifetime", "vetted_7d", "vetted_no_experiment", "noise_24h",
        "last_vetted"];
      const healthStmts = env.DB ? [
        env.DB.prepare("SELECT COUNT(*) AS n FROM opportunities"),
        env.DB.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM opportunities WHERE notes LIKE '%UNREVIEWED%'"),
        env.DB.prepare("SELECT COUNT(*) AS n FROM opportunities o LEFT JOIN briefs b ON b.opportunity_id = o.id WHERE b.id IS NULL"),
        env.DB.prepare("SELECT status, COUNT(*) AS n FROM experiments GROUP BY status"),
        env.DB.prepare("SELECT finished_at, started_at FROM agent_runs WHERE status='ok' ORDER BY id DESC LIMIT 1"),
        env.DB.prepare("SELECT COUNT(*) AS n FROM experiments WHERE status IN ('won','lost') AND ended_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 days')"),
        env.DB.prepare("SELECT COALESCE(SUM(revenue_cents),0) AS total FROM experiments WHERE status IN ('won','lost') AND ended_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 days')"),
        env.DB.prepare("SELECT COALESCE(SUM(revenue_cents),0) AS revenue, COALESCE(SUM(spent_cents),0) AS spent FROM experiments"),
        env.DB.prepare(`SELECT COUNT(*) AS n FROM opportunities WHERE ${vettedDays.map((d) => `notes LIKE '%[${d} vetted]%'`).join(" OR ")}`),
        env.DB.prepare("SELECT COUNT(*) AS n FROM opportunities o WHERE o.notes LIKE '%vetted]%' AND o.status != 'killed' AND NOT EXISTS (SELECT 1 FROM experiments e WHERE e.opportunity_id = o.id)"),
        env.DB.prepare("SELECT COUNT(*) AS n FROM signals WHERE processed = 1 AND opportunity_id IS NULL AND created_at >= ?").bind(dayAgoIso),
        env.DB.prepare("SELECT substr(notes, -500) AS notes FROM opportunities WHERE notes LIKE '%vetted]%' OR notes LIKE '%killed]%' ORDER BY updated_at DESC LIMIT 2000"),
      ] : [];
      let healthRes = healthStmts.length ? await env.DB.batch(healthStmts).catch(() => null) : null;
      // Isolation fallback (F1): one bad probe (e.g. a SELECT touching a
      // column a migration never applied) must not fail the other eleven. When
      // the batch rejects, each statement re-runs individually: the healthy
      // probes still report, only the failing counts go null, and `db` reads
      // by whether the database answered at all. A total outage keeps the
      // exact outage payload (ok:false, db down, all null, no new key).
      let healthProbeFailures = null;
      let healthProbeDetail = null;
      if (!healthRes && healthStmts.length) {
        const perProbe = [];
        const failed = [];
        const failedDetail = {};
        for (let i = 0; i < healthStmts.length; i++) {
          try {
            if (i === 3 || healthProbeNames[i] === "last_vetted") perProbe.push(await healthStmts[i].all());
            else {
              const row = await healthStmts[i].first();
              perProbe.push({ results: row ? [row] : [] });
            }
          } catch (err) {
            perProbe.push(null);
            failed.push(healthProbeNames[i] || String(i));
            // Schema-drift hint: name ONLY the missing column or table (narrow regex on
            // the driver message) - never the SQL or the raw error text.
            const driftMsg = err instanceof Error ? err.message : String(err ?? "");
            const driftMatch = /no such (column|table):\s*([A-Za-z_][\w.]*)/i.exec(driftMsg);
            if (driftMatch) failedDetail[healthProbeNames[i] || String(i)] = driftMatch[2];
          }
        }
        if (perProbe.some((r) => r !== null)) {
          healthRes = perProbe;
          // A spuriously-rejected batch whose probes all answer attaches no
          // key: presence of health_probe_failures means at least one probe
          // actually failed (an empty array is truthy, so [] would leak).
          healthProbeFailures = failed.length ? failed : null;
          healthProbeDetail = Object.keys(failedDetail).length ? failedDetail : null;
        }
      }
      // Lazy self-migration (Finding 1): only when a money probe actually
      // failed (the old-schema signal) does the handler PRAGMA the table
      // and, when the owner enabled ALLOW_SCHEMA_MIGRATION=1, ADD the
      // missing money columns, then re-run the failed money probes so this
      // same call reports numbers. Default-off: unset leaves the table
      // untouched and the payload names the missing columns plus the
      // disabled line below. At most once per isolate; ADD-only.
      let schemaNote = null;
      if (healthProbeFailures && (healthProbeFailures.includes("revenue_week") || healthProbeFailures.includes("revenue_lifetime"))) {
        schemaNote = await ensureMoneyColumns(env);
        if (schemaNote.migrated) {
          for (const i of [6, 7]) {
            if (!healthProbeFailures.includes(healthProbeNames[i])) continue;
            try {
              const row = await healthStmts[i].first();
              healthRes[i] = { results: row ? [row] : [] };
              healthProbeFailures = healthProbeFailures.filter((n) => n !== healthProbeNames[i]);
              if (healthProbeDetail) delete healthProbeDetail[healthProbeNames[i]];
            } catch {
              // Still failing: keep today's null + failure naming.
            }
          }
          if (!healthProbeFailures.length) { healthProbeFailures = null; healthProbeDetail = null; }
        }
      }
      // A batch with zero answering probes reads as an outage, not as zeros:
      // ok flips to false (so the unchanged verify.sh '"ok":true' grep fails
      // the rollout) and every count key goes null — the dashboard
      // typeof-guards each one.
      const healthDown = !healthRes;
      // Partial-failure honesty: a probe the fallback could not run reports
      // null for its counts (never 0) — the dashboard typeof-guards each one.
      const probeFailed = (i) =>
        healthProbeFailures !== null && healthProbeFailures.includes(healthProbeNames[i]);
      const firstRow = (i) => (healthRes && healthRes[i] && healthRes[i].results && healthRes[i].results[0]) || null;
      const db = firstRow(0);
      const unreviewedRow = firstRow(1);
      const bareRow = firstRow(2);
      const expRows = { results: (healthRes && healthRes[3] && healthRes[3].results) || [] };
      const lastOk = firstRow(4);
      const decisionsWeekRow = firstRow(5);
      const revenueWeekRow = firstRow(6);
      const lifetimeRow = firstRow(7);
      const vettedRow = firstRow(8);
      const vettedNoExpRow = firstRow(9);
      const noiseRow = firstRow(10);
      // Swept/noise split (audit 2026-09-26-round3 Task 3): on tables
      // carrying signals.swept, noise_24h narrows to model-verdict noise and
      // swept_total reports time-expired discards. Pre-migration tables keep
      // the combined count under noise_24h with swept_total null — never a
      // failure, never a health_probe_failures entry.
      let sweptTotal = null;
      if (!healthDown && !probeFailed(10) && noiseRow && !sweptSplitUnavailable) {
        try {
          const verdictNoiseRow = await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM signals WHERE processed = 1 AND opportunity_id IS NULL AND swept = 0 AND created_at >= ?").bind(dayAgoIso).first();
          const sweptRow = await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM signals WHERE swept = 1").first();
          if (verdictNoiseRow && sweptRow) {
            noiseRow.n = verdictNoiseRow.n;
            sweptTotal = sweptRow.n;
          }
        } catch (err) {
          const splitMsg = err instanceof Error ? err.message : String(err ?? "");
          if (/no such column:\s*swept/i.test(splitMsg)) sweptSplitUnavailable = true;
        }
      }
      // Last-verdict date (finding 2, round3 F3): last_vetted stays the max
      // [YYYY-MM-DD vetted] tag (pure vet signal, null when never vetted);
      // last_verdict is the max over [date vetted] and [date killed] so a
      // kill-heavy clearing session still dates its verdict. Parsed in JS
      // (not SQL) so every tag in the transferred tail counts and a stall
      // shows its age without a told count. The probe selects only the
      // trailing 500 chars per row: vettedNotes/kill notes append newest-last
      // under the same 8000-char cap, so the newest tag always lands in the
      // tail while full bodies never cross D1. Row count is bounded too
      // (ORDER BY updated_at DESC LIMIT 2000): verdict tags are appended on
      // touch, so the newest tag rides a recently-touched row inside the
      // window while thousand-verdict histories stop scanning whole-table.
      const lastVettedRows = (healthRes && healthRes[11] && healthRes[11].results) || [];
      let last_vetted = null;
      let last_verdict = null;
      if (!healthDown && !probeFailed(11)) {
        for (const r of lastVettedRows) {
          const text = String((r && r.notes) || "");
          for (const m of text.matchAll(/\[(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])) vetted\]/g)) {
            if (!last_vetted || m[1] > last_vetted) last_vetted = m[1];
            if (!last_verdict || m[1] > last_verdict) last_verdict = m[1];
          }
          for (const m of text.matchAll(/\[(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])) killed\]/g)) {
            if (!last_verdict || m[1] > last_verdict) last_verdict = m[1];
          }
        }
      }
      // Lane metric, read-only from existing columns (no migration): decisions
      // are won/lost rows closed in the window; vetted counts rows carrying
      // the "[YYYY-MM-DD vetted]" tag (see vetOpportunity) dated in the last 7 calendar days.
      const decisionsRow = decisionsWeekRow ? { n: decisionsWeekRow.n } : null;
      const revenueRow = revenueWeekRow ? { total: revenueWeekRow.total } : null;
      const revenueTotalRow = lifetimeRow ? { total: lifetimeRow.revenue } : null;
      const spentTotalRow = lifetimeRow ? { total: lifetimeRow.spent } : null;
      const oldestUnreviewed = unreviewedRow && unreviewedRow.oldest ? { created_at: unreviewedRow.oldest } : null;
      let oldest_unreviewed_age_h = null;
      let hours_since_last_ok_run = null;
      if (lastOk) {
        const ts = lastOk.finished_at || lastOk.started_at || "";
        const ms = ts ? Date.parse(ts) : NaN;
        if (Number.isFinite(ms)) hours_since_last_ok_run = Math.round(((Date.now() - ms) / 3600000) * 10) / 10;
      }
      if (oldestUnreviewed && oldestUnreviewed.created_at) {
        const oms = Date.parse(oldestUnreviewed.created_at);
        if (Number.isFinite(oms)) oldest_unreviewed_age_h = Math.round(((Date.now() - oms) / 3600000) * 10) / 10;
      }
      const experiments_by_status = {};
      for (const r of (expRows.results || [])) experiments_by_status[r.status] = r.n;
      // Failure honesty (audit 2026-09-20-round2 Task 4): a failed status probe
      // reads null (unknown), never {} (no experiments) — mirroring the
      // neighboring counts. Key order preserved for verify.sh.
      // Inflow-paused bit (audit 2026-09-20-round4 F4): derived from the
      // existing unreviewed probe — no new query. Mirrors the worker pause
      // gate (UNREVIEWED_BACKLOG_CAP = 10, worker/src/index.js:18): >10
      // pauses inflow. Null on outage/probe failure like its neighbors.
      const inflow_paused = (healthDown || probeFailed(1)) ? null : ((unreviewedRow ? unreviewedRow.n : 0) > 10);
      let rev = cachedHealthRev || "unknown";
      try {
        const r = cachedHealthRev ? { ok: false } : await fetch(new URL("/release.json", url.origin));
        if (r.ok) {
          const gotRev = (await r.json()).revision;
          if (gotRev) { rev = gotRev; cachedHealthRev = gotRev; }
        }
      } catch { /* static file may be absent in previews */ }
      return json({ ok: !healthDown, rev, db: healthDown ? "down" : (db || healthProbeFailures ? "up" : "down"), opportunities: (healthDown || probeFailed(0)) ? null : (db ? db.n : 0), unreviewed: (healthDown || probeFailed(1)) ? null : (unreviewedRow ? unreviewedRow.n : 0), bare_without_brief: (healthDown || probeFailed(2)) ? null : (bareRow ? bareRow.n : 0), experiments_by_status: (healthDown || probeFailed(3)) ? null : experiments_by_status, hours_since_last_ok_run, oldest_unreviewed_age_h, decisions_last_7d: (healthDown || probeFailed(5)) ? null : (decisionsRow ? decisionsRow.n : 0), revenue_last_7d: (healthDown || probeFailed(6)) ? null : (revenueRow ? (revenueRow.total || 0) : 0), revenue_total: (healthDown || probeFailed(7)) ? null : (revenueTotalRow ? (revenueTotalRow.total || 0) : 0), spent_total: (healthDown || probeFailed(7)) ? null : (spentTotalRow ? (spentTotalRow.total || 0) : 0), vetted_last_7d: (healthDown || probeFailed(8)) ? null : (vettedRow ? vettedRow.n : 0), last_vetted: (healthDown || probeFailed(11)) ? null : last_vetted, last_verdict: (healthDown || probeFailed(11)) ? null : last_verdict, vetted_no_experiment: (healthDown || probeFailed(9)) ? null : (vettedNoExpRow ? vettedNoExpRow.n : 0), noise_24h: (healthDown || probeFailed(10)) ? null : (noiseRow ? noiseRow.n : 0), swept_total: (healthDown || probeFailed(10)) ? null : sweptTotal, inflow_paused, time: new Date().toISOString(), ...(healthProbeFailures ? { health_probe_failures: healthProbeFailures } : {}), ...(healthProbeDetail ? { health_probe_detail: healthProbeDetail } : {}), ...(schemaNote && schemaNote.disabled && schemaNote.missing.length ? { schema_missing_columns: schemaNote.missing, schema_migration: "disabled (set ALLOW_SCHEMA_MIGRATION=1 to add missing columns)" } : {}), ...(schemaNote && !schemaNote.disabled && schemaNote.failed && schemaNote.missing.length ? { schema_missing_columns: schemaNote.missing, schema_migration: "failed (migration attempted but columns are still missing; will retry on the next call)" } : {}) });
    }
    if (parts.length === 1 && parts[0] === "products" && method === "GET") {
      return json(await getProductsCached({ origin: url.origin }));
    }
    if (parts.length === 1 && parts[0] === "meta" && method === "GET") {
      return json({
        worker_url: env.RESEARCH_WORKER_URL || "",
        writes_enabled: Boolean((env.ADMIN_TOKEN || "").trim()),
        scoring: "score = 100 * (value * confidence * fit) / (effort + 1)",
      });
    }
    if (parts[0] === "opportunities" && parts.length === 1 && method === "GET")
      return listOpportunities(env, url);
    if (parts[0] === "opportunities" && parts.length === 1 && method === "POST")
      return createOpportunity(request, env);
    if (parts[0] === "opportunities" && parts.length === 2 && method === "GET")
      return getOpportunity(env, parts[1]);
    if (parts[0] === "opportunities" && parts.length === 2 && (method === "PATCH" || method === "PUT"))
      return updateOpportunity(request, env, parts[1]);
    if (parts[0] === "briefs" && method === "GET") return listBriefs(env, url);
    if (parts[0] === "briefs" && method === "POST") return createBrief(request, env);
    if (parts[0] === "experiments" && parts.length === 1 && method === "GET")
      return listExperiments(env, url);
    if (parts[0] === "experiments" && parts.length === 1 && method === "POST")
      return await createExperiment(request, env);
    if (parts[0] === "experiments" && parts.length === 2 && (method === "PATCH" || method === "PUT"))
      return await updateExperiment(request, env, parts[1]);
    if (parts[0] === "runs" && method === "GET") return listRuns(env, url);
    // Money cockpit routes: every one is private (token on reads too).
    if (["leads", "money", "today", "run"].includes(parts[0])) {
      const deny = deniedPrivate(request, env);
      if (deny) return deny;
      if (parts[0] === "leads" && parts.length === 1 && method === "GET") return await listLeads(env, url);
      if (parts[0] === "leads" && parts.length === 1 && method === "POST") return await postLeads(request, env);
      if (parts[0] === "leads" && parts.length === 2 && (method === "PATCH" || method === "PUT")) return await patchLead(request, env, parts[1]);
      if (parts[0] === "money" && parts.length === 1 && method === "GET") return await listMoney(env, url);
      if (parts[0] === "money" && parts.length === 1 && method === "POST") return await postMoney(request, env);
      if (parts[0] === "today" && parts.length === 1 && method === "GET") return await todaySummary(env);
      if (parts[0] === "run" && parts.length === 1 && method === "POST") return await runWorkerJob(env, url);
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    const col = missingColumnOf(e); if (col) return json({ error: "missing column: " + col, column: col }, 503);
    return json({ error: String(e && e.message || e).slice(0, 500) }, 500);
  }
}
