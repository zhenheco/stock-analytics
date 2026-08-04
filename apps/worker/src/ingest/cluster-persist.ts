import type { ClusterGroup } from './cluster-builder';

export interface PersistResult {
  inserted: number;
  membersInserted: number;
}

export interface PersistOptions {
  windowHours?: number;
}

function cryptoRandomId(): string {
  return crypto.randomUUID?.() ?? `c-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export async function persistClusters(
  db: D1Database,
  groups: ClusterGroup[],
  opts: PersistOptions = {},
): Promise<PersistResult> {
  let inserted = 0;
  let membersInserted = 0;
  const windowHours = opts.windowHours ?? 24;

  for (const g of groups) {
    const threshold = new Date(Date.parse(g.firstSeenAt) - windowHours * 3600_000).toISOString();
    const existing = await db
      .prepare(
        `SELECT id
           FROM event_clusters
          WHERE cluster_key = ?
            AND datetime(last_seen_at) >= datetime(?)
          ORDER BY last_seen_at DESC
          LIMIT 1`,
      )
      .bind(g.clusterKey, threshold)
      .first<{ id: string }>();

    let clusterId: string;
    if (existing) {
      clusterId = existing.id;
      await db
        .prepare(
          `UPDATE event_clusters
           SET mention_count = mention_count + ?,
               last_seen_at = CASE WHEN ? > last_seen_at THEN ? ELSE last_seen_at END
           WHERE id = ?`,
        )
        .bind(g.members.length, g.lastSeenAt, g.lastSeenAt, clusterId)
        .run();
    } else {
      clusterId = cryptoRandomId();
      const diversity = new Set(g.members.map((m) => m.sourceType)).size;
      await db
        .prepare(
          `INSERT INTO event_clusters (id, cluster_key, title, importance, mention_count, source_diversity, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          clusterId,
          g.clusterKey,
          g.title,
          0,
          g.members.length,
          diversity,
          g.firstSeenAt,
          g.lastSeenAt,
        )
        .run();
      inserted++;
    }

    for (const m of g.members) {
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO event_cluster_members (cluster_id, source_type, source_id) VALUES (?, ?, ?)`,
        )
        .bind(clusterId, m.sourceType, m.id)
        .run();
      if (result.meta?.changes) membersInserted += result.meta.changes;
    }
  }

  return { inserted, membersInserted };
}
