# v2.0 投資人決策框架（基本面層 + 投資人角色重塑）— SPEC

**Date**: 2026-06-12
**Status**: Approved design, /go input
**Supersedes (部分章節)**: `2026-05-01-revised-design.md` §1.A/§1.B 的選股與分析邏輯
**Companion**: `2026-04-10-tw-stock-assistant-design.md`、`2026-05-01-revised-design.md`

**前提澄清**：本 repo 非 fork（GitHub `isFork: false`），無 upstream 可 pull。

---

## Problem Statement

現有系統選股只看新聞熱度、社群聲量、技術面與籌碼訊號——完全沒有基本面。結果是：推薦清單裡混入「有話題但公司體質差」的標的，用戶無法信任「適合買」的判斷；且現行短中線格式（4 週強制出場 + 固定停利）會把基本面好的主升段部位提早剪掉。用戶要的是專業投資人的判斷方式：先確認公司值得擁有（基本價值面），再用新聞消息面決定進場時機，持有到論點失效為止。

## Solution

用戶看到的改變：

1. **Watchlist 換股建議**只會出現「通過基本面閘門」的公司（ROE、毛利率、月營收成長、估值合理），每檔附通過/未過原因摘要。
2. **每日推薦卡**從「entry/SL/TP 交易訊號」變成「投資論點卡」：投資論點 → 催化劑 → 買進區間 → 論點失效條件 → 硬停損。
3. **持倉警示**：持有部位的基本面變壞（營收轉負、毛利下滑、估值過熱）時收到 Discord「論點失效」警示卡，由用戶決定去留，系統不自動賣。
4. 不再有 4 週強制出場與固定停利；保留硬停損（-7%）防灾。

## User Stories

1. As a 投資人, I want 候選股先過基本面品質篩選（ROE > 10%、毛利率未連 2 季下滑、月營收 3 月均 YoY > 0）, so that 換股建議只含值得擁有的公司。
2. As a 投資人, I want 估值門檻（PER 低於自身 3 年百分位 60% 或殖利率高於 3 年均值，任一即可）, so that 不在過熱價位接刀。
3. As a 投資人, I want 通過閘門的候選依消息面催化劑強度排序（沿用現有 5 層 scoring 總分）, so that 「現在買」的時機判斷有依據。
4. As a 投資人, I want 每檔推薦附投資論點（thesis）、催化劑清單、買進區間、論點失效條件, so that 我知道為何買、何時該認錯。
5. As a 投資人, I want 推薦停止給固定停利價與 4 週持有上限, so that 基本面好的部位能持有到論點失效。
6. As a 投資人, I want 硬停損保留並放寬到 -7%（LLM 上限 -10%）, so that 波段操作有容錯又有底線。
7. As a 投資人, I want 持倉每日對照三條機器可查的失效規則（月營收 YoY 連 2 月轉負 / 毛利率連 2 季下滑 / PER > 自身 3 年 90 百分位）, so that 論點失效當天就知道。
8. As a 投資人, I want 失效警示只推 Discord 不自動賣, so that 最終決定權在我。
9. As a 投資人, I want 基本面資料缺失的候選標示「資料不足」而非「不合格」, so that 新上市/特殊產業不被誤判。
10. As a 投資人, I want 金融股豁免毛利率條件, so that 產業特性不同的公司不被錯殺。
11. As a 運維者, I want 閘門參數（ROE 門檻、PER 百分位等）存 DB KV 可調, so that 校準不改 code。
12. As a 運維者, I want `screen_enabled` 一鍵停用閘門回退舊行為, so that 閘門過嚴清空候選時可即時回退。
13. As a 運維者, I want 基本面只抓 watchlist + 當日 candidates（非全 universe），on-demand 補抓單次上限 60 次, so that FinMind quota 不爆。
14. As a 運維者, I want admin endpoint 分批 backfill 3 年 PER / 24 月營收 / 8 季財報（cursor 分頁）, so that 百分位計算有歷史基底且不撞 rate limit。
15. As a 運維者, I want `metrics_daily` 記錄 fetch 次數與閘門通過率, so that 過嚴/過鬆有數據可校準。
16. As a 投資人, I want LLM 分析輸入帶基本面快照與資料新鮮度標示（季報落後最多 45 天、月營收最多 10 天）, so that 分析不把舊資料當即時。
17. As a 投資人, I want 舊 recommendations（無新欄位）在 digest 照舊格式顯示不壞版, so that 歷史紀錄可讀。

## Modules

