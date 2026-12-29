export type IssueCategory = 'bug' | 'feature' | 'question' | 'other';

export interface RuleClassification {
  category: IssueCategory;
  reason: string;
}

const BUG_RE =
  /\b(bug|crash|error|exception|fail(?:s|ed|ing)?|broken|regression|reproduce|repro|unexpected|stack\s*trace|ts\d{4})\b/i;
const FEATURE_RE =
  /\b(feature\s+request|proposal|suggestion|enhance(?:ment)?|support\s+for|would\s+be\s+nice|add\s+option|allow\s+\w+\s+to)\b/i;
const QUESTION_RE =
  /\b(how\s+(?:do|can|to)|is\s+it\s+possible|why\s+does|question|help\s+me|what\s+is\s+the\s+best\s+way)\b/i;

/**
 * Deterministic rule-based issue classifier used as baseline and LLM-unavailable fallback.
 */
export function classifyIssueByRules(title: string, body: string): RuleClassification {
  const text = `${title}\n${body.slice(0, 2000)}`;

  if (BUG_RE.test(text)) {
    const match = BUG_RE.exec(text)?.[0] ?? 'bug signal';
    return {
      category: 'bug',
      reason: `Matched bug indicator "${match}" in issue text (rule-based baseline).`,
    };
  }
  if (FEATURE_RE.test(text)) {
    const match = FEATURE_RE.exec(text)?.[0] ?? 'feature signal';
    return {
      category: 'feature',
      reason: `Matched feature indicator "${match}" in issue text (rule-based baseline).`,
    };
  }
  if (QUESTION_RE.test(text) || title.trim().endsWith('?')) {
    return {
      category: 'question',
      reason: 'Matched question phrasing or trailing question mark (rule-based baseline).',
    };
  }
  return {
    category: 'other',
    reason: 'No strong bug, feature, or question pattern matched (rule-based baseline).',
  };
}
