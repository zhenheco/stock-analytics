import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';

describe('watchlist selection schema (migration 0004 + 0005)', () => {
  describe('new tables exist', () => {
    const expectedTables = [
      'universe',
      'stock_profile',
      'stock_aliases',
      'alias_candidates',
      'sensitive_factor_catalog',
      'sensitive_factor_mapping',
      'event_clusters',
      'event_cluster_members',
      'candidates',
      'decision_log',
      'replacement_policy',
      'prompt_versions',
      'metrics_daily',
    ];

    for (const table of expectedTables) {
      it(`${table} table exists`, async () => {
        const result = await env.DB
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
          .bind(table)
          .first();
        expect(result).not.toBeNull();
      });
    }
  });

  describe('seed data', () => {
    it('sensitive_factor_catalog has 15 v1 factors', async () => {
      const result = await env.DB
        .prepare(`SELECT COUNT(*) as cnt FROM sensitive_factor_catalog`)
        .first<{ cnt: number }>();
      expect(result?.cnt).toBe(15);
    });

    it('sensitive_factor_catalog contains oil_price', async () => {
      const row = await env.DB
        .prepare(`SELECT display_name FROM sensitive_factor_catalog WHERE factor_key = 'oil_price'`)
        .first<{ display_name: string }>();
      expect(row?.display_name).toBe('原油價格');
    });

    it('replacement_policy has 8 keys with expected defaults', async () => {
      const keys = ['max_slots', 'pinned_reserve_max', 'daily_max_new', 'per_theme_max',
        'stale_days_threshold', 'stale_days_to_drop', 'min_confidence_to_keep', 'cold_start_mode'];
      for (const key of keys) {
        const row = await env.DB
          .prepare(`SELECT value FROM replacement_policy WHERE key = ?`)
          .bind(key)
          .first<{ value: string }>();
        expect(row, `policy key ${key} missing`).not.toBeNull();
      }
    });

    it('max_slots = 100', async () => {
      const row = await env.DB
        .prepare(`SELECT value FROM replacement_policy WHERE key = 'max_slots'`)
        .first<{ value: string }>();
      expect(row?.value).toBe('100');
    });

    it('既有 watchlist 被 pin 為 1', async () => {
      const result = await env.DB
        .prepare(`SELECT COUNT(*) as cnt FROM watchlist WHERE is_pinned = 1`)
        .first<{ cnt: number }>();
      expect(result?.cnt).toBeGreaterThan(50);
    });

    it('既有 watchlist 標記 legacy_seed 原因', async () => {
      const result = await env.DB
        .prepare(`SELECT COUNT(*) as cnt FROM watchlist WHERE added_reason_code = 'legacy_seed'`)
        .first<{ cnt: number }>();
      expect(result?.cnt).toBeGreaterThan(50);
    });
  });

  describe('watchlist altered columns', () => {
    it('can insert with is_pinned + confidence + theme_tag', async () => {
      await env.DB
        .prepare(
          `INSERT INTO watchlist (symbol, name, is_pinned, confidence, theme_tag, added_reason_code)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind('TEST001', '測試股', 0, 0.7, 'test_theme', 'manual_add')
        .run();
      const row = await env.DB
        .prepare(`SELECT is_pinned, confidence, theme_tag FROM watchlist WHERE symbol = 'TEST001'`)
        .first<{ is_pinned: number; confidence: number; theme_tag: string }>();
      expect(row?.is_pinned).toBe(0);
      expect(row?.confidence).toBe(0.7);
      expect(row?.theme_tag).toBe('test_theme');
    });
  });
});
