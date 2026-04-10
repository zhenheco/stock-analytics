export interface Env {
  DB: D1Database;

  // Data source secrets
  FINMIND_TOKEN: string;
  FINNHUB_KEY: string;
  ALPHAVANTAGE_KEY: string;
  INGEST_WEBHOOK_TOKEN: string;

  // LLM
  ANTHROPIC_API_KEY: string;

  // Discord
  DISCORD_BOT_TOKEN: string;
  DISCORD_WEBHOOK_URL: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_CHANNEL_ID: string;
}
