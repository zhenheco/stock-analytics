import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchNewsSentiment } from '../../src/ingest/alphavantage';
import type { NormalizedNews } from '../../src/ingest/types';

const MOCK_RESPONSE = {
  items: '1',
  feed: [
    {
      title: 'NVDA surges on AI demand',
      url: 'https://example.com/nvda-surge',
      time_published: '20260409T203000',
      summary: 'NVIDIA stock reaches new highs',
      source: 'Reuters',
      overall_sentiment_score: 0.75,
      ticker_sentiment: [
        { ticker: 'NVDA', ticker_sentiment_score: 0.8 },
        { ticker: 'AAPL', ticker_sentiment_score: 0.3 },
      ],
    },
  ],
};

const TICKER_MAP: Record<string, string[]> = {
  NVDA: ['2379'],
  AAPL: ['2330', '3711'],
};

describe('fetchNewsSentiment', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('parses feed item into NormalizedNews with correct fields', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(MOCK_RESPONSE), { status: 200 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const results = await fetchNewsSentiment('test-key', ['NVDA', 'AAPL'], TICKER_MAP);

    expect(results).toHaveLength(1);
    const item = results[0]!;
    expect(item.source).toBe('alphavantage:reuters');
    expect(item.title).toBe('NVDA surges on AI demand');
    expect(item.summary).toBe('NVIDIA stock reaches new highs');
    expect(item.sentiment).toBe(0.75);
    expect(item.published_at).toBe('2026-04-09T20:30:00Z');
    expect(item.url).toBe('https://example.com/nvda-surge');
    // related_tw_symbols should combine from ticker_sentiment entries
    expect(item.related_tw_symbols).toEqual(expect.arrayContaining(['2379', '2330', '3711']));
    expect(item.related_tw_symbols).toHaveLength(3);

    // Verify fetch was called with correct URL
    expect(mockFetch).toHaveBeenCalledOnce();
    const calledUrl = mockFetch.mock.calls[0]?.[0] as string;
    expect(calledUrl).toContain('function=NEWS_SENTIMENT');
    expect(calledUrl).toContain('tickers=NVDA,AAPL');
    expect(calledUrl).toContain('apikey=test-key');
  });

  it('returns empty array for empty feed', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: '0', feed: [] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const results = await fetchNewsSentiment('test-key', ['NVDA'], TICKER_MAP);
    expect(results).toEqual([]);
  });

  it('returns empty array when feed is missing', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: '0' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const results = await fetchNewsSentiment('test-key', ['NVDA'], TICKER_MAP);
    expect(results).toEqual([]);
  });
});
