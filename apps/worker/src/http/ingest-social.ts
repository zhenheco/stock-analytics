import type { Env } from '../env';
import { verifyWebhookSignature } from '../lib/auth';
import { insertRawPosts } from '../db/client';
import { startJob, finishJob } from '../lib/job-logger';
import type { NormalizedPost } from '../ingest/types';

export async function handleIngestSocial(
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
): Promise<Response> {
  const sig = request.headers.get('x-webhook-signature');
  if (!sig) return new Response('missing signature', { status: 401 });

  const body = await request.text();
  const valid = await verifyWebhookSignature(body, sig, env.INGEST_WEBHOOK_TOKEN);
  if (!valid) return new Response('invalid signature', { status: 401 });

  let payload: { posts: NormalizedPost[] };
  try {
    payload = JSON.parse(body) as { posts: NormalizedPost[] };
  } catch {
    return new Response('malformed json', { status: 400 });
  }

  if (!Array.isArray(payload.posts)) {
    return new Response('missing posts[]', { status: 400 });
  }

  const sources = new Set(payload.posts.map((p) => p.source));
  const jobId = await startJob(env.DB, `social:${Array.from(sources).join(',')}`);
  try {
    const inserted = await insertRawPosts(env.DB, payload.posts);
    await finishJob(env.DB, jobId, 'success', inserted);
    return Response.json({ inserted });
  } catch (err) {
    await finishJob(env.DB, jobId, 'failed', 0, (err as Error).message);
    return new Response('insert failed', { status: 500 });
  }
}
