# Plan — v2 Slice 2: FinMind 基本面 fetchers (`ingest/fundamentals.ts`)

> **For agentic workers:** REQUIRED SUB-SKILL — invoke `superpowers:test-driven-development` and follow it for **every** task below. Each task is one strict red→green cycle: write the failing test (full code given) → run the exact command → confirm it fails for the stated reason → write the minimal implementation (full code given) → run the same command → confirm green → commit with the exact message. Do **not** batch multiple fetchers into one commit. Do **not** write implementation before its test fails. Prepared statements only (`.prepare().bind()`), no string-concat SQL, no hardcoded secrets.

---

## Goal

Implement `apps/worker/src/ingest/fundamentals.ts` with 4 FinMind fetchers that parse mock dataset responses into D1 rows, compute `revenue_yoy` and `roe_ttm`, log every run to `ingest_jobs`, and **never throw to the caller** (API errors → logged `ingest_jobs` row + error result object). Satisfies GitHub issue #23 / spec Slice 2 (User stories #13, #16).

This slice is **fetchers only**. It does NOT touch the candidate pipeline, the screen module, crons, or the admin backfill endpoint (those are slices 3–7). It only reads FinMind and writes the three new fundamentals tables created by migration 0011 (slice 1).

## Architecture

- **Reuse the existing generic FinMind client style.** `apps/worker/src/ingest/finmind.ts` defines a private `finmindFetch<T>(token, dataset, stockId, startDate, endDate)` helper (`finmind.ts:34-56`). It is **not exported**. Per the locked contract ("reuse its fetch helper if exported, else mirror its style"), we will **mirror** that helper as a small private `finmindFetch<T>` inside `fundamentals.ts` with the identical signature, base URL, header, and `status !== 200 → throw` contract. We do NOT export it from `finmind.ts` (that would be an out-of-scope edit to a neighbouring file). The mirrored helper throws on FinMind error exactly like the original; each public fetcher catches that throw and converts it to an `ingest_jobs` failure + error result (the original `finmindFetch` throws; our public boundary swallows).
- **Job logging** reuses `apps/worker/src/lib/job-logger.ts` (`startJob(db, source) → jobId`, `finishJob(db, jobId, status, itemsFetched, error?)`). Source string convention mirrors `after-market.ts:33` (`after-market:${symbol}`) → we use `fundamentals-{kind}:${symbol}`.
- **D1 writes via `db.batch(...)`** of prepared `INSERT ... ON CONFLICT ... DO UPDATE` statements — same pattern as `candidate/pipeline.ts:42-90`. Batches are ≤100 statements (spec §邊界/效能); our per-symbol fetch windows are far below 100 rows, so a single batch per call suffices, but we guard with a 100-chunk helper anyway for backfill safety (slice 3 calls these with multi-year windows).
- **Return type**: every fetcher returns a discriminated result object, never throws:
  ```ts
  export interface FetchResult {
    ok: boolean;
    symbol: string;
    rowsWritten: number;
    error: string | null;
  }
  ```
- **Compute rules**:
  - `revenue_yoy`: FinMind `TaiwanStockMonthRevenue` does **not** ship a YoY field (it returns `revenue`, `revenue_month`, `revenue_year` only). **Self-compute** YoY = `(thisMonthRevenue - sameMonthPriorYearRevenue) / sameMonthPriorYearRevenue`. Prior-year revenue is sourced from (a) other rows in the same fetched batch if present, else (b) a `SELECT revenue FROM fundamentals_monthly WHERE symbol=? AND month=?` lookup of the already-in-DB prior-year month. If prior-year revenue is missing or 0 → `revenue_yoy = NULL` (fail-open on the derived metric, not the row). `revenue_mom` = `(thisMonth - priorMonth) / priorMonth` with the same NULL rules, sourced same way.
  - `roe_ttm` = `sum(last 4 quarters net_income) / latest-quarter equity`. Recomputed and written on **both** `fetchFinancialStatements` (which writes `net_income`) **and** `fetchBalanceSheet` (which writes `equity`), because either input can be the one that completes a quarter. After upserting the new quarter rows, re-read the latest ≤4 quarters for that symbol from `fundamentals_quarterly`, sum available `net_income`, divide by the latest non-null `equity`, write back `roe_ttm` for the latest quarter. If `<4` quarters of `net_income` available OR `equity` null/0 → `roe_ttm = NULL`.

## Tech Stack

Cloudflare Workers + D1, TypeScript strict. Tests: `vitest` (pool-workers) via `cloudflare:test` `env.DB`. FinMind REST `https://api.finmindtrade.com/api/v4/data`. Run all tests from **repo root** with `pnpm test` (root script `pnpm -r test`); the focused command is `pnpm --filter worker test <path>`.

---

## FinMind dataset field mappings (pinned — do not deviate)

These are load-bearing. The tests below mock exactly these shapes.

