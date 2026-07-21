import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import * as onboarding from '../../src/onboarding';
import * as router from '../../src/llm/haiku-router';
import {
  handleInteraction,
  parseCandidateComponentAction,
  processCandidateAction,
} from '../../src/discord/interactions';
import { DISCORD_REPLY_DISCLAIMER } from '../../src/discord/candidate-actions';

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

function withDiscordEnv(overrides: Record<string, string>) {
  return Object.assign(Object.create(Object.getPrototypeOf(env)), env, overrides) as typeof env;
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

describe('discord candidate interactions', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await env.DB.exec(`
      DELETE FROM pending_actions;
      DELETE FROM nl_intent_log;
      DELETE FROM decision_log;
      DELETE FROM trial_candidates;
      DELETE FROM candidates;
      DELETE FROM stock_aliases;
      DELETE FROM watchlist;
      DELETE FROM universe;
      DELETE FROM replacement_policy;
    `);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('button_expire_hours', '24')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('trial_candidate_expire_days', '7')`),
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
      env.DB.prepare(
        `INSERT INTO candidates (
           symbol, run_date, total_score, rule_score, stat_score, llm_score,
           technical_score, liquidity_score, top_clusters, top_factors,
           confidence, theme_tag, status
         ) VALUES (
           '2330', date('now'), 9, 3, 2, 1, 2, 1,
           '[]', '["ai_server_capex"]', 0.9, 'ai_server_capex', 'pending'
         )`,
      ),
      env.DB.prepare(
        `INSERT INTO candidates (
           symbol, run_date, total_score, rule_score, stat_score, llm_score,
           technical_score, liquidity_score, top_clusters, top_factors,
           confidence, theme_tag, status
         ) VALUES (
           '2454', date('now'), 4, 1, 1, 0.5, 1, 0.5,
           '[]', '["consumer_recovery"]', 0.2, 'consumer_recovery', 'pending'
         )`,
      ),
      env.DB.prepare(
        `INSERT INTO watchlist (
           symbol, name, is_pinned, confidence, added_reason_code, last_evidence_at
         ) VALUES ('2454', '聯發科', 0, 0.2, 'manual_add', datetime('now', '-40 days'))`,
      ),
    ]);
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
    vi.spyOn(crypto.subtle, 'verify').mockResolvedValue(true);
    vi.spyOn(onboarding, 'runOnboardingAnalysis').mockResolvedValue();
  });

  it('responds to Discord ping without requiring channel scope', async () => {
    const { ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({ type: 1 }),
      env,
      ctx,
    );

    expect(await response.json()).toEqual({ type: 1 });
  });

  it('rejects slash commands from the wrong Discord channel before mutating watchlist state', async () => {
    const { ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        channel_id: 'wrong-channel',
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'track',
          options: [{ name: 'stock', value: '2330' }],
        },
      }),
      env,
      ctx,
    );

    const body = await response.json() as { type: number; data: { content: string } };
    expect(body.type).toBe(4);
    expect(body.data.content).toContain('未在授權範圍');
    expect(onboarding.runOnboardingAnalysis).not.toHaveBeenCalled();

    const watchlistRow = await env.DB
      .prepare(`SELECT symbol FROM watchlist WHERE symbol = '2330'`)
      .first<{ symbol: string }>();
    expect(watchlistRow).toBeNull();
  });

  it('rejects component clicks with missing Discord channel before consuming actions', async () => {
    const { pending, ctx } = buildExecutionContext();
    const candidateRow = await env.DB
      .prepare(`SELECT id FROM candidates WHERE symbol = '2330'`)
      .first<{ id: number }>();
    const customId = `cand_add_${candidateRow!.id}_2330`;

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 3,
        channel_id: undefined,
        application_id: 'app-missing-channel',
        token: 'token-missing-channel',
        member: { user: { id: 'discord-user-1' } },
        data: { custom_id: customId },
      }),
      env,
      ctx,
    );

    const body = await response.json() as { type: number; data: { content: string } };
    expect(body.type).toBe(4);
    expect(body.data.content).toContain('未在授權範圍');
    await Promise.allSettled(pending);

    const pendingAction = await env.DB
      .prepare(`SELECT id FROM pending_actions WHERE custom_id = ?`)
      .bind(customId)
      .first<{ id: number }>();
    expect(pendingAction).toBeNull();

    const candidate = await env.DB
      .prepare(`SELECT status FROM candidates WHERE symbol = '2330'`)
      .first<{ status: string }>();
    expect(candidate?.status).toBe('pending');
  });

  it('rejects interactions from the wrong guild when a guild scope is configured', async () => {
    const { ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        guild_id: 'wrong-guild',
        member: { user: { id: 'discord-user-1' } },
        data: {
          name: 'track',
          options: [{ name: 'stock', value: '2330' }],
        },
      }),
      withDiscordEnv({ DISCORD_GUILD_ID: 'allowed-guild' }),
      ctx,
    );

    const body = await response.json() as { type: number; data: { content: string } };
    expect(body.type).toBe(4);
    expect(body.data.content).toContain('未在授權範圍');

    const watchlistRow = await env.DB
      .prepare(`SELECT symbol FROM watchlist WHERE symbol = '2330'`)
      .first<{ symbol: string }>();
    expect(watchlistRow).toBeNull();
  });

  it('rejects interactions from non-operator users when an operator allowlist is configured', async () => {
    const { ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'intruder-user' } },
        data: {
          name: 'track',
          options: [{ name: 'stock', value: '2330' }],
        },
      }),
      withDiscordEnv({ DISCORD_OPERATOR_USER_IDS: 'allowed-user' }),
      ctx,
    );

    const body = await response.json() as { type: number; data: { content: string } };
    expect(body.type).toBe(4);
    expect(body.data.content).toContain('未在授權範圍');

    const watchlistRow = await env.DB
      .prepare(`SELECT symbol FROM watchlist WHERE symbol = '2330'`)
      .first<{ symbol: string }>();
    expect(watchlistRow).toBeNull();
  });

  it('returns deferred ACK and executes cand_add with replay guard + followup edit', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const { pending, ctx } = buildExecutionContext();
    const candidateRow = await env.DB
      .prepare(`SELECT id FROM candidates WHERE symbol = '2330'`)
      .first<{ id: number }>();
    expect(candidateRow).not.toBeNull();
    const customId = `cand_add_${candidateRow!.id}_2330`;
    await env.DB.prepare(
      `INSERT INTO trial_candidates (symbol, candidate_id, status, reason_code, expires_at)
       VALUES ('2330', ?, 'observed', 'candidate_digest', datetime('now', '+7 days'))`,
    ).bind(candidateRow!.id).run();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-123',
        token: 'interaction-token',
        member: { user: { id: 'discord-user-1' } },
        data: { custom_id: customId },
      }),
      env,
      ctx,
    );

    expect(await response.json()).toEqual({ type: 6 });
    await Promise.allSettled(pending);

    const watchlistRow = await env.DB
      .prepare(`SELECT symbol, name, theme_tag FROM watchlist WHERE symbol = '2330'`)
      .first<{ symbol: string; name: string; theme_tag: string | null }>();
    expect(watchlistRow).toEqual({
      symbol: '2330',
      name: '台積電',
      theme_tag: 'ai_server_capex',
    });

    const pendingAction = await env.DB
      .prepare(
        `SELECT action_type, user_id, consumed_at
         FROM pending_actions
         WHERE custom_id = ?`,
      )
      .bind(customId)
      .first<{ action_type: string; user_id: string; consumed_at: string | null }>();
    expect(pendingAction?.action_type).toBe('watchlist_add');
    expect(pendingAction?.user_id).toBe('discord-user-1');
    expect(pendingAction?.consumed_at).not.toBeNull();

    const candidate = await env.DB
      .prepare(`SELECT status, decided_at FROM candidates WHERE symbol = '2330'`)
      .first<{ status: string; decided_at: string | null }>();
    expect(candidate?.status).toBe('accepted');
    expect(candidate?.decided_at).not.toBeNull();

    const decision = await env.DB
      .prepare(
        `SELECT action, reason_code, actor
         FROM decision_log
         WHERE symbol = '2330'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ action: string; reason_code: string; actor: string }>();
    expect(decision).toEqual({
      action: 'add',
      reason_code: 'candidate_digest',
      actor: 'discord',
    });

    const trialCandidate = await env.DB
      .prepare(`SELECT status, decided_at FROM trial_candidates WHERE symbol = '2330'`)
      .first<{ status: string; decided_at: string | null }>();
    expect(trialCandidate?.status).toBe('graduated');
    expect(trialCandidate?.decided_at).not.toBeNull();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://discord.com/api/v10/webhooks/app-123/interaction-token/messages/@original',
      expect.objectContaining({ method: 'PATCH' }),
    );
    const patchInit = fetchMock.mock.calls[0]![1] as RequestInit;
    const patchPayload = JSON.parse((patchInit.body as string) ?? '{}') as {
      content: string;
      components: unknown[];
    };
    expect(patchPayload.content).toContain('✅ 已將 2330 台積電 加入追蹤清單');
    expect(patchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
    expect(patchPayload.components).toEqual([]);
  });

  it('does not re-execute an already consumed candidate button', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const candidateRow = await env.DB
      .prepare(`SELECT id FROM candidates WHERE symbol = '2330'`)
      .first<{ id: number }>();
    const customId = `cand_add_${candidateRow!.id}_2330`;

    {
      const { pending, ctx } = buildExecutionContext();
      await handleInteraction(
        buildInteractionRequest({
          type: 3,
          application_id: 'app-first',
          token: 'token-first',
          member: { user: { id: 'discord-user-1' } },
          data: { custom_id: customId },
        }),
        env,
        ctx,
      );
      await Promise.allSettled(pending);
    }

    {
      const { pending, ctx } = buildExecutionContext();
      const response = await handleInteraction(
        buildInteractionRequest({
          type: 3,
          application_id: 'app-second',
          token: 'token-second',
          member: { user: { id: 'discord-user-1' } },
          data: { custom_id: customId },
        }),
        env,
        ctx,
      );
      expect(await response.json()).toEqual({ type: 6 });
      await Promise.allSettled(pending);
    }

    const decisionCount = await env.DB
      .prepare(
        `SELECT COUNT(*) AS count
         FROM decision_log
         WHERE symbol = '2330'
           AND action = 'add'`,
      )
      .first<{ count: number }>();
    expect(decisionCount?.count).toBe(1);

    const secondPatchPayload = JSON.parse((fetchMock.mock.calls[1]![1].body as string) ?? '{}') as {
      content: string;
      components: unknown[];
    };
    expect(secondPatchPayload.content).toContain('此按鈕已處理過');
    expect(secondPatchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
    expect(secondPatchPayload.components).toEqual([]);
  });

  it('removes a watchlist entry and marks the candidate accepted for cand_remove', async () => {
    const { ctx } = buildExecutionContext();
    const candidateRow = await env.DB
      .prepare(`SELECT id FROM candidates WHERE symbol = '2454'`)
      .first<{ id: number }>();

    const message = await processCandidateAction(env, ctx, {
      kind: 'remove',
      candidateId: candidateRow!.id,
      symbol: '2454',
      customId: `cand_remove_${candidateRow!.id}_2454_no_confidence`,
      reasonCode: 'no_confidence',
      actionType: 'watchlist_remove',
    });

    expect(message).toContain('➖ 已將 2454 聯發科 自追蹤清單移除');

    const watchlistRow = await env.DB
      .prepare(`SELECT symbol FROM watchlist WHERE symbol = '2454'`)
      .first<{ symbol: string }>();
    expect(watchlistRow).toBeNull();

    const candidate = await env.DB
      .prepare(`SELECT status FROM candidates WHERE symbol = '2454'`)
      .first<{ status: string }>();
    expect(candidate?.status).toBe('accepted');
  });

  it('removes a watchlist entry without a candidate id for watchlist-only cand_remove', async () => {
    const { ctx } = buildExecutionContext();

    const action = parseCandidateComponentAction(
      'cand_remove_wl_2454_no_confidence',
      undefined,
    );
    expect(action).toEqual({
      kind: 'remove',
      candidateId: null,
      symbol: '2454',
      customId: 'cand_remove_wl_2454_no_confidence',
      reasonCode: 'no_confidence',
      actionType: 'watchlist_remove',
    });

    const message = await processCandidateAction(env, ctx, action!);

    expect(message).toContain('➖ 已將 2454 聯發科 自追蹤清單移除');

    const watchlistRow = await env.DB
      .prepare(`SELECT symbol FROM watchlist WHERE symbol = '2454'`)
      .first<{ symbol: string }>();
    expect(watchlistRow).toBeNull();

    const decision = await env.DB
      .prepare(
        `SELECT action, reason_code, candidate_id, actor
         FROM decision_log
         WHERE symbol = '2454'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ action: string; reason_code: string; candidate_id: number | null; actor: string }>();
    expect(decision).toEqual({
      action: 'remove',
      reason_code: 'no_confidence',
      candidate_id: null,
      actor: 'discord',
    });
  });

  it('keeps a watchlist entry and resets last_evidence_at for cand_keep', async () => {
    const { ctx } = buildExecutionContext();
    const candidateRow = await env.DB
      .prepare(`SELECT id FROM candidates WHERE symbol = '2454'`)
      .first<{ id: number }>();

    const message = await processCandidateAction(env, ctx, {
      kind: 'keep',
      candidateId: candidateRow!.id,
      symbol: '2454',
      customId: `cand_keep_${candidateRow!.id}_2454`,
      actionType: 'watchlist_keep',
    });

    expect(message).toContain('🔒 已保留 2454 聯發科');

    const watchlistRow = await env.DB
      .prepare(
        `SELECT last_evidence_at
         FROM watchlist
         WHERE symbol = '2454'`,
      )
      .first<{ last_evidence_at: string | null }>();
    expect(watchlistRow?.last_evidence_at).not.toBeNull();

    const candidate = await env.DB
      .prepare(`SELECT status FROM candidates WHERE symbol = '2454'`)
      .first<{ status: string }>();
    expect(candidate?.status).toBe('rejected');
  });

  it('keeps a watchlist entry without a candidate id for watchlist-only cand_keep', async () => {
    const { ctx } = buildExecutionContext();

    const action = parseCandidateComponentAction('cand_keep_wl_2454', undefined);
    expect(action).toEqual({
      kind: 'keep',
      candidateId: null,
      symbol: '2454',
      customId: 'cand_keep_wl_2454',
      actionType: 'watchlist_keep',
    });

    const message = await processCandidateAction(env, ctx, action!);

    expect(message).toContain('🔒 已保留 2454 聯發科');

    const watchlistRow = await env.DB
      .prepare(
        `SELECT last_evidence_at
         FROM watchlist
         WHERE symbol = '2454'`,
      )
      .first<{ last_evidence_at: string | null }>();
    expect(watchlistRow?.last_evidence_at).not.toBeNull();

    const decision = await env.DB
      .prepare(
        `SELECT action, reason_code, candidate_id, actor
         FROM decision_log
         WHERE symbol = '2454'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ action: string; reason_code: string; candidate_id: number | null; actor: string }>();
    expect(decision).toEqual({
      action: 'ignore',
      reason_code: 'keep_current',
      candidate_id: null,
      actor: 'discord',
    });
  });

  it('puts an add candidate into trial observation for cand_observe', async () => {
    const { ctx } = buildExecutionContext();
    const candidateRow = await env.DB
      .prepare(`SELECT id FROM candidates WHERE symbol = '2330'`)
      .first<{ id: number }>();

    const action = parseCandidateComponentAction(`cand_observe_${candidateRow!.id}_2330`, undefined);
    expect(action).toEqual({
      kind: 'observe',
      candidateId: candidateRow!.id,
      symbol: '2330',
      customId: `cand_observe_${candidateRow!.id}_2330`,
      actionType: 'watchlist_observe',
    });

    const message = await processCandidateAction(env, ctx, action!);

    expect(message).toContain('👀 已將 2330 台積電 放入 7 天觀察');

    const trialCandidate = await env.DB
      .prepare(
        `SELECT status, reason_code, expires_at
           FROM trial_candidates
          WHERE symbol = '2330'`,
      )
      .first<{ status: string; reason_code: string; expires_at: string | null }>();
    expect(trialCandidate?.status).toBe('observed');
    expect(trialCandidate?.reason_code).toBe('candidate_digest');
    expect(trialCandidate?.expires_at).not.toBeNull();

    const decision = await env.DB
      .prepare(
        `SELECT action, reason_code, actor
           FROM decision_log
          WHERE symbol = '2330'
          ORDER BY id DESC
          LIMIT 1`,
      )
      .first<{ action: string; reason_code: string; actor: string }>();
    expect(decision).toEqual({
      action: 'ignore',
      reason_code: 'observe_first',
      actor: 'discord',
    });
  });

  it('parses select-menu reject actions with reason codes', () => {
    expect(parseCandidateComponentAction('cand_reject_42_2330', ['theme_duplicate'])).toEqual({
      kind: 'reject',
      candidateId: 42,
      symbol: '2330',
      customId: 'cand_reject_42_2330',
      reasonCode: 'theme_duplicate',
      actionType: 'watchlist_ignore',
    });
  });

  it('rejects legacy candidate custom_id instead of routing it to a future same-symbol candidate', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { pending, ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-legacy',
        token: 'interaction-token',
        member: { user: { id: 'discord-user-legacy' } },
        data: { custom_id: 'cand_add_2330' },
      }),
      env,
      ctx,
    );

    expect(await response.json()).toEqual({ type: 6 });
    await Promise.allSettled(pending);

    expect(warnSpy).toHaveBeenCalledWith(
      '[discord] rejected legacy candidate component custom_id=cand_add_2330',
    );

    const pendingAction = await env.DB
      .prepare(`SELECT id FROM pending_actions WHERE custom_id = 'cand_add_2330'`)
      .first<{ id: number }>();
    expect(pendingAction).toBeNull();

    const patchPayload = JSON.parse((fetchMock.mock.calls[0]![1].body as string) ?? '{}') as {
      content: string;
    };
    expect(patchPayload.content).toContain('舊版或無效的 candidate 訊息');
    expect(patchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
  });

  it('keeps same-symbol clicks isolated across different run_date candidates', async () => {
    await env.DB.prepare(
      `INSERT INTO candidates (
         symbol, run_date, total_score, rule_score, stat_score, llm_score,
         technical_score, liquidity_score, top_clusters, top_factors,
         confidence, theme_tag, status
       ) VALUES (
         '2330', date('now', '-1 day'), 7, 2, 2, 1, 1.5, 0.9,
         '[]', '["legacy_ai"]', 0.7, 'legacy_ai', 'pending'
       )`,
    ).run();

    const candidateRows = await env.DB.prepare(
      `SELECT id, run_date
       FROM candidates
       WHERE symbol = '2330'
       ORDER BY run_date`,
    ).all<{ id: number; run_date: string }>();
    const oldCandidate = candidateRows.results[0]!;
    const newCandidate = candidateRows.results[1]!;

    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;

    {
      const { pending, ctx } = buildExecutionContext();
      const response = await handleInteraction(
        buildInteractionRequest({
          type: 3,
          application_id: 'app-older',
          token: 'token-older',
          member: { user: { id: 'discord-user-1' } },
          data: {
            custom_id: `cand_reject_${oldCandidate.id}_2330`,
            values: ['theme_duplicate'],
          },
        }),
        env,
        ctx,
      );
      expect(await response.json()).toEqual({ type: 6 });
      await Promise.allSettled(pending);
    }

    let statuses = await env.DB.prepare(
      `SELECT id, status
       FROM candidates
       WHERE symbol = '2330'
       ORDER BY run_date`,
    ).all<{ id: number; status: string }>();
    expect(statuses.results).toEqual([
      { id: oldCandidate.id, status: 'rejected' },
      { id: newCandidate.id, status: 'pending' },
    ]);

    {
      const { pending, ctx } = buildExecutionContext();
      const response = await handleInteraction(
        buildInteractionRequest({
          type: 3,
          application_id: 'app-newer',
          token: 'token-newer',
          member: { user: { id: 'discord-user-1' } },
          data: {
            custom_id: `cand_reject_${newCandidate.id}_2330`,
            values: ['no_confidence'],
          },
        }),
        env,
        ctx,
      );
      expect(await response.json()).toEqual({ type: 6 });
      await Promise.allSettled(pending);
    }

    statuses = await env.DB.prepare(
      `SELECT id, status
       FROM candidates
       WHERE symbol = '2330'
       ORDER BY run_date`,
    ).all<{ id: number; status: string }>();
    expect(statuses.results).toEqual([
      { id: oldCandidate.id, status: 'rejected' },
      { id: newCandidate.id, status: 'rejected' },
    ]);
  });

  it('defers /ask before waiting for the NL router and edits the original response', async () => {
    let resolveRouter: ((value: router.HaikuRouterResult) => void) | undefined;
    vi.spyOn(router, 'parseNlIntent').mockImplementation(() => new Promise((resolve) => {
      resolveRouter = resolve;
    }));
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const { pending, ctx } = buildExecutionContext();

    const responsePromise = handleInteraction(
      buildInteractionRequest({
        type: 2,
        application_id: 'app-ask',
        token: 'token-ask',
        member: { user: { id: 'discord-ask-user' } },
        data: {
          name: 'ask',
          options: [{ name: 'message', value: '幫我關注台積電' }],
        },
      }),
      env,
      ctx,
    );

    const responseState = await Promise.race([
      responsePromise.then(() => 'responded'),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 0)),
    ]);

    for (let attempts = 0; attempts < 10 && !resolveRouter; attempts += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(resolveRouter).toBeTypeOf('function');
    const finishRouter = resolveRouter!;
    finishRouter({
      intent: 'track',
      args: { symbol_name: '台積電' },
      confidence: 0.82,
      ambiguity_note: '',
    });

    const response = await responsePromise;
    expect(responseState).toBe('responded');

    expect(await response.json()).toEqual({
      type: 5,
    });
    await Promise.allSettled(pending);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://discord.com/api/v10/webhooks/app-ask/token-ask/messages/@original',
      expect.objectContaining({ method: 'PATCH' }),
    );
    const patchPayload = JSON.parse((fetchMock.mock.calls[0]![1].body as string) ?? '{}') as {
      content: string;
      components: Array<{ components: Array<{ custom_id: string }> }>;
    };
    expect(patchPayload.content).toContain('將執行【關注】2330 台積電，請確認');
    expect(patchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
    expect(patchPayload.components[0]!.components[0]!.custom_id).toMatch(/^nl_confirm_\d+$/);
    expect(patchPayload.components[0]!.components[1]!.custom_id).toMatch(/^nl_cancel_\d+$/);
  });

  it('executes nl_confirm button via pending_actions and edits the deferred message', async () => {
    vi.spyOn(router, 'parseNlIntent').mockResolvedValue({
      intent: 'track',
      args: { symbol: '2330' },
      confidence: 0.82,
      ambiguity_note: '',
    });
    const askFetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = askFetchMock;
    const askContext = buildExecutionContext();
    const askResponse = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        application_id: 'app-nl-ask',
        token: 'token-nl-ask',
        member: { user: { id: 'discord-nl-user' } },
        data: {
          name: 'ask',
          options: [{ name: 'message', value: '幫我關注 2330' }],
        },
      }),
      env,
      askContext.ctx,
    );
    const askPayload = await askResponse.json() as { type: number };
    expect(askPayload).toEqual({ type: 5 });
    await Promise.allSettled(askContext.pending);

    const pendingNlAction = await env.DB
      .prepare(
        `SELECT id
         FROM pending_actions
         WHERE user_id = 'discord-nl-user'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .first<{ id: number }>();
    expect(pendingNlAction).not.toBeNull();
    const confirmCustomId = `nl_confirm_${pendingNlAction!.id}`;

    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const { pending, ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 3,
        application_id: 'app-nl',
        token: 'token-nl',
        member: { user: { id: 'discord-nl-user' } },
        data: { custom_id: confirmCustomId },
      }),
      env,
      ctx,
    );

    expect(await response.json()).toEqual({ type: 6 });
    await Promise.allSettled(pending);

    const watchlistRow = await env.DB
      .prepare(`SELECT symbol, added_reason_code FROM watchlist WHERE symbol = '2330'`)
      .first<{ symbol: string; added_reason_code: string }>();
    expect(watchlistRow).toEqual({
      symbol: '2330',
      added_reason_code: 'nl_relay',
    });

    const pendingAction = await env.DB
      .prepare(`SELECT consumed_at FROM pending_actions WHERE id = ?`)
      .bind(Number(confirmCustomId.match(/\d+$/)?.[0] ?? '0'))
      .first<{ consumed_at: string | null }>();
    expect(pendingAction?.consumed_at).not.toBeNull();

    const patchPayload = JSON.parse((fetchMock.mock.calls[0]![1].body as string) ?? '{}') as {
      content: string;
      components: unknown[];
    };
    expect(patchPayload.content).toContain('✅ 已將 **2330 台積電** 加入追蹤清單');
    expect(patchPayload.content).toContain(DISCORD_REPLY_DISCLAIMER);
    expect(patchPayload.components).toEqual([]);
  });
});
