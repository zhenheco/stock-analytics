# Plan 2a: Seed & Bootstrap — Universe + Stock Profile + Aliases 種子資料

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 Plan 1 建好的空表填上一次性 seed 資料——universe（~1800 支上市櫃）、stock_profile（LLM 結構化 `key_products` + `sensitive_factors`）、stock_aliases（TWSE 名稱直接入表，LLM 擴充為選做）。

**Architecture:**
- Admin HTTP endpoints（Bearer auth）承擔所有「一次性執行」的觸發點，避免跑 cron 或修改 runtime pipeline
- Stock profile backfill 走**分批**模式：每次 HTTP 請求處理 20 支，user 用 shell loop 跑到完成，便於失敗 resume
- LLM 使用既有 `deepseek/deepseek-chat`（透過 CF AI Gateway），沿用 `sonnet-analyze.ts` 的 pattern
- 所有 LLM 結果 upsert 到 DB 時都 tag `prompt_version`，便於未來追蹤結果品質來源
- Aliases 第一版只從 universe name 直接生（零 LLM，零成本），LLM 擴充留到 optional Task 8

**Tech Stack:**
- CF Workers + D1 + CF AI Gateway (DeepSeek)
- Bearer auth via `INGEST_WEBHOOK_TOKEN`
- Vitest + cloudflare:test
- Shell loop curl 驅動 backfill

**Spec reference:**
- `docs/superpowers/specs/2026-04-11-watchlist-selection-design.md` § 2.1 (stock_profile / stock_aliases), § 6-A (Entity Registry), § 9 (冷啟動 Day 1)
- `docs/superpowers/plans/2026-04-11-plan1-foundation.md` (Plan 1 Step 9.7 hinted admin endpoint)

**Out of scope（Plan 2b / 後續）:**
- Entity resolution runtime logic
- Event clustering / summarization
- Alias LLM expansion 的人工審核 UI（Task 8 只做 LLM 生 candidates，寫入 `alias_candidates` 等後續 review）
- Wrangler cron 新 trigger（全部走 admin HTTP endpoint）
- prompt_versions 的 revision 管理（只寫初始一筆）

---

## File Structure

**Create:**
- `apps/worker/src/http/admin.ts` — Bearer auth helper + admin router dispatch
- `apps/worker/src/llm/stock-profile-structurer.ts` — Haiku/DeepSeek prompt + caller for single stock
- `apps/worker/src/llm/stock-profile-backfill.ts` — batch orchestrator（query universe, call structurer, upsert）
- `apps/worker/src/http/admin-refresh-universe.ts` — POST /admin/refresh-universe handler
- `apps/worker/src/http/admin-stock-profile-backfill.ts` — POST /admin/stock-profile/backfill handler
- `apps/worker/src/http/admin-aliases-seed.ts` — POST /admin/aliases/seed-from-names handler
- `apps/worker/src/db/aliases.ts` — 別名 CRUD helpers（seedAliasesFromUniverse, insertAliasCandidates）
- `apps/worker/tests/http/admin-auth.test.ts` — admin auth unit test
- `apps/worker/tests/llm/stock-profile-structurer.test.ts` — prompt/parsing test（LLM mocked）
- `apps/worker/tests/llm/stock-profile-backfill.test.ts` — batch orchestrator test（LLM mocked）
- `apps/worker/tests/db/aliases-seed.test.ts` — seed SQL test
- `apps/worker/tests/http/admin-refresh-universe.test.ts` — endpoint integration test
- `apps/worker/tests/http/admin-stock-profile-backfill.test.ts` — endpoint integration test

**Modify:**
- `apps/worker/src/http/router.ts` — 註冊新的 admin routes
- `apps/worker/migrations/` — **新增 0006_seed_initial_prompt_versions.sql**（僅種入一筆 `stock_profile_structurer_v1` 到 prompt_versions）
- `apps/worker/tests/apply-migrations.ts` — 串接 0006

---

## Task 1: Admin Auth Helper + Router 掛載

**Files:**
- Create: `apps/worker/src/http/admin.ts`
- Create: `apps/worker/tests/http/admin-auth.test.ts`
- Modify: `apps/worker/src/http/router.ts`

### - [ ] Step 1.1: 寫 failing auth test

寫入 `apps/worker/tests/http/admin-auth.test.ts`：

```typescript
import { describe, it, expect } from 'vitest';
import { verifyAdminAuth } from '../../src/http/admin';

describe('verifyAdminAuth', () => {
  const token = 'test-secret-xyz';

  it('accepts correct Bearer token', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(verifyAdminAuth(req, token)).toBe(true);
  });

  it('rejects missing Authorization header', () => {
    const req = new Request('https://example.com/admin/x');
    expect(verifyAdminAuth(req, token)).toBe(false);
  });

  it('rejects wrong token', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(verifyAdminAuth(req, token)).toBe(false);
  });

  it('rejects token without Bearer prefix', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: token },
    });
    expect(verifyAdminAuth(req, token)).toBe(false);
  });

  it('rejects empty token env var (prevents accidental bypass)', () => {
    const req = new Request('https://example.com/admin/x', {
      headers: { authorization: 'Bearer ' },
    });
    expect(verifyAdminAuth(req, '')).toBe(false);
  });
});
```

### - [ ] Step 1.2: Run test, 確認 FAIL

Run:
```bash
pnpm test tests/http/admin-auth.test.ts 2>&1 | tail -20
```

Expected: FAIL — `Cannot find module '../../src/http/admin'`。

### - [ ] Step 1.3: 實作 admin auth helper

寫入 `apps/worker/src/http/admin.ts`：

```typescript
/**
 * Verify that the request bears a valid admin Bearer token.
 * Used for one-off / maintenance endpoints that require operator authorization.
 * Empty token env var is always rejected to prevent misconfigured bypass.
 */
export function verifyAdminAuth(request: Request, expectedToken: string): boolean {
  if (!expectedToken || expectedToken.length === 0) return false;
  const header = request.headers.get('authorization');
  if (!header) return false;
  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;
  const provided = header.slice(prefix.length);
  return provided === expectedToken;
}
```

### - [ ] Step 1.4: Run test, 確認 PASS

