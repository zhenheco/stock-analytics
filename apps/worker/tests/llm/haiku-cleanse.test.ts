import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { runHaikuCleanse, buildPrompt } from '../../src/llm/haiku-cleanse';
import type { CleanseResult } from '../../src/llm/haiku-cleanse';

const MOCK_CLEANSE_RESULT: CleanseResult = {
  entities: ['台積電', 'NVIDIA', 'AI'],
  overall_sentiment: 0.65,
  key_quotes: ['台積電 CoWoS 產能滿載', 'AI 需求持續爆發', '法說會釋出正面訊息'],
  summary_zh:
    '台積電近期受惠 AI 需求，CoWoS 先進封裝產能滿載，法人看好下半年營運動能。社群討論熱度高，多數看好後市。',
};

function mockAnthropicResponse(result: CleanseResult): Response {
  return new Response(
    JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify(result) }],
      model: 'claude-haiku-4-5-20251001',
      stop_reason: 'end_turn',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('buildPrompt', () => {
  it('includes symbol, name, posts and news in prompt', () => {
    const prompt = buildPrompt(
      '2330',
      '台積電',
      [{ title: '台積電好棒', content: '看好 CoWoS' }],
      [{ title: 'AI 需求大增', summary: '台積電受惠' }],
    );

    expect(prompt).toContain('2330');
    expect(prompt).toContain('台積電');
    expect(prompt).toContain('台積電好棒');
    expect(prompt).toContain('看好 CoWoS');
    expect(prompt).toContain('AI 需求大增');
    expect(prompt).toContain('台積電受惠');
  });

  it('shows placeholder when no data', () => {
    const prompt = buildPrompt('2330', '台積電', [], []);
    expect(prompt).toContain('（無資料）');
  });
});

describe('runHaikuCleanse', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    await env.DB.exec('DELETE FROM raw_posts');
    await env.DB.exec('DELETE FROM raw_news');

    // Set the API key
    (env as unknown as { ANTHROPIC_API_KEY: string }).ANTHROPIC_API_KEY = 'test-api-key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('queries DB, calls Anthropic API, and returns parsed result', async () => {
    // Seed test data
    await env.DB.prepare(
      `INSERT INTO raw_posts (source, url, title, content, mentioned_symbols, posted_at, scraped_at, sentiment)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?)`,
    )
      .bind('ptt', 'https://ptt.cc/1', '台積電好棒', '看好 2330', '["2330"]', '2026-04-11T01:00:00Z', 0.8)
      .run();

    await env.DB.prepare(
      `INSERT INTO raw_news (source, url, title, summary, related_tw_symbols, published_at, scraped_at, sentiment)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?)`,
    )
      .bind('cnyes', 'https://cnyes.com/1', 'AI 需求', '台積電受惠', '["2330"]', '2026-04-11T02:00:00Z', 0.7)
      .run();

    let capturedUrl = '';
    let capturedBody = '';

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      capturedUrl = url;
      capturedBody = (init?.body as string) ?? '';
      return mockAnthropicResponse(MOCK_CLEANSE_RESULT);
    };

    const result = await runHaikuCleanse(env, '2330', '台積電');

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    const body = JSON.parse(capturedBody) as { model: string; max_tokens: number; messages: Array<{ content: string }> };
    expect(body.model).toBe('claude-haiku-4-5-20251001');
    expect(body.max_tokens).toBe(1024);
    expect(body.messages[0]!.content).toContain('2330');
    expect(body.messages[0]!.content).toContain('台積電好棒');

    expect(result).toEqual(MOCK_CLEANSE_RESULT);
  });

  it('throws on Anthropic API error', async () => {
    globalThis.fetch = async () =>
      new Response('rate limited', { status: 429 });

    await expect(runHaikuCleanse(env, '2330', '台積電')).rejects.toThrow(
      'Anthropic API error 429',
    );
  });

  it('throws when response has no text block', async () => {
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ content: [], model: 'claude-haiku-4-5-20251001', stop_reason: 'end_turn' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    await expect(runHaikuCleanse(env, '2330', '台積電')).rejects.toThrow(
      'No text block',
    );
  });
});
