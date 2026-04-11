import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import type { Env } from '../../src/env';
import {
  structureStockProfile,
  buildStockProfilePrompt,
  parseStockProfileResponse,
  FACTOR_WHITELIST,
  STOCK_PROFILE_PROMPT_VERSION,
} from '../../src/llm/stock-profile-structurer';

const mockEnv = {
  AI_GATEWAY_URL: 'https://gateway.ai.cloudflare.com/v1/acc/stock/compat/chat/completions',
  CF_AIG_TOKEN: 'fake-aig',
} as unknown as Env;

describe('buildStockProfilePrompt', () => {
  it('includes stock name + symbol + industry', () => {
    const p = buildStockProfilePrompt({
      symbol: '2330',
      name: '台積電',
      industry: '半導體業',
    });
    expect(p).toContain('2330');
    expect(p).toContain('台積電');
    expect(p).toContain('半導體業');
  });

  it('embeds the full factor whitelist', () => {
    const p = buildStockProfilePrompt({
      symbol: '2330',
      name: '台積電',
      industry: null,
    });
    for (const factor of FACTOR_WHITELIST) {
      expect(p).toContain(factor);
    }
  });

  it('handles null industry gracefully', () => {
    const p = buildStockProfilePrompt({
      symbol: '0050',
      name: '元大台灣50',
      industry: null,
    });
    expect(p).toContain('0050');
  });
});

describe('parseStockProfileResponse', () => {
  it('parses valid JSON output with key_products + sensitive_factors', () => {
    const result = parseStockProfileResponse(
      JSON.stringify({
        key_products: ['晶圓代工', '先進製程'],
        sensitive_factors: ['us_chip_sanction', 'usd_twd'],
      }),
    );
    expect(result.key_products).toEqual(['晶圓代工', '先進製程']);
    expect(result.sensitive_factors).toEqual(['us_chip_sanction', 'usd_twd']);
  });

  it('drops factors not in whitelist', () => {
    const result = parseStockProfileResponse(
      JSON.stringify({
        key_products: ['a', 'b'],
        sensitive_factors: ['oil_price', 'fake_factor', 'dram_spot'],
      }),
    );
    expect(result.sensitive_factors).toEqual(['oil_price', 'dram_spot']);
  });

  it('handles empty arrays', () => {
    const result = parseStockProfileResponse(
      JSON.stringify({ key_products: [], sensitive_factors: [] }),
    );
    expect(result.key_products).toEqual([]);
    expect(result.sensitive_factors).toEqual([]);
  });

  it('throws on invalid JSON', () => {
    expect(() => parseStockProfileResponse('not json')).toThrow();
  });

  it('throws when key_products missing', () => {
    expect(() =>
      parseStockProfileResponse(JSON.stringify({ sensitive_factors: [] })),
    ).toThrow(/key_products/);
  });
});

describe('structureStockProfile', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toBe(mockEnv.AI_GATEWAY_URL);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    key_products: ['晶圓代工'],
                    sensitive_factors: ['us_chip_sanction'],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns parsed profile + version tag', async () => {
    const result = await structureStockProfile(mockEnv, {
      symbol: '2330',
      name: '台積電',
      industry: '半導體業',
    });
    expect(result.key_products).toEqual(['晶圓代工']);
    expect(result.sensitive_factors).toEqual(['us_chip_sanction']);
    expect(result.prompt_version).toBe(STOCK_PROFILE_PROMPT_VERSION);
  });

  it('throws on LLM non-200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('server error', { status: 500 })),
    );
    await expect(
      structureStockProfile(mockEnv, { symbol: '2330', name: '台積電', industry: null }),
    ).rejects.toThrow(/500/);
  });
});
