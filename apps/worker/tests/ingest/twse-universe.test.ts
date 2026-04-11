import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fetchTaiwanUniverse, type UniverseRow } from '../../src/ingest/twse-universe';

const FINMIND_URL = 'https://api.finmindtrade.com/api/v4/data';

const mockResponse = {
  status: 200,
  msg: 'success',
  data: [
    { industry_category: '半導體業', stock_id: '2330', stock_name: '台積電', type: 'twse', date: '2026-04-11' },
    { industry_category: '半導體業', stock_id: '2454', stock_name: '聯發科', type: 'twse', date: '2026-04-11' },
    { industry_category: '其他電子業', stock_id: '3706', stock_name: '神達', type: 'twse', date: '2026-04-11' },
    { industry_category: '光電業', stock_id: '5248', stock_name: '景傳', type: 'tpex', date: '2026-04-11' },
    { industry_category: null, stock_id: '0050', stock_name: '元大台灣50', type: 'twse', date: '2026-04-11' },
    { industry_category: '半導體業', stock_id: 'XXXY', stock_name: '', type: 'twse', date: '2026-04-11' },
  ],
};

describe('fetchTaiwanUniverse', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toContain('TaiwanStockInfo');
        expect(url).toContain(FINMIND_URL);
        return new Response(JSON.stringify(mockResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps FinMind response to UniverseRow and filters empty names', async () => {
    const rows = await fetchTaiwanUniverse('dummy-token');
    expect(rows).toHaveLength(5);
    const tsmc = rows.find((r) => r.symbol === '2330');
    expect(tsmc).toEqual<UniverseRow>({
      symbol: '2330',
      name: '台積電',
      market: 'TWSE',
      industry: '半導體業',
      sub_industry: null,
    });
  });

  it('correctly maps tpex → TPEx market code', async () => {
    const rows = await fetchTaiwanUniverse('dummy-token');
    const kingtech = rows.find((r) => r.symbol === '5248');
    expect(kingtech?.market).toBe('TPEx');
  });

  it('handles null industry gracefully', async () => {
    const rows = await fetchTaiwanUniverse('dummy-token');
    const etf = rows.find((r) => r.symbol === '0050');
    expect(etf?.industry).toBeNull();
  });

  it('throws on non-200 FinMind status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ status: 402, msg: 'token invalid', data: [] }), {
          status: 200,
        }),
      ),
    );
    await expect(fetchTaiwanUniverse('bad-token')).rejects.toThrow(/FinMind.*402/);
  });
});
