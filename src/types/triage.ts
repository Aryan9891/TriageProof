import type { IssueCategory } from '@/agents/baseline';
import type { IssueTemplate } from '@/github/templates';
import type { BM25Hit } from '@/retrieval/bm25';

export type TraceStatus = 'ok' | 'retry' | 'fallback' | 'blocked' | 'error';

export interface TraceEvent {
  step: number;
  agent: string;
  action: string;
  status: TraceStatus;
  latencyMs: number;
  tokensUsed?: number;
  detail?: string;
  timestamp: string;
}

export interface RunBudgets {
  maxSteps: number;
  maxTokens: number;
  maxTimeMs: number;
}

export interface DuplicateCandidate {
  number: number;
  title: string;
  htmlUrl: string;
  bm25Score: number;
  rerankScore?: number;
  reason: string;
  snippet: string;
}

export interface TemplateCheckResult {
  matchedTemplate: string | null;
  missingSections: string[];
  presentSections: string[];
  notes: string;
}

export interface EvidenceClaim {
  claim: string;
  citedIssueNumber?: number;
  citedUrl?: string;
  quotedText?: string;
  verified: boolean;
  reason?: string;
}

export interface VerificationResult {
  passed: boolean;
  rejectedCount: number;
  totalClaims: number;
  retriesUsed: number;
  claims: EvidenceClaim[];
}

export interface TriageResult {
  runId: string;
  issueUrl: string;
  owner: string;
  repo: string;
  issueNumber: number;
  issueTitle: string;
  mode: 'llm' | 'baseline';
  fallbackReason?: string;
  injectionFlagged: boolean;
  injectionMatches: string[];
  classification: {
    category: IssueCategory;
    reason: string;
  };
  duplicates: DuplicateCandidate[];
  templateCheck: TemplateCheckResult;
  draftReply: string;
  verification: VerificationResult;
  metrics: {
    totalLatencyMs: number;
    tokensUsed: number;
    stepsUsed: number;
    retriesUsed: number;
  };
  trace: TraceEvent[];
}

export interface TriageIssueInput {
  number: number;
  title: string;
  body: string;
  createdAt: string;
  htmlUrl: string;
  comments: Array<{ id: number; body: string; createdAt: string }>;
}

export interface TriagePoolCandidate {
  number: number;
  title: string;
  body: string;
  createdAt: string;
  htmlUrl: string;
}

export interface TriageContext {
  runId: string;
  owner: string;
  repo: string;
  issueUrl: string;
  startedAtMs: number;
  budgets: RunBudgets;
  usedSteps: number;
  usedTokens: number;
  mode: 'llm' | 'baseline';
  fallbackReason?: string;
  injectionMatches: string[];
  issue: TriageIssueInput;
  templates: IssueTemplate[];
  bm25Hits: BM25Hit[];
  poolByNumber: Map<number, TriagePoolCandidate>;
  trace: TraceEvent[];
}
