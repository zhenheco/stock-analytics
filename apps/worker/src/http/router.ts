import type { Env } from '../env';
import { handleIngestSocial } from './ingest-social';
import { handleInteraction } from '../discord/interactions';
import { handleAdminRefreshUniverse } from './admin-refresh-universe';
import { handleAdminStockProfileBackfill } from './admin-stock-profile-backfill';
import { handleAdminAliasesSeed } from './admin-aliases-seed';
import { handleAdminAliasesExpand } from './admin-aliases-expand';
import { handleAdminIngestProcess } from './admin-ingest-process';
import { handleAdminFactorMappingSeed } from './admin-factor-mapping-seed';
import { handleAdminCandidateRun } from './admin-candidate-run';
import { handleAdminBackfillFundamentals } from './admin-backfill';
import { handleAdminDigestSend } from './admin-digest-send';
import {
  handleAdminWatchlistAdd,
  handleAdminWatchlistList,
  handleAdminWatchlistRemove,
} from './admin-watchlist';

export async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/ingest/social' && request.method === 'POST') {
    return handleIngestSocial(request, env, ctx);
  }
  if (url.pathname === '/interactions' && request.method === 'POST') {
    return handleInteraction(request, env, ctx);
  }
  if (url.pathname === '/health') {
    return new Response('ok', { status: 200 });
  }
  if (url.pathname === '/admin/refresh-universe' && request.method === 'POST') {
    return handleAdminRefreshUniverse(request, env);
  }
  if (url.pathname === '/admin/stock-profile/backfill' && request.method === 'POST') {
    return handleAdminStockProfileBackfill(request, env);
  }
  if (url.pathname === '/admin/aliases/seed-from-names' && request.method === 'POST') {
    return handleAdminAliasesSeed(request, env);
  }
  if (url.pathname === '/admin/aliases/expand' && request.method === 'POST') {
    return handleAdminAliasesExpand(request, env);
  }
  if (url.pathname === '/admin/ingest/process' && request.method === 'POST') {
    return handleAdminIngestProcess(request, env);
  }
  if (url.pathname === '/admin/factor-mapping/seed' && request.method === 'POST') {
    return handleAdminFactorMappingSeed(request, env);
  }
  if (url.pathname === '/admin/candidate/run' && request.method === 'POST') {
    return handleAdminCandidateRun(request, env);
  }
  if (url.pathname === '/admin/backfill-fundamentals' && request.method === 'POST') {
    return handleAdminBackfillFundamentals(request, env);
  }
  if (url.pathname === '/admin/digest/send' && request.method === 'POST') {
    return handleAdminDigestSend(request, env);
  }
  if (url.pathname === '/admin/watchlist/add' && request.method === 'POST') {
    return handleAdminWatchlistAdd(request, env, ctx);
  }
  if (url.pathname === '/admin/watchlist/remove' && request.method === 'POST') {
    return handleAdminWatchlistRemove(request, env);
  }
  if (url.pathname === '/admin/watchlist/list' && request.method === 'POST') {
    return handleAdminWatchlistList(request, env);
  }
  return new Response('not found', { status: 404 });
}
