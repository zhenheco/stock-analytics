# Plan — v2 Slice 4: 13:50 TPE 基本面刷新 cron

> **For agentic workers:** REQUIRED SUB-SKILL — invoke `superpowers:test-driven-development` and follow it for every task below. Write the failing test first, confirm it fails for the right reason, then write the minimal implementation, confirm it passes, then commit. No implementation code may be written before its test exists and has been observed failing. Use prepared statements with `.bind()` everywhere (no string-concat SQL). No hardcoded secrets. Touch only the files named in each task — no opportunistic refactors of neighbouring code.

## Goal

Add a weekday `13:50 TPE` (`05:50 UTC`) cron that keeps watchlist fundamentals fresh, dispatched the same way every other cron in `apps/worker/src/index.ts` is, backed by a new module `apps/worker/src/crons/fundamentals-refresh.ts` exporting `runFundamentalsRefresh(env)`. After this slice:

- `apps/worker/wrangler.toml` `[triggers].crons` contains `"50 5 * * 1-5"` with a matching comment line.
- `apps/worker/src/index.ts` `scheduled()` dispatches `event.cron === '50 5 * * 1-5'` → `ctx.waitUntil(runFundamentalsRefresh(env))`.
- `runFundamentalsRefresh(env)` runs three conditional branches over **every watchlist symbol**:
  - **(a) always** — `fetchValuation(env, symbol, today)` for today's `valuation_daily`.
  - **(b) when TPE day-of-month ∈ [1, 10]** — for each symbol missing the latest *expected* month in `fundamentals_monthly`, `fetchMonthRevenue(env, symbol, expectedMonth)`.
  - **(c) when TPE date is within ±7 days of an earnings anchor (5/15, 8/14, 11/14, 3/31)** — for each symbol missing the latest *expected* quarter in `fundamentals_quarterly`, `fetchFinancialStatements(env, symbol, expectedQuarter)` then `fetchBalanceSheet(env, symbol, expectedQuarter)`.
- Total successful fetch count is accumulated into `metrics_daily.fundamentals_fetch_count` for today (TPE), using the existing `INSERT … ON CONFLICT(date) DO UPDATE SET col = col + excluded.col` accumulation pattern.

This slice is the cron orchestration only. It **consumes** the slice-2 fetchers (`ingest/fundamentals.ts`) and the slice-1 schema (migration 0011); it does not implement screening (slice 5) or persona/cards (slice 6).

## Architecture

**Repo:** `/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics` — Cloudflare Workers + D1 monorepo. Worker at `apps/worker/`. Tests run from repo root with `pnpm test` (`pnpm -r test` → worker `vitest run`, `@cloudflare/vitest-pool-workers`).

**Cron dispatch convention (verified, `apps/worker/src/index.ts:19-102`):**
- `scheduled(event, env, ctx)` logs `event.cron` then runs a flat sequence of `if (event.cron === '<expr>') { ctx.waitUntil(<runFn>(env)); }` guards. Weekday crons use `* * 1-5`. The new handler mirrors the `45 6 * * 1-5` → `runStopLossTakeProfit` block exactly: a single-line `ctx.waitUntil(runFundamentalsRefresh(env))` with a `// 05:50 UTC = 13:50 TPE — …` comment above it. The import goes alongside the other `import { runX } from './crons/X'` lines at the top (current last cron import is line 12, `runStopLossTakeProfit`).
- `wrangler.toml` (verified `:15-39`) lists every cron in the `crons = [ … ]` array plus a parallel comment block under it. Both must be updated: add `"50 5 * * 1-5"` to the array (after the existing `"45 6 * * 1-5"` entry to keep UTC-ish grouping readable) and a `# 05:50 UTC = 13:50 TPE — watchlist fundamentals refresh` comment line.

**Watchlist enumeration (verified):** every cron that iterates the watchlist uses `await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>()` then `.results.map((r) => r.symbol)` (`apps/worker/src/crons/after-market.ts:28-29`, `apps/worker/src/crons/morning-fetch.ts:35-36`). `watchlist` PK is `symbol TEXT` (`0001_init_schema.sql:7-12`). The new module uses the identical query — no joins, no filtering.

**TPE "today" / day-of-month (verified):** existing crons compute Taipei time by offsetting UTC by 8h: `new Date(Date.now() + 8 * 3600_000)` then `.toISOString().slice(0, 10)` for the date (`apps/worker/src/crons/after-market.ts:10-13`, `morning-fetch.ts:21-26`). This slice reuses that: a local `tpeNow()` returns the shifted `Date`; `today = tpeNow().toISOString().slice(0,10)`; `dayOfMonth = tpeNow().getUTCDate()` (UTC getters on the shifted date give TPE wall-clock components — matches the repo idiom, no `Intl`/timezone lib in repo). Earnings-window membership also derives from `tpeNow()`.

