import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

// Mock the slice-2 fetchers. Tests assert orchestration (auth, cursor,
// error isolation), NOT FinMind parsing; slice 2 covers parsing.
const fetchers = vi.hoisted(() => ({
  fetchValuation: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  fetchMonthRevenue: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  fetchFinancialStatements: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  fetchBalanceSheet: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
}));

vi.mock('../../src/ingest/fundamentals', () => ({
  fetchValuation: (...a: unknown[]) => fetchers.fetchValuation(...a),
  fetchMonthRevenue: (...a: unknown[]) => fetchers.fetchMonthRevenue(...a),
  fetchFinancialStatements: (...a: unknown[]) => fetchers.fetchFinancialStatements(...a),
  fetchBalanceSheet: (...a: unknown[]) => fetchers.fetchBalanceSheet(...a),
}));

const { handleAdminBackfillFundamentals } = await import('../../src/http/admin-backfill');

const TOKEN = 'test-admin-token';
const backfillDeps = {
  fetchValuation: fetchers.fetchValuation,
  fetchMonthRevenue: fetchers.fetchMonthRevenue,
  fetchFinancialStatements: fetchers.fetchFinancialStatements,
  fetchBalanceSheet: fetchers.fetchBalanceSheet,
};

function handle(request: Request): Promise<Response> {
  return handleAdminBackfillFundamentals(
    request,
    env,
    new Date('2026-06-12T00:00:00Z'),
    backfillDeps,
  );
}

async function seedWatchlist(count: number): Promise<void> {
  const stmts = [];
  for (let i = 1; i <= count; i++) {
    const sym = `SYM${String(i).padStart(3, '0')}`;
    stmts.push(
      env.DB.prepare(`INSERT INTO watchlist (symbol, name) VALUES (?, ?)`).bind(
        sym,
        `name-${sym}`,
      ),
    );
  }
  await env.DB.batch(stmts);
}

function req(body: unknown, withAuth = true): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (withAuth) headers.authorization = `Bearer ${TOKEN}`;
  return new Request('https://w/admin/backfill-fundamentals', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  await applyAllMigrations(env.DB);
  await env.DB.exec('DELETE FROM watchlist');
  fetchers.fetchValuation.mockClear().mockResolvedValue(undefined);
  fetchers.fetchMonthRevenue.mockClear().mockResolvedValue(undefined);
  fetchers.fetchFinancialStatements.mockClear().mockResolvedValue(undefined);
  fetchers.fetchBalanceSheet.mockClear().mockResolvedValue(undefined);
  (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN = TOKEN;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('handleAdminBackfillFundamentals - auth + single batch', () => {
  it('401 when Bearer header missing', async () => {
    await seedWatchlist(3);
    const res = await handle(req({ batch_size: 20 }, false));
    expect(res.status).toBe(401);
    expect(fetchers.fetchValuation).not.toHaveBeenCalled();
  });

  it('401 when Bearer token wrong', async () => {
    await seedWatchlist(3);
    const bad = new Request('https://w/admin/backfill-fundamentals', {
      method: 'POST',
      headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
      body: JSON.stringify({ batch_size: 20 }),
    });
    const res = await handle(bad);
    expect(res.status).toBe(401);
  });

  it('batch_size=20 processes first 20 watchlist symbols and returns next_cursor', async () => {
    await seedWatchlist(25);
    const res = await handle(req({ batch_size: 20 }));
    expect(res.status).toBe(200);
    const body = await res.json<{
      processed: string[];
      next_cursor: string | null;
      errors: { symbol: string; error: string }[];
    }>();

    expect(body.processed).toHaveLength(20);
    expect(body.processed[0]).toBe('SYM001');
    expect(body.processed[19]).toBe('SYM020');
    expect(body.next_cursor).toBe('SYM020');
    expect(body.errors).toEqual([]);

    expect(fetchers.fetchValuation).toHaveBeenCalledTimes(20);
    expect(fetchers.fetchMonthRevenue).toHaveBeenCalledTimes(20);
    expect(fetchers.fetchFinancialStatements).toHaveBeenCalledTimes(20);
    expect(fetchers.fetchBalanceSheet).toHaveBeenCalledTimes(20);
  });

  it('defaults batch_size to 20 when omitted', async () => {
    await seedWatchlist(25);
    const res = await handle(req({}));
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body.processed).toHaveLength(20);
    expect(body.next_cursor).toBe('SYM020');
  });

  it('defaults fractional batch_size below 1 instead of completing without progress', async () => {
    await seedWatchlist(25);
    const res = await handle(req({ batch_size: 0.5 }));
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();

    expect(body.processed).toHaveLength(20);
    expect(body.next_cursor).toBe('SYM020');
  });

  it('tolerates empty / missing JSON body (uses defaults)', async () => {
    await seedWatchlist(3);
    const noBody = new Request('https://w/admin/backfill-fundamentals', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handle(noBody);
    expect(res.status).toBe(200);
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body.processed).toEqual(['SYM001', 'SYM002', 'SYM003']);
    expect(body.next_cursor).toBeNull();
  });
});

describe('handleAdminBackfillFundamentals - cursor pagination', () => {
  it('cursor continues after a previous batch', async () => {
    await seedWatchlist(25);
    const res1 = await handle(req({ batch_size: 20 }));
    const body1 = await res1.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body1.next_cursor).toBe('SYM020');

    const res2 = await handle(req({ batch_size: 20, cursor: body1.next_cursor }));
    const body2 = await res2.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body2.processed).toEqual(['SYM021', 'SYM022', 'SYM023', 'SYM024', 'SYM025']);
  });

  it('last batch returns next_cursor null', async () => {
    await seedWatchlist(25);
    const res2 = await handle(req({ batch_size: 20, cursor: 'SYM020' }));
    const body2 = await res2.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body2.processed).toHaveLength(5);
    expect(body2.next_cursor).toBeNull();
  });

  it('exact-multiple boundary: 20 symbols, batch_size 20 returns null cursor', async () => {
    await seedWatchlist(20);
    const res = await handle(req({ batch_size: 20 }));
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body.processed).toHaveLength(20);
    expect(body.next_cursor).toBeNull();
  });

  it('empty watchlist returns empty processed and null cursor', async () => {
    const res = await handle(req({ batch_size: 20 }));
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body.processed).toEqual([]);
    expect(body.next_cursor).toBeNull();
  });
});

