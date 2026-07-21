import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { DISCORD_REPLY_DISCLAIMER } from '../../src/discord/candidate-actions';
import { handleInteraction } from '../../src/discord/interactions';
import { executePaperBuy } from '../../src/lib/paper-account';

const TEST_CHANNEL_ID = 'test-channel-id';

function buildInteractionRequest(body: Record<string, unknown>): Request {
  const scopedBody = body.type === 1
    ? body
    : { channel_id: TEST_CHANNEL_ID, ...body };
  return new Request('https://example.com/interactions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': '0011',
      'x-signature-timestamp': '1714540800',
    },
    body: JSON.stringify(scopedBody),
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
    DELETE FROM paper_command_log;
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

    const commandLog = await env.DB
      .prepare(
        `SELECT command_name, kind, source, status, user_id, symbol
           FROM paper_command_log
          WHERE user_id = 'discord-user-1'
          ORDER BY id`,
      )
      .all<{
        command_name: string;
        kind: string;
        source: string;
        status: string;
        user_id: string;
        symbol: string | null;
      }>();
    expect(commandLog.results).toEqual([
      {
        command_name: 'buy',
        kind: 'trade',
        source: 'slash',
        status: 'pending',
        user_id: 'discord-user-1',
        symbol: '2330',
      },
    ]);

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

    const commandLog = await env.DB
      .prepare(`SELECT command_name, kind, status FROM paper_command_log WHERE command_name = 'position'`)
      .first<{ command_name: string; kind: string; status: string }>();
    expect(commandLog).toEqual({
      command_name: 'position',
      kind: 'query',
      status: 'completed',
    });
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

    const commandLog = await env.DB
      .prepare(`SELECT command_name, kind, status FROM paper_command_log WHERE command_name = 'pnl'`)
      .first<{ command_name: string; kind: string; status: string }>();
    expect(commandLog).toEqual({
      command_name: 'pnl',
      kind: 'query',
      status: 'completed',
    });
  });

  it('/reset-paper requires two confirmations before clearing user paper data', async () => {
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
          name: 'reset-paper',
          options: [],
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
    expect(slashBody.data.content).toContain('模擬帳戶重設確認');
    const firstConfirmCustomId = slashBody.data.components?.[0]?.components[0]?.custom_id;
    expect(firstConfirmCustomId).toMatch(/^paper_confirm_\d+$/);

    const resetCommandLog = await env.DB
      .prepare(`SELECT command_name, kind, status FROM paper_command_log WHERE command_name = 'reset-paper'`)
      .first<{ command_name: string; kind: string; status: string }>();
    expect(resetCommandLog).toEqual({
      command_name: 'reset-paper',
      kind: 'reset',
      status: 'pending',
    });

    await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-reset-1',
        token: 'token-reset-1',
        member: { user: { id: 'discord-user-1' } },
        data: { custom_id: firstConfirmCustomId },
      }),
      env,
      ctx,
    );
    await Promise.allSettled(pending);

    const stillHasPosition = await env.DB
      .prepare(`SELECT qty FROM paper_positions WHERE user_id = 'discord-user-1' AND symbol = '2330'`)
      .first<{ qty: number }>();
    expect(stillHasPosition?.qty).toBe(100);

    const firstPatchPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      content: string;
      components: Array<{ components: Array<{ custom_id: string }> }>;
    };
    expect(firstPatchPayload.content).toContain('最後確認');
    const secondConfirmCustomId = firstPatchPayload.components[0]!.components[0]!.custom_id;
    expect(secondConfirmCustomId).toMatch(/^paper_confirm_\d+$/);

    await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-reset-2',
        token: 'token-reset-2',
        member: { user: { id: 'discord-user-1' } },
        data: { custom_id: secondConfirmCustomId },
      }),
      env,
      ctx,
    );
    await Promise.allSettled(pending);

    const position = await env.DB
      .prepare(`SELECT symbol FROM paper_positions WHERE user_id = 'discord-user-1'`)
      .first<{ symbol: string }>();
    expect(position).toBeNull();
    const txCount = await env.DB
      .prepare(`SELECT COUNT(*) AS count FROM paper_transactions WHERE user_id = 'discord-user-1'`)
      .first<{ count: number }>();
    expect(txCount?.count).toBe(0);
    const account = await env.DB
      .prepare(
        `SELECT cash_balance, equity_value, realized_pnl_total, initial_capital
         FROM paper_account
         WHERE user_id = 'discord-user-1'`,
      )
      .first<{
        cash_balance: number;
        equity_value: number;
        realized_pnl_total: number;
        initial_capital: number;
      }>();
    expect(account).toEqual({
      cash_balance: 1000000,
      equity_value: 1000000,
      realized_pnl_total: 0,
      initial_capital: 1000000,
    });

    const secondPatchPayload = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body ?? '{}')) as {
      content: string;
    };
    expect(secondPatchPayload.content).toContain('已重設模擬帳戶');
    expect(secondPatchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
  });

  it('does not reset paper data when another user clicks the confirmation', async () => {
    await executePaperBuy(env, {
      userId: 'discord-user-1',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });
    const setupContext = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'reset-paper',
          options: [],
        },
      }),
      env,
      setupContext.ctx,
    );
    const slashBody = await response.json() as {
      data: { components?: Array<{ components: Array<{ custom_id: string }> }> };
    };
    const firstConfirmCustomId = slashBody.data.components?.[0]?.components[0]?.custom_id;
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const otherUserContext = buildExecutionContext();

    await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-reset-other',
        token: 'token-reset-other',
        member: { user: { id: 'discord-user-2' } },
        data: { custom_id: firstConfirmCustomId },
      }),
      env,
      otherUserContext.ctx,
    );
    await Promise.allSettled(otherUserContext.pending);

    const position = await env.DB
      .prepare(`SELECT qty FROM paper_positions WHERE user_id = 'discord-user-1' AND symbol = '2330'`)
      .first<{ qty: number }>();
    expect(position?.qty).toBe(100);
  });

  it('does not reset paper data when reset confirmation is cancelled', async () => {
    await executePaperBuy(env, {
      userId: 'discord-user-1',
      symbol: '2330',
      qty: 100,
      price: 100,
      source: 'slash',
    });
    const { pending, ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'reset-paper',
          options: [],
        },
      }),
      env,
      ctx,
    );
    const slashBody = await response.json() as {
      data: { components?: Array<{ components: Array<{ custom_id: string }> }> };
    };
    const cancelCustomId = slashBody.data.components?.[0]?.components[1]?.custom_id;
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;

    await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-reset-cancel',
        token: 'token-reset-cancel',
        member: { user: { id: 'discord-user-1' } },
        data: { custom_id: cancelCustomId },
      }),
      env,
      ctx,
    );
    await Promise.allSettled(pending);

    const position = await env.DB
      .prepare(`SELECT qty FROM paper_positions WHERE user_id = 'discord-user-1' AND symbol = '2330'`)
      .first<{ qty: number }>();
    expect(position?.qty).toBe(100);
    const patchPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      content: string;
    };
    expect(patchPayload.content).toContain('已取消模擬交易');
  });
});
