import type { Env } from '../env';
import {
  CANDIDATE_REJECT_REASON_CODES,
  WATCHLIST_REMOVE_REASON_CODES,
  reasonCodeLabel,
  withDisclaimer,
} from './candidate-actions';
import { approveWeightProposals, rejectWeightProposals } from '../review/approval';
import { executePendingNlAction, cancelPendingNlAction, handleAskCommand } from './nl-handler';
import {
  cancelPendingPaperAction,
  executePendingPaperAction,
  handleBuyCommand,
  handleLiquidateCommand,
  handlePnlCommand,
  handlePositionCommand,
  handleResetPaperCommand,
  handleSellCommand,
  parsePaperPendingCustomId,
} from './paper-trading';
import { addToWatchlist, resolveSymbol } from './watchlist-actions';
import { runOnboardingAnalysis } from '../onboarding';

interface CommandOption {
  name: string;
  value: string | number;
}

interface CandidateContextRow {
  id: number;
  symbol: string;
  name: string | null;
  confidence: number;
  themeTag: string | null;
}

interface WatchlistNameRow {
  name: string;
}

interface DiscordInteraction {
  type: number;
  application_id?: string;
  token?: string;
  channel_id?: string;
  guild_id?: string;
  member?: {
    user?: {
      id?: string;
    };
  };
  user?: {
    id?: string;
  };
  data?: {
    custom_id?: string;
    name?: string;
    options?: CommandOption[];
    values?: string[];
  };
}

interface DiscordResponseData {
  content: string;
  components?: unknown[];
  flags?: number;
}

type CandidateComponentAction =
  | {
      kind: 'add';
      candidateId: number;
      symbol: string;
      customId: string;
      actionType: 'watchlist_add';
    }
  | {
      kind: 'reject';
      candidateId: number;
      symbol: string;
      customId: string;
      reasonCode: string;
      actionType: 'watchlist_ignore';
    }
  | {
      kind: 'observe';
      candidateId: number;
      symbol: string;
      customId: string;
      actionType: 'watchlist_observe';
    }
  | {
      kind: 'remove';
      candidateId: number | null;
      symbol: string;
      customId: string;
      reasonCode: string;
      actionType: 'watchlist_remove';
    }
  | {
      kind: 'keep';
      candidateId: number | null;
      symbol: string;
      customId: string;
      actionType: 'watchlist_keep';
    };

async function processTrackCommand(
  env: Env,
  ctx: ExecutionContext,
  input: string,
): Promise<string> {
  return withDisclaimer(await addToWatchlist(env, ctx, input, 'discord_track'));
}

function hexToBuffer(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes.buffer;
}

async function verifyDiscordSignature(
  request: Request,
  publicKey: string,
): Promise<{ valid: boolean; body: string }> {
  const signature = request.headers.get('x-signature-ed25519');
  const timestamp = request.headers.get('x-signature-timestamp');
  if (!signature || !timestamp) {
    return { valid: false, body: '' };
  }

  const body = await request.text();
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      hexToBuffer(publicKey),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      'Ed25519',
      key,
      hexToBuffer(signature),
      new TextEncoder().encode(timestamp + body),
    );
    return { valid, body };
  } catch {
    return { valid: false, body };
  }
}

function splitCommaSeparatedIds(value?: string): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function getInteractionUserId(interaction: DiscordInteraction): string {
  return (
    interaction.member?.user?.id?.trim() ??
    interaction.user?.id?.trim() ??
    ''
  );
}

function isDiscordInteractionInScope(interaction: DiscordInteraction, env: Env): boolean {
  const expectedChannelId = env.DISCORD_CHANNEL_ID?.trim();
  if (!expectedChannelId || interaction.channel_id?.trim() !== expectedChannelId) {
    return false;
  }

  const expectedGuildId = env.DISCORD_GUILD_ID?.trim();
  if (expectedGuildId && interaction.guild_id?.trim() !== expectedGuildId) {
    return false;
  }

  const allowedOperatorIds = splitCommaSeparatedIds(env.DISCORD_OPERATOR_USER_IDS);
  if (allowedOperatorIds.size > 0 && !allowedOperatorIds.has(getInteractionUserId(interaction))) {
    return false;
  }

  return true;
}

