import type { Env } from '../env';
import {
  executePaperBuy,
  executePaperSell,
  getAccountSummary,
  getPositions,
  type BuyRequest,
  type PaperPositionRow,
  type SellRequest,
} from '../lib/paper-account';
import { calcFee, loadFeeContext } from '../lib/tw-fee';
import { withDisclaimer } from './candidate-actions';
import { resolveSymbol } from './watchlist-actions';

export interface CommandOption {
  name: string;
  value: string | number;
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

interface PendingActionRow {
  id: number;
  action_type: string;
  payload: string;
  user_id: string;
  expires_at: string;
  consumed_at: string | null;
}

interface LatestPriceRow {
  close: number | null;
  date: string;
}

interface ResolvedLatestPriceRow {
  close: number;
  date: string;
}

interface RealizedPnlRow {
  realized_pnl: number | null;
  executed_at: string;
}

interface PaperPendingOrder {
  symbol: string;
  name: string;
  qty: number;
  price: number;
  source: string;
  note?: string;
}

type PendingPaperPayload =
  | {
      kind: 'buy';
      request: BuyRequest;
      symbolName: string;
      quoteDate: string;
    }
  | {
      kind: 'sell';
      request: SellRequest;
      symbolName: string;
      quoteDate: string;
    }
  | {
      kind: 'liquidate';
      userId: string;
      orders: PaperPendingOrder[];
      quoteDate: string;
    }
  | {
      kind: 'reset_request';
      userId: string;
    }
  | {
      kind: 'reset_final';
      userId: string;
    };

type PaperActionResult = {
  content: string;
  components?: DiscordActionRow[];
};

type PaperCommandKind = 'trade' | 'query' | 'reset';
type PaperCommandStatus = 'pending' | 'completed' | 'validation_error' | 'error';

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatMoney(value: number): string {
  return new Intl.NumberFormat('zh-TW', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(roundTo2(value));
}

function formatPercent(value: number): string {
  return `${roundTo2(value * 100)}%`;
}

function normalizeUserId(userId?: string): string {
  return userId?.trim() || 'owner';
}

async function logPaperCommand(
  env: Env,
  input: {
    commandName: string;
    kind: PaperCommandKind;
    status: PaperCommandStatus;
    userId: string;
    symbol?: string | null;
    source?: string;
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO paper_command_log (
       command_name,
       kind,
       source,
       status,
       user_id,
       symbol
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      input.commandName,
      input.kind,
      input.source ?? 'slash',
      input.status,
      normalizeUserId(input.userId),
      input.symbol ?? null,
    )
    .run();
}

function getStringOption(options: CommandOption[] | undefined, name: string): string | undefined {
  const value = options?.find((option) => option.name === name)?.value;
  return typeof value === 'string' ? value : undefined;
}

function getNumberOption(options: CommandOption[] | undefined, name: string): number | undefined {
  const value = options?.find((option) => option.name === name)?.value;
  return typeof value === 'number' ? value : undefined;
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
          custom_id: `paper_confirm_${pendingId}`,
        },
        {
          type: 2,
          style: 4,
          label: '❌ 取消',
          custom_id: `paper_cancel_${pendingId}`,
        },
      ],
    },
  ];
}

