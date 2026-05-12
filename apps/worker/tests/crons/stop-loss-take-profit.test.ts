import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runStopLossTakeProfit } from '../../src/crons/stop-loss-take-profit';
import { executePaperBuy } from '../../src/lib/paper-account';

async function seedBaseData(close: number) {
  await env.DB.exec(`
    DELETE FROM paper_transactions;
    DELETE FROM paper_positions;
    DELETE FROM paper_account;
    DELETE FROM price_daily;
    DELETE FROM universe;
    DELETE FROM replacement_policy;
  `);

  await env.DB.batch([
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_rate', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_discount', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_min', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_stock', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_etf', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('day_trade_tax_discount', '0.5')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('slippage_bps', '0')`),
    env.DB.prepare(
      `INSERT INTO universe (symbol, name, market, is_active, security_type)
       VALUES ('2330', '台積電', 'TWSE', 1, 'stock')`,
    ),
    env.DB.prepare(`INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '2026-05-01', ?)`)
      .bind(close),
  ]);

  const buyResult = await executePaperBuy(env, {
    userId: 'owner',
    symbol: '2330',
    qty: 100,
    price: 100,
    stopLossPct: -0.05,
    takeProfitPct: 0.1,
    source: 'slash',
  });
  expect(buyResult.ok).toBe(true);
}

describe('runStopLossTakeProfit', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL =
      'https://discord.example/webhook';
  });

  it('triggers using the latest daily close and records the price source', async () => {
    await seedBaseData(94);
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;

    const result = await runStopLossTakeProfit(env);

    expect(result.triggered).toBe(1);
    const sell = await env.DB
      .prepare(
        `SELECT source, note, price
         FROM paper_transactions
         WHERE side = 'sell'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ source: string; note: string | null; price: number }>();
    expect(sell).toEqual({
      source: 'stop_loss',
      note: 'stop_loss:daily_close:2026-05-01',
      price: 94,
    });

    const webhookPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }>;
    };
    expect(webhookPayload.embeds[0]!.title).toContain('收盤價模擬停損觸發');
    expect(webhookPayload.embeds[0]!.fields).toContainEqual({
      name: '價格來源',
      value: '收盤價 2026-05-01',
      inline: true,
    });
  });

  it('does not trigger when the latest daily close stays inside thresholds', async () => {
    await seedBaseData(96);
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;

    const result = await runStopLossTakeProfit(env);

    expect(result.triggered).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const sellCount = await env.DB
      .prepare(`SELECT COUNT(*) AS count FROM paper_transactions WHERE side = 'sell'`)
      .first<{ count: number }>();
    expect(sellCount?.count).toBe(0);
  });
});
