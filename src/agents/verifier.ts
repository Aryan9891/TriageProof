import type { DrafterOutput } from '@/types/schemas';
import type {
  EvidenceClaim,
  TriageIssueInput,
  TriagePoolCandidate,
  VerificationResult,
} from '@/types/triage';

function normalizeWhitespace(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

function getIssueTextCorpus(
  issueNum: number,
  queryIssue: TriageIssueInput,
  poolByNumber: Map<number, TriagePoolCandidate>,
): { exists: boolean; htmlUrl?: string; corpus: string } {
  if (issueNum === queryIssue.number) {
    const parts = [
      queryIssue.title,
      queryIssue.body,
      ...queryIssue.comments.map((c) => c.body),
    ];
    return {
      exists: true,
      htmlUrl: queryIssue.htmlUrl,
      corpus: normalizeWhitespace(parts.join('\n')),
    };
  }

  const candidate = poolByNumber.get(issueNum);
  if (!candidate) {
    return { exists: false, corpus: '' };
  }
  return {
    exists: true,
    htmlUrl: candidate.htmlUrl,
    corpus: normalizeWhitespace(`${candidate.title}\n${candidate.body}`),
  };
}

/**
 * Deterministic Verifier:
 * 1. Checks every claim's citedIssueNumber exists in poolByNumber or is the query issue.
 * 2. Checks any quotedText appears (normalized substring) in the cited issue's text.
 * 3. Checks every #N and github.com/.../issues/N reference in draftReply exists in pool/query.
 */
export function verifyDraftDeterministically(
  draft: DrafterOutput,
  queryIssue: TriageIssueInput,
  poolByNumber: Map<number, TriagePoolCandidate>,
  retriesUsed = 0,
): { verification: VerificationResult; sanitizedReply: string; feedback: string[] } {
  const verifiedClaims: EvidenceClaim[] = [];
  const feedback: string[] = [];
  let rejectedCount = 0;

  for (const c of draft.claims) {
    if (c.citedIssueNumber === undefined) {
      rejectedCount++;
      feedback.push(`Claim "${c.claim}" is missing citedIssueNumber.`);
      verifiedClaims.push({
        claim: c.claim,
        quotedText: c.quotedText,
        verified: false,
        reason: 'unverified: missing citedIssueNumber',
      });
      continue;
    }

    const source = getIssueTextCorpus(c.citedIssueNumber, queryIssue, poolByNumber);
    if (!source.exists) {
      rejectedCount++;
      feedback.push(`Cited issue #${c.citedIssueNumber} does not exist in retrieved pool.`);
      verifiedClaims.push({
        claim: c.claim,
        citedIssueNumber: c.citedIssueNumber,
        quotedText: c.quotedText,
        verified: false,
        reason: `unverified: issue #${c.citedIssueNumber} not in pool`,
      });
      continue;
    }

    if (c.quotedText && c.quotedText.trim().length > 0) {
      const needle = normalizeWhitespace(c.quotedText);
      if (!source.corpus.includes(needle)) {
        rejectedCount++;
        feedback.push(
          `Quote "${c.quotedText.slice(0, 60)}" not found in #${c.citedIssueNumber}.`,
        );
        verifiedClaims.push({
          claim: c.claim,
          citedIssueNumber: c.citedIssueNumber,
          citedUrl: source.htmlUrl,
          quotedText: c.quotedText,
          verified: false,
          reason: `unverified: quote not found in #${c.citedIssueNumber}`,
        });
        continue;
      }
    }

    verifiedClaims.push({
      claim: c.claim,
      citedIssueNumber: c.citedIssueNumber,
      citedUrl: source.htmlUrl,
      quotedText: c.quotedText,
      verified: true,
    });
  }

  // Verify inline #N and github.com/.../issues/N links in draftReply
  let sanitizedReply = draft.reply;
  const issueRefRe = /(?:#|github\.com\/[^/\s]+\/[^/\s]+\/issues\/)(\d+)\b/gi;
  const badRefs = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = issueRefRe.exec(draft.reply)) !== null) {
    const num = Number(m[1]);
    const source = getIssueTextCorpus(num, queryIssue, poolByNumber);
    if (!source.exists) {
      badRefs.add(m[0]);
    }
  }

  for (const bad of badRefs) {
    rejectedCount++;
    feedback.push(`Reply references non-existent or unretrieved issue ${bad}.`);
    sanitizedReply = sanitizedReply.split(bad).join(`[unverified: ${bad}]`);
  }

  // Append explicit unverified warning if any claim failed and couldn't be fixed
  const unverifiedClaims = verifiedClaims.filter((c) => !c.verified);
  if (unverifiedClaims.length > 0 && retriesUsed > 0) {
    const notes = unverifiedClaims
      .map((c) => `- [unverified] ${c.claim} (${c.reason})`)
      .join('\n');
    sanitizedReply = `${sanitizedReply}\n\nUnverified claims removed/flagged:\n${notes}`;
  }

  return {
    verification: {
      passed: rejectedCount === 0,
      rejectedCount,
      totalClaims: verifiedClaims.length,
      retriesUsed,
      claims: verifiedClaims,
    },
    sanitizedReply,
    feedback,
  };
}
