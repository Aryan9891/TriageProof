export interface ParsedGitHubIssueUrl {
  owner: string;
  repo: string;
  issueNumber: number;
  canonicalUrl: string;
  apiIssueUrl: string;
  apiCommentsUrl: string;
  apiTimelineUrl: string;
}

export class InvalidIssueUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidIssueUrlError';
  }
}

const MAX_URL_LENGTH = 512;
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const ISSUE_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)\/?$/;
const ALLOWED_WEB_HOSTS = new Set(['github.com', 'www.github.com']);

/**
 * Parses and validates a public github.com issue URL.
 * Enforces SSRF protection by allowing only github.com issue paths and
 * deriving all API endpoints strictly on https://api.github.com.
 */
export function parseGitHubIssueUrl(rawInput: string): ParsedGitHubIssueUrl {
  if (typeof rawInput !== 'string') {
    throw new InvalidIssueUrlError('Issue URL must be a string.');
  }

  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new InvalidIssueUrlError('Issue URL is required.');
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    throw new InvalidIssueUrlError(`Issue URL exceeds ${MAX_URL_LENGTH} characters.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidIssueUrlError('Invalid URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new InvalidIssueUrlError('Only https://github.com issue URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new InvalidIssueUrlError('URLs with embedded credentials are not allowed.');
  }
  if (parsed.port !== '') {
    throw new InvalidIssueUrlError('Custom ports are not allowed.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_WEB_HOSTS.has(host)) {
    throw new InvalidIssueUrlError('Only github.com issue URLs are allowed.');
  }

  const match = ISSUE_PATH_RE.exec(parsed.pathname);
  if (!match) {
    throw new InvalidIssueUrlError(
      'URL must point to a GitHub issue (https://github.com/<owner>/<repo>/issues/<number>).',
    );
  }

  const [, owner, repo, numberStr] = match;
  if (!isSafeSegment(owner) || !isSafeSegment(repo)) {
    throw new InvalidIssueUrlError('Invalid repository owner or name.');
  }

  const issueNumber = Number(numberStr);
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new InvalidIssueUrlError('Invalid issue number.');
  }

  const baseApi = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return {
    owner,
    repo,
    issueNumber,
    canonicalUrl: `https://github.com/${owner}/${repo}/issues/${issueNumber}`,
    apiIssueUrl: `${baseApi}/issues/${issueNumber}`,
    apiCommentsUrl: `${baseApi}/issues/${issueNumber}/comments`,
    apiTimelineUrl: `${baseApi}/issues/${issueNumber}/timeline`,
  };
}

function isSafeSegment(segment: string): boolean {
  if (!SEGMENT_RE.test(segment)) {
    return false;
  }
  if (segment === '.' || segment === '..' || segment.includes('..')) {
    return false;
  }
  return true;
}

/**
 * Defense-in-depth check before any outbound GitHub API fetch.
 */
export function assertSafeGitHubApiUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvalidIssueUrlError('Invalid GitHub API URL.');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'api.github.com') {
    throw new InvalidIssueUrlError('Blocked outbound request: only https://api.github.com is allowed.');
  }
  if (parsed.port !== '' || parsed.username || parsed.password) {
    throw new InvalidIssueUrlError('Blocked outbound request: unexpected port or credentials.');
  }
  return parsed;
}
