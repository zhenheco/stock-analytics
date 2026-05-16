import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import * as router from '../../src/llm/haiku-router';
import * as onboarding from '../../src/onboarding';
import {
  executePendingNlAction,
  handleAskCommand,
} from '../../src/discord/nl-handler';
import { DISCORD_REPLY_DISCLAIMER } from '../../src/discord/candidate-actions';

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

function mockRouterResponse(payload: router.HaikuRouterResult): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) } }],
      model: 'deepseek/deepseek-chat',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('handleAskCommand', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await env.DB.exec(`
      DELETE FROM pending_actions;
      DELETE FROM nl_intent_log;
      DELETE FROM decision_log;
      DELETE FROM watchlist;
      DELETE FROM stock_aliases;
      DELETE FROM universe;
      DELETE FROM replacement_policy;
    `);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('button_expire_hours', '24')`),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market, is_active) VALUES ('2330', '台積電', 'TWSE', 1)`,
      ),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market, is_active) VALUES ('2454', '聯發科', 'TWSE', 1)`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_aliases (symbol, alias, confidence, alias_type)
         VALUES ('2330', '台積電', 1.0, 'name')`,
      ),
    ]);
    vi.spyOn(onboarding, 'runOnboardingAnalysis').mockResolvedValue();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('falls back on low confidence and leaves executed=0', async () => {
    let capturedUrl = '';
    let capturedBody = '';
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedBody = (init?.body as string) ?? '';
      return mockRouterResponse({
        intent: 'track',
        args: { symbol: '2330' },
        confidence: 0.69,
        ambiguity_note: '不夠確定',
      });
    };
    const { ctx } = buildExecutionContext();

    const result = await handleAskCommand(env, ctx, 'user-low', '幫我關注 2330');

    expect(capturedUrl).toBe(env.AI_GATEWAY_URL);
    const body = JSON.parse(capturedBody) as {
      model: string;
      response_format: { type: string };
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('deepseek/deepseek-chat');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0]).toEqual({
      role: 'system',
      content: '你是結構化 JSON 路由器。只輸出單一 JSON 物件。',
    });
    expect(body.messages[1]?.content).toContain('幫我關注 2330');
    expect(result.content).toContain('沒聽懂，請打 slash 例如 /track 2330');
    expect(result.content).toContain(DISCORD_REPLY_DISCLAIMER);
    expect(result.components).toBeUndefined();

    const log = await env.DB
      .prepare(
        `SELECT parsed_intent, confidence, executed, outcome_reason, completed_at
         FROM nl_intent_log
         WHERE user_id = 'user-low'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{
        parsed_intent: string;
        confidence: number;
        executed: number;
        outcome_reason: string;
        completed_at: string | null;
      }>();
    expect(log?.parsed_intent).toBe('track');
    expect(log?.confidence).toBe(0.69);
    expect(log?.executed).toBe(0);
    expect(log?.outcome_reason).toBe('low_confidence');
    expect(log?.completed_at).not.toBeNull();
  });

  it('creates a pending confirm card for medium confidence', async () => {
    vi.spyOn(router, 'parseNlIntent').mockResolvedValue({
      intent: 'track',
      args: { symbol: '2330' },
      confidence: 0.82,
      ambiguity_note: '',
    });
    const { ctx } = buildExecutionContext();

    const result = await handleAskCommand(env, ctx, 'user-mid', '幫我關注 2330');

    expect(result.content).toContain('將執行【關注】2330 台積電，請確認');
    expect(result.content).toContain(DISCORD_REPLY_DISCLAIMER);
    expect(result.components?.[0]?.components[0]?.custom_id).toMatch(/^nl_confirm_\d+$/);
    expect(result.components?.[0]?.components[1]?.custom_id).toMatch(/^nl_cancel_\d+$/);

    const pendingCount = await env.DB
      .prepare(`SELECT COUNT(*) AS count FROM pending_actions WHERE user_id = 'user-mid'`)
      .first<{ count: number }>();
    expect(pendingCount?.count).toBe(1);
    const log = await env.DB
      .prepare(
        `SELECT outcome_reason, completed_at
           FROM nl_intent_log
          WHERE user_id = 'user-mid'
          ORDER BY id DESC
          LIMIT 1`,
      )
      .first<{ outcome_reason: string; completed_at: string | null }>();
    expect(log).toEqual({
      outcome_reason: 'pending_confirmation',
      completed_at: null,
    });
  });

  it('directly executes high-confidence track and marks executed=1', async () => {
    vi.spyOn(router, 'parseNlIntent').mockResolvedValue({
      intent: 'track',
      args: { symbol_name: '台積電' },
      confidence: 0.93,
      ambiguity_note: '',
    });
    const { pending, ctx } = buildExecutionContext();

    const result = await handleAskCommand(env, ctx, 'user-high', '關注台積電');
    await Promise.allSettled(pending);

    expect(result.content).toContain('✅ 已將 **2330 台積電** 加入追蹤清單');
    expect(result.content).toContain(DISCORD_REPLY_DISCLAIMER);
    expect(result.components).toBeUndefined();

    const watchlist = await env.DB
      .prepare(`SELECT symbol, name, added_reason_code FROM watchlist WHERE symbol = '2330'`)
      .first<{ symbol: string; name: string; added_reason_code: string }>();
    expect(watchlist).toEqual({
      symbol: '2330',
      name: '台積電',
      added_reason_code: 'nl_relay',
    });

    const log = await env.DB
      .prepare(
        `SELECT executed, outcome_reason, completed_at
         FROM nl_intent_log
         WHERE user_id = 'user-high'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ executed: number; outcome_reason: string; completed_at: string | null }>();
    expect(log?.executed).toBe(1);
    expect(log?.outcome_reason).toBe('executed');
    expect(log?.completed_at).not.toBeNull();
  });

  it('still creates confirm for high-confidence paper_buy', async () => {
    vi.spyOn(router, 'parseNlIntent').mockResolvedValue({
      intent: 'paper_buy',
      args: { symbol: '2330', qty: 100, price: 600 },
      confidence: 0.97,
      ambiguity_note: '',
    });
    const { ctx } = buildExecutionContext();

    const result = await handleAskCommand(env, ctx, 'user-buy', '模擬買 2330 100 股 600');

    expect(result.content).toContain('將執行【模擬買進】2330 台積電 100 股 價格 600，請確認');
    expect(result.components?.[0]?.components).toHaveLength(2);

    const log = await env.DB
      .prepare(
        `SELECT executed
         FROM nl_intent_log
         WHERE user_id = 'user-buy'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ executed: number }>();
    expect(log?.executed).toBe(0);
  });

  it('executes a confirmed untrack pending action and marks consumed/executed', async () => {
    await env.DB.prepare(
      `INSERT INTO watchlist (
         symbol, name, is_pinned, confidence, added_reason_code, last_evidence_at
       ) VALUES ('2330', '台積電', 0, 0.5, 'manual_add', CURRENT_TIMESTAMP)`,
    ).run();
    vi.spyOn(router, 'parseNlIntent').mockResolvedValue({
      intent: 'untrack',
      args: { symbol: '2330' },
      confidence: 0.92,
      ambiguity_note: '',
    });
    const { ctx } = buildExecutionContext();

    const askResult = await handleAskCommand(env, ctx, 'user-confirm', '取消關注 2330');
    const confirmId = askResult.components?.[0]?.components[0]?.custom_id.match(/\d+$/)?.[0];
    expect(confirmId).toBeTruthy();

    const executeResult = await executePendingNlAction(
      env,
      ctx,
      Number(confirmId),
      'user-confirm',
    );

    expect(executeResult).toContain('➖ 已將 2330 台積電 自追蹤清單移除');

    const pendingRow = await env.DB
      .prepare(`SELECT consumed_at FROM pending_actions WHERE id = ?`)
      .bind(Number(confirmId))
      .first<{ consumed_at: string | null }>();
    expect(pendingRow?.consumed_at).not.toBeNull();

    const log = await env.DB
      .prepare(
        `SELECT executed
         FROM nl_intent_log
         WHERE user_id = 'user-confirm'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ executed: number }>();
    expect(log?.executed).toBe(1);
  });
});
