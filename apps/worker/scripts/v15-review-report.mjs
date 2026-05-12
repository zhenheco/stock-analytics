#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReviewReport, parseWranglerJson } from './lib/v15-report.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultOutput = resolve(__dirname, '../../../docs/investor/2026-05-16-v15-2week-review.md');

const queries = {
  q1: `SELECT status, COUNT(*) AS cnt
FROM candidates
WHERE created_at > datetime('now', '-14 days')
GROUP BY status`,
  q2: `SELECT 'current' AS bucket, COUNT(*) AS cnt FROM watchlist
UNION ALL
SELECT 'added_14d', COUNT(*) FROM decision_log
  WHERE action='add' AND created_at > datetime('now', '-14 days')
UNION ALL
SELECT 'removed_14d', COUNT(*) FROM decision_log
  WHERE action='remove' AND created_at > datetime('now', '-14 days')`,
  q3: `SELECT parsed_intent, COUNT(*) AS total,
       SUM(executed) AS executed_cnt,
       AVG(confidence) AS avg_conf
FROM nl_intent_log
WHERE created_at > datetime('now', '-14 days')
GROUP BY parsed_intent`,
  q4: `SELECT side, source, COUNT(*) AS cnt, SUM(qty * price) AS gross
FROM paper_transactions
WHERE executed_at > datetime('now', '-14 days')
GROUP BY side, source
ORDER BY cnt DESC`,
  q5: `SELECT user_id, cash_balance, equity_value, realized_pnl_total,
       (equity_value - initial_capital) AS total_pnl,
       ROUND((equity_value - initial_capital) * 100.0 / initial_capital, 2) AS total_pnl_pct
FROM paper_account`,
  q6: `SELECT
  SUM(llm_calls_haiku) AS haiku_total,
  SUM(llm_calls_deepseek) AS deepseek_total,
  ROUND(SUM(llm_cost_usd), 2) AS cost_usd_total,
  COUNT(*) AS days_with_data
FROM metrics_daily
WHERE date > date('now', '-14 days')`,
  a1: `SELECT action, COALESCE(reason_code, '(none)') AS reason_code, COUNT(*) AS cnt
FROM decision_log
WHERE created_at > datetime('now', '-14 days')
GROUP BY action, reason_code
ORDER BY action, cnt DESC`,
  a2: `SELECT action_type,
       COUNT(*) AS total,
       SUM(CASE WHEN consumed_at IS NOT NULL THEN 1 ELSE 0 END) AS consumed,
       SUM(CASE WHEN consumed_at IS NULL AND expires_at <= datetime('now') THEN 1 ELSE 0 END) AS expired_unconsumed
FROM pending_actions
WHERE created_at > datetime('now', '-14 days')
GROUP BY action_type
ORDER BY total DESC`,
};

function usage() {
  return `Usage:
  pnpm --filter worker v15:review -- --live [--output <path>]
  pnpm --filter worker v15:review -- --from-dir <fixture-dir> [--output <path>]

Notes:
  --live runs remote wrangler D1 queries and should only be used on or after 2026-05-16.
  --from-dir reads q1.json ... q6.json and optional a1.json/a2.json for dry-run testing.`;
}

function parseArgs(argv) {
  const args = { live: false, fromDir: '', output: defaultOutput };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      continue;
    } else if (arg === '--live') {
      args.live = true;
    } else if (arg === '--from-dir') {
      args.fromDir = argv[index + 1] ?? '';
      index += 1;
    } else if (arg === '--output') {
      args.output = resolve(argv[index + 1] ?? '');
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (args.live && args.fromDir) {
    throw new Error('Use either --live or --from-dir, not both.');
  }

  if (!args.live && !args.fromDir) {
    throw new Error('Choose --live or --from-dir.\n\n' + usage());
  }

  return args;
}

function readFixtureRows(dir) {
  return Object.fromEntries(Object.keys(queries).map((key) => {
    const path = resolve(dir, `${key}.json`);
    if (!existsSync(path)) {
      if (key === 'a1' || key === 'a2') {
        return [key, []];
      }
      throw new Error(`Missing fixture file: ${path}`);
    }
    return [key, parseWranglerJson(readFileSync(path, 'utf8'))];
  }));
}

function runLiveRows() {
  const rows = {};

  for (const [key, command] of Object.entries(queries)) {
    console.error(`[v15-review] running ${key}`);
    const output = execFileSync(
      'pnpm',
      ['exec', 'wrangler', 'd1', 'execute', 'stock-analytics', '--remote', '--json', '--command', command],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    );
    rows[key] = parseWranglerJson(output);
  }

  return rows;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const rows = args.live ? runLiveRows() : readFixtureRows(args.fromDir);
  const report = buildReviewReport({ rows });

  mkdirSync(dirname(args.output), { recursive: true });
  writeFileSync(args.output, report);
  console.log(`Wrote ${args.output}`);
}

main();