| Module | 職責（一句） | 公開介面（窄） | 新建/修改 |
|---|---|---|---|
| `ingest/fundamentals.ts` | 從 FinMind 抓月營收/財報/資產負債/估值寫入 D1 | `fetchMonthRevenue(token, symbol, start)` / `fetchFinancialStatements(...)` / `fetchBalanceSheet(...)` / `fetchValuation(...)` → rows | 新建 |
| `candidate/fundamental-screen.ts` | 對候選集合套品質+估值雙閘門，回 pass/fail + 原因 | `screenCandidates(db, symbols, policy) -> ScreenResult[]` | 新建 |
| `candidate/pipeline.ts` | 在 combine 後插入閘門：top 150 → 閘門 → top 50 | 既有 `runCandidatePipeline(env)` 簽名不變 | 修改 |
| `llm/sonnet-analyze.ts` + `llm/pipeline.ts` | 投資人 persona v2、輸入加基本面快照、輸出加 thesis/catalysts/invalidation | 既有函式簽名不變，`AnalysisResult` 加欄位 | 修改 |
| `crons/position-review.ts`（自 `runStopLossTakeProfit` 擴充） | 硬停損 + 三條失效規則檢查 + Discord 警示 | `runPositionReview(env)` | 修改 |
| `http/admin-backfill.ts` | 分批 backfill 基本面歷史（cursor 分頁） | `POST /admin/backfill-fundamentals {batch_size, cursor?}` | 新建 |
| `discord/candidate-digest.ts` / `discord/publisher.ts` | digest 顯示 fundamental_note；推薦卡改論點式 | 既有函式簽名不變 | 修改 |
| migration 0011 | 三新表 + candidates/recommendations/metrics_daily 欄位 + KV 預設值 | SQL migration | 新建 |

## Implementation Decisions

- **Schema**（migration 0011）：
  - 新表 `fundamentals_monthly`（PK symbol+month；revenue, revenue_yoy, revenue_mom）
  - 新表 `fundamentals_quarterly`（PK symbol+quarter；eps, gross_margin, operating_margin, net_income, equity, roe_ttm = 近 4 季 net_income 合計 / 最新季 equity）
  - 新表 `valuation_daily`（PK symbol+date；per, pbr, dividend_yield；index symbol+date DESC）
  - `candidates` 加 `fundamental_pass INTEGER DEFAULT 0`、`fundamental_note TEXT`
  - `recommendations` 加 `thesis TEXT`、`catalysts TEXT`(JSON array)、`invalidation_conditions TEXT`(JSON array)；`take_profit` 欄位保留但停止填寫（恆 null，向下相容）
  - `metrics_daily` 加 `fundamentals_fetch_count`、`screen_pass_count`、`screen_fail_count`、`screen_nodata_count`
  - `replacement_policy` KV 新 keys：`screen_roe_min=0.10`、`screen_gm_decline_quarters=2`、`screen_revenue_yoy_min=0.0`、`screen_per_percentile_max=0.60`、`screen_enabled=1`、`hard_stop_loss_pct=-0.07`
- **API contract**：`POST /admin/backfill-fundamentals`（ADMIN_BEARER_TOKEN 驗證）req `{batch_size: 20, cursor?: "<symbol>"}` → res `{processed: [...], next_cursor: string|null, errors: [...]}`。每批：PER 3 年日頻 + 月營收 24 月 + 季報 8 季。
- **架構決策 — 硬閘門而非加權合分**：基本面當 gate（先「值得買」）、現有 combiner 總分當催化劑排序（再「現在買」）。否決加權合分因兩面訊號互相稀釋、可解釋性差；符合既有「規則先於 LLM」原則。combiner 權重不動（rule 0.4/stat 0.2/llm 0.1/tech 0.2/liq 0.1），改取 top 150（原 50）給閘門過濾空間，通過者取 top 50 寫 candidates。
- **缺資料政策 fail-closed**：缺必要資料不過閘門、digest 標「資料不足」；金融股（依 `universe.industry`）豁免毛利率條件。
- **第三方/整合**：FinMind 既有 token，4 個 dataset：TaiwanStockMonthRevenue / TaiwanStockFinancialStatements / TaiwanStockBalanceSheet / TaiwanStockPER。沿用 `finmind.ts` client pattern + `ingest_jobs` logging。不加新 vendor。
- **安全/權限**：backfill endpoint 走既有 ADMIN_BEARER_TOKEN；無新 secret；LLM 輸出新欄位（thesis/catalysts/invalidation）入 DB 一律 prepared statement bind（沿用既有紀律）。
- **邊界/效能**：
  - 抓取範圍 = watchlist 100 + 當日 candidates，不抓全 universe（~2000）
  - 閘門 on-demand 補抓單次 run 上限 60 fetch，超過 fail-closed + 標示；抓到即寫 D1 次日命中快取
  - 新 cron 13:50 TPE（05:50 UTC 平日）：watchlist 估值日更；每月 1-10 號查新月營收；財報窗（5/15、8/14、11/14、3/31 前後 7 天）查季報
  - 資料新鮮度標示進 LLM prompt（季報落後 ≤45 天、月營收 ≤10 天）
  - D1 寫入沿用 `db.batch()`（≤100 statements/批）

