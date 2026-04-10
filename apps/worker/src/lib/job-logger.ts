import type { IngestJobStatus } from '../ingest/types';

/**
 * Start a new ingest job record. Returns the job ID.
 */
export async function startJob(db: D1Database, source: string): Promise<number> {
  const result = await db
    .prepare('INSERT INTO ingest_jobs (source, started_at, status) VALUES (?, ?, ?)')
    .bind(source, new Date().toISOString(), 'running')
    .run();
  return result.meta.last_row_id as number;
}

/**
 * Finish an ingest job by updating its status, items fetched, and optional error.
 */
export async function finishJob(
  db: D1Database,
  jobId: number,
  status: IngestJobStatus,
  itemsFetched: number,
  error?: string,
): Promise<void> {
  await db
    .prepare(
      'UPDATE ingest_jobs SET finished_at = ?, status = ?, items_fetched = ?, error = ? WHERE id = ?',
    )
    .bind(new Date().toISOString(), status, itemsFetched, error ?? null, jobId)
    .run();
}
