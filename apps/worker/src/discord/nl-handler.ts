import type { Env } from '../env';
import {
  HAIKU_ROUTER_PROMPT_VERSION,
  type AllowedNlIntent,
  type HaikuRouterResult,
  parseNlIntent,
} from '../llm/haiku-router';
import { withDisclaimer } from './candidate-actions';
import {
  executePaperBuyFromNl,
  executePaperLiquidateFromNl,
  executePaperSellFromNl,
  renderPaperPnlFromNl,
  renderPaperPositionsFromNl,
} from './paper-trading';
import { validateNlIntent, type NlIntent } from './nl-validator';
import { addToWatchlist, removeFromWatchlist, resolveSymbol } from './watchlist-actions';

interface UniverseRow {
  symbol: string;
  name: string;
}

interface PendingActionRow {
  id: number;
  action_type: string;
  payload: string;
  user_id: string;
  expires_at: string;
  consumed_at: string | null;
}

interface NlPendingPayload {
  logId: number;
  intent: AllowedNlIntent;
  args: Record<string, unknown>;
}

interface DiscordButtonComponent {
  type: 2;
  style: number;
  label: string;
  custom_id: string;
}

interface DiscordActionRow {
  type: 1;
  components: DiscordButtonComponent[];
}

type HandleAskResult = {
  content: string;
  components?: DiscordActionRow[];
};

type DispatchResult = {
  content: string;
  executed: boolean;
};

const ASK_FALLBACK_MESSAGE = '沒聽懂，請打 slash 例如 /track 2330';
const CONFIRM_REQUIRED_INTENTS = new Set<AllowedNlIntent>([
  'untrack',
  'paper_buy',
  'paper_sell',
  'liquidate',
]);
const DIRECT_EXECUTION_INTENTS = new Set<AllowedNlIntent>(['track', 'position', 'pnl']);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getLogIdFromRunResult(result: Awaited<ReturnType<D1PreparedStatement['run']>>): number {
  const logId = Number(result.meta.last_row_id ?? 0);
  if (!Number.isInteger(logId) || logId < 1) {
    throw new Error('failed to obtain inserted row id');
  }
  return logId;
}

function buildActionLabel(intent: AllowedNlIntent): string {
  switch (intent) {
    case 'track':
      return '關注';
    case 'untrack':
      return '取消關注';
    case 'paper_buy':
      return '模擬買進';
    case 'paper_sell':
      return '模擬賣出';
    case 'position':
      return '查詢部位';
    case 'pnl':
      return '查詢損益';
    case 'liquidate':
      return '全部出清';
    case 'unknown':
      return '未知動作';
  }
}

function formatPrice(price: number): string {
  return Number.isInteger(price) ? `${price}` : `${price}`;
}

function describeIntent(intent: AllowedNlIntent, args: Record<string, unknown>): string {
  const symbol = typeof args.symbol === 'string' ? args.symbol : null;
  const symbolName = typeof args.symbol_name === 'string' ? args.symbol_name : null;
  const qty = typeof args.qty === 'number' ? args.qty : null;
  const price = typeof args.price === 'number' ? args.price : null;

  const symbolPart = symbol && symbolName ? `${symbol} ${symbolName}` : symbol ?? symbolName ?? '';

  switch (intent) {
    case 'track':
    case 'untrack':
      return symbolPart || '未指定標的';
    case 'paper_buy':
    case 'paper_sell':
      return [
        symbolPart || '未指定標的',
        qty ? `${qty} 股` : '',
        price ? `價格 ${formatPrice(price)}` : '',
      ].filter(Boolean).join(' ');
    case 'position':
      return symbolPart || '全部持倉';
    case 'pnl':
      return '今日/目前損益';
    case 'liquidate':
      return symbolPart || '全部持倉';
    case 'unknown':
      return '未知動作';
  }
}

function buildConfirmComponents(pendingId: number): DiscordActionRow[] {
  return [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 3,
          label: '✅ 確認',
          custom_id: `nl_confirm_${pendingId}`,
        },
        {
          type: 2,
          style: 4,
          label: '❌ 取消',
          custom_id: `nl_cancel_${pendingId}`,
        },
      ],
    },
  ];
}

function buildConfirmMessage(parsed: NlIntent): string {
  const label = buildActionLabel(parsed.intent as AllowedNlIntent);
  const detail = describeIntent(parsed.intent as AllowedNlIntent, parsed.args);
  return `將執行【${label}】${detail}，請確認。`;
}

