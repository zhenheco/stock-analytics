import type { Env } from '../env';

export const ALIAS_EXPANDER_VERSION = 'alias_expander_v1';

export interface AliasExpansionInput {
  symbol: string;
  name: string;
  industry: string | null;
}

export interface AliasExpansionResult {
  english_name: string | null;
  abbreviations: string[];
  product_aliases: string[];
  prompt_version: string;
}

export function buildAliasExpansionPrompt(input: AliasExpansionInput): string {
  return `你是台股產業研究員。請為下列公司產出常見別名/簡稱，用於新聞 entity resolution。

【股票】${input.symbol} ${input.name}
【產業】${input.industry ?? '未分類'}

輸出純 JSON：
{
  "english_name": "公司英文名或英文常用稱呼（如 TSMC / Foxconn / ASUS），沒有就 null",
  "abbreviations": ["常見中文簡稱（如台積、聯發科→發哥），最多5個"],
  "product_aliases": ["主力產品或子品牌（如 iPhone 之於鴻海、GeForce 之於某些供應鏈），最多3個，不確定就空陣列"]
}

規則：
- 只寫確定的、在新聞中會出現的別名
- 不可自創，不確定就不填
- abbreviations 和 product_aliases 都可以是空陣列`;
}

export function parseAliasExpansionResponse(raw: string): AliasExpansionResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`alias expansion response is not valid JSON: ${(err as Error).message}`);
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('alias expansion response must be an object');
  }

  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.abbreviations)) {
    throw new Error('alias expansion response missing abbreviations array');
  }
  if (!Array.isArray(obj.product_aliases)) {
    throw new Error('alias expansion response missing product_aliases array');
  }

  const englishName =
    typeof obj.english_name === 'string' && obj.english_name.trim().length > 0
      ? obj.english_name.trim()
      : null;

  return {
    english_name: englishName,
    abbreviations: obj.abbreviations.filter((alias): alias is string => typeof alias === 'string'),
    product_aliases: obj.product_aliases.filter(
      (alias): alias is string => typeof alias === 'string',
    ),
    prompt_version: ALIAS_EXPANDER_VERSION,
  };
}

async function ensureAliasExpanderPromptVersion(env: Env): Promise<void> {
  await env.DB
    .prepare(
      `INSERT OR IGNORE INTO prompt_versions (version_key, prompt_text, model, params, notes)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(
      ALIAS_EXPANDER_VERSION,
      'See src/llm/alias-expander.ts buildAliasExpansionPrompt; outputs english_name, abbreviations[], product_aliases[] for entity resolution alias expansion.',
      'deepseek/deepseek-chat',
      JSON.stringify({
        max_tokens: 512,
        temperature: 0.2,
        response_format: 'json_object',
      }),
      'Lazy-seeded by alias expander before first LLM call.',
    )
    .run();
}

export async function expandAliases(
  env: Env,
  stock: AliasExpansionInput,
): Promise<AliasExpansionResult> {
  await ensureAliasExpanderPromptVersion(env);

  const prompt = buildAliasExpansionPrompt(stock);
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
        { role: 'system', content: '你是台股產業研究員。只輸出 JSON。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`alias expansion LLM error ${res.status}: ${text}`);
  }

  const api = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
  };
  const content = api.choices[0]?.message?.content;
  if (!content) {
    throw new Error('alias expansion LLM returned empty content');
  }
  return parseAliasExpansionResponse(content);
}
