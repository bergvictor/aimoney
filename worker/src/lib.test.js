// Focused regression tests for the research agent's triage math.
// Run: npm test  (node --test, no framework)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clamp10, slugify, scoreOf, parseJsonLines, repairJson, effectiveScore, isUnreviewed, appendKeepNewest, UNREVIEWED_SCORE_CAP, tokensMatch, parseAmount, parsePay, leadHourly, leadScore, leadEligibility, leadPayBasis, normalizeLead, normalizeMoney, moneyTotals } from "./lib.js";

describe("scoreOf", () => {
  it("matches the documented formula", () => {
    // 100 * (8*8*10)/(3+1) = 16000 — the seeded top pick.
    assert.equal(scoreOf({ value: 8, effort: 3, confidence: 8, fit: 10 }), 16000);
    assert.equal(scoreOf({ value: 6, effort: 5, confidence: 5, fit: 8 }), 4000);
  });
  it("rewards low effort and punishes high effort", () => {
    const lo = scoreOf({ value: 5, effort: 1, confidence: 5, fit: 5 });
    const hi = scoreOf({ value: 5, effort: 10, confidence: 5, fit: 5 });
    assert.ok(lo > hi * 4);
  });
});

describe("clamp10", () => {
  it("clamps, rounds, and falls back", () => {
    assert.equal(clamp10(99), 10);
    assert.equal(clamp10(-3), 1);
    assert.equal(clamp10(4.6), 5);
    assert.equal(clamp10("junk"), 5);
    assert.equal(clamp10(undefined, 3), 3);
  });
});

describe("slugify", () => {
  it("produces URL-safe slugs", () => {
    assert.equal(slugify("AI UGC Ads for DTC Brands!"), "ai-ugc-ads-for-dtc-brands");
    assert.equal(slugify("  --x-- "), "x");
    assert.equal(slugify(""), "");
  });
});

describe("parseJsonLines", () => {
  it("parses one verdict per line, skipping prose", () => {
    const out = parseJsonLines('Here you go:\n{"n":0,"action":"noise"}\n{"n":1,"action":"new"}\nDone.');
    assert.deepEqual(out, [{ n: 0, action: "noise" }, { n: 1, action: "new" }]);
  });
  it("tolerates fences and keeps verdicts before a truncated tail", () => {
    const out = parseJsonLines('```json\n{"n":0,"action":"supports","opportunity_id":3}\n{"n":1,"action":"new","tit');
    assert.deepEqual(out, [{ n: 0, action: "supports", opportunity_id: 3 }]);
  });
  it("extracts objects from numbered and bulleted lines", () => {
    const out = parseJsonLines('1. {"n":0,"action":"noise"}\n- {"n":1,"action":"new"} trailing note');
    assert.deepEqual(out, [{ n: 0, action: "noise" }, { n: 1, action: "new" }]);
  });
  it("returns [] for missing or malformed JSON", () => {
    assert.deepEqual(parseJsonLines("no json here"), []);
    assert.deepEqual(parseJsonLines("[{broken"), []);
    assert.deepEqual(parseJsonLines(""), []);
    assert.deepEqual(parseJsonLines(null), []);
  });
});

describe("repairJson", () => {
  it("unescapes model-escaped underscores (live Mistral output)", () => {
    const out = parseJsonLines('0:{"n":0,"action":"new","opportunity\\_id":null,"one\\_liner":"x"}');
    assert.deepEqual(out, [{ n: 0, action: "new", opportunity_id: null, one_liner: "x" }]);
    assert.equal(repairJson("a\\_b"), "a_b");
  });
});

describe("effectiveScore (F3 honest cap)", () => {
  it("clamps UNREVIEWED rows to at most 6000", () => {
    // Capped-max inputs from the audit: 100*7*5*10/2 = 17500 uncapped.
    const uncapped = scoreOf({ value: 7, effort: 1, confidence: 5, fit: 10 });
    assert.equal(uncapped, 17500);
    const capped = effectiveScore({ value: 7, effort: 1, confidence: 5, fit: 10, notes: "x UNREVIEWED y" });
    assert.equal(capped, UNREVIEWED_SCORE_CAP);
    assert.equal(capped, 6000);
    assert.ok(capped < uncapped);
  });
  it("leaves reviewed rows untouched", () => {
    assert.equal(effectiveScore({ value: 8, effort: 3, confidence: 8, fit: 10, notes: "seed" }), 16000);
    assert.equal(effectiveScore({ value: 6, effort: 5, confidence: 5, fit: 8, notes: "" }), 4000);
  });
  it("detects the marker in notes or raw strings", () => {
    assert.equal(isUnreviewed({ notes: "a UNREVIEWED b" }), true);
    assert.equal(isUnreviewed("UNREVIEWED"), true);
    assert.equal(isUnreviewed({ notes: "vetted" }), false);
    assert.equal(isUnreviewed({}), false);
  });
});

