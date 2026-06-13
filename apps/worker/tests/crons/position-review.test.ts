import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runPositionReview } from '../../src/crons/stop-loss-take-profit';
import { executePaperBuy } from '../../src/lib/paper-account';

const WEBHOOK = 'https://discord.example/webhook';

function mockFetchOk() {
  const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
  globalThis.fetch = fetchMock;
  return fetchMock;
}

async function resetTables() {
  await env.DB.exec(`
    DELETE FROM decision_log;
    DELETE FROM recommendations;
    DELETE FROM paper_transactions;
    DELETE FROM paper_positions;
    DELETE FROM paper_account;
    DELETE FROM price_daily;
    DELETE FROM valuation_daily;
    DELETE FROM fundamentals_quarterly;
    DELETE FROM fundamentals_monthly;
    DELETE FROM watchlist;
    DELETE FROM universe;
    DELETE FROM replacement_policy;
  `);
  const policies = [
    ['fee_rate', '0'],
    ['fee_discount', '0'],
    ['fee_min', '0'],
    ['tax_rate_stock', '0'],
    ['tax_rate_etf', '0'],
    ['day_trade_tax_discount', '0.5'],
    ['slippage_bps', '0'],
  ];
  await env.DB.batch(
    policies.map(([key, value]) =>
      env.DB
        .prepare(`INSERT INTO replacement_policy (key, value) VALUES (?, ?)`)
        .bind(key, value),
    ),
  );
}

async function addUniverse(symbol: string, name: string) {
  await env.DB
    .prepare(
      `INSERT INTO universe (symbol, name, market, is_active, security_type)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(symbol, name, 'TWSE', 1, 'stock')
    .run();
}

describe('runPositionReview - hard SL/TP behavior unchanged', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('still fires a user-set stop-loss sell at the latest daily close', async () => {
    await addUniverse('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES (?, ?, ?)`)
      .bind('2330', '2026-05-01', 94)
      .run();
    const buy = await executePaperBuy(env, {
      userId: 'owner',
      symbol: '2330',
      qty: 100,
      price: 100,
      stopLossPct: -0.05,
      takeProfitPct: 0.1,
      source: 'slash',
    });
    expect(buy.ok).toBe(true);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.triggered).toBe(1);
    const sell = await env.DB
      .prepare(
        `SELECT source, note, price FROM paper_transactions
          WHERE side = ? ORDER BY id DESC LIMIT 1`,
      )
      .bind('sell')
      .first<{ source: string; note: string | null; price: number }>();
    expect(sell).toEqual({
      source: 'stop_loss',
      note: 'stop_loss:daily_close:2026-05-01',
      price: 94,
    });
    const slCard = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ title: string }>;
    };
    expect(slCard.embeds[0]!.title).toContain('收盤價模擬停損觸發');
  });

  it('does not fire SL/TP when close stays inside thresholds (no sell, no SL card)', async () => {
    await addUniverse('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES (?, ?, ?)`)
      .bind('2330', '2026-05-01', 96)
      .run();
    await executePaperBuy(env, {
      userId: 'owner',
      symbol: '2330',
      qty: 100,
      price: 100,
      stopLossPct: -0.05,
      takeProfitPct: 0.1,
      source: 'slash',
    });
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.triggered).toBe(0);
    const sellCount = await env.DB
      .prepare(`SELECT COUNT(*) AS count FROM paper_transactions WHERE side = ?`)
      .bind('sell')
      .first<{ count: number }>();
    expect(sellCount?.count).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