describe('handleAdminBackfillFundamentals - error isolation', () => {
  it('per-symbol failure goes to errors[] and does not abort batch', async () => {
    await seedWatchlist(3);

    fetchers.fetchFinancialStatements.mockImplementation(async (_env: unknown, symbol: unknown) => {
      if (symbol === 'SYM002') throw new Error('FinMind 429');
    });

    const res = await handle(req({ batch_size: 20 }));
    expect(res.status).toBe(200);
    const body = await res.json<{
      processed: string[];
      next_cursor: string | null;
      errors: { symbol: string; error: string }[];
    }>();

    expect(body.processed).toEqual(['SYM001', 'SYM003']);
    expect(body.errors).toEqual([{ symbol: 'SYM002', error: 'FinMind 429' }]);
    expect(body.next_cursor).toBeNull();

    expect(fetchers.fetchValuation).toHaveBeenCalledWith(env, 'SYM003', expect.any(String));
  });

  it('failed symbol is excluded from processed but batch advances cursor normally', async () => {
    await seedWatchlist(25);
    fetchers.fetchValuation.mockImplementation(async (_env: unknown, symbol: unknown) => {
      if (symbol === 'SYM001') throw new Error('boom');
    });

    const res = await handle(req({ batch_size: 20 }));
    const body = await res.json<{
      processed: string[];
      next_cursor: string | null;
      errors: { symbol: string; error: string }[];
    }>();

    expect(body.processed).not.toContain('SYM001');
    expect(body.processed).toHaveLength(19);
    expect(body.errors).toEqual([{ symbol: 'SYM001', error: 'boom' }]);
    expect(body.next_cursor).toBe('SYM020');
  });

  it('fetcher result ok=false is treated as a per-symbol failure', async () => {
    await seedWatchlist(3);
    fetchers.fetchValuation.mockImplementation(async (_env: unknown, symbol: unknown) => {
      if (symbol === 'SYM002') {
        return { ok: false, symbol: 'SYM002', rowsWritten: 0, error: 'FinMind API error' };
      }
      return { ok: true, symbol, rowsWritten: 1, error: null };
    });

    const res = await handle(req({ batch_size: 20 }));
    const body = await res.json<{
      processed: string[];
      errors: { symbol: string; error: string }[];
    }>();

    expect(body.processed).toEqual(['SYM001', 'SYM003']);
    expect(body.errors).toEqual([{ symbol: 'SYM002', error: 'FinMind API error' }]);
  });
});