describe("appendKeepNewest (F4)", () => {
  it("keeps the newest 8000 chars", () => {
    const old = "o".repeat(8000);
    const fresh = "n".repeat(100);
    const out = appendKeepNewest(old, fresh);
    assert.equal(out.length, 8000);
    assert.ok(out.endsWith(fresh));
    assert.equal(out, "o".repeat(7900) + "n".repeat(100));
  });
  it("returns the whole string when short", () => {
    assert.equal(appendKeepNewest("a", "b"), "ab");
    assert.equal(appendKeepNewest("", ""), "");
  });
});

describe("tokensMatch (F8 shared constant-time compare)", () => {
  it("accepts the exact token only", () => {
    assert.equal(tokensMatch("secret", "secret"), true);
    assert.equal(tokensMatch("secret", "secret2"), false);
    assert.equal(tokensMatch("secret2", "secret"), false);
    assert.equal(tokensMatch("secreu", "secret"), false);
  });
  it("rejects empty and missing tokens on either side", () => {
    assert.equal(tokensMatch("", "secret"), false);
    assert.equal(tokensMatch("secret", ""), false);
    assert.equal(tokensMatch("", ""), false);
    assert.equal(tokensMatch(null, "secret"), false);
    assert.equal(tokensMatch("secret", null), false);
  });
});

// ---- Money cockpit (2026-10-16) ----
describe("parseAmount", () => {
  it("reads thousands separators and decimal commas", () => {
    assert.equal(parseAmount("1,200"), 1200);
    assert.equal(parseAmount("1 200"), 1200);
    assert.equal(parseAmount("9.500"), 9500);
    assert.equal(parseAmount("9.50"), 9.5);
    assert.equal(parseAmount("9,50"), 9.5);
    assert.equal(parseAmount("1,200.50"), 1200.5);
    assert.equal(parseAmount("2 000 000"), 2000000);
    assert.equal(parseAmount("5", "k"), 5000);
    assert.equal(parseAmount("junk"), 0);
  });
});

describe("parsePay", () => {
  const cases = [
    ["$40-60/hr", { pay_usd: 0, hourly_usd: 50, hours: 0 }],
    ["$40 - $60 / hour", { pay_usd: 0, hourly_usd: 50, hours: 0 }],
    ["$90–$110 per hour", { pay_usd: 0, hourly_usd: 100, hours: 0 }],
    ["USD 1,200", { pay_usd: 1200, hourly_usd: 0, hours: 0 }],
    ["$5k bounty", { pay_usd: 5000, hourly_usd: 0, hours: 0 }],
    ["💎 $500 bounty", { pay_usd: 500, hourly_usd: 0, hours: 0 }],
    ["$150 for 60 minutes", { pay_usd: 150, hourly_usd: 150, hours: 1 }],
    ["Earn $12.00 • 15 mins", { pay_usd: 12, hourly_usd: 48, hours: 0.25 }],
    ["£9.00/hr", { pay_usd: 0, hourly_usd: 12, hours: 0 }],
    ["kr 950 per time", { pay_usd: 0, hourly_usd: 90, hours: 0 }],
    ["NOK 1 100,- pr. time", { pay_usd: 0, hourly_usd: 105, hours: 0 }],
    ["€30 per hour, 20 hours", { pay_usd: 0, hourly_usd: 35, hours: 20 }],
    ["Up to $150+/hr depending on task difficulty and specialization.", { pay_usd: 0, hourly_usd: 150, hours: 0 }],
    ["$150+ per hour", { pay_usd: 0, hourly_usd: 150, hours: 0 }],
    ["USD 100+/hour", { pay_usd: 0, hourly_usd: 100, hours: 0 }],
    ["$40+/h", { pay_usd: 0, hourly_usd: 40, hours: 0 }],
    ["$75–$105+/hr", { pay_usd: 0, hourly_usd: 90, hours: 0 }],
    ["NOK 900+/time", { pay_usd: 0, hourly_usd: 86, hours: 0 }],
    ["$5,000+ bounty", { pay_usd: 5000, hourly_usd: 0, hours: 0 }],
    ["pay unknown", { pay_usd: 0, hourly_usd: 0, hours: 0 }],
  ];
  for (const [text, want] of cases) {
    it(`reads ${JSON.stringify(text)}`, () => assert.deepEqual(parsePay(text), want));
  }
});

