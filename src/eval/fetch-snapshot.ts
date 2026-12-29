import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { assertSafeGitHubApiUrl } from '@/security/url-guard';
import { stripHandles, truncateText } from '@/github/client';
import { checkQueryLeakage, sanitizeQueryIssue } from '@/eval/leakage';
import type {
  DuplicateQueryMeta,
  SanitizedQueryIssue,
  SnapshotFile,
  SnapshotIssue,
  SplitsFile,
} from '@/eval/snapshot-types';

const OWNER = 'microsoft';
const REPO = 'TypeScript';
const DUPLICATE_LABEL = 'Duplicate';
const TARGET_QUERIES = 150;
const DEV_COUNT = 50;
const POOL_PAGES = 35; // 35 * 100 = up to 3,500 issues (minus PRs) + originals
const SEED = 20261229;

const CACHE_DIR = path.resolve(process.cwd(), 'data', 'fetch-cache');
const SNAPSHOT_PATH = path.resolve(process.cwd(), 'data', 'snapshot.json');
const SPLITS_PATH = path.resolve(process.cwd(), 'data', 'splits.json');

const DUPLICATE_POINTER_RE =
  /(?:duplicate\s+of|dup\s+of|closing\s+(?:this\s+)?in\s+favou?r\s+of|same\s+as|already\s+(?:tracked|reported|requested)\s+in|duplicates)\s+(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/|#)(\d+)/i;

interface CachedResponse<T> {
  etag?: string;
  data: T;
}

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  labels?: Array<{ name?: string } | string>;
  created_at: string;
  closed_at: string | null;
  html_url: string;
  pull_request?: unknown;
}

interface RawComment {
  id: number;
  body: string | null;
  created_at: string;
}

interface TimelineEvent {
  event?: string;
  source?: {
    issue?: {
      number?: number;
      pull_request?: unknown;
    };
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithSeed<T>(items: T[], seed: number): T[] {
  const arr = [...items];
  const rand = mulberry32(seed);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function cachePathFor(url: string): string {
  const hash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 24);
  return path.join(CACHE_DIR, `${hash}.json`);
}

async function cachedGitHubGet<T>(url: string, token?: string): Promise<T> {
  assertSafeGitHubApiUrl(url);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cPath = cachePathFor(url);

  let cached: CachedResponse<T> | null = null;
  if (fs.existsSync(cPath)) {
    try {
      cached = JSON.parse(fs.readFileSync(cPath, 'utf8')) as CachedResponse<T>;
      // Reuse cached response directly when present for resumability without burning rate limits
      if (cached?.data !== undefined) {
        return cached.data;
      }
    } catch {
      cached = null;
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'TriageProof-Eval/0.1',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cached?.etag) headers['If-None-Match'] = cached.etag;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });

  const remaining = Number(res.headers.get('x-ratelimit-remaining') ?? '999');
  const resetEpoch = Number(res.headers.get('x-ratelimit-reset') ?? '0');

  if (res.status === 304 && cached) {
    return cached.data;
  }

  if ((res.status === 403 || res.status === 429) && remaining === 0 && resetEpoch > 0) {
    const waitMs = Math.max(1000, resetEpoch * 1000 - Date.now() + 1500);
    if (waitMs <= 65000) {
      console.log(`Rate limit hit; sleeping ${Math.ceil(waitMs / 1000)}s...`);
      await new Promise((r) => setTimeout(r, waitMs));
      return cachedGitHubGet<T>(url, token);
    }
    throw new Error(`GitHub rate limit exhausted; reset in ${Math.ceil(waitMs / 1000)}s. Re-run to resume from cache.`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status} on ${url}: ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as T;
  const etag = res.headers.get('etag') ?? undefined;
  fs.writeFileSync(cPath, JSON.stringify({ etag, data } satisfies CachedResponse<T>));
  return data;
}

function toSnapshotIssue(raw: RawIssue): SnapshotIssue {
  return {
    number: raw.number,
    title: stripHandles(raw.title ?? ''),
    body: stripHandles(truncateText(raw.body ?? '', 6000)),
    state: raw.state,
    labels: (raw.labels ?? [])
      .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
      .filter(Boolean),
    createdAt: raw.created_at,
    closedAt: raw.closed_at,
    htmlUrl: raw.html_url,
  };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.warn('Warning: GITHUB_TOKEN is not set. Unauthenticated rate limit is 60 req/hr.');
  }

  const repoMeta = await cachedGitHubGet<{ license?: { spdx_id?: string | null } }>(
    `https://api.github.com/repos/${OWNER}/${REPO}`,
    token,
  );
  const license = repoMeta.license?.spdx_id ?? 'Apache-2.0';

  console.log(`Fetching duplicate-labelled closed issues from ${OWNER}/${REPO}...`);
  const candidateItems: RawIssue[] = [];
  for (let page = 1; page <= 4; page++) {
    const q = encodeURIComponent(`repo:${OWNER}/${REPO} is:issue is:closed label:"${DUPLICATE_LABEL}"`);
    const url = `https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=100&page=${page}`;
    const res = await cachedGitHubGet<{ items: RawIssue[] }>(url, token);
    candidateItems.push(...res.items.filter((i) => !i.pull_request));
    if (res.items.length < 100) break;
    await new Promise((r) => setTimeout(r, 400));
  }

  const validPairs: Array<{
    meta: Omit<DuplicateQueryMeta, 'split'>;
    sanitized: SanitizedQueryIssue;
    original: SnapshotIssue;
  }> = [];

  for (const item of candidateItems) {
    if (validPairs.length >= TARGET_QUERIES) break;

    const commentsUrl = `https://api.github.com/repos/${OWNER}/${REPO}/issues/${item.number}/comments?per_page=20`;
    const timelineUrl = `https://api.github.com/repos/${OWNER}/${REPO}/issues/${item.number}/timeline?per_page=30`;

    const [comments, timeline] = await Promise.all([
      cachedGitHubGet<RawComment[]>(commentsUrl, token),
      cachedGitHubGet<TimelineEvent[]>(timelineUrl, token),
    ]);

    let originalNum: number | null = null;
    let pointerSource: 'comment' | 'timeline' = 'comment';

    for (const c of comments) {
      const m = DUPLICATE_POINTER_RE.exec(c.body ?? '');
      if (m && Number(m[1]) !== item.number) {
        originalNum = Number(m[1]);
        pointerSource = 'comment';
        break;
      }
    }

    if (originalNum === null) {
      for (const ev of timeline) {
        if (
          (ev.event === 'marked_as_duplicate' || ev.event === 'cross-referenced') &&
          ev.source?.issue?.number &&
          !ev.source.issue.pull_request &&
          ev.source.issue.number !== item.number
        ) {
          originalNum = ev.source.issue.number;
          pointerSource = 'timeline';
          break;
        }
      }
    }

    if (originalNum === null) continue;

    try {
      const origRaw = await cachedGitHubGet<RawIssue>(
        `https://api.github.com/repos/${OWNER}/${REPO}/issues/${originalNum}`,
        token,
      );
      if (origRaw.pull_request) continue;
      if (new Date(origRaw.created_at) >= new Date(item.created_at)) continue;

      const sanitized = sanitizeQueryIssue(
        {
          number: item.number,
          title: item.title ?? '',
          body: truncateText(item.body ?? '', 6000),
          createdAt: item.created_at,
          htmlUrl: item.html_url,
          comments: comments.map((c) => ({
            id: c.id,
            body: truncateText(c.body ?? '', 2000),
            createdAt: c.created_at,
          })),
        },
        originalNum,
      );

      const leak = checkQueryLeakage(sanitized, originalNum);
      if (leak.leaked) {
        console.warn(`Skipping #${item.number} due to residual leakage: ${leak.reasons.join(', ')}`);
        continue;
      }

      const labels = (item.labels ?? [])
        .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
        .filter(Boolean);

      validPairs.push({
        meta: {
          number: item.number,
          createdAt: item.created_at,
          labels,
          groundTruthOriginalNumber: originalNum,
          originalCreatedAt: origRaw.created_at,
          pointerSource,
        },
        sanitized,
        original: toSnapshotIssue(origRaw),
      });
    } catch {
      continue;
    }
  }

  console.log(`Collected ${validPairs.length} valid (query, older-original) pairs.`);

  // Fetch broad shared candidate pool (open + closed, duplicate + non-duplicate)
  const poolMap = new Map<number, SnapshotIssue>();
  for (const p of validPairs) {
    poolMap.set(p.original.number, p.original);
  }

  console.log(`Fetching up to ${POOL_PAGES * 100} general issues for shared candidate pool...`);
  for (let page = 1; page <= POOL_PAGES; page++) {
    const url = `https://api.github.com/repos/${OWNER}/${REPO}/issues?state=all&per_page=100&page=${page}`;
    const items = await cachedGitHubGet<RawIssue[]>(url, token);
    for (const raw of items) {
      if (raw.pull_request) continue;
      if (!poolMap.has(raw.number)) {
        poolMap.set(raw.number, toSnapshotIssue(raw));
      }
    }
    if (items.length < 100) break;
  }

  const pool = Array.from(poolMap.values()).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );

  const shuffled = shuffleWithSeed(validPairs, SEED);
  const devCutoff = Math.min(DEV_COUNT, Math.floor(shuffled.length / 3));

  const queriesMeta: DuplicateQueryMeta[] = shuffled.map((p, idx) => ({
    ...p.meta,
    split: idx < devCutoff ? 'dev' : 'test',
  }));

  const sanitizedQueries: Record<number, SanitizedQueryIssue> = {};
  for (const p of shuffled) {
    sanitizedQueries[p.meta.number] = p.sanitized;
  }

  const earliest = pool[0]?.createdAt ?? '';
  const latest = pool[pool.length - 1]?.createdAt ?? '';

  const snapshot: SnapshotFile = {
    repo: `${OWNER}/${REPO}`,
    license,
    fetchedAt: new Date().toISOString(),
    pool,
    sanitizedQueries,
  };

  const splits: SplitsFile = {
    repo: `${OWNER}/${REPO}`,
    license,
    seed: SEED,
    createdAt: snapshot.fetchedAt,
    poolCount: pool.length,
    poolDateRange: { earliest, latest },
    devCount: queriesMeta.filter((q) => q.split === 'dev').length,
    testCount: queriesMeta.filter((q) => q.split === 'test').length,
    queries: queriesMeta,
  };

  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot));
  fs.writeFileSync(SPLITS_PATH, JSON.stringify(splits, null, 2));

  console.log(`\nSnapshot saved (gitignored): ${SNAPSHOT_PATH}`);
  console.log(`Splits saved (committable):  ${SPLITS_PATH}`);
  console.log(`Pool size: ${splits.poolCount} issues (${earliest} to ${latest})`);
  console.log(`Queries: ${splits.devCount} dev, ${splits.testCount} test`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
