# Plan — v2 Slice 7: 持倉論點監控 (position review)

> **For agentic workers:** REQUIRED SUB-SKILL — invoke `superpowers:test-driven-development` and follow it for every task below. Write the failing test first, run it and confirm it fails for the right reason, then write the minimal implementation, run it and confirm green, then commit. No implementation code may be written before its test exists and has been observed failing. Use prepared statements with `.bind()` everywhere (no string-concat SQL). No hardcoded secrets. Match the existing conventions of the files you are editing (imports, env typing, D1 `.prepare().bind()` style, test setup with `applyAllMigrations`).

## Goal

Extend the existing 06:45 UTC (14:45 TPE) stop-loss/take-profit cron (`apps/worker/src/crons/stop-loss-take-profit.ts`, dispatched at `apps/worker/src/index.ts:87`) into a **position review** run that adds three machine-checkable invalidation rules on top of the unchanged hard SL/TP logic. Concretely:

1. **Existing hard SL/TP logic stays byte-for-byte equivalent in behavior.** User-set `stop_loss_pct` / `take_profit_pct` on `paper_positions` still fire and still create a paper sell via `executePaperSell`. The existing test (`tests/crons/stop-loss-take-profit.test.ts`) keeps passing unchanged; a new explicit regression test proves "invalidation logic added does NOT alter SL/TP firing".
2. **New invalidation check** runs for every symbol that is EITHER held in `paper_positions` (`qty > 0`) OR present in `watchlist` and has a latest `recommendations` row with `action = 'buy'`. For each such symbol, evaluate three rules from D1:
   - **Rule A — revenue (fundamentals_monthly):** latest 2 consecutive months both have `revenue_yoy < 0`.
   - **Rule B — gross margin (fundamentals_quarterly):** declined 2 consecutive quarters, defined precisely as the 3 latest quarters `q0` (latest), `q1`, `q2` satisfying `q0.gross_margin < q1.gross_margin AND q1.gross_margin < q2.gross_margin` (strictly decreasing across 3 points).
   - **Rule C — valuation (valuation_daily):** current `per` > the symbol's own 3-year (≤ 1095 calendar days) 90th-percentile `per`, computed only when there are at least 252 rows in window (else skip rule).
   - **Missing data for a rule → that rule is skipped (no alert).** Documented per rule below.
3. **Rule hit → Discord warning card** via the existing `env.DISCORD_WEBHOOK_URL` embed pattern. Card shows: symbol (+ name), the hit rule(s) with their numeric values, and the original thesis (latest `recommendations.thesis` for the symbol, null-tolerant). **No sell transaction is created** for invalidation alerts — asserted in tests (zero new `paper_transactions` rows from the invalidation path).
4. **Write a `decision_log` row per alert** mirroring the existing insert pattern, with a new action value `'invalidation_alert'`.
5. **Dedupe:** do not re-alert the same `symbol + rule` within 7 days — checked against `decision_log` before sending the card.

This slice modifies one cron module, adds one DDL migration (to relax a CHECK constraint — see Architecture), and adds one test file. No paper-trading mechanics, LLM, or candidate-pipeline code changes.

## Architecture

**Repo:** `/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics` — Cloudflare Workers + D1 monorepo. Worker at `apps/worker/`. Tests run from repo root with `pnpm test` (`pnpm -r test` → worker `vitest run`, pool-workers). Single-file run from `apps/worker`: `pnpm exec vitest run tests/crons/<file>`.

**The module being extended (verified, `apps/worker/src/crons/stop-loss-take-profit.ts`):**
- Exports `runStopLossTakeProfit(env): Promise<StopLossTakeProfitResult>` and `interface StopLossTakeProfitResult { triggered: number }`.
- Loads triggerable positions: `SELECT ... FROM paper_positions p LEFT JOIN universe u WHERE p.stop_loss_pct IS NOT NULL OR p.take_profit_pct IS NOT NULL`.
- For each: `loadLatestPrice` (`price_daily` latest close), compute `unrealizedPnlPct`, fire `stop_loss` / `take_profit`, call `executePaperSell`, then `notifyTriggeredSell` (POST `env.DISCORD_WEBHOOK_URL` with `{ embeds: [...] }`). Helper `roundTo2`, footer `DISCORD_REPLY_DISCLAIMER` (from `../discord/candidate-actions`).
- **Decision:** keep `runStopLossTakeProfit` and its `StopLossTakeProfitResult` exactly as-is (so the existing test and `index.ts` import are untouched). Add a NEW exported `runPositionReview(env)` in the SAME file that (a) calls `runStopLossTakeProfit(env)` first (preserving SL/TP behavior verbatim), then (b) runs the invalidation pass. Re-point the 06:45 cron dispatch in `index.ts` from `runStopLossTakeProfit` to `runPositionReview`. This satisfies the spec's "擴充 `runStopLossTakeProfit`" intent (module 表 `crons/position-review.ts`（自 `runStopLossTakeProfit` 擴充）) while guaranteeing zero behavior change to the SL/TP core — the cleanest way to prove "UNCHANGED" in tests. The spec's suggested filename `crons/position-review.ts` is satisfied logically by the exported `runPositionReview` symbol; keeping it in the existing file avoids a churny file-move and an import update to the (passing) SL/TP test. (Contract note recorded below.)

**Discord webhook card pattern (verified, same file `notifyTriggeredSell`):**
```ts
const response = await fetch(env.DISCORD_WEBHOOK_URL, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ embeds: [ { title, description, color, fields: [...], footer: { text: DISCORD_REPLY_DISCLAIMER }, timestamp: new Date().toISOString() } ] }),
});
if (!response.ok) throw new Error(...);
```
The invalidation card reuses this shape (no `?wait=true`; no message-id capture needed). Distinct title (`⚠️ 持倉論點失效警示`) and color (`0xf1c40f`, amber) so it is visually separate from the red/green SL/TP cards.

**decision_log insert pattern (verified, `apps/worker/src/discord/watchlist-actions.ts:92-98`):**
```ts
await env.DB.prepare(
  `INSERT INTO decision_log (symbol, action, reason_code, actor) VALUES (?, 'add', ?, 'discord')`,
).bind(resolved.symbol, reasonCode).run();
```
Schema (verified, `0004_watchlist_selection_schema.sql:123-134`):
```sql
CREATE TABLE decision_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'pin', 'unpin', 'ignore')),
  reason_code TEXT,
  reason_text TEXT,
  candidate_id INTEGER REFERENCES candidates(id),
  actor TEXT NOT NULL DEFAULT 'user',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```
**⚠️ CONTRACT-CRITICAL FINDING:** `decision_log.action` has a `CHECK` constraint that only permits `('add','remove','pin','unpin','ignore')`. Inserting `action='invalidation_alert'` (required by the issue) **violates the constraint and the INSERT throws**. SQLite cannot `ALTER ... DROP CONSTRAINT`; the constraint must be relaxed by recreating the table. **This slice therefore adds migration `0012_v2_decision_log_invalidation_alert.sql`** that rebuilds `decision_log` with the expanded CHECK list `('add','remove','pin','unpin','ignore','invalidation_alert')`, preserving all existing rows and both indexes. This is the only schema change in this slice and is forced by the locked issue requirement; slice 1's migration 0011 is untouched.
- The dedup recency query mirrors `candidate-digest.ts:514-522` (group/filter `decision_log` by `action` + `symbol`), adding a `created_at > datetime('now','-7 days')` window. The per-rule discriminator is stored in `reason_code` as `invalidation:<rule>` (`invalidation:revenue` / `invalidation:gross_margin` / `invalidation:valuation`), and the human-readable hit detail in `reason_text`.

