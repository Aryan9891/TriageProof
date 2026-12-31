# TriageProof

A read-only multi-agent GitHub issue triage console for maintainers. Given a public `github.com` issue URL, TriageProof classifies the issue, retrieves and re-ranks likely duplicates, checks completeness against the repository's `.github/ISSUE_TEMPLATE/*` files, drafts a short maintainer reply, and **deterministically verifies every cited issue number, quote, and link** before surfacing the result. It never posts anything to GitHub.

- **Live URL:** https://triageproof.vercel.app
- **Repository:** `https://github.com/Aryan9891/TriageProof`

---

## Architecture Overview

```mermaid
flowchart LR
  U[Maintainer URL Input] --> G[URL Guard + Rate Limiter]
  G --> GH[GitHub REST Client]
  GH --> S[Prompt-Injection Scanner]
  S --> P[Deterministic Planner]
  P --> T[Template Checker<br/>Deterministic]
  P --> B[BM25 Retriever<br/>Deterministic]
  P --> C[Classifier<br/>LLM + Rule Fallback]
  B --> R[Duplicate Re-ranker<br/>LLM + BM25 Fallback]
  T & C & R --> D[Drafter<br/>LLM + Baseline Draft]
  D --> V[Deterministic Verifier<br/>Code-checked Citations]
  V -->|Failed claims, retries left| D
  V -->|Passed or unverified flagged| OUT[Structured Triage + Trace JSON]
```

## Agents & Tools (Honest Breakdown)

| Component | Type | Responsibility | Fallback |
| :--- | :--- | :--- | :--- |
| **Security Guard** | Deterministic | SSRF URL validation (`github.com` -> `api.github.com` only) + prompt-injection regex scan + `<untrusted_issue_data>` framing | Rejects invalid URLs (400); flags injections (`blocked` in trace) |
| **Planner** | Deterministic | Allocates tool/LLM steps within `maxSteps`, `maxTokens`, and `maxTimeMs` budgets | Switches to baseline-only plan if `budgets.maxSteps < 4` or no LLM |
| **Template Checker** | Deterministic | Parses `.github/ISSUE_TEMPLATE/*.yml` & `*.md` and checks present/missing required sections | Returns empty template note on 404 |
| **Classifier** | LLM-based (`gemini-3.5-flash-lite`) | Classifies issue as `bug`, `feature`, `question`, or `other` with reason | Deterministic regex rule classifier (`classifyIssueByRules`) |
| **Duplicate Finder** | Hybrid (BM25 + LLM Re-ranker) | Stage-1 pure-TS BM25 (`K = 50`) over candidate pool; Stage-2 LLM re-ranker over top 50 | Stage-1 BM25 ranking |
| **Drafter** | LLM-based (`gemini-3.5-flash-lite`) | Writes short maintainer reply with cited `#issueNumber` and verbatim `quotedText` | Deterministic template-based baseline draft |
| **Verifier** | Deterministic | Verifies in code that every cited `#N` exists in the retrieved pool/query, `quotedText` is a normalized substring, and inline links are real | Masks/labels failed claims as `[unverified]` after bounded retry (max 1) |

---

## Reliability & Security Design

