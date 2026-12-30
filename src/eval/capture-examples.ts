import fs from 'fs';
import path from 'path';
import { stripHandles } from '@/github/client';
import type { TriageResult } from '@/types/triage';

const CACHE_DEV_DIR = path.resolve(process.cwd(), 'data', 'eval-cache', 'dev');
const CACHE_TEST_DIR = path.resolve(process.cwd(), 'data', 'eval-cache', 'test');
const EXAMPLES_DIR = path.resolve(process.cwd(), 'data', 'saved-examples');

interface CachedEvalEntry {
  cacheVersion?: number;
  executionMode?: string;
  result?: TriageResult;
}

function truncate(text: string, maxLen: number): string {
  const clean = stripHandles(text);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}...`;
}

function sanitizeForSavedExample(res: TriageResult): TriageResult {
  return {
    ...res,
    issueTitle: truncate(res.issueTitle, 180),
    draftReply: truncate(res.draftReply, 600),
    duplicates: res.duplicates.slice(0, 3).map((d) => ({
      ...d,
      title: truncate(d.title, 140),
      reason: truncate(d.reason, 200),
      snippet: truncate(d.snippet, 160),
    })),
    verification: {
      ...res.verification,
      claims: res.verification.claims.map((c) => ({
        ...c,
        claim: truncate(c.claim, 200),
        quotedText: c.quotedText ? truncate(c.quotedText, 160) : undefined,
      })),
    },
  };
}

function main() {
  const dirs = [CACHE_DEV_DIR, CACHE_TEST_DIR].filter((d) => fs.existsSync(d));
  const candidates: TriageResult[] = [];

  for (const dir of dirs) {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as CachedEvalEntry;
        if (
          raw?.executionMode === 'llm' &&
          raw.result &&
          raw.result.mode === 'llm' &&
          !raw.result.trace.some((t) => t.status === 'fallback' || t.status === 'error')
        ) {
          candidates.push(raw.result);
        }
      } catch {
        // skip
      }
    }
  }

  if (candidates.length === 0) {
    console.error('No completed LLM-path runs found in data/eval-cache/. Run eval first.');
    process.exit(1);
  }

  // Pick up to 3 diverse examples (e.g. one with duplicates + verified claims, etc.)
  const picked = candidates.slice(0, 3);
  fs.mkdirSync(EXAMPLES_DIR, { recursive: true });

  for (const ex of picked) {
    const sanitized = sanitizeForSavedExample(ex);
    const outPath = path.join(EXAMPLES_DIR, `example-${sanitized.issueNumber}.json`);
    fs.writeFileSync(outPath, JSON.stringify(sanitized, null, 2));
    console.log(`Saved real LLM example: ${outPath} (#${sanitized.issueNumber})`);
  }
}

main();
