// Money cockpit API (2026-10-16): leads, money ledger, Today summary and the
// same-origin worker trigger. Unlike api.test.mjs (hand-written D1 stub),
// these run the real SQL: node:sqlite loaded with d1/schema.sql behind a
// small D1-shaped adapter, so the upsert, dedupe and month math are real.
// Run: npm test (node --test, no framework)
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { onRequest } from "./[[path]].js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCHEMA = readFileSync(join(ROOT, "d1/schema.sql"), "utf8");

// D1-shaped adapter: prepare().bind().all()/first()/run() and batch().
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

async function call(DB, path, { method = "GET", token, body, env = {} } = {}) {
  const url = `http://localhost/api/${path}`;
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const request = new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const parts = new URL(url).pathname.replace(/^\/api\//, "").split("/").filter(Boolean);
  const res = await onRequest({ request, env: { DB, ADMIN_TOKEN: "secret", ...env }, params: { path: parts } });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

const lead = (over = {}) => ({ source: "github-bounty", kind: "bounty", title: "Fix parser", url: "https://github.com/a/b/issues/1", pay_text: "$500", fit: 7, ...over });

describe("cockpit routes are private", () => {
  for (const [path, method] of [["leads", "GET"], ["leads", "POST"], ["leads/1", "PATCH"], ["money", "GET"], ["money", "POST"], ["today", "GET"], ["run", "POST"]]) {
    it(`${method} /api/${path} needs the admin token`, async () => {
      const DB = makeD1();
      assert.equal((await call(DB, path, { method })).status, 401);
      assert.equal((await call(DB, path, { method, token: "wrong" })).status, 401);
      assert.equal((await call(DB, path, { method, token: "secret", env: { ADMIN_TOKEN: "" } })).status, 503);
    });
  }
  it("leaves the public reads public", async () => {
    const DB = makeD1();
    assert.equal((await call(DB, "opportunities")).status, 200);
  });
});

describe("leads", () => {
  it("upserts a batch, rejects bad rows by index and ranks by expected $/h times fit", async () => {
    const DB = makeD1();
    const r = await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [
      lead(),
      lead({ source: "mercor", kind: "labeling", title: "Norwegian expert", url: "https://work.mercor.com/jobs/1", pay_text: "$60/hr", fit: 9 }),
      { source: "x", title: "bad link", url: "javascript:alert(1)" },
    ] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { upserted: 2, rejected: [2] });
    const list = await call(DB, "leads", { token: "secret" });
    assert.deepEqual(list.body.leads.map((l) => l.source), ["mercor", "github-bounty"]);
    assert.equal(list.body.leads[0].score, 54);
    assert.equal(list.body.leads[1].pay_usd, 500);
  });

  it("refreshes what the source says but keeps the human's status, and revives expired leads", async () => {
    const DB = makeD1();
    await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [lead()] } });
    DB.sql.exec("UPDATE leads SET status = 'applied', notes = 'sent PR draft'");
    await call(DB, "leads", { method: "POST", token: "secret", body: lead({ pay_text: "$750" }) });
    let row = DB.sql.prepare("SELECT status, notes, pay_usd FROM leads").get();
    assert.deepEqual({ ...row }, { status: "applied", notes: "sent PR draft", pay_usd: 750 });
    DB.sql.exec("UPDATE leads SET status = 'expired'");
    await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [lead()] } });
    row = DB.sql.prepare("SELECT status FROM leads").get();
    assert.equal(row.status, "new");
  });

  it("moves status on PATCH and refuses unknown statuses and ids", async () => {
    const DB = makeD1();
    await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [lead()] } });
    assert.equal((await call(DB, "leads/1", { method: "PATCH", token: "secret", body: { status: "won-ish" } })).status, 400);
    assert.equal((await call(DB, "leads/99", { method: "PATCH", token: "secret", body: { status: "skipped" } })).status, 404);
    const ok = await call(DB, "leads/1", { method: "PATCH", token: "secret", body: { status: "applied", notes: "applied 16 Oct" } });
    assert.deepEqual(ok.body, { id: 1, status: "applied" });
    assert.equal(DB.sql.prepare("SELECT notes FROM leads WHERE id = 1").get().notes, "applied 16 Oct");
  });

  it("refuses an empty or oversized batch", async () => {
    const DB = makeD1();
    assert.equal((await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [] } })).status, 400);
    const many = Array.from({ length: 201 }, (_, i) => lead({ url: `https://github.com/a/b/issues/${i}` }));
    assert.equal((await call(DB, "leads", { method: "POST", token: "secret", body: { leads: many } })).status, 400);
  });
});

