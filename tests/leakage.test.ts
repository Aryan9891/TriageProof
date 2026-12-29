import { describe, expect, it } from 'vitest';
import { checkQueryLeakage, sanitizeQueryIssue } from '@/eval/leakage';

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

  it('detects leakage if an un-sanitized query still contains the original number or URL', () => {
    const leaky = {
      number: 50000,
      title: 'Bug',
      body: 'See #41234 for details',
      createdAt: '2025-06-01T00:00:00Z',
      htmlUrl: 'https://github.com/microsoft/TypeScript/issues/50000',
      comments: [],
    };
    const check = checkQueryLeakage(leaky, 41234);
    expect(check.leaked).toBe(true);
    expect(check.reasons).toContain('body contains #41234');
  });
});
