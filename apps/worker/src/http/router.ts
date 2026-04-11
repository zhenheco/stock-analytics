import type { Env } from '../env';
import { handleIngestSocial } from './ingest-social';
import { handleInteraction } from '../discord/interactions';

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
  // Admin routes handled below — all require Bearer auth
  if (url.pathname.startsWith('/admin/') && request.method === 'POST') {
    return new Response('admin route not yet mounted', { status: 404 });
  }
  return new Response('not found', { status: 404 });
}
