import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runFundamentalsRefresh } from '../../src/crons/fundamentals-refresh';
import * as fundamentals from '../../src/ingest/fundamentals';

async function seedWatchlist(symbols: string[]) {
  await env.DB.exec(`
    DELETE FROM metrics_daily;
    DELETE FROM watchlist;
    DELETE FROM fundamentals_monthly;
    DELETE FROM fundamentals_quarterly;
    DELETE FROM valuation_daily;
  `);
  await env.DB.batch(
    symbols.map((s) =>
      env.DB.prepare('INSERT INTO watchlist (symbol, name) VALUES (?, ?)').bind(s, `name-${s}`),
    ),
  );
}

function spyFetchers() {
  const fetchValuation = vi
    .spyOn(fundamentals, 'fetchValuation')
    .mockResolvedValue(undefined as never);
  const fetchMonthRevenue = vi
    .spyOn(fundamentals, 'fetchMonthRevenue')
    .mockResolvedValue(undefined as never);
  const fetchFinancialStatements = vi
    .spyOn(fundamentals, 'fetchFinancialStatements')
    .mockResolvedValue(undefined as never);
  const fetchBalanceSheet = vi
    .spyOn(fundamentals, 'fetchBalanceSheet')
    .mockResolvedValue(undefined as never);
  return { fetchValuation, fetchMonthRevenue, fetchFinancialStatements, fetchBalanceSheet };
}