### 1. `TaiwanStockMonthRevenue` → `fundamentals_monthly`
Wide-format. One row per month. Fields used:
| FinMind field | Type | Use |
|---|---|---|
| `stock_id` | string | symbol |
| `date` | `YYYY-MM-DD` (e.g. `2024-01-10`) | derive `month = date.slice(0,7)` → `'2024-01'` |
| `revenue` | number (TWD) | `revenue` |
| `revenue_year`, `revenue_month` | number | **cross-check only**; `month` is derived from `date` (revenue_month is the *reported* month). Use `String(revenue_year)+'-'+String(revenue_month).padStart(2,'0')` as the authoritative `month` key (FinMind's `date` is the announcement date, which can fall in the *next* calendar month). |
| (no YoY field) | — | self-compute per Architecture |

> **Mapping decision A:** `month` PK value = `revenue_year`/`revenue_month` (the fiscal month), NOT `date.slice(0,7)`. FinMind's `date` is the publish/announce date (Jan revenue announced ~Feb 10), so using `date` would misfile the row. Pinned.

### 2. `TaiwanStockFinancialStatements` → `fundamentals_quarterly` (eps, gross_margin, operating_margin, net_income)
**Long-format**: one row per `(date, type)` pair, value in `value`. Fields: `stock_id`, `date` (`YYYY-MM-DD` quarter-end, e.g. `2024-03-31`), `type` (string), `value` (number), `origin_name`.
`type` values we consume and the mapping:
| `type` | meaning | feeds |
|---|---|---|
| `Revenue` | 營業收入 | gross/operating margin denominator |
| `CostOfGoodsSold` | 營業成本 | gross_profit fallback |
| `GrossProfit` | 營業毛利 | `gross_margin = GrossProfit / Revenue` |
| `OperatingIncome` | 營業利益 | `operating_margin = OperatingIncome / Revenue` |
| `IncomeAfterTaxes` | 稅後淨利 | `net_income` |
| `EPS` | 每股盈餘 | `eps` |

> **Mapping decision B (margins derived, not direct):** FinMind FS does not ship a ready margin ratio. We derive `gross_margin = GrossProfit / Revenue` and `operating_margin = OperatingIncome / Revenue`. If `GrossProfit` is absent but `Revenue` and `CostOfGoodsSold` are present, fallback `gross_margin = (Revenue - CostOfGoodsSold) / Revenue`. If `Revenue` is 0/absent → margin = `NULL`. Pinned.
>
> **Mapping decision C (net income type):** Taiwan IFRS FinMind uses `IncomeAfterTaxes` for 稅後淨利. We map that to `net_income`. (Some symbols also emit `EquityAttributableToOwnersOfParent`-style rows; we ignore those and use `IncomeAfterTaxes`.) Pinned.
>
> **Mapping decision D (quarter key):** `quarter` PK value derived from `date`: month 3→Q1, 6→Q2, 9→Q3, 12→Q4. Format `'<year>-Q<n>'` e.g. `'2024-Q1'`. A helper `quarterKeyFromDate(date)` does this. Pinned.

### 3. `TaiwanStockBalanceSheet` → `fundamentals_quarterly.equity` (+ recompute roe_ttm)
Long-format, same shape as FS. `type` we consume:
| `type` | meaning | feeds |
|---|---|---|
| `Equity` | 權益總額 / 權益總計 | `equity` |

> **Mapping decision E (equity type):** FinMind balance-sheet long rows use `type = 'Equity'` for 權益總計. Map to `equity`. If absent, leave the column untouched (do not overwrite an existing value with NULL — use `COALESCE`-style upsert that only sets equity when the incoming value is non-null). Pinned.

### 4. `TaiwanStockPER` → `valuation_daily`
Wide-format, one row per trading day. Fields: `stock_id`, `date` (`YYYY-MM-DD`), `PER` (number), `PBR` (number), `dividend_yield` (number, percent).
| FinMind field | column |
|---|---|
| `date` | `date` |
| `PER` | `per` |
| `PBR` | `pbr` |
| `dividend_yield` | `dividend_yield` |

> **Mapping decision F:** store `dividend_yield` as FinMind returns it (already a percent number, e.g. `2.5` = 2.5%). No /100 conversion. Pinned. Downstream percentile logic (slice 5) consumes the raw stored value consistently.

---

## Locked contract — table schemas (from slice 1 migration 0011, assumed applied)

```
fundamentals_monthly(symbol TEXT, month TEXT 'YYYY-MM', revenue REAL, revenue_yoy REAL, revenue_mom REAL, fetched_at DATETIME, PK(symbol,month))
fundamentals_quarterly(symbol TEXT, quarter TEXT 'YYYY-Qn', eps REAL, gross_margin REAL, operating_margin REAL, net_income REAL, equity REAL, roe_ttm REAL, fetched_at DATETIME, PK(symbol,quarter))
valuation_daily(symbol TEXT, date TEXT, per REAL, pbr REAL, dividend_yield REAL, fetched_at DATETIME, PK(symbol,date), INDEX(symbol, date DESC))
```

> **PREREQUISITE (slice 1 dependency):** `apps/worker/tests/apply-migrations.ts` must already import & order `0011_*.sql` (slice 1 adds it to `orderedMigrations`). **Task 0 below verifies this and fails loud if missing** — do not silently proceed; if 0011 is absent, slice 1 is not done and this slice is blocked.

---

## Signatures (locked names; params adapted to existing client style)

The contract names `fetchMonthRevenue` / `fetchFinancialStatements` / `fetchBalanceSheet` / `fetchValuation`. The existing finmind client takes `(token, stockId, startDate, endDate)` and callers pass `env.FINMIND_TOKEN`. For job logging + D1 writes the fetchers need `db`. We therefore take `(env, symbol, start)` and read `env.DB` + `env.FINMIND_TOKEN` internally — matching how `after-market.ts` already wires token + DB. Final signatures:

```ts
export async function fetchMonthRevenue(env: Env, symbol: string, startMonth: string): Promise<FetchResult>;       // startMonth 'YYYY-MM' → start_date 'YYYY-MM-01'
export async function fetchFinancialStatements(env: Env, symbol: string, startQuarter: string): Promise<FetchResult>; // startQuarter 'YYYY-Qn' → start_date = quarter-start date
export async function fetchBalanceSheet(env: Env, symbol: string, startQuarter: string): Promise<FetchResult>;
export async function fetchValuation(env: Env, symbol: string, startDate: string): Promise<FetchResult>;            // startDate 'YYYY-MM-DD'
```

> **Contract note:** the context file's locked block lists `fetchMonthRevenue(token, symbol, start)` (token-first) while the spec Modules table lists the same. We take `env`-first (not `token`-first) because the fetchers must also write D1 + log `ingest_jobs`, which need `env.DB`. The locked block explicitly permits this: *"exact signatures may adapt to existing finmind.ts client pattern; keep names"*. **Names kept; first param is `env` not `token`.** This is the one deviation — flagged in the return summary.

---

## TASK 0 — Verify migration 0011 prerequisite (guard, no commit)

Not a TDD task; a fail-loud gate. Run:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics"
grep -q "0011" apps/worker/tests/apply-migrations.ts && \
ls apps/worker/migrations/0011_*.sql && \
echo "PREREQ OK" || echo "BLOCKED: slice 1 / migration 0011 missing"
```

- **Expected:** `PREREQ OK` + the 0011 SQL file listed.
- **If BLOCKED:** stop. Slice 1 is incomplete; this slice cannot proceed. Report blockage to the orchestrator. Do not stub the tables.

---

## TASK 1 — `fetchValuation` → `valuation_daily` (simplest wide-format fetcher first)

Doing the wide-format, no-compute fetcher first establishes the helper + job-logging + batch-write skeleton that the other three reuse.

### 1a. Write failing test

Create `apps/worker/tests/ingest/fundamentals.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import {
  fetchValuation,
  fetchMonthRevenue,
  fetchFinancialStatements,
  fetchBalanceSheet,
} from '../../src/ingest/fundamentals';

function finmindResponse(data: unknown[]): Response {
  return new Response(JSON.stringify({ status: 200, msg: 'success', data }));
}

describe('ingest/fundamentals', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(
      'DELETE FROM valuation_daily; DELETE FROM fundamentals_monthly; ' +
        'DELETE FROM fundamentals_quarterly; DELETE FROM ingest_jobs;',
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('fetchValuation', () => {
    it('parses TaiwanStockPER rows into valuation_daily', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-01-02', PER: 18.5, PBR: 5.2, dividend_yield: 2.1 },
            { stock_id: '2330', date: '2024-01-03', PER: 18.8, PBR: 5.3, dividend_yield: 2.0 },
          ]),
        ),
      );

      const res = await fetchValuation(env, '2330', '2024-01-01');
      expect(res.ok).toBe(true);
      expect(res.rowsWritten).toBe(2);
      expect(res.error).toBeNull();

      const rows = await env.DB.prepare(
        'SELECT date, per, pbr, dividend_yield FROM valuation_daily WHERE symbol = ? ORDER BY date',
      )
        .bind('2330')
        .all<{ date: string; per: number; pbr: number; dividend_yield: number }>();
      expect(rows.results).toHaveLength(2);
      expect(rows.results[0]).toMatchObject({ date: '2024-01-02', per: 18.5, pbr: 5.2, dividend_yield: 2.1 });
    });

    it('logs a success ingest_jobs row', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-01-02', PER: 18.5, PBR: 5.2, dividend_yield: 2.1 }]),
        ),
      );
      await fetchValuation(env, '2330', '2024-01-01');
      const job = await env.DB.prepare(
        "SELECT source, status, items_fetched FROM ingest_jobs WHERE source = 'fundamentals-valuation:2330'",
      ).first<{ source: string; status: string; items_fetched: number }>();
      expect(job).toMatchObject({ status: 'success', items_fetched: 1 });
    });

    it('on FinMind error: logs failed job, returns error result, does NOT throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ status: 402, msg: 'request limit exceeded', data: [] })),
        ),
      );
      const res = await fetchValuation(env, '2330', '2024-01-01');
      expect(res.ok).toBe(false);
      expect(res.error).toContain('FinMind API error');
      expect(res.rowsWritten).toBe(0);

      const job = await env.DB.prepare(
        "SELECT status, error FROM ingest_jobs WHERE source = 'fundamentals-valuation:2330'",
      ).first<{ status: string; error: string }>();
      expect(job?.status).toBe('failed');
      expect(job?.error).toContain('FinMind API error');
    });
  });
});
```

### 1b. Run — confirm fail

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics"
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected failure:** module `../../src/ingest/fundamentals` not found (no impl yet) — import error.

### 1c. Minimal impl

Create `apps/worker/src/ingest/fundamentals.ts`:

```ts
import type { Env } from '../env';
import { startJob, finishJob } from '../lib/job-logger';

