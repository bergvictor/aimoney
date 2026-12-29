// AIMoney deploy-script guards (audit 2026-09-20-round1 Tasks 1-3).
// Static, offline: parses deploy.sh, deploy/verify.sh, d1/seed.sql, and the
// worker CI workflow as text. No wrangler, no network, no D1.
// Run: npm test (node --test, no framework)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const lines = (text) => text.replace(/\r\n/g, "\n").split("\n");

const SEED_SLUGS = [
  "ai-ugc-ads-service",
  "ai-freelance-outcomes",
  "ai-chatbot-integration",
  "ai-automation-agency",
  "micro-saas-ai-tool",
  "ai-video-agency-tiktok",
  "ai-consulting-retainers",
  "ai-voice-agents-local",
  "digital-products-prompts",
  "faceless-youtube-ai",
  "ai-boilerplate-starter",
  "ai-seo-content-sites",
];
const BRIEF_SLUGS = [
  "ai-ugc-ads-service",
  "ai-freelance-outcomes",
  "ai-chatbot-integration",
  "ai-automation-agency",
];

// The tolerate-list case statement, indentation-normalized so the shared-script
// comparison is about the list itself, not nesting depth.
function caseBlock(text, label) {
  const norm = text.replace(/\r\n/g, "\n");
  const start = norm.indexOf('case "$(printf');
  assert.ok(start !== -1, `${label} lost the tolerate-list case statement`);
  const end = norm.indexOf("esac", start);
  assert.ok(end !== -1, `${label} lost the end of the tolerate-list case statement`);
  const block = norm.slice(start, end + 4).split("\n").map((l) => l.trimStart()).join("\n");
  assert.ok(block.includes('*"duplicate column"*'), `${label} case block is not the tolerate-list`);
  return block;
}