## Testing Decisions

| Module | 要測? | 測什麼外部行為 | Prior art（既有同類測試） |
|---|---|---|---|
| migration 0011 | ✅ | 三新表存在、ALTER 欄位存在、KV 預設值就位 | `tests/migrations/0010_usage_loop_observability.test.ts` |
| `ingest/fundamentals.ts` | ✅ | mock FinMind response → 正確 rows 入庫；ROE(TTM)、YoY 計算正確；API 失敗寫 ingest_jobs | `tests/ingest/finmind.test.ts` |
| `candidate/fundamental-screen.ts` | ✅ | 品質/估值條件判定、fail-closed、金融股豁免、on-demand 60 cap、`screen_enabled=0` 回退、pass/fail note 內容 | `tests/candidate/rule-scorer.test.ts` |
| `candidate/pipeline.ts`（整合） | ✅ | top 150 → 閘門 → top 50 順序；candidates 寫入含 fundamental_pass/note | `tests/candidate/pipeline.test.ts` |
| `llm/sonnet-analyze.ts` v2 | ✅ | v2 JSON 解析、take_profit 恆 null、invalidation_conditions 為 array、基本面快照進 prompt | `tests/llm/sonnet-analyze.test.ts` |
| `crons/position-review.ts` | ✅ | 三條失效規則命中/未命中、警示卡產出、不自動賣、硬停損仍動作 | `tests/discord/paper-trading.test.ts` |
| `http/admin-backfill.ts` | ✅ | bearer 驗證、cursor 分頁、單批失敗回 errors 不中斷 | `tests/migrations/apply-migrations.ts` 周邊 admin 測試 |
| `discord/candidate-digest.ts` | ✅ | fundamental_note 顯示、舊資料 null 容錯不壞版 | `tests/discord/candidate-digest.test.ts` |

## Vertical Slices

### Slice 1 — Migration 0011：基本面 schema + KV 參數
- **Type**: AFK
- **Blocked by**: None
- **User stories**: #11, #12
- **Acceptance criteria**:
  - [ ] `pnpm test` migration 測試通過：`fundamentals_monthly` / `fundamentals_quarterly` / `valuation_daily` 三表存在且 PK/index 正確
  - [ ] `candidates`、`recommendations`、`metrics_daily` 新欄位存在
  - [ ] `replacement_policy` 含 6 個新 key 與預設值
  - [ ] 既有全部測試不壞

### Slice 2 — FinMind 基本面 fetchers
- **Type**: AFK
- **Blocked by**: Slice 1
- **User stories**: #13, #16
- **Acceptance criteria**:
  - [ ] 4 個 fetcher 對 mock response 正確解析入庫（月營收含 YoY、季報含毛利率、資產負債含 equity、估值含 per/pbr/yield）
  - [ ] `roe_ttm` = 近 4 季 net_income 合計 / 最新季 equity，測試驗證計算
  - [ ] API 錯誤寫 `ingest_jobs`，不 throw 中斷上游
  - [ ] 沿用既有 FinMind client（同 token、同 retry pattern）

### Slice 3 — Admin backfill endpoint
- **Type**: AFK
- **Blocked by**: Slice 2
- **User stories**: #14
- **Acceptance criteria**:
  - [ ] `POST /admin/backfill-fundamentals` 無/錯 bearer → 401
  - [ ] `{batch_size:20}` 處理前 20 支 watchlist symbol，回 `next_cursor`
  - [ ] 帶 cursor 續跑下一批，最後一批回 `next_cursor: null`
  - [ ] 單 symbol 失敗入 `errors` array，不中斷整批

