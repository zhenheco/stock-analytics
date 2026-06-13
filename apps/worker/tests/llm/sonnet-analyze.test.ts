import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  runSonnetAnalysis,
  buildSonnetPrompt,
  clampStopLoss,
  parseAnalysisResult,
  SONNET_ANALYZE_VERSION,
} from '../../src/llm/sonnet-analyze';
import type { AnalysisResult } from '../../src/llm/sonnet-analyze';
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
  take_profit: null,
  stop_loss: 770,
  operation: '分批買進，先進場 50%',
  reasoning: '技術面多頭排列，籌碼面法人持續買超',
  risks: ['美中關係惡化', '全球半導體需求反轉'],
  thesis: 'CoWoS 產能滿載，AI 需求帶動三年營收能見度，估值仍在 3 年區間中段。',
  catalysts: ['CoWoS 擴產', '法人連續買超'],
  invalidation_conditions: ['月營收 YoY 連 2 月轉負', '毛利率連 2 季下滑'],
};

const SNAPSHOT_FULL =
  '近 4 季 EPS: 9.8/9.2/8.7/8.1；毛利率: 54%/53%/53%/52%；ROE(TTM): 27%\n' +
  '近 3 月營收 YoY: +38%/+31%/+22%\n' +
  '估值: PER 22.5（3 年百分位 48%）, PBR 6.1, 殖利率 1.8%（3 年均 2.1%）';

function mockDeepSeekResponse(result: AnalysisResult): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(result) } }],
      model: 'deepseek-chat',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('buildSonnetPrompt', () => {
  it('includes investor persona v2, fundamentals snapshot block, and data-freshness note', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 1.5 },
      'macd_golden_cross(1.2)',
      '外資 +5000',
      { mentions_24h: 10, mentions_7d_avg: 5, sentiment: 0.6 },
      MOCK_CLEANSE,
      ['macd_golden_cross', 'foreign_buy_3d'],
      3.5,
      [{ predicted: 'buy', actual_outcome: 'profit', pnl_pct: 5.2, lesson: '趨勢延續' }],
      SNAPSHOT_FULL,
    );

    expect(SONNET_ANALYZE_VERSION).toBe('sonnet_analyze_v2');
    expect(prompt).toContain('你是專業投資人');
    expect(prompt).toContain('這家公司值得擁有嗎');
    expect(prompt).toContain('現在是好價格、好時機嗎');
    expect(prompt).toContain('PER 22.5');
    expect(prompt).toContain('近 3 月營收 YoY');
    expect(prompt).toContain('季報落後最多 45 天');
    expect(prompt).toContain('月營收最多 10 天');
    expect(prompt).toContain('非即時');
    expect(prompt).toContain('thesis');
    expect(prompt).toContain('catalysts');
    expect(prompt).toContain('invalidation_conditions');
    expect(prompt).toContain('2330');
    expect(prompt).toContain('趨勢延續');
  });

  it('states default -7% and -10% hard floor', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
    );
    expect(prompt).toContain('-7%');
    expect(prompt).toContain('-10%');
  });

  it('shows 基本面資料不足 when snapshot missing', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], '基本面資料不足',
    );
    expect(prompt).toContain('基本面資料不足');
  });

  it('shows placeholder when no learning cases', () => {
    const prompt = buildSonnetPrompt(
      '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
    );
    expect(prompt).toContain('（無歷史案例）');
  });
});

describe('clampStopLoss', () => {
  it('leaves stop_loss within band untouched', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: 770 };
    expect(clampStopLoss(result).stop_loss).toBe(770);
  });

  it('clamps stop_loss to -10% of midpoint when LLM goes deeper', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: 700 };
    expect(clampStopLoss(result).stop_loss).toBe(729);
  });

  it('clamps stop_loss to -10% when only entry_low is present', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 100, entry_high: null, stop_loss: 89 };
    expect(clampStopLoss(result).stop_loss).toBe(90);
  });

  it('no clamp when entry bounds null', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: null, entry_high: null, stop_loss: 100 };
    expect(clampStopLoss(result).stop_loss).toBe(100);
  });

  it('handles null stop_loss', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: null };
    expect(clampStopLoss(result).stop_loss).toBeNull();
  });

  it('rounds clamp to 2 decimals', () => {
    const result: AnalysisResult = { ...MOCK_ANALYSIS, entry_low: 100, entry_high: 103, stop_loss: 80 };
    expect(clampStopLoss(result).stop_loss).toBe(91.35);
  });
});

