export interface SnapshotIssue {
  number: number;
  title: string;
  body: string;
  createdAt: string;
  htmlUrl: string;
}

export interface DuplicateQueryMeta {
  number: number;
  createdAt: string;
  labels: string[];
  groundTruthOriginalNumber: number;
  originalCreatedAt: string;
  pointerSource: 'comment' | 'timeline';
  candidatePoolSize: number;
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

export interface PoolStats {
  totalPoolCount: number;
  poolDateRange: { earliest: string; latest: string };
  perQueryCandidatePool: { min: number; median: number; max: number };
  chanceRecallAt1: number;
  chanceRecallAt3: number;
}

export interface SplitsFile {
  repo: string;
  license: string;
  seed: number;
  createdAt: string;
  rawValidPairsBeforePoolFilter: number;
  poolStats: PoolStats;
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
