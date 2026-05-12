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

echo "Bulk overwriting Discord commands at: $URL"

curl -s -X PUT "$URL" \
  -H "Authorization: Bot ${DISCORD_BOT_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '[
    {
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
    },
    {
      "name": "ask",
      "description": "用自然語言下指令，例如「幫我關注 2330」",
      "type": 1,
      "options": [
        {
          "name": "message",
          "description": "你的問題或指令",
          "type": 3,
          "required": true
        }
      ]
    },
    {
      "name": "buy",
      "description": "模擬買進台股",
      "type": 1,
      "options": [
        {
          "name": "symbol",
          "description": "股票代號或名稱",
          "type": 3,
          "required": true
        },
        {
          "name": "qty",
          "description": "股數",
          "type": 4,
          "required": true
        },
        {
          "name": "price",
          "description": "成交價，不填則用最新收盤加滑價",
          "type": 10,
          "required": false
        },
        {
          "name": "stop_loss_pct",
          "description": "停損百分比，例如 -0.05",
          "type": 10,
          "required": false
        },
        {
          "name": "take_profit_pct",
          "description": "停利百分比，例如 0.1",
          "type": 10,
          "required": false
        }
      ]
    },
    {
      "name": "sell",
      "description": "模擬賣出台股",
      "type": 1,
      "options": [
        {
          "name": "symbol",
          "description": "股票代號或名稱",
          "type": 3,
          "required": true
        },
        {
          "name": "qty",
          "description": "股數",
          "type": 4,
          "required": true
        },
        {
          "name": "price",
          "description": "成交價，不填則用最新收盤減滑價",
          "type": 10,
          "required": false
        }
      ]
    },
    {
      "name": "position",
      "description": "查詢模擬持倉",
      "type": 1,
      "options": [
        {
          "name": "symbol",
          "description": "可選，查單一股票",
          "type": 3,
          "required": false
        }
      ]
    },
    {
      "name": "pnl",
      "description": "查詢模擬損益",
      "type": 1,
      "options": [
        {
          "name": "period",
          "description": "查詢區間",
          "type": 3,
          "required": false,
          "choices": [
            { "name": "today", "value": "today" },
            { "name": "week", "value": "week" },
            { "name": "month", "value": "month" },
            { "name": "all", "value": "all" }
          ]
        }
      ]
    },
    {
      "name": "liquidate",
      "description": "模擬出清持倉",
      "type": 1,
      "options": [
        {
          "name": "symbol",
          "description": "可選，出清單一股票",
          "type": 3,
          "required": false
        }
      ]
    },
    {
      "name": "reset-paper",
      "description": "重設模擬帳戶（需要兩次確認）",
      "type": 1,
      "options": []
    }
  ]' | python3 -m json.tool

echo ""
echo "Done. If guild-scoped, command is available immediately."
echo "If global, it may take up to 1 hour to propagate."
