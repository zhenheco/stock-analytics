import type { Env } from '../env';
import { combineScores } from './combiner';
import { computeLlmScores } from './llm-scorer';
import { applyReplacementPolicy, loadPolicyConfig, type WatchlistEntry } from './replacement';
import { computeRuleScores } from './rule-scorer';
import { computeStatScores } from './stat-scorer';
import {
  computeLiquidityScores,
  computeTechScores,
} from './tech-liquidity-scorer';
import {
  loadScreenPolicy,
  screenCandidates,
  type ScreenResult,
} from './fundamental-screen';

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

export async function runCandidatePipeline(
  env: Env,
): Promise<CandidatePipelineResult> {
  const runDate = todayTpe();
  const db = env.DB;

  const [rule, stat, llm, tech, liquidity] = await Promise.all([
    computeRuleScores(db, { windowHours: 48 }),
    computeStatScores(db),
    computeLlmScores(db, { windowHours: 48 }),
    computeTechScores(db),
    computeLiquidityScores(db),
  ]);

  const scored = combineScores(rule, stat, llm, tech, liquidity);
  const screenPolicy = await loadScreenPolicy(db);
  let topCandidates: typeof scored;
  const screenBySymbol = new Map<string, ScreenResult>();
  let screenPass = 0;
  let screenFail = 0;
  let screenNodata = 0;
  let screeningApplied = false;

  if (screenPolicy.enabled) {
    const top150 = scored.slice(0, 150);
    try {
      const screenResults = await screenCandidates(
        env,
        top150.map((candidate) => candidate.symbol),
        screenPolicy,
      );
      screeningApplied = true;
      for (const result of screenResults) {
        screenBySymbol.set(result.symbol, result);
        if (result.nodata) {
          screenNodata += 1;
        } else if (result.pass) {
          screenPass += 1;
        } else {
          screenFail += 1;
        }
      }
      const passedSymbols = new Set(
        screenResults.filter((result) => result.pass).map((result) => result.symbol),
      );
      topCandidates = top150
        .filter((candidate) => passedSymbols.has(candidate.symbol))
        .slice(0, 50);
    } catch (err) {
      console.error('[candidate-pipeline] screening failed, degrading to unscreened', err);
      topCandidates = scored.slice(0, 50);
    }
  } else {
    topCandidates = scored.slice(0, 50);
  }

  if (topCandidates.length > 0) {
    await db.batch(
      topCandidates.map((candidate) => db
        .prepare(
          `INSERT INTO candidates (
             symbol,
             run_date,
             total_score,
             rule_score,
             stat_score,
             llm_score,
             technical_score,
             liquidity_score,
             top_clusters,
             top_factors,
             confidence,
             theme_tag,
             fundamental_pass,
             fundamental_note,
             is_new_today,
             status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending')
           ON CONFLICT(symbol, run_date) DO UPDATE SET
             total_score = excluded.total_score,
             rule_score = excluded.rule_score,
             stat_score = excluded.stat_score,
             llm_score = excluded.llm_score,
             technical_score = excluded.technical_score,
             liquidity_score = excluded.liquidity_score,
             top_clusters = excluded.top_clusters,
             top_factors = excluded.top_factors,
             confidence = excluded.confidence,
             theme_tag = excluded.theme_tag,
             fundamental_pass = excluded.fundamental_pass,
             fundamental_note = excluded.fundamental_note,
             is_new_today = excluded.is_new_today,
             status = excluded.status,
             decided_at = NULL`,
        )
        .bind(
          candidate.symbol,
          runDate,
          candidate.totalScore,
          candidate.ruleScore,
          candidate.statScore,
          candidate.llmScore,
          candidate.technicalScore,
          candidate.liquidityScore,
          JSON.stringify(candidate.topClusters),
          JSON.stringify(candidate.topFactors),
          Math.min(candidate.totalScore / 10, 1),
          candidate.themeTag,
          screeningApplied && screenBySymbol.get(candidate.symbol)?.pass ? 1 : 0,
          screeningApplied ? (screenBySymbol.get(candidate.symbol)?.note ?? null) : null,
        )),
    );
  }

  if (screeningApplied) {
    await db
      .prepare(
        `INSERT INTO metrics_daily (
           date,
           screen_pass_count,
           screen_fail_count,
           screen_nodata_count
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET
           screen_pass_count = screen_pass_count + excluded.screen_pass_count,
           screen_fail_count = screen_fail_count + excluded.screen_fail_count,
           screen_nodata_count = screen_nodata_count + excluded.screen_nodata_count`,
      )
      .bind(runDate, screenPass, screenFail, screenNodata)
      .run();
  }

  const watchlist = await db
    .prepare(
      `SELECT
         symbol,
         is_pinned AS isPinned,
         confidence,
         last_evidence_at AS lastEvidenceAt,
         theme_tag AS themeTag
       FROM watchlist`,
    )
    .all<WatchlistEntry>();
  const policy = await loadPolicyConfig(db);
  const replacement = applyReplacementPolicy(watchlist.results, scored, policy);

  return {
    candidatesScored: scored.length,
    candidatesWritten: topCandidates.length,
    addSuggested: replacement.addList.length,
    removeSuggested: replacement.removeList.length,
  };
}
