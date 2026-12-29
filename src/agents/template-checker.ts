import type { IssueTemplate } from '@/github/templates';
import type { TemplateCheckResult } from '@/types/triage';

/**
 * Deterministic template checker: compares issue body against the repository's
 * issue templates (headings / required YAML fields).
 */
export function checkIssueAgainstTemplates(
  title: string,
  body: string,
  templates: IssueTemplate[],
): TemplateCheckResult {
  if (templates.length === 0) {
    return {
      matchedTemplate: null,
      missingSections: [],
      presentSections: [],
      notes: 'No .github/ISSUE_TEMPLATE files found in repository.',
    };
  }

  const normalizedBody = body.toLowerCase();
  const normalizedTitle = title.toLowerCase();

  let bestTemplate = templates[0];
  let bestPresent: string[] = [];
  let bestMissing: string[] = [];
  let bestScore = -1;

  for (const tpl of templates) {
    const present: string[] = [];
    const missing: string[] = [];

    for (const section of tpl.requiredSections) {
      const keywords = section
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 2);
      const found =
        normalizedBody.includes(section.toLowerCase()) ||
        (keywords.length > 0 && keywords.every((kw) => normalizedBody.includes(kw)));

      if (found) {
        present.push(section);
      } else {
        missing.push(section);
      }
    }

    const nameBonus = normalizedTitle.includes(tpl.name.toLowerCase()) ? 0.5 : 0;
    const score = present.length + nameBonus;
    if (score > bestScore) {
      bestScore = score;
      bestTemplate = tpl;
      bestPresent = present;
      bestMissing = missing;
    }
  }

  const notes =
    bestMissing.length === 0
      ? `Matches "${bestTemplate.filename}" (${bestPresent.length} required sections present).`
      : `Compared against "${bestTemplate.filename}": missing ${bestMissing.length} of ${bestTemplate.requiredSections.length} sections.`;

  return {
    matchedTemplate: bestTemplate.filename,
    missingSections: bestMissing,
    presentSections: bestPresent,
    notes,
  };
}
