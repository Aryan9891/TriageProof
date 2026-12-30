import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { GeminiLLMClient, LLMError } from '@/llm/client';
import { runTriageOrchestrator } from '@/orchestrator/runner';
import type { TriageIssueInput, TriagePoolCandidate } from '@/types/triage';

const TestSchema = z.object({ ok: z.boolean() });

const sampleIssue: TriageIssueInput = {
  number: 500,
  title: 'Crash in type checker',
  body: 'Repro steps here.',
  createdAt: '2025-05-01T00:00:00Z',
  htmlUrl: 'https://github.com/microsoft/TypeScript/issues/500',
  comments: [],
};

const samplePool: TriagePoolCandidate[] = [
  {
    number: 100,
    title: 'Crash in type checker on union',
    body: 'Same crash.',
    createdAt: '2024-01-01T00:00:00Z',
    htmlUrl: 'https://github.com/microsoft/TypeScript/issues/100',
  },
];

describe('GeminiLLMClient retry policy and circuit breaker', () => {
  it('retries 503 once and succeeds without tripping circuit breaker', async () => {
    let calls = 0;
    const client = new GeminiLLMClient({
      maxTransientRetries: 3,
      retryDelaysMs: [1, 2, 3],
      maxJitterMs: 0,
      circuitBreakerThreshold: 5,
      generateFn: async () => {
        calls++;
        if (calls === 1) {
          throw Object.assign(new Error('Service Unavailable 503'), { status: 503 });
        }
        return { text: '{"ok":true}', tokensUsed: 42 };
      },
    });

    const res = await client.generateStructured({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: TestSchema,
      schemaName: 'Test',
    });

    expect(calls).toBe(2);
    expect(res.data).toEqual({ ok: true });
    expect(res.retriesUsed).toBe(1);
    expect(client.getCircuitState()).toEqual({
      open: false,
      consecutiveFailures: 0,
      threshold: 5,
    });
  });

  it('retries 503 three times then falls back to baseline in orchestrator without tripping breaker', async () => {
    let attempts = 0;
    const client = new GeminiLLMClient({
      maxTransientRetries: 3,
      retryDelaysMs: [1, 2, 3],
      maxJitterMs: 0,
      circuitBreakerThreshold: 5,
      onBeforeAttempt: () => {
        attempts++;
      },
      generateFn: async () => {
        throw Object.assign(new Error('Service Unavailable 503'), { status: 503 });
      },
    });

    const res = await runTriageOrchestrator({
      owner: 'microsoft',
      repo: 'TypeScript',
      issueUrl: sampleIssue.htmlUrl,
      issue: sampleIssue,
      templates: [],
      pool: samplePool,
      llm: client,
    });

    // 1 initial + 3 retries = 4 attempts on the failing classifier call, then baseline fallback
    expect(attempts).toBe(4);
    expect(res.mode).toBe('baseline');
    expect(res.fallbackReason).toContain('LLM unavailable: baseline mode');
    expect(res.metrics.retriesUsed).toBe(3);
    expect(client.getCircuitState().open).toBe(false);
  });

  it('stops immediately on 429 without a retry loop', async () => {
    let attempts = 0;
    const client = new GeminiLLMClient({
      maxTransientRetries: 3,
      retryDelaysMs: [1, 2, 3],
      maxJitterMs: 0,
      circuitBreakerThreshold: 5,
      generateFn: async () => {
        attempts++;
        throw Object.assign(new Error('Quota exceeded 429'), { status: 429 });
      },
    });

    await expect(
      client.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: TestSchema,
        schemaName: 'Test',
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', status: 429 });

    expect(attempts).toBe(1);
  });

  it('opens circuit breaker only after repeated consecutive failures (threshold=5)', async () => {
    const client = new GeminiLLMClient({
      maxTransientRetries: 0,
      circuitBreakerThreshold: 5,
      circuitCooldownMs: 60_000,
      generateFn: async () => {
        throw Object.assign(new Error('429'), { status: 429 });
      },
    });

    for (let i = 0; i < 4; i++) {
      await expect(
        client.generateStructured({
          systemPrompt: 'sys',
          userPrompt: 'usr',
          schema: TestSchema,
          schemaName: 'Test',
        }),
      ).rejects.toBeInstanceOf(LLMError);
      expect(client.getCircuitState().open).toBe(false);
    }

    // 5th consecutive failure opens the circuit
    await expect(
      client.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: TestSchema,
        schemaName: 'Test',
      }),
    ).rejects.toBeInstanceOf(LLMError);
    expect(client.getCircuitState().open).toBe(true);

    // Next call is immediately blocked by circuit breaker
    await expect(
      client.generateStructured({
        systemPrompt: 'sys',
        userPrompt: 'usr',
        schema: TestSchema,
        schemaName: 'Test',
      }),
    ).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
  });

  it('retries transient network error (fetch failed) once and succeeds', async () => {
    let calls = 0;
    const client = new GeminiLLMClient({
      maxTransientRetries: 3,
      retryDelaysMs: [1, 2, 3],
      maxJitterMs: 0,
      circuitBreakerThreshold: 5,
      generateFn: async () => {
        calls++;
        if (calls === 1) {
          throw new TypeError('fetch failed');
        }
        return { text: '{"ok":true}', tokensUsed: 30 };
      },
    });

    const res = await client.generateStructured({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      schema: TestSchema,
      schemaName: 'Test',
    });

    expect(calls).toBe(2);
    expect(res.data).toEqual({ ok: true });
    expect(res.retriesUsed).toBe(1);
    expect(client.getCircuitState().consecutiveFailures).toBe(0);
  });

  it('retries transient network error (ECONNRESET) three times then falls back to baseline', async () => {
    let attempts = 0;
    const client = new GeminiLLMClient({
      maxTransientRetries: 3,
      retryDelaysMs: [1, 2, 3],
      maxJitterMs: 0,
      circuitBreakerThreshold: 5,
      onBeforeAttempt: () => {
        attempts++;
      },
      generateFn: async () => {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      },
    });

    const res = await runTriageOrchestrator({
      owner: 'microsoft',
      repo: 'TypeScript',
      issueUrl: sampleIssue.htmlUrl,
      issue: sampleIssue,
      templates: [],
      pool: samplePool,
      llm: client,
    });

    expect(attempts).toBe(4);
    expect(res.mode).toBe('baseline');
    expect(res.fallbackReason).toContain('LLM unavailable: baseline mode');
    expect(res.metrics.retriesUsed).toBe(3);
  });
});