const FINMIND_BASE = 'https://api.finmindtrade.com/api/v4/data';

interface FinMindResponse<T> {
  status: number;
  msg: string;
  data: T[];
}

export interface FetchResult {
  ok: boolean;
  symbol: string;
  rowsWritten: number;
  error: string | null;
}

// Mirror of finmind.ts:finmindFetch (that helper is not exported). Same contract:
// throws on status !== 200; callers below catch and convert to a logged failure.
async function finmindFetch<T>(
  token: string,
  dataset: string,
  stockId: string,
  startDate: string,
  endDate: string,
): Promise<T[]> {
  const url = new URL(FINMIND_BASE);
  url.searchParams.set('dataset', dataset);
  url.searchParams.set('data_id', stockId);
  url.searchParams.set('start_date', startDate);
  url.searchParams.set('end_date', endDate);

  const resp = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = (await resp.json()) as FinMindResponse<T>;
  if (body.status !== 200) {
    throw new Error(`FinMind API error (${body.status}): ${body.msg}`);
  }
  return body.data;
}

function todayDate(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

// Execute prepared statements in batches of <=100 (D1 limit).
async function batchWrite(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += 100) {
    await db.batch(stmts.slice(i, i + 100));
  }
}

interface FinMindPerRecord {
  stock_id: string;
  date: string;
  PER: number;
  PBR: number;
  dividend_yield: number;
}

