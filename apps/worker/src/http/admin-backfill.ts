import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import {
  fetchValuation,
  fetchMonthRevenue,
  fetchFinancialStatements,
  fetchBalanceSheet,
} from '../ingest/fundamentals';

const JSON_HEADERS = { 'content-type': 'application/json' };
const DEFAULT_BATCH_SIZE = 20;
const MAX_BATCH_SIZE = 100;

interface BackfillRequestBody {
  batch_size?: number;
  cursor?: string;
}

interface BackfillError {
  symbol: string;
  error: string;
}

interface BackfillResult {
  processed: string[];
  next_cursor: string | null;
  errors: BackfillError[];
}

interface BackfillDependencies {
  fetchValuation: (env: Env, symbol: string, startDate: string) => Promise<unknown>;
  fetchMonthRevenue: (env: Env, symbol: string, startMonth: string) => Promise<unknown>;
  fetchFinancialStatements: (env: Env, symbol: string, startQuarter: string) => Promise<unknown>;
  fetchBalanceSheet: (env: Env, symbol: string, startQuarter: string) => Promise<unknown>;
}

const DEFAULT_BACKFILL_DEPS: BackfillDependencies = {
  fetchValuation,
  fetchMonthRevenue,
  fetchFinancialStatements,
  fetchBalanceSheet,
};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/** YYYY-MM-DD, exactly three years before `now` (UTC). */
export function threeYearsAgoDate(now: Date): string {
  const y = now.getUTCFullYear() - 3;
  const monthIndex = now.getUTCMonth();
  const m = pad2(monthIndex + 1);
  const d = pad2(Math.min(now.getUTCDate(), daysInUtcMonth(y, monthIndex)));
  return `${y}-${m}-${d}`;
}

/** YYYY-MM, exactly 24 months before `now` (UTC). */
export function twentyFourMonthsAgoMonth(now: Date): string {
  const total = now.getUTCFullYear() * 12 + now.getUTCMonth() - 24;
  const y = Math.floor(total / 12);
  const m = pad2((total % 12) + 1);
  return `${y}-${m}`;
}

/** YYYY-Qn, exactly 8 quarters before `now` (UTC). */
export function eightQuartersAgoQuarter(now: Date): string {
  const currentQuarterIndex = now.getUTCFullYear() * 4 + Math.floor(now.getUTCMonth() / 3);
  const target = currentQuarterIndex - 8;
  const y = Math.floor(target / 4);
  const q = (target % 4) + 1;
  return `${y}-Q${q}`;
}

async function parseBody(request: Request): Promise<BackfillRequestBody> {
  try {
    const raw = (await request.json()) as unknown;
    if (raw && typeof raw === 'object') return raw as BackfillRequestBody;
  } catch {
    // Empty or malformed body falls back to defaults.
  }
  return {};
}

function clampBatchSize(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_BATCH_SIZE;
  }
  const floored = Math.floor(value);
  if (floored <= 0) {
    return DEFAULT_BATCH_SIZE;
  }
  return Math.min(floored, MAX_BATCH_SIZE);
}

function assertFetchSucceeded(result: unknown): void {
  if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
    const error = 'error' in result && typeof result.error === 'string' ? result.error : 'fetch failed';
    throw new Error(error);
  }
}

export async function handleAdminBackfillFundamentals(
  request: Request,
  env: Env,
  now: Date = new Date(),
  deps: BackfillDependencies = DEFAULT_BACKFILL_DEPS,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401,
      headers: JSON_HEADERS,
    });
  }

  const body = await parseBody(request);
  const batchSize = clampBatchSize(body.batch_size);
  const cursor = typeof body.cursor === 'string' && body.cursor.length > 0 ? body.cursor : null;

  const rows = await env.DB.prepare(
    `SELECT symbol FROM watchlist
     WHERE (?1 IS NULL OR symbol > ?1)
     ORDER BY symbol ASC
     LIMIT ?2`,
  )
    .bind(cursor, batchSize + 1)
    .all<{ symbol: string }>();

  const allSymbols = rows.results.map((r) => r.symbol);
  const hasMore = allSymbols.length > batchSize;
  const batch = allSymbols.slice(0, batchSize);

  const valuationStart = threeYearsAgoDate(now);
  const monthStart = twentyFourMonthsAgoMonth(now);
  const quarterStart = eightQuartersAgoQuarter(now);

  const processed: string[] = [];
  const errors: BackfillError[] = [];

  for (const symbol of batch) {
    try {
      assertFetchSucceeded(await deps.fetchValuation(env, symbol, valuationStart));
      assertFetchSucceeded(await deps.fetchMonthRevenue(env, symbol, monthStart));
      assertFetchSucceeded(await deps.fetchFinancialStatements(env, symbol, quarterStart));
      assertFetchSucceeded(await deps.fetchBalanceSheet(env, symbol, quarterStart));
      processed.push(symbol);
    } catch (err) {
      errors.push({ symbol, error: (err as Error).message });
    }
  }

  const result: BackfillResult = {
    processed,
    next_cursor: hasMore && batch.length > 0 ? (batch[batch.length - 1] ?? null) : null,
    errors,
  };

  return new Response(JSON.stringify(result), { status: 200, headers: JSON_HEADERS });
}
