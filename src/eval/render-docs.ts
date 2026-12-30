import fs from 'fs';
import path from 'path';
import type { SplitsFile } from '@/eval/snapshot-types';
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
const LOCK_PATH = path.join(DATA_DIR, 'test-run.lock');
const DEV_PATH = path.join(DATA_DIR, 'eval-results-dev.json');
const TEST_PATH = path.join(DATA_DIR, 'eval-results-test.json');

function readJsonIfExists<T>(p: string): T | null {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
}

function fmtRecall(r?: RecallBlock): string {
  if (!r || r.total === 0) return '`<pending>`';
  return `${r.count}/${r.total} (${(r.proportion * 100).toFixed(1)}%, [${(r.lower * 100).toFixed(1)}%, ${(r.upper * 100).toFixed(1)}%])`;
}

function buildEvalMarkdown(): string {
  const splits = readJsonIfExists<SplitsFile>(SPLITS_PATH);
  const lock = readJsonIfExists<TestRunLock>(LOCK_PATH);
  const dev = readJsonIfExists<EvalResultsFile>(DEV_PATH);
  const test = readJsonIfExists<EvalResultsFile>(TEST_PATH);

  const lockLine = lock
    ? `\`${lock.promptConfigHash}\` (frozenAt: \`${lock.frozenAt}\`, firstTestCallAt: \`${lock.firstTestCallAt ?? 'not yet run'}\`, forcedRerun: \`${lock.forcedRerun}\`)`
    : '`<pending: created on first --split test run>`';

  const poolLine = splits
    ? `${splits.poolStats.totalPoolCount} issues (${splits.poolStats.poolDateRange.earliest.slice(0, 10)} to ${splits.poolStats.poolDateRange.latest.slice(0, 10)}); per-query candidates: min=${splits.poolStats.perQueryCandidatePool.min}, median=${splits.poolStats.perQueryCandidatePool.median}, max=${splits.poolStats.perQueryCandidatePool.max}; chance R@1=${(splits.poolStats.chanceRecallAt1 * 100).toFixed(3)}%, R@3=${(splits.poolStats.chanceRecallAt3 * 100).toFixed(3)}%; splits: ${splits.devCount} dev / ${splits.testCount} test`
    : '`<pending: run fetch-snapshot.ts>`';

  const devCompleted = dev ? `${dev.llmCompleted.count}/${dev.totalSelectedQueries} LLM, ${dev.fallbackQueries.count} fallback` : '`<pending>`';
  const testCompleted = test ? `${test.llmCompleted.count}/${test.totalSelectedQueries} LLM, ${test.fallbackQueries.count} fallback` : '`<pending>`';

  const devLatency = dev ? `${dev.llmCompleted.latencyMs.p50} / ${dev.llmCompleted.latencyMs.p95} ms` : '`<pending>`';
  const testLatency = test ? `${test.llmCompleted.latencyMs.p50} / ${test.llmCompleted.latencyMs.p95} ms` : '`<pending>`';

  const devTokens = dev ? `${dev.llmCompleted.tokensPerRun.p50} / ${dev.llmCompleted.tokensPerRun.p95}` : '`<pending>`';
  const testTokens = test ? `${test.llmCompleted.tokensPerRun.p50} / ${test.llmCompleted.tokensPerRun.p95}` : '`<pending>`';

  const devVer = dev ? `${dev.llmCompleted.rejectedClaims}/${dev.llmCompleted.totalClaims} (${(dev.llmCompleted.verifierRejectionRate * 100).toFixed(1)}%)` : '`<pending>`';
  const testVer = test ? `${test.llmCompleted.rejectedClaims}/${test.llmCompleted.totalClaims} (${(test.llmCompleted.verifierRejectionRate * 100).toFixed(1)}%)` : '`<pending>`';

  const lines = [
    `- **Pool & Split Summary**: ${poolLine}`,
    `- **Test-Split Lock (\`data/test-run.lock\`)**: ${lockLine}`,
    `- **Classification Accuracy**: \`classification not evaluated\` (repo labels are not stored as ground truth).`,
    `- **Run Counts**: Dev (${devCompleted}) | Test (${testCompleted})`,
    '',
    '| Split | System | Recall@1 (95% Wilson CI) | Recall@3 (95% Wilson CI) | Latency p50 / p95 | Tokens/Run p50 / p95 | Verifier Rejection |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    `| **Dev** | TriageProof (LLM-completed) | ${fmtRecall(dev?.llmCompleted.recallAt1)} | ${fmtRecall(dev?.llmCompleted.recallAt3)} | ${devLatency} | ${devTokens} | ${devVer} |`,
    `| **Dev** | Fallback Queries | ${dev && dev.fallbackQueries.count > 0 ? fmtRecall(dev.fallbackQueries.recallAt1) : '`0 fallback`'} | ${dev && dev.fallbackQueries.count > 0 ? fmtRecall(dev.fallbackQueries.recallAt3) : '`0 fallback`'} | — | 0 | — |`,
    `| **Test** | TriageProof (LLM-completed) | ${fmtRecall(test?.llmCompleted.recallAt1)} | ${fmtRecall(test?.llmCompleted.recallAt3)} | ${testLatency} | ${testTokens} | ${testVer} |`,
    `| **Test** | Fallback Queries | ${test && test.fallbackQueries.count > 0 ? fmtRecall(test.fallbackQueries.recallAt1) : '`0 fallback`'} | ${test && test.fallbackQueries.count > 0 ? fmtRecall(test.fallbackQueries.recallAt3) : '`0 fallback`'} | — | 0 | — |`,
  ];

  const failures = test?.llmCompleted.failures ?? dev?.llmCompleted.failures ?? [];
  if (failures.length > 0) {
    lines.push('', '### Sample Failure Cases (from JSON)');
    for (const f of failures.slice(0, 5)) {
      lines.push(`- Query \`#${f.query}\`: expected \`#${f.expected}\`, got top-3 \`[${f.gotTop3.map((n) => `#${n}`).join(', ')}]\``);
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
    raw.slice(0, startIdx + startMarker.length) +
    '\n' +
    contentBlock +
    '\n' +
    raw.slice(endIdx);
  fs.writeFileSync(filePath, updated);
}

function main() {
  const md = buildEvalMarkdown();
  replaceBlock(path.resolve(process.cwd(), 'README.md'), md);
  replaceBlock(path.resolve(process.cwd(), 'ARCHITECTURE.md'), md);
  console.log('Updated README.md and ARCHITECTURE.md evaluation blocks from data/*.json.');
}

main();
