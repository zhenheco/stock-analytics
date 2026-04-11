import { env } from 'cloudflare:test';

// Read migration SQL as raw string via Vite's ?raw import
import migrations from '../migrations/0001_init_schema.sql?raw';
import seedMigration from '../migrations/0002_seed_watchlist.sql?raw';
import expandWatchlist from '../migrations/0003_expand_watchlist.sql?raw';
import watchlistSelectionSchema from '../migrations/0004_watchlist_selection_schema.sql?raw';
import seedFactorCatalog from '../migrations/0005_seed_factor_catalog_and_policy.sql?raw';
import seedPromptVersions from '../migrations/0006_seed_initial_prompt_versions.sql?raw';

function splitStatements(sql: string): string[] {
  return sql
    .split(';')
    .map((s: string) =>
      s
        .split('\n')
        .filter((line: string) => !line.trimStart().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter((s: string) => s.length > 0);
}

// Apply schema migration
for (const stmt of splitStatements(migrations)) {
  await env.DB.prepare(stmt).run();
}

// Apply seed migration
for (const stmt of splitStatements(seedMigration)) {
  await env.DB.prepare(stmt).run();
}

// Apply expanded watchlist migration
for (const stmt of splitStatements(expandWatchlist)) {
  await env.DB.prepare(stmt).run();
}

// Apply watchlist selection schema (0004)
for (const stmt of splitStatements(watchlistSelectionSchema)) {
  await env.DB.prepare(stmt).run();
}

// Apply factor catalog + policy seed (0005)
for (const stmt of splitStatements(seedFactorCatalog)) {
  await env.DB.prepare(stmt).run();
}

// Apply initial prompt versions seed (0006)
for (const stmt of splitStatements(seedPromptVersions)) {
  await env.DB.prepare(stmt).run();
}