### Slice 4 — 13:50 fundamentals 刷新 cron
- **Type**: AFK
- **Blocked by**: Slice 2
- **User stories**: #13, #15
- **Acceptance criteria**:
  - [ ] wrangler.toml 新增 `50 5 * * 1-5` trigger 並接 handler
  - [ ] watchlist 全員當日 `valuation_daily` 寫入
  - [ ] 每月 1-10 號路徑會查缺的新月份營收；財報窗路徑會查新季報（測試用時間 mock 驗證兩分支）
  - [ ] `metrics_daily.fundamentals_fetch_count` 累計正確

### Slice 5 — 基本面閘門 + candidate pipeline 整合
- **Type**: AFK
- **Blocked by**: Slice 4
- **User stories**: #1, #2, #3, #9, #10, #12, #15
- **Acceptance criteria**:
  - [ ] 品質三條件全過 + 估值任一過 → pass；任一品質不過 → fail 並寫原因到 `fundamental_note`
  - [ ] 缺資料 → fail-closed，note 標「資料不足」；金融股跳過毛利率條件
  - [ ] pipeline 順序：combine top 150 → 閘門 → 通過者 top 50 寫 candidates（含 fundamental_pass/note）
  - [ ] on-demand 補抓超過 60 次 → 之後的 symbol fail-closed
  - [ ] `screen_enabled=0` → 閘門 bypass，行為與現行一致
  - [ ] `metrics_daily` screen_pass/fail/nodata 計數正確
  - [ ] candidate digest 顯示 fundamental_note

### Slice 6 — Sonnet 投資人 persona v2 + 論點卡
- **Type**: AFK
- **Blocked by**: Slice 4
- **User stories**: #4, #5, #6, #16, #17
- **Acceptance criteria**:
  - [ ] prompt v2（`prompt_versions: sonnet_analyze_v2`）：投資人 persona + 基本面快照區塊 + 資料新鮮度標示
  - [ ] `AnalysisResult` v2：action 含 reduce、thesis/catalysts/invalidation_conditions 必填、take_profit 恆 null
  - [ ] 停損約束：預設 -7%、LLM 不可超過 -10%（prompt 內 + parse 後 clamp 驗證）
  - [ ] recommendations 寫入新欄位；Discord 推薦卡改論點式（論點→催化劑→買進區間→失效條件→停損）
  - [ ] 舊 recommendations（新欄位 null）digest render 不壞

### Slice 7 — 持倉論點監控
- **Type**: AFK
- **Blocked by**: Slice 6
- **User stories**: #7, #8
- **Acceptance criteria**:
  - [ ] 14:45 cron 擴充：硬停損邏輯不變（含 paper 用戶自設 SL/TP）
  - [ ] 三條失效規則機器檢查：月營收 YoY 連 2 月轉負 / 毛利率連 2 季下滑 / PER > 自身 3 年 90 百分位
  - [ ] 命中 → Discord 警示卡（命中條件 + 原 thesis），不產生任何賣出交易
  - [ ] 警示寫 `decision_log`

## Out of Scope

- ingest cluster / entity resolve / summarize 流程改動
- 23 訊號引擎本身（總分作催化劑排序沿用）
- combiner 權重調整
- NL router（`/ask`）、paper trading 交易機制、Discord 互動框架改動
- 券商 API、新資料 vendor、盤中即時監控（維持 2026-05-01 spec 決議）
- 全 universe 基本面覆蓋（只做 watchlist + candidates）
- 自動賣出（失效警示僅通知）

## Further Notes

- **風險與緩解**：
  - 季報延遲 45 天、月營收 10 號公布 → 新鮮度標示進 prompt（#16）
  - 閘門過嚴 → pass rate 監控 + `screen_enabled` 回退 + top 150 放寬池
  - PER 3 年 backfill 量大 → admin endpoint 分批 cursor（#14）
  - invalidation 條件 LLM 寫成不可機器檢查 → position review 只查三條硬規則，LLM 自由條件僅顯示用
- **Rollout 順序**：(0) `wrangler deployments list` 確認 worker 存活（repo 在 ZArchived，部署狀態未知）→ (1) migration → (2) backfill watchlist 100 支（5 批）→ (3) 閘門上線觀察 1 週 pass rate → (4) 切 v2 prompt + 論點卡 + position review → (5) 2 週後校準 KV 參數。
- **Deploy 注意**：Cloudflare Workers（`npx wrangler deploy`）；測試 runner 為 vitest pool-workers（repo 路徑含中文曾踩 URI-encode bug，現路徑含空格但已運作中）。
- 原 v1 spec 的「最大持有 4 週 + 停損 -5%」約束由本 spec 作廢（決策 #4）。
