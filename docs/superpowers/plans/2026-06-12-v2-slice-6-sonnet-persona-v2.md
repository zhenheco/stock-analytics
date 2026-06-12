# Plan — v2 Slice 6: Sonnet 投資人 persona v2 + 論點卡

> **For agentic workers:** REQUIRED SUB-SKILL — invoke `superpowers:test-driven-development` and follow it for every task below. Write the failing test first, confirm it fails for the right reason, then write the minimal implementation, confirm it passes, then commit. No implementation code may be written before its test exists and has been observed failing. Use prepared statements with `.bind()` everywhere (no string-concat SQL). No hardcoded secrets. Match the surrounding code's conventions exactly (DeepSeek-compat `fetch(env.AI_GATEWAY_URL)` LLM call, `cloudflare:test` `env.DB`, `INSERT OR IGNORE` lazy prompt-version seed, `globalThis.fetch` mock idiom).

## Goal

Upgrade the per-stock LLM analysis from a "trading-signal" output to an "investor thesis" output, and the Discord recommendation card to a thesis-style card. Concretely:

- `apps/worker/src/llm/sonnet-analyze.ts` — `AnalysisResult` v2:
  - `action` gains `'reduce'` (union now `'buy' | 'hold' | 'watch' | 'sell' | 'reduce'`).
  - new **required** fields: `thesis: string`, `catalysts: string[]`, `invalidation_conditions: string[]`.
  - `take_profit` is **forced to `null`** after parse (固定停利作廢, per spec 決策 #4 / User Story #5).
  - **stop-loss clamp**: default stop-loss guidance is `-7%` (read `hard_stop_loss_pct` KV); if the LLM returns a `stop_loss` price implying a drawdown **worse than -10%** from the entry midpoint, clamp it back to exactly -10% from the midpoint. (Replaces the old `entry_low * 0.93 → entry_low * 0.95` rule.)
- `apps/worker/src/llm/pipeline.ts`:
  - persona v2 prompt: 「你是專業投資人，以基本面判斷公司價值、以新聞與消息面判斷進場時機。先問『這家公司值得擁有嗎』，再問『現在是好價格、好時機嗎』」.
  - new **基本面快照** input block assembled from `fundamentals_quarterly` (last 4 quarters eps / gross_margin / roe_ttm), `fundamentals_monthly` (last 3 months revenue_yoy), `valuation_daily` (current per + 3yr percentile, pbr, dividend_yield + 3yr mean); missing data → block reads 「基本面資料不足」.
  - **資料新鮮度** note in prompt: 季報落後最多 45 天、月營收最多 10 天，皆為已公布之最新值，非即時.
  - register prompt version `sonnet_analyze_v2` via the existing `INSERT OR IGNORE INTO prompt_versions` lazy-seed pattern (mirrors `alias-expander.ts:ensureAliasExpanderPromptVersion`).
  - INSERT into `recommendations` writes `thesis`, `catalysts` (`JSON.stringify`), `invalidation_conditions` (`JSON.stringify`), and `take_profit = null`.
- `apps/worker/src/discord/publisher.ts` — recommendation card becomes 論點式: **論點 (thesis) → 催化劑 (catalysts) → 買進區間 (entry_low~entry_high) → 失效條件 (invalidation_conditions) → 停損 (stop_loss) + conviction stars**. Old rows (`thesis === null`) render the **legacy** format unchanged.

This slice does NOT change `runLlmPipeline`'s exported signature (3 callers: `index.ts:39`, `index.ts:66`, `onboarding.ts:34`), does NOT add a cron, does NOT touch the candidate gate (slice 5), and does NOT add the position-review failure rules (slice 7). It depends on migration 0011 (slice 1) for the `thesis/catalysts/invalidation_conditions` columns and the `hard_stop_loss_pct` KV row, and on slice 4 fundamentals data existing at runtime (the snapshot degrades to 「基本面資料不足」 when absent, so tests do not require live data).

## Architecture

**Repo:** `/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics` — Cloudflare Workers + D1 monorepo. Worker at `apps/worker/`. Tests run from repo root with `pnpm test` (`pnpm -r test` → worker `vitest run`, pool-workers, `setupFiles: ['tests/apply-migrations.ts']` applies all migrations incl. 0011 before every file).

**LLM call convention (verified `sonnet-analyze.ts:108-124`, `alias-expander.ts:99-115`):** the project does NOT call the Anthropic SDK directly. All LLM calls go through the Cloudflare AI Gateway **DeepSeek-compat** endpoint: `fetch(env.AI_GATEWAY_URL, { headers: { 'cf-aig-authorization': 'Bearer '+env.CF_AIG_TOKEN }, body: { model: 'deepseek/deepseek-chat', messages: [...], response_format: { type: 'json_object' } } })`, response shaped `{ choices: [{ message: { content: <json string> } }] }`. **The mock idiom (verified `tests/llm/sonnet-analyze.test.ts:30-38, 142-145`) is `globalThis.fetch = async () => mockDeepSeekResponse(result)`** where `mockDeepSeekResponse` wraps the AnalysisResult JSON in that choices shape. Reuse this exactly — do NOT introduce an Anthropic mock.

**prompt_versions registration (verified `alias-expander.ts:72-90`, `0006_seed_initial_prompt_versions.sql`):** lazy `INSERT OR IGNORE INTO prompt_versions (version_key, prompt_text, model, params, notes) VALUES (?,?,?,?,?)` called once before the LLM request. `params` is `JSON.stringify({...})`. Mirror this with a `sonnet_analyze_v2` version key (export the constant `SONNET_ANALYZE_VERSION = 'sonnet_analyze_v2'` from `sonnet-analyze.ts` so the pipeline and tests share it). Table columns (verified `0004_watchlist_selection_schema.sql:144`): `version_key, prompt_text, model, params, notes`.

**KV read convention (verified `replacement.ts:77-92`):** `SELECT key, value FROM replacement_policy` → `Map`, then `Number(values.get('<key>') ?? '<default>')`. `hard_stop_loss_pct` seeded as TEXT `'-0.07'` by migration 0011 (slice 1). Read it the same way: `Number(values.get('hard_stop_loss_pct') ?? '-0.07')`.

**recommendations schema (verified `0001` lines 85-105 + migration 0011):** existing columns include `take_profit REAL`, `stop_loss REAL`, plus 0011-added `thesis TEXT`, `catalysts TEXT`, `invalidation_conditions TEXT`. The current INSERT (`pipeline.ts:174-195`) lists 14 columns; the v2 INSERT adds `thesis, catalysts, invalidation_conditions` (17 columns) and binds `take_profit = null`.

**Discord card legacy/v2 branching (verified `publisher.ts:58-140`):** `buildEmbed(rec, name)` builds fields conditionally (`hasPriceTarget = action === 'buy' || 'sell'`). v2 adds a thesis branch keyed on `rec.thesis !== null`. The `RecommendationRow` interface (`publisher.ts:3-17`) gains `thesis`, `catalysts`, `invalidation_conditions` (all `string | null`). The `SELECT` in `publishRecommendations` (`publisher.ts:148-154`) must also select these 3 columns or `rec.thesis` is `undefined` at runtime. Conviction stars reuse the existing `star_rating → ★★★★☆` rendering (`publisher.ts:62-64`).

**stop-loss clamp arithmetic:** "worse than -10% from entry midpoint". midpoint `m = (entry_low + entry_high) / 2`. The -10% floor price is `m * 0.90`. If `stop_loss < m * 0.90` (i.e. the recommended stop is below the -10% floor → a deeper drawdown), clamp `stop_loss = round(m * 0.90, 2)`. When `entry_low`/`entry_high` are null the midpoint is undefined → no clamp (leave as-is), matching the old null-guard behavior. This replaces `validateStopLoss`'s old `entry_low`-only rule; rename the function `clampStopLoss` to make intent explicit and update its single test block.

## Tech Stack

- TypeScript (strict-ish; project tsconfig has no explicit `strict` flag but code is written strict — keep null-guards).
- Vitest + `@cloudflare/vitest-pool-workers` (`cloudflare:test` `env.DB`, `env` bindings from `vitest.config.ts`).
- LLM via Cloudflare AI Gateway DeepSeek-compat (`fetch`, not Anthropic SDK).
- Test commands:
  - Single file (from `apps/worker`): `pnpm exec vitest run tests/llm/sonnet-analyze.test.ts`
  - Full suite (from repo root): `pnpm test`

## Acceptance-criteria → test mapping (issue #27)

| # | Issue #27 acceptance criterion | Named test(s) | Task |
|---|---|---|---|
| AC1 | prompt v2 含 persona + 基本面快照 + 新鮮度標示（季報 ≤45 天、月營收 ≤10 天） | `buildSonnetPrompt > includes investor persona v2, fundamentals snapshot block, and data-freshness note` ; `buildSonnetPrompt > shows 基本面資料不足 when snapshot missing` | T1/T2 |
| AC2 | AnalysisResult v2 解析：action 含 reduce、thesis/catalysts/invalidation_conditions 必填、take_profit 恆 null | `runSonnetAnalysis > parses v2 fields and forces take_profit to null` ; `runSonnetAnalysis > accepts reduce action` ; `parseAnalysisResult > rejects missing required v2 fields` | T3/T4 |
| AC3 | 停損 clamp：LLM 回超過 -10% → clamp；預設 -7%（讀 hard_stop_loss_pct KV） | `clampStopLoss > clamps stop_loss to -10% of midpoint when LLM goes deeper` ; `clampStopLoss > leaves stop_loss within band untouched` ; `clampStopLoss > no clamp when entry bounds null` ; `buildSonnetPrompt > states default -7% and -10% hard floor` | T3/T1 |
| AC4 | recommendations 新欄位寫入 | `runLlmPipeline > writes thesis/catalysts/invalidation_conditions and null take_profit to recommendations` ; `runLlmPipeline > seeds sonnet_analyze_v2 prompt version` | T5/T6 |
| AC5 | Discord 推薦卡論點式格式；舊 recommendations（新欄位 null）render 不壞 | `buildEmbed > renders thesis-style card when thesis present` ; `buildEmbed > renders legacy card when thesis is null` | T7 |

---

## Task 1 — `buildSonnetPrompt` v2: persona + snapshot + freshness + clamp guidance (RED → GREEN)

**Sub-skill:** `superpowers:test-driven-development`. **Covers:** AC1, AC3 (prompt half).

`buildSonnetPrompt` gains one new parameter — a `fundamentalsSnapshot: string` block assembled by the pipeline (the pipeline does the DB reads; `buildSonnetPrompt` stays pure and easy to unit-test). The persona line, freshness note, and stop-loss guidance are hard-coded in the prompt.

### 1a — write failing test

- [ ] Replace the `describe('buildSonnetPrompt', ...)` block in `apps/worker/tests/llm/sonnet-analyze.test.ts` with the version below. Also update the top imports to pull `parseAnalysisResult`, `clampStopLoss`, `SONNET_ANALYZE_VERSION` (added in later tasks; importing now is fine, the file is compiled as a unit and will be red until impl exists).

Update imports (top of file) to:

```ts
import {
  runSonnetAnalysis,
  buildSonnetPrompt,
  clampStopLoss,
  parseAnalysisResult,
  SONNET_ANALYZE_VERSION,
} from '../../src/llm/sonnet-analyze';
import type { AnalysisResult, SocialSummary, LearningCase } from '../../src/llm/sonnet-analyze';
```

Update `MOCK_ANALYSIS` to a valid v2 object (add the 3 required fields, keep `take_profit` for clamp-input realism — it is forced null downstream):

```ts
const MOCK_ANALYSIS: AnalysisResult = {
  action: 'buy',
  star_rating: 4,
  entry_low: 800,
  entry_high: 820,
  take_profit: null,
  stop_loss: 770,
  operation: '分批買進，先進場 50%',
  reasoning: '技術面多頭排列，籌碼面法人持續買超',
  risks: ['美中關係惡化', '全球半導體需求反轉'],
  thesis: 'CoWoS 產能滿載，AI 需求帶動三年營收能見度，估值仍在 3 年區間中段。',
  catalysts: ['CoWoS 擴產', '法人連續買超'],
  invalidation_conditions: ['月營收 YoY 連 2 月轉負', '毛利率連 2 季下滑'],
};
```

Replace the `describe('buildSonnetPrompt', ...)` block with:

```ts
const SNAPSHOT_FULL =
  '近 4 季 EPS: 9.8/9.2/8.7/8.1；毛利率: 54%/53%/53%/52%；ROE(TTM): 27%\n' +
  '近 3 月營收 YoY: +38%/+31%/+22%\n' +
  '估值: PER 22.5（3 年百分位 48%）, PBR 6.1, 殖利率 1.8%（3 年均 2.1%）';

describe('buildSonnetPrompt', () => {
  it('includes investor persona v2, fundamentals snapshot block, and data-freshness note', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 1.5 },
      'macd_golden_cross(1.2)',
      '外資 +5000',
      { mentions_24h: 10, mentions_7d_avg: 5, sentiment: 0.6 },
      MOCK_CLEANSE,
      ['macd_golden_cross', 'foreign_buy_3d'],
      3.5,
      [{ predicted: 'buy', actual_outcome: 'profit', pnl_pct: 5.2, lesson: '趨勢延續' }],
      SNAPSHOT_FULL,
    );

    // persona v2
    expect(prompt).toContain('你是專業投資人');
    expect(prompt).toContain('這家公司值得擁有嗎');
    expect(prompt).toContain('現在是好價格、好時機嗎');
    // snapshot present verbatim
    expect(prompt).toContain('PER 22.5');
    expect(prompt).toContain('近 3 月營收 YoY');
    // data-freshness note
    expect(prompt).toContain('季報落後最多 45 天');
    expect(prompt).toContain('月營收最多 10 天');
    expect(prompt).toContain('非即時');
    // v2 output schema keys requested
    expect(prompt).toContain('thesis');
    expect(prompt).toContain('catalysts');
    expect(prompt).toContain('invalidation_conditions');
    // still carries existing inputs
    expect(prompt).toContain('2330');
    expect(prompt).toContain('趨勢延續');
  });

  it('states default -7% and -10% hard floor', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
    );
    expect(prompt).toContain('-7%');
    expect(prompt).toContain('-10%');
  });

  it('shows 基本面資料不足 when snapshot missing', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], '基本面資料不足',
    );
    expect(prompt).toContain('基本面資料不足');
  });

  it('shows placeholder when no learning cases', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
    );
    expect(prompt).toContain('（無歷史案例）');
  });
});
```

### 1b — confirm RED

- [ ] Run:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/llm/sonnet-analyze.test.ts
```

- [ ] **Expected:** compile/type errors (`buildSonnetPrompt` takes 10 args not 11; `clampStopLoss`/`parseAnalysisResult`/`SONNET_ANALYZE_VERSION` not exported; `AnalysisResult` has no `thesis`) and/or assertion failures. This is the right kind of red (the v2 API does not exist yet). Do not proceed until you see it fail for these reasons.

### 1c — GREEN: rewrite `sonnet-analyze.ts` `buildSonnetPrompt` + `AnalysisResult`

- [ ] Edit `apps/worker/src/llm/sonnet-analyze.ts`. Replace the `AnalysisResult` interface and `buildSonnetPrompt` with:

```ts
export const SONNET_ANALYZE_VERSION = 'sonnet_analyze_v2';

export interface AnalysisResult {
  action: 'buy' | 'hold' | 'watch' | 'sell' | 'reduce';
  star_rating: number;
  entry_low: number | null;
  entry_high: number | null;
  take_profit: number | null;
  stop_loss: number | null;
  operation: string;
  reasoning: string;
  risks: string[];
  thesis: string;
  catalysts: string[];
  invalidation_conditions: string[];
}
```

```ts
function buildSonnetPrompt(
  symbol: string,
  symbolName: string,
  priceData: { close: number; change_pct: number },
  technicalSummary: string,
  chipsSummary: string,
  socialSummary: SocialSummary,
  cleanseResult: CleanseResult,
  triggeredSignals: string[],
  totalScore: number,
  similarCases: LearningCase[],
  fundamentalsSnapshot: string,
): string {
  const casesBlock =
    similarCases.length > 0
      ? similarCases
          .map(
            (c, i) =>
              `${i + 1}. 預測=${c.predicted}, 實際=${c.actual_outcome}, PnL=${c.pnl_pct}%, 教訓=${c.lesson}`,
          )
          .join('\n')
      : '（無歷史案例）';

  return `你是專業投資人，以基本面判斷公司價值、以新聞與消息面判斷進場時機。先問「這家公司值得擁有嗎」，再問「現在是好價格、好時機嗎」。針對 ${symbol} ${symbolName} 輸出投資論點。

【基本面快照】
${fundamentalsSnapshot}
（資料新鮮度：季報落後最多 45 天、月營收最多 10 天，皆為已公布之最新值，非即時。）

【價格】收盤價 ${priceData.close}，漲跌幅 ${priceData.change_pct}%
【技術面】${technicalSummary}
【籌碼面】${chipsSummary}
【社群聲量】24h 提及 ${socialSummary.mentions_24h} 次，7日均值 ${socialSummary.mentions_7d_avg}，情緒 ${socialSummary.sentiment}
【LLM 清洗摘要】${cleanseResult.summary_zh}
【關鍵引述】${cleanseResult.key_quotes.join(' | ')}
【觸發訊號】${triggeredSignals.join(', ')}（總分 ${totalScore}）
【歷史相似案例】
${casesBlock}

輸出規則：
- 先用基本面判斷「值得擁有嗎」，再用消息面判斷「現在進場好嗎」。
- thesis：一句話投資論點（為何值得買、持有到何時）。
- catalysts：推動股價的消息面催化劑清單。
- invalidation_conditions：論點失效的條件清單（盡量寫成可驗證的，如「月營收 YoY 連 2 月轉負」「毛利率連 2 季下滑」「PER 突破自身 3 年 90 百分位」）。
- 不要輸出固定停利（take_profit 一律 null）；改以論點失效決定出場。
- 停損預設約 -7%；停損不可比進場中價再低於 -10%（系統會強制 clamp 回 -10%）。
- action 可為 buy / hold / watch / sell / reduce（reduce = 部分減碼）。

請只輸出 JSON（不要 markdown）：
{"action": "buy|hold|watch|sell|reduce", "star_rating": 1-5, "entry_low": <number|null>, "entry_high": <number|null>, "take_profit": null, "stop_loss": <number|null>, "operation": "<操作方式>", "reasoning": "<分析理由>", "risks": ["<風險1>"], "thesis": "<投資論點一句話>", "catalysts": ["<催化劑1>"], "invalidation_conditions": ["<失效條件1>"]}`;
}
```

### 1d — confirm GREEN for the buildSonnetPrompt block

- [ ] Re-run the same file command. The 4 `buildSonnetPrompt` tests pass. Other describe blocks (`clampStopLoss`, `runSonnetAnalysis`, `parseAnalysisResult`) are still red — that is expected; they are fixed in Task 3/4. Proceed.

---

## Task 2 — pipeline assembles the 基本面快照 block (RED → GREEN)

**Sub-skill:** `superpowers:test-driven-development`. **Covers:** AC1 (snapshot assembly + missing-data path).

Add a pure helper `buildFundamentalsSnapshot(...)` to `pipeline.ts` that formats rows into the snapshot string, and a DB-reading helper `loadFundamentalsSnapshot(env, symbol)` that does the queries and returns the string (or `'基本面資料不足'` when nothing found). Unit-test the pure formatter; the DB reader is exercised by Task 5's integration test.

### 2a — write failing test

- [ ] Create `apps/worker/tests/llm/fundamentals-snapshot.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { buildFundamentalsSnapshot } from '../../src/llm/pipeline';

describe('buildFundamentalsSnapshot', () => {
  it('formats quarterly, monthly and valuation rows into a snapshot', () => {
    const snapshot = buildFundamentalsSnapshot(
      [
        { quarter: '2025-Q3', eps: 9.8, gross_margin: 0.54, roe_ttm: 0.27 },
        { quarter: '2025-Q2', eps: 9.2, gross_margin: 0.53, roe_ttm: 0.26 },
        { quarter: '2025-Q1', eps: 8.7, gross_margin: 0.53, roe_ttm: 0.26 },
        { quarter: '2024-Q4', eps: 8.1, gross_margin: 0.52, roe_ttm: 0.25 },
      ],
      [
        { month: '2025-09', revenue_yoy: 0.38 },
        { month: '2025-08', revenue_yoy: 0.31 },
        { month: '2025-07', revenue_yoy: 0.22 },
      ],
      {
        per: 22.5,
        per_percentile_3y: 0.48,
        pbr: 6.1,
        dividend_yield: 0.018,
        dividend_yield_mean_3y: 0.021,
      },
    );

    expect(snapshot).toContain('近 4 季 EPS');
    expect(snapshot).toContain('9.8');
    expect(snapshot).toContain('毛利率');
    expect(snapshot).toContain('ROE(TTM)');
    expect(snapshot).toContain('近 3 月營收 YoY');
    expect(snapshot).toContain('+38%');
    expect(snapshot).toContain('PER 22.5');
    expect(snapshot).toContain('3 年百分位 48%');
    expect(snapshot).toContain('殖利率');
  });

  it('returns 基本面資料不足 when all inputs empty/null', () => {
    const snapshot = buildFundamentalsSnapshot([], [], null);
    expect(snapshot).toBe('基本面資料不足');
  });

  it('returns 基本面資料不足 when quarterly present but monthly and valuation missing is partial — still builds what it can', () => {
    const snapshot = buildFundamentalsSnapshot(
      [{ quarter: '2025-Q3', eps: 9.8, gross_margin: 0.54, roe_ttm: 0.27 }],
      [],
      null,
    );
    expect(snapshot).toContain('近 4 季 EPS');
    expect(snapshot).toContain('營收資料不足');
    expect(snapshot).toContain('估值資料不足');
  });
});
```

### 2b — confirm RED

- [ ] Run:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/llm/fundamentals-snapshot.test.ts
```

- [ ] **Expected:** `buildFundamentalsSnapshot is not exported` / module resolution failure. Right kind of red. Proceed.

### 2c — GREEN: add helpers to `pipeline.ts`

- [ ] In `apps/worker/src/llm/pipeline.ts`, add these row interfaces and helpers (place the interfaces near the existing `PriceRow` block; place the helpers above `runLlmPipeline`). `formatPct` formats a 0..1 ratio as a signed percent; `null` ratios print `—`.

```ts
interface QuarterlyRow {
  quarter: string;
  eps: number | null;
  gross_margin: number | null;
  roe_ttm: number | null;
}

interface MonthlyRow {
  month: string;
  revenue_yoy: number | null;
}

interface ValuationSnapshot {
  per: number | null;
  per_percentile_3y: number | null;
  pbr: number | null;
  dividend_yield: number | null;
  dividend_yield_mean_3y: number | null;
}

function pct(ratio: number | null): string {
  return ratio === null || ratio === undefined ? '—' : `${Math.round(ratio * 100)}%`;
}

function signedPct(ratio: number | null): string {
  if (ratio === null || ratio === undefined) return '—';
  const v = Math.round(ratio * 100);
  return `${v >= 0 ? '+' : ''}${v}%`;
}

function num(n: number | null): string {
  return n === null || n === undefined ? '—' : String(n);
}

export function buildFundamentalsSnapshot(
  quarterly: QuarterlyRow[],
  monthly: MonthlyRow[],
  valuation: ValuationSnapshot | null,
): string {
  if (quarterly.length === 0 && monthly.length === 0 && valuation === null) {
    return '基本面資料不足';
  }

  const lines: string[] = [];

  if (quarterly.length > 0) {
    const eps = quarterly.map((q) => num(q.eps)).join('/');
    const gm = quarterly.map((q) => pct(q.gross_margin)).join('/');
    const roe = pct(quarterly[0]!.roe_ttm);
    lines.push(`近 4 季 EPS: ${eps}；毛利率: ${gm}；ROE(TTM): ${roe}`);
  } else {
    lines.push('近 4 季財報資料不足');
  }

  if (monthly.length > 0) {
    const yoy = monthly.map((m) => signedPct(m.revenue_yoy)).join('/');
    lines.push(`近 3 月營收 YoY: ${yoy}`);
  } else {
    lines.push('近 3 月營收資料不足');
  }

  if (valuation !== null) {
    lines.push(
      `估值: PER ${num(valuation.per)}（3 年百分位 ${pct(valuation.per_percentile_3y)}）, ` +
        `PBR ${num(valuation.pbr)}, 殖利率 ${pct(valuation.dividend_yield)}（3 年均 ${pct(valuation.dividend_yield_mean_3y)}）`,
    );
  } else {
    lines.push('估值資料不足');
  }

  return lines.join('\n');
}

async function loadFundamentalsSnapshot(env: Env, symbol: string): Promise<string> {
  const quarterly = await env.DB.prepare(
    `SELECT quarter, eps, gross_margin, roe_ttm
       FROM fundamentals_quarterly WHERE symbol = ? ORDER BY quarter DESC LIMIT 4`,
  )
    .bind(symbol)
    .all<QuarterlyRow>();

  const monthly = await env.DB.prepare(
    `SELECT month, revenue_yoy
       FROM fundamentals_monthly WHERE symbol = ? ORDER BY month DESC LIMIT 3`,
  )
    .bind(symbol)
    .all<MonthlyRow>();

  const latestVal = await env.DB.prepare(
    `SELECT per, pbr, dividend_yield
       FROM valuation_daily WHERE symbol = ? ORDER BY date DESC LIMIT 1`,
  )
    .bind(symbol)
    .first<{ per: number | null; pbr: number | null; dividend_yield: number | null }>();

  let valuation: ValuationSnapshot | null = null;
  if (latestVal) {
    const threeYearsAgo = new Date(Date.now() - 3 * 365 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const perStats = await env.DB.prepare(
      `SELECT
         AVG(CASE WHEN per <= ? THEN 1.0 ELSE 0.0 END) AS pct,
         AVG(dividend_yield) AS dy_mean
       FROM valuation_daily
       WHERE symbol = ? AND date >= ? AND per IS NOT NULL`,
    )
      .bind(latestVal.per ?? 0, symbol, threeYearsAgo)
      .first<{ pct: number | null; dy_mean: number | null }>();

    valuation = {
      per: latestVal.per,
      per_percentile_3y: perStats?.pct ?? null,
      pbr: latestVal.pbr,
      dividend_yield: latestVal.dividend_yield,
      dividend_yield_mean_3y: perStats?.dy_mean ?? null,
    };
  }

  return buildFundamentalsSnapshot(quarterly.results, monthly.results, valuation);
}
```

> `per_percentile_3y` is computed as "fraction of the trailing-3y daily PER observations that are ≤ today's PER" (a self-relative percentile), matching spec User Story #2/#7 wording (「PER 低於自身 3 年百分位」). `dividend_yield_mean_3y` is the 3-year daily mean. Both fall back to `null` → printed `—`.

### 2d — confirm GREEN

- [ ] Re-run `tests/llm/fundamentals-snapshot.test.ts`. All 3 pass. Proceed.

---

## Task 3 — stop-loss clamp to -10% of midpoint + take_profit null (RED → GREEN)

**Sub-skill:** `superpowers:test-driven-development`. **Covers:** AC3 (clamp half), AC2 (take_profit null half).

### 3a — write failing test

- [ ] Replace the `describe('validateStopLoss', ...)` block in `tests/llm/sonnet-analyze.test.ts` with this `clampStopLoss` block:

```ts
describe('clampStopLoss', () => {
  it('leaves stop_loss within band untouched', () => {
    // midpoint = 810, -10% floor = 729; 770 >= 729 → unchanged
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: 770 };
    expect(clampStopLoss(result).stop_loss).toBe(770);
  });

  it('clamps stop_loss to -10% of midpoint when LLM goes deeper', () => {
    // midpoint = 810, -10% floor = 729; LLM gave 700 (< 729) → clamp to 729
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: 700 };
    expect(clampStopLoss(result).stop_loss).toBe(729);
  });

  it('no clamp when entry bounds null', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: null, entry_high: null, stop_loss: 100 };
    expect(clampStopLoss(result).stop_loss).toBe(100);
  });

  it('handles null stop_loss', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: null };
    expect(clampStopLoss(result).stop_loss).toBeNull();
  });

  it('rounds clamp to 2 decimals', () => {
    // midpoint = 101.5, floor = 91.35; LLM gave 80 → clamp to 91.35
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 100, entry_high: 103, stop_loss: 80 };
    expect(clampStopLoss(result).stop_loss).toBe(91.35);
  });
});
```

### 3b — confirm RED

- [ ] Run the file. `clampStopLoss is not exported` → red. Proceed.

### 3c — GREEN: replace `validateStopLoss` with `clampStopLoss`

- [ ] In `sonnet-analyze.ts`, delete `validateStopLoss` and its doc comment; add:

```ts
/**
 * Clamp stop_loss so it never implies a drawdown worse than -10% from the entry
 * midpoint. Default guidance is -7% (in the prompt); this is the hard floor.
 * No clamp when entry bounds are null (midpoint undefined).
 */
function clampStopLoss(result: AnalysisResult): AnalysisResult {
  if (
    result.stop_loss === null ||
    result.entry_low === null ||
    result.entry_high === null
  ) {
    return result;
  }
  const midpoint = (result.entry_low + result.entry_high) / 2;
  const floor = midpoint * 0.9;
  if (result.stop_loss < floor) {
    return { ...result, stop_loss: Math.round(floor * 100) / 100 };
  }
  return result;
}
```

- [ ] Update the bottom export line from `export { buildSonnetPrompt, validateStopLoss };` to:

```ts
export { buildSonnetPrompt, clampStopLoss, parseAnalysisResult };
```

(`parseAnalysisResult` is added in Task 4; if you are doing tasks strictly in order, temporarily export only `buildSonnetPrompt, clampStopLoss` here and add `parseAnalysisResult` in Task 4c. Either way the final export list is these three.)

### 3d — confirm GREEN

- [ ] Re-run file. The 5 `clampStopLoss` tests pass. `runSonnetAnalysis` / `parseAnalysisResult` blocks still red (Task 4). Proceed.

---

## Task 4 — `parseAnalysisResult` validation + `runSonnetAnalysis` v2 (RED → GREEN)

**Sub-skill:** `superpowers:test-driven-development`. **Covers:** AC2.

### 4a — write failing test

- [ ] In `tests/llm/sonnet-analyze.test.ts`, add a `parseAnalysisResult` block and rewrite the `runSonnetAnalysis` block:

```ts
describe('parseAnalysisResult', () => {
  it('parses a valid v2 object and forces take_profit to null', () => {
    const raw = JSON.stringify({ ...MOCK_ANALYSIS, take_profit: 999 });
    const parsed = parseAnalysisResult(raw);
    expect(parsed.take_profit).toBeNull();
    expect(parsed.thesis).toContain('CoWoS');
    expect(parsed.catalysts).toEqual(['CoWoS 擴產', '法人連續買超']);
    expect(parsed.invalidation_conditions.length).toBe(2);
  });

  it('accepts reduce action', () => {
    const raw = JSON.stringify({ ...MOCK_ANALYSIS, action: 'reduce' });
    expect(parseAnalysisResult(raw).action).toBe('reduce');
  });

  it('rejects missing required v2 fields (thesis)', () => {
    const bad = { ...MOCK_ANALYSIS } as Partial<AnalysisResult>;
    delete bad.thesis;
    expect(() => parseAnalysisResult(JSON.stringify(bad))).toThrow(/thesis/);
  });

  it('rejects catalysts that is not an array', () => {
    const raw = JSON.stringify({ ...MOCK_ANALYSIS, catalysts: 'oops' });
    expect(() => parseAnalysisResult(raw)).toThrow(/catalysts/);
  });
});

describe('runSonnetAnalysis', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    (env as unknown as { CF_AIG_TOKEN: string }).CF_AIG_TOKEN = 'test-aig-token';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('parses v2 fields and forces take_profit to null', async () => {
    globalThis.fetch = async () => mockDeepSeekResponse({ ...MOCK_ANALYSIS, take_profit: 950 });

    const result = await runSonnetAnalysis(
      env, '2330', '台積電',
      { close: 805, change_pct: 1.5 },
      'macd_golden_cross', '外資 +5000',
      { mentions_24h: 10, mentions_7d_avg: 5, sentiment: 0.6 },
      MOCK_CLEANSE, ['macd_golden_cross'], 3.5, [], SNAPSHOT_FULL,
    );

    expect(result.action).toBe('buy');
    expect(result.take_profit).toBeNull();
    expect(result.thesis).toContain('CoWoS');
    expect(result.catalysts.length).toBe(2);
  });

  it('clamps stop_loss returned by the API', async () => {
    globalThis.fetch = async () =>
      mockDeepSeekResponse({ ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: 700 });

    const result = await runSonnetAnalysis(
      env, '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
    );
    // midpoint 810, floor 729
    expect(result.stop_loss).toBe(729);
  });

  it('throws on DeepSeek API error', async () => {
    globalThis.fetch = async () => new Response('server error', { status: 500 });

    await expect(
      runSonnetAnalysis(
        env, '2330', '台積電',
        { close: 805, change_pct: 0 },
        '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
        MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
      ),
    ).rejects.toThrow('DeepSeek API error 500');
  });
});
```

> `runSonnetAnalysis` now takes an 11th arg `fundamentalsSnapshot: string` (passed straight to `buildSonnetPrompt`). `mockDeepSeekResponse` is unchanged.

### 4b — confirm RED

- [ ] Run the file. `parseAnalysisResult` not exported; `runSonnetAnalysis` arity mismatch → red. Proceed.

### 4c — GREEN: add `parseAnalysisResult` + update `runSonnetAnalysis`

- [ ] In `sonnet-analyze.ts`, add a strict parser (mirrors `alias-expander.ts:parseAliasExpansionResponse` style) and use it inside `runSonnetAnalysis`. Replace the body from `const parsed = JSON.parse(...)` and update the signature:

```ts
function parseAnalysisResult(raw: string): AnalysisResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`analysis response is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('analysis response must be an object');
  }
  const o = parsed as Record<string, unknown>;

  const action = o.action;
  if (
    action !== 'buy' && action !== 'hold' && action !== 'watch' &&
    action !== 'sell' && action !== 'reduce'
  ) {
    throw new Error(`analysis response has invalid action: ${String(action)}`);
  }
  if (typeof o.thesis !== 'string' || o.thesis.trim().length === 0) {
    throw new Error('analysis response missing thesis');
  }
  if (!Array.isArray(o.catalysts)) {
    throw new Error('analysis response missing catalysts array');
  }
  if (!Array.isArray(o.invalidation_conditions)) {
    throw new Error('analysis response missing invalidation_conditions array');
  }

  const toNumOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  return {
    action,
    star_rating: typeof o.star_rating === 'number' ? o.star_rating : 0,
    entry_low: toNumOrNull(o.entry_low),
    entry_high: toNumOrNull(o.entry_high),
    take_profit: null, // 固定停利作廢，恆 null
    stop_loss: toNumOrNull(o.stop_loss),
    operation: typeof o.operation === 'string' ? o.operation : '',
    reasoning: typeof o.reasoning === 'string' ? o.reasoning : '',
    risks: Array.isArray(o.risks) ? o.risks.filter((r): r is string => typeof r === 'string') : [],
    thesis: o.thesis,
    catalysts: o.catalysts.filter((c): c is string => typeof c === 'string'),
    invalidation_conditions: o.invalidation_conditions.filter(
      (c): c is string => typeof c === 'string',
    ),
  };
}
```

- [ ] Update `runSonnetAnalysis` signature (add `fundamentalsSnapshot: string` as the last param), pass it to `buildSonnetPrompt`, swap the system message to investor persona, and change the tail to `parseAnalysisResult` + `clampStopLoss`:

```ts
export async function runSonnetAnalysis(
  env: Env,
  symbol: string,
  symbolName: string,
  priceData: { close: number; change_pct: number },
  technicalSummary: string,
  chipsSummary: string,
  socialSummary: SocialSummary,
  cleanseResult: CleanseResult,
  triggeredSignals: string[],
  totalScore: number,
  similarCases: LearningCase[],
  fundamentalsSnapshot: string,
): Promise<AnalysisResult> {
  const prompt = buildSonnetPrompt(
    symbol, symbolName, priceData, technicalSummary, chipsSummary,
    socialSummary, cleanseResult, triggeredSignals, totalScore, similarCases,
    fundamentalsSnapshot,
  );

  const res = await fetch(env.AI_GATEWAY_URL, {
    method: 'POST',
    headers: {
      'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 2048,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是專業投資人。請只輸出 JSON，不要 markdown。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`DeepSeek API error ${res.status}: ${text}`);
  }

  const apiResponse = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
  };

  const choice = apiResponse.choices[0];
  if (!choice?.message?.content) {
    throw new Error('No content in DeepSeek response');
  }

  return clampStopLoss(parseAnalysisResult(choice.message.content));
}
```

- [ ] Confirm the bottom export line reads `export { buildSonnetPrompt, clampStopLoss, parseAnalysisResult };`.

### 4d — confirm GREEN

- [ ] Run `tests/llm/sonnet-analyze.test.ts` — entire file green (buildSonnetPrompt, clampStopLoss, parseAnalysisResult, runSonnetAnalysis). Proceed.

### 4e — commit checkpoint

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/llm/sonnet-analyze.ts \
        apps/worker/tests/llm/sonnet-analyze.test.ts && \
git commit -m "feat: Sonnet 分析升級 v2 投資人 persona 與論點輸出"
```

---

## Task 5 — pipeline wires snapshot + writes v2 recommendation columns (RED → GREEN)

**Sub-skill:** `superpowers:test-driven-development`. **Covers:** AC4 (column writes).

### 5a — write failing test

- [ ] Create `apps/worker/tests/llm/pipeline.test.ts` (check it does not already exist; if it does, append the describe block instead). It seeds a watchlist row + minimal price row + fundamentals rows, mocks the two LLM endpoints (Haiku cleanse + Sonnet analyze) via `globalThis.fetch` routing on request body `model`/content, runs the pipeline, and asserts the recommendation row.

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { runLlmPipeline } from '../../src/llm/pipeline';
import { SONNET_ANALYZE_VERSION } from '../../src/llm/sonnet-analyze';

const CLEANSE_JSON = JSON.stringify({
  entities: ['台積電'],
  overall_sentiment: 0.6,
  key_quotes: ['CoWoS 產能滿載'],
  summary_zh: '台積電受惠 AI',
});

const ANALYSIS_JSON = JSON.stringify({
  action: 'buy',
  star_rating: 4,
  entry_low: 800,
  entry_high: 820,
  take_profit: 950, // should be forced null
  stop_loss: 700, // midpoint 810 → clamp to 729
  operation: '分批買進',
  reasoning: '基本面穩健，消息面催化明確',
  risks: ['需求反轉'],
  thesis: 'AI 長期需求帶動三年營收能見度，現價估值合理。',
  catalysts: ['CoWoS 擴產', '法人買超'],
  invalidation_conditions: ['月營收 YoY 連 2 月轉負', '毛利率連 2 季下滑'],
});

function deepseekResponse(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }], model: 'deepseek-chat' }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('runLlmPipeline (v2)', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    await env.DB.exec('DELETE FROM recommendations');
    await env.DB.exec("DELETE FROM watchlist WHERE symbol = '2330'");
    await env.DB.exec("DELETE FROM price_daily WHERE symbol = '2330'");
    await env.DB.exec("DELETE FROM fundamentals_quarterly WHERE symbol = '2330'");
    await env.DB.exec("DELETE FROM fundamentals_monthly WHERE symbol = '2330'");

    await env.DB.prepare("INSERT INTO watchlist (symbol, name) VALUES ('2330', '台積電')").run();
    await env.DB.prepare(
      "INSERT INTO price_daily (symbol, date, close) VALUES ('2330', '2025-09-30', 805)",
    ).run();
    await env.DB.prepare(
      `INSERT INTO fundamentals_quarterly (symbol, quarter, eps, gross_margin, roe_ttm)
       VALUES ('2330', '2025-Q3', 9.8, 0.54, 0.27)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy)
       VALUES ('2330', '2025-09', 0.38)`,
    ).run();

    // Route LLM calls: cleanse vs analyze, by user-message content.
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = (init?.body as string) ?? '';
      if (body.includes('你是專業投資人')) return deepseekResponse(ANALYSIS_JSON);
      return deepseekResponse(CLEANSE_JSON);
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('writes thesis/catalysts/invalidation_conditions and null take_profit to recommendations', async () => {
    await runLlmPipeline(env, '2330', [], 3.5, 'pre_market');

    const row = await env.DB.prepare(
      `SELECT action, take_profit, stop_loss, thesis, catalysts, invalidation_conditions
         FROM recommendations WHERE symbol = '2330' ORDER BY id DESC LIMIT 1`,
    ).first<{
      action: string;
      take_profit: number | null;
      stop_loss: number | null;
      thesis: string | null;
      catalysts: string | null;
      invalidation_conditions: string | null;
    }>();

    expect(row).not.toBeNull();
    expect(row!.action).toBe('buy');
    expect(row!.take_profit).toBeNull();
    expect(row!.stop_loss).toBe(729); // clamped
    expect(row!.thesis).toContain('AI 長期需求');
    expect(JSON.parse(row!.catalysts!)).toEqual(['CoWoS 擴產', '法人買超']);
    expect(JSON.parse(row!.invalidation_conditions!)).toEqual([
      '月營收 YoY 連 2 月轉負',
      '毛利率連 2 季下滑',
    ]);
  });

  it('seeds sonnet_analyze_v2 prompt version', async () => {
    await runLlmPipeline(env, '2330', [], 3.5, 'pre_market');
    const pv = await env.DB.prepare(
      `SELECT version_key, model FROM prompt_versions WHERE version_key = ?`,
    )
      .bind(SONNET_ANALYZE_VERSION)
      .first<{ version_key: string; model: string }>();
    expect(pv?.version_key).toBe('sonnet_analyze_v2');
    expect(pv?.model).toBe('deepseek/deepseek-chat');
  });
});
```

> If `runHaikuCleanse` parses a different shape than `CLEANSE_JSON`, read `apps/worker/src/llm/haiku-cleanse.ts` and adjust `CLEANSE_JSON` to its expected fields (the routing-by-`'你是專業投資人'` discriminator stays valid because only the Sonnet prompt contains that phrase). This is the only place the cleanse mock shape matters.

### 5b — confirm RED

- [ ] Run:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/llm/pipeline.test.ts
```

