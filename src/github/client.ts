import { assertSafeGitHubApiUrl } from '@/security/url-guard';

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  createdAt: string;
  closedAt: string | null;
  htmlUrl: string;
  isPullRequest: boolean;
}

export interface GitHubComment {
  id: number;
  body: string;
  createdAt: string;
}

export class GitHubApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly rateLimitRemaining?: number,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

export interface GitHubClientOptions {
  token?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_BODY_CHARS = 12000;

/**
 * Strips @user handles from text before storing in evaluation snapshots.
 * Preserves scoped npm packages like @google/genai or @types/node.
 */
export function stripHandles(text: string): string {
  return text.replace(
    /(?<![A-Za-z0-9_./-])@[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?![A-Za-z0-9_/-])/g,
    '@user',
  );
}

export function truncateText(text: string, maxChars = MAX_BODY_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated]`;
}

export class GitHubClient {
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: GitHubClientOptions = {}) {
    this.token = options.token ?? process.env.GITHUB_TOKEN;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async requestJson<T>(url: string): Promise<T> {
    assertSafeGitHubApiUrl(url);

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TriageProof/0.1',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      const remainingHeader = response.headers.get('x-ratelimit-remaining');
      const remaining = remainingHeader !== null ? Number(remainingHeader) : undefined;

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new GitHubApiError(
          `GitHub API ${response.status}: ${text.slice(0, 200) || response.statusText}`,
          response.status,
          remaining,
        );
      }

      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof GitHubApiError) {
        throw error;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new GitHubApiError(`GitHub API request timed out after ${this.timeoutMs}ms`, 504);
      }
      throw new GitHubApiError(
        `GitHub API network error: ${error instanceof Error ? error.message : String(error)}`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchIssue(owner: string, repo: string, issueNumber: number): Promise<GitHubIssue> {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`;
    const raw = await this.requestJson<RawGitHubIssue>(url);
    return mapRawIssue(raw);
  }

  async fetchIssueComments(
    owner: string,
    repo: string,
    issueNumber: number,
    perPage = 30,
  ): Promise<GitHubComment[]> {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments?per_page=${perPage}`;
    const raw = await this.requestJson<RawGitHubComment[]>(url);
    return raw.map((c) => ({
      id: c.id,
      body: truncateText(c.body ?? ''),
      createdAt: c.created_at,
    }));
  }

  async searchRepoIssues(
    owner: string,
    repo: string,
    query: string,
    perPage = 15,
  ): Promise<GitHubIssue[]> {
    const cleanQuery = query.replace(/[^\w\s-]/g, ' ').trim().slice(0, 120);
    if (!cleanQuery) return [];
    const q = encodeURIComponent(`repo:${owner}/${repo} is:issue ${cleanQuery}`);
    const url = `https://api.github.com/search/issues?q=${q}&per_page=${perPage}`;
    const raw = await this.requestJson<{ items: RawGitHubIssue[] }>(url);
    return (raw.items ?? []).map(mapRawIssue).filter((i) => !i.isPullRequest);
  }

  async fetchRepoLicense(owner: string, repo: string): Promise<string | null> {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const raw = await this.requestJson<{ license?: { spdx_id?: string | null; name?: string } | null }>(
      url,
    );
    return raw.license?.spdx_id ?? raw.license?.name ?? null;
  }
}

interface RawGitHubIssue {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  labels?: Array<{ name?: string } | string>;
  created_at: string;
  closed_at: string | null;
  html_url: string;
  pull_request?: unknown;
}

interface RawGitHubComment {
  id: number;
  body: string | null;
  created_at: string;
}

function mapRawIssue(raw: RawGitHubIssue): GitHubIssue {
  return {
    number: raw.number,
    title: raw.title ?? '',
    body: truncateText(raw.body ?? ''),
    state: raw.state,
    labels: (raw.labels ?? [])
      .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
      .filter(Boolean),
    createdAt: raw.created_at,
    closedAt: raw.closed_at,
    htmlUrl: raw.html_url,
    isPullRequest: Boolean(raw.pull_request),
  };
}
