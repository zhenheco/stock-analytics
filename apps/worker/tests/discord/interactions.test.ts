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

describe('discord candidate interactions', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await env.DB.exec(`
      DELETE FROM pending_actions;
      DELETE FROM nl_intent_log;
      DELETE FROM decision_log;
      DELETE FROM candidates;
      DELETE FROM stock_aliases;
      DELETE FROM watchlist;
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

  it('returns deferred ACK and executes cand_add with replay guard + followup edit', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const { pending, ctx } = buildExecutionContext();
    const candidateRow = await env.DB
      .prepare(`SELECT id FROM candidates WHERE symbol = '2330'`)
      .first<{ id: number }>();
    expect(candidateRow).not.toBeNull();
    const customId = `cand_add_${candidateRow!.id}_2330`;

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

  it('routes /ask to NL handler and returns confirm buttons', async () => {
    vi.spyOn(router, 'parseNlIntent').mockResolvedValue({
      intent: 'track',
      args: { symbol_name: '台積電' },
      confidence: 0.82,
      ambiguity_note: '',
    });
    const { ctx } = buildExecutionContext();

    const response = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-ask-user' } },
        data: {
          name: 'ask',
          options: [{ name: 'message', value: '幫我關注台積電' }],
        },
      }),
      env,
      ctx,
    );

    expect(await response.json()).toEqual({
      type: 4,
      data: {
        content: expect.stringContaining('將執行【關注】2330 台積電，請確認'),
        components: [
          {
            type: 1,
            components: [
              expect.objectContaining({ custom_id: expect.stringMatching(/^nl_confirm_\d+$/) }),
              expect.objectContaining({ custom_id: expect.stringMatching(/^nl_cancel_\d+$/) }),
            ],
          },
        ],
      },
    });
  });

  it('executes nl_confirm button via pending_actions and edits the deferred message', async () => {
    vi.spyOn(router, 'parseNlIntent').mockResolvedValue({
      intent: 'track',
      args: { symbol: '2330' },
      confidence: 0.82,
      ambiguity_note: '',
    });
    const askResponse = await handleInteraction(
      buildInteractionRequest({
        type: 2,
        member: { user: { id: 'discord-nl-user' } },
        data: {
          name: 'ask',
          options: [{ name: 'message', value: '幫我關注 2330' }],
        },
      }),
      env,
      buildExecutionContext().ctx,
    );
    const askPayload = await askResponse.json() as {
      data: {
        components: Array<{ components: Array<{ custom_id: string }> }>;
      };
    };
    const confirmCustomId = askPayload.data.components[0]!.components[0]!.custom_id;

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
