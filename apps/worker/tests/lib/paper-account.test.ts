import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import {
  executePaperBuy,
  executePaperSell,
  getAccountSummary,
  getPositions,
  liquidateAll,
} from '../../src/lib/paper-account';

async function seedBaseData() {
  await env.DB.exec(`
    DELETE FROM paper_transactions;
    DELETE FROM paper_positions;
    DELETE FROM paper_account;
    DELETE FROM price_daily;
    DELETE FROM universe;
    DELETE FROM replacement_policy;
  `);

  await env.DB.batch([
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_rate', '0.001425')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_discount', '0.5')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_min', '20')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_stock', '0.003')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_etf', '0.001')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('day_trade_tax_discount', '0.5')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('slippage_bps', '5')`),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, is_active, security_type)
       VALUES ('2330', '台積電', 'TWSE', 1, 'stock')`,
    ),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, is_active, security_type)
       VALUES ('0050', '元大台灣50', 'TWSE', 1, 'etf')`,
    ),
    env.DB.prepare(`INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '2026-05-01', 135)`),
    env.DB.prepare(`INSERT INTO price_daily (symbol, date, close) VALUES ('0050', '2026-05-01', 155)`),
  ]);
}

describe('paper-account', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await seedBaseData();
  });

  it('executes a buy and updates cash + weighted average cost with fee included', async () => {
    const result = await executePaperBuy(env, {
      userId: 'paper-user',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });

    expect(result.ok).toBe(true);
    expect(result.cashAfter).toBe(989980);
    expect(result.positionAfter.qty).toBe(100);
    expect(result.positionAfter.avg_cost).toBe(100.2);
    expect(result.positionAfter.total_cost).toBe(10020);

    const account = await getAccountSummary(env, 'paper-user');
    expect(account.cash).toBe(989980);
    expect(account.positions).toHaveLength(1);
  });

  it('sells across multiple buy lots in FIFO order and writes sell legs per lot', async () => {
    await executePaperBuy(env, {
      userId: 'paper-user',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });
    await executePaperBuy(env, {
      userId: 'paper-user',
      symbol: '2330',
      qty: 100,
      price: 120,
      source: 'slash',
    });

    const sellResult = await executePaperSell(env, {
      userId: 'paper-user',
      symbol: '2330',
      qty: 150,
      price: 130,
      source: 'slash',
    });

    expect(sellResult.ok).toBe(true);
    expect(sellResult.realizedPnl).toBe(3420.75);
    expect(sellResult.cashAfter).toBe(997410.75);
    expect(sellResult.positionAfter?.qty).toBe(50);
    expect(sellResult.positionAfter?.avg_cost).toBe(120.2);

    const buyLots = await env.DB
      .prepare(
        `SELECT qty, lot_id
         FROM paper_transactions
         WHERE user_id = 'paper-user'
           AND symbol = '2330'
           AND side = 'buy'
         ORDER BY id ASC`,
      )
      .all<{ qty: number; lot_id: number }>();

    const sellLegs = await env.DB
      .prepare(
        `SELECT qty, fee, tax, realized_pnl, lot_id
         FROM paper_transactions
         WHERE user_id = 'paper-user'
           AND symbol = '2330'
           AND side = 'sell'
         ORDER BY id ASC`,
      )
      .all<{
        qty: number;
        fee: number;
        tax: number;
        realized_pnl: number;
        lot_id: number;
      }>();

    const firstBuyLotId = buyLots.results[0]?.lot_id;
    const secondBuyLotId = buyLots.results[1]?.lot_id;

    expect(firstBuyLotId).toEqual(expect.any(Number));
    expect(secondBuyLotId).toEqual(expect.any(Number));
    expect(firstBuyLotId).not.toBe(secondBuyLotId);

    expect(sellLegs.results).toEqual([
      {
        qty: 100,
        fee: 13.33,
        tax: 19.5,
        realized_pnl: 2947.17,
        lot_id: firstBuyLotId!,
      },
      {
        qty: 50,
        fee: 6.67,
        tax: 9.75,
        realized_pnl: 473.58,
        lot_id: secondBuyLotId!,
      },
    ]);
  });

  it('returns positions with latest price and account summary with unrealized pnl', async () => {
    await executePaperBuy(env, {
      userId: 'paper-user',
      symbol: '0050',
      qty: 100,
      price: 150,
      source: 'slash',
    });

    const positions = await getPositions(env, 'paper-user');
    expect(positions).toHaveLength(1);
    expect(positions[0]?.symbol).toBe('0050');
    expect(positions[0]?.latest_price).toBe(155);
    expect(positions[0]?.unrealized_pnl).toBe(480);

    const summary = await getAccountSummary(env, 'paper-user');
    expect(summary.cash).toBe(984980);
    expect(summary.unrealizedPnl).toBe(480);
    expect(summary.equity).toBe(1000480);
  });

  it('liquidates all positions and reports totals', async () => {
    await executePaperBuy(env, {
      userId: 'paper-user',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });
    await executePaperBuy(env, {
      userId: 'paper-user',
      symbol: '0050',
      qty: 100,
      price: 150,
      source: 'slash',
    });

    const result = await liquidateAll(env, 'paper-user');

    expect(result).toEqual({
      sold: 2,
      totalCash: 1003892,
      totalRealizedPnl: 3892,
    });

    const positions = await getPositions(env, 'paper-user');
    expect(positions).toHaveLength(0);
  });
});
