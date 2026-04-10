-- Initial watchlist seed
INSERT OR IGNORE INTO watchlist (symbol, name, notes) VALUES
  ('2330', '台積電', '半導體龍頭，AI 主軸'),
  ('2317', '鴻海', 'AI server + Apple 供應鏈'),
  ('2454', '聯發科', 'IC 設計，手機+AI edge'),
  ('2308', '台達電', '電源管理，特斯拉/伺服器'),
  ('3037', '欣興', 'ABF 載板，Nvidia 供應');

-- Initial signal_weights from spec
INSERT OR IGNORE INTO signal_weights (signal_key, weight, lower_bound, upper_bound) VALUES
  ('rsi_oversold', 1.0, 0.5, 1.5),
  ('rsi_overbought', -1.0, -1.5, -0.5),
  ('macd_golden_cross', 1.2, 0.6, 1.8),
  ('macd_death_cross', -1.2, -1.8, -0.6),
  ('ma_breakout_60', 1.0, 0.5, 1.5),
  ('ma_breakdown_60', -1.0, -1.5, -0.5),
  ('kd_low_cross', 0.8, 0.4, 1.2),
  ('bb_lower_touch', 0.6, 0.3, 0.9),
  ('foreign_buy_3d', 1.5, 0.75, 2.25),
  ('foreign_sell_3d', -1.5, -2.25, -0.75),
  ('trust_buy_5d', 1.3, 0.65, 1.95),
  ('dealer_self_buy', 0.6, 0.3, 0.9),
  ('chip_concentration', 1.0, 0.5, 1.5),
  ('margin_increase_warn', -0.8, -1.2, -0.4),
  ('social_heat_spike', 0.8, 0.4, 1.2),
  ('social_sentiment_positive', 0.6, 0.3, 0.9),
  ('social_sentiment_negative', -0.8, -1.2, -0.4),
  ('ptt_titles_explicit_buy', 0.4, 0.2, 0.6),
  ('social_contrarian_warn', -1.0, -1.5, -0.5),
  ('us_supplychain_positive', 1.2, 0.6, 1.8),
  ('us_supplychain_negative', -1.2, -1.8, -0.6),
  ('industry_news_positive', 0.8, 0.4, 1.2),
  ('company_specific_news', 1.0, 0.5, 1.5),
  ('fed_hawkish', -0.5, -0.75, -0.25);
