import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { runLlmForSignalCandidates } from '../src/index';

function createEnv(): Env {
  return {
    DB: {
      prepare: vi.fn().mockReturnValue({
        bind: vi.fn().mockReturnValue({
          all: vi.fn().mockResolvedValue({
            results: [
              { signal_key: 'momentum', raw_value: 1, weighted_value: 1.5 },
            ],
          }),
        }),
      }),
    } as unknown as D1Database,
  } as Env;
}

describe('runLlmForSignalCandidates', () => {
  const runSignalEngine = vi.fn();
  const runLlmPipeline = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    runSignalEngine.mockResolvedValue(['2330', '2454', '2317']);
    runLlmPipeline.mockImplementation(async (_env, symbol: string) => {
      if (symbol === '2454') {
        throw new Error('missing thesis');
      }
    });
  });

  it.each(['pre_market', 'post_market'] as const)(
    'continues %s symbols after one LLM failure',
    async (session) => {
      await expect(
        runLlmForSignalCandidates(createEnv(), session, {
          runSignalEngine,
          runLlmPipeline,
        }),
      ).resolves.toBeUndefined();

      expect(runSignalEngine).toHaveBeenCalledWith(expect.anything(), session);
      expect(runLlmPipeline.mock.calls.map((call) => call[1])).toEqual([
        '2330',
        '2454',
        '2317',
      ]);
    },
  );
});
