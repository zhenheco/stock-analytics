import type { Env } from '../env';
import { runAliasExpansionBatch } from '../llm/alias-expansion-backfill';
import { verifyAdminAuth } from './admin';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

export async function handleAdminAliasesExpand(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response('unauthorized', { status: 401 });
  }

  const url = new URL(request.url);
  const limitRaw = url.searchParams.get('limit');
  let limit = limitRaw ? parseInt(limitRaw, 10) : DEFAULT_LIMIT;
  if (!Number.isFinite(limit) || limit < 1) limit = DEFAULT_LIMIT;
  if (limit > MAX_LIMIT) limit = MAX_LIMIT;

  try {
    const result = await runAliasExpansionBatch(env, { limit });
    return Response.json({ ok: true, result });
  } catch (err) {
    return Response.json({ ok: false, error: (err as Error).message }, { status: 500 });
  }
}
