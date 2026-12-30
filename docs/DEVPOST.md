# Devpost Submission — TriageProof

## Tagline
A read-only multi-agent GitHub issue triage console that verifies every cited issue, quote, and link before a maintainer sees it.

## Inspiration
Open-source maintainers spend hours triaging duplicate and incomplete issues, while generic AI bots frequently hallucinate issue numbers, misquote comments, or auto-post noisy replies. TriageProof takes the opposite approach: it **never posts anything to GitHub** and enforces **deterministic code-level verification** on every claim in a draft reply.

## What It Does
Given a public `github.com` issue URL, TriageProof streams a live execution trace while running a typed multi-agent pipeline:
1. **Security Guard (Deterministic)**: Validates the URL against an SSRF allowlist (`github.com` -> `api.github.com` only) and scans untrusted issue text for prompt-injection attempts.
2. **Planner (Deterministic)**: Allocates steps within per-run step, token, and time budgets (`55s` within Vercel's `60s` `maxDuration`).
3. **Template Checker (Deterministic)** & **BM25 Retriever (Deterministic)** & **Classifier (`gemini-3.5-flash-lite` + rule fallback)**: Run in parallel.
4. **Duplicate Re-ranker (`gemini-3.5-flash-lite`)**: Re-ranks the top `K = 50` BM25 candidates.
5. **Drafter (`gemini-3.5-flash-lite`) + Deterministic Verifier**: Drafts a short maintainer reply with inline citations; the Verifier checks in code that every cited `#N` exists in the retrieved pool, every quote is a normalized substring of the cited issue, and all links are real—triggering a bounded retry or flagging `[unverified]` claims.

## How We Built It
- **Hand-written TypeScript Orchestrator** (`src/orchestrator/runner.ts`) with typed `TriageContext` and `TraceEvent[]` streaming over NDJSON (`POST /api/triage`).
- **Gemini `gemini-3.5-flash-lite`** via `@google/genai` with Zod structured output, single-pass JSON repair, transient `5xx`/network retries (`2s`/`6s`/`15s` + jitter), no `429` retry loop, and a circuit breaker (`5` consecutive failures -> `60s` cooldown) that routes to `"LLM unavailable: baseline mode"`.
- **Leakage-Free Evaluation** on `microsoft/TypeScript` (`Apache-2.0`), `<TBD: dev/test counts, Recall@1/@3 with Wilson 95% CIs, p50/p95 latency, tokens/run, and verifier rejection rate>`.

## Challenges We Ran Into
- Preventing temporal and label leakage in historical duplicate benchmarks (solved via stratified date-bucket sampling, stripping closing pointer comments/cross-references, and restricting each query's candidate pool to issues created strictly before the query).
- Handling transient `503` and network errors under free-tier rate limits (`15 RPM`, `250K TPM`, `500 RPD`) without retry loops.

## Accomplishments That We're Proud Of
- `<TBD: final measured test-split Recall@1/@3 vs BM25 baseline and verifier rejection rate>`.
- `39` automated Vitest tests covering SSRF guards, prompt injection, leakage checks, retry/circuit-breaker fault injection, and deterministic claim verification.

## What We Learned
- Deterministic verification + bounded retries catch fabricated citations cheaply, while a pure-TypeScript BM25 + rules fallback keeps the console useful even when LLM quota is exhausted.

## What's Next (Future Work)
- Shared Redis/Upstash rate limiting and caching across serverless instances.
- Pre-indexed vector/BM25 embeddings for repositories with >50k issues.

## Built With
Next.js, React, TypeScript, Tailwind CSS, Zod, `@google/genai` (`gemini-3.5-flash-lite`), GitHub REST API, Vitest, Vercel.