export async function fetchValuation(
  env: Env,
  symbol: string,
  startDate: string,
): Promise<FetchResult> {
  const db = env.DB;
  const jobId = await startJob(db, `fundamentals-valuation:${symbol}`);
  try {
    const data = await finmindFetch<FinMindPerRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockPER',
      symbol,
      startDate,
      todayDate(),
    );
    const now = new Date().toISOString();
    const stmts = data.map((row) =>
      db
        .prepare(
          `INSERT INTO valuation_daily (symbol, date, per, pbr, dividend_yield, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(symbol, date) DO UPDATE SET
             per = excluded.per,
             pbr = excluded.pbr,
             dividend_yield = excluded.dividend_yield,
             fetched_at = excluded.fetched_at`,
        )
        .bind(symbol, row.date, row.PER ?? null, row.PBR ?? null, row.dividend_yield ?? null, now),
    );
    if (stmts.length > 0) await batchWrite(db, stmts);
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: null };
  } catch (err) {
    const message = (err as Error).message;
    await finishJob(db, jobId, 'failed', 0, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}
```

### 1d. Run — confirm pass

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected:** `fetchValuation` describe block green (3 tests). The other describe blocks don't exist yet.

### 1e. Commit

```bash
git add apps/worker/src/ingest/fundamentals.ts apps/worker/tests/ingest/fundamentals.test.ts
git commit -m "feat: 新增 fetchValuation 抓 FinMind PER 寫入 valuation_daily"
```

---

## TASK 2 — `fetchMonthRevenue` → `fundamentals_monthly` (+ self-compute YoY/MoM)

### 2a. Write failing test (append to `fundamentals.test.ts`, new describe block)

```ts
  describe('fetchMonthRevenue', () => {
    it('parses month revenue and self-computes YoY/MoM within the batch', async () => {
      // Two consecutive Januaries + a December → YoY uses prior-year Jan, MoM uses prior Dec.
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2023-02-10', revenue: 1000, revenue_year: 2023, revenue_month: 1 },
            { stock_id: '2330', date: '2024-01-10', revenue: 1500, revenue_year: 2023, revenue_month: 12 },
            { stock_id: '2330', date: '2024-02-10', revenue: 1200, revenue_year: 2024, revenue_month: 1 },
          ]),
        ),
      );

      const res = await fetchMonthRevenue(env, '2330', '2023-01');
      expect(res.ok).toBe(true);
      expect(res.rowsWritten).toBe(3);

      const jan2024 = await env.DB.prepare(
        'SELECT month, revenue, revenue_yoy, revenue_mom FROM fundamentals_monthly WHERE symbol = ? AND month = ?',
      )
        .bind('2330', '2024-01')
        .first<{ month: string; revenue: number; revenue_yoy: number; revenue_mom: number }>();
      expect(jan2024?.revenue).toBe(1200);
      // YoY = (1200 - 1000) / 1000 = 0.2 ; MoM = (1200 - 1500) / 1500 = -0.2
      expect(jan2024?.revenue_yoy).toBeCloseTo(0.2, 6);
      expect(jan2024?.revenue_mom).toBeCloseTo(-0.2, 6);
    });

    it('uses prior-year revenue already in DB when not in the current batch', async () => {
      // Seed prior-year Jan into DB.
      await env.DB.prepare(
        'INSERT INTO fundamentals_monthly (symbol, month, revenue, fetched_at) VALUES (?,?,?,?)',
      )
        .bind('2330', '2023-01', 1000, new Date().toISOString())
        .run();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-02-10', revenue: 1300, revenue_year: 2024, revenue_month: 1 },
          ]),
        ),
      );
      await fetchMonthRevenue(env, '2330', '2024-01');
      const row = await env.DB.prepare(
        'SELECT revenue_yoy FROM fundamentals_monthly WHERE symbol = ? AND month = ?',
      )
        .bind('2330', '2024-01')
        .first<{ revenue_yoy: number }>();
      expect(row?.revenue_yoy).toBeCloseTo(0.3, 6); // (1300-1000)/1000
    });

    it('NULL YoY when prior-year revenue is absent', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-02-10', revenue: 1300, revenue_year: 2024, revenue_month: 1 },
          ]),
        ),
      );
      await fetchMonthRevenue(env, '2330', '2024-01');
      const row = await env.DB.prepare(
        'SELECT revenue_yoy FROM fundamentals_monthly WHERE symbol = ? AND month = ?',
      )
        .bind('2330', '2024-01')
        .first<{ revenue_yoy: number | null }>();
      expect(row?.revenue_yoy).toBeNull();
    });

    it('on FinMind error logs failed job, returns error result, no throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ status: 402, msg: 'limit', data: [] })),
        ),
      );
      const res = await fetchMonthRevenue(env, '2330', '2024-01');
      expect(res.ok).toBe(false);
      const job = await env.DB.prepare(
        "SELECT status FROM ingest_jobs WHERE source = 'fundamentals-revenue:2330'",
      ).first<{ status: string }>();
      expect(job?.status).toBe('failed');
    });
  });
```

### 2b. Run — confirm fail

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected failure:** `fetchMonthRevenue` is not exported / TypeError (not a function) for the new block; existing `fetchValuation` block still green.

### 2c. Minimal impl (append to `fundamentals.ts`)

```ts
interface FinMindRevenueRecord {
  stock_id: string;
  date: string;
  revenue: number;
  revenue_year: number;
  revenue_month: number;
}

function monthKey(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function priorYearMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return monthKey(y - 1, m);
}

function priorMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? monthKey(y - 1, 12) : monthKey(y, m - 1);
}

function ratioOrNull(curr: number, base: number | null | undefined): number | null {
  if (base === null || base === undefined || base === 0) return null;
  return (curr - base) / base;
}

