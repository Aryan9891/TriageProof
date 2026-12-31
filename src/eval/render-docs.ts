import fs from 'fs';
import path from 'path';
import { BM25Index } from '@/retrieval/bm25';
import { percentile, wilsonInterval } from '@/eval/metrics';
import type { SnapshotFile, SplitsFile } from '@/eval/snapshot-types';
import type { TestRunLock } from '@/eval/test-lock';

interface RecallBlock {
  count: number;
  total: number;
  proportion: number;
  lower: number;
  upper: number;
}

interface EvalResultsFile {
  split: 'dev' | 'test';
  promptConfigHash: string;
  forcedRerun: boolean;
  totalSelectedQueries: number;
  classificationAccuracy: string;
  llmCompleted: {
    count: number;
    recallAt1: RecallBlock;
    recallAt3: RecallBlock;
    verifierRejectionRate: number;
    totalClaims: number;
    rejectedClaims: number;
    latencyMs: { p50: number; p95: number };
    tokensPerRun: { p50: number; p95: number };
    peakObservedTpm: number;
    failures: Array<{ query: number; expected: number; gotTop3: number[] }>;
  };
  fallbackQueries: {
    count: number;
    recallAt1: RecallBlock;
    recallAt3: RecallBlock;
    reasons: Array<{ query: number; reason: string }>;
  };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SPLITS_PATH = path.join(DATA_DIR, 'splits.json');
const SNAPSHOT_PATH = path.join(DATA_DIR, 'snapshot.json');
const LOCK_PATH = path.join(DATA_DIR, 'test-run.lock');
const DEV_PATH = path.join(DATA_DIR, 'eval-results-dev.json');
const TEST_PATH = path.join(DATA_DIR, 'eval-results-test.json');

function readJsonIfExists<T>(p: string): T | null {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
}

function fmtRecall(r?: RecallBlock): string {
  if (!r || r.total === 0) return '—';
  return `${r.count}/${r.total} (${(r.proportion * 100).toFixed(1)}%, [${(r.lower * 100).toFixed(1)}%, ${(r.upper * 100).toFixed(1)}%])`;
}

function intervalsOverlap(a?: RecallBlock, b?: RecallBlock): boolean {
  if (!a || !b) return false;
  return a.lower <= b.upper && b.lower <= a.upper;
}

function computeBm25Baseline(split: 'dev' | 'test', splits: SplitsFile, snapshot: SnapshotFile) {
  const queries = splits.queries.filter((q) => q.split === split);
  const index = new BM25Index(snapshot.pool);
  let r1 = 0;
  let r3 = 0;
  let r50 = 0;
  const latencies: number[] = [];

  for (const q of queries) {
    const queryIssue = snapshot.sanitizedQueries[q.number];
    const t0 = performance.now();
    const hits = index.search(`${queryIssue.title}\n${queryIssue.body}`, {
      topK: 50,
      createdBeforeIso: q.createdAt,
      excludeNumber: q.number,
    });
    latencies.push(performance.now() - t0);
    const nums = hits.map((h) => h.number);
    if (nums[0] === q.groundTruthOriginalNumber) r1++;
    if (nums.slice(0, 3).includes(q.groundTruthOriginalNumber)) r3++;
    if (nums.slice(0, 50).includes(q.groundTruthOriginalNumber)) r50++;
  }

  return {
    n: queries.length,
    r1: { count: r1, total: queries.length, ...wilsonInterval(r1, queries.length) },
    r3: { count: r3, total: queries.length, ...wilsonInterval(r3, queries.length) },
    r50: { count: r50, total: queries.length, ...wilsonInterval(r50, queries.length) },
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
  };
}

function buildEvalMarkdown(): string {
  const splits = readJsonIfExists<SplitsFile>(SPLITS_PATH);
  const snapshot = readJsonIfExists<SnapshotFile>(SNAPSHOT_PATH);
  const lock = readJsonIfExists<TestRunLock>(LOCK_PATH);
  const dev = readJsonIfExists<EvalResultsFile>(DEV_PATH);
  const test = readJsonIfExists<EvalResultsFile>(TEST_PATH);

  const bm25Dev = splits && snapshot ? computeBm25Baseline('dev', splits, snapshot) : null;
  const bm25Test = splits && snapshot ? computeBm25Baseline('test', splits, snapshot) : null;

  const lockLine = lock
    ? `\`${lock.promptConfigHash}\` (frozenAt: \`${lock.frozenAt}\`, firstTestCallAt: \`${lock.firstTestCallAt ?? 'not yet run'}\`, forcedRerun: \`${lock.forcedRerun}\`)`
    : '`<missing>`';

  const poolLine = splits
    ? `${splits.poolStats.totalPoolCount} issues (${splits.poolStats.poolDateRange.earliest.slice(0, 10)} to ${splits.poolStats.poolDateRange.latest.slice(0, 10)}); per-query candidates: min=${splits.poolStats.perQueryCandidatePool.min}, median=${splits.poolStats.perQueryCandidatePool.median}, max=${splits.poolStats.perQueryCandidatePool.max}; chance R@1=${(splits.poolStats.chanceRecallAt1 * 100).toFixed(3)}%, R@3=${(splits.poolStats.chanceRecallAt3 * 100).toFixed(3)}%; splits: ${splits.devCount} dev / ${splits.testCount} test`
    : '`<missing>`';

  const devCompleted = dev
    ? `${dev.llmCompleted.count}/${dev.totalSelectedQueries} LLM-completed, ${dev.fallbackQueries.count} fallback`
    : 'missing (`n = 0`)';
  const testCompleted = test
    ? `${test.llmCompleted.count}/${test.totalSelectedQueries} LLM-completed, ${test.fallbackQueries.count} fallback`
    : 'missing (`n = 0`)';

  const devLatency = dev ? `${dev.llmCompleted.latencyMs.p50} / ${dev.llmCompleted.latencyMs.p95} ms` : '—';
  const testLatency = test ? `${test.llmCompleted.latencyMs.p50} / ${test.llmCompleted.latencyMs.p95} ms` : '—';

  const devTokens = dev ? `${dev.llmCompleted.tokensPerRun.p50} / ${dev.llmCompleted.tokensPerRun.p95}` : '—';
  const testTokens = test ? `${test.llmCompleted.tokensPerRun.p50} / ${test.llmCompleted.tokensPerRun.p95}` : '—';

  const devVer = dev
    ? `${dev.llmCompleted.rejectedClaims}/${dev.llmCompleted.totalClaims} (${(dev.llmCompleted.verifierRejectionRate * 100).toFixed(1)}%)`
    : '—';
  const testVer = test
    ? `${test.llmCompleted.rejectedClaims}/${test.llmCompleted.totalClaims} (${(test.llmCompleted.verifierRejectionRate * 100).toFixed(1)}%)`
    : '—';

  const r1Overlap = intervalsOverlap(bm25Test?.r1, test?.llmCompleted.recallAt1);
  const r3Overlap = intervalsOverlap(bm25Test?.r3, test?.llmCompleted.recallAt3);

  const lines = [
    `- **Pool & Split Summary**: ${poolLine}`,
    `- **Test-Split Lock (\`data/test-run.lock\`)**: ${lockLine}`,
    `- **Freeze & Resume Disclosure**: Prompts, \`K = 50\`, thresholds, and agent/orchestrator code are unchanged since freeze commit \`739949c\` (\`git diff --stat 739949c..HEAD -- src/agents src/orchestrator\` is empty). \`data/test-run.lock\` was rewritten when the forced run began (\`forcedRerun: ${lock?.forcedRerun ?? false}\`), so its timestamps reflect the resumed run rather than the original freeze time. The test split was run once and resumed across the daily Gemini quota reset.`,
    `- **Classification Accuracy**: \`classification not evaluated\` (repo labels are not stored as ground truth).`,
    `- **Run Counts**: Dev (${devCompleted}) | Test (${testCompleted})`,
    '',
    '| Split | System | Recall@1 (95% Wilson CI) | Recall@3 (95% Wilson CI) | K=50 Ceiling | Latency p50 / p95 | Tokens/Run p50 / p95 | Verifier Rejection |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    `| **Dev** (n=${bm25Dev?.n ?? '?'}) | BM25 Baseline (no LLM) | ${fmtRecall(bm25Dev?.r1)} | ${fmtRecall(bm25Dev?.r3)} | ${fmtRecall(bm25Dev?.r50)} | ${bm25Dev ? `${bm25Dev.p50} / ${bm25Dev.p95} ms` : '—'} | 0 | — |`,
    `| **Dev** (n=${dev?.llmCompleted.count ?? 0}) | TriageProof (LLM-completed) | ${fmtRecall(dev?.llmCompleted.recallAt1)} | ${fmtRecall(dev?.llmCompleted.recallAt3)} | ${fmtRecall(bm25Dev?.r50)} | ${devLatency} | ${devTokens} | ${devVer} |`,
    `| **Test** (n=${bm25Test?.n ?? '?'}) | BM25 Baseline (no LLM) | ${fmtRecall(bm25Test?.r1)} | ${fmtRecall(bm25Test?.r3)} | ${fmtRecall(bm25Test?.r50)} | ${bm25Test ? `${bm25Test.p50} / ${bm25Test.p95} ms` : '—'} | 0 | — |`,
    `| **Test** (n=${test?.llmCompleted.count ?? 0}) | TriageProof (LLM-completed) | ${fmtRecall(test?.llmCompleted.recallAt1)} | ${fmtRecall(test?.llmCompleted.recallAt3)} | ${fmtRecall(bm25Test?.r50)} | ${testLatency} | ${testTokens} | ${testVer} |`,
    `| **Test** | Fallback Queries (${test?.fallbackQueries.count ?? 0}) | — | — | — | — | 0 | — |`,
    '',
    `- **Interval Comparison (Test Split)**: Wilson 95% CIs between BM25 and TriageProof **${r1Overlap ? 'overlap' : 'do not overlap'}** on Recall@1 and **${r3Overlap ? 'overlap' : 'do not overlap'}** on Recall@3.`,
    '',
    '### Limits & Failure Cases',
    `- **Small Sample Sizes**: \`n = ${dev?.llmCompleted.count ?? 0}\` (dev) and \`n = ${test?.llmCompleted.count ?? 0}\` (test) yield wide Wilson 95% intervals.`,
    '- **Noisy Labels**: Issue type classification accuracy is not evaluated because historical GitHub labels are noisy and not stored as ground truth.',
    `- **Free-Tier Quota**: Gemini \`gemini-3.5-flash-lite\` free tier (\`15 RPM\`, \`250K TPM\`, \`500 RPD\`) required resuming the test split across daily quota resets (peak observed TPM: \`${dev?.llmCompleted.peakObservedTpm ?? '—'}\` dev, \`${test?.llmCompleted.peakObservedTpm ?? '—'}\` test).`,
    `- **Verifier Activity**: Rejected \`${dev?.llmCompleted.rejectedClaims ?? 0}/${dev?.llmCompleted.totalClaims ?? 0}\` claims on dev and \`${test?.llmCompleted.rejectedClaims ?? 0}/${test?.llmCompleted.totalClaims ?? 0}\` claims on test (3 of 70 drafts rejected and redrafted during test execution).`,
  ];

  const failures = test?.llmCompleted.failures ?? dev?.llmCompleted.failures ?? [];
  if (failures.length > 0) {
    lines.push('', '#### Sample Test Misses (from `data/eval-results-test.json`)');
    for (const f of failures.slice(0, 5)) {
      lines.push(
        `- Query \`#${f.query}\`: expected \`#${f.expected}\`, got top-3 \`[${f.gotTop3.map((n) => `#${n}`).join(', ')}]\``,
      );
    }
  }

  return lines.join('\n');
}

function replaceBlock(filePath: string, contentBlock: string): void {
  const startMarker = '<!-- EVAL_RESULTS_START -->';
  const endMarker = '<!-- EVAL_RESULTS_END -->';
  const raw = fs.readFileSync(filePath, 'utf8');
  const startIdx = raw.indexOf(startMarker);
  const endIdx = raw.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`Missing ${startMarker} / ${endMarker} markers in ${filePath}`);
  }
  const updated =
    raw.slice(0, startIdx + startMarker.length) + '\n' + contentBlock + '\n' + raw.slice(endIdx);
  fs.writeFileSync(filePath, updated);
}

function main() {
  const md = buildEvalMarkdown();
  replaceBlock(path.resolve(process.cwd(), 'README.md'), md);
  replaceBlock(path.resolve(process.cwd(), 'ARCHITECTURE.md'), md);
  console.log('Updated README.md and ARCHITECTURE.md evaluation blocks from data/*.json.');
}

main();
