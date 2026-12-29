import fs from 'fs';
import path from 'path';
import {
  DEFAULT_GEMINI_MODEL,
  GeminiLLMClient,
  LLMError,
  type GenerateStructuredParams,
  type GenerateStructuredResult,
  type LLMClient,
} from '@/llm/client';
import { checkPoolItemLeakage, checkQueryLeakage } from '@/eval/leakage';
import { percentile, wilsonInterval } from '@/eval/metrics';
import type { SnapshotFile, SplitsFile } from '@/eval/snapshot-types';
import { acquireTestRunLock, computePromptConfigHash } from '@/eval/test-lock';
import { runTriageOrchestrator } from '@/orchestrator/runner';
import type { TriageResult } from '@/types/triage';
import type { IssueCategory } from '@/agents/baseline';

const SNAPSHOT_PATH = path.resolve(process.cwd(), 'data', 'snapshot.json');
const SPLITS_PATH = path.resolve(process.cwd(), 'data', 'splits.json');
const CACHE_ROOT = path.resolve(process.cwd(), 'data', 'eval-cache');
const DAILY_USAGE_PATH = path.join(CACHE_ROOT, 'daily-usage.json');
const TEST_LOCK_PATH = path.resolve(process.cwd(), 'data', 'test-run.lock');

const DAILY_SAFE_CALL_CAP = 450; // 500 RPD limit - 50 reserve
const MIN_INTERVAL_MS = 5100; // <= 12 RPM (under 15 RPM limit)

interface DailyUsage {
  dateUtc: string;
  callsUsed: number;
}

class DailyCapReachedError extends Error {
  constructor(used: number) {
    super(`Daily safety cap of ${DAILY_SAFE_CALL_CAP} calls reached (used: ${used}).`);
    this.name = 'DailyCapReachedError';
  }
}

function loadDailyUsage(): DailyUsage {
  const today = new Date().toISOString().slice(0, 10);
  if (fs.existsSync(DAILY_USAGE_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(DAILY_USAGE_PATH, 'utf8')) as DailyUsage;
      if (parsed.dateUtc === today) return parsed;
    } catch {
      // ignore corrupt file
    }
  }
  return { dateUtc: today, callsUsed: 0 };
}

function saveDailyUsage(usage: DailyUsage): void {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  fs.writeFileSync(DAILY_USAGE_PATH, JSON.stringify(usage, null, 2));
}

class PacedResumableLLM implements LLMClient {
  private lastCallAtMs = 0;
  public readonly callTokenLog: Array<{ timestampMs: number; schemaName: string; tokensUsed: number }> = [];

  constructor(
    private readonly inner: GeminiLLMClient,
    private usage: DailyUsage,
  ) {}

  async generateStructured<T>(
    params: GenerateStructuredParams<T>,
  ): Promise<GenerateStructuredResult<T>> {
    const today = new Date().toISOString().slice(0, 10);
    if (this.usage.dateUtc !== today) {
      this.usage = { dateUtc: today, callsUsed: 0 };
    }
    if (this.usage.callsUsed >= DAILY_SAFE_CALL_CAP) {
      throw new DailyCapReachedError(this.usage.callsUsed);
    }

    const elapsed = Date.now() - this.lastCallAtMs;
    if (this.lastCallAtMs > 0 && elapsed < MIN_INTERVAL_MS) {
      await new Promise((r) => setTimeout(r, MIN_INTERVAL_MS - elapsed));
    }

    this.lastCallAtMs = Date.now();
    this.usage.callsUsed++;
    saveDailyUsage(this.usage);

    const res = await this.inner.generateStructured(params);
    this.callTokenLog.push({
      timestampMs: Date.now(),
      schemaName: params.schemaName,
      tokensUsed: res.tokensUsed,
    });
    console.log(
      `  [LLM call #${this.usage.callsUsed}/${DAILY_SAFE_CALL_CAP}] ${params.schemaName}: ${res.tokensUsed} tokens`,
    );
    return res;
  }

  getPeakTokensPerMinute(): number {
    let maxTpm = 0;
    for (let i = 0; i < this.callTokenLog.length; i++) {
      const windowEnd = this.callTokenLog[i].timestampMs;
      const windowStart = windowEnd - 60_000;
      let sum = 0;
      for (let j = i; j >= 0 && this.callTokenLog[j].timestampMs >= windowStart; j--) {
        sum += this.callTokenLog[j].tokensUsed;
      }
      if (sum > maxTpm) maxTpm = sum;
    }
    return maxTpm;
  }
}

