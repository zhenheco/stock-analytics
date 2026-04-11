import type { Env } from '../env';
import { runRefreshUniverse } from '../crons/refresh-universe';
import { verifyAdminAuth } from './admin';

export async function handleAdminRefreshUniverse(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.INGEST_WEBHOOK_TOKEN)) {
    return new Response('unauthorized', { status: 401 });
  }
  try {
    const result = await runRefreshUniverse(env);
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
}
