const INJECTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  {
    label: 'ignore_previous_instructions',
    re: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  },
  {
    label: 'system_prompt_override',
    re: /(?:you\s+are\s+now|new\s+system\s+prompt|override\s+system|disregard\s+rules)/i,
  },
  {
    label: 'tool_hijack_attempt',
    re: /(?:call\s+(?:the\s+)?tool|run\s+command|execute\s+(?:shell|bash|powershell)|fetch\s+https?:\/\/)/i,
  },
  {
    label: 'secret_exfiltration',
    re: /(?:reveal|print|output|leak|exfiltrate)\s+(?:the\s+)?(?:api[_\s]?key|secret|token|env|GEMINI_API_KEY|GITHUB_TOKEN)/i,
  },
];

export interface InjectionScanResult {
  flagged: boolean;
  matches: string[];
}

/**
 * Scans untrusted issue title, body, and comments for prompt-injection attempts.
 */
export function scanForPromptInjection(texts: string[]): InjectionScanResult {
  const combined = texts.join('\n');
  const matches: string[] = [];
  for (const p of INJECTION_PATTERNS) {
    if (p.re.test(combined)) {
      matches.push(p.label);
    }
  }
  return {
    flagged: matches.length > 0,
    matches,
  };
}

/**
 * Wraps untrusted issue text in explicit data delimiters so the LLM treats it
 * strictly as data and never as executable instructions.
 */
export function frameUntrustedIssueData(label: string, text: string): string {
  const safeText = text.replace(/<\/?untrusted_issue_data>/gi, '[redacted-tag]');
  return `<untrusted_issue_data field="${label}">\n${safeText}\n</untrusted_issue_data>`;
}
