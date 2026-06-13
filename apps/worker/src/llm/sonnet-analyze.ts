import type { Env } from '../env';
import type { CleanseResult } from './haiku-cleanse';

export const SONNET_ANALYZE_VERSION = 'sonnet_analyze_v2';

export interface AnalysisResult {
  action: 'buy' | 'hold' | 'watch' | 'sell' | 'reduce';
  star_rating: number;
  entry_low: number | null;
  entry_high: number | null;
  take_profit: number | null;
  stop_loss: number | null;
  operation: string;
  reasoning: string;
  risks: string[];
  thesis: string;
  catalysts: string[];
  invalidation_conditions: string[];
}

export interface SocialSummary {
  mentions_24h: number;
  mentions_7d_avg: number;
  sentiment: number;
}

export interface LearningCase {
  predicted: string;
  actual_outcome: string;
  pnl_pct: number;
  lesson: string;
}

function buildSonnetPrompt(
  symbol: string,
  symbolName: string,
  priceData: { close: number; change_pct: number },
  technicalSummary: string,
  chipsSummary: string,
  socialSummary: SocialSummary,
  cleanseResult: CleanseResult,
  triggeredSignals: string[],
  totalScore: number,
  similarCases: LearningCase[],
  fundamentalsSnapshot: string,
): string {
  const casesBlock =
    similarCases.length > 0
      ? similarCases
          .map(
            (c, i) =>
              `${i + 1}. 預測=${c.predicted}, 實際=${c.actual_outcome}, PnL=${c.pnl_pct}%, 教訓=${c.lesson}`,
          )
          .join('\n')
      : '（無歷史案例）';

  return `你是專業投資人，以基本面判斷公司價值、以新聞與消息面判斷進場時機。先問「這家公司值得擁有嗎」，再問「現在是好價格、好時機嗎」。針對 ${symbol} ${symbolName} 輸出投資論點。

【基本面快照】
${fundamentalsSnapshot}
（資料新鮮度：季報落後最多 45 天、月營收最多 10 天，皆為已公布之最新值，非即時。）

【價格】收盤價 ${priceData.close}，漲跌幅 ${priceData.change_pct}%
【技術面】${technicalSummary}
【籌碼面】${chipsSummary}
【社群聲量】24h 提及 ${socialSummary.mentions_24h} 次，7日均值 ${socialSummary.mentions_7d_avg}，情緒 ${socialSummary.sentiment}
【LLM 清洗摘要】${cleanseResult.summary_zh}
【關鍵引述】${cleanseResult.key_quotes.join(' | ')}
【觸發訊號】${triggeredSignals.join(', ')}（總分 ${totalScore}）
【歷史相似案例】
${casesBlock}

輸出規則：
- 先用基本面判斷「值得擁有嗎」，再用消息面判斷「現在進場好嗎」。
- thesis：一句話投資論點（為何值得買、持有到何時）。
- catalysts：推動股價的消息面催化劑清單。
- invalidation_conditions：論點失效的條件清單（盡量寫成可驗證的，如「月營收 YoY 連 2 月轉負」「毛利率連 2 季下滑」「PER 突破自身 3 年 90 百分位」）。
- 不要輸出固定停利（take_profit 一律 null）；改以論點失效決定出場。
- 停損預設約 -7%；停損不可比進場中價再低於 -10%（系統會強制 clamp 回 -10%）。
- action 可為 buy / hold / watch / sell / reduce（reduce = 部分減碼）。

請只輸出 JSON（不要 markdown）：
{"action": "buy|hold|watch|sell|reduce", "star_rating": 1-5, "entry_low": <number|null>, "entry_high": <number|null>, "take_profit": null, "stop_loss": <number|null>, "operation": "<操作方式>", "reasoning": "<分析理由>", "risks": ["<風險1>"], "thesis": "<投資論點一句話>", "catalysts": ["<催化劑1>"], "invalidation_conditions": ["<失效條件1>"]}`;
}

