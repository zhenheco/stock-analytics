import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { publishRecommendations, buildEmbed } from '../../src/discord/publisher';
import type { RecommendationRow } from '../../src/discord/publisher';

const MOCK_REC: RecommendationRow = {
  id: 1,
  symbol: '2330',
  action: 'buy',
  star_rating: 4,
  entry_low: 800,
  entry_high: 820,
  take_profit: null,
  stop_loss: 760,
  operation: '分批買進',
  reasoning: '技術面多頭排列，籌碼面法人持續買超，AI 需求持續成長帶動營收',
  risks: JSON.stringify(['美中關係惡化', '需求反轉']),
  evidence_posts: JSON.stringify([
    { source: 'ptt', url: 'https://ptt.cc/1' },
    { source: 'cnyes', url: 'https://cnyes.com/1' },
  ]),
  triggered_signals: JSON.stringify(['macd_golden_cross', 'foreign_buy_3d']),
  thesis: 'AI 長期需求帶動三年營收能見度，現價估值合理，值得長期持有。',
  catalysts: JSON.stringify(['CoWoS 擴產', '法人連續買超']),
  invalidation_conditions: JSON.stringify(['月營收 YoY 連 2 月轉負', '毛利率連 2 季下滑']),
};

const LEGACY_REC: RecommendationRow = {
  ...MOCK_REC,
  take_profit: 900,
  thesis: null,
  catalysts: null,
  invalidation_conditions: null,
};

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('buildEmbed', () => {
  it('builds correct Discord embed structure', () => {
    const payload = buildEmbed(LEGACY_REC, '台積電') as {
      embeds: Array<{
        title: string;
        color: number;
        fields: Array<{ name: string; value: string }>;
        timestamp: string;
      }>;
      components: Array<{
        type: number;
        components: Array<{ custom_id: string; label: string }>;
      }>;
    };

    expect(payload.embeds).toHaveLength(1);
    const embed = payload.embeds[0]!;
    expect(embed.title).toContain('2330');
    expect(embed.title).toContain('台積電');
    expect(embed.title).toContain('買進訊號');
    expect(embed.color).toBe(0x00ff00); // buy = green

    // Check fields — buy action shows price targets
    const fieldNames = embed.fields.map((f) => f.name);
    expect(fieldNames).toContain('建議區間');
    expect(fieldNames).toContain('停利');
    expect(fieldNames).toContain('停損');
    expect(fieldNames).toContain('操作方式');
    expect(fieldNames).toContain('專家分析');
    expect(fieldNames).toContain('風險');
    expect(fieldNames).toContain('參考來源');
    expect(fieldNames).not.toContain('觸發訊號');
    expect(fieldNames).not.toContain('LLM 分析');

    const rangeField = embed.fields.find((f) => f.name === '建議區間')!;
    expect(rangeField.value).toBe('800 ~ 820');

    const evidenceField = embed.fields.find((f) => f.name === '參考來源')!;
    expect(evidenceField.value).toContain('[ptt](https://ptt.cc/1)');

    // Check components (buttons)
    expect(payload.components).toHaveLength(2);
    const ratingRow = payload.components[0]!;
    expect(ratingRow.components).toHaveLength(5);
    expect(ratingRow.components[0]!.custom_id).toBe('rate_1_1');
    expect(ratingRow.components[4]!.custom_id).toBe('rate_1_5');

    const actionRow = payload.components[1]!;
    expect(actionRow.components).toHaveLength(2);
    expect(actionRow.components[0]!.custom_id).toBe('sim_1');
    expect(actionRow.components[1]!.custom_id).toBe('reject_1');
  });

  it('uses red color for sell action', () => {
    const sellRec = { ...MOCK_REC, action: 'sell' };
    const payload = buildEmbed(sellRec, '台積電') as {
      embeds: Array<{ color: number }>;
    };
    expect(payload.embeds[0]!.color).toBe(0xff0000);
  });

  it('uses amber color for hold/watch', () => {
    const holdRec = { ...MOCK_REC, action: 'hold' };
    const payload = buildEmbed(holdRec, '台積電') as {
      embeds: Array<{ color: number }>;
    };
    expect(payload.embeds[0]!.color).toBe(0xffaa00);
  });

  it('hides price fields for watch action', () => {
    const watchRec: RecommendationRow = {
      ...LEGACY_REC,
      action: 'watch',
      entry_low: null,
      entry_high: null,
      take_profit: null,
      stop_loss: null,
      operation: null,
      reasoning: '觀望中，等待更多確認訊號',
      risks: null,
      evidence_posts: null,
      triggered_signals: null,
    };
    const payload = buildEmbed(watchRec, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    const fieldNames = payload.embeds[0]!.fields.map((f) => f.name);
    expect(fieldNames).not.toContain('建議區間');
    expect(fieldNames).not.toContain('停利');
    expect(fieldNames).not.toContain('停損');
    expect(fieldNames).not.toContain('操作方式');
    expect(fieldNames).toContain('專家分析');
    expect(fieldNames).toContain('參考來源');

    const evidenceField = payload.embeds[0]!.fields.find((f) => f.name === '參考來源')!;
    expect(evidenceField.value).toBe('暫無相關資料');
  });
});

describe('buildEmbed v2 thesis card', () => {
  it('renders Chinese action labels in v2 embed titles', () => {
    const buyPayload = buildEmbed(MOCK_REC, '緯穎') as {
      embeds: Array<{ title: string }>;
    };
    expect(buyPayload.embeds[0]!.title).toContain('買進訊號');
    expect(buyPayload.embeds[0]!.title).not.toContain('buy訊號');

    const reducePayload = buildEmbed({ ...MOCK_REC, action: 'reduce' }, '緯穎') as {
      embeds: Array<{ title: string }>;
    };
    expect(reducePayload.embeds[0]!.title).toContain('減碼訊號');
  });

  it('renders thesis-style card when thesis present', () => {
    const payload = buildEmbed(MOCK_REC, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    const fields = payload.embeds[0]!.fields;
    const names = fields.map((f) => f.name);
    expect(names).toContain('投資論點');
    expect(names).toContain('催化劑');
    expect(names).toContain('買進區間');
    expect(names).toContain('失效條件');
    expect(names).toContain('停損');
    expect(names).not.toContain('停利');

    expect(fields.find((f) => f.name === '投資論點')!.value).toContain('AI 長期需求');
    expect(fields.find((f) => f.name === '催化劑')!.value).toContain('CoWoS 擴產');
    expect(fields.find((f) => f.name === '買進區間')!.value).toBe('800 ~ 820');
    expect(fields.find((f) => f.name === '失效條件')!.value).toContain('月營收 YoY 連 2 月轉負');
    expect(fields.find((f) => f.name === '停損')!.value).toBe('760');
  });

  it('renders legacy card when thesis is null', () => {
    const payload = buildEmbed(LEGACY_REC, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    const names = payload.embeds[0]!.fields.map((f) => f.name);
    expect(names).toContain('建議區間');
    expect(names).toContain('停利');
    expect(names).toContain('停損');
    expect(names).not.toContain('投資論點');
    expect(names).not.toContain('催化劑');
  });

  it('renders legacy card when thesis is empty', () => {
    const payload = buildEmbed({ ...MOCK_REC, thesis: '', take_profit: 900 }, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };
    const names = payload.embeds[0]!.fields.map((f) => f.name);
    expect(names).toContain('建議區間');
    expect(names).toContain('停利');
    expect(names).not.toContain('投資論點');
    expect(names).not.toContain('催化劑');
  });

  it('truncates long v2 field values with an ellipsis', () => {
    const longText = 'a'.repeat(2000);
    const payload = buildEmbed(
      {
        ...MOCK_REC,
        thesis: longText,
        catalysts: JSON.stringify([longText]),
        invalidation_conditions: JSON.stringify([longText]),
      },
      '台積電',
    ) as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };

    const fields = payload.embeds[0]!.fields;
    for (const name of ['投資論點', '催化劑', '失效條件']) {
      const value = fields.find((f) => f.name === name)!.value;
      expect(value.length).toBeLessThanOrEqual(1024);
      expect(value.endsWith('…')).toBe(true);
    }
  });

  it('does not leave a lone surrogate when an emoji straddles the field limit', () => {
    const longText = `${'a'.repeat(1022)}😀x`;
    const payload = buildEmbed({ ...MOCK_REC, thesis: longText }, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };

    const value = payload.embeds[0]!.fields.find((f) => f.name === '投資論點')!.value;
    expect(value).toBe([...value].join(''));
    expect(hasLoneSurrogate(value)).toBe(false);
    expect(value.length).toBeLessThanOrEqual(1024);
    expect(value.endsWith('…')).toBe(true);
  });

  it('keeps emoji field truncation within the Discord limit without broken pairs', () => {
    const longText = '😀'.repeat(600);
    const payload = buildEmbed({ ...MOCK_REC, thesis: longText }, '台積電') as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };

    const value = payload.embeds[0]!.fields.find((f) => f.name === '投資論點')!.value;
    expect(value.length).toBeLessThanOrEqual(1024);
    expect(hasLoneSurrogate(value)).toBe(false);
    expect([...value].every((char) => char.codePointAt(0) !== undefined)).toBe(true);
    expect(JSON.parse(JSON.stringify(value))).toBe(value);
    expect(value.endsWith('…')).toBe(true);
  });

  it('escapes LLM markdown links and strips bidi controls from v2 fields at render time', () => {
    const payload = buildEmbed(
      {
        ...MOCK_REC,
        thesis: '投資論點 [釣魚](https://evil.com) ‮x',
        catalysts: JSON.stringify(['催化 `code` [來源](https://evil.com)']),
        invalidation_conditions: JSON.stringify(['失效 ] spoof [ ‮']),
      },
      '台積電',
    ) as {
      embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
    };

    const fields = payload.embeds[0]!.fields;
    const thesis = fields.find((field) => field.name === '投資論點')!.value;
    const catalysts = fields.find((field) => field.name === '催化劑')!.value;
    const invalidations = fields.find((field) => field.name === '失效條件')!.value;

    expect(thesis).toContain('\\[釣魚\\](https://evil.com)');
    expect(catalysts).toContain('\\`code\\`');
    expect(catalysts).toContain('\\[來源\\](https://evil.com)');
    expect(invalidations).toContain('\\]');
    for (const value of [thesis, catalysts, invalidations]) {
      expect(value).not.toMatch(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/u);
    }
  });
});

describe('publishRecommendations', () => {
  let originalFetch: typeof globalThis.fetch;
  let capturedRequests: Array<{ url: string; body: string }>;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    capturedRequests = [];

    await env.DB.exec('DELETE FROM recommendations');

    (env as unknown as { DISCORD_WEBHOOK_URL: string }).DISCORD_WEBHOOK_URL =
      'https://discord.com/api/webhooks/test/token';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends embeds to Discord webhook and saves message ID', async () => {
    // Insert a recommendation
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, session, action, star_rating, entry_low, entry_high,
        take_profit, stop_loss, operation, reasoning, risks, evidence_posts, triggered_signals, total_score, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    )
      .bind(
        100, '2330', 'pre_market', 'buy', 4, 800, 820,
        900, 760, '分批買進', '看好', '["風險"]', '[]', '["macd_golden_cross"]', 3.5,
      )
      .run();

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedRequests.push({ url, body: (init?.body as string) ?? '' });
      return new Response(JSON.stringify({ id: 'discord-msg-123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    await publishRecommendations(env, 'pre_market');

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.url).toContain('discord.com/api/webhooks/test/token');
    expect(capturedRequests[0]!.url).toContain('wait=true');

    // Verify discord_message_id was saved
    const row = await env.DB.prepare(
      'SELECT discord_message_id FROM recommendations WHERE id = 100',
    ).first<{ discord_message_id: string | null }>();
    expect(row?.discord_message_id).toBe('discord-msg-123');
  });

  it('skips recommendations that already have discord_message_id', async () => {
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, session, action, star_rating, discord_message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
    )
      .bind(101, '2330', 'pre_market', 'buy', 3, 'already-sent')
      .run();

    globalThis.fetch = async () => {
      throw new Error('should not be called');
    };

    // Should not throw — no recommendations to send
    await publishRecommendations(env, 'pre_market');
  });

  it('continues on Discord webhook failure', async () => {
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, session, action, star_rating, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`,
    )
      .bind(102, '2330', 'pre_market', 'buy', 3)
      .run();

    globalThis.fetch = async () =>
      new Response('rate limited', { status: 429 });

    // Should not throw
    await publishRecommendations(env, 'pre_market');

    // discord_message_id should remain null
    const row = await env.DB.prepare(
      'SELECT discord_message_id FROM recommendations WHERE id = 102',
    ).first<{ discord_message_id: string | null }>();
    expect(row?.discord_message_id).toBeNull();
  });

  it('continues publishing when a v2 JSON list field is malformed', async () => {
    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, session, action, star_rating, entry_low, entry_high,
        stop_loss, operation, reasoning, risks, evidence_posts, triggered_signals, total_score,
        thesis, catalysts, invalidation_conditions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    )
      .bind(
        103, '2330', 'pre_market', 'buy', 4, 800, 820,
        760, '分批買進', '看好', '[]', '[]', '[]', 3.5,
        'AI 需求帶動成長', '{bad json', '["月營收 YoY 轉負"]',
      )
      .run();

    await env.DB.prepare(
      `INSERT INTO recommendations (id, symbol, session, action, star_rating, entry_low, entry_high,
        stop_loss, operation, reasoning, risks, evidence_posts, triggered_signals, total_score,
        thesis, catalysts, invalidation_conditions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    )
      .bind(
        104, '2454', 'pre_market', 'buy', 4, 1000, 1020,
        950, '分批買進', '看好', '[]', '[]', '[]', 3.5,
        'ASIC 需求帶動成長', '["新案量產"]', '["毛利率下滑"]',
      )
      .run();

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedRequests.push({ url, body: (init?.body as string) ?? '' });
      return new Response(JSON.stringify({ id: `discord-msg-${capturedRequests.length}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    await publishRecommendations(env, 'pre_market');

    expect(capturedRequests).toHaveLength(2);
    const rows = await env.DB.prepare(
      `SELECT id, discord_message_id FROM recommendations
       WHERE id IN (103, 104) ORDER BY id`,
    ).all<{ id: number; discord_message_id: string | null }>();
    expect(rows.results).toEqual([
      { id: 103, discord_message_id: 'discord-msg-1' },
      { id: 104, discord_message_id: 'discord-msg-2' },
    ]);
  });
});