function discordScopeDeniedResponse(): Response {
  return Response.json({
    type: 4,
    data: {
      content: withDisclaimer('此 Discord 互動未在授權範圍內，已拒絕執行。'),
      flags: 64,
    } satisfies DiscordResponseData,
  });
}

function parseCandidateComponentAction(
  customId: string,
  selectedValues: string[] | undefined,
): CandidateComponentAction | null {
  const addMatch = customId.match(/^cand_add_(\d+)_([A-Z0-9]+)$/);
  if (addMatch) {
    return {
      kind: 'add',
      candidateId: parseInt(addMatch[1]!, 10),
      symbol: addMatch[2]!,
      customId,
      actionType: 'watchlist_add',
    };
  }

  const rejectMatch = customId.match(/^cand_reject_(\d+)_([A-Z0-9]+)$/);
  if (rejectMatch) {
    const reasonCode = selectedValues?.[0];
    if (!reasonCode || !CANDIDATE_REJECT_REASON_CODES.has(reasonCode)) {
      return null;
    }
    return {
      kind: 'reject',
      candidateId: parseInt(rejectMatch[1]!, 10),
      symbol: rejectMatch[2]!,
      customId,
      reasonCode,
      actionType: 'watchlist_ignore',
    };
  }

  const observeMatch = customId.match(/^cand_observe_(\d+)_([A-Z0-9]+)$/);
  if (observeMatch) {
    return {
      kind: 'observe',
      candidateId: parseInt(observeMatch[1]!, 10),
      symbol: observeMatch[2]!,
      customId,
      actionType: 'watchlist_observe',
    };
  }

  const removeMatch = customId.match(/^cand_remove_(\d+)_([A-Z0-9]+)_([a-z_]+)$/);
  if (removeMatch) {
    const reasonCode = removeMatch[3]!;
    if (!WATCHLIST_REMOVE_REASON_CODES.has(reasonCode)) {
      return null;
    }
    return {
      kind: 'remove',
      candidateId: parseInt(removeMatch[1]!, 10),
      symbol: removeMatch[2]!,
      customId,
      reasonCode,
      actionType: 'watchlist_remove',
    };
  }

  const watchlistRemoveMatch = customId.match(/^cand_remove_wl_([A-Z0-9]+)_([a-z_]+)$/);
  if (watchlistRemoveMatch) {
    const reasonCode = watchlistRemoveMatch[2]!;
    if (!WATCHLIST_REMOVE_REASON_CODES.has(reasonCode)) {
      return null;
    }
    return {
      kind: 'remove',
      candidateId: null,
      symbol: watchlistRemoveMatch[1]!,
      customId,
      reasonCode,
      actionType: 'watchlist_remove',
    };
  }

  const keepMatch = customId.match(/^cand_keep_(\d+)_([A-Z0-9]+)$/);
  if (keepMatch) {
    return {
      kind: 'keep',
      candidateId: parseInt(keepMatch[1]!, 10),
      symbol: keepMatch[2]!,
      customId,
      actionType: 'watchlist_keep',
    };
  }

  const watchlistKeepMatch = customId.match(/^cand_keep_wl_([A-Z0-9]+)$/);
  if (watchlistKeepMatch) {
    return {
      kind: 'keep',
      candidateId: null,
      symbol: watchlistKeepMatch[1]!,
      customId,
      actionType: 'watchlist_keep',
    };
  }

  if (
    /^cand_add_[A-Z0-9]+$/.test(customId) ||
    /^cand_reject_[A-Z0-9]+$/.test(customId) ||
    /^cand_remove_[A-Z0-9]+_[a-z_]+$/.test(customId) ||
    /^cand_keep_[A-Z0-9]+$/.test(customId)
  ) {
    console.warn(`[discord] rejected legacy candidate component custom_id=${customId}`);
  }

  return null;
}

async function loadButtonExpireHours(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT value FROM replacement_policy WHERE key = 'button_expire_hours'`)
    .first<{ value: string }>();
  return Number(row?.value ?? '24');
}

async function editDeferredInteractionMessage(
  applicationId: string,
  interactionToken: string,
  content: string,
): Promise<void> {
  await editDeferredInteractionData(
    applicationId,
    interactionToken,
    { content: withDisclaimer(content), components: [] },
  );
}

async function editDeferredInteractionData(
  applicationId: string,
  interactionToken: string,
  data: DiscordResponseData,
): Promise<void> {
  const response = await fetch(
    `https://discord.com/api/v10/webhooks/${applicationId}/${interactionToken}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        content: data.content,
        components: data.components ?? [],
      }),
    },
  );

  if (!response.ok) {
    throw new Error(`discord interaction followup failed: ${response.status}`);
  }
}

