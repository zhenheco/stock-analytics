import type { Env } from '../env';
import { runCandidatePipeline } from '../candidate/pipeline';
import { publishCandidateDigest } from '../discord/candidate-digest';
import { fetchSymbolDaily } from '../ingest/finmind';
import { runIngestPipeline } from '../ingest/pipeline';
import { insertPriceRows } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import { withRetry, sleep } from '../lib/rate-limit';

function todayTpe(): string {
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
}

async function loadNumberPolicy(db: D1Database, key: string, fallback: number): Promise<number> {
  const row = await db
    .prepare(`SELECT value FROM replacement_policy WHERE key = ?`)
    .bind(key)
    .first<{ value: string }>();
  const value = Number(row?.value ?? fallback);
  return Number.isFinite(value) ? value : fallback;
}

export async function runAfterMarketFetch(
  env: Env,
  ctx?: ExecutionContext,
): Promise<void> {
  const watchlist = await env.DB.prepare('SELECT symbol FROM watchlist').all<{ symbol: string }>();
  const symbols = watchlist.results.map((r) => r.symbol);
  const today = todayTpe();

  for (const symbol of symbols) {
    const jobId = await startJob(env.DB, `after-market:${symbol}`);
    try {
      const rows = await withRetry(
        () => fetchSymbolDaily(env.FINMIND_TOKEN, symbol, today, today),
        { maxAttempts: 3, baseDelayMs: 1000 },
      );
      const inserted = await insertPriceRows(env.DB, rows);
      await finishJob(env.DB, jobId, 'success', inserted);
    } catch (err) {
      await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
    }
    await sleep(500);
  }

  const pipelineJob = (async () => {
    try {
      const result = await runIngestPipeline(env, {});
      const hitRate = result.entityResolved.processed > 0
        ? result.entityResolved.matched / result.entityResolved.processed
        : 0;
      const deepseekCostEstimateUsd = await loadNumberPolicy(
        env.DB,
        'llm_cost_deepseek_per_call_estimate_usd',
        0,
      );
      const llmCostUsd = Number((result.summary.processed * deepseekCostEstimateUsd).toFixed(8));

      await env.DB.prepare(
        `INSERT INTO metrics_daily (
           date,
           clusters_formed,
           entity_resolution_hit_rate,
           llm_calls_deepseek,
           llm_cost_usd
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET
           clusters_formed = clusters_formed + excluded.clusters_formed,
           entity_resolution_hit_rate = excluded.entity_resolution_hit_rate,
           llm_calls_deepseek = llm_calls_deepseek + excluded.llm_calls_deepseek,
           llm_cost_usd = llm_cost_usd + excluded.llm_cost_usd`,
      )
        .bind(
          today,
          result.clustersInserted,
          hitRate,
          result.summary.processed,
          llmCostUsd,
        )
        .run();

      const candidateResult = await runCandidatePipeline(env);
      console.log(
        `[after-market] candidate pipeline: scored=${candidateResult.candidatesScored} add=${candidateResult.addSuggested} remove=${candidateResult.removeSuggested}`,
      );
      const digestResult = await publishCandidateDigest(env);
      console.log(
        `[after-market] candidate digest: sent=${digestResult.sent} add=${digestResult.addCount} remove=${digestResult.removeCount}`,
      );
    } catch (err) {
      console.error('after-market ingest pipeline failed:', err);
    }
  })();

  if (ctx) {
    ctx.waitUntil(pipelineJob);
    return;
  }

  await pipelineJob;
}
