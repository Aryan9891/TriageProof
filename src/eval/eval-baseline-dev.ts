import fs from 'fs';
import path from 'path';
import { BM25Index } from '@/retrieval/bm25';
import { checkPoolItemLeakage, checkQueryLeakage } from '@/eval/leakage';
import { percentile, wilsonInterval } from '@/eval/metrics';
import type { SnapshotFile, SplitsFile } from '@/eval/snapshot-types';

const SNAPSHOT_PATH = path.resolve(process.cwd(), 'data', 'snapshot.json');
const SPLITS_PATH = path.resolve(process.cwd(), 'data', 'splits.json');

const K_VALUES = [1, 3, 5, 10, 20, 30, 50] as const;

function main() {
  if (!fs.existsSync(SNAPSHOT_PATH) || !fs.existsSync(SPLITS_PATH)) {
    console.error('Missing data/snapshot.json or data/splits.json. Run fetch-snapshot.ts first.');
    process.exit(1);
  }

  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')) as SnapshotFile;
  const splits = JSON.parse(fs.readFileSync(SPLITS_PATH, 'utf8')) as SplitsFile;

  const devQueries = splits.queries.filter((q) => q.split === 'dev');
  console.log(`Evaluating BM25 Baseline on DEV split ONLY (${devQueries.length} queries)...`);
  console.log(
    `Pool size: ${splits.poolStats.totalPoolCount} (${splits.poolStats.poolDateRange.earliest} to ${splits.poolStats.poolDateRange.latest})`,
  );
  console.log(
    `Per-query pool: min=${splits.poolStats.perQueryCandidatePool.min}, median=${splits.poolStats.perQueryCandidatePool.median}, max=${splits.poolStats.perQueryCandidatePool.max}`,
  );
  console.log(
    `Chance-level Recall@1=${(splits.poolStats.chanceRecallAt1 * 100).toFixed(3)}%, Recall@3=${(splits.poolStats.chanceRecallAt3 * 100).toFixed(3)}%`,
  );

  // Verify zero leakage on dev queries and pool items before running
  const allQueryNums = new Set(splits.queries.map((q) => q.number));
  let poolLeakCount = 0;
  for (const p of snapshot.pool) {
    const pLeak = checkPoolItemLeakage(p, allQueryNums);
    if (pLeak.leaked) {
      poolLeakCount++;
      console.error(`POOL LEAKAGE: ${pLeak.reasons.join(', ')}`);
    }
  }
  let queryLeakCount = 0;
  for (const q of devQueries) {
    const queryIssue = snapshot.sanitizedQueries[q.number];
    const check = checkQueryLeakage(queryIssue, q.groundTruthOriginalNumber);
    if (check.leaked) {
      queryLeakCount++;
      console.error(`QUERY LEAKAGE on #${q.number}: ${check.reasons.join(', ')}`);
    }
  }
  console.log(
    `Leakage check: ${queryLeakCount}/${devQueries.length} dev queries leaked, ${poolLeakCount}/${snapshot.pool.length} pool items leaked.\n`,
  );
  if (queryLeakCount > 0 || poolLeakCount > 0) process.exit(1);

  const index = new BM25Index(snapshot.pool);

  const hitsByK = new Map<number, number>(K_VALUES.map((k) => [k, 0]));
  const latenciesMs: number[] = [];
  const missesAt50: Array<{ query: number; expected: number; top3: number[] }> = [];

  for (const q of devQueries) {
    const queryIssue = snapshot.sanitizedQueries[q.number];
    const t0 = performance.now();

    const queryText = `${queryIssue.title}\n${queryIssue.body}`;
    const hits = index.search(queryText, {
      topK: 50,
      createdBeforeIso: q.createdAt,
      excludeNumber: q.number,
    });

    latenciesMs.push(performance.now() - t0);
    const hitNums = hits.map((h) => h.number);

    for (const k of K_VALUES) {
      if (hitNums.slice(0, k).includes(q.groundTruthOriginalNumber)) {
        hitsByK.set(k, (hitsByK.get(k) ?? 0) + 1);
      }
    }

    if (!hitNums.slice(0, 50).includes(q.groundTruthOriginalNumber) && missesAt50.length < 5) {
      missesAt50.push({
        query: q.number,
        expected: q.groundTruthOriginalNumber,
        top3: hitNums.slice(0, 3),
      });
    }
  }

  console.log('BM25 Recall@K on DEV split (re-ranker ceiling):');
  for (const k of K_VALUES) {
    const count = hitsByK.get(k) ?? 0;
    const ci = wilsonInterval(count, devQueries.length);
    // Token estimate: ~450 tokens system+query + ~130 tokens per candidate (title + 450-char snippet) + ~200 output
    const estTokensPerCall = 650 + k * 130;
    const estTpmAt12Rpm = estTokensPerCall * 12;
    console.log(
      `  Recall@${String(k).padEnd(2)}: ${count}/${devQueries.length} (${(ci.proportion * 100).toFixed(1)}%, 95% CI [${(ci.lower * 100).toFixed(1)}%, ${(ci.upper * 100).toFixed(1)}%]) | Est. reranker tokens/call: ~${estTokensPerCall} (~${estTpmAt12Rpm.toLocaleString()} TPM @ 12 RPM)`,
    );
  }

  console.log(
    `\nBM25 Latency (topK=50): p50=${percentile(latenciesMs, 50)}ms, p95=${percentile(latenciesMs, 95)}ms`,
  );
  console.log('Classification accuracy: not evaluated (repo labels not stored as ground truth).');
  console.log('\nSample dev misses outside top-50 (up to 5):');
  for (const m of missesAt50) {
    console.log(`  Query #${m.query}: expected #${m.expected}, top3=[${m.top3.join(', ')}]`);
  }
}

main();
