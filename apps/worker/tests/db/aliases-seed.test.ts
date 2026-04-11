import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import { seedAliasesFromUniverse } from '../../src/db/aliases';

beforeEach(async () => {
  await env.DB.exec('DELETE FROM stock_aliases');
  await env.DB.exec('DELETE FROM universe');
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('2330', '台積電',         'TWSE', '半導體業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('3706', '神達',           'TWSE', '其他電子業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('5248', '景傳',           'TPEx', '光電業')`),
    env.DB.prepare(`INSERT INTO universe (symbol, name, market, industry) VALUES ('0050', '元大台灣50',     'TWSE', 'ETF')`),
  ]);
});

describe('seedAliasesFromUniverse', () => {
  it('creates one alias per universe row using stock name', async () => {
    const inserted = await seedAliasesFromUniverse(env.DB);
    expect(inserted).toBe(4);

    const rows = await env.DB
      .prepare(`SELECT alias, symbol, alias_type FROM stock_aliases ORDER BY symbol`)
      .all<{ alias: string; symbol: string; alias_type: string }>();
    expect(rows.results).toHaveLength(4);
    expect(rows.results).toEqual(
      expect.arrayContaining([
        { alias: '元大台灣50', symbol: '0050', alias_type: 'name' },
        { alias: '台積電', symbol: '2330', alias_type: 'name' },
        { alias: '神達', symbol: '3706', alias_type: 'name' },
        { alias: '景傳', symbol: '5248', alias_type: 'name' },
      ]),
    );
  });

  it('is idempotent (second call inserts 0 new rows)', async () => {
    await seedAliasesFromUniverse(env.DB);
    const second = await seedAliasesFromUniverse(env.DB);
    expect(second).toBe(0);

    const cnt = await env.DB
      .prepare(`SELECT COUNT(*) as cnt FROM stock_aliases`)
      .first<{ cnt: number }>();
    expect(cnt?.cnt).toBe(4);
  });

  it('preserves existing manually-added aliases (unique by alias+symbol)', async () => {
    await env.DB
      .prepare(`INSERT INTO stock_aliases (alias, symbol, alias_type) VALUES ('TSMC', '2330', 'en')`)
      .run();

    await seedAliasesFromUniverse(env.DB);

    const rows = await env.DB
      .prepare(`SELECT alias_type FROM stock_aliases WHERE symbol = '2330' ORDER BY alias`)
      .all<{ alias_type: string }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results.map((r) => r.alias_type).sort()).toEqual(['en', 'name']);
  });
});
