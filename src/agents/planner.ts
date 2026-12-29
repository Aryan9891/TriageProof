import type { RunBudgets } from '@/types/triage';

export interface ExecutionPlan {
  fetchTemplates: boolean;
  runRetrieval: boolean;
  runClassifier: boolean;
  runReranker: boolean;
  runDrafter: boolean;
  maxVerifyRetries: number;
  notes: string;
}

/**
 * Deterministic step-budgeted planner: decides which tools/agents to invoke
 * based on remaining step budget, mode ('llm' vs 'baseline'), and pool availability.
 */
export function buildExecutionPlan(params: {
  budgets: RunBudgets;
  hasLLM: boolean;
  hasLocalPool: boolean;
}): ExecutionPlan {
  const { budgets, hasLLM, hasLocalPool } = params;

  if (!hasLLM || budgets.maxSteps < 4) {
    return {
      fetchTemplates: true,
      runRetrieval: true,
      runClassifier: false,
      runReranker: false,
      runDrafter: false,
      maxVerifyRetries: 0,
      notes: !hasLLM
        ? 'Planned baseline-only execution (no LLM configured).'
        : `Planned baseline-only execution (step budget ${budgets.maxSteps} < 4).`,
    };
  }

  return {
    fetchTemplates: true,
    runRetrieval: true,
    runClassifier: true,
    runReranker: true,
    runDrafter: true,
    maxVerifyRetries: budgets.maxSteps >= 8 ? 1 : 0,
    notes: `Planned full multi-agent pipeline (${hasLocalPool ? 'local snapshot + ' : ''}GitHub retrieval, LLM classify/rerank/draft, deterministic verify).`,
  };
}
