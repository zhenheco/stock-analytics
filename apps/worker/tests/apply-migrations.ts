import { env } from 'cloudflare:test';

// Read migration SQL as raw string via Vite's ?raw import
import migrations from '../migrations/0001_init_schema.sql?raw';
import seedMigration from '../migrations/0002_seed_watchlist.sql?raw';
import expandWatchlist from '../migrations/0003_expand_watchlist.sql?raw';
import watchlistSelectionSchema from '../migrations/0004_watchlist_selection_schema.sql?raw';
import seedFactorCatalog from '../migrations/0005_seed_factor_catalog_and_policy.sql?raw';
import seedPromptVersions from '../migrations/0006_seed_initial_prompt_versions.sql?raw';
import { splitSqlStatements } from '../src/lib/split-sql';

// Apply schema migration
for (const stmt of splitSqlStatements(migrations)) {
  await env.DB.prepare(stmt).run();
}

// Apply seed migration
for (const stmt of splitSqlStatements(seedMigration)) {
  await env.DB.prepare(stmt).run();
}

// Apply expanded watchlist migration
for (const stmt of splitSqlStatements(expandWatchlist)) {
  await env.DB.prepare(stmt).run();
}

// Apply watchlist selection schema (0004)
for (const stmt of splitSqlStatements(watchlistSelectionSchema)) {
  await env.DB.prepare(stmt).run();
}

// Apply factor catalog + policy seed (0005)
for (const stmt of splitSqlStatements(seedFactorCatalog)) {
  await env.DB.prepare(stmt).run();
}

// Apply initial prompt versions seed (0006)
for (const stmt of splitSqlStatements(seedPromptVersions)) {
  await env.DB.prepare(stmt).run();
}