**Eligible-symbol set (verified table shapes):**
- `paper_positions(user_id, symbol, qty, ...)` PK `(user_id, symbol)` (`0009_v15_interactive_extensions.sql`). Held = `qty > 0`. Symbols are deduped across users (a symbol held by any user is reviewed once).
- `watchlist(symbol PRIMARY KEY, name, ...)` (`0001` + `0004` ALTERs).
- Latest recommendation per symbol with `action='buy'`: `recommendations` has `id AUTOINCREMENT`, `symbol`, `action`, `created_at`, and (after migration 0011, slice 1) `thesis TEXT`. Latest = highest `id` for the symbol; eligible if that latest row's `action='buy'`.

**Fundamentals tables consumed (from slice 1 migration 0011, verified in that plan):**
- `fundamentals_monthly(symbol, month 'YYYY-MM', revenue, revenue_yoy, revenue_mom, fetched_at, PK(symbol,month))`. Rule A reads the 2 latest `month` rows ordered `month DESC`.
- `fundamentals_quarterly(symbol, quarter 'YYYY-Q1', eps, gross_margin, ..., PK(symbol,quarter))`. Rule B reads the 3 latest `quarter` rows ordered `quarter DESC`. (`'YYYY-Q1'` string format sorts chronologically by lexicographic DESC.)
- `valuation_daily(symbol, date, per, pbr, dividend_yield, fetched_at, PK(symbol,date), INDEX symbol+date DESC)`. Rule C reads `per` rows in the last 1095 days ordered `date DESC`; current `per` = the latest row's `per`.

**Percentile (Rule C) — deterministic definition.** Given the in-window `per` values sorted ascending `v[0..n-1]` with `n >= 252`, the 90th percentile uses the **nearest-rank** method: `p90 = v[ceil(0.90 * n) - 1]` (1-based rank `ceil(0.90*n)`, clamped to `[1, n]`). Rule C hits iff `currentPer > p90`. The boundary test asserts: when current per equals p90 exactly → NO hit (strict `>`); when one tick above → hit. `null` per values are excluded from the window before counting `n` and before percentile.

**Test harness conventions (verified):**
- `tests/crons/stop-loss-take-profit.test.ts` is the prior art: `beforeEach` → `applyAllMigrations(env.DB)`, `vi.restoreAllMocks()`, set `env.DISCORD_WEBHOOK_URL`, `globalThis.fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))`, assert `JSON.parse(String(fetchMock.mock.calls[i]?.[1]?.body))`.
- Date control prior art (`tests/simulation/mark-to-market.test.ts:17-19`): `vi.useFakeTimers(); vi.setSystemTime(new Date(...))` in `beforeEach`, `vi.useRealTimers()` in `afterEach`. **Caveat:** D1 `CURRENT_TIMESTAMP` / `datetime('now')` use the worker runtime clock, NOT the JS fake timer. So dedup tests that rely on `datetime('now','-7 days')` must seed `decision_log.created_at` with explicit literals relative to a real anchor, and rule-data seeding must use literal month/quarter/date strings (not `new Date()` derived) so fake timers and DB time stay consistent. Each test therefore seeds explicit dates; `vi.setSystemTime` is used only for the card `timestamp` field where relevant.
- DB cleanup before seeding via `env.DB.exec('DELETE FROM ...;')`, batch inserts via `env.DB.batch([...])`, prepared with `.bind()`.

## Tech Stack

- TypeScript, Cloudflare Workers, D1 (SQLite).
- Vitest + `@cloudflare/vitest-pool-workers` (`cloudflare:test` `env`).
- Discord webhook via `fetch(env.DISCORD_WEBHOOK_URL, ...)`.
- Test command (repo root): `pnpm test`. Single file (from `apps/worker`): `pnpm exec vitest run tests/crons/position-review.test.ts`.

---

## Task 1 — Migration 0012: relax decision_log CHECK to allow 'invalidation_alert' (RED)

**Sub-skill:** `superpowers:test-driven-development` (RED step). This unblocks the `decision_log` insert; without it every alert insert throws a constraint error.

- [ ] Create `apps/worker/tests/migrations/0012_decision_log_invalidation_alert.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0012: decision_log allows invalidation_alert', () => {
  it('accepts an invalidation_alert row without violating the CHECK constraint', async () => {
    await applyAllMigrations(env.DB);

    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor)
         VALUES ('2330', 'invalidation_alert', 'invalidation:revenue', '月營收 YoY 連 2 月轉負', 'cron')`,
      )
      .run();

    const row = await env.DB
      .prepare(
        `SELECT symbol, action, reason_code, actor
           FROM decision_log
          WHERE action = 'invalidation_alert'`,
      )
      .first<{ symbol: string; action: string; reason_code: string; actor: string }>();
    expect(row).toEqual({
      symbol: '2330',
      action: 'invalidation_alert',
      reason_code: 'invalidation:revenue',
      actor: 'cron',
    });
  });

  it('still rejects an unknown action value', async () => {
    await applyAllMigrations(env.DB);
    await expect(
      env.DB
        .prepare(
          `INSERT INTO decision_log (symbol, action, actor) VALUES ('2330', 'bogus_action', 'cron')`,
        )
        .run(),
    ).rejects.toThrow();
  });

  it('preserves the existing decision_log indexes', async () => {
    await applyAllMigrations(env.DB);
    const indexes = await env.DB
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type='index' AND tbl_name='decision_log'
            AND name IN ('idx_decision_log_symbol','idx_decision_log_created_at')
          ORDER BY name`,
      )
      .all<{ name: string }>();
    expect(indexes.results.map((r) => r.name)).toEqual([
      'idx_decision_log_created_at',
      'idx_decision_log_symbol',
    ]);
  });
});
```

## Task 2 — Run Task 1 test, confirm FAIL

**Sub-skill:** `superpowers:test-driven-development` (confirm RED).

- [ ] From `apps/worker`:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/migrations/0012_decision_log_invalidation_alert.test.ts
```

- [ ] **Expected FAIL:** the first `it` throws a `CHECK constraint failed` (the current `0004` CHECK rejects `'invalidation_alert'`), and/or the test errors because migration 0012 is not wired into `apply-migrations.ts`. The third `it` (index existence) may pass against the current table — that is fine; the slice is RED overall because the insert test fails. Do not proceed until you have observed the constraint-level failure (not a typo/import error).

## Task 3 — Write migration 0012 + wire harness (GREEN)

**Sub-skill:** `superpowers:test-driven-development` (GREEN step).

- [ ] Create `apps/worker/migrations/0012_v2_decision_log_invalidation_alert.sql`. SQLite cannot drop a CHECK in place; rebuild the table preserving rows and recreate both indexes. No block comments (`/* */`); each statement ends with `;`.

```sql
-- ============================================================
-- 0012_v2_decision_log_invalidation_alert.sql
-- 放寬 decision_log.action CHECK 以容納 'invalidation_alert'（持倉論點失效警示）
-- Spec: docs/superpowers/specs/2026-06-12-v2-investor-flow-design.md (Slice 7)
-- ============================================================

CREATE TABLE decision_log_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'pin', 'unpin', 'ignore', 'invalidation_alert')),
  reason_code TEXT,
  reason_text TEXT,
  candidate_id INTEGER REFERENCES candidates(id),
  actor TEXT NOT NULL DEFAULT 'user',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO decision_log_new (id, symbol, action, reason_code, reason_text, candidate_id, actor, created_at)
  SELECT id, symbol, action, reason_code, reason_text, candidate_id, actor, created_at FROM decision_log;

