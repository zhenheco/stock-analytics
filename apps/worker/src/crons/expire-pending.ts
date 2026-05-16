import type { Env } from '../env';
import { DISCORD_REPLY_DISCLAIMER } from '../discord/candidate-actions';

interface CandidateIdRow {
  id: number;
}

interface PendingActionIdRow {
  id: number;
  custom_id: string;
}

interface PolicyValueRow {
  value: string;
}

export interface ExpirePendingResult {
  expiredCandidates: number;
  deletedPendingActions: number;
}

async function loadButtonExpireHours(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT value FROM replacement_policy WHERE key = 'button_expire_hours'`)
    .first<PolicyValueRow>();
  return Number(row?.value ?? '24');
}

async function publishExpireSummary(
  env: Env,
  expiredCandidates: number,
): Promise<void> {
  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      embeds: [
        {
          title: '⏳ Candidate 建議已過期',
          description: `昨日 ${expiredCandidates} 個建議無人決定，已自動 expire。`,
          color: 0x95a5a6,
          footer: { text: DISCORD_REPLY_DISCLAIMER },
          timestamp: new Date().toISOString(),
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`expire summary webhook failed: ${response.status}`);
  }
}

export async function expirePendingCandidates(
  env: Env,
): Promise<ExpirePendingResult> {
  const buttonExpireHours = await loadButtonExpireHours(env.DB);
  const expiredCandidateRows = await env.DB
    .prepare(
      `SELECT id
       FROM candidates
       WHERE status = 'pending'
         AND (unixepoch('now') - unixepoch(created_at)) >= ? * 3600`,
    )
    .bind(buttonExpireHours)
    .all<CandidateIdRow>();
  const expiredCandidateIds = expiredCandidateRows.results.map((row) => row.id);

  await env.DB
    .prepare(
      `UPDATE trial_candidates
          SET status = 'expired',
              decided_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
        WHERE status = 'observed'
          AND expires_at IS NOT NULL
          AND unixepoch(expires_at) <= unixepoch('now')`,
    )
    .run();

  if (expiredCandidateIds.length > 0) {
    await env.DB
      .prepare(
        `UPDATE candidates
         SET status = 'expired',
             decided_at = CURRENT_TIMESTAMP
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(expiredCandidateIds))
      .run();
  }

  const expiredPendingActionRows = await env.DB
    .prepare(
      `SELECT id, custom_id
       FROM pending_actions
       WHERE consumed_at IS NULL
         AND unixepoch(expires_at) <= unixepoch('now')`,
    )
    .all<PendingActionIdRow>();
  const expiredPendingActionIds = expiredPendingActionRows.results.map((row) => row.id);
  const expiredPendingCustomIds = expiredPendingActionRows.results.map((row) => row.custom_id);

  if (expiredPendingActionIds.length > 0) {
    await env.DB
      .prepare(
        `UPDATE candidate_digest_actions
            SET status = 'expired',
                expired_at = CURRENT_TIMESTAMP
          WHERE custom_id IN (SELECT value FROM json_each(?))
            AND status = 'sent'`,
      )
      .bind(JSON.stringify(expiredPendingCustomIds))
      .run();
    await env.DB
      .prepare(
        `DELETE FROM pending_actions
         WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(expiredPendingActionIds))
      .run();
  }

  if (expiredCandidateIds.length > 0) {
    await publishExpireSummary(env, expiredCandidateIds.length);
  }

  return {
    expiredCandidates: expiredCandidateIds.length,
    deletedPendingActions: expiredPendingActionIds.length,
  };
}