async function processAskCommandDeferred(
  env: Env,
  ctx: ExecutionContext,
  interaction: DiscordInteraction,
  userId: string,
  askMessage: string,
): Promise<void> {
  const applicationId = interaction.application_id;
  const interactionToken = interaction.token;
  if (!applicationId || !interactionToken) {
    throw new Error('missing interaction application_id/token');
  }

  try {
    const response = await handleAskCommand(env, ctx, userId, askMessage);
    await editDeferredInteractionData(applicationId, interactionToken, response);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    try {
      await editDeferredInteractionData(applicationId, interactionToken, {
        content: withDisclaimer(`❌ /ask 處理失敗：${errorMessage}`),
        components: [],
      });
    } catch (followupErr) {
      console.error('failed to edit Discord /ask interaction after error:', followupErr);
    }
    throw err;
  }
}

async function acquirePendingAction(
  db: D1Database,
  action: CandidateComponentAction,
  userId: string,
  expireHours: number,
): Promise<'acquired' | 'consumed' | 'pending'> {
  await db
    .prepare(
      `DELETE FROM pending_actions
       WHERE custom_id = ?
         AND consumed_at IS NULL
         AND unixepoch(expires_at) <= unixepoch('now')`,
    )
    .bind(action.customId)
    .run();

  const existing = await db
    .prepare(
      `SELECT consumed_at
       FROM pending_actions
       WHERE custom_id = ?`,
    )
    .bind(action.customId)
    .first<{ consumed_at: string | null }>();

  if (existing?.consumed_at) {
    return 'consumed';
  }
  if (existing) {
    return 'pending';
  }

  try {
    await db
      .prepare(
        `INSERT INTO pending_actions (
           custom_id,
           action_type,
           payload,
           user_id,
           expires_at
         ) VALUES (?, ?, ?, ?, datetime(CURRENT_TIMESTAMP, ?))`,
      )
      .bind(
        action.customId,
        action.actionType,
        JSON.stringify(action),
        userId,
        `+${expireHours} hours`,
      )
      .run();
    return 'acquired';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE')) {
      const row = await db
        .prepare(
          `SELECT consumed_at
           FROM pending_actions
           WHERE custom_id = ?`,
        )
        .bind(action.customId)
        .first<{ consumed_at: string | null }>();
      return row?.consumed_at ? 'consumed' : 'pending';
    }
    throw err;
  }
}

async function markPendingActionConsumed(
  db: D1Database,
  customId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE pending_actions
       SET consumed_at = CURRENT_TIMESTAMP
       WHERE custom_id = ?`,
    )
    .bind(customId)
    .run();
}

async function releasePendingAction(
  db: D1Database,
  customId: string,
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM pending_actions
       WHERE custom_id = ?
         AND consumed_at IS NULL`,
    )
    .bind(customId)
    .run();
}

async function findCandidateContext(
  db: D1Database,
  candidateId: number,
  symbol: string,
): Promise<CandidateContextRow | null> {
  return db
    .prepare(
      `SELECT
         c.id,
         c.symbol,
         u.name AS name,
         c.confidence,
         c.theme_tag AS themeTag
       FROM candidates c
       LEFT JOIN universe u ON u.symbol = c.symbol
       WHERE c.id = ?
         AND c.symbol = ?`,
    )
    .bind(candidateId, symbol)
    .first<CandidateContextRow>();
}

async function updateCandidateDecisionStatus(
  db: D1Database,
  candidateId: number | null,
  symbol: string,
  status: 'accepted' | 'rejected' | 'expired',
): Promise<number | null> {
  if (candidateId == null) {
    return null;
  }

  const row = await db
    .prepare(
      `SELECT id
       FROM candidates
       WHERE id = ?
         AND symbol = ?`,
    )
    .bind(candidateId, symbol)
    .first<{ id: number }>();

  if (!row) {
    return null;
  }

  await db
    .prepare(
      `UPDATE candidates
       SET status = ?,
           decided_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    )
    .bind(status, candidateId)
    .run();

  return candidateId;
}

async function markCandidateDigestActionConsumed(
  db: D1Database,
  customId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE candidate_digest_actions
          SET status = 'consumed',
              clicked_at = CURRENT_TIMESTAMP
        WHERE custom_id = ?`,
    )
    .bind(customId)
    .run();
}

