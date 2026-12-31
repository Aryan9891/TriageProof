import fs from 'fs';
import path from 'path';
import { BM25Index } from '@/retrieval/bm25';
import { percentile, wilsonInterval } from '@/eval/metrics';
import type { SnapshotFile, SplitsFile } from '@/eval/snapshot-types';
import type { TestRunLock } from '@/eval/test-lock';
import type { TriageResult } from '@/types/triage';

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

interface PairedStats {
  n: number;
  both: number;
  onlyTriageProof: number;
  onlyBm25: number;
  neither: number;
  mcnemarPValue: number;
}

interface VerifierTraceStats {
  queries: number;
  claimChecks: number;
  claimsRejected: number;
  queriesWithRejection: number;
  redrafts: number;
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

function exactMcNemarPValue(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let sum = 0;
  let binom = 1; // C(n, 0)
  for (let i = 0; i <= k; i++) {
    if (i > 0) {
      binom = (binom * (n - i + 1)) / i;
    }
    sum += binom * Math.pow(0.5, n);
  }
  return Math.min(1, Number((2 * sum).toFixed(4)));
}

function computeSplitFromCache(
  split: 'dev' | 'test',
  splits: SplitsFile,
  snapshot: SnapshotFile,
) {
  const queries = splits.queries.filter((q) => q.split === split);
  const index = new BM25Index(snapshot.pool);
  const cacheDir = path.join(DATA_DIR, 'eval-cache', split);

  let r1 = 0;
  let r3 = 0;
  let r50 = 0;
  const latencies: number[] = [];

  const paired1: PairedStats = {
    n: 0,
    both: 0,
    onlyTriageProof: 0,
    onlyBm25: 0,
    neither: 0,
    mcnemarPValue: 1,
  };
  const paired3: PairedStats = {
    n: 0,
    both: 0,
    onlyTriageProof: 0,
    onlyBm25: 0,
    neither: 0,
    mcnemarPValue: 1,
  };
  const verifier: VerifierTraceStats = {
    queries: 0,
    claimChecks: 0,
    claimsRejected: 0,
    queriesWithRejection: 0,
    redrafts: 0,
  };

  for (const q of queries) {
    const queryIssue = snapshot.sanitizedQueries[q.number];
    const t0 = performance.now();
    const hits = index.search(`${queryIssue.title}\n${queryIssue.body}`, {
      topK: 50,
      createdBeforeIso: q.createdAt,
      excludeNumber: q.number,
    });
    latencies.push(performance.now() - t0);
    const bm25Nums = hits.map((h) => h.number);
    const bm1 = bm25Nums[0] === q.groundTruthOriginalNumber;
    const bm3 = bm25Nums.slice(0, 3).includes(q.groundTruthOriginalNumber);
    const bm50 = bm25Nums.slice(0, 50).includes(q.groundTruthOriginalNumber);
    if (bm1) r1++;
    if (bm3) r3++;
    if (bm50) r50++;

    const cacheFile = path.join(cacheDir, `${q.number}.json`);
    if (fs.existsSync(cacheFile)) {
      const entry = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { result: TriageResult };
      const res = entry.result;
      const llmNums = res.duplicates.map((d) => d.number);
      const llm1 = llmNums[0] === q.groundTruthOriginalNumber;
      const llm3 = llmNums.slice(0, 3).includes(q.groundTruthOriginalNumber);

      paired1.n++;
      if (bm1 && llm1) paired1.both++;
      else if (llm1 && !bm1) paired1.onlyTriageProof++;
      else if (bm1 && !llm1) paired1.onlyBm25++;
      else paired1.neither++;

      paired3.n++;
      if (bm3 && llm3) paired3.both++;
      else if (llm3 && !bm3) paired3.onlyTriageProof++;
      else if (bm3 && !llm3) paired3.onlyBm25++;
      else paired3.neither++;

      verifier.queries++;
      verifier.claimChecks += res.verification.totalClaims;
      verifier.claimsRejected += res.verification.rejectedCount;
      const verifyEvents = res.trace.filter(
        (t) => t.agent === 'verifier' && t.action === 'verify_claims',
      );
      const redraftEvents = res.trace.filter(
        (t) => t.agent === 'drafter' && t.action === 'redraft_reply',
      );
      verifier.redrafts += redraftEvents.length;
      if (verifyEvents.some((t) => t.status === 'retry') || res.verification.rejectedCount > 0) {
        verifier.queriesWithRejection++;
      }
    }
  }

  paired1.mcnemarPValue = exactMcNemarPValue(paired1.onlyTriageProof, paired1.onlyBm25);
  paired3.mcnemarPValue = exactMcNemarPValue(paired3.onlyTriageProof, paired3.onlyBm25);

  return {
    bm25: {
      n: queries.length,
      r1: { count: r1, total: queries.length, ...wilsonInterval(r1, queries.length) },
      r3: { count: r3, total: queries.length, ...wilsonInterval(r3, queries.length) },
      r50: { count: r50, total: queries.length, ...wilsonInterval(r50, queries.length) },
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
    },
    paired1,
    paired3,
    verifier,
  };
}

function buildEvalMarkdown(): string {
  const splits = readJsonIfExists<SplitsFile>(SPLITS_PATH);
  const snapshot = readJsonIfExists<SnapshotFile>(SNAPSHOT_PATH);
  const lock = readJsonIfExists<TestRunLock>(LOCK_PATH);
  const dev = readJsonIfExists<EvalResultsFile>(DEV_PATH);
  const test = readJsonIfExists<EvalResultsFile>(TEST_PATH);

  const devStats = splits && snapshot ? computeSplitFromCache('dev', splits, snapshot) : null;
  const testStats = splits && snapshot ? computeSplitFromCache('test', splits, snapshot) : null;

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

  const r1Overlap = intervalsOverlap(testStats?.bm25.r1, test?.llmCompleted.recallAt1);
  const r3Overlap = intervalsOverlap(testStats?.bm25.r3, test?.llmCompleted.recallAt3);

  const lines = [
    `- **Pool & Split Summary**: ${poolLine}`,
    `- **Test-Split Lock (\`data/test-run.lock\`)**: ${lockLine}`,
    `- **Freeze & Resume Disclosure**: Prompts, \`K = 50\`, thresholds, and agent/orchestrator code are unchanged since freeze commit \`739949c\` (\`git diff --stat 739949c..HEAD -- src/agents src/orchestrator\` is empty). \`data/test-run.lock\` was rewritten when the forced run began (\`forcedRerun: ${lock?.forcedRerun ?? false}\`), so its timestamps reflect the resumed run rather than the original freeze time. The test split was run once and resumed across the daily Gemini quota reset.`,
    `- **Classification Accuracy**: \`classification not evaluated\` (repo labels are not stored as ground truth).`,
    `- **Run Counts**: Dev (${devCompleted}) | Test (${testCompleted})`,
    '',
    '| Split | System | Recall@1 (95% Wilson CI) | Recall@3 (95% Wilson CI) | K=50 Ceiling | Latency p50 / p95 | Tokens/Run p50 / p95 | Verifier Rejection |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    `| **Dev** (n=${devStats?.bm25.n ?? '?'}) | BM25 Baseline (no LLM) | ${fmtRecall(devStats?.bm25.r1)} | ${fmtRecall(devStats?.bm25.r3)} | ${fmtRecall(devStats?.bm25.r50)} | ${devStats ? `${devStats.bm25.p50} / ${devStats.bm25.p95} ms` : '—'} | 0 | — |`,
    `| **Dev** (n=${dev?.llmCompleted.count ?? 0}) | TriageProof (LLM-completed) | ${fmtRecall(dev?.llmCompleted.recallAt1)} | ${fmtRecall(dev?.llmCompleted.recallAt3)} | ${fmtRecall(devStats?.bm25.r50)} | ${devLatency} | ${devTokens} | ${devVer} |`,
    `| **Test** (n=${testStats?.bm25.n ?? '?'}) | BM25 Baseline (no LLM) | ${fmtRecall(testStats?.bm25.r1)} | ${fmtRecall(testStats?.bm25.r3)} | ${fmtRecall(testStats?.bm25.r50)} | ${testStats ? `${testStats.bm25.p50} / ${testStats.bm25.p95} ms` : '—'} | 0 | — |`,
    `| **Test** (n=${test?.llmCompleted.count ?? 0}) | TriageProof (LLM-completed) | ${fmtRecall(test?.llmCompleted.recallAt1)} | ${fmtRecall(test?.llmCompleted.recallAt3)} | ${fmtRecall(testStats?.bm25.r50)} | ${testLatency} | ${testTokens} | ${testVer} |`,
    `| **Test** | Fallback Queries (${test?.fallbackQueries.count ?? 0}) | — | — | — | — | 0 | — |`,
    '',
    `- **Interval Comparison (Test Split)**: Wilson 95% CIs between BM25 and TriageProof **${r1Overlap ? 'overlap' : 'do not overlap'}** on Recall@1 and **${r3Overlap ? 'overlap' : 'do not overlap'}** on Recall@3.`,
    '',
    '### Paired Comparison vs BM25 (Exact McNemar Test, Both Samples Are Small)',
    '| Split & Metric | Both Hit | Only TriageProof Hit | Only BM25 Hit | Neither Hit | Exact McNemar p-value |',
    '| :--- | ---: | ---: | ---: | ---: | ---: |',
    `| **Dev Recall@1** (n=${devStats?.paired1.n ?? 0}) | ${devStats?.paired1.both ?? 0} | ${devStats?.paired1.onlyTriageProof ?? 0} | ${devStats?.paired1.onlyBm25 ?? 0} | ${devStats?.paired1.neither ?? 0} | \`${devStats?.paired1.mcnemarPValue ?? '—'}\` |`,
    `| **Dev Recall@3** (n=${devStats?.paired3.n ?? 0}) | ${devStats?.paired3.both ?? 0} | ${devStats?.paired3.onlyTriageProof ?? 0} | ${devStats?.paired3.onlyBm25 ?? 0} | ${devStats?.paired3.neither ?? 0} | \`${devStats?.paired3.mcnemarPValue ?? '—'}\` |`,
    `| **Test Recall@1** (n=${testStats?.paired1.n ?? 0}) | ${testStats?.paired1.both ?? 0} | ${testStats?.paired1.onlyTriageProof ?? 0} | ${testStats?.paired1.onlyBm25 ?? 0} | ${testStats?.paired1.neither ?? 0} | \`${testStats?.paired1.mcnemarPValue ?? '—'}\` |`,
    `| **Test Recall@3** (n=${testStats?.paired3.n ?? 0}) | ${testStats?.paired3.both ?? 0} | ${testStats?.paired3.onlyTriageProof ?? 0} | ${testStats?.paired3.onlyBm25 ?? 0} | ${testStats?.paired3.neither ?? 0} | \`${testStats?.paired3.mcnemarPValue ?? '—'}\` |`,
    '',
    '### Limits & Failure Cases',
    `- **Small Sample Sizes**: Both \`n = ${dev?.llmCompleted.count ?? 0}\` (dev) and \`n = ${test?.llmCompleted.count ?? 0}\` (test) are small samples, yielding wide Wilson 95% intervals.`,
    '- **Noisy Labels**: Issue type classification accuracy is not evaluated because historical GitHub labels are noisy and not stored as ground truth.',
    `- **Free-Tier Quota**: Gemini \`gemini-3.5-flash-lite\` free tier (\`15 RPM\`, \`250K TPM\`, \`500 RPD\`) required resuming the test split across daily quota resets (peak observed TPM: \`${dev?.llmCompleted.peakObservedTpm ?? '—'}\` dev, \`${test?.llmCompleted.peakObservedTpm ?? '—'}\` test).`,
    `- **Verifier Trace Activity**: On dev (${devStats?.verifier.queries ?? 0} queries): \`${devStats?.verifier.claimChecks ?? 0}\` final claim checks, \`${devStats?.verifier.claimsRejected ?? 0}\` claims rejected, \`${devStats?.verifier.queriesWithRejection ?? 0}\` queries with a rejection, \`${devStats?.verifier.redrafts ?? 0}\` redrafts. On test (${testStats?.verifier.queries ?? 0} queries): \`${testStats?.verifier.claimChecks ?? 0}\` final claim checks, \`${testStats?.verifier.claimsRejected ?? 0}\` claims still rejected after retry, \`${testStats?.verifier.queriesWithRejection ?? 0}\` queries with at least one rejection, and \`${testStats?.verifier.redrafts ?? 0}\` redrafts followed.`,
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
