import { GitHubApiError, GitHubClient } from '@/github/client';

export interface IssueTemplate {
  name: string;
  filename: string;
  requiredSections: string[];
  rawText: string;
}

interface RepoContentEntry {
  name: string;
  type: 'file' | 'dir';
  url: string;
}

interface RepoFileContent {
  content?: string;
  encoding?: string;
}

/**
 * Fetches issue templates from .github/ISSUE_TEMPLATE for a repo.
 * Returns an empty list if none exist (404) instead of failing the run.
 */
export async function fetchIssueTemplates(
  client: GitHubClient,
  owner: string,
  repo: string,
): Promise<IssueTemplate[]> {
  const dirUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.github/ISSUE_TEMPLATE`;
  let entries: RepoContentEntry[];
  try {
    entries = await client.requestJson<RepoContentEntry[]>(dirUrl);
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) {
      return [];
    }
    throw err;
  }

  const templateFiles = entries
    .filter((e) => e.type === 'file' && /\.(md|yml|yaml)$/i.test(e.name))
    .slice(0, 5);

  const templates: IssueTemplate[] = [];
  for (const file of templateFiles) {
    try {
      const fileData = await client.requestJson<RepoFileContent>(file.url);
      if (!fileData.content || fileData.encoding !== 'base64') continue;
      const rawText = Buffer.from(fileData.content, 'base64').toString('utf8');
      const requiredSections = extractTemplateSections(rawText, file.name);
      templates.push({
        name: file.name.replace(/\.(md|yml|yaml)$/i, ''),
        filename: file.name,
        requiredSections,
        rawText: rawText.slice(0, 4000),
      });
    } catch {
      // Skip unreadable individual template files
    }
  }

  return templates;
}

/**
 * Deterministically extracts expected sections/fields from Markdown or YAML issue forms.
 */
export function extractTemplateSections(rawText: string, filename: string): string[] {
  const sections: string[] = [];

  if (/\.ya?ml$/i.test(filename)) {
    const lines = rawText.split(/\r?\n/);
    let currentLabel: string | null = null;
    for (const line of lines) {
      const labelMatch = /^\s*label:\s*['"]?(.+?)['"]?\s*$/.exec(line);
      if (labelMatch) {
        currentLabel = labelMatch[1].trim();
      }
      const requiredMatch = /^\s*required:\s*true\s*$/i.test(line);
      if (requiredMatch && currentLabel && !sections.includes(currentLabel)) {
        sections.push(currentLabel);
      }
    }
    if (sections.length > 0) return sections;
  }

  const headingRe = /^#{1,3}\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(rawText)) !== null) {
    const heading = match[1].replace(/[:*]/g, '').trim();
    if (heading && !sections.includes(heading)) {
      sections.push(heading);
    }
  }

  return sections.slice(0, 10);
}
