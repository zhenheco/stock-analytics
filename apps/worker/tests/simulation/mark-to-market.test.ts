import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { closePosition, runMarkToMarket } from '../../src/simulation/mark-to-market';
import type { PositionRow } from '../../src/simulation/positions';

const TODAY = '2026-04-11';

describe('simulation/mark-to-market', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM positions');
    await env.DB.exec('DELETE FROM recommendations');
    await env.DB.exec('DELETE FROM portfolio_snapshot');
    await env.DB.exec('DELETE FROM llm_learning_cases');
    await env.DB.exec('DELETE FROM signals');
    await env.DB.exec('DELETE FROM price_daily');

    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${TODAY}T06:40:00Z`));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('closePosition', () => {
    it('writes exit data and updates recommendation outcome', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (id, portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES (1, 'auto', 1, '2330', '2026-04-01', 800, 125)`,
      ).run();

      const position: PositionRow = {
        id: 1,
        portfolio: 'auto',
        recommendation_id: 1,
        symbol: '2330',
        entry_date: '2026-04-01',
        entry_price: 800,
        shares: 125,
        exit_date: null,
        exit_price: null,
        exit_reason: null,
        pnl: null,
        pnl_pct: null,
      };

      await closePosition(env.DB, position, 900, 'take_profit');

      // Check position updated
      const pos = await env.DB.prepare('SELECT * FROM positions WHERE id = 1').first();
      expect(pos!.exit_date).toBe(TODAY);
      expect(pos!.exit_price).toBe(900);
      expect(pos!.exit_reason).toBe('take_profit');
      expect(pos!.pnl).toBe((900 - 800) * 125); // 12500
      expect(pos!.pnl_pct).toBeCloseTo(0.125);

      // Check recommendation updated
      const rec = await env.DB.prepare('SELECT outcome, outcome_pnl_pct FROM recommendations WHERE id = 1').first();
      expect(rec!.outcome).toBe('win');
      expect(rec!.outcome_pnl_pct).toBeCloseTo(0.125);

      // Check learning case created
      const lc = await env.DB.prepare('SELECT * FROM llm_learning_cases WHERE recommendation_id = 1').first();
      expect(lc).not.toBeNull();
      expect(lc!.actual_outcome).toBe('win');
    });

    it('calculates negative PnL for stop_loss', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (id, portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES (1, 'auto', 1, '2330', '2026-04-01', 800, 125)`,
      ).run();

      const position: PositionRow = {
        id: 1,
        portfolio: 'auto',
        recommendation_id: 1,
        symbol: '2330',
        entry_date: '2026-04-01',
        entry_price: 800,
        shares: 125,
        exit_date: null,
        exit_price: null,
        exit_reason: null,
        pnl: null,
        pnl_pct: null,
      };

      await closePosition(env.DB, position, 750, 'stop_loss');

      const pos = await env.DB.prepare('SELECT * FROM positions WHERE id = 1').first();
      expect(pos!.pnl).toBe((750 - 800) * 125); // -6250
      expect(pos!.pnl_pct).toBeCloseTo(-0.0625);

      const rec = await env.DB.prepare('SELECT outcome FROM recommendations WHERE id = 1').first();
      expect(rec!.outcome).toBe('loss');
    });
  });

  describe('runMarkToMarket', () => {
    it('closes position when take_profit is hit', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (id, portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES (1, 'auto', 1, '2330', '2026-04-01', 800, 125)`,
      ).run();

      // Price hits take profit
      await env.DB.prepare(
        `INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '${TODAY}', 910)`,
      ).run();

      await runMarkToMarket(env.DB);

      const pos = await env.DB.prepare('SELECT * FROM positions WHERE id = 1').first();
      expect(pos!.exit_reason).toBe('take_profit');
      expect(pos!.exit_price).toBe(910);
    });

    it('closes position when stop_loss is hit', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (id, portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES (1, 'auto', 1, '2330', '2026-04-01', 800, 125)`,
      ).run();

      // Price hits stop loss
      await env.DB.prepare(
        `INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '${TODAY}', 740)`,
      ).run();

      await runMarkToMarket(env.DB);

      const pos = await env.DB.prepare('SELECT * FROM positions WHERE id = 1').first();
      expect(pos!.exit_reason).toBe('stop_loss');
      expect(pos!.exit_price).toBe(740);
    });

    it('closes position on 28-day timeout', async () => {
      // Entry date was 28+ days ago
      const entryDate = '2026-03-14'; // 28 days before 2026-04-11

      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${entryDate}T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (id, portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES (1, 'auto', 1, '2330', '${entryDate}', 800, 125)`,
      ).run();

      // Price is between TP and SL
      await env.DB.prepare(
        `INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '${TODAY}', 820)`,
      ).run();

      await runMarkToMarket(env.DB);

      const pos = await env.DB.prepare('SELECT * FROM positions WHERE id = 1').first();
      expect(pos!.exit_reason).toBe('timeout');
      expect(pos!.exit_price).toBe(820);
    });

    it('does not close position within 28 days if price is normal', async () => {
      const entryDate = '2026-03-20'; // only 22 days ago

      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${entryDate}T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (id, portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES (1, 'auto', 1, '2330', '${entryDate}', 800, 125)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '${TODAY}', 820)`,
      ).run();

      await runMarkToMarket(env.DB);

      const pos = await env.DB.prepare('SELECT * FROM positions WHERE id = 1').first();
      expect(pos!.exit_date).toBeNull();
    });

    it('creates portfolio snapshots for both portfolios', async () => {
      await runMarkToMarket(env.DB);

      const snapshots = await env.DB.prepare(
        `SELECT * FROM portfolio_snapshot WHERE date = ?`,
      ).bind(TODAY).all();
      expect(snapshots.results.length).toBe(2);

      const portfolios = snapshots.results.map((s) => s.portfolio);
      expect(portfolios).toContain('auto');
      expect(portfolios).toContain('manual');
    });
  });
});