describe("seed guard fails closed (audit 2026-09-20-round1 Task 1)", () => {
  it("deploy.sh never seeds on a failed COUNT measurement", () => {
    const deploy = read("deploy/deploy.sh");
    assert.ok(!deploy.includes("|| echo 0"), "seed guard still fails open (|| echo 0 seeds on any COUNT failure)");
    assert.ok(deploy.includes("refusing to seed"), "seed guard must abort with a named error");
    assert.ok(deploy.includes('case "${COUNT:-}" in'), "seed guard must validate COUNT before use");
    assert.ok(deploy.includes("''|*[!0-9]*)"), "COUNT must be digits-only (empty/non-numeric aborts)");
    const guardAt = deploy.indexOf("refusing to seed");
    const seedAt = deploy.indexOf("--file=d1/seed.sql");
    assert.ok(seedAt !== -1, "deploy.sh must still own the seed step");
    assert.ok(guardAt !== -1 && guardAt < seedAt, "the named abort must sit before the seed step");
  });

  it("deploy.sh seeds through the resolved wrangler binary", () => {
    const deploy = read("deploy/deploy.sh");
    assert.ok(deploy.includes("$WRANGLER d1 execute aimoney --file=d1/seed.sql --remote"), "seed step must use $WRANGLER");
    assert.ok(!deploy.includes("\n  wrangler d1 execute"), "seed step must not bypass the resolved binary");
  });

  it("seed.sql opportunities INSERT is re-runnable via OR IGNORE", () => {
    const seed = read("d1/seed.sql");
    assert.ok(seed.includes("INSERT OR IGNORE INTO opportunities ("), "opportunities seed must be INSERT OR IGNORE");
    assert.ok(!/[\r\n]INSERT INTO opportunities \(/.test(seed), "plain INSERT INTO opportunities must be gone");
    assert.ok(seed.includes("notes) VALUES"), "first deploy must still insert all rows in one statement");
  });

  it("seed.sql briefs and starter experiment guard on existence", () => {
    const seed = read("d1/seed.sql");
    const briefsAt = seed.indexOf("-- Briefs");
    const expAt = seed.indexOf("-- Starter experiment");
    assert.ok(briefsAt !== -1 && expAt !== -1 && briefsAt < expAt, "seed section comments must survive");
    const briefsRegion = seed.slice(briefsAt, expAt);
    const expRegion = seed.slice(expAt);
    assert.equal((briefsRegion.match(/WHERE NOT EXISTS \(/g) || []).length, 4, "each of the 4 briefs needs its own existence guard");
    assert.equal((expRegion.match(/WHERE NOT EXISTS \(/g) || []).length, 1, "the starter experiment needs an existence guard");
    assert.ok(!briefsRegion.includes(") VALUES") && !expRegion.includes(") VALUES"), "guarded inserts must use SELECT form, not VALUES tuples");
    for (const slug of BRIEF_SLUGS) {
      assert.ok(briefsRegion.includes(`o.slug = '${slug}'`), `brief guard lost ${slug}`);
    }
    assert.ok(expRegion.includes("Spec-ad sprint: 10 brands, 10 free ads"), "starter experiment insert lost its name");
  });

  it("seed.sql still seeds the full first-deploy set", () => {
    const seed = read("d1/seed.sql");
    for (const slug of SEED_SLUGS) {
      assert.ok(seed.includes(`'${slug}'`), `seed lost opportunity ${slug}`);
    }
    assert.ok(seed.includes("Re-runnable"), "seed header must document the no-op re-run");
  });
});

describe("shared D1 migration script (audit 2026-09-20-round2 Task 1)", () => {
  it("both callers invoke the shared script, schema first", () => {
    const deploy = read("deploy/deploy.sh");
    const yml = read(".github/workflows/deploy-worker.yml");
    assert.ok(deploy.includes("deploy/apply-d1-migrations.sh"), "deploy.sh must invoke the shared migration script");
    assert.ok(yml.includes("deploy/apply-d1-migrations.sh"), "workflow must invoke the shared migration script");
    assert.ok(yml.includes("Apply D1 migrations in sorted order"), "workflow must keep the migration step name");
    const schemaAt = deploy.indexOf("--file=d1/schema.sql");
    assert.ok(schemaAt !== -1, "deploy.sh must apply d1/schema.sql");
    assert.ok(schemaAt < deploy.indexOf("deploy/apply-d1-migrations.sh"), "schema.sql must run before the shared migration call");
    const ymlSchemaAt = yml.indexOf("--file=d1/schema.sql");
    assert.ok(ymlSchemaAt !== -1 && ymlSchemaAt < yml.indexOf("deploy/apply-d1-migrations.sh"), "workflow schema must run before the shared migration call");
  });

  it("shared script loops the sorted glob and owns the tolerate-list", () => {
    const shared = read("deploy/apply-d1-migrations.sh");
    assert.ok(shared.includes("for f in d1/migrate-*.sql"), "shared script must loop the sorted migration glob");
    assert.ok(shared.includes('*"duplicate column"*'), "shared script must tolerate the duplicate-column no-op");
    assert.ok(shared.includes('*"already exists"*'), "shared script must tolerate the already-exists no-op");
    assert.ok(shared.includes("::error::D1 migration"), "a broken migration must fail with a named error");
    assert.ok(!shared.includes('|| echo "==> D1: $f already applied'), "shared script must not blanket-claim every failure as already applied");
    const surfacedAt = shared.indexOf('echo "$out"');
    const namedAt = shared.indexOf("::error::D1 migration");
    assert.ok(surfacedAt !== -1 && namedAt !== -1 && surfacedAt < namedAt, "a broken migration must surface the driver error");
    caseBlock(shared, "apply-d1-migrations.sh");
  });

  it("callers carry no duplicated loop or tolerate-list", () => {
    const deploy = read("deploy/deploy.sh");
    const yml = read(".github/workflows/deploy-worker.yml");
    assert.ok(!deploy.includes("for f in d1/migrate-*.sql"), "deploy.sh must not duplicate the migration loop");
    assert.ok(!yml.includes("for f in d1/migrate-*.sql"), "workflow must not duplicate the migration loop");
    assert.ok(!deploy.includes('*"duplicate column"*'), "deploy.sh must not duplicate the tolerate-list");
    assert.ok(!yml.includes('*"duplicate column"*'), "workflow must not duplicate the tolerate-list");
  });
});

describe("dashboard-appjs parse gate (audit 2026-09-20-round2 Task 2)", () => {
  it("requires the served bundle to parse as JS, not merely contain its marker", () => {
    const verify = read("deploy/verify.sh");
    const appjsAt = verify.indexOf("dashboard-appjs");
    assert.ok(appjsAt !== -1, "verify.sh lost the dashboard-appjs check");
    const block = verify.slice(appjsAt, verify.indexOf('check "release-marker"'));
    assert.ok(block.includes("renderLedger"), "dashboard-appjs must keep its renderLedger marker");
    assert.ok(block.includes("node --check"), "dashboard-appjs must parse the bundle with node --check");
    assert.ok(block.includes("does not parse as JS"), "an unparsable bundle must fail named");
    assert.ok(block.includes("ok   dashboard-appjs"), "a parsing bundle must pass named");
  });

  it("fails named when unreachable, markerless, or node is missing", () => {
    const verify = read("deploy/verify.sh");
    assert.ok(verify.includes("FAIL dashboard-appjs: unreachable"), "an unreachable app.js must fail named");
    assert.ok(verify.includes("FAIL dashboard-appjs: marker not found /renderLedger/"), "a markerless app.js must fail named");
    assert.ok(verify.includes("FAIL dashboard-appjs: node not found"), "a missing node binary must fail named, not pass silent");
  });

  it("parses fetched bytes from a temp file and cleans up", () => {
    const verify = read("deploy/verify.sh");
    assert.ok(verify.includes('APPJS_DIR="$(mktemp -d)"'), "the parse gate must stage bytes in a temp dir");
    assert.ok(verify.includes('> "$APPJS_DIR/app.js"'), "the parse gate must stage the fetched bytes as app.js");
    assert.ok(verify.includes('rm -rf "$APPJS_DIR"'), "the parse gate must clean up its temp dir");
  });
});

describe("worker-status gate requires ok:true (audit 2026-09-20-round3 Task 3)", () => {
  it("fails a D1-dead worker root that still serves its agent marker", () => {
    const workerChecks = lines(read("deploy/verify.sh")).filter((l) => l.includes("$WORKER/"));
    assert.ok(workerChecks.length >= 1, "verify.sh lost the worker-status check");
    const joined = workerChecks.join("\n");
    assert.ok(joined.includes('"agent":"research-v1"'), "worker-status gate must keep the agent marker");
    assert.ok(joined.includes('"ok":true'), 'worker-status gate must require "ok":true so a D1-dead worker (ok:false) fails verification');
  });
});

describe("verify.sh requires live revision == deployed commit (audit 2026-09-20-round1 Task 3)", () => {
  it("takes an expected SHA, defaulting to the current short HEAD", () => {
    const verify = read("deploy/verify.sh");
    assert.ok(verify.includes('EXPECTED_REV="${1:-${EXPECTED_REV:-$(git rev-parse --short HEAD'), "verify.sh must take $1/EXPECTED_REV with a short-HEAD default");
    assert.ok(verify.includes("cannot determine the expected revision"), "an undeterminable expected revision must fail named");
  });

  it("requires the body to parse as JSON with revision == expected", () => {
    const verify = read("deploy/verify.sh");
    assert.ok(verify.includes("json.load(sys.stdin).get('revision'"), "verify.sh must parse the revision out of JSON");
    assert.ok(verify.includes('[ "$REV" = "$EXPECTED_REV" ]'), "verify.sh must compare live revision to expected");
    assert.ok(verify.includes("ok   live-revision"), "a matching revision must pass named");
    assert.ok(!verify.includes("==> live revision:"), "the print-without-comparing placeholder pass must be gone");
  });

  it("fails immediately on HTML, unparsable, or placeholder bodies", () => {
    const verifyLines = lines(read("deploy/verify.sh"));
    const sleepAt = verifyLines.findIndex((l) => l.includes('sleep "$VERIFY_RETRY_DELAY"'));
    assert.ok(sleepAt !== -1, "verify.sh must bound stale-revision retries with a sleep");
    for (const marker of ["FAIL live-revision: expected JSON, got an HTML body", "FAIL live-revision: unparsable body", "FAIL live-revision: placeholder revision dev-undeployed"]) {
      const at = verifyLines.findIndex((l) => l.includes(marker));
      assert.ok(at !== -1, `verify.sh lost the ${marker} gate`);
      assert.ok(verifyLines[at].includes("break"), `${marker} must break immediately, never retry`);
      assert.ok(at < sleepAt, `${marker} must sit before the retry sleep`);
    }
  });

  it("retries a stale revision a bounded number of times, then fails", () => {
    const verify = read("deploy/verify.sh");
    assert.ok(verify.includes('VERIFY_ATTEMPTS="${VERIFY_ATTEMPTS:-6}"'), "retry attempts must be bounded with a default");
    assert.ok(verify.includes('while [ "$ATTEMPT" -lt "$VERIFY_ATTEMPTS" ]'), "the revision gate must loop bounded");
    assert.ok(verify.includes("FAIL live-revision: stale revision"), "an always-stale edge must fail named");
  });

  it("keeps every existing marker check and documents the stamp step", () => {
    const verify = read("deploy/verify.sh");
    for (const marker of ["AIMoney Lab", "renderLedger", '"project":"aimoney"', '"ok":true', '"opportunities"', '"runs"', '"agent":"research-v1"']) {
      assert.ok(verify.includes(marker), `verify.sh lost the ${marker} marker check`);
    }
    assert.ok(verify.includes("scripts/stamp-release.sh"), "verify.sh must document the build command that stamps release.json");
  });
});

describe("full-SHA revision plus package release (audit 2026-09-20-round1 Task 4)", () => {
  it("stamp-release.sh stamps the full SHA plus release, short form stays in the log", () => {
    const stamp = read("scripts/stamp-release.sh");
    assert.ok(stamp.includes("CF_PAGES_COMMIT_SHA"), "stamp must keep the Pages SHA source");
    assert.ok(stamp.includes("git rev-parse HEAD"), "stamp fallback must read the full HEAD, not a short form");
    assert.ok(!stamp.includes("git rev-parse --short"), "stamp must not cut the stamped revision to short");
    assert.ok(stamp.includes("cut -c1-7"), "stamp must keep the short form for the deploy log");
    assert.ok(stamp.includes("package.json") && stamp.includes("version"), "stamp must read the release from package.json");
    assert.ok(stamp.includes('"revision":"%s","release":"%s","built_at"'), "release.json must carry revision + release + built_at");
    assert.ok(stamp.includes('"$SHA" "$REL" "$STAMP"'), "stamped revision must be the full SHA with release, not the short REV");
    assert.ok(stamp.includes("rev=${REV} release=${REL}"), "deploy log must keep the short form plus release");
  });

  it("deploy.sh stamps the full SHA plus release, short form stays in the log", () => {
    const deploy = read("deploy/deploy.sh");
    assert.ok(deploy.includes("git rev-parse HEAD"), "deploy must read the full HEAD for the stamped revision");
    assert.ok(!deploy.includes("git rev-parse --short HEAD"), "deploy must not stamp the short form");
    assert.ok(deploy.includes("cut -c1-7"), "deploy must keep the short form for the log");
    assert.ok(deploy.includes("package.json") && deploy.includes("version"), "deploy must read the release from package.json");
    assert.ok(deploy.includes('"revision":"%s","release":"%s","built_at"'), "release.json must carry revision + release + built_at");
    assert.ok(deploy.includes('"$FULL" "$REL" "$STAMP"'), "stamped revision must be the full SHA with release");
    assert.ok(deploy.includes("FULL=\"${FULL}-dirty\"") && deploy.includes("REV=\"${REV}-dirty\""), "dirty must tag both the full revision and the short log form");
    assert.ok(deploy.includes("rev=${REV} release=${REL}"), "deploy log must keep the short form plus release");
  });

  it("verify.sh accepts a full revision against a short expected prefix and vice versa", () => {
    const verify = read("deploy/verify.sh");
    assert.ok(verify.includes('[ "$REV" = "$EXPECTED_REV" ]'), "verify must keep the exact-match pass");
    assert.ok(verify.includes('case "$REV" in'), "verify must prefix-match live full against expected short");
    assert.ok(verify.includes('"$EXPECTED_REV"*)'), "verify must accept live starting with expected");
    assert.ok(verify.includes('case "$EXPECTED_REV" in'), "verify must prefix-match expected full against live short");
    assert.ok(verify.includes('"$REV"*)'), "verify must accept expected starting with live");
    const exactAt = verify.indexOf('[ "$REV" = "$EXPECTED_REV" ]');
    const fwdAt = verify.indexOf('case "$REV" in');
    const revAt = verify.indexOf('case "$EXPECTED_REV" in');
    const staleAt = verify.indexOf("FAIL live-revision: stale revision");
    assert.ok(exactAt !== -1 && fwdAt > exactAt && revAt > fwdAt && staleAt > revAt, "prefix passes must sit after exact match and before the stale fail");
  });
});

describe("gitignore covers local secrets (audit 2026-09-20-round7 Task 3)", () => {
  it(".gitignore lists .env and .env.* so one broad add cannot stage credentials", () => {
    const ignored = lines(read(".gitignore")).map((l) => l.trim());
    assert.ok(ignored.includes(".env"), ".gitignore lost the .env line");
    assert.ok(ignored.includes(".env.*"), ".gitignore lost the .env.* line");
    assert.ok(ignored.includes(".dev.vars"), ".gitignore lost the pre-existing .dev.vars line");
  });
});

describe("worker rev stamp + gate (audit 2026-09-20-round7 Task 3)", () => {
  it("both callers stamp via the shared helper before deploying the worker", () => {
    const deploy = read("deploy/deploy.sh");
    const yml = read(".github/workflows/deploy-worker.yml");
    assert.ok(deploy.includes("./deploy/stamp-worker-rev.sh"), "deploy.sh must invoke the shared worker-rev stamp");
    assert.ok(yml.includes("./deploy/stamp-worker-rev.sh"), "workflow must invoke the shared worker-rev stamp");
    assert.ok(yml.includes("Stamp worker revision"), "workflow must keep the stamp step name");
    const deployStampAt = deploy.indexOf("./deploy/stamp-worker-rev.sh");
    const deployAt = deploy.indexOf("deploy --config worker/wrangler.toml");
    assert.ok(deployAt !== -1 && deployStampAt < deployAt, "deploy.sh must stamp before deploying the worker");
    const ymlStampAt = yml.indexOf("./deploy/stamp-worker-rev.sh");
    const ymlDeployAt = yml.indexOf("deploy --config worker/wrangler.toml");
    assert.ok(ymlDeployAt !== -1 && ymlStampAt < ymlDeployAt, "workflow must stamp before deploying the worker");
  });

  it("shared helper stamps the full SHA into worker/src/rev.js", () => {
    const stamp = read("deploy/stamp-worker-rev.sh");
    assert.ok(stamp.includes("worker/src/rev.js"), "stamp must own worker/src/rev.js");
    assert.ok(stamp.includes("WORKER_REV"), "stamp must write the WORKER_REV binding");
    assert.ok(stamp.includes("git rev-parse HEAD"), "stamp fallback must read the full HEAD, not a short form");
    assert.ok(!stamp.includes("git rev-parse --short"), "stamp must not cut the revision to short");
    assert.ok(stamp.includes('export const WORKER_REV = "%s"'), "stamp must write a rev.js module");
  });

  it("worker root serves the stamped rev with an unknown dev default", () => {
    const worker = read("worker/src/index.js");
    const rev = read("worker/src/rev.js");
    assert.ok(worker.includes('from "./rev.js"'), "worker root must read the stamped rev module");
    assert.ok(worker.includes("rev: workerRev"), "worker root must serve the rev key");
    assert.ok(rev.includes('WORKER_REV = "unknown"'), "committed rev.js must default to unknown for wrangler dev");
  });

  it("verify.sh fails a mismatched worker rev the way it fails a stale Pages rev", () => {
    const verify = read("deploy/verify.sh");
    assert.ok(verify.includes("json.load(sys.stdin).get('rev'"), "verify.sh must parse the worker rev out of JSON");
    assert.ok(verify.includes("FAIL worker-revision: unreachable"), "an unreachable worker must fail named");
    assert.ok(verify.includes("FAIL worker-revision: unparsable body"), "an unparsable worker body must fail named");
    assert.ok(verify.includes("FAIL worker-revision: placeholder rev unknown"), "an unstamped worker rev must fail named");
    assert.ok(verify.includes("FAIL worker-revision: stale revision"), "a stale worker rev must fail named");
    assert.ok(verify.includes("ok   worker-revision"), "a matching worker rev must pass named");
    assert.ok(verify.includes('case "$WREV" in'), "verify must prefix-match worker full against expected short");
    assert.ok(verify.includes('case "$EXPECTED_REV" in'), "verify must prefix-match expected full against worker short");
  });
});

describe("$0 starter briefs for faceless-YouTube + SEO-sites (audit 2026-09-26-round1 Task 2)", () => {
  const STARTERS = [
    { file: "docs/FACELESS-YOUTUBE-STARTER.md", slug: "faceless-youtube-ai", name: "Channel census: 10 faceless niches" },
    { file: "docs/SEO-SITES-STARTER.md", slug: "ai-seo-content-sites", name: "SERP census: 10 programmatic niches" },
  ];
  const section = (text, heading) => {
    const start = text.indexOf(`## ${heading}`);
    assert.ok(start !== -1, `brief lost its ## ${heading} section`);
    const next = text.indexOf("\n## ", start + 1);
    return next === -1 ? text.slice(start) : text.slice(start, next);
  };

  for (const s of STARTERS) {
    it(`${s.file} carries its hypothesis, single metric, $0 breakdown, and modal values`, () => {
      const brief = read(s.file);
      assert.ok(brief.includes(s.slug), `brief lost its seed row ${s.slug}`);
      assert.ok(brief.includes("Falsified if zero niches pass"), "brief lost its falsifiable hypothesis");
      const metric = section(brief, "Metric and the single week-1 number");
      assert.ok(metric.includes("passing niches (0–10)"), "brief lost its single metric");
      assert.ok(metric.includes("count, not dollars"), "metric must read as a count, not dollars");
      assert.ok(metric.includes("unknown"), "expected revenue must stay unknown");
      const costs = section(brief, "$0 cost breakdown");
      assert.ok(costs.includes("Total spend: $0"), "brief lost its $0 total");
      const logging = section(brief, "Logging it");
      assert.ok(logging.includes(`"${s.name}"`), "brief lost its exact experiment name");
      assert.ok(logging.includes('"passing niches (0–10)" into the metric field'), "brief lost its exact metric value");
      assert.ok(logging.includes('"1+ passing niches" into the target field'), "brief lost its exact target value");
      assert.ok(logging.includes("paste the hypothesis above into the"), "brief lost its hypothesis handoff");
    });

    it(`${s.file} names no revenue figure and fits the modal bounds`, () => {
      const brief = read(s.file);
      const revenueClaim = brief.replace(/\$0/g, "").match(/\$\s*\d/);
      assert.ok(!revenueClaim, `brief names a revenue figure: ${revenueClaim && revenueClaim[0]}`);
      const logging = section(brief, "Logging it");
      const name = logging.match(/name the experiment\n?"([^"]+)"/)[1];
      assert.ok(name.length > 0 && name.length <= 200, `modal name must fit 200 chars, got ${name.length}`);
      const hypothesis = section(brief, "Hypothesis");
      assert.ok(hypothesis.length > 0 && hypothesis.length <= 8000, `hypothesis section must fit 8000 chars, got ${hypothesis.length}`);
      const metricValue = logging.match(/"([^"]+)" into the metric field/)[1];
      assert.ok(metricValue.length > 0 && metricValue.length <= 300, `modal metric must fit 300 chars, got ${metricValue.length}`);
    });

    it(`${s.file} queues the owner action without spend, accounts, or outbound sends`, () => {
      const brief = read(s.file);
      assert.ok(brief.includes("No spend, no new account"), "brief lost its no-spend queueing line");
      assert.ok(brief.includes("no message, post, or accepted term is needed"), "brief lost its no-outbound guard");
      assert.ok(brief.includes("this starter reads only"), "brief must read only, never send");
      assert.ok(brief.includes("docs/OWNER-ACTIONS.md"), "brief lost its owner-action handoff");
      assert.ok(brief.includes("Vet / Vet-&-starter, Start, and Win/Lose"), "brief lost its owner-button queue");
    });
  }
});

describe("GitHub Actions workflows: read-only tests.yml and secret-gated deploy-worker.yml", () => {
  it("tests.yml runs Node and Python tests on every push to master and pull request with read-only permissions and no secrets or publish commands", () => {
    const yml = read(".github/workflows/tests.yml");
    assert.ok(yml.includes("name: Tests"), "tests.yml must be named Tests");
    const trigger = yml.slice(yml.indexOf("on:"), yml.indexOf("jobs:"));
    assert.ok(trigger.includes("push:") && trigger.includes("branches: [master]"), "tests.yml must trigger on push to master");
    assert.ok(trigger.includes("pull_request:"), "tests.yml must trigger on pull_request");
    assert.ok(!trigger.includes("paths:"), "tests.yml must run on every push to master");
    assert.ok(yml.includes("permissions:") && yml.includes("contents: read"), "tests.yml must declare read-only contents permission");
    assert.ok(yml.includes("timeout-minutes: 10"), "tests.yml job must cap runtime at 10 minutes");
    assert.ok(yml.includes("actions/checkout@v4"), "tests.yml must check out the repository");
    assert.ok(yml.includes("actions/setup-node@v4") && yml.includes("node-version: 22"), "tests.yml must set up Node 22");
    assert.ok(yml.includes("actions/setup-python@v5") && yml.includes('python-version: "3.12"'), "tests.yml must set up Python 3.12");
    for (const cmd of ["npm ci", "npm test", "python -m unittest scripts/test_push_cockpit.py scripts/test_daily_update.py"]) {
      assert.ok(yml.includes(cmd), `tests.yml must run ${cmd}`);
    }
    assert.ok(yml.indexOf("npm ci") < yml.indexOf("npm test"), "npm ci must precede npm test");
    assert.ok(yml.indexOf("npm test") < yml.indexOf("python -m unittest"), "npm test must precede Python tests");
    for (const forbidden of ["secrets.", "CF_API_TOKEN", "CF_ACCOUNT_ID", "ADMIN_TOKEN", "wrangler", "d1 execute", "apply-d1-migrations", "deploy"]) {
      assert.ok(!yml.includes(forbidden), `tests.yml must not name secrets or publish/DB commands (${forbidden})`);
    }
  });

  it("deploy-worker.yml keeps its base name and worker/d1 paths trigger and checks secrets silently", () => {
    const yml = read(".github/workflows/deploy-worker.yml");
    assert.ok(yml.includes("name: Deploy research worker"), "deploy-worker.yml must keep its base name");
    const trigger = yml.slice(yml.indexOf("on:"), yml.indexOf("jobs:"));
    assert.ok(trigger.includes("branches: [master]"), "deploy-worker.yml must trigger on master");
    for (const p of ['- "worker/**"', '- "d1/**"', '- ".github/workflows/deploy-worker.yml"']) {
      assert.ok(trigger.includes(p), `deploy-worker.yml lost base trigger path ${p}`);
    }
    assert.ok(!/if:[^\n]*secrets\./.test(yml), "workflow must not reference secrets directly inside if:");
    const stepsIdx = yml.indexOf("steps:");
    const firstStep = yml.slice(stepsIdx, yml.indexOf("Notice when Cloudflare secrets are not set", stepsIdx));
    assert.ok(firstStep.includes("id: cf"), "first step must carry the secrets-check id");
    assert.ok(firstStep.includes("secrets.CF_API_TOKEN") && firstStep.includes("secrets.CF_ACCOUNT_ID"), "first step must read both secrets from env");
    assert.ok(firstStep.includes("GITHUB_OUTPUT"), "first step must write to GITHUB_OUTPUT");
    assert.ok(!/echo[^\n]*CLOUDFLARE_/.test(firstStep), "first step must never print secret values");
  });

  it("deploy-worker.yml prints a laptop-publish notice when secrets are absent and gates tests and publish steps in order", () => {
    const yml = read(".github/workflows/deploy-worker.yml");
    assert.ok(yml.includes("if: steps.cf.outputs.ready != 'true'"), "workflow must run a notice step when secrets are missing");
    assert.ok(yml.includes("::notice::") && yml.includes("The worker is published from the laptop."), "notice must state the worker is published from the laptop");
    const gatedMarkers = [
      "npm ci",
      "npm test",
      "npm install -g wrangler",
      "Fail fast when Cloudflare secrets are empty",
      "wrangler d1 execute aimoney --file=d1/schema.sql --remote",
      "./deploy/apply-d1-migrations.sh",
      "./deploy/stamp-worker-rev.sh",
      "wrangler deploy --config worker/wrangler.toml",
    ];
    let prev = -1;
    for (const m of gatedMarkers) {
      const at = yml.indexOf(m);
      assert.ok(at > prev, `gated step out of order or missing: ${m}`);
      const window = yml.slice(Math.max(0, at - 120), at + m.length + 120);
      assert.ok(window.includes("if: steps.cf.outputs.ready == 'true'"), `step must be gated on secrets: ${m}`);
      prev = at;
    }
  });
});

describe("verify.sh parses as a shell script (2026-10-16)", () => {
  // The text checks above all passed while an unquoted `<` in a case pattern
  // made verify.sh die with a syntax error at its live-revision gate, so the
  // revision, priority-list and freshness gates never ran (21 Sep to 16 Oct).
  it("sh -n accepts deploy/verify.sh", (t) => {
    const r = spawnSync(process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "sh", ["-n", "deploy/verify.sh"], { cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 15000 });
    if (r.error && r.error.code === "ENOENT") return t.skip("no sh on PATH");
    assert.equal(r.status, 0, `verify.sh does not parse: ${r.stderr}`);
  });
});
