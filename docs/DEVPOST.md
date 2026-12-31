# Devpost Submission — TriageProof

## Overview & Inspiration
Open-source maintainers spend hours triaging duplicate and incomplete issues, while generic AI bots often hallucinate issue numbers, misquote comments, or auto-post noisy replies. **TriageProof** is a read-only multi-agent GitHub issue triage console (`https://triageproof.vercel.app`) that **never posts anything to GitHub** and **deterministically verifies every cited issue number, quote, and link** before a maintainer sees it.

## How It Works
Given a public `github.com` issue URL, TriageProof streams a live execution trace (NDJSON) on the left and structured triage + verified evidence on the right:
1. **Security Guard (Deterministic)**: Enforces SSRF protection (`github.com` -> `api.github.com` only) and scans untrusted issue text/comments for prompt-injection attempts.
2. **Planner (Deterministic)**: Allocates tool/LLM steps within per-run step (`10`), token (`20,000`), and time (`55,000` ms within Vercel's `60` s `maxDuration`) budgets.
3. **Parallel Independent Stage**:
   - **Template Checker (Deterministic)**: Compares the issue body against `.github/ISSUE_TEMPLATE/*.yml` & `*.md`.
   - **BM25 Retriever (Deterministic)**: Pure-TypeScript BM25 retrieves the top `K = 50` candidates.
   - **Classifier (`gemini-3.5-flash-lite` + rule fallback)**: Classifies `bug`, `feature`, `question`, or `other`.
4. **Duplicate Re-ranker (`gemini-3.5-flash-lite` + BM25 fallback)**: Re-ranks the top `50` BM25 candidates.
5. **Drafter (`gemini-3.5-flash-lite` + baseline draft) + Deterministic Verifier**: Checks in code that every cited `#N` exists in the retrieved pool/query, every quote is a normalized substring of the cited issue, and all inline links are real—triggering up to 1 bounded retry or flagging `[unverified]` claims.

## How It's Built
- **Hand-written TypeScript Orchestrator** (`src/orchestrator/runner.ts`) with typed `TriageContext`, `TraceEvent[]` streaming, and JSON export.
- **Reliability**: Transient `5xx` and network errors (`fetch failed`, `ECONNRESET`, `ETIMEDOUT`) retry up to 3 times (`2s`, `6s`, `15s` + jitter); `429` quota errors never retry in a loop; a circuit breaker (`5` consecutive failures -> `60s` cooldown) and per-instance IP/daily caps route cleanly to `"LLM unavailable: baseline mode"` (BM25 + rules).
- **Automated Tests**: `39` Vitest tests covering SSRF guards, prompt injection, leakage checks, retry/circuit-breaker fault injection, and deterministic verification.

## Challenges
- Preventing temporal and label leakage in historical duplicate benchmarks (solved via stratified date-bucket sampling across `3,673` `microsoft/TypeScript` issues, stripping closing pointer comments/cross-references, and restricting each query's candidate pool strictly to issues created before the query).
- Fitting within Gemini `gemini-3.5-flash-lite` free-tier limits (`15 RPM`, `250K TPM`, `500 RPD`) using `12 RPM` pacing, `450/day` safety stops, and clean-LLM-only caching.

## Results & Limits (Measured Facts Only)
Evaluated on `microsoft/TypeScript` (`Apache-2.0`, `3,673` stratified pool issues, `2014-07-15` to `2026-11-07`, `0` leakage):
- **Dev split (`n = 39`, `39/39` LLM-completed, `0` fallback)**:
  - **BM25 Baseline**: `Recall@1 = 6/39 (15.4%, 95% CI [7.2%, 29.7%])`, `Recall@3 = 7/39 (17.9%, [9.0%, 32.7%])`, `K = 50` ceiling = `18/39 (46.2%, [31.6%, 61.4%])`, latency `p50 = 22.38 ms` / `p95 = 34.2 ms`.
  - **TriageProof (LLM + Verifier)**: `Recall@1 = 10/39 (25.6%, 95% CI [14.6%, 41.1%])`, `Recall@3 = 14/39 (35.9%, [22.7%, 51.6%])`, latency `p50 = 16,265 ms` / `p95 = 34,712 ms`, tokens/run `p50 = 6,416` / `p95 = 7,907` (peak `27,883` TPM), verifier rejected `0/39 (0.0%)` claims.
- **Test split**: `data/eval-results-test.json` is not finalized (`n = 0` finalized; `data/test-run.lock` records `forcedRerun: true`, `promptConfigHash: 188728b2511cdcf7e6a77eb1e1c6daaf7fffd71024efcd7516ab1eff8443aa5f`) due to free-tier daily quota limits.
- **Limits**: Small dev sample (`n = 39`, wide Wilson CIs), `classification not evaluated` (noisy historical repo labels), `0/39` dev verifier rejections (rejection path verified in unit tests and synthetic Verifier Demo), and per-instance in-memory rate limiting.

## What's Next (Future Work)
- Shared Redis/Upstash rate limiting and caching across serverless instances.
- Completing the full frozen test-split evaluation and adding pre-indexed embeddings for >50k-issue repositories.

## Credits & AI Disclosure
- **Built With**: Next.js, React, TypeScript, Tailwind CSS, Zod, `@google/genai` (`gemini-3.5-flash-lite`), GitHub REST API, Vitest, Vercel.
- **Data**: Public issues from `microsoft/TypeScript` (`Apache-2.0`); handles stripped.
- **AI Assistance Disclosure**: Built with coding and architectural assistance from **Google Antigravity**.
