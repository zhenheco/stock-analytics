import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runPositionReview } from '../../src/crons/stop-loss-take-profit';
import { executePaperBuy } from '../../src/lib/paper-account';

const WEBHOOK = 'https://discord.example/webhook';

function mockFetchOk() {
  const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
  globalThis.fetch = fetchMock;
  return fetchMock;
}

async function resetTables() {
  await env.DB.exec(`
    DELETE FROM decision_log;
    DELETE FROM recommendations;
    DELETE FROM paper_transactions;
    DELETE FROM paper_positions;
    DELETE FROM paper_account;
    DELETE FROM price_daily;
    DELETE FROM valuation_daily;
    DELETE FROM fundamentals_quarterly;
    DELETE FROM fundamentals_monthly;
    DELETE FROM watchlist;
    DELETE FROM universe;
    DELETE FROM replacement_policy;
  `);
  const policies = [
    ['fee_rate', '0'],
    ['fee_discount', '0'],
    ['fee_min', '0'],
    ['tax_rate_stock', '0'],
    ['tax_rate_etf', '0'],
    ['day_trade_tax_discount', '0.5'],
    ['slippage_bps', '0'],
  ];
  await env.DB.batch(
    policies.map(([key, value]) =>
      env.DB
        .prepare(`INSERT INTO replacement_policy (key, value) VALUES (?, ?)`)
        .bind(key, value),
    ),
  );
}

async function addUniverse(symbol: string, name: string) {
  await env.DB
    .prepare(
      `INSERT INTO universe (symbol, name, market, is_active, security_type)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(symbol, name, 'TWSE', 1, 'stock')
    .run();
}

async function seedHeldPosition(symbol: string, name: string) {
  await addUniverse(symbol, name);
  await env.DB
    .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES (?, ?, ?)`)
    .bind(symbol, '2026-05-01', 100)
    .run();
  await executePaperBuy(env, {
    userId: 'owner',
    symbol,
    qty: 100,
    price: 100,
    source: 'slash',
  });
}

