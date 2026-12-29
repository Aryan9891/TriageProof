import { NextRequest, NextResponse } from 'next/server';
import { GitHubApiError, GitHubClient } from '@/github/client';
import { fetchIssueTemplates } from '@/github/templates';
import { GeminiLLMClient } from '@/llm/client';
import { runTriageOrchestrator } from '@/orchestrator/runner';
import { globalEndpointGuard } from '@/security/rate-limit';
import { InvalidIssueUrlError, parseGitHubIssueUrl } from '@/security/url-guard';
import { TriageRequestSchema } from '@/types/schemas';
import type { TraceEvent, TriagePoolCandidate } from '@/types/triage';

export const maxDuration = 60;

const sharedGeminiClient = new GeminiLLMClient({ maxRetries: 1, baseDelayMs: 300 });

function getClientIp(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  return req.headers.get('x-real-ip') ?? 'unknown';
}

export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  const ipCheck = globalEndpointGuard.checkIpRateLimit(ip);
  if (!ipCheck.allowed) {
    return NextResponse.json(
      { error: `Rate limit exceeded. Try again in ${ipCheck.retryAfterSec}s.` },
      { status: 429, headers: { 'Retry-After': String(ipCheck.retryAfterSec ?? 60) } },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsedBody = TriageRequestSchema.safeParse(body);
  if (!parsedBody.success) {
    return NextResponse.json({ error: 'Missing or invalid "url" field.' }, { status: 400 });
  }

  let target;
  try {
    target = parseGitHubIssueUrl(parsedBody.data.url);
  } catch (err) {
    const msg = err instanceof InvalidIssueUrlError ? err.message : 'Invalid GitHub issue URL.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }

  const cached = globalEndpointGuard.getCachedResult(target.canonicalUrl);
  if (cached) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const ev of cached.trace) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'trace', event: ev })}\n`));
        }
        controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'result', result: cached, cached: true })}\n`));
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const github = new GitHubClient({ timeoutMs: 8000 });
  let issue;
  try {
    issue = await github.fetchIssue(target.owner, target.repo, target.issueNumber);
  } catch (err) {
    if (err instanceof GitHubApiError) {
      const status = err.status === 404 ? 404 : err.status === 403 ? 429 : 502;
      return NextResponse.json({ error: err.message }, { status });
    }
    return NextResponse.json({ error: 'Failed to fetch GitHub issue.' }, { status: 502 });
  }

  if (issue.isPullRequest) {
    return NextResponse.json(
      { error: 'URL points to a Pull Request, not a GitHub Issue.' },
      { status: 400 },
    );
  }

  // Parallel independent GitHub fetches (comments, templates, search candidates)
  const [commentsRes, templatesRes, searchRes] = await Promise.allSettled([
    github.fetchIssueComments(target.owner, target.repo, target.issueNumber, 20),
    fetchIssueTemplates(github, target.owner, target.repo),
    github.searchRepoIssues(target.owner, target.repo, issue.title, 15),
  ]);

  const comments = commentsRes.status === 'fulfilled' ? commentsRes.value : [];
  const templates = templatesRes.status === 'fulfilled' ? templatesRes.value : [];
  const searchCandidates = searchRes.status === 'fulfilled' ? searchRes.value : [];

  const pool: TriagePoolCandidate[] = searchCandidates
    .filter((c) => c.number !== issue.number)
    .map((c) => ({
      number: c.number,
      title: c.title,
      body: c.body,
      createdAt: c.createdAt,
      htmlUrl: c.htmlUrl,
    }));

  const capCheck = globalEndpointGuard.canUseLlm();
  const useLlm = sharedGeminiClient.isConfigured() && capCheck.allowed;
  const capReason = !sharedGeminiClient.isConfigured()
    ? 'LLM unavailable: baseline mode (GEMINI_API_KEY not configured)'
    : !capCheck.allowed
      ? `LLM unavailable: baseline mode (daily app cap ${capCheck.used}/${capCheck.cap} reached)`
      : undefined;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (payload: unknown) => {
        controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
      };

      try {
        const result = await runTriageOrchestrator({
          owner: target.owner,
          repo: target.repo,
          issueUrl: target.canonicalUrl,
          issue: {
            number: issue.number,
            title: issue.title,
            body: issue.body,
            createdAt: issue.createdAt,
            htmlUrl: issue.htmlUrl,
            comments,
          },
          templates,
          pool,
          llm: useLlm ? sharedGeminiClient : null,
          onTrace: (event: TraceEvent) => send({ type: 'trace', event }),
        });

        if (capReason && !result.fallbackReason) {
          result.fallbackReason = capReason;
        }

        const llmCallsUsed = result.trace.filter(
          (t) =>
            (t.agent === 'classifier' || t.agent === 'duplicate-finder' || t.agent === 'drafter') &&
            t.tokensUsed &&
            t.tokensUsed > 0,
        ).length;
        if (llmCallsUsed > 0) {
          globalEndpointGuard.recordLlmCalls(llmCallsUsed);
        }

        globalEndpointGuard.setCachedResult(target.canonicalUrl, result);
        send({ type: 'result', result, cached: false });
      } catch (err) {
        send({
          type: 'error',
          error: err instanceof Error ? err.message : 'Unexpected orchestrator error.',
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