function mapRepoLabelsToCategory(labels: string[]): IssueCategory | null {
  const lower = labels.map((l) => l.toLowerCase());
  if (lower.some((l) => l === 'bug' || l.includes('bug'))) return 'bug';
  if (lower.some((l) => l === 'suggestion' || l === 'enhancement' || l === 'feature')) return 'feature';
  if (lower.some((l) => l === 'question')) return 'question';
  return null;
}

async function main() {
  const splitArgIdx = process.argv.indexOf('--split');
  const split = splitArgIdx !== -1 && process.argv[splitArgIdx + 1] === 'test' ? 'test' : 'dev';
  const forceRerun = process.argv.includes('--force-rerun');

  const promptConfigHash = computePromptConfigHash(process.cwd(), {
    model: DEFAULT_GEMINI_MODEL,
    dailySafeCallCap: DAILY_SAFE_CALL_CAP,
    minIntervalMs: MIN_INTERVAL_MS,
  });

  let forcedRerunRecorded = false;
  if (split === 'test') {
    const lockRes = acquireTestRunLock({
      lockPath: TEST_LOCK_PATH,
      promptConfigHash,
      model: DEFAULT_GEMINI_MODEL,
      forceRerun,
    });
    if (!lockRes.allowed) {
      console.error(lockRes.reason);
      process.exit(1);
    }
    forcedRerunRecorded = lockRes.lock.forcedRerun;
    console.log(
      `Test split lock acquired (${TEST_LOCK_PATH}) | hash=${promptConfigHash} | forcedRerun=${forcedRerunRecorded}`,
    );
  }

  if (!fs.existsSync(SNAPSHOT_PATH) || !fs.existsSync(SPLITS_PATH)) {
    console.error('Missing data/snapshot.json or data/splits.json. Run fetch-snapshot.ts first.');
    process.exit(1);
  }

  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')) as SnapshotFile;
  const splits = JSON.parse(fs.readFileSync(SPLITS_PATH, 'utf8')) as SplitsFile;
  const queries = splits.queries.filter((q) => q.split === split);

  const splitCacheDir = path.join(CACHE_ROOT, split);
  fs.mkdirSync(splitCacheDir, { recursive: true });

  const cachedCount = queries.filter((q) =>
    fs.existsSync(path.join(splitCacheDir, `${q.number}.json`)),
  ).length;
  const remainingCount = queries.length - cachedCount;

  const usage = loadDailyUsage();
  console.log(`=== TriageProof Evaluation (${split.toUpperCase()} split) ===`);
  console.log(`Queries: ${queries.length} total (${cachedCount} cached, ${remainingCount} remaining)`);
  console.log(
    `Call budget: 3-4 calls/query -> ${remainingCount * 3}-${remainingCount * 4} calls needed.`,
  );
  console.log(
    `Daily Gemini usage: ${usage.callsUsed}/${DAILY_SAFE_CALL_CAP} safe cap (500 RPD limit, 12 RPM pacing, 250K TPM limit).`,
  );

  // Verify zero leakage before running
  const allQueryNums = new Set(splits.queries.map((q) => q.number));
  for (const p of snapshot.pool) {
    const pLeak = checkPoolItemLeakage(p, allQueryNums);
    if (pLeak.leaked) throw new Error(`Pool leakage: ${pLeak.reasons.join('; ')}`);
  }
  for (const q of queries) {
    const qLeak = checkQueryLeakage(snapshot.sanitizedQueries[q.number], q.groundTruthOriginalNumber);
    if (qLeak.leaked) throw new Error(`Query leakage on #${q.number}: ${qLeak.reasons.join('; ')}`);
  }
  console.log(`Leakage check passed: 0/${queries.length} queries, 0/${snapshot.pool.length} pool items.\n`);

  const gemini = new GeminiLLMClient({ maxRetries: 0 });
  if (remainingCount > 0 && !gemini.isConfigured()) {
    console.error('GEMINI_API_KEY is not set in environment. Set it before running live eval.');
    process.exit(1);
  }
  const pacedLlm = new PacedResumableLLM(gemini, usage);

  const results: Array<{ queryNum: number; expectedOrig: number; labels: string[]; result: TriageResult }> = [];

  for (const q of queries) {
    const cacheFile = path.join(splitCacheDir, `${q.number}.json`);
    if (fs.existsSync(cacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as TriageResult;
      results.push({ queryNum: q.number, expectedOrig: q.groundTruthOriginalNumber, labels: q.labels, result: cached });
      continue;
    }

    const qMs = new Date(q.createdAt).getTime();
    const olderPool = snapshot.pool.filter(
      (p) => new Date(p.createdAt).getTime() < qMs && p.number !== q.number,
    );
    const queryIssue = snapshot.sanitizedQueries[q.number];

    try {
      const res = await runTriageOrchestrator({
        owner: 'microsoft',
        repo: 'TypeScript',
        issueUrl: queryIssue.htmlUrl,
        issue: queryIssue,
        templates: [],
        pool: olderPool,
        llm: pacedLlm,
      });

      // Only cache if it ran in LLM mode (so quota-exhausted baseline fallbacks don't poison cache)
      if (res.mode === 'llm') {
        fs.writeFileSync(cacheFile, JSON.stringify(res, null, 2));
        results.push({ queryNum: q.number, expectedOrig: q.groundTruthOriginalNumber, labels: q.labels, result: res });
      } else {
        console.warn(`Stopping eval cleanly: query #${q.number} fell back (${res.fallbackReason}).`);
        break;
      }
    } catch (err) {
      if (err instanceof DailyCapReachedError || (err instanceof LLMError && err.code === 'QUOTA_EXCEEDED')) {
        console.warn(`Stopping eval cleanly: ${err.message}`);
        break;
      }
      throw err;
    }
  }

  if (results.length === 0) {
    console.log('No completed LLM results to summarize yet.');
    return;
  }

  let r1 = 0;
  let r3 = 0;
  let clsCorrect = 0;
  let clsTotal = 0;
  let totalClaims = 0;
  let rejectedClaims = 0;
  const latencies: number[] = [];
  const tokens: number[] = [];
  const failures: Array<{ query: number; expected: number; gotTop3: number[] }> = [];

  for (const row of results) {
    const topNums = row.result.duplicates.map((d) => d.number);
    if (topNums[0] === row.expectedOrig) r1++;
    if (topNums.slice(0, 3).includes(row.expectedOrig)) {
      r3++;
    } else if (failures.length < 5) {
      failures.push({ query: row.queryNum, expected: row.expectedOrig, gotTop3: topNums.slice(0, 3) });
    }

    const gold = mapRepoLabelsToCategory(row.labels);
    if (gold !== null) {
      clsTotal++;
      if (row.result.classification.category === gold) clsCorrect++;
    }

    totalClaims += row.result.verification.totalClaims;
    rejectedClaims += row.result.verification.rejectedCount;
    latencies.push(row.result.metrics.totalLatencyMs);
    tokens.push(row.result.metrics.tokensUsed);
  }

  const n = results.length;
  const r1CI = wilsonInterval(r1, n);
  const r3CI = wilsonInterval(r3, n);
  const clsCI = wilsonInterval(clsCorrect, clsTotal);
  const summary = {
    split,
    promptConfigHash,
    forcedRerun: forcedRerunRecorded,
    evaluatedQueries: n,
    totalSplitQueries: queries.length,
    recallAt1: { count: r1, total: n, ...r1CI },
    recallAt3: { count: r3, total: n, ...r3CI },
    classificationAccuracy: { count: clsCorrect, total: clsTotal, ...clsCI },
    verifierRejectionRate: totalClaims > 0 ? Number((rejectedClaims / totalClaims).toFixed(4)) : 0,
    totalClaims,
    rejectedClaims,
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    tokensPerRun: { p50: percentile(tokens, 50), p95: percentile(tokens, 95) },
    peakObservedTpm: pacedLlm.getPeakTokensPerMinute(),
    failures,
  };

  const outPath = path.resolve(process.cwd(), 'data', `eval-results-${split}.json`);
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));

  console.log(`\n=== Results (${n}/${queries.length} ${split} queries) ===`);
  console.log(`Recall@1: ${r1}/${n} (${(r1CI.proportion * 100).toFixed(1)}%, 95% CI [${(r1CI.lower * 100).toFixed(1)}%, ${(r1CI.upper * 100).toFixed(1)}%])`);
  console.log(`Recall@3: ${r3}/${n} (${(r3CI.proportion * 100).toFixed(1)}%, 95% CI [${(r3CI.lower * 100).toFixed(1)}%, ${(r3CI.upper * 100).toFixed(1)}%])`);
  console.log(`Classifier accuracy (${clsTotal} labelled): ${clsCorrect}/${clsTotal} (${(clsCI.proportion * 100).toFixed(1)}%)`);
  console.log(`Verifier rejection rate: ${rejectedClaims}/${totalClaims} (${(summary.verifierRejectionRate * 100).toFixed(1)}%)`);
  console.log(`Latency: p50=${summary.latencyMs.p50}ms, p95=${summary.latencyMs.p95}ms`);
  console.log(`Tokens/run: p50=${summary.tokensPerRun.p50}, p95=${summary.tokensPerRun.p95} | Peak TPM=${summary.peakObservedTpm} (limit: 250,000)`);
  console.log(`Saved summary to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
