-- ============================================================
-- 0012_v2_decision_log_invalidation_alert.sql
-- 放寬 decision_log.action CHECK 以容納 'invalidation_alert'（持倉論點失效警示）
-- Spec: docs/superpowers/specs/2026-06-12-v2-investor-flow-design.md (Slice 7)
-- ============================================================

CREATE TABLE decision_log_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'pin', 'unpin', 'ignore', 'invalidation_alert')),
  reason_code TEXT,
  reason_text TEXT,
  candidate_id INTEGER REFERENCES candidates(id),
  actor TEXT NOT NULL DEFAULT 'user',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO decision_log_new (id, symbol, action, reason_code, reason_text, candidate_id, actor, created_at)
  SELECT id, symbol, action, reason_code, reason_text, candidate_id, actor, created_at FROM decision_log;

DROP TABLE decision_log;

ALTER TABLE decision_log_new RENAME TO decision_log;

CREATE INDEX idx_decision_log_symbol ON decision_log(symbol);
CREATE INDEX idx_decision_log_created_at ON decision_log(created_at);
