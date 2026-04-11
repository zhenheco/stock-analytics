import type { Env } from '../env';
import { seedAliasesFromUniverse } from '../db/aliases';
import { verifyAdminAuth } from './admin';

export async function handleAdminAliasesSeed(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.INGEST_WEBHOOK_TOKEN)) {
    return new Response('unauthorized', { status: 401 });
  }
  try {
    const inserted = await seedAliasesFromUniverse(env.DB);
    return Response.json({ inserted });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}
