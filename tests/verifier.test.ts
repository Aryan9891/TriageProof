import { describe, expect, it } from 'vitest';
import { verifyDraftDeterministically } from '@/agents/verifier';
import type { TriageIssueInput, TriagePoolCandidate } from '@/types/triage';

const queryIssue: TriageIssueInput = {
  number: 500,
  title: 'Crash on union',
  body: 'Repro: type A = string | number;',
  createdAt: '2025-05-01T00:00:00Z',
  htmlUrl: 'https://github.com/microsoft/TypeScript/issues/500',
  comments: [],
};

const poolByNumber = new Map<number, TriagePoolCandidate>([
  [
    100,
    {
      number: 100,
      title: 'Union crash in checker',
      body: 'Checker crashes on recursive union types.',
      createdAt: '2024-01-01T00:00:00Z',
      htmlUrl: 'https://github.com/microsoft/TypeScript/issues/100',
    },
  ],
]);

describe('verifyDraftDeterministically', () => {
  it('passes when cited issue exists in pool and quote matches', () => {
    const out = verifyDraftDeterministically(
      {
        reply: 'Related to #100.',
        claims: [
          {
            claim: 'Issue #100 also crashes on recursive union types',
            citedIssueNumber: 100,
            quotedText: 'crashes on recursive union types',
          },
        ],
      },
      queryIssue,
      poolByNumber,
    );

    expect(out.verification.passed).toBe(true);
    expect(out.verification.rejectedCount).toBe(0);
    expect(out.sanitizedReply).toBe('Related to #100.');
  });

  it('rejects non-existent issue numbers and masks inline hallucinated links', () => {
    const out = verifyDraftDeterministically(
      {
        reply: 'See https://github.com/microsoft/TypeScript/issues/99999 and #99999.',
        claims: [
          {
            claim: 'Hallucinated claim',
            citedIssueNumber: 99999,
            quotedText: 'made up quote',
          },
        ],
      },
      queryIssue,
      poolByNumber,
      1,
    );

    expect(out.verification.passed).toBe(false);
    expect(out.verification.rejectedCount).toBeGreaterThanOrEqual(2);
    expect(out.sanitizedReply).toContain('[unverified:');
    expect(out.sanitizedReply).toContain('[unverified] Hallucinated claim');
  });

  it('rejects mismatched quotes even when the issue number exists', () => {
    const out = verifyDraftDeterministically(
      {
        reply: 'See #100.',
        claims: [
          {
            claim: 'Wrong quote',
            citedIssueNumber: 100,
            quotedText: 'this text does not exist in issue 100',
          },
        ],
      },
      queryIssue,
      poolByNumber,
    );

    expect(out.verification.passed).toBe(false);
    expect(out.verification.claims[0].verified).toBe(false);
    expect(out.verification.claims[0].reason).toContain('quote not found');
  });
});
