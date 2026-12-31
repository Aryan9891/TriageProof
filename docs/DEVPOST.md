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
  - **BM25 Baseline**: `Recall@1 = 6/39 (15.4%, [7.2%, 29.7%])`, `Recall@3 = 7/39 (17.9%, [9.0%, 32.7%])`, `K=50` ceiling = `18/39 (46.2%, [31.6%, 61.4%])`, latency `p50/p95 = 15.33 / 26.57 ms`.
  - **TriageProof (LLM + Verifier)**: `Recall@1 = 10/39 (25.6%, [14.6%, 41.1%])`, `Recall@3 = 14/39 (35.9%, [22.7%, 51.6%])`, latency `p50/p95 = 16,265 / 34,712 ms`, tokens/run `p50/p95 = 6,416 / 7,907`, verifier rejected `0/39 (0.0%)`.
- **Test split (`n = 79`, `79/79` LLM-completed, `0` fallback)**:
  - **BM25 Baseline**: `Recall@1 = 8/79 (10.1%, [5.2%, 18.7%])`, `Recall@3 = 12/79 (15.2%, [8.9%, 24.7%])`, `K=50` ceiling = `30/79 (38.0%, [28.1%, 49.0%])`, latency `p50/p95 = 13.55 / 24.15 ms`.
  - **TriageProof (LLM + Verifier)**: `Recall@1 = 21/79 (26.6%, [18.1%, 37.2%])`, `Recall@3 = 24/79 (30.4%, [21.3%, 41.2%])`, latency `p50/p95 = 16,148 / 28,665 ms`, tokens/run `p50/p95 = 6,380 / 7,942` (peak `29,275` TPM).
  - **Verifier Trace Activity (Test)**: `87` final claim checks, `3` claims still rejected after retry (`3.5%`), `7` queries with at least one rejection, and `7` redrafts followed.
  - **Paired Comparison vs BM25 (Exact McNemar Test, Both Samples Are Small)**: On test (`n = 79`), Recall@1 had `13` only-TriageProof vs `0` only-BM25 (`p = 0.0002`), and Recall@3 had `12` only-TriageProof vs `0` only-BM25 (`p = 0.0005`), though marginal Wilson 95% intervals overlap. On dev (`n = 39`), Recall@1 had `5` vs `1` (`p = 0.2188`) and Recall@3 had `7` vs `0` (`p = 0.0156`).
- **Freeze & Resume Disclosure**: Prompts, `K = 50`, thresholds, and agent/orchestrator code are unchanged since freeze commit `739949c` (`git diff --stat 739949c..HEAD -- src/agents src/orchestrator` is empty). `data/test-run.lock` was rewritten when the forced run began (`forcedRerun: true`), so its timestamps reflect the resumed run; the test split was run once and resumed across the daily quota reset.
- **Limits**: Small sample sizes (`n = 39` dev, `n = 79` test) with wide Wilson intervals, `classification not evaluated` (noisy historical repo labels), free-tier quota limits, and per-instance in-memory rate limiting.

## What's Next (Future Work)
- Shared Redis/Upstash rate limiting and caching across serverless instances.
- Pre-indexed vector/BM25 embeddings for repositories with >50k issues.

## Credits & AI Disclosure
- **Built With**: Next.js, React, TypeScript, Tailwind CSS, Zod, `@google/genai` (`gemini-3.5-flash-lite`), GitHub REST API, Vitest, Vercel.
- **Data**: Public issues from `microsoft/TypeScript` (`Apache-2.0`); handles stripped.
- **AI Assistance Disclosure**: Built with coding and architectural assistance from **Google Antigravity**.
