import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { acquireTestRunLock, computePromptConfigHash } from '@/eval/test-lock';

describe('test-run.lock freeze', () => {
  it('computes a deterministic promptConfigHash', () => {
    const h1 = computePromptConfigHash(process.cwd(), { model: 'gemini-3.5-flash-lite' });
    const h2 = computePromptConfigHash(process.cwd(), { model: 'gemini-3.5-flash-lite' });
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
  });

  it('allows first test run, blocks second without --force-rerun, and allows with --force-rerun', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'triageproof-lock-'));
    const lockPath = path.join(tmpDir, 'test-run.lock');

    const first = acquireTestRunLock({
      lockPath,
      promptConfigHash: 'abc123',
      model: 'gemini-3.5-flash-lite',
      forceRerun: false,
    });
    expect(first.allowed).toBe(true);
    expect(first.lock.forcedRerun).toBe(false);

    const second = acquireTestRunLock({
      lockPath,
      promptConfigHash: 'abc123',
      model: 'gemini-3.5-flash-lite',
      forceRerun: false,
    });
    expect(second.allowed).toBe(false);
    expect(second.reason).toContain('--force-rerun');

    const forced = acquireTestRunLock({
      lockPath,
      promptConfigHash: 'abc123',
      model: 'gemini-3.5-flash-lite',
      forceRerun: true,
    });
    expect(forced.allowed).toBe(true);
    expect(forced.lock.forcedRerun).toBe(true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
