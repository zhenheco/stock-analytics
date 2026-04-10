import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { takeSnapshot } from '../../src/simulation/snapshot';

const TODAY = '2026-04-11';

describe('simulation/snapshot', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM positions');
    await env.DB.exec('DELETE FROM recommendations');
    await env.DB.exec('DELETE FROM portfolio_snapshot');
    await env.DB.exec('DELETE FROM price_daily');

    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${TODAY}T06:40:00Z`));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates snapshot with initial capital when no positions exist', async () => {
    await takeSnapshot(env.DB, 'auto');

    const snapshot = await env.DB.prepare(
      `SELECT * FROM portfolio_snapshot WHERE date = ? AND portfolio = 'auto'`,
    ).bind(TODAY).first();

    expect(snapshot).not.toBeNull();
    expect(snapshot!.cash).toBe(1_000_000);
    expect(snapshot!.holdings_value).toBe(0);
    expect(snapshot!.total_value).toBe(1_000_000);
    expect(snapshot!.daily_pnl).toBe(0);
    expect(snapshot!.cumulative_pnl_pct).toBe(0);
  });

  it('calculates holdings value from open positions and latest prices', async () => {
    // Need recommendation for FK constraint
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
       VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
    ).run();

    // Create an open position
    await env.DB.prepare(
      `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
       VALUES ('auto', 1, '2330', '2026-04-01', 800, 125)`,
    ).run();

    // Latest price
    await env.DB.prepare(
      `INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '${TODAY}', 850)`,
    ).run();

    await takeSnapshot(env.DB, 'auto');

    const snapshot = await env.DB.prepare(
      `SELECT * FROM portfolio_snapshot WHERE date = ? AND portfolio = 'auto'`,
    ).bind(TODAY).first();

    expect(snapshot).not.toBeNull();
    // cash = 1,000,000 - (800 * 125) = 900,000
    expect(snapshot!.cash).toBe(900_000);
    // holdings = 125 * 850 = 106,250
    expect(snapshot!.holdings_value).toBe(106_250);
    // total = 900,000 + 106,250 = 1,006,250
    expect(snapshot!.total_value).toBe(1_006_250);
    // cumulative pnl% = (1,006,250 - 1,000,000) / 1,000,000 = 0.00625
    expect(snapshot!.cumulative_pnl_pct).toBeCloseTo(0.00625);
  });

  it('includes closed position proceeds in cash', async () => {
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
       VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
    ).run();

    // Closed position: bought at 800, sold at 900
    await env.DB.prepare(
      `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares, exit_date, exit_price, exit_reason, pnl, pnl_pct)
       VALUES ('auto', 1, '2330', '2026-04-01', 800, 125, '2026-04-10', 900, 'take_profit', 12500, 0.125)`,
    ).run();

    await takeSnapshot(env.DB, 'auto');

    const snapshot = await env.DB.prepare(
      `SELECT * FROM portfolio_snapshot WHERE date = ? AND portfolio = 'auto'`,
    ).bind(TODAY).first();

    // cash = 1,000,000 - (800*125) + (900*125) = 1,012,500
    expect(snapshot!.cash).toBe(1_012_500);
    expect(snapshot!.holdings_value).toBe(0);
    expect(snapshot!.total_value).toBe(1_012_500);
  });

  it('calculates daily PnL relative to yesterday snapshot', async () => {
    // Insert yesterday's snapshot
    await env.DB.prepare(
      `INSERT INTO portfolio_snapshot (date, portfolio, cash, holdings_value, total_value, daily_pnl, cumulative_pnl_pct)
       VALUES ('2026-04-10', 'auto', 900000, 100000, 1000000, 0, 0)`,
    ).run();

    // Need recommendation for FK constraint
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
       VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
    ).run();

    // Open position with price increase
    await env.DB.prepare(
      `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
       VALUES ('auto', 1, '2330', '2026-04-01', 800, 125)`,
    ).run();

    await env.DB.prepare(
      `INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '${TODAY}', 850)`,
    ).run();

    await takeSnapshot(env.DB, 'auto');

    const snapshot = await env.DB.prepare(
      `SELECT * FROM portfolio_snapshot WHERE date = ? AND portfolio = 'auto'`,
    ).bind(TODAY).first();

    // total = 900,000 + 106,250 = 1,006,250
    // daily_pnl = 1,006,250 - 1,000,000 (yesterday) = 6,250
    expect(snapshot!.daily_pnl).toBe(6_250);
  });

  it('replaces existing snapshot for same date+portfolio (INSERT OR REPLACE)', async () => {
    await takeSnapshot(env.DB, 'auto');
    await takeSnapshot(env.DB, 'auto'); // Should not create duplicate

    const count = await env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM portfolio_snapshot WHERE date = ? AND portfolio = 'auto'`,
    ).bind(TODAY).first<{ cnt: number }>();

    expect(count!.cnt).toBe(1);
  });
});
