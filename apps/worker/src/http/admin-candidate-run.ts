import type { Env } from '../env';
import { runCandidatePipeline } from '../candidate/pipeline';
import { verifyAdminAuth } from './admin';

export async function handleAdminCandidateRun(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }

  try {
    const result = await runCandidatePipeline(env);
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return new Response(
      JSON.stringify({ ok: false, error: (error as Error).message }),
      {
        status: 500,
        headers: { 'content-type': 'application/json' },
      },
    );
  }
}