async function seedThesis(symbol: string, thesis: string) {
  await env.DB
    .prepare(
      `INSERT INTO recommendations (symbol, session, action, star_rating, thesis)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(symbol, 'pre_market', 'buy', 4, thesis)
    .run();
}

async function seedValuationSeries(symbol: string, pers: number[], endDate: string) {
  const end = new Date(`${endDate}T00:00:00Z`);
  const statements = pers
    .slice()
    .reverse()
    .map((per, index) => {
      const date = new Date(end.getTime() - index * 86_400_000).toISOString().slice(0, 10);
      return env.DB
        .prepare(`INSERT INTO valuation_daily (symbol, date, per) VALUES (?, ?, ?)`)
        .bind(symbol, date, per);
    });

  for (let index = 0; index < statements.length; index += 90) {
    await env.DB.batch(statements.slice(index, index + 90));
  }
}

async function seedPriorAlert(symbol: string, rule: string, createdAt: string) {
  await env.DB
    .prepare(
      `INSERT INTO decision_log (symbol, action, reason_code, reason_text, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(symbol, 'invalidation_alert', `invalidation:${rule}`, 'prior', 'cron', createdAt)
    .run();
}

describe('runPositionReview - hard SL/TP behavior unchanged', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('still fires a user-set stop-loss sell at the latest daily close', async () => {
    await addUniverse('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES (?, ?, ?)`)
      .bind('2330', '2026-05-01', 94)
      .run();
    const buy = await executePaperBuy(env, {
      userId: 'owner',
      symbol: '2330',
      qty: 100,
      price: 100,
      stopLossPct: -0.05,
      takeProfitPct: 0.1,
      source: 'slash',
    });
    expect(buy.ok).toBe(true);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.triggered).toBe(1);
    const sell = await env.DB
      .prepare(
        `SELECT source, note, price FROM paper_transactions
          WHERE side = ? ORDER BY id DESC LIMIT 1`,
      )
      .bind('sell')
      .first<{ source: string; note: string | null; price: number }>();
    expect(sell).toEqual({
      source: 'stop_loss',
      note: 'stop_loss:daily_close:2026-05-01',
      price: 94,
    });
    const slCard = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ title: string }>;
    };
    expect(slCard.embeds[0]!.title).toContain('收盤價模擬停損觸發');
  });

  it('does not fire SL/TP when close stays inside thresholds (no sell, no SL card)', async () => {
    await addUniverse('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO price_daily (symbol, date, close) VALUES (?, ?, ?)`)
      .bind('2330', '2026-05-01', 96)
      .run();
    await executePaperBuy(env, {
      userId: 'owner',
      symbol: '2330',
      qty: 100,
      price: 100,
      stopLossPct: -0.05,
      takeProfitPct: 0.1,
      source: 'slash',
    });
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.triggered).toBe(0);
    const sellCount = await env.DB
      .prepare(`SELECT COUNT(*) AS count FROM paper_transactions WHERE side = ?`)
      .bind('sell')
      .first<{ count: number }>();
    expect(sellCount?.count).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('runPositionReview - Rule A revenue YoY negative 2 consecutive months', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => vi.restoreAllMocks());

  it('alerts when the latest 2 months both have negative revenue YoY', async () => {
    await seedHeldPosition('2330', '台積電');
    await seedThesis('2330', '先進製程領先');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-03', 0.05),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-04', -0.02),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-05', -0.1),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.triggered).toBe(0);
    expect(result.alerted).toBe(1);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{
        title: string;
        description: string;
        fields: Array<{ name: string; value: string }>;
      }>;
    };
    expect(card.embeds[0]!.title).toContain('論點失效');
    expect(card.embeds[0]!.description).toContain('2330');
    const revField = card.embeds[0]!.fields.find((field) => field.name.includes('月營收'));
    expect(revField).toBeDefined();
    expect(card.embeds[0]!.fields.some((field) => field.value.includes('先進製程領先'))).toBe(true);
    const log = await env.DB
      .prepare(`SELECT action, reason_code FROM decision_log WHERE symbol = ?`)
      .bind('2330')
      .first<{ action: string; reason_code: string }>();
    expect(log).toEqual({ action: 'invalidation_alert', reason_code: 'invalidation:revenue' });
    const sellCount = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM paper_transactions WHERE side = ?`)
      .bind('sell')
      .first<{ c: number }>();
    expect(sellCount?.c).toBe(0);
  });

  it('does not alert when only the latest month is negative', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-04', 0.03),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-05', -0.1),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips the rule when fewer than 2 months of data exist', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB
      .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
      .bind('2330', '2026-05', -0.2)
      .run();
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('runPositionReview - Rule B gross margin declining 2 consecutive quarters', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => vi.restoreAllMocks());

  it('alerts when the 3 latest quarters are strictly decreasing', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q3', 0.55),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q4', 0.52),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2026-Q1', 0.49),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(1);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    expect(card.embeds[0]!.fields.some((field) => field.name.includes('毛利率'))).toBe(true);
    const log = await env.DB
      .prepare(`SELECT reason_code FROM decision_log WHERE symbol = ?`)
      .bind('2330')
      .first<{ reason_code: string }>();
    expect(log?.reason_code).toBe('invalidation:gross_margin');
  });

  it('does not alert when the latest quarter ticks back up', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q3', 0.55),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q4', 0.52),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2026-Q1', 0.53),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not alert on a flat equal step', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q3', 0.52),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q4', 0.52),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2026-Q1', 0.49),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips the rule when fewer than 3 quarters of data exist', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q4', 0.55),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2026-Q1', 0.49),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('runPositionReview - Rule C PER above own 3-year 90th percentile', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => vi.restoreAllMocks());

  it('alerts when current PER exceeds the 90th percentile over 252 rows', async () => {
    await seedHeldPosition('2330', '台積電');
    const history = Array.from({ length: 251 }, (_, index) => index + 1);
    await seedValuationSeries('2330', [...history, 228], '2026-05-01');
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(1);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    expect(card.embeds[0]!.fields.some((field) => field.name.includes('估值'))).toBe(true);
    const log = await env.DB
      .prepare(`SELECT reason_code FROM decision_log WHERE symbol = ?`)
      .bind('2330')
      .first<{ reason_code: string }>();
    expect(log?.reason_code).toBe('invalidation:valuation');
  });

  it('does not alert when current PER equals the 90th percentile exactly', async () => {
    await seedHeldPosition('2330', '台積電');
    const history = Array.from({ length: 251 }, (_, index) => index + 1);
    await seedValuationSeries('2330', [...history, 227], '2026-05-01');
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips the rule when fewer than 252 rows exist', async () => {
    await seedHeldPosition('2330', '台積電');
    const history = Array.from({ length: 250 }, (_, index) => index + 1);
    await seedValuationSeries('2330', [...history, 999], '2026-05-01');
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('runPositionReview - 7-day dedupe per symbol and rule', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => vi.restoreAllMocks());

  async function seedRevenueHit() {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-04', -0.02),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-05', -0.1),
    ]);
  }

  it('suppresses a repeat revenue alert when a prior one is 3 days old', async () => {
    await seedRevenueHit();
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);
    await seedPriorAlert('2330', 'revenue', threeDaysAgo);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    const count = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM decision_log WHERE symbol = ? AND reason_code = ?`)
      .bind('2330', 'invalidation:revenue')
      .first<{ c: number }>();
    expect(count?.c).toBe(1);
  });

  it('re-alerts when the prior revenue alert is 8 days old', async () => {
    await seedRevenueHit();
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);
    await seedPriorAlert('2330', 'revenue', eightDaysAgo);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const count = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM decision_log WHERE symbol = ? AND reason_code = ?`)
      .bind('2330', 'invalidation:revenue')
      .first<{ c: number }>();
    expect(count?.c).toBe(2);
  });

  it('does not let a prior revenue alert suppress a fresh gross-margin hit', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q3', 0.55),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q4', 0.52),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2026-Q1', 0.49),
    ]);
    const oneDayAgo = new Date(Date.now() - 86_400_000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);
    await seedPriorAlert('2330', 'revenue', oneDayAgo);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const grossMarginCount = await env.DB
      .prepare(`SELECT COUNT(*) AS c FROM decision_log WHERE reason_code = ?`)
      .bind('invalidation:gross_margin')
      .first<{ c: number }>();
    expect(grossMarginCount?.c).toBe(1);
  });
});

describe('runPositionReview - eligibility and multi-rule card', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    await resetTables();
    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL = WEBHOOK;
  });

  afterEach(() => vi.restoreAllMocks());

  it('reviews a watchlisted symbol whose latest recommendation is buy', async () => {
    await addUniverse('2454', '聯發科');
    await env.DB
      .prepare(`INSERT INTO watchlist (symbol, name) VALUES (?, ?)`)
      .bind('2454', '聯發科')
      .run();
    await seedThesis('2454', '5G 與 AI 邊緣運算');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2454', '2026-04', -0.05),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2454', '2026-05', -0.08),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not review a watchlisted symbol whose latest recommendation is not buy', async () => {
    await addUniverse('2454', '聯發科');
    await env.DB
      .prepare(`INSERT INTO watchlist (symbol, name) VALUES (?, ?)`)
      .bind('2454', '聯發科')
      .run();
    await env.DB
      .prepare(
        `INSERT INTO recommendations (symbol, session, action, star_rating)
         VALUES (?, ?, ?, ?)`,
      )
      .bind('2454', 'pre_market', 'hold', 3)
      .run();
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2454', '2026-04', -0.05),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2454', '2026-05', -0.08),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('emits one card and one decision_log row per rule when two rules hit', async () => {
    await seedHeldPosition('2330', '台積電');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-04', -0.02),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-05', -0.1),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q3', 0.55),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2025-Q4', 0.52),
      env.DB
        .prepare(`INSERT INTO fundamentals_quarterly (symbol, quarter, gross_margin) VALUES (?, ?, ?)`)
        .bind('2330', '2026-Q1', 0.49),
    ]);
    const fetchMock = mockFetchOk();

    const result = await runPositionReview(env);

    expect(result.alerted).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const ruleCodes = await env.DB
      .prepare(`SELECT reason_code FROM decision_log WHERE symbol = ? ORDER BY reason_code`)
      .bind('2330')
      .all<{ reason_code: string }>();
    expect(ruleCodes.results.map((row) => row.reason_code)).toEqual([
      'invalidation:gross_margin',
      'invalidation:revenue',
    ]);
    const card = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      embeds: Array<{ fields: Array<{ name: string }> }>;
    };
    const ruleFields = card.embeds[0]!.fields.filter((field) => field.name.startsWith('失效規則'));
    expect(ruleFields).toHaveLength(2);
  });

  it('continues reviewing later symbols when one invalidation alert webhook fails', async () => {
    await seedHeldPosition('2330', '台積電');
    await seedHeldPosition('2454', '聯發科');
    await env.DB.batch([
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-04', -0.02),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2330', '2026-05', -0.1),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2454', '2026-04', -0.03),
      env.DB
        .prepare(`INSERT INTO fundamentals_monthly (symbol, month, revenue_yoy) VALUES (?, ?, ?)`)
        .bind('2454', '2026-05', -0.12),
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('webhook failed', { status: 500 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runPositionReview(env)).resolves.toMatchObject({ triggered: 0, alerted: 1 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledWith(
      '[position-review] alert failed for 2330',
      expect.any(Error),
    );
    const logs = await env.DB
      .prepare(`SELECT symbol, reason_code FROM decision_log ORDER BY symbol`)
      .all<{ symbol: string; reason_code: string }>();
    expect(logs.results).toEqual([
      { symbol: '2454', reason_code: 'invalidation:revenue' },
    ]);
  });
});
