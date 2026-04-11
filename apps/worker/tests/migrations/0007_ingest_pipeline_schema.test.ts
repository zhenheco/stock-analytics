import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0007: ingest pipeline schema', () => {
  beforeAll(async () => {
    await applyAllMigrations(env.DB);
  });

  it('adds resolved_symbols column to raw_news', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(raw_news)`).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toContain('resolved_symbols');
    expect(names).toContain('resolved_at');
  });

  it('adds resolved_symbols column to raw_posts', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(raw_posts)`).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toContain('resolved_symbols');
    expect(names).toContain('resolved_at');
  });

  it('adds retry_count to stock_profile', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(stock_profile)`).all<{ name: string }>();
    expect(cols.results.map((r) => r.name)).toContain('retry_count');
  });

  it('adds retry_count + summarized_at to event_clusters', async () => {
    const cols = await env.DB.prepare(`PRAGMA table_info(event_clusters)`).all<{ name: string }>();
    const names = cols.results.map((r) => r.name);
    expect(names).toContain('retry_count');
    expect(names).toContain('summarized_at');
  });

  it('seeds cluster_summarizer_v1 into prompt_versions', async () => {
    const row = await env.DB
      .prepare(`SELECT version_key, model FROM prompt_versions WHERE version_key = ?`)
      .bind('cluster_summarizer_v1')
      .first<{ version_key: string; model: string }>();
    expect(row).not.toBeNull();
    expect(row?.model).toBe('deepseek/deepseek-chat');
  });
});
