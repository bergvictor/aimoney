-- AIMoney Lab schema (D1 / SQLite)
-- Opportunities: the priority list. Score is computed, never hand-set:
--   score = 100 * (value * confidence * fit) / (effort + 1), inputs 1-10.

CREATE TABLE IF NOT EXISTS opportunities (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  one_liner     TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'other',
  status        TEXT NOT NULL DEFAULT 'backlog',
  value         INTEGER NOT NULL DEFAULT 5,
  effort        INTEGER NOT NULL DEFAULT 5,
  confidence    INTEGER NOT NULL DEFAULT 5,
  fit           INTEGER NOT NULL DEFAULT 5,
  score         REAL NOT NULL DEFAULT 0,
  est_monthly_low   INTEGER NOT NULL DEFAULT 0,
  est_monthly_high  INTEGER NOT NULL DEFAULT 0,
  time_to_first_dollar TEXT NOT NULL DEFAULT '',
  capital_needed TEXT NOT NULL DEFAULT '',
  skills_needed TEXT NOT NULL DEFAULT '[]',
  source        TEXT NOT NULL DEFAULT 'seed',
  source_url    TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_opp_status_score ON opportunities(status, score DESC);
CREATE INDEX IF NOT EXISTS idx_opp_category ON opportunities(category);

-- Research briefs: evidence behind each opportunity. Latest per opportunity wins.
CREATE TABLE IF NOT EXISTS briefs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  opportunity_id  INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  version         INTEGER NOT NULL DEFAULT 1,
  summary         TEXT NOT NULL DEFAULT '',
  what_works      TEXT NOT NULL DEFAULT '',
  numbers_json    TEXT NOT NULL DEFAULT '[]',
  risks           TEXT NOT NULL DEFAULT '',
  first_steps     TEXT NOT NULL DEFAULT '',
  sources_json    TEXT NOT NULL DEFAULT '[]',
  author          TEXT NOT NULL DEFAULT 'seed',
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_briefs_opp ON briefs(opportunity_id, version DESC);

-- Experiments: strategies under test. One row per attempt, post-mortem required.
CREATE TABLE IF NOT EXISTS experiments (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  opportunity_id  INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  hypothesis      TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'planned',
  budget_cap      TEXT NOT NULL DEFAULT '',
  spent           TEXT NOT NULL DEFAULT '',
  metric          TEXT NOT NULL DEFAULT '',
  target          TEXT NOT NULL DEFAULT '',
  result          TEXT NOT NULL DEFAULT '',
  started_at      TEXT NOT NULL DEFAULT '',
  ended_at        TEXT NOT NULL DEFAULT '',
  post_mortem     TEXT NOT NULL DEFAULT '',
  revenue_cents   INTEGER NOT NULL DEFAULT 0,
  spent_cents     INTEGER NOT NULL DEFAULT 0,
  revenue_source  TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_exp_opp ON experiments(opportunity_id);
CREATE INDEX IF NOT EXISTS idx_exp_status ON experiments(status);

-- Raw signals the agents collected (deduped by source+external_id).
CREATE TABLE IF NOT EXISTS signals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  source        TEXT NOT NULL,
  external_id   TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL,
  url           TEXT NOT NULL DEFAULT '',
  snippet       TEXT NOT NULL DEFAULT '',
  published_at  TEXT NOT NULL DEFAULT '',
  opportunity_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL,
  processed     INTEGER NOT NULL DEFAULT 0,
  swept         INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE(source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_signals_unprocessed ON signals(processed, created_at);

-- Agent run log: every research pass, what it did, cost, errors.
CREATE TABLE IF NOT EXISTS agent_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  agent         TEXT NOT NULL,
  trigger       TEXT NOT NULL DEFAULT 'cron',
  started_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  finished_at   TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'running',
  signals_seen  INTEGER NOT NULL DEFAULT 0,
  added         INTEGER NOT NULL DEFAULT 0,
  updated       INTEGER NOT NULL DEFAULT 0,
  briefs        INTEGER NOT NULL DEFAULT 0,
  ai_calls      INTEGER NOT NULL DEFAULT 0,
  error         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_runs_started ON agent_runs(started_at DESC);

-- Money cockpit (2026-10-16): the goal is money actually received, so the
-- Today tab ranks paid work Victor can pick up and sums real money in.
-- Both tables are private: every API read and write needs the admin token.

-- Paid-work leads: labeling/expert roles, paid studies, cash bounties and
-- consulting assignments, from the worker's collectors and the daily income
-- loop. Collectors refresh title/pay/seen_at; only a human moves status.
CREATE TABLE IF NOT EXISTS leads (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  source        TEXT NOT NULL,                 -- github-bounty, mercor, respondent, doffin, demand-watch, manual, ...
  kind          TEXT NOT NULL DEFAULT 'gig',   -- labeling | study | bounty | consulting | gig
  external_id   TEXT NOT NULL DEFAULT '',      -- the source's own id (or URL); dedupe key with source
  title         TEXT NOT NULL,
  url           TEXT NOT NULL DEFAULT '',
  pay_text      TEXT NOT NULL DEFAULT '',      -- pay exactly as the source states it
  pay_usd       INTEGER NOT NULL DEFAULT 0,    -- whole-job pay in USD, 0 = unknown
  hourly_usd    INTEGER NOT NULL DEFAULT 0,    -- USD per hour, 0 = unknown
  hours         REAL NOT NULL DEFAULT 0,       -- estimated hours of Victor's time, 0 = unknown
  fit           INTEGER NOT NULL DEFAULT 5,    -- 1-10 match to his skills and languages
  fit_note      TEXT NOT NULL DEFAULT '',
  deadline      TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'new',   -- new | applied | doing | won | lost | skipped | expired
  notes         TEXT NOT NULL DEFAULT '',
  found_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  seen_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE(source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status, seen_at DESC);

-- Money ledger: one row per amount a provider confirmed (sale, payout email,
-- study payment, merged bounty). evidence is required, so nothing counts
-- without a receipt. kind 'transfer' (money moving between accounts, e.g. an
-- Apify balance paid out to PayPal) is listed but never summed, so earned
-- money is not counted twice. Refunds and fees are negative.
CREATE TABLE IF NOT EXISTS money_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at   TEXT NOT NULL,                 -- provider time, ISO 8601
  source        TEXT NOT NULL,                 -- mercor, apify, lemonsqueezy, respondent, github-bounty, ...
  line          TEXT NOT NULL DEFAULT '',      -- what earned it: a product slug or lead:<id>
  kind          TEXT NOT NULL DEFAULT 'income',-- income | refund | fee | transfer
  amount_cents  INTEGER NOT NULL,              -- signed, in the currency below
  currency      TEXT NOT NULL DEFAULT 'USD',
  evidence      TEXT NOT NULL,                 -- where the receipt is (mail subject + date, order id, payout id)
  external_id   TEXT NOT NULL DEFAULT '',      -- dedupe key with source
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE(source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_money_time ON money_events(occurred_at DESC);
