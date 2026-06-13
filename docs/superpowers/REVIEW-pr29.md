# PR #29 Review — v2 投資人決策框架

**Reviewed**: 2026-06-13 · 6 維度 × 對抗式 verify（37 agents）· base origin/main...HEAD（60 commits, 13 src + 11 test files）

## Verdict

可合併（修完 1 個 High resilience 建議後）。核心邏輯與 spec 一致，無 security/data-loss 阻斷。

## Spec conformance — 全 PASS（對抗式確認）

- Sonnet v2 persona + thesis/catalysts/invalidation 輸出 + take_profit 恆 null + 停損 -10% clamp ✓
- Migration 0011（3 表 + ALTER + 6 KV）+ 0012（decision_log rebuild，欄位一致 explicit 複製）✓
- 閘門：品質 AND（ROE/毛利/YoY）+ 估值 OR（PER 百分位/殖利率）+ fail-closed + 金融豁免 ✓
- screen_enabled=0 真 legacy bypass ✓ · top150→screen→top50 ✓ · combiner 權重未動 ✓
- 持倉監控 3 規則 alert-only（無賣出）+ 7 日去重 + decision_log ✓
- 抓取 scope watchlist+candidates、on-demand cap 60、backfill cursor ✓

## 確認真實問題（actionable）

### 🔴 High — resilience
**candidate/pipeline.ts `screenCandidates()` 無 try-catch**：閘門內 DB 查詢（planFetches/loadContext）若 D1 暫時失敗 throw → `runCandidatePipeline` 整個 abort → 當日零 candidate 寫入（資料缺漏，非僅降級）。
→ Fix：try-catch 包 screenCandidates，失敗則降級為未篩 top-50（screenPolicy.enabled=false 路徑）。

### 🟡 Medium — resilience（cron 逐項隔離）
1. **index.ts LLM cron loop（pre/post market）**：`runLlmPipeline` 逐 symbol 無 try-catch；某 symbol 的 Sonnet 回傳缺 thesis/catalysts/invalidation → `parseAnalysisResult` throw → 當日剩餘 symbol 全跳過。
2. **stop-loss-take-profit.ts `sendInvalidationAlert`**：Discord webhook 非 200 即 throw → 中斷 symbol 迴圈 → 剩餘標的警示 + decision_log 漏寫。
→ Fix：兩處逐 symbol try-catch，log + skip，不中斷整批。

### 🟡 Medium — security（LLM 輸出渲染）
**discord/publisher.ts**：thesis/catalysts/invalidation 以 Discord markdown 直渲染未跳脫 → `[text](url)` 成可點連結、RTL override（U+202E）視覺偽裝；thesis 僅 UI 截斷無輸入長度上限。屬 prompt-injection/jailbreak 面（自有 LLM，非使用者輸入），故 medium。
→ Fix：parseAnalysisResult 加 thesis ≤500 / catalyst item ≤100 長度上限；渲染前過濾 `[]()` markdown link 語法 + 控制字元（U+202E 等）。

### 🟡 Test hardening（fundamental-screen.test.ts）
- dividend_yield 格式契約未斷言（FinMind 回百分比數 2.1 非小數 0.021；mock 曾掩蓋 100x bug，已修但無契約測試守）
- revenue YoY [0,0,0] 剛好等於 threshold 0.0 邊界未測（strict `>` → 應 fail）
- 弱斷言 `toContain('YoY')` 不驗算出值
- PER 百分位只驗 pass/fail 不驗 perFraction 中間值
- exactly-2-months fail-closed 邊界未測（loop 1→3 跳過 2）
→ Fix：補上述邊界 + 契約測試。

### 🟢 Low（已 backlog）
admin auth `===` 非 timing-safe（CF Workers 網路延遲掩蓋，內部端點，實務風險低）。

## 駁回的 false positive（9）

haiku-cleanse LIKE「SQL injection」（實為 `.bind()` 參數）、db.batch 未 chunk（已 cap 50 < 100）、publisher parseJsonArray（已 try-catch 守）、onDemand fetch 未 try-catch（fetchers 已回 FetchResult 不 throw）、two-stage 順序、position rules（皆正確，僅 reviewer line 號造假）、freshness note 硬編（per-spec）、backfill CSRF（bearer 不適用）。

**Reviewer 注記**：多個 reviewer 引用超出檔案行數的造假 line 號；verifier 已用真實行號確認邏輯。問題實質成立，但勿信報告中的精確行號。

---

## Update 2026-06-13 — findings 全修復



5 類 actionable findings 全修（commits 8fc640b/b007139/95cddb7/564abee/5cb9cd2），TDD + 對抗式 verify 全過，587 tests 綠。PR 乾淨可合併。
