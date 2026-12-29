// Dashboard disclosure regression tests (round2 Tasks 1-3): static guards in the
// repo's own style (no DOM; the bundle is browser code). Fails when the board
// loses the decisions/vetted copy, the triage button/toast stops disclosing
// the cron-only brief split, or the API-failure banner and mismatch badges go
// missing. Run: npm test (node --test, no framework)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const js = readFileSync(join(ROOT, "app.js"), "utf8");
const css = readFileSync(join(ROOT, "styles.css"), "utf8");

function shippedStatusLabel() {
  const start = js.indexOf("const STATUS_LABELS = ");
  const end = js.indexOf("const statusPill = ", start);
  return new Function(`${js.slice(start, end)}; return statusLabel;`)();
}

describe("start-here skips killed/paused/scaling (audit 2026-09-20-round3 Task 3; scaling excluded for self-running)", () => {
  it("topOpportunity filters killed, paused and scaling rows", () => {
    assert.ok(js.includes('o.status !== "killed"'), "topOpportunity must exclude killed rows");
    assert.ok(js.includes('o.status !== "paused"'), "topOpportunity must exclude paused rows");
    assert.ok(js.includes('o.status !== "scaling"'), "topOpportunity must exclude scaling rows");
  });

  it("the strip hides when nothing actionable remains", () => {
    assert.ok(js.includes("if (!top)"), "strip must hide when no actionable row remains");
  });
});

describe("zero-spend starter (Task 1)", () => {
  it("served page owns the Start-here strip container above the ledger", () => {
    assert.ok(html.includes('id="start-here"'), "index.html lost #start-here");
    const stripAt = html.indexOf('id="start-here"');
    const ledgerAt = html.indexOf('id="ledger"');
    assert.ok(stripAt !== -1 && ledgerAt !== -1 && stripAt < ledgerAt, "#start-here must sit above #ledger");
  });

  it("served page owns a Zero spend chip", () => {
    assert.ok(html.includes('data-zero="1"'), "index.html lost the data-zero chip");
    assert.ok(html.includes("Zero spend"), "index.html lost the 'Zero spend' chip copy");
  });

  it("strip shows the #1-by-score pick with money, capital, next action, and a drawer link", () => {
    assert.ok(js.includes("Start here today"), "app.js lost the 'Start here today' copy");
    assert.ok(js.includes("renderStartHere"), "app.js lost renderStartHere");
    assert.ok(js.includes("topOpportunity"), "app.js lost the topOpportunity helper");
    assert.ok(js.includes("firstStepsFirstLine"), "app.js lost the first-steps line helper");
    assert.ok(js.includes("first_steps"), "strip must read brief first_steps");
    assert.ok(js.includes("money(top.est_monthly_low, top.est_monthly_high)"), "strip must reuse money() for the $/mo range");
    assert.ok(js.includes("capital_needed"), "strip must show capital_needed");
    assert.ok(js.includes("start-here-open"), "strip lacks its drawer opener button");
    assert.ok(js.includes("openDrawer(top.id)"), "strip must deep-link via openDrawer(top.id)");
  });

  it("Zero spend chip filters capital_needed $0 rows", () => {
    assert.ok(js.includes("isZeroSpend"), "app.js lost the isZeroSpend helper");
    assert.ok(js.includes("0\\b|free\\b|none\\b"), "zero-spend must tolerate bare 0/free/none phrasings");
    assert.ok(js.includes("state.zeroOnly"), "app.js lost the zeroOnly filter state");
    assert.ok(js.includes("chip.dataset.zero"), "chip handler ignores the Zero spend chip");
  });
});

describe("stale nudge + vet handoff (round3 Task 2)", () => {
  it("experiments header nudges the stalest open card when decisions are zero", () => {
    assert.ok(js.includes("stalestOpenExp"), "app.js lost the stalest-open helper");
    assert.ok(js.includes("decisions === 0"), "nudge must fire only when decisions_last_7d is 0");
    assert.ok(js.includes("Nudge:"), "exp summary lost the 'Nudge:' copy");
    assert.ok(js.includes("days_in_status"), "nudge must reuse days_in_status");
    assert.ok(js.includes("exp-nudge-open"), "nudge lacks its opener button");
    assert.ok(js.includes("focusNudgeCard"), "app.js lost the nudge deep-link helper");
    assert.ok(js.includes("focusNudgeCard(nudge)"), "nudge must deep-link to the stalest board card");
    assert.ok(js.includes('activateTab("experiments"'), "nudge deep-link must switch to the Experiments tab");
    assert.ok(js.includes("scrollIntoView"), "nudge deep-link must scroll to the stalest card");
    assert.ok(js.includes("exp-nudge-start"), "planned nudge lacks its one-click Start");
    assert.ok(js.includes("startExperiment(nudge.id)"), "planned nudge must carry its own Start");
    assert.ok(!js.includes("openDrawer(nudge.opportunity_id, nudge.id)"), "nudge must deep-link to the board card, not the drawer");
  });

  it("experiments header shows the vetted-without-experiment count", () => {
    assert.ok(js.includes("vetted_no_experiment"), "app.js never reads health.vetted_no_experiment");
    assert.ok(js.includes("vetted, no experiment"), "exp summary lost the vetted-no-experiment count");
  });

  it("vet toast offers one-click Log experiment", () => {
    assert.ok(js.includes("Vetted. Log the experiment"), "vet toast lost the next-step copy");
    assert.ok(js.includes("Log experiment"), "vet toast lost its Log experiment action");
    assert.ok(js.includes("openExperimentModal(null, id)"), "vet handoff must reuse openExperimentModal(null, id)");
  });
});

describe("outcome rescore suggestion (round3 Task 3)", () => {
  it("drawer admin zone suggests a confidence/value delta, never auto-applied", () => {
    assert.ok(js.includes("suggestRescore"), "app.js lost the suggestRescore helper");
    assert.ok(js.includes("Suggested rescore"), "drawer lost the 'Suggested rescore' copy");
    assert.ok(js.includes("az-apply-suggest"), "suggestion lacks its one-click apply button");
    assert.ok(js.includes("Applied outcome suggestion"), "apply must note the outcome suggestion in notes");
    assert.ok(js.includes("never auto-applied"), "suggestion must stay human-applied");
  });
});

describe("triage noise pill (Task 3)", () => {
  it("agent pill and runs tab show added/updated with 24h noise", () => {
    assert.ok(js.includes("noise_24h"), "app.js never reads health.noise_24h");
    assert.ok(js.includes("runs-summary"), "runs tab lost the noise summary element");
    assert.ok(js.includes("noise in 24h"), "runs summary lost the 24h noise copy");
    assert.ok(js.includes("Latest research run: +"), "pill title lost the added/updated noise format");
  });
});

describe("swept count beside triage noise (audit 2026-09-26-round4 Task 2)", () => {
  it("live pill appends the swept count to text + title right after noise", () => {
    const live = js.slice(js.indexOf("} else if (last) {"), js.indexOf('$("#runs-body").innerHTML'));
    assert.ok(live.includes('typeof state.health.swept_total === "number"'), "live pill lost its swept_total typeof-guard");
    assert.ok(live.includes('if (swept !== null) pill.title += " · " + swept + " swept";'), "pill title lost the swept bit");
    assert.ok(live.includes('if (swept !== null) $("#agent-text").textContent += " " + String.fromCharCode(183) + " " + swept + " swept";'), "pill text lost the swept bit");
    assert.ok(live.indexOf('+ " swept"') < live.indexOf('pill.title += " · " + backlogBit'), "swept bit must sit next to the noise bit");
    assert.ok(!live.includes('api("/api/health")'), "pill mirror must reuse the fetched health, no new fetch");
  });

  it("runs summary appends the swept count beside noise, hidden on old backends", () => {
    const live = js.slice(js.indexOf("} else if (last) {"), js.indexOf('$("#runs-body").innerHTML'));
    const summaryBit = '(swept !== null ? " " + String.fromCharCode(183) + " " + swept + " swept" : "")';
    assert.ok(live.includes(summaryBit), "runs summary lost the swept copy");
    assert.ok(live.indexOf("noise in 24h") < live.indexOf(summaryBit), "swept count must sit beside the noise count");
  });

  it("pill + summary execute: swept shows beside noise when numeric, byte-identical without it", () => {
    const start = js.indexOf("function renderRuns");
    const end = js.indexOf("// Review jump", start);
    assert.ok(start !== -1 && end !== -1 && end > start, "app.js lost the renderRuns block boundary");
    const factory = new Function("state", "$", "document", "esc",
      "reviewBacklogBit", "verdictRecencyBit", "probeFailures", "probeLabel", "probeDetailMap",
      "isStaleRunning",
      `${js.slice(start, end)}; return renderRuns;`);
    const paint = (health) => {
      const els = {};
      const $ = (sel) => (els[sel] ??= { innerHTML: "", textContent: "", title: "", classList: { toggle() {}, remove() {}, add() {} }, addEventListener() {} });
      const summaryEl = { textContent: "" };
      const document = { querySelector: (sel) => (sel === "#runs-summary" ? summaryEl : null), createElement: () => ({}) };
      factory({ runs: [{ id: 1, agent: "triage", trigger: "cron", finished_at: "2026-09-26T10:00:00Z", started_at: "2026-09-26T09:55:00Z", status: "ok", signals_seen: 6, added: 1, updated: 2, briefs: 1, ai_calls: 2, error: "" }], health, apiFailures: [] },
        $, document, (s) => String(s ?? ""), () => "", () => "", () => [], () => "", () => ({}), () => false)();
      return { text: els["#agent-text"].textContent, title: els["#agent-pill"].title, summary: summaryEl.textContent };
    };
    const withSwept = paint({ db: "up", noise_24h: 3, swept_total: 4 });
    assert.equal(withSwept.summary, "Last run +1/2 · 3 noise in 24h · 4 swept");
    assert.equal(withSwept.text, "agent: ok · +1/2/1 · 2026-09-26 10:00 · 3 noise · 4 swept");
    assert.equal(withSwept.title, "Latest research run: +1/2 · 3 noise · 4 swept");
    for (const health of [{ db: "up", noise_24h: 3 }, { db: "up", noise_24h: 3, swept_total: null }]) {
      const without = paint(health);
      assert.equal(without.summary, "Last run +1/2 · 3 noise in 24h");
      assert.equal(without.text, "agent: ok · +1/2/1 · 2026-09-26 10:00 · 3 noise");
      assert.equal(without.title, "Latest research run: +1/2 · 3 noise");
    }
  });

  it("cache persists the swept key and paints it before the live refresh lands", () => {
    const save = js.slice(js.indexOf("function saveLastGood"), js.indexOf("function paintLastGood"));
    assert.ok(save.includes('swept_total: (typeof h.swept_total === "number"'), "snapshot lost the swept key");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(paint.includes('typeof snap.health.swept_total === "number"'), "cache paint must derive the swept bit from the snapshot");
    assert.ok(paint.includes("(swept !== null ? ` · ${swept} swept` : \"\")"), "cached pill lost the swept bit");
  });
});

describe("decisions/week header (Task 1)", () => {
  it("experiments summary renders decisions and vetted conversion", () => {
    assert.ok(js.includes("decisions_last_7d"), "app.js never reads health.decisions_last_7d");
    assert.ok(js.includes("vetted_last_7d"), "app.js never reads health.vetted_last_7d");
    assert.ok(js.includes("decisions this week"), "exp summary lost 'decisions this week'");
    assert.ok(js.includes("vetted this week →"), "exp summary lost 'Y vetted this week → Z total experiments'");
    assert.ok(js.includes("total experiments"), "exp summary lost the 'total experiments' window label");
  });
});

describe("triage disclosure (Task 2; relabelled 2026-10-16 when the cron paused)", () => {
  it("run button names the idea triage and app.js restores the same label", () => {
    const btn = html.match(/<button[^>]*id="btn-run"[^>]*>([^<]*)<\/button>/);
    assert.ok(btn, "#btn-run missing from index.html");
    assert.equal(btn[1], "Run idea triage now", `#btn-run must read "Run idea triage now", got: ${btn[1]}`);
    assert.ok(js.includes('btn.textContent = "Run idea triage now"'), "app.js reset text diverged from the button copy");
    assert.ok(!js.includes("Run triage now (briefs on cron)"), "the old label promised cron briefs");
  });

  it("toast renders the server reason and makes no cron-tick promise (the research cron is paused)", () => {
    const fn = js.slice(js.indexOf('$("#btn-run")'), js.indexOf("/* ---- read-only warnings"));
    assert.ok(fn.includes("body.reason"), "toast must render the 202 reason");
    assert.ok(fn.includes("Watch the Research log"), "toast must point at the Research log");
    assert.ok(!js.includes("briefs land on the next cron tick"), "no cron tick runs while the research cron is paused");
  });
});

describe("failure banner and mismatch badges (Task 3)", () => {
  it("served page owns an alert banner container", () => {
    assert.ok(html.includes('id="api-errors"'), "index.html lost #api-errors");
    assert.ok(html.includes('role="alert"'), "#api-errors must carry role=alert");
  });

  it("refresh tracks failures and renders a named banner with retry", () => {
    assert.ok(js.includes('state.apiFailures.push("/api/opportunities")'), "opps failure untracked");
    assert.ok(js.includes('state.apiFailures.push("/api/experiments")'), "experiments failure untracked");
    assert.ok(js.includes('state.apiFailures.push("/api/runs")'), "runs failure untracked");
    assert.ok(js.includes('state.apiFailures.push("/api/health")'), "health failure untracked");
    assert.ok(js.includes("renderApiErrors()"), "refresh never renders the banner");
    assert.ok(js.includes("api-retry") && js.includes("Retry"), "banner lacks a Retry button");
    assert.ok(js.includes("Could not load the priority list"), "ledger still claims Nothing here on failure");
  });

  it("db-down turns the agent pill red", () => {
    assert.ok(js.includes("agent: db down"), "pill never shows 'db down'");
    assert.ok(js.includes('health.db !== "up"') || js.includes("health.db !== 'up'"), "pill ignores health.db");
  });

  it("testing and running mismatches get read-only badges", () => {
    assert.ok(js.includes('statusLabel("testing", "idea"))} · 0 experiments'), "ledger lost the testing badge");
    assert.ok(js.includes('statusLabel("running", "experiment"))} exp · idea still ${esc(statusLabel("researching", "idea"))}'), "board lost the running badge");
    assert.ok(js.includes("experiment_count"), "badges must reuse the returned experiment_count");
    assert.ok(js.includes("no auto-transitions"), "warnings block must stay read-only");
  });

  it("banner and badge styles stay in the light palette", () => {
    assert.ok(css.includes(".error-banner"), "styles.css lost .error-banner");
    assert.ok(css.includes(".warn-badge"), "styles.css lost .warn-badge");
    assert.ok(!css.includes("prefers-color-scheme"), "styles.css gained a dark-mode query");
  });
});

describe("honest drawer + no-brief pill (Task 2)", () => {
  it("drawer marks capped unreviewed scores", () => {
    assert.ok(js.includes("(capped — unreviewed)"), "drawer lost the capped-unreviewed marker");
    assert.ok(js.includes('includes("UNREVIEWED")'), "drawer marker must key off the UNREVIEWED marker");
  });

  it("ledger pills rows without briefs in the score cell", () => {
    assert.ok(js.includes("noBriefBadge"), "app.js lost the noBriefBadge helper");
    assert.ok(js.includes("brief_count"), "pill must reuse the returned brief_count");
    assert.ok(js.includes("no brief"), "ledger lost the 'no brief' pill copy");
    assert.ok(js.includes("${noBriefBadge(o)}"), "score cell must render noBriefBadge(o)");
  });

  it("review chip tooltip carries the without-briefs count", () => {
    assert.ok(js.includes("updateReviewChipTitle"), "app.js lost updateReviewChipTitle");
    assert.ok(js.includes("bare_without_brief"), "chip title must reuse health.bare_without_brief");
    assert.ok(js.includes("without briefs"), "chip title lost the 'without briefs' copy");
  });
});

describe("add-modal money fields (audit 2026-09-20 Task 2)", () => {
  it("Add modal owns $/mo, capital, and time-to-first-$ inputs", () => {
    assert.ok(js.includes('id="m-money"'), "Add modal lost the $/mo low-high input");
    assert.ok(js.includes('id="m-capital"'), "Add modal lost the capital_needed input");
    assert.ok(js.includes('id="m-first"'), "Add modal lost the time_to_first_dollar input");
  });

  it("Add submit parses $/mo like the drawer and sends money keys", () => {
    assert.ok(js.includes('$("#m-money").value.split(",")'), "Add submit must split the $/mo input on comma");
    assert.ok(js.includes("Number(x.trim()) || 0"), "Add submit must reuse the drawer $/mo parsing");
    assert.ok(js.includes("est_monthly_low: lo"), "Add POST lost est_monthly_low");
    assert.ok(js.includes("est_monthly_high: hi"), "Add POST lost est_monthly_high");
    assert.ok(js.includes('capital_needed: $("#m-capital")'), "Add POST lost capital_needed");
    assert.ok(js.includes('time_to_first_dollar: $("#m-first")'), "Add POST lost time_to_first_dollar");
  });

  it("a manual $0 add flows to the Zero spend filter", () => {
    assert.ok(js.includes("isZeroSpend"), "app.js lost the isZeroSpend helper");
    assert.ok(js.includes("\\$0|0\\b"), "manual $0 rows must still match the Zero spend chip");
    assert.ok(js.includes('capital_needed: $("#m-capital").value.trim()'), "manual adds must POST capital_needed so $0 rows match the chip");
  });
});

describe("drawer Vet/Kill with post-mortem parity (audit 2026-09-20 Task 3)", () => {
  it("drawer shows Vet/Kill for UNREVIEWED rows reusing the review handlers", () => {
    assert.ok(js.includes('id="drawer-vet"'), "drawer lost its Vet button");
    assert.ok(js.includes('id="drawer-kill"'), "drawer lost its Kill button");
    assert.ok(js.includes("vetOpportunity(o.id)"), "drawer Vet must reuse vetOpportunity");
    assert.ok(js.includes("killOpportunity(o.id, ev.currentTarget)"), "drawer Kill must reuse killOpportunity with its button anchor");
  });

  it("drawer admin status-to-killed routes through the same reason inline input", () => {
    assert.ok(js.includes('azStatus === "killed"'), "admin save must gate the killed transition");
    assert.ok(js.includes("Why drop it?"), "killed gate lost the reason prompt");
    assert.ok(js.includes("Drop cancelled. Write a short reason first."), "killed gate lost the cancel toast");
    assert.ok(js.includes("cleanUnreviewed(o.notes)"), "killed gate must strip UNREVIEWED like killOpportunity");
    assert.ok(js.includes("killed] ${pm.trim()}"), "killed gate must append the prompted reason");
  });
});

describe("weekly revenue header (audit 2026-09-20-round3 Task 1)", () => {
  it("experiments summary appends $X revenue this week from health, hidden on old backends", () => {
    assert.ok(js.includes("revenue_last_7d"), "app.js never reads health.revenue_last_7d");
    assert.ok(js.includes("revenue this week"), "exp summary lost the 'revenue this week' copy");
    assert.ok(js.includes("moneyCents(revenue)"), "exp summary must format revenue_last_7d via moneyCents");
    assert.ok(js.includes("revenue !== null"), "revenue line must hide when the key is absent (old backends)");
  });

  it("cents render as fixed-2dp dollars, never raw", () => {
    assert.ok(js.includes("moneyCents"), "app.js lost the moneyCents helper");
    assert.ok(js.includes("toFixed(2)"), "moneyCents must render fixed-2dp dollars");
    assert.ok(!js.includes("money(e.revenue_cents/100"), "board still formats revenue via the $/mo money() helper");
    assert.ok(!js.includes("money(e.spent_cents/100"), "board still formats spend via the $/mo money() helper");
  });
});

describe("review decision line (audit 2026-09-20-round1 Task 2)", () => {
  it("review rows show capital, next action, and source without the drawer", () => {
    assert.ok(js.includes("reviewDecisionLine"), "app.js lost the reviewDecisionLine helper");
    assert.ok(js.includes("${reviewDecisionLine(o)}"), "renderReview must render reviewDecisionLine(o)");
    assert.ok(js.includes('Capital: ${esc(o.capital_needed'), "decision line must show capital_needed");
    assert.ok(js.includes("Next: ${esc(next)}"), "decision line must show the brief next action");
    assert.ok(js.includes("brief_first_steps"), "decision line must reuse the list-API brief excerpt");
    assert.ok(js.includes("firstStepsFirstLine({ first_steps: o.brief_first_steps })"), "decision line must reuse firstStepsFirstLine");
  });

  it("next action hides when the row has no brief; source falls back to text", () => {
    assert.ok(js.includes("if (next) parts.push"), "Next segment must hide when the excerpt is empty");
    assert.ok(js.includes("o.source_url"), "decision line must link source_url");
    assert.ok(js.includes('target="_blank"'), "source link must open in a new tab");
    assert.ok(js.includes('rel="noreferrer"'), "source link must carry rel=noreferrer");
    assert.ok(js.includes('esc(o.source || "")'), "source must fall back to plain text without a URL");
  });
});

describe("one-click Start (audit 2026-09-20-round1 Task 3)", () => {
  it("planned cards show a Start button; orphaned cards never do", () => {
    assert.ok(js.includes("data-start-exp"), "board lost the Start button");
    assert.ok(js.includes('e.status === "planned" && !e.orphaned'), "Start must show only on planned, non-orphaned cards");
    assert.ok(js.includes(">Start</button>"), "Start button lost its label");
  });

  it("one click PATCHes running via a token-gated handler", () => {
    assert.ok(js.includes("startExperiment"), "app.js lost the startExperiment handler");
    assert.ok(js.includes("startExperiment(Number("), "Start click must call startExperiment with the card id");
    assert.ok(js.includes('JSON.stringify({ status: "running" })'), "Start must PATCH status=running only");
    assert.ok(js.includes("Experiment started"), "Start lost its success toast");
    assert.ok(js.includes('if (ev.target.closest("[data-start-exp]")) return;'), "card clicks must ignore the Start button");
  });

  it("names the spec-ad sprint as the first candidate, human-pressed", () => {
    assert.ok(js.includes("Spec-ad sprint: 10 brands, 10 free ads"), "app.js lost the first-candidate experiment name");
    assert.ok(js.includes("a human still presses it"), "Start must stay a human decision");
  });
});

describe("experiment money in cents (audit 2026-09-20 Task 4)", () => {
  it("experiment modal owns revenue and precise-spend inputs", () => {
    assert.ok(js.includes('id="m-revenue"'), "experiment modal lost the revenue input");
    assert.ok(js.includes('id="m-spend"'), "experiment modal lost the precise-spend input");
  });

  it("experiment save converts dollars to integer cents through the shared parser", () => {
    assert.ok(js.includes("revenue_cents:"), "experiment POST lost revenue_cents");
    assert.ok(js.includes("spent_cents:"), "experiment POST lost spent_cents");
    const modal = js.slice(js.indexOf("function openExperimentModal"), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes("parseMoneyInput(revenueRaw)") && modal.includes("parseMoneyInput(spendRaw)"), "experiment save must read dollars to cents with parseMoneyInput");
  });

  it("board cards show revenue/spend $ figures", () => {
    assert.ok(js.includes("moneyCents(e.revenue_cents)"), "board must format revenue_cents via moneyCents");
    assert.ok(js.includes("moneyCents(e.spent_cents)"), "board must format spent_cents via moneyCents");
    assert.ok(js.includes("} rev</span>"), "board lost the revenue figure copy");
    assert.ok(js.includes("} spent</span>"), "board lost the spend figure copy");
  });
});

describe("strip Vet/Kill (audit 2026-09-20-round2 Task 1)", () => {
  it("strip shows Vet/Kill when the top pick carries UNREVIEWED, reusing the review handlers", () => {
    assert.ok(js.includes('isNeedsReview(top)'), "strip lost its needs_review gate");
    assert.ok(js.includes('id="start-here-vet"'), "strip lost its Vet button");
    assert.ok(js.includes('id="start-here-kill"'), "strip lost its Kill button");
    assert.ok(js.includes("vetOpportunity(top.id)"), "strip Vet must reuse vetOpportunity");
    assert.ok(js.includes("killOpportunity(top.id, ev.currentTarget)"), "strip Kill must reuse killOpportunity with its button anchor");
  });

  it("vetted top picks render the strip unchanged (drawer link only)", () => {
    assert.ok(js.includes("(needsReview ?"), "strip Vet/Kill must render only when needsReview");
    assert.ok(js.includes("if (needsReview)"), "strip Vet/Kill listeners must attach only when needsReview");
    assert.ok(js.includes('id="start-here-open"'), "strip lost its drawer opener button");
  });

  it("vet keeps the Log-experiment handoff toast and refresh", () => {
    assert.ok(js.includes("Vetted. Log the experiment"), "vet toast lost the next-step copy");
    assert.ok(js.includes("openExperimentModal(null, id)"), "vet handoff must reuse openExperimentModal(null, id)");
    const vet = js.slice(js.indexOf("async function vetOpportunity"), js.indexOf("async function vetAndLogStarter"));
    assert.ok(vet.includes("await refreshTargets({ experiments: false, runs: false })"), "vet must refetch opportunities+health only");
  });
});

describe("one-click Lose (audit 2026-09-20-round2 Task 2)", () => {
  it("planned/running cards show Lose; orphaned cards never do", () => {
    assert.ok(js.includes("data-lose-exp"), "board lost the Lose button");
    assert.ok(js.includes('(e.status === "planned" || e.status === "running") && !e.orphaned'), "Lose must show only on planned/running, non-orphaned cards");
    assert.ok(js.includes('data-lose-exp="${e.id}" type="button">${esc(statusLabel("lost", "experiment"))}</button>'), "Lose button lost its plain label");
  });

  it("one click + one inline line PATCHes lost with that line as result and post-mortem", () => {
    assert.ok(js.includes("loseExperiment"), "app.js lost the loseExperiment handler");
    assert.ok(js.includes("loseExperiment(Number("), "Lose click must call loseExperiment with the card id");
    assert.ok(js.includes("Why did it not work?"), "Lose lost its reason prompt");
    assert.ok(js.includes("Close cancelled. Write a short reason first."), "Lose lost its empty-line cancel toast");
    assert.ok(js.includes("result: pm.trim(), post_mortem: pm.trim()"), "Lose must send the prompt line as both result and post_mortem");
    assert.ok(js.includes('Experiment marked as ${statusLabel("lost", "experiment")}.'), "Lose lost its success toast");
    assert.ok(js.includes('if (ev.target.closest("[data-lose-exp]")) return;'), "card clicks must ignore the Lose button");
  });

  it("Lose delegates off #board like Start and stays token-gated", () => {
    assert.equal(js.split('$("#board").addEventListener').length - 1, 3, "board must delegate Start, Lose, and Win clicks");
    assert.ok(js.includes("b.dataset.loseExp"), "Lose delegation must read the card id from data-lose-exp");
    assert.ok(js.includes("Human-pressed, one decision"), "Lose must stay a human decision");
  });
});

describe("one-click Win (audit 2026-09-20-round2 Task 1)", () => {
  it("planned/running cards show Win beside Lose; orphaned cards never do", () => {
    assert.ok(js.includes("data-win-exp"), "board lost the Win button");
    assert.ok(js.includes('(e.status === "planned" || e.status === "running") && !e.orphaned'), "Win must show only on planned/running, non-orphaned cards");
    assert.ok(js.includes('data-win-exp="${e.id}" type="button">${esc(statusLabel("won", "experiment"))}</button>'), "Win button lost its plain label");
    const winLine = js.split("\n").find((l) => l.includes("data-win-exp"));
    assert.ok(winLine && winLine.includes("data-lose-exp"), "Win must sit beside Lose on the same row");
  });

  it("one click + $ + one inline line PATCHes won with that line as result and post-mortem", () => {
    assert.ok(js.includes("winExperiment"), "app.js lost the winExperiment handler");
    assert.ok(js.includes("winExperiment(Number("), "Win click must call winExperiment with the card id");
    assert.ok(js.includes("inlineWinClose"), "app.js lost the inlineWinClose helper");
    assert.ok(js.includes("What happened? (short note)"), "Win lost its reason prompt");
    assert.ok(js.includes("Close cancelled. Write a short note first."), "Win lost its empty-line cancel toast");
    assert.ok(js.includes('JSON.stringify({ status: "won"'), "Win must PATCH status=won");
    assert.ok(js.includes("result: pm.trim(), post_mortem: pm.trim()"), "Win must send the prompt line as both result and post_mortem");
    assert.ok(js.includes("revenue_cents: revenueCents"), "Win must send the human-entered amount as revenue_cents");
    assert.ok(js.includes('Experiment marked as ${statusLabel("won", "experiment")}.'), "Win lost its success toast");
    assert.ok(js.includes('if (ev.target.closest("[data-win-exp]")) return;'), "card clicks must ignore the Win button");
  });

  it("empty line cancels with the row untouched", () => {
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes("[data-pm-input]"), "Win row lacks its one-line input");
    assert.ok(winRow.includes("if (!pm || !pm.trim()) { cleanup(); toast(cancelToast); return; }"), "Win empty line must cancel with the row untouched");
  });

  it("Win, the experiment modal and Record money read amounts through one parser (2026-10-16)", () => {
    // Number("500,50") is NaN, so the old clamp stored $0 for real money.
    assert.ok(!js.includes("Math.max(0, Math.round(Number("), "no money input may keep the NaN-to-$0 clamp");
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes("parseMoneyInput(amountRaw)") && winRow.includes("parseMoneyInput(spendRaw)"), "Win must read revenue and spend with parseMoneyInput");
    const modal = js.slice(js.indexOf("function openExperimentModal"), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes("parseMoneyInput(revenueRaw)") && modal.includes("parseMoneyInput(spendRaw)"), "the modal must use the same parser");
    const record = js.slice(js.indexOf("function openMoneyModal"), js.indexOf("// One delegated listener"));
    assert.ok(record.includes("parseMoneyInput(raw)"), "Record money must use the same parser");
    assert.equal(js.split("const parseMoneyInput").length - 1, 1, "the parser must live in exactly one place");
  });

  it("Win delegates off #board like Start/Lose and stays token-gated", () => {
    assert.equal(js.split('$("#board").addEventListener').length - 1, 3, "board must delegate Start, Lose, and Win clicks");
    assert.ok(js.includes("b.dataset.winExp"), "Win delegation must read the card id from data-win-exp");
    assert.ok(js.includes("Human-pressed, one decision"), "Win must stay a human decision");
    const winFn = js.slice(js.indexOf("async function winExperiment"), js.indexOf("async function winExperiment") + 2000);
    assert.ok(winFn.includes('openAdminModal("Enter the admin token first.")'), "Win must open the admin modal without a token");
  });
});

describe("revenue source (audit 2026-09-20-round2 Task 3)", () => {
  it("experiment modal owns a revenue-source input and sends ≤120 chars", () => {
    assert.ok(js.includes('<input id="m-source" maxlength="120"'), "experiment modal lost the revenue-source input");
    assert.ok(js.includes('revenue_source: $("#m-source").value.trim().slice(0, 120)'), "experiment save must send revenue_source truncated to 120");
    assert.ok(js.includes('exp?.revenue_source || ""'), "modal must prefill the source on update");
  });

  it("board shows the amount with its source; old rows render unchanged", () => {
    assert.ok(js.includes("moneyCents(e.revenue_cents)"), "board lost its revenue figure");
    assert.ok(js.includes("} rev</span>"), "board lost the revenue figure copy");
    assert.ok(js.includes("e.revenue_source"), "board never reads revenue_source");
    assert.ok(js.includes("via ${esc(e.revenue_source)}"), "board lost the via-source copy");
    const boardLine = js.split("\n").find((l) => l.includes("} rev</span>"));
    assert.ok(boardLine && boardLine.includes("e.revenue_cents > 0 ?"), "board must gate revenue display on stored cents");
    assert.ok(boardLine && boardLine.includes("e.revenue_source ?"), "via-source must render only when a source exists");
  });

  it("drawer shows the amount with its source plus the ended date", () => {
    assert.ok(js.includes("moneyCentsOrUnknown(e.revenue_cents)"), "drawer lost its revenue figure");
    assert.ok(js.includes("rev /"), "drawer lost the '$X rev / $Y spent' copy");
    assert.ok(js.includes("via ${esc(e.revenue_source)}"), "drawer lost the via-source copy");
    assert.ok(js.includes("e.ended_at"), "drawer lost the ended_at date");
  });
});

describe("dropped revenue_source toast (audit 2026-09-20-round7 Task 2)", () => {
  it("Win close and experiment-modal save toast the dropped source by name", () => {
    assert.ok(js.includes("const droppedSourceOf = (saved) =>"), "app.js lost the dropped-source helper");
    assert.ok(js.includes('saved.dropped') && js.includes('includes("revenue_source")'), "helper must read the dropped flag by field name");
    const doWin = js.slice(js.indexOf("const doWin = async"), js.indexOf("inlineWinClose(winContainer"));
    assert.ok(doWin.includes("const saved = await api(`/api/experiments/${id}`"), "Win close must keep the PATCH body to read the flag");
    assert.ok(doWin.includes("droppedSourceOf(saved)"), "Win close must check the dropped flag");
    const modal = js.slice(js.indexOf('revenue_source: $("#m-source")'), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes("const saved = isNew"), "modal save must keep the write body to read the flag");
    assert.ok(modal.includes("droppedSourceOf(saved)"), "modal save must check the dropped flag");
    assert.ok(js.includes("revenue source dropped"), "success toasts lost the dropped-source disclosure");
    assert.ok(js.includes('Experiment marked as ${statusLabel("won", "experiment")}.'), "Win lost its success toast");
  });

  it("dropped-source toast points at the revenue_source second track (audit 2026-09-20-round2B Task 2)", () => {
    const suffixAt = js.indexOf("const droppedSourceSuffix = ");
    assert.ok(suffixAt !== -1, "app.js lost the dropped-source suffix");
    const suffixLine = js.slice(suffixAt, js.indexOf("\n", suffixAt));
    assert.ok(suffixLine.includes("revenue_source"), "toast must name the missing column, not a bare migration");
    assert.ok(suffixLine.includes("redeploy"), "toast must point at the secrets + redeploy unblock");
    assert.ok(suffixLine.includes("re-enter"), "toast must keep the re-enter instruction");
    // The 2026-10-16 owner-actions rewrite moved deploy work off the owner's
    // list, so the unblock may live in either owner-facing doc.
    const owner = readFileSync(join(ROOT, "..", "docs", "OWNER-ACTIONS.md"), "utf8");
    const readme = readFileSync(join(ROOT, "..", "README.md"), "utf8");
    const docs = `${owner}\n${readme}`;
    assert.ok(docs.includes("revenue_source"), "the owner docs must name the revenue_source second track");
    assert.ok(docs.includes("CF_API_TOKEN") && docs.includes("CF_ACCOUNT_ID"), "the owner docs must name the repo secrets");
    assert.ok(docs.includes("redeploy"), "the owner docs must name the redeploy");
    assert.ok(readme.includes("cannot be re-entered until then"), "README lost the dropped-via second-track clause");
  });
});

describe("closed-experiment money in drawer (audit 2026-09-20-round3 Task 1)", () => {
  it("drawer cards show fixed-2dp revenue/spend or unknown plus ended date", () => {
    assert.ok(js.includes("moneyCentsOrUnknown(e.revenue_cents)"), "drawer lost its revenue figure");
    assert.ok(js.includes("moneyCentsOrUnknown(e.spent_cents)"), "drawer lost its spend figure");
    assert.ok(js.includes("rev /"), "drawer lost the '$X rev / $Y spent' copy");
    assert.ok(js.includes("e.ended_at"), "drawer lost the ended_at date");
    assert.ok(js.includes("· ended"), "drawer lost the ended date copy");
  });

  it("board cards keep their existing money figures unchanged", () => {
    assert.ok(js.includes("moneyCents(e.revenue_cents)"), "board lost its revenue figure");
    assert.ok(js.includes("moneyCents(e.spent_cents)"), "board lost its spend figure");
    assert.ok(js.includes("} rev</span>"), "board lost the revenue figure copy");
    assert.ok(js.includes("} spent</span>"), "board lost the spend figure copy");
  });
});

describe("token modal + inline post-mortem (audit 2026-09-20-round3 Task 2)", () => {
  it("Vet/Kill/Start/Lose/Win/Starter open the admin modal when the token is missing", () => {
    assert.ok(js.includes("function openAdminModal"), "app.js lost openAdminModal");
    assert.ok(js.includes('openAdminModal("Enter the admin token first.")'), "gated taps must open the admin modal with the toast text as subnote");
    assert.equal(js.split('openAdminModal("Enter the admin token first.")').length - 1, 7, "shared fetchDetailForWrite gate + Vet/Kill/Start/Lose/Win/Starter handlers must all open the modal");
    assert.ok(js.includes("[data-admin-subnote]"), "modal must pin the subnote");
    assert.ok(js.includes('$("#btn-admin").click()'), "openAdminModal must reuse the Admin showModal block");
  });

  it("kill and lose use an inline one-line input, empty cancels, row untouched", () => {
    assert.ok(js.includes("inlinePostMortem"), "app.js lost the inlinePostMortem helper");
    assert.ok(js.includes("[data-pm-input]"), "inline row lacks its one-line input");
    assert.ok(js.includes("Drop cancelled. Write a short reason first."), "drop lost its empty-cancel toast");
    assert.ok(js.includes("Close cancelled. Write a short reason first."), "lose lost its empty-cancel toast");
    assert.ok(js.includes("Why drop it?"), "drop lost its reason copy");
    assert.ok(js.includes("Why did it not work?"), "lose lost its reason copy");
    assert.ok(!js.includes("const pm = prompt("), "app.js still blocks on prompt()");
    assert.ok(css.includes(".pm-inline"), "styles lack the inline row");
  });

  it("API closure gate intact: result + post-mortem still required", () => {
    assert.ok(js.includes("result: pm.trim(), post_mortem: pm.trim()"), "lose must still send result + post-mortem");
    assert.ok(js.includes("killed] ${pm.trim()}"), "kill must still append the post-mortem");
  });
});

describe("review brief line (audit 2026-09-20-round1 Task 1)", () => {
  it("review rows render the brief summary under the decision line", () => {
    assert.ok(js.includes("reviewBriefLine"), "app.js lost the reviewBriefLine helper");
    assert.ok(js.includes("${reviewDecisionLine(o)}"), "renderReview lost reviewDecisionLine(o)");
    assert.ok(js.includes("${reviewBriefLine(o)}"), "renderReview must render reviewBriefLine(o)");
    assert.ok(js.indexOf("${reviewBriefLine(o)}") > js.indexOf("${reviewDecisionLine(o)}"), "brief line must sit under the decision line");
    assert.ok(js.includes("o.brief_summary"), "brief line must reuse the list-API brief excerpt");
    assert.ok(js.includes("review-brief muted"), "brief line must render as one muted line");
  });

  it("bare rows read No brief yet instead of rendering empty", () => {
    assert.ok(js.includes("No brief yet"), "brief line lost the 'No brief yet' copy");
    assert.ok(js.includes('s || "No brief yet"'), "brief line must fall back to 'No brief yet' when the excerpt is empty");
  });
});

describe("lifetime revenue header (audit 2026-09-20-round1 Task 3)", () => {
  it("experiments summary appends the lifetime figure, hidden on old backends", () => {
    assert.ok(js.includes("revenue_total"), "app.js never reads health.revenue_total");
    assert.ok(js.includes("moneyCents(revenueTotal)"), "exp summary must format revenue_total via moneyCents");
    assert.ok(js.includes("} lifetime"), "exp summary lost the lifetime figure copy");
    assert.ok(js.includes("revenueTotal !== null"), "lifetime line must hide when the key is absent (old backends)");
  });

  it("weekly revenue figure stays unchanged", () => {
    assert.ok(js.includes("moneyCents(revenue)"), "exp summary lost the weekly revenue format");
    assert.ok(js.includes("revenue this week"), "exp summary lost the 'revenue this week' copy");
    assert.ok(js.indexOf("revenue this week") < js.indexOf("} lifetime"), "lifetime figure must sit next to the weekly figure");
  });
});

describe("lifetime spend leg (audit 2026-09-26-round4 Task 1)", () => {
  it("experiments summary appends the spend figure beside lifetime, hidden on old backends", () => {
    assert.ok(js.includes("spent_total"), "app.js never reads health.spent_total");
    assert.ok(js.includes("moneyCents(spentTotal)"), "exp summary must format spent_total via moneyCents");
    assert.ok(js.includes("} spent"), "exp summary lost the spend figure copy");
    assert.ok(js.includes("spentTotal !== null"), "spend line must hide when the key is absent (old backends)");
    assert.ok(js.indexOf("} lifetime") < js.indexOf("} spent"), "spend leg must sit beside the lifetime figure");
  });

  it("week line executes: spend shows beside revenue when numeric, byte-identical without it", () => {
    const start = js.indexOf("function renderExperiments");
    const end = js.indexOf("/* ---- research log ---- */", start);
    const fbStart = js.indexOf("const fallbackDecisions");
    const fallbackDecisions = new Function(
      `${js.slice(fbStart, js.indexOf("\n};", fbStart) + 3)} return fallbackDecisions;`)();
    const stStart = js.indexOf("const stalestOpenExp");
    const stalestOpenExp = new Function(
      `${js.slice(stStart, js.indexOf("\n};", stStart) + 3)} return stalestOpenExp;`)();
    const moneyStart = js.indexOf("const moneyCents");
    const moneyCents = new Function(
      `${js.slice(moneyStart, js.indexOf("\n", moneyStart))}; return moneyCents;`)();
    const statusLabel = shippedStatusLabel();
    const colsStart = js.indexOf("const EXP_COLS");
    const EXP_COLS = new Function("statusLabel",
      `${js.slice(colsStart, js.indexOf("\n", colsStart))}; return EXP_COLS;`)(statusLabel);
    const factory = new Function("state", "$", "document", "esc", "moneyCents",
      "fallbackDecisions", "stalestOpenExp", "focusNudgeCard", "startExperiment",
      "statusPill", "statusLabel", "ageChip", "runningMismatchBadge", "EXP_COLS",
      `${js.slice(start, end)}; return renderExperiments;`);
    const summaryText = (health) => {
      const els = {};
      const $ = (sel) => (els[sel] ??= { innerHTML: "", textContent: "", addEventListener() {} });
      const noop = () => "";
      factory({ experiments: [], health, apiFailures: [], vettedNoExpOnly: false },
        $, { querySelectorAll: () => [] }, (s) => String(s ?? ""),
        moneyCents, fallbackDecisions, stalestOpenExp,
        () => {}, () => {}, noop, statusLabel, noop, noop, EXP_COLS)();
      return els["#exp-summary"].textContent + els["#exp-summary"].innerHTML;
    };
    const base = { decisions_last_7d: 2, vetted_last_7d: 1, revenue_last_7d: 5000, revenue_total: 12000 };
    assert.equal(summaryText({ ...base, spent_total: 3450 }),
      "No experiments yet. · 2 decisions this week · 1 vetted this week → 0 total experiments · $50.00 revenue this week · $120.00 lifetime · $34.50 spent");
    assert.equal(summaryText(base),
      "No experiments yet. · 2 decisions this week · 1 vetted this week → 0 total experiments · $50.00 revenue this week · $120.00 lifetime");
    assert.equal(summaryText({ ...base, spent_total: null }),
      "No experiments yet. · 2 decisions this week · 1 vetted this week → 0 total experiments · $50.00 revenue this week · $120.00 lifetime");
  });
});

describe("vet & log starter (audit 2026-09-20-round3 Task 1)", () => {
  it("review rows show Vet & log starter beside Vet", () => {
    assert.ok(js.includes("data-vet-starter"), "review rows lost the Vet & log starter button");
    assert.ok(js.includes("Vet &amp; log starter"), "starter button lost its label");
    assert.ok(js.includes("vetAndLogStarter(Number("), "starter click must call vetAndLogStarter with the row id");
    const actions = js.slice(js.indexOf('<div class="review-actions">'), js.indexOf('<div class="review-actions">') + 600);
    assert.ok(actions.includes("data-vet=") && actions.includes("data-vet-starter"), "starter must sit beside Vet in the review actions");
  });

  it("one tap vets, POSTs a prefilled planned experiment, and flips to testing", () => {
    assert.ok(js.includes("async function vetAndLogStarter"), "app.js lost the vetAndLogStarter handler");
    const fn = js.slice(js.indexOf("async function vetAndLogStarter"), js.indexOf("async function killOpportunity"));
    assert.ok(fn.includes("vettedNotes(o.notes)"), "starter must vet via the shared vettedNotes helper");
    assert.ok(fn.includes('api("/api/experiments",'), "starter must POST the experiment");
    assert.ok(fn.includes('status: "planned"'), "starter experiment must enter as planned");
    assert.ok(fn.includes("Starter: ${o.title}"), "starter name must prefill from the row title");
    assert.ok(fn.includes("o.one_liner"), "starter hypothesis must prefill from the row one-liner");
    assert.ok(fn.includes("o.brief_first_steps"), "starter hypothesis must fall back to the brief next action");
    assert.ok(fn.includes("metric:"), "starter must prefill a metric");
    assert.ok(fn.includes('JSON.stringify({ status: "testing" })'), "starter must flip the row to testing");
  });

  it("toast carries a Start shortcut and the tap stays token-gated", () => {
    const fn = js.slice(js.indexOf("async function vetAndLogStarter"), js.indexOf("async function killOpportunity"));
    assert.ok(fn.includes('Starter logged, moved to ${statusLabel("testing", "idea")}.'), "starter lost its success toast");
    assert.ok(fn.includes("startExperiment(created.id)"), "starter toast must carry a Start shortcut for the created experiment");
    assert.ok(fn.includes('openAdminModal("Enter the admin token first.")'), "starter must open the admin modal without a token");
    assert.ok(fn.includes("await refreshTargets({ runs: false })"), "starter must refetch opportunities+experiments+health (runs only change on triage)");
  });
});

describe("shared vetted-notes helper (audit 2026-09-20-round1 Task 4)", () => {
  it("vettedNotes owns the tag, the UNREVIEWED clear, and the 8000-char cap", () => {
    assert.ok(js.includes("function vettedNotes(notes)"), "app.js lost the vettedNotes helper");
    const helper = js.slice(js.indexOf("function vettedNotes(notes)"), js.indexOf("async function fetchDetailForWrite"));
    assert.ok(helper.includes("[${day} vetted] Human vetted; cap lifted."), "helper lost the vetted tag");
    assert.ok(helper.includes("cleanUnreviewed(notes)"), "helper must clear UNREVIEWED");
    assert.ok(helper.includes(".slice(-8000)"), "helper must keep the 8000-char cap");
  });

  it("Vet and Vet-&-starter both call vettedNotes with no inline tag left", () => {
    const vetInner = js.slice(js.indexOf("async function vetOpportunityInner"), js.indexOf("async function vetAndLogStarter"));
    const starterInner = js.slice(js.indexOf("async function vetAndLogStarterInner"), js.indexOf("async function killOpportunity"));
    for (const [name, fn] of [["vet", vetInner], ["starter", starterInner]]) {
      assert.ok(fn.includes("vettedNotes(o.notes)"), `${name} must vet via the shared vettedNotes helper`);
      assert.ok(!fn.includes("[${day} vetted]"), `${name} must not keep an inline vetted tag beside the helper`);
    }
    assert.equal(js.split("[${day} vetted] Human vetted; cap lifted.").length - 1, 1, "vetted tag must live in exactly one place");
  });
});

describe("win revenue source (audit 2026-09-20-round3 Task 2)", () => {
  it("Win inline row owns an optional one-line source input beside $ + post-mortem", () => {
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes("dataset.winSource"), "Win row lacks its source input");
    assert.ok(winRow.includes("Revenue source (optional)"), "Win source input lost its optional copy");
    assert.ok(winRow.includes("source.maxLength = 120"), "Win source input must cap at 120 chars like the modal");
    assert.ok(winRow.includes("row.appendChild(source)"), "Win row must render the source input");
  });

  it("close sends revenue_source truncated to 120; empty renders exactly as today", () => {
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes("source.value.trim().slice(0, 120)"), "Win must trim + truncate the source like the modal");
    assert.ok(js.includes("revenue_source: revenueSource"), "Win close must send revenue_source");
    assert.ok(js.includes("e.revenue_source ?"), "empty source must keep rendering without the via bit");
    const doWin = js.slice(js.indexOf("const doWin = async"), js.indexOf("inlineWinClose(winContainer"));
    assert.ok(doWin.includes('status: "won"'), "Win must still PATCH status=won");
    assert.ok(doWin.includes("result: pm.trim(), post_mortem: pm.trim()"), "Win must still send the line as result + post-mortem");
  });

  it("empty post-mortem line still cancels with the row untouched", () => {
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes("if (!pm || !pm.trim()) { cleanup(); toast(cancelToast); return; }"), "Win empty line must cancel with the row untouched");
    assert.ok(winRow.includes("onSubmit(pm, revenueCents, revenueSource"), "Win submit must pass the source through");
  });
});

describe("win optional spend (audit 2026-09-20-round1 Task 3)", () => {
  it("Win inline row owns an optional spend input beside revenue + source + post-mortem", () => {
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes("dataset.winSpend"), "Win row lacks its spend input");
    assert.ok(winRow.includes("Spend $ (optional)"), "Win spend input lost its optional copy");
    assert.ok(winRow.includes("Spend in dollars"), "Win spend input lost its accessible label");
    assert.ok(winRow.includes("row.appendChild(spend)"), "Win row must render the spend input");
  });

  it("empty spend sends no spent_cents so a modal-entered value is never clobbered with 0", () => {
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes('spendRaw === "" ? null'), "Win must map an empty spend to null, not 0");
    assert.ok(winRow.includes("onSubmit(pm, revenueCents, revenueSource, spentCents)"), "Win submit must pass the spend through");
    const doWin = js.slice(js.indexOf("const doWin = async"), js.indexOf("inlineWinClose(winContainer"));
    assert.ok(doWin.includes("spent_cents"), "Win close must thread the spend into the PATCH");
    assert.ok(doWin.includes("spentCents === null"), "Win must omit spent_cents when the spend input is empty");
    assert.ok(doWin.includes('status: "won"'), "Win must still PATCH status=won");
    assert.ok(doWin.includes("result: pm.trim(), post_mortem: pm.trim()"), "Win must still send the line as result + post-mortem");
  });

  it("unreadable spend keeps the Win row open instead of storing $0 (2026-10-16)", () => {
    const winRow = js.slice(js.indexOf("function inlineWinClose"), js.indexOf("function cleanUnreviewed"));
    assert.ok(winRow.includes('spendRaw !== "" && spentCents === null'), "an unreadable spend must stop the close");
    assert.ok(winRow.includes('toast(moneyInputError("Spend", spendRaw))'), "an unreadable spend must say why");
  });

  it("closed rows still show both money legs on the board and in the drawer", () => {
    assert.ok(js.includes("moneyCents(e.spent_cents)} spent"), "board card lost the spent leg");
    assert.ok(js.includes("moneyCentsOrUnknown(e.spent_cents)} spent"), "drawer lost the spent leg");
  });
});

describe("nudge deep-link (audit 2026-09-20-round3 Task 3)", () => {
  it("deep-link helper switches tab, scrolls, and highlights the stalest card", () => {
    assert.ok(js.includes("function focusNudgeCard"), "app.js lost focusNudgeCard");
    const fn = js.slice(js.indexOf("// Nudge deep-link"), js.indexOf("async function startExperiment"));
    assert.ok(fn.includes('activateTab("experiments", true)'), "deep-link must switch to the Experiments tab");
    assert.ok(fn.includes('#board .card[data-id="'), "deep-link must find the stalest card on the board");
    assert.ok(fn.includes("scrollIntoView"), "deep-link must scroll to the card");
    assert.ok(fn.includes("borderColor"), "deep-link must highlight the card");
    assert.ok(fn.includes("No auto-transitions"), "deep-link must stay human-pressed");
  });

  it("planned nudges carry their own Start; the nudge still fires only at zero decisions", () => {
    assert.ok(js.includes('nudge.status === "planned"'), "nudge Start must gate on planned status");
    assert.ok(js.includes("exp-nudge-start"), "planned nudge lacks its Start button");
    assert.ok(js.includes("startExperiment(nudge.id)"), "planned nudge Start must reuse startExperiment");
    assert.ok(js.includes("decisions === 0"), "nudge must still fire only when decisions_last_7d is 0");
  });
});

describe("tolerant zero-spend match (audit 2026-09-20-round2 Task 3)", () => {
  // The matcher is extracted from the shipped source (not copied) so these
  // cases fail if app.js regresses to prefix matching or drops a phrasing.
  const isZeroSpendSrc = js.match(/const isZeroSpend = \(o\) =>\s*(\/[^;]*\/i)\.test/);
  assert.ok(isZeroSpendSrc, "isZeroSpend must stay a single case-insensitive regex test");
  const isZeroSpendRe = new RegExp(isZeroSpendSrc[1].slice(1, -2), "i");

  it("matches $0, bare 0, free, and none case-insensitively", () => {
    for (const c of ["$0", "$0-200/mo tools", "  $0 + 10 hours", "0", "0 USD", "Free", "free trial", "None", "none yet"]) {
      assert.ok(isZeroSpendRe.test(c), `should match zero-spend: ${JSON.stringify(c)}`);
    }
  });

  it("rejects non-zero, empty, and near-miss phrasings", () => {
    for (const c of ["", "unknown", "$100-400/mo telco+AI", "$50-200/mo", "$5", "10 hours", "freelancer fees", "nonetheless"]) {
      assert.ok(!isZeroSpendRe.test(c), `should not match zero-spend: ${JSON.stringify(c)}`);
    }
  });

  it("seeds keep their $0 classification (none uses a newly-matched phrasing)", () => {
    const seedSql = readFileSync(join(ROOT, "..", "d1", "seed.sql"), "utf8");
    for (const c of ["$0", "$0-200/mo tools", "$0-100/mo", "$0-300/mo", "$0-500", "$0-200/mo"]) {
      assert.ok(seedSql.includes(`'${c}'`), `seed lost capital ${JSON.stringify(c)} — recheck classification`);
      assert.ok(isZeroSpendRe.test(c), `seed should match zero-spend: ${JSON.stringify(c)}`);
    }
    for (const c of ["$100-400/mo telco+AI", "$50-200/mo"]) {
      assert.ok(seedSql.includes(`'${c}'`), `seed lost capital ${JSON.stringify(c)} — recheck classification`);
      assert.ok(!isZeroSpendRe.test(c), `seed should not match zero-spend: ${JSON.stringify(c)}`);
    }
  });
});

describe("client-side review list (audit 2026-09-20-round1 Task 1)", () => {
  // The derivation is extracted from the shipped source (not copied) so these
  // cases fail if app.js regresses to a second list fetch or drops the sort.
  const isStart = js.indexOf("const isNeedsReview");
  assert.ok(isStart !== -1, "app.js lost the isNeedsReview helper");
  const deriveStart = js.indexOf("const deriveReviewList");
  assert.ok(deriveStart !== -1, "app.js lost the deriveReviewList helper");
  const deriveReviewList = new Function(
    `${js.slice(isStart, js.indexOf(";", isStart) + 1)} ${js.slice(deriveStart, js.indexOf(";", deriveStart) + 1)} return deriveReviewList;`)();

  it("keeps UNREVIEWED rows only", () => {
    const rows = [
      { id: 1, notes: "Agent proposal — UNREVIEWED, capped", created_at: "2026-09-18T00:00:00Z" },
      { id: 2, notes: "[2026-09-19 vetted] Human vetted; cap lifted.", created_at: "2026-09-10T00:00:00Z" },
      { id: 3, notes: null, created_at: "2026-09-11T00:00:00Z" },
    ];
    assert.deepEqual(deriveReviewList(rows).map((o) => o.id), [1]);
  });

  it("sorts oldest-first; rows without a date sort first like the server ASC", () => {
    const rows = [
      { id: 1, notes: "UNREVIEWED", created_at: "2026-09-18T00:00:00Z" },
      { id: 2, notes: "UNREVIEWED", created_at: "2026-09-10T00:00:00Z" },
      { id: 3, notes: "UNREVIEWED", created_at: "" },
    ];
    assert.deepEqual(deriveReviewList(rows).map((o) => o.id), [3, 2, 1]);
  });

  it("is null-safe on missing notes and empty input", () => {
    assert.deepEqual(deriveReviewList(null), []);
    assert.deepEqual(deriveReviewList([]), []);
    assert.deepEqual(deriveReviewList([{ id: 9 }]).map((o) => o.id), []);
  });

  it("deriveReviewList reuses isNeedsReview instead of inlining the predicate (audit 2026-09-20-round6 Task 3)", () => {
    const src = js.slice(deriveStart, js.indexOf(";", deriveStart) + 1);
    assert.ok(src.includes("isNeedsReview"), "deriveReviewList must call isNeedsReview");
    assert.ok(!src.includes("needs_review"), "deriveReviewList must not inline the review-bit predicate");
  });

  it("refreshReview derives first and keeps the endpoint only as a truncation fallback", () => {
    const fn = js.slice(js.indexOf("async function refreshReview"), js.indexOf("const fmtAgeH"));
    assert.ok(fn.includes("deriveReviewList(state.opportunities)"), "refreshReview must derive from the already-fetched main list");
    assert.ok(fn.includes("unreviewed=1&sort=oldest&limit=200"), "refreshReview lost the truncation fallback endpoint");
    assert.ok(fn.indexOf("deriveReviewList") < fn.indexOf("unreviewed=1"), "derivation must run before any fallback fetch");
    assert.ok(fn.includes("state.opportunities.length"), "fallback must trigger only when the main list hit its limit");
    assert.ok(fn.includes("r.opportunities || rows"), "a failed fallback must keep the client-side rows");
  });

  it("refresh fetches the opportunity list exactly once (no second list fetch)", () => {
    const fn = js.slice(js.indexOf("async function refresh()"));
    assert.equal(fn.split('api("/api/opportunities').length - 1, 1, "refresh must fetch the opportunity list exactly once");
  });
});

describe("targeted refresh per action (audit 2026-09-20-round2 Task 1)", () => {
  const fnBetween = (start, end) => js.slice(js.indexOf(start), js.indexOf(end));
  const vet = fnBetween("async function vetOpportunity", "async function vetAndLogStarter");
  const starter = fnBetween("async function vetAndLogStarter", "async function killOpportunity");
  const kill = fnBetween("async function killOpportunity", 'document.querySelectorAll(".filters .chip")');
  const start = fnBetween("async function startExperiment", "async function loseExperiment");
  const lose = fnBetween("async function loseExperiment", "async function winExperiment");
  const win = fnBetween("async function winExperiment", "function renderExperiments");
  const admin = fnBetween("function renderAdminZone", "/* ---- modals ---- */");
  const expSave = fnBetween("function openExperimentModal", '$("#btn-add-exp")');

  it("vet/kill refetch opportunities+health only (runs change on triage, not on review)", () => {
    for (const [name, fn] of [["vet", vet], ["kill", kill]]) {
      assert.ok(fn.includes("await refreshTargets({ experiments: false, runs: false })"), `${name} must refetch opportunities+health only`);
      assert.ok(!fn.includes("await refresh()"), `${name} must not pay for a full refresh`);
    }
  });

  it("Start refetches experiments+health only (starting writes no ledger line)", () => {
    assert.ok(start.includes("await refreshTargets({ opportunities: false, runs: false })"), "Start must refetch experiments+health only");
    assert.ok(!start.includes("await refresh()"), "Start must not pay for a full refresh");
  });

  it("win/lose also refetch opportunities (closing appends the outcome-ledger line)", () => {
    for (const [name, fn] of [["lose", lose], ["win", win]]) {
      assert.ok(fn.includes("await refreshTargets({ runs: false })"), `${name} must refetch opportunities+experiments+health`);
      assert.ok(!fn.includes("await refresh()"), `${name} must not refetch the research log`);
    }
  });

  it("vet-&-log-starter and experiment saves refetch opportunities too (they create rows)", () => {
    for (const [name, fn] of [["starter", starter], ["experiment save", expSave]]) {
      assert.ok(fn.includes("await refreshTargets({ runs: false })"), `${name} must refetch opportunities+experiments+health`);
      assert.ok(!fn.includes("await refresh()"), `${name} must not refetch the research log`);
    }
  });

  it("drawer save/kill/rescore and add-opportunity refetch opportunities+health only", () => {
    assert.equal(admin.split("await refreshTargets({ experiments: false, runs: false })").length - 1, 3, "admin save/kill/rescore must each refetch opportunities+health only");
    assert.ok(!admin.includes("await refresh()"), "admin saves must not pay for a full refresh");
    const addAt = js.indexOf('toast("Added to the priority list")');
    const add = js.slice(addAt, addAt + 150);
    assert.ok(add.includes("await refreshTargets({ experiments: false, runs: false })"), "add must refetch opportunities+health only");
  });

  it("runs still refetch on boot, banner Retry, the delayed triage refresh, and Research-tab switch", () => {
    const full = js.slice(js.indexOf("async function refresh()"));
    assert.ok(full.includes("return refreshTargets({})"), "refresh() must stay the full repaint via refreshTargets({})");
    assert.ok(js.includes("refresh().catch"), "boot must keep the full refresh");
    assert.ok(js.includes("() => refresh()"), "banner Retry must stay a full refresh");
    assert.ok(js.includes("setTimeout(refresh, 45000)"), "delayed post-triage refresh must stay full");
    const tabs = fnBetween('tab.addEventListener("click", () => {', "activateTab(new URLSearchParams");
    assert.ok(tabs.includes('tab.dataset.tab === "research"'), "tab switch must refetch the log when opening Research");
    assert.ok(tabs.includes("refreshTargets({ opportunities: false, experiments: false })"), "Research-tab switch must refetch runs+health only");
  });

  it("scoped refresh keeps failure tracking, the review derive, and all three renders", () => {
    const rt = js.slice(js.indexOf("async function refreshTargets"));
    assert.ok(rt.includes('state.apiFailures.push("/api/opportunities")'), "opps failure untracked");
    assert.ok(rt.includes('state.apiFailures.push("/api/experiments")'), "experiments failure untracked");
    assert.ok(rt.includes('state.apiFailures.push("/api/runs")'), "runs failure untracked");
    assert.ok(rt.includes('state.apiFailures.push("/api/health")'), "health failure untracked");
    assert.ok(rt.includes("filter((f) => !refetching.has(f))"), "scoped refresh must keep unrelated failure flags");
    assert.ok(rt.includes("await refreshReview()"), "refresh must keep the client-side review derive");
    assert.ok(rt.includes("renderLedger()") && rt.includes("renderExperiments()") && rt.includes("renderRuns()"), "refresh must repaint all sections (renders are free)");
  });
});

describe("start-here list excerpt (audit 2026-09-20-round2 Task 3)", () => {
  const strip = js.slice(js.indexOf("function renderStartHere"), js.indexOf("/* ---- priority list ---- */"));

  it("reads the next action from the list payload, with the bare-row fallback", () => {
    assert.ok(strip.includes("firstStepsFirstLine({ first_steps: top.brief_first_steps })"), "strip must reuse the list-API brief excerpt");
    assert.ok(strip.includes('excerpt || "No brief yet — open the drawer for facts."'), "strip must keep the bare-row fallback");
    assert.ok(strip.includes("money(top.est_monthly_low, top.est_monthly_high)"), "strip must keep the $/mo range");
  });

  it("issues zero detail fetches and keeps no brief-text cache", () => {
    assert.ok(!strip.includes("api(`/api/opportunities/${top.id}`)"), "strip must not fetch the detail endpoint");
    assert.ok(!strip.includes("topBriefText"), "strip must not keep the brief-text cache");
    assert.ok(!js.includes("topBriefText"), "topBriefText state must be gone everywhere");
    assert.ok(!strip.includes("Loading next action"), "strip must not show a loading state for data it already has");
  });
});

describe("needs_review bit + detail-before-write (audit 2026-09-20-round3 Task 2)", () => {
  it("deriveReviewList honors the bit, falling back to notes", () => {
    const isStart = js.indexOf("const isNeedsReview");
    assert.ok(isStart !== -1, "app.js lost the isNeedsReview helper");
    const deriveStart = js.indexOf("const deriveReviewList");
    const deriveReviewList = new Function(
      `${js.slice(isStart, js.indexOf(";", isStart) + 1)} ${js.slice(deriveStart, js.indexOf(";", deriveStart) + 1)} return deriveReviewList;`)();
    assert.deepEqual(deriveReviewList([
      { id: 1, needs_review: 1, created_at: "2026-09-18T00:00:00Z" },
      { id: 2, needs_review: 0, notes: "UNREVIEWED stale?", created_at: "2026-09-10T00:00:00Z" },
      { id: 3, notes: "Agent proposal — UNREVIEWED", created_at: "2026-09-11T00:00:00Z" },
    ]).map((o) => o.id), [3, 1]);
  });

  it("strip gates Vet/Kill on the bit with zero detail fetches", () => {
    const strip = js.slice(js.indexOf("function renderStartHere"), js.indexOf("/* ---- priority list ---- */"));
    assert.ok(strip.includes("isNeedsReview(top)"), "strip must gate on the needs_review bit");
    assert.ok(!strip.includes("api(`/api/opportunities/${top.id}`)"), "strip must not fetch the detail endpoint");
  });

  it("Vet, Vet-&-starter, and Kill share one detail-before-write helper, then append byte-identical tags", () => {
    const helper = js.slice(js.indexOf("async function fetchDetailForWrite"), js.indexOf("async function vetOpportunity"));
    assert.ok(helper.includes('openAdminModal("Enter the admin token first.")'), "helper must open the admin modal without a token");
    assert.ok(helper.includes("api(`/api/opportunities/${id}`)"), "helper must GET the detail endpoint");
    assert.ok(helper.includes("o.notes = d.opportunity.notes"), "helper must stash full detail notes for the write");
    assert.ok(helper.includes("toast(`${actionLabel} failed:"), "helper must toast the action label on failure");
    assert.ok(helper.includes("return null"), "helper must return null when the caller must return early");
    for (const [name, start, end, label] of [
      ["vet", "async function vetOpportunity", "async function vetOpportunityInner", "Vet"],
      ["starter", "async function vetAndLogStarter", "async function vetAndLogStarterInner", "Starter"],
      ["kill", "async function killOpportunity", "async function killOpportunityInner", "Drop"],
    ]) {
      const fn = js.slice(js.indexOf(start), js.indexOf(end));
      assert.ok(fn.includes(`fetchDetailForWrite(id, "${label}")`), `${name} must reuse the shared detail-before-write helper with its label`);
      assert.ok(!fn.includes("api(`/api/opportunities/${id}`)"), `${name} must not keep an inline detail fetch beside the helper`);
      assert.ok(fn.indexOf("fetchDetailForWrite") < fn.indexOf("Inner(id"), `${name} must fetch before delegating to the write`);
    }
    assert.ok(js.includes("[${day} vetted] Human vetted; cap lifted."), "vetted tag changed");
    assert.ok(js.includes("[${day} killed] ${pm.trim()}"), "killed tag changed");
  });
});

describe("meta once + delayed-only triage refresh (audit 2026-09-20-round1 Task 2)", () => {
  it("fetches /api/meta from one guarded site (once per boot, retry on failure)", () => {
    assert.equal(js.split('api("/api/meta")').length - 1, 1, "/api/meta must be fetched from exactly one site");
    const fn = js.slice(js.indexOf("async function refresh()"));
    assert.ok(fn.includes("if (!metaLoaded)"), "refresh must guard the meta fetch with the once-per-boot flag");
    assert.equal(js.split("metaLoaded = true").length - 1, 1, "metaLoaded must set only on success, so a failed boot retries");
  });

  it("manual triage paints once via the delayed refresh only", () => {
    const fn = js.slice(js.indexOf('$("#btn-run")'), js.indexOf("/* ---- read-only warnings"));
    assert.ok(fn.includes("setTimeout(refresh, 45000)"), "manual run lost its delayed refresh");
    assert.ok(!fn.includes("await refresh()"), "manual run still paints an immediate no-op refresh");
  });
});

describe("five-second read (audit 2026-09-20-round1 Task 3)", () => {
  it("Start-here strip renders above the filter toolbar inside #tab-priority", () => {
    const stripAt = html.indexOf('id="start-here"');
    const toolbarAt = html.indexOf('<div class="toolbar">');
    const sectionAt = html.indexOf('id="tab-priority"');
    assert.ok(stripAt !== -1 && toolbarAt !== -1, "index.html lost #start-here or the toolbar");
    assert.ok(sectionAt !== -1 && sectionAt < stripAt, "#start-here must stay inside #tab-priority");
    assert.ok(stripAt < toolbarAt, "#start-here must sit above the filter toolbar");
  });

  it("strip keeps the #1 pick with $/mo, capital, next action, and Vet/Kill-or-drawer actions", () => {
    assert.ok(js.includes("money(top.est_monthly_low, top.est_monthly_high)"), "strip lost the $/mo range");
    assert.ok(js.includes("Capital: ${esc(top.capital_needed"), "strip lost the capital line");
    assert.ok(js.includes("firstStepsFirstLine({ first_steps: top.brief_first_steps })"), "strip lost the brief next action");
    assert.ok(js.includes('id="start-here-open"'), "strip lost its drawer opener button");
    assert.ok(js.includes("openDrawer(top.id)"), "strip must deep-link via openDrawer(top.id)");
    assert.ok(js.includes('id="start-here-vet"'), "strip lost its Vet button");
    assert.ok(js.includes('id="start-here-kill"'), "strip lost its Kill button");
  });

  it("mobile masthead compacts and wraps the lede without overflowing on a 320px-760px phone", () => {
    const mobileAt = css.indexOf("@media (max-width: 760px)");
    assert.ok(mobileAt !== -1, "styles.css lost the mobile block");
    const mobile = css.slice(mobileAt);
    assert.ok(/\.masthead h1 \{ font-size: 22px/.test(mobile), "mobile headline must shrink to 22px");
    assert.ok(!/\.lede \{[^}]*white-space:\s*nowrap/.test(mobile), "mobile lede must wrap instead of forcing horizontal overflow");
    assert.ok(!/\.lede \{[^}]*text-overflow:\s*ellipsis/.test(mobile), "mobile lede must not clip to one ellipsized line");
    assert.ok(css.includes(".masthead-inner > div:first-child { min-width: 0;"), "masthead text column must have min-width: 0");
    assert.ok(/\.table-wrap \{[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/.test(css), "table-wrap must scroll inside its own box");
    assert.ok(/\.masthead-inner \{[^}]*padding: 16px 16px 12px/.test(mobile), "mobile masthead must tighten its padding");
  });

  it("every filter, tab, and handler behaves exactly as today", () => {
    for (const chip of ['data-status=""', 'data-status="backlog"', 'data-status="researching"', 'data-status="testing"', 'data-status="scaling"', 'data-status="killed"', 'data-zero="1"', 'data-review="1"']) {
      assert.ok(html.includes(chip), `index.html lost the ${chip} chip`);
    }
    assert.ok(html.includes('id="btn-add"'), "index.html lost the Add opportunity button");
    for (const tab of ['data-tab="today"', 'data-tab="priority"', 'data-tab="experiments"', 'data-tab="research"']) {
      assert.ok(html.includes(tab), `index.html lost the ${tab} tab`);
    }
    assert.ok(js.includes("chip.dataset.zero"), "chip handler ignores the Zero spend chip");
    assert.ok(js.includes("chip.dataset.review"), "chip handler ignores the review chip");
    assert.ok(js.includes("chip.dataset.status"), "chip handler ignores the status chips");
    assert.ok(js.includes("renderStartHere()"), "ledger render lost the strip call");
  });
});

describe("dead toast gates (audit 2026-09-20-round1 Task 4)", () => {
  it("unreachable toast gates behind modal returns are gone; live gates stay", () => {
    assert.ok(!js.includes("supersedes the toast gate"), "app.js still ships dead toast gates");
    assert.equal(js.split('openAdminModal("Enter the admin token first.")').length - 1, 7, "modal gates must stay at 7 (one shared write-path gate + six handlers)");
    assert.equal(js.split('return toast("Enter the admin token first.")').length - 1, 3, "only the 3 live toast gates must remain");
  });
});

describe("probe-failure disclosure (audit 2026-09-20-round2 Task 3)", () => {
  it("agent pill title names failing health probes", () => {
    assert.ok(js.includes("health_probe_failures"), "app.js never reads health.health_probe_failures");
    const runs = js.slice(js.indexOf("function renderRuns"), js.indexOf("/* ---- detail drawer ---- */"));
    assert.ok(runs.includes("failing probes: "), "pill title lost the failing-probes disclosure");
  });

  it("error banner names failing health probes without a new fetch", () => {
    const banner = js.slice(js.indexOf("function renderApiErrors"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(banner.includes("probeFailures()"), "banner must reuse the probeFailures helper");
    assert.ok(banner.includes("Health probes failing: "), "banner lost the failing-probes copy");
    assert.ok(!banner.includes("api(\"/api/"), "banner must not issue a new fetch for probe names");
  });

  it("pill stays non-red on partial probe failures", () => {
    const runs = js.slice(js.indexOf("function renderRuns"), js.indexOf("/* ---- detail drawer ---- */"));
    assert.ok(runs.includes('pill.classList.toggle("bad", last.status === "error")'), "pill bad-toggle must key off run status only");
    assert.equal(runs.split('"bad"').length - 1, 2, "renderRuns must add no new red path for probe failures");
  });
});

describe("neutral first paint (audit 2026-09-20-round2 Task 4)", () => {
  it("served shell shows … placeholders, never hardcoded digits, in count spans", () => {
    assert.ok(html.includes('<span id="review-count">…</span>'), "review-count lost its … placeholder");
    const hardcoded = [...html.matchAll(/<span[^>]*id="[^"]*"[^>]*>\d+/g)].map((m) => m[0]);
    assert.deepEqual(hardcoded, [], `served shell fabricates a count before JS loads: ${hardcoded.join("; ")}`);
  });

  it("JS fills the review count from data and keeps the placeholder on fetch failure", () => {
    const rr = js.slice(js.indexOf("async function refreshReview"), js.indexOf("const fmtAgeH"));
    assert.ok(rr.includes('$("#review-count")'), "app.js lost the review-count fill");
    assert.ok(rr.includes("el.textContent = state.reviewList.length"), "review count must fill from the derived review list");
    assert.ok(rr.includes("apiFailures"), "review fill must keep the … placeholder when the opps fetch failed");
  });

  it("review-chip tooltip contract stays intact", () => {
    assert.ok(js.includes("updateReviewChipTitle"), "app.js lost updateReviewChipTitle");
    assert.ok(js.includes("need review"), "chip title lost the 'need review' copy");
  });
});

describe("decisions fallback on probe failure (audit 2026-09-20-round3 Task 2)", () => {
  // The helper is extracted from the shipped source (not copied) so these
  // cases fail if app.js miscounts the window or drops the fallback wiring.
  const fbStart = js.indexOf("const fallbackDecisions");
  assert.ok(fbStart !== -1, "app.js lost the fallbackDecisions helper");
  const fallbackDecisions = new Function(
    `${js.slice(fbStart, js.indexOf("\n};", fbStart) + 3)} return fallbackDecisions;`)();

  it("counts won/lost closed in 7d from the loaded list, ignoring open and stale rows", () => {
    const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const exps = [
      { status: "won", ended_at: daysAgo(2) },
      { status: "lost", ended_at: daysAgo(6) },
      { status: "won", ended_at: daysAgo(10) },
      { status: "planned", ended_at: "" },
      { status: "running", ended_at: daysAgo(1) },
      { status: "paused", ended_at: daysAgo(1) },
      { status: "lost", ended_at: "" },
      { status: "won", ended_at: "not-a-date" },
    ];
    assert.equal(fallbackDecisions(exps), 2);
  });

  it("is null-safe and counts the 7d boundary like the API window", () => {
    assert.equal(fallbackDecisions(null), 0);
    assert.equal(fallbackDecisions([]), 0);
    const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
    assert.equal(fallbackDecisions([{ status: "won", ended_at: daysAgo(6.99) }]), 1);
    assert.equal(fallbackDecisions([{ status: "lost", ended_at: daysAgo(7.01) }]), 0);
  });

  it("health wins whenever present; the fallback feeds the week line and the nudge", () => {
    assert.ok(js.includes("decisions_last_7d"), "fallback must not drop the health read");
    assert.ok(js.includes("healthDecisions !== null ? healthDecisions : (expsFailed ? null : fallbackDecisions(exps))"), "health decisions must win; fallback only on null probes with a loaded list");
    assert.ok(js.includes('const expsFailed = state.apiFailures.includes("/api/experiments")'), "fallback must read the experiments failure flag");
    const line = js.indexOf("const decisions = healthDecisions");
    const nudge = js.indexOf("const nudge = (decisions === 0)");
    assert.ok(line !== -1 && nudge !== -1 && line < nudge, "the nudge must gate on the post-fallback decisions count");
    assert.ok(js.includes("decisions this week"), "the week line must survive the fallback path");
    assert.ok(js.includes("exp-nudge-start"), "the fallback nudge must keep its Start button");
    assert.ok(js.includes("Nudge:"), "the fallback nudge must keep its copy");
  });
});

describe("schema-migration disclosure (audit 2026-09-20-round2 Task 2)", () => {
  it("pairs a failing probe with its missing column (pure helper, live-shaped payload)", () => {
    const start = js.indexOf("const probeLabel");
    assert.ok(start !== -1, "app.js lost the probeLabel helper");
    const probeLabel = new Function(
      `${js.slice(start, js.indexOf(";", start) + 1)} return probeLabel;`)();
    const detail = { revenue_week: "revenue_cents", revenue_lifetime: "revenue_cents" };
    assert.equal(probeLabel("revenue_week", detail), "revenue_week (revenue_cents)");
    assert.equal(probeLabel("decisions_week", detail), "decisions_week");
    assert.equal(probeLabel("revenue_week", null), "revenue_week");
    assert.equal(probeLabel("revenue_week", {}), "revenue_week");
  });

  it("error banner names the column and prints the migration one-liner without a new fetch", () => {
    const banner = js.slice(js.indexOf("function renderApiErrors"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(banner.includes("probeLabel("), "banner must pair probes with their columns");
    assert.ok(banner.includes("schemaMissingColumns()"), "banner must reuse the schemaMissingColumns helper");
    assert.ok(js.includes("state.health.schema_missing_columns"), "app.js never reads health.schema_missing_columns");
    assert.ok(banner.includes("Missing columns: "), "banner lost the missing-columns copy");
    assert.ok(banner.includes("schemaMigrationLine()"), "banner must reuse the schemaMigrationLine helper");
    assert.ok(js.includes("state.health.schema_migration"), "app.js never reads health.schema_migration");
    assert.ok(banner.includes("Schema migration: "), "banner lost the migration-line copy");
    assert.ok(!banner.includes("api(\"/api/"), "banner must not issue a new fetch for schema names");
  });

  it("agent pill tooltip mirrors the column names and stays non-red", () => {
    const runs = js.slice(js.indexOf("function renderRuns"), js.indexOf("/* ---- detail drawer ---- */"));
    assert.ok(runs.includes("probeLabel("), "pill tooltip must pair probes with their columns");
    assert.ok(runs.includes("failing probes: "), "pill title lost the failing-probes disclosure");
    assert.equal(runs.split('"bad"').length - 1, 2, "renderRuns must add no new red path for probe failures");
  });
});

describe("last-good first paint (audit 2026-09-20-round3 Task 2)", () => {
  it("persists the painted surfaces to localStorage on each successful refresh", () => {
    assert.ok(js.includes('const LAST_GOOD_KEY = "aimoney_last_good"'), "app.js lost the last-good cache key");
    assert.ok(js.includes("function saveLastGood"), "app.js lost saveLastGood");
    assert.ok(js.includes("localStorage.setItem(LAST_GOOD_KEY"), "saveLastGood never writes the cache");
    const rt = js.slice(js.indexOf("async function refreshTargets"));
    assert.ok(rt.includes("saveLastGood({"), "refreshTargets never persists the last-good snapshot");
    assert.ok(rt.includes("opps: fetchOpps"), "save must know which parts this round refetched");
    assert.ok(js.includes("topOpportunity(state.opportunities)"), "snapshot must carry the #1 pick");
    assert.ok(js.includes("state.reviewList.length"), "snapshot must carry the review count");
  });

  it("paints pill/strip/review chip from cache synchronously before the live refresh", () => {
    assert.ok(js.includes("function paintLastGood"), "app.js lost paintLastGood");
    assert.ok(js.includes("localStorage.getItem(LAST_GOOD_KEY"), "paintLastGood never reads the cache");
    const paintAt = js.indexOf("paintLastGood();");
    const refreshAt = js.indexOf("refresh().catch");
    assert.ok(paintAt !== -1 && refreshAt !== -1 && paintAt < refreshAt, "cache paint must run before the live refresh");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(paint.includes('$("#agent-text")'), "cache paint must fill the agent pill");
    assert.ok(paint.includes('$("#start-here")'), "cache paint must fill the Start-here strip");
    assert.ok(paint.includes('$("#review-count")'), "cache paint must fill the review chip");
    assert.ok(paint.includes("paintStartHere(el, cachedTop,"), "cached strip must delegate to the shared strip painter");
    assert.ok(!paint.includes("start-here-vet"), "cached strip must not duplicate the strip buttons beside the shared painter");
    assert.ok(!paint.includes('api("/api/'), "cache paint must not issue a fetch");
  });

  it("stale-marks cache older than one 6h cron tick; unknown age reads stale", () => {
    assert.ok(js.includes("const LAST_GOOD_MAX_AGE_MS = 6 * 3600000"), "cache lost the one-cron-tick bound");
    assert.ok(js.includes("LAST_GOOD_STALE_MARK"), "cache lost the stale mark");
    const constAt = js.indexOf("const LAST_GOOD_MAX_AGE_MS");
    const fnAt = js.indexOf("const isSnapshotStale");
    assert.ok(constAt !== -1 && fnAt !== -1, "app.js lost the staleness helper");
    const isSnapshotStale = new Function(
      `${js.slice(constAt, js.indexOf(";", constAt) + 1)} ${js.slice(fnAt, js.indexOf(";", fnAt) + 1)} return isSnapshotStale;`)();
    const now = Date.now();
    assert.equal(isSnapshotStale(now - 1000, now), false, "fresh cache must paint unmarked");
    assert.equal(isSnapshotStale(now - 6 * 3600000 - 1, now), true, "cache past one tick must stale-mark");
    assert.equal(isSnapshotStale(undefined, now), true, "undated cache must read stale");
    assert.equal(isSnapshotStale(null, now), true, "null age must read stale");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(paint.split("LAST_GOOD_STALE_MARK").length - 1 >= 4, "stale mark must reach pill, chip, and strip");
  });

  it("live data always wins; failures keep the cache instead of wiping", () => {
    const strip = js.slice(js.indexOf("function renderStartHere"), js.indexOf("/* ---- priority list ---- */"));
    assert.ok(strip.includes('includes("/api/opportunities")'), "failed refresh must keep the cached strip");
    assert.ok(strip.includes("el.innerHTML ="), "live strip must still repaint on success");
    const rr = js.slice(js.indexOf("async function refreshReview"), js.indexOf("const fmtAgeH"));
    assert.ok(rr.includes("el.textContent = state.reviewList.length"), "review count must still fill from live data");
  });
});

describe("one Start-here painter (audit 2026-09-20-round6 Task 2)", () => {
  it("live and cached strips delegate to one shared paintStartHere", () => {
    assert.ok(js.includes("function paintStartHere"), "app.js lost the shared strip painter");
    assert.equal(js.split("Start here today:</b>").length - 1, 1, "the strip markup must live in exactly one builder");
    const live = js.slice(js.indexOf("function renderStartHere"), js.indexOf("function paintStartHere"));
    assert.ok(live.includes("paintStartHere(el, top,"), "live strip must delegate to the shared painter");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(paint.includes("paintStartHere(el, cachedTop,"), "cached strip must delegate to the shared painter");
    assert.ok(paint.includes("LAST_GOOD_STALE_MARK"), "cached strip must keep passing its stale mark");
  });

  it("the Vet/Kill gate is computed once from the same predicate", () => {
    const painter = js.slice(js.indexOf("function paintStartHere"), js.indexOf("/* ---- priority list ---- */"));
    assert.ok(painter.includes("const needsReview = isNeedsReview(top)"), "shared painter must gate once on isNeedsReview");
    assert.ok(painter.includes("openDrawer(top.id)"), "shared painter lost the drawer deep-link");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(!paint.includes("needs_review"), "cached strip must not compute its own gate beside the shared one");
  });
});

describe("shipped-JS parse gate (audit 2026-09-20-round2 Task 1)", () => {
  const REPO = join(ROOT, "..");
  const checkParses = (abs) =>
    spawnSync(process.execPath, ["--check", abs], { encoding: "utf8", windowsHide: true });

  it("every shipped JS file parses (node --check), not just contains markers", () => {
    const shipped = [
      "public/app.js",
      "functions/api/[[path]].js",
      "functions/lib/products.js",
      "worker/src/index.js",
      "worker/src/lib.js",
      "worker/src/rev.js",
    ];
    for (const rel of shipped) {
      const abs = join(REPO, rel);
      assert.ok(existsSync(abs), `shipped file missing: ${rel}`);
      const r = checkParses(abs);
      assert.equal(r.status, 0, `${rel} does not parse as JS: ${(r.stderr || "").split("\n").slice(0, 3).join(" ")}`);
    }
  });

  it("positive control: the same check fails a broken-syntax fixture", () => {
    const dir = mkdtempSync(join(tmpdir(), "aimoney-parse-gate-"));
    try {
      // Same failure class as the dropped-`}` that killed the dashboard bundle.
      const broken = join(dir, "broken.js");
      writeFileSync(broken, "const parts = [\"a\"];\nconst el = {};\nel.innerHTML = `${parts.join(\" \") <button>Retry</button>`;\n");
      const r = checkParses(broken);
      assert.notEqual(r.status, 0, "parse gate passed a broken-syntax fixture — it checks nothing");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("review triage mode V/K + auto-advance (audit 2026-09-20-round4 Task 1)", () => {
  const triageStart = js.indexOf("/* ---- review triage mode");
  assert.ok(triageStart !== -1, "app.js lost the review triage mode block");
  const triage = js.slice(triageStart, js.indexOf('document.querySelectorAll(".filters .chip")', triageStart));
  const handler = js.slice(js.indexOf("function handleReviewKey"), js.indexOf('document.addEventListener("keydown", handleReviewKey)'));

  it("review rows are keyboard-focusable with a V/K hint; keys bind once", () => {
    const review = js.slice(js.indexOf("function renderReview"), js.indexOf("const isNeedsReview"));
    assert.ok(review.includes('tabindex="0"'), "review rows lost their roving tabindex");
    assert.ok(review.includes("data-review-row="), "review rows lost their data-review-row id");
    assert.ok(review.includes("V vets this row"), "review rows lost the V/K hint");
    assert.ok(js.includes("function handleReviewKey"), "app.js lost handleReviewKey");
    assert.ok(js.includes('document.addEventListener("keydown", handleReviewKey)'), "V/K handler never binds");
    assert.equal(js.split('document.addEventListener("keydown", handleReviewKey)').length - 1, 1, "V/K handler must bind exactly once");
    assert.ok(css.includes("tr.row:focus"), "styles lack the focused-row outline");
  });

  it("V vets and K kills the focused row only, ignoring typing contexts", () => {
    assert.ok(handler.includes("if (!state.reviewOnly) return;"), "keys must fire only in the review filter");
    assert.ok(handler.includes('key !== "v"') && handler.includes('key !== "k"'), "handler must route exactly V and K");
    assert.ok(handler.includes("focusedReviewId()"), "handler must act on the focused row");
    assert.ok(handler.includes("vetOpportunity(id)"), "V must reuse vetOpportunity");
    assert.ok(handler.includes("killOpportunity(id,"), "K must reuse killOpportunity");
    assert.ok(handler.includes('t.tagName === "INPUT"'), "keys must ignore form typing");
    assert.ok(handler.includes(".pm-inline"), "keys must ignore the open post-mortem row");
    assert.ok(handler.includes('"dialog"'), "keys must ignore the open modal");
    assert.ok(handler.includes('"#drawer"'), "keys must ignore the open drawer");
    assert.ok(handler.includes(".review-actions"), "K must anchor the inline row to the focused row");
  });

  it("keys stay token-gated through the wrappers; buttons and drawer untouched", () => {
    assert.ok(!handler.includes("vetOpportunityInner("), "V must route through the token-gated vetOpportunity, not its inner");
    assert.ok(!handler.includes("killOpportunityInner("), "K must route through the token-gated killOpportunity, not its inner");
    assert.ok(handler.includes("ev.preventDefault()"), "handled keys must not also trigger focused buttons");
    assert.ok(js.includes("data-vet="), "review Vet button lost");
    assert.ok(js.includes("data-kill="), "review Kill button lost");
    assert.ok(js.includes('id="drawer-vet"'), "drawer Vet path lost");
    assert.ok(js.includes('id="drawer-kill"'), "drawer Kill path lost");
  });

  it("each verdict PATCHes exactly its row, then advances focus to the next unreviewed", () => {
    const vetInner = js.slice(js.indexOf("async function vetOpportunityInner"), js.indexOf("async function vetAndLogStarter"));
    const doKill = js.slice(js.indexOf("const doKill = async"), js.indexOf("inlinePostMortem(killContainer"));
    for (const [name, fn] of [["vet", vetInner], ["kill", doKill]]) {
      assert.equal(fn.split("api(`/api/opportunities/${id}`").length - 1, 1, `${name} must PATCH exactly its row`);
      assert.ok(fn.includes("const orderBefore = state.reviewList.map((x) => x.id);"), `${name} must snapshot the pre-verdict order`);
      assert.ok(fn.includes("advanceReviewFocus(id, orderBefore);"), `${name} must advance focus after the verdict`);
    }
    const focus = js.slice(js.indexOf("function focusReviewRow"), js.indexOf("function advanceReviewFocus"));
    assert.ok(focus.includes("#ledger-body td"), "empty queue must focus the empty-queue line");
    assert.ok(focus.includes("cell.focus()"), "empty-queue line must take focus");
    assert.ok(focus.includes("tr.focus()"), "next row must take focus");
    const advance = js.slice(js.indexOf("function advanceReviewFocus"), js.indexOf("function handleReviewKey"));
    assert.ok(advance.includes("if (!state.reviewOnly) return;"), "advance must not steal focus outside the review filter");
  });

  it("starter tap advances focus like Vet and Kill, keeping its three writes", () => {
    const starter = js.slice(js.indexOf("async function vetAndLogStarterInner"), js.indexOf("async function killOpportunity"));
    assert.ok(starter.includes("const orderBefore = state.reviewList.map((x) => x.id);"), "starter must snapshot the pre-verdict order");
    assert.ok(starter.includes("advanceReviewFocus(id, orderBefore);"), "starter must advance focus after the verdict");
    assert.equal(starter.split("api(`/api/opportunities/${id}`").length - 1, 2, "starter must keep its two opportunity PATCHes (vet + testing)");
    assert.ok(starter.includes('api("/api/experiments"'), "starter must keep its experiment POST");
    assert.ok(starter.includes("findStarterForResume(id, starterName)"), "starter must keep its planned-starter resume");
  });

  it("nextReviewIdAfter prefers the row after the verdict, else first remaining, else null", () => {
    const start = js.indexOf("function nextReviewIdAfter");
    assert.ok(start !== -1, "app.js lost nextReviewIdAfter");
    const next = new Function("state", "orderBefore", "verdictId",
      `${js.slice(start, js.indexOf("\n}\n", start) + 3)} return nextReviewIdAfter(orderBefore, verdictId);`);
    const list = (...ids) => ({ reviewList: ids.map((id) => ({ id })) });
    assert.equal(next(list(2, 3), [1, 2, 3], 1), 2, "must advance to the row after the verdict");
    assert.equal(next(list(3), [1, 2, 3], 1), 3, "must skip rows that already left the queue");
    assert.equal(next(list(1), [1, 2, 3], 3), 1, "last-row verdict must wrap to the first remaining row");
    assert.equal(next(list(), [1], 1), null, "empty queue must report null for the empty-queue line");
    assert.equal(next(list(2), [1, 2], 9), 2, "unknown verdict id must fall back to the first remaining row");
  });

  it("no auto path: one keypress vets at most one row, never on a timer or loop", () => {
    assert.equal(triage.split("vetOpportunity(").length - 1, 1, "triage block must call vetOpportunity exactly once (the V keypress)");
    assert.equal(triage.split("killOpportunity(").length - 1, 1, "triage block must call killOpportunity exactly once (the K keypress)");
    assert.ok(!triage.includes("setInterval") && !triage.includes("setTimeout"), "triage must never vet on a timer");
    for (const bulk of ["vetAll", "autoVet", "bulkVet", "vetQueue", "vetEvery", "forEach"]) {
      assert.ok(!triage.includes(bulk), `triage block must not grow a bulk path (${bulk})`);
    }
  });
});

describe("agent pill backlog mirror + review jump (audit 2026-09-20-round4 Task 4)", () => {
  it("reviewBacklogBit renders N to review plus the oldest age (pure, live-shaped payload)", () => {
    const start = js.indexOf("const reviewBacklogBit");
    assert.ok(start !== -1, "app.js lost the reviewBacklogBit helper");
    const bit = new Function(
      `${js.slice(start, js.indexOf("\n};", start) + 3)} return reviewBacklogBit;`)();
    assert.equal(bit({ unreviewed: 11, oldest_unreviewed_age_h: 175.5 }), "11 to review · oldest 7d");
    assert.equal(bit({ unreviewed: 3, oldest_unreviewed_age_h: 5.9 }), "3 to review · oldest 5h");
    assert.equal(bit({ unreviewed: 2, oldest_unreviewed_age_h: 0.4 }), "2 to review · oldest <1h");
    assert.equal(bit({ unreviewed: 0, oldest_unreviewed_age_h: null }), "0 to review");
    assert.equal(bit({ unreviewed: 4 }), "4 to review");
    assert.equal(bit({}), "", "old backends without the count must keep today's pill");
    assert.equal(bit(null), "");
  });

  it("live pill appends the bit to text + title; dot colors and probe tooltip untouched", () => {
    const live = js.slice(js.indexOf("} else if (last) {"), js.indexOf('$("#runs-body").innerHTML'));
    assert.ok(live.includes("const backlogBit = reviewBacklogBit(state.health);"), "live pill must derive the bit from the health snapshot");
    assert.ok(live.includes('if (backlogBit) pill.title += " · " + backlogBit;'), "pill title lost the backlog bit");
    assert.ok(live.includes('if (backlogBit) $("#agent-text").textContent += " " + String.fromCharCode(183) + " " + backlogBit;'), "pill text lost the backlog bit");
    assert.ok(live.includes('pill.classList.toggle("ok", last.status === "ok")'), "pill ok-toggle must still key off run status");
    assert.ok(live.includes('pill.classList.toggle("bad", last.status === "error")'), "pill bad-toggle must still key off run status");
    assert.ok(live.includes("failing probes: "), "pill lost the failing-probes disclosure");
    assert.ok(live.indexOf("failing probes: ") < live.indexOf('pill.title += " · " + backlogBit'), "probe disclosure must stay ahead of the backlog bit");
    assert.ok(js.includes('$("#agent-text").textContent = "agent: db down";'), "db-down pill path changed");
  });

  it("cache persists the backlog keys and paints them before the live refresh lands", () => {
    const save = js.slice(js.indexOf("function saveLastGood"), js.indexOf("function paintLastGood"));
    assert.ok(save.includes("unreviewed: (typeof h.unreviewed"), "snapshot lost the unreviewed count");
    assert.ok(save.includes("oldest_unreviewed_age_h: (typeof h.oldest_unreviewed_age_h"), "snapshot lost the backlog age");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(paint.includes("reviewBacklogBit(snap.health"), "cache paint must derive the bit from the snapshot");
    assert.ok(paint.includes("(cachedBacklog ? ` · ${cachedBacklog}` : \"\")"), "cached pill text lost the backlog bit");
    const paintAt = js.indexOf("paintLastGood();");
    const refreshAt = js.indexOf("refresh().catch");
    assert.ok(paintAt !== -1 && refreshAt !== -1 && paintAt < refreshAt, "cache paint must run before the live refresh");
    const live = js.slice(js.indexOf("} else if (last) {"), js.indexOf('$("#runs-body").innerHTML'));
    assert.ok(live.includes("reviewBacklogBit(state.health)"), "live refresh must repaint the bit from live health, winning over cache");
  });

  it("served pill is a labelled jump anchor; click/Enter opens the review filter read-only", () => {
    const pill = html.match(/<div[^>]*id="agent-pill"[^>]*>/);
    assert.ok(pill, "index.html lost #agent-pill");
    assert.ok(pill[0].includes('role="button"'), "pill lost its button role");
    assert.ok(pill[0].includes('tabindex="0"'), "pill lost its keyboard focus");
    assert.ok(pill[0].includes('data-review-jump="1"'), "pill lost its review-jump anchor");
    assert.ok(css.includes('.agent-pill[role="button"]'), "styles lack the clickable-pill cursor");
    assert.ok(js.includes("function jumpToReviewQueue"), "app.js lost jumpToReviewQueue");
    const jump = js.slice(js.indexOf("function jumpToReviewQueue"), js.indexOf("/* ---- detail drawer ---- */"));
    assert.ok(jump.includes('activateTab("priority", true)'), "jump must land on the Priority tab");
    assert.ok(jump.includes('.chip[data-review="1"]'), "jump must target the review chip");
    assert.ok(jump.includes("chip.click()"), "jump must reuse the review chip handler");
    assert.ok(jump.includes('addEventListener("click", jumpToReviewQueue)'), "pill click never jumps");
    assert.ok(jump.includes('"Enter"') && jump.includes('" "'), "pill jump must work from the keyboard");
    assert.ok(!jump.includes("api(") && !jump.includes("PATCH"), "pill jump must stay read-only");
  });
});

describe("vetting path contract (audit 2026-09-20-round2 Task 1)", () => {
  // vettedNotes + cleanUnreviewed extracted from the shipped source (not
  // copied) so these cases fail if the tag contract drifts.
  function shippedVetted() {
    const cleanStart = js.indexOf("function cleanUnreviewed");
    assert.ok(cleanStart !== -1, "app.js lost cleanUnreviewed");
    const cleanEnd = js.indexOf("\n}\n", cleanStart) + 3;
    const vettedStart = js.indexOf("function vettedNotes");
    assert.ok(vettedStart !== -1, "app.js lost vettedNotes");
    const vettedEnd = js.indexOf("\n}\n", vettedStart) + 3;
    return new Function(`${js.slice(cleanStart, cleanEnd)} ${js.slice(vettedStart, vettedEnd)} return { vettedNotes, cleanUnreviewed };`)();
  }

  it("vettedNotes clears UNREVIEWED and appends today's [YYYY-MM-DD vetted] tag", () => {
    const { vettedNotes } = shippedVetted();
    const today = new Date().toISOString().slice(0, 10);
    const out = vettedNotes("Agent proposal — UNREVIEWED, scores capped until a human vets it");
    assert.ok(!out.includes("UNREVIEWED"), "vetted notes must clear UNREVIEWED");
    assert.ok(out.includes(`[${today} vetted]`), `must carry today's tag, got: ${out.slice(-80)}`);
    assert.ok(out.includes("Human vetted; cap lifted."), "must keep the human-vetted copy");
    assert.ok(out.length <= 8000, "must respect the 8000-char cap");
    assert.ok(/\[\d{4}-\d{2}-\d{2} vetted\]/.test(out), "tag must stay greppable as [YYYY-MM-DD vetted]");
  });

  it("cleanUnreviewed strips every marker shape with a single replace (audit 2026-09-20-round6 Task 3)", () => {
    const cleanStart = js.indexOf("function cleanUnreviewed");
    const src = js.slice(cleanStart, js.indexOf("\n}\n", cleanStart) + 3);
    assert.equal(src.split(".replace(").length - 1, 1, "cleanUnreviewed must be a single replace (the bare-marker pass already covers every shape)");
    const { cleanUnreviewed } = shippedVetted();
    assert.equal(cleanUnreviewed("a UNREVIEWED b"), "a b");
    assert.equal(cleanUnreviewed("a UNREVIEWED, b"), "a b");
    assert.equal(cleanUnreviewed("UNREVIEWED x UNREVIEWED"), "x");
    assert.equal(cleanUnreviewed("plain notes"), "plain notes");
    assert.equal(cleanUnreviewed(null), "");
  });

  it("vet path is the only unreviewed-to-vetted route: vettedNotes then PATCH notes", () => {
    const vetInner = js.slice(js.indexOf("async function vetOpportunityInner"), js.indexOf("async function vetAndLogStarter"));
    assert.ok(vetInner.includes("vettedNotes(o.notes)"), "vet must build notes via the shared vettedNotes helper");
    assert.ok(vetInner.includes('method: "PATCH"'), "vet must PATCH");
    assert.ok(vetInner.includes("body: JSON.stringify({ notes })"), "vet must PATCH exactly the vetted notes");
    assert.ok(!vetInner.includes("status:"), "plain Vet must keep status (only Starter flips to testing)");
    const workerJs = readFileSync(join(ROOT, "..", "worker", "src", "index.js"), "utf8");
    assert.ok(workerJs.includes("The agent PROPOSES"), "worker lost the never-vets docblock");
    assert.ok(workerJs.includes("never moves status"), "worker lost the never-moves-status guard");
    for (const bulk of ["vetAll", "autoVet", "bulkVet", "vetQueue", "vetEvery"]) {
      assert.ok(!js.includes(bulk), `dashboard must not grow a bulk vet path (${bulk})`);
    }
  });
});

describe("dashboard api timeout (audit 2026-09-20-round3 Task 3)", () => {
  function shippedApi() {
    const start = js.indexOf("const API_READ_TIMEOUT_MS");
    assert.ok(start !== -1, "app.js lost API_READ_TIMEOUT_MS");
    const apiStart = js.indexOf("async function api(", start);
    assert.ok(apiStart !== -1, "app.js lost async function api");
    const apiEnd = js.indexOf("\n}\n", apiStart) + 3;
    assert.ok(apiEnd > apiStart, "app.js api() block never closes");
    const src = js.slice(start, apiEnd);
    assert.ok(src.includes("AbortController"), "api() lost its AbortController");
    assert.ok(src.includes("Promise.race"), "api() lost its timeout race");
    return new Function("state", "fetch", "AbortController", "setTimeout", "clearTimeout",
      `${src}; return { api, apiTimeoutMs, API_READ_TIMEOUT_MS, API_WRITE_TIMEOUT_MS };`);
  }

  it("ships 15s reads / 25s writes with an override for tests", () => {
    assert.ok(js.includes("const API_READ_TIMEOUT_MS = 15000"), "reads must time out at 15s");
    assert.ok(js.includes("const API_WRITE_TIMEOUT_MS = 25000"), "writes must time out at 25s");
    assert.ok(js.includes("signal: ctrl.signal"), "api() must pass the abort signal to fetch");
    assert.ok(js.includes("clearTimeout(timer)"), "api() must clear its timeout on settle");
    assert.ok(js.includes('e.name = "TimeoutError"'), "abort must surface as a named TimeoutError");
    const factory = shippedApi();
    const { apiTimeoutMs, API_READ_TIMEOUT_MS, API_WRITE_TIMEOUT_MS } = factory({ token: "" }, async () => ({}), AbortController, setTimeout, clearTimeout);
    assert.equal(API_READ_TIMEOUT_MS, 15000);
    assert.equal(API_WRITE_TIMEOUT_MS, 25000);
    assert.equal(apiTimeoutMs({}), 15000);
    assert.equal(apiTimeoutMs({ method: "GET" }), 15000);
    assert.equal(apiTimeoutMs({ method: "PATCH" }), 25000);
    assert.equal(apiTimeoutMs({ method: "POST" }), 25000);
    assert.equal(apiTimeoutMs({ timeoutMs: 20 }), 20);
  });

  it("a hung read fails visibly within the timeout instead of hanging the tap", async () => {
    const factory = shippedApi();
    const neverFetch = () => new Promise(() => {});
    const { api } = factory({ token: "" }, neverFetch, AbortController, setTimeout, clearTimeout);
    const t0 = Date.now();
    await assert.rejects(api("/api/health", { timeoutMs: 20 }), /timed out/, "hung read must reject with a timeout");
    assert.ok(Date.now() - t0 < 2000, "hung read must fail within the timeout, not hang");
    try {
      await api("/api/health", { timeoutMs: 20 });
      assert.fail("hung read must reject");
    } catch (e) {
      assert.equal(e.name, "TimeoutError");
    }
  });

  it("a hung Vet PATCH fails visibly within the timeout, like the read path", async () => {
    const factory = shippedApi();
    const neverFetch = () => new Promise(() => {});
    const { api } = factory({ token: "secret" }, neverFetch, AbortController, setTimeout, clearTimeout);
    const t0 = Date.now();
    await assert.rejects(
      api("/api/opportunities/1", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ notes: "x" }), timeoutMs: 20 }),
      /timed out/,
      "hung Vet PATCH must reject with a timeout"
    );
    assert.ok(Date.now() - t0 < 2000, "hung Vet PATCH must fail within the timeout, not hang");
  });

  it("fast paths still resolve, keep auth, and keep the HTTP error contract", async () => {
    const factory = shippedApi();
    const seen = [];
    const okFetch = async (path, init) => {
      seen.push([path, init]);
      return { ok: true, json: async () => ({ ok: true }) };
    };
    const { api } = factory({ token: "secret" }, okFetch, AbortController, setTimeout, clearTimeout);
    const read = await api("/api/health");
    assert.deepEqual(read, { ok: true });
    assert.equal(seen[0][1].headers.authorization, "Bearer secret");
    assert.ok(seen[0][1].signal, "fast read must still pass an abort signal");
    assert.ok(!("timeoutMs" in (seen[0][1] || {})), "timeout override must not leak into fetch init");
    const write = await api("/api/opportunities/1", { method: "PATCH", body: "{}" });
    assert.deepEqual(write, { ok: true });
    const badFetch = async () => ({ ok: false, status: 400, json: async () => ({ error: "bad range" }) });
    const { api: badApi } = factory({ token: "" }, badFetch, AbortController, setTimeout, clearTimeout);
    await assert.rejects(badApi("/api/opportunities/1", { method: "PATCH" }), /bad range/, "HTTP errors must keep their body message");
  });

  it("timeouts land in the existing toast + banner paths (no new failure UI)", () => {
    const vetInner = js.slice(js.indexOf("async function vetOpportunityInner"), js.indexOf("async function vetAndLogStarter"));
    assert.ok(vetInner.includes("toast(`Vet failed:"), "Vet timeout must reuse the Vet failed toast");
    assert.ok(js.includes("toast(`Drop failed:"), "Drop timeout must reuse the Drop failed toast");
    assert.ok(js.includes("toast(`Start failed:"), "Start timeout must reuse the Start failed toast");
    assert.ok(js.includes("toast(`Close failed:"), "Win/Lose timeout must reuse the Close failed toast");
    const targets = js.slice(js.indexOf("async function refreshTargets"), js.indexOf("paintLastGood();"));
    assert.ok(targets.includes("state.apiFailures.push(\"/api/opportunities\")"), "hung reads must reuse the apiFailures banner path");
    assert.ok(targets.includes("state.apiFailures.push(\"/api/health\")"), "hung health must reuse the apiFailures banner path");
    assert.ok(js.includes("function renderApiErrors"), "banner renderer lost");
  });
});

describe("review detail prefetch (audit 2026-09-20-round3 Task 1)", () => {
  // Cache helpers + nextReviewId extracted from the shipped source (not
  // copied) so these cases fail if the contract drifts. prefetchReviewDetail
  // stays out: it closes over api(), covered by static guards below.
  function shippedDetailCache() {
    const start = js.indexOf("const DETAIL_CACHE_TTL_MS");
    assert.ok(start !== -1, "app.js lost DETAIL_CACHE_TTL_MS");
    const end = js.indexOf("function prefetchReviewDetail", start);
    assert.ok(end !== -1 && end > start, "app.js lost the detail-cache block boundary");
    return new Function("state", "Date", "Map",
      `${js.slice(start, end)}; return { detailCache, getCachedDetailNotes, setCachedDetailNotes, invalidateDetailCache, nextReviewId, DETAIL_CACHE_TTL_MS };`);
  }

  it("cache serves fresh notes and evicts past the 5-min TTL", () => {
    const factory = shippedDetailCache();
    const api = factory({ reviewList: [] }, Date, Map);
    assert.equal(api.DETAIL_CACHE_TTL_MS, 5 * 60 * 1000, "TTL must be 5 min");
    assert.equal(api.getCachedDetailNotes(7, 1000), null, "miss must read null");
    api.setCachedDetailNotes(7, "full notes", 1000);
    assert.equal(api.getCachedDetailNotes(7, 1000 + 60 * 1000), "full notes", "fresh hit must serve notes");
    assert.equal(api.getCachedDetailNotes(7, 1000 + 6 * 60 * 1000), null, "stale hit must read null");
    assert.equal(api.detailCache.has(7), false, "stale read must evict the entry");
  });

  it("invalidation drops one id or the whole cache", () => {
    const factory = shippedDetailCache();
    const api = factory({ reviewList: [] }, Date, Map);
    api.setCachedDetailNotes(1, "a", 1000);
    api.setCachedDetailNotes(2, "b", 1000);
    api.invalidateDetailCache(1);
    assert.equal(api.getCachedDetailNotes(1, 1000), null, "single-id invalidate must drop that row");
    assert.equal(api.getCachedDetailNotes(2, 1000), "b", "single-id invalidate must keep the rest");
    api.invalidateDetailCache();
    assert.equal(api.getCachedDetailNotes(2, 1000), null, "bare invalidate must clear everything");
  });

  it("nextReviewId walks the queue in order, null at the end or off-queue", () => {
    const factory = shippedDetailCache();
    const api = factory({ reviewList: [{ id: 11 }, { id: 12 }, { id: 13 }] }, Date, Map);
    assert.equal(api.nextReviewId(11), 12);
    assert.equal(api.nextReviewId(12), 13);
    assert.equal(api.nextReviewId(13), null, "last row has no N+1");
    assert.equal(api.nextReviewId(99), null, "off-queue id has no N+1");
    const empty = factory({ reviewList: [] }, Date, Map);
    assert.equal(empty.nextReviewId(11), null, "empty queue has no N+1");
  });

  it("verdicting row N prefetches N+1 and reuses the cache on a hit", () => {
    const fetchSlice = js.slice(js.indexOf("async function fetchDetailForWrite"), js.indexOf("async function vetOpportunity("));
    assert.ok(fetchSlice.includes("prefetchReviewDetail(nextReviewId(id))"), "verdicting N must warm N+1");
    assert.ok(!fetchSlice.includes("await prefetchReviewDetail"), "prefetch must stay fire-and-forget, never awaited");
    const cacheAt = fetchSlice.indexOf("getCachedDetailNotes(id)");
    const apiAt = fetchSlice.indexOf("api(`/api/opportunities/${id}`)");
    assert.ok(cacheAt !== -1 && apiAt !== -1 && cacheAt < apiAt, "cache must be checked before the detail fetch");
    assert.ok(fetchSlice.includes("setCachedDetailNotes(id, o.notes)"), "a fetched detail must warm the cache");
    assert.ok(fetchSlice.includes("if (!state.token)"), "token gate must stay ahead of the cache read");
    assert.ok(fetchSlice.indexOf("if (!state.token)") < cacheAt, "token gate must stay ahead of the cache read");
  });

  it("focusing row N prefetches N+1", () => {
    const focusSlice = js.slice(js.indexOf("function focusReviewRow"), js.indexOf("function advanceReviewFocus"));
    assert.ok(focusSlice.includes("prefetchReviewDetail(nextReviewId(id))"), "focusing N must warm N+1");
    assert.ok(!focusSlice.includes("await prefetchReviewDetail"), "focus prefetch must stay fire-and-forget");
  });

  it("prefetch skips cached rows and fails silent (the verdict fetch owns the toast)", () => {
    const preStart = js.indexOf("function prefetchReviewDetail");
    const preSlice = js.slice(preStart, js.indexOf("// Detail-before-write (F2)", preStart));
    assert.ok(preSlice.includes("if (id === null || id === undefined) return;"), "prefetch must no-op at the queue end");
    assert.ok(preSlice.includes("if (getCachedDetailNotes(id) !== null) return;"), "prefetch must skip fresh rows");
    assert.ok(preSlice.includes(".catch(() => {})"), "prefetch failures must stay silent");
    assert.ok(!preSlice.includes("toast("), "prefetch must never toast");
  });

  it("a refresh invalidates the cache so verdicts never write from replaced rows", () => {
    const targets = js.slice(js.indexOf("async function refreshTargets"), js.indexOf("paintLastGood();"));
    assert.ok(targets.includes("invalidateDetailCache()"), "opportunities refresh must drop the detail cache");
  });

  it("a failed PATCH keeps the row visible with the existing toast (no silent drop)", () => {
    const vetInner = js.slice(js.indexOf("async function vetOpportunityInner"), js.indexOf("async function vetAndLogStarter"));
    assert.ok(vetInner.includes("toast(`Vet failed:"), "Vet failure must keep its toast");
    assert.ok(!vetInner.includes("invalidateDetailCache"), "failed Vet must not drop the cache (retry reuses it)");
    assert.ok(js.includes("toast(`Drop failed:"), "Drop failure must keep its toast");
    assert.ok(js.includes("toast(`Starter failed:"), "Starter failure must keep its toast");
  });
});

describe("stale running badge (audit 2026-09-20-round3 Task 2)", () => {
  // isStaleRunning extracted from the shipped source (not copied) so these
  // cases fail if the 30-min contract drifts.
  function shippedStale() {
    const start = js.indexOf("const STALE_RUN_MINUTES");
    assert.ok(start !== -1, "app.js lost STALE_RUN_MINUTES");
    const end = js.indexOf("function renderRuns", start);
    assert.ok(end !== -1 && end > start, "app.js lost the stale-run block boundary");
    return new Function("Date",
      `${js.slice(start, end)}; return { isStaleRunning, STALE_RUN_MINUTES };`)(Date);
  }

  it("flags running rows older than 30 min, nothing else", () => {
    const { isStaleRunning, STALE_RUN_MINUTES } = shippedStale();
    assert.equal(STALE_RUN_MINUTES, 30, "window must be 30 min");
    const now = Date.parse("2026-09-21T12:00:00Z");
    const agoMin = (m) => new Date(now - m * 60000).toISOString();
    assert.equal(isStaleRunning({ status: "running", started_at: agoMin(31) }, now), true, "31-min running must badge");
    assert.equal(isStaleRunning({ status: "running", started_at: agoMin(5) }, now), false, "fresh running must stay clean");
    assert.equal(isStaleRunning({ status: "running", started_at: agoMin(30) }, now), false, "exactly 30 min is not older than 30 min");
    assert.equal(isStaleRunning({ status: "ok", started_at: agoMin(5000) }, now), false, "finished rows never badge");
    assert.equal(isStaleRunning({ status: "error", started_at: agoMin(5000) }, now), false, "error rows never badge");
    assert.equal(isStaleRunning({ status: "running", started_at: "" }, now), false, "missing started_at never badges");
    assert.equal(isStaleRunning({ status: "running", started_at: "not-a-date" }, now), false, "unparseable started_at never badges");
    assert.equal(isStaleRunning(null, now), false, "null row never badges");
  });

  it("window mirrors the worker reaper", () => {
    const workerJs = readFileSync(join(ROOT, "..", "worker", "src", "index.js"), "utf8");
    assert.ok(workerJs.includes("const STUCK_RUN_MINUTES = 30"), "worker reaper window changed — mirror it in STALE_RUN_MINUTES");
  });

  it("renderRuns badges stale rows read-only with the existing pill styles", () => {
    const runsSlice = js.slice(js.indexOf("function renderRuns"), js.indexOf("function jumpToReviewQueue"));
    assert.ok(runsSlice.includes("isStaleRunning(r)"), "log must call the stale helper per row");
    assert.ok(runsSlice.includes(">stale?</span>"), "log lost the 'stale?' copy");
    assert.ok(runsSlice.includes("st-paused"), "badge must reuse an existing pill style (no new CSS)");
    assert.ok(runsSlice.includes("30-min reaper window"), "badge must explain itself in its title");
    assert.ok(runsSlice.includes('<span class="pill st-testing">running</span>'), "fresh running must render exactly as today");
    assert.ok(!runsSlice.includes('method: "PATCH"') && !runsSlice.includes("POST /run"), "badge must stay read-only (no status writes)");
  });
});

describe("retry-safe Vet-&-starter (audit 2026-09-20-round4 Task 1)", () => {
  // Shipped resume block extracted from app.js (not copied): the pure scan,
  // the state-first/one-GET resume, and the inner tap. The tap's other free
  // names arrive as stubs so the retry below runs the shipped write order.
  function shippedStarterTap() {
    const resumeStart = js.indexOf("const findPlannedStarter");
    assert.ok(resumeStart !== -1, "app.js lost findPlannedStarter");
    const resumeEnd = js.indexOf("async function killOpportunity", resumeStart);
    assert.ok(resumeEnd !== -1 && resumeEnd > resumeStart, "app.js lost the starter-tap block boundary");
    const vettedStart = js.indexOf("function cleanUnreviewed");
    assert.ok(vettedStart !== -1, "app.js lost cleanUnreviewed");
    const vettedEnd = js.indexOf("const DETAIL_CACHE_TTL_MS", vettedStart);
    assert.ok(vettedEnd !== -1 && vettedEnd > vettedStart, "app.js lost the vetted-notes block boundary");
    const moneyStart = js.indexOf("const money = ");
    assert.ok(moneyStart !== -1, "app.js lost money");
    const moneyEnd = js.indexOf("const moneyCents", moneyStart);
    assert.ok(moneyEnd !== -1 && moneyEnd > moneyStart, "app.js lost the money block boundary");
    const stepsStart = js.indexOf("const firstStepsFirstLine");
    assert.ok(stepsStart !== -1, "app.js lost firstStepsFirstLine");
    const stepsEnd = js.indexOf("function renderStartHere", stepsStart);
    assert.ok(stepsEnd !== -1 && stepsEnd > stepsStart, "app.js lost the first-steps block boundary");
    const src = js.slice(vettedStart, vettedEnd) + js.slice(moneyStart, moneyEnd) +
      js.slice(stepsStart, stepsEnd) + js.slice(resumeStart, resumeEnd);
    const statusLabel = shippedStatusLabel();
    return new Function("state", "api", "toast", "openAdminModal", "startExperiment",
      "refreshTargets", "refreshReview", "renderLedger", "Date", "statusLabel",
      `${src}; return { vetAndLogStarterInner, findPlannedStarter };`).bind(null);
  }

  // Fake server behind the tap: counts experiment POSTs, fails the status
  // flip on demand, and serves the resume GET from its own rows.
  function starterServer() {
    const server = {
      opp: { status: "researching", notes: "proposal — UNREVIEWED" },
      experiments: [], nextId: 101, posts: 0, gets: 0, failStatusPatch: true,
    };
    const api = async (path, opts = {}) => {
      const method = String(opts.method || "GET").toUpperCase();
      if (method === "PATCH" && path === "/api/opportunities/7") {
        const body = JSON.parse(opts.body);
        if (body.notes !== undefined) server.opp.notes = body.notes;
        if (body.status !== undefined) {
          if (server.failStatusPatch) throw new Error("boom");
          server.opp.status = body.status;
        }
        return { id: 7 };
      }
      if (method === "POST" && path === "/api/experiments") {
        server.posts++;
        const row = { id: server.nextId++, ...JSON.parse(opts.body) };
        server.experiments.push(row);
        return row;
      }
      if (method === "GET" && path.startsWith("/api/experiments")) {
        server.gets++;
        return { experiments: server.experiments.filter((e) => String(e.opportunity_id) === "7") };
      }
      throw new Error(`unexpected ${method} ${path}`);
    };
    return { server, api };
  }

  function starterState(experiments = []) {
    const row = { id: 7, title: "X", notes: "proposal — UNREVIEWED", one_liner: "one",
      brief_first_steps: null, est_monthly_low: 0, est_monthly_high: 100 };
    return { token: "t", reviewList: [row], opportunities: [row], experiments, reviewOnly: false };
  }

  function runTap(factory, state, api, toasts) {
    const { vetAndLogStarterInner } = factory(state, api, (m) => toasts.push(m),
      () => { throw new Error("must not open the admin modal with a token"); },
      () => {}, async () => {}, async () => {}, () => {}, Date, shippedStatusLabel());
    return vetAndLogStarterInner(7);
  }

  it("findPlannedStarter matches only the planned same-name starter for the row", () => {
    const factory = shippedStarterTap();
    const { findPlannedStarter } = factory(starterState(), async () => ({}), () => {},
      () => {}, () => {}, async () => {}, async () => {}, () => {}, Date, shippedStatusLabel());
    const exps = [
      { id: 1, opportunity_id: 7, status: "planned", name: "Starter: X" },
      { id: 2, opportunity_id: 7, status: "running", name: "Starter: X" },
      { id: 3, opportunity_id: 8, status: "planned", name: "Starter: X" },
      { id: 4, opportunity_id: 7, status: "planned", name: "Something else" },
    ];
    assert.equal(findPlannedStarter(exps, 7, "Starter: X").id, 1, "must match the planned same-name starter");
    assert.equal(findPlannedStarter(exps, 8, "Starter: X").id, 3, "must scope the match to the row");
    assert.equal(findPlannedStarter(exps, 7, "Starter: Y"), null, "a renamed starter must not match");
    assert.equal(findPlannedStarter([exps[1]], 7, "Starter: X"), null, "a running experiment must never resume");
    assert.equal(findPlannedStarter([], 7, "Starter: X"), null, "an empty list must read null");
    assert.equal(findPlannedStarter(null, 7, "Starter: X"), null, "an unloaded list must read null");
  });

  it("a failed status PATCH retries into exactly one starter and the row reaches testing", async () => {
    const { server, api } = starterServer();
    const toasts = [];
    const factory = shippedStarterTap();
    await runTap(factory, starterState(), api, toasts);
    assert.equal(server.posts, 1, "first tap must POST one starter");
    assert.equal(server.experiments.length, 1, "first tap must leave one planned starter behind");
    assert.equal(server.opp.status, "researching", "failed status PATCH must not flip the row");
    assert.ok(toasts.some((m) => String(m).startsWith("Starter failed:")), "failed tap must keep its toast");
    server.failStatusPatch = false;
    await runTap(factory, starterState(), api, toasts);
    assert.equal(server.posts, 1, "retry must resume, not POST a second starter");
    assert.equal(server.experiments.length, 1, "retry must leave exactly one planned starter");
    assert.equal(server.opp.status, "testing", "retry must still reach testing");
    assert.ok(server.gets >= 1, "resume must consult the server when state misses");
    assert.ok(toasts.some((m) => String(m).includes("Starter logged, moved to Trying now.")), "retry must keep the success toast");
  });

  it("a state-visible starter resumes with no GET and no POST", async () => {
    const { server, api } = starterServer();
    server.failStatusPatch = false;
    const toasts = [];
    const state = starterState([{ id: 55, opportunity_id: 7, status: "planned", name: "Starter: X" }]);
    await runTap(shippedStarterTap(), state, api, toasts);
    assert.equal(server.posts, 0, "state hit must skip the POST");
    assert.equal(server.gets, 0, "state hit must skip the GET");
    assert.equal(server.opp.status, "testing", "resume must still reach testing");
    assert.ok(toasts.some((m) => String(m).includes("Starter logged, moved to Trying now.")), "resume must keep the success toast");
  });

  it("the tap consults the resume helper before the POST and still flips to testing after", () => {
    const inner = js.slice(js.indexOf("async function vetAndLogStarterInner"), js.indexOf("async function killOpportunity"));
    const resumeAt = inner.indexOf("findStarterForResume(id, starterName)");
    const postAt = inner.indexOf('api("/api/experiments",');
    const flipAt = inner.indexOf('JSON.stringify({ status: "testing" })');
    assert.ok(resumeAt !== -1, "tap must consult findStarterForResume");
    assert.ok(postAt !== -1 && flipAt !== -1, "tap lost its POST or its testing flip");
    assert.ok(resumeAt < postAt, "resume check must precede the POST");
    assert.ok(postAt < flipAt, "status flip must stay after the experiment write");
    assert.ok(inner.includes("resumed ||"), "a found starter must skip the POST");
  });

  // testingIdleBadge extracted from the shipped source (not copied) so these
  // cases fail if the stuck-mid-handoff contract drifts.
  function shippedIdleBadge() {
    const start = js.indexOf("const testingIdleBadge");
    assert.ok(start !== -1, "app.js lost testingIdleBadge");
    const end = js.indexOf("const noBriefBadge", start);
    assert.ok(end !== -1 && end > start, "app.js lost the idle-badge block boundary");
    const statusLabel = shippedStatusLabel();
    const esc = (s) => String(s ?? "");
    return (st) => new Function("state", "esc", "statusLabel", `${js.slice(start, end)}; return testingIdleBadge;`)(st, esc, statusLabel);
  }

  it("testing badge renders for testing-with-only-planned and nowhere else", () => {
    const badge = shippedIdleBadge();
    const planned = [{ opportunity_id: 7, status: "planned" }];
    const withRunning = [...planned, { opportunity_id: 7, status: "running" }];
    const testing = { id: 7, status: "testing", experiment_count: 1 };
    const html = badge({ experiments: planned })(testing);
    assert.ok(html.includes("nothing running"), "testing-with-only-planned must badge");
    assert.ok(html.includes("warn-badge"), "badge must reuse the existing warn-badge style (no new CSS)");
    assert.equal(badge({ experiments: withRunning })(testing), "", "a running experiment must clear the badge");
    assert.equal(badge({ experiments: [] })(testing), "", "zero experiments is testingBadge's case, not this one");
    assert.equal(badge({ experiments: [{ opportunity_id: 9, status: "planned" }] })(testing), "", "another row's experiments must not badge this row");
    assert.equal(badge({ experiments: planned })({ id: 7, status: "researching" }), "", "non-testing rows never badge");
    assert.equal(badge({})(testing), "", "an unloaded list is unknown, not stuck");
    assert.equal(badge({ experiments: planned })(null), "", "a null row never badges");
  });

  it("ledger renders the idle badge beside testingBadge", () => {
    const ledger = js.slice(js.indexOf("function renderLedger"), js.indexOf("const reviewDecisionLine"));
    assert.ok(ledger.includes("${testingBadge(o)}${testingIdleBadge(o)}"), "ledger row must render the idle badge beside testingBadge");
  });
});

describe("guarded drawer skills parse (audit 2026-09-20-round4 Task 3)", () => {
  // parseSkillsList extracted from the shipped source (not copied) so these
  // cases fail if the parse-or-empty contract drifts.
  function shippedSkillsParse() {
    const start = js.indexOf("const parseSkillsList");
    assert.ok(start !== -1, "app.js lost parseSkillsList");
    const end = js.indexOf("async function openDrawer", start);
    assert.ok(end !== -1 && end > start, "app.js lost the skills-parse block boundary");
    return new Function(`${js.slice(start, end)}; return parseSkillsList;`)();
  }

  it("parses lists, empties everything else (never throws)", () => {
    const parseSkillsList = shippedSkillsParse();
    assert.deepEqual(parseSkillsList('["python","ads"]'), ["python", "ads"], "valid skills must parse unchanged");
    assert.deepEqual(parseSkillsList("not json"), [], "malformed JSON must read empty");
    assert.deepEqual(parseSkillsList("{oops"), [], "truncated JSON must read empty");
    assert.deepEqual(parseSkillsList('"just a string"'), [], "non-list JSON must read empty");
    assert.deepEqual(parseSkillsList("null"), [], "null JSON must read empty");
    assert.deepEqual(parseSkillsList(undefined), [], "missing skills must read empty");
    assert.deepEqual(parseSkillsList(""), [], "empty skills must read empty");
  });

  it("drawer renders skills through the guard with the — fallback, no unguarded parse left", () => {
    const drawer = js.slice(js.indexOf("async function openDrawer"), js.indexOf("function closeDrawer"));
    assert.ok(drawer.includes("parseSkillsList(o.skills_needed).join(\", \")"), "drawer must render skills through parseSkillsList");
    assert.ok(drawer.includes('|| "—"'), "malformed skills must render —");
    assert.ok(!drawer.includes("JSON.parse(o.skills_needed"), "drawer must keep no unguarded skills parse");
    assert.ok(!js.includes("JSON.parse(o.skills_needed"), "no shipped path may parse skills unguarded");
  });
});

describe("review queue load-failure row (audit 2026-09-20-round5 Task 1)", () => {
  // renderReview extracted from the shipped source (not copied) with stubbed
  // sinks, so these cases fail if the empty branch prints the wrong row.
  function shippedRenderReview() {
    const start = js.indexOf("function renderReview");
    assert.ok(start !== -1, "app.js lost renderReview");
    const end = js.indexOf("// Review queue derivation", start);
    assert.ok(end !== -1 && end > start, "app.js lost the renderReview block boundary");
    return new Function("state", "$", "document", "esc", "money", "meter", "statusPill",
      "noBriefBadge", "isZeroSpend", "reviewDecisionLine", "reviewBriefLine",
      "vetOpportunity", "vetAndLogStarter", "killOpportunity",
      `${js.slice(start, end)}; return renderReview;`);
  }

  function renderReviewHtml(reviewList, apiFailures) {
    const factory = shippedRenderReview();
    const els = {};
    const $ = (sel) => (els[sel] ??= { innerHTML: "", textContent: "", addEventListener() {} });
    const noop = () => "";
    const renderReview = factory(
      { reviewList, zeroOnly: false, apiFailures },
      $, { querySelectorAll: () => [] },
      noop, noop, noop, noop, noop, () => true, noop, noop,
      () => {}, () => {}, () => {});
    renderReview();
    return els["#ledger-body"].innerHTML;
  }

  it("a failed opps fetch renders the failure row, never the all-clear", () => {
    const html = renderReviewHtml([], ["/api/opportunities"]);
    assert.ok(html.includes("Could not load the review queue"), `failure row missing, got: ${html}`);
    assert.ok(html.includes("see the banner above and retry"), "failure row must reuse the ledger retry copy");
    assert.ok(!html.includes("Review queue empty"), "an outage must never print the all-clear");
  });

  it("a healthy empty queue still prints the all-clear", () => {
    const html = renderReviewHtml([], []);
    assert.ok(html.includes("Review queue empty. Every proposal has been vetted or dropped."), `all-clear missing, got: ${html}`);
    assert.ok(!html.includes("Could not load"), "a healthy queue must not print a failure row");
  });

  it("an unrelated failure keeps the all-clear (the branch keys off opps only)", () => {
    const html = renderReviewHtml([], ["/api/runs"]);
    assert.ok(html.includes("Review queue empty"), "an unrelated outage must not fail the review queue");
    assert.ok(!html.includes("Could not load"), "an unrelated outage must not print the opps failure row");
  });
});

describe("cached-strip verdict before the list loads (audit 2026-09-20-round5 Task 2)", () => {
  // fetchDetailForWrite extracted from the shipped source (not copied) with
  // stubbed transport, so these cases fail if the cold-boot tap stays
  // silent or burns a GET.
  function shippedFetchDetail() {
    const start = js.indexOf("async function fetchDetailForWrite");
    assert.ok(start !== -1, "app.js lost fetchDetailForWrite");
    const end = js.indexOf("async function vetOpportunity(", start);
    assert.ok(end !== -1 && end > start, "app.js lost the fetchDetailForWrite block boundary");
    return new Function("state", "api", "toast", "openAdminModal", "prefetchReviewDetail",
      "nextReviewId", "getCachedDetailNotes", "setCachedDetailNotes",
      `${js.slice(start, end)}; return fetchDetailForWrite;`);
  }

  function runFetchDetail(state, { detail = null, cached = null } = {}) {
    const calls = [];
    const toasts = [];
    const modals = [];
    const factory = shippedFetchDetail();
    const fetchDetailForWrite = factory(
      state,
      async (path) => { calls.push(path); return detail; },
      (m) => toasts.push(m),
      (m) => modals.push(m),
      () => {},
      () => null,
      () => cached,
      () => {});
    return { fetchDetailForWrite, calls, toasts, modals };
  }

  it("an unloaded row toasts and returns before any GET", async () => {
    const { fetchDetailForWrite, calls, toasts } = runFetchDetail(
      { token: "t", reviewList: [], opportunities: [] });
    const out = await fetchDetailForWrite(7, "Vet");
    assert.equal(out, null, "an unloaded row must still return null");
    assert.deepEqual(toasts, ["List still loading — try again in a moment."], "an unloaded tap must toast, not vanish");
    assert.equal(calls.length, 0, "an unloaded tap must not burn a detail GET");
  });

  it("the token gate stays first: no toast, no GET without a token", async () => {
    const { fetchDetailForWrite, calls, toasts, modals } = runFetchDetail(
      { token: "", reviewList: [], opportunities: [] });
    const out = await fetchDetailForWrite(7, "Vet");
    assert.equal(out, null, "a tokenless tap must still return null");
    assert.deepEqual(modals, ["Enter the admin token first."], "a tokenless tap must open the admin modal");
    assert.equal(toasts.length, 0, "the token gate must stay ahead of the loading toast");
    assert.equal(calls.length, 0, "the token gate must stay ahead of the detail GET");
  });

  it("loaded lists behave exactly as today: one GET on a miss, none on a cache hit", async () => {
    const row = { id: 7 };
    const miss = runFetchDetail(
      { token: "t", reviewList: [row], opportunities: [row] },
      { detail: { opportunity: { notes: "full notes" } } });
    const out = await miss.fetchDetailForWrite(7, "Vet");
    assert.equal(out, row, "a loaded row must resolve");
    assert.equal(row.notes, "full notes", "a loaded miss must stash the fetched notes");
    assert.deepEqual(miss.calls, ["/api/opportunities/7"], "a loaded miss must cost exactly one detail GET");
    assert.equal(miss.toasts.length, 0, "a loaded row must not toast");
    const row2 = { id: 7 };
    const hit = runFetchDetail(
      { token: "t", reviewList: [row2], opportunities: [row2] },
      { cached: "cached notes" });
    const out2 = await hit.fetchDetailForWrite(7, "Kill");
    assert.equal(out2, row2, "a cached row must resolve");
    assert.equal(row2.notes, "cached notes", "a cache hit must stash the cached notes");
    assert.equal(hit.calls.length, 0, "a cache hit must cost zero GETs");
    assert.equal(hit.toasts.length, 0, "a cache hit must not toast");
  });

  it("the guard precedes the detail GET in the shipped order", () => {
    const helper = js.slice(js.indexOf("async function fetchDetailForWrite"), js.indexOf("async function vetOpportunity("));
    const guardAt = helper.indexOf("List still loading — try again in a moment.");
    const getAt = helper.indexOf("api(`/api/opportunities/${id}`)");
    assert.ok(guardAt !== -1, "helper lost the still-loading toast");
    assert.ok(getAt !== -1, "helper lost its detail GET");
    assert.ok(guardAt < getAt, "the still-loading guard must precede the detail GET");
    assert.ok(helper.indexOf("if (!state.token)") < guardAt, "the token gate must stay ahead of the still-loading guard");
  });
});

describe("decisions unknown on experiments outage (audit 2026-09-20-round5 Task 3)", () => {
  // renderExperiments extracted from the shipped source (not copied) with the
  // real fallback/nudge helpers and stubbed sinks, so these cases fail if a
  // failed fetch fabricates a 0 or fires the nudge.
  function shippedRenderExperiments() {
    const start = js.indexOf("function renderExperiments");
    assert.ok(start !== -1, "app.js lost renderExperiments");
    const end = js.indexOf("/* ---- research log ---- */", start);
    assert.ok(end !== -1 && end > start, "app.js lost the renderExperiments block boundary");
    const fbStart = js.indexOf("const fallbackDecisions");
    assert.ok(fbStart !== -1, "app.js lost the fallbackDecisions helper");
    const fallbackDecisions = new Function(
      `${js.slice(fbStart, js.indexOf("\n};", fbStart) + 3)} return fallbackDecisions;`)();
    const stStart = js.indexOf("const stalestOpenExp");
    assert.ok(stStart !== -1, "app.js lost stalestOpenExp");
    const stalestOpenExp = new Function(
      `${js.slice(stStart, js.indexOf("\n};", stStart) + 3)} return stalestOpenExp;`)();
    const moneyStart = js.indexOf("const moneyCents");
    assert.ok(moneyStart !== -1, "app.js lost moneyCents");
    const moneyCents = new Function(
      `${js.slice(moneyStart, js.indexOf("\n", moneyStart))}; return moneyCents;`)();
    const statusLabel = shippedStatusLabel();
    const colsStart = js.indexOf("const EXP_COLS");
    assert.ok(colsStart !== -1, "app.js lost EXP_COLS");
    const EXP_COLS = new Function("statusLabel",
      `${js.slice(colsStart, js.indexOf("\n", colsStart))}; return EXP_COLS;`)(statusLabel);
    const renderExperiments = new Function("state", "$", "document", "esc", "moneyCents",
      "fallbackDecisions", "stalestOpenExp", "focusNudgeCard", "startExperiment",
      "statusPill", "statusLabel", "ageChip", "runningMismatchBadge", "EXP_COLS",
      `${js.slice(start, end)}; return renderExperiments;`);
    return { renderExperiments, moneyCents, fallbackDecisions, stalestOpenExp, EXP_COLS, statusLabel };
  }

  function renderExpSummary(state) {
    const shipped = shippedRenderExperiments();
    const els = {};
    const $ = (sel) => (els[sel] ??= { innerHTML: "", textContent: "", addEventListener() {} });
    const noop = () => "";
    const renderExperiments = shipped.renderExperiments(
      state, $, { querySelectorAll: () => [] }, (s) => String(s ?? ""),
      shipped.moneyCents, shipped.fallbackDecisions, shipped.stalestOpenExp,
      () => {}, () => {}, noop, shipped.statusLabel, noop, noop, shipped.EXP_COLS);
    renderExperiments();
    return els["#exp-summary"].textContent + els["#exp-summary"].innerHTML;
  }

  it("decisions-probe-null plus a failed fetch prints no 0 and no nudge", () => {
    // A scoped refresh can leave a stale non-empty list behind alongside the
    // failure flag — the old fallback counted that 0 and fired the nudge.
    const summary = renderExpSummary({
      experiments: [{ id: 1, status: "planned", days_in_status: 9, name: "Stale", target: "" }],
      health: { vetted_last_7d: 2 },
      apiFailures: ["/api/experiments"],
    });
    assert.ok(!summary.includes("decisions this week"), `a failed fetch must not print a decisions count, got: ${summary}`);
    assert.ok(!summary.includes("Nudge:"), `a failed fetch must not fire the stall nudge, got: ${summary}`);
  });

  it("probe-null with a loaded list still falls back to the list count", () => {
    const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
    const summary = renderExpSummary({
      experiments: [{ id: 1, status: "won", ended_at: daysAgo(2), days_in_status: 2, name: "W", target: "" }],
      health: { vetted_last_7d: 2 },
      apiFailures: [],
    });
    assert.ok(summary.includes("1 decisions this week"), `a loaded list must still feed the week line, got: ${summary}`);
  });

  it("health wins whenever present, even on a failed fetch", () => {
    const summary = renderExpSummary({
      experiments: [],
      health: { decisions_last_7d: 3, vetted_last_7d: 1 },
      apiFailures: ["/api/experiments"],
    });
    assert.ok(summary.includes("3 decisions this week"), `health must win over the outage, got: ${summary}`);
  });

  it("the week line and the nudge keep their null guards", () => {
    assert.ok(js.includes("if (decisions !== null && vetted !== null)"), "the week line must stay null-guarded");
    assert.ok(js.includes("const nudge = (decisions === 0)"), "the nudge must stay gated on a counted 0, never null");
  });
});

describe("manual triage through timed api (audit 2026-09-20-round3 Task 2; same-origin 2026-10-16)", () => {
  // Shipped btn-run handler extracted from app.js (not copied) with stubbed
  // sinks, so these cases fail if the POST leaves the timed api() path, drops
  // the 202 reason, or moves the guards. Since 2026-10-16 it posts to the
  // same-origin /api/run?job=ideas: the browser blocked the direct worker call.
  function shippedRunHandler() {
    const start = js.indexOf('$("#btn-run").addEventListener("click"');
    assert.ok(start !== -1, "app.js lost the btn-run handler");
    const end = js.indexOf("/* ---- read-only warnings", start);
    assert.ok(end !== -1 && end > start, "app.js lost the btn-run block boundary");
    const bitStart = js.indexOf("const workerStatusBit");
    assert.ok(bitStart !== -1, "app.js lost workerStatusBit");
    const bitEnd = js.indexOf("async function collectLeadsNow", bitStart);
    return new Function("state", "$", "api", "toast", "refresh", "setTimeout",
      `${js.slice(bitStart, bitEnd)}\n${js.slice(start, end)};`);
  }

  // Shipped api() extracted for the end-to-end timeout pin (same extractor
  // shape as the timeout suite above: its helper is scoped to its own
  // describe, and every suite here owns its extractor).
  function shippedApi() {
    const start = js.indexOf("const API_READ_TIMEOUT_MS");
    assert.ok(start !== -1, "app.js lost API_READ_TIMEOUT_MS");
    const apiStart = js.indexOf("async function api(", start);
    assert.ok(apiStart !== -1, "app.js lost async function api");
    const apiEnd = js.indexOf("\n}\n", apiStart) + 3;
    assert.ok(apiEnd > apiStart, "app.js api() block never closes");
    const src = js.slice(start, apiEnd);
    assert.ok(src.includes("AbortController"), "api() lost its AbortController");
    assert.ok(src.includes("Promise.race"), "api() lost its timeout race");
    return new Function("state", "fetch", "AbortController", "setTimeout", "clearTimeout",
      `${src}; return { api, apiTimeoutMs, API_READ_TIMEOUT_MS, API_WRITE_TIMEOUT_MS };`);
  }

  function mountRunHandler({ token = "t", workerUrl = "https://worker.example", apiImpl }) {
    const calls = [];
    const toasts = [];
    const delayed = [];
    const api = async (...args) => { calls.push(args); return apiImpl(...args); };
    const btn = {
      disabled: false, textContent: "Run idea triage now", listeners: {},
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
    };
    const factory = shippedRunHandler();
    factory({ token, meta: { worker_url: workerUrl } }, () => btn, api,
      (m) => toasts.push(m), () => {}, (fn, ms) => delayed.push(ms));
    assert.ok(typeof btn.listeners.click === "function", "handler must register its click listener");
    return { btn, calls, toasts, delayed, click: () => btn.listeners.click() };
  }

  it("POSTs the same-origin ideas job through api() once and toasts the 202 reason", async () => {
    const h = mountRunHandler({ apiImpl: async () => ({ status: "accepted", job: "ideas", worker_status: 202, briefs_skipped: true, reason: "manual skips brief pass" }) });
    await h.click();
    assert.equal(h.calls.length, 1, "tap must cost exactly one POST");
    assert.equal(h.calls[0][0], "/api/run?job=ideas", "POST must go through the same-origin trigger, never the worker URL");
    assert.equal(h.calls[0][1].method, "POST", "tap must POST");
    assert.equal(h.toasts.length, 1, "tap must toast exactly once");
    assert.ok(h.toasts[0].includes("manual skips brief pass"), `toast must render the server reason, got: ${h.toasts[0]}`);
    assert.ok(h.toasts[0].includes("Watch the Research log"), "toast must point at the Research log");
    assert.deepEqual(h.delayed, [45000], "a success must schedule exactly the delayed full refresh");
    assert.equal(h.btn.disabled, false, "button must re-enable after success");
    assert.equal(h.btn.textContent, "Run idea triage now", "button label must restore after success");
  });

  it("a configured worker_url is never called cross-origin (the worker answers no CORS preflight)", async () => {
    const h = mountRunHandler({ workerUrl: "https://worker.example", apiImpl: async () => ({ status: "accepted" }) });
    await h.click();
    assert.ok(h.calls.every(([path]) => !String(path).includes("worker.example")), "the browser must never POST to the worker directly");
    const fn = js.slice(js.indexOf('$("#btn-run")'), js.indexOf("/* ---- read-only warnings"));
    assert.ok(!fn.includes("worker_url"), "the handler must not read meta.worker_url any more");
  });

  it("a 502 names the worker's own status", async () => {
    const h = mountRunHandler({ apiImpl: async () => {
      const e = new Error("unauthorized");
      e.status = 502;
      e.body = { error: "unauthorized", job: "ideas", worker_status: 401 };
      throw e;
    } });
    await h.click();
    assert.deepEqual(h.toasts, ["Research failed: unauthorized (worker answered 401)"]);
    assert.equal(h.btn.textContent, "Run idea triage now", "button label must restore after a 502");
  });

  it("a hung POST rejects within the write timeout with the button restored (no reload)", async () => {
    const factory = shippedApi();
    const neverFetch = () => new Promise(() => {});
    const { api } = factory({ token: "t" }, neverFetch, AbortController, setTimeout, clearTimeout);
    const h = mountRunHandler({ apiImpl: (path, opts) => api(path, { ...opts, timeoutMs: 20 }) });
    const t0 = Date.now();
    await h.click();
    assert.ok(Date.now() - t0 < 2000, "hung POST must fail within the timeout, not hang");
    assert.equal(h.toasts.length, 1, "hung POST must toast exactly once");
    assert.ok(h.toasts[0].startsWith("Research failed:"), `hung POST must reuse the Research failed toast, got: ${h.toasts[0]}`);
    assert.ok(/timed out/.test(h.toasts[0]), `hung POST must name the timeout, got: ${h.toasts[0]}`);
    assert.equal(h.btn.disabled, false, "button must re-enable after a timeout");
    assert.equal(h.btn.textContent, "Run idea triage now", "button label must restore after a timeout");
  });

  it("401 and tokenless paths keep their toasts; an unset worker_url no longer blocks the tap", async () => {
    const denied = mountRunHandler({ apiImpl: async () => { throw new Error("unauthorized"); } });
    await denied.click();
    assert.deepEqual(denied.toasts, ["Research failed: unauthorized"], "401 must keep its exact toast");
    assert.equal(denied.btn.disabled, false, "button must re-enable after a 401");
    assert.equal(denied.btn.textContent, "Run idea triage now", "button label must restore after a 401");
    const unconfigured = mountRunHandler({ workerUrl: "", apiImpl: async () => ({ status: "accepted", reason: "ok" }) });
    await unconfigured.click();
    assert.equal(unconfigured.calls.length, 1, "the server knows the worker, so an unset meta.worker_url must not block the POST");
    const tokenless = mountRunHandler({ token: "", apiImpl: async () => { throw new Error("must not POST without a token"); } });
    await tokenless.click();
    assert.deepEqual(tokenless.toasts, ["Enter the admin token first."], "missing token must keep its exact toast");
    assert.equal(tokenless.calls.length, 0, "missing token must not POST");
  });

  it("the handler keeps no bare fetch beside api()", () => {
    const fn = js.slice(js.indexOf('$("#btn-run")'), js.indexOf("/* ---- read-only warnings"));
    assert.ok(fn.includes('api("/api/run?job=ideas", {'), "handler must POST through api()");
    assert.ok(!fn.includes("fetch("), "handler must keep no bare fetch beside api()");
    assert.ok(fn.includes("body.reason"), "handler must read the 202 reason");
    assert.ok(fn.includes("finally"), "button restore must live in a finally");
  });
});

describe("experiment-write schema hint (audit 2026-09-20-round3 Task 3)", () => {
  // Shipped helper extracted from app.js (not copied) so these cases fail if
  // the cents match drifts or the one-liner diverges from the health banner.
  function shippedMoneyHint() {
    const start = js.indexOf("const missingMoneyColumnHint");
    assert.ok(start !== -1, "app.js lost missingMoneyColumnHint");
    const end = js.indexOf("async function vetAndLogStarter", start);
    assert.ok(end !== -1 && end > start, "app.js lost the money-hint block boundary");
    return new Function(`${js.slice(start, end)}; return missingMoneyColumnHint;`)();
  }

  it("maps exactly the two cents columns to the switch one-liner", () => {
    const hint = shippedMoneyHint();
    for (const col of ["revenue_cents", "spent_cents"]) {
      const suffix = hint(`missing column: ${col}`);
      assert.ok(suffix.includes("ALLOW_SCHEMA_MIGRATION=1"), `${col} must hint the switch, got: ${suffix}`);
      assert.ok(suffix.includes("to add missing columns"), `${col} must reuse the health one-liner, got: ${suffix}`);
    }
  });

  it("hint reuses the API's exact schema_migration one-liner", () => {
    const apiJs = readFileSync(join(ROOT, "..", "functions", "api", "[[path]].js"), "utf8");
    const m = apiJs.match(/schema_migration: "([^"]+)"/);
    assert.ok(m, "API lost its schema_migration one-liner");
    const hint = shippedMoneyHint();
    assert.ok(hint("missing column: revenue_cents").includes(m[1]), `hint must reuse the API one-liner verbatim, got: ${hint("missing column: revenue_cents")}`);
  });

  it("passes revenue_source and every other error through byte-identical", () => {
    const hint = shippedMoneyHint();
    assert.equal(hint("missing column: revenue_source"), "", "revenue_source owns a separate retry path and must never hint the cents migration");
    assert.equal(hint("request timed out after 25s"), "", "timeouts must pass through untouched");
    assert.equal(hint("HTTP 500"), "", "HTTP errors must pass through untouched");
    assert.equal(hint("boom"), "", "generic errors must pass through untouched");
    assert.equal(hint(""), "", "empty messages must pass through untouched");
    assert.equal(hint(null), "", "null messages must pass through untouched");
    assert.equal(hint(undefined), "", "missing messages must pass through untouched");
  });

  it("all five experiment-write catches hint; opportunity writes never do", () => {
    assert.equal(js.split("missingMoneyColumnHint(e.message)").length - 1, 5, "exactly the five experiment-write catches must hint (starter, Start, Lose, Win, modal save)");
    for (const [name, start, end] of [
      ["starter", "async function vetAndLogStarter", "async function killOpportunity"],
      ["start", "async function startExperiment", "async function loseExperiment"],
      ["lose", "async function loseExperiment", "async function winExperiment"],
      ["win", "async function winExperiment", "function renderExperiments"],
      ["modal save", "function openExperimentModal", '$("#btn-add-exp")'],
    ]) {
      const fn = js.slice(js.indexOf(start), js.indexOf(end));
      assert.ok(fn.includes("missingMoneyColumnHint(e.message)"), `${name} must hint on a money-column 503`);
    }
    const admin = js.slice(js.indexOf("function renderAdminZone"), js.indexOf("/* ---- modals ---- */"));
    assert.ok(!admin.includes("missingMoneyColumnHint"), "opportunity admin saves must never hint the experiment-cents migration");
  });
});

describe("inflow-paused pill mirror (audit 2026-09-20-round4 Task 2)", () => {
  it("live pill derives the paused bit from health without a new fetch", () => {
    const live = js.slice(js.indexOf("} else if (last) {"), js.indexOf('$("#runs-body").innerHTML'));
    assert.ok(live.includes("state.health.inflow_paused === true"), "live pill must derive the paused bit from the health snapshot");
    assert.ok(!live.includes('api("/api/health")'), "pill mirror must reuse the fetched health, no new fetch");
  });

  it("live pill appends inflow paused to text + title after the backlog bit", () => {
    const live = js.slice(js.indexOf("} else if (last) {"), js.indexOf('$("#runs-body").innerHTML'));
    assert.ok(live.includes('if (inflowPaused) pill.title += " · inflow paused";'), "pill title lost the paused bit");
    assert.ok(live.includes('if (inflowPaused) $("#agent-text").textContent += " " + String.fromCharCode(183) + " inflow paused";'), "pill text lost the paused bit");
    assert.ok(live.indexOf('pill.title += " · " + backlogBit') < live.indexOf('pill.title += " · inflow paused"'), "paused bit must sit next to the backlog bit");
  });

  it("old backends without the key keep today's pill", () => {
    assert.ok(js.includes("const inflowPaused = state.health && state.health.inflow_paused === true;"), "pill lost its strict-true paused guard");
  });

  it("cache persists the paused bit and paints it before the live refresh lands", () => {
    const save = js.slice(js.indexOf("function saveLastGood"), js.indexOf("function paintLastGood"));
    assert.ok(save.includes('inflow_paused: (typeof h.inflow_paused === "boolean"'), "snapshot lost the paused bit");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(paint.includes("snap.health.inflow_paused === true"), "cache paint must derive the paused bit from the snapshot");
    assert.ok(paint.includes('(cachedPaused ? " · inflow paused" : "")'), "cached pill lost the paused bit");
  });
});

describe("last-verdict pill mirror (audit 2026-09-20-round6 Task 2)", () => {
  function shippedVerdictBit() {
    const start = js.indexOf("const verdictRecencyBit");
    assert.ok(start !== -1, "app.js lost the verdictRecencyBit helper");
    return new Function(
      `${js.slice(start, js.indexOf("\n};", start) + 3)} return verdictRecencyBit;`)();
  }

  it("verdictRecencyBit renders the stall age, today, or never vetted (pure, live-shaped payload)", () => {
    const bit = shippedVerdictBit();
    const now = Date.parse("2026-09-21T12:00:00Z");
    assert.equal(bit({ last_verdict: "2026-09-13", last_vetted: "2026-09-13" }, now), "last verdict 8d ago");
    assert.equal(bit({ last_verdict: "2026-09-20" }, now), "last verdict 1d ago");
    assert.equal(bit({ last_verdict: "2026-09-21", last_vetted: null }, now), "last verdict today");
    assert.equal(bit({ last_verdict: null, last_vetted: "2026-09-10" }, now), "last verdict 11d ago", "must fall back to last_vetted");
    assert.equal(bit({ last_verdict: null, last_vetted: null }, now), "never vetted");
    assert.equal(bit({}, now), "", "old backends without the keys must keep today's pill");
    assert.equal(bit(null, now), "");
    assert.equal(bit({ last_verdict: "2026-09-13", health_probe_failures: ["last_vetted"] }, now), "", "a failed verdict probe stays unknown, never never-vetted");
    assert.equal(bit({ last_verdict: "not-a-date" }, now), "", "an unparseable date stays unknown");
  });

  it("live pill appends the verdict bit to text + title from the fetched health, no new fetch", () => {
    const live = js.slice(js.indexOf("} else if (last) {"), js.indexOf('$("#runs-body").innerHTML'));
    assert.ok(live.includes("verdictRecencyBit(state.health"), "live pill must derive the verdict bit from the health snapshot");
    assert.ok(live.includes('if (verdictBit) pill.title += " · " + verdictBit;'), "pill title lost the verdict bit");
    assert.ok(live.includes('if (verdictBit) $("#agent-text").textContent += " " + String.fromCharCode(183) + " " + verdictBit;'), "pill text lost the verdict bit");
    assert.ok(live.indexOf('pill.title += " · " + backlogBit') < live.indexOf('pill.title += " · " + verdictBit'), "verdict bit must sit next to the backlog bit");
    assert.ok(!live.includes('api("/api/health")'), "pill mirror must reuse the fetched health, no new fetch");
  });

  it("cache persists the verdict keys and paints them stale-marked before the live refresh lands", () => {
    const save = js.slice(js.indexOf("function saveLastGood"), js.indexOf("function paintLastGood"));
    assert.ok(save.includes("snap.health.last_verdict = (typeof h.last_verdict"), "snapshot lost last_verdict");
    assert.ok(save.includes("snap.health.last_vetted = (typeof h.last_vetted"), "snapshot lost last_vetted");
    assert.ok(save.includes('health_probe_failures) && h.health_probe_failures.includes("last_vetted")'), "snapshot must skip the verdict keys when the verdict probe failed");
    const paint = js.slice(js.indexOf("function paintLastGood"), js.indexOf("/* ---- boot ---- */"));
    assert.ok(paint.includes("verdictRecencyBit(snap.health"), "cache paint must derive the verdict bit from the snapshot");
    assert.ok(paint.includes("(cachedVerdict ? ` · ${cachedVerdict}` : \"\")"), "cached pill text lost the verdict bit");
    assert.ok(paint.includes("LAST_GOOD_STALE_MARK"), "cached pill lost its stale mark");
  });
});

describe("focus re-arms the focused row (audit 2026-09-20-round5 Task 1)", () => {
  // Cache + prefetch + fetchDetailForWrite + focusReviewRow extracted from the
  // shipped source (not copied) with a counted stub api, so these cases fail
  // if the post-refresh focus stops re-arming the row the next verdict needs.
  function shippedFocusHarness() {
    const cacheStart = js.indexOf("const DETAIL_CACHE_TTL_MS");
    assert.ok(cacheStart !== -1, "app.js lost DETAIL_CACHE_TTL_MS");
    const cacheEnd = js.indexOf("// Detail-before-write (F2)", cacheStart);
    assert.ok(cacheEnd !== -1 && cacheEnd > cacheStart, "app.js lost the detail-cache block boundary");
    const fetchStart = js.indexOf("async function fetchDetailForWrite");
    assert.ok(fetchStart !== -1, "app.js lost fetchDetailForWrite");
    const fetchEnd = js.indexOf("async function vetOpportunity(", fetchStart);
    assert.ok(fetchEnd !== -1 && fetchEnd > fetchStart, "app.js lost the fetchDetailForWrite block boundary");
    const focusStart = js.indexOf("function focusReviewRow");
    assert.ok(focusStart !== -1, "app.js lost focusReviewRow");
    const focusEnd = js.indexOf("function advanceReviewFocus", focusStart);
    assert.ok(focusEnd !== -1 && focusEnd > focusStart, "app.js lost the focusReviewRow block boundary");
    return new Function("state", "api", "toast", "openAdminModal", "document", "Date", "Map",
      `${js.slice(cacheStart, cacheEnd)}\n${js.slice(fetchStart, fetchEnd)}\n${js.slice(focusStart, focusEnd)}\nreturn { detailCache, getCachedDetailNotes, invalidateDetailCache, nextReviewId, fetchDetailForWrite, focusReviewRow };`);
  }

  function mount() {
    const calls = [];
    const toasts = [];
    const state = {
      token: "t",
      reviewList: [{ id: 11 }, { id: 12 }, { id: 13 }],
      opportunities: [{ id: 11 }, { id: 12 }, { id: 13 }],
    };
    const api = async (path) => {
      calls.push(path);
      return { opportunity: { notes: `notes-for-${path}` } };
    };
    const document = { querySelector: () => ({ focus() {}, tabIndex: 0 }) };
    const factory = shippedFocusHarness();
    const h = factory(state, api, (m) => toasts.push(m), () => {}, document, Date, Map);
    const flush = () => new Promise((r) => setTimeout(r, 0));
    return { state, calls, toasts, ...h, flush };
  }

  it("focus warms the focused id itself alongside N+1, never awaited", () => {
    const focusSlice = js.slice(js.indexOf("function focusReviewRow"), js.indexOf("function advanceReviewFocus"));
    assert.ok(focusSlice.includes("prefetchReviewDetail(id)"), "focusing N must re-arm N itself");
    assert.ok(focusSlice.includes("prefetchReviewDetail(nextReviewId(id))"), "focusing N must keep warming N+1");
    assert.ok(!focusSlice.includes("await prefetchReviewDetail"), "focus prefetches must stay fire-and-forget");
  });

  it("focus→verdict→focus→verdict costs zero detail GETs on the second verdict", async () => {
    const h = mount();
    h.focusReviewRow(11);
    await h.flush();
    h.calls.length = 0;
    const first = await h.fetchDetailForWrite(11, "Vet");
    assert.ok(first, "first verdict must resolve its row");
    assert.equal(h.calls.length, 0, `first verdict after focus must cost zero detail GETs, got: ${h.calls.join(",")}`);
    // Post-verdict refresh: the list rows are replaced, the reviewed row
    // leaves the queue, and the wholesale wipe drops the whole cache.
    h.state.reviewList = [{ id: 12 }, { id: 13 }];
    h.invalidateDetailCache();
    h.focusReviewRow(12);
    await h.flush();
    h.calls.length = 0;
    const second = await h.fetchDetailForWrite(12, "Vet");
    assert.ok(second, "second verdict must resolve its row");
    assert.equal(second.notes, "notes-for-/api/opportunities/12", "second verdict must write from the re-armed cache");
    assert.equal(h.calls.length, 0, `second verdict after post-refresh focus must cost zero detail GETs, got: ${h.calls.join(",")}`);
    assert.equal(h.toasts.length, 0, "cache-hit verdicts must not toast");
  });

  it("wholesale invalidation on refresh is unchanged", () => {
    const targets = js.slice(js.indexOf("async function refreshTargets"), js.indexOf("paintLastGood();"));
    assert.ok(targets.includes("if (opps) { state.opportunities = opps.opportunities || []; invalidateDetailCache(); }"), "opportunities refresh must keep its wholesale cache drop");
  });
});

describe("narrow phones hide the meter columns (audit 2026-09-20-round5 Task 4)", () => {
  it("the four thead meter columns carry meter-col; rank/title/status/score/$/mo/first-$ do not", () => {
    for (const [title, label] of [
      ["Realistic monthly revenue at modest scale", "Value"],
      ["Weeks of focused work to first dollar", "Effort"],
      ["Strength of evidence", "Conf."],
      ["Leverage of your existing stack", "Fit"],
    ]) {
      assert.ok(html.includes(`<th class="meter-col" title="${title}">${label}</th>`), `thead lost the meter-col ${label} column`);
    }
    assert.equal(html.split('class="meter-col"').length - 1, 4, "exactly the four meter headers may carry meter-col");
    for (const h of ['<th class="num">#</th>', "<th>Opportunity</th>", "<th>Status</th>",
      '<th class="num">Score</th>', '<th class="num">$/mo</th>', "<th>First $</th>"]) {
      assert.ok(html.includes(h), `thead lost a kept column: ${h}`);
    }
  });

  it("both row renders tag their four meter cells; nothing else does", () => {
    for (const field of ["value", "effort", "confidence", "fit"]) {
      assert.equal(js.split(`<td class="meter-col">\${meter(o.${field})}</td>`).length - 1, 2,
        `${field} must render in a meter-col cell in both the ledger and the review queue`);
    }
    assert.equal(js.split('<td class="meter-col">').length - 1, 8, "exactly the eight meter cells may carry meter-col");
  });

  it("the hiding rule lives under the 760px breakpoint only; desktop CSS is untouched", () => {
    const narrowAt = css.indexOf("@media (max-width: 760px)");
    assert.ok(narrowAt !== -1, "styles.css lost the 760px breakpoint");
    const rule = ".ledger .meter-col { display: none; }";
    assert.ok(css.includes(rule), "styles.css lost the meter-column hiding rule");
    assert.ok(css.indexOf(".meter-col") > narrowAt, "the hiding rule must live inside the 760px block, never on desktop");
    assert.equal(css.split(".meter-col").length - 1, 1, "exactly one meter-col rule may exist");
    assert.ok(!css.slice(0, narrowAt).includes("meter-col"), "desktop CSS must not mention meter-col");
  });

  it("the drawer keeps every meter with no meter-col hook", () => {
    const drawerStart = js.indexOf("async function openDrawer");
    assert.ok(drawerStart !== -1, "app.js lost openDrawer");
    const drawerEnd = js.indexOf("/* ---- modals ---- */", drawerStart);
    assert.ok(drawerEnd !== -1 && drawerEnd > drawerStart, "app.js lost the drawer block boundary");
    const drawer = js.slice(drawerStart, drawerEnd);
    assert.ok(drawer.includes("<dt>Value/effort/conf/fit</dt>"), "drawer lost its Value/effort/conf/fit line");
    assert.ok(!drawer.includes("meter-col"), "drawer must keep every meter visible (no meter-col hook)");
  });

  it("the new rule ships no dark-mode payload", () => {
    const narrow = css.slice(css.indexOf("@media (max-width: 760px)"));
    for (const hook of ["prefers-color-scheme", "data-theme", "toggleTheme", "setTheme", "useTheme"]) {
      assert.ok(!narrow.includes(hook), `760px block ships a dark-mode hook (${hook})`);
    }
    assert.ok(/color-scheme\s*:\s*light/.test(css), "styles.css must keep declaring color-scheme: light");
  });
});

describe("experiment modal revenue received-only (audit 2026-09-20-round7 Task 1)", () => {
  it("modal field reads as received-only with a lifetime-revenue hint", () => {
    const modal = js.slice(js.indexOf("function openExperimentModal"), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes("function openExperimentModal"), "app.js lost the openExperimentModal block boundary");
    assert.ok(modal.includes('>Revenue received ($)<input id="m-revenue"'), "revenue field must read as received-only");
    assert.ok(!modal.includes('>Revenue ($)<input id="m-revenue"'), "bare Revenue ($) label must be gone from the modal");
    assert.ok(modal.includes("Only money actually received"), "revenue field lost its received-only hint");
    assert.ok(modal.includes("counts toward lifetime revenue on save"), "revenue hint must name the lifetime-revenue effect");
  });

  it("request shapes and payload keys stay the same; the amount reads through the shared parser", () => {
    const modal = js.slice(js.indexOf("function openExperimentModal"), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes('const revenueRaw = $("#m-revenue").value.trim();'), "modal lost its revenue input read");
    assert.ok(modal.includes("revenue_cents: revenueCents,"), "modal lost its revenue payload key");
    assert.ok(modal.includes('if (revenueCents === null) return toast(moneyInputError("Revenue", revenueRaw));'), "unreadable revenue must stop the save");
  });

  it("README states the received-only rule beside the money-column docs", () => {
    const readme = readFileSync(join(ROOT, "..", "README.md"), "utf8");
    assert.ok(readme.includes("Revenue received ($)"), "README lost the received-only modal label");
    assert.ok(readme.includes("only money actually received"), "README lost the received-only rule");
  });
});

describe("experiment modal measured-spend labels (audit 2026-09-20-round8 Task 2)", () => {
  it("Precise spend carries a lifetime-spend hint and the legacy field reads as uncounted", () => {
    const modal = js.slice(js.indexOf("function openExperimentModal"), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes("function openExperimentModal"), "app.js lost the openExperimentModal block boundary");
    assert.ok(modal.includes('>Precise spend ($)<input id="m-spend"'), "measured-spend field lost its label or input id");
    assert.ok(modal.includes("Only money actually spent"), "measured-spend field lost its actually-spent hint");
    assert.ok(modal.includes("counts toward lifetime spend on save"), "measured-spend hint must name the lifetime-spend effect");
    assert.ok(modal.includes("Spent (free text, not counted)"), "legacy Spent field must read as uncounted free text");
    assert.ok(!modal.includes('>Spent<input id="m-spent"'), "bare Spent label must be gone from the modal");
  });

  it("request shapes and payload keys stay the same; the spend reads through the shared parser", () => {
    const modal = js.slice(js.indexOf("function openExperimentModal"), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes('const spendRaw = $("#m-spend").value.trim();'), "modal lost its spend input read");
    assert.ok(modal.includes("spent_cents: spentCents,"), "modal lost its spend payload key");
    assert.ok(modal.includes('if (spentCents === null) return toast(moneyInputError("Spend", spendRaw));'), "unreadable spend must stop the save");
    assert.ok(modal.includes('spent: $("#m-spent").value.trim()'), "modal lost its legacy spent payload key");
  });

  it("README states the spend rule beside the money-column docs", () => {
    const readme = readFileSync(join(ROOT, "..", "README.md"), "utf8");
    assert.ok(readme.includes("legacy `Spent` field is uncounted free text"), "README lost the uncounted-Spent rule");
    assert.ok(readme.includes("only `Precise spend ($)` counts toward lifetime spend"), "README lost the measured-spend rule");
  });

  it("drawer spend display shows the measured value or unknown (no modal-style ambiguity)", () => {
    const drawerStart = js.indexOf("async function openDrawer");
    assert.ok(drawerStart !== -1, "app.js lost openDrawer");
    const drawerEnd = js.indexOf("/* ---- modals ---- */", drawerStart);
    assert.ok(drawerEnd !== -1 && drawerEnd > drawerStart, "app.js lost the drawer block boundary");
    const drawer = js.slice(drawerStart, drawerEnd);
    assert.ok(drawer.includes("moneyCentsOrUnknown(e.spent_cents)} spent"), "drawer must keep rendering measured spent_cents");
    assert.ok(drawer.includes("moneyCentsOrUnknown(e.revenue_cents)} rev"), "drawer must keep rendering measured revenue_cents");
    assert.ok(!drawer.includes("e.spent_cents || 0"), "drawer must not coerce unknown spent to $0.00");
    assert.ok(!drawer.includes("e.revenue_cents || 0"), "drawer must not coerce unknown revenue to $0.00");
  });
});

describe("drawer unknown cents (audit 2026-09-26-round1 Task 1)", () => {
  // moneyCents + moneyCentsOrUnknown extracted from the shipped source (not
  // copied) so these cases fail if the helper drifts from the drawer line.
  function shippedMoneyHarness() {
    const start = js.indexOf("const moneyCents = ");
    assert.ok(start !== -1, "app.js lost moneyCents");
    const end = js.indexOf("const meter = ", start);
    assert.ok(end !== -1 && end > start, "app.js lost the money-helper block boundary");
    return new Function(`${js.slice(start, end)}\nreturn { moneyCents, moneyCentsOrUnknown };`)();
  }

  it("absent/null/empty/non-numeric cents render as unknown", () => {
    const h = shippedMoneyHarness();
    for (const v of [undefined, null, "", "bogus", NaN]) {
      assert.equal(h.moneyCentsOrUnknown(v), "unknown", `moneyCentsOrUnknown(${String(v)}) must be unknown`);
    }
  });

  it("real zeros stay $0.00", () => {
    const h = shippedMoneyHarness();
    assert.equal(h.moneyCentsOrUnknown(0), "$0.00");
  });

  it("positive cents render as $X.XX", () => {
    const h = shippedMoneyHarness();
    assert.equal(h.moneyCentsOrUnknown(1050), "$10.50");
    assert.equal(h.moneyCentsOrUnknown(5), "$0.05");
  });

  it("drawer experiment line uses the helper for both legs, never || 0", () => {
    const drawerStart = js.indexOf("async function openDrawer");
    assert.ok(drawerStart !== -1, "app.js lost openDrawer");
    const drawerEnd = js.indexOf("/* ---- modals ---- */", drawerStart);
    assert.ok(drawerEnd !== -1 && drawerEnd > drawerStart, "app.js lost the drawer block boundary");
    const drawer = js.slice(drawerStart, drawerEnd);
    assert.ok(drawer.includes("moneyCentsOrUnknown(e.revenue_cents)} rev"), "drawer lost the unknown-safe revenue leg");
    assert.ok(drawer.includes("moneyCentsOrUnknown(e.spent_cents)} spent"), "drawer lost the unknown-safe spent leg");
    assert.ok(!drawer.includes("e.revenue_cents || 0"), "drawer still coerces unknown revenue to $0.00");
    assert.ok(!drawer.includes("e.spent_cents || 0"), "drawer still coerces unknown spent to $0.00");
  });

  it("board cards and week line keep their existing guards (no change)", () => {
    assert.ok(js.includes("e.revenue_cents > 0 ?"), "board lost its revenue guard");
    assert.ok(js.includes('typeof state.health.revenue_last_7d === "number"'), "week line lost its revenue guard");
  });
});

describe("Vet-&-starter draft templates (audit 2026-09-26-round2 Task 2)", () => {
  const DRAFTS = [
    { file: "ZERO-SPEND-STARTER.md", slug: "digital-products-prompts", name: "Buyer-signal census: 10 prompt niches", targetInLogging: false },
    { file: "FACELESS-YOUTUBE-STARTER.md", slug: "faceless-youtube-ai", name: "Channel census: 10 faceless niches", targetInLogging: true },
    { file: "SEO-SITES-STARTER.md", slug: "ai-seo-content-sites", name: "SERP census: 10 programmatic niches", targetInLogging: true },
  ];
  const collapse = (s) => String(s).replace(/\s+/g, " ").trim();
  const section = (text, heading) => {
    const start = text.indexOf(`## ${heading}`);
    assert.ok(start !== -1, `draft lost its ## ${heading} section`);
    const next = text.indexOf("\n## ", start + 1);
    return next === -1 ? text.slice(start) : text.slice(start, next);
  };
  // Shipped template map extracted from the bundle (not copied) so drift fails.
  function shippedTemplates() {
    const start = js.indexOf("const STARTER_TEMPLATES = ");
    assert.ok(start !== -1, "app.js lost STARTER_TEMPLATES");
    const end = js.indexOf("};", start);
    assert.ok(end !== -1 && end > start, "app.js lost the template-map boundary");
    return new Function(`${js.slice(start, end + 2)}\nreturn STARTER_TEMPLATES;`)();
  }

  for (const d of DRAFTS) {
    it(`${d.slug} prefills its draft name, hypothesis, metric, and target`, () => {
      const brief = readFileSync(join(ROOT, "..", "docs", d.file), "utf8");
      assert.ok(brief.includes(d.slug), `draft lost its seed row ${d.slug}`);
      const t = shippedTemplates()[d.slug];
      assert.ok(t, `shipped templates lost the ${d.slug} row`);
      const logging = section(brief, "Logging it");
      assert.ok(logging.includes(`"${d.name}"`), "draft lost its exact experiment name");
      assert.equal(t.name, d.name, "shipped name must match the draft word-for-word");
      const hypothesis = collapse(section(brief, "Hypothesis").replace(/^## Hypothesis\s*/, ""));
      assert.ok(hypothesis.length > 0 && hypothesis.length <= 8000, `draft hypothesis must fit 8000 chars, got ${hypothesis.length}`);
      assert.equal(collapse(t.hypothesis), hypothesis, "shipped hypothesis must match the draft paragraph word-for-word");
      assert.ok(logging.includes('"passing niches (0–10)" into the metric field'), "draft lost its exact metric value");
      assert.equal(t.metric, "passing niches (0–10)", "shipped metric must match the draft");
      assert.ok(brief.includes("1+ passing niches"), "template target must come from the draft");
      if (d.targetInLogging) assert.ok(logging.includes('"1+ passing niches" into the target field'), "draft lost its exact target value");
      assert.equal(t.target, "1+ passing niches", "shipped target must match the draft's 1+ bar");
    });
  }

  it("unknown slugs keep the generic prefill", () => {
    assert.deepEqual(Object.keys(shippedTemplates()).sort(),
      ["ai-seo-content-sites", "digital-products-prompts", "faceless-youtube-ai"],
      "template map must carry exactly the three draft rows");
    const inner = js.slice(js.indexOf("async function vetAndLogStarterInner"), js.indexOf("async function killOpportunity"));
    assert.ok(inner.includes("STARTER_TEMPLATES[o.slug]"), "starter must look up the row slug");
    assert.ok(inner.includes("`Starter: ${o.title}`"), "unknown slugs lost the generic name");
    assert.ok(inner.includes('"replies; revenue"'), "unknown slugs lost the generic metric");
    assert.ok(inner.includes("First $ toward"), "unknown slugs lost the generic target");
  });

  it("templates name no $ revenue figure and fit the modal bounds", () => {
    for (const [slug, v] of Object.entries(shippedTemplates())) {
      const blob = `${v.name}\n${v.hypothesis}\n${v.metric}\n${v.target}`;
      const claim = blob.replace(/\$0/g, "").match(/\$\s*\d/);
      assert.ok(!claim, `${slug} template names a revenue figure: ${claim && claim[0]}`);
      assert.ok(v.name.length > 0 && v.name.length <= 200, `${slug} name must fit 200 chars, got ${v.name.length}`);
      assert.ok(v.hypothesis.length > 0 && v.hypothesis.length <= 8000, `${slug} hypothesis must fit 8000 chars, got ${v.hypothesis.length}`);
      assert.ok(v.metric.length > 0 && v.metric.length <= 300, `${slug} metric must fit 300 chars, got ${v.metric.length}`);
      assert.ok(v.target.length > 0 && v.target.length <= 300, `${slug} target must fit 300 chars, got ${v.target.length}`);
    }
  });
});

describe("vetted-no-experiment filter button (audit 2026-09-26-round2 Task 3)", () => {
  // renderVettedNoExp + the shared ledger row extracted from the shipped
  // source (not copied) with stubbed sinks, so these cases fail if the
  // filter renders the wrong ids or the wrong empty states.
  function shippedVettedNoExp() {
    const start = js.indexOf("function renderVettedNoExp");
    assert.ok(start !== -1, "app.js lost renderVettedNoExp");
    const end = js.indexOf("// Vetted-no-experiment list refresh", start);
    assert.ok(end !== -1 && end > start, "app.js lost the renderVettedNoExp block boundary");
    const rowStart = js.indexOf("const ledgerRowHtml");
    assert.ok(rowStart !== -1, "app.js lost ledgerRowHtml");
    const rowEnd = js.indexOf("`;", rowStart);
    assert.ok(rowEnd !== -1 && rowEnd > rowStart, "app.js lost the ledger-row boundary");
    return new Function("state", "$", "document", "esc", "money", "meter", "statusPill",
      "noBriefBadge", "isZeroSpend", "testingBadge", "testingIdleBadge", "openDrawer", "setVettedNoExpFilter",
      `${js.slice(rowStart, rowEnd + 2)}${js.slice(start, end)}; return renderVettedNoExp;`);
  }

  function renderVettedHtml(vettedNoExpList, opportunities, apiFailures) {
    const factory = shippedVettedNoExp();
    const els = {};
    const $ = (sel) => (els[sel] ??= { innerHTML: "", textContent: "", addEventListener() {} });
    const noop = () => "";
    const renderVettedNoExp = factory(
      { vettedNoExpList, opportunities, zeroOnly: false, apiFailures },
      $, { querySelectorAll: () => [] },
      (s) => String(s ?? ""), noop, noop, noop, noop, () => true, noop, noop, () => {}, () => {});
    renderVettedNoExp();
    return els["#ledger-body"].innerHTML;
  }

  const vettedRows = () => ([
    { id: 7, title: "Vetted bare", one_liner: "", category: "services", status: "researching", value: 5, effort: 5, confidence: 5, fit: 5, score: 100, est_monthly_low: 0, est_monthly_high: 0, time_to_first_dollar: "" },
    { id: 9, title: "Mention only", one_liner: "", category: "other", status: "researching", value: 5, effort: 5, confidence: 5, fit: 5, score: 50, est_monthly_low: 0, est_monthly_high: 0, time_to_first_dollar: "" },
  ]);

  it("renders the fetched ids through the shared ledger template with a Clear notice", () => {
    const html = renderVettedHtml(vettedRows(), [...vettedRows(), { id: 1, score: 1 }], []);
    assert.ok(html.includes('data-id="7"') && html.includes('data-id="9"'), `filtered rows missing, got: ${html}`);
    assert.ok(!html.includes('data-id="1"'), "rows outside the filter must not render");
    assert.ok(html.includes("Showing 2 vetted without experiments"), "notice lost the filter count");
    assert.ok(html.includes('id="vetted-noexp-clear"'), "notice lost its Clear button");
    assert.ok(html.includes("Vetted bare") && html.includes("Mention only"), "rows lost their titles");
  });

  it("empty filter prints the converted all-clear; an opps outage prints the failure row", () => {
    const clear = renderVettedHtml([], [], []);
    assert.ok(clear.includes("every vetted row has an experiment"), `all-clear missing, got: ${clear}`);
    assert.ok(!clear.includes("Could not load"), "a healthy empty filter must not print a failure row");
    const failed = renderVettedHtml([], [], ["/api/opportunities"]);
    assert.ok(failed.includes("Could not load the priority list"), `failure row missing, got: ${failed}`);
    assert.ok(failed.includes("see the banner above and retry"), "failure row must reuse the ledger retry copy");
    assert.ok(!failed.includes("every vetted row has an experiment"), "an outage must never print the all-clear");
  });

  it("the full list and the filter share one row template", () => {
    const ledger = js.slice(js.indexOf("function renderLedger"), js.indexOf("const reviewDecisionLine"));
    assert.ok(ledger.includes("ledgerRowHtml(o, i, max)"), "full list and filter must share ledgerRowHtml");
    assert.equal(js.split("const ledgerRowHtml").length - 1, 1, "the shared row template must live in exactly one place");
    assert.ok(js.includes("if (state.vettedNoExpOnly) return renderVettedNoExp();"), "ledger must branch to the filter view on the flag");
  });

  it("week-line count renders as a button that toggles the server-side filter", () => {
    const summary = js.slice(js.indexOf("function renderExperiments"), js.indexOf("/* ---- research log ---- */"));
    assert.ok(summary.includes('id="exp-vetted-noexp"'), "week line lost the filter button");
    assert.ok(summary.includes("vetted, no experiment"), "button lost the vetted-no-experiment copy");
    assert.ok(summary.includes("vettedNoExp > 0"), "button must hide at 0 like the old text count");
    assert.ok(summary.includes("setVettedNoExpFilter(!state.vettedNoExpOnly)"), "button must toggle the filter");
    const toggle = js.slice(js.indexOf("async function setVettedNoExpFilter"), js.indexOf("/* ---- experiments board ---- */"));
    assert.ok(toggle.includes('api("/api/opportunities?vetted_no_experiment=1'), "toggle must fetch the server-side filter (list rows carry no notes)");
    assert.ok(toggle.includes('activateTab("priority"'), "opening the filter must jump to the Priority tab");
  });

  it("button executes: the count shows with N>0 and hides at 0/null", () => {
    const start = js.indexOf("function renderExperiments");
    const end = js.indexOf("/* ---- research log ---- */", start);
    const fbStart = js.indexOf("const fallbackDecisions");
    const fallbackDecisions = new Function(
      `${js.slice(fbStart, js.indexOf("\n};", fbStart) + 3)} return fallbackDecisions;`)();
    const stStart = js.indexOf("const stalestOpenExp");
    const stalestOpenExp = new Function(
      `${js.slice(stStart, js.indexOf("\n};", stStart) + 3)} return stalestOpenExp;`)();
    const moneyStart = js.indexOf("const moneyCents");
    const moneyCents = new Function(
      `${js.slice(moneyStart, js.indexOf("\n", moneyStart))}; return moneyCents;`)();
    const statusLabel = shippedStatusLabel();
    const colsStart = js.indexOf("const EXP_COLS");
    const EXP_COLS = new Function("statusLabel",
      `${js.slice(colsStart, js.indexOf("\n", colsStart))}; return EXP_COLS;`)(statusLabel);
    const factory = new Function("state", "$", "document", "esc", "moneyCents",
      "fallbackDecisions", "stalestOpenExp", "focusNudgeCard", "startExperiment",
      "statusPill", "statusLabel", "ageChip", "runningMismatchBadge", "EXP_COLS",
      `${js.slice(start, end)}; return renderExperiments;`);
    const summaryHtml = (health) => {
      const els = {};
      const $ = (sel) => (els[sel] ??= { innerHTML: "", textContent: "", addEventListener() {} });
      const noop = () => "";
      factory({ experiments: [], health, apiFailures: [], vettedNoExpOnly: false },
        $, { querySelectorAll: () => [] }, (s) => String(s ?? ""),
        moneyCents, fallbackDecisions, stalestOpenExp,
        () => {}, () => {}, noop, statusLabel, noop, noop, EXP_COLS)();
      return els["#exp-summary"].textContent + els["#exp-summary"].innerHTML;
    };
    const shown = summaryHtml({ decisions_last_7d: 2, vetted_last_7d: 1, vetted_no_experiment: 3 });
    assert.ok(shown.includes('id="exp-vetted-noexp"'), `button missing at N=3, got: ${shown}`);
    assert.ok(shown.includes("3 vetted, no experiment"), "button lost its count copy");
    const zero = summaryHtml({ decisions_last_7d: 2, vetted_last_7d: 1, vetted_no_experiment: 0 });
    assert.ok(!zero.includes("exp-vetted-noexp"), `button must hide at 0, got: ${zero}`);
    const nullish = summaryHtml({ decisions_last_7d: 2, vetted_last_7d: 1 });
    assert.ok(!nullish.includes("exp-vetted-noexp"), `button must hide when the probe is null, got: ${nullish}`);
  });

  it("clearing restores the full list (chips, notice Clear, and refresh keep the flag honest)", () => {
    const chips = js.slice(js.indexOf('document.querySelectorAll(".filters .chip")'), js.indexOf("/* ---- experiments board ---- */"));
    assert.equal(chips.split("state.vettedNoExpOnly = false").length - 1, 2, "both chip branches (review + status) must clear the filter flag");
    const notice = js.slice(js.indexOf("function renderVettedNoExp"), js.indexOf("// Vetted-no-experiment list refresh"));
    assert.ok(notice.includes("setVettedNoExpFilter(false)"), "notice Clear must close the filter");
    const rt = js.slice(js.indexOf("async function refreshTargets"));
    assert.ok(rt.includes("await refreshVettedNoExpList()"), "refresh must re-fetch the filter list while it is open");
    const rf = js.slice(js.indexOf("async function refreshVettedNoExpList"), js.indexOf("const reviewDecisionLine"));
    assert.ok(rf.includes("if (!state.vettedNoExpOnly) return;"), "filter re-fetch must cost nothing while the filter is closed");
  });
});

describe("Log-experiment modal starter prefill (audit 2026-09-26-round3 Task 1)", () => {
  // Shipped prefill helper extracted from the bundle (not copied) so drift fails.
  function shippedModalPrefill() {
    const tStart = js.indexOf("const STARTER_TEMPLATES = ");
    assert.ok(tStart !== -1, "app.js lost STARTER_TEMPLATES");
    const tEnd = js.indexOf("};", tStart);
    assert.ok(tEnd !== -1 && tEnd > tStart, "app.js lost the template-map boundary");
    const pStart = js.indexOf("function modalStarterPrefill");
    assert.ok(pStart !== -1, "app.js lost modalStarterPrefill");
    const pEnd = js.indexOf("\n}\n", pStart);
    assert.ok(pEnd !== -1 && pEnd > pStart, "app.js lost the modalStarterPrefill boundary");
    return new Function(
      `${js.slice(tStart, tEnd + 2)}\n${js.slice(pStart, pEnd + 3)}\nreturn modalStarterPrefill;`)();
  }

  const DRAFTS = [
    { file: "ZERO-SPEND-STARTER.md", slug: "digital-products-prompts", name: "Buyer-signal census: 10 prompt niches" },
    { file: "FACELESS-YOUTUBE-STARTER.md", slug: "faceless-youtube-ai", name: "Channel census: 10 faceless niches" },
    { file: "SEO-SITES-STARTER.md", slug: "ai-seo-content-sites", name: "SERP census: 10 programmatic niches" },
  ];
  const collapse = (s) => String(s).replace(/\s+/g, " ").trim();
  const section = (text, heading) => {
    const start = text.indexOf(`## ${heading}`);
    assert.ok(start !== -1, `draft lost its ## ${heading} section`);
    const next = text.indexOf("\n## ", start + 1);
    return next === -1 ? text.slice(start) : text.slice(start, next);
  };
  const modalSlice = () => {
    const modal = js.slice(js.indexOf("function openExperimentModal"), js.indexOf('$("#btn-add-exp")'));
    assert.ok(modal.includes("function openExperimentModal"), "app.js lost the openExperimentModal block boundary");
    return modal;
  };

  for (const d of DRAFTS) {
    it(`${d.slug} modal prefill matches its draft word-for-word`, () => {
      const brief = readFileSync(join(ROOT, "..", "docs", d.file), "utf8");
      const seed = readFileSync(join(ROOT, "..", "d1", "seed.sql"), "utf8");
      assert.ok(seed.includes(d.slug), `seed.sql lost the ${d.slug} row the modal prefill targets`);
      const v = shippedModalPrefill()([{ id: 7, slug: d.slug, title: d.slug }], 7);
      const logging = section(brief, "Logging it");
      assert.ok(logging.includes(`"${d.name}"`), "draft lost its exact experiment name");
      assert.equal(v.name, d.name, "modal prefill name must match the draft word-for-word");
      const hypothesis = collapse(section(brief, "Hypothesis").replace(/^## Hypothesis\s*/, ""));
      assert.equal(collapse(v.hypothesis), hypothesis, "modal prefill hypothesis must match the draft paragraph word-for-word");
      assert.ok(logging.includes('"passing niches (0–10)" into the metric field'), "draft lost its exact metric value");
      assert.equal(v.metric, "passing niches (0–10)", "modal prefill metric must match the draft");
      assert.equal(v.target, "1+ passing niches", "modal prefill target must match the draft's 1+ bar");
    });
  }

  it("unknown slugs, unknown ids, and empty lists prefill blank (generic rows byte-identical)", () => {
    const prefill = shippedModalPrefill();
    const blank = { name: "", hypothesis: "", metric: "", target: "" };
    assert.deepEqual(prefill([{ id: 7, slug: "something-else", title: "Other" }], 7), blank);
    assert.deepEqual(prefill([{ id: 7, slug: "digital-products-prompts", title: "Seed" }], 999), blank);
    assert.deepEqual(prefill([{ id: 7, slug: "digital-products-prompts", title: "Seed" }], null), blank);
    assert.deepEqual(prefill([], 7), blank);
    assert.deepEqual(prefill(null, 7), blank);
  });

  it("new modals open with the prefill; switching the dropdown fills only empty fields", () => {
    const modal = modalSlice();
    assert.ok(modal.includes("modalStarterPrefill(opps, defaultOpp)"), "new modals lost the opening prefill lookup");
    for (const field of ["isNew ? pre.name", "isNew ? pre.hypothesis", "isNew ? pre.metric", "isNew ? pre.target"]) {
      assert.ok(modal.includes(field), `new modal lost its ${field} wiring`);
    }
    assert.ok(modal.includes('f.querySelector("#m-opp")'), "modal lost the dropdown lookup");
    assert.ok(modal.includes('addEventListener("change"'), "modal lost the dropdown change listener");
    assert.ok(modal.includes("modalStarterPrefill(opps, oppSel.value)"), "dropdown changes lost the selected-slug lookup");
    assert.ok(modal.includes("if (!t.name && !t.hypothesis && !t.metric && !t.target) return;"), "unknown slugs must leave every field untouched");
    for (const guard of ["if (nameEl && !nameEl.value)", "if (hypEl && !hypEl.value)", "if (metricEl && !metricEl.value)", "if (targetEl && !targetEl.value)"]) {
      assert.ok(modal.includes(guard), `dropdown prefill lost its empty-field guard ${guard}`);
    }
  });

  it("edits still save, edit mode keeps stored values, and status never auto-moves", () => {
    const modal = modalSlice();
    for (const key of ['name: $("#m-name").value.trim()', 'hypothesis: $("#m-hyp").value.trim()', 'metric: $("#m-metric").value.trim()', 'target: $("#m-target").value.trim()']) {
      assert.ok(modal.includes(key), `modal save lost its ${key} payload key — edits would not save`);
    }
    assert.ok(modal.includes("exp?.name ||"), "edit mode lost its stored name");
    assert.ok(modal.includes("/api/experiments"), "modal lost its experiments write path");
    assert.ok(!modal.includes("/api/opportunities"), "modal must never touch opportunities (no status auto-move)");
  });
});

// ---- Money cockpit (2026-10-16): the Today tab and the money/data-loss fixes ----

// Whole-bundle harness: runs the shipped app.js against a small fake DOM,
// fetch, timers and storage, so boot, the Today tab and the modal flows run
// the real code. One selector always returns the same stub element; fetches
// answer from `routes` ("METHOD path" or "path" -> [status, body]); timers
// are recorded and run only when a test runs one.
function bootDashboard({ token = "", storage = "memory", search = "", routes = {}, initialStorage = {} } = {}) {
  const els = new Map();
  const fetches = [];
  const timers = [];
  const scrolls = [];
  const matches = (el, sel) => {
    if (sel.startsWith(".")) return String(el.className || "").split(/\s+/).includes(sel.slice(1));
    const attr = /^(?:([a-z]+))?\[data-([a-z-]+)(?:="([^"]*)")?\]$/i.exec(sel);
    if (!attr) return false;
    if (attr[1] && String(el.tagName || "").toUpperCase() !== attr[1].toUpperCase()) return false;
    const key = attr[2].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!el.dataset || el.dataset[key] === undefined) return false;
    return attr[3] === undefined ? true : String(el.dataset[key]) === attr[3];
  };
  const find = (root, sel) => {
    for (const c of (root && root.children) || []) {
      if (matches(c, sel)) return c;
      const deep = find(c, sel);
      if (deep) return deep;
    }
    return null;
  };
  const findAll = (root, sel, out = []) => {
    for (const c of (root && root.children) || []) {
      if (matches(c, sel)) out.push(c);
      findAll(c, sel, out);
    }
    return out;
  };
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (...c) => c.forEach((x) => set.add(x)),
      remove: (...c) => c.forEach((x) => set.delete(x)),
      toggle: (c, on) => { const want = on === undefined ? !set.has(c) : Boolean(on); if (want) set.add(c); else set.delete(c); return want; },
      contains: (c) => set.has(c),
    };
  };
  const makeEl = (tag = "div") => ({
    tagName: tag.toUpperCase(), _html: "", textContent: "", value: "", title: "", className: "",
    disabled: false, open: false, dataset: {}, style: {}, children: [], listeners: {}, parentNode: null,
    classList: makeClassList(),
    get innerHTML() { return this.children.length ? this.children.map((c) => c.innerHTML || "").join("") : this._html; },
    set innerHTML(v) { this._html = String(v ?? ""); this.children = []; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    removeEventListener() {},
    dispatch(type, extra = {}) {
      const ev = { target: this, currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
      for (const fn of [...(this.listeners[type] || [])]) fn(ev);
      return ev;
    },
    appendChild(c) {
      if (c.parentNode && c.parentNode.children) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
      this.children.push(c);
      c.parentNode = this;
      return c;
    },
    insertBefore(c) { return this.appendChild(c); },
    prepend(c) { this.children.unshift(c); c.parentNode = this; },
    remove() {
      if (this.parentNode && this.parentNode.children) this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
      this.parentNode = null;
    },
    replaceWith(n) { for (const [k, v] of els) if (v === this) els.set(k, n); },
    cloneNode() { return makeEl(tag); },
    setAttribute(k, v) { this[k] = String(v); },
    getAttribute() { return null; },
    focus() {},
    scrollIntoView() {},
    closest() { return null; },
    querySelector(sel) { return find(this, sel); },
    querySelectorAll(sel) { return findAll(this, sel); },
    showModal() { this.open = true; },
    close() { if (this.open) { this.open = false; this.dispatch("close"); } },
    click() { this.dispatch("click"); },
  });
  const tabs = ["today", "priority", "experiments", "research"].map((name) => {
    const t = makeEl("button");
    t.dataset.tab = name;
    return t;
  });
  const statusChips = ["", "backlog", "researching", "testing", "scaling", "paused", "killed"].map((st) => {
    const c = makeEl("button");
    c.className = st === "" ? "chip active" : "chip";
    if (st === "") c.classList.add("active");
    c.dataset.status = st;
    return c;
  });
  const zeroChip = makeEl("button");
  zeroChip.className = "chip";
  zeroChip.dataset.zero = "1";
  const reviewChip = makeEl("button");
  reviewChip.className = "chip review";
  reviewChip.dataset.review = "1";
  const allChips = [...statusChips, zeroChip, reviewChip];
  const document = {
    body: makeEl("body"),
    activeElement: null,
    querySelector(sel) {
      if (sel === '.filters .chip[data-zero="1"]') return zeroChip;
      if (sel === '.filters .chip[data-review="1"]') return reviewChip;
      if (!els.has(sel)) els.set(sel, makeEl());
      return els.get(sel);
    },
    querySelectorAll(sel) {
      if (sel === ".tab") return tabs;
      if (sel === ".filters .chip") return allChips;
      if (sel === ".filters .chip[data-status]") return statusChips;
      return [];
    },
    createElement: (tag) => makeEl(tag),
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
  };
  const initEntries = Object.entries(initialStorage || {}).map(([k, v]) => [k, String(v)]);
  if (token) initEntries.push(["aimoney_admin", token]);
  const store = new Map(initEntries);
  const blocked = () => { throw new Error("SecurityError: storage is blocked"); };
  const localStorage = storage === "blocked"
    ? { getItem: blocked, setItem: blocked, removeItem: blocked }
    : { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); } };
  const fetch = async (path, init = {}) => {
    const method = String(init.method || "GET").toUpperCase();
    const call = { path: String(path), method, auth: (init.headers && init.headers.authorization) || "", body: init.body ? JSON.parse(init.body) : null };
    fetches.push(call);
    let hit = routes[`${method} ${call.path}`] ?? routes[call.path];
    if (typeof hit === "function") hit = await hit(call);
    const [status, body] = hit || [200, {}];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  const setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const windowObj = { scrollTo(x, y) { scrolls.push([x, y]); } };
  new Function("window", "document", "localStorage", "location", "history", "fetch", "setTimeout", "clearTimeout", js)(
    windowObj, document, localStorage, { search, href: `https://aimoney.test/${search}` }, { replaceState() {} }, fetch, setTimeout, () => {});
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
  return { $: (sel) => document.querySelector(sel), document, tabs, statusChips, allChips, zeroChip, reviewChip, fetches, timers, scrolls, store, find, settle };
}

// A click on a Today button reaches the one delegated #today-root listener.
const clickToday = (app, button) =>
  app.$("#today-root").dispatch("click", { target: { closest: (sel) => (sel === "button[data-today-act]" ? button : null) } });
const todayButton = (dataset, card = null) => ({ dataset, closest: (sel) => (sel === "[data-lead-id]" ? card : null) });
const fetched = (app, method, path) => app.fetches.filter((f) => f.method === method && f.path === path);
const adminSubnote = (app) => {
  const p = app.$("#modal-form").children.find((c) => c.dataset && c.dataset.adminSubnote);
  return p ? p.textContent : null;
};

// /api/today as the API returns it (functions/api/[[path]].js todaySummary).
const todayFixture = () => ({
  money: {
    month: "2026-10", previous_month: "2026-09",
    this_month: { NOK: 123456, USD: 123456 }, last_month: { EUR: 5000 },
    all_time: { USD: 223456, NOK: 123456, EUR: 4750 },
    by_source_this_month: { mercor: { USD: 123456 }, finn: { NOK: 123456 } },
  },
  recent_money: [
    { id: 3, occurred_at: "2026-10-14T00:00:00Z", source: "mercor", line: "lead:12", kind: "income", amount_cents: 123456, currency: "USD", evidence: "Payout email <b>14 Oct</b>" },
    { id: 2, occurred_at: "2026-10-02T00:00:00Z", source: "finn", line: "", kind: "income", amount_cents: 123456, currency: "NOK", evidence: "Vipps 2 Oct" },
    { id: 1, occurred_at: "2026-09-20T00:00:00Z", source: "paypal", line: "", kind: "fee", amount_cents: -250, currency: "EUR", evidence: "PayPal fee" },
  ],
  leads: [
    { id: 12, source: "mercor", kind: "labeling", title: "Norwegian expert", url: "https://work.mercor.com/jobs/1", pay_text: "$60/hr", pay_usd: 0, hourly_usd: 60, hours: 0, fit: 9, fit_note: "Native Norwegian", deadline: "2099-01-31", status: "new", notes: "", found_at: "2026-10-16T06:00:00Z", score: 54 },
    { id: 13, source: "github-bounty", kind: "bounty", title: "Fix <script>alert(1)</script>", url: "javascript:alert(1)", pay_text: "", pay_usd: 500, hourly_usd: 0, hours: 0, fit: 6, fit_note: "", deadline: "2020-01-01", status: "new", found_at: "2026-10-15T06:00:00Z", score: 37.5 },
  ],
  in_progress: [
    { id: 20, source: "doffin", kind: "consulting", title: "Power BI rammeavtale", url: "https://doffin.no/notices/1", pay_text: "", pay_usd: 0, hourly_usd: 0, hours: 0, fit: 6, fit_note: "", deadline: "", status: "applied", notes: "[2026-10-15 applied] sent via form", found_at: "2026-10-10T06:00:00Z", score: 24 },
  ],
  lead_counts: { new: 2, applied: 1 },
  lines: [{ id: 5, slug: "csv-compare", title: "CSV Compare", status: "testing", next_step: "1. Post the demo\n2. Ask 3 users" }],
  collector: { started_at: "2026-10-16T06:00:00Z", finished_at: "2026-10-16T06:01:00Z", status: "ok", added: 3, error: "" },
  time: "2026-10-16T08:30:00Z",
});

describe("Today tab: the private default (money cockpit 2026-10-16)", () => {
  it("is the first tab and the default: active in the served shell, its panel shown, the rest hidden", () => {
    const tabs = [...html.matchAll(/<button class="tab[^"]*" data-tab="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(tabs, ["today", "priority", "experiments", "research"], "Today must be the first tab");
    assert.ok(html.includes('<button class="tab active" data-tab="today"'), "Today must carry the active class before JS runs");
    assert.ok(html.includes('<section id="tab-today" class="tabpanel" '), "the Today panel must be visible before JS runs");
    for (const n of ["priority", "experiments", "research"]) {
      assert.ok(html.includes(`<section id="tab-${n}" class="tabpanel hidden"`), `#tab-${n} must start hidden`);
    }
    assert.ok(html.includes('<div id="today-root">'), "the Today panel lost its render root");
    assert.ok(js.includes('const TAB_NAMES = ["today", "priority", "experiments", "research"]'), "activateTab must know the Today tab");
    assert.ok(js.includes('activateTab(new URLSearchParams(location.search).get("tab") || "today", false)'), "Today must be the default without ?tab=");
  });

  it("boots onto Today with the opportunity formula hidden; a ?tab= deep link still wins", () => {
    const app = bootDashboard();
    assert.ok(!app.$("#tab-today").classList.contains("hidden"), "Today must show by default");
    assert.ok(app.$("#tab-priority").classList.contains("hidden"), "Priority must hide by default");
    assert.ok(app.$(".formula").classList.contains("hidden"), "the opportunity score formula must hide on Today");
    const deep = bootDashboard({ search: "?tab=priority" });
    assert.ok(deep.$("#tab-today").classList.contains("hidden"), "?tab=priority must hide Today");
    assert.ok(!deep.$("#tab-priority").classList.contains("hidden"), "?tab=priority must show Priority");
    assert.ok(!deep.$(".formula").classList.contains("hidden"), "the formula belongs to the Priority list");
  });

  it("without a token: slim sign-in line, no private read, and its button opens the admin modal with its own subnote", async () => {
    const app = bootDashboard();
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    assert.ok(out.includes("Your money and open jobs are private."), `sign-in line missing, got: ${out}`);
    assert.equal(out.split('data-today-act="admin"').length - 1, 1, "the tab must offer exactly one admin button");
    assert.ok(out.includes(">Sign in</button>"), "sign-in button label missing");
    assert.ok(!out.includes("Money received"), "no money section may render without a token");
    assert.equal(app.$("#today-collector-status").classList.contains("hidden"), true, "collector pill must stay hidden without a token");
    assert.equal(fetched(app, "GET", "/api/today").length, 0, "no token, no private read");
    clickToday(app, todayButton({ todayAct: "admin" }));
    assert.ok(app.$("#modal").open, "the button must open the admin modal");
    assert.equal(adminSubnote(app), "Enter the admin token to see your money and open jobs.");
  });

  it("with a token paints money, open paid work, progress, public blocks and job search, in that order", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    const reads = fetched(app, "GET", "/api/today");
    assert.equal(reads.length, 1, "boot must read Today once");
    assert.equal(reads[0].auth, "Bearer tok", "Today reads carry the admin token");
    const out = app.$("#today-root").innerHTML;
    const at = ["Money received", "Open paid work", "In progress", "Runs by itself", "Needs your time", "Job search"].map((h) => out.indexOf(h));
    assert.ok(at.every((i) => i !== -1), `a section is missing, got: ${at}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, "sections must render in the spec order");
    assert.ok(!out.includes("Product lines"), "Product lines block must be removed");
    // Money: per currency, never converted; NOK the Norwegian way.
    assert.ok(out.includes('This month · October 2026</span><span class="stat-value"><span class="money">$1,234.56</span> · <span class="money">1 234,56 kr</span>'), "this month must show each currency on its own");
    assert.ok(out.includes("Last month · September 2026") && out.includes("EUR 50.00"), "last month lost its total");
    assert.ok(out.includes("<b>finn</b> <span><span class=\"money\">1 234,56 kr</span>") && out.includes("<b>mercor</b> <span><span class=\"money\">$1,234.56</span>"), "this month by source lost a row");
    assert.ok(out.includes('data-today-act="record"'), "Record money button missing");
    assert.ok(out.includes("Only money with a receipt counts"), "the receipt rule must be stated");
    assert.ok(out.includes('<td class="mono">2026-10-14</td>') && out.includes("mercor <span class=\"muted\">· lead:12</span>"), "latest money lost its date or source");
    assert.ok(out.includes("Payout email &lt;b&gt;14 Oct&lt;/b&gt;") && !out.includes("<b>14 Oct</b>"), "evidence must be escaped");
    assert.ok(out.includes("-EUR 2.50") && out.includes('<span class="pill st-paused">fee</span>'), "fees show negative with their kind");
    // Paid work: ranked, linked (http only), pay, rate, score, fit tooltip, dates, actions.
    assert.ok(out.includes('<a href="https://work.mercor.com/jobs/1" target="_blank" rel="noreferrer">Norwegian expert</a>'), "lead title must link with rel=noreferrer in a new tab");
    assert.ok(out.includes("mercor · labeling · $60/hr"), "lead lost its source, kind or pay text");
    assert.ok(out.includes('title="Hourly pay as the source states it">$60/h</span>'), "stated hourly pay must show as is");
    assert.ok(out.includes('score <b class="mono">54</b>'), "lead lost its score");
    assert.ok(out.includes('<span class="lead-fit" title="Native Norwegian">fit 9/10</span>'), "fit must carry fit_note as its tooltip");
    assert.ok(out.includes("due 2099-01-31") && out.includes("found 2026-10-16"), "lead lost its deadline or found date");
    assert.ok(out.includes("deadline 2020-01-01 passed"), "a past deadline must say so");
    assert.ok(!out.includes("javascript:"), "a javascript: URL must never become a link");
    assert.ok(out.includes("Fix &lt;script&gt;alert(1)&lt;/script&gt;"), "lead titles must be escaped");
    assert.ok(out.includes("github-bounty · bounty · $500") && out.includes("≈ $63/h"), "a job price must show its estimated hourly rate");
    assert.ok(out.includes('data-id="12" data-status="applied">Applied</button>') && out.includes('data-id="12" data-status="skipped">Skip</button>'), "new leads need Applied and Skip");
    assert.ok(out.includes("2 new · 1 applied"), "lead counts missing");
    // In progress: Working on it, Got it and Not this time; the guessed rate says it is a guess.
    assert.ok(out.includes('<span class="pill st-applied">Applied</span>'), "in-progress leads show their plain status");
    for (const s of ["doing", "won", "lost"]) assert.ok(out.includes(`data-id="20" data-status="${s}"`), `in-progress lead lost its ${s} action`);
    assert.ok(!out.includes('data-id="20" data-status="applied"'), "an applied lead must not offer Applied again");
    assert.ok(out.includes("≈ $80/h guess"), "unknown pay must read as a guess");
    assert.ok(out.includes("Note: [2026-10-15 applied] sent via form"), "the latest note must show");
    assert.ok(out.includes("Got it only marks the lead"), "Got it must say it records no money");
    // Job search at the bottom.
    assert.ok(out.includes("Last run 16 Oct 06:01, 3 new jobs."), "job search line lost its human-readable time or count");
    assert.ok(out.includes('data-today-act="collect">Search for jobs now</button>'), "Search for jobs now button missing");
  });

  it("honest empty states when nothing is there yet", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, { money: { month: "2026-10", previous_month: "2026-09", this_month: {}, last_month: {}, all_time: {}, by_source_this_month: {} }, recent_money: [], leads: [], in_progress: [], lead_counts: {}, lines: [], collector: null, sources: [], time: "2026-10-16T08:30:00Z" }] } });
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    for (const copy of ["nothing yet", "No money recorded this month yet.", "No money recorded yet.", "No new paid work right now.",
      "Nothing applied for or in progress yet.", "Job search has not run yet."]) {
      assert.ok(out.includes(copy), `empty state missing: ${copy}`);
    }
    assert.ok(!out.includes("$0.00"), "an empty month must never print a fabricated $0.00");
  });

  it("a 401 with a token shows the refused sign-in line, keeps public blocks, and hides the collector pill without an outage banner", async () => {
    const app = bootDashboard({ token: "old", routes: { "/api/today": [401, { error: "admin token required" }] } });
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    assert.ok(out.includes("The saved token no longer works. Sign in again to see your money and open jobs."), `refused line missing, got: ${out}`);
    assert.equal(out.split('data-today-act="admin"').length - 1, 1, "the refused line must offer exactly one admin button");
    assert.ok(out.includes("Runs by itself") && out.includes("Needs your time"), "public blocks must still show on a refused token");
    assert.equal(app.$("#today-collector-status").classList.contains("hidden"), true, "collector pill must hide on a refused token");
    assert.ok(!app.$("#api-errors").innerHTML.includes("/api/today"), "a wrong token is not an outage");
    clickToday(app, todayButton({ todayAct: "admin" }));
    assert.equal(adminSubnote(app), "The saved token no longer works. Enter the admin token again.");
  });

  it("other failures name /api/today in the error banner; Retry reloads it; a later failure keeps the last answer", async () => {
    const routes = { "/api/today": [500, { error: "boom" }] };
    const app = bootDashboard({ token: "tok", routes });
    await app.settle();
    assert.ok(app.$("#api-errors").innerHTML.includes("/api/today"), "the banner must name the failing endpoint");
    assert.ok(app.$("#today-root").innerHTML.includes("Could not load Today: boom. See the banner above and retry."), "the card must point at the banner");
    routes["/api/today"] = [200, todayFixture()];
    app.$("#api-retry").click();
    await app.settle();
    assert.ok(app.$("#today-root").innerHTML.includes("Money received"), "Retry must reload Today");
    assert.ok(!app.$("#api-errors").innerHTML.includes("/api/today"), "a good reload must clear its banner entry");
    routes["/api/today"] = [500, { error: "boom again" }];
    app.tabs[0].click();
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    assert.ok(out.includes("Could not refresh (boom again)") && out.includes("Money received"), "a failed refresh must keep the last answer, marked");
  });

  it("Applied opens an inline row; the optional note appends to the lead's notes in the same PATCH", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()], "PATCH /api/leads/12": [200, { id: 12, status: "applied" }] } });
    await app.settle();
    const card = app.document.createElement("li");
    clickToday(app, todayButton({ todayAct: "lead", id: "12", status: "applied" }, card));
    const row = app.find(card, ".lead-note-row");
    assert.ok(row, "Applied must open the inline note row");
    const [input, ok] = row.children;
    assert.equal(ok.textContent, "Mark applied");
    assert.equal(fetched(app, "PATCH", "/api/leads/12").length, 0, "nothing is written before the confirm");
    input.value = "  Sent CV and portfolio  ";
    ok.dispatch("click");
    await app.settle();
    const patch = fetched(app, "PATCH", "/api/leads/12");
    assert.equal(patch.length, 1, "confirm must PATCH once");
    assert.deepEqual(patch[0].body, { status: "applied", notes: `[${new Date().toISOString().slice(0, 10)} applied] Sent CV and portfolio` });
    assert.equal(app.find(card, ".lead-note-row"), null, "the row closes on confirm");
    assert.equal(fetched(app, "GET", "/api/today").length, 2, "a move must reload Today");
    assert.equal(app.$("#toast").textContent, "Marked applied");
  });

  it("Skip with no note sends the status alone; Cancel writes nothing", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    const card = app.document.createElement("li");
    clickToday(app, todayButton({ todayAct: "lead", id: "12", status: "skipped" }, card));
    const [, , cancel] = app.find(card, ".lead-note-row").children;
    cancel.dispatch("click");
    assert.equal(app.find(card, ".lead-note-row"), null, "Cancel must close the row");
    clickToday(app, todayButton({ todayAct: "lead", id: "12", status: "skipped" }, card));
    const [, ok] = app.find(card, ".lead-note-row").children;
    ok.dispatch("click");
    await app.settle();
    const patch = fetched(app, "PATCH", "/api/leads/12");
    assert.equal(patch.length, 1, "Cancel must not write; confirm must write once");
    assert.deepEqual(patch[0].body, { status: "skipped" }, "an empty note sends the status alone");
  });

  it("Won only marks the lead: no money is recorded", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    const card = app.document.createElement("li");
    clickToday(app, todayButton({ todayAct: "lead", id: "20", status: "won" }, card));
    const [, ok] = app.find(card, ".lead-note-row").children;
    assert.equal(ok.textContent, 'Mark as "Got it"');
    ok.dispatch("click");
    await app.settle();
    assert.deepEqual(fetched(app, "PATCH", "/api/leads/20").map((f) => f.body), [{ status: "won" }]);
    assert.equal(app.fetches.filter((f) => f.path.startsWith("/api/money")).length, 0, "Won must never write the money ledger");
    assert.equal(app.$("#toast").textContent, 'Marked as "Got it". Record the money when the payout arrives, with its receipt.');
  });

  it("a note on a lead whose notes did not load refuses instead of overwriting", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    const card = app.document.createElement("li");
    clickToday(app, todayButton({ todayAct: "lead", id: "13", status: "applied" }, card));
    const [input, ok] = app.find(card, ".lead-note-row").children;
    input.value = "found on GitHub";
    ok.dispatch("click");
    await app.settle();
    assert.equal(fetched(app, "PATCH", "/api/leads/13").length, 0, "unknown notes must not be overwritten");
    assert.ok(app.$("#toast").textContent.startsWith("Not saved:"), "the refusal must say so");
  });

  it("Record money POSTs one event in its own currency, then reloads Today", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()], "POST /api/money": [200, { inserted: 1, duplicates: 0, rejected: [] }] } });
    await app.settle();
    clickToday(app, todayButton({ todayAct: "record" }));
    assert.ok(app.$("#modal").open, "Record money must open the modal");
    Object.assign(app.$("#m-amount"), { value: "1 200,50" });
    Object.assign(app.$("#m-currency"), { value: "NOK" });
    Object.assign(app.$("#m-date"), { value: "2026-10-14" });
    Object.assign(app.$("#m-kind"), { value: "income" });
    Object.assign(app.$("#m-msource"), { value: "finn" });
    Object.assign(app.$("#m-evidence"), { value: "Vipps receipt 14 Oct" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.deepEqual(fetched(app, "POST", "/api/money").map((f) => f.body), [
      { source: "finn", amount_cents: 120050, currency: "NOK", occurred_at: "2026-10-14", evidence: "Vipps receipt 14 Oct", kind: "income" },
    ]);
    assert.equal(app.$("#modal").open, false, "a recorded event closes the modal");
    assert.equal(app.$("#toast").textContent, "Recorded 1 200,50 kr from finn");
    assert.equal(fetched(app, "GET", "/api/today").length, 2, "recording must reload Today");
  });

  it("Record money shows the rejected reasons and stays open; unreadable or missing input never POSTs", async () => {
    const app = bootDashboard({ token: "tok", routes: {
      "/api/today": [200, todayFixture()],
      "POST /api/money": [400, { inserted: 0, duplicates: 0, rejected: [{ index: 0, error: "amount_cents is too large (cents, not dollars?)" }] }],
    } });
    await app.settle();
    clickToday(app, todayButton({ todayAct: "record" }));
    const fill = (amount, evidence) => {
      Object.assign(app.$("#m-amount"), { value: amount });
      Object.assign(app.$("#m-currency"), { value: "USD" });
      Object.assign(app.$("#m-date"), { value: "2026-10-14" });
      Object.assign(app.$("#m-kind"), { value: "income" });
      Object.assign(app.$("#m-msource"), { value: "mercor" });
      Object.assign(app.$("#m-evidence"), { value: evidence });
      app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    };
    fill("12abc", "Payout email");
    await app.settle();
    assert.ok(app.$("#toast").textContent.startsWith('Amount "12abc" is not an amount.'), `got: ${app.$("#toast").textContent}`);
    fill("500", "   ");
    await app.settle();
    assert.ok(app.$("#toast").textContent.includes("only money with a receipt counts"), "missing evidence must be refused before the POST");
    assert.equal(fetched(app, "POST", "/api/money").length, 0, "nothing reaches the ledger without an amount and a receipt");
    fill("900000", "Payout email");
    await app.settle();
    assert.equal(fetched(app, "POST", "/api/money").length, 1);
    assert.equal(app.$("#toast").textContent, "Not recorded: amount_cents is too large (cents, not dollars?)");
    assert.ok(app.$("#modal").open, "a rejected event keeps the modal open for a fix");
  });

  it("Search for jobs now POSTs the leads job and reloads Today after a short delay", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()], "POST /api/run?job=leads": [202, { status: "accepted", job: "leads", worker_status: 202 }] } });
    await app.settle();
    const btn = todayButton({ todayAct: "collect" });
    clickToday(app, btn);
    await app.settle();
    assert.equal(fetched(app, "POST", "/api/run?job=leads").length, 1, "the button must trigger the leads job once");
    assert.equal(btn.textContent, "Search for jobs now", "the button restores after the 202");
    const delayed = app.timers.filter((t) => t.ms === 10000);
    assert.equal(delayed.length, 1, "exactly one delayed reload");
    assert.equal(fetched(app, "GET", "/api/today").length, 1, "no immediate reload: the run lands after the 202");
    delayed[0].fn();
    await app.settle();
    assert.equal(fetched(app, "GET", "/api/today").length, 2, "the delayed reload must re-read Today");
  });
});

describe("dashboard fixes (money cockpit 2026-10-16)", () => {
  it("a: each modal gets a fresh form, so earlier submit handlers never run again", async () => {
    const app = bootDashboard({ token: "tok", routes: { "POST /api/opportunities": [201, { id: 1 }] } });
    await app.settle();
    app.$("#btn-add-exp").click();
    const first = app.$("#modal-form");
    assert.equal((first.listeners.submit || []).length, 1, "the experiment modal owns one submit handler");
    app.$("#modal").close(); // Esc: no submit event, so a once-listener would survive
    app.$("#btn-add").click();
    const second = app.$("#modal-form");
    assert.notEqual(second, first, "showModal must replace the form node");
    assert.equal((second.listeners.submit || []).length, 1, "the new form starts with only its own handler");
    Object.assign(app.$("#m-title"), { value: "New idea" });
    second.dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.equal(fetched(app, "POST", "/api/opportunities").length, 1, "Add must POST once");
    assert.equal(fetched(app, "POST", "/api/experiments").length, 0, "the closed experiment modal's handler must not run");
    const show = js.slice(js.indexOf("function showModal"), js.indexOf("// Token modal, reused"));
    assert.ok(show.includes("cloneNode(false)") && show.includes("replaceWith(f)"), "showModal must swap in a fresh form node");
  });

  it("b: the money parser reads every shape a person types", () => {
    const start = js.indexOf("const MONEY_MARKS_RE");
    const end = js.indexOf("const groupThousands", start);
    assert.ok(start !== -1 && end > start, "app.js lost the money parser block");
    const { parseMoneyInput, moneyInputError } = new Function(`${js.slice(start, end)}\nreturn { parseMoneyInput, moneyInputError };`)();
    const cases = {
      "500": 50000, "500,50": 50050, "500.5": 50050, "1 200": 120000, "1,200": 120000, "1.200": 120000,
      "1,200.50": 120050, "1.200,50": 120050, "1 200,50": 120050, "$500": 50000, "$ 1,234.56": 123456,
      "kr 500": 50000, "500 kr": 50000, "NOK 1 200,-": 120000, "500,-": 50000, "USD 99.99": 9999,
      "€12": 1200, "£9.50": 950, "0": 0, "0,99": 99, ",5": 50, "1 234,56": 123456, "12 345 678": 1234567800,
    };
    for (const [raw, cents] of Object.entries(cases)) assert.equal(parseMoneyInput(raw), cents, `parseMoneyInput(${JSON.stringify(raw)})`);
    for (const raw of ["", "   ", "abc", "500 dollars", "5OO", "-500", "1,200,50", "1.2345", "1,2000", "12abc", "1e3", "$", "5,", null, undefined]) {
      assert.equal(parseMoneyInput(raw), null, `parseMoneyInput(${JSON.stringify(raw)}) must be null`);
    }
    assert.equal(moneyInputError("Revenue", "abc"), 'Revenue "abc" is not an amount. Type it like 500, 500,50, 1 200 or $500.');
  });

  it("b: money shows in its own currency: 1 234,56 kr, $1,234.56, others with their code", () => {
    const start = js.indexOf("const groupThousands");
    const end = js.indexOf("const meter = ", start);
    const { fmtMoney, currencyParts } = new Function(`${js.slice(start, end)}\nreturn { fmtMoney, currencyParts };`)();
    assert.equal(fmtMoney(123456, "NOK"), "1 234,56 kr");
    assert.equal(fmtMoney(123456, "USD"), "$1,234.56");
    assert.equal(fmtMoney(123456, "EUR"), "EUR 1,234.56");
    assert.equal(fmtMoney(5, "USD"), "$0.05");
    assert.equal(fmtMoney(-250, "GBP"), "-GBP 2.50");
    assert.equal(fmtMoney(100000000, "NOK"), "1 000 000,00 kr");
    assert.equal(fmtMoney(undefined, "USD"), "unknown");
    assert.deepEqual(currencyParts({ EUR: 100, NOK: 200, USD: 300, SEK: 400 }), ["$3.00", "2,00 kr", "EUR 1.00", "SEK 4.00"]);
    assert.deepEqual(currencyParts(null), []);
  });

  // inlineWinClose extracted with the parser and a tiny fake DOM.
  function runWinRow(values) {
    const pStart = js.indexOf("const MONEY_MARKS_RE");
    const pEnd = js.indexOf("const groupThousands", pStart);
    const start = js.indexOf("function inlineWinClose");
    const end = js.indexOf("function cleanUnreviewed", start);
    const make = (tag) => ({
      tagName: tag.toUpperCase(), dataset: {}, listeners: {}, children: [], value: "", parentNode: null,
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      setAttribute(k, v) { this[k] = v; },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      querySelector(sel) { return sel === "[data-pm-input]" ? this.children.flatMap((c) => [c, ...c.children]).find((c) => c.dataset.pmInput) || null : null; },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; },
      focus() {},
    });
    const container = make("div");
    const toasts = [];
    const submits = [];
    const inlineWinClose = new Function("document", "toast", `${js.slice(pStart, pEnd)}\n${js.slice(start, end)}\nreturn inlineWinClose;`)(
      { createElement: make }, (m) => toasts.push(m));
    inlineWinClose(container, { label: "pm", confirmText: "Win", onSubmit: (...args) => submits.push(args), cancelToast: "Win cancelled" });
    const [amount, spend, source, line, ok] = container.children[0].children;
    amount.value = values.amount ?? "";
    spend.value = values.spend ?? "";
    source.value = values.source ?? "";
    line.value = values.line ?? "";
    ok.listeners.click[0]({ stopPropagation() {} });
    return { toasts, submits, open: container.children.length === 1 };
  }

  it("b: Win reads 500,50, 1,200, $500 and kr 500 as money and sends nothing for empty fields", () => {
    assert.deepEqual(runWinRow({ amount: "500,50", line: "Shipped" }).submits, [["Shipped", 50050, "", null]]);
    assert.deepEqual(runWinRow({ amount: "1,200", spend: "12,5", source: " Gumroad ", line: "x" }).submits, [["x", 120000, "Gumroad", 1250]]);
    assert.deepEqual(runWinRow({ amount: "$500", line: "x" }).submits, [["x", 50000, "", null]]);
    assert.deepEqual(runWinRow({ amount: "kr 500", line: "x" }).submits, [["x", 50000, "", null]]);
    assert.deepEqual(runWinRow({ amount: "", line: "x" }).submits, [["x", null, "", null]], "an empty amount must send no revenue");
  });

  it("b: unreadable Win amounts toast and keep the row open; an empty post-mortem still cancels", () => {
    const bad = runWinRow({ amount: "abc", line: "x" });
    assert.deepEqual(bad.submits, [], "an unreadable amount must not close as won");
    assert.ok(bad.open, "the row must stay open for a fix");
    assert.ok(bad.toasts[0].startsWith('Revenue "abc" is not an amount.'), `got: ${bad.toasts[0]}`);
    const badSpend = runWinRow({ amount: "500", spend: "ten", line: "x" });
    assert.deepEqual(badSpend.submits, []);
    assert.ok(badSpend.open && badSpend.toasts[0].startsWith('Spend "ten" is not an amount.'));
    const cancelled = runWinRow({ amount: "abc", line: "" });
    assert.deepEqual(cancelled.toasts, ["Win cancelled"], "an empty post-mortem cancels exactly as before");
    assert.equal(cancelled.open, false);
  });

  it("b: Win sends revenue_cents, revenue_source and spent_cents only when they were typed", async () => {
    const start = js.indexOf("async function winExperiment");
    const end = js.indexOf("function renderExperiments", start);
    const bodies = [];
    let onSubmit = null;
    const winExperiment = new Function("state", "api", "toast", "openAdminModal", "inlineWinClose", "refreshTargets",
      "droppedSourceOf", "droppedSourceSuffix", "missingMoneyColumnHint", "statusLabel", "document",
      `${js.slice(start, end)}\nreturn winExperiment;`)(
      { token: "t" }, async (path, opts) => { bodies.push(JSON.parse(opts.body)); return {}; }, () => {}, () => {},
      (container, opts) => { onSubmit = opts.onSubmit; return true; }, async () => {}, () => false, "", () => "", shippedStatusLabel(),
      { querySelector: () => null, body: {} });
    await winExperiment(4, null);
    await onSubmit("Shipped", null, "", null);
    assert.deepEqual(bodies[0], { status: "won", result: "Shipped", post_mortem: "Shipped" }, "empty fields must keep the stored amounts");
    await onSubmit("Shipped", 50050, "Gumroad", 1200);
    assert.deepEqual(bodies[1], { status: "won", result: "Shipped", post_mortem: "Shipped", revenue_cents: 50050, revenue_source: "Gumroad", spent_cents: 1200 });
  });

  it("b: the experiment modal refuses unreadable money and saves 1.200,50 as 120050 cents", async () => {
    const app = bootDashboard({ token: "tok", routes: { "POST /api/experiments": [201, { id: 9 }] } });
    await app.settle();
    app.$("#btn-add-exp").click();
    Object.assign(app.$("#m-name"), { value: "Starter" });
    Object.assign(app.$("#m-revenue"), { value: "500 dollars" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.equal(fetched(app, "POST", "/api/experiments").length, 0, "unreadable revenue must stop the save");
    assert.ok(app.$("#toast").textContent.startsWith('Revenue "500 dollars" is not an amount.'));
    assert.ok(app.$("#modal").open, "the modal stays open for a fix");
    Object.assign(app.$("#m-revenue"), { value: "1.200,50" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    const posts = fetched(app, "POST", "/api/experiments");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.revenue_cents, 120050);
    assert.equal(posts[0].body.spent_cents, 0, "an empty field in the modal means 0, as it shows");
  });

  // Vet + Kill extracted with their helpers; a stub refresh swaps the list
  // rows for note-less copies, as the real list payload does.
  function mountVerdicts({ refreshDuringGet = false } = {}) {
    const vStart = js.indexOf("function cleanUnreviewed");
    const vEnd = js.indexOf("const DETAIL_CACHE_TTL_MS", vStart);
    const fStart = js.indexOf("async function fetchDetailForWrite");
    const fEnd = js.indexOf("async function vetAndLogStarter", fStart);
    const kStart = js.indexOf("async function killOpportunity");
    const kEnd = js.indexOf("/* ---- review triage mode", kStart);
    const state = { token: "t", reviewList: [{ id: 7 }], opportunities: [{ id: 7 }], detail: null, reviewOnly: false };
    const listRefresh = () => { state.reviewList = [{ id: 7 }]; state.opportunities = [{ id: 7 }]; };
    const patches = [];
    const toasts = [];
    let postMortem = null;
    const api = async (path, opts = {}) => {
      if (!opts.method) {
        if (refreshDuringGet) listRefresh();
        return { opportunity: { notes: "Agent proposal — UNREVIEWED\n[2026-10-01 you] keep this context" } };
      }
      patches.push({ path, body: JSON.parse(opts.body) });
      return { id: 7 };
    };
    const shipped = new Function("state", "api", "toast", "openAdminModal", "prefetchReviewDetail", "nextReviewId",
      "getCachedDetailNotes", "setCachedDetailNotes", "refreshTargets", "refreshReview", "renderLedger",
      "advanceReviewFocus", "openExperimentModal", "inlinePostMortem", "openDrawer", "document",
      `${js.slice(vStart, vEnd)}\n${js.slice(fStart, fEnd)}\n${js.slice(kStart, kEnd)}\nreturn { vetOpportunity, vetOpportunityInner, killOpportunity };`)(
      state, api, (m) => toasts.push(m), () => {}, () => {}, () => null, () => null, () => {},
      async () => {}, async () => {}, () => {}, () => {}, () => {},
      (container, opts) => { postMortem = opts.onSubmit; return true; }, () => {}, { querySelector: () => null, body: {} });
    return { state, patches, toasts, shipped, listRefresh, submitPostMortem: (pm) => postMortem(pm) };
  }

  it("c: a refresh during Vet's detail GET no longer wipes the notes", async () => {
    const m = mountVerdicts({ refreshDuringGet: true });
    await m.shipped.vetOpportunity(7);
    assert.equal(m.patches.length, 1, "Vet must PATCH once");
    assert.ok(m.patches[0].body.notes.includes("keep this context"), `Vet must write from the fetched notes, got: ${m.patches[0].body.notes}`);
    assert.ok(m.patches[0].body.notes.includes("vetted] Human vetted; cap lifted."), "the vetted tag must still append");
  });

  it("c: a refresh while the kill post-mortem is typed no longer wipes the notes", async () => {
    const m = mountVerdicts();
    await m.shipped.killOpportunity(7, null);
    m.listRefresh();
    await m.submitPostMortem("Dead market");
    assert.equal(m.patches.length, 1, "Kill must PATCH once");
    assert.equal(m.patches[0].body.status, "killed");
    assert.ok(m.patches[0].body.notes.includes("keep this context"), `Kill must write from the fetched notes, got: ${m.patches[0].body.notes}`);
    assert.ok(m.patches[0].body.notes.includes("killed] Dead market"), "the post-mortem must still append");
  });

  it("c: unknown notes refuse to PATCH", async () => {
    const m = mountVerdicts();
    await m.shipped.vetOpportunityInner(7);
    assert.equal(m.patches.length, 0, "a note-less list row must never be written from");
    assert.ok(m.toasts[0].startsWith("Vet failed: the notes did not load"), `got: ${m.toasts[0]}`);
  });

  it("d: briefHtml survives text, object and null-holding numbers and filters unsafe source links", () => {
    const escStart = js.indexOf("const esc = ");
    const escEnd = js.indexOf("// Only plain web links", escStart);
    const safeStart = js.indexOf("const safeUrl");
    const safeEnd = js.indexOf("const API_READ_TIMEOUT_MS", safeStart);
    const start = js.indexOf("const briefList");
    const end = js.indexOf("// Drawer skills", start);
    assert.ok(escStart !== -1 && safeStart !== -1 && start !== -1 && end > start, "app.js lost a brief helper boundary");
    const briefHtml = new Function(`${js.slice(escStart, escEnd)}\n${js.slice(safeStart, safeEnd)}\n${js.slice(start, end)}\nreturn briefHtml;`)();
    const brief = (over) => ({ summary: "S", what_works: "W", risks: "R", first_steps: "F", version: 1, author: "agent", created_at: "2026-10-16", numbers_json: "[]", sources_json: "[]", ...over });
    const text = briefHtml(brief({ numbers_json: JSON.stringify("No verified numbers for this niche.") }));
    assert.ok(text.includes("• No verified numbers for this niche."), "a text value renders as one item");
    for (const raw of [JSON.stringify({ claim: "x" }), "42", "null", "true", "{bad json", JSON.stringify([null, { note: "no claim" }])]) {
      assert.doesNotThrow(() => briefHtml(brief({ numbers_json: raw, sources_json: raw })), `numbers_json ${raw} must not throw`);
    }
    const mixed = briefHtml(brief({ numbers_json: JSON.stringify([null, { claim: "Top sellers clear $2k/mo", source: "Gumroad" }, "plain line"]) }));
    assert.ok(mixed.includes("• Top sellers clear $2k/mo — Gumroad") && mixed.includes("• plain line"), `list items lost, got: ${mixed}`);
    assert.ok(!mixed.includes("null"), "null items must be skipped");
    const srcs = briefHtml(brief({ sources_json: JSON.stringify([null, { title: "HN", url: "https://news.ycombinator.com/item?id=1" }, { title: "Bad", url: "javascript:alert(1)" }, "plain source"]) }));
    assert.ok(srcs.includes('<a href="https://news.ycombinator.com/item?id=1" target="_blank" rel="noreferrer">HN</a>'), "web sources must stay links");
    assert.ok(!srcs.includes("javascript:"), "a javascript: source must never become a link");
    assert.ok(srcs.includes("Bad") && srcs.includes("plain source"), "unsafe or plain sources render as text");
  });

  it("e: holding V or K fires one verdict, not one per auto-repeat", () => {
    const start = js.indexOf("function handleReviewKey");
    const end = js.indexOf('document.addEventListener("keydown", handleReviewKey)', start);
    const vets = [];
    const kills = [];
    const handle = new Function("state", "focusedReviewId", "vetOpportunity", "killOpportunity", "document",
      `${js.slice(start, end)}\nreturn handleReviewKey;`)(
      { reviewOnly: true }, () => 7, (id) => vets.push(id), (id) => kills.push(id), { querySelector: () => null });
    const key = (k, repeat) => ({ key: k, repeat, target: { tagName: "TR", closest: () => null }, preventDefault() {} });
    handle(key("v", false));
    handle(key("v", true));
    handle(key("v", true));
    handle(key("k", false));
    handle(key("k", true));
    assert.deepEqual(vets, [7], "a held V must vet once");
    assert.deepEqual(kills, [7], "a held K must open one post-mortem");
  });

  it("f: a toast shows inside the open dialog and returns to <body> when it closes", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    clickToday(app, todayButton({ todayAct: "record" }));
    Object.assign(app.$("#m-amount"), { value: "abc" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    assert.equal(app.$("#toast").parentNode, app.$("#modal"), "the toast must render inside the open dialog (the top layer)");
    app.$("#modal").close();
    assert.equal(app.$("#toast").parentNode, app.document.body, "closing the dialog must hand the toast back to <body>");
    assert.ok(js.includes('$("#modal").addEventListener("close", () => placeToast($("#toast")));'), "the close listener must move the toast back");
  });

  it("g: the suggested rescore hides once applied and comes back only for a newer outcome", () => {
    const start = js.indexOf("const rescoreAppliedLine");
    const end = js.indexOf("function renderAdminZone", start);
    assert.ok(start !== -1 && end > start, "app.js lost the rescore block");
    const { suggestRescore, rescoreAppliedLine } = new Function(`${js.slice(start, end)}\nreturn { suggestRescore, rescoreAppliedLine };`)();
    const exps = [{ id: 31, status: "won", name: "Spec-ad sprint", ended_at: "2026-10-10" }];
    const s = suggestRescore({ value: 5, confidence: 4, notes: "seed" }, exps);
    assert.deepEqual(s.to, { value: 6, confidence: 5 });
    assert.equal(s.id, 31);
    // Apply re-renders the drawer from the new scores and notes.
    const applied = { value: 6, confidence: 5, notes: `seed\n[2026-10-16 rescore] ${rescoreAppliedLine(s)}: value 5→6, confidence 4→5.` };
    assert.equal(suggestRescore(applied, exps), null, "an applied suggestion must not be offered again");
    const legacy = { value: 6, confidence: 5, notes: 'seed\n[2026-10-01 rescore] Applied outcome suggestion from "Spec-ad sprint" (won): value 5→6, confidence 4→5.' };
    assert.equal(suggestRescore(legacy, exps), null, "lines written before the experiment id was added still count");
    const later = [...exps, { id: 40, status: "lost", name: "Spec-ad sprint", ended_at: "2026-10-15" }];
    assert.ok(suggestRescore(applied, later), "a newer outcome is a new suggestion");
    const admin = js.slice(js.indexOf("function renderAdminZone"), js.indexOf("/* ---- modals ---- */"));
    assert.ok(admin.includes("${rescoreAppliedLine(suggestion)}"), "apply must write the line suggestRescore checks");
    assert.ok(admin.includes("applySuggest.disabled = true"), "apply must not fire twice while its PATCH runs");
  });

  it("i: blocked browser storage never stops the page, and the token still works for the tab", async () => {
    let app;
    assert.doesNotThrow(() => { app = bootDashboard({ storage: "blocked" }); }, "a throwing localStorage must not abort the script");
    await app.settle();
    assert.ok(app.$("#today-root").innerHTML.includes("Your money and open jobs are private."), "boot must still paint Start");
    clickToday(app, todayButton({ todayAct: "admin" }));
    Object.assign(app.$("#m-token"), { value: "tok" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.equal(app.$("#toast").textContent, "Signed in for this tab only, because the browser blocks storage");
    const reads = fetched(app, "GET", "/api/today");
    assert.equal(reads.length, 1, "a new token must load Today");
    assert.equal(reads[0].auth, "Bearer tok");
  });

  it("i: every direct storage call sits in a try", () => {
    assert.equal(js.split("localStorage.").length - 1, 5, "only the three wrappers and the two last-good calls may touch localStorage");
    for (const name of ["function storageGet", "function storageSet", "function storageRemove"]) {
      const at = js.indexOf(name);
      assert.ok(at !== -1 && js.slice(at, js.indexOf("\n}", at)).includes("try {"), `${name} must wrap its call in a try`);
    }
    const lastGood = js.slice(js.indexOf("const readLastGood"), js.indexOf("function paintLastGood"));
    assert.equal(lastGood.split("try {").length - 1, 2, "the last-good read and write keep their own try");
    assert.ok(js.includes('token: storageGet("aimoney_admin") || ""'), "the boot token read must use the wrapper");
  });

  it("a new token reloads Today and locking takes the private data off screen", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    assert.ok(app.$("#today-root").innerHTML.includes("Money received"));
    app.$("#btn-admin").click();
    Object.assign(app.$("#m-token"), { value: "" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    assert.ok(out.includes("Your money and open jobs are private.") && !out.includes("Money received"), "locking must replace the money on screen");
    assert.ok(out.includes("Runs by itself") && out.includes("Needs your time"), "locking must keep the public blocks on screen");
    assert.equal(app.store.has("aimoney_admin"), false, "locking must forget the stored token");
  });

  it("Today's lead rate mirrors leadHourly in worker/src/lib.js", async () => {
    const lib = await import(new URL("../worker/src/lib.js", import.meta.url).href);
    const start = js.indexOf("const LEAD_KIND_HOURS");
    const end = js.indexOf("const usdWhole", start);
    assert.ok(start !== -1 && end > start, "app.js lost the lead-rate block");
    const leadHourlyEstimate = new Function(`${js.slice(start, end)}\nreturn leadHourlyEstimate;`)();
    const shapes = [{}, { pay_text: "$100,000 per year", pay_usd: 100000, hourly_usd: 50 }, { hourly_usd: 45 }, { pay_usd: 300 }, { pay_usd: 300, hours: 2 }, { hours: 3 }, { pay_usd: 1200, hourly_usd: 0, hours: 0 }, { pay_usd: 150, hours: 0.5 }];
    for (const kind of [...lib.LEAD_KINDS, "unknown"]) {
      for (const shape of shapes) {
        const lead = { kind, fit: 7, ...shape };
        const want = lib.leadHourly(lead);
        const got = leadHourlyEstimate(lead);
        assert.equal(got.usd, want.usd, `${JSON.stringify(lead)} usd`);
        assert.equal(got.known, want.known, `${JSON.stringify(lead)} known`);
      }
    }
  });
});

describe("Today eligibility review and pay provenance", () => {
  const pendingStudy = () => ({ id: 31, source: "userinterviews", kind: "study", title: "Participant screening interview", url: "https://www.userinterviews.com/studies/31", pay_text: "$200 for 60 minutes", pay_usd: 200, hourly_usd: 200, hours: 1, fit: 5, fit_note: "Norway and participant requirements unverified", status: "new", notes: "", score: 0, eligibility: { status: "unknown", reason: "Study eligibility needs confirmation" }, pay_basis: "stated_duration" });
  it("puts unknown studies in review without an Applied action, even in a stale recommendations payload", async () => {
    const payload = todayFixture();
    payload.leads.push(pendingStudy());
    payload.needs_review = [pendingStudy()];
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, payload] } });
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    const recommended = out.slice(out.indexOf('aria-labelledby="today-leads-h"'), out.indexOf('aria-labelledby="today-review-h"'));
    assert.ok(recommended.includes("Best first. The score is the pay per hour times how well the work fits. Unclear pay counts half."));
    assert.ok(!recommended.includes("Participant screening interview"));
    assert.ok(out.includes("Check before spending time") && out.includes("Study eligibility needs confirmation"));
    assert.ok(out.includes("Not recommended yet. Look up the country rule, the deadline and how they pay before you spend time."));
    assert.equal((out.match(/data-lead-id="31"/g) || []).length, 1, "review duplicates collapse");
    assert.ok(out.includes('data-today-act="eligibility" data-id="31">Review eligibility</button>'));
    assert.ok(!out.includes('data-id="31" data-status="applied"'));
    assert.ok(out.includes("Rate from stated pay and duration"));
  });
  it("requires the checked source requirements and a valid fit before confirming eligibility", async () => {
    const payload = todayFixture();
    payload.needs_review = [pendingStudy()];
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, payload] } });
    await app.settle();
    clickToday(app, todayButton({ todayAct: "eligibility", id: "31" }));
    assert.equal(app.$("#modal").open, true);
    assert.ok(app.$("#modal-form").innerHTML.includes("Norway is eligible"));
    assert.equal(fetched(app, "PATCH", "/api/leads/31").length, 0);
    app.$("#m-eligibility-fit").value = "8";
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-confirm-eligibility" } });
    await app.settle();
    assert.equal(fetched(app, "PATCH", "/api/leads/31").length, 0, "an unchecked requirements box cannot confirm");
    app.$("#m-eligible").checked = true;
    app.$("#m-eligibility-fit").value = "5";
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-confirm-eligibility" } });
    await app.settle();
    assert.equal(fetched(app, "PATCH", "/api/leads/31").length, 0, "an unsuitable fit cannot confirm");
    app.$("#m-eligibility-fit").value = "8";
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-confirm-eligibility" } });
    await app.settle();
    assert.deepEqual(fetched(app, "PATCH", "/api/leads/31").map(f => f.body), [{ eligibility: "confirmed", fit: 8 }]);
    assert.equal(app.$("#modal").open, false);
    assert.equal(fetched(app, "POST", "/api/money").length, 0);
    assert.equal(app.$("#toast").textContent, "Eligibility confirmed. No application sent.");
  });
  it("shows collector status on Today while hiding the historical research badge and trigger", async () => {
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    assert.equal(app.$("#agent-pill").classList.contains("hidden"), true);
    assert.equal(app.$("#btn-run").classList.contains("hidden"), true);
    assert.equal(app.$("#today-collector-status").textContent, "job search: ok");
    app.tabs[3].click();
    await app.settle();
    assert.equal(app.$("#today-collector-status").classList.contains("hidden"), true);
    assert.equal(app.$("#agent-pill").classList.contains("hidden"), false);
    assert.ok(!app.$("#runs-body").innerHTML.includes("first cron pass lands within 6h"));
  });
  it("keeps the job search pill hidden while /api/today is loading or failed on boot", async () => {
    let resolveToday;
    const loading = bootDashboard({
      token: "tok",
      routes: { "/api/today": () => new Promise((r) => { resolveToday = r; }) },
    });
    assert.equal(loading.$("#today-collector-status").classList.contains("hidden"), true, "pill must stay hidden while /api/today is loading");
    resolveToday([200, todayFixture()]);
    await loading.settle();
    assert.equal(loading.$("#today-collector-status").classList.contains("hidden"), false, "pill must appear once /api/today loads");
    assert.equal(loading.$("#today-collector-status").textContent, "job search: ok");

    // Sign out, then sign back in while /api/today is still pending: pill must stay hidden until new data arrives.
    loading.$("#btn-admin").click();
    Object.assign(loading.$("#m-token"), { value: "" });
    loading.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await loading.settle();
    assert.equal(loading.$("#today-collector-status").classList.contains("hidden"), true, "pill must hide on sign-out");

    loading.$("#btn-admin").click();
    Object.assign(loading.$("#m-token"), { value: "tok2" });
    loading.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    assert.equal(loading.$("#today-collector-status").classList.contains("hidden"), true, "pill must stay hidden while re-signed-in /api/today loads");
    resolveToday([200, todayFixture()]);
    await loading.settle();
    assert.equal(loading.$("#today-collector-status").classList.contains("hidden"), false, "pill must reappear once new /api/today loads");

    const failed = bootDashboard({ token: "tok", routes: { "/api/today": [500, { error: "down" }] } });
    await failed.settle();
    assert.equal(failed.$("#today-collector-status").classList.contains("hidden"), true, "pill must stay hidden when /api/today fails on boot");
  });
});

describe("lead rate currency and range disclosure", () => {
  it("shows a conversion or range midpoint as an approximation beside the original pay", async () => {
    const payload = todayFixture();
    payload.leads[0] = { ...payload.leads[0], pay_text: "£45/hr", hourly_usd: 59, pay_basis: "stated_hourly" };
    payload.leads.push({ ...payload.leads[0], id: 42, pay_text: "$40-60/hr", hourly_usd: 50 });
    const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, payload] } });
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    assert.ok(out.includes("£45/hr") && out.includes("≈ $59/h converted"));
    assert.ok(out.includes("$40-60/hr") && out.includes("≈ $50/h midpoint"));
    assert.ok(out.includes("not a promised rate"));
  });
});

describe("Start tab: public-first layout, full brief, products, archive and hostile data", () => {
  const mkOpp = (id, over = {}) => ({
    id, slug: `idea-${id}`, title: `Idea ${id}`, one_liner: `One-liner ${id}`, category: "services",
    status: "backlog", value: 7, effort: 3, confidence: 7, fit: 8, score: 1000 - id * 50,
    est_monthly_low: 1400, est_monthly_high: 4500, time_to_first_dollar: "1-2 weeks",
    capital_needed: "$0", source_url: "", brief_summary: `Short summary ${id}`,
    brief_first_steps: `1. Short step ${id}`, needs_review: 0,
    updated_at: `2026-12-${String(Math.min(28, 10 + id)).padStart(2, "0")}T10:00:00Z`,
    ...over,
  });

  const sampleOpportunities = () => {
    const active = [
      mkOpp(1, { title: "Top Plan", one_liner: "Apply at https://work.mercor.com/jobs/1 today.", score: 9500, status: "testing", brief_summary: "List summary fallback", brief_first_steps: "1. List step fallback" }),
      ...Array.from({ length: 7 }, (_, i) => mkOpp(2 + i, { title: `Next ${i + 1}`, score: 8000 - i * 100, est_monthly_low: i === 0 ? 0 : 500, est_monthly_high: i === 0 ? 0 : 2000, brief_first_steps: `1. Do next ${i + 1}\n2. Second` })),
    ];
    const paused = Array.from({ length: 6 }, (_, i) => mkOpp(20 + i, {
      status: "paused", title: `Paused ${i + 1}`, score: 99999,
      brief_summary: i === 0 ? "" : `Paused brief ${i + 1}`,
      one_liner: `Paused one-liner ${i + 1}`,
      updated_at: `2026-12-${String(10 + i).padStart(2, "0")}T10:00:00Z`,
    }));
    const killed = Array.from({ length: 14 }, (_, i) => mkOpp(40 + i, {
      status: "killed", title: `Killed ${i + 1}`, score: 99999,
      brief_summary: `Killed reason ${i + 1}`,
      updated_at: `2026-12-${String(10 + i).padStart(2, "0")}T10:00:00Z`,
    }));
    return [...paused, ...killed, ...active];
  };

  const sampleFullDetail = () => ({
    opportunity: mkOpp(1, { title: "Top Plan", notes: "Full notes" }),
    briefs: [{
      version: 1,
      summary: "Full summary explaining why this pays fastest.",
      risks: "Need to verify at https://verify.example.com/rules before starting.",
      first_steps: "1. Open https://work.mercor.com/jobs/apply and complete your profile.\n2. Take the test.\n3. Track responses.",
      sources_json: JSON.stringify([{ title: "Mercor roles", url: "https://work.mercor.com/explore" }]),
    }],
    experiments: [],
  });

  const sampleProducts = (minsAgo = 12, apify = { tools: 22, tools_used_30d: 2 }, partnerClicks = { days: 30, clicks: 12 }) => ({
    checked_at: new Date(Date.now() - minsAgo * 60000 - 15000).toISOString(),
    apify,
    partner_clicks: partnerClicks,
    products: [
      { id: "apify", name: "Apify tools", url: "https://apify.com/vimplement", group: "self", text: "Small paid tools.", price: "Per result", state: "up" },
      { id: "ehf-kit", name: "E-invoice kit", url: "https://www.vimplement.no/ehf", group: "self", text: "Ready import file.", price: "NOK 790, once", state: "down" },
      { id: "partner-links", name: "Affiliate links", url: "https://vimplement-tools.pages.dev/compliance-audit/", group: "self", text: "Links to other companies.", state: "up" },
      { id: "angle-lab", name: "Angle Lab", url: "https://specads.pages.dev/", group: "work", text: "Five short video ads.", state: "up" },
      { id: "free-checks", name: "Free online checks", url: "https://vimplement-tools.pages.dev/", group: "demo", text: "22 free checks.", state: "up" },
      { id: "storewatch", name: "StoreWatch", url: "https://storewatch-app.pages.dev/", group: "demo", text: "Tells a shop when a competitor on Shopify changes a price or runs out of stock. Free to try, no payment yet.", state: "up" },
      { id: "vinvest", name: "VInvest", url: "https://vlinvest.pages.dev/", group: "demo", text: "Portfolio planning.", state: "unknown" },
    ],
  });

  it("header copy, Start label/aria-label, hidden collector pill, and mobile button targets", () => {
    assert.ok(html.includes('<p class="lede">What runs by itself comes first, then what needs your time.</p>'));
    assert.ok(html.includes('<meta name="description" content="What runs by itself comes first, then what needs your time.">'));
    assert.ok(html.includes('<button class="tab active" data-tab="today" type="button">Start</button>'));
    assert.ok(html.includes('<section id="tab-today" class="tabpanel" aria-label="Start">'));
    assert.ok(html.includes('id="today-collector-status"') && html.includes('class="agent-pill hidden" id="today-collector-status"'));
    assert.ok(!html.includes("collector: sign in"), "header must not show 'collector: sign in'");
    const mobile = css.slice(css.indexOf("@media (max-width: 760px)"));
    assert.ok(mobile.includes("min-height: 40px"), "mobile buttons on Start tab must be at least 40px high");
  });

  it("linkifyText turns plain https URLs into host-name links and escapes everything else", () => {
    const escStart = js.indexOf("const esc = ");
    const escEnd = js.indexOf("// Only plain web links", escStart);
    const safeStart = js.indexOf("const safeUrl");
    const safeEnd = js.indexOf("const API_READ_TIMEOUT_MS", safeStart);
    const fnStart = js.indexOf("function linkifyText");
    const fnEnd = js.indexOf("function monthlyRangeText", fnStart);
    const linkifyText = new Function(`${js.slice(escStart, escEnd)}\n${js.slice(safeStart, safeEnd)}\n${js.slice(fnStart, fnEnd)}\nreturn linkifyText;`)();
    assert.equal(
      linkifyText("Apply at https://work.mercor.com/jobs/123."),
      'Apply at <a href="https://work.mercor.com/jobs/123" target="_blank" rel="noreferrer">work.mercor.com</a>.'
    );
    assert.equal(
      linkifyText('<script>x</script> "quote" https://a.test/x?a=1&b=2'),
      '&lt;script&gt;x&lt;/script&gt; &quot;quote&quot; <a href="https://a.test/x?a=1&amp;b=2" target="_blank" rel="noreferrer">a.test</a>'
    );
    assert.equal(linkifyText("javascript:alert(1)"), "javascript:alert(1)");
    assert.equal(linkifyText("broken https:// here"), "broken https:// here");
  });

  it("without a token: renders sign-in line, Runs by itself, Needs your time, What is online besides, On hold (closed) and Dropped (closed), with zero /api/today requests", async () => {
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: sampleOpportunities() }],
        "/api/opportunities/1": [200, sampleFullDetail()],
        "/api/products": [200, sampleProducts(12)],
      },
    });
    await app.settle();
    assert.equal(fetched(app, "GET", "/api/today").length, 0, "must not call /api/today without a token");
    assert.equal(fetched(app, "GET", "/api/opportunities/1").length, 1, "must read the top idea full brief once");
    const out = app.$("#today-root").innerHTML;
    const order = [
      "Your money and open jobs are private.",
      "Runs by itself",
      "Needs your time",
      "Do this first",
      "Then, in this order",
      "What is online besides",
      "On hold (6)",
      "Dropped (14)",
    ].map((t) => out.indexOf(t));
    assert.ok(order.every((i) => i !== -1), `missing a public block: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, "public blocks must render in exact order");
    assert.equal(out.split('data-today-act="admin"').length - 1, 1, "exactly one Sign in button");
    // Block 1: Runs by itself
    assert.ok(out.includes("Online now, with no work from you. They earn only when someone finds them."));
    assert.ok(out.includes(">Up</span>") && out.includes('<span class="pill st-error">Not answering</span>') && out.includes(">Not checked</span>"));
    assert.ok(out.includes("Per result · 22 tools, 2 of them used in the last 30 days"));
    assert.ok(out.includes("NOK 790, once") && out.includes("12 clicks in 30 days"));
    assert.ok(out.includes("Checked 12 minutes ago"));
    // Block 2: Needs your time (Do this first + Then, in this order)
    assert.ok(out.includes("Top Plan"), "top active idea must win over higher-scored paused/killed ideas");
    assert.ok(out.includes("$1,400 to $4,500 a month"), "monthly range formatted cleanly");
    assert.ok(out.includes("Cost to start: $0") && out.includes("First money: 1-2 weeks"));
    assert.ok(out.includes('<ol class="plan-steps">') && out.includes('<a href="https://work.mercor.com/jobs/apply" target="_blank" rel="noreferrer">work.mercor.com</a>'));
    assert.ok(out.includes("Why this one") && out.includes("Full summary explaining why this pays fastest."));
    assert.ok(out.includes("Know this") && out.includes('<a href="https://verify.example.com/rules" target="_blank" rel="noreferrer">verify.example.com</a>'));
    assert.ok(out.includes("Sources") && out.includes('<a href="https://work.mercor.com/explore" target="_blank" rel="noreferrer">Mercor roles</a>'));
    assert.ok(out.includes('data-today-act="line" data-id="1">Open the full plan</button>'));
    const nextSection = out.slice(out.indexOf("Then, in this order"), out.indexOf("What is online besides"));
    assert.ok(nextSection.includes("Next 1") && nextSection.includes("Next 6") && !nextSection.includes("Next 7"), "must show at most 6 next ideas");
    assert.ok(!nextSection.includes("Paused 1") && !nextSection.includes("Killed 1") && !nextSection.includes("Top Plan"));
    assert.ok(!nextSection.includes("$0 a month"), "must omit monthly range when both numbers are 0");
    assert.ok(nextSection.includes("$500 to $2,000 a month") && nextSection.includes("First step: Do next 2"));
    // Block 3: What is online besides
    assert.ok(out.includes("Paid work, one order at a time") && out.includes("Angle Lab") && out.includes("Demos") && out.includes("VInvest"));
    const demosSection = out.slice(out.indexOf("Demos"));
    assert.ok(demosSection.indexOf("Free online checks") < demosSection.indexOf("StoreWatch"), "StoreWatch must appear in Demos after Free online checks");
    // Blocks 4 & 5: On hold and Dropped both start closed (aria-expanded="false") with counts in heading.
    assert.ok(out.includes('data-group="paused" aria-expanded="false"'));
    assert.ok(out.includes('data-group="killed" aria-expanded="false"'));
    assert.ok(!out.includes("Paused 6") && !out.includes("Killed 14"), "closed archive groups must not list their items");
    // Opening On hold and Dropped reveals items newest first with cleaned reasons.
    clickToday(app, todayButton({ todayAct: "archive-toggle", group: "paused" }));
    clickToday(app, todayButton({ todayAct: "archive-toggle", group: "killed" }));
    const opened = app.$("#today-root").innerHTML;
    assert.ok(opened.includes('data-group="paused" aria-expanded="true"'));
    assert.ok(opened.includes('data-group="killed" aria-expanded="true"'));
    const pausedSection = opened.slice(opened.indexOf("On hold (6)"), opened.indexOf("Dropped (14)"));
    assert.ok(pausedSection.indexOf("Paused 6") < pausedSection.indexOf("Paused 2"), "newest updated_at must come first");
    assert.ok(pausedSection.includes("Paused one-liner 1"), "missing brief falls back to one-liner");
    const droppedSection = opened.slice(opened.indexOf("Dropped (14)"));
    assert.ok(droppedSection.indexOf("Killed 14") < droppedSection.indexOf("Killed 10"), "newest dropped must come first");
    // Clicking "Open the full plan" opens the drawer.
    clickToday(app, todayButton({ todayAct: "line", id: "1" }));
    await app.settle();
    assert.equal(app.$("#drawer").classList.contains("hidden"), false, "Open the full plan must open the drawer");
  });

  it("falls back to shortened list texts when full brief fails, and keeps the rest when /api/products fails or apify is null", async () => {
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [mkOpp(1, { title: "Only Active", est_monthly_low: 0, est_monthly_high: 0, brief_first_steps: "1. Fallback step", brief_summary: "Fallback summary" })] }],
        "/api/opportunities/1": [500, { error: "boom" }],
        "/api/products": [500, { error: "down" }],
      },
    });
    await app.settle();
    assert.ok(app.$("#today-root").innerHTML.includes("Checking the sites..."), "must keep checking while waiting to retry");
    const retry = app.timers.filter((t) => t.ms === 1500);
    assert.equal(retry.length, 1, "must schedule one retry after 1.5s");
    retry[0].fn();
    await app.settle();
    const out = app.$("#today-root").innerHTML;
    assert.ok(out.includes("Only Active") && out.includes("Fallback step") && out.includes("Fallback summary"), "list texts must show when full brief fails");
    assert.ok(!out.includes("a month"), "must omit monthly range when both numbers are 0");
    assert.ok(!out.includes("Then, in this order"), "must omit Then, in this order when there are no other active ideas");
    assert.ok(out.includes("Could not check the sites right now."), "products failure message missing");
    assert.ok(!out.includes(">Up</span>") && !out.includes("Paid work, one order at a time"), "products failure must show nothing false");

    // Apify numbers missing -> stats line omitted cleanly, price stays.
    const noApify = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [] }],
        "/api/products": [200, sampleProducts(5, null, null)],
      },
    });
    await noApify.settle();
    const out2 = noApify.$("#today-root").innerHTML;
    assert.ok(out2.includes("Apify tools") && out2.includes("Per result") && !out2.includes("used in the last 30 days"), "missing apify stats must leave that part out");
    assert.ok(out2.includes("Affiliate links") && !out2.includes("clicks in"), "missing partner clicks must leave that line out");
  });

  it("retries /api/products once: shows products on second try without ever showing the error", async () => {
    let productCalls = 0;
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [] }],
        "/api/products": () => (++productCalls === 1 ? [500, { error: "blip" }] : [200, sampleProducts(3)]),
      },
    });
    const selfSlot = app.$("#today-root").querySelector('[data-today-slot="public-self"]');
    const seenHtml = [selfSlot.innerHTML];
    const origDesc = Object.getOwnPropertyDescriptor(selfSlot, "innerHTML");
    Object.defineProperty(selfSlot, "innerHTML", {
      get: () => origDesc.get.call(selfSlot),
      set: (v) => { seenHtml.push(String(v ?? "")); origDesc.set.call(selfSlot, v); },
      configurable: true,
    });
    await app.settle();
    assert.equal(productCalls, 1, "only the first call runs before the wait");
    assert.ok(selfSlot.innerHTML.includes("Checking the sites..."), "block must keep saying Checking the sites... during the wait");
    const retry = app.timers.filter((t) => t.ms === 1500);
    assert.equal(retry.length, 1, "must schedule one 1.5s retry");

    retry[0].fn();
    await app.settle();
    assert.equal(productCalls, 2, "must make one retry call");
    assert.ok(selfSlot.innerHTML.includes("Apify tools") && selfSlot.innerHTML.includes(">Up</span>"), "second try must show the products");
    assert.ok(seenHtml.every((h) => !h.includes("Could not check the sites right now.")), "error text must never have appeared");
    assert.equal(app.timers.filter((t) => t.ms === 1500).length, 1, "must not schedule another retry after success");
  });

  it("shows the products error after exactly two failed calls and stops retrying", async () => {
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [] }],
        "/api/products": [500, { error: "down" }],
      },
    });
    await app.settle();
    assert.equal(fetched(app, "GET", "/api/products").length, 1);
    assert.ok(app.$("#today-root").innerHTML.includes("Checking the sites..."));
    assert.ok(!app.$("#today-root").innerHTML.includes("Could not check the sites right now."));

    const retries = app.timers.filter((t) => t.ms === 1500);
    assert.equal(retries.length, 1, "must schedule one 1.5s retry");
    retries[0].fn();
    await app.settle();

    assert.equal(fetched(app, "GET", "/api/products").length, 2, "must make exactly two calls");
    assert.equal(app.timers.filter((t) => t.ms === 1500).length, 1, "must not retry again after second failure");
    assert.ok(app.$("#today-root").innerHTML.includes("Could not check the sites right now."));
  });

  it("lets a newer refresh started during the products retry wait win", async () => {
    // Sub-case 1: newer refresh finishes before the older wait ends.
    let calls1 = 0;
    let health1 = 0;
    const newerProducts = {
      checked_at: new Date().toISOString(),
      apify: null,
      partner_clicks: null,
      products: [
        { id: "fresh-1", name: "Freshly Checked Tool", url: "https://fresh.test/", group: "self", text: "Newer result.", state: "up" },
      ],
    };
    const app1 = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [] }],
        "/api/health": () => (++health1 === 1 ? [500, { error: "blip" }] : [200, { ok: true }]),
        "/api/products": () => {
          calls1++;
          if (calls1 === 1) return [500, { error: "first failed" }];
          if (calls1 === 2) return [200, newerProducts];
          return [500, { error: "stale retry must not run" }];
        },
      },
    });
    await app1.settle();
    const wait1 = app1.timers.filter((t) => t.ms === 1500);
    assert.equal(wait1.length, 1);
    app1.$("#api-retry").click();
    await app1.settle();
    assert.equal(calls1, 2);
    assert.ok(app1.$("#today-root").innerHTML.includes("Freshly Checked Tool"));

    wait1[0].fn();
    await app1.settle();
    assert.equal(calls1, 2, "stale refresh must not retry after a newer refresh started");
    assert.ok(app1.$("#today-root").innerHTML.includes("Freshly Checked Tool"));
    assert.ok(!app1.$("#today-root").innerHTML.includes("Could not check the sites right now."));

    // Sub-case 2: newer refresh is still in flight when the older wait ends.
    let calls2 = 0;
    let health2 = 0;
    let resolveSecond;
    const pendingWinner = {
      checked_at: new Date().toISOString(),
      apify: null,
      partner_clicks: null,
      products: [
        { id: "fresh-2", name: "Second Winner", url: "https://winner.test/", group: "self", text: "Latest.", state: "up" },
      ],
    };
    const app2 = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [] }],
        "/api/health": () => (++health2 === 1 ? [500, { error: "blip" }] : [200, { ok: true }]),
        "/api/products": () => {
          calls2++;
          if (calls2 === 1) return [500, { error: "first failed" }];
          if (calls2 === 2) return new Promise((r) => { resolveSecond = r; });
          return [500, { error: "stale retry must not run" }];
        },
      },
    });
    await app2.settle();
    const wait2 = app2.timers.filter((t) => t.ms === 1500);
    assert.equal(wait2.length, 1);
    app2.$("#api-retry").click();
    await app2.settle();
    assert.equal(calls2, 2);

    wait2[0].fn();
    await app2.settle();
    assert.equal(calls2, 2, "stale refresh must stop immediately when a newer refresh is in flight");
    assert.ok(app2.$("#today-root").innerHTML.includes("Checking the sites..."));

    resolveSecond([200, pendingWinner]);
    await app2.settle();
    assert.ok(app2.$("#today-root").innerHTML.includes("Second Winner"));
    assert.ok(!app2.$("#today-root").innerHTML.includes("Could not check the sites right now."));
  });

  it("with a token: renders full order including Check before spending time, public blocks, Job search sources + old marker, without wiping private DOM or open archive on partial repaint", async () => {
    const payload = todayFixture();
    payload.needs_review = [{ id: 31, source: "userinterviews", kind: "study", title: "Verify study", url: "https://www.userinterviews.com/studies/31", pay_text: "$100", fit: 5, status: "new", notes: "", score: 0, eligibility: { status: "unknown", reason: "Check Norway" } }];
    const recentIso = new Date(Date.now() - 2 * 86400000).toISOString();
    const oldIso = new Date(Date.now() - 25 * 86400000).toISOString();
    payload.sources = [
      { source: "mercor", last_seen: "2026-12-28T06:00:00Z" },
      { source: "alignerr", last_seen: recentIso },
      { source: "dataannotation", last_seen: oldIso },
    ];
    let resolveProducts;
    const app = bootDashboard({
      token: "tok",
      routes: {
        "/api/today": [200, payload],
        "/api/opportunities?limit=200": [200, { opportunities: sampleOpportunities() }],
        "/api/opportunities/1": [200, sampleFullDetail()],
        "/api/products": () => new Promise((r) => { resolveProducts = r; }),
      },
    });
    await app.settle();
    // Open Dropped and verify private-top + open archive stay intact when products arrive.
    const privateSlot = app.$("#today-root").querySelector('[data-today-slot="private-top"]');
    const archiveSlot = app.$("#today-root").querySelector('[data-today-slot="public-archive"]');
    clickToday(app, todayButton({ todayAct: "archive-toggle", group: "killed" }));
    assert.ok(archiveSlot.innerHTML.includes('data-group="killed" aria-expanded="true"'));
    const privateBefore = privateSlot.innerHTML;

    // Now products arrive: must update only public-self and public-other without touching private-top or public-archive.
    resolveProducts([200, sampleProducts(12)]);
    await app.settle();
    assert.equal(privateSlot.innerHTML, privateBefore, "arriving products must not wipe private-top");
    assert.ok(archiveSlot.innerHTML.includes('data-group="killed" aria-expanded="true"'), "arriving products must not close an opened archive group");

    // Verify full rendered order and that an opportunities repaint preserves opened archive groups.
    let healthCalls = 0;
    const app2 = bootDashboard({
      token: "tok",
      routes: {
        "/api/today": [200, payload],
        "/api/opportunities?limit=200": [200, { opportunities: sampleOpportunities() }],
        "/api/opportunities/1": [200, sampleFullDetail()],
        "/api/products": [200, sampleProducts(12)],
        "/api/health": () => (++healthCalls === 1 ? [500, { error: "blip" }] : [200, { ok: true }]),
      },
    });
    await app2.settle();
    const out = app2.$("#today-root").innerHTML;
    const order = [
      "Money received",
      "Open paid work",
      "In progress",
      "Check before spending time",
      "Runs by itself",
      "Needs your time",
      "Do this first",
      "Then, in this order",
      "What is online besides",
      "On hold (6)",
      "Dropped (14)",
      "Job search",
    ].map((h) => out.indexOf(h));
    assert.ok(order.every((i) => i !== -1), `missing a section in signed-in view: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, "signed-in sections must follow exact spec order");
    assert.ok(!out.includes("Product lines"), "Product lines must not render");
    assert.ok(out.includes("mercor, last seen 28 Dec"), "job search must show formatted last-seen date");
    const daAt = out.indexOf("dataannotation, last seen");
    const daLine = out.slice(daAt, out.indexOf("</li>", daAt));
    assert.ok(daLine.includes(">old</span>"), "sources older than 14 days must be marked old");
    const alAt = out.indexOf("alignerr, last seen");
    const alLine = out.slice(alAt, out.indexOf("</li>", alAt));
    assert.ok(!alLine.includes(">old</span>"), "fresh sources must not be marked old");

    // Re-running opportunities refresh while an archive group is open must keep it open.
    const archiveSlot2 = app2.$("#today-root").querySelector('[data-today-slot="public-archive"]');
    clickToday(app2, todayButton({ todayAct: "archive-toggle", group: "killed" }));
    assert.ok(archiveSlot2.innerHTML.includes('data-group="killed" aria-expanded="true"'));
    app2.$("#api-retry").click();
    await app2.settle();
    assert.ok(archiveSlot2.innerHTML.includes('data-group="killed" aria-expanded="true"'), "opportunities repaint must preserve opened archive group");
  });

  it("escapes hostile markup and blocks javascript: URLs in titles, steps, sources and products", async () => {
    const hostileOpp = mkOpp(1, {
      title: '<script>alert("t")</script> "quotes"',
      one_liner: "Try javascript:alert(1) or 'quoted'",
      brief_summary: "<img src=x onerror=alert(1)>",
      brief_first_steps: "1. <script>step()</script>",
    });
    const hostileNext = mkOpp(2, {
      title: "<svg onload=alert(1)>",
      one_liner: 'javascript:alert(2) "bad"',
      brief_first_steps: "1. Visit javascript:alert(3)",
    });
    const hostileKilled = mkOpp(3, {
      status: "killed",
      title: "<b>Dead</b>",
      brief_summary: "<script>dead()</script>",
    });
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [hostileOpp, hostileNext, hostileKilled] }],
        "/api/opportunities/1": [200, {
          opportunity: hostileOpp,
          briefs: [{
            version: 1,
            summary: "<script>sum()</script>",
            risks: '<b>risk</b> "q"',
            first_steps: '1. Run <script>x</script> at https://safe.example/"onclick="bad() and javascript:alert(1)',
            sources_json: JSON.stringify([
              { title: '<script>src</script>', url: "javascript:alert(1)" },
              { title: "", url: "javascript:alert(2)" },
            ]),
          }],
          experiments: [],
        }],
        "/api/products": [200, {
          checked_at: new Date().toISOString(),
          apify: null,
          partner_clicks: null,
          products: [
            { id: "evil", name: '<script>prod()</script>', url: "javascript:alert(1)", group: "self", text: '<img src=x onerror=alert(1)> "q"', price: "<b>price</b>", state: "up" },
          ],
        }],
      },
    });
    await app.settle();
    clickToday(app, todayButton({ todayAct: "archive-toggle", group: "killed" }));
    const out = app.$("#today-root").innerHTML;
    assert.ok(!out.includes("<script>"), "raw <script> must never appear in Start HTML");
    assert.ok(!out.includes("<img "), "raw <img> must never appear in Start HTML");
    assert.ok(!out.includes("<svg "), "raw <svg> must never appear in Start HTML");
    assert.ok(!out.includes('href="javascript:'), "javascript: must never become an href");
    assert.ok(!out.includes('onclick="bad()'), "quotes must never break out of href attributes");
    assert.ok(out.includes("&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;"), "escaped title must still render safely");
    assert.ok(out.includes("&lt;script&gt;prod()&lt;/script&gt;"), "escaped product name must still render safely");
    assert.ok(out.includes("&lt;b&gt;price&lt;/b&gt;"), "escaped price must still render safely");
    assert.ok(out.includes("&lt;script&gt;dead()&lt;/script&gt;"), "escaped dropped reason must still render safely");
    assert.ok(out.includes('<a href="https://safe.example/" target="_blank" rel="noreferrer">safe.example</a>&quot;onclick=&quot;bad()'));
  });
});

describe("Round 2 fixes: ranges, job search copy, modals, sign-in scroll, words and _headers", () => {
  it("formats monthly ranges honestly for 0-to-high, low-only, equal, range and empty", () => {
    const grpStart = js.indexOf("const groupThousands");
    const grpEnd = js.indexOf("// Ledger amounts", grpStart);
    const usdStart = js.indexOf("const usdWhole");
    const usdEnd = js.indexOf("// Plain https", usdStart);
    const fnStart = js.indexOf("function monthlyRangeText");
    const fnEnd = js.indexOf("function parseStepsList", fnStart);
    const monthlyRangeText = new Function(
      `${js.slice(grpStart, grpEnd)}\n${js.slice(usdStart, usdEnd)}\n${js.slice(fnStart, fnEnd)}\nreturn monthlyRangeText;`
    )();
    assert.equal(monthlyRangeText(0, 5000), "up to $5,000 a month");
    assert.equal(monthlyRangeText(null, 5000), "up to $5,000 a month");
    assert.equal(monthlyRangeText(200, 0), "from $200 a month");
    assert.equal(monthlyRangeText(200, null), "from $200 a month");
    assert.equal(monthlyRangeText(200, 200), "$200 a month");
    assert.equal(monthlyRangeText(1400, 4500), "$1,400 to $4,500 a month");
    assert.equal(monthlyRangeText(0, 0), "");
    assert.equal(monthlyRangeText(null, ""), "");
  });

  it("uses First money: label, updated footer copy, Sign in / Signed in header button and _headers", async () => {
    assert.ok(html.includes("<span>AIMoney Lab · stopped ideas stay listed with the reason</span>"), "footer copy mismatch");
    assert.ok(!html.includes("scores recompute on every write"), "old footer text must be gone");
    assert.ok(html.includes('<button id="btn-admin" class="btn" type="button">Sign in</button>'), "header button must default to Sign in");
    assert.ok(!js.includes("Time to first money:"), "old Time to first money label must be replaced with First money:");

    const headers = readFileSync(join(ROOT, "_headers"), "utf8");
    assert.ok(headers.includes("/*"), "_headers must target /*");
    assert.ok(headers.includes("X-Robots-Tag: noindex, nofollow"), "_headers must block search indexing");
    assert.ok(headers.includes("X-Frame-Options: DENY"), "_headers must deny framing");
    assert.ok(headers.includes("Referrer-Policy: same-origin"), "_headers must set Referrer-Policy");

    const signedOut = bootDashboard();
    await signedOut.settle();
    assert.equal(signedOut.$("#btn-admin").textContent, "Sign in");

    const signedIn = bootDashboard({ token: "tok", routes: { "/api/today": [200, todayFixture()] } });
    await signedIn.settle();
    assert.equal(signedIn.$("#btn-admin").textContent, "Signed in");
  });

  it("renders human-readable job search line for 0, 1, 2+ jobs and hides raw details unless non-ok", async () => {
    const mkRun = (status, added, error) => ({
      ...todayFixture(),
      collector: { started_at: "2026-12-28T23:04:00Z", finished_at: "2026-12-28T23:05:00Z", status, added, error },
    });

    for (const [added, expected] of [
      [0, "Last run 28 Dec 23:05, no new jobs."],
      [1, "Last run 28 Dec 23:05, 1 new job."],
      [2, "Last run 28 Dec 23:05, 2 new jobs."],
    ]) {
      const app = bootDashboard({ token: "tok", routes: { "/api/today": [200, mkRun("ok", added, "mercor:ok:18 seen:mercor=368")] } });
      await app.settle();
      const out = app.$("#today-root").innerHTML;
      assert.ok(out.includes(expected), `expected ${expected}, got: ${out}`);
      assert.ok(!out.includes("mercor:ok:18"), "ok run must not print raw collector markers on Start");
      assert.ok(!out.includes("Some sources did not answer."));
      assert.ok(!out.includes("<summary>Details</summary>"));
      assert.equal(app.$("#today-collector-status").textContent, "job search: ok");
    }

    const failApp = bootDashboard({
      token: "tok",
      routes: { "/api/today": [200, mkRun("error", 0, "mercor:fail:HTTP_503 <script>x</script>")] },
    });
    await failApp.settle();
    const out = failApp.$("#today-root").innerHTML;
    assert.ok(out.includes("Last run 28 Dec 23:05, no new jobs. Some sources did not answer."));
    assert.ok(out.includes('<details class="job-details"><summary>Details</summary>'), "non-ok details must start closed");
    assert.ok(!out.includes("<details class=\"job-details\" open"), "non-ok details must not start open");
    assert.ok(out.includes("mercor:fail:HTTP_503 &lt;script&gt;x&lt;/script&gt;"), "raw detail text must be escaped");
  });

  it("all five modals use type=button Cancel so Enter triggers the main submit button while Cancel and Escape save nothing", async () => {
    assert.ok(!js.includes('value="cancel" formnovalidate type="submit"'), "no modal may keep Cancel as the first submit button");
    assert.equal(js.split('data-modal-cancel="1" type="button">Cancel</button>').length - 1, 5, "all five modals must use a type=button Cancel");
    for (const reqField of ['id="m-eligible" type="checkbox" required', 'id="m-amount" required', 'id="m-title" required', 'id="m-name" required']) {
      assert.ok(js.includes(reqField), `modal lost required attribute: ${reqField}`);
    }

    // Cancel click closes the sign-in modal without saving anything or calling /api/today.
    const app = bootDashboard({ routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    app.$("#btn-admin").click();
    assert.equal(app.$("#modal").open, true);
    const modalHtml = app.$("#modal-form").innerHTML;
    assert.ok(modalHtml.includes("<h3>Sign in</h3>"), "sign-in modal heading mismatch");
    assert.ok(modalHtml.includes("Paste the admin token. It stays in this browser only."), "sign-in modal copy mismatch");
    Object.assign(app.$("#m-token"), { value: "unsaved-tok" });
    app.$("#modal-form").dispatch("click", { target: { dataset: { modalCancel: "1" }, closest: () => null } });
    await app.settle();
    assert.equal(app.$("#modal").open, false, "Cancel must close the modal");
    assert.equal(app.store.has("aimoney_admin"), false, "Cancel must not store the token");
    assert.equal(fetched(app, "GET", "/api/today").length, 0, "Cancel must not load private data");
    assert.equal(app.$("#btn-admin").textContent, "Sign in");

    // Escape (dialog close without submit) saves nothing.
    clickToday(app, todayButton({ todayAct: "admin" }));
    Object.assign(app.$("#m-token"), { value: "esc-tok" });
    app.$("#modal").close();
    await app.settle();
    assert.equal(app.store.has("aimoney_admin"), false, "Escape must not store the token");
    assert.equal(fetched(app, "GET", "/api/today").length, 0, "Escape must not load private data");

    // Enter submits the form via its single default submit button (submitter #m-save or null), saves token, loads private part, updates button and toasts.
    clickToday(app, todayButton({ todayAct: "admin" }));
    Object.assign(app.$("#m-token"), { value: "enter-tok" });
    app.$("#modal-form").dispatch("submit", { submitter: null });
    await app.settle();
    assert.equal(app.$("#modal").open, false, "Enter submit must close the modal");
    assert.equal(app.store.get("aimoney_admin"), "enter-tok", "Enter submit must store the token");
    assert.equal(app.$("#toast").textContent, "Signed in");
    assert.equal(app.$("#btn-admin").textContent, "Signed in");
    assert.equal(fetched(app, "GET", "/api/today").length, 1, "Enter submit must load /api/today");
    assert.ok(app.$("#today-root").innerHTML.includes("Money received"));

    // Signing out clears token, restores Sign in button and toasts Signed out.
    app.$("#btn-admin").click();
    Object.assign(app.$("#m-token"), { value: "" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.equal(app.$("#toast").textContent, "Signed out");
    assert.equal(app.$("#btn-admin").textContent, "Sign in");
  });

  it("scrolls to top once after sign-in on Start, not on refresh, refused token or other tabs", async () => {
    const app = bootDashboard({ routes: { "/api/today": [200, todayFixture()] } });
    await app.settle();
    assert.deepEqual(app.scrolls, [], "initial boot must not scroll");

    clickToday(app, todayButton({ todayAct: "admin" }));
    Object.assign(app.$("#m-token"), { value: "good-tok" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.deepEqual(app.scrolls, [[0, 0]], "signing in on Start must scroll to top once after private data loads");

    // Clicking Start again (or automatic refresh) must not scroll again.
    app.tabs[0].click();
    await app.settle();
    assert.deepEqual(app.scrolls, [[0, 0]], "later refreshes must not scroll again");

    // Refused token (401) must never scroll.
    const refused = bootDashboard({ routes: { "/api/today": [401, { error: "admin token required" }] } });
    await refused.settle();
    clickToday(refused, todayButton({ todayAct: "admin" }));
    Object.assign(refused.$("#m-token"), { value: "bad-tok" });
    refused.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await refused.settle();
    assert.deepEqual(refused.scrolls, [], "refused token must not scroll");

    // Signing in from another tab must not scroll.
    const otherTab = bootDashboard({ search: "?tab=priority", routes: { "/api/today": [200, todayFixture()] } });
    await otherTab.settle();
    otherTab.$("#btn-admin").click();
    Object.assign(otherTab.$("#m-token"), { value: "good-tok" });
    otherTab.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await otherTab.settle();
    assert.deepEqual(otherTab.scrolls, [], "signing in from Priority list must not scroll");
  });
});

describe("Plain states, reasons, dropped list, self-running first tab and backward compatibility", () => {
  const FORBIDDEN_RAW_RE = /\b(backlog|researching|testing|scaling|killed|kill|post-mortem)\b/i;

  function visibleFromHtml(markup) {
    const s = String(markup ?? "");
    const attrs = [];
    for (const m of s.matchAll(/\b(?:title|placeholder|aria-label)="([^"]*)"/gi)) attrs.push(m[1]);
    const text = s
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    return `${text} ${attrs.join(" ")}`;
  }

  const mkRow = (id, over = {}) => ({
    id, slug: `row-${id}`, title: `Offer ${id}`, one_liner: `Plain summary ${id}`, category: "tools",
    status: "backlog", value: 6, effort: 3, confidence: 6, fit: 7, score: 1000 - id * 10,
    est_monthly_low: 200, est_monthly_high: 800, time_to_first_dollar: "1 week",
    capital_needed: "$0", source: "manual", source_url: "", brief_count: 1, experiment_count: 0,
    brief_summary: `Short brief ${id}`, brief_first_steps: `1. Step ${id}`, needs_review: 0,
    updated_at: `2026-12-${String(Math.min(28, 10 + id)).padStart(2, "0")}T10:00:00Z`,
    ...over,
  });

  const everyStateOpps = () => [
    mkRow(1, { status: "backlog", title: "Alpha offer", needs_review: 1, score: 900 }),
    mkRow(2, { status: "researching", title: "Beta offer", score: 850 }),
    mkRow(3, { status: "testing", title: "Gamma offer", experiment_count: 0, score: 800 }),
    mkRow(4, { status: "testing", title: "Delta offer", experiment_count: 1, score: 750 }),
    mkRow(5, { status: "scaling", title: "Epsilon offer", score: 9999 }),
    mkRow(6, { status: "paused", title: "Zeta offer", brief_summary: "Paused. needs ten local shops.", score: 700, updated_at: "2026-12-20T10:00:00Z" }),
    mkRow(7, { status: "killed", title: "Eta offer", brief_summary: "Stopped. A forum question, not an offer.", score: 100, updated_at: "2026-12-22T10:00:00Z" }),
    mkRow(8, { status: "waiting_reply", title: "Theta offer", score: 650 }),
  ];

  const everyStateExps = () => [
    { id: 10, opportunity_id: 4, opportunity_title: "Delta offer", name: "Exp planned", status: "planned", days_in_status: 4, target: "1 sale", metric: "sales" },
    { id: 11, opportunity_id: 2, opportunity_title: "Beta offer", name: "Exp running", status: "running", days_in_status: 2, target: "3 replies", metric: "replies" },
    { id: 12, opportunity_id: 1, opportunity_title: "Alpha offer", name: "Exp worked", status: "won", result: "Got two buyers", post_mortem: "Clear demand", revenue_cents: 5000, spent_cents: 0, ended_at: "2026-12-21T10:00:00Z" },
    { id: 13, opportunity_id: 1, opportunity_title: "Alpha offer", name: "Exp miss", status: "lost", result: "No buyers", post_mortem: "Price too high", revenue_cents: 0, spent_cents: 1000, ended_at: "2026-12-20T10:00:00Z" },
    { id: 14, opportunity_id: 6, opportunity_title: "Zeta offer", name: "Exp hold", status: "paused" },
    { id: 15, opportunity_id: 999, opportunity_title: null, orphaned: true, name: "Exp stray", status: "planned" },
  ];

  const everyStateRuns = () => [
    { id: 3, agent: "triage", trigger: "manual", started_at: "2026-12-22T09:00:00Z", finished_at: "2026-12-22T09:01:00Z", status: "ok", signals_seen: 5, added: 1, updated: 0, briefs: 1, ai_calls: 1, error: "" },
    { id: 2, agent: "triage", trigger: "manual", started_at: "2020-01-01T00:00:00Z", finished_at: "", status: "running", signals_seen: 2, added: 0, updated: 0, briefs: 0, ai_calls: 0, error: "" },
    { id: 1, agent: "triage", trigger: "manual", started_at: "2026-12-21T09:00:00Z", finished_at: "2026-12-21T09:01:00Z", status: "error", signals_seen: 0, added: 0, updated: 0, briefs: 0, ai_calls: 0, error: "timed out" },
  ];

  const everyStateToday = () => ({
    ...todayFixture(),
    leads: [
      { id: 101, source: "board", kind: "gig", title: "Short audit", url: "https://example.com/1", pay_text: "$50/hr", hourly_usd: 50, fit: 8, status: "new", notes: "", score: 40 },
    ],
    in_progress: [
      { id: 102, source: "board", kind: "gig", title: "Review task", url: "https://example.com/2", pay_text: "$60/hr", hourly_usd: 60, fit: 8, status: "applied", notes: "", score: 48 },
      { id: 103, source: "board", kind: "gig", title: "Active task", url: "https://example.com/3", pay_text: "$70/hr", hourly_usd: 70, fit: 8, status: "doing", notes: "", score: 56 },
      { id: 104, source: "board", kind: "gig", title: "Won task", url: "https://example.com/4", pay_text: "$80/hr", hourly_usd: 80, fit: 8, status: "won", notes: "", score: 64 },
      { id: 105, source: "board", kind: "gig", title: "Missed task", url: "https://example.com/5", pay_text: "$50/hr", hourly_usd: 50, fit: 8, status: "lost", notes: "", score: 40 },
      { id: 106, source: "board", kind: "gig", title: "Skipped task", url: "https://example.com/6", pay_text: "$50/hr", hourly_usd: 50, fit: 8, status: "skipped", notes: "", score: 40 },
      { id: 107, source: "board", kind: "gig", title: "Closed task", url: "https://example.com/7", pay_text: "$50/hr", hourly_usd: 50, fit: 8, status: "expired", notes: "", score: 40 },
    ],
    lead_counts: { new: 1, applied: 1, doing: 1 },
  });

  const everyStateProducts = () => ({
    checked_at: new Date().toISOString(),
    apify: { tools: 10, tools_used_30d: 3 },
    partner_clicks: { days: 30, clicks: 12 },
    products: [
      { id: "apify", name: "Apify tools", url: "https://apify.com/vimplement", group: "self", text: "Small paid tools.", price: "Per result", state: "up" },
      { id: "partner-links", name: "Affiliate links", url: "https://vimplement-tools.pages.dev/compliance-audit/", group: "self", text: "Links on free checks.", state: "down" },
      { id: "angle-lab", name: "Angle Lab", url: "https://specads.pages.dev/", group: "work", text: "Short video ads.", state: "up" },
      { id: "vinvest", name: "VInvest", url: "https://vlinvest.pages.dev/", group: "demo", text: "Planning demo.", state: "unknown" },
    ],
  });

  it("statusLabel maps every documented state and capitalizes unknown values without breaking", () => {
    const label = shippedStatusLabel();
    const expected = [
      ["idea", "backlog", "Next"], ["idea", "researching", "Checking"], ["idea", "testing", "Trying now"],
      ["idea", "scaling", "Running"], ["idea", "paused", "On hold"], ["idea", "killed", "Dropped"],
      ["experiment", "planned", "Planned"], ["experiment", "running", "Running"], ["experiment", "won", "Worked"],
      ["experiment", "lost", "Did not work"], ["experiment", "paused", "On hold"],
      ["job", "new", "New"], ["job", "applied", "Applied"], ["job", "doing", "Working on it"],
      ["job", "won", "Got it"], ["job", "lost", "Not this time"], ["job", "skipped", "Skipped"], ["job", "expired", "Closed"],
    ];
    for (const [kind, stored, want] of expected) {
      assert.equal(label(stored, kind), want, `${kind}:${stored}`);
    }
    assert.equal(label("mystery_state", "idea"), "Mystery_state");
    assert.equal(label("custom", "job"), "Custom");
    assert.equal(label("constructor", "idea"), "Constructor");
    assert.equal(label("", "idea"), "");
    assert.equal(label(null, "idea"), "");
  });

  it("styles Dropped grey and keeps red for errors (Not answering, error, orphaned)", () => {
    assert.ok(/\.st-killed\s*\{\s*background:\s*var\(--wash\);\s*color:\s*var\(--muted\);/.test(css), "Dropped pill must be grey");
    assert.ok(/\.st-error\s*\{\s*background:\s*var\(--red-wash\);\s*color:\s*var\(--red\);/.test(css), "error pill must stay red");
    assert.ok(js.includes('down: ["Not answering", "st-error"]'), "Not answering must use st-error");
    assert.ok(js.includes('<span class="pill st-error">error</span>'), "run error pill must use st-error");
  });

  for (const mode of ["signed out", "signed in"]) {
    it(`no visible text, chips, choices, titles or messages hold forbidden raw words (${mode})`, async () => {
      const token = mode === "signed in" ? "tok" : "";
      const opps = everyStateOpps();
      const exps = everyStateExps();
      const inlineRowText = (row) => (row && row.children ? row.children : [])
        .map((c) => `${c.placeholder || ""} ${c["aria-label"] || ""} ${c.textContent || ""}`).join(" ");
      const app = bootDashboard({
        token,
        routes: {
          "/api/opportunities?limit=200": [200, { opportunities: opps }],
          "/api/opportunities/1": [200, { opportunity: { ...opps[0], notes: "UNREVIEWED" }, briefs: [{ version: 1, summary: "Summary", what_works: "Works", risks: "Risks", first_steps: "1. Go", author: "manual", created_at: "2026-12-20" }], experiments: [exps[2], exps[3]] }],
          "/api/opportunities/7": [200, { opportunity: { ...opps[6], notes: "[2026-12-29 killed] Stopped. A forum question, not an offer." }, briefs: [{ version: 1, summary: "Stopped. A forum question, not an offer.", what_works: "", risks: "", first_steps: "", author: "manual", created_at: "2026-12-20" }], experiments: [] }],
          "PATCH /api/opportunities/1": [200, { id: 1, score: 900 }],
          "/api/experiments": [200, { experiments: exps }],
          "POST /api/experiments": [201, { id: 99 }],
          "PATCH /api/experiments/10": [200, { id: 10, status: "lost" }],
          "/api/runs?limit=20": [200, { runs: everyStateRuns() }],
          "/api/health": [200, { ok: true, db: "up", decisions_last_7d: 0, vetted_last_7d: 1, vetted_no_experiment: 1, unreviewed: 1, bare_without_brief: 0, noise_24h: 2 }],
          "/api/products": [200, everyStateProducts()],
          "/api/today": [200, everyStateToday()],
          "PATCH /api/leads/101": [200, { id: 101, status: "applied" }],
          "PATCH /api/leads/102": [200, { id: 102, status: "doing" }],
          "PATCH /api/leads/103": [200, { id: 103, status: "won" }],
        },
      });
      await app.settle();

      // Open archive groups on Start tab too so every section is checked.
      clickToday(app, todayButton({ todayAct: "archive-toggle", group: "paused" }));
      clickToday(app, todayButton({ todayAct: "archive-toggle", group: "killed" }));
      // Open dropped rows inside Priority list under All.
      app.$("#ledger-body").dispatch("click", { target: { closest: (sel) => (sel === "#ledger-dropped-toggle" ? {} : null) } });

      const surfaces = [
        ["index.html", visibleFromHtml(html)],
        ["Start tab", visibleFromHtml(app.$("#today-root").innerHTML)],
        ["Start-here strip", visibleFromHtml(app.$("#start-here").innerHTML)],
        ["Priority table (All + opened dropped)", visibleFromHtml(app.$("#ledger-body").innerHTML)],
        ["Status chips", app.allChips.map((c) => `${c.textContent} ${c.title}`).join(" ")],
        ["Experiments summary", visibleFromHtml(app.$("#exp-summary").innerHTML || app.$("#exp-summary").textContent)],
        ["Experiments board", visibleFromHtml(app.$("#board").innerHTML)],
        ["Research log", visibleFromHtml(app.$("#runs-body").innerHTML)],
        ["Agent pill", `${app.$("#agent-text").textContent} ${app.$("#agent-pill").title}`],
      ];

      // Also check Review queue surface.
      app.reviewChip.click();
      await app.settle();
      surfaces.push(["Review queue", visibleFromHtml(app.$("#ledger-body").innerHTML)]);

      // Also check empty-list states across tabs.
      const emptyApp = bootDashboard({
        token,
        routes: {
          "/api/opportunities?limit=200": [200, { opportunities: [] }],
          "/api/experiments": [200, { experiments: [] }],
          "/api/runs?limit=20": [200, { runs: [] }],
          "/api/health": [200, { ok: true, db: "up" }],
          "/api/products": [200, { checked_at: new Date().toISOString(), apify: null, partner_clicks: null, products: [] }],
          "/api/today": [200, { money: { month: "2026-12", previous_month: "2026-11", this_month: {}, last_month: {}, all_time: {}, by_source_this_month: {} }, recent_money: [], leads: [], in_progress: [], lead_counts: {}, lines: [], collector: null, sources: [], time: "2026-12-29T08:00:00Z" }],
        },
      });
      await emptyApp.settle();
      surfaces.push(["Start tab (empty)", visibleFromHtml(emptyApp.$("#today-root").innerHTML)]);
      surfaces.push(["Priority table (empty)", visibleFromHtml(emptyApp.$("#ledger-body").innerHTML)]);
      emptyApp.reviewChip.click();
      await emptyApp.settle();
      surfaces.push(["Review queue (empty)", visibleFromHtml(emptyApp.$("#ledger-body").innerHTML)]);
      surfaces.push(["Experiments summary (empty)", visibleFromHtml(emptyApp.$("#exp-summary").innerHTML || emptyApp.$("#exp-summary").textContent)]);
      surfaces.push(["Research log (empty)", visibleFromHtml(emptyApp.$("#runs-body").innerHTML)]);

      // Open Drawer on unreviewed idea (with experiments & admin zone) and on dropped idea.
      clickToday(app, todayButton({ todayAct: "line", id: "1" }));
      await app.settle();
      surfaces.push(["Drawer (active + experiments)", visibleFromHtml(app.$("#drawer-body").innerHTML)]);
      surfaces.push(["Drawer admin zone", visibleFromHtml(app.$("#admin-zone").innerHTML)]);

      clickToday(app, todayButton({ todayAct: "line", id: "7" }));
      await app.settle();
      surfaces.push(["Drawer (dropped)", visibleFromHtml(app.$("#drawer-body").innerHTML)]);

      // Also check modals, inline prompts and action toasts when signed in.
      if (token) {
        app.$("#btn-add").click();
        surfaces.push(["Add opportunity modal", visibleFromHtml(app.$("#modal-form").innerHTML)]);
        app.$("#modal").close();
        app.$("#btn-add-exp").click();
        surfaces.push(["Log experiment modal", visibleFromHtml(app.$("#modal-form").innerHTML)]);
        app.$("#modal").close();

        // Drop inline prompt, cancel toast and confirm toast (via Start-here Drop button on id 1).
        app.$("#start-here-kill").click();
        await app.settle();
        let dropRow = app.find(app.$("#ledger-body"), ".pm-inline");
        assert.ok(dropRow, "Drop must open an inline reason row");
        surfaces.push(["Drop inline prompt", inlineRowText(dropRow)]);
        dropRow.children[2].dispatch("click");
        surfaces.push(["Drop cancel toast", app.$("#toast").textContent]);

        app.$("#start-here-kill").click();
        await app.settle();
        dropRow = app.find(app.$("#ledger-body"), ".pm-inline");
        dropRow.children[0].value = "Not a real offer";
        dropRow.children[1].dispatch("click");
        await app.settle();
        surfaces.push(["Drop confirm toast", app.$("#toast").textContent]);

        // Vet toast (via Start-here Vet button on id 1).
        app.$("#start-here-vet").click();
        await app.settle();
        surfaces.push(["Vet toast", app.$("#toast").textContent]);

        // Vet & log starter toast (run shipped starter helper against the same statusLabel).
        const sStart = js.indexOf("function cleanUnreviewed");
        const sEnd = js.indexOf("const DETAIL_CACHE_TTL_MS", sStart);
        const mStart = js.indexOf("const money = ");
        const mEnd = js.indexOf("const moneyCents", mStart);
        const fsStart = js.indexOf("const firstStepsFirstLine");
        const fsEnd = js.indexOf("function renderStartHere", fsStart);
        const rStart = js.indexOf("const findPlannedStarter");
        const rEnd = js.indexOf("async function killOpportunity", rStart);
        const starterToasts = [];
        const starterRow = { id: 1, title: "Alpha offer", notes: "UNREVIEWED", one_liner: "Plain summary", brief_first_steps: null, est_monthly_low: 0, est_monthly_high: 100 };
        const starterFn = new Function("state", "api", "toast", "openAdminModal", "startExperiment",
          "refreshTargets", "refreshReview", "renderLedger", "advanceReviewFocus", "Date", "statusLabel",
          `${js.slice(sStart, sEnd)}${js.slice(mStart, mEnd)}${js.slice(fsStart, fsEnd)}${js.slice(rStart, rEnd)}; return vetAndLogStarterInner;`)(
          { token: "tok", reviewList: [starterRow], opportunities: [starterRow], experiments: [], reviewOnly: false },
          async () => ({ id: 99 }), (m) => starterToasts.push(m), () => {}, () => {},
          async () => {}, async () => {}, () => {}, () => {}, Date, shippedStatusLabel());
        await starterFn(1);
        surfaces.push(["Starter toast", starterToasts.join(" ")]);

        // Experiment lose prompt, cancel toast and confirm toast.
        const fireBoard = (attr, key, val) => app.$("#board").dispatch("click", {
          target: { closest: (sel) => (sel === `[${attr}]` ? { dataset: { [key]: val }, closest: () => null } : null) },
        });
        fireBoard("data-lose-exp", "loseExp", "10");
        let loseRow = app.find(app.$("#board"), ".pm-inline");
        assert.ok(loseRow, "Experiment Did not work must open an inline reason row");
        surfaces.push(["Experiment lose inline prompt", inlineRowText(loseRow)]);
        loseRow.children[2].dispatch("click");
        surfaces.push(["Experiment lose cancel toast", app.$("#toast").textContent]);

        fireBoard("data-lose-exp", "loseExp", "10");
        loseRow = app.find(app.$("#board"), ".pm-inline");
        loseRow.children[0].value = "No buyers";
        loseRow.children[1].dispatch("click");
        await app.settle();
        surfaces.push(["Experiment lose confirm toast", app.$("#toast").textContent]);

        // Experiment win prompt, cancel toast and confirm toast.
        fireBoard("data-win-exp", "winExp", "10");
        let winRow = app.find(app.$("#board"), ".pm-inline");
        assert.ok(winRow, "Experiment Worked must open an inline row");
        surfaces.push(["Experiment win inline prompt", inlineRowText(winRow)]);
        winRow.children[5].dispatch("click");
        surfaces.push(["Experiment win cancel toast", app.$("#toast").textContent]);

        fireBoard("data-win-exp", "winExp", "10");
        winRow = app.find(app.$("#board"), ".pm-inline");
        winRow.children[3].value = "Two buyers";
        winRow.children[4].dispatch("click");
        await app.settle();
        surfaces.push(["Experiment win confirm toast", app.$("#toast").textContent]);

        // Job move prompts and toasts (applied, working on it, got it, not this time, skipped).
        for (const [leadId, st] of [["101", "applied"], ["101", "skipped"], ["102", "doing"], ["103", "won"], ["103", "lost"]]) {
          const card = app.document.createElement("li");
          clickToday(app, todayButton({ todayAct: "lead", id: leadId, status: st }, card));
          const leadRow = app.find(card, ".lead-note-row");
          assert.ok(leadRow, `lead move ${st} must open an inline row`);
          surfaces.push([`Job ${st} prompt`, inlineRowText(leadRow)]);
          leadRow.children[1].dispatch("click");
          await app.settle();
          surfaces.push([`Job ${st} toast`, app.$("#toast").textContent]);
        }
      }

      for (const [name, text] of surfaces) {
        assert.ok(String(text || "").trim().length > 0, `${mode} / ${name} rendered empty`);
        const hit = FORBIDDEN_RAW_RE.exec(text);
        assert.equal(hit, null, `${mode} / ${name} leaked raw word "${hit && hit[0]}" in: ${text.slice(Math.max(0, (hit ? hit.index : 0) - 40), (hit ? hit.index : 0) + 60)}`);
      }
      // Verify unknown state renders capitalized without crashing.
      app.statusChips[0].click();
      assert.ok(app.$("#ledger-body").innerHTML.includes(">Waiting_reply</span>"), "unknown status must render with capital first letter");
    });
  }

  it("reasons strip leading words, fall back to one-liner or default, and escape HTML in table, Start tab and drawer top", async () => {
    const start = js.indexOf("function cleanReasonText");
    const end = js.indexOf("const byNewestUpdated", start);
    const { ideaReason } = new Function(`${js.slice(start, end)}; return { ideaReason };`)();

    assert.equal(ideaReason({ brief_summary: "Stopped. A question on a forum, not an idea." }), "A question on a forum, not an idea.");
    assert.equal(ideaReason({ brief_summary: "Paused. it needs ten local companies." }), "It needs ten local companies.");
    assert.equal(ideaReason({ brief_summary: "Dropped. already covered by another tool." }), "Already covered by another tool.");
    assert.equal(ideaReason({ brief_summary: "On hold. waiting on partner reply." }), "Waiting on partner reply.");
    assert.equal(ideaReason({ brief_summary: "needs local proof" }), "Needs local proof");
    assert.equal(ideaReason({ brief_summary: "Stopped.", one_liner: "directory for bakeries" }), "Directory for bakeries");
    assert.equal(ideaReason({ brief_summary: "", one_liner: "small billing tool" }), "Small billing tool");
    assert.equal(ideaReason({ brief_summary: "", one_liner: "" }), "No reason was written down.");
    assert.equal(ideaReason({ brief_summary: null, one_liner: null }), "No reason was written down.");

    const opps = [
      mkRow(1, { status: "backlog", title: "Active Idea", one_liner: "Active one-liner", brief_summary: "Active brief" }),
      mkRow(2, { status: "paused", title: "Held Idea", one_liner: "Held one-liner", brief_summary: "Paused. needs five test shops." }),
      mkRow(3, { status: "killed", title: "Html Dropped", one_liner: "Old line", brief_summary: "Stopped. <script>alert(1)</script><b>bad</b>" }),
      mkRow(4, { status: "killed", title: "Blank Dropped", one_liner: "", brief_summary: "" }),
    ];
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: opps }],
        "/api/opportunities/3": [200, {
          opportunity: { ...opps[2], notes: "" },
          briefs: [{ version: 1, summary: "Stopped. <script>alert(1)</script><b>bad</b>", what_works: "", risks: "", first_steps: "", author: "manual", created_at: "2026-12-20" }],
          experiments: [],
        }],
        "/api/opportunities/4": [200, { opportunity: { ...opps[3], notes: "" }, briefs: [], experiments: [] }],
        "/api/products": [200, everyStateProducts()],
      },
    });
    await app.settle();

    // Table: held idea replaces one-liner with cleaned reason; active keeps one-liner.
    const tableAll = app.$("#ledger-body").innerHTML;
    assert.ok(tableAll.includes("Active one-liner"), "active row must keep its one-liner");
    assert.ok(tableAll.includes("Needs five test shops.") && !tableAll.includes("Held one-liner"), "on-hold row must replace one-liner with cleaned reason");

    // Open dropped rows in table: HTML reason comes out as escaped text, blank uses default.
    app.$("#ledger-body").dispatch("click", { target: { closest: (sel) => (sel === "#ledger-dropped-toggle" ? {} : null) } });
    const tableOpen = app.$("#ledger-body").innerHTML;
    assert.ok(tableOpen.includes("&lt;script&gt;alert(1)&lt;/script&gt;&lt;b&gt;bad&lt;/b&gt;"), "HTML reason in table must render as text");
    assert.ok(!tableOpen.includes("<script>alert(1)</script>"), "table must never render raw HTML from reason");
    assert.ok(tableOpen.includes("No reason was written down."), "blank dropped row must show fallback reason");

    // First tab: open On hold and Dropped -> reasons appear and HTML is escaped.
    clickToday(app, todayButton({ todayAct: "archive-toggle", group: "paused" }));
    clickToday(app, todayButton({ todayAct: "archive-toggle", group: "killed" }));
    const startHtml = app.$("#today-root").innerHTML;
    assert.ok(startHtml.includes("Needs five test shops."), "Start tab On hold must show cleaned reason");
    assert.ok(startHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;&lt;b&gt;bad&lt;/b&gt;") && !startHtml.includes("<script>alert(1)</script>"), "Start tab Dropped must escape HTML in reason");
    assert.ok(startHtml.includes("No reason was written down."), "Start tab Dropped must show fallback reason");

    // Detail drawer top: reason block sits above Facts and escapes HTML.
    clickToday(app, todayButton({ todayAct: "line", id: "3" }));
    await app.settle();
    const drawer3 = app.$("#drawer-body").innerHTML;
    assert.ok(drawer3.includes('<div class="drawer-reason"><b>Reason:</b> &lt;script&gt;alert(1)&lt;/script&gt;&lt;b&gt;bad&lt;/b&gt;</div>'));
    assert.ok(drawer3.indexOf("drawer-reason") < drawer3.indexOf("<h3>Facts</h3>"), "reason must sit at the top of the detail drawer");

    clickToday(app, todayButton({ todayAct: "line", id: "4" }));
    await app.settle();
    assert.ok(app.$("#drawer-body").innerHTML.includes('<div class="drawer-reason"><b>Reason:</b> No reason was written down.</div>'));
  });

  it("counts chips, hides 0-count chips unless chosen, toggles dropped under All, preserves open state on refresh, and handles Dropped chip directly", async () => {
    let opps = [
      ...Array.from({ length: 6 }, (_, i) => mkRow(1 + i, { status: "backlog", title: `Next ${i + 1}` })),
      mkRow(10, { status: "testing", title: "Trying one" }),
      ...Array.from({ length: 4 }, (_, i) => mkRow(20 + i, { status: "scaling", title: `Running ${i + 1}`, score: 9000 + i })),
      ...Array.from({ length: 3 }, (_, i) => mkRow(30 + i, { status: "paused", title: `Held ${i + 1}`, brief_summary: `Paused. hold ${i + 1}` })),
      mkRow(40, { status: "killed", title: "Older drop", brief_summary: "Stopped. old reason", updated_at: "2026-12-01T10:00:00Z" }),
      mkRow(41, { status: "killed", title: "Newest drop", brief_summary: "Stopped. new reason", updated_at: "2026-12-25T10:00:00Z" }),
      mkRow(42, { status: "killed", title: "Middle drop", brief_summary: "Dropped. mid reason", updated_at: "2026-12-15T10:00:00Z" }),
    ];
    let healthCalls = 0;
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": () => [200, { opportunities: opps }],
        "/api/health": () => (++healthCalls === 1 ? [500, { error: "blip" }] : [200, { ok: true }]),
        "/api/products": [200, everyStateProducts()],
      },
    });
    await app.settle();

    const chipByStatus = (st) => app.statusChips.find((c) => c.dataset.status === st);
    assert.equal(chipByStatus("").textContent, "All 14");
    assert.equal(chipByStatus("backlog").textContent, "Next 6");
    assert.equal(chipByStatus("researching").classList.contains("hidden"), true, "0-count Checking chip must be hidden");
    assert.equal(chipByStatus("testing").textContent, "Trying now 1");
    assert.equal(chipByStatus("scaling").textContent, "Running 4");
    assert.equal(chipByStatus("paused").textContent, "On hold 3");
    assert.equal(chipByStatus("killed").textContent, "Dropped 3");

    // Under All: 14 active shown, 3 dropped hidden behind the toggle line.
    let body = app.$("#ledger-body").innerHTML;
    assert.ok(body.includes("Next 1") && body.includes("Running 1") && body.includes("Held 1"));
    assert.ok(!body.includes("Newest drop") && !body.includes("Older drop"), "dropped rows must be hidden under All by default");
    assert.ok(body.includes("3 dropped ideas. Most were news or other people's projects, not offers."));
    assert.ok(body.includes('id="ledger-dropped-toggle"') && body.includes('aria-expanded="false">Show them</button>'));

    // Click Show them -> opens newest first in the same table, button becomes Hide them with aria-expanded="true".
    const clickDroppedToggle = () => app.$("#ledger-body").dispatch("click", {
      target: { closest: (sel) => (sel === "#ledger-dropped-toggle" ? {} : null) },
    });
    clickDroppedToggle();
    body = app.$("#ledger-body").innerHTML;
    assert.ok(body.includes('aria-expanded="true">Hide them</button>'));
    assert.ok(body.indexOf("Newest drop") < body.indexOf("Middle drop") && body.indexOf("Middle drop") < body.indexOf("Older drop"), "opened dropped rows must be newest first");
    assert.ok(body.includes("New reason") && body.includes("Mid reason") && body.includes("Old reason"));

    // Automatic refresh while open must NOT close them.
    app.$("#api-retry").click();
    await app.settle();
    body = app.$("#ledger-body").innerHTML;
    assert.ok(body.includes('aria-expanded="true">Hide them</button>') && body.includes("Newest drop"), "refresh must not close opened dropped rows");

    // Click Hide them -> closes cleanly.
    clickDroppedToggle();
    body = app.$("#ledger-body").innerHTML;
    assert.ok(body.includes('aria-expanded="false">Show them</button>') && !body.includes("Newest drop"));

    // Choose Dropped chip directly -> shows dropped rows newest first with reasons, no toggle line.
    chipByStatus("killed").click();
    body = app.$("#ledger-body").innerHTML;
    assert.ok(!body.includes("ledger-dropped-toggle"), "Dropped chip view must not show the All toggle bar");
    assert.ok(!body.includes("Next 1"), "Dropped chip view must show only dropped rows");
    assert.ok(body.indexOf("Newest drop") < body.indexOf("Middle drop") && body.indexOf("Middle drop") < body.indexOf("Older drop"));

    // Chosen chip with 0 items stays visible until another chip is chosen.
    chipByStatus("testing").click();
    opps = opps.filter((o) => o.status !== "testing");
    app.$("#api-retry").click();
    await app.settle();
    assert.equal(chipByStatus("testing").textContent, "Trying now 0");
    assert.equal(chipByStatus("testing").classList.contains("hidden"), false, "chosen 0-count chip must stay visible");
    chipByStatus("").click();
    assert.equal(chipByStatus("testing").classList.contains("hidden"), true, "unchosen 0-count chip must hide");
  });

  it("excludes scaling from topOpportunity, Start here strip, Do this first and Then in this order", async () => {
    const opps = [
      mkRow(1, { status: "scaling", title: "Self Running Giant", score: 99999 }),
      mkRow(2, { status: "backlog", title: "First Manual Offer", score: 5000 }),
      mkRow(3, { status: "testing", title: "Second Manual Offer", score: 4000 }),
    ];
    const app = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: opps }],
        "/api/opportunities/2": [200, { opportunity: opps[1], briefs: [], experiments: [] }],
        "/api/products": [200, everyStateProducts()],
      },
    });
    await app.settle();
    const startHtml = app.$("#today-root").innerHTML;
    const needsTime = startHtml.slice(startHtml.indexOf("Needs your time"), startHtml.indexOf("What is online besides"));
    assert.ok(needsTime.includes("First Manual Offer") && needsTime.includes("Second Manual Offer"));
    assert.ok(!needsTime.includes("Self Running Giant"), "scaling ideas must stay out of Needs your time");
    assert.ok(app.$("#start-here").innerHTML.includes("First Manual Offer") && !app.$("#start-here").innerHTML.includes("Self Running Giant"));

    // Only scaling + paused + killed -> Start here hides and Needs your time says no active plan.
    const onlyAuto = bootDashboard({
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [mkRow(1, { status: "scaling", title: "Auto Only", score: 99999 })] }],
        "/api/products": [200, everyStateProducts()],
      },
    });
    await onlyAuto.settle();
    assert.equal(onlyAuto.$("#start-here").classList.contains("hidden"), true, "strip must hide when only scaling rows exist");
    assert.ok(onlyAuto.$("#today-root").innerHTML.includes("No active plan right now."));
  });

  it("renders partner-links clicks for 0, 1, 12, and hides line for missing or odd values", async () => {
    const renderClicks = async (partner_clicks) => {
      const app = bootDashboard({
        routes: {
          "/api/opportunities?limit=200": [200, { opportunities: [] }],
          "/api/products": [200, { ...everyStateProducts(), partner_clicks }],
        },
      });
      await app.settle();
      return app.$("#today-root").innerHTML;
    };
    assert.ok((await renderClicks({ days: 30, clicks: 0 })).includes("No clicks in 30 days"));
    assert.ok((await renderClicks({ days: 30, clicks: 1 })).includes("1 click in 30 days"));
    assert.ok((await renderClicks({ days: 30, clicks: 12 })).includes("12 clicks in 30 days"));
    for (const odd of [null, undefined, {}, { days: 30 }, { days: 0, clicks: 5 }, { days: 30, clicks: -2 }, { days: 30, clicks: "12" }, { days: 30, clicks: 1.5 }]) {
      const out = await renderClicks(odd);
      assert.ok(!out.includes("clicks in") && !out.includes("click in"), `odd partner_clicks ${JSON.stringify(odd)} must show nothing`);
    }
  });

  it("boots cleanly from a saved page state written by the previous version", async () => {
    const prevSnapshot = {
      run: { status: "ok", added: 2, updated: 1, briefs: 1, finished_at: "2026-12-20T10:00:00Z", started_at: "2026-12-20T09:59:00Z", savedAt: Date.now() - 60000 },
      health: { noise_24h: 3, swept_total: 1, bare_without_brief: 0, unreviewed: 2, oldest_unreviewed_age_h: 4, inflow_paused: false, last_verdict: "2026-12-20", last_vetted: "2026-12-20", savedAt: Date.now() - 60000 },
      review: { count: 2, age: " · oldest 4h", savedAt: Date.now() - 60000 },
      top: { id: 5, title: "Old Top Pick", est_monthly_low: 500, est_monthly_high: 2000, capital_needed: "$0", brief_first_steps: "1. First step", needs_review: 1, savedAt: Date.now() - 60000 },
    };
    let resolveOpps;
    const app = bootDashboard({
      initialStorage: { aimoney_last_good: JSON.stringify(prevSnapshot) },
      routes: {
        "/api/opportunities?limit=200": () => new Promise((r) => { resolveOpps = r; }),
        "/api/products": [200, everyStateProducts()],
      },
    });
    // Synchronous boot paint from old snapshot: no crash, Drop (not Kill).
    assert.ok(app.$("#start-here").innerHTML.includes("Old Top Pick"));
    assert.ok(app.$("#start-here").innerHTML.includes(">Drop</button>") && !app.$("#start-here").innerHTML.includes(">Kill</button>"));
    assert.equal(app.$("#review-count").textContent, 2);

    // Live data arrives where id 5 is now scaling -> replaced by actionable id 2.
    resolveOpps([200, { opportunities: [
      mkRow(5, { status: "scaling", title: "Old Top Pick", score: 9999 }),
      mkRow(2, { status: "backlog", title: "New Manual Pick", score: 500 }),
    ] }]);
    await app.settle();
    assert.ok(app.$("#start-here").innerHTML.includes("New Manual Pick") && !app.$("#start-here").innerHTML.includes("Old Top Pick"));
  });

  it("request bodies still send stored DB values across modals, drawer, drop and jobs", async () => {
    const opp = mkRow(7, { status: "backlog", title: "Drop Me", needs_review: 1 });
    const app = bootDashboard({
      token: "tok",
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [opp] }],
        "/api/opportunities/7": [200, { opportunity: { ...opp, notes: "UNREVIEWED" }, briefs: [], experiments: [] }],
        "POST /api/opportunities": [201, { id: 8, score: 100 }],
        "PATCH /api/opportunities/7": [200, { id: 7, score: 100 }],
        "POST /api/experiments": [201, { id: 50 }],
        "PATCH /api/leads/20": [200, { id: 20, status: "doing" }],
        "/api/today": [200, todayFixture()],
        "/api/products": [200, everyStateProducts()],
      },
    });
    await app.settle();

    // 1. Add opportunity modal: plain option labels, stored value in POST body.
    app.$("#btn-add").click();
    const addHtml = app.$("#modal-form").innerHTML;
    assert.ok(addHtml.includes('<option value="backlog">Next</option>') && addHtml.includes('<option value="testing">Trying now</option>'));
    Object.assign(app.$("#m-title"), { value: "New Idea" });
    Object.assign(app.$("#m-status"), { value: "testing" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.equal(fetched(app, "POST", "/api/opportunities")[0].body.status, "testing");

    // 2. Log experiment modal: plain option labels, stored value in POST body.
    app.$("#btn-add-exp").click();
    const expHtml = app.$("#modal-form").innerHTML;
    assert.ok(expHtml.includes('<option value="won" >Worked</option>') && expHtml.includes('<option value="lost" >Did not work</option>'));
    Object.assign(app.$("#m-opp"), { value: "7" });
    Object.assign(app.$("#m-name"), { value: "Small check" });
    Object.assign(app.$("#m-status"), { value: "running" });
    app.$("#modal-form").dispatch("submit", { submitter: { id: "m-save" } });
    await app.settle();
    assert.equal(fetched(app, "POST", "/api/experiments")[0].body.status, "running");

    // 3. Drawer admin dropdown: plain labels, saving scaling sends stored "scaling", dropping sends stored "killed" + [YYYY-MM-DD killed] note.
    clickToday(app, todayButton({ todayAct: "line", id: "7" }));
    await app.settle();
    const azHtml = app.$("#admin-zone").innerHTML;
    assert.ok(azHtml.includes('<option value="scaling" >Running</option>') && azHtml.includes('<option value="killed" >Dropped</option>'));
    Object.assign(app.$("#az-status"), { value: "scaling" });
    Object.assign(app.$("#az-value"), { value: "6" });
    Object.assign(app.$("#az-effort"), { value: "3" });
    Object.assign(app.$("#az-conf"), { value: "6" });
    Object.assign(app.$("#az-fit"), { value: "7" });
    Object.assign(app.$("#az-money"), { value: "200,800" });
    app.$("#az-save").click();
    await app.settle();
    assert.equal(fetched(app, "PATCH", "/api/opportunities/7")[0].body.status, "scaling");

    Object.assign(app.$("#az-status"), { value: "killed" });
    app.$("#az-save").click();
    const pmRow = app.find(app.$("#admin-zone"), ".pm-inline");
    assert.ok(pmRow, "dropping from admin zone must open inline reason row");
    const [pmInput, pmOk] = pmRow.children;
    assert.equal(pmInput.placeholder, "Why drop it?");
    assert.equal(pmOk.textContent, "Drop");
    pmInput.value = "Too crowded";
    pmOk.dispatch("click");
    await app.settle();
    const dropPatch = fetched(app, "PATCH", "/api/opportunities/7")[1].body;
    assert.equal(dropPatch.status, "killed");
    assert.match(dropPatch.notes, /\[\d{4}-\d{2}-\d{2} killed\] Too crowded/);
    assert.equal(app.$("#toast").textContent, "Dropped. The reason is saved.");

    // 4. Job actions send stored statuses with natural plain-English confirm text and toasts.
    const card = app.document.createElement("li");
    clickToday(app, todayButton({ todayAct: "lead", id: "20", status: "doing" }, card));
    const [, okBtn] = app.find(card, ".lead-note-row").children;
    assert.equal(okBtn.textContent, "Mark as working on it");
    okBtn.dispatch("click");
    await app.settle();
    assert.deepEqual(fetched(app, "PATCH", "/api/leads/20")[0].body, { status: "doing" });
    assert.equal(app.$("#toast").textContent, "Marked as working on it");

    clickToday(app, todayButton({ todayAct: "lead", id: "20", status: "lost" }, card));
    const [, lostOk] = app.find(card, ".lead-note-row").children;
    assert.equal(lostOk.textContent, 'Mark as "Not this time"');
    lostOk.dispatch("click");
    await app.settle();
    assert.deepEqual(fetched(app, "PATCH", "/api/leads/20")[1].body, { status: "lost" });
    assert.equal(app.$("#toast").textContent, 'Marked as "Not this time"');
  });

  it("detail drawer formats dated status marks in Notes, skips duplicate Research brief, and hides empty headings", async () => {
    const rawTwoMarkNotes = [
      "[2026-12-20 paused] Paused. Waiting on ten local buyers.",
      "[2026-12-24 vetted] Human vetted; cap lifted.",
      "[2026-12-29 killed] Stopped. The services stay online, nothing broke.",
    ].join("\n");
    const droppedOpp = mkRow(50, { status: "killed", title: "Dropped Multi-Mark", one_liner: "Short line" });
    const pausedOpp = mkRow(51, { status: "paused", title: "Held With Risks", one_liner: "Short line" });
    const bareActiveOpp = mkRow(52, { status: "backlog", title: "Bare Active", one_liner: "No brief yet" });
    const partialActiveOpp = mkRow(53, { status: "backlog", title: "Partial Brief Active", one_liner: "Has steps only" });

    const app = bootDashboard({
      token: "tok",
      routes: {
        "/api/opportunities?limit=200": [200, { opportunities: [droppedOpp, pausedOpp, bareActiveOpp, partialActiveOpp] }],
        "/api/opportunities/50": [200, {
          opportunity: { ...droppedOpp, notes: rawTwoMarkNotes },
          briefs: [{ version: 1, summary: "Stopped. The services stay online, nothing broke.", what_works: "", risks: "", first_steps: "", numbers_json: "[]", sources_json: "[]", author: "manual", created_at: "2026-12-29" }],
          experiments: [],
        }],
        "/api/opportunities/51": [200, {
          opportunity: { ...pausedOpp, notes: "[2026-12-21 paused] Paused. Needs ten local shops." },
          briefs: [{ version: 1, summary: "Paused. Needs ten local shops.", what_works: "", risks: "Long sales cycle.", first_steps: "   ", numbers_json: "[]", sources_json: "[]", author: "manual", created_at: "2026-12-21" }],
          experiments: [],
        }],
        "/api/opportunities/52": [200, {
          opportunity: { ...bareActiveOpp, notes: "   \n  " },
          briefs: [],
          experiments: [],
        }],
        "/api/opportunities/53": [200, {
          opportunity: { ...partialActiveOpp, notes: "" },
          briefs: [{ version: 1, summary: "Strong buyer demand.", what_works: "", risks: "  ", first_steps: "1. Call five shops.", numbers_json: "[]", sources_json: "[]", author: "manual", created_at: "2026-12-28" }],
          experiments: [],
        }],
        "PATCH /api/opportunities/50": [200, { id: 50, score: 100 }],
        "/api/products": [200, everyStateProducts()],
        "/api/today": [200, todayFixture()],
      },
    });
    await app.settle();

    // 1 + 2: Dropped idea with two status marks (+ one non-table mark) and a brief repeating the top Reason.
    clickToday(app, todayButton({ todayAct: "line", id: "50" }));
    await app.settle();
    const d50 = app.$("#drawer-body").innerHTML;
    assert.ok(d50.includes('<div class="drawer-reason"><b>Reason:</b> The services stay online, nothing broke.</div>'));
    assert.ok(d50.includes("<h3>Notes</h3>"), "non-empty notes must keep its heading");
    assert.ok(d50.includes("2026-12-20, on hold: Waiting on ten local buyers."), "first status mark must format cleanly without Paused.");
    assert.ok(d50.includes("[2026-12-24 vetted] Human vetted; cap lifted."), "marks outside the label table must stay unchanged");
    assert.ok(d50.includes("2026-12-29, dropped: The services stay online, nothing broke."), "second status mark must format cleanly without Stopped.");
    assert.ok(!d50.includes("[2026-12-29 killed]") && !d50.includes("[2026-12-20 paused]"), "raw DB status marks must not show in Notes");
    assert.ok(!d50.includes("<h3>Research brief</h3>"), "Research brief must be omitted when it only repeats Reason");
    assert.ok(!d50.includes("<h3>What works</h3>") && !d50.includes("<h3>Risks</h3>") && !d50.includes("<h3>First steps</h3>"));

    // Stored notes remain unchanged when saving an appended note from the admin zone.
    Object.assign(app.$("#az-status"), { value: "killed" });
    Object.assign(app.$("#az-value"), { value: "6" });
    Object.assign(app.$("#az-effort"), { value: "3" });
    Object.assign(app.$("#az-conf"), { value: "6" });
    Object.assign(app.$("#az-fit"), { value: "7" });
    Object.assign(app.$("#az-money"), { value: "200,800" });
    Object.assign(app.$("#az-note"), { value: "Checked again" });
    app.$("#az-save").click();
    await app.settle();
    const savedNotes = fetched(app, "PATCH", "/api/opportunities/50")[0].body.notes;
    assert.ok(savedNotes.includes("[2026-12-20 paused] Paused.") && savedNotes.includes("[2026-12-29 killed] Stopped."), "stored notes must stay intact on write");

    // 2 + 3: On-hold idea whose brief summary repeats Reason, while Risks has content and What works / First steps are empty.
    clickToday(app, todayButton({ todayAct: "line", id: "51" }));
    await app.settle();
    const d51 = app.$("#drawer-body").innerHTML;
    assert.ok(d51.includes('<div class="drawer-reason"><b>Reason:</b> Needs ten local shops.</div>'));
    assert.ok(d51.includes("2026-12-21, on hold: Needs ten local shops."));
    assert.ok(d51.includes("<h3>Research brief</h3>") && d51.includes("<h3>Risks</h3>") && d51.includes("Long sales cycle."));
    assert.ok(!d51.includes("Paused. Needs ten local shops."), "repeated summary must be omitted from Research brief");
    assert.ok(!d51.includes("<h3>What works</h3>") && !d51.includes("<h3>First steps</h3>"), "empty brief subsections must be omitted");

    // 3: Bare active idea with whitespace-only notes and no brief shows no empty headings.
    clickToday(app, todayButton({ todayAct: "line", id: "52" }));
    await app.settle();
    const d52 = app.$("#drawer-body").innerHTML;
    for (const h of ["<h3>Notes</h3>", "<h3>Research brief</h3>", "<h3>What works</h3>", "<h3>Risks</h3>", "<h3>First steps</h3>"]) {
      assert.ok(!d52.includes(h), `bare active idea must not render empty heading ${h}`);
    }

    // 3: Active idea with partial brief shows only populated headings.
    clickToday(app, todayButton({ todayAct: "line", id: "53" }));
    await app.settle();
    const d53 = app.$("#drawer-body").innerHTML;
    assert.ok(d53.includes("<h3>Research brief</h3>") && d53.includes("Strong buyer demand.") && d53.includes("<h3>First steps</h3>") && d53.includes("1. Call five shops."));
    assert.ok(!d53.includes("<h3>Notes</h3>") && !d53.includes("<h3>What works</h3>") && !d53.includes("<h3>Risks</h3>"));
  });
});