describe("leadHourly and leadScore", () => {
  it("ranks a stated hourly rate by fit", () => {
    assert.equal(leadScore({ kind: "labeling", hourly_usd: 50, fit: 8 }), 40);
  });
  it("spreads a fixed pay over stated hours, else the kind's default hours", () => {
    assert.deepEqual(leadHourly({ kind: "study", pay_usd: 150, hours: 1 }), { usd: 150, known: true });
    assert.deepEqual(leadHourly({ kind: "bounty", pay_usd: 500 }), { usd: 62.5, known: false });
  });
  it("never lets a guess outrank a real number at the same fit", () => {
    const guess = leadScore({ kind: "labeling", fit: 7 });
    const real = leadScore({ kind: "labeling", hourly_usd: 30, fit: 7 });
    assert.ok(real > guess, `${real} should beat ${guess}`);
  });
  it("does not treat a consulting contract's total value as hourly pay", () => {
    assert.deepEqual(leadHourly({ kind: "consulting", pay_usd: 190000 }), { usd: 80, known: false });
    assert.deepEqual(leadHourly({ kind: "consulting", pay_usd: 9000, hours: 100 }), { usd: 90, known: true });
  });
});

describe("normalizeLead", () => {
  it("cleans text, lowercases the source and parses pay_text", () => {
    const l = normalizeLead({ source: "GitHub-Bounty", kind: "bounty", title: "  Fix   the parser ", url: "https://github.com/a/b/issues/1", pay_text: "$500", fit: 12 });
    assert.equal(l.source, "github-bounty");
    assert.equal(l.title, "Fix the parser");
    assert.equal(l.external_id, "https://github.com/a/b/issues/1");
    assert.equal(l.pay_usd, 500);
    assert.equal(l.fit, 10);
  });
  it("rejects rows without source or title and non-web links", () => {
    assert.equal(normalizeLead({ title: "x" }), null);
    assert.equal(normalizeLead({ source: "x" }), null);
    assert.equal(normalizeLead({ source: "x", title: "y", url: "javascript:alert(1)" }), null);
  });
  it("defaults unknown kinds to gig and keeps only ISO deadlines", () => {
    const l = normalizeLead({ source: "manual", title: "t", kind: "lottery", deadline: "next week" });
    assert.equal(l.kind, "gig");
    assert.equal(l.deadline, "");
    assert.equal(normalizeLead({ source: "m", title: "t", deadline: "2026-11-01T10:00:00Z" }).deadline, "2026-11-01");
  });
});

describe("normalizeMoney", () => {
  it("accepts a receipt-backed amount and builds a stable dedupe key", () => {
    const { value } = normalizeMoney({ source: "Example", amount_cents: 123456, occurred_at: "2026-01-15", evidence: "Invented receipt 1" });
    assert.equal(value.source, "example");
    assert.equal(value.occurred_at, "2026-01-15T00:00:00Z");
    assert.equal(value.external_id, "2026-01-15T00:00:00Z|income|123456|USD");
  });
  it("refuses money without evidence, without a date, or with a bad amount", () => {
    assert.match(normalizeMoney({ source: "x", amount_cents: 5, occurred_at: "2026-10-01" }).error, /evidence/);
    assert.match(normalizeMoney({ source: "x", amount_cents: 5, evidence: "e" }).error, /occurred_at/);
    assert.match(normalizeMoney({ source: "x", amount_cents: 1.5, occurred_at: "2026-10-01", evidence: "e" }).error, /whole number/);
    assert.match(normalizeMoney({ source: "x", amount_cents: 0, occurred_at: "2026-10-01", evidence: "e" }).error, /non-zero/);
    assert.match(normalizeMoney({ source: "x", amount_cents: 60000000, occurred_at: "2026-10-01", evidence: "e" }).error, /too large/);
  });
  it("stores refunds and fees negative and uppercases the currency", () => {
    const { value } = normalizeMoney({ source: "ls", kind: "refund", amount_cents: 7900, currency: "nok", occurred_at: "2026-10-02T10:00:00Z", evidence: "LS refund #1" });
    assert.equal(value.amount_cents, -7900);
    assert.equal(value.currency, "NOK");
  });
});

