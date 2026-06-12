# v2.0 投資人決策框架設計（基本面層 + 投資人角色重塑）

**Date**: 2026-06-12
**Status**: Approved design, pending implementation plan
**Supersedes (部分章節)**: `2026-05-01-revised-design.md` §1.A/§1.B 的選股與分析邏輯
**Companion**: `2026-04-10-tw-stock-assistant-design.md`、`2026-05-01-revised-design.md`

---

## 0. 摘要與已裁決決策

把現有「新聞/社群/技術面」驅動的選股流程，重塑為專業投資人決策框架：**基本面定價值、消息面定時機**。

| # | 決策 | 裁決 |
|---|------|------|
| 1 | Refactor 範圍 | 保留現有 ingest/Discord 架構，新增基本面層 + 重塑 LLM 角色（不砍掉重練） |
| 2 | 決策框架 | 兩階段：基本面硬閘門篩「值得買」，消息面催化劑決定「現在買」 |
| 3 | 價值篩選標準 | 品質成長（ROE、毛利率、月營收 YoY）+ 估值門檻（PER 自身歷史百分位 / 殖利率），參數化存 DB |
| 4 | 操作風格 | 短中線（4 週上限 + TP）改為波段持有，論點失效才出場，保留硬停損（-5% → -7%） |
| 5 | 基本面資料源 | FinMind（已整合、同 token），不加新 vendor |

**前提澄清**：本 repo 非 fork（GitHub `isFork: false`），無 upstream 可 pull；local main 與 origin/main 同步。

---

## 1. 基本面資料層

### 1.1 新增 D1 表（migration 0011）

```sql
CREATE TABLE fundamentals_monthly (
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  month TEXT NOT NULL,                  -- 'YYYY-MM'
  revenue REAL NOT NULL,                -- 千元
  revenue_yoy REAL,                     -- 同月年增率（FinMind 提供或自算）
  revenue_mom REAL,
  fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, month)
);

CREATE TABLE fundamentals_quarterly (
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  quarter TEXT NOT NULL,                -- 'YYYY-Q1'
  eps REAL,
  gross_margin REAL,                    -- 毛利率
  operating_margin REAL,
  net_income REAL,
  equity REAL,                          -- 股東權益（BalanceSheet）
  roe_ttm REAL,                         -- 近 4 季 net_income 合計 / 最新季 equity
  fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, quarter)
);

CREATE TABLE valuation_daily (
  symbol TEXT NOT NULL REFERENCES universe(symbol),
  date DATE NOT NULL,
  per REAL,
  pbr REAL,
  dividend_yield REAL,
  fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (symbol, date)
);
CREATE INDEX idx_valuation_symbol_date ON valuation_daily(symbol, date DESC);
```

### 1.2 Ingest 模組：`apps/worker/src/ingest/fundamentals.ts`

| 函式 | FinMind dataset | 內容 |
|------|----------------|------|
| `fetchMonthRevenue` | TaiwanStockMonthRevenue | 月營收 + YoY |
| `fetchFinancialStatements` | TaiwanStockFinancialStatements | EPS、毛利率、營益率、稅後淨利 |
| `fetchBalanceSheet` | TaiwanStockBalanceSheet | 股東權益（算 ROE 用） |
| `fetchValuation` | TaiwanStockPER | PER / PBR / 殖利率（日頻） |

沿用 `finmind.ts` 既有 client pattern（同 token、同錯誤處理、同 `ingest_jobs` logging）。

### 1.3 抓取範圍與頻率（quota 控制）

**不抓全 universe（~2000 支）**，只抓兩個集合：
- **Watchlist（100 支）**：排程刷新
- **當日 candidates**：閘門執行時 on-demand 補抓（見 §2.3）

| Cron（TPE） | 動作 |
|-------------|------|
| 13:50 平日（05:50 UTC，新 cron） | watchlist 全員 `valuation_daily` 當日值；每月 1-10 號加查 `fundamentals_monthly` 新月份；財報公布窗（5/15、8/14、11/14、3/31 前後 7 天）加查 `fundamentals_quarterly` |

### 1.4 一次性 backfill

閘門的 PER 百分位需 3 年歷史。新增 admin endpoint：

```
POST /admin/backfill-fundamentals  (ADMIN_BEARER_TOKEN)
body: { batch_size: 20, cursor?: "<symbol>" }
```

- 每批 20 支：PER 3 年日頻（~750 rows/支）+ 月營收 24 個月 + 季報 8 季
- 回傳 next cursor，重複呼叫到完。watchlist 100 支 ≈ 5 批
- FinMind rate limit（free 300 req/hr）內安全；單批失敗記 `ingest_jobs` 可重跑

---

## 2. 兩階段決策框架（Pipeline B 改造）

### 2.1 新流程

