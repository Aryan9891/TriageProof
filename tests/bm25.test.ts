import { describe, expect, it } from 'vitest';
import { BM25Index } from '@/retrieval/bm25';
import { classifyIssueByRules } from '@/agents/baseline';
import { percentile, wilsonInterval } from '@/eval/metrics';

describe('BM25Index', () => {
  const docs = [
    {
      number: 100,
      title: 'Type narrowing fails for discriminated union in switch',
      body: 'When switching on kind property inside generic function, narrowing breaks.',
      createdAt: '2024-01-10T00:00:00Z',
      htmlUrl: 'https://github.com/microsoft/TypeScript/issues/100',
    },
    {
      number: 200,
      title: 'Add flag for isolatedDeclarations performance',
      body: 'Feature request to speed up declaration emit.',
      createdAt: '2025-02-01T00:00:00Z',
      htmlUrl: 'https://github.com/microsoft/TypeScript/issues/200',
    },
  ];

  it('ranks the matching issue highest and enforces createdBeforeIso date filter', () => {
    const idx = new BM25Index(docs);
    const hitsBefore2025 = idx.search('discriminated union narrowing breaks', {
      topK: 5,
      createdBeforeIso: '2024-06-01T00:00:00Z',
    });
    expect(hitsBefore2025).toHaveLength(1);
    expect(hitsBefore2025[0].number).toBe(100);

    const hitsBefore2024 = idx.search('discriminated union narrowing', {
      topK: 5,
      createdBeforeIso: '2024-01-01T00:00:00Z',
    });
    expect(hitsBefore2024).toHaveLength(0);
  });
});

describe('classifyIssueByRules', () => {
  it('classifies bug, feature, and question signals deterministically', () => {
    expect(classifyIssueByRules('Compiler crash TS2322', 'Steps to reproduce').category).toBe('bug');
    expect(classifyIssueByRules('Suggestion: support decorators', 'Feature request').category).toBe(
      'feature',
    );
    expect(classifyIssueByRules('How do I configure tsconfig?', '').category).toBe('question');
  });
});

describe('metrics', () => {
  it('computes Wilson 95% CI and percentiles accurately', () => {
    const ci = wilsonInterval(25, 50);
    expect(ci.proportion).toBe(0.5);
    expect(ci.lower).toBeCloseTo(0.3664, 3);
    expect(ci.upper).toBeCloseTo(0.6336, 3);

    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(percentile([10, 20, 30, 40, 50], 95)).toBe(50);
  });
});
