import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyAllMigrations } from '../apply-migrations';
import { persistClusters } from '../../src/ingest/cluster-persist';
import type { ClusterGroup } from '../../src/ingest/cluster-builder';

describe('persistClusters', () => {
  beforeEach(async () => {
    await applyAllMigrations(env.DB);
    await env.DB.exec(`DELETE FROM event_cluster_members; DELETE FROM event_clusters;`);
  });

  const groups: ClusterGroup[] = [
    {
      clusterKey: 'c1234',
      representativeId: '1',
      memberIds: ['1', '2'],
      members: [
        { id: '1', sourceType: 'news', title: '伊朗以色列衝突升溫', publishedAt: '2026-04-12T08:00:00Z', symbols: [] },
        { id: '2', sourceType: 'news', title: '伊朗以色列再升溫', publishedAt: '2026-04-12T09:00:00Z', symbols: [] },
      ],
      firstSeenAt: '2026-04-12T08:00:00Z',
      lastSeenAt: '2026-04-12T09:00:00Z',
      symbols: [],
      title: '伊朗以色列衝突升溫',
    },
  ];

  it('inserts cluster row + member rows', async () => {
    const res = await persistClusters(env.DB, groups);
    expect(res.inserted).toBe(1);
    const clusters = await env.DB.prepare(`SELECT id, title, mention_count FROM event_clusters`).all<{
      id: string;
      title: string;
      mention_count: number;
    }>();
    expect(clusters.results.length).toBe(1);
    expect(clusters.results[0]!.title).toBe('伊朗以色列衝突升溫');
    expect(clusters.results[0]!.mention_count).toBe(2);
    const members = await env.DB.prepare(`SELECT source_id FROM event_cluster_members`).all<{ source_id: string }>();
    expect(members.results.map((m) => m.source_id).sort()).toEqual(['1', '2']);
  });

  it('is idempotent — running twice does not duplicate members', async () => {
    await persistClusters(env.DB, groups);
    await persistClusters(env.DB, groups);
    const members = await env.DB.prepare(`SELECT COUNT(*) as n FROM event_cluster_members`).first<{ n: number }>();
    expect(members?.n).toBe(2);
  });

  it('computes source_diversity from distinct source_type+sourceId source fields', async () => {
    const mixed: ClusterGroup[] = [
      {
        ...groups[0]!,
        clusterKey: groups[0]!.clusterKey,
        members: [
          { id: '3', sourceType: 'news', title: 'A', publishedAt: '2026-04-12T08:00:00Z', symbols: [] },
          { id: '4', sourceType: 'post', title: 'B', publishedAt: '2026-04-12T08:00:00Z', symbols: [] },
        ],
        memberIds: ['3', '4'],
      },
    ];
    await persistClusters(env.DB, mixed);
    const row = await env.DB.prepare(`SELECT source_diversity FROM event_clusters LIMIT 1`).first<{ source_diversity: number }>();
    expect(row?.source_diversity).toBe(2);
  });

  it('does not merge into stale cluster outside time window', async () => {
    const oldGroup: ClusterGroup = {
      clusterKey: 'samekey',
      representativeId: '100',
      memberIds: ['100'],
      members: [
        {
          id: '100',
          sourceType: 'news',
          title: 'X',
          publishedAt: '2026-04-01T00:00:00Z',
          symbols: [],
        },
      ],
      firstSeenAt: '2026-04-01T00:00:00Z',
      lastSeenAt: '2026-04-01T00:00:00Z',
      symbols: [],
      title: 'X',
    };
    await persistClusters(env.DB, [oldGroup], { windowHours: 24 });

    const newGroup: ClusterGroup = {
      ...oldGroup,
      representativeId: '200',
      memberIds: ['200'],
      members: [
        {
          id: '200',
          sourceType: 'news',
          title: 'X again',
          publishedAt: '2026-04-12T00:00:00Z',
          symbols: [],
        },
      ],
      firstSeenAt: '2026-04-12T00:00:00Z',
      lastSeenAt: '2026-04-12T00:00:00Z',
    };
    await persistClusters(env.DB, [newGroup], { windowHours: 24 });

    const rows = await env.DB.prepare(`SELECT id FROM event_clusters`).all<{ id: string }>();
    expect(rows.results.length).toBe(2);
  });
});