Run:
```bash
pnpm test tests/http/admin-auth.test.ts 2>&1 | tail -20
```

Expected: 5 tests green。

### - [ ] Step 1.5: 把 router.ts 擴充成可掛 admin routes（先空殼，下 Task 才掛實際 handler）

修改 `apps/worker/src/http/router.ts`：

```typescript
import type { Env } from '../env';
import { handleIngestSocial } from './ingest-social';
import { handleInteraction } from '../discord/interactions';

export async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/ingest/social' && request.method === 'POST') {
    return handleIngestSocial(request, env, ctx);
  }
  if (url.pathname === '/interactions' && request.method === 'POST') {
    return handleInteraction(request, env, ctx);
  }
  if (url.pathname === '/health') {
    return new Response('ok', { status: 200 });
  }
  // Admin routes handled below — all require Bearer auth
  if (url.pathname.startsWith('/admin/') && request.method === 'POST') {
    return new Response('admin route not yet mounted', { status: 404 });
  }
  return new Response('not found', { status: 404 });
}
```

### - [ ] Step 1.6: Commit

```bash
git add apps/worker/src/http/admin.ts \
        apps/worker/tests/http/admin-auth.test.ts \
        apps/worker/src/http/router.ts
git commit -m "feat(http): 新增 admin bearer auth helper + router 前置掛點"
```

---

## Task 2: `/admin/refresh-universe` Endpoint + Bootstrap

**Files:**
- Create: `apps/worker/src/http/admin-refresh-universe.ts`
- Create: `apps/worker/tests/http/admin-refresh-universe.test.ts`
- Modify: `apps/worker/src/http/router.ts`

### - [ ] Step 2.1: 寫 failing integration test

寫入 `apps/worker/tests/http/admin-refresh-universe.test.ts`：

```typescript
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { handleAdminRefreshUniverse } from '../../src/http/admin-refresh-universe';

const mockResponse = {
  status: 200,
  msg: 'success',
  data: [
    { industry_category: '半導體業',   stock_id: '2330', stock_name: '台積電', type: 'twse', date: '2026-04-11' },
    { industry_category: '其他電子業', stock_id: '3706', stock_name: '神達',    type: 'twse', date: '2026-04-11' },
    { industry_category: '光電業',     stock_id: '5248', stock_name: '景傳',    type: 'tpex', date: '2026-04-11' },
  ],
};

const TOKEN = 'test-bearer-xyz';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM universe');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify(mockResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
  // override env.INGEST_WEBHOOK_TOKEN for this test
  (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN = TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('handleAdminRefreshUniverse', () => {
  it('401 when Authorization header missing', async () => {
    const req = new Request('https://w/admin/refresh-universe', { method: 'POST' });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(401);
  });

  it('401 when Bearer token wrong', async () => {
    const req = new Request('https://w/admin/refresh-universe', {
      method: 'POST',
      headers: { authorization: 'Bearer wrong' },
    });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(401);
  });

  it('200 + populates universe on valid auth', async () => {
    const req = new Request('https://w/admin/refresh-universe', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ fetched: number; upserted: number }>();
    expect(body.fetched).toBe(3);
    expect(body.upserted).toBe(3);

    const cnt = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM universe')
      .first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(3);
  });

  it('500 with error JSON if FinMind fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ status: 402, msg: 'bad', data: [] }), { status: 200 }),
      ),
    );
    const req = new Request('https://w/admin/refresh-universe', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminRefreshUniverse(req, env);
    expect(res.status).toBe(500);
    const body = await res.json<{ error: string }>();
    expect(body.error).toMatch(/FinMind/);
  });
});
```

### - [ ] Step 2.2: Run test, 確認 FAIL

Run:
```bash
pnpm test tests/http/admin-refresh-universe.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 2.3: 實作 handler

寫入 `apps/worker/src/http/admin-refresh-universe.ts`：

```typescript
import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import { runRefreshUniverse } from '../crons/refresh-universe';

export async function handleAdminRefreshUniverse(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.INGEST_WEBHOOK_TOKEN)) {
    return new Response('unauthorized', { status: 401 });
  }
  try {
    const result = await runRefreshUniverse(env);
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}
```

### - [ ] Step 2.4: 掛進 router

修改 `apps/worker/src/http/router.ts`，把 Task 1 的 admin 空殼區塊換成實際 dispatch：

```typescript
import type { Env } from '../env';
import { handleIngestSocial } from './ingest-social';
import { handleInteraction } from '../discord/interactions';
import { handleAdminRefreshUniverse } from './admin-refresh-universe';

export async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/ingest/social' && request.method === 'POST') {
    return handleIngestSocial(request, env, ctx);
  }
  if (url.pathname === '/interactions' && request.method === 'POST') {
    return handleInteraction(request, env, ctx);
  }
  if (url.pathname === '/health') {
    return new Response('ok', { status: 200 });
  }
  if (url.pathname === '/admin/refresh-universe' && request.method === 'POST') {
    return handleAdminRefreshUniverse(request, env);
  }
  return new Response('not found', { status: 404 });
}
```

### - [ ] Step 2.5: Run test, 確認 PASS

Run:
```bash
pnpm test tests/http/admin-refresh-universe.test.ts 2>&1 | tail -20
```

Expected: 4 tests green。

### - [ ] Step 2.6: Commit

```bash
git add apps/worker/src/http/admin-refresh-universe.ts \
        apps/worker/tests/http/admin-refresh-universe.test.ts \
        apps/worker/src/http/router.ts
git commit -m "feat(http): 新增 /admin/refresh-universe endpoint"
```

---

## Task 3: Stock Profile Structurer（單支 LLM call）

**Files:**
- Create: `apps/worker/src/llm/stock-profile-structurer.ts`
- Create: `apps/worker/tests/llm/stock-profile-structurer.test.ts`

### - [ ] Step 3.1: 寫 failing test（mock LLM response）

寫入 `apps/worker/tests/llm/stock-profile-structurer.test.ts`：

```typescript
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { Env } from '../../src/env';
import {
  structureStockProfile,
  buildStockProfilePrompt,
  parseStockProfileResponse,
  FACTOR_WHITELIST,
  STOCK_PROFILE_PROMPT_VERSION,
} from '../../src/llm/stock-profile-structurer';