describe("money ledger", () => {
  const mercor = { source: "mercor", amount_cents: 149186, occurred_at: "2026-08-19", evidence: "Mercor payout mail 19 Aug 2026" };

  it("counts only receipt-backed money and ignores repeats", async () => {
    const DB = makeD1();
    const first = await call(DB, "money", { method: "POST", token: "secret", body: { events: [mercor, { source: "x", amount_cents: 100, occurred_at: "2026-10-01" }] } });
    assert.equal(first.status, 200);
    assert.equal(first.body.inserted, 1);
    assert.match(first.body.rejected[0].error, /evidence/);
    const again = await call(DB, "money", { method: "POST", token: "secret", body: mercor });
    assert.deepEqual(again.body, { inserted: 0, duplicates: 1, rejected: [] });
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM money_events").get().n, 1);
  });

  it("answers 400 when every event is rejected", async () => {
    const DB = makeD1();
    const r = await call(DB, "money", { method: "POST", token: "secret", body: { events: [{ source: "x", amount_cents: 0, occurred_at: "2026-10-01", evidence: "e" }] } });
    assert.equal(r.status, 400);
  });

  it("totals per currency with refunds negative and transfers left out", async () => {
    const DB = makeD1();
    const now = new Date();
    const thisMonth = now.toISOString().slice(0, 10);
    await call(DB, "money", { method: "POST", token: "secret", body: { events: [
      { source: "lemonsqueezy", amount_cents: 79900, currency: "NOK", occurred_at: thisMonth, evidence: "LS order 1" },
      { source: "lemonsqueezy", kind: "refund", amount_cents: 79900, currency: "NOK", occurred_at: thisMonth, evidence: "LS refund 1" },
      { source: "apify", amount_cents: 2500, occurred_at: thisMonth, evidence: "Apify payout mail" },
      { source: "apify", kind: "transfer", amount_cents: 2500, occurred_at: thisMonth, evidence: "PayPal transfer" },
    ] } });
    const r = await call(DB, "money", { token: "secret" });
    assert.deepEqual(r.body.totals.this_month, { NOK: 0, USD: 2500 });
    assert.equal(r.body.events.length, 4);
  });
});

describe("today summary", () => {
  it("brings money, ranked new leads, work in progress, product lines and the last collector run", async () => {
    const DB = makeD1();
    await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [
      lead(),
      lead({ source: "respondent", kind: "study", title: "60 min interview", url: "https://app.respondent.io/p/1", pay_text: "$150 for 60 minutes", fit: 8 }),
      lead({ source: "doffin", kind: "consulting", title: "Power BI rammeavtale", url: "https://doffin.no/notices/1", pay_text: "", fit: 6 }),
    ] } });
    await call(DB, "leads/2", { method: "PATCH", token: "secret", body: { eligibility: "confirmed" } });
    await call(DB, "leads/3", { method: "PATCH", token: "secret", body: { status: "applied" } });
    DB.sql.exec(`INSERT INTO opportunities (slug, title, status) VALUES ('csv-compare', 'CSV Compare', 'testing'), ('idea', 'Idea', 'backlog')`);
    DB.sql.exec(`INSERT INTO agent_runs (agent, trigger, status, added) VALUES ('leads-v1', 'cron', 'ok', 3)`);
    const r = await call(DB, "today", { token: "secret" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.leads.map((l) => l.source), ["respondent", "github-bounty"]);
    assert.deepEqual(r.body.in_progress.map((l) => l.source), ["doffin"]);
    assert.deepEqual(r.body.lead_counts, { new: 2, applied: 1 });
    assert.deepEqual(r.body.lines.map((l) => l.slug), ["csv-compare"]);
    assert.equal(r.body.collector.added, 3);
    assert.ok(r.body.money && r.body.money.this_month);
  });
});