describe("moneyTotals", () => {
  const events = [
    { source: "apify", kind: "income", amount_cents: 120, currency: "USD", occurred_at: "2026-10-05T00:00:00Z" },
    { source: "ls", kind: "refund", amount_cents: -50, currency: "USD", occurred_at: "2026-10-06T00:00:00Z" },
    { source: "apify", kind: "transfer", amount_cents: 999, currency: "USD", occurred_at: "2026-10-07T00:00:00Z" },
    { source: "example", kind: "income", amount_cents: 123456, currency: "USD", occurred_at: "2026-01-15T00:00:00Z" },
    { source: "x", kind: "income", amount_cents: 9000, currency: "NOK", occurred_at: "2026-09-30T23:00:00Z" },
  ];
  const t = moneyTotals(events, new Date("2026-10-16T02:00:00Z"));
  it("sums per currency by month and never converts", () => {
    assert.deepEqual(t.this_month, { USD: 70 });
    assert.deepEqual(t.last_month, { NOK: 9000 });
    assert.deepEqual(t.all_time, { USD: 123526, NOK: 9000 });
  });
  it("leaves transfers out so earned money is not counted twice", () => {
    assert.deepEqual(t.by_source_this_month.apify, { USD: 120 });
  });
  it("rolls the previous month across a year boundary", () => {
    assert.equal(moneyTotals([], new Date("2027-01-03T00:00:00Z")).previous_month, "2026-12");
  });
});

describe("suitability and pay provenance", () => {
  const study = { kind: "study", hourly_usd: 500, fit: 8, url: "https://example.com/study" };
  it("does not rank an unverified high-paying study ahead of suitable paid work", () => {
    assert.equal(leadScore(study), 0);
    assert.equal(leadEligibility(study).status, "unknown");
    assert.ok(leadScore({ kind: "labeling", hourly_usd: 60, fit: 9 }) > leadScore(study));
  });
  it("requires human confirmation and respects later eligibility revocation", () => {
    assert.equal(leadEligibility({ ...study, notes: "[eligibility:confirmed]" }).status, "confirmed");
    assert.equal(leadScore({ ...study, notes: "[eligibility:confirmed] [eligibility:ineligible]" }), 0);
    assert.equal(leadEligibility({ ...study, fit: 2, notes: "[eligibility:confirmed]" }).status, "ineligible");
  });
  it("does not recommend passed deadlines and keeps today's Oslo deadline valid", () => {
    const now = new Date("2026-10-17T23:00:00Z");
    assert.equal(leadEligibility({ ...study, deadline: "2026-10-17", notes: "[eligibility:confirmed]" }, now).status, "ineligible");
    assert.equal(leadEligibility({ ...study, deadline: "2026-10-18", notes: "[eligibility:confirmed]" }, now).status, "confirmed");
  });
  it("labels hourly rates derived with assumed hours as estimates", () => {
    assert.equal(leadPayBasis({ kind: "bounty", pay_usd: 500 }), "estimated_duration");
    assert.equal(leadPayBasis({ kind: "labeling", hourly_usd: 60 }), "stated_hourly");
    assert.equal(leadPayBasis({ kind: "study", pay_usd: 100, hourly_usd: 100, hours: 1 }), "stated_duration");
    assert.equal(leadPayBasis({ kind: "consulting", pay_usd: 50000 }), "estimated_rate");
  });
});

describe("money validation cannot invent receipts", () => {
  const event = { source: "ls", amount_cents: 7900, occurred_at: "2026-10-01", evidence: "Order 1" };
  it("rejects unknown kinds, negative income, booleans, malformed currencies and impossible dates", () => {
    for (const over of [{ kind: "pending" }, { amount_cents: -7900 }, { amount_cents: true }, { currency: "USDD" }, { occurred_at: "2026-02-30" }, { occurred_at: "October 1 2026" }]) {
      assert.ok(normalizeMoney({ ...event, ...over }).error, JSON.stringify(over));
    }
  });
  it("rejects money that has not occurred yet", () => {
    assert.match(normalizeMoney({ ...event, occurred_at: "2026-11-01" }, new Date("2026-10-18T10:00:00Z")).error, /future/);
  });
  it("deduplicates evidence wording changes while separating refunds", () => {
    assert.equal(normalizeMoney(event).value.external_id, normalizeMoney({ ...event, evidence: "Receipt for order 1" }).value.external_id);
    assert.notEqual(normalizeMoney(event).value.external_id, normalizeMoney({ ...event, kind: "refund" }).value.external_id);
  });
});

describe("annual pay estimate", () => {
  it("never treats annual total or annual-derived hourly value as stated hourly pay", () => {
    const role = { kind: "labeling", pay_text: "$100,000 per year", pay_usd: 100000, hourly_usd: 50, fit: 8 };
    assert.deepEqual(leadHourly(role), { usd: 50, known: false });
    assert.equal(leadPayBasis(role), "estimated_annual_hours");
    assert.equal(leadScore(role), 20);
  });
});
