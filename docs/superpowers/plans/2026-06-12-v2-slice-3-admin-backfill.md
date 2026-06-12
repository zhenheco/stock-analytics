# Plan — v2 Slice 3: Admin backfill endpoint (`POST /admin/backfill-fundamentals`)

> **For agentic workers:** REQUIRED SUB-SKILL — invoke `superpowers:test-driven-development` before writing any code in this plan. Every task is RED → GREEN → COMMIT. Do not write implementation before its failing test exists and has been confirmed failing. Do not batch multiple tasks into one commit.

**Issue**: #24 (GitHub) — v2 Slice 3
**Spec**: `docs/superpowers/specs/2026-06-12-v2-investor-flow-design.md` (§Slice 3, User story #14, §Implementation Decisions API contract)
**Date**: 2026-06-12

---

## Goal

Add an authenticated admin endpoint that backfills 3 years of valuation, 24 months of monthly revenue, and 8 quarters of financial statements + balance sheet for watchlist symbols, in cursor-paginated batches, so historical fundamentals exist for percentile calculation without hitting FinMind rate limits. The endpoint orchestrates the slice-2 fetchers; it does NOT parse FinMind responses itself.

## Architecture

```
POST /admin/backfill-fundamentals
  ├─ verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)   ← missing/wrong → 401
  ├─ parse JSON body { batch_size?=20, cursor? }
  ├─ SELECT symbol FROM watchlist
  │     WHERE (cursor IS NULL OR symbol > cursor)
  │     ORDER BY symbol ASC
  │     LIMIT batch_size + 1                              ← +1 row = "is there a next page?" probe
  ├─ for each symbol in the first `batch_size`:
  │     try:
  │       await fetchValuation(env, symbol, <3y ago date>)
  │       await fetchMonthRevenue(env, symbol, <24m ago month>)
  │       await fetchFinancialStatements(env, symbol, <8q ago quarter>)
  │       await fetchBalanceSheet(env, symbol, <8q ago quarter>)
  │       processed.push(symbol)
  │     catch (e):
  │       errors.push({ symbol, error: e.message })       ← isolate failure, continue batch
  └─ next_cursor = (probe row existed) ? lastProcessableSymbol : null
     → { processed, next_cursor, errors }
```

**Module**: `apps/worker/src/http/admin-backfill.ts` (new, single exported handler `handleAdminBackfillFundamentals`).
**Wiring**: `apps/worker/src/http/router.ts` adds `POST /admin/backfill-fundamentals` route; mirrors the `admin-candidate-run` registration style.
**Date math**: pure helper functions inside the module (no library) — `threeYearsAgoDate(now)`, `twentyFourMonthsAgoMonth(now)`, `eightQuartersAgoQuarter(now)`. Computed from a single injectable `now` for deterministic tests.

## Tech Stack

- Cloudflare Workers + D1 (`env.DB`), TypeScript strict.
- Test runner: vitest `@cloudflare/vitest-pool-workers`, `import { env } from 'cloudflare:test'`.
- Run tests: `pnpm --filter worker test` (per-package `vitest run`) from repo root, or `pnpm test` for all packages.
- Prepared statements only (`.prepare().bind()`), no string-concat SQL.

## Pre-flight (read before coding — match these conventions)

| Concern | Reference file:line | What to mirror |
|---|---|---|
| Auth | `apps/worker/src/http/admin.ts:6` `verifyAdminAuth` | `if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) return 401` |
| 401 JSON shape | `apps/worker/src/http/admin-candidate-run.ts:9-13` | `{ ok: false, error: 'unauthorized' }`, `content-type: application/json` |
| Router registration | `apps/worker/src/http/router.ts:51-53` | add `if (pathname === '/admin/backfill-fundamentals' && method === 'POST')` |
| Watchlist ordering | `apps/worker/migrations/0001_init_schema.sql:7` `watchlist.symbol TEXT PRIMARY KEY` | `ORDER BY symbol ASC` |
| Test auth setup | `tests/http/admin-stock-profile-backfill.test.ts:35` | `(env as ...).ADMIN_BEARER_TOKEN = TOKEN` in beforeEach |
| Mock orchestration deps | `tests/http/admin-stock-profile-backfill.test.ts:15-34` (stubGlobal) → here use `vi.mock` of `../../src/ingest/fundamentals` | assert orchestration, not FinMind parsing |
| Migration helper | `tests/apply-migrations.ts:31` `applyAllMigrations(env.DB)` | call in beforeEach |

**Blocker dependency note (verify before starting):**
- Slice 1 (migration 0011) must be merged: `tests/apply-migrations.ts` must already import `0011_*.sql?raw`. The backfill endpoint itself does not read the new tables, but the slice-2 fetchers it calls write to them — and these tests mock the fetchers, so migration 0011 is NOT strictly required for *these* tests to pass. Still confirm the watchlist table exists in the test DB (it does, from 0001).
- Slice 2 (`apps/worker/src/ingest/fundamentals.ts`) must exist and export `fetchValuation`, `fetchMonthRevenue`, `fetchFinancialStatements`, `fetchBalanceSheet`. **Verify the exact exported signatures before writing the import.** Per the locked contract they are `(env, symbol, startX)`. If slice 2 adapted argument order/names, this plan's call sites and the `vi.mock` factory must match the real exports — adjust and note the deviation.

---

## Task 1 — Date-window helper functions (pure, deterministic)

These compute the FinMind `start` arguments from a reference `now`. Isolated first so cursor/error logic tests don't depend on real dates.

### 1.1 RED — write failing test

Create `apps/worker/tests/http/admin-backfill-dates.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import {
  threeYearsAgoDate,
  twentyFourMonthsAgoMonth,
  eightQuartersAgoQuarter,
} from '../../src/http/admin-backfill';

describe('admin-backfill date windows', () => {
  const now = new Date('2026-06-12T00:00:00Z');

  it('threeYearsAgoDate returns YYYY-MM-DD three years before now', () => {
    expect(threeYearsAgoDate(now)).toBe('2023-06-12');
  });

  it('twentyFourMonthsAgoMonth returns YYYY-MM 24 months before now', () => {
    // 2026-06 minus 24 months = 2024-06
    expect(twentyFourMonthsAgoMonth(now)).toBe('2024-06');
  });

  it('eightQuartersAgoQuarter returns YYYY-Qn eight quarters before now', () => {
    // 2026-06 is Q2 2026; 8 quarters back = Q2 2024
    expect(eightQuartersAgoQuarter(now)).toBe('2024-Q2');
  });

  it('eightQuartersAgoQuarter wraps year boundary correctly', () => {
    // 2026-01 is Q1 2026; 8 quarters back = Q1 2024
    expect(eightQuartersAgoQuarter(new Date('2026-01-15T00:00:00Z'))).toBe('2024-Q1');
  });

  it('eightQuartersAgoQuarter handles mid-year non-aligned month', () => {
    // 2026-08 is Q3 2026; 8 quarters back = Q3 2024
    expect(eightQuartersAgoQuarter(new Date('2026-08-01T00:00:00Z'))).toBe('2024-Q3');
  });
});
```

### 1.2 Run verify FAIL

```
pnpm --filter worker test admin-backfill-dates
```

Expected: FAIL — `admin-backfill.ts` does not exist / exports undefined (`Cannot find module` or `threeYearsAgoDate is not a function`).

### 1.3 GREEN — minimal impl

Create `apps/worker/src/http/admin-backfill.ts` (date helpers only for now):

```ts
function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

/** YYYY-MM-DD, exactly three years before `now` (UTC). */
export function threeYearsAgoDate(now: Date): string {
  const y = now.getUTCFullYear() - 3;
  const m = pad2(now.getUTCMonth() + 1);
  const d = pad2(now.getUTCDate());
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
  const currentQuarterIndex =
    now.getUTCFullYear() * 4 + Math.floor(now.getUTCMonth() / 3);
  const target = currentQuarterIndex - 8;
  const y = Math.floor(target / 4);
  const q = (target % 4) + 1;
  return `${y}-Q${q}`;
}
```

### 1.4 Run verify PASS

```
pnpm --filter worker test admin-backfill-dates
```

Expected: PASS (5 tests).

### 1.5 COMMIT

```
git add apps/worker/src/http/admin-backfill.ts apps/worker/tests/http/admin-backfill-dates.test.ts
git commit -m "feat: 新增 backfill 日期視窗計算工具函式"
```

---

## Task 2 — Endpoint: auth + body parsing + single-batch processing

### 2.1 RED — write failing test

Create `apps/worker/tests/http/admin-backfill.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

// Mock the slice-2 fetchers. Tests assert orchestration (auth, cursor,
// error isolation), NOT FinMind parsing — slice 2 covers parsing.
const fetchValuation = vi.fn(async () => {});
const fetchMonthRevenue = vi.fn(async () => {});
const fetchFinancialStatements = vi.fn(async () => {});
const fetchBalanceSheet = vi.fn(async () => {});

vi.mock('../../src/ingest/fundamentals', () => ({
  fetchValuation: (...a: unknown[]) => fetchValuation(...a),
  fetchMonthRevenue: (...a: unknown[]) => fetchMonthRevenue(...a),
  fetchFinancialStatements: (...a: unknown[]) => fetchFinancialStatements(...a),
  fetchBalanceSheet: (...a: unknown[]) => fetchBalanceSheet(...a),
}));

import { handleAdminBackfillFundamentals } from '../../src/http/admin-backfill';

const TOKEN = 'test-admin-token';

/** Insert N watchlist symbols ordered: SYM001..SYMnnn. */
async function seedWatchlist(count: number): Promise<void> {
  const stmts = [];
  for (let i = 1; i <= count; i++) {
    const sym = `SYM${String(i).padStart(3, '0')}`;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO watchlist (symbol, name) VALUES (?, ?)`,
      ).bind(sym, `name-${sym}`),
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
  fetchValuation.mockClear().mockResolvedValue(undefined);
  fetchMonthRevenue.mockClear().mockResolvedValue(undefined);
  fetchFinancialStatements.mockClear().mockResolvedValue(undefined);
  fetchBalanceSheet.mockClear().mockResolvedValue(undefined);
  (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN = TOKEN;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('handleAdminBackfillFundamentals — auth + single batch', () => {
  it('401 when Bearer header missing', async () => {
    await seedWatchlist(3);
    const res = await handleAdminBackfillFundamentals(req({ batch_size: 20 }, false), env);
    expect(res.status).toBe(401);
    expect(fetchValuation).not.toHaveBeenCalled();
  });

  it('401 when Bearer token wrong', async () => {
    await seedWatchlist(3);
    const bad = new Request('https://w/admin/backfill-fundamentals', {
      method: 'POST',
      headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
      body: JSON.stringify({ batch_size: 20 }),
    });
    const res = await handleAdminBackfillFundamentals(bad, env);
    expect(res.status).toBe(401);
  });

  it('batch_size=20 processes first 20 watchlist symbols and returns next_cursor', async () => {
    await seedWatchlist(25);
    const res = await handleAdminBackfillFundamentals(req({ batch_size: 20 }), env);
    expect(res.status).toBe(200);
    const body = await res.json<{
      processed: string[];
      next_cursor: string | null;
      errors: { symbol: string; error: string }[];
    }>();

    expect(body.processed).toHaveLength(20);
    expect(body.processed[0]).toBe('SYM001');
    expect(body.processed[19]).toBe('SYM020');
    expect(body.next_cursor).toBe('SYM020'); // more remain (SYM021..025)
    expect(body.errors).toEqual([]);

    // each symbol triggers all four fetchers
    expect(fetchValuation).toHaveBeenCalledTimes(20);
    expect(fetchMonthRevenue).toHaveBeenCalledTimes(20);
    expect(fetchFinancialStatements).toHaveBeenCalledTimes(20);
    expect(fetchBalanceSheet).toHaveBeenCalledTimes(20);
  });

  it('defaults batch_size to 20 when omitted', async () => {
    await seedWatchlist(25);
    const res = await handleAdminBackfillFundamentals(req({}), env);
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
    const res = await handleAdminBackfillFundamentals(noBody, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body.processed).toEqual(['SYM001', 'SYM002', 'SYM003']);
    expect(body.next_cursor).toBeNull();
  });
});
```

### 2.2 Run verify FAIL

```
pnpm --filter worker test http/admin-backfill.test
```

Expected: FAIL — `handleAdminBackfillFundamentals is not a function` (not yet exported).

### 2.3 GREEN — minimal impl

Append to `apps/worker/src/http/admin-backfill.ts` (add imports at top of file, handler below the date helpers):

```ts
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

async function parseBody(request: Request): Promise<BackfillRequestBody> {
  try {
    const raw = (await request.json()) as unknown;
    if (raw && typeof raw === 'object') return raw as BackfillRequestBody;
  } catch {
    // empty / malformed body → fall through to defaults
  }
  return {};
}

function clampBatchSize(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_BATCH_SIZE;
  }
  return Math.min(Math.floor(value), MAX_BATCH_SIZE);
}