- **Timeouts & Budgets**: Per-run budget (`maxSteps = 10`, `maxTokens = 20,000`, `maxTimeMs = 55,000` within Vercel Hobby's `maxDuration = 60` s). Per-call timeouts: Classifier `12s`, Re-ranker `25s`, Drafter `15s`.
- **Retries & Circuit Breaker**: Transient `5xx` (`503`, `500`, `502`, `504`) and transient network/timeout errors (`fetch failed`, `ECONNRESET`, `ETIMEDOUT`, aborted connections) retry up to 3 times (`2s`, `6s`, `15s` + jitter). `429` quota errors never retry in a loop (honor `Retry-After < 30s` once, else stop). Circuit breaker opens after `5` consecutive failures for `60s`.
- **Malformed Output**: Single-pass Zod validation + 1 JSON repair attempt, then safe fallback.
- **Baseline Mode**: When Gemini is unconfigured, over daily cap, or trips the circuit breaker, TriageProof serves BM25 + deterministic rules clearly labelled `"LLM unavailable: baseline mode"`.
- **Endpoint Protection (Best-Effort Per-Instance)**: In-memory per-IP sliding window (`10 req/min` using first `x-forwarded-for`, then `x-real-ip`, else shared `'unknown'` bucket), configurable `DAILY_LLM_CALL_CAP` (default `400`), and 10-minute canonical URL caching. *Note: in-memory limits are per server instance and best-effort; the circuit breaker and baseline fallback provide the hard protection against quota exhaustion.*

---

## Quick Start / How to Test

```bash
git clone https://github.com/Aryan9891/TriageProof.git
cd TriageProof
npm install
npm test
npm run lint
npm run build
npm run dev
```

Set optional server-side environment variables in `.env.local` (never commit `.env*`):
- `GEMINI_API_KEY` — Google Gemini API key (if omitted, runs in `"LLM unavailable: baseline mode"`)
- `GITHUB_TOKEN` — optional read-only token with no scopes (increases GitHub API limit from 60 to 5,000 req/hr)
- `DAILY_LLM_CALL_CAP` — optional app-level daily LLM call cap (default `400`)

### Evaluation Commands
```bash
# 1. Fetch stratified snapshot (requires GITHUB_TOKEN in env)
npx tsx src/eval/fetch-snapshot.ts

# 2. Run BM25 baseline Recall@K sweep on dev (no LLM calls)
npx tsx src/eval/eval-baseline-dev.ts

# 3. Run paced LLM evaluation (requires GEMINI_API_KEY in env)
npx tsx src/eval/run-eval.ts --split dev
npx tsx src/eval/run-eval.ts --split test

# 4. Regenerate README.md and ARCHITECTURE.md tables from JSON
npx tsx src/eval/render-docs.ts
```

---

## Evaluation (`microsoft/TypeScript`, Apache-2.0)

> *Generated programmatically from `data/splits.json`, `data/test-run.lock`, `data/eval-results-dev.json`, and `data/eval-results-test.json` via `npx tsx src/eval/render-docs.ts`.*

- **Dataset**: Stratified snapshot from `microsoft/TypeScript` (`Apache-2.0`), handles stripped, closing duplicate-pointer comments and cross-references removed, per-query candidate pool restricted strictly to issues created before the query (`>= 1,000` older distractors). Raw issue text belongs to its GitHub authors and is accessed via the official GitHub REST API (not committed to git).

<!-- EVAL_RESULTS_START -->
- **Pool & Split Summary**: 3673 issues (2014-07-15 to 2026-11-07); per-query candidates: min=2149, median=3389, max=3673; chance R@1=0.029%, R@3=0.088%; splits: 39 dev / 79 test
- **Test-Split Lock (`data/test-run.lock`)**: `188728b2511cdcf7e6a77eb1e1c6daaf7fffd71024efcd7516ab1eff8443aa5f` (frozenAt: `2026-12-30T22:07:11.135Z`, firstTestCallAt: `2026-12-30T22:07:11.351Z`, forcedRerun: `true`)
- **Freeze & Resume Disclosure**: Prompts, `K = 50`, thresholds, and agent/orchestrator code are unchanged since freeze commit `739949c` (`git diff --stat 739949c..HEAD -- src/agents src/orchestrator` is empty). `data/test-run.lock` was rewritten when the forced run began (`forcedRerun: true`), so its timestamps reflect the resumed run rather than the original freeze time. The test split was run once and resumed across the daily Gemini quota reset.
- **Classification Accuracy**: `classification not evaluated` (repo labels are not stored as ground truth).
- **Run Counts**: Dev (39/39 LLM-completed, 0 fallback) | Test (79/79 LLM-completed, 0 fallback)

| Split | System | Recall@1 (95% Wilson CI) | Recall@3 (95% Wilson CI) | K=50 Ceiling | Latency p50 / p95 | Tokens/Run p50 / p95 | Verifier Rejection |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Dev** (n=39) | BM25 Baseline (no LLM) | 6/39 (15.4%, [7.2%, 29.7%]) | 7/39 (17.9%, [9.0%, 32.7%]) | 18/39 (46.2%, [31.6%, 61.4%]) | 16.89 / 29.31 ms | 0 | — |
| **Dev** (n=39) | TriageProof (LLM-completed) | 10/39 (25.6%, [14.6%, 41.1%]) | 14/39 (35.9%, [22.7%, 51.6%]) | 18/39 (46.2%, [31.6%, 61.4%]) | 16265 / 34712 ms | 6416 / 7907 | 0/39 (0.0%) |
| **Test** (n=79) | BM25 Baseline (no LLM) | 8/79 (10.1%, [5.2%, 18.7%]) | 12/79 (15.2%, [8.9%, 24.7%]) | 30/79 (38.0%, [28.1%, 49.0%]) | 14.1 / 26.67 ms | 0 | — |
| **Test** (n=79) | TriageProof (LLM-completed) | 21/79 (26.6%, [18.1%, 37.2%]) | 24/79 (30.4%, [21.3%, 41.2%]) | 30/79 (38.0%, [28.1%, 49.0%]) | 16148 / 28665 ms | 6380 / 7942 | 3/87 (3.5%) |
| **Test** | Fallback Queries (0) | — | — | — | — | 0 | — |

- **Interval Comparison (Test Split)**: Wilson 95% CIs between BM25 and TriageProof **overlap** on Recall@1 and **overlap** on Recall@3.

### Paired Comparison vs BM25 (Exact McNemar Test, Both Samples Are Small)
| Split & Metric | Both Hit | Only TriageProof Hit | Only BM25 Hit | Neither Hit | Exact McNemar p-value |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **Dev Recall@1** (n=39) | 5 | 5 | 1 | 28 | `0.2188` |
| **Dev Recall@3** (n=39) | 7 | 7 | 0 | 25 | `0.0156` |
| **Test Recall@1** (n=79) | 8 | 13 | 0 | 58 | `0.0002` |
| **Test Recall@3** (n=79) | 12 | 12 | 0 | 55 | `0.0005` |

### Limits & Failure Cases
- **Small Sample Sizes**: Both `n = 39` (dev) and `n = 79` (test) are small samples, yielding wide Wilson 95% intervals.
- **Noisy Labels**: Issue type classification accuracy is not evaluated because historical GitHub labels are noisy and not stored as ground truth.
- **Free-Tier Quota**: Gemini `gemini-3.5-flash-lite` free tier (`15 RPM`, `250K TPM`, `500 RPD`) required resuming the test split across daily quota resets (peak observed TPM: `27883` dev, `29275` test).
- **Verifier Trace Activity**: On dev (39 queries): `39` final claim checks, `0` claims rejected, `0` queries with a rejection, `0` redrafts. On test (79 queries): `87` final claim checks, `3` claims still rejected after retry, `7` queries with at least one rejection, and `7` redrafts followed.

#### Sample Test Misses (from `data/eval-results-test.json`)
- Query `#62014`: expected `#56738`, got top-3 `[#52626, #61255, #37601]`
- Query `#62057`: expected `#46709`, got top-3 `[#61125, #37486, #57258]`
- Query `#61425`: expected `#32082`, got top-3 `[#61164, #61080, #57367]`
- Query `#63332`: expected `#17473`, got top-3 `[#63032, #37396, #60922]`
- Query `#62962`: expected `#25376`, got top-3 `[#61085, #43140, #30608]`
<!-- EVAL_RESULTS_END -->

---

## Credits & Disclosures

- **Libraries**: Next.js, React, TypeScript, Tailwind CSS, Zod, `@google/genai`, Vitest, ESLint, Prettier.
- **Model**: Google Gemini (`gemini-3.5-flash-lite`) via `@google/genai` (server-side only).
- **Data**: Public issue metadata and excerpts from `microsoft/TypeScript` (`Apache-2.0`) via GitHub REST API; issue text belongs to its respective authors and handles are stripped.
- **AI Assistance Disclosure**: Built with coding and architectural assistance from **Google Antigravity**.
