import type { Env } from '../env';
import { runClusterSummarizeBatch, type SummarizeRunnerResult } from './cluster-summarize-runner';
import { buildClusters, type ClusterInput } from './cluster-builder';
import { persistClusters } from './cluster-persist';
import { runEntityResolutionBatch, type EntityResolveResult } from './entity-resolve-runner';

export interface PipelineOptions {
  entityLimit?: number;
  clusterLimit?: number;
  summaryLimit?: number;
  windowHours?: number;
  jaccardThreshold?: number;
}

export interface PipelineResult {
  entityResolved: EntityResolveResult;
  clusterInputs: number;
  clustersInserted: number;
  membersInserted: number;
  summary: SummarizeRunnerResult;
}

interface RawResolvedRow {
  id: number;
  source_type: 'news' | 'post';
  title: string | null;
  published_at: string | null;
  resolved_symbols: string | null;
}

async function loadRecentResolved(
  env: Env,
  limit: number,
  windowHours: number,
): Promise<ClusterInput[]> {
  const sinceIso = new Date(Date.now() - windowHours * 3600_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT id, 'news' AS source_type, title,
            COALESCE(rn.published_at, rn.scraped_at) AS published_at,
            resolved_symbols
       FROM raw_news rn
      WHERE rn.resolved_at IS NOT NULL
        AND datetime(COALESCE(published_at, scraped_at)) >= datetime(?)
        AND NOT EXISTS (
          SELECT 1
            FROM event_cluster_members m
           WHERE m.source_type = 'news'
             AND m.source_id = CAST(rn.id AS TEXT)
        )
      UNION ALL
     SELECT id, 'post' AS source_type, title,
            COALESCE(rp.posted_at, rp.scraped_at) AS published_at,
            resolved_symbols
       FROM raw_posts rp
      WHERE rp.resolved_at IS NOT NULL
        AND datetime(COALESCE(posted_at, scraped_at)) >= datetime(?)
        AND NOT EXISTS (
          SELECT 1
            FROM event_cluster_members m
           WHERE m.source_type = 'post'
             AND m.source_id = CAST(rp.id AS TEXT)
        )
      ORDER BY published_at ASC
      LIMIT ?`,
  )
    .bind(sinceIso, sinceIso, limit)
    .all<RawResolvedRow>();

  return rows.results
    .filter((row) => row.title && row.published_at)
    .map((row) => ({
      id: String(row.id),
      sourceType: row.source_type,
      title: row.title!,
      publishedAt: row.published_at!,
      symbols: row.resolved_symbols ? (JSON.parse(row.resolved_symbols) as string[]) : [],
    }));
}

export async function runIngestPipeline(
  env: Env,
  opts: PipelineOptions = {},
): Promise<PipelineResult> {
  const entityLimit = opts.entityLimit ?? 500;
  const clusterLimit = opts.clusterLimit ?? 1000;
  const summaryLimit = opts.summaryLimit ?? 50;
  const windowHours = opts.windowHours ?? 24;
  const jaccardThreshold = opts.jaccardThreshold ?? 0.4;

  const entityResolved = await runEntityResolutionBatch(env, { limit: entityLimit });

  const inputs = await loadRecentResolved(env, clusterLimit, windowHours);
  const groups = buildClusters(inputs, {
    threshold: jaccardThreshold,
    windowHours,
  });
  const persist = await persistClusters(env.DB, groups, { windowHours });

  const summary = await runClusterSummarizeBatch(env, { limit: summaryLimit });

  return {
    entityResolved,
    clusterInputs: inputs.length,
    clustersInserted: persist.inserted,
    membersInserted: persist.membersInserted,
    summary,
  };
}