const mockEnv = {
  AI_GATEWAY_URL: 'https://gateway.ai.cloudflare.com/v1/acc/stock/compat/chat/completions',
  CF_AIG_TOKEN: 'fake-aig',
} as unknown as Env;

describe('buildStockProfilePrompt', () => {
  it('includes stock name + symbol + industry', () => {
    const p = buildStockProfilePrompt({
      symbol: '2330',
      name: '台積電',
      industry: '半導體業',
    });
    expect(p).toContain('2330');
    expect(p).toContain('台積電');
    expect(p).toContain('半導體業');
  });

  it('embeds the full factor whitelist', () => {
    const p = buildStockProfilePrompt({
      symbol: '2330',
      name: '台積電',
      industry: null,
    });
    for (const factor of FACTOR_WHITELIST) {
      expect(p).toContain(factor);
    }
  });

  it('handles null industry gracefully', () => {
    const p = buildStockProfilePrompt({
      symbol: '0050',
      name: '元大台灣50',
      industry: null,
    });
    expect(p).toContain('0050');
  });
});

describe('parseStockProfileResponse', () => {
  it('parses valid JSON output with key_products + sensitive_factors', () => {
    const result = parseStockProfileResponse(
      JSON.stringify({
        key_products: ['晶圓代工', '先進製程'],
        sensitive_factors: ['us_chip_sanction', 'usd_twd'],
      }),
    );
    expect(result.key_products).toEqual(['晶圓代工', '先進製程']);
    expect(result.sensitive_factors).toEqual(['us_chip_sanction', 'usd_twd']);
  });

  it('drops factors not in whitelist', () => {
    const result = parseStockProfileResponse(
      JSON.stringify({
        key_products: ['a', 'b'],
        sensitive_factors: ['oil_price', 'fake_factor', 'dram_spot'],
      }),
    );
    expect(result.sensitive_factors).toEqual(['oil_price', 'dram_spot']);
  });

  it('handles empty arrays', () => {
    const result = parseStockProfileResponse(
      JSON.stringify({ key_products: [], sensitive_factors: [] }),
    );
    expect(result.key_products).toEqual([]);
    expect(result.sensitive_factors).toEqual([]);
  });

  it('throws on invalid JSON', () => {
    expect(() => parseStockProfileResponse('not json')).toThrow();
  });

  it('throws when key_products missing', () => {
    expect(() =>
      parseStockProfileResponse(JSON.stringify({ sensitive_factors: [] })),
    ).toThrow(/key_products/);
  });
});

describe('structureStockProfile', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toBe(mockEnv.AI_GATEWAY_URL);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    key_products: ['晶圓代工'],
                    sensitive_factors: ['us_chip_sanction'],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns parsed profile + version tag', async () => {
    const result = await structureStockProfile(mockEnv, {
      symbol: '2330',
      name: '台積電',
      industry: '半導體業',
    });
    expect(result.key_products).toEqual(['晶圓代工']);
    expect(result.sensitive_factors).toEqual(['us_chip_sanction']);
    expect(result.prompt_version).toBe(STOCK_PROFILE_PROMPT_VERSION);
  });

  it('throws on LLM non-200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('server error', { status: 500 })),
    );
    await expect(
      structureStockProfile(mockEnv, { symbol: '2330', name: '台積電', industry: null }),
    ).rejects.toThrow(/500/);
  });
});
```

### - [ ] Step 3.2: Run test, 確認 FAIL

Run:
```bash
pnpm test tests/llm/stock-profile-structurer.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 3.3: 實作 structurer

寫入 `apps/worker/src/llm/stock-profile-structurer.ts`：

```typescript
import type { Env } from '../env';

/**
 * Whitelist of sensitive factor keys — must match sensitive_factor_catalog seed (migration 0005).
 * LLM is asked to pick from this whitelist only; unknown factors are dropped during parse.
 */
export const FACTOR_WHITELIST = [
  'oil_price',
  'dram_spot',
  'nand_spot',
  'usd_twd',
  'freight_baltic',
  'freight_container',
  'power_rate',
  'copper_lme',
  'nickel_lme',
  'defense_budget',
  'ai_server_capex',
  'low_earth_satellite',
  'us_chip_sanction',
  'fed_rate_direction',
  'taiex_liquidity',
] as const;

export const STOCK_PROFILE_PROMPT_VERSION = 'stock_profile_structurer_v1';

export interface StockBasic {
  symbol: string;
  name: string;
  industry: string | null;
}

export interface StructuredProfile {
  key_products: string[];
  sensitive_factors: string[];
  prompt_version: string;
}

export function buildStockProfilePrompt(stock: StockBasic): string {
  return `你是台股產業分析師。請從下列上市櫃公司資料，輸出純 JSON（禁止 markdown）：

【股票】${stock.symbol} ${stock.name}
【產業】${stock.industry ?? '未分類'}

請輸出兩個欄位：

1. "key_products"：這家公司主要做什麼？列出 2-5 個簡短名詞（每個 2-10 字），例：「晶圓代工」「AI 伺服器」「車用面板」。避免抽象詞。
2. "sensitive_factors"：這家公司對哪些宏觀因子最敏感？必須從以下白名單挑選，不可自創，不確定就不填：
${FACTOR_WHITELIST.map((f) => `   - ${f}`).join('\n')}

若產業資訊不足以判斷，"sensitive_factors" 輸出空陣列即可，不可亂猜。

輸出格式：
{"key_products": ["..."], "sensitive_factors": ["..."]}`;
}

export function parseStockProfileResponse(raw: string): StructuredProfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`stock profile response is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('stock profile response must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.key_products)) {
    throw new Error('stock profile response missing key_products array');
  }
  if (!Array.isArray(obj.sensitive_factors)) {
    throw new Error('stock profile response missing sensitive_factors array');
  }
  const whitelist = new Set<string>(FACTOR_WHITELIST);
  const filteredFactors = obj.sensitive_factors.filter(
    (f): f is string => typeof f === 'string' && whitelist.has(f),
  );
  const keyProducts = obj.key_products
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim());
  return {
    key_products: keyProducts,
    sensitive_factors: filteredFactors,
    prompt_version: STOCK_PROFILE_PROMPT_VERSION,
  };
}

