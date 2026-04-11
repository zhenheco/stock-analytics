-- ============================================================
-- 0005_seed_factor_catalog_and_policy.sql
-- Seed sensitive_factor_catalog + replacement_policy
-- Mark existing watchlist entries as is_pinned = 1
-- ============================================================

-- ── Sensitive Factor Catalog（15 個 v1 factors）──
INSERT OR IGNORE INTO sensitive_factor_catalog (factor_key, display_name, description, data_source, direction_hint) VALUES
  ('oil_price',          '原油價格',          '布蘭特 / WTI 原油報價',        'macro_feed', '上漲對能源/塑化上游正面、對航空/航運/陸運負面'),
  ('dram_spot',          'DRAM 現貨價',       'DRAMeXchange 現貨報價',        'macro_feed', '上漲對 DRAM 廠正面、對 PC/手機品牌負面'),
  ('nand_spot',          'NAND 現貨價',       'NAND Flash 現貨報價',          'macro_feed', '上漲對 SSD 廠正面、對伺服器/消費電子負面'),
  ('usd_twd',            '美元/台幣',         '央行匯率',                      'macro_feed', '台幣貶值對出口電子/紡織正面、對進口/能源/航空負面'),
  ('freight_baltic',     '波羅的海指數 BDI',  '散裝航運運價指數',              'macro_feed', '上漲對散裝航運股正面'),
  ('freight_container',  '貨櫃運價 SCFI',     '上海出口貨櫃運價',              'macro_feed', '上漲對貨櫃航運股正面'),
  ('power_rate',         '台灣電價',          '台電電價調整',                  'manual',     '上漲對用電大戶（水泥/鋼鐵/半導體）負面'),
  ('copper_lme',         '銅價 LME',          '倫敦金屬交易所銅報價',          'macro_feed', '上漲對銅箔/電線電纜上游正面'),
  ('nickel_lme',         '鎳價 LME',          '倫敦金屬交易所鎳報價',          'macro_feed', '上漲對不鏽鋼/電池材料上游正面'),
  ('defense_budget',     '國防預算/軍工訂單', '政府國防預算與軍工標案',        'news',       '擴大對國防/軍工概念股正面'),
  ('ai_server_capex',    'AI server 資本支出','CSP 巨頭 capex 指引',           'news',       '擴大對 AI 伺服器供應鏈正面'),
  ('low_earth_satellite','低軌衛星',          '低軌衛星產業發展與訂單',        'news',       '擴大對低軌衛星供應鏈正面'),
  ('us_chip_sanction',   '美中晶片制裁',      '美國對中國先進製程管制',        'news',       '收緊對台灣晶圓代工/IC 設計正面、對中系客戶供應鏈負面'),
  ('fed_rate_direction', 'Fed 利率方向',      'FOMC 利率決策與點陣圖',         'macro_feed', '升息對成長股/科技股負面、對金融股正面'),
  ('taiex_liquidity',    '台股整體量能',      '大盤成交金額趨勢',              'derived',    '量縮對小型股/興櫃流動性負面');

-- ── Replacement Policy seed（v1 預設值）──
INSERT OR IGNORE INTO replacement_policy (key, value) VALUES
  ('max_slots',              '100'),
  ('pinned_reserve_max',     '30'),
  ('daily_max_new',          '10'),
  ('per_theme_max',          '15'),
  ('stale_days_threshold',   '14'),
  ('stale_days_to_drop',     '30'),
  ('min_confidence_to_keep', '0.3'),
  ('cold_start_mode',        '1');

-- ── Pin existing watchlist entries ──
-- 既有 60 支 watchlist 進 v1 時全部視為手動 pin，避免被新系統的 replacement policy 移除
UPDATE watchlist
SET
  is_pinned = 1,
  added_reason_code = 'legacy_seed',
  confidence = 0.8,
  last_evidence_at = CURRENT_TIMESTAMP
WHERE is_pinned = 0;
