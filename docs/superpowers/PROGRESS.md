# Phase 1 Execution Progress

**Last updated**: 2026-04-10 (mid-session, before repo move)

## Where we are

Working through `docs/superpowers/plans/2026-04-10-phase1-data-collection.md` using **Subagent-Driven Development** (CC general-purpose subagent as implementer + Codex for spec review + Gemini for code quality review).

### Completed
- ✅ **Task 1** — Monorepo bootstrap (commit `e7831ac`)
- ✅ **Task 2** — Worker skeleton + wrangler.toml (commit `6d32130`)
- ✅ **Task 3** — D1 provisioning + schema migration (commit `3466846`). 13 tables created, local + remote.
  - Codex P1 review comment「committed database_id 破壞 portability」→ **已決定不修**，因為 spec §1 純個人自用 + spec §12 不做 multi-env，YAGNI。
- 🟡 **Task 4** — HMAC auth lib (commit `badc6c7`). 4 tests passing. **BUT**：
  - 發現 `@cloudflare/vitest-pool-workers` 在非 ASCII 路徑下壞（URI-encode bug）
  - Subagent 用 Node pool vitest 當 workaround 跑過 4 個 HMAC 測試
  - 已決定搬 repo 到 `/Users/acejou/Documents/stock-analytics/`（去掉中文「cc專案」）
  - 搬完後需修回 `vitest.config.ts` 用 `defineWorkersConfig`

## Active blocker → resolved by repo move

User 即將執行：
```bash
mv "/Users/acejou/Documents/cc專案/Stock analytics" /Users/acejou/Documents/stock-analytics
```

Session 重開後的第一步：

1. **驗證 git 歷史完整**：`cd /Users/acejou/Documents/stock-analytics && git log --oneline` 應看到：
   - `badc6c7 feat(lib): HMAC-SHA256 webhook signature verifier with tests`
   - `3466846 feat(db): D1 schema migration with 13 tables`
   - `6d32130 feat(worker): minimal Workers skeleton + wrangler config`
   - `e7831ac chore: monorepo bootstrap`
   - 和更早的 plan/spec commits

2. **修復 vitest.config.ts**（Task 4 後處理）：
   ```ts
   // apps/worker/vitest.config.ts 應改回：
   import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

   export default defineWorkersConfig({
     test: {
       poolOptions: {
         workers: {
           wrangler: { configPath: './wrangler.toml' },
           miniflare: {
             compatibilityFlags: ['nodejs_compat'],
           },
         },
       },
     },
   });
   ```

3. **檢查 `@cloudflare/vitest-pool-workers` 版本**：Task 4 subagent 把它升到 `~0.12.0` 當作 debugging 嘗試。搬完後先用這個版本測試，跑得動就保留，跑不動再降回 plan 指定的 `^0.5.0`。

4. **跑 `pnpm test`** 確認 4 個 HMAC 測試在 Workers runtime (pool-workers) 下通過。

5. **Commit 修正**：`fix(test): restore vitest-pool-workers after repo path fix`

6. **繼續 Task 5**（Plan 文件 Task 5 — D1 Client Helpers + Job Logger）。Plan 路徑：`docs/superpowers/plans/2026-04-10-phase1-data-collection.md`

## Pilot Batch 1 剩餘 tasks

- Task 5 — D1 client helpers + job logger (TDD)
- 之後才進 Batch 2（Task 6-12）

## Execution Strategy Reminder

- **Implementer**: CC Task tool general-purpose subagent
- **Spec reviewer**: Codex via `bash ~/.claude/skills/codex-agent/scripts/codex-run.sh -r --base HEAD~1 -d <dir> -o <out>`
- **Code quality reviewer**: Gemini via `gemini-rotate --approval-mode plan < prompt.txt`
- **Per CLAUDE.md**: Opus 不寫產品代碼，全部 dispatch
- **Pilot 策略**：Batch 1 (Task 1-5) 先驗證 pipeline，OK 才跑後續批次
- **跳過 review 的時機**：純 config 任務 (Task 1, 2, 15, 18) 可跳；有實質邏輯的一律跑至少 Codex review

## Decisions Made (為避免重新辯論)

1. **純個人自用**（非多用戶、非對外服務）→ 合規、架構、安全全部大幅簡化
2. **資料源**：PTT+Threads+Dcard+CMoney（社群）/ FinMind+twstock（台股價+籌碼）/ Finnhub+AlphaVantage+RSS（美股新聞）
3. **決策邏輯**：規則引擎先跑 → 觸發訊號才丟 LLM（省成本 + 可解釋）
4. **推送**：盤前 08:30 + 盤後 14:30（爬蟲 06:00 + 每 2h）
5. **Discord**：B 格式（每檔 embed 含訊號細節 + 原始連結 + buttons）
6. **回饋**：C (emoji + 自動模擬績效)
7. **模擬**：雙倉（auto benchmark + manual），100 萬起始
8. **部署**：Cloudflare Workers Pro（已付費）+ D1 + Queues
9. **爬蟲拆分**：API 類在 Workers、JS-heavy (Threads/Dcard/CMoney) 在 GitHub Actions + Playwright，POST webhook (HMAC 驗證)
10. **Weight learning 半自動**：貝氏更新 + 硬上下界 + 人工核可（避免小樣本 overfit）
11. **LLM 兩階段**：Haiku 清洗 → Sonnet 分析（省 token + 降幻覺）
12. **凌晨 06:00 預先爬 API 來源**：避開 FinMind 08:30 瞬間 rate limit
13. **操作風格**：混合（短中線），最大持有 4 週，停損 -5%（LLM 不可放寬超過 -7%）
