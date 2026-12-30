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

## Quick Start

```bash
git clone https://github.com/Aryan9891/TriageProof.git
cd TriageProof
npm install
npm test
npm run dev
```

Set optional server-side environment variables in `.env.local` (never commit `.env*`):
- `GEMINI_API_KEY` — Google Gemini API key (if omitted, runs in baseline mode)
- `GITHUB_TOKEN` — optional read-only token with no scopes (increases GitHub API limit from 60 to 5,000 req/hr)
- `DAILY_LLM_CALL_CAP` — optional app-level daily LLM call cap (default `400`)

---

## Evaluation (`microsoft/TypeScript`, Apache-2.0)

> *Evaluation numbers will be populated after the paced `dev` and frozen `test` runs complete.*

- **Dataset**: Stratified snapshot from `microsoft/TypeScript` (`Apache-2.0`), handles stripped, closing duplicate-pointer comments and cross-references removed, per-query candidate pool restricted strictly to issues created before the query (`>= 1,000` older distractors). Raw issue text belongs to its GitHub authors and is accessed via the official GitHub REST API (not committed to git).
- **Test-Split Freeze**: `data/test-run.lock` records the SHA-256 `promptConfigHash` (`<TBD>`) and timestamp on the first `--split test` run.
- **Classification Accuracy**: `classification not evaluated` (repo labels are not stored as ground truth).

| System | Dev Recall@1 | Dev Recall@3 | Test Recall@1 | Test Recall@3 | p50 / p95 Latency | Tokens/Run (p50/p95) | Verifier Rejection Rate |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **BM25 + Rules Baseline** | `<TBD>` | `<TBD>` | `<TBD>` | `<TBD>` | `<TBD>` | `0` | `<TBD>` |
| **TriageProof (LLM + Verifier)** | `<TBD>` | `<TBD>` | `<TBD>` | `<TBD>` | `<TBD>` | `<TBD>` | `<TBD>` |

### Failure Cases & Limitations
- `<TBD after eval runs>`

---

## Credits & Disclosures

- **Libraries**: Next.js, React, TypeScript, Tailwind CSS, Zod, `@google/genai`, Vitest, ESLint, Prettier.
- **Model**: Google Gemini (`gemini-3.5-flash-lite`) via `@google/genai` (server-side only).
- **Data**: Public issue metadata and excerpts from `microsoft/TypeScript` (`Apache-2.0`) via GitHub REST API; issue text belongs to its respective authors and handles are stripped.
- **AI Assistance Disclosure**: Built with coding and architectural assistance from **Google Antigravity**.
