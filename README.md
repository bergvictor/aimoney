# AIMoney Lab

Ranks ways to earn money and tracks private income and open jobs for the owner.
The dashboard opens on **Start** (`?tab=today`): what runs by itself comes
first, then what needs your time. Public sites, plans and on-hold or dropped
ideas are visible without sign-in; private money and open jobs appear on top
once signed in.

- **Start tab** (the default, `data-tab="today"`): without a token, shows a
  slim sign-in line, **Runs by itself** (live status from `GET /api/products`,
  plus Apify store numbers and partner clicks), **Needs your time** (**Do this
  first** with its full brief and links, and **Then, in this order** for the
  next six active ideas), **What is online besides** (**Paid work, one order at
  a time** and **Demos**), **On hold** and **Dropped** (both closed at first).
  With the admin token, private sections come first (**Money received**, **Open
  paid work**, **In progress**, **Check before spending time**), followed by
  those public sections, then **Job search** at the bottom.
- **Paid work (leads)**: AI-labeling and expert roles, paid studies, cash
  bounties, Norwegian consulting and well-paid gigs that Victor applies to
  himself. Ranked by `score = expected USD per hour × fit / 10` (`leadScore` in
  `worker/src/lib.js`): stated pay counts in full, a missing rate falls back to
  a cautious rate per kind at half weight, so a guess never outranks a real
  number. Sources refresh title, pay and fit; only Victor moves a lead
  (Applied or Skip, then Doing, Won or Lost).
- **Money ledger**: only amounts backed by a receipt count. Every event needs
  `evidence` (mail subject and date, order id or payout id), is kept in whole
  cents in its own currency and is deduplicated on `(source, external_id)`, so
  a repeated push never counts twice. Refunds and fees count negative;
  transfers (a payout that only moves money already counted) are listed but
  never summed. Won on a lead records no money: that goes in when the payout
  lands.
- **Job search** (worker `aimoney-research`, job `leads`, logged in
  `agent_runs` as `leads-v1`, code in `worker/src/leads.js`): public listings
  from Mercor, Alignerr, User Interviews, GitHub bounties, Kons and Finn. A
  keyword fit (no AI call) keeps leads with fit 6 or more, the best 30 per
  source. Collector sources expire unseen or past-deadline `new` leads only
  after a complete pass; every pass also expires stale `new` leads from sources
  outside `LEAD_SOURCES` (unseen for 14 days or past their deadline).
  Schedule (UTC, `CRON_GROUPS` in `worker/src/leads.js`, the same expressions
  in `[triggers]` of `worker/wrangler.toml`): Alignerr, User Interviews, GitHub
  and Finn every 6 hours at :13, Mercor every 6 hours at :33, Kons at 05:53
  and 17:53. "Search for jobs now" on Start runs them all at once, and the
  block lists each source's last-seen date (marking sources older than 14 days
  as `old`). A GitHub token (`GITHUB_TOKEN`) is an optional worker secret
  (`docs/OWNER-ACTIONS.md`).
- **Daily income loop**: a Claude scheduled task on Victor's laptop
  (`~/.claude/scheduled-tasks/vimplement-income-loop/SKILL.md`) adds what only
  a signed-in local session can see: receipts from his mail, Lemon Squeezy
  sales from the LEVITIN payment watcher, Respondent, Prolific and Outlier
  invites, relevant demand-watch tenders and open roles from
  freelance_automation's job files. It pushes them with
  `scripts/push_cockpit.py` and reports money this month and the top 5 leads.
  It never applies, sends, posts or signs up for anything.
- **Private**: `/api/today`, `/api/leads`, `/api/money` and `/api/run` need
  `Authorization: Bearer <ADMIN_TOKEN>` on reads too (401 without it, 503 when
  the server has no token). The dashboard asks for the token once (Admin
  button) and keeps it in that browser's `localStorage`; nothing from Today is
  cached in the browser.
