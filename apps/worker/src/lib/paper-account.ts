import type { Env } from '../env';
import { calcFee, loadFeeContext, type FeeContext } from './tw-fee';

export interface BuyRequest {
  userId?: string;
  symbol: string;
  qty: number;
  price: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  source?: string;
  note?: string;
}

export interface SellRequest {
  userId?: string;
  symbol: string;
  qty: number;
  price: number;
  source?: string;
  note?: string;
}

export interface PaperPositionRow {
  symbol: string;
  user_id: string;
  qty: number;
  avg_cost: number;
  total_cost: number;
  unrealized_pnl: number | null;
  stop_loss_pct: number | null;
  take_profit_pct: number | null;
  opened_at: string;
  updated_at: string;
  name?: string | null;
  security_type?: 'stock' | 'etf' | 'etn' | 'index';
  latest_price?: number | null;
  market_value?: number;
}

interface PaperAccountRow {
  user_id: string;
  cash_balance: number;
  equity_value: number;
  realized_pnl_total: number;
  initial_capital: number;
}

interface UniverseRow {
  symbol: string;
  name: string;
  security_type: 'stock' | 'etf' | 'etn' | 'index';
}

interface PositionQueryRow extends PaperPositionRow {
  latest_price: number | null;
}

interface OpenLotRow {
  buy_transaction_id: number;
  lot_id: number;
  qty: number;
  price: number;
  fee: number;
  executed_at: string;
  consumed_qty: number;
}

const DEFAULT_USER_ID = 'owner';
const DEFAULT_SOURCE = 'slash';
const DEFAULT_CAPITAL = 1_000_000;
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const LOT_ID_MASK = 0x1fffffffffffffn;
const SQLITE_UTC_DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeUserId(userId?: string): string {
  return userId?.trim() || DEFAULT_USER_ID;
}

function normalizeSource(source?: string): string {
  return source?.trim() || DEFAULT_SOURCE;
}

function generateLotId(): number {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);

  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }

  return Number((value & LOT_ID_MASK) || 1n);
}

function normalizeDateInput(value: string | Date): Date {
  if (value instanceof Date) {
    return value;
  }

  if (SQLITE_UTC_DATETIME_RE.test(value)) {
    return new Date(value.replace(' ', 'T') + 'Z');
  }

  return new Date(value);
}

function toTaipeiDateKey(value: string | Date): string {
  const date = normalizeDateInput(value);
  return new Date(date.getTime() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function ensurePositiveInteger(value: number, field: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${field} must be a positive integer`);
  }
}

function ensurePositiveNumber(value: number, field: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive number`);
  }
}

async function ensurePaperAccount(
  db: D1Database,
  userId: string,
): Promise<PaperAccountRow> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO paper_account (
         user_id,
         cash_balance,
         equity_value,
         realized_pnl_total,
         initial_capital
       ) VALUES (?, ?, ?, 0, ?)`,
    )
    .bind(userId, DEFAULT_CAPITAL, DEFAULT_CAPITAL, DEFAULT_CAPITAL)
    .run();

  const row = await db
    .prepare(
      `SELECT user_id, cash_balance, equity_value, realized_pnl_total, initial_capital
       FROM paper_account
       WHERE user_id = ?`,
    )
    .bind(userId)
    .first<PaperAccountRow>();

  if (!row) {
    throw new Error(`paper account for ${userId} not found`);
  }

  return row;
}

async function loadUniverseRow(
  db: D1Database,
  symbol: string,
): Promise<UniverseRow> {
  const row = await db
    .prepare(
      `SELECT symbol, name, security_type
       FROM universe
       WHERE symbol = ?
         AND is_active = 1`,
    )
    .bind(symbol)
    .first<UniverseRow>();

  if (!row) {
    throw new Error(`symbol ${symbol} not found in universe`);
  }

  return row;
}

async function loadPositionRow(
  db: D1Database,
  userId: string,
  symbol: string,
): Promise<PaperPositionRow | null> {
  return db
    .prepare(
      `SELECT
         symbol,
         user_id,
         qty,
         avg_cost,
         total_cost,
         unrealized_pnl,
         stop_loss_pct,
         take_profit_pct,
         opened_at,
         updated_at
       FROM paper_positions
       WHERE user_id = ?
         AND symbol = ?`,
    )
    .bind(userId, symbol)
    .first<PaperPositionRow>();
}

async function loadLatestPrice(
  db: D1Database,
  symbol: string,
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT close
       FROM price_daily
       WHERE symbol = ?
       ORDER BY date DESC
       LIMIT 1`,
    )
    .bind(symbol)
    .first<{ close: number | null }>();

  return row?.close ?? null;
}

