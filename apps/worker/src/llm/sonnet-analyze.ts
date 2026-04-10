import type { Env } from '../env';
import type { CleanseResult } from './haiku-cleanse';

export interface AnalysisResult {
  action: 'buy' | 'hold' | 'watch' | 'sell';
  star_rating: number;
  entry_low: number | null;
  entry_high: number | null;
  take_profit: number | null;
  stop_loss: number | null;
  operation: string;
  reasoning: string;
  risks: string[];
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

  return `你是專業台股分析師。根據以下資料，對 ${symbol} ${symbolName} 做出投資建議。

【價格】收盤價 ${priceData.close}，漲跌幅 ${priceData.change_pct}%
【技術面】${technicalSummary}
【籌碼面】${chipsSummary}
【社群聲量】24h 提及 ${socialSummary.mentions_24h} 次，7日均值 ${socialSummary.mentions_7d_avg}，情緒 ${socialSummary.sentiment}
【LLM 清洗摘要】${cleanseResult.summary_zh}
【關鍵引述】${cleanseResult.key_quotes.join(' | ')}
【觸發訊號】${triggeredSignals.join(', ')}（總分 ${totalScore}）
【歷史相似案例】
${casesBlock}

請輸出投資建議 JSON（只要 JSON，不要 markdown）：
{"action": "buy|hold|watch|sell", "star_rating": 1-5, "entry_low": <number|null>, "entry_high": <number|null>, "take_profit": <number|null>, "stop_loss": <number|null>, "operation": "<操作方式>", "reasoning": "<分析理由>", "risks": ["<風險1>", "<風險2>"]}`;
}

/**
 * Post-validate stop_loss: if stop_loss < entry_low * 0.93, force it to entry_low * 0.95.
 * This prevents unreasonably wide stop-loss recommendations.
 */
function validateStopLoss(result: AnalysisResult): AnalysisResult {
  if (
    result.stop_loss !== null &&
    result.entry_low !== null &&
    result.stop_loss < result.entry_low * 0.93
  ) {
    return { ...result, stop_loss: Math.round(result.entry_low * 0.95 * 100) / 100 };
  }
  return result;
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
  );

  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      max_tokens: 2048,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是專業台股分析師。請只輸出 JSON，不要 markdown。' },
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

  const parsed = JSON.parse(choice.message.content) as AnalysisResult;
  return validateStopLoss(parsed);
}

// Exported for testing
export { buildSonnetPrompt, validateStopLoss };
