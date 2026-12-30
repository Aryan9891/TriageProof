'use client';

import { useEffect, useState } from 'react';
import type { TraceEvent, TraceStatus, TriageResult } from '@/types/triage';

function statusBadgeClass(status: TraceStatus | 'verified' | 'unverified'): string {
  switch (status) {
    case 'ok':
    case 'verified':
      return 'border-emerald-700 bg-emerald-50 text-emerald-800';
    case 'retry':
    case 'fallback':
      return 'border-amber-700 bg-amber-50 text-amber-900';
    case 'blocked':
    case 'error':
    case 'unverified':
      return 'border-red-700 bg-red-50 text-red-800';
  }
}

export default function MaintainerConsolePage() {
  const [urlInput, setUrlInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [liveTrace, setLiveTrace] = useState<TraceEvent[]>([]);
  const [result, setResult] = useState<TriageResult | null>(null);
  const [examples, setExamples] = useState<TriageResult[]>([]);
  const [copiedReply, setCopiedReply] = useState(false);

  useEffect(() => {
    fetch('/api/examples')
      .then((r) => (r.ok ? r.json() : { examples: [] }))
      .then((data: { examples?: TriageResult[] }) => {
        if (Array.isArray(data.examples)) setExamples(data.examples);
      })
      .catch(() => {});
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) {
      setErrorMsg('Enter a public https://github.com/<owner>/<repo>/issues/<number> URL.');
      return;
    }

    setLoading(true);
    setErrorMsg(null);
    setLiveTrace([]);
    setResult(null);
    setCopiedReply(false);

    try {
      const res = await fetch('/api/triage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });

      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        setErrorMsg(errData.error ?? `Request failed with HTTP ${res.status}.`);
        setLoading(false);
        return;
      }

      if (!res.body) {
        setErrorMsg('Empty response stream.');
        setLoading(false);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as
            | { type: 'trace'; event: TraceEvent }
            | { type: 'result'; result: TriageResult }
            | { type: 'error'; error: string };

          if (msg.type === 'trace') {
            setLiveTrace((prev) => [...prev, msg.event]);
          } else if (msg.type === 'result') {
            setResult(msg.result);
            setLiveTrace(msg.result.trace);
          } else if (msg.type === 'error') {
            setErrorMsg(msg.error);
          }
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setLoading(false);
    }
  }

  function handleExportJson() {
    if (!result) return;
    const blob = new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = `triage-${result.owner}-${result.repo}-${result.issueNumber}.json`;
    a.click();
    URL.revokeObjectURL(href);
  }

  async function handleCopyReply() {
    if (!result) return;
    await navigator.clipboard.writeText(result.draftReply);
    setCopiedReply(true);
    setTimeout(() => setCopiedReply(false), 2000);
  }

  async function handleRunVerifierDemo() {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/verifier-demo');
      if (!res.ok) {
        setErrorMsg(`Verifier demo failed with HTTP ${res.status}.`);
        return;
      }
      const data = (await res.json()) as { demo: TriageResult };
      setUrlInput(data.demo.issueUrl);
      setResult(data.demo);
      setLiveTrace(data.demo.trace);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load verifier demo.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto max-w-7xl px-3 py-4 sm:px-6">
      <header className="mb-4 border-b border-zinc-300 pb-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-zinc-950">
              TriageProof
            </h1>
            <p className="text-xs text-zinc-600">
              Read-only maintainer triage console. Never posts to GitHub. Every claim is verified against retrieved issues.
            </p>
          </div>
          {result && (
            <button
              type="button"
              onClick={handleExportJson}
              className="border border-zinc-400 bg-white px-2.5 py-1 text-xs font-medium text-zinc-900 hover:bg-zinc-100 focus:outline-2 focus:outline-zinc-900"
            >
              Export Trace JSON
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit} className="mt-3 flex flex-col gap-2 sm:flex-row">
          <label htmlFor="issue-url" className="sr-only">
            Public GitHub issue URL
          </label>
          <input
            id="issue-url"
            type="url"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://github.com/microsoft/TypeScript/issues/60000"
            className="w-full border border-zinc-400 bg-white px-3 py-1.5 font-mono text-xs text-zinc-950 placeholder:text-zinc-400 focus:border-zinc-900 focus:outline-none"
            disabled={loading}
          />
          <button
            type="submit"
            disabled={loading}
            className="shrink-0 border border-zinc-900 bg-zinc-900 px-4 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 focus:outline-2 focus:outline-offset-2 focus:outline-zinc-900"
          >
            {loading ? 'Triaging...' : 'Run Triage'}
          </button>
        </form>

        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          {examples.length > 0 && (
            <>
              <span className="text-zinc-600">Saved real examples:</span>
              {examples.map((ex) => (
                <button
                  key={ex.runId}
                  type="button"
                  onClick={() => {
                    setUrlInput(ex.issueUrl);
                    setResult(ex);
                    setLiveTrace(ex.trace);
                    setErrorMsg(null);
                  }}
                  className="border border-zinc-300 bg-white px-2 py-0.5 font-mono text-[11px] text-zinc-800 hover:bg-zinc-100"
                >
                  {ex.owner}/{ex.repo}#{ex.issueNumber}
                </button>
              ))}
            </>
          )}
          <button
            type="button"
            onClick={handleRunVerifierDemo}
            disabled={loading}
            className="border border-amber-700 bg-amber-50 px-2 py-0.5 font-mono text-[11px] text-amber-950 hover:bg-amber-100"
          >
            Verifier Demo (Synthetic Faults)
          </button>
        </div>
      </header>

      <div aria-live="polite" className="space-y-2 mb-4">
        {errorMsg && (
          <div role="alert" className="border border-red-700 bg-red-50 px-3 py-2 text-xs text-red-900">
            <span className="font-semibold">Error:</span> {errorMsg}
          </div>
        )}

        {result?.mode === 'baseline' && (
          <div className="border border-amber-700 bg-amber-50 px-3 py-2 text-xs text-amber-950">
            <span className="font-semibold">Status — Baseline Mode:</span>{' '}
            {result.fallbackReason ?? 'LLM unavailable: baseline mode (BM25 + deterministic rules).'}
          </div>
        )}

        {result?.injectionFlagged && (
          <div className="border border-red-700 bg-red-50 px-3 py-2 text-xs text-red-900">
            <span className="font-semibold">Security Flag — Prompt Injection Detected:</span>{' '}
            Matched [{result.injectionMatches.join(', ')}]. Untrusted text was isolated and not followed.
          </div>
        )}
      </div>

      <main className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left pane: Live step-by-step execution trace */}
        <section className="lg:col-span-5 border border-zinc-300 bg-white p-3">
          <div className="mb-2 flex items-center justify-between border-b border-zinc-200 pb-1.5">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-700">
              Execution Trace
            </h2>
            {result && (
              <span className="font-mono text-[11px] text-zinc-600">
                {result.metrics.totalLatencyMs}ms | {result.metrics.tokensUsed} tok | {result.metrics.stepsUsed} steps
              </span>
            )}
          </div>

          {liveTrace.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">
              {loading ? 'Waiting for first agent step...' : 'Submit an issue URL to view the live trace.'}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-zinc-200 text-[11px] text-zinc-500">
                    <th className="py-1 pr-2 font-medium">#</th>
                    <th className="py-1 pr-2 font-medium">Agent</th>
                    <th className="py-1 pr-2 font-medium">Status</th>
                    <th className="py-1 pr-2 font-medium text-right">ms</th>
                    <th className="py-1 font-medium">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100">
                  {liveTrace.map((ev) => (
                    <tr key={`${ev.step}-${ev.agent}-${ev.action}`} className="align-top">
                      <td className="py-1.5 pr-2 font-mono text-[11px] text-zinc-500">{ev.step}</td>
                      <td className="py-1.5 pr-2 font-mono text-[11px] text-zinc-900">
                        <div>{ev.agent}</div>
                        <div className="text-[10px] text-zinc-500">{ev.action}</div>
                      </td>
                      <td className="py-1.5 pr-2">
                        <span
                          className={`inline-block border px-1.5 py-0.5 font-mono text-[10px] uppercase ${statusBadgeClass(ev.status)}`}
                        >
                          {ev.status}
                        </span>
                      </td>
                      <td className="py-1.5 pr-2 font-mono text-[11px] text-right text-zinc-700">
                        {ev.latencyMs}
                      </td>
                      <td className="py-1.5 text-[11px] text-zinc-700 break-words">
                        {ev.detail}
                        {ev.tokensUsed ? (
                          <span className="ml-1 font-mono text-[10px] text-zinc-500">
                            ({ev.tokensUsed} tok)
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Right pane: Structured triage result with evidence links */}
        <section className="lg:col-span-7 space-y-4">
          {!result ? (
            <div className="border border-zinc-300 bg-white p-6 text-center text-xs text-zinc-500">
              {loading ? 'Running triage pipeline...' : 'Structured triage output and evidence verification will appear here.'}
            </div>
          ) : (
            <>
              <div className="border border-zinc-300 bg-white p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 pb-2">
                  <a
                    href={result.issueUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono text-xs font-semibold text-zinc-950 underline"
                  >
                    {result.owner}/{result.repo}#{result.issueNumber}
                  </a>
                  <span className="border border-zinc-400 bg-zinc-100 px-2 py-0.5 font-mono text-[11px] uppercase text-zinc-900">
                    Type: {result.classification.category}
                  </span>
                </div>
                <p className="mt-2 text-sm font-medium text-zinc-950">{result.issueTitle}</p>
                <p className="mt-1 text-xs text-zinc-700">{result.classification.reason}</p>
              </div>

              <div className="border border-zinc-300 bg-white p-3">
                <h2 className="mb-2 border-b border-zinc-200 pb-1 text-xs font-semibold uppercase tracking-wider text-zinc-700">
                  Likely Duplicates ({result.duplicates.length})
                </h2>
                {result.duplicates.length === 0 ? (
                  <p className="text-xs text-zinc-500">No similar issues found in retrieved candidates.</p>
                ) : (
                  <ul className="divide-y divide-zinc-200 text-xs">
                    {result.duplicates.map((dup) => (
                      <li key={dup.number} className="py-2">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <a
                            href={dup.htmlUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono font-semibold text-zinc-950 underline"
                          >
                            #{dup.number}: {dup.title}
                          </a>
                          <span className="font-mono text-[11px] text-zinc-600">
                            BM25={dup.bm25Score}
                            {dup.rerankScore !== undefined ? ` | Rerank=${dup.rerankScore}` : ''}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-zinc-700">{dup.reason}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="border border-zinc-300 bg-white p-3">
                <h2 className="mb-2 border-b border-zinc-200 pb-1 text-xs font-semibold uppercase tracking-wider text-zinc-700">
                  Template Check
                </h2>
                <p className="text-xs text-zinc-800">{result.templateCheck.notes}</p>
                {result.templateCheck.missingSections.length > 0 && (
                  <p className="mt-1 text-xs text-amber-900">
                    <span className="font-semibold">Missing:</span>{' '}
                    {result.templateCheck.missingSections.join(', ')}
                  </p>
                )}
              </div>

              <div className="border border-zinc-300 bg-white p-3">
                <div className="mb-2 flex items-center justify-between border-b border-zinc-200 pb-1">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-700">
                    Draft Maintainer Reply (Read-Only)
                  </h2>
                  <button
                    type="button"
                    onClick={handleCopyReply}
                    className="border border-zinc-400 bg-white px-2 py-0.5 text-[11px] text-zinc-900 hover:bg-zinc-100"
                  >
                    {copiedReply ? 'Copied' : 'Copy Reply'}
                  </button>
                </div>
                <pre className="whitespace-pre-wrap bg-zinc-50 p-2.5 font-sans text-xs text-zinc-900 border border-zinc-200">
                  {result.draftReply}
                </pre>

                <h3 className="mt-3 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-700">
                  Evidence Verification ({result.verification.totalClaims} claims, {result.verification.rejectedCount} rejected)
                </h3>
                {result.verification.claims.length === 0 ? (
                  <p className="text-xs text-zinc-500">No external claims in draft.</p>
                ) : (
                  <ul className="space-y-1.5 text-xs">
                    {result.verification.claims.map((c, idx) => (
                      <li key={idx} className="border border-zinc-200 bg-zinc-50 p-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-zinc-900">{c.claim}</span>
                          <span
                            className={`border px-1.5 py-0.5 font-mono text-[10px] uppercase ${statusBadgeClass(c.verified ? 'verified' : 'unverified')}`}
                          >
                            {c.verified ? 'verified' : 'unverified'}
                          </span>
                        </div>
                        {c.citedUrl && (
                          <a
                            href={c.citedUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-0.5 inline-block font-mono text-[11px] text-zinc-700 underline"
                          >
                            Source: #{c.citedIssueNumber}
                          </a>
                        )}
                        {c.quotedText && (
                          <blockquote className="mt-1 border-l-2 border-zinc-400 pl-2 text-[11px] text-zinc-700">
                            &ldquo;{c.quotedText}&rdquo;
                          </blockquote>
                        )}
                        {c.reason && (
                          <p className="mt-1 text-[11px] text-red-800">{c.reason}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
