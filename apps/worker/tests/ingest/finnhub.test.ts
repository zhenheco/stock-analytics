import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchCompanyNews, tickerToTwSymbols } from '../../src/ingest/finnhub';

describe('Finnhub client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('fetchCompanyNews', () => {
    it('maps Finnhub response to NormalizedNews[]', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify([
            {
              category: 'technology',
              datetime: 1704153600, // 2024-01-02T00:00:00Z
              headline: 'NVDA hits record high',
              summary: 'Nvidia stock surges on AI demand',
              source: 'Reuters',
              url: 'https://example.com/news/1',
              related: 'NVDA',
              id: 12345,
              image: 'https://example.com/img.jpg',
            },
          ]),
          { status: 200 },
        ),
      );
      vi.stubGlobal('fetch', mockFetch);

      const news = await fetchCompanyNews('test-key', 'NVDA', '2024-01-02', '2024-01-02');
      expect(news).toHaveLength(1);
      const item = news[0]!;
      expect(item.source).toBe('finnhub:reuters');
      expect(item.title).toBe('NVDA hits record high');
      expect(item.summary).toBe('Nvidia stock surges on AI demand');
      expect(item.url).toBe('https://example.com/news/1');
      expect(item.published_at).toBe('2024-01-02T00:00:00.000Z');
      expect(item.sentiment).toBeNull();
      expect(item.related_tw_symbols).toEqual(tickerToTwSymbols['NVDA'] ?? []);
    });

    it('returns empty array when Finnhub returns empty', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify([]), { status: 200 }),
      );
      vi.stubGlobal('fetch', mockFetch);

      const news = await fetchCompanyNews('test-key', 'AAPL', '2024-01-02', '2024-01-02');
      expect(news).toEqual([]);
    });

    it('throws on HTTP 429', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response('Rate limit exceeded', { status: 429 }),
      );
      vi.stubGlobal('fetch', mockFetch);

      await expect(
        fetchCompanyNews('test-key', 'NVDA', '2024-01-02', '2024-01-02'),
      ).rejects.toThrow('Finnhub API error (429)');
    });
  });
});