async function maybeBlockRepeatedlyIgnoredCandidate(
  db: D1Database,
  symbol: string,
): Promise<void> {
  const policy = await db
    .prepare(`SELECT value FROM replacement_policy WHERE key = 'candidate_ignore_block_threshold'`)
    .first<{ value: string }>();
  const threshold = Number(policy?.value ?? '3');
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
         FROM decision_log
        WHERE symbol = ?
          AND action = 'ignore'`,
    )
    .bind(symbol)
    .first<{ cnt: number }>();
  if (Number(row?.cnt ?? 0) < threshold) {
    return;
  }

  await db
    .prepare(
      `INSERT INTO trial_candidates (
         symbol,
         status,
         reason_code,
         decided_at,
         updated_at
       ) VALUES (?, 'blocked', 'repeated_ignore', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT(symbol) DO UPDATE SET
         status = 'blocked',
         reason_code = 'repeated_ignore',
         decided_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(symbol)
    .run();
}

async function processCandidateAction(
  env: Env,
  ctx: ExecutionContext,
  action: CandidateComponentAction,
): Promise<string> {
  if (action.kind === 'add') {
    const candidate = await findCandidateContext(env.DB, action.candidateId, action.symbol);
    const name = candidate?.name ?? action.symbol;
    const existing = await env.DB
      .prepare('SELECT symbol FROM watchlist WHERE symbol = ?')
      .bind(action.symbol)
      .first<{ symbol: string }>();

    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO watchlist (
           symbol,
           name,
           is_pinned,
           confidence,
           theme_tag,
           added_reason_code,
           last_evidence_at
         ) VALUES (?, ?, 0, ?, ?, 'candidate_digest', CURRENT_TIMESTAMP)`,
      )
      .bind(
        action.symbol,
        name,
        candidate?.confidence ?? 0.5,
        candidate?.themeTag ?? null,
      )
      .run();

    const candidateId = await updateCandidateDecisionStatus(
      env.DB,
      action.candidateId,
      action.symbol,
      'accepted',
    );

    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, candidate_id, actor)
         VALUES (?, 'add', 'candidate_digest', ?, 'discord')`,
      )
      .bind(action.symbol, candidateId)
      .run();

    await env.DB
      .prepare(
        `UPDATE trial_candidates
            SET status = 'graduated',
                candidate_id = ?,
                reason_code = 'candidate_digest',
                decided_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP
          WHERE symbol = ?
            AND status = 'observed'`,
      )
      .bind(candidateId, action.symbol)
      .run();

    if (!existing) {
      ctx.waitUntil(
        runOnboardingAnalysis(env, action.symbol).catch((err: unknown) => {
          console.error(`[onboarding] ${action.symbol} failed:`, err);
        }),
      );
      return `✅ 已將 ${action.symbol} ${name} 加入追蹤清單，並已排入 onboarding 分析。`;
    }

    return `ℹ️ ${action.symbol} ${name} 已在追蹤清單中，本次建議已標記為採納。`;
  }

  if (action.kind === 'reject') {
    const candidate = await findCandidateContext(env.DB, action.candidateId, action.symbol);
    const name = candidate?.name ?? action.symbol;
    const candidateId = await updateCandidateDecisionStatus(
      env.DB,
      action.candidateId,
      action.symbol,
      'rejected',
    );

    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, candidate_id, actor)
         VALUES (?, 'ignore', ?, ?, 'discord')`,
      )
      .bind(action.symbol, action.reasonCode, candidateId)
      .run();
    await maybeBlockRepeatedlyIgnoredCandidate(env.DB, action.symbol);

    return `🚫 已忽略 ${action.symbol} ${name}，原因：${reasonCodeLabel(action.reasonCode)}。`;
  }

  if (action.kind === 'observe') {
    const candidate = await findCandidateContext(env.DB, action.candidateId, action.symbol);
    const name = candidate?.name ?? action.symbol;
    const candidateId = await updateCandidateDecisionStatus(
      env.DB,
      action.candidateId,
      action.symbol,
      'rejected',
    );
    const expireDaysRow = await env.DB
      .prepare(`SELECT value FROM replacement_policy WHERE key = 'trial_candidate_expire_days'`)
      .first<{ value: string }>();
    const expireDays = Number(expireDaysRow?.value ?? '7');

    await env.DB
      .prepare(
        `INSERT INTO trial_candidates (
           symbol,
           candidate_id,
           status,
           reason_code,
           expires_at,
           updated_at
         ) VALUES (?, ?, 'observed', 'candidate_digest', datetime('now', ?), CURRENT_TIMESTAMP)
         ON CONFLICT(symbol) DO UPDATE SET
           candidate_id = excluded.candidate_id,
           status = 'observed',
           reason_code = 'candidate_digest',
           expires_at = excluded.expires_at,
           decided_at = NULL,
           updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(action.symbol, candidateId, `+${expireDays} days`)
      .run();

    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, candidate_id, actor)
         VALUES (?, 'ignore', 'observe_first', ?, 'discord')`,
      )
      .bind(action.symbol, candidateId)
      .run();

    return `👀 已將 ${action.symbol} ${name} 放入 ${expireDays} 天觀察。`;
  }

  if (action.kind === 'remove') {
    const watchlistRow = await env.DB
      .prepare('SELECT name FROM watchlist WHERE symbol = ?')
      .bind(action.symbol)
      .first<WatchlistNameRow>();
    const name = watchlistRow?.name ?? action.symbol;

    await env.DB
      .prepare('DELETE FROM watchlist WHERE symbol = ?')
      .bind(action.symbol)
      .run();

    const candidateId = await updateCandidateDecisionStatus(
      env.DB,
      action.candidateId,
      action.symbol,
      'accepted',
    );

    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, candidate_id, actor)
         VALUES (?, 'remove', ?, ?, 'discord')`,
      )
      .bind(action.symbol, action.reasonCode, candidateId)
      .run();

    return `➖ 已將 ${action.symbol} ${name} 自追蹤清單移除。`;
  }

  const watchlistRow = await env.DB
    .prepare('SELECT name FROM watchlist WHERE symbol = ?')
    .bind(action.symbol)
    .first<WatchlistNameRow>();
  const name = watchlistRow?.name ?? action.symbol;
  const candidateId = await updateCandidateDecisionStatus(
    env.DB,
    action.candidateId,
    action.symbol,
    'rejected',
  );

  await env.DB
    .prepare(
      `UPDATE watchlist
       SET last_evidence_at = CURRENT_TIMESTAMP
       WHERE symbol = ?`,
    )
    .bind(action.symbol)
    .run();

  await env.DB
    .prepare(
      `INSERT INTO decision_log (symbol, action, reason_code, candidate_id, actor)
       VALUES (?, 'ignore', 'keep_current', ?, 'discord')`,
    )
    .bind(action.symbol, candidateId)
    .run();

  return `🔒 已保留 ${action.symbol} ${name}，並重置最新證據時間。`;
}

