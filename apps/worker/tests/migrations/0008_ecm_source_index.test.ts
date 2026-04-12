import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0008: ecm source index', () => {
  beforeAll(async () => {
    await applyAllMigrations(env.DB);
  });

  it('creates idx_ecm_source index', async () => {
    const res = await env.DB
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_ecm_source'`)
      .first<{ name: string }>();
    expect(res?.name).toBe('idx_ecm_source');
  });
});