- [ ] **Expected:** `runLlmPipeline` does not yet build/load the snapshot, does not seed `sonnet_analyze_v2`, and the INSERT lacks the 3 new columns → `no such column` is impossible (columns exist via 0011) but the SELECT returns NULL thesis / wrong arity → assertions fail; and `prompt_versions` has no `sonnet_analyze_v2` row. Right kind of red. Proceed.

### 5c — GREEN: update `runLlmPipeline` in `pipeline.ts`

- [ ] Add the import and lazy seeder near the top of `pipeline.ts`:

```ts
import { runSonnetAnalysis, SONNET_ANALYZE_VERSION } from './sonnet-analyze';
```

(replace the existing `import { runSonnetAnalysis } from './sonnet-analyze';`), and add a seeder helper (mirrors `alias-expander.ts`):

```ts
async function ensureSonnetAnalyzeV2PromptVersion(env: Env): Promise<void> {
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO prompt_versions (version_key, prompt_text, model, params, notes)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(
      SONNET_ANALYZE_VERSION,
      'See src/llm/sonnet-analyze.ts buildSonnetPrompt (investor persona v2). Outputs thesis, catalysts[], invalidation_conditions[]; take_profit always null; stop_loss clamped to -10% of entry midpoint.',
      'deepseek/deepseek-chat',
      JSON.stringify({ max_tokens: 2048, temperature: 0.3, response_format: 'json_object' }),
      'Lazy-seeded by LLM pipeline before first v2 Sonnet analysis (slice 6).',
    )
    .run();
}
```