export async function fetchMonthRevenue(
  env: Env,
  symbol: string,
  startMonth: string,
): Promise<FetchResult> {
  const db = env.DB;
  const jobId = await startJob(db, `fundamentals-revenue:${symbol}`);
  try {
    const data = await finmindFetch<FinMindRevenueRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockMonthRevenue',
      symbol,
      `${startMonth}-01`,
      todayDate(),
    );

    // Build an in-batch revenue index keyed by fiscal month.
    const batch = new Map<string, number>();
    for (const row of data) {
      batch.set(monthKey(row.revenue_year, row.revenue_month), row.revenue);
    }

    // For any prior month not in the batch, look it up from DB.
    async function lookupRevenue(month: string): Promise<number | null> {
      if (batch.has(month)) return batch.get(month)!;
      const r = await db
        .prepare('SELECT revenue FROM fundamentals_monthly WHERE symbol = ? AND month = ?')
        .bind(symbol, month)
        .first<{ revenue: number }>();
      return r ? r.revenue : null;
    }

    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (const row of data) {
      const month = monthKey(row.revenue_year, row.revenue_month);
      const yoy = ratioOrNull(row.revenue, await lookupRevenue(priorYearMonth(month)));
      const mom = ratioOrNull(row.revenue, await lookupRevenue(priorMonth(month)));
      stmts.push(
        db
          .prepare(
            `INSERT INTO fundamentals_monthly (symbol, month, revenue, revenue_yoy, revenue_mom, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(symbol, month) DO UPDATE SET
               revenue = excluded.revenue,
               revenue_yoy = excluded.revenue_yoy,
               revenue_mom = excluded.revenue_mom,
               fetched_at = excluded.fetched_at`,
          )
          .bind(symbol, month, row.revenue, yoy, mom, now),
      );
    }
    if (stmts.length > 0) await batchWrite(db, stmts);
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: null };
  } catch (err) {
    const message = (err as Error).message;
    await finishJob(db, jobId, 'failed', 0, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}
```

> **Impl note:** `lookupRevenue` checks the in-memory `batch` map first (covers same-call prior-year/prior-month rows) then falls back to DB (covers historical rows already persisted). Rows are processed in array order; FinMind returns ascending dates, so prior months are in `batch` before later months — but YoY/MoM read from `batch` (not yet-written DB), so order independence holds for the in-batch case.

### 2d. Run — confirm pass

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected:** both `fetchValuation` + `fetchMonthRevenue` blocks green.

### 2e. Commit

```bash
git add apps/worker/src/ingest/fundamentals.ts apps/worker/tests/ingest/fundamentals.test.ts
git commit -m "feat: 新增 fetchMonthRevenue 抓月營收並自算 YoY/MoM"
```

---

## TASK 3 — `fetchFinancialStatements` → `fundamentals_quarterly` (long-format parse + margins)

### 3a. Write failing test (append new describe block)

```ts
  describe('fetchFinancialStatements', () => {
    // Long-format helper: one FinMind row per (date,type).
    function fsRows(date: string, types: Record<string, number>) {
      return Object.entries(types).map(([type, value]) => ({
        stock_id: '2330',
        date,
        type,
        value,
        origin_name: type,
      }));
    }

    it('parses long-format FS into eps/gross_margin/operating_margin/net_income', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse(
            fsRows('2024-03-31', {
              Revenue: 1000,
              CostOfGoodsSold: 600,
              GrossProfit: 400,
              OperatingIncome: 250,
              IncomeAfterTaxes: 200,
              EPS: 7.7,
            }),
          ),
        ),
      );

      const res = await fetchFinancialStatements(env, '2330', '2024-Q1');
      expect(res.ok).toBe(true);
      expect(res.rowsWritten).toBe(1); // 1 quarter

      const q = await env.DB.prepare(
        'SELECT quarter, eps, gross_margin, operating_margin, net_income FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ quarter: string; eps: number; gross_margin: number; operating_margin: number; net_income: number }>();
      expect(q?.eps).toBe(7.7);
      expect(q?.gross_margin).toBeCloseTo(0.4, 6);     // 400/1000
      expect(q?.operating_margin).toBeCloseTo(0.25, 6); // 250/1000
      expect(q?.net_income).toBe(200);
    });

    it('derives gross_margin from Revenue-COGS when GrossProfit row absent', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse(
            fsRows('2024-06-30', {
              Revenue: 2000,
              CostOfGoodsSold: 1400,
              OperatingIncome: 300,
              IncomeAfterTaxes: 250,
              EPS: 9.0,
            }),
          ),
        ),
      );
      await fetchFinancialStatements(env, '2330', '2024-Q2');
      const q = await env.DB.prepare(
        'SELECT gross_margin FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q2')
        .first<{ gross_margin: number }>();
      expect(q?.gross_margin).toBeCloseTo(0.3, 6); // (2000-1400)/2000
    });

    it('groups multiple quarter dates into separate rows', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            ...fsRows('2024-03-31', { Revenue: 1000, GrossProfit: 400, OperatingIncome: 250, IncomeAfterTaxes: 200, EPS: 7.7 }),
            ...fsRows('2024-06-30', { Revenue: 1100, GrossProfit: 440, OperatingIncome: 260, IncomeAfterTaxes: 210, EPS: 8.0 }),
          ]),
        ),
      );
      const res = await fetchFinancialStatements(env, '2330', '2024-Q1');
      expect(res.rowsWritten).toBe(2);
      const rows = await env.DB.prepare(
        'SELECT quarter FROM fundamentals_quarterly WHERE symbol = ? ORDER BY quarter',
      )
        .bind('2330')
        .all<{ quarter: string }>();
      expect(rows.results.map((r) => r.quarter)).toEqual(['2024-Q1', '2024-Q2']);
    });

    it('on FinMind error logs failed job, returns error result, no throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 402, msg: 'limit', data: [] }))),
      );
      const res = await fetchFinancialStatements(env, '2330', '2024-Q1');
      expect(res.ok).toBe(false);
      const job = await env.DB.prepare(
        "SELECT status FROM ingest_jobs WHERE source = 'fundamentals-financials:2330'",
      ).first<{ status: string }>();
      expect(job?.status).toBe('failed');
    });
  });
