import type { Env } from './env';
import { route } from './http/router';
import { runMorningFetch } from './crons/morning-fetch';
import { runAfterMarketFetch } from './crons/after-market';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    console.log('cron triggered:', event.cron);
    if (event.cron === '0 22 * * *') {
      ctx.waitUntil(runMorningFetch(env));
    } else if (event.cron === '35 5 * * 1-5') {
      ctx.waitUntil(runAfterMarketFetch(env));
    }
  },
};
