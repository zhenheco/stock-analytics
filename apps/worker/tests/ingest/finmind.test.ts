import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  fetchTaiwanStockPrice,
  fetchInstitutionalInvestors,
  fetchSymbolDaily,
} from '../../src/ingest/finmind';

describe('FinMind client', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('fetchTaiwanStockPrice', () => {
    it('maps FinMind price response to NormalizedPriceRow[]', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 200,
            msg: 'success',
            data: [
              {
                stock_id: '2330',
                date: '2024-01-02',
                open: 580,
                max: 585,
                min: 578,
                close: 583,
                Trading_Volume: 25000000,
              },
            ],
          }),
        ),
      );
      vi.stubGlobal('fetch', mockFetch);

      const rows = await fetchTaiwanStockPrice('test-token', '2330', '2024-01-02', '2024-01-02');
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.symbol).toBe('2330');
      expect(row.date).toBe('2024-01-02');
      expect(row.open).toBe(580);
      expect(row.high).toBe(585);
      expect(row.low).toBe(578);
      expect(row.close).toBe(583);
      expect(row.volume).toBe(25000000);
      expect(row.foreign_buy).toBeNull();
      expect(row.trust_buy).toBeNull();
      expect(row.dealer_buy).toBeNull();
    });

    it('throws on FinMind status !== 200', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 402,
            msg: 'request limit exceeded',
            data: [],
          }),
        ),
      );
      vi.stubGlobal('fetch', mockFetch);

      await expect(
        fetchTaiwanStockPrice('test-token', '2330', '2024-01-02', '2024-01-02'),
      ).rejects.toThrow('FinMind API error');
    });
  });

  describe('fetchInstitutionalInvestors', () => {
    it('calculates net buy deltas grouped by date', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 200,
            msg: 'success',
            data: [
              { date: '2024-01-02', name: 'Foreign_Investor', buy: 10000, sell: 3000 },
              { date: '2024-01-02', name: 'Investment_Trust', buy: 5000, sell: 1000 },
              { date: '2024-01-02', name: 'Dealer_Self', buy: 2000, sell: 500 },
              { date: '2024-01-02', name: 'Dealer_Hedging', buy: 1000, sell: 200 },
            ],
          }),
        ),
      );
      vi.stubGlobal('fetch', mockFetch);

      const result = await fetchInstitutionalInvestors('test-token', '2330', '2024-01-02', '2024-01-02');
      expect(result.size).toBe(1);
      const entry = result.get('2024-01-02');
      expect(entry).toBeDefined();
      expect(entry!.foreign_buy).toBe(7000); // 10000 - 3000
      expect(entry!.trust_buy).toBe(4000);   // 5000 - 1000
      expect(entry!.dealer_buy).toBe(2300);  // (2000-500) + (1000-200)
    });
  });

  describe('fetchSymbolDaily', () => {
    it('merges price + institutional data via Promise.all', async () => {
      const mockFetch = vi.fn()
        // First call: TaiwanStockPrice
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              status: 200,
              msg: 'success',
              data: [
                {
                  stock_id: '2330',
                  date: '2024-01-02',
                  open: 580,
                  max: 585,
                  min: 578,
                  close: 583,
                  Trading_Volume: 25000000,
                },
              ],
            }),
          ),
        )
        // Second call: Institutional investors
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              status: 200,
              msg: 'success',
              data: [
                { date: '2024-01-02', name: 'Foreign_Investor', buy: 10000, sell: 3000 },
                { date: '2024-01-02', name: 'Investment_Trust', buy: 5000, sell: 1000 },
                { date: '2024-01-02', name: 'Dealer_Self', buy: 2000, sell: 500 },
                { date: '2024-01-02', name: 'Dealer_Hedging', buy: 1000, sell: 200 },
              ],
            }),
          ),
        );
      vi.stubGlobal('fetch', mockFetch);

      const rows = await fetchSymbolDaily('test-token', '2330', '2024-01-02', '2024-01-02');
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.symbol).toBe('2330');
      expect(row.open).toBe(580);
      expect(row.foreign_buy).toBe(7000);
      expect(row.trust_buy).toBe(4000);
      expect(row.dealer_buy).toBe(2300);
    });
  });
});