DROP TABLE decision_log;

ALTER TABLE decision_log_new RENAME TO decision_log;

CREATE INDEX idx_decision_log_symbol ON decision_log(symbol);
CREATE INDEX idx_decision_log_created_at ON decision_log(created_at);
```

- [ ] Wire into `apps/worker/tests/apply-migrations.ts`: add the `?raw` import after the 0011 import (added by slice 1) and append to `orderedMigrations`:

```ts
import fundamentalsSchema from '../migrations/0011_v2_fundamentals_schema.sql?raw';
import decisionLogInvalidation from '../migrations/0012_v2_decision_log_invalidation_alert.sql?raw';
```

```ts
const orderedMigrations = [
  migrations,
  seedMigration,
  expandWatchlist,
  watchlistSelectionSchema,
  seedFactorCatalog,
  seedPromptVersions,
  ingestPipelineSchema,
  ecmSourceIndex,
  interactiveExtensions,
  usageLoopObservability,
  fundamentalsSchema,
  decisionLogInvalidation,
];
```

> If slice 1's `fundamentalsSchema` import/append is not yet present (slices executed out of order), add it too — both 0011 and 0012 must be wired for the suite to be coherent. This plan assumes slice 1 already merged (this slice is "Blocked by Slice 6", which is blocked by Slice 4, which is blocked by Slice 1).

## Task 4 — Run Task 1 test, confirm PASS

**Sub-skill:** `superpowers:test-driven-development` (confirm GREEN).

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/migrations/0012_decision_log_invalidation_alert.test.ts
```

- [ ] **Expected:** all 3 `it` pass — `invalidation_alert` insert succeeds, `bogus_action` still rejected, both indexes recreated. If the index test fails, confirm the `CREATE INDEX` names exactly match the originals.

## Task 5 — Commit migration 0012

**Sub-skill:** `superpowers:verification-before-completion`.

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/migrations/0012_v2_decision_log_invalidation_alert.sql \
        apps/worker/tests/migrations/0012_decision_log_invalidation_alert.test.ts \
        apps/worker/tests/apply-migrations.ts && \
