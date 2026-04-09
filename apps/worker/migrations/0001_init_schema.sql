-- ============================================================
-- 0001_init_schema.sql
-- Initial schema for tw-stock-assistant
-- ============================================================

-- 設定類
CREATE TABLE watchlist (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  notes TEXT
);

CREATE TABLE signal_weights (
  signal_key TEXT PRIMARY KEY,
  weight REAL NOT NULL,
  lower_bound REAL NOT NULL,
  upper_bound REAL NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  miss_count INTEGER NOT NULL DEFAULT 0,
  last_updated DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_reviewed_at DATETIME
);

-- 原始資料 (append-only)
CREATE TABLE raw_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  content TEXT,
  mentioned_symbols TEXT,
  posted_at DATETIME,
  scraped_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sentiment REAL,
  UNIQUE(source, url)
);
CREATE INDEX idx_raw_posts_posted_at ON raw_posts(posted_at);
CREATE INDEX idx_raw_posts_source ON raw_posts(source);

CREATE TABLE raw_news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  summary TEXT,
  related_tw_symbols TEXT,
  published_at DATETIME,
  scraped_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sentiment REAL,
  UNIQUE(source, url)
);
CREATE INDEX idx_raw_news_published_at ON raw_news(published_at);

CREATE TABLE price_daily (
  symbol TEXT NOT NULL,
  date DATE NOT NULL,
  open REAL,
  high REAL,
  low REAL,
  close REAL,
  volume INTEGER,
  foreign_buy INTEGER,
  trust_buy INTEGER,
  dealer_buy INTEGER,
  margin_balance INTEGER,
  short_balance INTEGER,
  PRIMARY KEY (symbol, date)
);

-- 分析產物
CREATE TABLE signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  run_at DATETIME NOT NULL,
  session TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  raw_value REAL NOT NULL,
  weighted_value REAL NOT NULL,
  evidence TEXT
);
CREATE INDEX idx_signals_run_at ON signals(run_at);
CREATE INDEX idx_signals_symbol ON signals(symbol);

CREATE TABLE recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  session TEXT NOT NULL,
  action TEXT NOT NULL,
  star_rating INTEGER NOT NULL,
  entry_low REAL,
  entry_high REAL,
  take_profit REAL,
  stop_loss REAL,
  operation TEXT,
  reasoning TEXT,
  risks TEXT,
  evidence_posts TEXT,
  triggered_signals TEXT,
  total_score REAL,
  discord_message_id TEXT,
  outcome TEXT,
  outcome_pnl_pct REAL
);
CREATE INDEX idx_recommendations_symbol ON recommendations(symbol);
CREATE INDEX idx_recommendations_created_at ON recommendations(created_at);

-- 回饋與模擬
CREATE TABLE feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  user_rating INTEGER,
  action TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio TEXT NOT NULL,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  symbol TEXT NOT NULL,
  entry_date DATE NOT NULL,
  entry_price REAL NOT NULL,
  shares INTEGER NOT NULL,
  exit_date DATE,
  exit_price REAL,
  exit_reason TEXT,
  pnl REAL,
  pnl_pct REAL
);
CREATE INDEX idx_positions_portfolio ON positions(portfolio);
CREATE INDEX idx_positions_open ON positions(portfolio, exit_date);

CREATE TABLE portfolio_snapshot (
  date DATE NOT NULL,
  portfolio TEXT NOT NULL,
  cash REAL NOT NULL,
  holdings_value REAL NOT NULL,
  total_value REAL NOT NULL,
  daily_pnl REAL,
  cumulative_pnl_pct REAL,
  PRIMARY KEY (date, portfolio)
);

CREATE TABLE llm_learning_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  recommendation_id INTEGER NOT NULL REFERENCES recommendations(id),
  signal_snapshot TEXT NOT NULL,
  predicted TEXT NOT NULL,
  actual_outcome TEXT NOT NULL,
  pnl_pct REAL NOT NULL,
  lesson TEXT
);

CREATE TABLE weight_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  signal_key TEXT NOT NULL,
  current_weight REAL NOT NULL,
  proposed_weight REAL NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewed_at DATETIME,
  discord_message_id TEXT
);

CREATE TABLE ingest_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at DATETIME NOT NULL,
  finished_at DATETIME,
  status TEXT NOT NULL,
  items_fetched INTEGER,
  error TEXT
);
CREATE INDEX idx_ingest_jobs_started_at ON ingest_jobs(started_at);