export async function handleAdminBackfillFundamentals(
  request: Request,
  env: Env,
  now: Date = new Date(),
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401,
      headers: JSON_HEADERS,
    });
  }

  const body = await parseBody(request);
  const batchSize = clampBatchSize(body.batch_size);
  const cursor = typeof body.cursor === 'string' && body.cursor.length > 0
    ? body.cursor
    : null;

  // Fetch batchSize + 1 so the extra row tells us whether a next page exists.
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
      await fetchValuation(env, symbol, valuationStart);
      await fetchMonthRevenue(env, symbol, monthStart);
      await fetchFinancialStatements(env, symbol, quarterStart);
      await fetchBalanceSheet(env, symbol, quarterStart);
      processed.push(symbol);
    } catch (err) {
      errors.push({ symbol, error: (err as Error).message });
    }
  }

  const nextCursor = hasMore && batch.length > 0
    ? batch[batch.length - 1]
    : null;

  const result: BackfillResult = { processed, next_cursor: nextCursor, errors };
  return new Response(JSON.stringify(result), { status: 200, headers: JSON_HEADERS });
}
```

> Note: handler signature takes an optional `now` param defaulting to `new Date()` so cursor/error tests stay deterministic and the router passes nothing. The four fetchers are called sequentially (await each) so a mid-symbol failure is caught per-symbol; FinMind quota safety relies on slice-2 fetchers' own retry/logging, not on this orchestrator.

### 2.4 Run verify PASS

```
pnpm --filter worker test http/admin-backfill.test
```

Expected: PASS (auth + single-batch suite). The date-window test from Task 1 still passes (same file).

### 2.5 COMMIT

```
git add apps/worker/src/http/admin-backfill.ts apps/worker/tests/http/admin-backfill.test.ts
git commit -m "feat: 新增 backfill 端點 auth 與單批處理"
```

---

## Task 3 — Cursor pagination continuation + last-batch null

### 3.1 RED — write failing test

Append to `apps/worker/tests/http/admin-backfill.test.ts` a new describe block:

```ts
describe('handleAdminBackfillFundamentals — cursor pagination', () => {
  it('cursor continues after a previous batch', async () => {
    await seedWatchlist(25);
    // first batch
    const res1 = await handleAdminBackfillFundamentals(req({ batch_size: 20 }), env);
    const body1 = await res1.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body1.next_cursor).toBe('SYM020');

    // second batch starting after cursor
    const res2 = await handleAdminBackfillFundamentals(
      req({ batch_size: 20, cursor: body1.next_cursor }),
      env,
    );
    const body2 = await res2.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body2.processed).toEqual([
      'SYM021', 'SYM022', 'SYM023', 'SYM024', 'SYM025',
    ]);
  });

  it('last batch returns next_cursor null', async () => {
    await seedWatchlist(25);
    const res2 = await handleAdminBackfillFundamentals(
      req({ batch_size: 20, cursor: 'SYM020' }),
      env,
    );
    const body2 = await res2.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body2.processed).toHaveLength(5);
    expect(body2.next_cursor).toBeNull(); // no more rows after SYM025
  });

  it('exact-multiple boundary: 20 symbols, batch_size 20 → null cursor', async () => {
    await seedWatchlist(20);
    const res = await handleAdminBackfillFundamentals(req({ batch_size: 20 }), env);
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body.processed).toHaveLength(20);
    expect(body.next_cursor).toBeNull(); // no 21st row, so no next page
  });

  it('empty watchlist returns empty processed and null cursor', async () => {
    const res = await handleAdminBackfillFundamentals(req({ batch_size: 20 }), env);
    const body = await res.json<{ processed: string[]; next_cursor: string | null }>();
    expect(body.processed).toEqual([]);
    expect(body.next_cursor).toBeNull();
  });
});
```

### 3.2 Run verify

```
pnpm --filter worker test http/admin-backfill.test
```

Expected: PASS — the Task 2 implementation already satisfies cursor logic via the `batchSize + 1` probe and `symbol > cursor`. These tests are the regression net proving the contract's pagination acceptance criteria. (If the exact-multiple boundary test fails, the probe logic is wrong — fix `hasMore` before proceeding. This is the most likely place a bug hides.)

### 3.3 COMMIT

```
git add apps/worker/tests/http/admin-backfill.test.ts
git commit -m "test: 補 backfill cursor 分頁與末批邊界測試"
```

---

## Task 4 — Per-symbol error isolation

### 4.1 RED — write failing test

Append a new describe block to `apps/worker/tests/http/admin-backfill.test.ts`:

```ts
describe('handleAdminBackfillFundamentals — error isolation', () => {
  it('per-symbol failure goes to errors[] and does not abort batch', async () => {
    await seedWatchlist(3); // SYM001, SYM002, SYM003

    // Make fetchFinancialStatements throw only for SYM002.
    fetchFinancialStatements.mockImplementation(async (_env: unknown, symbol: string) => {
      if (symbol === 'SYM002') throw new Error('FinMind 429');
    });

    const res = await handleAdminBackfillFundamentals(req({ batch_size: 20 }), env);
    expect(res.status).toBe(200);
    const body = await res.json<{
      processed: string[];
      next_cursor: string | null;
      errors: { symbol: string; error: string }[];
    }>();

    expect(body.processed).toEqual(['SYM001', 'SYM003']);
    expect(body.errors).toEqual([{ symbol: 'SYM002', error: 'FinMind 429' }]);
    expect(body.next_cursor).toBeNull();

    // SYM003 still ran all fetchers despite SYM002 failing → batch not aborted.
    expect(fetchValuation).toHaveBeenCalledWith(env, 'SYM003', expect.any(String));
  });

  it('failed symbol is excluded from processed but batch advances cursor normally', async () => {
    await seedWatchlist(25);
    fetchValuation.mockImplementation(async (_env: unknown, symbol: string) => {
      if (symbol === 'SYM001') throw new Error('boom');
    });

    const res = await handleAdminBackfillFundamentals(req({ batch_size: 20 }), env);
    const body = await res.json<{
      processed: string[];
      next_cursor: string | null;
      errors: { symbol: string; error: string }[];
    }>();

    expect(body.processed).not.toContain('SYM001');
    expect(body.processed).toHaveLength(19);
    expect(body.errors).toEqual([{ symbol: 'SYM001', error: 'boom' }]);
    // cursor still based on last symbol in batch window, not last *processed*
    expect(body.next_cursor).toBe('SYM020');
  });
});
```

### 4.2 Run verify

```
pnpm --filter worker test http/admin-backfill.test
```

Expected: PASS — the try/catch in Task 2 already isolates per-symbol failures. These tests lock the acceptance criterion "single symbol failure → errors array, batch not aborted" and the subtle invariant that `next_cursor` derives from the batch window (last selected symbol), not the last *successfully processed* symbol — otherwise a failure at the batch tail would re-process the same symbol forever.

> If the second test fails on `next_cursor`, it means the impl derived the cursor from `processed[last]` instead of `batch[last]`. Fix the impl: cursor MUST come from the batch window (`batch[batch.length - 1]`), confirmed by Task 2 code.

### 4.3 COMMIT

```
git add apps/worker/tests/http/admin-backfill.test.ts
git commit -m "test: 補 backfill 單 symbol 失敗隔離測試"
```

---

## Task 5 — Wire route into router

### 5.1 RED — write failing test

Create `apps/worker/tests/http/admin-backfill-route.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

