-- ============================================================
-- 0007_ingest_pipeline_schema.sql
-- Plan 2b: Ingest Pipeline — entity resolve + cluster + summarize
-- Spec: docs/superpowers/specs/2026-04-11-watchlist-selection-design.md
-- ============================================================

-- ── raw_news / raw_posts: entity resolution 結果寫回欄位 ──
ALTER TABLE raw_news ADD COLUMN resolved_symbols TEXT;
ALTER TABLE raw_news ADD COLUMN resolved_at DATETIME;
CREATE INDEX idx_raw_news_resolved_at ON raw_news(resolved_at);

ALTER TABLE raw_posts ADD COLUMN resolved_symbols TEXT;
ALTER TABLE raw_posts ADD COLUMN resolved_at DATETIME;
CREATE INDEX idx_raw_posts_resolved_at ON raw_posts(resolved_at);

-- ── stock_profile: retry_count（Plan 2a YELLOW 收尾） ──
ALTER TABLE stock_profile ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;

-- ── event_clusters: summarization retry 保護 + summarized_at 冪等 ──
ALTER TABLE event_clusters ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE event_clusters ADD COLUMN summarized_at DATETIME;
CREATE INDEX idx_event_clusters_summarized_at ON event_clusters(summarized_at);

-- ── prompt_versions: seed cluster_summarizer_v1 ──
INSERT INTO prompt_versions (version_key, prompt_text, model, params, notes) VALUES (
  'cluster_summarizer_v1',
  '對 24 小時內的新聞 cluster 產出 JSON：title / summary / event_type / importance(0-10) / affected_factors[]（必須從白名單挑選）',
  'deepseek/deepseek-chat',
  '{"temperature":0.2,"max_tokens":512,"response_format":"json_object"}',
  'Plan 2b Task 5; factor 白名單同 stock_profile_structurer_v1'
);
