-- ============================================================
-- 0006_seed_initial_prompt_versions.sql
-- Seed initial LLM prompt version registry rows.
-- Consumed by Plan 2a stock_profile backfill.
-- ============================================================

INSERT OR IGNORE INTO prompt_versions (version_key, prompt_text, model, params, notes) VALUES (
  'stock_profile_structurer_v1',
  'See src/llm/stock-profile-structurer.ts buildStockProfilePrompt with factor whitelist of 15 items and outputs key_products[] + sensitive_factors[]',
  'deepseek/deepseek-chat',
  '{"max_tokens": 512, "temperature": 0.2, "response_format": "json_object"}',
  'Initial structurer for 1800-stock seed backfill (Plan 2a Task 3-6)'
);
