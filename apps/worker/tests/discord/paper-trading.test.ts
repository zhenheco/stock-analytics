import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { DISCORD_REPLY_DISCLAIMER } from '../../src/discord/candidate-actions';
import { handleInteraction } from '../../src/discord/interactions';
import { executePaperBuy } from '../../src/lib/paper-account';

function buildInteractionRequest(body: Record<string, unknown>): Request {
  return new Request('https://example.com/interactions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': '0011',
      'x-signature-timestamp': '1714540800',
    },
    body: JSON.stringify(body),
  });
}

function buildExecutionContext() {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
        return promise;
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext,
  };
}

async function seedBaseData() {
  await env.DB.exec(`
    DELETE FROM pending_actions;
    DELETE FROM paper_transactions;
    DELETE FROM paper_positions;
    DELETE FROM paper_account;
    DELETE FROM price_daily;
    DELETE FROM stock_aliases;
    DELETE FROM universe;
    DELETE FROM replacement_policy;
  `);

  await env.DB.batch([
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('button_expire_hours', '24')`),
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
      `INSERT INTO stock_aliases (symbol, alias, confidence, alias_type)
       VALUES ('2330', '台積電', 1.0, 'name')`,
    ),
    env.DB.prepare(`INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '2026-05-01', 100)`),
  ]);
}

describe('paper trading slash interactions', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await seedBaseData();
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
  });

  it('/buy returns confirm card and executes on button confirm', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const { pending, ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'buy',
          options: [
            { name: 'symbol', value: '2330' },
            { name: 'qty', value: 100 },
          ],
        },
      }),
      env,
      ctx,
    );

    const slashBody = await response.json() as {
      type: number;
      data: { content: string; components?: Array<{ components: Array<{ custom_id: string }> }> };
    };
    expect(slashBody.type).toBe(4);
    expect(slashBody.data.content).toContain('模擬買進確認');
    expect(slashBody.data.content).toContain(DISCORD_REPLY_DISCLAIMER);
    const confirmCustomId = slashBody.data.components?.[0]?.components[0]?.custom_id;
    expect(confirmCustomId).toMatch(/^paper_confirm_\d+$/);

    const confirmResponse = await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-123',
        token: 'interaction-token',
        member: { user: { id: 'discord-user-1' } },
        data: { custom_id: confirmCustomId },
      }),
      env,
      ctx,
    );

    expect(await confirmResponse.json()).toEqual({ type: 6 });
    await Promise.allSettled(pending);

    const position = await env.DB
      .prepare(`SELECT qty, avg_cost FROM paper_positions WHERE user_id = 'discord-user-1' AND symbol = '2330'`)
      .first<{ qty: number; avg_cost: number }>();
    expect(position).toEqual({ qty: 100, avg_cost: 100.25 });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://discord.com/api/v10/webhooks/app-123/interaction-token/messages/@original',
      expect.objectContaining({ method: 'PATCH' }),
    );
    const patchPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      content: string;
    };
    expect(patchPayload.content).toContain('已模擬買進 2330 台積電');
    expect(patchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
  });

  it('/position returns current holdings summary', async () => {
    await executePaperBuy(env, {
      userId: 'discord-user-1',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });

    const { ctx } = buildExecutionContext();
    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'position',
          options: [],
        },
      }),
      env,
      ctx,
    );

    const body = await response.json() as { data: { content: string } };
    expect(body.data.content).toContain('模擬持倉總覽');
    expect(body.data.content).toContain('2330 台積電');
    expect(body.data.content).toContain(DISCORD_REPLY_DISCLAIMER);
  });

  it('/sell returns confirm card and realizes pnl on confirm', async () => {
    await executePaperBuy(env, {
      userId: 'discord-user-1',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const { pending, ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'sell',
          options: [
            { name: 'symbol', value: '2330' },
            { name: 'qty', value: 100 },
            { name: 'price', value: 130 },
          ],
        },
      }),
      env,
      ctx,
    );

    const slashBody = await response.json() as {
      data: { components?: Array<{ components: Array<{ custom_id: string }> }> };
    };
    const confirmCustomId = slashBody.data.components?.[0]?.components[0]?.custom_id;

    await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-456',
        token: 'interaction-token-2',
        member: { user: { id: 'discord-user-1' } },
        data: { custom_id: confirmCustomId },
      }),
      env,
      ctx,
    );
    await Promise.allSettled(pending);

    const account = await env.DB
      .prepare(
        `SELECT cash_balance, realized_pnl_total
         FROM paper_account
         WHERE user_id = 'discord-user-1'`,
      )
      .first<{ cash_balance: number; realized_pnl_total: number }>();
    expect(account).toEqual({
      cash_balance: 1002940.5,
      realized_pnl_total: 2940.5,
    });

    const patchPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      content: string;
    };
    expect(patchPayload.content).toContain('已實現損益：2,940.5');
    expect(patchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
  });

  it('/pnl returns today pnl snapshot', async () => {
    await executePaperBuy(env, {
      userId: 'discord-user-1',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });

    const { ctx } = buildExecutionContext();
    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'pnl',
          options: [{ name: 'period', value: 'today' }],
        },
      }),
      env,
      ctx,
    );

    const body = await response.json() as { data: { content: string } };
    expect(body.data.content).toContain('模擬損益 (today)');
    expect(body.data.content).toContain('當前未實現');
    expect(body.data.content).toContain(DISCORD_REPLY_DISCLAIMER);
  });
});
