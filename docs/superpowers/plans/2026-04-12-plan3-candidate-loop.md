# Plan 3: Candidate Loop — Multi-Signal Scoring + Replacement Policy

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 從 Plan 2b 產出的 `event_clusters` + 既有 signal engine，用 5 層 scoring 產出每日候選股清單，套用 replacement policy，寫入 `candidates` 表——讓 Plan 4 的 Discord digest 有東西可以推送。

**Architecture:**
- 5 個獨立 scorer（pure functions），各自產出 0-10 分，orchestrator 做加權合併
- Replacement policy 是一個 pure function：`(currentWatchlist, scoredCandidates, policyConfig) → { addList, removeList }`
- Task 0 把 `stock_profile.sensitive_factors` 反轉成 `sensitive_factor_mapping` rows（零 LLM，純 SQL seed）
- Admin endpoint `/admin/candidate/run` 手動觸發 + cron 掛 `after-market` 的 `ctx.waitUntil`

**Tech Stack:**
- CF Workers + D1
- Vitest + cloudflare:test
- 零新外部依賴

**Spec reference:**
- `docs/superpowers/specs/2026-04-11-watchlist-selection-design.md` § 4 (Loop 2 Candidate), § 2.1 (`candidates` table), § 4 (replacement policy)
- Plan 2b 交付的 `event_clusters`（144 rows with affected_factors + importance）
- Plan 2a 交付的 `stock_profile.sensitive_factors`（811 stocks）

**Out of scope（Plan 4+）：**
- Discord digest（Plan 4）
- Discord commands /watchlist add/remove（Plan 4）
- Decision log + button-based feedback（Plan 4）
- 自動權重校準（v2）
- LLM deep analysis for high-importance clusters（v2）

---

## File Structure

**Create:**
- `apps/worker/src/candidate/rule-scorer.ts` — event_clusters.affected_factors → factor_mapping → symbol scores
- `apps/worker/src/candidate/stat-scorer.ts` — 7d cluster mention z-score
- `apps/worker/src/candidate/llm-scorer.ts` — alias match in cluster summaries
- `apps/worker/src/candidate/tech-liquidity-scorer.ts` — read signals table + price volume
- `apps/worker/src/candidate/combiner.ts` — weighted sum + write candidates
- `apps/worker/src/candidate/replacement.ts` — replacement policy engine
- `apps/worker/src/candidate/pipeline.ts` — orchestrator
- `apps/worker/src/http/admin-candidate-run.ts` — POST /admin/candidate/run
- `apps/worker/src/db/factor-mapping.ts` — seed sensitive_factor_mapping from stock_profile
- `apps/worker/tests/candidate/rule-scorer.test.ts`
- `apps/worker/tests/candidate/stat-scorer.test.ts`
- `apps/worker/tests/candidate/llm-scorer.test.ts`
- `apps/worker/tests/candidate/tech-liquidity-scorer.test.ts`
- `apps/worker/tests/candidate/combiner.test.ts`
- `apps/worker/tests/candidate/replacement.test.ts`
- `apps/worker/tests/candidate/pipeline.test.ts`
- `apps/worker/tests/http/admin-candidate-run.test.ts`
- `apps/worker/tests/db/factor-mapping-seed.test.ts`

**Modify:**
- `apps/worker/src/http/router.ts` — 掛 `/admin/candidate/run`
- `apps/worker/src/crons/after-market.ts` — 附加 candidate pipeline

---

## Task 0: Seed sensitive_factor_mapping from stock_profile

**Why:** `sensitive_factor_mapping` 目前 0 rows。Plan 2a 已經用 LLM 結構化了 811 支股票的 `sensitive_factors` JSON array（白名單 15 個 factor_key）。只要把 `stock_profile.sensitive_factors` 反轉成 `(factor_key, symbol, direction, order_of_effect)` rows 就好——**零 LLM、純 SQL + JS**。

**Files:**
- Create: `apps/worker/src/db/factor-mapping.ts`
- Create: `apps/worker/tests/db/factor-mapping-seed.test.ts`
- Create: `apps/worker/src/http/admin-factor-mapping-seed.ts`
- Modify: `apps/worker/src/http/router.ts`

### - [ ] Step 0.1: 寫 failing test