- **Idea board** (the older part, still there): the Priority list,
  Experiments and Research log tabs score AI money ideas by value, effort,
  confidence and fit. Its research agent is **paused since 2026-10-16** (owner
  decision): the idea pass runs only when an admin presses "Run idea triage
  now" (`POST /api/run?job=ideas`), never on a schedule, and that manual pass
  writes no briefs.

## Stack (matches the other deployments)

| Piece | What | Config |
|---|---|---|
| Dashboard | Cloudflare Pages, static `public/` + `scripts/stamp-release.sh` build | `wrangler.toml` |
| API | Pages Functions (`functions/api/`) + D1 | `wrangler.toml` |
| Worker `aimoney-research` | lead collectors on a cron trigger; the idea pass (Workers AI) on admin request only | `worker/wrangler.toml` |
| Database | D1 (`aimoney`): `leads`, `money_events`, plus the idea board's tables | `d1/schema.sql`, `d1/seed.sql` |
| Daily push | `scripts/push_cockpit.py`, run hidden by the income loop on Victor's laptop | the loop's `SKILL.md` |
| Infra manifest | hosts, services, URLs, checks | `deploy/public-surfaces.json` |

Live surfaces (after deploy):

- Dashboard: `https://aimoney.pages.dev` (Start works without sign-in; money and open jobs need the admin token)
- API health: `https://aimoney.pages.dev/api/health`
- API products: `https://aimoney.pages.dev/api/products` (public, cached 15 min, 1 min if every site fails)
- Worker: `https://aimoney-research.levitinvlad.workers.dev`

## Cockpit API (private routes need the token)

| Route | What |
|---|---|
| `GET /api/products` | Public. Live status of the fixed product list (`self`, `work` and `demo`) plus Apify store numbers and partner clicks, cached 15 min |
| `GET /api/today` | `money` (`this_month`, `last_month`, `all_time`, `by_source_this_month`, cents per currency), `recent_money`, top 15 new `leads` with `score`, `in_progress`, `lead_counts`, product `lines`, last `collector` run, `sources` (`[{source, last_seen}]`) |
| `GET /api/leads?status=&kind=&limit=` | leads with `score`, best first |
| `POST /api/leads` | `{leads: [...]}`, at most 200 → `{upserted, rejected: [indexes]}` |
| `PATCH /api/leads/:id` | `{status?, notes?, fit?}` → `{id, status}` |
| `GET /api/money?limit=` | `{events, totals}` |
| `POST /api/money` | `{events: [...]}` (at most 200) or one event → `{inserted, duplicates, rejected: [{index, error}]}`; 400 when every event is refused |
| `POST /api/run?job=leads\|ideas` | forwards to the worker's `POST /run` with the server's token → 202, or 502 when the worker fails |

A lead is `{source, kind, external_id, title, url, pay_text, fit, fit_note,
deadline}` (`kind`: labeling, study, bounty, consulting or gig; pay is read
from `pay_text` unless `pay_usd`, `hourly_usd` or `hours` are given). A money
event is `{source, amount_cents, currency, occurred_at, evidence, kind,
line, external_id}` (`kind`: income, refund, fee or transfer).

## The daily push (`scripts/push_cockpit.py`)

Python 3.12 standard library only, so the loop runs it hidden with
`pythonw.exe`:

```sh
pythonw.exe scripts/push_cockpit.py --in payload.json --out result.json \
  [--api https://aimoney.pages.dev] [--dry-run] \
  [--payments payment-alert-reader-verification.json] [--local-jobs] [--expire-days 14]
```

