import type { Env } from '../env';
import { fetchSymbolDaily } from '../ingest/finmind';
import { insertPriceRows } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import { withRetry, sleep } from '../lib/rate-limit';

function todayTpe(): string {
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
}

export async function runAfterMarketFetch(env: Env): Promise<void> {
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
}