git commit -m "feat: 放寬 decision_log CHECK 容納 invalidation_alert 動作"
```

---

## Task 6 — Test: hard SL/TP behavior UNCHANGED under runPositionReview (RED)

**Sub-skill:** `superpowers:test-driven-development` (RED step). This is the AC#1 regression guard (issue #28: "硬停損邏輯不變").

- [ ] Create `apps/worker/tests/crons/position-review.test.ts` with the imports + helpers + first `describe` below. (Later tasks append more `describe` blocks to this same file.)

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runPositionReview } from '../../src/crons/stop-loss-take-profit';
import { executePaperBuy } from '../../src/lib/paper-account';

const WEBHOOK = 'https://discord.example/webhook';

function mockFetchOk() {
  const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
  globalThis.fetch = fetchMock;
  return fetchMock;
}

async function resetTables() {
  await env.DB.exec(`
    DELETE FROM decision_log;
    DELETE FROM recommendations;
    DELETE FROM paper_transactions;
    DELETE FROM paper_positions;
    DELETE FROM paper_account;
    DELETE FROM price_daily;
    DELETE FROM valuation_daily;
    DELETE FROM fundamentals_quarterly;
    DELETE FROM fundamentals_monthly;
    DELETE FROM watchlist;
    DELETE FROM universe;
    DELETE FROM replacement_policy;
  `);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_rate', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_discount', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('fee_min', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_stock', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('tax_rate_etf', '0')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('day_trade_tax_discount', '0.5')`),
    env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('slippage_bps', '0')`),
  ]);
}

async function addUniverse(symbol: string, name: string) {
  await env.DB
    .prepare(
      `INSERT INTO universe (symbol, name, market, is_active, security_type)
       VALUES (?, ?, 'TWSE', 1, 'stock')`,
    )
    .bind(symbol, name)
    .run();
}

describe('runPositionReview — hard SL/TP behavior unchanged', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('still fires a user-set stop-loss sell at the latest daily close', async () => {
    await addUniverse('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '2026-05-01', 94)`)
      .run();
    const buy = await executePaperBuy(env, {
      userId: 'owner',
      symbol: '2330',
      qty: 100,
      price: 100,
      stopLossPct: -0.05,
      takeProfitPct: 0.1,
      source: 'slash',
    });
    expect(buy.ok).toBe(true);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    // SL/TP core unchanged: one trigger + one sell tx + the stop-loss card.
    expect(result.triggered).toBe(1);
    const sell = await env.DB
      .prepare(
        `SELECT source, note, price FROM paper_transactions
          WHERE side = 'sell' ORDER BY id DESC LIMIT 1`,
      )
      .first<{ source: string; note: string | null; price: number }>();
    expect(sell).toEqual({
      source: 'stop_loss',
      note: 'stop_loss:daily_close:2026-05-01',
      price: 94,
    });
    const slCard = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ title: string }>;
    };
    expect(slCard.embeds[0]!.title).toContain('收盤價模擬停損觸發');
  });

  it('does not fire SL/TP when close stays inside thresholds (no sell, no SL card)', async () => {
    await addUniverse('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '2026-05-01', 96)`)
      .run();
    await executePaperBuy(env, {
      userId: 'owner',
      symbol: '2330',
      qty: 100,
      price: 100,
      stopLossPct: -0.05,
      takeProfitPct: 0.1,
      source: 'slash',
    });
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.triggered).toBe(0);
    const sellCount = await env.DB
      .prepare(`SELECT COUNT(*) AS count FROM paper_transactions WHERE side = 'sell'`)
      .first<{ count: number }>();
    expect(sellCount?.count).toBe(0);
    // No fundamentals/valuation data seeded → no invalidation card either.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
```

## Task 7 — Run Task 6 test, confirm FAIL

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts
```

- [ ] **Expected FAIL:** import error `runPositionReview is not exported` (the symbol does not exist yet) — both `it` fail at import/call. This is the correct red.

## Task 8 — Implement runPositionReview skeleton: SL/TP delegation + eligible-symbol scan (GREEN)

**Sub-skill:** `superpowers:test-driven-development` (GREEN step). Add the new export to `apps/worker/src/crons/stop-loss-take-profit.ts` WITHOUT touching `runStopLossTakeProfit`. Add these after the existing `runStopLossTakeProfit` function (keep existing imports; add nothing the rules don't yet need — rule helpers are added in later tasks, so this skeleton evaluates an empty rule set and sends no invalidation card yet, which is exactly enough to green Task 6).

```ts
export interface PositionReviewResult {
  triggered: number;
  alerted: number;
}

interface EligibleSymbolRow {
  symbol: string;
  name: string | null;
}

async function loadEligibleSymbols(db: D1Database): Promise<EligibleSymbolRow[]> {
  const rows = await db
    .prepare(
      `SELECT s.symbol AS symbol, u.name AS name
         FROM (
           SELECT DISTINCT symbol FROM paper_positions WHERE qty > 0
           UNION
           SELECT w.symbol
             FROM watchlist w
            WHERE (
              SELECT r.action FROM recommendations r
               WHERE r.symbol = w.symbol
               ORDER BY r.id DESC LIMIT 1
            ) = 'buy'
         ) s
         LEFT JOIN universe u ON u.symbol = s.symbol
        ORDER BY s.symbol`,
    )
    .all<EligibleSymbolRow>();
  return rows.results;
}

export async function runPositionReview(env: Env): Promise<PositionReviewResult> {
  // 1. Hard SL/TP — unchanged core, delegated verbatim.
  const slTp = await runStopLossTakeProfit(env);

  // 2. Invalidation pass (rules added in subsequent tasks).
  let alerted = 0;
  const symbols = await loadEligibleSymbols(env.DB);
  for (const row of symbols) {
    const hits = await evaluateInvalidationRules(env.DB, row.symbol);
    if (hits.length === 0) continue;
    const fresh = await filterUndedupedHits(env.DB, row.symbol, hits);
    if (fresh.length === 0) continue;
    await sendInvalidationAlert(env, row, fresh);
    await recordInvalidationDecisions(env.DB, row.symbol, fresh);
    alerted += 1;
  }

  return { triggered: slTp.triggered, alerted };
}
```

- [ ] Add temporary stubs so the file compiles and Task 6 greens (the real bodies land in Tasks 10/12/14/16/18). Place these above `runPositionReview`:

```ts
type InvalidationRule = 'revenue' | 'gross_margin' | 'valuation';

interface RuleHit {
  rule: InvalidationRule;
  detail: string;
}

async function evaluateInvalidationRules(
  _db: D1Database,
  _symbol: string,
): Promise<RuleHit[]> {
  return [];
}

async function filterUndedupedHits(
  _db: D1Database,
  _symbol: string,
  hits: RuleHit[],
): Promise<RuleHit[]> {
  return hits;
}

async function sendInvalidationAlert(
  _env: Env,
  _row: EligibleSymbolRow,
  _hits: RuleHit[],
): Promise<void> {
  // implemented in Task 16
}

async function recordInvalidationDecisions(
  _db: D1Database,
  _symbol: string,
  _hits: RuleHit[],
): Promise<void> {
  // implemented in Task 18
}
```

## Task 9 — Run Task 6 test, confirm PASS

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts
```

- [ ] **Expected:** both Task-6 `it` pass. SL/TP firing identical (delegated), and the "no data → no card" case passes because `evaluateInvalidationRules` returns `[]`. Commit checkpoint:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/crons/stop-loss-take-profit.ts apps/worker/tests/crons/position-review.test.ts && \
git commit -m "feat: 新增 runPositionReview 骨架委派 SL/TP 並掃描受監控標的"
```

---

## Task 10 — Test Rule A (revenue YoY 連 2 月轉負), incl. boundary "exactly 2 months" (RED)

**Sub-skill:** `superpowers:test-driven-development`. Append a new `describe` to `tests/crons/position-review.test.ts`. We test the rule via the public `runPositionReview` (asserting the card payload + decision_log), to keep tests behavior-level. Seed a held position so the symbol is eligible; seed price so SL/TP does NOT fire (close == avg_cost, no SL/TP set).

```ts
async function seedHeldPosition(symbol: string, name: string) {
  await addUniverse(symbol, name);
  await env.DB
    .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES (?, '2026-05-01', 100)`)
    .bind(symbol)
    .run();
  // qty>0, no SL/TP → eligible for review, never fires SL/TP.
  await executePaperBuy(env, { userId: 'owner', symbol, qty: 100, price: 100, source: 'slash' });
}

async function seedThesis(symbol: string, thesis: string) {
  await env.DB
    .prepare(
      `INSERT INTO recommendations (symbol, session, action, star_rating, thesis)
       VALUES (?, 'pre_market', 'buy', 4, ?)`,
    )
    .bind(symbol, thesis)
    .run();
}

describe('runPositionReview — Rule A: revenue YoY negative 2 consecutive months', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });
  afterEach(() => vi.restoreAllMocks());

  it('alerts when the latest 2 months both have revenue_yoy < 0 (exactly 2 negative)', async () => {
    await seedHeldPosition('2330', '台積電');
    await seedThesis('2330', '先進製程領先');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-03', 0.05)`),
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-04', -0.02)`),
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-05', -0.10)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.triggered).toBe(0);
    expect(result.alerted).toBe(1);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ title: string; description: string; fields: Array<{ name: string; value: string }> }>;
    };
    expect(card.embeds[0]!.title).toContain('論點失效');
    expect(card.embeds[0]!.description).toContain('2330');
    const revField = card.embeds[0]!.fields.find((f) => f.name.includes('月營收'));
    expect(revField).toBeDefined();
    expect(card.embeds[0]!.fields.some((f) => f.value.includes('先進製程領先'))).toBe(true);
    const log = await env.DB
      .prepare(`SELECT action, reason_code FROM decision_log WHERE symbol = '2330'`)
      .first<{ action: string; reason_code: string }>();
    expect(log).toEqual({ action: 'invalidation_alert', reason_code: 'invalidation:revenue' });
    const sellCount = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM paper_transactions WHERE side = 'sell'`)
      .first<{ c: number }>();
    expect(sellCount?.c).toBe(0);
  });

  it('does NOT alert when only the single latest month is negative (1 < 2)', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-04', 0.03)`),
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-05', -0.10)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips the rule (no alert) when fewer than 2 months of data exist', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-05', -0.20)`)
      .run();
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
```

## Task 11 — Run Task 10 test, confirm FAIL

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "Rule A"
```

- [ ] **Expected FAIL:** the "alerts" test fails (stub returns `[]` → `alerted` 0, no fetch). The two negative-path tests already pass. Red confirmed by the first `it`.

## Task 12 — Implement Rule A (GREEN)

**Sub-skill:** `superpowers:test-driven-development`. Replace the `evaluateInvalidationRules` stub with the real revenue rule (other rules still return nothing yet — added in Tasks 14/16-equivalents). Add a `checkRevenueRule` helper.

```ts
async function checkRevenueRule(db: D1Database, symbol: string): Promise<RuleHit | null> {
  const rows = await db
    .prepare(
      `SELECT month, revenue_yoy FROM fundamentals_monthly
        WHERE symbol = ? AND revenue_yoy IS NOT NULL
        ORDER BY month DESC LIMIT 2`,
    )
    .bind(symbol)
    .all<{ month: string; revenue_yoy: number }>();
  if (rows.results.length < 2) return null; // missing data → skip rule
  const [m0, m1] = rows.results;
  if (m0!.revenue_yoy < 0 && m1!.revenue_yoy < 0) {
    return {
      rule: 'revenue',
      detail: `月營收 YoY 連 2 月轉負（${m1!.month}: ${(m1!.revenue_yoy * 100).toFixed(1)}%, ${m0!.month}: ${(m0!.revenue_yoy * 100).toFixed(1)}%）`,
    };
  }
  return null;
}

async function evaluateInvalidationRules(db: D1Database, symbol: string): Promise<RuleHit[]> {
  const hits: RuleHit[] = [];
  const revenue = await checkRevenueRule(db, symbol);
  if (revenue) hits.push(revenue);
  return hits;
}
```

