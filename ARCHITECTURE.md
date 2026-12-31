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

## 4. Measured Evaluation Summary

<!-- EVAL_RESULTS_START -->
- **Pool & Split Summary**: 3673 issues (2014-07-15 to 2026-11-07); per-query candidates: min=2149, median=3389, max=3673; chance R@1=0.029%, R@3=0.088%; splits: 39 dev / 79 test
- **Test-Split Lock (`data/test-run.lock`)**: `188728b2511cdcf7e6a77eb1e1c6daaf7fffd71024efcd7516ab1eff8443aa5f` (frozenAt: `2026-12-30T22:07:11.135Z`, firstTestCallAt: `2026-12-30T22:07:11.351Z`, forcedRerun: `true`)
- **Force-Rerun Disclosure**: `data/test-run.lock` records `forcedRerun: true` (the test run was resumed/re-invoked under `--force-rerun`, and `data/eval-results-test.json` is currently missing (`n = 0`)).
- **Classification Accuracy**: `classification not evaluated` (repo labels are not stored as ground truth).
- **Run Counts**: Dev (39/39 LLM-completed, 0 fallback) | Test (missing (`n = 0` finalized in `data/eval-results-test.json`; test split not completed))

| Split | System | Recall@1 (95% Wilson CI) | Recall@3 (95% Wilson CI) | K=50 Ceiling | Latency p50 / p95 | Tokens/Run p50 / p95 | Verifier Rejection |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Dev** (n=39) | BM25 Baseline (no LLM) | 6/39 (15.4%, [7.2%, 29.7%]) | 7/39 (17.9%, [9.0%, 32.7%]) | 18/39 (46.2%, [31.6%, 61.4%]) | 22.38 / 34.2 ms | 0 | — |
| **Dev** (n=39) | TriageProof (LLM-completed) | 10/39 (25.6%, [14.6%, 41.1%]) | 14/39 (35.9%, [22.7%, 51.6%]) | 18/39 (46.2%, [31.6%, 61.4%]) | 16265 / 34712 ms | 6416 / 7907 | 0/39 (0.0%) |
| **Dev** | Fallback Queries (0) | — | — | — | — | 0 | — |
| **Test** | TriageProof (LLM-completed) | `missing (n=0)` | `missing (n=0)` | — | — | — | — |

### Limits & Failure Cases
- **Small Sample Size**: Dev split has `n = 39` queries (wide Wilson 95% CIs); test split results are missing (`n = 0` in `data/eval-results-test.json`).
- **Noisy Labels**: Issue type classification accuracy is not evaluated because historical GitHub labels are noisy and not stored as ground truth.
- **Free-Tier Quota**: Gemini `gemini-3.5-flash-lite` free tier (`15 RPM`, `250K TPM`, `500 RPD`) caps daily evaluation throughput (peak observed dev TPM: `27883`).
- **Verifier Rejections on Dev**: The deterministic verifier rejected `0/39` claims on the `dev` split; rejection of hallucinated issue numbers and misquotes is demonstrated in automated unit tests and the synthetic Verifier Demo.

#### Sample Dev Misses (from `data/eval-results-dev.json`)
- Query `#51449`: expected `#47204`, got top-3 `[#50953, #43076, #43135]`
- Query `#62100`: expected `#12936`, got top-3 `[#60944, #61214, #57260]`
- Query `#61361`: expected `#47150`, got top-3 `[#43208, #57387, #60914]`
- Query `#61701`: expected `#31404`, got top-3 `[#47971, #52549, #61126]`
- Query `#63655`: expected `#38663`, got top-3 `[#48136, #57272, #47826]`
<!-- EVAL_RESULTS_END -->

## 5. Scaling Plan & Future Work

- **Current**: Single-instance in-memory per-IP rate limiter, 10-minute run cache, and daily LLM call cap (`400`), backed by circuit breaker + baseline fallback.
- **Future Work** *(not built)*:
  - Shared Redis/Upstash store for cross-instance rate limiting, daily quota accounting, and persistent run caching.
  - Pre-indexed vector/BM25 embeddings per repository for sub-second retrieval over >50k issues.
  - GitHub App webhook integration for automated read-only triage comments in maintainer review queues.