**metrics_daily accumulation (verified, `apps/worker/src/crons/after-market.ts:60-81`):** the repo's accumulation idiom is
```sql
INSERT INTO metrics_daily (date, <col>) VALUES (?, ?)
ON CONFLICT(date) DO UPDATE SET <col> = <col> + excluded.<col>
```
`metrics_daily.date` is the PK (`0004_watchlist_selection_schema.sql:155`), and `fundamentals_fetch_count INTEGER NOT NULL DEFAULT 0` is added by migration 0011 (slice 1, `0011_v2_fundamentals_schema.sql:320`). This slice mirrors that idiom for `fundamentals_fetch_count` with `date = today (TPE)` and value = total successful fetch count for the run. One single accumulating UPSERT at the end of the run (not per-fetch) — keeps it idempotent-friendly and one statement.

**Slice-2 fetcher contract (consumed; `ingest/fundamentals.ts` is built by slice 2, blocked-by):** the locked contract (context file lines 24-29) names four exports and their writes:
- `fetchMonthRevenue(env, symbol, startMonth)` → writes `fundamentals_monthly`.
- `fetchFinancialStatements(env, symbol, startQuarter)` → writes `fundamentals_quarterly` (eps, gross_margin, operating_margin, net_income).
- `fetchBalanceSheet(env, symbol, startQuarter)` → updates `fundamentals_quarterly.equity` + recompute `roe_ttm`.
- `fetchValuation(env, symbol, startDate)` → writes `valuation_daily`.

The contract note says "exact signatures may adapt to existing finmind.ts client pattern; keep names." The existing FinMind client takes a **token** first arg (`finmind.ts:34-56`, `fetchSymbolDaily(token, …)`), so slice 2 *may* land these as `(env, …)` or `(token, …)`. **This plan assumes the `(env, symbol, start)` signature the contract literally states** (env-first), because the fetchers write to D1 (they need `env.DB`), so an env-first signature is the natural shape and matches the contract text. Each fetcher is assumed to return a value whose truthiness/length is irrelevant to this cron — this cron counts a fetch as "attempted+succeeded" when the call resolves without throwing, mirroring how slice-2 fetchers are specced to swallow API errors into `ingest_jobs` rather than throw (spec acceptance "API 錯誤寫 ingest_jobs，不 throw 中斷上游"). To stay robust even if a fetcher does throw, each fetch is wrapped in try/catch; only resolved calls increment the fetch counter. **If slice 2 lands with a `token`-first signature, this is the one integration point to adjust — see "Contract conformance" at the end.**