寫入 `apps/worker/tests/db/factor-mapping-seed.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { seedFactorMappingFromProfiles } from '../../src/db/factor-mapping';

describe('seedFactorMappingFromProfiles', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM sensitive_factor_mapping`);
    await env.DB.exec(`DELETE FROM stock_profile; DELETE FROM universe;`);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`),
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2317','鴻海','TWSE')`),
      env.DB.prepare(`INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('2330','["ai_server_capex","us_chip_sanction"]','llm_structured')`),
      env.DB.prepare(`INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('2317','["usd_twd","ai_server_capex"]','llm_structured')`),
    ]);
  });

  it('inserts mapping rows from stock_profile.sensitive_factors', async () => {
    const res = await seedFactorMappingFromProfiles(env.DB);
    expect(res.inserted).toBe(4);
    const rows = await env.DB.prepare(`SELECT factor_key, symbol FROM sensitive_factor_mapping ORDER BY factor_key, symbol`).all<{ factor_key: string; symbol: string }>();
    expect(rows.results).toEqual([
      { factor_key: 'ai_server_capex', symbol: '2317' },
      { factor_key: 'ai_server_capex', symbol: '2330' },
      { factor_key: 'us_chip_sanction', symbol: '2330' },
      { factor_key: 'usd_twd', symbol: '2317' },
    ]);
  });

  it('is idempotent — second run inserts 0', async () => {
    await seedFactorMappingFromProfiles(env.DB);
    const res = await seedFactorMappingFromProfiles(env.DB);
    expect(res.inserted).toBe(0);
  });

  it('skips stocks with empty or null sensitive_factors', async () => {
    await env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('9999','空','TWSE')`).run();
    await env.DB.prepare(`INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('9999','[]','llm_structured')`).run();
    const res = await seedFactorMappingFromProfiles(env.DB);
    expect(res.inserted).toBe(4); // only 2330 + 2317
  });
});
```

### - [ ] Step 0.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/db/factor-mapping-seed.test.ts 2>&1 | tail -20
```
Expected: FAIL — module not found。

### - [ ] Step 0.3: 實作 factor-mapping seed

寫入 `apps/worker/src/db/factor-mapping.ts`:

```typescript
export interface SeedResult {
  inserted: number;
  skipped: number;
}

interface ProfileRow {
  symbol: string;
  sensitive_factors: string | null;
}

export async function seedFactorMappingFromProfiles(db: D1Database): Promise<SeedResult> {
  const profiles = await db
    .prepare(
      `SELECT sp.symbol, sp.sensitive_factors
         FROM stock_profile sp
         JOIN universe u ON u.symbol = sp.symbol
        WHERE u.is_active = 1
          AND sp.sensitive_factors IS NOT NULL
          AND sp.sensitive_factors != '[]'`,
    )
    .all<ProfileRow>();

  let inserted = 0;
  let skipped = 0;

  for (const row of profiles.results) {
    let factors: string[];
    try {
      factors = JSON.parse(row.sensitive_factors!) as string[];
    } catch {
      skipped++;
      continue;
    }
    if (!Array.isArray(factors) || factors.length === 0) {
      skipped++;
      continue;
    }
    for (const factor of factors) {
      if (typeof factor !== 'string') continue;
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO sensitive_factor_mapping (factor_key, symbol, direction, order_of_effect, confidence, source)
           VALUES (?, ?, 'positive', 1, 0.7, 'llm_seed')`,
        )
        .bind(factor, row.symbol)
        .run();
      if (result.meta?.changes) inserted += result.meta.changes;
    }
  }

  return { inserted, skipped };
}
```

### - [ ] Step 0.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/db/factor-mapping-seed.test.ts 2>&1 | tail -20
```
Expected: 3 tests green。

### - [ ] Step 0.5: 寫 admin endpoint + 掛 router

寫入 `apps/worker/src/http/admin-factor-mapping-seed.ts`:

```typescript
import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import { seedFactorMappingFromProfiles } from '../db/factor-mapping';

export async function handleAdminFactorMappingSeed(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }
  const result = await seedFactorMappingFromProfiles(env.DB);
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
```

修改 `router.ts` 加：
```typescript
import { handleAdminFactorMappingSeed } from './admin-factor-mapping-seed';
// ...
if (url.pathname === '/admin/factor-mapping/seed' && request.method === 'POST') {
  return handleAdminFactorMappingSeed(request, env);
}
```

### - [ ] Step 0.6: Commit

```bash
git add apps/worker/src/db/factor-mapping.ts \
        apps/worker/tests/db/factor-mapping-seed.test.ts \
        apps/worker/src/http/admin-factor-mapping-seed.ts \
        apps/worker/src/http/router.ts
git commit -m "feat(db): seed sensitive_factor_mapping from stock_profile（零 LLM）"
```

---

## Task 1: Rule Scorer — event_clusters.affected_factors → symbol scores

**Files:**
- Create: `apps/worker/src/candidate/rule-scorer.ts`
- Create: `apps/worker/tests/candidate/rule-scorer.test.ts`

### - [ ] Step 1.1: 寫 failing test

寫入 `apps/worker/tests/candidate/rule-scorer.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { computeRuleScores } from '../../src/candidate/rule-scorer';

describe('computeRuleScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM event_clusters; DELETE FROM sensitive_factor_mapping;
      DELETE FROM stock_profile; DELETE FROM universe;
    `);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`),
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2317','鴻海','TWSE')`),
      env.DB.prepare(`INSERT INTO sensitive_factor_mapping (factor_key, symbol, direction, order_of_effect, confidence, source) VALUES ('ai_server_capex','2330','positive',1,0.8,'llm_seed')`),
      env.DB.prepare(`INSERT INTO sensitive_factor_mapping (factor_key, symbol, direction, order_of_effect, confidence, source) VALUES ('ai_server_capex','2317','positive',2,0.6,'llm_seed')`),
      env.DB.prepare(`INSERT INTO event_clusters (id, cluster_key, title, importance, mention_count, source_diversity, first_seen_at, last_seen_at, affected_factors, summarized_at) VALUES ('c1','k1','Nvidia AI 擴張',7,3,2,'2026-04-12T08:00:00Z','2026-04-12T12:00:00Z','["ai_server_capex"]',datetime('now'))`),
    ]);
  });

  it('computes rule_score from affected_factors × mapping × importance', async () => {
    const scores = await computeRuleScores(env.DB, { windowHours: 48 });
    expect(scores.size).toBeGreaterThanOrEqual(1);
    const s2330 = scores.get('2330');
    expect(s2330).toBeDefined();
    // score = importance(7) × confidence(0.8) × (1/order_of_effect(1)) = 5.6
    expect(s2330!.score).toBeCloseTo(5.6, 1);
    expect(s2330!.topClusters).toContain('c1');
    expect(s2330!.topFactors).toContain('ai_server_capex');
    const s2317 = scores.get('2317');
    // score = 7 × 0.6 × (1/2) = 2.1
    expect(s2317!.score).toBeCloseTo(2.1, 1);
  });

  it('skips clusters outside window', async () => {
    await env.DB.prepare(
      `INSERT INTO event_clusters (id, cluster_key, title, importance, mention_count, source_diversity, first_seen_at, last_seen_at, affected_factors, summarized_at) VALUES ('c_old','k2','Old event',8,1,1,'2026-04-01T00:00:00Z','2026-04-01T00:00:00Z','["ai_server_capex"]',datetime('now'))`,
    ).run();
    const scores = await computeRuleScores(env.DB, { windowHours: 24 });
    // only c1 is within window, c_old is outside
    const s2330 = scores.get('2330');
    expect(s2330?.topClusters).not.toContain('c_old');
  });

  it('returns empty map when no clusters have affected_factors', async () => {
    await env.DB.exec(`DELETE FROM event_clusters`);
    const scores = await computeRuleScores(env.DB, { windowHours: 48 });
    expect(scores.size).toBe(0);
  });
});
```

### - [ ] Step 1.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/candidate/rule-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 1.3: 實作 rule scorer

寫入 `apps/worker/src/candidate/rule-scorer.ts`:

```typescript
export interface RuleScoreEntry {
  score: number;
  topClusters: string[];
  topFactors: string[];
}

export interface RuleScoreOptions {
  windowHours?: number;
}

interface ClusterRow {
  id: string;
  importance: number;
  affected_factors: string | null;
}

interface MappingRow {
  symbol: string;
  confidence: number;
  order_of_effect: number;
}

