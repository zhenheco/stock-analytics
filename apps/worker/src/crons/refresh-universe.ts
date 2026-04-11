import type { Env } from '../env';
import { fetchTaiwanUniverse } from '../ingest/twse-universe';
import { upsertUniverse } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';

export interface RefreshUniverseResult {
  fetched: number;
  upserted: number;
}

/**
 * Refresh the `universe` table from FinMind TaiwanStockInfo.
 * Called monthly via cron (or manually for one-time bootstrap).
 */
export async function runRefreshUniverse(env: Env): Promise<RefreshUniverseResult> {
  const jobId = await startJob(env.DB, 'universe:refresh');
  try {
    const rows = await fetchTaiwanUniverse(env.FINMIND_TOKEN);
    const upserted = await upsertUniverse(env.DB, rows);
    await finishJob(env.DB, jobId, 'success', upserted);
    return { fetched: rows.length, upserted };
  } catch (err) {
    const msg = (err as Error).message;
    await finishJob(env.DB, jobId, 'failed', 0, msg);
    throw err;
  }
}