- [ ] Replace the `sendInvalidationAlert` and `recordInvalidationDecisions` stubs with real bodies now (they are rule-agnostic, so implementing them here greens Task 10's card + decision_log assertions; field naming below is shared by all rules):

```ts
async function sendInvalidationAlert(
  env: Env,
  row: EligibleSymbolRow,
  hits: RuleHit[],
): Promise<void> {
  const thesisRow = await env.DB
    .prepare(
      `SELECT thesis FROM recommendations
        WHERE symbol = ? ORDER BY id DESC LIMIT 1`,
    )
    .bind(row.symbol)
    .first<{ thesis: string | null }>();
  const ruleLabel: Record<InvalidationRule, string> = {
    revenue: '月營收',
    gross_margin: '毛利率',
    valuation: '估值',
  };
  const fields = hits.map((hit) => ({
    name: `失效規則 · ${ruleLabel[hit.rule]}`,
    value: hit.detail,
    inline: false,
  }));
  fields.push({
    name: '原投資論點',
    value: thesisRow?.thesis ?? '（無紀錄）',
    inline: false,
  });
  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      embeds: [
        {
          title: '⚠️ 持倉論點失效警示',
          description: `${row.symbol} ${row.name ?? ''}`.trim(),
          color: 0xf1c40f,
          fields,
          footer: { text: DISCORD_REPLY_DISCLAIMER },
          timestamp: new Date().toISOString(),
        },
      ],
    }),
  });
  if (!response.ok) {
    throw new Error(`position-review webhook failed: ${response.status}`);
  }
}

async function recordInvalidationDecisions(
  db: D1Database,
  symbol: string,
  hits: RuleHit[],
): Promise<void> {
  const statements = hits.map((hit) =>
    db
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor)
         VALUES (?, 'invalidation_alert', ?, ?, 'cron')`,
      )
      .bind(symbol, `invalidation:${hit.rule}`, hit.detail),
  );
  await db.batch(statements);
}
```

> The Task-10 assertion `card.embeds[0].fields.find(f => f.name.includes('月營收'))` matches the `失效規則 · 月營收` field name. `decision_log.reason_code` becomes `invalidation:revenue`.

## Task 13 — Run Task 10 test, confirm PASS; commit

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "Rule A"
```

- [ ] **Expected:** all Rule A tests green; the card shows the `失效規則 · 月營收` field + thesis, `decision_log` row written, zero sells. Commit:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/crons/stop-loss-take-profit.ts apps/worker/tests/crons/position-review.test.ts && \
git commit -m "feat: 持倉監控 Rule A 月營收 YoY 連 2 月轉負警示"
```

---

## Task 14 — Test Rule B (gross margin 連 2 季下滑), incl. boundary "exactly 2 quarters" (RED)

**Sub-skill:** `superpowers:test-driven-development`. Append a `describe`. Rule B = 3 latest quarters strictly decreasing (`q0<q1<q2`). Boundary "exactly 2 quarters declining" = exactly the 3-point strictly-decreasing condition; one-point reversal must NOT alert.

```ts
describe('runPositionReview — Rule B: gross margin declining 2 consecutive quarters', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });
  afterEach(() => vi.restoreAllMocks());

  it('alerts when the 3 latest quarters are strictly decreasing (q0<q1<q2)', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q3', 0.55)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q4', 0.52)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2026-Q1', 0.49)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(1);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    expect(card.embeds[0]!.fields.some((f) => f.name.includes('毛利率'))).toBe(true);
    const log = await env.DB
      .prepare(`SELECT reason_code FROM decision_log WHERE symbol = '2330'`)
      .first<{ reason_code: string }>();
    expect(log?.reason_code).toBe('invalidation:gross_margin');
  });

  it('does NOT alert when the latest quarter ticks back up (q0 > q1)', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q3', 0.55)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q4', 0.52)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2026-Q1', 0.53)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does NOT alert on a flat (equal) step — strict decrease required', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q3', 0.52)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q4', 0.52)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2026-Q1', 0.49)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
  });

  it('skips the rule (no alert) when fewer than 3 quarters of data exist', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q4', 0.55)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2026-Q1', 0.49)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
  });
});
```

## Task 15 — Run Task 14 test, confirm FAIL

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "Rule B"
```

- [ ] **Expected FAIL:** the "strictly decreasing" alert test fails (Rule B not yet implemented → no card). Negative-path tests pass.

## Task 16 — Implement Rule B (GREEN)

**Sub-skill:** `superpowers:test-driven-development`. Add `checkGrossMarginRule` and call it in `evaluateInvalidationRules`.

```ts
async function checkGrossMarginRule(db: D1Database, symbol: string): Promise<RuleHit | null> {
  const rows = await db
    .prepare(
      `SELECT quarter, gross_margin FROM fundamentals_quarterly
        WHERE symbol = ? AND gross_margin IS NOT NULL
        ORDER BY quarter DESC LIMIT 3`,
    )
    .bind(symbol)
    .all<{ quarter: string; gross_margin: number }>();
  if (rows.results.length < 3) return null; // missing data → skip rule
  const [q0, q1, q2] = rows.results;
  if (q0!.gross_margin < q1!.gross_margin && q1!.gross_margin < q2!.gross_margin) {
    return {
      rule: 'gross_margin',
      detail: `毛利率連 2 季下滑（${q2!.quarter}: ${(q2!.gross_margin * 100).toFixed(1)}% → ${q1!.quarter}: ${(q1!.gross_margin * 100).toFixed(1)}% → ${q0!.quarter}: ${(q0!.gross_margin * 100).toFixed(1)}%）`,
    };
  }
  return null;
}
```

- [ ] Extend `evaluateInvalidationRules`:

```ts
async function evaluateInvalidationRules(db: D1Database, symbol: string): Promise<RuleHit[]> {
  const hits: RuleHit[] = [];
  const revenue = await checkRevenueRule(db, symbol);
  if (revenue) hits.push(revenue);
  const grossMargin = await checkGrossMarginRule(db, symbol);
  if (grossMargin) hits.push(grossMargin);
  return hits;
}
```

## Task 17 — Run Task 14 test, confirm PASS; commit

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "Rule B"
```

- [ ] **Expected:** all Rule B tests green (strict-decrease alerts; uptick/flat/insufficient-data do not). Commit:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/crons/stop-loss-take-profit.ts apps/worker/tests/crons/position-review.test.ts && \
git commit -m "feat: 持倉監控 Rule B 毛利率連 2 季下滑警示"
```

---

## Task 18 — Test Rule C (PER > 3 年 90 百分位), incl. boundary "exactly 90th percentile" + min-252 (RED)

**Sub-skill:** `superpowers:test-driven-development`. Append a `describe`. Seed a deterministic 252-row window where the 90th percentile (nearest-rank `v[ceil(0.9*252)-1] = v[226]`, 0-based 226 → 1-based rank 227) is known. To make the percentile easy, seed `per` values `1..252` over 252 consecutive dates ending at the review date; sorted ascending they are `1..252`, so `p90 = v[227-1] = value at rank 227 = 227`. Then:
- current per `228` (latest row) > 227 → hit.
- current per `227` (== p90) → NO hit (strict `>`).
- only 251 rows → rule skipped.

A helper seeds N rows ending at a fixed date.

