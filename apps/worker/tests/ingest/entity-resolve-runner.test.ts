import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runEntityResolutionBatch } from '../../src/ingest/entity-resolve-runner';

describe('runEntityResolutionBatch', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM raw_news; DELETE FROM raw_posts; DELETE FROM stock_aliases; DELETE FROM universe;`);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2330','台積電','TWSE')`),
      env.DB.prepare(`INSERT INTO universe (symbol, name, market) VALUES ('2454','聯發科','TWSE')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('台積電','2330','name')`),
      env.DB.prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('聯發科','2454','name')`),
    ]);
  });

  it('resolves unresolved raw_news rows and writes resolved_symbols + resolved_at', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_news (source, url, title, summary, published_at) VALUES ('test','u1','台積電 Q1 營收創高','內文提到聯發科也同步上揚','2026-04-12 08:00')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.processed).toBe(1);
    expect(res.matched).toBe(1);
    const row = await env.DB.prepare(`SELECT resolved_symbols, resolved_at FROM raw_news WHERE url='u1'`).first<{
      resolved_symbols: string;
      resolved_at: string;
    }>();
    expect(row?.resolved_at).toBeTruthy();
    const parsed = JSON.parse(row!.resolved_symbols) as string[];
    expect(parsed.sort()).toEqual(['2330', '2454']);
  });

  it('skips already-resolved rows (idempotent)', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_news (source, url, title, resolved_symbols, resolved_at) VALUES ('test','u2','台積電','["2330"]','2026-04-12 08:00')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.processed).toBe(0);
  });

  it('marks resolved_at even when no alias hits (so row isn\'t re-scanned forever)', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_news (source, url, title) VALUES ('test','u3','加權指數收盤上漲')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.processed).toBe(1);
    expect(res.matched).toBe(0);
    const row = await env.DB.prepare(`SELECT resolved_symbols, resolved_at FROM raw_news WHERE url='u3'`).first<{
      resolved_symbols: string;
      resolved_at: string;
    }>();
    expect(row?.resolved_at).toBeTruthy();
    expect(row?.resolved_symbols).toBe('[]');
  });

  it('also processes raw_posts', async () => {
    await env.DB.prepare(
      `INSERT INTO raw_posts (source, url, title, content) VALUES ('ptt','p1','[新聞] 聯發科','推文提及')`,
    ).run();
    const res = await runEntityResolutionBatch(env, { limit: 100 });
    expect(res.matched).toBeGreaterThanOrEqual(1);
    const row = await env.DB.prepare(`SELECT resolved_symbols FROM raw_posts WHERE url='p1'`).first<{ resolved_symbols: string }>();
    expect(JSON.parse(row!.resolved_symbols)).toContain('2454');
  });
});