- [ ] In `runLlmPipeline`, just before step 6 (the `runSonnetAnalysis` call), seed the prompt version and load the snapshot:

```ts
  // 5b. Ensure v2 prompt version is registered + load 基本面快照
  await ensureSonnetAnalyzeV2PromptVersion(env);
  const fundamentalsSnapshot = await loadFundamentalsSnapshot(env, symbol);
```

- [ ] Pass `fundamentalsSnapshot` as the new last arg to `runSonnetAnalysis(...)`.

- [ ] Replace the recommendations INSERT (`pipeline.ts:174-195`) with the v2 version (adds `thesis, catalysts, invalidation_conditions`; binds `take_profit = null`):

```ts
  await env.DB.prepare(
    `INSERT INTO recommendations (symbol, session, action, star_rating, entry_low, entry_high,
      take_profit, stop_loss, operation, reasoning, risks, evidence_posts, triggered_signals, total_score,
      thesis, catalysts, invalidation_conditions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      symbol,
      session,
      analysisResult.action,
      analysisResult.star_rating,
      analysisResult.entry_low,
      analysisResult.entry_high,
      null, // take_profit 恆 null
      analysisResult.stop_loss,
      analysisResult.operation,
      analysisResult.reasoning,
      JSON.stringify(analysisResult.risks),
      JSON.stringify(evidenceAll),
      JSON.stringify(triggeredSignals),
      totalScore,
      analysisResult.thesis,
      JSON.stringify(analysisResult.catalysts),
      JSON.stringify(analysisResult.invalidation_conditions),
    )
    .run();
