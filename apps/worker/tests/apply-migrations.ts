import { env } from 'cloudflare:test';

// Read migration SQL as raw string via Vite's ?raw import
import migrations from '../migrations/0001_init_schema.sql?raw';

// Split by semicolons into individual statements, strip comments,
// and execute each statement separately
const statements = migrations
  .split(';')
  .map((s: string) =>
    s
      .split('\n')
      .filter((line: string) => !line.trimStart().startsWith('--'))
      .join('\n')
      .trim(),
  )
  .filter((s: string) => s.length > 0);

for (const stmt of statements) {
  await env.DB.prepare(stmt).run();
}
