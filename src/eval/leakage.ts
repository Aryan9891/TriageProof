import { stripHandles } from '@/github/client';
import type { SanitizedQueryIssue, SnapshotIssue } from '@/eval/snapshot-types';

const DUPLICATE_POINTER_LINE_RE =
  /(?:duplicate\s+of|dup\s+of|closing\s+(?:this\s+)?in\s+favou?r\s+of|same\s+as|already\s+(?:tracked|reported|requested)\s+in|duplicates)\s+(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/|#)\d+/gi;

const MENTIONED_IN_RE =
  /\bmentioned\s+in\s+(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/|#)\d+/gi;

/**
 * Removes duplicate pointer comments, "mentioned in" / cross-reference lines,
 * user handles, and any explicit reference to the ground-truth original issue.
 * Query output contains no labels, no closing state, and no timeline events.
 */
export function sanitizeQueryIssue(
  issue: {
    number: number;
    title: string;
    body: string;
    createdAt: string;
    htmlUrl: string;
    comments: Array<{ id: number; body: string; createdAt: string }>;
  },
  originalNumber: number,
): SanitizedQueryIssue {
  const origNumTestRe = new RegExp(`(?:#|issues\\/)${originalNumber}\\b`, 'i');
  const origNumReplaceRe = new RegExp(`(?:#|issues\\/)${originalNumber}\\b`, 'gi');
  const dupPointerTestRe = new RegExp(DUPLICATE_POINTER_LINE_RE.source, 'i');

  const cleanText = (text: string): string =>
    stripHandles(text)
      .replace(DUPLICATE_POINTER_LINE_RE, '[redacted-duplicate-pointer]')
      .replace(MENTIONED_IN_RE, '[redacted-cross-reference]')
      .replace(origNumReplaceRe, '[redacted-issue-ref]');

  const filteredComments = issue.comments
    .filter((c) => {
      if (origNumTestRe.test(c.body)) return false;
      if (dupPointerTestRe.test(c.body)) return false;
      return true;
    })
    .map((c) => ({
      id: c.id,
      body: cleanText(c.body),
      createdAt: c.createdAt,
    }));

  return {
    number: issue.number,
    title: cleanText(issue.title),
    body: cleanText(issue.body),
    createdAt: issue.createdAt,
    htmlUrl: issue.htmlUrl,
    comments: filteredComments,
  };
}

/**
 * Strips any mention of query issue numbers (#Q or /issues/Q) from a pool item
 * and ensures only title, body, number, createdAt, and htmlUrl are kept.
 */
export function sanitizePoolIssue(
  issue: SnapshotIssue,
  queryNumbers: Set<number>,
): SnapshotIssue {
  const scrub = (text: string): string => {
    let out = stripHandles(text);
    out = out.replace(/(?:#|issues\/)(\d+)\b/gi, (full, numStr: string) => {
      return queryNumbers.has(Number(numStr)) ? '[redacted-query-ref]' : full;
    });
    return out;
  };

  return {
    number: issue.number,
    title: scrub(issue.title),
    body: scrub(issue.body),
    createdAt: issue.createdAt,
    htmlUrl: issue.htmlUrl,
  };
}

/**
 * Verifies zero leakage of the ground-truth original issue number/URL,
 * and ensures no labels/state/timeline fields are present on the query object.
 */
export function checkQueryLeakage(
  query: SanitizedQueryIssue,
  originalNumber: number,
): { leaked: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const origHashRe = new RegExp(`#${originalNumber}\\b`, 'i');
  const origUrlRe = new RegExp(`github\\.com/[^/\\s]+/[^/\\s]+/issues/${originalNumber}\\b`, 'i');
  const dupPointerTestRe = new RegExp(DUPLICATE_POINTER_LINE_RE.source, 'i');

  const rawRecord = query as unknown as Record<string, unknown>;
  for (const forbidden of ['labels', 'state', 'closedAt', 'closed_at', 'timeline']) {
    if (forbidden in rawRecord && rawRecord[forbidden] !== undefined) {
      reasons.push(`query object contains forbidden field "${forbidden}"`);
    }
  }

  const fields: Array<[string, string]> = [
    ['title', query.title],
    ['body', query.body],
    ...query.comments.map((c, idx): [string, string] => [`comment[${idx}]`, c.body]),
  ];

  for (const [label, text] of fields) {
    if (origHashRe.test(text)) {
      reasons.push(`${label} contains #${originalNumber}`);
    }
    if (origUrlRe.test(text)) {
      reasons.push(`${label} contains issue URL for ${originalNumber}`);
    }
    if (dupPointerTestRe.test(text)) {
      reasons.push(`${label} contains duplicate-pointer text`);
    }
  }

  return { leaked: reasons.length > 0, reasons };
}

/**
 * Verifies a pool item contains title and body only (no labels, state, comments, timeline)
 * and no mention of any query issue number.
 */
export function checkPoolItemLeakage(
  item: SnapshotIssue,
  queryNumbers: Set<number>,
): { leaked: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const rawRecord = item as unknown as Record<string, unknown>;
  for (const forbidden of ['labels', 'state', 'closedAt', 'closed_at', 'comments', 'timeline']) {
    if (forbidden in rawRecord && rawRecord[forbidden] !== undefined) {
      reasons.push(`pool item #${item.number} contains forbidden field "${forbidden}"`);
    }
  }

  const refRe = /(?:#|issues\/)(\d+)\b/gi;
  for (const [field, text] of [
    ['title', item.title],
    ['body', item.body],
  ] as const) {
    let m: RegExpExecArray | null;
    refRe.lastIndex = 0;
    while ((m = refRe.exec(text)) !== null) {
      const n = Number(m[1]);
      if (queryNumbers.has(n)) {
        reasons.push(`pool item #${item.number} ${field} mentions query #${n}`);
      }
    }
  }

  return { leaked: reasons.length > 0, reasons };
}