- The payload is `{"money": [...], "leads": [...]}`. Money goes first, then
  leads, each in batches of 50 (`--batch-size`, at most 200; 50 stays well
  inside the free plan's 10 ms of CPU per request), then `GET /api/today`. The
  result file gets `ok`, `money`, `leads`, `expired`, `today`, `report` (money
  this month and the top 5 leads), `warnings` and `errors`; the exit code is 1
  when a request failed or a money event was refused. `--dry-run` checks
  everything and writes what it would send without touching the cockpit API
  (with `--local-jobs`, Braintrust's public jobs list is still read).
- `--expire-days 14` moves the loop's own new leads that no source has shown
  for 14 days to expired, as the worker does for its sources, so closed roles
  and old invites leave Today. A lead listed again comes back as new; worker
  sources and leads typed in by hand are never touched.
- It checks before sending, stricter than the API where a slip would count
  wrong money: amounts are whole cents, the currency is required, an unknown
  money kind is refused and a negative amount needs kind refund or fee.
- `--payments` turns the watcher's verified Lemon Squeezy sales and refunds
  into money events with the exact amounts. `--local-jobs` adds open roles
  seen in the last 3 days in freelance_automation's job files: contract
  AI-labeling roles, consulting assignments and hourly gigs from USD 25 that
  match his skills. Mercor (the worker has it), the bidding marketplaces,
  full-time jobs, salaries and region-locked roles stay out.
- The admin token comes from `AIMONEY_ADMIN_TOKEN`, else the `ADMIN_TOKEN` line
  of the gitignored `.dev.vars`. It is never printed or written, the result is
  scrubbed of it, and requests never follow a redirect.
- Tests: `python -m unittest scripts/test_push_cockpit.py scripts/test_daily_update.py` (a fake API on
  127.0.0.1).

For unattended runs without a console window, `scripts/daily_update.py` reads a
private settings file outside this repository (template in
`scripts/daily_update.example.json`), checks fresh payments when available, and
runs the local job push with expiry. With `--local-jobs`, Braintrust is read
directly from its public jobs list instead of the local job file so its country
rule is kept. A freelance job counts only when its location list is empty,
includes Norway, or allows Europe or worldwide work, with hourly pay from 25
dollars or project and task pay from 300 dollars. Jobs of 35 hours a week or
more and jobs in other trades are left out. After a complete read of at
least 20 jobs, new Braintrust rows on the board that are no longer in the list
leave the same day; if the read is incomplete, nothing is sent or expired for
Braintrust and a warning is recorded. It writes `last-run.json` and a 200-line
`runs.log` next to the settings file without ever storing the token. On
Windows, `scripts/register_daily_update.ps1` registers or removes the scheduled
task `\AIMoney\DailyUpdate` to run it at 07:40 and 15:40 under normal user
rights.

## Delivery from MAIN

The Windows production path is `deploy/cockpit-delivery.mjs` with its versioned
manifest. It stages committed runtime files from fresh remote master, publishes
Pages and the lead-only Worker, then checks live asset hashes, revision, private
API denial and cron schedules. Use pinned Windows Wrangler 4.131.1 via
`--wrangler-dist` if the repo dependencies came from Linux.

The existing admin connection can be rotated together with
`scripts/sync-admin-token.mjs --rotate --report ABS_PRIVATE_REPORT`; an interrupted
rotation is retried with `--resume`. The credential stays in the existing Pages
and Worker secret plus the gitignored `.dev.vars`, never in reports.

## Quick start

```sh
# 1. Auth (values never enter version control)
export CLOUDFLARE_ACCOUNT_ID=97120bae9770152d66a6881976a2a2d4
export CLOUDFLARE_API_TOKEN=<token with Pages + Workers + D1 + AI edit>

# 2. Create the D1 database once, then put the id in both wrangler.toml files
wrangler d1 create aimoney
wrangler d1 execute aimoney --file=d1/schema.sql
wrangler d1 execute aimoney --file=d1/seed.sql

# 3. Deploy everything (Pages site + research worker), then verify
./deploy/deploy.sh
./deploy/verify.sh            # optional arg: expected SHA, full or short (default: current HEAD)
```

Every write and every cockpit read needs the bearer token: set `ADMIN_TOKEN` as
a Pages environment variable and as the worker secret (the same value), and keep
a local copy as an `ADMIN_TOKEN=...` line in the gitignored `.dev.vars` for the
daily push. Enter it once in the dashboard (Admin button); it is kept in that
browser's `localStorage` only.

## Idea board: how the priority score works

`score = 100 * (value * confidence * fit) / (effort + 1)`, each input 1–10:

- **value** — realistic monthly revenue at modest scale (10 ≈ $10k+/mo)
- **effort** — weeks of focused work to first dollar (10 ≈ 6+ months)
- **confidence** — strength of evidence (10 = multiple verified case studies)
- **fit** — leverage of your existing stack (automation, bots, content engines)

Status flow: `backlog → researching → testing → scaling | paused | killed`.
Killed strategies stay on the board with their post-mortem — that is the point.
Agent proposals enter as `researching` with an `UNREVIEWED` marker in notes and an effective score capped to ≤6000 until a human vets them (shared `effectiveScore` in `worker/src/lib.js`, used by both worker and API). Each proposal carries rough `est_monthly_low`/`est_monthly_high`, `capital_needed`, and `time_to_first_dollar` estimates from the same triage call — missing keys default to 0/0/''/'', inverted ranges clamp high up to low, zero-spend phrasings ("free"/"none"/bare "0") normalize to "$0 …"-form with the raw phrasing kept, and notes are tagged `agent estimates — correct on vet`; every field stays human-editable in the drawer, so the estimate is reversible at vet time.

## Idea board: review flow (who vets, what moves)

Reference for the older idea board. While the research agent is paused
(since 2026-10-16) nothing below runs on a schedule: triage happens only on
"Run idea triage now", and the cron-only brief pass writes nothing.

- The Priority tab opens with a "Start here today" strip — the #1-by-score actionable opportunity (killed and paused rows skipped, scaling stays eligible) with its $/mo range, capital to start, and the brief's first next action (one click opens its drawer) — plus a "Zero spend" chip filtering to rows whose capital need reads as $0 ("$0", bare "0", "free", or "none").
- The Priority tab's "Needs review (N · oldest 3d)" chip lists agent proposals oldest-first (`GET /api/opportunities?unreviewed=1&sort=oldest`); the age comes from `oldest_unreviewed_age_h` in `/api/health`.
- A human admin vets each row: "Vet" clears the `UNREVIEWED` marker (keeps status, lifts the 6000 cap) and appends a `[YYYY-MM-DD vetted]` tag that `/api/health` counts as `vetted_last_7d` (newest vetted tag also reported as `last_vetted`, null when never, so a stall shows its age; newest vetted-or-killed tag reported as `last_verdict`, so a kill-heavy clear still dates its verdict); the success toast offers one-click "Log experiment" so a vetted row links straight to its next experiment. "Kill" sets `killed` and requires a one-line post-mortem in notes. "Vet & log starter" does Vet plus a planned starter experiment prefilled from the row (name/hypothesis/metric, all editable via Update; on the three $0 draft rows the prefill is the draft's exact name/hypothesis/metric/target from `docs/*-STARTER.md`) and flips the row to `testing` in one tap (a retry resumes the planned starter instead of POSTing a duplicate); like Vet/Kill it auto-focuses the next unreviewed row, and its toast offers one-click Start. The drawer offers the same Vet/Kill for unreviewed rows, and its admin status-to-`killed` save prompts for the same post-mortem instead of saving directly. In the Needs-review filter, `V` vets the focused row and `K` opens its inline post-mortem (Confirm kills), each auto-focusing the next unreviewed row — one human verdict per keypress, no bulk path. Verdicting row N prefetches row N+1's detail in the background and focusing row N re-arms N itself plus N+1 (notes-only cache, 5-min TTL, dropped on refresh; the post-refresh focus lands after the wipe), so a focused row's verdict costs zero detail GETs — only its PATCH; a failed PATCH keeps the row visible with its `<Action> failed` toast.
- `researching → testing` is a human decision: flip to `testing` when you start a real experiment (log it on the Experiments tab, move it `planned → running`). The agent never moves status.
- The Experiments tab sorts each column stale-first with `Nd` age chips on `planned`/`running` cards (`days_in_status` from `/api/experiments`); an experiment whose opportunity was deleted keeps its card with an `orphaned` pill instead of vanishing.
- Closing an experiment as `won`/`lost` requires `result` + `post_mortem`; `ended_at` stamps automatically. `running` stamps `started_at` when empty. The same closure rules, stamps, invalid-status 400, and outcome-ledger append apply when creating an experiment (plus a 404 on unknown `opportunity_id`); creating and updating an opportunity rejects bad ranges, updating with an invalid status 400s, a notes PATCH that clears `UNREVIEWED` without a `[YYYY-MM-DD vetted]`/`[YYYY-MM-DD killed]` tag 400s naming the missing verdict tag (row stays in the queue; digit-shaped-but-impossible dates such as `[2026-13-40 vetted]` fail the same guard), a killed clear without post-mortem text after the tag 400s naming it (reviewed-row kills pass unchanged), and creating a brief 404s on unknown parent. The range rule rejects `est_monthly_low > est_monthly_high`. Closing via create or update appends a one-line `[date outcome]` entry with `$X rev / $Y spent` from the closed row's cents to the parent opportunity notes (score untouched) — only after the write succeeds, so a failed close leaves no phantom line and the retry appends exactly one; the drawer admin zone then offers a suggested ±1 value/confidence rescore the human applies with one click — never auto-applied. Experiments record precise `revenue_cents`/`spent_cents` (dollars in the modal under a `Revenue received ($)` label — only money actually received goes here, since every recorded cent counts toward lifetime revenue; the modal's legacy `Spent` field is uncounted free text — only `Precise spend ($)` counts toward lifetime spend; integer cents in the API; board and drawer cards show the $ figures plus an optional `revenue_source` rendered as `via {source}` (empty renders unchanged; drawer adds the ended date; the one-click Win row takes the same optional source inline, empty renders unchanged, plus an optional spend, empty leaving the row's existing spend untouched rather than 0)), and `/api/health` sums `revenue_last_7d` in cents from rows closed `won`/`lost` in 7d. The Add opportunity modal asks for $/mo low–high, capital needed, and time to first $ so manual adds match the `Zero spend` filter and EV ranking.
- The Experiments header shows `X decisions this week · Y vetted this week → Z total experiments · $W revenue this week · $V lifetime · $S spent` from `/api/health` (`decisions_last_7d` = `won`/`lost` with `ended_at` in 7d; `vetted_last_7d` = rows carrying a `[YYYY-MM-DD vetted]` tag dated in the last 7 calendar days; `revenue_last_7d` = cents from rows closed `won`/`lost` in 7d, hidden when the key is absent on old backends; `revenue_total`/`spent_total` = cents from all rows regardless of status (open rows count once recorded) with no date bound, shown as `· $V lifetime · $S spent`, each leg hidden when its key is absent on old backends), plus `N vetted, no experiment` (`vetted_no_experiment`, killed rows excluded — a vet-then-kill keeps its vetted tag but needs no experiment) when vetted rows still lack an experiment — rendered as a button that filters the Priority ledger to exactly those rows (`GET /api/opportunities?vetted_no_experiment=1`), with the notice Clear button or any filter chip clearing back to the full list. When the week has zero decisions, the header nudges with the stalest open card's name and age (one click jumps to its board card; planned cards carry a one-click Start) — read-only, no auto-transitions. When the decisions probe fails, the decisions count falls back to the already-loaded list (won/lost closed in 7d; unknown stays unknown when that fetch also failed) so the week line and the nudge survive the outage — health numbers win whenever present. The decisions COUNT runs as its own probe with no money column, so a money-column outage no longer nulls the lane metric.
- Triage takes the oldest unprocessed signals first (6 per run); signals older than 30d are swept aside with a count and a `swept` marker (a failed sweep logs `stale:failed` and triage proceeds; a pre-migration table retries the markerless shape) so ancient backlog cannot wedge the queue. On slug collision the worker links the signal to the existing row as supports — reversible, notes newest-kept, no status move; a failed collision lookup leaves the signal unprocessed for retry and logs `slug_select:failed` (never noise). A fresh signal whose URL exactly matches an existing opportunity `source_url` or an already-linked signal URL is linked as supports before triage — reversible, notes newest-kept, no status move, no AI call. A failed link is skipped and counted (`prepass:N_failed` in the run log) so one flaky write cannot abort the tick; a failed pre-pass notes append is counted (`prepass_notes:N_failed`, the link itself still counts); failed pre-pass lookups log `prepass_select:failed` and fall through to AI triage; skipped signals stay unprocessed for a later tick. Each run inserts at most 2 new proposals (inflow ≤ brief capacity; while bare-without-brief exceeds 10 the cap drops to 1 for that tick; while unreviewed exceeds 10 the cap drops to 0 for that tick — inflow paused); a failed gate count keeps the looser cap and logs `bare_count:failed` / `unreviewed_count:failed`; overflow new-verdict signals stay unprocessed for a later tick — reversible, no status moves. A paused tick still runs the classify AI call but applies only supports/noise verdicts (new-verdict signals stay unprocessed for a later tick), logged as `inflow:paused`, and still briefs bare rows. `/api/health` reports the same pause as `inflow_paused` (true past 10 unreviewed, null on outage).
- Manual `Run idea triage now` (`POST /api/run?job=ideas`, which the API forwards to the worker's `POST /run`) collects and triages only (the 202 carries `briefs_skipped:true`); briefs land only on cron ticks (none while the agent is paused) — even with zero fresh signals, when only the classify call is skipped — one bare row (oldest-unreviewed-first when the oldest unreviewed exceeds 48h, otherwise top-scored excluding killed/paused; the run log shows the brief mode and names fully failed sources (`src_fail:hn,github`), partially failed ones (`src_partial:hn:1/4` ok/total), and failed brief writes (`brief:failed`), and partially failed verdict batches (`verdict:N_failed`), skipped pre-pass links (`prepass:N_failed`), failed stale sweeps (`stale:failed`), failed pre-pass lookups (`prepass_select:failed`), and failed bare-row lookups (`bare_select:failed`), and failed inflow-gate counts (`bare_count:failed`, `unreviewed_count:failed`), failed pre-pass notes appends (`prepass_notes:N_failed`), failed slug-collision lookups (`slug_select:failed`), and failed backlog-age lookups (`brief_age:failed`, brief mode falls back to top-scored), and empty classify output (`classify:empty`, the model answered garbage rather than the queue being quiet); a tick whose database is unreachable logs one `cron-failed` line to the worker tail instead of resolving silently) plus, when the oldest unreviewed exceeds 48h, one extra oldest-unreviewed bare row (second-oldest when the first pass already took the oldest; the oldest itself when the first pass came up empty). The agent pill and Research log show added/updated with 24h triage noise plus the swept count from health (`noise_24h` counts model-verdict noise only; time-expired discards render beside it as `M swept` from `swept_total`, hidden when null on pre-migration tables where the combined count still reads under `noise_24h`). Log rows stuck in `running` past 30 min carry a read-only `stale?` badge — the worker reaper still owns the transition. The pill also mirrors the review backlog (`N to review · oldest Xd` plus `last verdict Xd ago` — `never vetted` when health reports no verdict yet — plus `inflow paused` when the health bit is true, cached snapshot first, live refresh wins); clicking it jumps to the Needs-review filter.
- Scores stay honest everywhere: the drawer shows the same capped score as the ledger with a "(capped — unreviewed)" marker until a human vets the row, and rows without a brief carry a "no brief" pill in the score cell (the review chip tooltip counts them).
- A failed API fetch shows a named error banner with Retry (and `db down` turns the agent pill red) instead of an empty board — the Needs-review filter shows a load-failure row instead of the empty-queue all-clear; hung requests time out (15s reads, 25s writes) into the same banner for reads and the existing `<Action> failed` toast for writes; when /api/health isolates failing probes, the banner and the agent-pill tooltip name them, the missing columns, and the schema-migration one-liner while the pill stays green (the key is absent unless at least one probe actually failed); `testing · 0 experiments`, `testing · nothing running`, and `running exp · opp still researching` badges flag status mismatches read-only — the human still owns every status move. On every load the agent pill, Start-here strip, and review chip first paint from the last-good localStorage snapshot (parts older than one 6h cron tick carry a stale mark); the live refresh always wins, and a failed refresh keeps the cache instead of blanking. A cached Vet/Kill tap before the first list load toasts that the list is still loading instead of dropping the tap.

## Seed vs live counts

- `d1/seed.sql` inserts 12 researched opportunities. Live boards show more (e.g. 40) because the research agent appended proposals every 6 hours until its pause on 2026-10-16, and humans add rows. Seed runs once on an empty table; live count = 12 seeds + agent proposals + manual adds. Killed rows stay listed, so the count only grows. The seed file is re-runnable (every statement is a no-op when its row already exists) and the deploy.sh seed guard aborts the deploy instead of seeding when it cannot measure the table. Live tables created before 2026-09-20 may lack the money columns (`revenue_cents`, `spent_cents`); `/api/health` then names them in `schema_missing_columns` with a disabled line (while `decisions_last_7d` still reports from its COUNT-only probe) until the owner sets `ALLOW_SCHEMA_MIGRATION=1` (Pages env var), after which the next health check adds exactly the two `ADD COLUMN` statements from `d1/migrate-2026-09-20-experiment-cents.sql` (once per isolate, no endpoint) and reports numbers on the same call; a failed attempt reports a failed line naming the still-missing columns and retries on the next call. Experiment writes against a table missing `revenue_source` retry once without it (stored as `''`); when a non-empty source is dropped the 200/201 names it in `dropped: ["revenue_source"]` and the dashboard success toast says so by name. Experiment writes carrying no cents (both legs zero/absent) retry without the money columns on a pre-money table — the $0 starter→Start→Win/Lose loop works before the migration; any nonzero cent value still 503s naming the column, so no recorded cent is ever silently dropped. The source column itself arrives only via the CI/manual migration (the `CF_API_TOKEN` and `CF_ACCOUNT_ID` repo secrets plus a redeploy, or a local `deploy/deploy.sh` run, which applies `d1/migrate-2026-09-20-revenue-source.sql`), so a dropped `via` cannot be re-entered until then. Any other missing column answers 503 naming only it (write-only columns are never auto-migrated).

## Token rotation

- `ADMIN_TOKEN` lives in three places: the Pages env var, the worker secret (`wrangler secret put ADMIN_TOKEN --config worker/wrangler.toml`) and the local `.dev.vars` the daily push reads. Each dashboard browser keeps a copy in `localStorage` (`aimoney_admin`).
- To rotate: set the new value in the Pages env and the worker secret, redeploy, update `.dev.vars`, then re-enter it in the dashboard via the Admin button. Until then the old copies get 401: the Today tab says the token was refused and the daily push stops with an HTTP 401 error. No expiry; rotate manually when shared or leaked.

## Repo layout

```
public/            Pages site (no build step): Start, Priority list, Experiments, Research log
functions/api/     REST API (D1 backend): cockpit routes + public products + idea board routes
functions/lib/     Shared Pages Function helpers (fixed product status checker)
worker/src/        worker: lead collectors + the paused idea pass (Workers AI); lib.js holds the shared ranking and checks
d1/                schema.sql + seed.sql + migrations
deploy/            deploy.sh, verify.sh, cockpit-delivery, worker-delivery, public-surfaces.json (infra manifest)
.github/workflows/ tests.yml runs Node and Python tests on every push to master and pull request (read-only, no secrets); deploy-worker.yml watches worker and D1 changes only, tests before publishing when Cloudflare secrets are set, and otherwise prints a notice that publishing runs from the laptop
scripts/           stamp-release.sh (Pages build), push_cockpit.py + test_push_cockpit.py (the daily push)
```
