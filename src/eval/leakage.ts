import { stripHandles } from '@/github/client';
import type { SanitizedQueryIssue } from '@/eval/snapshot-types';

const DUPLICATE_POINTER_LINE_RE =
  /(?:duplicate\s+of|dup\s+of|closing\s+(?:this\s+)?in\s+favou?r\s+of|same\s+as|already\s+(?:tracked|reported|requested)\s+in|duplicates)\s+(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/|#)\d+/gi;

const MENTIONED_IN_RE = /\bmentioned\s+in\s+(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/|#)\d+/gi;

/**
 * Removes duplicate pointer comments, "mentioned in" / cross-reference lines,
 * user handles, and any explicit reference to the ground-truth original issue.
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
 * Verifies zero leakage of the ground-truth original issue number/URL
 * in the sanitized query text passed to agents.
 */
export function checkQueryLeakage(
  query: SanitizedQueryIssue,
  originalNumber: number,
): { leaked: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const origHashRe = new RegExp(`#${originalNumber}\\b`, 'i');
  const origUrlRe = new RegExp(`github\\.com/[^/\\s]+/[^/\\s]+/issues/${originalNumber}\\b`, 'i');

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
  }

  return { leaked: reasons.length > 0, reasons };
}
