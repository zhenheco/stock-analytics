import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { signBody, postToIngest } from '../src/webhook-client.js';

describe('signBody', () => {
  it('produces a stable hex HMAC-SHA256 signature', async () => {
    const sig = await signBody('hello', 'secret');
    // Pre-computed: HMAC-SHA256("hello", "secret")
    expect(sig).toBe(
      '88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b',
    );
    // Same input => same output
    const sig2 = await signBody('hello', 'secret');
    expect(sig2).toBe(sig);
  });
});

describe('postToIngest', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends correct headers and body', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ inserted: 1 }),
    });
    globalThis.fetch = mockFetch;

    const payload = {
      posts: [
        {
          source: 'threads' as const,
          url: 'https://example.com/post/1',
          title: 'test',
          content: 'test content',
          mentioned_symbols: ['2330'],
          posted_at: null,
          sentiment: null,
        },
      ],
    };

    const result = await postToIngest(
      'https://api.example.com/ingest',
      'my-secret',
      payload,
    );

    expect(result).toEqual({ inserted: 1 });
    expect(mockFetch).toHaveBeenCalledOnce();

    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.example.com/ingest');
    expect(opts.method).toBe('POST');
    expect(opts.headers['content-type']).toBe('application/json');
    expect(opts.headers['x-webhook-signature']).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(opts.body as string)).toEqual(payload);
  });

  it('throws on non-2xx response', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
    });

    await expect(
      postToIngest('https://api.example.com/ingest', 'secret', { posts: [] }),
    ).rejects.toThrow('ingest webhook HTTP 500');
  });
});
