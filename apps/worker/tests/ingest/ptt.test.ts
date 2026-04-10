import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parsePttIndex, extractMentionedSymbols, fetchPttStockIndex } from '../../src/ingest/ptt';

const SAMPLE_HTML = `
<div class="r-list-container action-bar-margin bbs-screen">
  <div class="r-ent">
    <div class="title">
      <a href="/bbs/Stock/M.1759993200.A.001.html">[標的] 2330 台積電 多</a>
    </div>
    <div class="meta"><div class="author">user1</div><div class="date"> 4/09</div></div>
  </div>
  <div class="r-ent">
    <div class="title">
      <a href="/bbs/Stock/M.1759993300.A.002.html">[新聞] 鴻海 2317 與 NVDA 合作</a>
    </div>
    <div class="meta"><div class="author">user2</div><div class="date"> 4/09</div></div>
  </div>
  <div class="r-ent">
    <div class="title">(本文已被刪除)</div>
  </div>
</div>`;

describe('parsePttIndex', () => {
  it('extracts 2 posts and ignores deleted', () => {
    const results = parsePttIndex(SAMPLE_HTML);

    expect(results).toHaveLength(2);

    const first = results[0]!;
    expect(first.source).toBe('ptt');
    expect(first.url).toBe('https://www.ptt.cc/bbs/Stock/M.1759993200.A.001.html');
    expect(first.title).toBe('[標的] 2330 台積電 多');
    expect(first.mentioned_symbols).toEqual(['2330']);

    const second = results[1]!;
    expect(second.url).toBe('https://www.ptt.cc/bbs/Stock/M.1759993300.A.002.html');
    expect(second.title).toBe('[新聞] 鴻海 2317 與 NVDA 合作');
    expect(second.mentioned_symbols).toEqual(['2317']);
  });
});

describe('extractMentionedSymbols', () => {
  it('finds 4-digit TW stock codes', () => {
    expect(extractMentionedSymbols('2330 台積電 多')).toEqual(['2330']);
    expect(extractMentionedSymbols('鴻海 2317 與 NVDA 合作')).toEqual(['2317']);
  });

  it('finds multiple codes', () => {
    expect(extractMentionedSymbols('2330 vs 2454 比較')).toEqual(['2330', '2454']);
  });

  it('rejects codes starting with 0', () => {
    expect(extractMentionedSymbols('0001 不是股票')).toEqual([]);
  });

  it('returns empty for no matches', () => {
    expect(extractMentionedSymbols('no stocks here')).toEqual([]);
  });

  it('deduplicates', () => {
    expect(extractMentionedSymbols('2330 好棒 2330 讚')).toEqual(['2330']);
  });
});

describe('fetchPttStockIndex', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches with over18 cookie and returns NormalizedPost[]', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(SAMPLE_HTML, { status: 200 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const results = await fetchPttStockIndex();
    expect(results).toHaveLength(2);
    expect(results[0]!.source).toBe('ptt');

    // Verify cookie header
    const calledOptions = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(calledOptions?.headers).toBeDefined();
    const headers = calledOptions!.headers as Record<string, string>;
    expect(headers['cookie'] ?? headers['Cookie']).toContain('over18=1');
  });
});