describe('runFundamentalsRefresh', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('normal weekday (not month 1-10, not earnings window): valuation only, for every watchlist symbol', async () => {
    // 2026-06-25 13:50 TPE == 2026-06-25 05:50 UTC. Day 25 -> no month-revenue branch.
    // Not within +-7d of 5/15, 8/14, 11/14, 3/31 -> no quarterly branch.
    vi.setSystemTime(new Date('2026-06-25T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    const spies = spyFetchers();

    await runFundamentalsRefresh(env);

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    expect(spies.fetchValuation).toHaveBeenCalledWith(env, '2330', '2026-06-25');
    expect(spies.fetchValuation).toHaveBeenCalledWith(env, '2454', '2026-06-25');
    expect(spies.fetchMonthRevenue).not.toHaveBeenCalled();
    expect(spies.fetchFinancialStatements).not.toHaveBeenCalled();
    expect(spies.fetchBalanceSheet).not.toHaveBeenCalled();

    const row = await env.DB
      .prepare('SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = ?')
      .bind('2026-06-25')
      .first<{ fundamentals_fetch_count: number }>();
    // 2 valuation fetches, no others.
    expect(row?.fundamentals_fetch_count).toBe(2);
  });

  it('month days 1-10: also fetches the previous month revenue for symbols missing it, skipping symbols that already have it', async () => {
    // 2026-06-05 TPE (day 5) -> month-revenue branch. Expected month = previous month = '2026-05'.
    // Not in any earnings window -> no quarterly branch.
    vi.setSystemTime(new Date('2026-06-05T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    // 2330 already has the expected month -> must be skipped by the missing-check.
    await env.DB
      .prepare('INSERT INTO fundamentals_monthly (symbol, month, revenue) VALUES (?, ?, ?)')
      .bind('2330', '2026-05', 1000)
      .run();
    const spies = spyFetchers();

    await runFundamentalsRefresh(env);

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    // Only 2454 is missing 2026-05 revenue.
    expect(spies.fetchMonthRevenue).toHaveBeenCalledTimes(1);
    expect(spies.fetchMonthRevenue).toHaveBeenCalledWith(env, '2454', '2026-05');
    expect(spies.fetchFinancialStatements).not.toHaveBeenCalled();
    expect(spies.fetchBalanceSheet).not.toHaveBeenCalled();

    const row = await env.DB
      .prepare('SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = ?')
      .bind('2026-06-05')
      .first<{ fundamentals_fetch_count: number }>();
    // 2 valuation + 1 month-revenue = 3.
    expect(row?.fundamentals_fetch_count).toBe(3);
  });

  it('earnings window (within +-7d of 5/15): fetches the expected quarter financials + balance sheet for missing symbols', async () => {
    // 2026-05-14 TPE -> within +-7d of 5/15 -> quarterly branch. 5/15 files current-year Q1.
    // Expected quarter = '2026-Q1'. Day 14 -> not in [1,10] -> no month-revenue branch.
    vi.setSystemTime(new Date('2026-05-14T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    // 2330 already has complete 2026-Q1 quarterly data -> skipped.
    await env.DB
      .prepare(
        'INSERT INTO fundamentals_quarterly (symbol, quarter, eps, net_income, equity) VALUES (?, ?, ?, ?, ?)',
      )
      .bind('2330', '2026-Q1', 5.0, 1000, 2000)
      .run();
    const spies = spyFetchers();

    await runFundamentalsRefresh(env);

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    expect(spies.fetchMonthRevenue).not.toHaveBeenCalled();
    // Only 2454 missing the quarter; financials then balance sheet, both for 2454.
    expect(spies.fetchFinancialStatements).toHaveBeenCalledTimes(1);
    expect(spies.fetchFinancialStatements).toHaveBeenCalledWith(env, '2454', '2026-Q1');
    expect(spies.fetchBalanceSheet).toHaveBeenCalledTimes(1);
    expect(spies.fetchBalanceSheet).toHaveBeenCalledWith(env, '2454', '2026-Q1');

    const row = await env.DB
      .prepare('SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = ?')
      .bind('2026-05-14')
      .first<{ fundamentals_fetch_count: number }>();
    // 2 valuation + 1 financials + 1 balance sheet = 4.
    expect(row?.fundamentals_fetch_count).toBe(4);
  });

  it('earnings window: fetches only the missing balance sheet when statement columns already exist', async () => {
    vi.setSystemTime(new Date('2026-05-14T06:00:00Z'));
    await seedWatchlist(['2330']);
    await env.DB
      .prepare(
        'INSERT INTO fundamentals_quarterly (symbol, quarter, eps, net_income, equity) VALUES (?, ?, ?, ?, ?)',
      )
      .bind('2330', '2026-Q1', 5.0, 1000, null)
      .run();
    const spies = spyFetchers();

    await runFundamentalsRefresh(env);

    expect(spies.fetchFinancialStatements).not.toHaveBeenCalled();
    expect(spies.fetchBalanceSheet).toHaveBeenCalledTimes(1);
    expect(spies.fetchBalanceSheet).toHaveBeenCalledWith(env, '2330', '2026-Q1');

    const row = await env.DB
      .prepare('SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = ?')
      .bind('2026-05-14')
      .first<{ fundamentals_fetch_count: number }>();
    expect(row?.fundamentals_fetch_count).toBe(2);
  });

  it('accumulates fundamentals_fetch_count into an existing same-day metrics_daily row instead of overwriting', async () => {
    vi.setSystemTime(new Date('2026-06-25T06:00:00Z'));
    await seedWatchlist(['2330']);
    // Pre-existing same-day row from another cron.
    await env.DB
      .prepare('INSERT INTO metrics_daily (date, fundamentals_fetch_count) VALUES (?, ?)')
      .bind('2026-06-25', 7)
      .run();
    spyFetchers();

    await runFundamentalsRefresh(env);

    const row = await env.DB
      .prepare('SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = ?')
      .bind('2026-06-25')
      .first<{ fundamentals_fetch_count: number }>();
    // 7 existing + 1 valuation fetch = 8 (accumulated, not replaced).
    expect(row?.fundamentals_fetch_count).toBe(8);
  });

  it('a fetcher that throws does not abort the run and is not counted', async () => {
    vi.setSystemTime(new Date('2026-06-25T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    const spies = spyFetchers();
    spies.fetchValuation.mockReset();
    spies.fetchValuation
      .mockRejectedValueOnce(new Error('finmind down'))
      .mockResolvedValueOnce(undefined as never);

    await expect(runFundamentalsRefresh(env)).resolves.toBeUndefined();

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    const row = await env.DB
      .prepare('SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = ?')
      .bind('2026-06-25')
      .first<{ fundamentals_fetch_count: number }>();
    // 1 success counted, 1 failure not counted.
    expect(row?.fundamentals_fetch_count).toBe(1);
  });

  it('a fetcher that resolves an error result does not abort the run and is not counted', async () => {
    vi.setSystemTime(new Date('2026-06-25T06:00:00Z'));
    await seedWatchlist(['2330']);
    const spies = spyFetchers();
    spies.fetchValuation.mockReset();
    spies.fetchValuation.mockResolvedValueOnce({
      ok: false,
      symbol: '2330',
      rowsWritten: 0,
      error: 'finmind down',
    } as never);

    await expect(runFundamentalsRefresh(env)).resolves.toBeUndefined();

    expect(spies.fetchValuation).toHaveBeenCalledTimes(1);
    const row = await env.DB
      .prepare('SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = ?')
      .bind('2026-06-25')
      .first<{ fundamentals_fetch_count: number }>();
    expect(row?.fundamentals_fetch_count).toBe(0);
  });
});
