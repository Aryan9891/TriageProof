# TriageProof — 3-Minute Demo Video Script (180s)

> **Recording Rules**:
> - Record the live deployed site (`https://triageproof.vercel.app`) end-to-end.
> - Burned-in captions in a bottom strip that covers no UI content.
> - Voice: Gemini TTS `"Puck"`, one request per line, only the spoken words, transcribed and compared against text; no retry loop (if limit hit, ship captions-only).
> - Replace `<TBD: ...>` only with real measured numbers from `data/eval-results-dev.json` and `data/eval-results-test.json`.

---

## Segment 1: Problem & Live End-to-End Run (0:00 – 1:05)
- **Visual**: Open `https://triageproof.vercel.app` in a private browser window. Paste a real `microsoft/TypeScript` issue URL and click **Run Triage**. Show the live NDJSON trace streaming on the left and the structured triage result + verified evidence links on the right. Click **Export Trace JSON**.
- **Line 1 (0:00–0:15)**: Open-source maintainers spend hours triaging duplicate and incomplete issues, while generic AI bots often hallucinate issue numbers or auto-post noisy replies.
- **Line 2 (0:15–0:32)**: TriageProof is a read-only maintainer console built with a hand-written TypeScript orchestrator and Gemini 3.5 Flash-Lite. It never posts anything to GitHub.
- **Line 3 (0:32–0:50)**: As the issue runs, the left pane streams every step in real time: prompt-injection scan, deterministic planner, template check, BM25 retrieval, LLM re-ranking, drafting, and code-level verification.
- **Line 4 (0:50–1:05)**: On the right, every claim in the draft reply links directly to a retrieved issue and a verbatim quote, and the full trace exports as JSON.

## Segment 2: Verifier Rejection & Failure-Injection Fallback (1:05 – 2:00)
- **Visual**: Click **Verifier Demo (Synthetic Faults)** to show the deterministic Verifier rejecting unsupported `#999999` and a misquoted claim. Then show `"LLM unavailable: baseline mode"` (e.g., saved/live baseline run or test suite output).
- **Line 5 (1:05–1:25)**: What happens when a model hallucinates? Here, in our clearly labelled synthetic verifier demo, the deterministic verifier catches an invented issue number and a misquote, masks the bad link, and flags both as unverified.
- **Line 6 (1:25–1:45)**: When Gemini hits a 429 quota limit, times out, or exhausts three transient retries, the circuit breaker trips cleanly into baseline mode using BM25 retrieval and deterministic rules, so the console never crashes.
- **Line 7 (1:45–2:00)**: All thirty-nine automated Vitest tests verify these fault-injection paths, SSRF URL rules, and prompt-injection guards.

## Segment 3: Leakage-Free Evaluation & Closing (2:00 – 3:00)
- **Visual**: Show `README.md` evaluation table + `data/test-run.lock` + `ARCHITECTURE.md` Mermaid diagram.
- **Line 8 (2:00–2:22)**: We evaluated TriageProof on a stratified, leakage-checked snapshot of three thousand six hundred seventy-three issues from Microsoft TypeScript, ensuring every candidate issue was created strictly before the query.
- **Line 9 (2:22–2:42)**: On the frozen test split, TriageProof achieved `<TBD: test Recall@1>` Recall at 1 and `<TBD: test Recall@3>` Recall at 3, with p50 latency of `<TBD: p50 ms>` and a verifier rejection rate of `<TBD: rejection %>`.
- **Line 10 (2:42–3:00)**: TriageProof is live at triageproof dot vercel dot app, and all code, tests, and evaluation scripts are open source on GitHub. Thanks for watching.
