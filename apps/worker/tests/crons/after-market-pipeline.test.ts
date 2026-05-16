import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { runAfterMarketFetch } from '../../src/crons/after-market';
import * as finmind from '../../src/ingest/finmind';
import * as pipeline from '../../src/ingest/pipeline';
import * as candidatePipeline from '../../src/candidate/pipeline';
import * as candidateDigest from '../../src/discord/candidate-digest';

describe('runAfterMarketFetch pipeline integration', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`
      DELETE FROM metrics_daily;
      DELETE FROM price_daily;
      DELETE FROM watchlist;
    `);
    await env.DB.prepare(
      `INSERT INTO watchlist (symbol, name) VALUES ('2330', '台積電')`,
    ).run();

    vi.restoreAllMocks();
    vi.spyOn(finmind, 'fetchSymbolDaily').mockResolvedValue([
      {
        date: '2026-04-11',
        symbol: '2330',
        open: 100,
        high: 110,
        low: 95,
        close: 105,
        volume: 123456,
        foreign_buy: null,
        trust_buy: null,
        dealer_buy: null,
        margin_balance: null,
        short_balance: null,
      },
    ]);
  });

  it('runs ingest pipeline, then candidate pipeline, publishes digest, and upserts metrics_daily', async () => {
    const callOrder: string[] = [];
    const pipelineSpy = vi.spyOn(pipeline, 'runIngestPipeline').mockResolvedValue({
      entityResolved: { processed: 5, matched: 4 },
      clusterInputs: 5,
      clustersInserted: 3,
      membersInserted: 5,
      summary: { processed: 3, succeeded: 2, failed: 1 },
    });
    pipelineSpy.mockImplementation(async () => {
      callOrder.push('ingest');
      return {
        entityResolved: { processed: 5, matched: 4 },
        clusterInputs: 5,
        clustersInserted: 3,
        membersInserted: 5,
        summary: { processed: 3, succeeded: 2, failed: 1 },
      };
    });
    const candidateSpy = vi.spyOn(candidatePipeline, 'runCandidatePipeline').mockImplementation(async () => {
      callOrder.push('candidate');
      return {
        candidatesScored: 7,
        candidatesWritten: 5,
        addSuggested: 2,
        removeSuggested: 1,
      };
    });
    const digestSpy = vi.spyOn(candidateDigest, 'publishCandidateDigest').mockImplementation(async () => {
      callOrder.push('digest');
      return {
        sent: true,
        addCount: 2,
        removeCount: 1,
        summarizedCount: 0,
      };
    });
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let pipelineJob: Promise<unknown> | undefined;
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pipelineJob = promise;
        return promise;
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    await runAfterMarketFetch(env, ctx);
    await pipelineJob;

    expect(pipelineSpy).toHaveBeenCalledWith(env, {});
    expect(candidateSpy).toHaveBeenCalledWith(env);
    expect(digestSpy).toHaveBeenCalledWith(env);
    expect(callOrder).toEqual(['ingest', 'candidate', 'digest']);
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[after-market] candidate pipeline: scored=7 add=2 remove=1',
    );

    const row = await env.DB.prepare(
      `SELECT clusters_formed, entity_resolution_hit_rate, llm_calls_deepseek, llm_cost_usd
         FROM metrics_daily
        ORDER BY date DESC
        LIMIT 1`,
    ).first<{
      clusters_formed: number;
      entity_resolution_hit_rate: number;
      llm_calls_deepseek: number;
      llm_cost_usd: number;
    }>();

    expect(row).toEqual({
      clusters_formed: 3,
      entity_resolution_hit_rate: 0.8,
      llm_calls_deepseek: 3,
      llm_cost_usd: 0.0006,
    });
  });
});
