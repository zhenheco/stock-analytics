import { createHmac } from 'node:crypto';
import type { NormalizedPost } from './types.js';

export async function signBody(body: string, secret: string): Promise<string> {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export interface IngestPayload {
  posts: NormalizedPost[];
}

export interface IngestResult {
  inserted: number;
}

export async function postToIngest(
  url: string,
  secret: string,
  payload: IngestPayload,
): Promise<IngestResult> {
  const body = JSON.stringify(payload);
  const sig = await signBody(body, secret);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-signature': sig,
    },
    body,
  });
  if (!res.ok) throw new Error(`ingest webhook HTTP ${res.status}`);
  return (await res.json()) as IngestResult;
}
