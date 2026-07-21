export interface Env {
  DB: D1Database;

  // Data source secrets
  FINMIND_TOKEN: string;
  FINNHUB_KEY: string;
  ALPHAVANTAGE_KEY: string;
  INGEST_WEBHOOK_TOKEN: string;
  ADMIN_BEARER_TOKEN: string;   // separated from INGEST_WEBHOOK_TOKEN, used only by /admin/* endpoints

  // LLM via Cloudflare AI Gateway (compat endpoint, BYOK)
  AI_GATEWAY_URL: string;      // full URL: https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/compat/chat/completions
  CF_AIG_TOKEN: string;        // cf-aig-authorization token (Authenticated Gateway mode)

  // Discord
  DISCORD_BOT_TOKEN: string;
  DISCORD_WEBHOOK_URL: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_CHANNEL_ID: string;
  DISCORD_GUILD_ID?: string;
  DISCORD_OPERATOR_USER_IDS?: string;
}