async function processCandidateComponentInteraction(
  env: Env,
  ctx: ExecutionContext,
  interaction: DiscordInteraction,
  action: CandidateComponentAction,
): Promise<void> {
  const applicationId = interaction.application_id;
  const interactionToken = interaction.token;
  if (!applicationId || !interactionToken) {
    throw new Error('missing interaction application_id/token');
  }

  const userId = interaction.member?.user?.id ?? interaction.user?.id ?? 'discord';
  const expireHours = await loadButtonExpireHours(env.DB);
  const acquireStatus = await acquirePendingAction(env.DB, action, userId, expireHours);
  if (acquireStatus === 'consumed') {
    await editDeferredInteractionMessage(
      applicationId,
      interactionToken,
      'ℹ️ 此按鈕已處理過，未再次執行。',
    );
    return;
  }
  if (acquireStatus === 'pending') {
    await editDeferredInteractionMessage(
      applicationId,
      interactionToken,
      'ℹ️ 此按鈕正在處理中，請稍後確認結果。',
    );
    return;
  }

  try {
    const message = await processCandidateAction(env, ctx, action);
    await markPendingActionConsumed(env.DB, action.customId);
    await markCandidateDigestActionConsumed(env.DB, action.customId);
    await editDeferredInteractionMessage(applicationId, interactionToken, message);
  } catch (err) {
    await releasePendingAction(env.DB, action.customId);
    const errorMessage = err instanceof Error ? err.message : String(err);
    try {
      await editDeferredInteractionMessage(
        applicationId,
        interactionToken,
        `❌ 操作失敗：${errorMessage}`,
      );
    } catch (followupErr) {
      console.error('failed to edit Discord interaction after error:', followupErr);
    }
    throw err;
  }
}

