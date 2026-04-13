#!/usr/bin/env bash
# Register Discord slash commands for the stock analytics bot.
# Usage: DISCORD_APP_ID=xxx DISCORD_BOT_TOKEN=xxx bash scripts/register-discord-commands.sh
#
# Run once (or whenever command definitions change).
# Guild-scoped commands update instantly; global commands can take up to 1 hour.

set -euo pipefail

: "${DISCORD_APP_ID:?Set DISCORD_APP_ID}"
: "${DISCORD_BOT_TOKEN:?Set DISCORD_BOT_TOKEN}"

# Optional: scope to a specific guild for instant updates during development
GUILD_ID="${DISCORD_GUILD_ID:-}"

if [ -n "$GUILD_ID" ]; then
  URL="https://discord.com/api/v10/applications/${DISCORD_APP_ID}/guilds/${GUILD_ID}/commands"
else
  URL="https://discord.com/api/v10/applications/${DISCORD_APP_ID}/commands"
fi

echo "Registering /track command at: $URL"

curl -s -X POST "$URL" \
  -H "Authorization: Bot ${DISCORD_BOT_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "track",
    "description": "加入股票追蹤清單",
    "type": 1,
    "options": [
      {
        "name": "stock",
        "description": "股票代號或名稱（例如 2330 或 台積電）",
        "type": 3,
        "required": true
      }
    ]
  }' | python3 -m json.tool

echo ""
echo "Done. If guild-scoped, command is available immediately."
echo "If global, it may take up to 1 hour to propagate."