```

### 3b. Run — confirm fail

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected failure:** `fetchFinancialStatements` not a function for the new block.

### 3c. Minimal impl (append to `fundamentals.ts`)

```ts
interface FinMindLongRecord {
  stock_id: string;
  date: string;
  type: string;
  value: number;
  origin_name?: string;
}

export function quarterKeyFromDate(date: string): string {
  const [y, m] = date.split('-').map(Number);
  const q = Math.ceil(m / 3);
  return `${y}-Q${q}`;
}

function quarterStartDate(quarter: string): string {
  const [y, q] = quarter.split('-Q').map(Number);
  const startMonth = (q - 1) * 3 + 1;
  return `${y}-${String(startMonth).padStart(2, '0')}-01`;
}

// Collapse long-format rows into { quarter -> { type -> value } }.
function groupLongByQuarter(data: FinMindLongRecord[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const row of data) {
    const q = quarterKeyFromDate(row.date);
    let inner = out.get(q);
    if (!inner) {
      inner = new Map<string, number>();
      out.set(q, inner);
    }
    inner.set(row.type, row.value);
  }
  return out;
}

function grossMargin(t: Map<string, number>): number | null {
  const revenue = t.get('Revenue');
  if (!revenue) return null;
  const gp = t.get('GrossProfit');
  if (gp !== undefined) return gp / revenue;
  const cogs = t.get('CostOfGoodsSold');
  if (cogs !== undefined) return (revenue - cogs) / revenue;
  return null;
}

function operatingMargin(t: Map<string, number>): number | null {
  const revenue = t.get('Revenue');
  const oi = t.get('OperatingIncome');
  if (!revenue || oi === undefined) return null;
  return oi / revenue;
}

export async function fetchFinancialStatements(
  env: Env,
  symbol: string,
  startQuarter: string,
): Promise<FetchResult> {
  const db = env.DB;
  const jobId = await startJob(db, `fundamentals-financials:${symbol}`);
  try {
    const data = await finmindFetch<FinMindLongRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockFinancialStatements',
      symbol,
      quarterStartDate(startQuarter),
      todayDate(),
    );
    const byQuarter = groupLongByQuarter(data);
    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (const [quarter, t] of byQuarter) {
      const eps = t.get('EPS') ?? null;
      const netIncome = t.get('IncomeAfterTaxes') ?? null;
      stmts.push(
        db
          .prepare(
            `INSERT INTO fundamentals_quarterly
               (symbol, quarter, eps, gross_margin, operating_margin, net_income, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(symbol, quarter) DO UPDATE SET
               eps = excluded.eps,
               gross_margin = excluded.gross_margin,
               operating_margin = excluded.operating_margin,
               net_income = excluded.net_income,
               fetched_at = excluded.fetched_at`,
          )
          .bind(symbol, quarter, eps, grossMargin(t), operatingMargin(t), netIncome, now),
      );
    }
    if (stmts.length > 0) await batchWrite(db, stmts);
    await recomputeRoeTtm(db, symbol); // defined in Task 5; placeholder no-op until then
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: null };
  } catch (err) {
    const message = (err as Error).message;
    await finishJob(db, jobId, 'failed', 0, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}
```

> **Sequencing note:** the `recomputeRoeTtm(db, symbol)` call above references a function created in **Task 5**. To keep each task green independently, add a **temporary local stub** at the bottom of `fundamentals.ts` *in this task* so it compiles:
> ```ts
> async function recomputeRoeTtm(_db: D1Database, _symbol: string): Promise<void> {
>   // implemented in Task 5
> }
> ```
> Task 5 replaces this stub with the real body. This is the one allowed forward-reference; it is removed/replaced, not left as dead code (Hard Rule 12).

### 3d. Run — confirm pass

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected:** valuation + revenue + financials blocks green.

### 3e. Commit

```bash
git add apps/worker/src/ingest/fundamentals.ts apps/worker/tests/ingest/fundamentals.test.ts
git commit -m "feat: 新增 fetchFinancialStatements 解析長格式財報並推導毛利/營益率"
```

---

## TASK 4 — `fetchBalanceSheet` → `fundamentals_quarterly.equity` (preserve existing FS columns)

### 4a. Write failing test (append new describe block)

```ts
  describe('fetchBalanceSheet', () => {
    function bsRows(date: string, types: Record<string, number>) {
      return Object.entries(types).map(([type, value]) => ({ stock_id: '2330', date, type, value, origin_name: type }));
    }

    it('writes equity onto fundamentals_quarterly without clobbering FS columns', async () => {
      // Pre-existing FS row for the quarter (net_income/eps set, equity null).
      await env.DB.prepare(
        'INSERT INTO fundamentals_quarterly (symbol, quarter, eps, net_income, fetched_at) VALUES (?,?,?,?,?)',
      )
        .bind('2330', '2024-Q1', 7.7, 200, new Date().toISOString())
        .run();

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(finmindResponse(bsRows('2024-03-31', { Equity: 5000 }))),
      );

      const res = await fetchBalanceSheet(env, '2330', '2024-Q1');
      expect(res.ok).toBe(true);

      const q = await env.DB.prepare(
        'SELECT eps, net_income, equity FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ eps: number; net_income: number; equity: number }>();
      expect(q?.equity).toBe(5000);
      expect(q?.eps).toBe(7.7);       // preserved
      expect(q?.net_income).toBe(200); // preserved
    });

    it('inserts a new quarter row when none exists', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(finmindResponse(bsRows('2024-06-30', { Equity: 5200 }))),
      );
      await fetchBalanceSheet(env, '2330', '2024-Q2');
      const q = await env.DB.prepare(
        'SELECT equity FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q2')
        .first<{ equity: number }>();
      expect(q?.equity).toBe(5200);
    });

    it('on FinMind error logs failed job, returns error result, no throw', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 402, msg: 'limit', data: [] }))),
      );
      const res = await fetchBalanceSheet(env, '2330', '2024-Q1');
      expect(res.ok).toBe(false);
      const job = await env.DB.prepare(
        "SELECT status FROM ingest_jobs WHERE source = 'fundamentals-balancesheet:2330'",
      ).first<{ status: string }>();
      expect(job?.status).toBe('failed');
    });
  });