async function rejectCandidateComponentInteraction(
  interaction: DiscordInteraction,
  reason: string,
): Promise<void> {
  const applicationId = interaction.application_id;
  const interactionToken = interaction.token;
  if (!applicationId || !interactionToken) {
    console.error('missing interaction application_id/token for candidate rejection');
    return;
  }

  await editDeferredInteractionMessage(applicationId, interactionToken, reason);
}

function isCandidateComponentCustomId(customId: string): boolean {
  return customId.startsWith('cand_');
}

function parseNlPendingCustomId(
  customId: string,
): { action: 'confirm' | 'cancel'; pendingId: number } | null {
  const match = customId.match(/^nl_(confirm|cancel)_(\d+)$/);
  if (!match) {
    return null;
  }

  const pendingId = parseInt(match[2]!, 10);
  if (!Number.isInteger(pendingId) || pendingId < 1) {
    return null;
  }

  return {
    action: match[1] === 'confirm' ? 'confirm' : 'cancel',
    pendingId,
  };
}

async function processNlPendingInteraction(
  env: Env,
  ctx: ExecutionContext,
  interaction: DiscordInteraction,
  pendingAction: { action: 'confirm' | 'cancel'; pendingId: number },
): Promise<void> {
  const applicationId = interaction.application_id;
  const interactionToken = interaction.token;
  if (!applicationId || !interactionToken) {
    throw new Error('missing interaction application_id/token');
  }

  const userId = interaction.member?.user?.id ?? interaction.user?.id ?? 'discord';
  const content = pendingAction.action === 'confirm'
    ? await executePendingNlAction(env, ctx, pendingAction.pendingId, userId)
    : await cancelPendingNlAction(env, pendingAction.pendingId, userId);

  await editDeferredInteractionMessage(applicationId, interactionToken, content);
}

async function processPaperPendingInteraction(
  env: Env,
  interaction: DiscordInteraction,
  pendingAction: { action: 'confirm' | 'cancel'; pendingId: number },
): Promise<void> {
  const applicationId = interaction.application_id;
  const interactionToken = interaction.token;
  if (!applicationId || !interactionToken) {
    throw new Error('missing interaction application_id/token');
  }

  const userId = interaction.member?.user?.id ?? interaction.user?.id ?? 'discord';
  const response = pendingAction.action === 'confirm'
    ? await executePendingPaperAction(env, pendingAction.pendingId, userId)
    : await cancelPendingPaperAction(env, pendingAction.pendingId, userId);

  await editDeferredInteractionData(applicationId, interactionToken, response);
}

async function processButtonClick(
  db: D1Database,
  customId: string,
): Promise<void> {
  const rateParts = customId.match(/^rate_(\d+)_(\d+)$/);
  if (rateParts) {
    const recId = parseInt(rateParts[1]!, 10);
    const rating = parseInt(rateParts[2]!, 10);
    await db
      .prepare(
        `INSERT INTO feedback (recommendation_id, user_rating, action)
         VALUES (?, ?, ?)`,
      )
      .bind(recId, rating, 'rate')
      .run();
    return;
  }

  const simParts = customId.match(/^sim_(\d+)$/);
  if (simParts) {
    const recId = parseInt(simParts[1]!, 10);
    await db
      .prepare(
        `INSERT INTO feedback (recommendation_id, user_rating, action)
         VALUES (?, ?, ?)`,
      )
      .bind(recId, null, 'simulate')
      .run();
    return;
  }

  const rejectParts = customId.match(/^reject_(\d+)$/);
  if (rejectParts) {
    const recId = parseInt(rejectParts[1]!, 10);
    await db
      .prepare(
        `INSERT INTO feedback (recommendation_id, user_rating, action)
         VALUES (?, ?, ?)`,
      )
      .bind(recId, null, 'reject')
      .run();
    return;
  }

  if (customId === 'approve_weights_all') {
    const count = await approveWeightProposals(db);
    console.log(`[weight-review] approved ${count} proposals`);
    return;
  }

  if (customId === 'reject_weights_all') {
    const count = await rejectWeightProposals(db);
    console.log(`[weight-review] rejected ${count} proposals`);
  }
}

