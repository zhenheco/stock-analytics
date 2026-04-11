import type { Env } from '../env';
import { FACTOR_WHITELIST } from './stock-profile-structurer';

export const CLUSTER_SUMMARIZER_VERSION = 'cluster_summarizer_v1';

const EVENT_TYPES = [
  'supply_chain',
  'policy',
  'commodity_price',
  'incident',
  'earnings',
  'geopolitical',
  'technology',
  'macro',
  'other',
] as const;

export interface ClusterSummaryInput {
  clusterId: string;
  titles: string[];
}

export interface ClusterSummary {
  title: string;
  summary: string;
  event_type: string;
  importance: number;
  affected_factors: string[];
  prompt_version: string;
}

export function buildClusterSummaryPrompt(input: ClusterSummaryInput): string {
  return `你是台股總經事件分析師。以下是 24 小時內相似的新聞/貼文標題，屬於同一個事件 cluster：

${input.titles.map((t, i) => `${i + 1}. ${t}`).join('\n')}

請輸出純 JSON（禁止 markdown），含下列欄位：

1. "title"：一句話的事件代表標題（不超過 25 字）
2. "summary"：2-3 句的事件摘要（不超過 100 字），描述事件本質，不要揣測股票
3. "event_type"：必須從白名單挑一個：${EVENT_TYPES.join(' / ')}
4. "importance"：0-10 數字，表示此事件對台股市場的潛在影響（10 = 系統性衝擊）
5. "affected_factors"：此事件影響的宏觀因子，必須從下列白名單挑選（可空陣列，不可自創）：
${FACTOR_WHITELIST.map((f) => `   - ${f}`).join('\n')}

輸出格式：
{"title":"...","summary":"...","event_type":"...","importance":5,"affected_factors":["..."]}`;
}

export function parseClusterSummaryResponse(raw: string): ClusterSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`cluster summary is not valid JSON: ${(err as Error).message}`);
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('cluster summary must be an object');
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.title !== 'string' || obj.title.trim().length === 0) {
    throw new Error('cluster summary missing title');
  }
  if (typeof obj.summary !== 'string') {
    throw new Error('cluster summary missing summary');
  }
  if (typeof obj.event_type !== 'string') {
    throw new Error('cluster summary missing event_type');
  }
  if (typeof obj.importance !== 'number' || Number.isNaN(obj.importance)) {
    throw new Error('cluster summary importance must be a number');
  }
  if (!Array.isArray(obj.affected_factors)) {
    throw new Error('cluster summary affected_factors must be array');
  }

  const whitelist = new Set<string>(FACTOR_WHITELIST);
  const factors = (obj.affected_factors as unknown[]).filter(
    (f): f is string => typeof f === 'string' && whitelist.has(f),
  );
  const importance = Math.max(0, Math.min(10, obj.importance as number));

  return {
    title: (obj.title as string).trim(),
    summary: (obj.summary as string).trim(),
    event_type: obj.event_type as string,
    importance,
    affected_factors: factors,
    prompt_version: CLUSTER_SUMMARIZER_VERSION,
  };
}

export async function summarizeCluster(
  env: Env,
  input: ClusterSummaryInput,
): Promise<ClusterSummary> {
  const prompt = buildClusterSummaryPrompt(input);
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
        { role: 'system', content: '你是台股總經事件分析師。只輸出 JSON。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`cluster summarizer LLM error ${res.status}: ${await res.text()}`);
  }

  const api = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
  };
  const content = api.choices[0]?.message?.content;
  if (!content) throw new Error('cluster summarizer LLM returned empty content');
  return parseClusterSummaryResponse(content);
}
