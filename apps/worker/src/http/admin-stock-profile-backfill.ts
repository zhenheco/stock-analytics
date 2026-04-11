import type { Env } from '../env';
import { runStockProfileBackfillBatch } from '../llm/stock-profile-backfill';
import { verifyAdminAuth } from './admin';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export async function handleAdminStockProfileBackfill(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.INGEST_WEBHOOK_TOKEN)) {
    return new Response('unauthorized', { status: 401 });
  }

  const url = new URL(request.url);
  const limitRaw = url.searchParams.get('limit');
  let limit = limitRaw ? parseInt(limitRaw, 10) : DEFAULT_LIMIT;
  if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
  if (limit > MAX_LIMIT) limit = MAX_LIMIT;

  try {
    const result = await runStockProfileBackfillBatch(env, { limit });
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}
