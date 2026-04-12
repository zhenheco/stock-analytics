import type { Env } from '../env';
import { summarizeCluster } from '../llm/cluster-summarizer';

export interface SummarizeRunnerResult {
  processed: number;
  succeeded: number;
  failed: number;
}

export interface SummarizeRunnerOptions {
  limit?: number;
  maxRetries?: number;
}

interface PendingCluster {
  id: string;
  title: string | null;
  mention_count: number;
}

interface MemberTitle {
  title: string | null;
}

async function loadTitles(env: Env, clusterId: string): Promise<string[]> {
  const rows = await env.DB.prepare(
    `SELECT COALESCE(rn.title, rp.title) AS title
       FROM event_cluster_members m
       LEFT JOIN raw_news rn
         ON m.source_type = 'news'
        AND CAST(rn.id AS TEXT) = m.source_id
       LEFT JOIN raw_posts rp
         ON m.source_type = 'post'
        AND CAST(rp.id AS TEXT) = m.source_id
      WHERE m.cluster_id = ?`,
  )
    .bind(clusterId)
    .all<MemberTitle>();

  return rows.results.map((row) => row.title?.trim() ?? '').filter((title) => title.length > 0);
}

export async function runClusterSummarizeBatch(
  env: Env,
  opts: SummarizeRunnerOptions = {},
): Promise<SummarizeRunnerResult> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const maxRetries = opts.maxRetries ?? 3;
  const pending = await env.DB.prepare(
    `SELECT id, title, mention_count
       FROM event_clusters
      WHERE summarized_at IS NULL
        AND retry_count < ?
      ORDER BY importance DESC, last_seen_at DESC
      LIMIT ?`,
  )
    .bind(maxRetries, limit)
    .all<PendingCluster>();

  let succeeded = 0;
  let failed = 0;

  for (const cluster of pending.results) {
    try {
      if (cluster.mention_count === 1) {
        const fallbackTitle = cluster.title?.trim() ?? '';
        await env.DB.prepare(
          `UPDATE event_clusters
              SET summary = ?,
                  event_type = 'other',
                  importance = 3,
                  affected_factors = '[]',
                  llm_prompt_version = 'singleton_bypass',
                  summarized_at = datetime('now')
            WHERE id = ?`,
        )
          .bind(fallbackTitle, cluster.id)
          .run();
        succeeded++;
        continue;
      }

      const titles = await loadTitles(env, cluster.id);
      const summary = await summarizeCluster(env, {
        clusterId: cluster.id,
        titles,
      });

      await env.DB.prepare(
        `UPDATE event_clusters
            SET title = ?,
                summary = ?,
                event_type = ?,
                importance = ?,
                affected_factors = ?,
                llm_prompt_version = ?,
                summarized_at = datetime('now')
          WHERE id = ?`,
      )
        .bind(
          summary.title,
          summary.summary,
          summary.event_type,
          summary.importance,
          JSON.stringify(summary.affected_factors),
          summary.prompt_version,
          cluster.id,
        )
        .run();
      succeeded++;
    } catch (error) {
      await env.DB.prepare(
        `UPDATE event_clusters
            SET retry_count = retry_count + 1
          WHERE id = ?`,
      )
        .bind(cluster.id)
        .run();
      failed++;
      console.warn(
        `[cluster-summarize-runner] failed cluster ${cluster.id}: ${(error as Error).message}`,
      );
    }
  }

  return {
    processed: pending.results.length,
    succeeded,
    failed,
  };
}