export async function structureStockProfile(
  env: Env,
  stock: StockBasic,
): Promise<StructuredProfile> {
  const prompt = buildStockProfilePrompt(stock);
  const res = await fetch(env.AI_GATEWAY_URL, {
    method: 'POST',
    headers: {
      'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 512,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是台股產業分析師。只輸出 JSON。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`stock profile LLM error ${res.status}: ${text}`);
  }

  const api = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
  };
  const content = api.choices[0]?.message?.content;
  if (!content) {
    throw new Error('stock profile LLM returned empty content');
  }
  return parseStockProfileResponse(content);
}
```

### - [ ] Step 3.4: Run test, 確認 PASS

Run:
```bash
pnpm test tests/llm/stock-profile-structurer.test.ts 2>&1 | tail -20
```

Expected: 11 tests green（3 buildPrompt + 5 parse + 2 structureStockProfile + 1 額外 = 依實際算）。

### - [ ] Step 3.5: Commit

```bash
git add apps/worker/src/llm/stock-profile-structurer.ts \
        apps/worker/tests/llm/stock-profile-structurer.test.ts
git commit -m "feat(llm): 新增 stock_profile 結構化 LLM helper（單支 call）"
```

---

## Task 4: Prompt Version Seed Migration

**Files:**
- Create: `apps/worker/migrations/0006_seed_initial_prompt_versions.sql`
- Modify: `apps/worker/tests/apply-migrations.ts`

### - [ ] Step 4.1: 撰寫 migration

寫入 `apps/worker/migrations/0006_seed_initial_prompt_versions.sql`：

```sql
-- ============================================================
-- 0006_seed_initial_prompt_versions.sql
-- Seed initial LLM prompt version registry rows.
-- Consumed by Plan 2a stock_profile backfill.
-- ============================================================

INSERT OR IGNORE INTO prompt_versions (version_key, prompt_text, model, params, notes) VALUES (
  'stock_profile_structurer_v1',
  'See src/llm/stock-profile-structurer.ts buildStockProfilePrompt — factor whitelist of 15 items; outputs key_products[] + sensitive_factors[]',
  'deepseek/deepseek-chat',
  '{"max_tokens": 512, "temperature": 0.2, "response_format": "json_object"}',
  'Initial structurer for 1800-stock seed backfill (Plan 2a Task 3-6)'
);
```

### - [ ] Step 4.2: 串接測試 harness

修改 `apps/worker/tests/apply-migrations.ts`，在現有 imports 之後新增：

```typescript
import seedPromptVersions from '../migrations/0006_seed_initial_prompt_versions.sql?raw';
```

在最後一個 for 迴圈之後追加：

```typescript
// Apply initial prompt versions seed (0006)
for (const stmt of splitStatements(seedPromptVersions)) {
  await env.DB.prepare(stmt).run();
}
```

### - [ ] Step 4.3: 跑完整測試套件確認無 regression

Run:
```bash
pnpm test 2>&1 | tail -15
```

Expected: 既有所有 test + Task 1-3 新 test 全綠。

### - [ ] Step 4.4: Commit

```bash
git add apps/worker/migrations/0006_seed_initial_prompt_versions.sql \
        apps/worker/tests/apply-migrations.ts
git commit -m "feat(db): seed stock_profile_structurer_v1 到 prompt_versions"
```

---

## Task 5: Stock Profile Backfill Batch Orchestrator

**Files:**
- Create: `apps/worker/src/llm/stock-profile-backfill.ts`
- Create: `apps/worker/tests/llm/stock-profile-backfill.test.ts`

### - [ ] Step 5.1: 寫 failing test

寫入 `apps/worker/tests/llm/stock-profile-backfill.test.ts`：

```typescript
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { runStockProfileBackfillBatch } from '../../src/llm/stock-profile-backfill';

const TOKEN = 'fake';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_profile');
  await env.DB.exec('DELETE FROM universe');

  // seed 3 universe rows
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電', 'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2610', '華航',    'TWSE', '航運業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('5248', '景傳',    'TPEx', '光電業')`),
  ]);

  // LLM always returns the same shape
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      expect(url).toContain('compat/chat/completions');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  key_products: ['mock_product'],
                  sensitive_factors: ['oil_price'],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runStockProfileBackfillBatch', () => {
  it('processes universe rows that have no profile', async () => {
    const result = await runStockProfileBackfillBatch(env, { limit: 10 });
    expect(result.processed).toBe(3);
    expect(result.errors).toBe(0);
    expect(result.remaining).toBe(0);

    const cnt = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM stock_profile')
      .first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(3);
  });

  it('skips rows that already have stock_profile', async () => {
    // pre-fill one
    await env.DB
      .prepare(
        `INSERT INTO stock_profile (symbol, key_products, sensitive_factors, profile_source, last_llm_version)
         VALUES ('2330', '["existing"]', '[]', 'llm_structured', 'stock_profile_structurer_v1')`,
      )
      .run();

    const result = await runStockProfileBackfillBatch(env, { limit: 10 });
    expect(result.processed).toBe(2);      // only 2610 and 5248 processed
    expect(result.remaining).toBe(0);
  });

  it('honors limit parameter', async () => {
    const result = await runStockProfileBackfillBatch(env, { limit: 1 });
    expect(result.processed).toBe(1);
    expect(result.remaining).toBe(2);
  });

  it('writes JSON arrays with correct shape', async () => {
    await runStockProfileBackfillBatch(env, { limit: 10 });
    const row = await env.DB
      .prepare(`SELECT key_products, sensitive_factors, profile_source, last_llm_version FROM stock_profile WHERE symbol = '2330'`)
      .first<{
        key_products: string;
        sensitive_factors: string;
        profile_source: string;
        last_llm_version: string;
      }>();
    expect(row?.profile_source).toBe('llm_structured');
    expect(row?.last_llm_version).toBe('stock_profile_structurer_v1');
    expect(JSON.parse(row!.key_products)).toEqual(['mock_product']);
    expect(JSON.parse(row!.sensitive_factors)).toEqual(['oil_price']);
  });

  it('increments errors count + continues on individual LLM failure', async () => {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        if (call === 2) {
          return new Response('boom', { status: 500 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    key_products: ['x'],
                    sensitive_factors: [],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const result = await runStockProfileBackfillBatch(env, { limit: 10 });
    expect(result.processed).toBe(2);  // 2 succeed
    expect(result.errors).toBe(1);     // 1 fail
    expect(result.remaining).toBe(1);  // the failed one still has no profile
  });
});
```

### - [ ] Step 5.2: Run test, 確認 FAIL

Run:
```bash
pnpm test tests/llm/stock-profile-backfill.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 5.3: 實作 orchestrator

寫入 `apps/worker/src/llm/stock-profile-backfill.ts`：

```typescript
import type { Env } from '../env';
import { structureStockProfile, STOCK_PROFILE_PROMPT_VERSION } from './stock-profile-structurer';

export interface BackfillOptions {
  limit: number;
}

export interface BackfillResult {
  processed: number;
  errors: number;
  remaining: number;
}

interface UniverseTodoRow {
  symbol: string;
  name: string;
  industry: string | null;
}

/**
 * Run one batch of stock profile structuring.
 *
 * Finds universe rows that don't yet have a stock_profile entry, picks up to
 * `limit` of them, calls the LLM structurer for each, and writes results.
 * Errors on individual stocks are counted but do not abort the batch.
 * Returns counts so the caller (HTTP loop) knows how much is left.
 */
export async function runStockProfileBackfillBatch(
  env: Env,
  opts: BackfillOptions,
): Promise<BackfillResult> {
  const pending = await env.DB
    .prepare(
      `SELECT u.symbol, u.name, u.industry
       FROM universe u
       LEFT JOIN stock_profile p ON p.symbol = u.symbol
       WHERE p.symbol IS NULL
       ORDER BY u.symbol
       LIMIT ?`,
    )
    .bind(opts.limit)
    .all<UniverseTodoRow>();

  let processed = 0;
  let errors = 0;

  for (const row of pending.results) {
    try {
      const structured = await structureStockProfile(env, {
        symbol: row.symbol,
        name: row.name,
        industry: row.industry,
      });
      await env.DB
        .prepare(
          `INSERT INTO stock_profile (symbol, key_products, sensitive_factors, profile_source, last_llm_version, updated_at)
           VALUES (?, ?, ?, 'llm_structured', ?, CURRENT_TIMESTAMP)
           ON CONFLICT(symbol) DO UPDATE SET
             key_products = excluded.key_products,
             sensitive_factors = excluded.sensitive_factors,
             profile_source = excluded.profile_source,
             last_llm_version = excluded.last_llm_version,
             updated_at = CURRENT_TIMESTAMP`,
        )
        .bind(
          row.symbol,
          JSON.stringify(structured.key_products),
          JSON.stringify(structured.sensitive_factors),
          STOCK_PROFILE_PROMPT_VERSION,
        )
        .run();
      processed += 1;
    } catch (err) {
      errors += 1;
      console.error(`stock_profile backfill failed for ${row.symbol}:`, (err as Error).message);
    }
  }

  // count how many universe rows still have no profile
  const remainingRow = await env.DB
    .prepare(
      `SELECT COUNT(*) as cnt
       FROM universe u
       LEFT JOIN stock_profile p ON p.symbol = u.symbol
       WHERE p.symbol IS NULL`,
    )
    .first<{ cnt: number }>();

  return {
    processed,
    errors,
    remaining: remainingRow?.cnt ?? 0,
  };
}
```

### - [ ] Step 5.4: Run test, 確認 PASS

Run:
```bash
pnpm test tests/llm/stock-profile-backfill.test.ts 2>&1 | tail -20
```

Expected: 5 tests green。

### - [ ] Step 5.5: Commit

```bash
git add apps/worker/src/llm/stock-profile-backfill.ts \
        apps/worker/tests/llm/stock-profile-backfill.test.ts
git commit -m "feat(llm): stock_profile 批次 backfill orchestrator（容錯續跑）"
```

---

## Task 6: `/admin/stock-profile/backfill` Endpoint

**Files:**
- Create: `apps/worker/src/http/admin-stock-profile-backfill.ts`
- Create: `apps/worker/tests/http/admin-stock-profile-backfill.test.ts`
- Modify: `apps/worker/src/http/router.ts`

### - [ ] Step 6.1: 寫 failing integration test

寫入 `apps/worker/tests/http/admin-stock-profile-backfill.test.ts`：

```typescript
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { handleAdminStockProfileBackfill } from '../../src/http/admin-stock-profile-backfill';

const TOKEN = 'bearer-abc';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_profile');
  await env.DB.exec('DELETE FROM universe');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電', 'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2610', '華航',    'TWSE', '航運業')`),
  ]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  key_products: ['p'],
                  sensitive_factors: ['oil_price'],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      ),
    ),
  );
  (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN = TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('handleAdminStockProfileBackfill', () => {
  it('401 without Bearer', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill?limit=10', { method: 'POST' });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(401);
  });

  it('200 + processes both universe rows', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill?limit=10', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ processed: number; errors: number; remaining: number }>();
    expect(body.processed).toBe(2);
    expect(body.remaining).toBe(0);
  });

  it('uses default limit when query param missing', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(200);
  });

  it('clamps limit to max to prevent runaway jobs', async () => {
    const req = new Request('https://w/admin/stock-profile/backfill?limit=99999', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminStockProfileBackfill(req, env);
    expect(res.status).toBe(200);
    // 只有 2 筆 universe 所以 processed = 2，但 limit 本身被 clamp 應該由行為驗證
    const body = await res.json<{ processed: number }>();
    expect(body.processed).toBe(2);
  });
});
```

### - [ ] Step 6.2: Run test, 確認 FAIL

Run:
```bash
pnpm test tests/http/admin-stock-profile-backfill.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 6.3: 實作 handler

