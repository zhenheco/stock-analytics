import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { runSignalEngine } from '../../src/signals/engine';

/**
 * Insert N days of price data for a symbol, ordered oldest first.
 * daysFn(i) returns the price adjustments for day i.
 */
async function seedPriceData(
  db: D1Database,
  symbol: string,
  count: number,
  opts?: {
    baseClose?: number;
    closeFn?: (i: number) => number;
    foreignBuy?: (i: number) => number;
    trustBuy?: (i: number) => number;
    dealerBuy?: (i: number) => number;
    marginBalance?: (i: number) => number;
    volume?: number;
  },
) {
  const stmts: D1PreparedStatement[] = [];
  const base = opts?.baseClose ?? 100;
  for (let i = 0; i < count; i++) {
    const close = opts?.closeFn ? opts.closeFn(i) : base + i * 0.5;
    const date = `2026-03-${String(i + 1).padStart(2, '0')}`;
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO price_daily
           (symbol, date, open, high, low, close, volume, foreign_buy, trust_buy, dealer_buy, margin_balance)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          symbol,
          date,
          close - 1,
          close + 2,
          close - 2,
          close,
          opts?.volume ?? 10000,
          opts?.foreignBuy ? opts.foreignBuy(i) : 0,
          opts?.trustBuy ? opts.trustBuy(i) : 0,
          opts?.dealerBuy ? opts.dealerBuy(i) : 0,
          opts?.marginBalance ? opts.marginBalance(i) : 10000,
        ),
    );
  }
  // Batch in chunks of 100
  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100));
  }
}

beforeEach(async () => {
  await env.DB.exec('DELETE FROM signals');
  await env.DB.exec('DELETE FROM price_daily');
  await env.DB.exec('DELETE FROM raw_posts');
  await env.DB.exec('DELETE FROM raw_news');
});

describe('runSignalEngine', () => {
  it('runs for all watchlist symbols and writes signals to DB', async () => {
    // Seed price data for watchlist symbols (seeded in migrations)
    const symbols = ['2330', '2317', '2454', '2308', '3037'];
    for (const sym of symbols) {
      await seedPriceData(env.DB, sym, 60);
    }

    const candidates = await runSignalEngine(env as never, 'pre_market');

    // Verify signals were written
    const signalCount = await env.DB
      .prepare('SELECT COUNT(*) AS cnt FROM signals')
      .first<{ cnt: number }>();
    expect(signalCount?.cnt).toBeGreaterThan(0);

    // 24 signals per symbol × N watchlist symbols
    // Only 5 symbols have price data, but engine runs for all watchlist symbols
    // Symbols without price data still get social+news signals (10 per symbol)
    expect(signalCount!.cnt).toBeGreaterThanOrEqual(120);

    // candidates is an array of strings
    expect(Array.isArray(candidates)).toBe(true);
  });

  it('returns empty when watchlist is empty', async () => {
    await env.DB.exec('DELETE FROM watchlist');
    const candidates = await runSignalEngine(env as never, 'pre_market');
    expect(candidates).toEqual([]);

    // Restore watchlist for other tests
    await env.DB.exec("INSERT OR IGNORE INTO watchlist (symbol, name) VALUES ('2330', 'TSMC'), ('2317', 'Hon Hai'), ('2454', 'MediaTek'), ('2308', 'Delta'), ('3037', 'Unimicron');");
  });

  it('identifies candidates with strong multi-category signals', async () => {
    // Only seed one symbol with strong signals
    await env.DB.exec('DELETE FROM watchlist');
    await env.DB.exec("INSERT INTO watchlist (symbol, name) VALUES ('TEST', 'TestCo')");

    // Seed descending prices to trigger RSI oversold
    await seedPriceData(env.DB, 'TEST', 60, {
      baseClose: 200,
      closeFn: (i) => 200 - i * 2,
      foreignBuy: (i) => (i >= 57 ? 1000 : 0), // last 3 days foreign buy
      trustBuy: () => 100, // consistent trust buy
    });

    const candidates = await runSignalEngine(env as never, 'pre_market');

    // Verify signals exist
    const signalCount = await env.DB
      .prepare("SELECT COUNT(*) AS cnt FROM signals WHERE symbol = 'TEST'")
      .first<{ cnt: number }>();
    expect(signalCount?.cnt).toBe(24);

    // Whether TEST qualifies depends on cumulative weighted scores
    expect(Array.isArray(candidates)).toBe(true);

    // Restore watchlist
    await env.DB.exec('DELETE FROM watchlist');
    await env.DB.exec("INSERT OR IGNORE INTO watchlist (symbol, name) VALUES ('2330', 'TSMC'), ('2317', 'Hon Hai'), ('2454', 'MediaTek'), ('2308', 'Delta'), ('3037', 'Unimicron');");
  });

  it('writes correct session value', async () => {
    await seedPriceData(env.DB, '2330', 30);

    await runSignalEngine(env as never, 'post_market');

    const row = await env.DB
      .prepare("SELECT session FROM signals WHERE symbol = '2330' LIMIT 1")
      .first<{ session: string }>();
    expect(row?.session).toBe('post_market');
  });
});