export async function computeRuleScores(
  db: D1Database,
  opts: RuleScoreOptions = {},
): Promise<Map<string, RuleScoreEntry>> {
  const windowHours = opts.windowHours ?? 48;
  const sinceIso = new Date(Date.now() - windowHours * 3600_000).toISOString();

  const clusters = await db
    .prepare(
      `SELECT id, importance, affected_factors FROM event_clusters
        WHERE summarized_at IS NOT NULL
          AND affected_factors IS NOT NULL AND affected_factors != '[]'
          AND last_seen_at >= ?
        ORDER BY importance DESC`,
    )
    .bind(sinceIso)
    .all<ClusterRow>();

  const result = new Map<string, RuleScoreEntry>();

  for (const cluster of clusters.results) {
    let factors: string[];
    try {
      factors = JSON.parse(cluster.affected_factors!) as string[];
    } catch {
      continue;
    }
    if (!Array.isArray(factors) || factors.length === 0) continue;

    for (const factor of factors) {
      const mappings = await db
        .prepare(
          `SELECT symbol, confidence, order_of_effect FROM sensitive_factor_mapping WHERE factor_key = ?`,
        )
        .bind(factor)
        .all<MappingRow>();

      for (const m of mappings.results) {
        const delta = cluster.importance * m.confidence * (1 / m.order_of_effect);
        let entry = result.get(m.symbol);
        if (!entry) {
          entry = { score: 0, topClusters: [], topFactors: [] };
          result.set(m.symbol, entry);
        }
        entry.score += delta;
        if (!entry.topClusters.includes(cluster.id) && entry.topClusters.length < 3) {
          entry.topClusters.push(cluster.id);
        }
        if (!entry.topFactors.includes(factor) && entry.topFactors.length < 5) {
          entry.topFactors.push(factor);
        }
      }
    }
  }

  return result;
}
```

### - [ ] Step 1.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/rule-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 1.5: Commit

```bash
git add apps/worker/src/candidate/rule-scorer.ts \
        apps/worker/tests/candidate/rule-scorer.test.ts
git commit -m "feat(candidate): rule scorer — affected_factors × factor_mapping"
```

---

## Task 2: Stat Scorer — 7-day cluster mention z-score

**Files:**
- Create: `apps/worker/src/candidate/stat-scorer.ts`
- Create: `apps/worker/tests/candidate/stat-scorer.test.ts`

### - [ ] Step 2.1: 寫 failing test

寫入 `apps/worker/tests/candidate/stat-scorer.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { computeStatScores } from '../../src/candidate/stat-scorer';

describe('computeStatScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM event_cluster_members; DELETE FROM event_clusters; DELETE FROM raw_news; DELETE FROM universe;`);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`),
    ]);
  });

  it('computes z-score from 7d mention count vs 30d baseline', async () => {
    // Insert raw_news with resolved_symbols containing 2330
    for (let i = 0; i < 10; i++) {
      await env.DB.prepare(
        `INSERT INTO raw_news (source, url, title, resolved_symbols, resolved_at, published_at)
         VALUES ('t', 'u${i}', 'test', '["2330"]', datetime('now'), datetime('now', '-${i} hours'))`,
      ).run();
    }
    const scores = await computeStatScores(env.DB);
    const s = scores.get('2330');
    expect(s).toBeDefined();
    expect(s!.mentionCount7d).toBe(10);
    expect(typeof s!.score).toBe('number');
    expect(s!.score).toBeGreaterThan(0);
  });

  it('returns 0 for symbols with no recent mentions', async () => {
    const scores = await computeStatScores(env.DB);
    expect(scores.size).toBe(0);
  });
});
```

### - [ ] Step 2.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/candidate/stat-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 2.3: 實作 stat scorer

寫入 `apps/worker/src/candidate/stat-scorer.ts`:

```typescript
export interface StatScoreEntry {
  score: number;
  mentionCount7d: number;
  mentionCount30d: number;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

export async function computeStatScores(db: D1Database): Promise<Map<string, StatScoreEntry>> {
  // Count how many resolved raw_news/raw_posts mention each symbol in last 7 days
  const since7d = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const since30d = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();

  const recent7d = await db
    .prepare(
      `SELECT resolved_symbols FROM raw_news
        WHERE resolved_at IS NOT NULL AND resolved_symbols != '[]'
          AND COALESCE(published_at, scraped_at) >= ?
       UNION ALL
       SELECT resolved_symbols FROM raw_posts
        WHERE resolved_at IS NOT NULL AND resolved_symbols != '[]'
          AND COALESCE(posted_at, scraped_at) >= ?`,
    )
    .bind(since7d, since7d)
    .all<{ resolved_symbols: string }>();

  const recent30d = await db
    .prepare(
      `SELECT resolved_symbols FROM raw_news
        WHERE resolved_at IS NOT NULL AND resolved_symbols != '[]'
          AND COALESCE(published_at, scraped_at) >= ?
       UNION ALL
       SELECT resolved_symbols FROM raw_posts
        WHERE resolved_at IS NOT NULL AND resolved_symbols != '[]'
          AND COALESCE(posted_at, scraped_at) >= ?`,
    )
    .bind(since30d, since30d)
    .all<{ resolved_symbols: string }>();

  const count7d = new Map<string, number>();
  for (const row of recent7d.results) {
    const symbols = JSON.parse(row.resolved_symbols) as string[];
    for (const s of symbols) count7d.set(s, (count7d.get(s) ?? 0) + 1);
  }

  const count30d = new Map<string, number>();
  for (const row of recent30d.results) {
    const symbols = JSON.parse(row.resolved_symbols) as string[];
    for (const s of symbols) count30d.set(s, (count30d.get(s) ?? 0) + 1);
  }

  const result = new Map<string, StatScoreEntry>();
  for (const [symbol, c7] of count7d) {
    const c30 = count30d.get(symbol) ?? c7;
    const dailyAvg30 = c30 / 30;
    const dailyAvg7 = c7 / 7;
    const stdDev = Math.max(dailyAvg30 * 0.5, 0.5); // rough std estimate
    const zScore = dailyAvg30 > 0 ? (dailyAvg7 - dailyAvg30) / stdDev : 0;
    result.set(symbol, {
      score: sigmoid(zScore) * 10,
      mentionCount7d: c7,
      mentionCount30d: c30,
    });
  }

  return result;
}
```

### - [ ] Step 2.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/stat-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 2.5: Commit

```bash
git add apps/worker/src/candidate/stat-scorer.ts \
        apps/worker/tests/candidate/stat-scorer.test.ts
git commit -m "feat(candidate): stat scorer — 7d mention z-score"
```

---

## Task 3: LLM + Technical + Liquidity Scorers

**Files:**
- Create: `apps/worker/src/candidate/llm-scorer.ts`
- Create: `apps/worker/src/candidate/tech-liquidity-scorer.ts`
- Create: `apps/worker/tests/candidate/llm-scorer.test.ts`
- Create: `apps/worker/tests/candidate/tech-liquidity-scorer.test.ts`

### - [ ] Step 3.1: 寫 LLM scorer failing test

寫入 `apps/worker/tests/candidate/llm-scorer.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { computeLlmScores } from '../../src/candidate/llm-scorer';

describe('computeLlmScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM event_clusters; DELETE FROM stock_aliases; DELETE FROM universe;`);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('台積電','2330','name')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('TSMC','2330','en')`),
      env.DB.prepare(`INSERT INTO event_clusters (id, cluster_key, title, summary, importance, mention_count, source_diversity, first_seen_at, last_seen_at, summarized_at) VALUES ('c1','k','TSMC Q1 營收創高','TSMC reported record Q1 revenue driven by AI chip demand',7,3,2,'2026-04-12T08:00:00Z','2026-04-12T12:00:00Z',datetime('now'))`),
    ]);
  });

  it('scores symbols mentioned in cluster summaries via alias match', async () => {
    const scores = await computeLlmScores(env.DB, { windowHours: 48 });
    const s = scores.get('2330');
    expect(s).toBeDefined();
    // score = importance(7) × 0.3 = 2.1
    expect(s!.score).toBeCloseTo(2.1, 1);
  });

  it('returns empty when no alias hits in summaries', async () => {
    await env.DB.exec(`DELETE FROM stock_aliases`);
    const scores = await computeLlmScores(env.DB, { windowHours: 48 });
    expect(scores.size).toBe(0);
  });
});
```

### - [ ] Step 3.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/candidate/llm-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 3.3: 實作 LLM scorer

寫入 `apps/worker/src/candidate/llm-scorer.ts`:

```typescript
import { buildAliasIndex, resolveSymbols, type AliasRow } from '../ingest/entity-resolve';