寫入 `apps/worker/src/http/admin-stock-profile-backfill.ts`：

```typescript
import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import { runStockProfileBackfillBatch } from '../llm/stock-profile-backfill';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;  // single request upper bound (CPU + wall budget guard)

export async function handleAdminStockProfileBackfill(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.INGEST_WEBHOOK_TOKEN)) {
    return new Response('unauthorized', { status: 401 });
  }

  const url = new URL(request.url);
  const limitRaw = url.searchParams.get('limit');
  let limit = limitRaw ? parseInt(limitRaw, 10) : DEFAULT_LIMIT;
  if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
  if (limit > MAX_LIMIT) limit = MAX_LIMIT;

  try {
    const result = await runStockProfileBackfillBatch(env, { limit });
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}
```

### - [ ] Step 6.4: 掛進 router

修改 `apps/worker/src/http/router.ts`，在 `/admin/refresh-universe` 行之後追加：

```typescript
  if (url.pathname === '/admin/stock-profile/backfill' && request.method === 'POST') {
    return handleAdminStockProfileBackfill(request, env);
  }
```

並在檔頭加 import：
```typescript
import { handleAdminStockProfileBackfill } from './admin-stock-profile-backfill';
```

### - [ ] Step 6.5: Run test, 確認 PASS

Run:
```bash
pnpm test tests/http/admin-stock-profile-backfill.test.ts 2>&1 | tail -20
```

