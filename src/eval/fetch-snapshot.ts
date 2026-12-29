import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { assertSafeGitHubApiUrl } from '@/security/url-guard';
import { stripHandles, truncateText } from '@/github/client';
import {
  checkPoolItemLeakage,
  checkQueryLeakage,
  sanitizePoolIssue,
  sanitizeQueryIssue,
} from '@/eval/leakage';
import { percentile } from '@/eval/metrics';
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
const MIN_DISTRACTORS_PER_QUERY = 1000;
const STRATIFIED_BUCKETS = 12;
const PAGES_PER_BUCKET = 3; // 12 * 3 * 100 = up to 3,600 stratified issues + originals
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
    throw new Error(
      `GitHub rate limit exhausted; reset in ${Math.ceil(waitMs / 1000)}s. Re-run to resume from cache.`,
    );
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

function toPoolIssue(raw: RawIssue): SnapshotIssue {
  return {
    number: raw.number,
    title: stripHandles(raw.title ?? ''),
    body: stripHandles(truncateText(raw.body ?? '', 6000)),
    createdAt: raw.created_at,
    htmlUrl: raw.html_url,
  };
}

function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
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
  for (let page = 1; page <= 5; page++) {
    const q = encodeURIComponent(`repo:${OWNER}/${REPO} is:issue is:closed label:"${DUPLICATE_LABEL}"`);
    const url = `https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=100&page=${page}`;
    const res = await cachedGitHubGet<{ items: RawIssue[] }>(url, token);
    candidateItems.push(...res.items.filter((i) => !i.pull_request));
    if (res.items.length < 100) break;
    await new Promise((r) => setTimeout(r, 2100)); // Search API limit: 30 req/min
  }

  const validPairs: Array<{
    meta: Omit<DuplicateQueryMeta, 'split' | 'candidatePoolSize'>;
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
        original: toPoolIssue(origRaw),
      });
    } catch {
      continue;
    }
  }

  console.log(`Collected ${validPairs.length} raw valid (query, older-original) pairs.`);
  if (validPairs.length === 0) {
    throw new Error('No valid pairs collected.');
  }

  // Stratified sampling across the query date range (with 365-day pre-window for older distractors)
  const queryTimes = validPairs.map((p) => new Date(p.meta.createdAt).getTime());
  const minQueryMs = Math.min(...queryTimes);
  const maxQueryMs = Math.max(...queryTimes);
  const poolStartMs = minQueryMs - 365 * 24 * 60 * 60 * 1000;
  const bucketSpanMs = Math.max(1, Math.floor((maxQueryMs - poolStartMs) / STRATIFIED_BUCKETS));

  const poolMap = new Map<number, SnapshotIssue>();
  for (const p of validPairs) {
    poolMap.set(p.original.number, p.original);
  }

  console.log(
    `Stratified pool sampling across ${STRATIFIED_BUCKETS} buckets (${formatDate(poolStartMs)} to ${formatDate(maxQueryMs)})...`,
  );

  for (let b = 0; b < STRATIFIED_BUCKETS; b++) {
    const startMs = poolStartMs + b * bucketSpanMs;
    const endMs = b === STRATIFIED_BUCKETS - 1 ? maxQueryMs : poolStartMs + (b + 1) * bucketSpanMs;
    const range = `${formatDate(startMs)}..${formatDate(endMs)}`;

    for (let page = 1; page <= PAGES_PER_BUCKET; page++) {
      const q = encodeURIComponent(`repo:${OWNER}/${REPO} is:issue created:${range}`);
      const url = `https://api.github.com/search/issues?q=${q}&sort=created&order=asc&per_page=100&page=${page}`;
      const res = await cachedGitHubGet<{ items: RawIssue[] }>(url, token);
      for (const raw of res.items) {
        if (raw.pull_request) continue;
        if (!poolMap.has(raw.number)) {
          poolMap.set(raw.number, toPoolIssue(raw));
        }
      }
      if (res.items.length < 100) break;
      await new Promise((r) => setTimeout(r, 2100)); // Search API limit: 30 req/min
    }
  }

  // Remove any query issue itself from the pool, and scrub any mention of query numbers from pool items
  const allQueryNumbers = new Set(validPairs.map((p) => p.meta.number));
  for (const qNum of allQueryNumbers) {
    poolMap.delete(qNum);
  }

  const rawPool = Array.from(poolMap.values()).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
  const pool = rawPool.map((item) => sanitizePoolIssue(item, allQueryNumbers));

  // Verify zero leakage on every pool item
  for (const item of pool) {
    const poolLeak = checkPoolItemLeakage(item, allQueryNumbers);
    if (poolLeak.leaked) {
      throw new Error(`Pool leakage detected: ${poolLeak.reasons.join('; ')}`);
    }
  }

  // Keep only queries with at least MIN_DISTRACTORS_PER_QUERY older candidates in the pool
  const filteredPairs: Array<{
    pair: (typeof validPairs)[number];
    candidatePoolSize: number;
  }> = [];

  for (const p of validPairs) {
    const qMs = new Date(p.meta.createdAt).getTime();
    const olderCount = pool.filter(
      (cand) => new Date(cand.createdAt).getTime() < qMs && cand.number !== p.meta.number,
    ).length;
    if (olderCount >= MIN_DISTRACTORS_PER_QUERY) {
      filteredPairs.push({ pair: p, candidatePoolSize: olderCount });
    }
  }

  console.log(
    `Queries remaining after >=${MIN_DISTRACTORS_PER_QUERY} older distractors filter: ${filteredPairs.length}/${validPairs.length}`,
  );
  if (filteredPairs.length < 100) {
    console.warn(`Note: fewer than 100 valid queries remain (${filteredPairs.length}); keeping all valid queries.`);
  }

  const shuffled = shuffleWithSeed(filteredPairs, SEED);
  const devCutoff = Math.min(DEV_COUNT, Math.floor(shuffled.length / 3));

  const queriesMeta: DuplicateQueryMeta[] = shuffled.map(({ pair, candidatePoolSize }, idx) => ({
    ...pair.meta,
    candidatePoolSize,
    split: idx < devCutoff ? 'dev' : 'test',
  }));

  const sanitizedQueries: Record<number, SanitizedQueryIssue> = {};
  for (const { pair } of shuffled) {
    sanitizedQueries[pair.meta.number] = pair.sanitized;
  }

  const poolSizes = queriesMeta.map((q) => q.candidatePoolSize);
  const minPool = poolSizes.length > 0 ? Math.min(...poolSizes) : 0;
  const maxPool = poolSizes.length > 0 ? Math.max(...poolSizes) : 0;
  const medianPool = percentile(poolSizes, 50);
  const chanceR1 =
    poolSizes.length > 0
      ? Number((poolSizes.reduce((acc, s) => acc + 1 / s, 0) / poolSizes.length).toFixed(6))
      : 0;
  const chanceR3 =
    poolSizes.length > 0
      ? Number((poolSizes.reduce((acc, s) => acc + Math.min(3, s) / s, 0) / poolSizes.length).toFixed(6))
      : 0;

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
    rawValidPairsBeforePoolFilter: validPairs.length,
    poolStats: {
      totalPoolCount: pool.length,
      poolDateRange: { earliest, latest },
      perQueryCandidatePool: { min: minPool, median: medianPool, max: maxPool },
      chanceRecallAt1: chanceR1,
      chanceRecallAt3: chanceR3,
    },
    devCount: queriesMeta.filter((q) => q.split === 'dev').length,
    testCount: queriesMeta.filter((q) => q.split === 'test').length,
    queries: queriesMeta,
  };

  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot));
  fs.writeFileSync(SPLITS_PATH, JSON.stringify(splits, null, 2));

  console.log(`\nSnapshot saved (gitignored): ${SNAPSHOT_PATH}`);
  console.log(`Splits saved (committable):  ${SPLITS_PATH}`);
  console.log(`Total pool: ${splits.poolStats.totalPoolCount} issues (${earliest} to ${latest})`);
  console.log(`Per-query pool size: min=${minPool}, median=${medianPool}, max=${maxPool}`);
  console.log(
    `Chance-level Recall@1=${(chanceR1 * 100).toFixed(3)}%, Recall@3=${(chanceR3 * 100).toFixed(3)}%`,
  );
  console.log(`Queries: ${splits.devCount} dev, ${splits.testCount} test`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
