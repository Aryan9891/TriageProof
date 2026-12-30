import crypto from 'crypto';
import { buildExecutionPlan } from '@/agents/planner';
import { classifyIssueByRules, runClassifierAgent } from '@/agents/classifier';
import {
  fallbackDuplicatesFromBM25,
  runDuplicateRerankerAgent,
} from '@/agents/duplicate-finder';
import { checkIssueAgainstTemplates } from '@/agents/template-checker';
import { buildBaselineDraft, runDrafterAgent } from '@/agents/drafter';
import { verifyDraftDeterministically } from '@/agents/verifier';
import type { IssueTemplate } from '@/github/templates';
import { LLMError, type LLMClient } from '@/llm/client';
import { BM25Index, type BM25Hit } from '@/retrieval/bm25';
import { scanForPromptInjection } from '@/security/injection-guard';
import type {
  DuplicateCandidate,
  RunBudgets,
  TraceEvent,
  TraceStatus,
  TriageContext,
  TriageIssueInput,
  TriagePoolCandidate,
  TriageResult,
} from '@/types/triage';

export interface OrchestratorInput {
  owner: string;
  repo: string;
  issueUrl: string;
  issue: TriageIssueInput;
  templates: IssueTemplate[];
  pool: TriagePoolCandidate[];
  llm: LLMClient | null;
  budgets?: Partial<RunBudgets>;
  onTrace?: (event: TraceEvent) => void;
}

const DEFAULT_BUDGETS: RunBudgets = {
  maxSteps: 10,
  maxTokens: 20000,
  maxTimeMs: 55000,
};

function recordTrace(
  ctx: TriageContext,
  agent: string,
  action: string,
  status: TraceStatus,
  latencyMs: number,
  detail?: string,
  tokensUsed?: number,
  onTrace?: (event: TraceEvent) => void,
): void {
  ctx.usedSteps++;
  if (tokensUsed) ctx.usedTokens += tokensUsed;
  const ev: TraceEvent = {
    step: ctx.usedSteps,
    agent,
    action,
    status,
    latencyMs: Number(latencyMs.toFixed(1)),
    tokensUsed,
    detail,
    timestamp: new Date().toISOString(),
  };
  ctx.trace.push(ev);
  onTrace?.(ev);
}

function isFallbackTrigger(err: unknown): boolean {
  if (err instanceof LLMError) {
    return (
      err.code === 'QUOTA_EXCEEDED' ||
      err.code === 'CIRCUIT_OPEN' ||
      err.code === 'TIMEOUT' ||
      err.code === 'MALFORMED_OUTPUT' ||
      err.code === 'API_ERROR'
    );
  }
  return true;
}

