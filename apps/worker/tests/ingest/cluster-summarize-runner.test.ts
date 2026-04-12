import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runClusterSummarizeBatch } from '../../src/ingest/cluster-summarize-runner';
import * as summarizer from '../../src/llm/cluster-summarizer';

async function seedCluster(
  id: string,
  extras: Partial<{ mentionCount: number; retryCount: number; summarizedAt: string | null }> = {},
) {
  await env.DB.prepare(
    `INSERT INTO event_clusters (
       id, cluster_key, title, importance, mention_count, source_diversity,
       first_seen_at, last_seen_at, retry_count, summarized_at
     ) VALUES (?, 'k', 'raw title', 0, ?, 1, '2026-04-12T08:00:00Z', '2026-04-12T08:00:00Z', ?, ?)`,
  )
    .bind(id, extras.mentionCount ?? 2, extras.retryCount ?? 0, extras.summarizedAt ?? null)
    .run();

  const newsInsert = await env.DB.prepare(
    `INSERT INTO raw_news (source, url, title) VALUES ('test', ?, 'raw title 長一點避免 tokenize 失敗')`,
  )
    .bind(`u-${id}`)
    .run();

  await env.DB.prepare(
    `INSERT INTO event_cluster_members (cluster_id, source_type, source_id) VALUES (?, 'news', ?)`,
  )
    .bind(id, String(newsInsert.meta.last_row_id))
    .run();
}

describe('runClusterSummarizeBatch', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(
      `DELETE FROM event_cluster_members; DELETE FROM event_clusters; DELETE FROM raw_news; DELETE FROM raw_posts;`,
    );
    vi.restoreAllMocks();
  });

  it('summarizes pending clusters and writes LLM output', async () => {
    await seedCluster('c-ok');
    vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({
      title: '中東衝突',
      summary: '伊朗以色列升級',
      event_type: 'geopolitical',
      importance: 7,
      affected_factors: ['oil_price'],
      prompt_version: 'cluster_summarizer_v1',
    });

    const res = await runClusterSummarizeBatch(env, { limit: 10 });

    expect(res.processed).toBe(1);
    expect(res.succeeded).toBe(1);
    const row = await env.DB.prepare(
      `SELECT title, importance, summarized_at, event_type, affected_factors, llm_prompt_version
         FROM event_clusters
        WHERE id='c-ok'`,
    ).first<{
      title: string;
      importance: number;
      summarized_at: string;
      event_type: string;
      affected_factors: string;
      llm_prompt_version: string;
    }>();
    expect(row?.title).toBe('中東衝突');
    expect(row?.importance).toBe(7);
    expect(row?.event_type).toBe('geopolitical');
    expect(JSON.parse(row!.affected_factors)).toEqual(['oil_price']);
    expect(row?.llm_prompt_version).toBe('cluster_summarizer_v1');
    expect(row?.summarized_at).toBeTruthy();
  });

  it('skips already-summarized clusters (idempotent)', async () => {
    await seedCluster('c-done', { summarizedAt: '2026-04-12T09:00:00Z' });
    const spy = vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({} as never);

    const res = await runClusterSummarizeBatch(env, { limit: 10 });

    expect(res.processed).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('skips clusters at retry_count >= 3', async () => {
    await seedCluster('c-dead', { retryCount: 3 });
    const spy = vi.spyOn(summarizer, 'summarizeCluster');

    const res = await runClusterSummarizeBatch(env, { limit: 10 });

    expect(res.processed).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('bypasses LLM for singleton clusters (mention_count=1)', async () => {
    await seedCluster('c-single', { mentionCount: 1 });
    const spy = vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({
      title: 'should not run',
      summary: 'should not run',
      event_type: 'earnings',
      importance: 9,
      affected_factors: ['equity'],
      prompt_version: 'cluster_summarizer_v1',
    });

    const res = await runClusterSummarizeBatch(env, { limit: 10 });

    expect(res.processed).toBe(1);
    expect(res.succeeded).toBe(1);
    expect(spy).not.toHaveBeenCalled();
    const row = await env.DB.prepare(
      `SELECT title, summary, event_type, importance, affected_factors, llm_prompt_version, summarized_at
         FROM event_clusters
        WHERE id='c-single'`,
    ).first<{
      title: string;
      summary: string;
      event_type: string;
      importance: number;
      affected_factors: string;
      llm_prompt_version: string;
      summarized_at: string;
    }>();
    expect(row?.summary).toBe('raw title');
    expect(row?.event_type).toBe('other');
    expect(row?.importance).toBe(3);
    expect(JSON.parse(row!.affected_factors)).toEqual([]);
    expect(row?.llm_prompt_version).toBe('singleton_bypass');
    expect(row?.summarized_at).toBeTruthy();
  });

  it('increments retry_count on LLM failure; continues to next cluster', async () => {
    await seedCluster('c-fail');
    await seedCluster('c-ok');
    vi.spyOn(summarizer, 'summarizeCluster')
      .mockRejectedValueOnce(new Error('LLM 500'))
      .mockResolvedValueOnce({
        title: 't',
        summary: 's',
        event_type: 'other',
        importance: 3,
        affected_factors: [],
        prompt_version: 'cluster_summarizer_v1',
      });

    const res = await runClusterSummarizeBatch(env, { limit: 10 });

    expect(res.processed).toBe(2);
    expect(res.failed).toBe(1);
    expect(res.succeeded).toBe(1);
    const failRow = await env.DB.prepare(
      `SELECT retry_count, summarized_at FROM event_clusters WHERE id='c-fail'`,
    ).first<{ retry_count: number; summarized_at: string | null }>();
    expect(failRow?.retry_count).toBe(1);
    expect(failRow?.summarized_at).toBeNull();
  });
});
