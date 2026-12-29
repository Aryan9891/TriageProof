export interface BM25Document {
  number: number;
  title: string;
  body: string;
  createdAt: string;
  htmlUrl: string;
  state?: 'open' | 'closed';
  labels?: string[];
}

export interface BM25Hit {
  number: number;
  title: string;
  htmlUrl: string;
  score: number;
  createdAt: string;
  snippet: string;
}

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'but',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'with',
  'by',
  'from',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'should',
  'could',
  'can',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'as',
  'if',
  'when',
  'than',
  'then',
  'not',
  'no',
  'so',
  'we',
  'you',
  'i',
]);

export function tokenize(text: string): string[] {
  const normalized = text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ');
  const rawTokens = normalized.split(/\s+/);
  const out: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length < 2 || STOP_WORDS.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

interface IndexedDoc {
  doc: BM25Document;
  tf: Map<string, number>;
  length: number;
  createdMs: number;
}

export class BM25Index {
  private readonly docs: IndexedDoc[] = [];
  private readonly df = new Map<string, number>();
  private readonly avgDl: number;
  private readonly k1: number;
  private readonly b: number;

  constructor(documents: BM25Document[], options: { k1?: number; b?: number } = {}) {
    this.k1 = options.k1 ?? 1.5;
    this.b = options.b ?? 0.75;

    let totalLen = 0;
    for (const doc of documents) {
      // Weight title 2x relative to body
      const tokens = [...tokenize(doc.title), ...tokenize(doc.title), ...tokenize(doc.body)];
      const tf = new Map<string, number>();
      for (const t of tokens) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
      }
      for (const term of tf.keys()) {
        this.df.set(term, (this.df.get(term) ?? 0) + 1);
      }
      totalLen += tokens.length;
      this.docs.push({
        doc,
        tf,
        length: tokens.length,
        createdMs: new Date(doc.createdAt).getTime(),
      });
    }

    this.avgDl = this.docs.length > 0 ? totalLen / this.docs.length : 1;
  }

  search(
    queryText: string,
    options: { topK?: number; createdBeforeIso?: string; excludeNumber?: number } = {},
  ): BM25Hit[] {
    const topK = options.topK ?? 10;
    const cutoffMs = options.createdBeforeIso ? new Date(options.createdBeforeIso).getTime() : null;
    const queryTokens = Array.from(new Set(tokenize(queryText)));
    if (queryTokens.length === 0 || this.docs.length === 0) return [];

    const N = this.docs.length;
    const scored: Array<{ entry: IndexedDoc; score: number }> = [];

    for (const entry of this.docs) {
      if (options.excludeNumber !== undefined && entry.doc.number === options.excludeNumber) {
        continue;
      }
      if (cutoffMs !== null && entry.createdMs >= cutoffMs) {
        continue;
      }

      let score = 0;
      for (const term of queryTokens) {
        const tf = entry.tf.get(term) ?? 0;
        if (tf === 0) continue;
        const df = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const denom = tf + this.k1 * (1 - this.b + (this.b * entry.length) / this.avgDl);
        score += idf * ((tf * (this.k1 + 1)) / denom);
      }

      if (score > 0) {
        scored.push({ entry, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);

    return scored.slice(0, topK).map(({ entry, score }) => ({
      number: entry.doc.number,
      title: entry.doc.title,
      htmlUrl: entry.doc.htmlUrl,
      score: Number(score.toFixed(4)),
      createdAt: entry.doc.createdAt,
      snippet: entry.doc.body.slice(0, 240).replace(/\s+/g, ' ').trim(),
    }));
  }
}
