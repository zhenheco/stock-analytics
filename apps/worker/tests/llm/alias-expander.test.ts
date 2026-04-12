import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import '../apply-migrations';
import type { Env } from '../../src/env';
import {
  ALIAS_EXPANDER_VERSION,
  buildAliasExpansionPrompt,
  expandAliases,
  parseAliasExpansionResponse,
} from '../../src/llm/alias-expander';

const mockEnv = {
  ...env,
  AI_GATEWAY_URL: 'https://gateway.ai.cloudflare.com/v1/acc/stock/compat/chat/completions',
  CF_AIG_TOKEN: 'fake-aig',
} as unknown as Env;

describe('buildAliasExpansionPrompt', () => {
  it('includes stock symbol, name, and industry', () => {
    const prompt = buildAliasExpansionPrompt({
      symbol: '2330',
      name: '台積電',
      industry: '半導體業',
    });

    expect(prompt).toContain('2330');
    expect(prompt).toContain('台積電');
    expect(prompt).toContain('半導體業');
    expect(prompt).toContain('english_name');
    expect(prompt).toContain('abbreviations');
    expect(prompt).toContain('product_aliases');
  });

  it('handles null industry gracefully', () => {
    const prompt = buildAliasExpansionPrompt({
      symbol: '0050',
      name: '元大台灣50',
      industry: null,
    });

    expect(prompt).toContain('0050');
    expect(prompt).toContain('未分類');
  });
});

describe('parseAliasExpansionResponse', () => {
  it('parses valid JSON output', () => {
    const result = parseAliasExpansionResponse(
      JSON.stringify({
        english_name: 'TSMC',
        abbreviations: ['台積'],
        product_aliases: ['先進製程'],
      }),
    );

    expect(result).toEqual({
      english_name: 'TSMC',
      abbreviations: ['台積'],
      product_aliases: ['先進製程'],
      prompt_version: ALIAS_EXPANDER_VERSION,
    });
  });

  it('normalizes blank english_name and filters non-string aliases', () => {
    const result = parseAliasExpansionResponse(
      JSON.stringify({
        english_name: '   ',
        abbreviations: ['發哥', 123, null],
        product_aliases: ['天璣', {}, ''],
      }),
    );

    expect(result.english_name).toBeNull();
    expect(result.abbreviations).toEqual(['發哥']);
    expect(result.product_aliases).toEqual(['天璣', '']);
  });

  it('throws on invalid JSON or missing arrays', () => {
    expect(() => parseAliasExpansionResponse('not json')).toThrow();
    expect(() =>
      parseAliasExpansionResponse(JSON.stringify({ english_name: 'Foxconn' })),
    ).toThrow(/abbreviations/);
  });
});

describe('expandAliases', () => {
  beforeEach(async () => {
    await env.DB.prepare(`DELETE FROM prompt_versions WHERE version_key = ?`).bind(ALIAS_EXPANDER_VERSION).run();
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
                    english_name: 'TSMC',
                    abbreviations: ['台積'],
                    product_aliases: ['先進製程'],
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

  it('returns parsed aliases and seeds prompt_versions idempotently', async () => {
    const first = await expandAliases(mockEnv, {
      symbol: '2330',
      name: '台積電',
      industry: '半導體業',
    });
    const second = await expandAliases(mockEnv, {
      symbol: '2330',
      name: '台積電',
      industry: '半導體業',
    });

    expect(first.prompt_version).toBe(ALIAS_EXPANDER_VERSION);
    expect(second.english_name).toBe('TSMC');

    const row = await env.DB
      .prepare(`SELECT version_key, model FROM prompt_versions WHERE version_key = ?`)
      .bind(ALIAS_EXPANDER_VERSION)
      .first<{ version_key: string; model: string }>();
    expect(row).toEqual({
      version_key: ALIAS_EXPANDER_VERSION,
      model: 'deepseek/deepseek-chat',
    });
  });
});
