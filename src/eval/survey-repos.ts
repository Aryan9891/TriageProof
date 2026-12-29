import { GitHubClient } from '@/github/client';
import { fetchIssueTemplates } from '@/github/templates';

interface CandidateRepo {
  owner: string;
  repo: string;
  duplicateLabel: string;
}

const CANDIDATES: CandidateRepo[] = [
  { owner: 'vitejs', repo: 'vite', duplicateLabel: 'duplicate' },
  { owner: 'microsoft', repo: 'TypeScript', duplicateLabel: 'Duplicate' },
  { owner: 'microsoft', repo: 'vscode', duplicateLabel: 'duplicate' },
  { owner: 'pydantic', repo: 'pydantic', duplicateLabel: 'duplicate' },
];

const DUPLICATE_POINTER_RE =
  /(?:duplicate\s+of|dup\s+of|closing\s+(?:this\s+)?in\s+favou?r\s+of|same\s+as|already\s+(?:tracked|reported|requested)\s+in|duplicates)\s+(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/|#)(\d+)/i;

interface TimelineEvent {
  event?: string;
  source?: {
    issue?: {
      number?: number;
      pull_request?: unknown;
    };
  };
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const client = new GitHubClient({ token, timeoutMs: 10000 });

  console.log('Surveying candidate public repositories...\n');

  for (const cand of CANDIDATES) {
    try {
      const license = await client.fetchRepoLicense(cand.owner, cand.repo);
      const templates = await fetchIssueTemplates(client, cand.owner, cand.repo);

      const q = encodeURIComponent(
        `repo:${cand.owner}/${cand.repo} is:issue is:closed label:"${cand.duplicateLabel}"`,
      );
      const searchRes = await client.requestJson<{
        total_count: number;
        items: Array<{
          number: number;
          title: string;
          body: string | null;
          created_at: string;
        }>;
      }>(`https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=20`);

      let findableCount = 0;
      let commentPointerCount = 0;
      let timelinePointerCount = 0;
      const sampleSize = searchRes.items.length;

      for (const item of searchRes.items) {
        const [comments, timeline] = await Promise.all([
          client.fetchIssueComments(cand.owner, cand.repo, item.number, 20),
          client.requestJson<TimelineEvent[]>(
            `https://api.github.com/repos/${cand.owner}/${cand.repo}/issues/${item.number}/timeline?per_page=30`,
          ),
        ]);

        let foundOriginal: number | null = null;
        let sourceKind: 'comment' | 'timeline' | null = null;

        for (const c of comments) {
          const m = DUPLICATE_POINTER_RE.exec(c.body);
          if (m && Number(m[1]) !== item.number) {
            foundOriginal = Number(m[1]);
            sourceKind = 'comment';
            break;
          }
        }

        if (foundOriginal === null) {
          for (const ev of timeline) {
            if (
              (ev.event === 'marked_as_duplicate' || ev.event === 'cross-referenced') &&
              ev.source?.issue?.number &&
              !ev.source.issue.pull_request &&
              ev.source.issue.number !== item.number
            ) {
              foundOriginal = ev.source.issue.number;
              sourceKind = 'timeline';
              break;
            }
          }
        }

        if (foundOriginal !== null) {
          try {
            const orig = await client.fetchIssue(cand.owner, cand.repo, foundOriginal);
            if (!orig.isPullRequest && new Date(orig.createdAt) < new Date(item.created_at)) {
              findableCount++;
              if (sourceKind === 'comment') commentPointerCount++;
              else timelinePointerCount++;
            }
          } catch {
            // Original not found
          }
        }
      }

      console.log(
        `${cand.owner}/${cand.repo} | License: ${license ?? 'Unknown'} | Label: "${cand.duplicateLabel}" | Total closed dupes: ${searchRes.total_count} | Sampled: ${sampleSize} | Findable older original: ${findableCount}/${sampleSize} (${sampleSize > 0 ? Math.round((findableCount / sampleSize) * 100) : 0}%, comment=${commentPointerCount}, timeline=${timelinePointerCount}) | Templates: ${templates.length}`,
      );
    } catch (err) {
      console.error(
        `${cand.owner}/${cand.repo} | ERROR: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

main();