**"Latest expected month / quarter" derivation (this slice owns the calendar logic):**
- *Expected month:* Taiwan monthly revenue for month *M* is published by the 10th of month *M+1*. So on any day in `[1,10]` of TPE month *M*, the newest revenue that should now exist is for month *M-1*. `expectedMonth = previousMonth(tpeYear, tpeMonth)` formatted `'YYYY-MM'`. A symbol "missing" it ⇔ no row in `fundamentals_monthly` with `month = expectedMonth`.
- *Earnings windows / expected quarter:* anchors are TC-style filing deadlines — Q1 by 5/15, Q2 by 8/14, Q3 by 11/14, Q4/annual by 3/31. Within ±7 calendar days of an anchor (TPE date), the quarter that should now be filed is: 5/15 → prior-year? no — 5/15 files Q1 of the **current** year; 8/14 → Q2 current year; 11/14 → Q3 current year; 3/31 → Q4 of the **previous** year (annual report). `expectedQuarter` formatted `'YYYY-Q<n>'` (matches `fundamentals_quarterly.quarter` format from contract: `'YYYY-Q1'`). A symbol "missing" it ⇔ no row in `fundamentals_quarterly` with `quarter = expectedQuarter`. The ±7-day check compares the TPE date against each anchor date built in the TPE year (for 3/31 the anchor is the current TPE year's 3/31; the *expected quarter* it implies is previous-year Q4).

**Missing-row lookup style (verified D1 idiom):** existing modules read "does a row exist" with `.prepare(…).bind(…).first<…>()` and a null check (e.g. `after-market.ts:15-22` `loadNumberPolicy`, `stop-loss-take-profit.ts:28-42` `loadLatestPrice`). This slice uses one prepared `SELECT 1 FROM <table> WHERE symbol = ? AND <period_col> = ? LIMIT 1` per (symbol, branch), `.first()`, treat `null` as "missing".

**Test harness (verified):** `apps/worker/vitest.config.ts` uses `defineWorkersConfig`, `setupFiles: ['tests/apply-migrations.ts']`, bindings include `FINMIND_TOKEN` etc. `tests/apply-migrations.ts` applies migrations `0001…0010` today; **by the time slice 4 is in flight, slice 1 has merged**, so `0011_v2_fundamentals_schema.sql` is already imported and appended to `orderedMigrations` (slice-1 plan Task 3 wires it). This slice therefore relies on `fundamentals_monthly` / `fundamentals_quarterly` / `valuation_daily` / `metrics_daily.fundamentals_fetch_count` already existing in the test DB; it does **not** modify `apply-migrations.ts`. If those tables are absent when running these tests, slice 1 has not merged — stop and rebase.

**Fetcher mocking strategy (verified, the repo's only module-mock idiom):** the codebase does **not** use `vi.mock()` of modules anywhere. Cron-level tests mock dependencies via namespace import + `vi.spyOn` (verified `tests/crons/after-market-pipeline.test.ts:5-9, 23-38, 43-77`): `import * as fundamentals from '../../src/ingest/fundamentals'` then `vi.spyOn(fundamentals, 'fetchValuation').mockResolvedValue(undefined)`. These slice-4 tests use exactly that. **This requires `apps/worker/src/ingest/fundamentals.ts` to export those four functions at test time** — true once slice 2 has merged (blocked-by). The cron module imports them by name (`import { fetchValuation, fetchMonthRevenue, fetchFinancialStatements, fetchBalanceSheet } from '../ingest/fundamentals'`), and the test spies on the namespace; because the cron imports the live binding, `vi.spyOn` on the namespace object replaces the binding the cron calls (same module instance under the workers pool — verified working for `finmind.fetchSymbolDaily` in `after-market-pipeline.test.ts:23`).

**Time mocking (verified, `tests/simulation/positions.test.ts:18-24`):** `vi.useFakeTimers(); vi.setSystemTime(new Date('<UTC ISO>'))` in `beforeEach`, `vi.useRealTimers()` in `afterEach`. Because the module derives TPE time from `Date.now() + 8h`, the test sets the **UTC** instant such that the shifted time lands on the intended TPE wall-clock day. Concretely a TPE date `D` at 13:50 corresponds to UTC `D 05:50`; for branch-selection only the date matters, so the tests set system time to a chosen `…T06:00:00Z` instant and assert which branches fire.

## Tech Stack

- TypeScript (Cloudflare Workers runtime types: `Env`, `D1Database`).
- Vitest + `@cloudflare/vitest-pool-workers` (`cloudflare:test` `env`, `env.DB`).
- D1 SQLite via prepared statements (`.prepare().bind().first()/.run()/.all()`).
- Test command (repo root): `pnpm test`. Single-file (from `apps/worker`): `pnpm exec vitest run tests/crons/fundamentals-refresh.test.ts`.

---

## Task 1 — Write the failing cron-module test

**Sub-skill:** `superpowers:test-driven-development` (RED step).

- [ ] Create `apps/worker/tests/crons/fundamentals-refresh.test.ts` with the complete code below. It mocks the four slice-2 fetchers via `vi.spyOn` on the `fundamentals` namespace, mocks time with `vi.setSystemTime`, seeds the watchlist, and asserts the three branches + fetch-count accumulation. The "missing-period" assertions seed an existing row for one symbol so the cron must *skip* it (proving the missing-check, not a blind fetch-all).

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runFundamentalsRefresh } from '../../src/crons/fundamentals-refresh';
import * as fundamentals from '../../src/ingest/fundamentals';

async function seedWatchlist(symbols: string[]) {
  await env.DB.exec(`
    DELETE FROM metrics_daily;
    DELETE FROM watchlist;
    DELETE FROM fundamentals_monthly;
    DELETE FROM fundamentals_quarterly;
    DELETE FROM valuation_daily;
  `);
  await env.DB.batch(
    symbols.map((s) =>
      env.DB.prepare(`INSERT INTO watchlist (symbol, name) VALUES (?, ?)`).bind(s, `name-${s}`),
    ),
  );
}

function spyFetchers() {
  const fetchValuation = vi
    .spyOn(fundamentals, 'fetchValuation')
    .mockResolvedValue(undefined as never);
  const fetchMonthRevenue = vi
    .spyOn(fundamentals, 'fetchMonthRevenue')
    .mockResolvedValue(undefined as never);
  const fetchFinancialStatements = vi
    .spyOn(fundamentals, 'fetchFinancialStatements')
    .mockResolvedValue(undefined as never);
  const fetchBalanceSheet = vi
    .spyOn(fundamentals, 'fetchBalanceSheet')
    .mockResolvedValue(undefined as never);
  return { fetchValuation, fetchMonthRevenue, fetchFinancialStatements, fetchBalanceSheet };
}

describe('runFundamentalsRefresh', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('normal weekday (not month 1-10, not earnings window): valuation only, for every watchlist symbol', async () => {
    // 2026-06-25 13:50 TPE == 2026-06-25 05:50 UTC. Day 25 -> no month-revenue branch.
    // Not within +-7d of 5/15, 8/14, 11/14, 3/31 -> no quarterly branch.
    vi.setSystemTime(new Date('2026-06-25T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    const spies = spyFetchers();

    await runFundamentalsRefresh(env);

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    expect(spies.fetchValuation).toHaveBeenCalledWith(env, '2330', '2026-06-25');
    expect(spies.fetchValuation).toHaveBeenCalledWith(env, '2454', '2026-06-25');
    expect(spies.fetchMonthRevenue).not.toHaveBeenCalled();
    expect(spies.fetchFinancialStatements).not.toHaveBeenCalled();
    expect(spies.fetchBalanceSheet).not.toHaveBeenCalled();

    const row = await env.DB
      .prepare(`SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = '2026-06-25'`)
      .first<{ fundamentals_fetch_count: number }>();
    // 2 valuation fetches, no others.
    expect(row?.fundamentals_fetch_count).toBe(2);
  });

  it('month days 1-10: also fetches the previous month revenue for symbols missing it, skipping symbols that already have it', async () => {
    // 2026-06-05 TPE (day 5) -> month-revenue branch. Expected month = previous month = '2026-05'.
    // Not in any earnings window -> no quarterly branch.
    vi.setSystemTime(new Date('2026-06-05T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    // 2330 already has the expected month -> must be skipped by the missing-check.
    await env.DB
      .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue) VALUES ('2330', '2026-05', 1000)`)
      .run();
    const spies = spyFetchers();

    await runFundamentalsRefresh(env);

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    // Only 2454 is missing 2026-05 revenue.
    expect(spies.fetchMonthRevenue).toHaveBeenCalledTimes(1);
    expect(spies.fetchMonthRevenue).toHaveBeenCalledWith(env, '2454', '2026-05');
    expect(spies.fetchFinancialStatements).not.toHaveBeenCalled();
    expect(spies.fetchBalanceSheet).not.toHaveBeenCalled();

    const row = await env.DB
      .prepare(`SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = '2026-06-05'`)
      .first<{ fundamentals_fetch_count: number }>();
    // 2 valuation + 1 month-revenue = 3.
    expect(row?.fundamentals_fetch_count).toBe(3);
  });

  it('earnings window (within +-7d of 5/15): fetches the expected quarter financials + balance sheet for missing symbols', async () => {
    // 2026-05-14 TPE -> within +-7d of 5/15 -> quarterly branch. 5/15 files current-year Q1.
    // Expected quarter = '2026-Q1'. Day 14 -> not in [1,10] -> no month-revenue branch.
    vi.setSystemTime(new Date('2026-05-14T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    // 2330 already has 2026-Q1 -> skipped.
    await env.DB
      .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, eps) VALUES ('2330', '2026-Q1', 5.0)`)
      .run();
    const spies = spyFetchers();

    await runFundamentalsRefresh(env);

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    expect(spies.fetchMonthRevenue).not.toHaveBeenCalled();
    // Only 2454 missing the quarter; financials then balance sheet, both for 2454.
    expect(spies.fetchFinancialStatements).toHaveBeenCalledTimes(1);
    expect(spies.fetchFinancialStatements).toHaveBeenCalledWith(env, '2454', '2026-Q1');
    expect(spies.fetchBalanceSheet).toHaveBeenCalledTimes(1);
    expect(spies.fetchBalanceSheet).toHaveBeenCalledWith(env, '2454', '2026-Q1');

    const row = await env.DB
      .prepare(`SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = '2026-05-14'`)
      .first<{ fundamentals_fetch_count: number }>();
    // 2 valuation + 1 financials + 1 balance sheet = 4.
    expect(row?.fundamentals_fetch_count).toBe(4);
  });

  it('accumulates fundamentals_fetch_count into an existing same-day metrics_daily row instead of overwriting', async () => {
    vi.setSystemTime(new Date('2026-06-25T06:00:00Z'));
    await seedWatchlist(['2330']);
    // Pre-existing same-day row from another cron.
    await env.DB
      .prepare(`INSERT INTO metrics_daily (date, fundamentals_fetch_count) VALUES ('2026-06-25', 7)`)
      .run();
    spyFetchers();

    await runFundamentalsRefresh(env);

    const row = await env.DB
      .prepare(`SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = '2026-06-25'`)
      .first<{ fundamentals_fetch_count: number }>();
    // 7 existing + 1 valuation fetch = 8 (accumulated, not replaced).
    expect(row?.fundamentals_fetch_count).toBe(8);
  });

  it('a fetcher that throws does not abort the run and is not counted', async () => {
    vi.setSystemTime(new Date('2026-06-25T06:00:00Z'));
    await seedWatchlist(['2330', '2454']);
    const spies = spyFetchers();
    spies.fetchValuation.mockReset();
    spies.fetchValuation
      .mockRejectedValueOnce(new Error('finmind down'))
      .mockResolvedValueOnce(undefined as never);

    await expect(runFundamentalsRefresh(env)).resolves.toBeUndefined();

    expect(spies.fetchValuation).toHaveBeenCalledTimes(2);
    const row = await env.DB
      .prepare(`SELECT fundamentals_fetch_count FROM metrics_daily WHERE date = '2026-06-25'`)
      .first<{ fundamentals_fetch_count: number }>();
    // 1 success counted, 1 failure not counted.
    expect(row?.fundamentals_fetch_count).toBe(1);
  });
});
```

> Notes: `vi.restoreAllMocks()` in `beforeEach` resets spies between tests (mirrors `after-market-pipeline.test.ts:22`). `applyAllMigrations` is memoized (shared promise), safe to call each time. The `as never` casts on `mockResolvedValue` keep the test honest about not depending on a concrete return shape from the slice-2 fetchers (whose exact return type slice 2 owns). The earnings-window anchor reasoning (5/15 → current-year Q1; 3/31 → previous-year Q4) is encoded in the assertions and must match the module's `expectedQuarter` logic in Task 3.

## Task 2 — Run the test and confirm it FAILS

**Sub-skill:** `superpowers:test-driven-development` (confirm RED).

- [ ] From `apps/worker`, run only the new test:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/fundamentals-refresh.test.ts
```

- [ ] **Expected:** the test FAILS. The most likely first failure is an import/resolution error: `Cannot find module '../../src/crons/fundamentals-refresh'` (the module does not exist yet). That counts as RED. If `apps/worker/src/ingest/fundamentals.ts` also does not yet export the four functions, you will instead see a resolution/spy error on the `fundamentals` import — **stop**: slice 2 has not merged and slice 4's blocked-by is unmet; do not stub the fetchers here. Only proceed once the failure is specifically "fundamentals-refresh module missing" with `fundamentals.ts` present. Do not write implementation until you have observed this expected red.

## Task 3 — Write the cron module (minimal implementation)

**Sub-skill:** `superpowers:test-driven-development` (GREEN step).

- [ ] Create `apps/worker/src/crons/fundamentals-refresh.ts` with the complete content below. Imports match the repo (`type { Env }` from `../env`; named fetchers from `../ingest/fundamentals`). All SQL uses prepared `.bind()`. The TPE-time and `metrics_daily` accumulation idioms mirror `after-market.ts`.

```ts
import type { Env } from '../env';
import {
  fetchValuation,
  fetchMonthRevenue,
  fetchFinancialStatements,
  fetchBalanceSheet,
} from '../ingest/fundamentals';

// Earnings filing anchors (TPE month/day) and the quarter each one makes "due".
// 5/15 -> current-year Q1, 8/14 -> Q2, 11/14 -> Q3, 3/31 -> previous-year Q4 (annual).
interface EarningsAnchor {
  month: number; // 1-12
  day: number;
  quarterOf: (tpeYear: number) => string; // -> 'YYYY-Q<n>'
}

const EARNINGS_ANCHORS: EarningsAnchor[] = [
  { month: 5, day: 15, quarterOf: (y) => `${y}-Q1` },
  { month: 8, day: 14, quarterOf: (y) => `${y}-Q2` },
  { month: 11, day: 14, quarterOf: (y) => `${y}-Q3` },
  { month: 3, day: 31, quarterOf: (y) => `${y - 1}-Q4` },
];

const EARNINGS_WINDOW_DAYS = 7;
const MONTH_REVENUE_DAY_MAX = 10;

function tpeNow(): Date {
  return new Date(Date.now() + 8 * 3600_000);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Previous calendar month as 'YYYY-MM' relative to a TPE date.
function previousMonth(tpe: Date): string {
  const year = tpe.getUTCFullYear();
  const month = tpe.getUTCMonth(); // 0-11, this month
  const prev = new Date(Date.UTC(year, month - 1, 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
}

// The expected quarter if `tpe` is within +-7 days of any earnings anchor; else null.
function expectedQuarterForWindow(tpe: Date): string | null {
  const year = tpe.getUTCFullYear();
  const tpeMidnightMs = Date.UTC(year, tpe.getUTCMonth(), tpe.getUTCDate());
  for (const anchor of EARNINGS_ANCHORS) {
    const anchorMs = Date.UTC(year, anchor.month - 1, anchor.day);
    const diffDays = Math.abs(tpeMidnightMs - anchorMs) / 86_400_000;
    if (diffDays <= EARNINGS_WINDOW_DAYS) {
      return anchor.quarterOf(year);
    }
  }
  return null;
}

async function listWatchlistSymbols(env: Env): Promise<string[]> {
  const rows = await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>();
  return rows.results.map((r) => r.symbol);
}

async function hasMonthRow(env: Env, symbol: string, month: string): Promise<boolean> {
  const row = await env.DB
    .prepare('SELECT 1 AS one FROM fundamentals_monthly WHERE symbol = ? AND month = ? LIMIT 1')
    .bind(symbol, month)
    .first<{ one: number }>();
  return row != null;
}

async function hasQuarterRow(env: Env, symbol: string, quarter: string): Promise<boolean> {
  const row = await env.DB
    .prepare('SELECT 1 AS one FROM fundamentals_quarterly WHERE symbol = ? AND quarter = ? LIMIT 1')
    .bind(symbol, quarter)
    .first<{ one: number }>();
  return row != null;
}

async function accumulateFetchCount(env: Env, date: string, count: number): Promise<void> {
  await env.DB
    .prepare(
      `INSERT INTO metrics_daily (date, fundamentals_fetch_count)
       VALUES (?, ?)
       ON CONFLICT(date) DO UPDATE SET
         fundamentals_fetch_count = fundamentals_fetch_count + excluded.fundamentals_fetch_count`,
    )
    .bind(date, count)
    .run();
}

// Run one fetch; count it only if it resolves. Never rethrows.
async function countedFetch(label: string, fn: () => Promise<unknown>): Promise<number> {
  try {
    await fn();
    return 1;
  } catch (err) {
    console.error(`[fundamentals-refresh] ${label} failed:`, err);
    return 0;
  }
}

export async function runFundamentalsRefresh(env: Env): Promise<void> {
  const now = tpeNow();
  const today = isoDate(now);
  const dayOfMonth = now.getUTCDate();

  const symbols = await listWatchlistSymbols(env);

  const runMonthRevenue = dayOfMonth >= 1 && dayOfMonth <= MONTH_REVENUE_DAY_MAX;
  const expectedMonth = runMonthRevenue ? previousMonth(now) : null;
  const expectedQuarter = expectedQuarterForWindow(now);

  let fetchCount = 0;

  for (const symbol of symbols) {
    // (a) always: today's valuation.
    fetchCount += await countedFetch(`valuation:${symbol}`, () =>
      fetchValuation(env, symbol, today),
    );

    // (b) month days 1-10: previous month's revenue if missing.
    if (expectedMonth && !(await hasMonthRow(env, symbol, expectedMonth))) {
      fetchCount += await countedFetch(`month-revenue:${symbol}:${expectedMonth}`, () =>
        fetchMonthRevenue(env, symbol, expectedMonth),
      );
    }

    // (c) earnings window: expected quarter financials + balance sheet if missing.
    if (expectedQuarter && !(await hasQuarterRow(env, symbol, expectedQuarter))) {
      fetchCount += await countedFetch(`financials:${symbol}:${expectedQuarter}`, () =>
        fetchFinancialStatements(env, symbol, expectedQuarter),
      );
      fetchCount += await countedFetch(`balance-sheet:${symbol}:${expectedQuarter}`, () =>
        fetchBalanceSheet(env, symbol, expectedQuarter),
      );
    }
  }

  await accumulateFetchCount(env, today, fetchCount);
}
```

- [ ] Re-run the single test file and confirm GREEN:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/fundamentals-refresh.test.ts
```

- [ ] **Expected:** all 5 `it` blocks pass. If the earnings-window test fails on `expectedQuarter`, re-check `expectedQuarterForWindow` and the `quarterOf` mapping (5/15 → current year Q1; 3/31 → previous year Q4). If a fetch-count assertion is off by the number of valuation calls, confirm `countedFetch` increments only on resolve. If `fetchValuation` is called with the wrong date arg, confirm `today = isoDate(tpeNow())` and the call passes `today` (not a `Date`).

## Task 4 — Wire the cron trigger and dispatch

**Sub-skill:** `superpowers:test-driven-development` (GREEN — these are config/dispatch edits; verified by the suite + an explicit dispatch assertion).

- [ ] Add the trigger to `apps/worker/wrangler.toml`. In the `crons = [ … ]` array, add `"50 5 * * 1-5",` after the existing `"45 6 * * 1-5",` line, and add a matching comment under the comment block:

```toml
crons = [
  "0 22 * * *",
  "0 0 * * *",
  "25 0 * * *",
  "35 5 * * 1-5",
  "0 6 * * 1-5",
  "35 6 * * 1-5",
  "40 6 * * 1-5",
  "0 16 * * *",
  "45 6 * * 1-5",
  "50 5 * * 1-5",
  "0 12 * * SUN",
  "0 14 1 * *"
]
```

  and append to the comment block (after the `# 06:45 UTC …` line, keep the others unchanged):

```toml
# 05:50 UTC = 13:50 TPE — watchlist fundamentals refresh
```

- [ ] Wire the dispatch in `apps/worker/src/index.ts`. Add the import next to the other cron imports (after line 12, the `runStopLossTakeProfit` import):

```ts
import { runFundamentalsRefresh } from './crons/fundamentals-refresh';
```

  and add the dispatch guard inside `scheduled()`, mirroring the `45 6 * * 1-5` block (place it after that block, before the `0 12 * * 0` weight-review block):

```ts
    // 05:50 UTC = 13:50 TPE — watchlist fundamentals refresh
    if (event.cron === '50 5 * * 1-5') {
      ctx.waitUntil(runFundamentalsRefresh(env));
    }
```

- [ ] **Write a dispatch test** so the wiring is regression-guarded. Create `apps/worker/tests/crons/fundamentals-refresh-dispatch.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const wranglerToml = readFileSync(
  fileURLToPath(new URL('../../wrangler.toml', import.meta.url)),
  'utf8',
);
const indexTs = readFileSync(
  fileURLToPath(new URL('../../src/index.ts', import.meta.url)),
  'utf8',
);

describe('slice 4 cron wiring', () => {
  it('registers the 50 5 * * 1-5 trigger in wrangler.toml', () => {
    expect(wranglerToml).toContain('"50 5 * * 1-5"');
  });

  it('dispatches the trigger to runFundamentalsRefresh in scheduled()', () => {
    expect(indexTs).toContain("import { runFundamentalsRefresh } from './crons/fundamentals-refresh'");
    expect(indexTs).toMatch(/event\.cron === '50 5 \* \* 1-5'/);
    expect(indexTs).toMatch(/ctx\.waitUntil\(runFundamentalsRefresh\(env\)\)/);
  });
});
```

> This static-source assertion mirrors the spirit of the existing config-coupled tests and guarantees the trigger string and handler call never drift apart. (Reading the source file with `node:fs` works under the workers pool because `nodejs_compat` is enabled — `vitest.config.ts:11`.)

- [ ] Run both new cron test files:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/fundamentals-refresh.test.ts tests/crons/fundamentals-refresh-dispatch.test.ts
```

- [ ] **Expected:** all tests green. If the dispatch test fails, the trigger string in `wrangler.toml` and the `event.cron === '50 5 * * 1-5'` guard must match byte-for-byte.

## Task 5 — Run the full test suite (regression gate)

**Sub-skill:** `superpowers:verification-before-completion`.

- [ ] From the repo root:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && pnpm test
```

- [ ] **Expected:** the whole suite is green, including all prior cron tests (`after-market-pipeline`, `stop-loss-take-profit`, `expire-pending`, `refresh-universe`) and migration tests. The new cron does not touch shared modules, so nothing else should change. If a prior test fails, suspect an accidental edit outside the three intended files — `git diff --stat` should show only `wrangler.toml`, `src/index.ts`, `src/crons/fundamentals-refresh.ts`, and the two new test files. Do not claim completion until this command succeeds.

## Task 6 — Commit

**Sub-skill:** `superpowers:verification-before-completion` (commit only after green).

- [ ] Stage and commit exactly the changed/added files. Commit message format `<type>: <Chinese description>`:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/crons/fundamentals-refresh.ts \
        apps/worker/src/index.ts \
        apps/worker/wrangler.toml \
        apps/worker/tests/crons/fundamentals-refresh.test.ts \
        apps/worker/tests/crons/fundamentals-refresh-dispatch.test.ts && \
git commit -m "feat: 新增 13:50 TPE 基本面刷新 cron"
```

- [ ] Do not push or deploy in this slice (deploy is a later rollout step per spec §Further Notes — `npx wrangler deploy` happens after the full v2 stack lands and `wrangler deployments list` confirms the worker is live). This slice ends at a green commit.

## Acceptance criteria (from issue #25)

- [ ] **wrangler.toml `50 5 * * 1-5` trigger added + handler wired** — `wrangler.toml` array contains `"50 5 * * 1-5"` and `src/index.ts scheduled()` dispatches it to `runFundamentalsRefresh(env)`. Covered by Task 4 dispatch test; verified Task 4/5.
- [ ] **watchlist valuation_daily written** — branch (a) calls `fetchValuation(env, symbol, today)` for every watchlist symbol on every run (the fetcher writes `valuation_daily` per slice-2 contract). Verified by the "normal weekday" and accumulation tests in Task 1.
- [ ] **both conditional branches verified with time mocks** — the month-revenue branch (day 1-10, `vi.setSystemTime('2026-06-05…')`) and the earnings-window branch (±7d of 5/15, `vi.setSystemTime('2026-05-14…')`) each assert the right fetchers fire with the right `expectedMonth`/`expectedQuarter`, and that already-present periods are skipped. Verified in Task 1 tests 2 and 3.
- [ ] **fundamentals_fetch_count accumulates correctly** — the run does one `INSERT … ON CONFLICT(date) DO UPDATE SET fundamentals_fetch_count = fundamentals_fetch_count + excluded.fundamentals_fetch_count`; the accumulation test (Task 1 test 4) proves it adds to an existing same-day row rather than overwriting, and the failure test (test 5) proves only resolved fetches are counted.

## Notes / contract conformance

- **Consumed slice-2 contract — signature assumption (the one deviation risk).** This cron calls the four fetchers as `fetchValuation(env, symbol, startDate)`, `fetchMonthRevenue(env, symbol, startMonth)`, `fetchFinancialStatements(env, symbol, startQuarter)`, `fetchBalanceSheet(env, symbol, startQuarter)` — i.e. **env-first**, exactly as the locked contract names them (context lines 24-29). The contract caveat "exact signatures may adapt to existing finmind.ts client pattern; keep names" means slice 2 *could* land a `token`-first form (`finmind.ts` takes `token` first). If slice 2 ships `(token, …)`, change only the four call sites in `runFundamentalsRefresh` (pass `env.FINMIND_TOKEN` instead of `env`) and the corresponding `toHaveBeenCalledWith(env, …)` assertions in the test. No other logic changes. **Flag to raise at slice-2 integration:** confirm the env-first vs token-first decision and keep slices 4/5/6 consistent with whatever slice 2 lands.
- **Consumed slice-1 schema.** Relies on `fundamentals_monthly`, `fundamentals_quarterly`, `valuation_daily`, and `metrics_daily.fundamentals_fetch_count` from migration 0011. No schema change here; `apply-migrations.ts` already wires 0011 (slice-1 plan Task 3). The "missing period" checks read `fundamentals_monthly.month` (`'YYYY-MM'`) and `fundamentals_quarterly.quarter` (`'YYYY-Q<n>'`) exactly as the contract defines those columns.
- **Calendar logic owned by this slice (not in the contract).** `expectedMonth` = previous calendar month (monthly revenue for month M is filed by the 10th of M+1, so days 1-10 of month M expect month M-1). `expectedQuarter` mapping: 5/15→current-year Q1, 8/14→Q2, 11/14→Q3, 3/31→previous-year Q4. ±7 calendar days, TPE wall-clock. This matches the spec's "每月 1-10 號查新月營收；財報窗（5/15、8/14、11/14、3/31 前後 7 天）查季報" (spec line 76 / §Implementation Decisions). If product later wants a different "expected period" rule, it changes only `previousMonth`/`expectedQuarterForWindow`.
- **Fetch-count semantics.** `fundamentals_fetch_count` counts **successful** fetch calls (valuation + conditional month-revenue + conditional financials + balance-sheet). Failures are logged and skipped, not counted — consistent with the metric's purpose (FinMind quota observability, spec #15) and the slice-2 spec that fetchers swallow API errors into `ingest_jobs`. The on-demand 60-fetch cap from the spec (§邊界/效能) is a **screening-path (slice 5)** concern, not this scheduled refresh; this cron does not impose a cap (watchlist ≈100, three branches gated by missing-checks keep volume bounded). Noted here so slice 5 owns the cap, avoiding double-implementation.
- **No deviation on dispatch/TPE/metrics idioms** — trigger format, `ctx.waitUntil` dispatch, `Date.now()+8h` TPE derivation, and the `ON CONFLICT … DO UPDATE SET col = col + excluded.col` accumulation all mirror verified existing code (`index.ts`, `after-market.ts`).
```