async function recomputeAccountEquity(
  db: D1Database,
  userId: string,
): Promise<PaperAccountRow> {
  const account = await ensurePaperAccount(db, userId);
  const positions = await getPositions({ DB: db } as Env, userId);
  const holdingsValue = positions.reduce(
    (sum, position) => sum + (position.market_value ?? 0),
    0,
  );
  const equityValue = roundTo2(account.cash_balance + holdingsValue);

  await db
    .prepare(
      `UPDATE paper_account
       SET equity_value = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ?`,
    )
    .bind(equityValue, userId)
    .run();

  return {
    ...account,
    equity_value: equityValue,
  };
}

function buildLotCostBasis(lot: OpenLotRow): number {
  return (lot.price * lot.qty + lot.fee) / lot.qty;
}

function calcSellTax(
  price: number,
  qty: number,
  securityType: UniverseRow['security_type'],
  ctx: FeeContext,
  isDayTrade: boolean,
): number {
  const taxRate = securityType === 'stock' ? ctx.taxRateStock : ctx.taxRateEtf;
  const effectiveRate = isDayTrade ? taxRate * ctx.dayTradeTaxDiscount : taxRate;
  return roundTo2(price * qty * effectiveRate);
}

function splitFeeAcrossLots(totalFee: number, matchedQtys: number[]): number[] {
  if (matchedQtys.length === 0) {
    return [];
  }

  const totalQty = matchedQtys.reduce((sum, qty) => sum + qty, 0);
  let assigned = 0;

  return matchedQtys.map((qty, index) => {
    if (index === matchedQtys.length - 1) {
      return roundTo2(totalFee - assigned);
    }

    const fee = roundTo2(totalFee * (qty / totalQty));
    assigned = roundTo2(assigned + fee);
    return fee;
  });
}

function requireInsertedTransactionId(
  result: D1Result<unknown> | undefined,
  errorMessage: string,
): number {
  const transactionId = Number(result?.meta.last_row_id ?? 0);
  if (!Number.isInteger(transactionId) || transactionId < 1) {
    throw new Error(errorMessage);
  }

  return transactionId;
}

async function loadOpenLots(
  db: D1Database,
  userId: string,
  symbol: string,
): Promise<OpenLotRow[]> {
  const result = await db
    .prepare(
      `SELECT *
       FROM (
         SELECT
           b.id AS buy_transaction_id,
           b.lot_id AS lot_id,
           b.qty,
           b.price,
           b.fee,
           b.executed_at,
           COALESCE((
             SELECT SUM(s.qty)
             FROM paper_transactions s
             WHERE s.user_id = b.user_id
               AND s.symbol = b.symbol
               AND s.side = 'sell'
               AND s.lot_id = b.lot_id
           ), 0) AS consumed_qty
         FROM paper_transactions b
         WHERE b.user_id = ?
           AND b.symbol = ?
           AND b.side = 'buy'
       )
       WHERE lot_id IS NOT NULL
         AND qty > consumed_qty
       ORDER BY executed_at ASC, buy_transaction_id ASC`,
    )
    .bind(userId, symbol)
    .all<OpenLotRow>();

  return result.results;
}

async function loadFreshPosition(
  env: Env,
  userId: string,
  symbol: string,
): Promise<PaperPositionRow | null> {
  const positions = await getPositions(env, userId);
  return positions.find((position) => position.symbol === symbol) ?? null;
}