function toTaipeiDateKey(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  return new Date(date.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function getPeriodBoundary(period: 'today' | 'week' | 'month' | 'all'): Date | null {
  if (period === 'all') {
    return null;
  }

  const localNow = new Date(Date.now() + TAIPEI_OFFSET_MS);
  const year = localNow.getUTCFullYear();
  const month = localNow.getUTCMonth();
  const day = localNow.getUTCDate();

  let localMidnightMs = Date.UTC(year, month, day);
  if (period === 'week') {
    const weekday = localNow.getUTCDay();
    const offsetDays = weekday === 0 ? 6 : weekday - 1;
    localMidnightMs -= offsetDays * 24 * 60 * 60 * 1000;
  } else if (period === 'month') {
    localMidnightMs = Date.UTC(year, month, 1);
  }

  return new Date(localMidnightMs - TAIPEI_OFFSET_MS);
}

function holdingDays(openedAt: string): number {
  const diffMs = Date.now() - new Date(openedAt).getTime();
  return Math.max(0, Math.floor(diffMs / (24 * 60 * 60 * 1000)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePendingPaperPayload(payload: string): PendingPaperPayload {
  const parsed = JSON.parse(payload) as unknown;
  if (!isRecord(parsed) || typeof parsed.kind !== 'string') {
    throw new Error('pending paper payload is invalid');
  }

  if (parsed.kind === 'buy') {
    if (
      !isRecord(parsed.request) ||
      typeof parsed.symbolName !== 'string' ||
      typeof parsed.quoteDate !== 'string'
    ) {
      throw new Error('pending paper buy payload is invalid');
    }
    return parsed as PendingPaperPayload;
  }

  if (parsed.kind === 'sell') {
    if (
      !isRecord(parsed.request) ||
      typeof parsed.symbolName !== 'string' ||
      typeof parsed.quoteDate !== 'string'
    ) {
      throw new Error('pending paper sell payload is invalid');
    }
    return parsed as PendingPaperPayload;
  }

  if (parsed.kind === 'liquidate') {
    if (
      typeof parsed.userId !== 'string' ||
      typeof parsed.quoteDate !== 'string' ||
      !Array.isArray(parsed.orders)
    ) {
      throw new Error('pending paper liquidate payload is invalid');
    }
    return parsed as PendingPaperPayload;
  }

  if (parsed.kind === 'reset_request' || parsed.kind === 'reset_final') {
    if (typeof parsed.userId !== 'string') {
      throw new Error('pending paper reset payload is invalid');
    }
    return parsed as PendingPaperPayload;
  }

  throw new Error('pending paper payload kind is invalid');
}

function parsePeriod(value: string | undefined): 'today' | 'week' | 'month' | 'all' {
  if (value === 'week' || value === 'month' || value === 'all') {
    return value;
  }
  return 'today';
}

async function loadButtonExpireHours(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT value FROM replacement_policy WHERE key = 'button_expire_hours'`)
    .first<{ value: string }>();
  return Number(row?.value ?? '24');
}

async function loadLatestPriceOrThrow(
  db: D1Database,
  symbol: string,
): Promise<ResolvedLatestPriceRow> {
  const row = await db
    .prepare(
      `SELECT close, date
       FROM price_daily
       WHERE symbol = ?
       ORDER BY date DESC
       LIMIT 1`,
    )
    .bind(symbol)
    .first<LatestPriceRow>();

  if (!row?.close) {
    throw new Error(`${symbol} 缺少可用價格`);
  }

  return {
    close: row.close,
    date: row.date,
  };
}

async function createPendingPaperAction(
  env: Env,
  userId: string,
  actionType: 'paper_buy' | 'paper_sell' | 'liquidate' | 'reset_paper',
  payload: PendingPaperPayload,
): Promise<number> {
  const expireHours = await loadButtonExpireHours(env.DB);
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
      `paper_pending_${crypto.randomUUID()}`,
      actionType,
      JSON.stringify(payload),
      userId,
      `+${expireHours} hours`,
    )
    .run();

  const pendingId = Number(result.meta.last_row_id ?? 0);
  if (!Number.isInteger(pendingId) || pendingId < 1) {
    throw new Error('failed to create paper pending action');
  }
  return pendingId;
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
    return { ok: false, message: '這個模擬交易確認已不存在，請重新下單。' };
  }
  if (row.user_id !== userId) {
    return { ok: false, message: '這不是你的模擬交易確認。' };
  }
  if (row.consumed_at) {
    return { ok: false, message: '這個模擬交易確認已處理過。' };
  }
  if (isPendingExpired(row.expires_at)) {
    await consumePendingAction(env.DB, pendingId);
    return { ok: false, message: '這個模擬交易確認已過期，請重新下單。' };
  }

  return { ok: true, row };
}

async function buildQuotedBuyRequest(
  env: Env,
  userId: string,
  symbolInput: string,
  qty: number,
  price?: number,
  stopLossPct?: number,
  takeProfitPct?: number,
  source = 'slash',
): Promise<{
  request: BuyRequest;
  symbol: string;
  name: string;
  quoteDate: string;
  fee: number;
  totalCost: number;
}> {
  const resolved = await resolveSymbol(env.DB, symbolInput);
  if (!resolved) {
    throw new Error(`找不到「${symbolInput}」對應的股票`);
  }

  const latest = await loadLatestPriceOrThrow(env.DB, resolved.symbol);
  const feeContext = await loadFeeContext(env.DB);
  const quotedPrice = price == null
    ? roundTo2(latest.close * (1 + feeContext.slippageBps / 10_000))
    : price;
  const securityRow = await env.DB
    .prepare(
      `SELECT security_type
       FROM universe
       WHERE symbol = ?`,
    )
    .bind(resolved.symbol)
    .first<{ security_type: 'stock' | 'etf' | 'etn' | 'index' }>();

  if (!securityRow) {
    throw new Error(`${resolved.symbol} 缺少商品類型`);
  }

  const feeCalc = calcFee(
    {
      side: 'buy',
      qty,
      price: quotedPrice,
      securityType: securityRow.security_type,
    },
    feeContext,
  );

  return {
    request: {
      userId,
      symbol: resolved.symbol,
      qty,
      price: quotedPrice,
      stopLossPct,
      takeProfitPct,
      source,
    },
    symbol: resolved.symbol,
    name: resolved.name,
    quoteDate: latest.date,
    fee: feeCalc.fee,
    totalCost: feeCalc.total,
  };
}

async function buildQuotedSellRequest(
  env: Env,
  userId: string,
  symbolInput: string,
  qty: number,
  price?: number,
  source = 'slash',
  note?: string,
): Promise<{
  request: SellRequest;
  symbol: string;
  name: string;
  quoteDate: string;
  fee: number;
  tax: number;
  netProceeds: number;
}> {
  const resolved = await resolveSymbol(env.DB, symbolInput);
  if (!resolved) {
    throw new Error(`找不到「${symbolInput}」對應的股票`);
  }

  const latest = await loadLatestPriceOrThrow(env.DB, resolved.symbol);
  const feeContext = await loadFeeContext(env.DB);
  const quotedPrice = price == null
    ? roundTo2(latest.close * (1 - feeContext.slippageBps / 10_000))
    : price;
  const securityRow = await env.DB
    .prepare(
      `SELECT security_type
       FROM universe
       WHERE symbol = ?`,
    )
    .bind(resolved.symbol)
    .first<{ security_type: 'stock' | 'etf' | 'etn' | 'index' }>();

  if (!securityRow) {
    throw new Error(`${resolved.symbol} 缺少商品類型`);
  }

  const feeCalc = calcFee(
    {
      side: 'sell',
      qty,
      price: quotedPrice,
      securityType: securityRow.security_type,
    },
    feeContext,
  );

  return {
    request: {
      userId,
      symbol: resolved.symbol,
      qty,
      price: quotedPrice,
      source,
      note,
    },
    symbol: resolved.symbol,
    name: resolved.name,
    quoteDate: latest.date,
    fee: feeCalc.fee,
    tax: feeCalc.tax,
    netProceeds: feeCalc.total,
  };
}

function formatBuyPreview(
  symbol: string,
  name: string,
  qty: number,
  price: number,
  fee: number,
  totalCost: number,
  quoteDate: string,
  stopLossPct?: number,
  takeProfitPct?: number,
): string {
  const lines = [
    `🔵 模擬買進確認`,
    `${symbol} ${name}`,
    `股數：${qty}`,
    `成交價：${formatMoney(price)}`,
    `手續費：${formatMoney(fee)}`,
    `扣款合計：${formatMoney(totalCost)}`,
    `報價日期：${quoteDate}`,
  ];

  if (stopLossPct != null) {
    lines.push(`停損：${formatPercent(stopLossPct)}`);
  }
  if (takeProfitPct != null) {
    lines.push(`停利：${formatPercent(takeProfitPct)}`);
  }

  lines.push('請確認是否送出此筆模擬買進。');
  return lines.join('\n');
}

function formatSellPreview(
  symbol: string,
  name: string,
  qty: number,
  price: number,
  fee: number,
  tax: number,
  netProceeds: number,
  quoteDate: string,
): string {
  return [
    `🔵 模擬賣出確認`,
    `${symbol} ${name}`,
    `股數：${qty}`,
    `成交價：${formatMoney(price)}`,
    `手續費：${formatMoney(fee)}`,
    `證交稅（預估）：${formatMoney(tax)}`,
    `入帳金額（預估）：${formatMoney(netProceeds)}`,
    `報價日期：${quoteDate}`,
    '請確認是否送出此筆模擬賣出。',
  ].join('\n');
}

function formatPositionList(summary: Awaited<ReturnType<typeof getAccountSummary>>): string {
  if (summary.positions.length === 0) {
    return [
      '📭 目前沒有模擬持倉。',
      `現金：${formatMoney(summary.cash)}`,
      `總資產：${formatMoney(summary.equity)}`,
    ].join('\n');
  }

  const lines = [
    `💼 模擬持倉總覽`,
    `現金：${formatMoney(summary.cash)}`,
    `總資產：${formatMoney(summary.equity)}`,
    `未實現損益：${formatMoney(summary.unrealizedPnl)}`,
    `累計已實現：${formatMoney(summary.realizedPnlTotal)}`,
    '',
  ];

  for (const position of summary.positions) {
    lines.push(
      `${position.symbol} ${position.name ?? ''}`.trim(),
      `持股 ${position.qty} 股｜均價 ${formatMoney(position.avg_cost)}｜現價 ${formatMoney(position.latest_price ?? 0)}｜未實現 ${formatMoney(position.unrealized_pnl ?? 0)}`,
      '',
    );
  }

  return lines.join('\n').trimEnd();
}

function formatSinglePosition(position: PaperPositionRow): string {
  return [
    `📌 ${position.symbol} ${position.name ?? ''}`.trim(),
    `持股：${position.qty} 股`,
    `均價：${formatMoney(position.avg_cost)}`,
    `現價：${formatMoney(position.latest_price ?? 0)}`,
    `市值：${formatMoney(position.market_value ?? 0)}`,
    `未實現損益：${formatMoney(position.unrealized_pnl ?? 0)}`,
    `停損：${position.stop_loss_pct == null ? '—' : formatPercent(position.stop_loss_pct)}`,
    `停利：${position.take_profit_pct == null ? '—' : formatPercent(position.take_profit_pct)}`,
    `開倉時間：${position.opened_at}`,
    `持有天數：${holdingDays(position.opened_at)} 天`,
  ].join('\n');
}

async function renderPnlMessage(
  env: Env,
  userId: string,
  period: 'today' | 'week' | 'month' | 'all',
): Promise<string> {
  const realizedRows = await env.DB
    .prepare(
      `SELECT realized_pnl, executed_at
       FROM paper_transactions
       WHERE user_id = ?
         AND side = 'sell'
         AND realized_pnl IS NOT NULL
       ORDER BY executed_at DESC`,
    )
    .bind(userId)
    .all<RealizedPnlRow>();

  const boundary = getPeriodBoundary(period);
  const realizedPnl = roundTo2(
    realizedRows.results
      .filter((row) => boundary == null || new Date(row.executed_at) >= boundary)
      .reduce((sum, row) => sum + (row.realized_pnl ?? 0), 0),
  );
  const summary = await getAccountSummary(env, userId);

  return [
    `📈 模擬損益 (${period})`,
    `已實現損益：${formatMoney(realizedPnl)}`,
    `當前未實現：${formatMoney(summary.unrealizedPnl)}`,
    `累計已實現：${formatMoney(summary.realizedPnlTotal)}`,
    `總資產：${formatMoney(summary.equity)}`,
    `現金：${formatMoney(summary.cash)}`,
  ].join('\n');
}

async function executePendingPaperPayload(
  env: Env,
  payload: PendingPaperPayload,
): Promise<PaperActionResult> {
  if (payload.kind === 'buy') {
    const result = await executePaperBuy(env, payload.request);
    if (!result.ok) {
      throw new Error(result.error ?? 'paper buy failed');
    }

    return { content: [
      `✅ 已模擬買進 ${payload.request.symbol} ${payload.symbolName}`,
      `成交股數：${payload.request.qty}`,
      `成交價：${formatMoney(payload.request.price)}`,
      `扣款後現金：${formatMoney(result.cashAfter)}`,
      `持倉：${result.positionAfter.qty} 股｜均價 ${formatMoney(result.positionAfter.avg_cost)}`,
    ].join('\n') };
  }

  if (payload.kind === 'sell') {
    const result = await executePaperSell(env, payload.request);
    if (!result.ok) {
      throw new Error(result.error ?? 'paper sell failed');
    }

    return { content: [
      `✅ 已模擬賣出 ${payload.request.symbol} ${payload.symbolName}`,
      `成交股數：${payload.request.qty}`,
      `成交價：${formatMoney(payload.request.price)}`,
      `已實現損益：${formatMoney(result.realizedPnl)}`,
      `賣出後現金：${formatMoney(result.cashAfter)}`,
      result.positionAfter
        ? `剩餘持倉：${result.positionAfter.qty} 股｜均價 ${formatMoney(result.positionAfter.avg_cost)}`
        : '剩餘持倉：0 股',
    ].join('\n') };
  }

  if (payload.kind === 'reset_request') {
    const pendingId = await createPendingPaperAction(env, payload.userId, 'reset_paper', {
      kind: 'reset_final',
      userId: payload.userId,
    });
    return {
      content: [
        '⚠️ 模擬帳戶重設最後確認',
        '再次確認後會清除你的模擬交易紀錄與持倉，並把帳戶恢復到初始本金。',
        '此動作無法從 Discord 復原。',
      ].join('\n'),
      components: buildConfirmComponents(pendingId),
    };
  }

  if (payload.kind === 'reset_final') {
    const initialCapital = await resetPaperAccount(env, payload.userId);
    return {
      content: [
        '✅ 已重設模擬帳戶',
        `初始本金：${formatMoney(initialCapital)}`,
        '交易紀錄與持倉已清空。',
      ].join('\n'),
    };
  }

  let sold = 0;
  let totalRealizedPnl = 0;
  let cashAfter = 0;

  for (const order of payload.orders) {
    const result = await executePaperSell(env, {
      userId: payload.userId,
      symbol: order.symbol,
      qty: order.qty,
      price: order.price,
      source: order.source,
      note: order.note,
    });
    if (!result.ok) {
      throw new Error(result.error ?? `liquidate ${order.symbol} failed`);
    }

    sold += 1;
    totalRealizedPnl = roundTo2(totalRealizedPnl + result.realizedPnl);
    cashAfter = result.cashAfter;
  }

  return { content: [
    `✅ 已完成模擬出清 ${sold} 檔部位`,
    `使用報價日期：${payload.quoteDate}`,
    `合計已實現損益：${formatMoney(totalRealizedPnl)}`,
    `最新現金餘額：${formatMoney(cashAfter)}`,
  ].join('\n') };
}

async function resetPaperAccount(env: Env, userId: string): Promise<number> {
  const account = await env.DB
    .prepare(
      `SELECT initial_capital
       FROM paper_account
       WHERE user_id = ?`,
    )
    .bind(userId)
    .first<{ initial_capital: number }>();
  const initialCapital = account?.initial_capital ?? 1_000_000;

  await env.DB.batch([
    env.DB
      .prepare(`DELETE FROM paper_transactions WHERE user_id = ?`)
      .bind(userId),
    env.DB
      .prepare(`DELETE FROM paper_positions WHERE user_id = ?`)
      .bind(userId),
    env.DB
      .prepare(
        `INSERT INTO paper_account (
           user_id,
           cash_balance,
           equity_value,
           realized_pnl_total,
           initial_capital,
           updated_at
         ) VALUES (?, ?, ?, 0, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(user_id) DO UPDATE SET
           cash_balance = excluded.cash_balance,
           equity_value = excluded.equity_value,
           realized_pnl_total = 0,
           initial_capital = excluded.initial_capital,
           updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(userId, initialCapital, initialCapital, initialCapital),
  ]);

  return initialCapital;
}

export function parsePaperPendingCustomId(
  customId: string,
): { action: 'confirm' | 'cancel'; pendingId: number } | null {
  const match = customId.match(/^paper_(confirm|cancel)_(\d+)$/);
  if (!match) {
    return null;
  }

  const pendingId = Number(match[2]);
  if (!Number.isInteger(pendingId) || pendingId < 1) {
    return null;
  }

  return {
    action: match[1] === 'confirm' ? 'confirm' : 'cancel',
    pendingId,
  };
}

export async function handleBuyCommand(
  env: Env,
  userId: string,
  options: CommandOption[] | undefined,
): Promise<{ content: string; components?: DiscordActionRow[] }> {
  const symbol = getStringOption(options, 'symbol');
  const qty = getNumberOption(options, 'qty');

  if (!symbol || qty == null) {
    await logPaperCommand(env, {
      commandName: 'buy',
      kind: 'trade',
      status: 'validation_error',
      userId,
      symbol,
    });
    return { content: withDisclaimer('請提供 `symbol` 與 `qty`。') };
  }

  try {
    const preview = await buildQuotedBuyRequest(
      env,
      userId,
      symbol,
      qty,
      getNumberOption(options, 'price'),
      getNumberOption(options, 'stop_loss_pct'),
      getNumberOption(options, 'take_profit_pct'),
      'slash',
    );
    const pendingId = await createPendingPaperAction(env, userId, 'paper_buy', {
      kind: 'buy',
      request: preview.request,
      symbolName: preview.name,
      quoteDate: preview.quoteDate,
    });
    await logPaperCommand(env, {
      commandName: 'buy',
      kind: 'trade',
      status: 'pending',
      userId,
      symbol: preview.symbol,
    });

    return {
      content: withDisclaimer(
        formatBuyPreview(
          preview.symbol,
          preview.name,
          preview.request.qty,
          preview.request.price,
          preview.fee,
          preview.totalCost,
          preview.quoteDate,
          preview.request.stopLossPct,
          preview.request.takeProfitPct,
        ),
      ),
      components: buildConfirmComponents(pendingId),
    };
  } catch (error) {
    await logPaperCommand(env, {
      commandName: 'buy',
      kind: 'trade',
      status: 'error',
      userId,
      symbol,
    });
    return {
      content: withDisclaimer(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function handleSellCommand(
  env: Env,
  userId: string,
  options: CommandOption[] | undefined,
): Promise<{ content: string; components?: DiscordActionRow[] }> {
  const symbol = getStringOption(options, 'symbol');
  const qty = getNumberOption(options, 'qty');

  if (!symbol || qty == null) {
    await logPaperCommand(env, {
      commandName: 'sell',
      kind: 'trade',
      status: 'validation_error',
      userId,
      symbol,
    });
    return { content: withDisclaimer('請提供 `symbol` 與 `qty`。') };
  }

  try {
    const preview = await buildQuotedSellRequest(
      env,
      userId,
      symbol,
      qty,
      getNumberOption(options, 'price'),
      'slash',
    );
    const pendingId = await createPendingPaperAction(env, userId, 'paper_sell', {
      kind: 'sell',
      request: preview.request,
      symbolName: preview.name,
      quoteDate: preview.quoteDate,
    });
    await logPaperCommand(env, {
      commandName: 'sell',
      kind: 'trade',
      status: 'pending',
      userId,
      symbol: preview.symbol,
    });

    return {
      content: withDisclaimer(
        formatSellPreview(
          preview.symbol,
          preview.name,
          preview.request.qty,
          preview.request.price,
          preview.fee,
          preview.tax,
          preview.netProceeds,
          preview.quoteDate,
        ),
      ),
      components: buildConfirmComponents(pendingId),
    };
  } catch (error) {
    await logPaperCommand(env, {
      commandName: 'sell',
      kind: 'trade',
      status: 'error',
      userId,
      symbol,
    });
    return {
      content: withDisclaimer(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function handlePositionCommand(
  env: Env,
  userId: string,
  options: CommandOption[] | undefined,
): Promise<{ content: string }> {
  const symbolInput = getStringOption(options, 'symbol');

  try {
    if (!symbolInput) {
      const summary = await getAccountSummary(env, userId);
      await logPaperCommand(env, {
        commandName: 'position',
        kind: 'query',
        status: 'completed',
        userId,
      });
      return { content: withDisclaimer(formatPositionList(summary)) };
    }

    const resolved = await resolveSymbol(env.DB, symbolInput);
    if (!resolved) {
      await logPaperCommand(env, {
        commandName: 'position',
        kind: 'query',
        status: 'validation_error',
        userId,
        symbol: symbolInput,
      });
      return { content: withDisclaimer(`找不到「${symbolInput}」對應的股票`) };
    }

    const positions = await getPositions(env, userId);
    const position = positions.find((item) => item.symbol === resolved.symbol);
    if (!position) {
      await logPaperCommand(env, {
        commandName: 'position',
        kind: 'query',
        status: 'completed',
        userId,
        symbol: resolved.symbol,
      });
      return { content: withDisclaimer(`${resolved.symbol} ${resolved.name} 目前沒有持倉。`) };
    }

    await logPaperCommand(env, {
      commandName: 'position',
      kind: 'query',
      status: 'completed',
      userId,
      symbol: resolved.symbol,
    });
    return { content: withDisclaimer(formatSinglePosition(position)) };
  } catch (error) {
    await logPaperCommand(env, {
      commandName: 'position',
      kind: 'query',
      status: 'error',
      userId,
      symbol: symbolInput,
    });
    return {
      content: withDisclaimer(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function handlePnlCommand(
  env: Env,
  userId: string,
  options: CommandOption[] | undefined,
): Promise<{ content: string }> {
  try {
    const period = parsePeriod(getStringOption(options, 'period'));
    await logPaperCommand(env, {
      commandName: 'pnl',
      kind: 'query',
      status: 'completed',
      userId,
    });
    return {
      content: withDisclaimer(await renderPnlMessage(env, userId, period)),
    };
  } catch (error) {
    await logPaperCommand(env, {
      commandName: 'pnl',
      kind: 'query',
      status: 'error',
      userId,
    });
    return {
      content: withDisclaimer(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function handleLiquidateCommand(
  env: Env,
  userId: string,
  options: CommandOption[] | undefined,
): Promise<{ content: string; components?: DiscordActionRow[] }> {
  const symbolInput = getStringOption(options, 'symbol');

  try {
    const positions = await getPositions(env, userId);
    if (positions.length === 0) {
      await logPaperCommand(env, {
        commandName: 'liquidate',
        kind: 'trade',
        status: 'validation_error',
        userId,
        symbol: symbolInput,
      });
      return { content: withDisclaimer('目前沒有可出清的模擬持倉。') };
    }

    let targetPositions = positions;
    if (symbolInput) {
      const resolved = await resolveSymbol(env.DB, symbolInput);
      if (!resolved) {
        await logPaperCommand(env, {
          commandName: 'liquidate',
          kind: 'trade',
          status: 'validation_error',
          userId,
          symbol: symbolInput,
        });
        return { content: withDisclaimer(`找不到「${symbolInput}」對應的股票`) };
      }
      targetPositions = positions.filter((position) => position.symbol === resolved.symbol);
      if (targetPositions.length === 0) {
        await logPaperCommand(env, {
          commandName: 'liquidate',
          kind: 'trade',
          status: 'validation_error',
          userId,
          symbol: resolved.symbol,
        });
        return { content: withDisclaimer(`${resolved.symbol} ${resolved.name} 目前沒有持倉。`) };
      }
    }

    const quoteDate = await Promise.all(
      targetPositions.map(async (position) => {
        const latest = await loadLatestPriceOrThrow(env.DB, position.symbol);
        return {
          order: {
            symbol: position.symbol,
            name: position.name ?? position.symbol,
            qty: position.qty,
            price: roundTo2(latest.close * (1 - (await loadFeeContext(env.DB)).slippageBps / 10_000)),
            source: 'slash',
            note: symbolInput ? 'liquidate_symbol' : 'liquidate_all',
          } satisfies PaperPendingOrder,
          date: latest.date,
        };
      }),
    );
    const orders = quoteDate.map((item) => item.order);
    const latestQuoteDate = quoteDate[0]?.date ?? toTaipeiDateKey(new Date());
    const pendingId = await createPendingPaperAction(env, userId, 'liquidate', {
      kind: 'liquidate',
      userId,
      orders,
      quoteDate: latestQuoteDate,
    });
    await logPaperCommand(env, {
      commandName: 'liquidate',
      kind: 'trade',
      status: 'pending',
      userId,
      symbol: symbolInput ? orders[0]?.symbol : null,
    });

    const previewLines = [
      symbolInput ? '🔵 模擬單檔出清確認' : '🔵 模擬全倉出清確認',
      ...orders.map(
        (order) => `${order.symbol} ${order.name}｜${order.qty} 股｜${formatMoney(order.price)}`,
      ),
      `報價日期：${latestQuoteDate}`,
      '請確認是否執行出清。',
    ];

    return {
      content: withDisclaimer(previewLines.join('\n')),
      components: buildConfirmComponents(pendingId),
    };
  } catch (error) {
    await logPaperCommand(env, {
      commandName: 'liquidate',
      kind: 'trade',
      status: 'error',
      userId,
      symbol: symbolInput,
    });
    return {
      content: withDisclaimer(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function handleResetPaperCommand(
  env: Env,
  userId: string,
): Promise<{ content: string; components?: DiscordActionRow[] }> {
  try {
    const summary = await getAccountSummary(env, userId);
    const pendingId = await createPendingPaperAction(env, userId, 'reset_paper', {
      kind: 'reset_request',
      userId,
    });
    await logPaperCommand(env, {
      commandName: 'reset-paper',
      kind: 'reset',
      status: 'pending',
      userId,
    });

    return {
      content: withDisclaimer([
        '⚠️ 模擬帳戶重設確認',
        `目前持倉：${summary.positions.length} 檔`,
        `目前總資產：${formatMoney(summary.equity)}`,
        `目前現金：${formatMoney(summary.cash)}`,
        '確認後還會再要求一次最後確認；第二次確認才會清空資料。',
      ].join('\n')),
      components: buildConfirmComponents(pendingId),
    };
  } catch (error) {
    await logPaperCommand(env, {
      commandName: 'reset-paper',
      kind: 'reset',
      status: 'error',
      userId,
    });
    return {
      content: withDisclaimer(error instanceof Error ? error.message : String(error)),
    };
  }
}

export async function executePendingPaperAction(
  env: Env,
  pendingId: number,
  userId: string,
): Promise<PaperActionResult> {
  const ownership = await checkPendingOwnership(env, pendingId, userId);
  if (!ownership.ok) {
    return { content: withDisclaimer(ownership.message) };
  }

  try {
    const payload = parsePendingPaperPayload(ownership.row.payload);
    const result = await executePendingPaperPayload(env, payload);
    await consumePendingAction(env.DB, pendingId);
    return {
      content: withDisclaimer(result.content),
      components: result.components,
    };
  } catch (error) {
    await consumePendingAction(env.DB, pendingId);
    return { content: withDisclaimer(error instanceof Error ? error.message : String(error)) };
  }
}

export async function cancelPendingPaperAction(
  env: Env,
  pendingId: number,
  userId: string,
): Promise<PaperActionResult> {
  const ownership = await checkPendingOwnership(env, pendingId, userId);
  if (!ownership.ok) {
    return { content: withDisclaimer(ownership.message) };
  }

  await consumePendingAction(env.DB, pendingId);
  return { content: withDisclaimer('已取消模擬交易。') };
}

export async function executePaperBuyFromNl(
  env: Env,
  userId: string,
  args: Record<string, unknown>,
): Promise<string> {
  const symbol = typeof args.symbol === 'string' ? args.symbol : '';
  const qty = typeof args.qty === 'number' ? args.qty : 0;
  const price = typeof args.price === 'number' ? args.price : undefined;
  const stopLossPct = typeof args.stop_loss_pct === 'number' ? args.stop_loss_pct : undefined;
  const takeProfitPct = typeof args.take_profit_pct === 'number' ? args.take_profit_pct : undefined;

  const preview = await buildQuotedBuyRequest(
    env,
    normalizeUserId(userId),
    symbol,
    qty,
    price,
    stopLossPct,
    takeProfitPct,
    'nl_relay',
  );
  const result = await executePaperBuy(env, preview.request);
  if (!result.ok) {
    throw new Error(result.error ?? 'paper buy failed');
  }

  return [
    `✅ 已模擬買進 ${preview.symbol} ${preview.name}`,
    `成交股數：${preview.request.qty}`,
    `成交價：${formatMoney(preview.request.price)}`,
    `扣款後現金：${formatMoney(result.cashAfter)}`,
  ].join('\n');
}

export async function executePaperSellFromNl(
  env: Env,
  userId: string,
  args: Record<string, unknown>,
): Promise<string> {
  const symbol = typeof args.symbol === 'string' ? args.symbol : '';
  const qty = typeof args.qty === 'number' ? args.qty : 0;
  const price = typeof args.price === 'number' ? args.price : undefined;

  const preview = await buildQuotedSellRequest(
    env,
    normalizeUserId(userId),
    symbol,
    qty,
    price,
    'nl_relay',
  );
  const result = await executePaperSell(env, preview.request);
  if (!result.ok) {
    throw new Error(result.error ?? 'paper sell failed');
  }

  return [
    `✅ 已模擬賣出 ${preview.symbol} ${preview.name}`,
    `成交股數：${preview.request.qty}`,
    `成交價：${formatMoney(preview.request.price)}`,
    `已實現損益：${formatMoney(result.realizedPnl)}`,
    `賣出後現金：${formatMoney(result.cashAfter)}`,
  ].join('\n');
}

export async function executePaperLiquidateFromNl(
  env: Env,
  userId: string,
  args: Record<string, unknown>,
): Promise<string> {
  const normalizedUserId = normalizeUserId(userId);
  const symbol = typeof args.symbol === 'string' ? args.symbol : undefined;
  const positions = await getPositions(env, normalizedUserId);
  if (positions.length === 0) {
    return '目前沒有可出清的模擬持倉。';
  }

  const targetPositions = symbol == null
    ? positions
    : positions.filter((position) => position.symbol === symbol);
  if (targetPositions.length === 0) {
    return `${symbol} 目前沒有持倉。`;
  }

  let sold = 0;
  let totalRealizedPnl = 0;
  let cashAfter = 0;

  for (const position of targetPositions) {
    const latest = await loadLatestPriceOrThrow(env.DB, position.symbol);
    const feeContext = await loadFeeContext(env.DB);
    const price = roundTo2(latest.close * (1 - feeContext.slippageBps / 10_000));
    const result = await executePaperSell(env, {
      userId: normalizedUserId,
      symbol: position.symbol,
      qty: position.qty,
      price,
      source: 'nl_relay',
      note: symbol == null ? 'liquidate_all' : 'liquidate_symbol',
    });
    if (!result.ok) {
      throw new Error(result.error ?? `liquidate ${position.symbol} failed`);
    }
    sold += 1;
    totalRealizedPnl = roundTo2(totalRealizedPnl + result.realizedPnl);
    cashAfter = result.cashAfter;
  }

  return [
    `✅ 已模擬出清 ${sold} 檔部位`,
    `合計已實現損益：${formatMoney(totalRealizedPnl)}`,
    `最新現金餘額：${formatMoney(cashAfter)}`,
  ].join('\n');
}

export async function renderPaperPositionsFromNl(
  env: Env,
  userId: string,
  args: Record<string, unknown>,
): Promise<string> {
  const symbol = typeof args.symbol === 'string' ? args.symbol : undefined;
  return symbol == null
    ? formatPositionList(await getAccountSummary(env, normalizeUserId(userId)))
    : await (async () => {
        const positions = await getPositions(env, normalizeUserId(userId));
        const position = positions.find((item) => item.symbol === symbol);
        return position ? formatSinglePosition(position) : `${symbol} 目前沒有持倉。`;
      })();
}

export async function renderPaperPnlFromNl(
  env: Env,
  userId: string,
): Promise<string> {
  return renderPnlMessage(env, normalizeUserId(userId), 'today');
}