```

### 4b. Run — confirm fail

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected failure:** `fetchBalanceSheet` not a function.

### 4c. Minimal impl (append to `fundamentals.ts`)

```ts
export async function fetchBalanceSheet(
  env: Env,
  symbol: string,
  startQuarter: string,
): Promise<FetchResult> {
  const db = env.DB;
  const jobId = await startJob(db, `fundamentals-balancesheet:${symbol}`);
  try {
    const data = await finmindFetch<FinMindLongRecord>(
      env.FINMIND_TOKEN,
      'TaiwanStockBalanceSheet',
      symbol,
      quarterStartDate(startQuarter),
      todayDate(),
    );
    const byQuarter = groupLongByQuarter(data);
    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (const [quarter, t] of byQuarter) {
      const equity = t.get('Equity');
      if (equity === undefined) continue; // nothing to write for this quarter
      // Upsert equity only; on conflict do NOT touch FS columns.
      stmts.push(
        db
          .prepare(
            `INSERT INTO fundamentals_quarterly (symbol, quarter, equity, fetched_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(symbol, quarter) DO UPDATE SET
               equity = excluded.equity,
               fetched_at = excluded.fetched_at`,
          )
          .bind(symbol, quarter, equity, now),
      );
    }
    if (stmts.length > 0) await batchWrite(db, stmts);
    await recomputeRoeTtm(db, symbol);
    await finishJob(db, jobId, 'success', stmts.length);
    return { ok: true, symbol, rowsWritten: stmts.length, error: null };
  } catch (err) {
    const message = (err as Error).message;
    await finishJob(db, jobId, 'failed', 0, message);
    return { ok: false, symbol, rowsWritten: 0, error: message };
  }
}
```

> The `ON CONFLICT ... DO UPDATE SET equity = excluded.equity` only updates `equity` + `fetched_at`; `eps/gross_margin/operating_margin/net_income/roe_ttm` are left intact — that is what the first test asserts (FS columns preserved).

### 4d. Run — confirm pass

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected:** all four fetcher blocks green (`roe_ttm` still uncomputed — Task 5).

### 4e. Commit

```bash
git add apps/worker/src/ingest/fundamentals.ts apps/worker/tests/ingest/fundamentals.test.ts
git commit -m "feat: 新增 fetchBalanceSheet 寫入 equity 不覆蓋既有財報欄位"
```

---

## TASK 5 — `roe_ttm` computation (written by both FS + balance-sheet fetchers)

Replace the Task-3 stub `recomputeRoeTtm` with the real implementation and prove it via both entry points.

### 5a. Write failing test (append new describe block)

```ts
  describe('roe_ttm computation', () => {
    async function seedQuarter(
      quarter: string,
      netIncome: number | null,
      equity: number | null,
    ) {
      await env.DB.prepare(
        'INSERT INTO fundamentals_quarterly (symbol, quarter, net_income, equity, fetched_at) VALUES (?,?,?,?,?) ' +
          'ON CONFLICT(symbol,quarter) DO UPDATE SET net_income=excluded.net_income, equity=excluded.equity',
      )
        .bind('2330', quarter, netIncome, equity, new Date().toISOString())
        .run();
    }

    it('computes roe_ttm = sum(last 4 quarters net_income) / latest equity on FS fetch', async () => {
      // Seed 3 prior quarters with net_income; latest quarter arrives via the fetcher.
      await seedQuarter('2023-Q2', 100, 4000);
      await seedQuarter('2023-Q3', 110, 4100);
      await seedQuarter('2023-Q4', 120, 4200);

      // Latest quarter 2024-Q1: net_income 130 via FS, equity 5000 already present.
      await seedQuarter('2024-Q1', null, 5000);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([
            { stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' },
            { stock_id: '2330', date: '2024-03-31', type: 'EPS', value: 5.0, origin_name: 'x' },
          ]),
        ),
      );

      await fetchFinancialStatements(env, '2330', '2024-Q1');

      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number }>();
      // sum(130+120+110+100)=460 ; / latest equity 5000 = 0.092
      expect(q?.roe_ttm).toBeCloseTo(0.092, 6);
    });

    it('computes roe_ttm on balance-sheet fetch too (equity is the completing input)', async () => {
      await seedQuarter('2023-Q2', 100, 4000);
      await seedQuarter('2023-Q3', 110, 4100);
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', 130, null); // net_income present, equity missing

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-03-31', type: 'Equity', value: 5000, origin_name: 'x' }]),
        ),
      );

      await fetchBalanceSheet(env, '2330', '2024-Q1');

      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number }>();
      expect(q?.roe_ttm).toBeCloseTo(0.092, 6);
    });

    it('roe_ttm NULL when fewer than 4 quarters of net_income', async () => {
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', null, 5000);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' }]),
        ),
      );
      await fetchFinancialStatements(env, '2330', '2024-Q1');
      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number | null }>();
      expect(q?.roe_ttm).toBeNull(); // only 2 quarters of net_income
    });

    it('roe_ttm NULL when latest equity is null or 0', async () => {
      await seedQuarter('2023-Q2', 100, 4000);
      await seedQuarter('2023-Q3', 110, 4100);
      await seedQuarter('2023-Q4', 120, 4200);
      await seedQuarter('2024-Q1', null, 0); // equity 0
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          finmindResponse([{ stock_id: '2330', date: '2024-03-31', type: 'IncomeAfterTaxes', value: 130, origin_name: 'x' }]),
        ),
      );
      await fetchFinancialStatements(env, '2330', '2024-Q1');
      const q = await env.DB.prepare(
        'SELECT roe_ttm FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ?',
      )
        .bind('2330', '2024-Q1')
        .first<{ roe_ttm: number | null }>();
      expect(q?.roe_ttm).toBeNull();
    });
  });
