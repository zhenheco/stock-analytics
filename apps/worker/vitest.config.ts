import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
  test: {
    setupFiles: ['tests/apply-migrations.ts'],
    include: ['tests/**/*.test.ts'],
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          compatibilityFlags: ['nodejs_compat'],
          bindings: {
            INGEST_WEBHOOK_TOKEN: 'test-secret-token',
            FINMIND_TOKEN: 'test-finmind-token',
            FINNHUB_KEY: 'test-finnhub-key',
            ALPHAVANTAGE_KEY: 'test-alphavantage-key',
          },
        },
      },
    },
  },
});
