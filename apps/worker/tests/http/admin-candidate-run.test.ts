import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { handleAdminCandidateRun } from '../../src/http/admin-candidate-run';
import * as pipeline from '../../src/candidate/pipeline';

describe('POST /admin/candidate/run', () => {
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
    const req = new Request('https://x/admin/candidate/run', { method: 'POST' });

    const res = await handleAdminCandidateRun(req, env);

    expect(res.status).toBe(401);
  });

  it('runs pipeline and returns result', async () => {
    vi.spyOn(pipeline, 'runCandidatePipeline').mockResolvedValue({
      candidatesScored: 3,
      candidatesWritten: 3,
      addSuggested: 2,
      removeSuggested: 1,
    });
    const token = (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN;
    const req = new Request('https://x/admin/candidate/run', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    const res = await handleAdminCandidateRun(req, env);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });
});