```

### 5b. Run — confirm fail

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected failure:** the new `roe_ttm` block fails — stub leaves `roe_ttm` null in the success cases (first two tests expect `0.092`, got null). The two NULL-expecting tests may already pass against the stub; that is fine, the suite is red overall.

### 5c. Replace the stub in `fundamentals.ts`

Remove the Task-3 stub and insert the real implementation:

```ts
interface QuarterRow {
  quarter: string;
  net_income: number | null;
  equity: number | null;
}

// Quarter sort key: '2024-Q1' -> 20241, '2023-Q4' -> 20234 (year*10 + q) for DESC ordering.
function quarterSortKey(quarter: string): number {
  const [y, q] = quarter.split('-Q').map(Number);
  return y * 10 + q;
}

/**
 * roe_ttm = sum(net_income of latest 4 quarters) / latest-quarter equity.
 * Writes roe_ttm onto the latest quarter row. NULL when <4 net_income values
 * or latest equity is null/0.
 */
async function recomputeRoeTtm(db: D1Database, symbol: string): Promise<void> {
  const rows = await db
    .prepare('SELECT quarter, net_income, equity FROM fundamentals_quarterly WHERE symbol = ?')
    .bind(symbol)
    .all<QuarterRow>();
  const sorted = rows.results
    .slice()
    .sort((a, b) => quarterSortKey(b.quarter) - quarterSortKey(a.quarter));
  if (sorted.length === 0) return;

  const latest = sorted[0]!;
  const last4 = sorted.slice(0, 4);
  const netIncomes = last4
    .map((r) => r.net_income)
    .filter((v): v is number => v !== null && v !== undefined);

  let roe: number | null = null;
  if (netIncomes.length === 4 && latest.equity !== null && latest.equity !== 0) {
    const sum = netIncomes.reduce((acc, v) => acc + v, 0);
    roe = sum / latest.equity;
  }

  await db
    .prepare('UPDATE fundamentals_quarterly SET roe_ttm = ? WHERE symbol = ? AND quarter = ?')
    .bind(roe, symbol, latest.quarter)
    .run();
}
```

> **Compute decision:** "latest 4 quarters" = the 4 most-recent quarters present in DB for the symbol (sorted DESC by year*10+q), regardless of gaps. `net_income` must be non-null for all 4; otherwise `roe_ttm = NULL` (fail-open metric). `equity` taken from the single latest quarter. Matches spec: *roe_ttm = 近 4 季 net_income 合計 / 最新季 equity*.

### 5d. Run — confirm pass

```bash
pnpm --filter worker test tests/ingest/fundamentals.test.ts
```
**Expected:** entire `fundamentals.test.ts` green (all 5 describe blocks).

### 5e. Commit

```bash
git add apps/worker/src/ingest/fundamentals.ts apps/worker/tests/ingest/fundamentals.test.ts
git commit -m "feat: 新增 roe_ttm 近四季淨利/最新季權益計算並由財報與資產負債 fetcher 觸發"
```

---

## TASK 6 — Full-suite regression + typecheck (no new code unless red)

### 6a. Run the whole worker suite + typecheck

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics"
pnpm --filter worker test
pnpm --filter worker typecheck
```
- **Expected:** all existing tests still green (this slice added a file and touched nothing shared except relying on migration 0011 already wired by slice 1). Typecheck clean (strict).
- **If a pre-existing test fails:** it must be unrelated to this slice (we added only `fundamentals.ts` + its test). Investigate root cause; do not paper over. If the failure is migration-0011-related, that is a slice-1 defect → report, do not patch here.

### 6b. Acceptance criteria verification (issue #23 — check each)

Manually confirm each maps to a green test:
- [ ] 4 fetchers parse mock responses correctly → Task 1/2/3/4 parse tests.
- [ ] `roe_ttm` computation verified → Task 5 (both FS + BS entry points + NULL edges).
- [ ] revenue YoY correct → Task 2 (in-batch, DB-lookup, NULL-absent).
- [ ] errors → `ingest_jobs` without throwing → every fetcher's "on FinMind error" test (`ok:false`, `status:failed`, no throw — the test would reject if the call threw).
- [ ] `db.batch()` used → all writes go through `batchWrite` → `db.batch`. (Optional belt-and-suspenders: a test could spy `env.DB.batch`; not required — the parse tests prove rows land, and code review confirms the path.)

### 6c. Commit (only if 6a required a fix)

If 6a was clean, **no commit** for this task. If a fix was needed:
```bash
git add -A
git commit -m "fix: <具體修正描述>"
```

---

## Cross-validation gate (per global rules — run after Task 6)

Dispatch the uncommitted-vs-main diff to review (Gemini first, Codex fallback). 0 🔴 findings required before this slice is considered done; max 3 repair rounds. Focus areas to flag: (a) any place a fetcher could throw past its `try/catch` (e.g. `startJob` itself throwing before the try) — note `startJob` is outside the try in every fetcher, mirroring nothing existing; if review flags it, wrap the whole body. (b) `revenue_mom`/`revenue_yoy` order-dependence. (c) `roe_ttm` quarter-gap semantics.

---

## Out of scope (do NOT do in this slice)

- No edits to `candidate/pipeline.ts`, `fundamental-screen.ts`, crons, `admin-backfill.ts`, or `after-market.ts` — those are slices 3–7. The fetchers are exported and unit-tested in isolation; wiring them into crons/backfill is later.
- No migration changes (0011 is slice 1).
- No on-demand 60-fetch cap, no `metrics_daily.fundamentals_fetch_count` increment — those live in the screen/cron slices, not the fetcher module.
- No changes to `finmind.ts` (we mirror, not export, its helper).
