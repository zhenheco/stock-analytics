import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { openAutoPositions, openManualPosition, getPortfolioCash, INITIAL_CAPITAL } from '../../src/simulation/positions';

const TODAY = '2026-04-11';

describe('simulation/positions', () => {
  beforeEach(async () => {
    // Clean relevant tables
    await env.DB.exec('DELETE FROM positions');
    await env.DB.exec('DELETE FROM recommendations');
    await env.DB.exec('DELETE FROM portfolio_snapshot');
    await env.DB.exec('DELETE FROM llm_learning_cases');
    await env.DB.exec('DELETE FROM signals');
    await env.DB.exec('DELETE FROM price_daily');

    // Mock Date to control "today"
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${TODAY}T06:40:00Z`));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('openAutoPositions', () => {
    it('opens positions for today buy recommendations', async () => {
      // Seed a buy recommendation for today
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, entry_high, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 800, 810, 900, 750, 3.5)`,
      ).run();

      const count = await openAutoPositions(env.DB);
      expect(count).toBe(1);

      const positions = await env.DB.prepare('SELECT * FROM positions').all();
      expect(positions.results.length).toBe(1);
      const pos = positions.results[0]!;
      expect(pos.portfolio).toBe('auto');
      expect(pos.symbol).toBe('2330');
      expect(pos.entry_price).toBe(800);
      // shares = floor(100000 / 800) = 125
      expect(pos.shares).toBe(125);
      expect(pos.exit_date).toBeNull();
    });

    it('skips recommendations that already have auto positions', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES ('auto', 1, '2330', '${TODAY}', 800, 125)`,
      ).run();

      const count = await openAutoPositions(env.DB);
      expect(count).toBe(0);
    });

    it('skips non-buy recommendations', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${TODAY}T02:00:00Z', 'sess1', 'hold', 3, 800, 900, 750, 2.0)`,
      ).run();

      const count = await openAutoPositions(env.DB);
      expect(count).toBe(0);
    });

    it('respects cash limits and stops when insufficient', async () => {
      // Insert 11 recommendations -- each costs ~100k, capital is 1M, so max 10
      const stmts = [];
      for (let i = 1; i <= 11; i++) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
             VALUES (?, ?, '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 100, 120, 90, 3.0)`,
          ).bind(i, `${2330 + i}`),
        );
      }
      await env.DB.batch(stmts);

      const count = await openAutoPositions(env.DB);
      expect(count).toBe(10);

      const positions = await env.DB.prepare('SELECT * FROM positions').all();
      expect(positions.results.length).toBe(10);
    });

    it('returns 0 when no recommendations exist today', async () => {
      const count = await openAutoPositions(env.DB);
      expect(count).toBe(0);
    });
  });

  describe('openManualPosition', () => {
    it('opens a manual position for a valid buy recommendation', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await openManualPosition(env.DB, 1);

      const positions = await env.DB.prepare("SELECT * FROM positions WHERE portfolio = 'manual'").all();
      expect(positions.results.length).toBe(1);
      expect(positions.results[0]!.recommendation_id).toBe(1);
      expect(positions.results[0]!.shares).toBe(125);
    });

    it('throws if recommendation does not exist', async () => {
      await expect(openManualPosition(env.DB, 999)).rejects.toThrow('not found');
    });

    it('throws if manual position already exists', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await openManualPosition(env.DB, 1);
      await expect(openManualPosition(env.DB, 1)).rejects.toThrow('already exists');
    });

    it('throws on insufficient cash', async () => {
      // Fill manual portfolio to near capacity first
      const stmts = [];
      for (let i = 1; i <= 10; i++) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
             VALUES (?, ?, '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 100, 120, 90, 3.0)`,
          ).bind(i, `${2330 + i}`),
        );
      }
      await env.DB.batch(stmts);

      // Open 10 positions consuming all cash
      for (let i = 1; i <= 10; i++) {
        await openManualPosition(env.DB, i);
      }

      // 11th should fail
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (11, '2341', '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 100, 120, 90, 3.0)`,
      ).run();

      await expect(openManualPosition(env.DB, 11)).rejects.toThrow('Insufficient cash');
    });
  });

  describe('getPortfolioCash', () => {
    it('returns initial capital when no positions exist', async () => {
      const cash = await getPortfolioCash(env.DB, 'auto');
      expect(cash).toBe(INITIAL_CAPITAL);
    });

    it('deducts entry costs from cash', async () => {
      // Need a recommendation for FK constraint
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '${TODAY}T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares)
         VALUES ('auto', 1, '2330', '${TODAY}', 800, 125)`,
      ).run();

      const cash = await getPortfolioCash(env.DB, 'auto');
      // 1,000,000 - (800 * 125) = 900,000
      expect(cash).toBe(900_000);
    });

    it('adds back exit proceeds for closed positions', async () => {
      await env.DB.prepare(
        `INSERT INTO recommendations (id, symbol, created_at, session, action, star_rating, entry_low, take_profit, stop_loss, total_score)
         VALUES (1, '2330', '2026-04-01T02:00:00Z', 'sess1', 'buy', 4, 800, 900, 750, 3.5)`,
      ).run();

      await env.DB.prepare(
        `INSERT INTO positions (portfolio, recommendation_id, symbol, entry_date, entry_price, shares, exit_date, exit_price, exit_reason, pnl, pnl_pct)
         VALUES ('auto', 1, '2330', '2026-04-01', 800, 125, '2026-04-10', 900, 'take_profit', 12500, 0.125)`,
      ).run();

      const cash = await getPortfolioCash(env.DB, 'auto');
      // 1,000,000 - (800 * 125) + (900 * 125) = 1,000,000 + 12,500 = 1,012,500
      expect(cash).toBe(1_012_500);
    });
  });
});
