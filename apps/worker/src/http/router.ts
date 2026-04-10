import type { Env } from '../env';
import { handleIngestSocial } from './ingest-social';

export async function route(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/ingest/social' && request.method === 'POST') {
    return handleIngestSocial(request, env, ctx);
  }
  if (url.pathname === '/health') {
    return new Response('ok', { status: 200 });
  }
  return new Response('not found', { status: 404 });
}