async function insertNlIntentLog(
  db: D1Database,
  userId: string,
  rawMessage: string,
): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO nl_intent_log (user_id, raw_message)
       VALUES (?, ?)`,
    )
    .bind(userId, rawMessage)
    .run();

  return getLogIdFromRunResult(result);
}

async function updateNlIntentLog(
  db: D1Database,
  logId: number,
  routerResult: HaikuRouterResult,
  validationError: string | null,
  outcomeReason: string | null = null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE nl_intent_log
       SET parsed_intent = ?,
           parsed_args = ?,
           haiku_prompt_version = ?,
           confidence = ?,
           validation_error = ?,
           outcome_reason = COALESCE(?, outcome_reason)
       WHERE id = ?`,
    )
    .bind(
      routerResult.intent,
      JSON.stringify(routerResult.args),
      HAIKU_ROUTER_PROMPT_VERSION,
      routerResult.confidence,
      validationError,
      outcomeReason,
      logId,
    )
    .run();
}

async function setNlIntentLogError(
  db: D1Database,
  logId: number,
  error: string,
  outcomeReason = 'router_error',
): Promise<void> {
  await db
    .prepare(
      `UPDATE nl_intent_log
       SET haiku_prompt_version = ?,
           validation_error = ?,
           outcome_reason = ?,
           completed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    )
    .bind(HAIKU_ROUTER_PROMPT_VERSION, error, outcomeReason, logId)
    .run();
}

async function markNlIntentExecuted(
  db: D1Database,
  logId: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE nl_intent_log
       SET executed = 1,
           outcome_reason = 'executed',
           completed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    )
    .bind(logId)
    .run();
}

async function markNlIntentOutcome(
  db: D1Database,
  logId: number,
  outcomeReason: string,
  completed: boolean,
): Promise<void> {
  await db
    .prepare(
      `UPDATE nl_intent_log
          SET outcome_reason = ?,
              completed_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE completed_at END
        WHERE id = ?`,
    )
    .bind(outcomeReason, completed ? 1 : 0, logId)
    .run();
}

async function loadButtonExpireHours(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT value FROM replacement_policy WHERE key = 'button_expire_hours'`)
    .first<{ value: string }>();
  return Number(row?.value ?? '24');
}

async function ensureUniverseSymbol(
  env: Env,
  parsed: NlIntent,
): Promise<{ ok: true; data: NlIntent } | { ok: false; error: string }> {
  const args = { ...parsed.args };
  const symbol = typeof args.symbol === 'string' ? args.symbol : null;
  const symbolName = typeof args.symbol_name === 'string' ? args.symbol_name : null;

  if (symbol) {
    const universeRow = await env.DB
      .prepare('SELECT symbol, name FROM universe WHERE symbol = ? AND is_active = 1')
      .bind(symbol)
      .first<UniverseRow>();
    if (!universeRow) {
      return { ok: false, error: `symbol ${symbol} not found in universe` };
    }
    args.symbol = universeRow.symbol;
    args.symbol_name = universeRow.name;
    return { ok: true, data: { ...parsed, args } };
  }

  if (symbolName) {
    const resolved = await resolveSymbol(env.DB, symbolName);
    if (!resolved) {
      return { ok: false, error: `symbol_name ${symbolName} not found in universe` };
    }
    args.symbol = resolved.symbol;
    args.symbol_name = resolved.name;
    return { ok: true, data: { ...parsed, args } };
  }

  return { ok: true, data: parsed };
}

async function createPendingNlAction(
  env: Env,
  userId: string,
  payload: NlPendingPayload,
): Promise<number> {
  const expireHours = await loadButtonExpireHours(env.DB);
  const customId = `nl_pending_${payload.logId}_${crypto.randomUUID()}`;
  const result = await env.DB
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
      customId,
      payload.intent,
      JSON.stringify(payload),
      userId,
      `+${expireHours} hours`,
    )
    .run();

  return getLogIdFromRunResult(result);
}