export async function runTriageOrchestrator(input: OrchestratorInput): Promise<TriageResult> {
  const budgets: RunBudgets = { ...DEFAULT_BUDGETS, ...input.budgets };
  const startedAtMs = Date.now();
  const poolByNumber = new Map<number, TriagePoolCandidate>(
    input.pool.map((p) => [p.number, p]),
  );

  const ctx: TriageContext = {
    runId: crypto.randomUUID(),
    owner: input.owner,
    repo: input.repo,
    issueUrl: input.issueUrl,
    startedAtMs,
    budgets,
    usedSteps: 0,
    usedTokens: 0,
    mode: input.llm ? 'llm' : 'baseline',
    fallbackReason: input.llm ? undefined : 'LLM unavailable: baseline mode',
    injectionMatches: [],
    issue: input.issue,
    templates: input.templates,
    bm25Hits: [],
    poolByNumber,
    trace: [],
  };

  const remainingTimeMs = () => Math.max(500, budgets.maxTimeMs - (Date.now() - startedAtMs));
  const budgetExceeded = () =>
    ctx.usedSteps >= budgets.maxSteps ||
    ctx.usedTokens >= budgets.maxTokens ||
    Date.now() - startedAtMs >= budgets.maxTimeMs;

  // Step 1: Prompt-injection scan (deterministic security gate)
  const tScan = performance.now();
  const scan = scanForPromptInjection([
    input.issue.title,
    input.issue.body,
    ...input.issue.comments.map((c) => c.body),
  ]);
  ctx.injectionMatches = scan.matches;
  recordTrace(
    ctx,
    'security-guard',
    'scan_prompt_injection',
    scan.flagged ? 'blocked' : 'ok',
    performance.now() - tScan,
    scan.flagged ? `Flagged injection patterns: ${scan.matches.join(', ')}` : 'No injection patterns detected',
    undefined,
    input.onTrace,
  );

  // Step 2: Planner (deterministic)
  const tPlan = performance.now();
  const plan = buildExecutionPlan({
    budgets,
    hasLLM: input.llm !== null,
    hasLocalPool: input.pool.length > 0,
  });
  recordTrace(
    ctx,
    'planner',
    'build_execution_plan',
    'ok',
    performance.now() - tPlan,
    plan.notes,
    undefined,
    input.onTrace,
  );

  // Step 3: Parallel independent stage (Template check + BM25 retrieval + Classifier)
  const templatePromise = Promise.resolve().then(() => {
    const t0 = performance.now();
    const res = checkIssueAgainstTemplates(input.issue.title, input.issue.body, input.templates);
    return { res, ms: performance.now() - t0 };
  });

  const bm25Promise = Promise.resolve().then(() => {
    const t0 = performance.now();
    const idx = new BM25Index(input.pool);
    const hits: BM25Hit[] = idx.search(`${input.issue.title}\n${input.issue.body}`, {
      topK: 50,
      excludeNumber: input.issue.number,
    });
    return { hits, ms: performance.now() - t0 };
  });

  const classifyPromise = (async () => {
    const t0 = performance.now();
    if (ctx.mode === 'llm' && plan.runClassifier && input.llm && !budgetExceeded()) {
      try {
        const res = await runClassifierAgent(
          input.llm,
          input.issue.title,
          input.issue.body,
          Math.min(12000, remainingTimeMs()),
        );
        return {
          classification: res.result,
          tokensUsed: res.tokensUsed,
          retriesUsed: res.retriesUsed,
          status: (res.retriesUsed > 0 ? 'retry' : 'ok') as TraceStatus,
          detail: `Classified as ${res.result.category}${res.repaired ? ' (repaired JSON)' : ''}${res.retriesUsed > 0 ? ` (after ${res.retriesUsed} retries)` : ''}`,
          ms: performance.now() - t0,
        };
      } catch (err) {
        if (isFallbackTrigger(err)) {
          ctx.mode = 'baseline';
          ctx.fallbackReason = `LLM unavailable: baseline mode (${err instanceof Error ? err.message : String(err)})`;
        }
        const fallback = classifyIssueByRules(input.issue.title, input.issue.body);
        return {
          classification: fallback,
          tokensUsed: 0,
          retriesUsed: err instanceof LLMError ? err.retriesUsed : 0,
          status: 'fallback' as TraceStatus,
          detail: `LLM failed; rule fallback -> ${fallback.category}`,
          ms: performance.now() - t0,
        };
      }
    }
    const fallback = classifyIssueByRules(input.issue.title, input.issue.body);
    return {
      classification: fallback,
      tokensUsed: 0,
      retriesUsed: 0,
      status: 'fallback' as TraceStatus,
      detail: `Baseline rule classification -> ${fallback.category}`,
      ms: performance.now() - t0,
    };
  })();

  const [tplOut, bm25Out, clsOut] = await Promise.all([
    templatePromise,
    bm25Promise,
    classifyPromise,
  ]);

  ctx.bm25Hits = bm25Out.hits;
  recordTrace(ctx, 'template-checker', 'check_templates', 'ok', tplOut.ms, tplOut.res.notes, undefined, input.onTrace);
  recordTrace(
    ctx,
    'duplicate-finder',
    'bm25_retrieve',
    'ok',
    bm25Out.ms,
    `Retrieved ${bm25Out.hits.length} candidates from pool of ${input.pool.length}`,
    undefined,
    input.onTrace,
  );
  recordTrace(
    ctx,
    'classifier',
    'classify_issue',
    clsOut.status,
    clsOut.ms,
    clsOut.detail,
    clsOut.tokensUsed || undefined,
    input.onTrace,
  );

  // Step 4: Duplicate Re-ranker
  let llmRetriesTotal = clsOut.retriesUsed;
  let duplicates: DuplicateCandidate[] = fallbackDuplicatesFromBM25(bm25Out.hits);
  if (
    ctx.mode === 'llm' &&
    plan.runReranker &&
    input.llm &&
    bm25Out.hits.length > 0 &&
    !budgetExceeded()
  ) {
    const t0 = performance.now();
    try {
      const reranked = await runDuplicateRerankerAgent(
        input.llm,
        input.issue.title,
        input.issue.body,
        bm25Out.hits,
        poolByNumber,
        Math.min(25000, remainingTimeMs()),
      );
      duplicates = reranked.duplicates;
      llmRetriesTotal += reranked.retriesUsed;
      recordTrace(
        ctx,
        'duplicate-finder',
        'llm_rerank',
        reranked.retriesUsed > 0 ? 'retry' : 'ok',
        performance.now() - t0,
        `Re-ranked top ${duplicates.length} candidates${reranked.retriesUsed > 0 ? ` (after ${reranked.retriesUsed} retries)` : ''}`,
        reranked.tokensUsed,
        input.onTrace,
      );
    } catch (err) {
      if (err instanceof LLMError) llmRetriesTotal += err.retriesUsed;
      if (isFallbackTrigger(err)) {
        ctx.mode = 'baseline';
        ctx.fallbackReason = `LLM unavailable: baseline mode (${err instanceof Error ? err.message : String(err)})`;
      }
      recordTrace(
        ctx,
        'duplicate-finder',
        'llm_rerank',
        'fallback',
        performance.now() - t0,
        `Re-ranker failed; using BM25 order`,
        undefined,
        input.onTrace,
      );
    }
  }

  // Step 5: Drafter + Deterministic Verifier (bounded retries)
  let draft = buildBaselineDraft({
    issueNumber: input.issue.number,
    category: clsOut.classification.category,
    duplicates,
    templateCheck: tplOut.res,
  });
  let retriesUsed = 0;
  let verificationOut = verifyDraftDeterministically(draft, input.issue, poolByNumber, 0);

  if (ctx.mode === 'llm' && plan.runDrafter && input.llm && !budgetExceeded()) {
    let feedback: string | undefined;
    for (let attempt = 0; attempt <= plan.maxVerifyRetries; attempt++) {
      if (budgetExceeded()) {
        ctx.fallbackReason = ctx.fallbackReason ?? 'Budget exceeded: switched to baseline draft';
        break;
      }

      const tDraft = performance.now();
      try {
        const drafted = await runDrafterAgent(input.llm, {
          issue: input.issue,
          category: clsOut.classification.category,
          duplicates,
          templateCheck: tplOut.res,
          feedback,
          timeoutMs: Math.min(15000, remainingTimeMs()),
        });
        draft = drafted.draft;
        recordTrace(
          ctx,
          'drafter',
          attempt === 0 ? 'draft_reply' : 'redraft_reply',
          attempt === 0 ? 'ok' : 'retry',
          performance.now() - tDraft,
          `Drafted ${draft.claims.length} cited claims`,
          drafted.tokensUsed,
          input.onTrace,
        );
      } catch (err) {
        if (isFallbackTrigger(err)) {
          ctx.mode = 'baseline';
          ctx.fallbackReason = `LLM unavailable: baseline mode (${err instanceof Error ? err.message : String(err)})`;
        }
        recordTrace(
          ctx,
          'drafter',
          'draft_reply',
          'fallback',
          performance.now() - tDraft,
          'Drafter failed; using deterministic baseline draft',
          undefined,
          input.onTrace,
        );
        draft = buildBaselineDraft({
          issueNumber: input.issue.number,
          category: clsOut.classification.category,
          duplicates,
          templateCheck: tplOut.res,
        });
        verificationOut = verifyDraftDeterministically(draft, input.issue, poolByNumber, retriesUsed);
        break;
      }

      const tVerify = performance.now();
      verificationOut = verifyDraftDeterministically(draft, input.issue, poolByNumber, attempt);
      recordTrace(
        ctx,
        'verifier',
        'verify_claims',
        verificationOut.verification.passed ? 'ok' : 'retry',
        performance.now() - tVerify,
        verificationOut.verification.passed
          ? `All ${verificationOut.verification.totalClaims} claims verified`
          : `${verificationOut.verification.rejectedCount} unverified claim(s): ${verificationOut.feedback.join('; ')}`,
        undefined,
        input.onTrace,
      );

      if (verificationOut.verification.passed) {
        break;
      }
      retriesUsed++;
      feedback = verificationOut.feedback.join('\n');
    }
  } else {
    const tVerify = performance.now();
    verificationOut = verifyDraftDeterministically(draft, input.issue, poolByNumber, 0);
    recordTrace(
      ctx,
      'verifier',
      'verify_baseline_draft',
      'ok',
      performance.now() - tVerify,
      `Baseline draft verified (${verificationOut.verification.totalClaims} claims)`,
      undefined,
      input.onTrace,
    );
  }

  return {
    runId: ctx.runId,
    issueUrl: ctx.issueUrl,
    owner: ctx.owner,
    repo: ctx.repo,
    issueNumber: input.issue.number,
    issueTitle: input.issue.title,
    mode: ctx.mode,
    fallbackReason: ctx.fallbackReason,
    injectionFlagged: ctx.injectionMatches.length > 0,
    injectionMatches: ctx.injectionMatches,
    classification: clsOut.classification,
    duplicates,
    templateCheck: tplOut.res,
    draftReply: verificationOut.sanitizedReply,
    verification: verificationOut.verification,
    metrics: {
      totalLatencyMs: Date.now() - startedAtMs,
      tokensUsed: ctx.usedTokens,
      stepsUsed: ctx.usedSteps,
      retriesUsed: retriesUsed + llmRetriesTotal,
    },
    trace: ctx.trace,
  };
}
