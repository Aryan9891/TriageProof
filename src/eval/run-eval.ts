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
import { acquireTestRunLock, computePromptConfigHash, markFirstTestCall } from '@/eval/test-lock';
import { runTriageOrchestrator } from '@/orchestrator/runner';
import type { TriageResult } from '@/types/triage';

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

interface CachedEvalEntry {
  cacheVersion: 2;
  executionMode: 'llm';
  cachedAt: string;
  result: TriageResult;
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

class PacedBudgetTracker {
  private lastCallAtMs = 0;

  constructor(private usage: DailyUsage) {}

  async beforeAttempt(info: { schemaName: string; attempt: number }): Promise<void> {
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
    if (info.attempt > 0) {
      console.log(
        `  [LLM retry #${info.attempt} | call #${this.usage.callsUsed}/${DAILY_SAFE_CALL_CAP}] ${info.schemaName}`,
      );
    }
  }

  getCallsUsed(): number {
    return this.usage.callsUsed;
  }
}

class PacedResumableLLM implements LLMClient {
  public readonly callTokenLog: Array<{ timestampMs: number; schemaName: string; tokensUsed: number }> = [];

  constructor(
    private readonly inner: GeminiLLMClient,
    private readonly tracker: PacedBudgetTracker,
  ) {}

  async generateStructured<T>(
    params: GenerateStructuredParams<T>,
  ): Promise<GenerateStructuredResult<T>> {
    const res = await this.inner.generateStructured(params);
    this.callTokenLog.push({
      timestampMs: Date.now(),
      schemaName: params.schemaName,
      tokensUsed: res.tokensUsed,
    });
    console.log(
      `  [LLM call #${this.tracker.getCallsUsed()}/${DAILY_SAFE_CALL_CAP}] ${params.schemaName}: ${res.tokensUsed} tokens${res.retriesUsed > 0 ? ` (${res.retriesUsed} retries)` : ''}`,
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

function isCleanLlmResult(res: TriageResult): boolean {
  if (res.mode !== 'llm') return false;
  return !res.trace.some((t) => t.status === 'fallback' || t.status === 'error');
}

function readCachedLlmResult(cacheFile: string): TriageResult | null {
  if (!fs.existsSync(cacheFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as CachedEvalEntry;
    if (
      raw?.cacheVersion === 2 &&
      raw?.executionMode === 'llm' &&
      raw.result &&
      isCleanLlmResult(raw.result)
    ) {
      return raw.result;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function parseLimitArg(): number | null {
  const idx = process.argv.indexOf('--limit');
  if (idx === -1) return null;
  const val = Number(process.argv[idx + 1]);
  return Number.isInteger(val) && val > 0 ? val : null;
}

function computeRecallMetrics(rows: Array<{ queryNum: number; expectedOrig: number; result: TriageResult }>) {
  const n = rows.length;
  let r1 = 0;
  let r3 = 0;
  const failures: Array<{ query: number; expected: number; gotTop3: number[] }> = [];

  for (const row of rows) {
    const topNums = row.result.duplicates.map((d) => d.number);
    if (topNums[0] === row.expectedOrig) r1++;
    if (topNums.slice(0, 3).includes(row.expectedOrig)) {
      r3++;
    } else if (failures.length < 5) {
      failures.push({ query: row.queryNum, expected: row.expectedOrig, gotTop3: topNums.slice(0, 3) });
    }
  }

  return {
    count: n,
    recallAt1: { count: r1, total: n, ...wilsonInterval(r1, n) },
    recallAt3: { count: r3, total: n, ...wilsonInterval(r3, n) },
    failures,
  };
}

async function main() {
  const splitArgIdx = process.argv.indexOf('--split');
  const split = splitArgIdx !== -1 && process.argv[splitArgIdx + 1] === 'test' ? 'test' : 'dev';
  const forceRerun = process.argv.includes('--force-rerun');
  const limit = parseLimitArg();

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
  const allSplitQueries = splits.queries.filter((q) => q.split === split);
  const queries = limit ? allSplitQueries.slice(0, limit) : allSplitQueries;

  const splitCacheDir = path.join(CACHE_ROOT, split);
  fs.mkdirSync(splitCacheDir, { recursive: true });

  const cachedCount = queries.filter((q) =>
    readCachedLlmResult(path.join(splitCacheDir, `${q.number}.json`)) !== null,
  ).length;
  const remainingCount = queries.length - cachedCount;

  const usage = loadDailyUsage();
  console.log(`=== TriageProof Evaluation (${split.toUpperCase()} split${limit ? `, limit=${limit}` : ''}) ===`);
  console.log(`Queries: ${queries.length} selected of ${allSplitQueries.length} (${cachedCount} cached, ${remainingCount} remaining)`);
  console.log(`Call budget: 3-4 calls/query -> ${remainingCount * 3}-${remainingCount * 4} calls needed.`);
  console.log(
    `Daily Gemini usage: ${usage.callsUsed}/${DAILY_SAFE_CALL_CAP} safe cap (500 RPD limit, 12 RPM pacing, 250K TPM limit).`,
  );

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

  const tracker = new PacedBudgetTracker(usage);
  const gemini = new GeminiLLMClient({
    maxTransientRetries: 3,
    circuitBreakerThreshold: 5,
    circuitCooldownMs: 60_000,
    onBeforeAttempt: async (info) => {
      if (split === 'test') {
        markFirstTestCall(TEST_LOCK_PATH);
      }
      await tracker.beforeAttempt(info);
    },
  });
  if (remainingCount > 0 && !gemini.isConfigured()) {
    console.error('GEMINI_API_KEY is not set in environment. Set it before running live eval.');
    process.exit(1);
  }
  const pacedLlm = new PacedResumableLLM(gemini, tracker);

  const llmRows: Array<{ queryNum: number; expectedOrig: number; result: TriageResult }> = [];
  const fallbackRows: Array<{ queryNum: number; expectedOrig: number; result: TriageResult }> = [];

  for (const q of queries) {
    const cacheFile = path.join(splitCacheDir, `${q.number}.json`);
    const cached = readCachedLlmResult(cacheFile);
    if (cached) {
      llmRows.push({ queryNum: q.number, expectedOrig: q.groundTruthOriginalNumber, result: cached });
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

      if (isCleanLlmResult(res)) {
        const entry: CachedEvalEntry = {
          cacheVersion: 2,
          executionMode: 'llm',
          cachedAt: new Date().toISOString(),
          result: res,
        };
        fs.writeFileSync(cacheFile, JSON.stringify(entry, null, 2));
        llmRows.push({ queryNum: q.number, expectedOrig: q.groundTruthOriginalNumber, result: res });
      } else {
        fallbackRows.push({ queryNum: q.number, expectedOrig: q.groundTruthOriginalNumber, result: res });
        console.warn(
          `Query #${q.number} fell back (${res.fallbackReason ?? 'partial fallback'}) — NOT cached. Stopping eval cleanly.`,
        );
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

  // Audit cache directory to prove zero fallback entries stored
  const cacheFiles = fs.readdirSync(splitCacheDir).filter((f) => f.endsWith('.json'));
  let invalidCacheEntries = 0;
  for (const f of cacheFiles) {
    if (readCachedLlmResult(path.join(splitCacheDir, f)) === null) {
      invalidCacheEntries++;
    }
  }
  console.log(`\nCache audit (${splitCacheDir}): ${cacheFiles.length} files, ${invalidCacheEntries} non-LLM/fallback entries.`);

  const llmRecall = computeRecallMetrics(llmRows);
  const fallbackRecall = computeRecallMetrics(fallbackRows);

  let totalClaims = 0;
  let rejectedClaims = 0;
  const latencies: number[] = [];
  const tokens: number[] = [];
  const agentLatencies = new Map<string, number[]>();

  for (const row of llmRows) {
    totalClaims += row.result.verification.totalClaims;
    rejectedClaims += row.result.verification.rejectedCount;
    latencies.push(row.result.metrics.totalLatencyMs);
    tokens.push(row.result.metrics.tokensUsed);

    for (const ev of row.result.trace) {
      const key = `${ev.agent}:${ev.action}`;
      const arr = agentLatencies.get(key) ?? [];
      arr.push(ev.latencyMs);
      agentLatencies.set(key, arr);
    }
  }

  const perAgentLatencyMs: Record<string, { p50: number; p95: number }> = {};
  for (const [key, vals] of agentLatencies.entries()) {
    perAgentLatencyMs[key] = { p50: percentile(vals, 50), p95: percentile(vals, 95) };
  }

  const summary = {
    split,
    limit: limit ?? null,
    promptConfigHash,
    forcedRerun: forcedRerunRecorded,
    totalSelectedQueries: queries.length,
    classificationAccuracy: 'not evaluated',
    llmCompleted: {
      ...llmRecall,
      verifierRejectionRate: totalClaims > 0 ? Number((rejectedClaims / totalClaims).toFixed(4)) : 0,
      totalClaims,
      rejectedClaims,
      latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
      perAgentLatencyMs,
      tokensPerRun: { p50: percentile(tokens, 50), p95: percentile(tokens, 95) },
      peakObservedTpm: pacedLlm.getPeakTokensPerMinute(),
    },
    fallbackQueries: {
      ...fallbackRecall,
      reasons: fallbackRows.map((r) => ({
        query: r.queryNum,
        reason: r.result.fallbackReason ?? 'unknown',
      })),
    },
  };

  if (!limit) {
    const outPath = path.resolve(process.cwd(), 'data', `eval-results-${split}.json`);
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
    console.log(`Saved summary to ${outPath}`);
  }

  console.log(`\n=== LLM-Completed (${llmRecall.count}/${queries.length}) ===`);
  if (llmRecall.count > 0) {
    console.log(
      `Recall@1: ${llmRecall.recallAt1.count}/${llmRecall.count} (${(llmRecall.recallAt1.proportion * 100).toFixed(1)}%, 95% CI [${(llmRecall.recallAt1.lower * 100).toFixed(1)}%, ${(llmRecall.recallAt1.upper * 100).toFixed(1)}%])`,
    );
    console.log(
      `Recall@3: ${llmRecall.recallAt3.count}/${llmRecall.count} (${(llmRecall.recallAt3.proportion * 100).toFixed(1)}%, 95% CI [${(llmRecall.recallAt3.lower * 100).toFixed(1)}%, ${(llmRecall.recallAt3.upper * 100).toFixed(1)}%])`,
    );
    console.log(`Verifier rejection rate: ${rejectedClaims}/${totalClaims}`);
    console.log(`Run latency: p50=${summary.llmCompleted.latencyMs.p50}ms, p95=${summary.llmCompleted.latencyMs.p95}ms`);
    console.log('Per-agent latency (ms):');
    for (const [k, v] of Object.entries(perAgentLatencyMs)) {
      console.log(`  ${k}: p50=${v.p50}ms, p95=${v.p95}ms`);
    }
    console.log(`Tokens/run: p50=${summary.llmCompleted.tokensPerRun.p50}, p95=${summary.llmCompleted.tokensPerRun.p95} | Peak TPM=${summary.llmCompleted.peakObservedTpm}`);
  }

  console.log(`\n=== Fallback Queries (${fallbackRecall.count}/${queries.length}) ===`);
  if (fallbackRecall.count > 0) {
    console.log(`Fallback Recall@1: ${fallbackRecall.recallAt1.count}/${fallbackRecall.count}, Recall@3: ${fallbackRecall.recallAt3.count}/${fallbackRecall.count}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