export interface LlmScoreEntry {
  score: number;
}

export interface LlmScoreOptions {
  windowHours?: number;
}

interface ClusterSummaryRow {
  id: string;
  importance: number;
  title: string | null;
  summary: string | null;
}

export async function computeLlmScores(
  db: D1Database,
  opts: LlmScoreOptions = {},
): Promise<Map<string, LlmScoreEntry>> {
  const windowHours = opts.windowHours ?? 48;
  const sinceIso = new Date(Date.now() - windowHours * 3600_000).toISOString();

  const aliases = await db.prepare(`SELECT alias, symbol FROM stock_aliases`).all<AliasRow>();
  const index = buildAliasIndex(aliases.results);

  const clusters = await db
    .prepare(
      `SELECT id, importance, title, summary FROM event_clusters
        WHERE summarized_at IS NOT NULL AND last_seen_at >= ?`,
    )
    .bind(sinceIso)
    .all<ClusterSummaryRow>();

  const result = new Map<string, LlmScoreEntry>();
  for (const c of clusters.results) {
    const text = [c.title ?? '', c.summary ?? ''].join(' ');
    const symbols = resolveSymbols(text, index);
    for (const sym of symbols) {
      const entry = result.get(sym) ?? { score: 0 };
      entry.score += c.importance * 0.3;
      result.set(sym, entry);
    }
  }

  return result;
}
```

### - [ ] Step 3.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/llm-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 3.5: 寫 tech+liquidity scorer failing test

寫入 `apps/worker/tests/candidate/tech-liquidity-scorer.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { computeTechScores, computeLiquidityScores } from '../../src/candidate/tech-liquidity-scorer';

