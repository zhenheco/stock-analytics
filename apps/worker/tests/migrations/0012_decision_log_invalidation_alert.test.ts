import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0012: decision_log allows invalidation_alert', () => {
  it('accepts an invalidation_alert row without violating the CHECK constraint', async () => {
    await applyAllMigrations(env.DB);

    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        '2330',
        'invalidation_alert',
        'invalidation:revenue',
        '月營收 YoY 連 2 月轉負',
        'cron',
      )
      .run();

    const row = await env.DB
      .prepare(
        `SELECT symbol, action, reason_code, actor
           FROM decision_log
          WHERE action = ?`,
      )
      .bind('invalidation_alert')
      .first<{ symbol: string; action: string; reason_code: string; actor: string }>();
    expect(row).toEqual({
      symbol: '2330',
      action: 'invalidation_alert',
      reason_code: 'invalidation:revenue',
      actor: 'cron',
    });
  });

  it('still rejects an unknown action value', async () => {
    await applyAllMigrations(env.DB);
    await expect(
      env.DB
        .prepare(
          `INSERT INTO decision_log (symbol, action, actor) VALUES (?, ?, ?)`,
        )
        .bind('2330', 'bogus_action', 'cron')
        .run(),
    ).rejects.toThrow();
  });

  it('preserves the existing decision_log indexes', async () => {
    await applyAllMigrations(env.DB);
    const indexes = await env.DB
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = ? AND tbl_name = ?
            AND name IN (?, ?)
          ORDER BY name`,
      )
      .bind('index', 'decision_log', 'idx_decision_log_symbol', 'idx_decision_log_created_at')
      .all<{ name: string }>();
    expect(indexes.results.map((r) => r.name)).toEqual([
      'idx_decision_log_created_at',
      'idx_decision_log_symbol',
    ]);
  });
});
