import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0011: v2 fundamentals schema + KV params', () => {
  it('creates fundamentals_monthly, fundamentals_quarterly, valuation_daily tables', async () => {
    await applyAllMigrations(env.DB);

    const tables = await env.DB.prepare(
      `SELECT name
         FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'fundamentals_monthly',
            'fundamentals_quarterly',
            'valuation_daily'
          )
        ORDER BY name`,
    ).all<{ name: string }>();

    expect(tables.results.map((row) => row.name)).toEqual([
      'fundamentals_monthly',
      'fundamentals_quarterly',
      'valuation_daily',
    ]);
  });

  it('fundamentals_monthly has composite PK (symbol, month) and expected columns', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(fundamentals_monthly)`,
    ).all<{ name: string; pk: number }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'symbol',
        'month',
        'revenue',
        'revenue_yoy',
        'revenue_mom',
        'fetched_at',
      ]),
    );
    // Composite PK on (symbol, month): both flagged as PK members.
    const pkCols = cols.results
      .filter((r) => r.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((r) => r.name);
    expect(pkCols).toEqual(['symbol', 'month']);
  });

  it('fundamentals_quarterly has composite PK (symbol, quarter) and expected columns', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(fundamentals_quarterly)`,
    ).all<{ name: string; pk: number }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'symbol',
        'quarter',
        'eps',
        'gross_margin',
        'operating_margin',
        'net_income',
        'equity',
        'roe_ttm',
        'fetched_at',
      ]),
    );
    const pkCols = cols.results
      .filter((r) => r.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((r) => r.name);
    expect(pkCols).toEqual(['symbol', 'quarter']);
  });

  it('valuation_daily has composite PK (symbol, date), expected columns, and a symbol+date index', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(valuation_daily)`,
    ).all<{ name: string; pk: number }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'symbol',
        'date',
        'per',
        'pbr',
        'dividend_yield',
        'fetched_at',
      ]),
    );
    const pkCols = cols.results
      .filter((r) => r.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((r) => r.name);
    expect(pkCols).toEqual(['symbol', 'date']);

    const indexes = await env.DB.prepare(
      `SELECT name
         FROM sqlite_master
        WHERE type = 'index'
          AND tbl_name = 'valuation_daily'
          AND name = 'idx_valuation_daily_symbol_date'`,
    ).all<{ name: string }>();
    expect(indexes.results.map((r) => r.name)).toEqual([
      'idx_valuation_daily_symbol_date',
    ]);
  });

  it('adds fundamental gate columns to candidates', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(candidates)`,
    ).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(['fundamental_pass', 'fundamental_note']),
    );
  });

  it('adds thesis-card columns to recommendations', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(recommendations)`,
    ).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'thesis',
        'catalysts',
        'invalidation_conditions',
      ]),
    );
  });

  it('adds fundamentals/screen counters to metrics_daily', async () => {
    await applyAllMigrations(env.DB);

    const cols = await env.DB.prepare(
      `PRAGMA table_info(metrics_daily)`,
    ).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'fundamentals_fetch_count',
        'screen_pass_count',
        'screen_fail_count',
        'screen_nodata_count',
      ]),
    );
  });

  it('seeds the 6 v2 screen policy defaults', async () => {
    await applyAllMigrations(env.DB);

    const policies = await env.DB.prepare(
      `SELECT key, value
         FROM replacement_policy
        WHERE key IN (
          'screen_roe_min',
          'screen_gm_decline_quarters',
          'screen_revenue_yoy_min',
          'screen_per_percentile_max',
          'screen_enabled',
          'hard_stop_loss_pct'
        )
        ORDER BY key`,
    ).all<{ key: string; value: string }>();

    expect(policies.results).toEqual([
      { key: 'hard_stop_loss_pct', value: '-0.07' },
      { key: 'screen_enabled', value: '1' },
      { key: 'screen_gm_decline_quarters', value: '2' },
      { key: 'screen_per_percentile_max', value: '0.60' },
      { key: 'screen_revenue_yoy_min', value: '0.0' },
      { key: 'screen_roe_min', value: '0.10' },
    ]);
  });
});