describe('computeTechScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM signals`);
  });

  it('sums weighted_value from latest signals run per symbol', async () => {
    const runAt = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO signals (symbol, run_at, session, signal_key, raw_value, weighted_value) VALUES ('2330',?,'post_market','rsi_oversold',1.0,2.5)`).bind(runAt),
      env.DB.prepare(`INSERT INTO signals (symbol, run_at, session, signal_key, raw_value, weighted_value) VALUES ('2330',?,'post_market','macd_golden_cross',1.0,1.5)`).bind(runAt),
    ]);
    const scores = await computeTechScores(env.DB);
    const s = scores.get('2330');
    expect(s).toBeDefined();
    expect(s!.score).toBeCloseTo(4.0, 1);
  });
});

describe('computeLiquidityScores', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM price_daily`);
  });

  it('computes sigmoid of average daily volume', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO price_daily (symbol, date, close, volume) VALUES ('2330',?,500,50000000)`).bind(today),
    ]);
    const scores = await computeLiquidityScores(env.DB);
    const s = scores.get('2330');
    expect(s).toBeDefined();
    expect(s!.score).toBeGreaterThan(0);
    expect(s!.score).toBeLessThanOrEqual(10);
  });

  it('returns empty for no price data', async () => {
    const scores = await computeLiquidityScores(env.DB);
    expect(scores.size).toBe(0);
  });
});
```

### - [ ] Step 3.6: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/candidate/tech-liquidity-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 3.7: 實作 tech+liquidity scorer

寫入 `apps/worker/src/candidate/tech-liquidity-scorer.ts`:

```typescript
export interface TechScoreEntry {
  score: number;
}

export interface LiquidityScoreEntry {
  score: number;
  avgVolume: number;
}

function sigmoid10(x: number): number {
  return 10 / (1 + Math.exp(-x));
}

export async function computeTechScores(db: D1Database): Promise<Map<string, TechScoreEntry>> {
  // Get the latest signal run_at
  const latestRun = await db
    .prepare(`SELECT MAX(run_at) AS latest FROM signals`)
    .first<{ latest: string | null }>();
  if (!latestRun?.latest) return new Map();

  const rows = await db
    .prepare(
      `SELECT symbol, SUM(weighted_value) AS total
         FROM signals WHERE run_at = ?
         GROUP BY symbol`,
    )
    .bind(latestRun.latest)
    .all<{ symbol: string; total: number }>();

  const result = new Map<string, TechScoreEntry>();
  for (const r of rows.results) {
    result.set(r.symbol, { score: r.total });
  }
  return result;
}

export async function computeLiquidityScores(db: D1Database): Promise<Map<string, LiquidityScoreEntry>> {
  const since = new Date(Date.now() - 20 * 24 * 3600_000).toISOString().slice(0, 10);
  const rows = await db
    .prepare(
      `SELECT symbol, AVG(volume * close) AS avg_turnover
         FROM price_daily
        WHERE date >= ? AND volume IS NOT NULL AND close IS NOT NULL
        GROUP BY symbol`,
    )
    .bind(since)
    .all<{ symbol: string; avg_turnover: number }>();

  const result = new Map<string, LiquidityScoreEntry>();
  // Normalize: 1億 turnover → sigmoid midpoint
  const midpoint = 100_000_000;
  for (const r of rows.results) {
    const normalized = Math.log(Math.max(r.avg_turnover, 1) / midpoint);
    result.set(r.symbol, {
      score: sigmoid10(normalized),
      avgVolume: r.avg_turnover,
    });
  }
  return result;
}
```

### - [ ] Step 3.8: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/tech-liquidity-scorer.test.ts 2>&1 | tail -20
```

### - [ ] Step 3.9: Commit

```bash
git add apps/worker/src/candidate/llm-scorer.ts \
        apps/worker/tests/candidate/llm-scorer.test.ts \
        apps/worker/src/candidate/tech-liquidity-scorer.ts \
        apps/worker/tests/candidate/tech-liquidity-scorer.test.ts
git commit -m "feat(candidate): LLM scorer + technical scorer + liquidity scorer"
```

---

## Task 4: Score Combiner + Candidate Writer

**Files:**
- Create: `apps/worker/src/candidate/combiner.ts`
- Create: `apps/worker/tests/candidate/combiner.test.ts`

### - [ ] Step 4.1: 寫 failing test

寫入 `apps/worker/tests/candidate/combiner.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { combineScores, type ScoredCandidate } from '../../src/candidate/combiner';
import type { RuleScoreEntry } from '../../src/candidate/rule-scorer';

describe('combineScores', () => {
  it('computes weighted total_score from 5 layers', () => {
    const rule = new Map<string, RuleScoreEntry>([['2330', { score: 8, topClusters: ['c1'], topFactors: ['ai_server_capex'] }]]);
    const stat = new Map([['2330', { score: 6, mentionCount7d: 10, mentionCount30d: 20 }]]);
    const llm = new Map([['2330', { score: 3 }]]);
    const tech = new Map([['2330', { score: 4 }]]);
    const liquidity = new Map([['2330', { score: 7, avgVolume: 100000000 }]]);

    const candidates = combineScores(rule, stat, llm, tech, liquidity);
    expect(candidates.length).toBe(1);
    const c = candidates[0];
    expect(c.symbol).toBe('2330');
    // total = 0.40*8 + 0.20*6 + 0.10*3 + 0.20*4 + 0.10*7 = 3.2+1.2+0.3+0.8+0.7 = 6.2
    expect(c.totalScore).toBeCloseTo(6.2, 1);
    expect(c.ruleScore).toBeCloseTo(8, 1);
    expect(c.topClusters).toEqual(['c1']);
  });

  it('includes symbols from any scorer even if missing from others', () => {
    const rule = new Map<string, RuleScoreEntry>([['2330', { score: 5, topClusters: [], topFactors: [] }]]);
    const stat = new Map();
    const llm = new Map();
    const tech = new Map();
    const liquidity = new Map();
    const candidates = combineScores(rule, stat, llm, tech, liquidity);
    expect(candidates.length).toBe(1);
    expect(candidates[0].totalScore).toBeCloseTo(0.40 * 5, 1);
  });

  it('sorts by totalScore descending', () => {
    const rule = new Map<string, RuleScoreEntry>([
      ['LOW', { score: 1, topClusters: [], topFactors: [] }],
      ['HIGH', { score: 9, topClusters: [], topFactors: [] }],
    ]);
    const candidates = combineScores(rule, new Map(), new Map(), new Map(), new Map());
    expect(candidates[0].symbol).toBe('HIGH');
  });
});
```

### - [ ] Step 4.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/candidate/combiner.test.ts 2>&1 | tail -20
```

### - [ ] Step 4.3: 實作 combiner

寫入 `apps/worker/src/candidate/combiner.ts`:

```typescript
import type { RuleScoreEntry } from './rule-scorer';
import type { StatScoreEntry } from './stat-scorer';
import type { LlmScoreEntry } from './llm-scorer';
import type { TechScoreEntry, LiquidityScoreEntry } from './tech-liquidity-scorer';

export interface ScoredCandidate {
  symbol: string;
  totalScore: number;
  ruleScore: number;
  statScore: number;
  llmScore: number;
  technicalScore: number;
  liquidityScore: number;
  topClusters: string[];
  topFactors: string[];
}

const WEIGHTS = {
  rule: 0.40,
  stat: 0.20,
  llm: 0.10,
  technical: 0.20,
  liquidity: 0.10,
} as const;

export function combineScores(
  rule: Map<string, RuleScoreEntry>,
  stat: Map<string, StatScoreEntry>,
  llm: Map<string, LlmScoreEntry>,
  tech: Map<string, TechScoreEntry>,
  liquidity: Map<string, LiquidityScoreEntry>,
): ScoredCandidate[] {
  const allSymbols = new Set<string>();
  for (const m of [rule, stat, llm, tech, liquidity]) {
    for (const k of m.keys()) allSymbols.add(k);
  }

  const candidates: ScoredCandidate[] = [];
  for (const symbol of allSymbols) {
    const r = rule.get(symbol);
    const s = stat.get(symbol);
    const l = llm.get(symbol);
    const t = tech.get(symbol);
    const liq = liquidity.get(symbol);

    const ruleScore = r?.score ?? 0;
    const statScore = s?.score ?? 0;
    const llmScore = l?.score ?? 0;
    const technicalScore = t?.score ?? 0;
    const liquidityScore = liq?.score ?? 0;

    const totalScore =
      WEIGHTS.rule * ruleScore +
      WEIGHTS.stat * statScore +
      WEIGHTS.llm * llmScore +
      WEIGHTS.technical * technicalScore +
      WEIGHTS.liquidity * liquidityScore;

    candidates.push({
      symbol,
      totalScore,
      ruleScore,
      statScore,
      llmScore,
      technicalScore,
      liquidityScore,
      topClusters: r?.topClusters ?? [],
      topFactors: r?.topFactors ?? [],
    });
  }

  candidates.sort((a, b) => b.totalScore - a.totalScore);
  return candidates;
}
```

### - [ ] Step 4.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/combiner.test.ts 2>&1 | tail -20
```

### - [ ] Step 4.5: Commit

```bash
git add apps/worker/src/candidate/combiner.ts \
        apps/worker/tests/candidate/combiner.test.ts
git commit -m "feat(candidate): 5-layer weighted score combiner"
```

---

## Task 5: Replacement Policy Engine

**Files:**
- Create: `apps/worker/src/candidate/replacement.ts`
- Create: `apps/worker/tests/candidate/replacement.test.ts`

### - [ ] Step 5.1: 寫 failing test

寫入 `apps/worker/tests/candidate/replacement.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { applyReplacementPolicy, type PolicyConfig, type WatchlistEntry } from '../../src/candidate/replacement';
import type { ScoredCandidate } from '../../src/candidate/combiner';

const defaultPolicy: PolicyConfig = {
  maxSlots: 100,
  pinnedReserveMax: 30,
  dailyMaxNew: 10,
  perThemeMax: 15,
  staleDaysThreshold: 14,
  staleDaysToDropInDays: 30,
  minConfidenceToKeep: 0.3,
};

describe('applyReplacementPolicy', () => {
  it('suggests adding top candidates not in watchlist', () => {
    const watchlist: WatchlistEntry[] = [
      { symbol: '2330', isPinned: 1, confidence: 0.8, lastEvidenceAt: new Date().toISOString(), themeTag: null },
    ];
    const candidates: ScoredCandidate[] = [
      { symbol: 'NEW1', totalScore: 8, ruleScore: 5, statScore: 3, llmScore: 1, technicalScore: 2, liquidityScore: 5, topClusters: [], topFactors: [] },
      { symbol: '2330', totalScore: 7, ruleScore: 4, statScore: 3, llmScore: 1, technicalScore: 2, liquidityScore: 5, topClusters: [], topFactors: [] },
    ];
    const result = applyReplacementPolicy(watchlist, candidates, defaultPolicy);
    expect(result.addList.map((a) => a.symbol)).toContain('NEW1');
    expect(result.addList.map((a) => a.symbol)).not.toContain('2330'); // already in watchlist
  });

  it('suggests removing stale non-pinned entries', () => {
    const staleDate = new Date(Date.now() - 31 * 24 * 3600_000).toISOString();
    const watchlist: WatchlistEntry[] = [
      { symbol: 'STALE', isPinned: 0, confidence: 0.2, lastEvidenceAt: staleDate, themeTag: null },
    ];
    const result = applyReplacementPolicy(watchlist, [], defaultPolicy);
    expect(result.removeList.map((r) => r.symbol)).toContain('STALE');
  });

  it('never suggests removing pinned entries', () => {
    const staleDate = new Date(Date.now() - 31 * 24 * 3600_000).toISOString();
    const watchlist: WatchlistEntry[] = [
      { symbol: 'PINNED', isPinned: 1, confidence: 0.1, lastEvidenceAt: staleDate, themeTag: null },
    ];
    const result = applyReplacementPolicy(watchlist, [], defaultPolicy);
    expect(result.removeList.map((r) => r.symbol)).not.toContain('PINNED');
  });

  it('respects dailyMaxNew limit', () => {
    const candidates: ScoredCandidate[] = Array.from({ length: 20 }, (_, i) => ({
      symbol: `NEW${i}`, totalScore: 10 - i * 0.1, ruleScore: 5, statScore: 3, llmScore: 1, technicalScore: 2, liquidityScore: 5, topClusters: [], topFactors: [],
    }));
    const result = applyReplacementPolicy([], candidates, { ...defaultPolicy, dailyMaxNew: 5 });
    expect(result.addList.length).toBeLessThanOrEqual(5);
  });

  it('respects maxSlots limit', () => {
    const watchlist: WatchlistEntry[] = Array.from({ length: 100 }, (_, i) => ({
      symbol: `W${i}`, isPinned: 0, confidence: 0.8, lastEvidenceAt: new Date().toISOString(), themeTag: null,
    }));
    const candidates: ScoredCandidate[] = [
      { symbol: 'NEW', totalScore: 9, ruleScore: 5, statScore: 3, llmScore: 1, technicalScore: 2, liquidityScore: 5, topClusters: [], topFactors: [] },
    ];
    const result = applyReplacementPolicy(watchlist, candidates, defaultPolicy);
    // 100 slots full, no removals suggested → can't add
    expect(result.addList.length).toBe(0);
  });
});
```

### - [ ] Step 5.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/candidate/replacement.test.ts 2>&1 | tail -20
```

### - [ ] Step 5.3: 實作 replacement policy

寫入 `apps/worker/src/candidate/replacement.ts`:

```typescript
import type { ScoredCandidate } from './combiner';

export interface PolicyConfig {
  maxSlots: number;
  pinnedReserveMax: number;
  dailyMaxNew: number;
  perThemeMax: number;
  staleDaysThreshold: number;
  staleDaysToDropInDays: number;
  minConfidenceToKeep: number;
}

export interface WatchlistEntry {
  symbol: string;
  isPinned: number;
  confidence: number;
  lastEvidenceAt: string | null;
  themeTag: string | null;
}

export interface ReplacementResult {
  addList: ScoredCandidate[];
  removeList: WatchlistEntry[];
}

export function applyReplacementPolicy(
  watchlist: WatchlistEntry[],
  candidates: ScoredCandidate[],
  policy: PolicyConfig,
): ReplacementResult {
  const now = Date.now();
  const watchlistSymbols = new Set(watchlist.map((w) => w.symbol));

  // 1. Find stale entries to remove (non-pinned only)
  const removeList: WatchlistEntry[] = [];
  for (const w of watchlist) {
    if (w.isPinned) continue;
    const lastEvidence = w.lastEvidenceAt ? Date.parse(w.lastEvidenceAt) : 0;
    const daysSinceEvidence = (now - lastEvidence) / (24 * 3600_000);
    if (
      daysSinceEvidence > policy.staleDaysToDropInDays ||
      w.confidence < policy.minConfidenceToKeep
    ) {
      removeList.push(w);
    }
  }

  // 2. Calculate available slots
  const currentSize = watchlist.length - removeList.length;
  const availableSlots = Math.max(0, policy.maxSlots - currentSize);

  // 3. Filter candidates: not already in watchlist
  const newCandidates = candidates.filter((c) => !watchlistSymbols.has(c.symbol));

  // 4. Apply dailyMaxNew + available slots
  const maxToAdd = Math.min(policy.dailyMaxNew, availableSlots);
  const addList = newCandidates.slice(0, maxToAdd);

  return { addList, removeList };
}

export async function loadPolicyConfig(db: D1Database): Promise<PolicyConfig> {
  const rows = await db
    .prepare(`SELECT key, value FROM replacement_policy`)
    .all<{ key: string; value: string }>();
  const map = new Map(rows.results.map((r) => [r.key, r.value]));
  return {
    maxSlots: Number(map.get('max_slots') ?? '100'),
    pinnedReserveMax: Number(map.get('pinned_reserve_max') ?? '30'),
    dailyMaxNew: Number(map.get('daily_max_new') ?? '10'),
    perThemeMax: Number(map.get('per_theme_max') ?? '15'),
    staleDaysThreshold: Number(map.get('stale_days_threshold') ?? '14'),
    staleDaysToDropInDays: Number(map.get('stale_days_to_drop') ?? '30'),
    minConfidenceToKeep: Number(map.get('min_confidence_to_keep') ?? '0.3'),
  };
}
```

### - [ ] Step 5.4: Run test to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/replacement.test.ts 2>&1 | tail -20
```

### - [ ] Step 5.5: Commit

```bash
git add apps/worker/src/candidate/replacement.ts \
        apps/worker/tests/candidate/replacement.test.ts
git commit -m "feat(candidate): replacement policy engine（stale detection + slot management）"
```

---

## Task 6: Candidate Pipeline Orchestrator + Admin Endpoint

**Files:**
- Create: `apps/worker/src/candidate/pipeline.ts`
- Create: `apps/worker/tests/candidate/pipeline.test.ts`
- Create: `apps/worker/src/http/admin-candidate-run.ts`
- Create: `apps/worker/tests/http/admin-candidate-run.test.ts`
- Modify: `apps/worker/src/http/router.ts`

### - [ ] Step 6.1: 寫 pipeline failing test

寫入 `apps/worker/tests/candidate/pipeline.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runCandidatePipeline } from '../../src/candidate/pipeline';

