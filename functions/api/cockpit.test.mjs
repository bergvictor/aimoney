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
import * as productsMod from "../lib/products.js";
const { PRODUCTS, checkProducts, getProductsCached, _resetProductsCacheForTests } = productsMod;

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

describe("GET /api/products and functions/lib/products.js", () => {
  let realFetch;
  beforeEach(() => { realFetch = globalThis.fetch; _resetProductsCacheForTests(); });
  afterEach(() => { globalThis.fetch = realFetch; _resetProductsCacheForTests(); });

  it("exports no onRequest handler and pins the fixed 15 products in self, work and demo groups with prices", () => {
    const badExports = Object.keys(productsMod).filter((k) => /^onRequest/i.test(k));
    assert.deepEqual(badExports, [], "files under functions/lib must not export onRequest*");
    assert.equal(PRODUCTS.length, 15);
    assert.equal(PRODUCTS.filter((p) => p.group === "self").length, 7);
    assert.equal(PRODUCTS.filter((p) => p.group === "work").length, 3);
    assert.equal(PRODUCTS.filter((p) => p.group === "demo").length, 5);
    assert.deepEqual(PRODUCTS.map((p) => p.id), [
      "apify", "csv-compare", "tender-radar", "global-data", "nordic-data",
      "ehf-kit", "partner-links",
      "angle-lab", "fakturaflyt", "vimplement",
      "free-checks", "storewatch", "bookingflyt", "styringsdata", "vinvest",
    ]);
    const byId = Object.fromEntries(PRODUCTS.map((p) => [p.id, p]));
    assert.equal(byId["csv-compare"].price, "NOK 799 or 1,999, once");
    assert.equal(byId["ehf-kit"].price, "NOK 790, once");
    assert.equal(byId["ehf-kit"].name, "E-invoice kit");
    assert.equal(byId["ehf-kit"].url, "https://www.vimplement.no/ehf");
    assert.equal(byId["tender-radar"].price, "USD 29 a month or per lookup");
    assert.equal(byId["apify"].price, "Per result");
    assert.equal(byId["global-data"].price, "Per lookup");
    assert.equal(byId["nordic-data"].price, "Per lookup");
    assert.equal(byId["partner-links"].name, "Affiliate links");
    assert.equal(byId["partner-links"].url, "https://vimplement-tools.pages.dev/compliance-audit/");
    assert.equal(byId["storewatch"].group, "demo");
    assert.equal(byId["storewatch"].text, "Tells a shop when a competitor on Shopify changes a price or runs out of stock. Free to try, no payment yet.");
    for (const id of ["partner-links", "angle-lab", "fakturaflyt", "vimplement", "free-checks", "storewatch", "bookingflyt", "styringsdata", "vinvest"]) {
      assert.equal(byId[id].price, undefined, `${id} must have no price`);
    }
  });

  it("classifies 200, 301-to-200, 403, 404, 500, timeout, cancels bodies, caps concurrency at 6, and reads Apify + partner clicks", async () => {
    const sample = [
      { id: "p200", name: "Ok", url: "https://ok.test/", group: "self", text: "ok", price: "Per lookup" },
      { id: "p301", name: "Redir", url: "https://redir.test/", group: "self", text: "redir" },
      { id: "p403", name: "Block", url: "https://block.test/", group: "work", text: "block" },
      { id: "p404", name: "Miss", url: "https://miss.test/", group: "demo", text: "miss" },
      { id: "p500", name: "Err", url: "https://err.test/", group: "demo", text: "err" },
      { id: "ptime", name: "Slow", url: "https://slow.test/", group: "demo", text: "slow" },
      { id: "p7", name: "Extra1", url: "https://extra1.test/", group: "demo", text: "e1" },
      { id: "p8", name: "Extra2", url: "https://extra2.test/", group: "demo", text: "e2" },
    ];
    let active = 0;
    let maxActive = 0;
    let cancelled = 0;
    const redirects = [];
    const makeRes = (status) => ({
      status,
      ok: status >= 200 && status < 300,
      body: { cancel: async () => { cancelled++; } },
      async json() { throw new Error("product body must not be read"); },
    });
    const fetchStub = async (url, init = {}) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        const u = String(url);
        if (u.startsWith("https://api.apify.com/")) {
          await new Promise((r) => setTimeout(r, 5));
          return new Response(JSON.stringify({
            data: {
              total: 22,
              items: [
                { stats: { totalUsers30Days: 5 } },
                { stats: { totalUsers30Days: 0 } },
                { stats: { totalUsers30Days: 1 } },
              ],
            },
          }), { status: 200 });
        }
        if (u === "https://vimplement-tools.pages.dev/api/partner-clicks") {
          await new Promise((r) => setTimeout(r, 5));
          return new Response(JSON.stringify({ ok: true, days: 30, clicks: 12 }), { status: 200 });
        }
        redirects.push(init.redirect);
        if (u === "https://slow.test/") {
          return await new Promise((_, reject) => {
            if (init.signal) init.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        await new Promise((r) => setTimeout(r, 5));
        if (u === "https://ok.test/") return makeRes(200);
        if (u === "https://redir.test/") return makeRes(init.redirect === "follow" ? 200 : 301);
        if (u === "https://block.test/") return makeRes(403);
        if (u === "https://miss.test/") return makeRes(404);
        if (u === "https://err.test/") return makeRes(500);
        return makeRes(200);
      } finally {
        active--;
      }
    };
    const ts = Date.parse("2026-12-29T10:00:00Z");
    const out = await checkProducts(sample, fetchStub, ts, { timeoutMs: 30 });
    assert.equal(out.checked_at, "2026-12-29T10:00:00.000Z");
    assert.ok(maxActive <= 6, `concurrency exceeded 6: ${maxActive}`);
    assert.ok(redirects.every((r) => r === "follow"), "product checks must follow redirects");
    assert.equal(cancelled, 7, "non-timeout product responses must cancel their bodies");
    const byId = Object.fromEntries(out.products.map((p) => [p.id, p.state]));
    assert.deepEqual(byId, {
      p200: "up", p301: "up", p403: "unknown", p404: "down", p500: "down", ptime: "down", p7: "up", p8: "up",
    });
    assert.equal(out.products[0].price, "Per lookup");
    assert.equal("price" in out.products[1], false, "products without price must omit the field");
    assert.deepEqual(out.apify, { tools: 22, tools_used_30d: 2 });
    assert.deepEqual(out.partner_clicks, { days: 30, clicks: 12 });
  });

  it("handles partner-clicks for 0, 1, 12, missing, wrong, and slow answers without blocking other checks", async () => {
    const sample = [{ id: "p1", name: "Site", url: "https://ok.test/", group: "self", text: "ok" }];
    const runWith = async (partnerHandler, timeoutMs = 40) => {
      const fetchStub = async (url, init = {}) => {
        const u = String(url);
        if (u.startsWith("https://api.apify.com/")) return new Response(JSON.stringify({ data: { total: 1, items: [] } }), { status: 200 });
        if (u === "https://vimplement-tools.pages.dev/api/partner-clicks") return partnerHandler(init);
        return new Response("", { status: 200 });
      };
      return checkProducts(sample, fetchStub, Date.parse("2026-12-29T10:00:00Z"), { timeoutMs });
    };

    for (const clicks of [0, 1, 12]) {
      const ok = await runWith(() => new Response(JSON.stringify({ ok: true, days: 30, clicks }), { status: 200 }));
      assert.deepEqual(ok.partner_clicks, { days: 30, clicks });
      assert.equal(ok.products[0].state, "up");
    }

    // Missing / HTTP error / wrong shapes -> null, other checks stay up.
    const badResponses = [
      () => new Response("nope", { status: 404 }),
      () => new Response("err", { status: 500 }),
      () => new Response("not json", { status: 200 }),
      () => new Response(JSON.stringify({ ok: false, days: 30, clicks: 12 }), { status: 200 }),
      () => new Response(JSON.stringify({ days: 30, clicks: 12 }), { status: 200 }),
      () => new Response(JSON.stringify({ ok: true, days: 0, clicks: 12 }), { status: 200 }),
      () => new Response(JSON.stringify({ ok: true, days: 30, clicks: -1 }), { status: 200 }),
      () => new Response(JSON.stringify({ ok: true, days: 30, clicks: "12" }), { status: 200 }),
      () => new Response(JSON.stringify({ ok: true, days: 30, clicks: 1.5 }), { status: 200 }),
      () => { throw new Error("network down"); },
    ];
    for (const handler of badResponses) {
      const out = await runWith(handler);
      assert.equal(out.partner_clicks, null);
      assert.equal(out.products[0].state, "up");
    }

    // Slow answer -> times out cleanly to null without breaking product checks.
    const slow = await runWith((init) => new Promise((_, reject) => {
      if (init.signal) init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }), 25);
    assert.equal(slow.partner_clicks, null);
    assert.equal(slow.products[0].state, "up");
  });

  it("returns apify: null on Apify errors and classifies 401/429 as unknown and 410 as down", async () => {
    const sample = [
      { id: "p401", name: "Auth", url: "https://a.test/", group: "self", text: "a" },
      { id: "p429", name: "Rate", url: "https://b.test/", group: "work", text: "b" },
      { id: "p410", name: "Gone", url: "https://c.test/", group: "demo", text: "c" },
    ];
    const fetchStub = async (url) => {
      const u = String(url);
      if (u.startsWith("https://api.apify.com/")) return new Response("bad", { status: 500 });
      if (u === "https://vimplement-tools.pages.dev/api/partner-clicks") return new Response("bad", { status: 500 });
      if (u === "https://a.test/") return new Response("", { status: 401 });
      if (u === "https://b.test/") return new Response("", { status: 429 });
      return new Response("", { status: 410 });
    };
    const out = await checkProducts(sample, fetchStub, Date.parse("2026-12-29T10:00:00Z"));
    assert.deepEqual(out.products.map((p) => p.state), ["unknown", "unknown", "down"]);
    assert.equal(out.apify, null);
    assert.equal(out.partner_clicks, null);
  });

  it("caches healthy checks for 15 minutes, all-unhealthy for 1 minute, skips outside calls after a good check, and ignores request params", async () => {
    let clock = Date.parse("2026-12-29T10:00:00Z");
    let fetchCalls = 0;
    let mode = "up";
    const seenUrls = [];
    const cacheStore = new Map();
    const fakeCache = {
      async match(req) { const hit = cacheStore.get(req.url); return hit ? hit.clone() : undefined; },
      async put(req, res) { cacheStore.set(req.url, res.clone()); },
    };
    const fetchStub = async (url) => {
      fetchCalls++;
      seenUrls.push(String(url));
      await new Promise((r) => setTimeout(r, 15));
      if (String(url).startsWith("https://api.apify.com/")) {
        return new Response(JSON.stringify({ data: { total: 5, items: [{ stats: { totalUsers30Days: 1 } }] } }), { status: 200 });
      }
      if (String(url) === "https://vimplement-tools.pages.dev/api/partner-clicks") {
        return new Response(JSON.stringify({ ok: true, days: 30, clicks: 12 }), { status: 200 });
      }
      return new Response("", { status: mode === "up" ? 200 : 503 });
    };
    // First check runs 15 products + 1 Apify + 1 partner-clicks = 17 fetches; next call makes no outside call.
    const a = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: fetchStub, now: () => clock, cache: fakeCache });
    assert.equal(fetchCalls, 17);
    const b = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: fetchStub, now: () => clock, cache: fakeCache });
    assert.equal(fetchCalls, 17, "call right after a good check must make no outside call");
    assert.deepEqual(a, b);
    assert.deepEqual(a.partner_clicks, { days: 30, clicks: 12 });
    assert.equal(cacheStore.size, 1, "cache uses one fixed synthetic URL");
    assert.ok([...cacheStore.keys()][0].startsWith("https://aimoney.pages.dev/"), "cache key stays on request origin");

    // 14 minutes later: still served from memory cache.
    clock += 14 * 60 * 1000;
    await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: fetchStub, now: () => clock, cache: fakeCache });
    assert.equal(fetchCalls, 17, "15-minute memory cache must serve within window");

    // 16 minutes later: expires and re-checks; simulate all sites down (1-minute cache rule).
    mode = "down";
    clock += 2 * 60 * 1000;
    const downRes = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: fetchStub, now: () => clock, cache: fakeCache });
    assert.equal(fetchCalls, 34);
    assert.ok(downRes.products.every((p) => p.state === "down"));
    const cachedHdr = [...cacheStore.values()][0].headers.get("cache-control");
    assert.equal(cachedHdr, "public, max-age=60", "all-down answer must cache for 1 minute at most");

    // 30 seconds later: still cached; 61 seconds later: re-checks!
    clock += 30 * 1000;
    await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: fetchStub, now: () => clock, cache: fakeCache });
    assert.equal(fetchCalls, 34, "all-down answer still cached within 1 minute");
    mode = "up";
    clock += 31 * 1000;
    const recovered = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: fetchStub, now: () => clock, cache: fakeCache });
    assert.equal(fetchCalls, 51, "all-down answer must expire after 1 minute");
    assert.ok(recovered.products.every((p) => p.state === "up"));

    // Public API route: ignores query params, rejects POST, responds with no-store.
    _resetProductsCacheForTests();
    seenUrls.length = 0;
    globalThis.fetch = fetchStub;
    const r = await call(makeD1(), "products?url=https://evil.test/ssrf&host=127.0.0.1");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.body.products.length, 15);
    assert.deepEqual(r.body.partner_clicks, { days: 30, clicks: 12 });
    assert.ok(seenUrls.every((u) => !u.includes("evil.test") && !u.includes("127.0.0.1")), "request parameters must never influence fetched URLs");
    const postRes = await call(makeD1(), "products", { method: "POST", token: "secret", body: {} });
    assert.equal(postRes.status, 404, "POST /api/products must not be allowed");
  });

  it("does not block a second call when a first call's outside fetches never finish", async () => {
    const clock = Date.parse("2026-12-29T10:00:00Z");
    const pendingRejects = [];
    let cleanup = false;
    let firstCalls = 0;
    const stalledFetch = () => {
      firstCalls++;
      if (cleanup) return Promise.reject(new Error("test cleanup"));
      return new Promise((_, reject) => { pendingRejects.push(reject); });
    };
    let secondCalls = 0;
    const okFetch = async (url) => {
      secondCalls++;
      if (String(url).startsWith("https://api.apify.com/")) {
        return new Response(JSON.stringify({ data: { total: 4, items: [{ stats: { totalUsers30Days: 2 } }, { stats: { totalUsers30Days: 1 } }] } }), { status: 200 });
      }
      if (String(url) === "https://vimplement-tools.pages.dev/api/partner-clicks") {
        return new Response(JSON.stringify({ ok: true, days: 30, clicks: 7 }), { status: 200 });
      }
      return new Response("", { status: 200 });
    };
    const cacheStore = new Map();
    let cachePuts = 0;
    const fakeCache = {
      async match(req) { const hit = cacheStore.get(req.url); return hit ? hit.clone() : undefined; },
      async put(req, res) { cachePuts++; cacheStore.set(req.url, res.clone()); },
    };

    const first = getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: stalledFetch, now: () => clock, cache: fakeCache, timeoutMs: 5000 });
    try {
      await new Promise((r) => setImmediate(r));
      assert.ok(firstCalls > 0, "first call must have started its outside calls");
      const second = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: fakeCache, timeoutMs: 5000 });
      assert.equal(secondCalls, 17, "second call must run its own full check");
      assert.equal(second.products.length, 15);
      assert.ok(second.products.every((p) => p.state === "up"));
      assert.deepEqual(second.apify, { tools: 4, tools_used_30d: 2 });
      assert.deepEqual(second.partner_clicks, { days: 30, clicks: 7 });
      assert.equal(cachePuts, 1, "healthy second call must populate edge cache once");
      const firstState = await Promise.race([first.then(() => "settled", () => "settled"), Promise.resolve("pending")]);
      assert.equal(firstState, "pending", "second call must finish while first call is still stuck");

      // After the second call's good check, a third call makes no outside call.
      const third = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: fakeCache, timeoutMs: 5000 });
      assert.equal(secondCalls, 17, "call after a good check must make no outside call");
      assert.deepEqual(third, second);

      // Once the stalled first call settles with down results, neither memCache nor edge cache is overwritten.
      cleanup = true;
      while (pendingRejects.length) pendingRejects.pop()(new Error("test cleanup"));
      const settledFirst = await first;
      assert.ok(settledFirst.products.every((p) => p.state === "down"), "stalled first call settles with down results");
      assert.equal(cachePuts, 1, "late down result must not overwrite edge cache");

      const fourth = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: fakeCache, timeoutMs: 5000 });
      assert.equal(secondCalls, 17, "subsequent call must still hit memory cache");
      assert.deepEqual(fourth, second, "subsequent call must still receive healthy second call's cached data");

      _resetProductsCacheForTests();
      const fifth = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: fakeCache, timeoutMs: 5000 });
      assert.equal(secondCalls, 17, "cold-memory call must still hit healthy edge cache");
      assert.deepEqual(fifth, second, "edge cache must still hold healthy second call's data");
    } finally {
      cleanup = true;
      while (pendingRejects.length) pendingRejects.pop()(new Error("test cleanup"));
      await first.catch(() => {});
    }
  });

  it("does not downgrade memCache when a slow edge-cache hit settles after a fresher check", async () => {
    const clock = Date.parse("2026-12-29T10:00:00Z");
    const olderCheckedAt = new Date(clock - 5 * 60 * 1000).toISOString();
    const olderData = {
      products: PRODUCTS.map((p) => ({ ...p, state: "up", checked_at: olderCheckedAt })),
      apify: null,
      partner_clicks: null,
      checked_at: olderCheckedAt,
    };
    let releaseHit;
    const slowEdgeCache = {
      async match() {
        return {
          json: () => new Promise((resolve) => { releaseHit = () => resolve(olderData); }),
        };
      },
      async put() {},
    };
    const okFetch = async (url) => {
      if (String(url).startsWith("https://api.apify.com/")) {
        return new Response(JSON.stringify({ data: { total: 2, items: [] } }), { status: 200 });
      }
      if (String(url) === "https://vimplement-tools.pages.dev/api/partner-clicks") {
        return new Response(JSON.stringify({ ok: true, days: 30, clicks: 3 }), { status: 200 });
      }
      return new Response("", { status: 200 });
    };

    const slowEdgeCall = getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: slowEdgeCache });
    await new Promise((r) => setImmediate(r));
    const fresher = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: null });
    assert.equal(fresher.checked_at, "2026-12-29T10:00:00.000Z");

    releaseHit();
    await slowEdgeCall;

    let extraFetches = 0;
    const later = await getProductsCached({
      origin: "https://aimoney.pages.dev",
      fetchImpl: async () => { extraFetches++; return new Response("", { status: 200 }); },
      now: () => clock + 12 * 60 * 1000,
      cache: null,
    });
    assert.equal(extraFetches, 0, "fresher memCache entry must stay valid past the older edge hit's expiry");
    assert.deepEqual(later, fresher, "memCache must keep the fresher check rather than the older edge hit");
  });

  it("answers with older in-memory data and its old checked_at when a later check throws, and throws when memory is empty", async () => {
    let clock = Date.parse("2026-12-29T10:00:00Z");
    const boom = async () => { throw new Error("unexpected check crash"); };

    // Without older data, the error still goes through.
    await assert.rejects(
      () => getProductsCached({ origin: "https://aimoney.pages.dev", now: () => clock, cache: null, checkImpl: boom }),
      /unexpected check crash/
    );

    const okFetch = async (url) => {
      if (String(url).startsWith("https://api.apify.com/")) {
        return new Response(JSON.stringify({ data: { total: 3, items: [] } }), { status: 200 });
      }
      if (String(url) === "https://vimplement-tools.pages.dev/api/partner-clicks") {
        return new Response(JSON.stringify({ ok: true, days: 30, clicks: 5 }), { status: 200 });
      }
      return new Response("", { status: 200 });
    };
    const first = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: null });
    assert.equal(first.checked_at, "2026-12-29T10:00:00.000Z");

    // Cache expires after 16 minutes; the fresh check throws -> older data returns with its old checked_at.
    clock += 16 * 60 * 1000;
    const fallback = await getProductsCached({ origin: "https://aimoney.pages.dev", now: () => clock, cache: null, checkImpl: boom });
    assert.deepEqual(fallback, first);
    assert.equal(fallback.checked_at, "2026-12-29T10:00:00.000Z");

    // Next call after recovery still refreshes instead of keeping the old data cached forever.
    clock += 60 * 1000;
    const refreshed = await getProductsCached({ origin: "https://aimoney.pages.dev", fetchImpl: okFetch, now: () => clock, cache: null });
    assert.equal(refreshed.checked_at, "2026-12-29T10:17:00.000Z");
  });

  it("leaves no inFlight identifier in functions/lib/products.js", () => {
    const src = readFileSync(join(ROOT, "functions/lib/products.js"), "utf8");
    assert.equal(/\binFlight\b/i.test(src), false, "functions/lib/products.js must not contain inFlight");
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
  const sample = { source: "example", amount_cents: 123456, occurred_at: "2026-01-15", evidence: "Invented receipt 1" };

  it("counts only receipt-backed money and ignores repeats", async () => {
    const DB = makeD1();
    const first = await call(DB, "money", { method: "POST", token: "secret", body: { events: [sample, { source: "x", amount_cents: 100, occurred_at: "2026-10-01" }] } });
    assert.equal(first.status, 200);
    assert.equal(first.body.inserted, 1);
    assert.match(first.body.rejected[0].error, /evidence/);
    const again = await call(DB, "money", { method: "POST", token: "secret", body: sample });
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
  it("brings money, ranked new leads, work in progress, product lines, collector and per-source last_seen", async () => {
    const DB = makeD1();
    await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [
      lead(),
      lead({ source: "respondent", kind: "study", title: "60 min interview", url: "https://app.respondent.io/p/1", pay_text: "$150 for 60 minutes", fit: 8 }),
      lead({ source: "doffin", kind: "consulting", title: "Power BI rammeavtale", url: "https://doffin.no/notices/1", pay_text: "", fit: 6 }),
      lead({ source: "dataannotation", kind: "labeling", title: "Old expired role", url: "https://app.dataannotation.tech/1", pay_text: "$40/hr", fit: 8 }),
    ] } });
    await call(DB, "leads/2", { method: "PATCH", token: "secret", body: { eligibility: "confirmed" } });
    await call(DB, "leads/3", { method: "PATCH", token: "secret", body: { status: "applied" } });
    DB.sql.exec(`UPDATE leads SET seen_at = '2026-12-28T10:00:00Z' WHERE source = 'respondent'`);
    DB.sql.exec(`UPDATE leads SET seen_at = '2026-12-27T10:00:00Z' WHERE source = 'github-bounty'`);
    DB.sql.exec(`UPDATE leads SET seen_at = '2026-12-26T10:00:00Z' WHERE source = 'doffin'`);
    DB.sql.exec(`UPDATE leads SET status = 'expired', seen_at = '2026-11-13T10:00:00Z' WHERE source = 'dataannotation'`);
    DB.sql.exec(`INSERT INTO opportunities (slug, title, status) VALUES ('csv-compare', 'CSV Compare', 'testing'), ('idea', 'Idea', 'backlog')`);
    DB.sql.exec(`INSERT INTO agent_runs (agent, trigger, status, added) VALUES ('leads-v1', 'cron', 'ok', 3)`);
    const r = await call(DB, "today", { token: "secret" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.leads.map((l) => l.source), ["respondent", "github-bounty"]);
    assert.deepEqual(r.body.in_progress.map((l) => l.source), ["doffin"]);
    assert.deepEqual(r.body.lead_counts, { new: 2, applied: 1 });
    assert.deepEqual(r.body.lines.map((l) => l.slug), ["csv-compare"]);
    assert.equal(r.body.collector.added, 3);
    assert.deepEqual(r.body.sources, [
      { source: "respondent", last_seen: "2026-12-28T10:00:00Z" },
      { source: "github-bounty", last_seen: "2026-12-27T10:00:00Z" },
      { source: "doffin", last_seen: "2026-12-26T10:00:00Z" },
      { source: "dataannotation", last_seen: "2026-11-13T10:00:00Z" },
    ]);
    assert.ok(r.body.money && r.body.money.this_month);
  });

  it("deduplicates same source and title ignoring (Part time), keeping the highest score and preserving different sources", async () => {
    const DB = makeD1();
    await call(DB, "leads", { method: "POST", token: "secret", body: { leads: [
      lead({ source: "mercor", kind: "labeling", title: "Software Engineer - AI Code Evaluation", url: "https://work.mercor.com/jobs/a", pay_text: "$50/hr", fit: 8 }),
      lead({ source: "mercor", kind: "labeling", title: "Software Engineer - AI Code Evaluation (Part time)", url: "https://work.mercor.com/jobs/b", pay_text: "$80/hr", fit: 9 }),
      lead({ source: "mercor", kind: "labeling", title: "Norwegian Specialist", url: "https://work.mercor.com/jobs/c", pay_text: "$40/hr", fit: 8 }),
      lead({ source: "mercor", kind: "labeling", title: "Norwegian Specialist", url: "https://work.mercor.com/jobs/d", pay_text: "$70/hr", fit: 8 }),
      lead({ source: "braintrust", kind: "labeling", title: "Software Engineer - AI Code Evaluation", url: "https://app.usebraintrust.com/jobs/1", pay_text: "$60/hr", fit: 8 }),
    ] } });
    const r = await call(DB, "today", { token: "secret" });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.body.leads.map((l) => [l.source, l.url, l.score]),
      [
        ["mercor", "https://work.mercor.com/jobs/b", 72],
        ["mercor", "https://work.mercor.com/jobs/d", 56],
        ["braintrust", "https://app.usebraintrust.com/jobs/1", 48],
      ]
    );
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
      "example", "2026-01-15T00:00:00Z", "income", 123456, "USD", "Invented receipt 1", "2026-01-15T00:00:00Z|123456|USD|Invented receipt 1"
    );
    const r = await call(DB, "money", { method: "POST", token: "secret", body: { source: "example", amount_cents: 123456, occurred_at: "2026-01-15", evidence: "Invented receipt 1 with clearer wording" } });
    assert.equal(r.body.inserted, 0);
    assert.equal(r.body.duplicates, 1);
    assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM money_events").get().n, 1);
  });
});
