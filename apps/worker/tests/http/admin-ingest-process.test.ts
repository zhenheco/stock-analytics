import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { handleAdminIngestProcess } from '../../src/http/admin-ingest-process';
import * as pipeline from '../../src/ingest/pipeline';

describe('POST /admin/ingest/process', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    vi.restoreAllMocks();
    const current = (env as unknown as { ADMIN_BEARER_TOKEN?: string }).ADMIN_BEARER_TOKEN;
    if (!current) {
      (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN = 'test-admin-token';
    }
  });

  it('rejects missing Bearer token', async () => {
    const req = new Request('https://x/admin/ingest/process', { method: 'POST' });

    const res = await handleAdminIngestProcess(req, env);

    expect(res.status).toBe(401);
  });

  it('runs pipeline and returns summary JSON when authorized', async () => {
    const spy = vi.spyOn(pipeline, 'runIngestPipeline').mockResolvedValue({
      entityResolved: { processed: 5, matched: 3 },
      clusterInputs: 5,
      clustersInserted: 2,
      membersInserted: 5,
      summary: { processed: 2, succeeded: 2, failed: 0 },
    });
    const token = (env as unknown as { ADMIN_BEARER_TOKEN: string }).ADMIN_BEARER_TOKEN;
    const req = new Request('https://x/admin/ingest/process?entityLimit=100', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });

    const res = await handleAdminIngestProcess(req, env);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      result: { clustersInserted: number };
    };
    expect(body.ok).toBe(true);
    expect(body.result.clustersInserted).toBe(2);
    expect(spy).toHaveBeenCalledWith(env, expect.objectContaining({ entityLimit: 100 }));
  });
});