describe("same-origin worker trigger", () => {
  let realFetch;
  beforeEach(() => { realFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = realFetch; });

  it("forwards to the worker with the server's token and answers 202", async () => {
    const seen = [];
    globalThis.fetch = async (u, init) => { seen.push({ u: String(u), auth: init.headers.authorization }); return new Response(JSON.stringify({ status: "accepted" }), { status: 202 }); };
    const r = await call(makeD1(), "run", { method: "POST", token: "secret" });
    assert.equal(r.status, 202);
    assert.equal(r.body.job, "leads");
    assert.deepEqual(seen, [{ u: "https://aimoney-research.levitinvlad.workers.dev/run?job=leads", auth: "Bearer secret" }]);
  });

  it("answers 502 when the worker cannot be reached", async () => {
    globalThis.fetch = async () => { throw new Error("down"); };
    const r = await call(makeD1(), "run", { method: "POST", token: "secret" });
    assert.equal(r.status, 502);
  });
});

describe("money cockpit integrity", () => {
  it("keeps unverified expensive studies out of Today and allows an explicit human review", async () => {
    const DB = makeD1();
    await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [
      lead({ source: "userinterviews", kind: "study", title: "Unknown eligibility interview", pay_text: "$1000 for 60 minutes", fit: 8 }),
      lead({ source: "mercor", kind: "labeling", title: "Norwegian expert", pay_text: "$60/hr", fit: 9 }),
      lead({ source: "old", title: "Expired bounty", deadline: "2020-01-01" }),
    ] } });
    let r = await call(DB, "today", { token: "secret" });
    assert.deepEqual(r.body.leads.map(l => l.source), ["mercor"]);
    assert.equal(r.body.needs_review.length, 2);
    assert.equal(r.body.leads[0].pay_basis, "stated_hourly");
    assert.equal(r.headers.get("cache-control"), "no-store");
    await call(DB, "leads/1", { method: "PATCH", token: "secret", body: { eligibility: "confirmed", fit: 8 } });
    r = await call(DB, "today", { token: "secret" });
    assert.equal(r.body.leads[0].source, "userinterviews");
    await call(DB, "leads/1", { method: "PATCH", token: "secret", body: { eligibility: "ineligible" } });
    r = await call(DB, "today", { token: "secret" });
    assert.deepEqual(r.body.leads.map(l => l.source), ["mercor"]);
  });
  it("cannot count an edited receipt twice and rejects conflicting provider event ids", async () => {
    const DB = makeD1();
    const event = { source: "ls", external_id: "order:1", amount_cents: 79900, currency: "NOK", occurred_at: "2026-10-01", evidence: "Order 1" };
    await call(DB, "money", { method: "POST", token: "secret", body: event });
    const conflicting = await call(DB, "money", { method: "POST", token: "secret", body: { ...event, amount_cents: 199900 } });
    assert.equal(conflicting.status, 400);
    assert.match(conflicting.body.rejected[0].error, /different money event/);
    const withoutId = { ...event, external_id: undefined, source: "manual" };
    await call(DB, "money", { method: "POST", token: "secret", body: withoutId });
    const repeat = await call(DB, "money", { method: "POST", token: "secret", body: { ...withoutId, evidence: "Same order, other receipt wording" } });
    assert.equal(repeat.body.duplicates, 1);
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM money_events").get().n, 2);
    const sameBatch = await call(DB, "money", { method: "POST", token: "secret", body: { events: [
      { ...event, external_id: "order:2" }, { ...event, external_id: "order:2", currency: "USD" },
    ] } });
    assert.equal(sameBatch.body.inserted, 1);
    assert.equal(sameBatch.body.rejected.length, 1);
  });
});

describe("legacy money receipts", () => {
  it("recognizes an old evidence-derived fallback key without adding money again", async () => {
    const DB = makeD1();
    DB.sql.prepare("INSERT INTO money_events (source, occurred_at, kind, amount_cents, currency, evidence, external_id) VALUES (?,?,?,?,?,?,?)").run(
      "mercor", "2026-08-19T00:00:00Z", "income", 149186, "USD", "Old payout receipt", "2026-08-19T00:00:00Z|149186|USD|Old payout receipt"
    );
    const r = await call(DB, "money", { method: "POST", token: "secret", body: { source: "mercor", amount_cents: 149186, occurred_at: "2026-08-19", evidence: "Payout receipt with clearer wording" } });
    assert.equal(r.body.inserted, 0);
    assert.equal(r.body.duplicates, 1);
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM money_events").get().n, 1);
  });
});
