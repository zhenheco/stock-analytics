-- ============================================================
-- 0004_watchlist_selection_schema.sql
-- Watchlist 動態選股系統：schema 擴充
-- Spec: docs/superpowers/specs/2026-04-11-watchlist-selection-design.md
-- ============================================================

-- ── Universe：候選池全量（TWSE 上市 + TPEx 上櫃）──
CREATE TABLE universe (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('TWSE', 'TPEx', 'ESB')),
  industry TEXT,
  sub_industry TEXT,
  listed_at DATETIME,
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_universe_market ON universe(market);
CREATE INDEX idx_universe_industry ON universe(industry);

-- ── Stock Profile：精簡版（Plan 2 才會有資料）──
CREATE TABLE stock_profile (
  symbol TEXT PRIMARY KEY REFERENCES universe(symbol),
  key_products TEXT,
  sensitive_factors TEXT,
  profile_source TEXT,
  confidence REAL NOT NULL DEFAULT 0.5,
  last_llm_version TEXT,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ── Entity / Alias Registry ──
CREATE TABLE stock_aliases (
  alias TEXT NOT NULL,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  alias_type TEXT NOT NULL CHECK (alias_type IN ('name', 'short', 'en', 'product', 'subsidiary')),
  confidence REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (alias, symbol)
);
CREATE INDEX idx_aliases_lookup ON stock_aliases(alias);

CREATE TABLE alias_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alias TEXT NOT NULL,
  symbol TEXT NOT NULL,
  source TEXT NOT NULL,
  suggested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'accepted', 'rejected'))
);

-- ── Sensitive Factor Catalog & Mapping ──
CREATE TABLE sensitive_factor_catalog (
  factor_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT,
  data_source TEXT,
  direction_hint TEXT
);

CREATE TABLE sensitive_factor_mapping (
  factor_key TEXT NOT NULL REFERENCES sensitive_factor_catalog(factor_key),
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  direction TEXT NOT NULL CHECK (direction IN ('positive', 'negative')),
  order_of_effect INTEGER NOT NULL DEFAULT 1,
  confidence REAL NOT NULL DEFAULT 0.8,
  source TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (factor_key, symbol, direction)
);
CREATE INDEX idx_factor_mapping_symbol ON sensitive_factor_mapping(symbol);

-- ── Event Clusters ──
CREATE TABLE event_clusters (
  id TEXT PRIMARY KEY,
  cluster_key TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  event_type TEXT,
  importance REAL NOT NULL,
  mention_count INTEGER NOT NULL DEFAULT 0,
  source_diversity INTEGER NOT NULL DEFAULT 0,
  first_seen_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  affected_factors TEXT,
  llm_prompt_version TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_event_clusters_last_seen ON event_clusters(last_seen_at);
CREATE INDEX idx_event_clusters_importance ON event_clusters(importance);

CREATE TABLE event_cluster_members (
  cluster_id TEXT NOT NULL REFERENCES event_clusters(id),
  source_type TEXT NOT NULL CHECK (source_type IN ('news', 'post')),
  source_id TEXT NOT NULL,
  PRIMARY KEY (cluster_id, source_type, source_id)
);

-- ── Candidates ──
CREATE TABLE candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  run_date DATE NOT NULL,
  total_score REAL NOT NULL,
  rule_score REAL NOT NULL DEFAULT 0,
  stat_score REAL NOT NULL DEFAULT 0,
  llm_score REAL NOT NULL DEFAULT 0,
  liquidity_score REAL NOT NULL DEFAULT 0,
  technical_score REAL NOT NULL DEFAULT 0,
  top_clusters TEXT,
  top_factors TEXT,
  reasoning_summary TEXT,
  confidence REAL NOT NULL DEFAULT 0.5,
  theme_tag TEXT,
  is_new_today INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(symbol, run_date)
);
CREATE INDEX idx_candidates_run_date ON candidates(run_date);
CREATE INDEX idx_candidates_score ON candidates(total_score);

-- ── Decision Log ──
CREATE TABLE decision_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'pin', 'unpin', 'ignore')),
  reason_code TEXT,
  reason_text TEXT,
  candidate_id INTEGER REFERENCES candidates(id),
  actor TEXT NOT NULL DEFAULT 'user',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_decision_log_symbol ON decision_log(symbol);
CREATE INDEX idx_decision_log_created_at ON decision_log(created_at);

-- ── Replacement Policy（鍵值對）──
CREATE TABLE replacement_policy (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ── Prompt Version Registry ──
CREATE TABLE prompt_versions (
  version_key TEXT PRIMARY KEY,
  prompt_text TEXT NOT NULL,
  model TEXT NOT NULL,
  params TEXT,
  notes TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ── Metrics Daily ──
CREATE TABLE metrics_daily (
  date DATE PRIMARY KEY,
  candidates_generated INTEGER NOT NULL DEFAULT 0,
  candidates_accepted INTEGER NOT NULL DEFAULT 0,
  candidates_rejected INTEGER NOT NULL DEFAULT 0,
  watchlist_size INTEGER NOT NULL DEFAULT 0,
  watchlist_churn INTEGER NOT NULL DEFAULT 0,
  llm_calls_haiku INTEGER NOT NULL DEFAULT 0,
  llm_calls_deepseek INTEGER NOT NULL DEFAULT 0,
  llm_cost_usd REAL NOT NULL DEFAULT 0,
  clusters_formed INTEGER NOT NULL DEFAULT 0,
  avg_cluster_size REAL NOT NULL DEFAULT 0,
  entity_resolution_hit_rate REAL NOT NULL DEFAULT 0,
  entity_resolution_llm_fallback INTEGER NOT NULL DEFAULT 0
);

-- ── Extend existing watchlist ──
ALTER TABLE watchlist ADD COLUMN added_reason_code TEXT;
ALTER TABLE watchlist ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE watchlist ADD COLUMN theme_tag TEXT;
ALTER TABLE watchlist ADD COLUMN confidence REAL NOT NULL DEFAULT 0.5;
ALTER TABLE watchlist ADD COLUMN last_evidence_at DATETIME;
