import type { Env } from './env';
import { route } from './http/router';
import { runMorningFetch } from './crons/morning-fetch';
import { runAfterMarketFetch } from './crons/after-market';
import { runSignalEngine } from './signals/engine';
import { runLlmPipeline } from './llm/pipeline';
import { publishRecommendations } from './discord/publisher';
import { runSimulationEngine } from './simulation/engine';
import { runWeightReview } from './review/engine';
import { runRefreshUniverse } from './crons/refresh-universe';
import { expirePendingCandidates } from './crons/expire-pending';
import { runStopLossTakeProfit } from './crons/stop-loss-take-profit';
import { runFundamentalsRefresh } from './crons/fundamentals-refresh';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log('cron triggered:', event.cron);

    // 22:00 UTC = 06:00 TPE — morning data fetch
    if (event.cron === '0 22 * * *') {
      ctx.waitUntil(runMorningFetch(env));
    }

    // 00:00 UTC = 08:00 TPE — signal engine + LLM analysis
    if (event.cron === '0 0 * * *') {
      ctx.waitUntil((async () => {
        const candidates = await runSignalEngine(env, 'pre_market');
        for (const symbol of candidates) {
          const signals = await env.DB.prepare(
            `SELECT signal_key, raw_value, weighted_value FROM signals
             WHERE symbol = ? AND run_at > datetime('now', '-1 hour')`,
          ).bind(symbol).all();
          const totalScore = signals.results.reduce(
            (sum, s) => sum + (s.weighted_value as number), 0,
          );
          await runLlmPipeline(env, symbol, signals.results as Array<{signal_key: string; raw_value: number; weighted_value: number}>, totalScore, 'pre_market');
        }
      })());
    }

    // 00:25 UTC = 08:25 TPE — Discord pre-market publish
    if (event.cron === '25 0 * * *') {
      ctx.waitUntil(publishRecommendations(env, 'pre_market'));
    }

    // 05:35 UTC = 13:35 TPE — after-market data fetch
    if (event.cron === '35 5 * * 1-5') {
      ctx.waitUntil(runAfterMarketFetch(env, ctx));
    }

    // 06:00 UTC = 14:00 TPE — post-market signal + LLM
    if (event.cron === '0 6 * * 1-5') {
      ctx.waitUntil((async () => {
        const candidates = await runSignalEngine(env, 'post_market');
        for (const symbol of candidates) {
          const signals = await env.DB.prepare(
            `SELECT signal_key, raw_value, weighted_value FROM signals
             WHERE symbol = ? AND run_at > datetime('now', '-1 hour')`,
          ).bind(symbol).all();
          const totalScore = signals.results.reduce(
            (sum, s) => sum + (s.weighted_value as number), 0,
          );
          await runLlmPipeline(env, symbol, signals.results as Array<{signal_key: string; raw_value: number; weighted_value: number}>, totalScore, 'post_market');
        }
      })());
    }

    // 06:35 UTC = 14:35 TPE — Discord post-market publish
    if (event.cron === '35 6 * * 1-5') {
      ctx.waitUntil(publishRecommendations(env, 'post_market'));
    }

    // 06:40 UTC = 14:40 TPE — simulation engine
    if (event.cron === '40 6 * * 1-5') {
      ctx.waitUntil(runSimulationEngine(env));
    }

    // 16:00 UTC = 次日 00:00 TPE — expire stale pending candidate actions
    if (event.cron === '0 16 * * *') {
      ctx.waitUntil(expirePendingCandidates(env));
    }

    // 06:45 UTC = 14:45 TPE — paper stop-loss / take-profit daily-close check
    if (event.cron === '45 6 * * 1-5') {
      ctx.waitUntil(runStopLossTakeProfit(env));
    }

    // 05:50 UTC = 13:50 TPE — watchlist fundamentals refresh
    if (event.cron === '50 5 * * 1-5') {
      ctx.waitUntil(runFundamentalsRefresh(env));
    }

    // 12:00 UTC Sunday = 20:00 TPE — weight review
    if (event.cron === '0 12 * * 0') {
      ctx.waitUntil(runWeightReview(env));
    }

    // 每月 1 號 14:00 UTC = 22:00 TPE — universe monthly refresh
    if (event.cron === '0 14 1 * *') {
      ctx.waitUntil(runRefreshUniverse(env).catch((err) => {
        console.error('runRefreshUniverse failed:', err);
      }));
    }
  },
};