describe('parseAnalysisResult', () => {
  it('parses a valid v2 object and forces take_profit to null', () => {
    const raw = JSON.stringify({ ...MOCK_ANALYSIS, take_profit: 999 });
    const parsed = parseAnalysisResult(raw);
    expect(parsed.take_profit).toBeNull();
    expect(parsed.thesis).toContain('CoWoS');
    expect(parsed.catalysts).toEqual(['CoWoS 擴產', '法人連續買超']);
    expect(parsed.invalidation_conditions.length).toBe(2);
  });

  it('accepts reduce action', () => {
    const raw = JSON.stringify({ ...MOCK_ANALYSIS, action: 'reduce' });
    expect(parseAnalysisResult(raw).action).toBe('reduce');
  });

  it('rejects missing required v2 fields (thesis)', () => {
    const bad = { ...MOCK_ANALYSIS } as Partial<AnalysisResult>;
    delete bad.thesis;
    expect(() => parseAnalysisResult(JSON.stringify(bad))).toThrow(/thesis/);
  });

  it('rejects catalysts that is not an array', () => {
    const raw = JSON.stringify({ ...MOCK_ANALYSIS, catalysts: 'oops' });
    expect(() => parseAnalysisResult(raw)).toThrow(/catalysts/);
  });

  it('truncates overlong v2 text fields instead of rejecting the recommendation', () => {
    const raw = JSON.stringify({
      ...MOCK_ANALYSIS,
      thesis: '投資論點'.repeat(500),
      catalysts: ['催化劑'.repeat(100), '短催化'],
      invalidation_conditions: ['失效條件'.repeat(100)],
    });

    const parsed = parseAnalysisResult(raw);

    expect(parsed.thesis.length).toBeLessThanOrEqual(1000);
    expect(parsed.catalysts[0]!.length).toBeLessThanOrEqual(200);
    expect(parsed.catalysts[1]).toBe('短催化');
    expect(parsed.invalidation_conditions[0]!.length).toBeLessThanOrEqual(200);
  });
});

describe('runSonnetAnalysis', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    (env as unknown as { CF_AIG_TOKEN: string }).CF_AIG_TOKEN = 'test-aig-token';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('parses v2 fields and forces take_profit to null', async () => {
    globalThis.fetch = async () => mockDeepSeekResponse({ ...MOCK_ANALYSIS, take_profit: 950 });

    const result = await runSonnetAnalysis(
      env, '2330', '台積電',
      { close: 805, change_pct: 1.5 },
      'macd_golden_cross', '外資 +5000',
      { mentions_24h: 10, mentions_7d_avg: 5, sentiment: 0.6 },
      MOCK_CLEANSE, ['macd_golden_cross'], 3.5, [], SNAPSHOT_FULL,
    );

    expect(result.action).toBe('buy');
    expect(result.take_profit).toBeNull();
    expect(result.thesis).toContain('CoWoS');
    expect(result.catalysts.length).toBe(2);
  });

  it('clamps stop_loss returned by the API', async () => {
    globalThis.fetch = async () =>
      mockDeepSeekResponse({ ...MOCK_ANALYSIS, entry_low: 800, entry_high: 820, stop_loss: 700 });

    const result = await runSonnetAnalysis(
      env, '2330', '台積電',
      { close: 805, change_pct: 0 },
      '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
      MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
    );
    expect(result.stop_loss).toBe(729);
  });

  it('throws on DeepSeek API error', async () => {
    globalThis.fetch = async () => new Response('server error', { status: 500 });

    await expect(
      runSonnetAnalysis(
        env, '2330', '台積電',
        { close: 805, change_pct: 0 },
        '', '', { mentions_24h: 0, mentions_7d_avg: 0, sentiment: 0 },
        MOCK_CLEANSE, [], 0, [], SNAPSHOT_FULL,
      ),
    ).rejects.toThrow('DeepSeek API error 500');
  });
});
