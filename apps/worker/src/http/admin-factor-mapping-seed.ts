import type { Env } from '../env';
import { seedFactorMappingFromProfiles } from '../db/factor-mapping';
import { verifyAdminAuth } from './admin';

export async function handleAdminFactorMappingSeed(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  try {
    const result = await seedFactorMappingFromProfiles(env.DB);
    return Response.json({ ok: true, result });
  } catch (err) {
    return Response.json(
      { ok: false, error: (err as Error).message },
      { status: 500 },
    );
  }
}