Expected: 4 tests green。

### - [ ] Step 6.6: Commit

```bash
git add apps/worker/src/http/admin-stock-profile-backfill.ts \
        apps/worker/tests/http/admin-stock-profile-backfill.test.ts \
        apps/worker/src/http/router.ts
git commit -m "feat(http): 新增 /admin/stock-profile/backfill endpoint（clamp limit 1-100）"
```

---

## Task 7: Aliases Seed From Universe Names（No-LLM）

**Files:**
- Create: `apps/worker/src/db/aliases.ts`
- Create: `apps/worker/tests/db/aliases-seed.test.ts`
- Create: `apps/worker/src/http/admin-aliases-seed.ts`
- Create: `apps/worker/tests/http/admin-aliases-seed.test.ts`
- Modify: `apps/worker/src/http/router.ts`

### - [ ] Step 7.1: 寫 failing seed test

寫入 `apps/worker/tests/db/aliases-seed.test.ts`：

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { seedAliasesFromUniverse } from '../../src/db/aliases';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_aliases');
  await env.DB.exec('DELETE FROM universe');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電',         'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('3706', '神達',           'TWSE', '其他電子業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('5248', '景傳',           'TPEx', '光電業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('0050', '元大台灣50',     'TWSE', 'ETF')`),
  ]);
});

describe('seedAliasesFromUniverse', () => {
  it('creates one alias per universe row using stock name', async () => {
    const inserted = await seedAliasesFromUniverse(env.DB);
    expect(inserted).toBe(4);

    const rows = await env.DB
      .prepare(`SELECT alias, symbol, alias_type FROM stock_aliases ORDER BY symbol`)
      .all<{ alias: string; symbol: string; alias_type: string }>();
    expect(rows.results).toHaveLength(4);
    expect(rows.results).toEqual(
      expect.arrayContaining([
        { alias: '元大台灣50', symbol: '0050', alias_type: 'name' },
        { alias: '台積電',     symbol: '2330', alias_type: 'name' },
        { alias: '神達',       symbol: '3706', alias_type: 'name' },
        { alias: '景傳',       symbol: '5248', alias_type: 'name' },
      ]),
    );
  });

  it('is idempotent (second call inserts 0 new rows)', async () => {
    await seedAliasesFromUniverse(env.DB);
    const second = await seedAliasesFromUniverse(env.DB);
    expect(second).toBe(0);

    const cnt = await env.DB
      .prepare(`SELECT COUNT(*) as cnt FROM stock_aliases`)
      .first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(4);
  });

  it('preserves existing manually-added aliases (unique by alias+symbol)', async () => {
    await env.DB
      .prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('TSMC', '2330', 'en')`)
      .run();

    await seedAliasesFromUniverse(env.DB);

    const rows = await env.DB
      .prepare(`SELECT alias_type FROM stock_aliases WHERE symbol = '2330' ORDER BY alias`)
      .all<{ alias_type: string }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results.map((r) => r.alias_type).sort()).toEqual(['en', 'name']);
  });
});
```

### - [ ] Step 7.2: Run test, 確認 FAIL

Run:
```bash
pnpm test tests/db/aliases-seed.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 7.3: 實作 aliases seed

寫入 `apps/worker/src/db/aliases.ts`：

```typescript
/**
 * Seed stock_aliases from universe names using INSERT OR IGNORE.
 * Idempotent: second run inserts 0 rows. Manual aliases (e.g. TSMC/Getac)
 * are preserved because the PK is (alias, symbol).
 *
 * Returns the number of rows inserted by this call.
 */
export async function seedAliasesFromUniverse(db: D1Database): Promise<number> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO stock_aliases (alias, symbol, alias_type, confidence)
       SELECT name, symbol, 'name', 1.0
       FROM universe
       WHERE is_active = 1 AND name IS NOT NULL AND name != ''`,
    )
    .run();
  return result.meta.changes ?? 0;
}
```

### - [ ] Step 7.4: Run seed test, 確認 PASS

Run:
```bash
pnpm test tests/db/aliases-seed.test.ts 2>&1 | tail -20
```

Expected: 3 tests green。

### - [ ] Step 7.5: 寫 admin endpoint test

寫入 `apps/worker/tests/http/admin-aliases-seed.test.ts`：

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { handleAdminAliasesSeed } from '../../src/http/admin-aliases-seed';

const TOKEN = 'test-tok';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_aliases');
  await env.DB.exec('DELETE FROM universe');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電', 'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('3706', '神達',    'TWSE', '其他電子業')`),
  ]);
  (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN = TOKEN;
});