describe('runCandidatePipeline', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM candidates; DELETE FROM event_clusters;
      DELETE FROM sensitive_factor_mapping; DELETE FROM stock_profile;
      DELETE FROM stock_aliases; DELETE FROM universe; DELETE FROM watchlist;
    `);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`),
      env.DB.prepare(`INSERT INTO stock_profile (symbol, sensitive_factors, profile_source) VALUES ('2330','["ai_server_capex"]','llm_structured')`),
      env.DB.prepare(`INSERT INTO sensitive_factor_mapping (factor_key, symbol, direction, order_of_effect, confidence, source) VALUES ('ai_server_capex','2330','positive',1,0.8,'llm_seed')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('台積電','2330','name')`),
      env.DB.prepare(`INSERT INTO event_clusters (id, cluster_key, title, summary, importance, mention_count, source_diversity, first_seen_at, last_seen_at, affected_factors, summarized_at) VALUES ('c1','k','AI capex 擴張','AI伺服器擴張台積電受惠',7,3,2,'2026-04-12T08:00:00Z','2026-04-12T12:00:00Z','["ai_server_capex"]',datetime('now'))`),
    ]);
  });

  it('produces candidates with scores and writes to candidates table', async () => {
    const res = await runCandidatePipeline(env);
    expect(res.candidatesScored).toBeGreaterThanOrEqual(1);
    const rows = await env.DB.prepare(`SELECT symbol, total_score, rule_score FROM candidates`).all<{
      symbol: string; total_score: number; rule_score: number;
    }>();
    expect(rows.results.length).toBeGreaterThanOrEqual(1);
    const c2330 = rows.results.find((r) => r.symbol === '2330');
    expect(c2330).toBeDefined();
    expect(c2330!.total_score).toBeGreaterThan(0);
    expect(c2330!.rule_score).toBeGreaterThan(0);
  });

  it('is idempotent per run_date (UPSERT)', async () => {
    await runCandidatePipeline(env);
    await runCandidatePipeline(env);
    const rows = await env.DB.prepare(`SELECT COUNT(*) AS n FROM candidates WHERE symbol = '2330'`).first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });
});
```

### - [ ] Step 6.2: Run test to verify FAIL

```bash
cd apps/worker && pnpm test tests/candidate/pipeline.test.ts 2>&1 | tail -20
```

### - [ ] Step 6.3: 實作 pipeline orchestrator

寫入 `apps/worker/src/candidate/pipeline.ts`:

```typescript
import type { Env } from '../env';
import { computeRuleScores } from './rule-scorer';
import { computeStatScores } from './stat-scorer';
import { computeLlmScores } from './llm-scorer';
import { computeTechScores, computeLiquidityScores } from './tech-liquidity-scorer';
import { combineScores, type ScoredCandidate } from './combiner';
import { applyReplacementPolicy, loadPolicyConfig, type WatchlistEntry } from './replacement';

