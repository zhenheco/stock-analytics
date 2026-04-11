import type { Env } from '../env';

/**
 * Whitelist of sensitive factor keys — must match sensitive_factor_catalog seed (migration 0005).
 * LLM is asked to pick from this whitelist only; unknown factors are dropped during parse.
 */
export const FACTOR_WHITELIST = [
  'oil_price',
  'dram_spot',
  'nand_spot',
  'usd_twd',
  'freight_baltic',
  'freight_container',
  'power_rate',
  'copper_lme',
  'nickel_lme',
  'defense_budget',
  'ai_server_capex',
  'low_earth_satellite',
  'us_chip_sanction',
  'fed_rate_direction',
  'taiex_liquidity',
] as const;

export const STOCK_PROFILE_PROMPT_VERSION = 'stock_profile_structurer_v1';

export interface StockBasic {
  symbol: string;
  name: string;
  industry: string | null;
}

export interface StructuredProfile {
  key_products: string[];
  sensitive_factors: string[];
  prompt_version: string;
}

export function buildStockProfilePrompt(stock: StockBasic): string {
  return `你是台股產業分析師。請從下列上市櫃公司資料，輸出純 JSON（禁止 markdown）：

【股票】${stock.symbol} ${stock.name}
【產業】${stock.industry ?? '未分類'}

請輸出兩個欄位：

1. "key_products"：這家公司主要做什麼？列出 2-5 個簡短名詞（每個 2-10 字），例：「晶圓代工」「AI 伺服器」「車用面板」。避免抽象詞。
2. "sensitive_factors"：這家公司對哪些宏觀因子最敏感？必須從以下白名單挑選，不可自創，不確定就不填：
${FACTOR_WHITELIST.map((f) => `   - ${f}`).join('\n')}

若產業資訊不足以判斷，"sensitive_factors" 輸出空陣列即可，不可亂猜。

輸出格式：
{"key_products": ["..."], "sensitive_factors": ["..."]}`;
}

export function parseStockProfileResponse(raw: string): StructuredProfile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`stock profile response is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('stock profile response must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.key_products)) {
    throw new Error('stock profile response missing key_products array');
  }
  if (!Array.isArray(obj.sensitive_factors)) {
    throw new Error('stock profile response missing sensitive_factors array');
  }
  const whitelist = new Set<string>(FACTOR_WHITELIST);
  const filteredFactors = obj.sensitive_factors.filter(
    (f): f is string => typeof f === 'string' && whitelist.has(f),
  );
  const keyProducts = obj.key_products
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim());
  return {
    key_products: keyProducts,
    sensitive_factors: filteredFactors,
    prompt_version: STOCK_PROFILE_PROMPT_VERSION,
  };
}

export async function structureStockProfile(
  env: Env,
  stock: StockBasic,
): Promise<StructuredProfile> {
  const prompt = buildStockProfilePrompt(stock);
  const res = await fetch(env.AI_GATEWAY_URL, {
    method: 'POST',
    headers: {
      'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 512,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是台股產業分析師。只輸出 JSON。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`stock profile LLM error ${res.status}: ${text}`);
  }

  const api = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
  };
  const content = api.choices[0]?.message?.content;
  if (!content) {
    throw new Error('stock profile LLM returned empty content');
  }
  return parseStockProfileResponse(content);
}
