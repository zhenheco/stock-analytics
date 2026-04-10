import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseRssFeed, fetchRssFeed, DEFAULT_FEEDS } from '../../src/ingest/rss';

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Reuters Markets</title>
    <item>
      <title><![CDATA[NVDA hits record]]></title>
      <link>https://www.reuters.com/article/nvda-record</link>
      <description><![CDATA[NVIDIA reaches new high as AI demand accelerates]]></description>
      <pubDate>Wed, 09 Apr 2026 20:30:00 GMT</pubDate>
    </item>
    <item>
      <title>Fed signals hawkish</title>
      <link>https://www.reuters.com/fed-hawkish</link>
      <description>Powell hints at rate hold</description>
      <pubDate>Wed, 09 Apr 2026 18:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

describe('parseRssFeed', () => {
  it('extracts 2 items with correct fields', () => {
    const results = parseRssFeed(SAMPLE_RSS, 'reuters');

    expect(results).toHaveLength(2);

    const first = results[0]!;
    expect(first.source).toBe('reuters');
    expect(first.title).toBe('NVDA hits record');
    expect(first.url).toBe('https://www.reuters.com/article/nvda-record');
    expect(first.summary).toBe('NVIDIA reaches new high as AI demand accelerates');
    expect(first.published_at).toBe(new Date('Wed, 09 Apr 2026 20:30:00 GMT').toISOString());
    expect(first.related_tw_symbols).toEqual([]);
    expect(first.sentiment).toBeNull();

    const second = results[1]!;
    expect(second.source).toBe('reuters');
    expect(second.title).toBe('Fed signals hawkish');
    expect(second.url).toBe('https://www.reuters.com/fed-hawkish');
    expect(second.summary).toBe('Powell hints at rate hold');
    expect(second.published_at).toBe(new Date('Wed, 09 Apr 2026 18:00:00 GMT').toISOString());
  });
});

describe('fetchRssFeed', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches and parses RSS feed', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(SAMPLE_RSS, { status: 200 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const results = await fetchRssFeed('https://example.com/rss', 'reuters');
    expect(results).toHaveLength(2);
    expect(results[0]!.title).toBe('NVDA hits record');
  });

  it('throws on HTTP error', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response('Not Found', { status: 404 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    await expect(fetchRssFeed('https://example.com/rss', 'reuters'))
      .rejects.toThrow();
  });
});

describe('DEFAULT_FEEDS', () => {
  it('contains at least 3 feeds', () => {
    expect(DEFAULT_FEEDS.length).toBeGreaterThanOrEqual(3);
  });

  it('each feed has url and source', () => {
    for (const feed of DEFAULT_FEEDS) {
      expect(feed.url).toBeTruthy();
      expect(feed.source).toBeTruthy();
    }
  });
});