```
13:35 ingest pipeline（不動）：cluster + entity resolve + summarize
14:00 candidate scoring：
  5 層 scoring → combineScores()（權重不動：rule 0.4/stat 0.2/llm 0.1/tech 0.2/liq 0.1）
  → 取 top 150（原 top 50，放寬給閘門過濾空間）
  → ★ 新增：基本面硬閘門 fundamental-screen.ts
  → 通過者取 top 50 寫 candidates 表（catalyst 分數排序 = 「消息面觸發」強度）
  → replacement 建議（機制不動）
```

設計意涵：combiner 總分本質是「消息面 + 籌碼 + 技術」催化劑強度——閘門先確保「值得買」，催化劑分數只在通過者之間排「現在買」的優先序。符合規則先於 LLM 原則。

### 2.2 閘門邏輯：`apps/worker/src/candidate/fundamental-screen.ts`

**品質條件（全過）**：
1. `roe_ttm` > `screen_roe_min`（預設 0.10）
2. 毛利率未連續 `screen_gm_decline_quarters`（預設 2）季下滑
3. 月營收近 3 月平均 YoY > `screen_revenue_yoy_min`（預設 0）

**估值條件（任一過）**：
4. 當前 PER < 自身 3 年 PER 的 `screen_per_percentile_max`（預設 0.60）百分位
5. 當前殖利率 > 自身 3 年殖利率均值

**缺資料政策**：fail-closed——缺任一必要資料（如新上市、金融股無毛利率）→ 不過閘門，digest 標示「資料不足」而非「不合格」。金融股豁免毛利率條件（`universe.industry` 判斷），其餘條件照跑。

**參數全存 `replacement_policy` KV**（新 keys）：

| Key | Default |
|-----|---------|
| `screen_roe_min` | 0.10 |
| `screen_gm_decline_quarters` | 2 |
| `screen_revenue_yoy_min` | 0.0 |
| `screen_per_percentile_max` | 0.60 |
| `screen_enabled` | 1（可一鍵停用回退舊行為） |

### 2.3 On-demand 補抓

閘門執行時，candidate symbol 若缺當日 `valuation_daily` 或最新季/月資料 → 即時補抓，單次 run 上限 60 次 fetch（超過者 fail-closed + 標示）。抓到即寫 D1，次日起命中快取。

### 2.4 candidates 表 migration（0011 內）

```sql
ALTER TABLE candidates ADD COLUMN fundamental_pass INTEGER NOT NULL DEFAULT 0;
ALTER TABLE candidates ADD COLUMN fundamental_note TEXT;  -- 通過/未過原因摘要，digest 顯示用
```

---

## 3. 投資人角色重塑（Pipeline A 改造）

### 3.1 Sonnet 分析 prompt v2（`prompt_versions: sonnet_analyze_v2`）

Persona 從「專業台股分析師」改為：

> 你是專業投資人，以基本面判斷公司價值、以新聞與消息面判斷進場時機。先問「這家公司值得擁有嗎」，再問「現在是好價格、好時機嗎」。

Input 新增基本面快照區塊（從三張新表組）：
- 近 4 季 EPS、毛利率走勢、ROE(TTM)
- 月營收近 3 月 YoY
- 當前 PER 與 3 年百分位、PBR、殖利率 vs 歷史均值
- **資料新鮮度標示**（季報落後最多 45 天、月營收落後最多 10 天——prompt 內明示，防 LLM 誤當即時資料）

### 3.2 Output schema v2（`AnalysisResult`）

| 欄位 | 變更 |
|------|------|
| `action` | `buy / watch / hold / reduce / sell`（新增 reduce） |
| `star_rating` | 保留欄位，語意改為 conviction（信念強度 1-5） |
| `entry_low` / `entry_high` | 語意改為買進區間（buy zone） |
| `take_profit` | **停止填寫**（欄位保留向下相容，恆 null） |
| `stop_loss` | 保留，硬停損 |
| `thesis` | **新增**：投資論點（1-2 句） |
| `catalysts` | **新增**：JSON array，催化劑清單 |
| `invalidation_conditions` | **新增**：JSON array，論點失效條件（可機器檢查的寫法，如「月營收 YoY 連 2 月轉負」） |
| `operation` | 保留：波段操作備註 |
| `risks` | 保留 |

### 3.3 recommendations 表 migration（0011 內）

```sql
ALTER TABLE recommendations ADD COLUMN thesis TEXT;
ALTER TABLE recommendations ADD COLUMN catalysts TEXT;                 -- JSON array
ALTER TABLE recommendations ADD COLUMN invalidation_conditions TEXT;   -- JSON array
```

### 3.4 操作風格參數

