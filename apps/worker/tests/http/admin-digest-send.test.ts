import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { handleAdminDigestSend } from '../../src/http/admin-digest-send';
import * as candidateDigest from '../../src/discord/candidate-digest';

describe('POST /admin/digest/send', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    const current = (env as unknown as { ADMIN_BEARER_TOKEN?: string }).ADMIN_BEARER_TOKEN;
    if (!current) {
      (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN =
        'test-admin-token';
    }
  });

  it('rejects missing Bearer token', async () => {
    const req = new Request('https://x/admin/digest/send', { method: 'POST' });

    const res = await handleAdminDigestSend(req, env);

    expect(res.status).toBe(401);
  });

  it('publishes digest and returns result', async () => {
    vi.spyOn(candidateDigest, 'publishCandidateDigest').mockResolvedValue({
      sent: true,
      addCount: 2,
      removeCount: 1,
      summarizedCount: 0,
    });
    const token = (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN;
    const req = new Request('https://x/admin/digest/send', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    const res = await handleAdminDigestSend(req, env);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      result: { sent: boolean; addCount: number; removeCount: number; summarizedCount: number };
    };
    expect(body).toEqual({
      ok: true,
      result: { sent: true, addCount: 2, removeCount: 1, summarizedCount: 0 },
    });
  });
});
