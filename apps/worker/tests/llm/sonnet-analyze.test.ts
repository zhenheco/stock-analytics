import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  runSonnetAnalysis,
  buildSonnetPrompt,
  validateStopLoss,
} from '../../src/llm/sonnet-analyze';
import type { AnalysisResult, SocialSummary, LearningCase } from '../../src/llm/sonnet-analyze';
import type { CleanseResult } from '../../src/llm/haiku-cleanse';

const MOCK_CLEANSE: CleanseResult = {
  entities: ['台積電'],
  overall_sentiment: 0.6,
  key_quotes: ['CoWoS 產能滿載'],
  summary_zh: '台積電受惠 AI',
};

const MOCK_ANALYSIS: AnalysisResult = {
  action: 'buy',
  star_rating: 4,
  entry_low: 800,
  entry_high: 820,
  take_profit: 900,
  stop_loss: 770,
  operation: '分批買進，先進場 50%',
  reasoning: '技術面多頭排列，籌碼面法人持續買超',
  risks: ['美中關係惡化', '全球半導體需求反轉'],
};

function mockAnthropicResponse(result: AnalysisResult): Response {
  return new Response(
    JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify(result) }],
      model: 'claude-sonnet-4-6-20250514',
      stop_reason: 'end_turn',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('buildSonnetPrompt', () => {
  it('includes all parameters in prompt', () => {
    const prompt = buildSonnetPrompt(
      '2330',
      '台積電',
      { close: 805, change_pct: 1.5 },
      'macd_golden_cross(1.2)',
      '外資 +5000',
      { mentions_24h: 10, mentions_7d_avg: 5, sentiment: 0.6 },
      MOCK_CLEANSE,
      ['macd_golden_cross', 'foreign_buy_3d'],
      3.5,
      [{ predicted: 'buy', actual_outcome: 'profit', pnl_pct: 5.2, lesson: '趨勢延續' }],
    );

    expect(prompt).toContain('2330');
    expect(prompt).toContain('台積電');
    expect(prompt).toContain('805');
    expect(prompt).toContain('1.5');
    expect(prompt).toContain('macd_golden_cross');
    expect(prompt).toContain('外資 +5000');
    expect(prompt).toContain('CoWoS 產能滿載');
    expect(prompt).toContain('趨勢延續');
  });

  it('shows placeholder when no learning cases', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [],
    );
    expect(prompt).toContain('（無歷史案例）');
  });
});

describe('validateStopLoss', () => {
  it('does not modify stop_loss when within acceptable range', () => {
    const result: AnalysisResult = {
      ...MOCK_ANALYSIS,
      entry_low: 800,
      stop_loss: 750, // 750 >= 800 * 0.93 = 744 → OK
    };
    const validated = validateStopLoss(result);
    expect(validated.stop_loss).toBe(750);
  });

  it('forces stop_loss to entry_low * 0.95 when too low', () => {
    const result: AnalysisResult = {
      ...MOCK_ANALYSIS,
      entry_low: 800,
      stop_loss: 700, // 700 < 800 * 0.93 = 744 → force to 800 * 0.95 = 760
    };
    const validated = validateStopLoss(result);
    expect(validated.stop_loss).toBe(760);
  });

  it('handles null stop_loss', () => {
    const result: AnalysisResult = {
      ...MOCK_ANALYSIS,
      stop_loss: null,
    };
    const validated = validateStopLoss(result);
    expect(validated.stop_loss).toBeNull();
  });

  it('handles null entry_low', () => {
    const result: AnalysisResult = {
      ...MOCK_ANALYSIS,
      entry_low: null,
      stop_loss: 700,
    };
    const validated = validateStopLoss(result);
    expect(validated.stop_loss).toBe(700);
  });

  it('rounds to 2 decimal places', () => {
    const result: AnalysisResult = {
      ...MOCK_ANALYSIS,
      entry_low: 123,
      stop_loss: 100, // 100 < 123 * 0.93 = 114.39 → force to 123 * 0.95 = 116.85
    };
    const validated = validateStopLoss(result);
    expect(validated.stop_loss).toBe(116.85);
  });
});

describe('runSonnetAnalysis', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    (env as unknown as { ANTHROPIC_API_KEY: string }).ANTHROPIC_API_KEY = 'test-api-key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('calls Anthropic API with correct model and returns parsed result', async () => {
    let capturedBody = '';

    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = (init?.body as string) ?? '';
      return mockAnthropicResponse(MOCK_ANALYSIS);
    };

    const result = await runSonnetAnalysis(
      env,
      '2330',
      '台積電',
      { close: 805, change_pct: 1.5 },
      'macd_golden_cross',
      '外資 +5000',
      { mentions_24h: 10, mentions_7d_avg: 5, sentiment: 0.6 },
      MOCK_CLEANSE,
      ['macd_golden_cross'],
      3.5,
      [],
    );

    const body = JSON.parse(capturedBody) as { model: string };
    expect(body.model).toBe('claude-sonnet-4-6-20250514');
    expect(result.action).toBe('buy');
    expect(result.star_rating).toBe(4);
    expect(result.stop_loss).toBe(770);
  });

  it('applies stop_loss validation on API result', async () => {
    const badResult: AnalysisResult = {
      ...MOCK_ANALYSIS,
      entry_low: 800,
      stop_loss: 700, // too low
    };

    globalThis.fetch = async () => mockAnthropicResponse(badResult);

    const result = await runSonnetAnalysis(
      env,
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [],
    );

    // 800 * 0.95 = 760
    expect(result.stop_loss).toBe(760);
  });

  it('throws on Anthropic API error', async () => {
    globalThis.fetch = async () =>
      new Response('server error', { status: 500 });

    await expect(
      runSonnetAnalysis(
        env,
        '2330', '台積電',
        { close: 805, change_pct: 0 },
        '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
        MOCK_CLEANSE, [], 0, [],
      ),
    ).rejects.toThrow('Anthropic API error 500');
  });
});