vi.mock('../../src/ingest/fundamentals', () => ({
  fetchValuation: vi.fn(async () => {}),
  fetchMonthRevenue: vi.fn(async () => {}),
  fetchFinancialStatements: vi.fn(async () => {}),
  fetchBalanceSheet: vi.fn(async () => {}),
}));

import { route } from '../../src/http/router';

const TOKEN = 'test-admin-token';

beforeEach(async () => {
  await applyAllMigrations(env.DB);
  await env.DB.exec('DELETE FROM watchlist');
  await env.DB.prepare(`INSERT INTO watchlist (symbol, name) VALUES ('AAA', 'a'), ('BBB', 'b')`).run();
  (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN = TOKEN;
});

afterEach(() => vi.clearAllMocks());

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

describe('router → /admin/backfill-fundamentals', () => {
  it('routes POST with auth to the handler (200)', async () => {
    const req = new Request('https://w/admin/backfill-fundamentals', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ batch_size: 20 }),
    });
    const res = await route(req, env, ctx);
    expect(res.status).toBe(200);
    const body = await res.json<{ processed: string[] }>();
    expect(body.processed).toEqual(['AAA', 'BBB']);
  });

  it('routes unauthenticated POST to 401', async () => {
    const req = new Request('https://w/admin/backfill-fundamentals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch_size: 20 }),
    });
    const res = await route(req, env, ctx);
    expect(res.status).toBe(401);
  });

  it('GET to the path falls through to 404', async () => {
    const req = new Request('https://w/admin/backfill-fundamentals', { method: 'GET' });
    const res = await route(req, env, ctx);
    expect(res.status).toBe(404);
  });
});
```

### 5.2 Run verify FAIL

```
pnpm --filter worker test http/admin-backfill-route.test
```

Expected: FAIL — route not registered, POST returns 404 instead of 200/401.

### 5.3 GREEN — minimal impl

Edit `apps/worker/src/http/router.ts`. Add import alongside the existing handler imports (after line 11, before the `admin-watchlist` block):

```ts
import { handleAdminBackfillFundamentals } from './admin-backfill';
```

Add the route registration after the `/admin/candidate/run` block (after line 53):

```ts
  if (url.pathname === '/admin/backfill-fundamentals' && request.method === 'POST') {
    return handleAdminBackfillFundamentals(request, env);
  }
