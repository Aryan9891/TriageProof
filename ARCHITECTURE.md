# TriageProof Architecture

## 1. System Design

TriageProof is a stateless Next.js App Router application deployed on Vercel (`maxDuration = 60` s, well within Vercel Hobby's 300s Fluid Compute limit). All LLM calls and GitHub API calls run server-side inside `POST /api/triage`, which streams NDJSON `TraceEvent` updates to the browser as each step completes.

```mermaid
sequenceDiagram
  participant UI as Maintainer Console
  participant API as /api/triage (Next.js)
  participant GH as api.github.com
  participant ORC as Typed Orchestrator
  participant GEM as Gemini 3.5 Flash-Lite
  participant VER as Deterministic Verifier

  UI->>API: POST { url }
  API->>API: URL Guard + IP Rate Limit + Cache Check
  API->>GH: Fetch issue, comments, templates, search (parallel)
  API->>ORC: runTriageOrchestrator(ctx)
  ORC->>ORC: Prompt-Injection Scan + Deterministic Planner
  par Independent Stage
    ORC->>ORC: Template Checker (deterministic)
    ORC->>ORC: BM25 Retrieval (K=50)
    ORC->>GEM: Classifier (12s timeout)
  end
  ORC->>GEM: Duplicate Re-ranker over top 50 (25s timeout)
  ORC->>GEM: Drafter with cited claims (15s timeout)
  ORC->>VER: Verify issue numbers, quotes, and URLs
  opt Unverified claims & retries left
    VER-->>ORC: Feedback
    ORC->>GEM: Re-draft (bounded max 1 retry)
    ORC->>VER: Re-verify
  end
  ORC-->>API: TriageResult + TraceEvent[]
  API-->>UI: NDJSON stream + JSON export
```

## 2. Model & Tool Integrations

- **Gemini SDK (`@google/genai`)**: Server-side only (`src/llm/client.ts`), using `gemini-3.5-flash-lite` with `responseMimeType: 'application/json'` and `temperature: 0.1`. Every response is parsed and validated against Zod schemas (`src/types/schemas.ts`).
- **GitHub REST API (`src/github/client.ts`)**: Read-only `GET` requests strictly to `https://api.github.com` (enforced by `assertSafeGitHubApiUrl`). Supports optional `GITHUB_TOKEN` (no scopes). Never writes or posts to GitHub.
- **BM25 Retriever (`src/retrieval/bm25.ts`)**: Pure TypeScript BM25 (`k1 = 1.5`, `b = 0.75`, 2× title weight) used both as stage-1 retrieval (`K = 50`) and as the offline/quota-exhausted baseline.

## 3. Error & Edge-Case Handling

- **SSRF Protection**: `parseGitHubIssueUrl` accepts only `https://github.com/<owner>/<repo>/issues/<number>` (rejecting custom ports, credentials, localhost/private IPs, PRs, and non-GitHub hosts).
- **Prompt Injection**: `scanForPromptInjection` flags injection patterns in untrusted issue text/comments, and `frameUntrustedIssueData` wraps all issue fields in `<untrusted_issue_data>` delimiters.
- **Transient 5xx vs 429 Quota**: `503`/5xx errors retry up to 3 times (`2s`, `6s`, `15s` + jitter). `429` errors never retry in a loop (honor `Retry-After < 30s` once, else fail immediately). After 5 consecutive failures, the circuit breaker opens for 60s and routes to `"LLM unavailable: baseline mode"`.
- **Malformed JSON**: Stripped of markdown fences, repaired once via a repair prompt, then safely falls back to baseline mode.
- **Hallucinated Citations**: `verifyDraftDeterministically` checks in code that every cited `#N` exists in the retrieved pool/query and every `quotedText` is a normalized substring of the cited issue; unverified inline links are masked as `[unverified: #N]`.

## 4. Scaling Plan & Future Work

- **Current**: Single-instance in-memory per-IP rate limiter, 10-minute run cache, and daily LLM call cap (`400`), backed by circuit breaker + baseline fallback.
- **Future Work** *(not built)*:
  - Shared Redis/Upstash store for cross-instance rate limiting, daily quota accounting, and persistent run caching.
  - Pre-indexed vector/BM25 embeddings per repository for sub-second retrieval over >50k issues.
  - GitHub App webhook integration for automated read-only triage comments in maintainer review queues.