export interface CandidatePipelineResult {
  candidatesScored: number;
  candidatesWritten: number;
  addSuggested: number;
  removeSuggested: number;
}

function todayTpe(): string {
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
}

export async function runCandidatePipeline(env: Env): Promise<CandidatePipelineResult> {
  const db = env.DB;
  const runDate = todayTpe();

  // 1. Compute all 5 score layers
  const [rule, stat, llm, tech, liquidity] = await Promise.all([
    computeRuleScores(db, { windowHours: 48 }),
    computeStatScores(db),
    computeLlmScores(db, { windowHours: 48 }),
    computeTechScores(db),
    computeLiquidityScores(db),
  ]);

  // 2. Combine scores
  const scored = combineScores(rule, stat, llm, tech, liquidity);

  // 3. Write top candidates to DB (UPSERT by symbol + run_date)
  const topN = scored.slice(0, 50); // keep top 50 per day
  for (const c of topN) {
    await db
      .prepare(
        `INSERT INTO candidates (symbol, run_date, total_score, rule_score, stat_score, llm_score, technical_score, liquidity_score, top_clusters, top_factors, confidence, is_new_today)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(symbol, run_date) DO UPDATE SET
           total_score = excluded.total_score,
           rule_score = excluded.rule_score,
           stat_score = excluded.stat_score,
           llm_score = excluded.llm_score,
           technical_score = excluded.technical_score,
           liquidity_score = excluded.liquidity_score,
           top_clusters = excluded.top_clusters,
           top_factors = excluded.top_factors`,
      )
      .bind(
        c.symbol,
        runDate,
        c.totalScore,
        c.ruleScore,
        c.statScore,
        c.llmScore,
        c.technicalScore,
        c.liquidityScore,
        JSON.stringify(c.topClusters),
        JSON.stringify(c.topFactors),
        Math.min(c.totalScore / 10, 1.0),
      )
      .run();
  }

  // 4. Apply replacement policy
  const watchlist = await db
    .prepare(
      `SELECT symbol, is_pinned AS isPinned, confidence, last_evidence_at AS lastEvidenceAt, theme_tag AS themeTag FROM watchlist`,
    )
    .all<WatchlistEntry>();
  const policy = await loadPolicyConfig(db);
  const replacement = applyReplacementPolicy(watchlist.results, scored, policy);

  return {
    candidatesScored: scored.length,
    candidatesWritten: topN.length,
    addSuggested: replacement.addList.length,
    removeSuggested: replacement.removeList.length,
  };
}
```

### - [ ] Step 6.4: Run pipeline test to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/pipeline.test.ts 2>&1 | tail -20
```