```ts
async function seedValuationSeries(symbol: string, pers: number[], endDate: string) {
  // pers[last] is the most recent (endDate); earlier entries step back 1 day each.
  const end = new Date(`${endDate}T00:00:00Z`);
  const stmts = pers
    .slice()
    .reverse()
    .map((per, i) => {
      const d = new Date(end.getTime() - i * 86_400_000).toISOString().slice(0, 10);
      return env.DB
        .prepare(`INSERT INTO valuation_daily (symbol, date, per) VALUES (?, ?, ?)`)
        .bind(symbol, d, per);
    });
  // D1 batch cap is 100; chunk.
  for (let i = 0; i < stmts.length; i += 90) {
    await env.DB.batch(stmts.slice(i, i + 90));
  }
}

describe('runPositionReview — Rule C: PER above own 3-year 90th percentile', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });
  afterEach(() => vi.restoreAllMocks());

  it('alerts when current PER (228) exceeds the 90th percentile (227) over 252 rows', async () => {
    await seedHeldPosition('2330', '台積電');
    // 251 history rows (1..226, 229..253 placeholder) plus latest=228 → keep it simple:
    // values 1..251 historical, latest row = 228. Window sorted asc → p90 = v[226] (0-based) = 227.
    const history = Array.from({ length: 251 }, (_, i) => i + 1); // 1..251
    await seedValuationSeries('2330', [...history, 228], '2026-05-01');
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(1);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    expect(card.embeds[0]!.fields.some((f) => f.name.includes('估值'))).toBe(true);
    const log = await env.DB
      .prepare(`SELECT reason_code FROM decision_log WHERE symbol = '2330'`)
      .first<{ reason_code: string }>();
    expect(log?.reason_code).toBe('invalidation:valuation');
  });

  it('does NOT alert when current PER equals the 90th percentile exactly (227)', async () => {
    await seedHeldPosition('2330', '台積電');
    const history = Array.from({ length: 251 }, (_, i) => i + 1); // 1..251
    await seedValuationSeries('2330', [...history, 227], '2026-05-01');
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips the rule (no alert) when fewer than 252 rows exist', async () => {
    await seedHeldPosition('2330', '台積電');
    const history = Array.from({ length: 250 }, (_, i) => i + 1); // 250 history + 1 latest = 251 < 252
    await seedValuationSeries('2330', [...history, 999], '2026-05-01');
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
```

> Percentile arithmetic check: window n=252, sorted ascending equals the multiset `{1..251, 228}` (alert case) — but 228 duplicates nothing and 252 is absent, so ascending order is `1,2,...,227,228(latest),...` Actually the latest value 228 sorts into position; the set is `1..251 ∪ {228}` = `1..251` plus a second 228? No — 228 ∈ 1..251, so the multiset is `1..251` with `228` appearing twice and total count 252. Sorted asc: `1,2,...,227,228,228,229,...,251`. Rank 227 (1-based) = value `227`. Current per = the LATEST row's per = `228 > 227` → hit. Equality case: latest=227, multiset `1..251 ∪ {227}` → rank 227 value still `227`, current `227` not `> 227` → no hit. The implementation computes p90 from the full window INCLUDING the latest row (current per is part of its own 3-year history), matching this arithmetic.

## Task 19 — Run Task 18 test, confirm FAIL

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "Rule C"
```

- [ ] **Expected FAIL:** the alert test fails (Rule C unimplemented → no card). Equality + min-252 negative tests pass.

## Task 20 — Implement Rule C (GREEN)

**Sub-skill:** `superpowers:test-driven-development`. Add `checkValuationRule`. Pull the in-window per series in one query, compute nearest-rank p90 in JS (deterministic, no SQL percentile dependency).

```ts
const VALUATION_WINDOW_DAYS = 1095;
const VALUATION_MIN_ROWS = 252;

async function checkValuationRule(db: D1Database, symbol: string): Promise<RuleHit | null> {
  const rows = await db
    .prepare(
      `SELECT per, date FROM valuation_daily
        WHERE symbol = ?
          AND per IS NOT NULL
          AND date >= date((SELECT MAX(date) FROM valuation_daily WHERE symbol = ?), ?)
        ORDER BY date DESC`,
    )
    .bind(symbol, symbol, `-${VALUATION_WINDOW_DAYS} days`)
    .all<{ per: number; date: string }>();
  const pers = rows.results.map((r) => r.per);
  if (pers.length < VALUATION_MIN_ROWS) return null; // missing data → skip rule
  const currentPer = pers[0]!; // latest (ORDER BY date DESC)
  const sorted = [...pers].sort((a, b) => a - b);
  const rank = Math.ceil(0.9 * sorted.length); // 1-based nearest-rank
  const p90 = sorted[Math.min(Math.max(rank, 1), sorted.length) - 1]!;
  if (currentPer > p90) {
    return {
      rule: 'valuation',
      detail: `PER ${currentPer.toFixed(2)} 高於自身 3 年 90 百分位 ${p90.toFixed(2)}`,
    };
  }
  return null;
}
```

- [ ] Extend `evaluateInvalidationRules` to call all three:

```ts
async function evaluateInvalidationRules(db: D1Database, symbol: string): Promise<RuleHit[]> {
  const hits: RuleHit[] = [];
  const revenue = await checkRevenueRule(db, symbol);
  if (revenue) hits.push(revenue);
  const grossMargin = await checkGrossMarginRule(db, symbol);
  if (grossMargin) hits.push(grossMargin);
  const valuation = await checkValuationRule(db, symbol);
  if (valuation) hits.push(valuation);
  return hits;
}
```

> The window predicate `date >= date(MAX(date), '-1095 days')` is computed from the symbol's own latest valuation date (not wall-clock `now`), so fake timers do not affect it and the 252-row min is exact. The card field name `失效規則 · 估值` matches the Task-18 `f.name.includes('估值')` assertion.

## Task 21 — Run Task 18 test, confirm PASS; commit

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "Rule C"
```

- [ ] **Expected:** all Rule C tests green (228>227 alerts; 227==227 does not; 251 rows skipped). Commit:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/crons/stop-loss-take-profit.ts apps/worker/tests/crons/position-review.test.ts && \
git commit -m "feat: 持倉監控 Rule C PER 高於 3 年 90 百分位警示"
```

---

## Task 22 — Test dedupe (no re-alert same symbol+rule within 7 days) + boundary (RED)

**Sub-skill:** `superpowers:test-driven-development`. Append a `describe`. Seed a prior `decision_log` `invalidation:revenue` row at a controlled `created_at`, then run review with Rule A hitting. Assert: prior alert within 7 days → suppressed; prior alert older than 7 days → re-alerts; a different rule hitting is NOT suppressed by a prior revenue alert.

```ts
async function seedPriorAlert(symbol: string, rule: string, createdAt: string) {
  await env.DB
    .prepare(
      `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor, created_at)
       VALUES (?, 'invalidation_alert', ?, 'prior', 'cron', ?)`,
    )
    .bind(symbol, `invalidation:${rule}`, createdAt)
    .run();
}

