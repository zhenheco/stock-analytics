import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runIngestPipeline } from '../../src/ingest/pipeline';
import * as summarizer from '../../src/llm/cluster-summarizer';

describe('runIngestPipeline (end-to-end, LLM mocked)', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM event_cluster_members;
      DELETE FROM event_clusters;
      DELETE FROM raw_news;
      DELETE FROM raw_posts;
      DELETE FROM stock_aliases;
      DELETE FROM universe;
    `);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market) VALUES ('2330', '台積電', 'TWSE')`,
      ),
      env.DB.prepare(
        `INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('台積電', '2330', 'name')`,
      ),
      env.DB.prepare(
        `INSERT INTO raw_news (source, url, title, published_at) VALUES ('t', 'u1', '台積電 Q1 營收創高', datetime('now'))`,
      ),
      env.DB.prepare(
        `INSERT INTO raw_news (source, url, title, published_at) VALUES ('t', 'u2', '台積電第一季財報報喜', datetime('now'))`,
      ),
      env.DB.prepare(
        `INSERT INTO raw_news (source, url, title, published_at) VALUES ('t', 'u3', '加權指數今收紅', datetime('now'))`,
      ),
    ]);
    vi.restoreAllMocks();
    vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({
      title: '台積電 Q1 財報亮眼',
      summary: '台積電 Q1 營收年增',
      event_type: 'earnings',
      importance: 6,
      affected_factors: [],
      prompt_version: 'cluster_summarizer_v1',
    });
  });

  it('resolves -> clusters -> summarizes in one pass', async () => {
    const res = await runIngestPipeline(env, {
      entityLimit: 500,
      clusterLimit: 100,
      summaryLimit: 50,
    });

    expect(res.entityResolved.processed).toBe(3);
    expect(res.clustersInserted).toBeGreaterThanOrEqual(1);
    expect(res.summary.succeeded).toBeGreaterThanOrEqual(1);

    const clusters = await env.DB.prepare(
      `SELECT id, title, event_type, summarized_at FROM event_clusters`,
    ).all<{
      id: string;
      title: string;
      event_type: string;
      summarized_at: string | null;
    }>();

    expect(clusters.results.length).toBeGreaterThanOrEqual(1);
    const summarized = clusters.results.filter((cluster) => cluster.summarized_at);
    expect(summarized.length).toBeGreaterThanOrEqual(1);
  });

  it('is idempotent - second run processes zero new items', async () => {
    await runIngestPipeline(env, {});

    const res2 = await runIngestPipeline(env, {});

    expect(res2.entityResolved.processed).toBe(0);
    expect(res2.summary.processed).toBe(0);
  });

  it('does not recluster already-clustered raw rows (mention_count stable)', async () => {
    await env.DB.exec(`
      DELETE FROM event_cluster_members;
      DELETE FROM event_clusters;
      DELETE FROM raw_news;
      DELETE FROM raw_posts;
    `);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO raw_news (source, url, title, published_at) VALUES ('t', 'u10', '台積電財報利多', datetime('now','-2 hours'))`,
      ),
      env.DB.prepare(
        `INSERT INTO raw_news (source, url, title, published_at) VALUES ('t', 'u11', '台積電財報利多', datetime('now','-1 hour'))`,
      ),
    ]);

    const first = await runIngestPipeline(env, {});
    expect(first.clustersInserted).toBeGreaterThan(0);

    const second = await runIngestPipeline(env, {});
    expect(second.clusterInputs).toBe(0);
    expect(second.clustersInserted).toBe(0);

    const row = await env.DB.prepare(
      `SELECT mention_count FROM event_clusters LIMIT 1`,
    ).first<{ mention_count: number }>();
    expect(row?.mention_count).toBe(2);
  });

  it('includes raw_news with NULL published_at (uses scraped_at fallback)', async () => {
    await env.DB.exec(`
      DELETE FROM event_cluster_members;
      DELETE FROM event_clusters;
      DELETE FROM raw_news;
      DELETE FROM raw_posts;
      DELETE FROM stock_aliases;
      DELETE FROM universe;
    `);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('9999', '測試', 'TWSE')`),
      env.DB.prepare(
        `INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('測試', '9999', 'name')`,
      ),
      env.DB.prepare(
        `INSERT INTO raw_news (source, url, title, published_at, resolved_symbols, resolved_at)
         VALUES ('t', 'null-pub', '測試公司新聞', NULL, '["9999"]', datetime('now'))`,
      ),
    ]);

    vi.spyOn(summarizer, 'summarizeCluster').mockResolvedValue({
      title: 't',
      summary: 's',
      event_type: 'other',
      importance: 3,
      affected_factors: [],
      prompt_version: 'cluster_summarizer_v1',
    });

    const res = await runIngestPipeline(env, {});
    expect(res.clusterInputs).toBeGreaterThanOrEqual(1);
  });
});
