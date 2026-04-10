import { describe, it, expect, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { signWebhookBody } from '../../src/lib/auth';
import type { NormalizedPost } from '../../src/ingest/types';

describe('POST /ingest/social', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM raw_posts').run();
    (env as unknown as { INGEST_WEBHOOK_TOKEN: string }).INGEST_WEBHOOK_TOKEN =
      'test-secret-token';
  });

  it('rejects request without signature header → 401', async () => {
    const res = await SELF.fetch('http://localhost/ingest/social', {
      method: 'POST',
      body: JSON.stringify({ posts: [] }),
    });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('missing signature');
  });

  it('rejects request with bad signature → 401', async () => {
    const res = await SELF.fetch('http://localhost/ingest/social', {
      method: 'POST',
      headers: { 'x-webhook-signature': 'deadbeef00112233' },
      body: JSON.stringify({ posts: [] }),
    });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('invalid signature');
  });

  it('accepts and inserts on valid signature → 200', async () => {
    const posts: NormalizedPost[] = [
      {
        source: 'ptt',
        url: 'https://ptt.cc/bbs/Stock/M.999.html',
        title: '測試文',
        content: '測試內容',
        mentioned_symbols: ['2330'],
        posted_at: '2026-04-10T10:00:00Z',
        sentiment: 0.7,
      },
    ];
    const body = JSON.stringify({ posts });
    const sig = await signWebhookBody(body, 'test-secret-token');

    const res = await SELF.fetch('http://localhost/ingest/social', {
      method: 'POST',
      headers: { 'x-webhook-signature': sig },
      body,
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { inserted: number };
    expect(json.inserted).toBe(1);

    // Verify in DB
    const rows = await env.DB.prepare('SELECT * FROM raw_posts').all();
    expect(rows.results.length).toBe(1);
    expect(rows.results[0]!.source).toBe('ptt');
    expect(rows.results[0]!.url).toBe('https://ptt.cc/bbs/Stock/M.999.html');
  });

  it('returns 400 on malformed JSON', async () => {
    const body = 'not-json{{{';
    const sig = await signWebhookBody(body, 'test-secret-token');

    const res = await SELF.fetch('http://localhost/ingest/social', {
      method: 'POST',
      headers: { 'x-webhook-signature': sig },
      body,
    });

    expect(res.status).toBe(400);
    expect(await res.text()).toBe('malformed json');
  });
});