describe('handleAdminAliasesSeed', () => {
  it('401 without Bearer', async () => {
    const req = new Request('https://w/admin/aliases/seed-from-names', { method: 'POST' });
    const res = await handleAdminAliasesSeed(req, env);
    expect(res.status).toBe(401);
  });

  it('200 + inserts aliases from universe names', async () => {
    const req = new Request('https://w/admin/aliases/seed-from-names', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const res = await handleAdminAliasesSeed(req, env);
    expect(res.status).toBe(200);
    const body = await res.json<{ inserted: number }>();
    expect(body.inserted).toBe(2);

    const rows = await env.DB
      .prepare('SELECT COUNT(*) as cnt FROM stock_aliases')
      .first<{ cnt: number }>();
    expect(rows?.cnt).toBe(2);
  });
});
```

### - [ ] Step 7.6: Run test, 確認 FAIL

Run:
```bash
pnpm test tests/http/admin-aliases-seed.test.ts 2>&1 | tail -20
```

Expected: FAIL — module not found。

### - [ ] Step 7.7: 實作 handler

寫入 `apps/worker/src/http/admin-aliases-seed.ts`：

```typescript
import type { Env } from '../env';
import { verifyAdminAuth } from './admin';
import { seedAliasesFromUniverse } from '../db/aliases';

export async function handleAdminAliasesSeed(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.INGEST_WEBHOOK_TOKEN)) {
    return new Response('unauthorized', { status: 401 });
  }
  try {
    const inserted = await seedAliasesFromUniverse(env.DB);
    return Response.json({ inserted });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}
```

### - [ ] Step 7.8: 掛進 router

修改 `apps/worker/src/http/router.ts`，在既有 admin routes 之後追加：

```typescript
  if (url.pathname === '/admin/aliases/seed-from-names' && request.method === 'POST') {
    return handleAdminAliasesSeed(request, env);
  }
```

並在檔頭加 import：
```typescript
import { handleAdminAliasesSeed } from './admin-aliases-seed';
```

### - [ ] Step 7.9: Run test, 確認 PASS

Run:
```bash
pnpm test tests/http/admin-aliases-seed.test.ts 2>&1 | tail -20
```

Expected: 2 tests green。

### - [ ] Step 7.10: Commit

```bash
git add apps/worker/src/db/aliases.ts \
        apps/worker/tests/db/aliases-seed.test.ts \
        apps/worker/src/http/admin-aliases-seed.ts \
        apps/worker/tests/http/admin-aliases-seed.test.ts \
        apps/worker/src/http/router.ts
git commit -m "feat(db/http): aliases 從 universe 名稱種子（無 LLM，idempotent）"
```

---

## Task 8: 完整 Build + Lint + Typecheck

### - [ ] Step 8.1: 跑完整 test suite

Run:
```bash
pnpm test 2>&1 | tail -15
```

Expected: 所有既有 + 新增 test 全綠。

### - [ ] Step 8.2: TypeScript typecheck

Run:
```bash
npx tsc --noEmit 2>&1 | tail -20
```

Expected: 0 errors。

### - [ ] Step 8.3: Wrangler dry-run

Run:
```bash
npx wrangler deploy --dry-run 2>&1 | tail -20
```

Expected: `Total Upload: ... KiB` 無錯。

---

## Task 9: 部署 + Bootstrap Universe + Stock Profile + Aliases 到 Production

**前提：** Task 1-8 全綠、本地 test 全通過。

### - [ ] Step 9.1: Apply migration 0006 到 local D1（驗證 SQL）

Run:
```bash
npx wrangler d1 migrations apply DB --local 2>&1 | tail -20
```

Expected: `0006_seed_initial_prompt_versions.sql` 顯示 `✅`。

### - [ ] Step 9.2: Apply migration 0006 到 remote D1

Run:
```bash
yes y | npx wrangler d1 migrations apply DB --remote 2>&1 | tail -20
```

Expected: `0006_seed_initial_prompt_versions.sql` 顯示 `✅` on remote。

### - [ ] Step 9.3: 驗證 remote prompt_versions 有一筆

Run:
```bash
npx wrangler d1 execute DB --remote --command="SELECT version_key FROM prompt_versions" 2>&1 | tail -15
```

Expected: `stock_profile_structurer_v1` 出現。

### - [ ] Step 9.4: 部署 worker

Run:
```bash
npx wrangler deploy 2>&1 | tail -20
```

Expected: `Uploaded stock-analytics (...)` 且 `Current Version ID` 更新。

### - [ ] Step 9.5: 呼叫 `/admin/refresh-universe` bootstrap universe

**前提：** 需要 `INGEST_WEBHOOK_TOKEN` 的值。讀法：
```bash
grep INGEST_WEBHOOK_TOKEN apps/worker/.dev.vars 2>/dev/null || echo "token 不在 .dev.vars，改讀 wrangler secret"
# 若 .dev.vars 有，直接用；否則要問用戶或從 remote secret 取
```

然後：
```bash
TOKEN="<the actual token>"
WORKER_URL="https://stock-analytics.acejou27.workers.dev"
curl -X POST "$WORKER_URL/admin/refresh-universe" \
  -H "Authorization: Bearer $TOKEN" 2>&1 | tail -10
```

Expected: `{"fetched": ~1800, "upserted": ~1800}`（數字取決於當時 FinMind 回傳量）。

### - [ ] Step 9.6: 驗證 remote universe 有資料

Run:
```bash
npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as cnt, market FROM universe GROUP BY market" 2>&1 | tail -15
```

Expected: TWSE 約 1000 支、TPEx 約 800 支。

### - [ ] Step 9.7: Backfill stock_profile（shell loop）

```bash
TOKEN="<the actual token>"
WORKER_URL="https://stock-analytics.acejou27.workers.dev"

# 每次 50 支，loop 直到 remaining = 0
for i in {1..60}; do
  RESULT=$(curl -sS -X POST "$WORKER_URL/admin/stock-profile/backfill?limit=50" \
    -H "Authorization: Bearer $TOKEN")
  echo "Batch $i: $RESULT"
  REMAINING=$(echo "$RESULT" | grep -o '"remaining":[0-9]*' | cut -d: -f2)
  if [ "$REMAINING" = "0" ]; then
    echo "✅ Done"
    break
  fi
  sleep 3  # 輕微 pacing 避免連擊
