import { describe, expect, it } from 'vitest';
import {
  assertSafeGitHubApiUrl,
  InvalidIssueUrlError,
  parseGitHubIssueUrl,
} from '@/security/url-guard';

describe('parseGitHubIssueUrl', () => {
  it('parses a standard github.com issue URL and builds api.github.com endpoints', () => {
    const res = parseGitHubIssueUrl('https://github.com/vercel/next.js/issues/12345');
    expect(res).toEqual({
      owner: 'vercel',
      repo: 'next.js',
      issueNumber: 12345,
      canonicalUrl: 'https://github.com/vercel/next.js/issues/12345',
      apiIssueUrl: 'https://api.github.com/repos/vercel/next.js/issues/12345',
      apiCommentsUrl: 'https://api.github.com/repos/vercel/next.js/issues/12345/comments',
      apiTimelineUrl: 'https://api.github.com/repos/vercel/next.js/issues/12345/timeline',
    });
  });

  it('strips trailing slash, query params, and comment anchor', () => {
    const res = parseGitHubIssueUrl(
      '  https://www.github.com/facebook/react/issues/99/?utm=1#issuecomment-42  ',
    );
    expect(res.canonicalUrl).toBe('https://github.com/facebook/react/issues/99');
    expect(res.issueNumber).toBe(99);
  });

  it('rejects non-github hosts and SSRF targets', () => {
    const badUrls = [
      'http://127.0.0.1:8080/owner/repo/issues/1',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/owner/repo/issues/1',
      'https://api.github.com/repos/owner/repo/issues/1',
      'https://evil.com/github.com/owner/repo/issues/1',
      'http://github.com/owner/repo/issues/1',
      'file:///etc/passwd',
    ];
    for (const url of badUrls) {
      expect(() => parseGitHubIssueUrl(url)).toThrow(InvalidIssueUrlError);
    }
  });

  it('rejects credentials, custom ports, path traversal, and non-issue paths', () => {
    const badUrls = [
      'https://user:pass@github.com/owner/repo/issues/1',
      'https://github.com:8443/owner/repo/issues/1',
      'https://github.com/../repo/issues/1',
      'https://github.com/owner/repo/pull/10',
      'https://github.com/owner/repo/issues/0',
      'https://github.com/owner/repo/issues/abc',
      '',
      `https://github.com/owner/repo/issues/${'1'.repeat(500)}`,
    ];
    for (const url of badUrls) {
      expect(() => parseGitHubIssueUrl(url)).toThrow(InvalidIssueUrlError);
    }
  });
});

describe('assertSafeGitHubApiUrl', () => {
  it('allows https://api.github.com URLs', () => {
    const url = assertSafeGitHubApiUrl('https://api.github.com/repos/vercel/next.js/issues/1');
    expect(url.hostname).toBe('api.github.com');
  });

  it('blocks non-api.github.com URLs', () => {
    expect(() => assertSafeGitHubApiUrl('https://github.com/vercel/next.js')).toThrow(
      InvalidIssueUrlError,
    );
    expect(() => assertSafeGitHubApiUrl('http://api.github.com/repos/a/b')).toThrow(
      InvalidIssueUrlError,
    );
    expect(() => assertSafeGitHubApiUrl('https://127.0.0.1/repos/a/b')).toThrow(
      InvalidIssueUrlError,
    );
  });
});
