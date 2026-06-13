import { env } from 'cloudflare:test';

// Read migration SQL as raw string via Vite's ?raw import
import migrations from '../migrations/0001_init_schema.sql?raw';
import seedMigration from '../migrations/0002_seed_watchlist.sql?raw';
import expandWatchlist from '../migrations/0003_expand_watchlist.sql?raw';
import watchlistSelectionSchema from '../migrations/0004_watchlist_selection_schema.sql?raw';
import seedFactorCatalog from '../migrations/0005_seed_factor_catalog_and_policy.sql?raw';
import seedPromptVersions from '../migrations/0006_seed_initial_prompt_versions.sql?raw';
import ingestPipelineSchema from '../migrations/0007_ingest_pipeline_schema.sql?raw';
import ecmSourceIndex from '../migrations/0008_ecm_source_index.sql?raw';
import interactiveExtensions from '../migrations/0009_v15_interactive_extensions.sql?raw';
import usageLoopObservability from '../migrations/0010_v16_usage_loop_observability.sql?raw';
import fundamentalsSchema from '../migrations/0011_v2_fundamentals_schema.sql?raw';
import decisionLogInvalidation from '../migrations/0012_v2_decision_log_invalidation_alert.sql?raw';
import { splitSqlStatements } from '../src/lib/split-sql';

const orderedMigrations = [
  migrations,
  seedMigration,
  expandWatchlist,
  watchlistSelectionSchema,
  seedFactorCatalog,
  seedPromptVersions,
  ingestPipelineSchema,
  ecmSourceIndex,
  interactiveExtensions,
  usageLoopObservability,
  fundamentalsSchema,
  decisionLogInvalidation,
];

let appliedMigrations: Promise<void> | null = null;

export function applyAllMigrations(db: typeof env.DB = env.DB) {
  if (!appliedMigrations) {
    appliedMigrations = (async () => {
      for (const migration of orderedMigrations) {
        for (const stmt of splitSqlStatements(migration)) {
          await db.prepare(stmt).run();
        }
      }
    })();
  }

  return appliedMigrations;
}

await applyAllMigrations(env.DB);