export async function handleInteraction(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { valid, body } = await verifyDiscordSignature(request, env.DISCORD_PUBLIC_KEY);
  if (!valid) {
    return new Response('invalid request signature', { status: 401 });
  }

  let interaction: DiscordInteraction;
  try {
    interaction = JSON.parse(body) as DiscordInteraction;
  } catch {
    return new Response('malformed json', { status: 400 });
  }

  if (interaction.type === 1) {
    return Response.json({ type: 1 });
  }

  if (!isDiscordInteractionInScope(interaction, env)) {
    return discordScopeDeniedResponse();
  }

  if (interaction.type === 2) {
    const commandName = interaction.data?.name;
    if (commandName === 'track') {
      const stockInput =
        interaction.data?.options?.find((option) => option.name === 'stock')?.value ?? '';
      const message = await processTrackCommand(env, ctx, String(stockInput));
      return Response.json({
        type: 4,
        data: { content: message },
      });
    }

    if (commandName === 'ask') {
      const userId = interaction.member?.user?.id ?? interaction.user?.id ?? 'discord';
      const askMessage =
        interaction.data?.options?.find((option) => option.name === 'message')?.value ?? '';
      ctx.waitUntil(processAskCommandDeferred(
        env,
        ctx,
        interaction,
        userId,
        String(askMessage),
      ));
      return Response.json({ type: 5 });
    }

    const userId = interaction.member?.user?.id ?? interaction.user?.id ?? 'discord';
    if (commandName === 'buy') {
      const response = await handleBuyCommand(env, userId, interaction.data?.options);
      return Response.json({ type: 4, data: response });
    }

    if (commandName === 'sell') {
      const response = await handleSellCommand(env, userId, interaction.data?.options);
      return Response.json({ type: 4, data: response });
    }

    if (commandName === 'position') {
      const response = await handlePositionCommand(env, userId, interaction.data?.options);
      return Response.json({ type: 4, data: response });
    }

    if (commandName === 'pnl') {
      const response = await handlePnlCommand(env, userId, interaction.data?.options);
      return Response.json({ type: 4, data: response });
    }

    if (commandName === 'liquidate') {
      const response = await handleLiquidateCommand(env, userId, interaction.data?.options);
      return Response.json({ type: 4, data: response });
    }

    if (commandName === 'reset-paper') {
      const response = await handleResetPaperCommand(env, userId);
      return Response.json({ type: 4, data: response });
    }

    return Response.json({
      type: 4,
      data: { content: withDisclaimer('未知指令。') },
    });
  }

  if (interaction.type === 3) {
    const customId = interaction.data?.custom_id;
    if (customId) {
      const candidateAction = parseCandidateComponentAction(
        customId,
        interaction.data?.values,
      );
      if (candidateAction) {
        ctx.waitUntil(processCandidateComponentInteraction(env, ctx, interaction, candidateAction));
      } else if (isCandidateComponentCustomId(customId)) {
        ctx.waitUntil(rejectCandidateComponentInteraction(
          interaction,
          '❌ 此按鈕來自舊版或無效的 candidate 訊息，已拒絕執行。請使用最新 digest。',
        ));
      } else {
        const pendingAction = parseNlPendingCustomId(customId);
        if (pendingAction) {
          ctx.waitUntil(processNlPendingInteraction(env, ctx, interaction, pendingAction));
        } else {
          const paperPendingAction = parsePaperPendingCustomId(customId);
          if (paperPendingAction) {
            ctx.waitUntil(processPaperPendingInteraction(env, interaction, paperPendingAction));
          } else {
            ctx.waitUntil(processButtonClick(env.DB, customId));
          }
        }
      }
    }

    return Response.json({ type: 6 });
  }

  return new Response('unknown interaction type', { status: 400 });
}

export {
  verifyDiscordSignature,
  processButtonClick,
  processTrackCommand,
  resolveSymbol,
  parseCandidateComponentAction,
  processCandidateAction,
  processCandidateComponentInteraction,
};
