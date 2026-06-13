-- ============================================================
-- 0011_v2_fundamentals_schema.sql
-- v2.0 投資人決策框架：基本面層 schema + 閘門 KV 參數
-- Spec: docs/superpowers/specs/2026-06-12-v2-investor-flow-design.md (Slice 1)
-- ============================================================

-- ── 月營收（FinMind TaiwanStockMonthRevenue）──
CREATE TABLE fundamentals_monthly (
  symbol TEXT NOT NULL,
  month TEXT NOT NULL,
  revenue REAL,
  revenue_yoy REAL,
  revenue_mom REAL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, month)
);

-- ── 季財報（EPS / 毛利 / 營益 / 淨利 / 權益 / ROE-TTM）──
CREATE TABLE fundamentals_quarterly (
  symbol TEXT NOT NULL,
  quarter TEXT NOT NULL,
  eps REAL,
  gross_margin REAL,
  operating_margin REAL,
  net_income REAL,
  equity REAL,
  roe_ttm REAL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, quarter)
);

-- ── 估值日頻（FinMind TaiwanStockPER：PER / PBR / 殖利率）──
CREATE TABLE valuation_daily (
  symbol TEXT NOT NULL,
  date DATE NOT NULL,
  per REAL,
  pbr REAL,
  dividend_yield REAL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, date)
);
CREATE INDEX idx_valuation_daily_symbol_date ON valuation_daily(symbol, date DESC);

-- ── candidates：基本面閘門結果 ──
ALTER TABLE candidates ADD COLUMN fundamental_pass INTEGER NOT NULL DEFAULT 0;
ALTER TABLE candidates ADD COLUMN fundamental_note TEXT;

-- ── recommendations：投資論點卡欄位（catalysts / invalidation_conditions 存 JSON array 字串）──
ALTER TABLE recommendations ADD COLUMN thesis TEXT;
ALTER TABLE recommendations ADD COLUMN catalysts TEXT;
ALTER TABLE recommendations ADD COLUMN invalidation_conditions TEXT;

-- ── metrics_daily：抓取次數 + 閘門通過率計數（沿用既有 INTEGER NOT NULL DEFAULT 0 慣例）──
ALTER TABLE metrics_daily ADD COLUMN fundamentals_fetch_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE metrics_daily ADD COLUMN screen_pass_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE metrics_daily ADD COLUMN screen_fail_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE metrics_daily ADD COLUMN screen_nodata_count INTEGER NOT NULL DEFAULT 0;

-- ── replacement_policy：v2 閘門參數預設（INSERT OR IGNORE → rerun-safe）──
INSERT OR IGNORE INTO replacement_policy (key, value) VALUES
  ('screen_roe_min', '0.10'),
  ('screen_gm_decline_quarters', '2'),
  ('screen_revenue_yoy_min', '0.0'),
  ('screen_per_percentile_max', '0.60'),
  ('screen_enabled', '1'),
  ('hard_stop_loss_pct', '-0.07');
