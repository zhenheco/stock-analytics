import type { Env } from '../env';

export interface CleanseResult {
  entities: string[];
  overall_sentiment: number;
  key_quotes: string[];
  summary_zh: string;
}

interface RawPostRow {
  title: string | null;
  content: string | null;
}

interface RawNewsRow {
  title: string | null;
  summary: string | null;
}

function buildPrompt(
  symbol: string,
  symbolName: string,
  posts: RawPostRow[],
  news: RawNewsRow[],
): string {
  const postBlock = posts
    .map((p, i) => `${i + 1}. ${p.title ?? '(無標題)'}\n${p.content ?? ''}`)
    .join('\n\n');
  const newsBlock = news
    .map((n, i) => `${i + 1}. ${n.title ?? '(無標題)'}\n${n.summary ?? ''}`)
    .join('\n\n');

  return `你是金融資料清洗助手。以下是 ${symbol} ${symbolName} 的相關貼文與新聞，請輸出結構化摘要 JSON：

【貼文】
${postBlock || '（無資料）'}

【新聞】
${newsBlock || '（無資料）'}

請輸出（只要 JSON，不要 markdown）：
{"entities": [...], "overall_sentiment": <-1.0~1.0>, "key_quotes": [...3-5], "summary_zh": "<200字>"}`;
}

export async function runHaikuCleanse(
  env: Env,
  symbol: string,
  symbolName: string,
): Promise<CleanseResult> {
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const postsResult = await env.DB.prepare(
    `SELECT title, content FROM raw_posts
     WHERE mentioned_symbols LIKE ? AND datetime(scraped_at) > datetime(?)
     ORDER BY scraped_at DESC LIMIT 30`,
  )
    .bind(`%"${symbol}"%`, twentyFourHoursAgo)
    .all<RawPostRow>();

  const newsResult = await env.DB.prepare(
    `SELECT title, summary FROM raw_news
     WHERE related_tw_symbols LIKE ? AND datetime(scraped_at) > datetime(?)
     ORDER BY scraped_at DESC LIMIT 15`,
  )
    .bind(`%"${symbol}"%`, twentyFourHoursAgo)
    .all<RawNewsRow>();

  const prompt = buildPrompt(
    symbol,
    symbolName,
    postsResult.results,
    newsResult.results,
  );

  const res = await fetch(env.AI_GATEWAY_URL, {
    method: 'POST',
    headers: {
      'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 1024,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是金融資料清洗助手。請只輸出 JSON，不要 markdown。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`DeepSeek API error ${res.status}: ${text}`);
  }

  const apiResponse = (await res.json()) as {
    choices: Array<{ message: { content: string } }>;
  };

  const choice = apiResponse.choices[0];
  if (!choice?.message?.content) {
    throw new Error('No content in DeepSeek response');
  }

  const parsed = JSON.parse(choice.message.content) as CleanseResult;
  return parsed;
}

// Exported for testing
export { buildPrompt };