export async function executePaperBuy(
  env: Env,
  req: BuyRequest,
): Promise<{
  ok: boolean;
  transactionId: number;
  cashAfter: number;
  positionAfter: PaperPositionRow;
  error?: string;
}> {
  try {
    ensurePositiveInteger(req.qty, 'qty');
    ensurePositiveNumber(req.price, 'price');

    const userId = normalizeUserId(req.userId);
    const source = normalizeSource(req.source);
    const universe = await loadUniverseRow(env.DB, req.symbol);
    const account = await ensurePaperAccount(env.DB, userId);
    const feeContext = await loadFeeContext(env.DB);
    const feeCalc = calcFee(
      {
        side: 'buy',
        qty: req.qty,
        price: req.price,
        securityType: universe.security_type,
      },
      feeContext,
    );

    if (account.cash_balance < feeCalc.total) {
      throw new Error('insufficient cash balance');
    }

    const currentPosition = await loadPositionRow(env.DB, userId, universe.symbol);
    const costBasis = roundTo2(req.qty * req.price + feeCalc.fee);
    const lotId = generateLotId();
    const nextQty = (currentPosition?.qty ?? 0) + req.qty;
    const nextTotalCost = roundTo2((currentPosition?.total_cost ?? 0) + costBasis);
    const nextAvgCost = roundTo2(nextTotalCost / nextQty);
    const stopLossPct = req.stopLossPct ?? currentPosition?.stop_loss_pct ?? null;
    const takeProfitPct = req.takeProfitPct ?? currentPosition?.take_profit_pct ?? null;

    const statements = [
      env.DB
        .prepare(
          `INSERT INTO paper_transactions (
             symbol,
             side,
             qty,
             price,
             fee,
             tax,
             source,
             note,
             lot_id,
             user_id
           ) VALUES (?, 'buy', ?, ?, ?, 0, ?, ?, ?, ?)`,
        )
        .bind(
          universe.symbol,
          req.qty,
          req.price,
          feeCalc.fee,
          source,
          req.note ?? null,
          lotId,
          userId,
        ),
      currentPosition
        ? env.DB
          .prepare(
            `UPDATE paper_positions
             SET qty = ?,
                 avg_cost = ?,
                 total_cost = ?,
                 unrealized_pnl = 0,
                 stop_loss_pct = ?,
                 take_profit_pct = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE user_id = ?
               AND symbol = ?`,
          )
          .bind(
            nextQty,
            nextAvgCost,
            nextTotalCost,
            stopLossPct,
            takeProfitPct,
            userId,
            universe.symbol,
          )
        : env.DB
          .prepare(
            `INSERT INTO paper_positions (
               symbol,
               user_id,
               qty,
               avg_cost,
               total_cost,
               unrealized_pnl,
               stop_loss_pct,
               take_profit_pct,
               opened_at
             ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, CURRENT_TIMESTAMP)`,
          )
          .bind(
            universe.symbol,
            userId,
            nextQty,
            nextAvgCost,
            nextTotalCost,
            stopLossPct,
            takeProfitPct,
          ),
      env.DB
        .prepare(
          `UPDATE paper_account
           SET cash_balance = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE user_id = ?`,
        )
        .bind(roundTo2(account.cash_balance - feeCalc.total), userId),
    ];

    const results = await env.DB.batch(statements);
    const transactionId = requireInsertedTransactionId(
      results[0],
      'failed to create paper buy transaction',
    );
    const cashAfter = roundTo2(account.cash_balance - feeCalc.total);

    await recomputeAccountEquity(env.DB, userId);
    const positionAfter = await loadFreshPosition(env, userId, universe.symbol);
    if (!positionAfter) {
      throw new Error('position missing after buy');
    }

    return {
      ok: true,
      transactionId,
      cashAfter,
      positionAfter,
    };
  } catch (error) {
    return {
      ok: false,
      transactionId: 0,
      cashAfter: 0,
      positionAfter: null as never,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function executePaperSell(
  env: Env,
  req: SellRequest,
): Promise<{
  ok: boolean;
  transactionId: number;
  cashAfter: number;
  realizedPnl: number;
  positionAfter: PaperPositionRow | null;
  error?: string;
}> {
  try {
    ensurePositiveInteger(req.qty, 'qty');
    ensurePositiveNumber(req.price, 'price');

    const userId = normalizeUserId(req.userId);
    const source = normalizeSource(req.source);
    const universe = await loadUniverseRow(env.DB, req.symbol);
    const account = await ensurePaperAccount(env.DB, userId);
    const position = await loadPositionRow(env.DB, userId, universe.symbol);

    if (!position || position.qty < req.qty) {
      throw new Error('insufficient position quantity');
    }

    const openLots = await loadOpenLots(env.DB, userId, universe.symbol);
    let remainingQty = req.qty;
    const matchedLots: Array<OpenLotRow & { matched_qty: number; is_day_trade: boolean }> = [];
    const sellTimestamp = new Date();
    const sellTaipeiDate = toTaipeiDateKey(sellTimestamp);

    for (const lot of openLots) {
      if (remainingQty <= 0) {
        break;
      }

      const availableQty = lot.qty - lot.consumed_qty;
      if (availableQty <= 0) {
        continue;
      }

      const matchedQty = Math.min(availableQty, remainingQty);
      const isDayTrade = toTaipeiDateKey(lot.executed_at) === sellTaipeiDate;
      matchedLots.push({
        ...lot,
        matched_qty: matchedQty,
        is_day_trade: isDayTrade,
      });
      remainingQty -= matchedQty;
    }

    if (remainingQty > 0) {
      throw new Error('open lots do not satisfy sell quantity');
    }

    const feeContext = await loadFeeContext(env.DB);
    const sellCharge = calcFee(
      {
        side: 'sell',
        qty: req.qty,
        price: req.price,
        securityType: universe.security_type,
      },
      feeContext,
    );
    const feeAllocations = splitFeeAcrossLots(
      sellCharge.fee,
      matchedLots.map((lot) => lot.matched_qty),
    );

    const transactionIds: number[] = [];
    let matchedCostTotal = 0;
    let realizedPnlTotal = 0;
    let taxTotal = 0;
    const sellStatements: D1PreparedStatement[] = [];

    for (const [index, lot] of matchedLots.entries()) {
      const allocatedFee = feeAllocations[index] ?? 0;
      const costPerShare = buildLotCostBasis(lot);
      const matchedCost = roundTo2(costPerShare * lot.matched_qty);
      const tax = calcSellTax(
        req.price,
        lot.matched_qty,
        universe.security_type,
        feeContext,
        lot.is_day_trade,
      );
      const realizedPnl = roundTo2(
        (req.price - costPerShare) * lot.matched_qty - allocatedFee - tax,
      );

      matchedCostTotal = roundTo2(matchedCostTotal + matchedCost);
      realizedPnlTotal = roundTo2(realizedPnlTotal + realizedPnl);
      taxTotal = roundTo2(taxTotal + tax);

      sellStatements.push(
        env.DB
          .prepare(
            `INSERT INTO paper_transactions (
               symbol,
               side,
               qty,
               price,
               fee,
               tax,
               source,
               note,
               realized_pnl,
               lot_id,
               user_id
             ) VALUES (?, 'sell', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            universe.symbol,
            lot.matched_qty,
            req.price,
            allocatedFee,
            tax,
            source,
            req.note ?? null,
            realizedPnl,
            lot.lot_id,
            userId,
          ),
      );
    }

    const grossProceeds = roundTo2(req.qty * req.price);
    const cashAfter = roundTo2(account.cash_balance + grossProceeds - sellCharge.fee - taxTotal);
    const remainingPositionQty = position.qty - req.qty;
    const statements = [
      ...sellStatements,
      remainingPositionQty <= 0
        ? env.DB
          .prepare(
            `DELETE FROM paper_positions
             WHERE user_id = ?
               AND symbol = ?`,
          )
          .bind(userId, universe.symbol)
        : env.DB
          .prepare(
            `UPDATE paper_positions
             SET qty = ?,
                 avg_cost = ?,
                 total_cost = ?,
                 unrealized_pnl = 0,
                 updated_at = CURRENT_TIMESTAMP
             WHERE user_id = ?
               AND symbol = ?`,
          )
          .bind(
            remainingPositionQty,
            roundTo2((position.total_cost - matchedCostTotal) / remainingPositionQty),
            roundTo2(position.total_cost - matchedCostTotal),
            userId,
            universe.symbol,
          ),
      env.DB
        .prepare(
          `UPDATE paper_account
           SET cash_balance = ?,
               realized_pnl_total = realized_pnl_total + ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE user_id = ?`,
        )
        .bind(cashAfter, realizedPnlTotal, userId),
    ];

    const results = await env.DB.batch(statements);
    transactionIds.push(
      requireInsertedTransactionId(results[0], 'failed to create paper sell transaction'),
    );

    await recomputeAccountEquity(env.DB, userId);
    const positionAfter = await loadFreshPosition(env, userId, universe.symbol);

    return {
      ok: true,
      transactionId: transactionIds[0] ?? 0,
      cashAfter,
      realizedPnl: realizedPnlTotal,
      positionAfter,
    };
  } catch (error) {
    return {
      ok: false,
      transactionId: 0,
      cashAfter: 0,
      realizedPnl: 0,
      positionAfter: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function getPositions(
  env: Env,
  userId?: string,
): Promise<PaperPositionRow[]> {
  const normalizedUserId = normalizeUserId(userId);
  const result = await env.DB
    .prepare(
      `SELECT
         p.symbol,
         p.user_id,
         p.qty,
         p.avg_cost,
         p.total_cost,
         p.unrealized_pnl,
         p.stop_loss_pct,
         p.take_profit_pct,
         p.opened_at,
         p.updated_at,
         u.name,
         u.security_type,
         (
           SELECT close
           FROM price_daily pd
           WHERE pd.symbol = p.symbol
           ORDER BY date DESC
           LIMIT 1
         ) AS latest_price
       FROM paper_positions p
       JOIN universe u ON u.symbol = p.symbol
       WHERE p.user_id = ?
       ORDER BY p.opened_at ASC, p.symbol ASC`,
    )
    .bind(normalizedUserId)
    .all<PositionQueryRow>();

  const positions: PaperPositionRow[] = [];
  for (const row of result.results) {
    const latestPrice = row.latest_price;
    const marketValue = latestPrice == null ? undefined : roundTo2(latestPrice * row.qty);
    const unrealizedPnl = latestPrice == null
      ? row.unrealized_pnl
      : roundTo2(latestPrice * row.qty - row.total_cost);

    if (unrealizedPnl !== row.unrealized_pnl) {
      await env.DB
        .prepare(
          `UPDATE paper_positions
           SET unrealized_pnl = ?,
               updated_at = CURRENT_TIMESTAMP
           WHERE user_id = ?
             AND symbol = ?`,
        )
        .bind(unrealizedPnl, normalizedUserId, row.symbol)
        .run();
    }

    positions.push({
      ...row,
      unrealized_pnl: unrealizedPnl,
      latest_price: latestPrice,
      market_value: marketValue,
    });
  }

  return positions;
}

export async function getAccountSummary(
  env: Env,
  userId?: string,
): Promise<{
  cash: number;
  equity: number;
  unrealizedPnl: number;
  realizedPnlTotal: number;
  positions: PaperPositionRow[];
}> {
  const normalizedUserId = normalizeUserId(userId);
  const account = await recomputeAccountEquity(env.DB, normalizedUserId);
  const positions = await getPositions(env, normalizedUserId);
  const unrealizedPnl = roundTo2(
    positions.reduce((sum, position) => sum + (position.unrealized_pnl ?? 0), 0),
  );
  const equity = roundTo2(
    account.cash_balance + positions.reduce((sum, position) => sum + (position.market_value ?? 0), 0),
  );

  await env.DB
    .prepare(
      `UPDATE paper_account
       SET equity_value = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ?`,
    )
    .bind(equity, normalizedUserId)
    .run();

  return {
    cash: roundTo2(account.cash_balance),
    equity,
    unrealizedPnl,
    realizedPnlTotal: roundTo2(account.realized_pnl_total),
    positions,
  };
}

export async function liquidateAll(
  env: Env,
  userId?: string,
): Promise<{ sold: number; totalCash: number; totalRealizedPnl: number }> {
  const normalizedUserId = normalizeUserId(userId);
  const positions = await getPositions(env, normalizedUserId);

  let sold = 0;
  let totalRealizedPnl = 0;
  let totalCash = (await ensurePaperAccount(env.DB, normalizedUserId)).cash_balance;

  for (const position of positions) {
    const latestPrice = position.latest_price ?? await loadLatestPrice(env.DB, position.symbol);
    if (latestPrice == null) {
      continue;
    }

    const result = await executePaperSell(env, {
      userId: normalizedUserId,
      symbol: position.symbol,
      qty: position.qty,
      price: latestPrice,
      source: 'slash',
      note: 'liquidate_all',
    });

    if (!result.ok) {
      throw new Error(result.error ?? `failed to liquidate ${position.symbol}`);
    }

    sold += 1;
    totalRealizedPnl = roundTo2(totalRealizedPnl + result.realizedPnl);
    totalCash = result.cashAfter;
  }

  return {
    sold,
    totalCash: roundTo2(totalCash),
    totalRealizedPnl,
  };
}
