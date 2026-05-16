import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';

describe('migration 0010: usage loop observability', () => {
  it('creates candidate digest, trial, and paper command observability tables', async () => {
    await applyAllMigrations(env.DB);

    const tables = await env.DB.prepare(
      `SELECT name
         FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'candidate_digest_runs',
            'candidate_digest_actions',
            'trial_candidates',
            'paper_command_log'
          )
        ORDER BY name`,
    ).all<{ name: string }>();

    expect(tables.results.map((row) => row.name)).toEqual([
      'candidate_digest_actions',
      'candidate_digest_runs',
      'paper_command_log',
      'trial_candidates',
    ]);
  });

  it('adds NL outcome columns and v1.6 policy defaults', async () => {
    await applyAllMigrations(env.DB);

    const nlColumns = await env.DB.prepare(
      `PRAGMA table_info(nl_intent_log)`,
    ).all<{ name: string }>();
    expect(nlColumns.results.map((row) => row.name)).toEqual(
      expect.arrayContaining(['outcome_reason', 'completed_at']),
    );

    const policies = await env.DB.prepare(
      `SELECT key, value
         FROM replacement_policy
        WHERE key IN (
          'digest_full_card_limit',
          'trial_candidate_expire_days',
          'candidate_ignore_block_threshold',
          'llm_cost_deepseek_per_call_estimate_usd',
          'llm_cost_estimation_basis'
        )
        ORDER BY key`,
    ).all<{ key: string; value: string }>();

    expect(policies.results).toEqual([
      { key: 'candidate_ignore_block_threshold', value: '3' },
      { key: 'digest_full_card_limit', value: '3' },
      { key: 'llm_cost_deepseek_per_call_estimate_usd', value: '0.0002' },
      {
        key: 'llm_cost_estimation_basis',
        value: 'per-call estimate; replace with provider usage data when available',
      },
      { key: 'trial_candidate_expire_days', value: '7' },
    ]);
  });
});
