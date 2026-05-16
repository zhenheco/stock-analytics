-- 0010_v16_usage_loop_observability.sql
-- v1.6 Usage Loop & Observability

------------------------------------------------------------
-- Candidate digest delivery + action funnel
------------------------------------------------------------
CREATE TABLE candidate_digest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_date DATE NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  full_card_count INTEGER NOT NULL DEFAULT 0,
  summarized_card_count INTEGER NOT NULL DEFAULT 0,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  discord_message_id TEXT,
  sent_at DATETIME,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_candidate_digest_runs_date ON candidate_digest_runs(run_date DESC);

CREATE TABLE candidate_digest_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  digest_run_id INTEGER NOT NULL REFERENCES candidate_digest_runs(id),
  candidate_id INTEGER REFERENCES candidates(id),
  symbol TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK (
    action_kind IN ('add', 'reject', 'remove', 'keep', 'observe')
  ),
  custom_id TEXT NOT NULL UNIQUE,
  card_kind TEXT NOT NULL DEFAULT 'full' CHECK (card_kind IN ('full', 'summary')),
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'consumed', 'expired')),
  discord_message_id TEXT,
  clicked_at DATETIME,
  expired_at DATETIME,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_candidate_digest_actions_run ON candidate_digest_actions(digest_run_id);
CREATE INDEX idx_candidate_digest_actions_status ON candidate_digest_actions(status, created_at DESC);
CREATE INDEX idx_candidate_digest_actions_symbol ON candidate_digest_actions(symbol, created_at DESC);

------------------------------------------------------------
-- Trial / observe candidate loop
------------------------------------------------------------
CREATE TABLE trial_candidates (
  symbol TEXT PRIMARY KEY,
  candidate_id INTEGER REFERENCES candidates(id),
  status TEXT NOT NULL CHECK (status IN ('observed', 'graduated', 'expired', 'blocked')),
  reason_code TEXT,
  observed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at DATETIME,
  decided_at DATETIME,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_trial_candidates_status ON trial_candidates(status, expires_at);

------------------------------------------------------------
-- Paper trading command usage funnel
------------------------------------------------------------
CREATE TABLE paper_command_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  command_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('trade', 'query', 'reset')),
  source TEXT NOT NULL DEFAULT 'slash',
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'validation_error', 'error')),
  user_id TEXT NOT NULL,
  symbol TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_paper_command_log_created ON paper_command_log(created_at DESC);
CREATE INDEX idx_paper_command_log_kind ON paper_command_log(kind, status, created_at DESC);

------------------------------------------------------------
-- NL usage funnel outcome classification
------------------------------------------------------------
ALTER TABLE nl_intent_log ADD COLUMN outcome_reason TEXT;
ALTER TABLE nl_intent_log ADD COLUMN completed_at DATETIME;
CREATE INDEX idx_nl_intent_outcome ON nl_intent_log(outcome_reason, created_at DESC);

------------------------------------------------------------
-- v1.6 policy knobs
------------------------------------------------------------
INSERT OR IGNORE INTO replacement_policy (key, value) VALUES
  ('digest_full_card_limit', '3'),
  ('trial_candidate_expire_days', '7'),
  ('candidate_ignore_block_threshold', '3'),
  ('llm_cost_deepseek_per_call_estimate_usd', '0.0002'),
  ('llm_cost_estimation_basis', 'per-call estimate; replace with provider usage data when available');
