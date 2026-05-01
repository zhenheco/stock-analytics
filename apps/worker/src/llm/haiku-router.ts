import type { Env } from '../env';

export const HAIKU_ROUTER_PROMPT_VERSION = 'nl_router_v2_aig_deepseek';
export const ALLOWED_NL_INTENTS = [
  'track',
  'untrack',
  'paper_buy',
  'paper_sell',
  'position',
  'pnl',
  'liquidate',
  'unknown',
] as const;

export type AllowedNlIntent = (typeof ALLOWED_NL_INTENTS)[number];

export interface HaikuRouterResult {
  intent: AllowedNlIntent;
  args: Record<string, unknown>;
  confidence: number;
  ambiguity_note?: string;
}

interface OpenAiCompatResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  error?: {
    message?: string;
  };
}

function buildRouterPrompt(rawMessage: string, userId: string): string {
  return [
    '你是台股 Discord 助手的自然語言指令解析器。',
    '任務：把使用者訊息轉成單一 JSON 物件，不要輸出 markdown，不要輸出額外說明。',
    '允許的 intent 只有：track, untrack, paper_buy, paper_sell, position, pnl, liquidate, unknown。',
    'args 只允許以下 keys：symbol, symbol_name, qty, price, stop_loss_pct, take_profit_pct。',
    'symbol 請優先輸出股票代號；若使用者只講中文公司名且無法確定代號，可輸出 symbol_name。',
    'qty 必須是整數股數；price / stop_loss_pct / take_profit_pct 必須是數字。',
    '如果不是股票操作意圖、資訊不足、或有歧義，請用 unknown 或降低 confidence，並在 ambiguity_note 寫原因。',
    'confidence 請輸出 0 到 1 的數字。',
    '',
    '輸出格式：',
    '{"intent":"track","args":{"symbol":"2330"},"confidence":0.95,"ambiguity_note":""}',
    '',
    '範例：',
    '使用者：「幫我關注 2330」',
    '{"intent":"track","args":{"symbol":"2330"},"confidence":0.95,"ambiguity_note":""}',
    '使用者：「關注台積電」',
    '{"intent":"track","args":{"symbol_name":"台積電"},"confidence":0.90,"ambiguity_note":"使用者提供的是公司名，需由系統做代號解析"}',
    '使用者：「模擬買 2330 100 股 600」',
    '{"intent":"paper_buy","args":{"symbol":"2330","qty":100,"price":600},"confidence":0.90,"ambiguity_note":""}',
    '使用者：「今天賺多少」',
    '{"intent":"pnl","args":{},"confidence":0.85,"ambiguity_note":""}',
    '使用者：「晚餐吃啥」',
    '{"intent":"unknown","args":{},"confidence":0.99,"ambiguity_note":"與股票助理無關"}',
    '',
    `Discord user_id: ${userId}`,
    `使用者訊息：${rawMessage}`,
  ].join('\n');
}

function parseRouterResponse(text: string): HaikuRouterResult {
  const parsed = JSON.parse(text) as Record<string, unknown>;

  const intent = parsed.intent;
  const args = parsed.args;
  const confidence = parsed.confidence;
  const ambiguityNote = parsed.ambiguity_note;

  if (typeof intent !== 'string') {
    throw new Error('Haiku router returned non-string intent');
  }
  if (!ALLOWED_NL_INTENTS.includes(intent as AllowedNlIntent)) {
    throw new Error(`Haiku router returned unsupported intent: ${intent}`);
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Haiku router returned invalid args');
  }
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    throw new Error('Haiku router returned invalid confidence');
  }
  if (
    ambiguityNote !== undefined &&
    ambiguityNote !== null &&
    typeof ambiguityNote !== 'string'
  ) {
    throw new Error('Haiku router returned invalid ambiguity_note');
  }

  return {
    intent: intent as AllowedNlIntent,
    args: args as Record<string, unknown>,
    confidence,
    ambiguity_note: typeof ambiguityNote === 'string' ? ambiguityNote : undefined,
  };
}

export async function parseNlIntent(
  env: Env,
  rawMessage: string,
  userId: string,
): Promise<HaikuRouterResult> {
  const response = await fetch(env.AI_GATEWAY_URL, {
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
        {
          role: 'system',
          content: '你是結構化 JSON 路由器。只輸出單一 JSON 物件。',
        },
        {
          role: 'user',
          content: buildRouterPrompt(rawMessage, userId),
        },
      ],
    }),
  });

  if (!response.ok) {
    const body = (await response.text()).slice(0, 500);
    throw new Error(`DeepSeek API error ${response.status}: ${body}`);
  }

  const payload = (await response.json()) as OpenAiCompatResponse;
  const text = payload.choices?.[0]?.message?.content;

  if (!text) {
    throw new Error(payload.error?.message ?? 'DeepSeek response missing text content');
  }

  return parseRouterResponse(text);
}

export { buildRouterPrompt, parseRouterResponse };
