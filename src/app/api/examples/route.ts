import fs from 'fs';
import path from 'path';
import { NextResponse } from 'next/server';
import type { TriageResult } from '@/types/triage';

const EXAMPLES_DIR = path.resolve(process.cwd(), 'data', 'saved-examples');

export async function GET() {
  if (!fs.existsSync(EXAMPLES_DIR)) {
    return NextResponse.json({ examples: [] });
  }

  const files = fs
    .readdirSync(EXAMPLES_DIR)
    .filter((f) => f.endsWith('.json'))
    .slice(0, 5);

  const examples: TriageResult[] = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(EXAMPLES_DIR, file), 'utf8');
      examples.push(JSON.parse(raw) as TriageResult);
    } catch {
      // skip invalid example file
    }
  }

  return NextResponse.json({ examples });
}