async function dispatchNlIntent(
  env: Env,
  ctx: ExecutionContext,
  userId: string,
  parsed: NlIntent,
): Promise<DispatchResult> {
  const intent = parsed.intent as AllowedNlIntent;
  const symbol = typeof parsed.args.symbol === 'string'
    ? parsed.args.symbol
    : typeof parsed.args.symbol_name === 'string'
      ? parsed.args.symbol_name
      : '';

  switch (intent) {
    case 'track':
      return {
        content: await addToWatchlist(env, ctx, symbol, 'nl_relay'),
        executed: true,
      };
    case 'untrack':
      return {
        content: await removeFromWatchlist(env, symbol, 'nl_relay'),
        executed: true,
      };
    case 'paper_buy':
      return {
        content: await executePaperBuyFromNl(
          env,
          userId,
          parsed.args,
        ),
        executed: true,
      };
    case 'paper_sell':
      return {
        content: await executePaperSellFromNl(
          env,
          userId,
          parsed.args,
        ),
        executed: true,
      };
    case 'position':
      return {
        content: await renderPaperPositionsFromNl(
          env,
          userId,
          parsed.args,
        ),
        executed: true,
      };
    case 'pnl':
      return {
        content: await renderPaperPnlFromNl(
          env,
          userId,
        ),
        executed: true,
      };
    case 'liquidate':
      return {
        content: await executePaperLiquidateFromNl(
          env,
          userId,
          parsed.args,
        ),
        executed: true,
      };
    case 'unknown':
      return {
        content: ASK_FALLBACK_MESSAGE,
        executed: false,
      };
  }
}

function parsePendingPayload(payload: string): NlPendingPayload {
  const parsed = JSON.parse(payload) as unknown;
  if (!isObjectRecord(parsed)) {
    throw new Error('pending payload must be an object');
  }
  if (
    typeof parsed.logId !== 'number' ||
    !Number.isInteger(parsed.logId) ||
    parsed.logId < 1
  ) {
    throw new Error('pending payload logId is invalid');
  }
  if (
    typeof parsed.intent !== 'string' ||
    !DIRECT_EXECUTION_INTENTS.has(parsed.intent as AllowedNlIntent) &&
    !CONFIRM_REQUIRED_INTENTS.has(parsed.intent as AllowedNlIntent)
  ) {
    throw new Error('pending payload intent is invalid');
  }
  if (!isObjectRecord(parsed.args)) {
    throw new Error('pending payload args are invalid');
  }

  return {
    logId: parsed.logId,
    intent: parsed.intent as AllowedNlIntent,
    args: parsed.args,
  };
}

async function loadPendingAction(
  db: D1Database,
  pendingId: number,
): Promise<PendingActionRow | null> {
  return db
    .prepare(
      `SELECT id, action_type, payload, user_id, expires_at, consumed_at
       FROM pending_actions
       WHERE id = ?`,
    )
    .bind(pendingId)
    .first<PendingActionRow>();
}

async function consumePendingAction(
  db: D1Database,
  pendingId: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE pending_actions
       SET consumed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    )
    .bind(pendingId)
    .run();
}

function isPendingExpired(expiresAt: string): boolean {
  return Date.parse(expiresAt) <= Date.now();
}

async function checkPendingOwnership(
  env: Env,
  pendingId: number,
  userId: string,
): Promise<{ ok: true; row: PendingActionRow } | { ok: false; message: string }> {
  const row = await loadPendingAction(env.DB, pendingId);
  if (!row) {
    return { ok: false, message: '這個確認已不存在，請重新輸入 /ask。' };
  }
  if (row.user_id !== userId) {
    return { ok: false, message: '這不是你的待確認指令。' };
  }
  if (row.consumed_at) {
    return { ok: false, message: '這個確認已經處理過了。' };
  }
  if (isPendingExpired(row.expires_at)) {
    await consumePendingAction(env.DB, pendingId);
    return { ok: false, message: '這個確認已過期，請重新輸入 /ask。' };
  }
  return { ok: true, row };
}