```

### 5d — confirm GREEN

- [ ] Re-run `tests/llm/pipeline.test.ts`. Both tests pass. Proceed.

### 5e — commit checkpoint

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/llm/pipeline.ts \
        apps/worker/tests/llm/fundamentals-snapshot.test.ts \
        apps/worker/tests/llm/pipeline.test.ts && \
git commit -m "feat: LLM pipeline 注入基本面快照並寫入論點欄位"
```

---

## Task 6 — (covered by Task 5) prompt-version registration

The `sonnet_analyze_v2` registration test (`runLlmPipeline > seeds sonnet_analyze_v2 prompt version`) and its implementation (`ensureSonnetAnalyzeV2PromptVersion`) are delivered in Task 5. No separate task; this row exists only to make the AC4 mapping explicit.

---

## Task 7 — Discord 論點式 card + legacy fallback (RED → GREEN)

**Sub-skill:** `superpowers:test-driven-development`. **Covers:** AC5.

### 7a — write failing test

- [ ] Edit `apps/worker/tests/discord/publisher.test.ts`. Add the 3 new columns to `MOCK_REC` (as a v2 row), then add a `describe`-level v2 + legacy pair. First, extend `MOCK_REC`:

```ts
const MOCK_REC: RecommendationRow = {
  id: 1,
  symbol: '2330',
  action: 'buy',
  star_rating: 4,
  entry_low: 800,
  entry_high: 820,
  take_profit: null,
  stop_loss: 760,
  operation: '分批買進',
  reasoning: '技術面多頭排列，籌碼面法人持續買超，AI 需求持續成長帶動營收',
  risks: JSON.stringify(['美中關係惡化', '需求反轉']),
  evidence_posts: JSON.stringify([
    { source: 'ptt', url: 'https://ptt.cc/1' },
    { source: 'cnyes', url: 'https://cnyes.com/1' },
  ]),
  triggered_signals: JSON.stringify(['macd_golden_cross', 'foreign_buy_3d']),
  thesis: 'AI 長期需求帶動三年營收能見度，現價估值合理，值得長期持有。',
  catalysts: JSON.stringify(['CoWoS 擴產', '法人連續買超']),
  invalidation_conditions: JSON.stringify(['月營收 YoY 連 2 月轉負', '毛利率連 2 季下滑']),
};
```

