import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { publishCandidateDigest } from '../../src/discord/candidate-digest';

function todayTpe(): string {
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
}

describe('publishCandidateDigest', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await env.DB.exec(`
      DELETE FROM decision_log;
      DELETE FROM candidates;
      DELETE FROM event_clusters;
      DELETE FROM sensitive_factor_mapping;
      DELETE FROM stock_profile;
      DELETE FROM stock_aliases;
      DELETE FROM universe;
      DELETE FROM watchlist;
      DELETE FROM replacement_policy;
    `);

    await env.DB.batch([
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('max_slots', '100')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('pinned_reserve_max', '30')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('daily_max_new', '3')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('per_theme_max', '15')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('stale_days_threshold', '14')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('stale_days_to_drop', '30')`),
      env.DB.prepare(`INSERT INTO replacement_policy (key, value) VALUES ('min_confidence_to_keep', '0.3')`),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market, is_active) VALUES ('2330', '台積電', 'TWSE', 1)`,
      ),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market, is_active) VALUES ('2317', '鴻海', 'TWSE', 1)`,
      ),
      env.DB.prepare(
        `INSERT INTO universe (symbol, name, market, is_active) VALUES ('2454', '聯發科', 'TWSE', 1)`,
      ),
      env.DB.prepare(
        `INSERT INTO event_clusters (
           id, cluster_key, title, summary, importance, mention_count, source_diversity, first_seen_at, last_seen_at
         ) VALUES ('cluster-1', 'k1', 'AI 伺服器需求升溫', 'summary', 8, 5, 3, datetime('now'), datetime('now'))`,
      ),
      env.DB.prepare(
        `INSERT INTO event_clusters (
           id, cluster_key, title, summary, importance, mention_count, source_diversity, first_seen_at, last_seen_at
         ) VALUES ('cluster-2', 'k2', '消費性電子復甦', 'summary', 7, 4, 2, datetime('now'), datetime('now'))`,
      ),
      env.DB.prepare(
        `INSERT INTO watchlist (
           symbol, name, is_pinned, confidence, added_reason_code, last_evidence_at
         ) VALUES ('2454', '聯發科', 0, 0.2, 'manual_add', datetime('now', '-40 days'))`,
      ),
      env.DB.prepare(
        `INSERT INTO candidates (
           symbol, run_date, total_score, rule_score, stat_score, llm_score,
           liquidity_score, technical_score, top_clusters, top_factors, confidence
         ) VALUES (?, ?, 9.2, 3, 2, 1, 2, 1.2, '["cluster-1","cluster-2"]', '["ai_server_capex","usd_twd"]', 0.9)`,
      ).bind('2330', todayTpe()),
      env.DB.prepare(
        `INSERT INTO candidates (
           symbol, run_date, total_score, rule_score, stat_score, llm_score,
           liquidity_score, technical_score, top_clusters, top_factors, confidence
         ) VALUES (?, ?, 8.4, 3, 2, 1, 1.4, 1.0, '["cluster-2"]', '["consumer_recovery"]', 0.8)`,
      ).bind('2317', todayTpe()),
    ]);

    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL =
      'https://discord.example/webhook';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('publishes a Chinese digest embed using webhook and returns counts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'digest-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock;

    const result = await publishCandidateDigest(env);

    expect(result).toEqual({
      sent: true,
      addCount: 2,
      removeCount: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://discord.example/webhook');
    expect(init.method).toBe('POST');

    const payload = JSON.parse((init.body as string) ?? '{}') as {
      embeds: Array<{ title: string; description: string }>;
    };
    expect(payload.embeds).toHaveLength(1);
    expect(payload.embeds[0]!.title).toContain(`📊 Watchlist 建議 — ${todayTpe()}`);
    expect(payload.embeds[0]!.description).toContain('✨ 建議新增（2 / 3 個名額）');
    expect(payload.embeds[0]!.description).toContain('2330 台積電  [分數 9.2]');
    expect(payload.embeds[0]!.description).toContain('主題：ai_server_capex, usd_twd');
    expect(payload.embeds[0]!.description).toContain('📰 相關事件：AI 伺服器需求升溫 / 消費性電子復甦');
    expect(payload.embeds[0]!.description).toContain('⚠️ 建議移除（1 支）');
    expect(payload.embeds[0]!.description).toContain('2454 聯發科  [信心 0.2');
    expect(payload.embeds[0]!.description).toContain('📈 Metrics：今日候選 2 支');
  });

  it('throws when Discord webhook returns failure status', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('rate limited', { status: 429 }),
    );

    await expect(publishCandidateDigest(env)).rejects.toThrow(
      'candidate digest webhook failed: 429',
    );
  });
});
