import { describe, expect, it, vi } from 'vitest';
import { GitHubApiError, GitHubClient, stripHandles } from '@/github/client';
import { extractTemplateSections, fetchIssueTemplates } from '@/github/templates';

describe('stripHandles', () => {
  it('replaces @username mentions with @user while preserving scoped packages', () => {
    const input = 'Thanks @alice and @bob-dev! Using @google/genai and @types/node.';
    expect(stripHandles(input)).toBe(
      'Thanks @user and @user! Using @google/genai and @types/node.',
    );
  });
});

describe('GitHubClient', () => {
  it('fetches and maps an issue without exposing author handles', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          number: 42,
          title: 'Crash on startup',
          body: 'Steps to reproduce',
          state: 'open',
          labels: [{ name: 'bug' }],
          created_at: '2026-01-01T00:00:00Z',
          closed_at: null,
          html_url: 'https://github.com/org/repo/issues/42',
          user: { login: 'secret-user' },
        }),
        { status: 200, headers: { 'x-ratelimit-remaining': '59' } },
      );
    }) as unknown as typeof fetch;

    const client = new GitHubClient({ fetchFn: fetchMock, token: '' });
    const issue = await client.fetchIssue('org', 'repo', 42);
    expect(issue.number).toBe(42);
    expect(issue.labels).toEqual(['bug']);
    expect('user' in issue).toBe(false);
  });

  it('blocks non-api.github.com URLs in requestJson', async () => {
    const client = new GitHubClient();
    await expect(client.requestJson('https://evil.com/data')).rejects.toThrow(
      'only https://api.github.com is allowed',
    );
  });

  it('throws GitHubApiError with status and remaining quota on 403', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response('API rate limit exceeded', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' },
      });
    }) as unknown as typeof fetch;

    const client = new GitHubClient({ fetchFn: fetchMock });
    await expect(client.fetchIssue('org', 'repo', 1)).rejects.toMatchObject({
      name: 'GitHubApiError',
      status: 403,
      rateLimitRemaining: 0,
    });
  });

  it('aborts on timeout and throws 504 GitHubApiError', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as unknown as typeof fetch;

    const client = new GitHubClient({ fetchFn: fetchMock, timeoutMs: 20 });
    await expect(client.fetchIssue('org', 'repo', 1)).rejects.toBeInstanceOf(GitHubApiError);
  });
});

describe('templates', () => {
  it('extracts required labels from YAML issue forms and headings from Markdown', () => {
    const yml = `
name: Bug Report
body:
  - type: textarea
    attributes:
      label: Steps to Reproduce
    validations:
      required: true
  - type: input
    attributes:
      label: Optional Notes
    validations:
      required: false
`;
    expect(extractTemplateSections(yml, 'bug.yml')).toEqual(['Steps to Reproduce']);

    const md = `### Describe the bug\n### Expected behavior\n`;
    expect(extractTemplateSections(md, 'bug.md')).toEqual([
      'Describe the bug',
      'Expected behavior',
    ]);
  });

  it('returns empty array when .github/ISSUE_TEMPLATE returns 404', async () => {
    const fetchMock = vi.fn(async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch;
    const client = new GitHubClient({ fetchFn: fetchMock });
    const templates = await fetchIssueTemplates(client, 'org', 'repo');
    expect(templates).toEqual([]);
  });
});