```

### 5.4 Run verify PASS

```
pnpm --filter worker test http/admin-backfill-route.test
```

Expected: PASS (3 tests).

### 5.5 COMMIT

```
git add apps/worker/src/http/router.ts apps/worker/tests/http/admin-backfill-route.test.ts
git commit -m "feat: 註冊 backfill-fundamentals 路由"
```

---

## Task 6 — Full-suite regression + typecheck

### 6.1 Run full worker test suite

```
pnpm --filter worker test
```

Expected: ALL pass, including pre-existing tests (no regression). Specifically confirm `tests/http/admin-watchlist.test.ts` and other admin tests are unaffected.

### 6.2 Typecheck

```
pnpm --filter worker exec tsc --noEmit
```

(If the worker package defines a `typecheck` script, prefer `pnpm --filter worker typecheck`; verify in `apps/worker/package.json` first.)

Expected: 0 errors. Watch for: the `vi.mock` factory argument types matching the real `fundamentals.ts` export signatures.

### 6.3 COMMIT (only if any fixup was needed)

```
git add -A
git commit -m "test: backfill 全套回歸與型別檢查通過"
```

---

## Acceptance criteria mapping (issue #24)

| Criterion | Covered by |
|---|---|
| Missing/bad bearer → 401 | Task 2 (`401 when Bearer header missing` / `wrong`), Task 5 (route 401) |
| `batch_size=20` processes first 20 watchlist symbols, returns `next_cursor` | Task 2 (`batch_size=20 processes first 20...`) |
| cursor continues next batch | Task 3 (`cursor continues after a previous batch`) |
| last batch `next_cursor: null` | Task 3 (`last batch returns next_cursor null`, exact-multiple boundary) |
| per-symbol errors don't abort batch | Task 4 (both error-isolation tests) |
| default batch_size = 20 | Task 2 (`defaults batch_size to 20 when omitted`) |

## Definition of done

- [ ] All 6 tasks committed (test-first ordering verifiable in `git log --oneline`).
- [ ] `pnpm --filter worker test` green (new + pre-existing).
- [ ] `tsc --noEmit` clean.
- [ ] Route reachable: `POST /admin/backfill-fundamentals` with valid bearer returns `{processed, next_cursor, errors}`.
- [ ] No string-concat SQL; only `.prepare().bind()`.
- [ ] `vi.mock('../../src/ingest/fundamentals')` used — tests assert orchestration, never FinMind parsing.

## Cross-review gate (per global rules)

After Task 6: dispatch Codex `-r --uncommitted` review → fix 🔴 → re-review (max 3 rounds, 0 red to proceed). Then 4-item self-review (security / TS strict / error handling / i18n) and `/destructive-qa` before `/push`.