export async function handleAskCommand(
  env: Env,
  ctx: ExecutionContext,
  userId: string,
  message: string,
): Promise<HandleAskResult> {
  const rawMessage = message.trim();
  if (!rawMessage) {
    return { content: withDisclaimer('請輸入訊息，例如：`/ask 幫我關注 2330`') };
  }

  const logId = await insertNlIntentLog(env.DB, userId, rawMessage);

  let routerResult: HaikuRouterResult;
  try {
    routerResult = await parseNlIntent(env, rawMessage, userId);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await setNlIntentLogError(env.DB, logId, `router_error: ${errorMessage}`);
    return { content: withDisclaimer(ASK_FALLBACK_MESSAGE) };
  }

  const validation = validateNlIntent(routerResult);
  if (!validation.ok) {
    await updateNlIntentLog(env.DB, logId, routerResult, validation.error, 'validation_error');
    await markNlIntentOutcome(env.DB, logId, 'validation_error', true);
    return { content: withDisclaimer(ASK_FALLBACK_MESSAGE) };
  }

  const enriched = await ensureUniverseSymbol(env, validation.data);
  if (!enriched.ok) {
    await updateNlIntentLog(
      env.DB,
      logId,
      routerResult,
      enriched.error,
      'symbol_resolution_failure',
    );
    await markNlIntentOutcome(env.DB, logId, 'symbol_resolution_failure', true);
    return { content: withDisclaimer(ASK_FALLBACK_MESSAGE) };
  }

  await updateNlIntentLog(env.DB, logId, routerResult, null);

  const parsed = enriched.data;
  const intent = parsed.intent as AllowedNlIntent;
  if (intent === 'unknown') {
    await markNlIntentOutcome(env.DB, logId, 'unsupported_intent', true);
    return { content: withDisclaimer(ASK_FALLBACK_MESSAGE) };
  }

  if (parsed.confidence < 0.7) {
    await markNlIntentOutcome(env.DB, logId, 'low_confidence', true);
    return { content: withDisclaimer(ASK_FALLBACK_MESSAGE) };
  }

  if (parsed.confidence < 0.85 || CONFIRM_REQUIRED_INTENTS.has(intent)) {
    const pendingId = await createPendingNlAction(env, userId, {
      logId,
      intent,
      args: parsed.args,
    });
    await markNlIntentOutcome(env.DB, logId, 'pending_confirmation', false);

    return {
      content: withDisclaimer(buildConfirmMessage(parsed)),
      components: buildConfirmComponents(pendingId),
    };
  }

  if (DIRECT_EXECUTION_INTENTS.has(intent)) {
    const dispatched = await dispatchNlIntent(env, ctx, userId, parsed);
    if (dispatched.executed) {
      await markNlIntentExecuted(env.DB, logId);
    }
    return { content: withDisclaimer(dispatched.content) };
  }

  return { content: withDisclaimer(ASK_FALLBACK_MESSAGE) };
}

export async function executePendingNlAction(
  env: Env,
  ctx: ExecutionContext,
  pendingId: number,
  userId: string,
): Promise<string> {
  const ownership = await checkPendingOwnership(env, pendingId, userId);
  if (!ownership.ok) {
    return ownership.message;
  }

  const payload = parsePendingPayload(ownership.row.payload);
  const validation = validateNlIntent({
    intent: payload.intent,
    args: payload.args,
    confidence: 1,
  });
  if (!validation.ok) {
    await consumePendingAction(env.DB, pendingId);
    await setNlIntentLogError(
      env.DB,
      payload.logId,
      `pending_validation_error: ${validation.error}`,
      'validation_error',
    );
    return ASK_FALLBACK_MESSAGE;
  }

  const enriched = await ensureUniverseSymbol(env, validation.data);
  if (!enriched.ok) {
    await consumePendingAction(env.DB, pendingId);
    await setNlIntentLogError(
      env.DB,
      payload.logId,
      `pending_validation_error: ${enriched.error}`,
      'symbol_resolution_failure',
    );
    return ASK_FALLBACK_MESSAGE;
  }

  const dispatched = await dispatchNlIntent(env, ctx, userId, enriched.data);
  await consumePendingAction(env.DB, pendingId);
  if (dispatched.executed) {
    await markNlIntentExecuted(env.DB, payload.logId);
  } else {
    await markNlIntentOutcome(env.DB, payload.logId, 'not_executed', true);
  }
  return dispatched.content;
}

export async function cancelPendingNlAction(
  env: Env,
  pendingId: number,
  userId: string,
): Promise<string> {
  const ownership = await checkPendingOwnership(env, pendingId, userId);
  if (!ownership.ok) {
    return ownership.message;
  }

  await consumePendingAction(env.DB, pendingId);
  const payload = parsePendingPayload(ownership.row.payload);
  await markNlIntentOutcome(env.DB, payload.logId, 'cancelled', true);
  return '已取消。';
}