- 取消 4 週最大持有上限（原設計文件之約束作廢）
- 硬停損預設 -5% → **-7%**，新 KV key `hard_stop_loss_pct = -0.07`（波段容錯）
- LLM 不可放寬停損超過 -10%（原 -7% 上限同步放寬，prompt 內約束）

### 3.5 Discord digest 格式

推薦卡改投資論點式：`論點 → 催化劑 → 買進區間 → 失效條件 → 停損`，conviction 星級保留。免責 footer 不動。

---

## 4. 持倉論點監控（新）

擴充現有 14:45 TPE 停損檢查 cron（`runStopLossTakeProfit`）為 **position review**：

1. **硬停損**：現有邏輯不動（paper positions 用戶自設 SL/TP 也不動）
2. **論點失效檢查**（新，對 paper_positions + watchlist 內有 active recommendation 者）：
   - 月營收 YoY 連 2 月轉負
   - 毛利率連 2 季下滑
   - 當前 PER > 自身 3 年 90 百分位（估值過熱）
3. 命中 → 推 Discord「論點失效警示卡」（標示命中條件 + 原 thesis），**不自動賣**，用戶自行決定
4. 警示寫 `decision_log`（audit trail 沿用）

---

## 5. 不動的部分（明確排除）

- ingest cluster / entity resolve / summarize 流程
- 23 訊號引擎（簽號本身不動，total score 作為催化劑排序沿用）
- NL router（`/ask`）、paper trading 交易機制、Discord 互動框架（deferred pattern、button handler）
- combiner 權重（rule 0.4 / stat 0.2 / llm 0.1 / tech 0.2 / liq 0.1）
- 不接券商 API、不加新資料 vendor、不做盤中即時監控（維持 2026-05-01 spec 決議）

---

## 6. 可觀測性

`metrics_daily` 新增欄位（migration 0011 內）：
- `fundamentals_fetch_count`：當日 FinMind 基本面 API 呼叫數（quota 監控）
- `screen_pass_count` / `screen_fail_count` / `screen_nodata_count`：閘門通過率（過嚴/過鬆校準依據）

---

## 7. 風險

| 風險 | 影響 | 緩解 |
|------|------|------|
| 季報延遲 45 天、月營收 10 號前公布 | LLM 誤當即時資料 | §3.1 資料新鮮度標示進 prompt |
| PER 3 年 backfill 量大 | 一次跑爆 rate limit / 30s CPU | §1.4 admin endpoint 分批 + cursor |
| 閘門過嚴 → candidates 歸零 | watchlist 永不換血 | §6 pass rate 監控 + `screen_enabled` 一鍵回退 + top 150 放寬池 |
| 金融股/特殊產業欄位缺失 | 永遠 fail-closed 被排除 | §2.2 產業豁免規則（金融股免毛利率） |
| invalidation 條件 LLM 寫成不可檢查的文字 | 監控落空 | prompt 給固定條件模板 + position review 只機器檢查 §4.2 三條硬規則，LLM 自由條件僅顯示用 |
| Worker 部署狀態未知（repo 在 ZArchived） | 改完推不上去 | rollout 第 0 步先 `wrangler deployments list` 驗證 |
| 舊 recommendations 無新欄位 | digest render 壞 | render 對 null 容錯，舊資料照舊格式顯示 |

---

## 8. Rollout

0. `wrangler deployments list` 確認 worker 存活；不在則先 redeploy 現版
1. migration 0011（三新表 + candidates/recommendations/metrics_daily 欄位 + KV 新 keys）
2. 部署 `ingest/fundamentals.ts` + admin backfill endpoint → 分批 backfill watchlist 100 支
3. 部署 13:50 fundamentals cron + 閘門（`screen_enabled=1`）→ 觀察 1 週 pass rate
4. 切 `sonnet_analyze_v2` prompt + digest 新格式 + position review
5. 觀察 2 週：pass rate、conviction 分布、論點失效警示頻率 → 校準 KV 參數

---

## 9. Testing（TDD，vitest pool-workers）

| 測試檔 | 覆蓋 |
|--------|------|
| `tests/migrations/0011_fundamentals_schema.test.ts` | 三新表 + ALTER 欄位 |
| `tests/ingest/fundamentals.test.ts` | 4 個 fetcher（mock FinMind response）+ ROE 計算 + YoY 計算 |
| `tests/candidate/fundamental-screen.test.ts` | 品質/估值條件、fail-closed、金融股豁免、on-demand cap、`screen_enabled=0` 回退 |
| `tests/llm/sonnet-analyze.test.ts`（擴充） | v2 schema 解析、take_profit 恆 null、invalidation_conditions 結構 |
| `tests/crons/position-review.test.ts` | 三條失效規則命中/未命中、警示卡產出、不自動賣 |
| `tests/discord/candidate-digest.test.ts`（擴充） | fundamental_note 顯示、null 容錯 |
