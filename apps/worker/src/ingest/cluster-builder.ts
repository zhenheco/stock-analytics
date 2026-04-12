export interface ClusterInput {
  id: string;
  sourceType: 'news' | 'post';
  title: string;
  publishedAt: string;
  symbols: string[];
}

export interface ClusterGroup {
  clusterKey: string;
  representativeId: string;
  memberIds: string[];
  members: ClusterInput[];
  firstSeenAt: string;
  lastSeenAt: string;
  symbols: string[];
  title: string;
}

export interface BuildClustersOptions {
  threshold?: number;
  windowHours?: number;
}

const CJK_RE = /[\u4e00-\u9fff]/;

export function tokenizeTitle(title: string): string[] {
  if (!title) return [];

  const tokens: string[] = [];
  const asciiMatches = title.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const token of asciiMatches) {
    if (token.length >= 2) tokens.push(token);
  }

  let run = '';
  const flush = () => {
    for (let i = 0; i < run.length; i++) {
      tokens.push(run.charAt(i));
    }
    for (let i = 0; i + 1 < run.length; i++) {
      tokens.push(run.slice(i, i + 2));
    }
    run = '';
  };

  for (const ch of title) {
    if (CJK_RE.test(ch)) run += ch;
    else flush();
  }
  flush();

  if (tokens.length === 0 && title.trim().length > 0) {
    tokens.push(title.trim().toLowerCase());
  }

  return tokens;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;

  let intersection = 0;
  for (const value of a) {
    if (b.has(value)) intersection++;
  }

  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function hashTokens(tokens: string[]): string {
  const joined = [...tokens].sort().join('|');
  let hash = 0;
  for (let i = 0; i < joined.length; i++) {
    hash = (hash * 31 + joined.charCodeAt(i)) | 0;
  }
  return `c${(hash >>> 0).toString(16)}`;
}

export function buildClusters(
  inputs: ClusterInput[],
  opts: BuildClustersOptions = {},
): ClusterGroup[] {
  const threshold = opts.threshold ?? 0.4;
  const windowMs = (opts.windowHours ?? 24) * 3600_000;
  const sorted = [...inputs].sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));

  interface WorkingCluster {
    tokens: Set<string>;
    group: ClusterGroup;
  }

  const working: WorkingCluster[] = [];

  for (const item of sorted) {
    const tokens = new Set(tokenizeTitle(item.title));
    if (tokens.size === 0) continue;

    const itemTs = Date.parse(item.publishedAt);
    let bestMatch: WorkingCluster | null = null;
    let bestScore = 0;

    for (const candidate of working) {
      const lastTs = Date.parse(candidate.group.lastSeenAt);
      if (itemTs - lastTs > windowMs) continue;

      const score = jaccard(tokens, candidate.tokens);
      if (score > bestScore) {
        bestScore = score;
        bestMatch = candidate;
      }
    }

    if (bestMatch && bestScore >= threshold) {
      bestMatch.group.memberIds.push(item.id);
      bestMatch.group.members.push(item);
      bestMatch.group.lastSeenAt = item.publishedAt;
      for (const symbol of item.symbols) {
        if (!bestMatch.group.symbols.includes(symbol)) {
          bestMatch.group.symbols.push(symbol);
        }
      }
      for (const token of tokens) {
        bestMatch.tokens.add(token);
      }
      continue;
    }

    const group: ClusterGroup = {
      clusterKey: hashTokens([...tokens]),
      representativeId: item.id,
      memberIds: [item.id],
      members: [item],
      firstSeenAt: item.publishedAt,
      lastSeenAt: item.publishedAt,
      symbols: [...item.symbols],
      title: item.title,
    };
    working.push({ tokens: new Set(tokens), group });
  }

  return working.map((entry) => entry.group);
}
