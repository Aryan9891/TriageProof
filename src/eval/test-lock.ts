import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const PROMPT_FILES = [
  'src/agents/classifier.ts',
  'src/agents/duplicate-finder.ts',
  'src/agents/drafter.ts',
  'src/agents/planner.ts',
  'src/agents/verifier.ts',
  'src/orchestrator/runner.ts',
];

export interface TestRunLock {
  frozenAt: string;
  firstTestCallAt: string | null;
  promptConfigHash: string;
  model: string;
  forcedRerun: boolean;
}

export function computePromptConfigHash(
  rootDir = process.cwd(),
  extraConfig: Record<string, unknown> = {},
): string {
  const hash = crypto.createHash('sha256');
  for (const rel of PROMPT_FILES) {
    const abs = path.resolve(rootDir, rel);
    if (fs.existsSync(abs)) {
      hash.update(rel);
      hash.update(fs.readFileSync(abs, 'utf8'));
    }
  }
  hash.update(JSON.stringify(extraConfig));
  return hash.digest('hex');
}

export function acquireTestRunLock(params: {
  lockPath: string;
  promptConfigHash: string;
  model: string;
  forceRerun: boolean;
}): { allowed: boolean; lock: TestRunLock; reason?: string } {
  const { lockPath, promptConfigHash, model, forceRerun } = params;

  if (fs.existsSync(lockPath)) {
    const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as TestRunLock;
    if (!forceRerun) {
      return {
        allowed: false,
        lock: existing,
        reason: `Test split is locked by ${lockPath} (frozenAt=${existing.frozenAt}, firstTestCallAt=${existing.firstTestCallAt ?? 'none'}, hash=${existing.promptConfigHash}). Pass --force-rerun to override.`,
      };
    }

    const updated: TestRunLock = {
      frozenAt: existing.frozenAt ?? new Date().toISOString(),
      firstTestCallAt: existing.firstTestCallAt ?? null,
      promptConfigHash,
      model,
      forcedRerun: true,
    };
    fs.writeFileSync(lockPath, JSON.stringify(updated, null, 2));
    return { allowed: true, lock: updated };
  }

  const created: TestRunLock = {
    frozenAt: new Date().toISOString(),
    firstTestCallAt: null,
    promptConfigHash,
    model,
    forcedRerun: false,
  };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify(created, null, 2));
  return { allowed: true, lock: created };
}

export function markFirstTestCall(lockPath: string): void {
  if (!fs.existsSync(lockPath)) return;
  const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as TestRunLock;
  if (existing.firstTestCallAt === null) {
    existing.firstTestCallAt = new Date().toISOString();
    fs.writeFileSync(lockPath, JSON.stringify(existing, null, 2));
  }
}
