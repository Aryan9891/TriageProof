import { describe, expect, it } from 'vitest';
import { EndpointGuard } from '@/security/rate-limit';
import type { TriageResult } from '@/types/triage';

const dummyResult = {
  runId: 'run-1',
  issueUrl: 'https://github.com/microsoft/TypeScript/issues/1',
} as TriageResult;

describe('EndpointGuard', () => {
  it('enforces per-IP sliding window rate limits', () => {
    const guard = new EndpointGuard({ perIpMaxRequests: 2, perIpWindowMs: 60_000 });
    expect(guard.checkIpRateLimit('1.2.3.4', 1000).allowed).toBe(true);
    expect(guard.checkIpRateLimit('1.2.3.4', 2000).allowed).toBe(true);
    const blocked = guard.checkIpRateLimit('1.2.3.4', 3000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);

    // Different IP is unaffected
    expect(guard.checkIpRateLimit('5.6.7.8', 3000).allowed).toBe(true);
  });

  it('enforces daily LLM call cap and resets on new UTC date', () => {
    const guard = new EndpointGuard({ dailyLlmCallCap: 5 });
    expect(guard.canUseLlm('2026-12-29')).toEqual({ allowed: true, used: 0, cap: 5 });
    guard.recordLlmCalls(5, '2026-12-29');
    expect(guard.canUseLlm('2026-12-29')).toEqual({ allowed: false, used: 5, cap: 5 });

    // Resets next day
    expect(guard.canUseLlm('2026-12-30')).toEqual({ allowed: true, used: 0, cap: 5 });
  });

  it('caches and expires repeated triage runs by canonical URL', () => {
    const guard = new EndpointGuard({ cacheTtlMs: 5000 });
    guard.setCachedResult(dummyResult.issueUrl, dummyResult, 1000);
    expect(guard.getCachedResult(dummyResult.issueUrl, 4000)?.runId).toBe('run-1');
    expect(guard.getCachedResult(dummyResult.issueUrl, 7000)).toBeNull();
  });
});
