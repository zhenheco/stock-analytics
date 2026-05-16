#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildUsageReport } from './lib/usage-report.mjs';
import { parseWranglerJson } from './lib/v15-report.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultOutput = resolve(__dirname, '../../../docs/investor/weekly-usage-report.md');

const queries = {
  digestRuns: `SELECT sent, full_card_count, summarized_card_count, candidate_count
FROM candidate_digest_runs
WHERE created_at > datetime('now', '-7 days')`,
  digestActions: `SELECT status, action_kind, card_kind, COUNT(*) AS cnt
FROM candidate_digest_actions
WHERE created_at > datetime('now', '-7 days')
GROUP BY status, action_kind, card_kind`,
  decisions: `SELECT action, COALESCE(reason_code, '(none)') AS reason_code, COUNT(*) AS cnt
FROM decision_log
WHERE created_at > datetime('now', '-7 days')
GROUP BY action, reason_code`,
  nl: `SELECT COALESCE(outcome_reason, '(none)') AS outcome_reason, COUNT(*) AS cnt
FROM nl_intent_log
WHERE created_at > datetime('now', '-7 days')
GROUP BY outcome_reason`,
  paper: `SELECT
  kind,
  source,
  COUNT(*) AS cnt
FROM paper_command_log
WHERE created_at > datetime('now', '-7 days')
GROUP BY kind, source`,
  metricsDaily: `SELECT llm_calls_haiku, llm_calls_deepseek, llm_cost_usd
FROM metrics_daily
WHERE date > date('now', '-7 days')`,
  watchlist: `SELECT 'current' AS bucket, COUNT(*) AS cnt FROM watchlist
UNION ALL
SELECT 'added', COUNT(*) FROM decision_log
 WHERE action='add' AND created_at > datetime('now', '-7 days')
UNION ALL
SELECT 'removed', COUNT(*) FROM decision_log
 WHERE action='remove' AND created_at > datetime('now', '-7 days')`,
};

function usage() {
  return `Usage:
  pnpm --filter worker usage:report -- --live [--output <path>]
  pnpm --filter worker usage:report -- --from-dir <fixture-dir> [--output <path>]`;
}

function parseArgs(argv) {
  const args = { live: false, fromDir: '', output: defaultOutput };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    if (arg === '--live') {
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
    if (!existsSync(path)) return [key, []];
    return [key, parseWranglerJson(readFileSync(path, 'utf8'))];
  }));
}

function runLiveRows() {
  const rows = {};
  for (const [key, command] of Object.entries(queries)) {
    console.error(`[usage-report] running ${key}`);
    const output = execFileSync(
      'pnpm',
      ['exec', 'wrangler', 'd1', 'execute', 'stock-analytics', '--remote', '--json', '--command', command],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    );
    rows[key] = parseWranglerJson(output);
  }
  return rows;
}

const args = parseArgs(process.argv.slice(2));
const rows = args.live ? runLiveRows() : readFixtureRows(args.fromDir);
const report = buildUsageReport({ rows });
mkdirSync(dirname(args.output), { recursive: true });
writeFileSync(args.output, report);
console.log(`Wrote ${args.output}`);
