import { NextResponse } from 'next/server';
import { verifyDraftDeterministically } from '@/agents/verifier';
import type { TriageIssueInput, TriagePoolCandidate, TriageResult } from '@/types/triage';

/**
 * Serves a deterministic demonstration of the Verifier catching:
 * 1) an unsupported claim citing a non-existent issue (#999999), and
 * 2) a misquoted claim against a real issue (#51449 / #47204).
 * Clearly labelled as a synthetic demonstration, never an evaluation result.
 */
export async function GET() {
  const queryIssue: TriageIssueInput = {
    number: 51449,
    title: 'Type narrowing fails on discriminated union in generic callback',
    body: 'Inside a generic callback, switching on `action.type` leaves `action` as the full union.',
    createdAt: '2022-11-10T00:00:00Z',
    htmlUrl: 'https://github.com/microsoft/TypeScript/issues/51449',
    comments: [],
  };

  const poolIssue: TriagePoolCandidate = {
    number: 47204,
    title: 'Control flow narrowing does not apply inside generic functions',
    body: 'Discriminated union narrowing is skipped when the discriminant type depends on a type parameter.',
    createdAt: '2021-12-20T00:00:00Z',
    htmlUrl: 'https://github.com/microsoft/TypeScript/issues/47204',
  };

  const poolByNumber = new Map<number, TriagePoolCandidate>([[47204, poolIssue]]);

  const syntheticDraft = {
    reply: [
      'This looks related to #47204, where discriminated union narrowing is skipped for type parameters.',
      'It was also fixed in #999999 under the new control-flow analyzer.',
    ].join('\n\n'),
    claims: [
      {
        claim: 'Issue #47204 reports skipped narrowing when the discriminant depends on a type parameter',
        citedIssueNumber: 47204,
        quotedText: 'Discriminated union narrowing is skipped when the discriminant type depends on a type parameter.',
      },
      {
        claim: 'Issue #999999 already fixed this in the control-flow analyzer',
        citedIssueNumber: 999999,
        quotedText: 'Fixed in the new control-flow analyzer.',
      },
      {
        claim: 'Issue #47204 states that tsconfig strictNullChecks disables narrowing',
        citedIssueNumber: 47204,
        quotedText: 'strictNullChecks disables narrowing in all callbacks',
      },
    ],
  };

  const verified = verifyDraftDeterministically(syntheticDraft, queryIssue, poolByNumber, 1);

  const demoResult: TriageResult = {
    runId: 'verifier-demo-synthetic',
    issueUrl: queryIssue.htmlUrl,
    owner: 'microsoft',
    repo: 'TypeScript',
    issueNumber: queryIssue.number,
    issueTitle: queryIssue.title,
    mode: 'baseline',
    fallbackReason:
      'DEMONSTRATION ONLY (Synthetic Faults — Not an evaluation result): shows deterministic Verifier rejecting 1 unsupported claim (#999999) and 1 misquote (#47204).',
    injectionFlagged: false,
    injectionMatches: [],
    classification: {
      category: 'bug',
      reason: 'Synthetic demonstration fixture for deterministic Verifier.',
    },
    duplicates: [
      {
        number: 47204,
        title: poolIssue.title,
        htmlUrl: poolIssue.htmlUrl,
        bm25Score: 12.4,
        reason: 'Synthetic demonstration candidate.',
        snippet: poolIssue.body,
      },
    ],
    templateCheck: {
      matchedTemplate: null,
      missingSections: [],
      presentSections: [],
      notes: 'Demonstration fixture (templates skipped).',
    },
    draftReply: verified.sanitizedReply,
    verification: verified.verification,
    metrics: {
      totalLatencyMs: 2,
      tokensUsed: 0,
      stepsUsed: 2,
      retriesUsed: 1,
    },
    trace: [
      {
        step: 1,
        agent: 'drafter',
        action: 'synthetic_demo_draft',
        status: 'retry',
        latencyMs: 0.5,
        detail: 'Synthetic draft with 1 valid claim, 1 unsupported issue (#999999), and 1 misquote (#47204)',
        timestamp: new Date().toISOString(),
      },
      {
        step: 2,
        agent: 'verifier',
        action: 'verify_claims',
        status: 'error',
        latencyMs: 1.5,
        detail: `Rejected ${verified.verification.rejectedCount} invalid claim(s)/link(s): ${verified.feedback.join('; ')}`,
        timestamp: new Date().toISOString(),
      },
    ],
  };

  return NextResponse.json({ demo: demoResult });
}
