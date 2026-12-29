export interface SnapshotIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  createdAt: string;
  closedAt: string | null;
  htmlUrl: string;
}

export interface DuplicateQueryMeta {
  number: number;
  createdAt: string;
  labels: string[];
  groundTruthOriginalNumber: number;
  originalCreatedAt: string;
  pointerSource: 'comment' | 'timeline';
  split: 'dev' | 'test';
}

export interface SanitizedQueryIssue {
  number: number;
  title: string;
  body: string;
  createdAt: string;
  htmlUrl: string;
  comments: Array<{ id: number; body: string; createdAt: string }>;
}

export interface SplitsFile {
  repo: string;
  license: string;
  seed: number;
  createdAt: string;
  poolCount: number;
  poolDateRange: { earliest: string; latest: string };
  devCount: number;
  testCount: number;
  queries: DuplicateQueryMeta[];
}

export interface SnapshotFile {
  repo: string;
  license: string;
  fetchedAt: string;
  pool: SnapshotIssue[];
  sanitizedQueries: Record<number, SanitizedQueryIssue>;
}