### - [ ] Step 6.5: 寫 admin endpoint test

寫入 `apps/worker/tests/http/admin-candidate-run.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { handleAdminCandidateRun } from '../../src/http/admin-candidate-run';

describe('POST /admin/candidate/run', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
  });

  it('rejects missing Bearer token', async () => {
    const req = new Request('https://x/admin/candidate/run', { method: 'POST' });
    const res = await handleAdminCandidateRun(req, env);
    expect(res.status).toBe(401);
  });

  it('runs pipeline and returns result', async () => {
    const token = (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN;
    const req = new Request('https://x/admin/candidate/run', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    const res = await handleAdminCandidateRun(req, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });
});
```

### - [ ] Step 6.6: 實作 admin handler + 掛 router

寫入 `apps/worker/src/http/admin-candidate-run.ts`:

```typescript
import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import { runCandidatePipeline } from '../candidate/pipeline';

export async function handleAdminCandidateRun(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }
  try {
    const result = await runCandidatePipeline(env);
    return new Response(JSON.stringify({ ok: true, result }, null, 2), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: (err as Error).message }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    );
  }
}
```

修改 `router.ts` 加：
```typescript
import { handleAdminCandidateRun } from './admin-candidate-run';
// ...
if (url.pathname === '/admin/candidate/run' && request.method === 'POST') {
  return handleAdminCandidateRun(request, env);
}
```

### - [ ] Step 6.7: Run tests to verify PASS

```bash
cd apps/worker && pnpm test tests/candidate/pipeline.test.ts tests/http/admin-candidate-run.test.ts 2>&1 | tail -30
```

### - [ ] Step 6.8: Commit

```bash
git add apps/worker/src/candidate/pipeline.ts \
        apps/worker/tests/candidate/pipeline.test.ts \
        apps/worker/src/http/admin-candidate-run.ts \
        apps/worker/tests/http/admin-candidate-run.test.ts \
        apps/worker/src/http/router.ts
git commit -m "feat(candidate): pipeline orchestrator + POST /admin/candidate/run"
```

---

## Task 7: Wire Cron + Deploy + Smoke Test

**Files:**
- Modify: `apps/worker/src/crons/after-market.ts`

### - [ ] Step 7.1: 修改 after-market cron 附加 candidate pipeline

在 `apps/worker/src/crons/after-market.ts` 的 pipeline job async IIFE 內（在 ingest pipeline 之後），加上：

```typescript
import { runCandidatePipeline } from '../candidate/pipeline';

// 在 ingest pipeline 成功後接著跑 candidate pipeline
const candidateResult = await runCandidatePipeline(env);
console.log(`[after-market] candidate pipeline: scored=${candidateResult.candidatesScored} add=${candidateResult.addSuggested} remove=${candidateResult.removeSuggested}`);
```

注意：candidate pipeline 必須在 ingest pipeline 之後跑（它讀 event_clusters + entity resolution 結果），所以放在同一個 async IIFE 內、序列執行。

### - [ ] Step 7.2: 跑 full suite

```bash
cd apps/worker && pnpm test 2>&1 | tail -30
```

Expected: 全綠，test count 比 Plan 2b final 的 348+ 更多。

### - [ ] Step 7.3: Commit

```bash
git add apps/worker/src/crons/after-market.ts
git commit -m "feat(cron): after-market 附掛 candidate pipeline"
```

### - [ ] Step 7.4: 部署前 seed sensitive_factor_mapping

```bash
cd apps/worker
npx wrangler deploy
# 然後 seed：
TOKEN="<admin token>"
curl -s -X POST "https://stock-analytics.acejou27.workers.dev/admin/factor-mapping/seed" -H "Authorization: Bearer $TOKEN" | jq
```

Expected: `{ "ok": true, "result": { "inserted": ~800-1200, "skipped": 0 } }`

### - [ ] Step 7.5: Smoke test candidate pipeline

```bash
curl -s -X POST "https://stock-analytics.acejou27.workers.dev/admin/candidate/run" \
  -H "Authorization: Bearer $TOKEN" | jq
```

Expected:
```json
{
  "ok": true,
  "result": {
    "candidatesScored": 50+,
    "candidatesWritten": 50,
    "addSuggested": 10,
    "removeSuggested": 0
  }
}
```

### - [ ] Step 7.6: 驗證 candidates 表

```bash
npx wrangler d1 execute stock-analytics --remote \
  --command="SELECT symbol, total_score, rule_score, stat_score, llm_score FROM candidates ORDER BY total_score DESC LIMIT 10"
```

Expected: 看到 top 10 candidate rows，total_score > 0。

### - [ ] Step 7.7: Commit deploy tag

```bash
git commit --allow-empty -m "chore(deploy): Plan 3 candidate pipeline 上線"
```

---

## 完成判定

- ✅ Task 0-6 全部 committed，`pnpm test` 全綠
- ✅ sensitive_factor_mapping seeded (~800-1200 rows from stock_profile)
- ✅ `/admin/candidate/run` 回傳 200 且有 candidates 寫入
- ✅ candidates 表有 top 50 rows with score breakdown
- ✅ Codex / Gemini 交叉審查 0 🔴

---

## Self-Review

**Spec coverage（vs § 4 Candidate Loop）：**

| Spec 要求 | 對應 Task |
|---|---|
| Rule score (factor_mapping × cluster.importance) | Task 1 |
| Stat score (7d z-score) | Task 2 |
| LLM score (alias match in summary) | Task 3 |
| Technical score (signal engine) | Task 3 |
| Liquidity score (volume sigmoid) | Task 3 |
| Weighted total (0.40/0.20/0.10/0.20/0.10) | Task 4 |
| Replacement policy (stale/pin/max_slots) | Task 5 |
| candidates table write (UPSERT) | Task 6 |
| Admin endpoint | Task 6 |
| Cron wire | Task 7 |
| sensitive_factor_mapping seed | Task 0 |

**Missing from this plan (intentional, Plan 4+):**
- Discord digest
- Discord commands
- Decision log
- reasoning_summary LLM generation (v2)
- theme_tag assignment (v2)
- per_theme_max enforcement (v2, needs theme_tag)

**Placeholder scan:** All steps have code blocks, file paths, commands.

**Type consistency:**
- `RuleScoreEntry` / `StatScoreEntry` / `LlmScoreEntry` / `TechScoreEntry` / `LiquidityScoreEntry` → consistent across Tasks 1-4
- `ScoredCandidate` type used in Task 4 combiner → read by Task 5 replacement + Task 6 pipeline
- `PolicyConfig` / `WatchlistEntry` in Task 5 → used by Task 6 pipeline
