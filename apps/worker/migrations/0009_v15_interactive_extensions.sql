-- 0009_v15_interactive_extensions.sql
-- v1.5 互動式擴展 schema：P5 (Pipeline B 閉環) + P6 (NL router) + P7 (Paper trading)
-- 配套 spec: docs/superpowers/specs/2026-05-01-revised-design.md

------------------------------------------------------------
-- P5: candidates 加 status 與 decided_at（auto-expire 用）
------------------------------------------------------------
ALTER TABLE candidates ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'
  CHECK (status IN ('pending', 'accepted', 'rejected', 'expired'));
ALTER TABLE candidates ADD COLUMN decided_at DATETIME;
CREATE INDEX idx_candidates_status_pending ON candidates(status, created_at)
  WHERE status = 'pending';

-- replacement_policy 新增 auto_execute_enabled key（cold start 預設 false）
INSERT OR IGNORE INTO replacement_policy (key, value) VALUES
  ('auto_execute_enabled', 'false'),
  ('button_expire_hours', '24'),
  ('fee_rate', '0.001425'),
  ('fee_discount', '0.5'),
  ('fee_min', '20'),
  ('tax_rate_stock', '0.003'),
  ('tax_rate_etf', '0.001'),
  ('day_trade_tax_discount', '0.5'),
  ('slippage_bps', '5');

------------------------------------------------------------
-- P5/P7: universe 加 security_type（動態取證交稅率）
------------------------------------------------------------
ALTER TABLE universe ADD COLUMN security_type TEXT NOT NULL DEFAULT 'stock'
  CHECK (security_type IN ('stock', 'etf', 'etn', 'index'));

-- 預先標記常見 ETF（0050 / 0056 / 006*）
UPDATE universe SET security_type = 'etf'
  WHERE symbol LIKE '00%' AND length(symbol) = 4;

------------------------------------------------------------
-- P6: NL Intent Log（Haiku router debug + audit）
------------------------------------------------------------
CREATE TABLE nl_intent_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  raw_message TEXT NOT NULL,
  parsed_intent TEXT,
  parsed_args TEXT,
  haiku_prompt_version TEXT,
  confidence REAL,
  validation_error TEXT,
  executed INTEGER NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_nl_intent_user_time ON nl_intent_log(user_id, created_at DESC);

------------------------------------------------------------
-- P7: Paper Trading
------------------------------------------------------------
CREATE TABLE paper_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  qty INTEGER NOT NULL CHECK (qty > 0),
  price REAL NOT NULL CHECK (price > 0),
  fee REAL NOT NULL DEFAULT 0,
  tax REAL NOT NULL DEFAULT 0,
  executed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  source TEXT NOT NULL DEFAULT 'slash'
    CHECK (source IN ('slash', 'nl_relay', 'auto_signal', 'stop_loss', 'take_profit')),
  note TEXT,
  realized_pnl REAL,
  lot_id INTEGER,                       -- buy: 自身 id；sell: 對應 buy 的 lot_id (FIFO)
  user_id TEXT NOT NULL DEFAULT 'owner'
);
CREATE INDEX idx_paper_tx_symbol_time ON paper_transactions(symbol, executed_at DESC);
CREATE INDEX idx_paper_tx_lot ON paper_transactions(lot_id);
CREATE INDEX idx_paper_tx_user ON paper_transactions(user_id, executed_at DESC);

CREATE TABLE paper_positions (
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  user_id TEXT NOT NULL DEFAULT 'owner',
  qty INTEGER NOT NULL CHECK (qty >= 0),
  avg_cost REAL NOT NULL,
  total_cost REAL NOT NULL,
  unrealized_pnl REAL,
  stop_loss_pct REAL,
  take_profit_pct REAL,
  opened_at DATETIME NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, symbol)
);

CREATE TABLE paper_account (
  user_id TEXT PRIMARY KEY DEFAULT 'owner',
  cash_balance REAL NOT NULL,
  equity_value REAL NOT NULL,
  realized_pnl_total REAL NOT NULL DEFAULT 0,
  initial_capital REAL NOT NULL DEFAULT 1000000,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Seed default account（個人自用）
INSERT INTO paper_account (user_id, cash_balance, equity_value)
  VALUES ('owner', 1000000, 1000000);

------------------------------------------------------------
-- P5: button interaction 暫存（pending button click 防 replay）
------------------------------------------------------------
CREATE TABLE pending_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  custom_id TEXT NOT NULL UNIQUE,       -- e.g. confirm_paper_buy_a3f1
  action_type TEXT NOT NULL,            -- 'paper_buy' | 'paper_sell' | 'watchlist_add' | 'watchlist_remove' | 'liquidate'
  payload TEXT NOT NULL,                -- JSON
  user_id TEXT NOT NULL,
  expires_at DATETIME NOT NULL,
  consumed_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_pending_actions_expires ON pending_actions(expires_at)
  WHERE consumed_at IS NULL;