- [ ] Add these tests (keep the existing `buildEmbed` color/component tests — but the existing `'builds correct Discord embed structure'` test asserts legacy field names `建議區間`/`停利`/`停損`; since `MOCK_REC` is now a v2 row it would render the thesis card. **Update that test** to use a legacy clone `{ ...MOCK_REC, thesis: null, catalysts: null, invalidation_conditions: null }`, OR rename it and add the v2 assertions. The cleanest path: change the first test's `buildEmbed(MOCK_REC, ...)` to `buildEmbed(LEGACY_REC, ...)` where `LEGACY_REC = { ...MOCK_REC, thesis: null, catalysts: null, invalidation_conditions: null }`. Add `const LEGACY_REC: RecommendationRow = { ...MOCK_REC, thesis: null, catalysts: null, invalidation_conditions: null };` near the top.):

```ts
describe('buildEmbed v2 thesis card', () => {
  it('renders thesis-style card when thesis present', () => {
    const payload = buildEmbed(MOCK_REC, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    const fields = payload.embeds[0]!.fields;
    const names = fields.map((f) => f.name);
    expect(names).toContain('投資論點');
    expect(names).toContain('催化劑');
    expect(names).toContain('買進區間');
    expect(names).toContain('失效條件');
    expect(names).toContain('停損');
    expect(names).not.toContain('停利'); // 固定停利作廢

    expect(fields.find((f) => f.name === '投資論點')!.value).toContain('AI 長期需求');
    expect(fields.find((f) => f.name === '催化劑')!.value).toContain('CoWoS 擴產');
    expect(fields.find((f) => f.name === '買進區間')!.value).toBe('800 ~ 820');
    expect(fields.find((f) => f.name === '失效條件')!.value).toContain('月營收 YoY 連 2 月轉負');
    expect(fields.find((f) => f.name === '停損')!.value).toBe('760');
  });

  it('renders legacy card when thesis is null', () => {
    const payload = buildEmbed(LEGACY_REC, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    const names = payload.embeds[0]!.fields.map((f) => f.name);
    expect(names).toContain('建議區間');
    expect(names).toContain('停利');
    expect(names).toContain('停損');
    expect(names).not.toContain('投資論點');
    expect(names).not.toContain('催化劑');
  });
});
```

- [ ] Also update the `publishRecommendations` "sends embeds" insert test to include the new columns in its INSERT (so the SELECT returns them). Change its INSERT to add `thesis, catalysts, invalidation_conditions` columns with sample values, OR leave them out (the SELECT will return NULL → legacy render, still valid). Minimal change: leave that test as-is; it exercises the legacy path, which is fine.

### 7b — confirm RED

- [ ] Run:

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec vitest run tests/discord/publisher.test.ts
```

- [ ] **Expected:** `RecommendationRow` has no `thesis` field (type error) and/or the new `投資論點` field is absent → red. Proceed.

### 7c — GREEN: update `publisher.ts`

- [ ] Extend `RecommendationRow` (`publisher.ts:3-17`) with the 3 new nullable columns:

```ts
interface RecommendationRow {
  id: number;
  symbol: string;
  action: string;
  star_rating: number;
  entry_low: number | null;
  entry_high: number | null;
  take_profit: number | null;
  stop_loss: number | null;
  operation: string | null;
  reasoning: string | null;
  risks: string | null;
  evidence_posts: string | null;
  triggered_signals: string | null;
  thesis: string | null;
  catalysts: string | null;
  invalidation_conditions: string | null;
}
```

- [ ] In `buildEmbed`, branch on `rec.thesis`. Insert a v2 path before the existing legacy `hasPriceTarget` block. The conviction stars (`filledStars`/`emptyStars`) and the evidence + components tail are shared — keep them. New `buildEmbed`:

```ts
function buildEmbed(
  rec: RecommendationRow,
  name: string,
): Record<string, unknown> {
  const stars = rec.star_rating;
  const filledStars = '★'.repeat(Math.min(stars, 5));
  const emptyStars = '☆'.repeat(Math.max(5 - stars, 0));

  const risks: string[] = rec.risks ? (JSON.parse(rec.risks) as string[]) : [];
  const evidencePosts: EvidencePost[] = rec.evidence_posts
    ? (JSON.parse(rec.evidence_posts) as EvidencePost[])
    : [];

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
  const isV2 = rec.thesis !== null && rec.thesis !== undefined;

  if (isV2) {
    // 論點式卡：論點 → 催化劑 → 買進區間 → 失效條件 → 停損
    const catalysts: string[] = rec.catalysts ? (JSON.parse(rec.catalysts) as string[]) : [];
    const invalidations: string[] = rec.invalidation_conditions
      ? (JSON.parse(rec.invalidation_conditions) as string[])
      : [];

    fields.push({ name: '投資論點', value: rec.thesis!.slice(0, 1000) });
    fields.push({
      name: '催化劑',
      value: catalysts.length > 0 ? catalysts.map((c) => `• ${c}`).join('\n') : '—',
    });
    fields.push({
      name: '買進區間',
      value: `${rec.entry_low ?? '—'} ~ ${rec.entry_high ?? '—'}`,
      inline: true,
    });
    fields.push({ name: '停損', value: `${rec.stop_loss ?? '—'}`, inline: true });
    fields.push({
      name: '失效條件',
      value: invalidations.length > 0 ? invalidations.map((c) => `• ${c}`).join('\n') : '—',
    });
    if (rec.operation) {
      fields.push({ name: '操作方式', value: rec.operation });
    }
    if (risks.length > 0) {
      fields.push({ name: '風險', value: risks.join('\n') });
    }
  } else {
    // 舊格式（向下相容，thesis null）
    const hasPriceTarget = rec.action === 'buy' || rec.action === 'sell';
    if (hasPriceTarget) {
      fields.push(
        {
          name: '建議區間',
          value: `${rec.entry_low ?? '—'} ~ ${rec.entry_high ?? '—'}`,
          inline: true,
        },
        { name: '停利', value: `${rec.take_profit ?? '—'}`, inline: true },
        { name: '停損', value: `${rec.stop_loss ?? '—'}`, inline: true },
      );
    }
    if (rec.operation) {
      fields.push({ name: '操作方式', value: rec.operation });
    }
    fields.push({
      name: '專家分析',
      value: rec.reasoning ? rec.reasoning.slice(0, 300) : '分析資料不足',
    });
    if (risks.length > 0) {
      fields.push({ name: '風險', value: risks.join('\n') });
    }
  }

  fields.push({
    name: '參考來源',
    value:
      evidencePosts.length > 0
        ? evidencePosts
            .slice(0, 5)
            .map((p) => `[${p.source}](${p.url})`)
            .join('\n')
        : '暫無相關資料',
  });

  return {
    embeds: [
      {
        title: `${rec.symbol} ${name} [${actionLabel(rec.action)}訊號 ${filledStars}${emptyStars}]`,
        color: actionColor(rec.action),
        fields,
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: '1', custom_id: `rate_${rec.id}_1` },
          { type: 2, style: 1, label: '2', custom_id: `rate_${rec.id}_2` },
          { type: 2, style: 1, label: '3', custom_id: `rate_${rec.id}_3` },
          { type: 2, style: 1, label: '4', custom_id: `rate_${rec.id}_4` },
          { type: 2, style: 1, label: '5', custom_id: `rate_${rec.id}_5` },
        ],
      },
      {
        type: 1,
        components: [
          { type: 2, style: 3, label: '加入模擬倉', custom_id: `sim_${rec.id}` },
          { type: 2, style: 4, label: '爛推薦', custom_id: `reject_${rec.id}` },
        ],
      },
    ],
  };
}
```

- [ ] Update `actionColor`/`actionLabel` to handle `reduce` (so v2 reduce rows render a sensible color). Add a case to `actionColor` (amber default already covers it) — `actionLabel` default returns `action` verbatim, fine. Add `reduce` to `actionColor` explicitly for clarity:

```ts
function actionColor(action: string): number {
  switch (action) {
    case 'buy':
      return 0x00ff00;
    case 'sell':
    case 'reduce':
      return 0xff0000;
    default:
      return 0xffaa00;
  }
}
```

- [ ] Update the `SELECT` in `publishRecommendations` (`publisher.ts:148-154`) to also fetch the 3 new columns, else `rec.thesis` is `undefined` at runtime (legacy render — wrong for v2 rows):

```ts
  const recs = await env.DB.prepare(
    `SELECT id, symbol, action, star_rating, entry_low, entry_high,
            take_profit, stop_loss, operation, reasoning, risks,
            evidence_posts, triggered_signals,
            thesis, catalysts, invalidation_conditions
     FROM recommendations
     WHERE session = ? AND created_at > ? AND discord_message_id IS NULL
     ORDER BY star_rating DESC`,
  )
    .bind(session, today)
    .all<RecommendationRow>();