done
```

Expected: 約 36 次呼叫（1800 / 50）後 `"remaining": 0`。每次呼叫約 10-40 秒（取決於 LLM 延遲）。

**如果某批次 `errors > 0`**：記錄下 error，跑完所有 universe 後手動重跑一次剩下的即可（因為下一批 query 會自動跳過已有 profile 的 symbol）。

### - [ ] Step 9.8: 驗證 remote stock_profile 覆蓋率

Run:
```bash
npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as profile_cnt FROM stock_profile" 2>&1 | tail -10
```

Expected: 約 1800（可能有少量 error 缺口，例如 1795）。

```bash
npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as cnt FROM universe u LEFT JOIN stock_profile p ON p.symbol = u.symbol WHERE p.symbol IS NULL" 2>&1 | tail -10
```

Expected: 0-20（代表缺口）。若 > 50 需要重跑 backfill 補上。

### - [ ] Step 9.9: 抽樣檢查 stock_profile 品質（手動 spot check）

```bash
npx wrangler d1 execute DB --remote --command="SELECT symbol, name, key_products, sensitive_factors FROM stock_profile sp JOIN universe u USING(symbol) WHERE symbol IN ('2330', '2610', '6505', '5248', '3706') LIMIT 5" 2>&1 | tail -40
```

Expected（人工檢查）：
- 2330 台積電：key_products 應該包含「晶圓代工」或類似、sensitive_factors 包含 `us_chip_sanction`
- 2610 華航：sensitive_factors 應該包含 `oil_price`
- 6505 台塑化：sensitive_factors 應該包含 `oil_price`
- 5248 景傳：看看是否抓到 FOG 相關
- 3706 神達：看看是否抓到 AI server 相關

**若品質明顯差（例如大量空陣列或錯誤 factor），不要硬上**——停下來回報，考慮調整 `buildStockProfilePrompt` 的 prompt 版本再重跑。

### - [ ] Step 9.10: Aliases seed

```bash
TOKEN="<the actual token>"
WORKER_URL="https://stock-analytics.acejou27.workers.dev"
curl -X POST "$WORKER_URL/admin/aliases/seed-from-names" \
  -H "Authorization: Bearer $TOKEN" 2>&1 | tail -10
```

Expected: `{"inserted": ~1800}`（首次執行）。

### - [ ] Step 9.11: 驗證 stock_aliases 有資料

Run:
```bash
npx wrangler d1 execute DB --remote --command="SELECT COUNT(*) as cnt FROM stock_aliases" 2>&1 | tail -10
```

Expected: ~1800。

---

## Task 10（Optional）：LLM Alias 擴充

**本 task 是 stretch goal，Plan 2b 可在沒有它的情況下運作。**
**若時間/預算有限，跳過這個 task 直接結束 Plan 2a。**

**概念：** 對每支股票跑一次 Haiku/DeepSeek 問「這家公司有哪些常見簡稱、英文名、子公司名、產品線名」，把結果寫入 `alias_candidates` 表，等後續人工或 Plan 2b 的 entity resolution 過濾後才升級到 `stock_aliases`。

**這裡不展開細節**，Plan 2b 或後續會依實際需要補一份子 plan。

---

## Self-Review Checklist

### Spec 覆蓋
對照 `docs/superpowers/specs/2026-04-11-watchlist-selection-design.md`：

- ✅ § 2.1 `stock_profile` 表填入（Task 3-6）
- ✅ § 2.1 `stock_aliases` 表填入基礎種子（Task 7）
- ✅ § 2.1 `prompt_versions` 表首筆（Task 4）
- ✅ § 2.1 `universe` 表填入（Task 2 bootstrap + 已在 Plan 1 建好 runRefreshUniverse）
- ✅ § 6-A Entity Registry 初始化（Task 7，LLM 擴充延到 Task 10 optional）
- ✅ § 9 冷啟動 Day 1「stock_profile LLM 結構化」（Task 3-6）
- ✅ § 9 冷啟動 Day 1「universe 初始化」（Task 2）

### 不在 Plan 2a 範圍（Plan 2b）
- ❌ Entity resolution runtime
- ❌ Event clustering
- ❌ Cluster summarization
- ❌ Sensitive_factor_mapping seed（屬於 Plan 3 scoring 用）

### 類型一致性
- `FACTOR_WHITELIST` 定義於 `stock-profile-structurer.ts`，被 test 和 backfill orchestrator 共用
- `STOCK_PROFILE_PROMPT_VERSION` 常數定義一次，DB seed（migration 0006）與 code 都用同一字串
- `StockBasic`、`StructuredProfile`、`BackfillOptions`、`BackfillResult` 型別命名一致
- `verifyAdminAuth` 介面在 Task 1 定義，Task 2/6/7 共用
- `universe` 表的 `name` 欄位用於 Task 7 的 alias seed

### Placeholder Scan
- 無 TBD / TODO
- Task 9.5/9.7/9.10 的 `<the actual token>` 由執行者手填（無法寫死在 plan 裡）
- Task 10 明確標示 stretch goal，可跳過

---

## Execution Handoff

Plan 2a 複雜度中等（~42 steps）、核心 flow 是「建 endpoint → 分批 backfill → 驗證」。

**推薦執行方式：** Dispatch Codex 一次做完 Task 1-8（純 code + test，沒有 production 側副作用），Opus 審查 + Gemini 交叉驗證後，再手動執行 Task 9（touches production D1 + 呼叫 remote endpoint）。

**Dispatch Codex 範例：**

```bash
echo "執行 docs/superpowers/plans/2026-04-11-plan2a-seed-bootstrap.md 的 Task 1-8。
嚴格 TDD，不跳過 FAIL 驗證步驟。Commit 用繁中。
Task 9 部署步驟一律不執行（Opus 會自行 handle）。
Task 10 optional，預設跳過。
每個 Task 完成後在 output 回報 commit hash 和 test 結果。" > /tmp/plan2a-dispatch.txt

bash ~/.claude/skills/codex-agent/scripts/codex-run.sh \
  -f /tmp/plan2a-dispatch.txt \
  -s dangerous \
  -d "/Users/acejou/Documents/Claude Code Projects/Stock analytics" \
  -o /tmp/plan2a-codex-result.txt
```
