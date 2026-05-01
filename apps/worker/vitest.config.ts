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
            ADMIN_BEARER_TOKEN: 'test-admin-token',
            FINMIND_TOKEN: 'test-finmind-token',
            FINNHUB_KEY: 'test-finnhub-key',
            ALPHAVANTAGE_KEY: 'test-alphavantage-key',
            AI_GATEWAY_URL: 'https://gateway.ai.cloudflare.com/v1/test/test/compat/chat/completions',
            CF_AIG_TOKEN: 'test-cf-aig-token',
            ANTHROPIC_API_KEY: 'test-anthropic-api-key',
            DISCORD_BOT_TOKEN: 'test-discord-bot-token',
            DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/test/token',
            DISCORD_PUBLIC_KEY: 'test-discord-public-key',
            DISCORD_CHANNEL_ID: 'test-channel-id',
          },
        },
      },
    },
  },
});
