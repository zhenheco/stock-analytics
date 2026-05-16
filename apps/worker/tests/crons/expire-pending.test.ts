import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { expirePendingCandidates } from '../../src/crons/expire-pending';
import { DISCORD_REPLY_DISCLAIMER } from '../../src/discord/candidate-actions';

describe('expirePendingCandidates', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await env.DB.exec(`
      DELETE FROM pending_actions;
      DELETE FROM trial_candidates;
      DELETE FROM candidates;
      DELETE FROM universe;
      DELETE FROM replacement_policy;
    `);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('button_expire_hours', '24')`),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market, is_active) VALUES ('2330', '台積電', 'TWSE', 1)`,
      ),
      env.DB.prepare(
        `INSERT INTO candidates (
           symbol, run_date, total_score, rule_score, stat_score, llm_score,
           technical_score, liquidity_score, top_clusters, top_factors,
           confidence, status, created_at
         ) VALUES (
           '2330', date('now'), 8, 3, 2, 1, 1, 1,
           '[]', '[]', 0.8, 'pending', datetime('now', '-26 hours')
         )`,
      ),
      env.DB.prepare(
        `INSERT INTO pending_actions (
           custom_id, action_type, payload, user_id, expires_at
         ) VALUES (
           'cand_add_42_2330', 'watchlist_add', '{"candidateId":42,"symbol":"2330"}', 'discord-user-1',
           datetime('now', '-2 hours')
         )`,
      ),
      env.DB.prepare(
        `INSERT INTO trial_candidates (
           symbol, status, reason_code, expires_at, updated_at
         ) VALUES (
           '2330', 'observed', 'candidate_digest', datetime('now', '-1 hour'), datetime('now', '-8 days')
         )`,
      ),
    ]);
  });

  it('expires stale pending candidates, trial observations, deletes expired pending actions, and sends a summary', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;

    const result = await expirePendingCandidates(env);

    expect(result).toEqual({
      expiredCandidates: 1,
      deletedPendingActions: 1,
    });

    const candidate = await env.DB
      .prepare(`SELECT status, decided_at FROM candidates WHERE symbol = '2330'`)
      .first<{ status: string; decided_at: string | null }>();
    expect(candidate?.status).toBe('expired');
    expect(candidate?.decided_at).not.toBeNull();

    const pendingAction = await env.DB
      .prepare(`SELECT id FROM pending_actions WHERE custom_id = 'cand_add_42_2330'`)
      .first<{ id: number }>();
    expect(pendingAction).toBeNull();

    const trialCandidate = await env.DB
      .prepare(`SELECT status, decided_at FROM trial_candidates WHERE symbol = '2330'`)
      .first<{ status: string; decided_at: string | null }>();
    expect(trialCandidate?.status).toBe('expired');
    expect(trialCandidate?.decided_at).not.toBeNull();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(env.DISCORD_WEBHOOK_URL);
    const payload = JSON.parse((init.body as string) ?? '{}') as {
      embeds: Array<{ description: string; footer?: { text: string } }>;
    };
    expect(payload.embeds[0]!.description).toContain('昨日 1 個建議無人決定');
    expect(payload.embeds[0]!.footer?.text).toBe(DISCORD_REPLY_DISCLAIMER);
  });
});
