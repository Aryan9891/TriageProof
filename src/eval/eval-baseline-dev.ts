import fs from 'fs';
import path from 'path';
import { BM25Index } from '@/retrieval/bm25';
import { classifyIssueByRules, type IssueCategory } from '@/agents/baseline';
import { checkQueryLeakage } from '@/eval/leakage';
import { percentile, wilsonInterval } from '@/eval/metrics';
import type { SnapshotFile, SplitsFile } from '@/eval/snapshot-types';

const SNAPSHOT_PATH = path.resolve(process.cwd(), 'data', 'snapshot.json');
const SPLITS_PATH = path.resolve(process.cwd(), 'data', 'splits.json');

function mapRepoLabelsToCategory(labels: string[]): IssueCategory | null {
  const lower = labels.map((l) => l.toLowerCase());
  if (lower.some((l) => l === 'bug' || l.includes('bug'))) return 'bug';
  if (lower.some((l) => l === 'suggestion' || l === 'enhancement' || l === 'feature')) return 'feature';
  if (lower.some((l) => l === 'question')) return 'question';
  return null;
}

function main() {
  if (!fs.existsSync(SNAPSHOT_PATH) || !fs.existsSync(SPLITS_PATH)) {
    console.error('Missing data/snapshot.json or data/splits.json. Run fetch-snapshot.ts first.');
    process.exit(1);
  }

  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')) as SnapshotFile;
  const splits = JSON.parse(fs.readFileSync(SPLITS_PATH, 'utf8')) as SplitsFile;

  const devQueries = splits.queries.filter((q) => q.split === 'dev');
  console.log(`Evaluating BM25 + Rule Baseline on DEV split (${devQueries.length} queries)...`);
  console.log(
    `Pool size: ${splits.poolStats.totalPoolCount} (${splits.poolStats.poolDateRange.earliest} to ${splits.poolStats.poolDateRange.latest})`,
  );
  console.log(
    `Per-query pool: min=${splits.poolStats.perQueryCandidatePool.min}, median=${splits.poolStats.perQueryCandidatePool.median}, max=${splits.poolStats.perQueryCandidatePool.max}`,
  );
  console.log(
    `Chance-level Recall@1=${(splits.poolStats.chanceRecallAt1 * 100).toFixed(3)}%, Recall@3=${(splits.poolStats.chanceRecallAt3 * 100).toFixed(3)}%`,
  );

  // Verify zero leakage before running
  let leakCount = 0;
  for (const q of devQueries) {
    const queryIssue = snapshot.sanitizedQueries[q.number];
    const check = checkQueryLeakage(queryIssue, q.groundTruthOriginalNumber);
    if (check.leaked) {
      leakCount++;
      console.error(`LEAKAGE on #${q.number}: ${check.reasons.join(', ')}`);
    }
  }
  console.log(`Leakage check: ${leakCount}/${devQueries.length} leaked.\n`);
  if (leakCount > 0) process.exit(1);

  const index = new BM25Index(snapshot.pool);

  let r1 = 0;
  let r3 = 0;
  let clsCorrect = 0;
  let clsTotal = 0;
  const latenciesMs: number[] = [];
  const failures: Array<{ query: number; expected: number; top3: number[] }> = [];

  for (const q of devQueries) {
    const queryIssue = snapshot.sanitizedQueries[q.number];
    const t0 = performance.now();

    const queryText = `${queryIssue.title}\n${queryIssue.body}`;
    const hits = index.search(queryText, {
      topK: 5,
      createdBeforeIso: q.createdAt,
      excludeNumber: q.number,
    });
    const cls = classifyIssueByRules(queryIssue.title, queryIssue.body);

    const elapsed = performance.now() - t0;
    latenciesMs.push(elapsed);

    const hitNums = hits.map((h) => h.number);
    if (hitNums[0] === q.groundTruthOriginalNumber) r1++;
    if (hitNums.slice(0, 3).includes(q.groundTruthOriginalNumber)) {
      r3++;
    } else if (failures.length < 5) {
      failures.push({
        query: q.number,
        expected: q.groundTruthOriginalNumber,
        top3: hitNums.slice(0, 3),
      });
    }

    const goldCat = mapRepoLabelsToCategory(q.labels);
    if (goldCat !== null) {
      clsTotal++;
      if (cls.category === goldCat) clsCorrect++;
    }
  }

  const r1CI = wilsonInterval(r1, devQueries.length);
  const r3CI = wilsonInterval(r3, devQueries.length);
  const clsCI = wilsonInterval(clsCorrect, clsTotal);

  console.log(`Recall@1: ${r1}/${devQueries.length} (${(r1CI.proportion * 100).toFixed(1)}%, 95% CI [${(r1CI.lower * 100).toFixed(1)}%, ${(r1CI.upper * 100).toFixed(1)}%])`);
  console.log(`Recall@3: ${r3}/${devQueries.length} (${(r3CI.proportion * 100).toFixed(1)}%, 95% CI [${(r3CI.lower * 100).toFixed(1)}%, ${(r3CI.upper * 100).toFixed(1)}%])`);
  console.log(`Rule Classifier Accuracy (on ${clsTotal} labelled dev issues): ${clsCorrect}/${clsTotal} (${(clsCI.proportion * 100).toFixed(1)}%, 95% CI [${(clsCI.lower * 100).toFixed(1)}%, ${(clsCI.upper * 100).toFixed(1)}%])`);
  console.log(`Latency: p50=${percentile(latenciesMs, 50)}ms, p95=${percentile(latenciesMs, 95)}ms`);
  console.log('\nSample dev misses (up to 5):');
  for (const f of failures) {
    console.log(`  Query #${f.query}: expected #${f.expected}, got [${f.top3.join(', ')}]`);
  }
}

main();