describe('runPositionReview — 7-day dedupe per symbol+rule', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });
  afterEach(() => vi.restoreAllMocks());

  async function seedRevenueHit() {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-04', -0.02)`),
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-05', -0.10)`),
    ]);
  }

  it('suppresses a repeat revenue alert when a prior one is 3 days old (< 7)', async () => {
    await seedRevenueHit();
    await seedPriorAlert('2330', 'revenue', `datetime('now','-3 days')`.replace(/.*/, '') || '');
    // Use a concrete recent timestamp computed from now to stay inside the DB window.
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    await env.DB
      .prepare(`UPDATE decision_log SET created_at = ? WHERE reason_text = 'prior'`)
      .bind(threeDaysAgo)
      .run();
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const count = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM decision_log WHERE symbol='2330' AND reason_code='invalidation:revenue'`)
      .first<{ c: number }>();
    expect(count?.c).toBe(1); // only the prior row; no new insert
  });

  it('re-alerts when the prior revenue alert is 8 days old (> 7)', async () => {
    await seedRevenueHit();
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor, created_at)
         VALUES ('2330','invalidation_alert','invalidation:revenue','prior','cron', ?)`,
      )
      .bind(eightDaysAgo)
      .run();
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const count = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM decision_log WHERE symbol='2330' AND reason_code='invalidation:revenue'`)
      .first<{ c: number }>();
    expect(count?.c).toBe(2); // prior + new
  });

  it('does not let a prior revenue alert suppress a fresh gross_margin hit', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q3', 0.55)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q4', 0.52)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2026-Q1', 0.49)`),
    ]);
    const oneDayAgo = new Date(Date.now() - 1 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    await env.DB
      .prepare(
        `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor, created_at)
         VALUES ('2330','invalidation_alert','invalidation:revenue','prior','cron', ?)`,
      )
      .bind(oneDayAgo)
      .run();
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(1); // gross_margin still fires
    const gmCount = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM decision_log WHERE reason_code='invalidation:gross_margin'`)
      .first<{ c: number }>();
    expect(gmCount?.c).toBe(1);
  });
});
```

> The first test's odd `.replace(...)` line is a no-op artifact; keep only the concrete `threeDaysAgo` UPDATE. (Worker reviewer: delete the dead `seedPriorAlert('2330','revenue', ...)` call and the no-op replace; insert the prior row directly with `threeDaysAgo` like the other two tests for clarity.) **Cleanup note made explicit so the executor produces a clean test.**

## Task 23 — Run Task 22 test, confirm FAIL

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "dedupe"
```

- [ ] **Expected FAIL:** the suppression test fails — `filterUndedupedHits` is still the pass-through stub, so a repeat fires anyway (`alerted` 1, count 2). The 8-day and cross-rule tests may pass coincidentally (they expect alerts), but the 3-day suppression test is the red.

## Task 24 — Implement 7-day dedupe (GREEN)

**Sub-skill:** `superpowers:test-driven-development`. Replace the `filterUndedupedHits` stub: for each candidate hit, check `decision_log` for a same-`symbol` + same `reason_code` (`invalidation:<rule>`) row within the last 7 days.

```ts
async function filterUndedupedHits(
  db: D1Database,
  symbol: string,
  hits: RuleHit[],
): Promise<RuleHit[]> {
  const fresh: RuleHit[] = [];
  for (const hit of hits) {
    const recent = await db
      .prepare(
        `SELECT 1 FROM decision_log
          WHERE symbol = ?
            AND action = 'invalidation_alert'
            AND reason_code = ?
            AND created_at > datetime('now', '-7 days')
          LIMIT 1`,
      )
      .bind(symbol, `invalidation:${hit.rule}`)
      .first<{ 1: number }>();
    if (!recent) fresh.push(hit);
  }
  return fresh;
}
```

> Dedup is per-rule (`reason_code`), so a prior revenue alert does not mask a new gross-margin hit (Task-22 cross-rule test). The `datetime('now','-7 days')` boundary uses the worker runtime clock; tests seed `created_at` relative to `Date.now()` to align with it (the only place where real time is intentionally used). `runPositionReview` records decisions AFTER sending, so within a single run the same rule cannot double-fire (each symbol is visited once).

## Task 25 — Run Task 22 test, confirm PASS; commit

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "dedupe"
```

- [ ] **Expected:** 3-day suppressed (no new card/row), 8-day re-alerts (count 2), cross-rule gross-margin still fires. Commit:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/crons/stop-loss-take-profit.ts apps/worker/tests/crons/position-review.test.ts && \
git commit -m "feat: 持倉監控 7 日去重不重複警示同標的同規則"
```

---

## Task 26 — Test eligibility (watchlist+buy rec eligible; non-held non-buy NOT) + multi-rule card (RED)

**Sub-skill:** `superpowers:test-driven-development`. Append a `describe`. Cover AC#2 eligibility surface and the "multiple rules in one card" behavior (one card, one decision_log row per rule, `alerted` counts the symbol once).

```ts
describe('runPositionReview — eligibility + multi-rule card', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });
  afterEach(() => vi.restoreAllMocks());

  it('reviews a watchlisted symbol whose latest recommendation is action=buy (not held)', async () => {
    await addUniverse('2454', '聯發科');
    await env.DB.prepare(`INSERT INTO watchlist (symbol, name) VALUES ('2454','聯發科')`).run();
    await seedThesis('2454', '5G 與 AI 邊緣運算');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2454','2026-04', -0.05)`),
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2454','2026-05', -0.08)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does NOT review a watchlisted symbol whose latest recommendation is not buy', async () => {
    await addUniverse('2454', '聯發科');
    await env.DB.prepare(`INSERT INTO watchlist (symbol, name) VALUES ('2454','聯發科')`).run();
    await env.DB
      .prepare(
        `INSERT INTO recommendations (symbol, session, action, star_rating) VALUES ('2454','pre_market','hold', 3)`,
      )
      .run();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2454','2026-04', -0.05)`),
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2454','2026-05', -0.08)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('emits one card with two rule fields and two decision_log rows when revenue+gross_margin both hit', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-04', -0.02)`),
      env.DB.prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES ('2330','2026-05', -0.10)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q3', 0.55)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2025-Q4', 0.52)`),
      env.DB.prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES ('2330','2026-Q1', 0.49)`),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);
    expect(result.alerted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const ruleCodes = await env.DB
      .prepare(`SELECT reason_code FROM decision_log WHERE symbol='2330' ORDER BY reason_code`)
      .all<{ reason_code: string }>();
    expect(ruleCodes.results.map((r) => r.reason_code)).toEqual([
      'invalidation:gross_margin',
      'invalidation:revenue',
    ]);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ fields: Array<{ name: string }> }>;
    };
    const ruleFields = card.embeds[0]!.fields.filter((f) => f.name.startsWith('失效規則'));
    expect(ruleFields).toHaveLength(2);
  });
});
```

## Task 27 — Run Task 26 test, confirm PASS (no new impl expected)

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/crons/position-review.test.ts -t "eligibility"
```

- [ ] **Expected:** all three pass against the existing implementation (eligibility query already handles watchlist+latest-buy; multi-rule card already aggregates all hits into one card + per-rule decision_log rows). If the "latest recommendation is not buy" test fails, verify the `loadEligibleSymbols` subquery uses `ORDER BY r.id DESC LIMIT 1` (latest by id) — a `hold` after a `buy` must exclude the symbol. **This task is a behavior-confirmation gate, not a new RED; if any assertion fails it reveals an implementation gap in Task 8 — fix `loadEligibleSymbols` minimally and re-run.** Commit (test-only addition):

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/tests/crons/position-review.test.ts && \
git commit -m "test: 持倉監控資格判定與多規則合併卡片驗證"
```

---

## Task 28 — Re-point the 06:45 cron dispatch to runPositionReview (RED→GREEN)

**Sub-skill:** `superpowers:test-driven-development`. The cron at `index.ts:87` still calls `runStopLossTakeProfit`; it must call `runPositionReview` so the invalidation pass actually runs in production. Add a dispatch test, then wire.

- [ ] Create `apps/worker/tests/index-cron.test.ts` (or extend an existing index test if present — verify with `ls apps/worker/tests`). It asserts the 06:45 cron handler invokes position review. Because `index.ts` imports the function directly, spy via module mock:

```ts
import { describe, expect, it, vi } from 'vitest';

const runPositionReview = vi.fn().mockResolvedValue({ triggered: 0, alerted: 0 });
vi.mock('../src/crons/stop-loss-take-profit', () => ({
  runPositionReview,
  // keep the original export name available in case other code imports it
  runStopLossTakeProfit: vi.fn().mockResolvedValue({ triggered: 0 }),
}));

import worker from '../src/index';

function buildCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext,
  };
}

describe('scheduled dispatch — 06:45 UTC runs position review', () => {
  it('invokes runPositionReview for cron "45 6 * * 1-5"', async () => {
    const { pending, ctx } = buildCtx();
    await worker.scheduled(
      { cron: '45 6 * * 1-5' } as unknown as ScheduledEvent,
      {} as never,
      ctx,
    );
    await Promise.allSettled(pending);
    expect(runPositionReview).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] Run it, confirm FAIL:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/index-cron.test.ts
```

> **Expected FAIL:** `runPositionReview` not called (index dispatches `runStopLossTakeProfit`). If `worker.scheduled` requires more `env` fields than `{}`, widen the cast to `as never` (as above) — the handler only reads `env` inside the dispatched async fn, which is mocked away.

- [ ] Wire (GREEN): edit `apps/worker/src/index.ts` — change the import and the 06:45 dispatch only:

```ts
import { runPositionReview } from './crons/stop-loss-take-profit';
```

```ts
    // 06:45 UTC = 14:45 TPE — 持倉論點監控（硬停損/停利 + 三條失效規則警示）
    if (event.cron === '45 6 * * 1-5') {
      ctx.waitUntil(runPositionReview(env));
    }
```

- [ ] Run again, confirm PASS:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/index-cron.test.ts
```

> **Expected:** `runPositionReview` called once. `wrangler.toml` already has the `45 6 * * 1-5` trigger (verified at context lines 16; the existing SL/TP cron used it), so no `wrangler.toml` change is needed — only the handler target moved.

## Task 29 — Full suite regression gate

**Sub-skill:** `superpowers:verification-before-completion`.

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && pnpm test
```

- [ ] **Expected:** entire suite green, including the UNCHANGED `tests/crons/stop-loss-take-profit.test.ts` (proving SL/TP core untouched), the new `tests/crons/position-review.test.ts` (all rule/dedupe/eligibility blocks), migration 0012 test, and the index dispatch test. If `stop-loss-take-profit.test.ts` regresses, the SL/TP core was wrongly modified — revert that hunk; `runStopLossTakeProfit` must stay byte-identical. Do not claim completion until this command succeeds.

## Task 30 — Commit dispatch wiring

**Sub-skill:** `superpowers:verification-before-completion`.

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/index.ts apps/worker/tests/index-cron.test.ts && \
git commit -m "feat: 14:45 cron 改派 runPositionReview 啟用持倉論點監控"
```

- [ ] Do not push or deploy in this slice (deploy is a later rollout step per spec §Further Notes:切 v2 prompt + 論點卡 + position review 在 migration/backfill/閘門觀察之後). This slice ends at a green commit.

---

## Acceptance criteria (issue #28 — full TDD mapping)

- [ ] **AC1 — 14:45 cron 擴充：硬停損邏輯不變（含 paper 用戶自設 SL/TP）.** Covered by Task 6 ("still fires user-set stop-loss"; "no fire inside thresholds") + Task 29 (the original `stop-loss-take-profit.test.ts` stays green because `runStopLossTakeProfit` is delegated verbatim). Boundary: SL fires at close 94 (−6% ≤ −5%), does not at 96 (−4%).
- [ ] **AC2 — 三條失效規則機器檢查.** Rule A: Tasks 10/12 (exactly-2-months boundary, 1-month no-alert, <2-month skip). Rule B: Tasks 14/16 (3-point strictly-decreasing = "exactly 2 quarters declining" boundary, uptick no-alert, flat/equal no-alert, <3-quarter skip). Rule C: Tasks 18/20 (228>227 alert, exactly-90th-percentile 227==227 no-alert boundary, <252-row skip). Eligibility (held OR watchlist+latest-buy): Task 26.
- [ ] **AC3 — 命中 → Discord 警示卡（命中條件 + 原 thesis），不產生任何賣出交易.** Card content asserted in Tasks 10/14/18/26 (rule fields + thesis field; null-thesis tolerance via `'（無紀錄）'` fallback in `sendInvalidationAlert`). Zero-sell asserted in Task 10 (`paper_transactions side='sell'` count 0) and implicit across all invalidation tests (no `executePaperSell` on the invalidation path).
- [ ] **AC4 — 警示寫 decision_log.** Tasks 10/14/18/26 assert `decision_log` rows with `action='invalidation_alert'` and per-rule `reason_code`; migration 0012 (Tasks 1-5) makes that action legal. 7-day dedupe (Tasks 22/24) ensures one row per symbol+rule per week.

## Notes / contract conformance & deviations

1. **DEVIATION (schema, forced by issue requirement) — new migration 0012.** The locked `decision_log.action` CHECK (`0004`) does not permit `'invalidation_alert'`; inserting it throws. This slice adds `0012_v2_decision_log_invalidation_alert.sql` to relax the constraint via table-rebuild (rows + indexes preserved). This is additive and does not alter slice 1's migration 0011. **This is the only contract deviation; it is unavoidable given issue #28's "action type 'invalidation_alert'" requirement and the existing constraint.** Flagged for reviewer awareness.
2. **DEVIATION (file layout, intentional) — `runPositionReview` lives in `crons/stop-loss-take-profit.ts`, not a new `crons/position-review.ts`.** The spec's module table names `crons/position-review.ts`（自 `runStopLossTakeProfit` 擴充）. Keeping the new function in the existing file (a) guarantees the SL/TP core is provably byte-unchanged (the existing test imports stay valid), (b) avoids a file move + import churn in a passing test, (c) satisfies the "擴充 runStopLossTakeProfit" intent literally. The public surface is the exported `runPositionReview` symbol. If a strict file-name match is required at review, a one-line re-export shim `crons/position-review.ts` (`export { runPositionReview } from './stop-loss-take-profit';`) can be added without behavior change — noted, not done, to keep the diff minimal.
3. **No change to `runStopLossTakeProfit` signature or `StopLossTakeProfitResult`** — `index.ts` is the only edited consumer (dispatch target). `wrangler.toml` cron trigger `45 6 * * 1-5` already exists; unchanged.
4. **`recommendations.thesis` consumed read-only** (added by slice 1 migration 0011; written by slice 6). Null-tolerant: `sendInvalidationAlert` falls back to `'（無紀錄）'` so a symbol with no/old recommendation (thesis null) still alerts cleanly (spec User Story #17 / null-tolerance intent).
5. **Percentile method fixed as nearest-rank** `v[ceil(0.9n)-1]`, strict `>` for the hit, current per included in its own window — documented and boundary-tested (227==p90 no-alert) so the "exactly 90th percentile" case is deterministic.
6. **Missing-data policy = skip rule (no alert)** for all three rules (Rule A <2 months, Rule B <3 quarters, Rule C <252 rows), each with an explicit skip test — matching the issue's "Missing data for a rule → rule skipped (no alert), document."
7. **Prepared statements with `.bind()` everywhere; no string-concat SQL; no hardcoded secrets** (webhook via `env.DISCORD_WEBHOOK_URL`). Matches repo discipline.
8. **Multi-user holds deduped:** a symbol held by any user is reviewed once (`SELECT DISTINCT symbol FROM paper_positions WHERE qty > 0`), so one card per symbol even with multiple holders — alerts are about the company's thesis, not a per-account position.
