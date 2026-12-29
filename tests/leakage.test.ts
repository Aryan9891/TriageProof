import { describe, expect, it } from 'vitest';
import {
  checkPoolItemLeakage,
  checkQueryLeakage,
  sanitizePoolIssue,
  sanitizeQueryIssue,
} from '@/eval/leakage';

describe('leakage guard', () => {
  it('removes closing duplicate pointer comments, cross-references, and original issue refs', () => {
    const raw = {
      number: 50000,
      title: 'Type narrowing fails on union (#41234)',
      body: 'This looks similar to https://github.com/microsoft/TypeScript/issues/41234. Ping @alice.',
      createdAt: '2025-06-01T00:00:00Z',
      htmlUrl: 'https://github.com/microsoft/TypeScript/issues/50000',
      comments: [
        {
          id: 1,
          body: 'I can reproduce this on TS 5.8.',
          createdAt: '2025-06-01T01:00:00Z',
        },
        {
          id: 2,
          body: 'Duplicate of #41234',
          createdAt: '2025-06-01T02:00:00Z',
        },
        {
          id: 3,
          body: 'Mentioned in #41234 by @bob',
          createdAt: '2025-06-01T03:00:00Z',
        },
      ],
    };

    const sanitized = sanitizeQueryIssue(raw, 41234);
    expect(sanitized.comments).toHaveLength(1);
    expect(sanitized.comments[0].body).toBe('I can reproduce this on TS 5.8.');
    expect(sanitized.body).not.toContain('@alice');

    const check = checkQueryLeakage(sanitized, 41234);
    expect(check.leaked).toBe(false);
    expect(check.reasons).toEqual([]);
  });

  it('detects forbidden label/state fields or original issue refs in query input', () => {
    const leaky = {
      number: 50000,
      title: 'Bug',
      body: 'See #41234 for details',
      createdAt: '2025-06-01T00:00:00Z',
      htmlUrl: 'https://github.com/microsoft/TypeScript/issues/50000',
      comments: [],
      labels: ['Duplicate'],
      state: 'closed',
    };
    const check = checkQueryLeakage(leaky as never, 41234);
    expect(check.leaked).toBe(true);
    expect(check.reasons).toContain('body contains #41234');
    expect(check.reasons).toContain('query object contains forbidden field "labels"');
    expect(check.reasons).toContain('query object contains forbidden field "state"');
  });

  it('sanitizes pool items to title and body only and removes any mention of query numbers', () => {
    const queryNums = new Set([50000, 50001]);
    const pool = [
      {
        number: 41234,
        title: 'Original issue (related to #50000)',
        body: 'See https://github.com/microsoft/TypeScript/issues/50001 and #99999.',
        createdAt: '2024-01-01T00:00:00Z',
        htmlUrl: 'https://github.com/microsoft/TypeScript/issues/41234',
      },
    ].map((item) => sanitizePoolIssue(item, queryNums));

    for (const item of pool) {
      const check = checkPoolItemLeakage(item, queryNums);
      expect(check.leaked).toBe(false);
      expect(check.reasons).toEqual([]);
    }
    expect(pool[0].body).toContain('#99999');
    expect(pool[0].body).not.toContain('50001');
  });
});