/**
 * Clamp stop_loss so it never implies a drawdown worse than -10% from the entry
 * reference price. Use midpoint when both bounds exist, otherwise use the one
 * available bound. No clamp when both entry bounds are null.
 */
function clampStopLoss(result: AnalysisResult): AnalysisResult {
  if (
    result.stop_loss === null ||
    (result.entry_low === null && result.entry_high === null)
  ) {
    return result;
  }
  const reference =
    result.entry_low !== null && result.entry_high !== null
      ? (result.entry_low + result.entry_high) / 2
      : (result.entry_low ?? result.entry_high)!;
  const floor = reference * 0.9;
  if (result.stop_loss < floor) {
    return { ...result, stop_loss: Math.round(floor * 100) / 100 };
  }
  return result;
}

function parseAnalysisResult(raw: string): AnalysisResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`analysis response is not valid JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('analysis response must be an object');
  }
  const o = parsed as Record<string, unknown>;

  const action = o.action;
  if (
    action !== 'buy' && action !== 'hold' && action !== 'watch' &&
    action !== 'sell' && action !== 'reduce'
  ) {
    throw new Error(`analysis response has invalid action: ${String(action)}`);
  }
  if (typeof o.thesis !== 'string' || o.thesis.trim().length === 0) {
    throw new Error('analysis response missing thesis');
  }
  if (!Array.isArray(o.catalysts)) {
    throw new Error('analysis response missing catalysts array');
  }
  if (!Array.isArray(o.invalidation_conditions)) {
    throw new Error('analysis response missing invalidation_conditions array');
  }

  const toNumOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const truncateText = (value: string, maxLength: number): string => {
    if (value.length <= maxLength) return value;
    const chars = Array.from(value).slice(0, maxLength);
    while (chars.join('').length > maxLength) {
      chars.pop();
    }
    return chars.join('');
  };

  return {
    action,
    star_rating: typeof o.star_rating === 'number' ? o.star_rating : 0,
    entry_low: toNumOrNull(o.entry_low),
    entry_high: toNumOrNull(o.entry_high),
    take_profit: null,
    stop_loss: toNumOrNull(o.stop_loss),
    operation: typeof o.operation === 'string' ? o.operation : '',
    reasoning: typeof o.reasoning === 'string' ? o.reasoning : '',
    risks: Array.isArray(o.risks) ? o.risks.filter((r): r is string => typeof r === 'string') : [],
    thesis: truncateText(o.thesis, 1000),
    catalysts: o.catalysts
      .filter((c): c is string => typeof c === 'string')
      .map((c) => truncateText(c, 200)),
    invalidation_conditions: o.invalidation_conditions.filter(
      (c): c is string => typeof c === 'string',
    ).map((c) => truncateText(c, 200)),
  };
}

export async function runSonnetAnalysis(
  env: Env,
  symbol: string,
  symbolName: string,
  priceData: { close: number; change_pct: number },
  technicalSummary: string,
  chipsSummary: string,
  socialSummary: SocialSummary,
  cleanseResult: CleanseResult,
  triggeredSignals: string[],
  totalScore: number,
  similarCases: LearningCase[],
  fundamentalsSnapshot: string,
): Promise<AnalysisResult> {
  const prompt = buildSonnetPrompt(
    symbol,
    symbolName,
    priceData,
    technicalSummary,
    chipsSummary,
    socialSummary,
    cleanseResult,
    triggeredSignals,
    totalScore,
    similarCases,
    fundamentalsSnapshot,
  );

  const res = await fetch(env.AI_GATEWAY_URL, {
    method: 'POST',
    headers: {
      'cf-aig-authorization': `Bearer ${env.CF_AIG_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek/deepseek-chat',
      max_tokens: 2048,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是專業投資人。請只輸出 JSON，不要 markdown。' },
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

  return clampStopLoss(parseAnalysisResult(choice.message.content));
}

// Exported for testing
export { buildSonnetPrompt, clampStopLoss, parseAnalysisResult };