```

### 7d — confirm GREEN

- [ ] Re-run `tests/discord/publisher.test.ts`. All tests pass (v2 thesis card, legacy card, existing color/component/skip/failure tests). Proceed.

### 7e — commit checkpoint

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && \
git add apps/worker/src/discord/publisher.ts \
        apps/worker/tests/discord/publisher.test.ts && \
git commit -m "feat: Discord 推薦卡改論點式並向下相容舊資料"
```

---

## Task 8 — full-suite regression gate + typecheck

**Sub-skill:** `superpowers:verification-before-completion`.

- [ ] From repo root, run the entire suite (every migration-dependent test re-applies 0011, so this catches any cross-file break — especially the changed `runSonnetAnalysis`/`runLlmPipeline` signatures consumed by `index.ts`/`onboarding.ts`):

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics" && pnpm test
```

- [ ] **Expected:** full suite green. If `index.ts` or `onboarding.ts` fail to compile, it is because `runLlmPipeline`'s signature is UNCHANGED (it is — only its internals changed), so they should need no edit. If any test that constructs an `AnalysisResult` literal elsewhere breaks (missing `thesis/catalysts/invalidation_conditions`), grep `rg -n "action: 'buy'" apps/worker/tests` and fix those fixtures to include the 3 required fields. Do not claim completion until this command succeeds with zero failures.

- [ ] Typecheck (if the worker exposes a `typecheck`/`tsc` script — verify with `cat apps/worker/package.json`):

```bash
cd "/Volumes/500G/Claude Code Projects/ZArchived/Stock analytics/apps/worker" && pnpm exec tsc --noEmit
```

- [ ] **Expected:** no type errors. If `tsc --noEmit` is not configured for this project (no `tsconfig` include for tests), rely on the vitest-pool-workers compile step in `pnpm test` as the type gate and note it.

## Acceptance criteria (from issue #27) — final checklist

- [ ] **AC1** prompt v2 含 persona + 基本面快照 + 新鮮度標示 — Tasks 1–2 (`buildSonnetPrompt`, `buildFundamentalsSnapshot`).
- [ ] **AC2** AnalysisResult v2 解析（action 含 reduce、3 必填欄、take_profit 恆 null）— Tasks 1, 4 (`AnalysisResult`, `parseAnalysisResult`, `runSonnetAnalysis`).
- [ ] **AC3** 停損 clamp（-10% 上限、預設 -7% 讀 KV）— Tasks 1, 3 (`clampStopLoss` + prompt guidance). See deviation note re: KV read location.
- [ ] **AC4** recommendations 新欄位寫入 + `sonnet_analyze_v2` 註冊 — Task 5.
- [ ] **AC5** Discord 推薦卡論點式 + 舊資料 render 不壞 — Task 7.
- [ ] Full suite green — Task 8.

## Notes / contract conformance

- **Contract alignment (context lines 32, 35; sibling slice-1 plan):** `AnalysisResult` v2 adds `thesis: string`, `catalysts: string[]`, `invalidation_conditions: string[]`; `action` adds `'reduce'`; `take_profit` always null — implemented exactly. `recommendations.thesis/catalysts/invalidation_conditions` columns and `hard_stop_loss_pct=-0.07` KV come from migration 0011 (slice 1, already planned) — this slice only reads/writes them.
- **No signature change to `runLlmPipeline`** — its 3 callers (`index.ts:39,66`, `onboarding.ts:34`) are untouched. `runSonnetAnalysis` and `buildSonnetPrompt` DO gain an 11th param (`fundamentalsSnapshot`), but both are called only inside `pipeline.ts` + tests, so the blast radius is contained.
- **LLM is DeepSeek-compat, not Anthropic.** Despite the slice name "Sonnet", the runtime model is `deepseek/deepseek-chat` via Cloudflare AI Gateway (verified `sonnet-analyze.ts:115`). The plan reuses the existing `globalThis.fetch` + `{ choices: [{ message: { content } }] }` mock idiom; it does NOT add an Anthropic SDK mock. (The slice/persona name is a product label, not the vendor.)

### Contract deviations (flagged)

1. **`hard_stop_loss_pct` KV is NOT read inside `clampStopLoss`.** The scope text says "default stop-loss guidance -7% (read `hard_stop_loss_pct` KV)" and "clamp to -10%". The -7% is **prompt guidance** (string `-7%` in the prompt, asserted by test) and the -10% clamp is a **fixed arithmetic floor** (`midpoint * 0.90`) in `clampStopLoss`. `clampStopLoss` is a pure function with no `env` and the existing test idiom calls it without DB access; threading a KV read into it would force every unit test to seed `replacement_policy` and make the pure function impure. **Decision:** keep the -7% as prompt-literal guidance and the -10% floor as a constant in `clampStopLoss`; the KV row `hard_stop_loss_pct=-0.07` is consumed by the position-review hard-stop (slice 7), where it is the operational source of truth. If the reviewer requires `clampStopLoss` to read the KV, the alternative is to pass a `defaultStopLossPct` number into `runSonnetAnalysis` (read once via `loadPolicyConfig`-style query in the pipeline) and interpolate it into the prompt instead of the literal `-7%` — call this out for a one-line follow-up if desired. **This is the only substantive deviation.**

2. **PER 3yr percentile is "self-relative"** (fraction of trailing-3y daily PER ≤ today's PER) rather than a precomputed percentile column. Matches spec wording 「PER 低於自身 3 年百分位」; no schema column exists for it, so it is computed at read time in `loadFundamentalsSnapshot`. No table change. (Tested only at the formatter level via `buildFundamentalsSnapshot`; the SQL aggregation is exercised by Task 5's integration test only insofar as data is present — with one valuation row the percentile is 1.0, which the integration test does not assert on, so no brittle coupling.)

3. **`buildSonnetPrompt`/`runSonnetAnalysis` gain a parameter** rather than reading fundamentals internally — keeps `buildSonnetPrompt` a pure, snapshot-string-in unit (consistent with how it already takes pre-formatted `technicalSummary`/`chipsSummary`). The DB read lives in `pipeline.ts:loadFundamentalsSnapshot`. No contract field affected.
