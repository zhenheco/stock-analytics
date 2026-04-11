import type { Env } from '../env';
import { runIngestPipeline, type PipelineOptions } from '../ingest/pipeline';
import { verifyAdminAuth } from './admin';

function clampInt(value: string | null, defaultValue: number, min: number, max: number): number {
  if (!value) return defaultValue;

  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return defaultValue;

  return Math.min(Math.max(parsed, min), max);
}

export async function handleAdminIngestProcess(
  request: Request,
  env: Env,
): Promise<Response> {
  if (!verifyAdminAuth(request, env.ADMIN_BEARER_TOKEN)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }

  const url = new URL(request.url);
  const opts: PipelineOptions = {
    entityLimit: clampInt(url.searchParams.get('entityLimit'), 500, 1, 2000),
    clusterLimit: clampInt(url.searchParams.get('clusterLimit'), 1000, 1, 5000),
    summaryLimit: clampInt(url.searchParams.get('summaryLimit'), 50, 1, 200),
    windowHours: clampInt(url.searchParams.get('windowHours'), 24, 1, 168),
  };

  try {
    const result = await runIngestPipeline(env, opts);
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
