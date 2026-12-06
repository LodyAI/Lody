/**
 * Host-side ranking for `local-project/search-files`. The client re-ranks the
 * returned slice with its own fuzzy scorer, so this only has to make sure the
 * paths a person is likely looking for land inside the requested limit.
 */

const BASENAME_EXACT = 10_000;
const BASENAME_PREFIX = 8_000;
const BASENAME_CONTAINS = 6_000;
const PATH_PREFIX = 5_000;
const PATH_CONTAINS = 4_000;
const SUBSEQUENCE = 1_000;

function basenameOf(pathValue: string): string {
  const slash = pathValue.lastIndexOf('/');
  return slash === -1 ? pathValue : pathValue.slice(slash + 1);
}

/** Characters of `query` appear in order; rewards runs and segment starts. */
function scoreSubsequence(pathValue: string, query: string): number | null {
  let score = 0;
  let queryIndex = 0;
  let previousMatch = -2;
  for (let index = 0; index < pathValue.length && queryIndex < query.length; index += 1) {
    if (pathValue[index] !== query[queryIndex]) continue;
    const previousChar = index === 0 ? '/' : pathValue[index - 1];
    if (index === previousMatch + 1) score += 5;
    if (
      previousChar === '/' ||
      previousChar === '-' ||
      previousChar === '_' ||
      previousChar === '.'
    )
      score += 3;
    score += 1;
    previousMatch = index;
    queryIndex += 1;
  }
  return queryIndex === query.length ? score : null;
}

export type PreparedFileSearchEntry = {
  readonly path: string;
  readonly lowerPath: string;
  readonly lowerBasename: string;
  readonly depth: number;
};

export type PrecomputedFileSearchIndex = {
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly entries: readonly PreparedFileSearchEntry[];
  readonly shallowOrder: readonly string[];
};

function countPathDepth(pathValue: string): number {
  let depth = 1;
  for (
    let index = pathValue.indexOf('/');
    index !== -1;
    index = pathValue.indexOf('/', index + 1)
  ) {
    depth += 1;
  }
  return depth;
}

function scorePreparedFilePath(entry: PreparedFileSearchEntry, query: string): number | null {
  const { lowerPath, lowerBasename } = entry;
  if (lowerBasename === query) return BASENAME_EXACT;
  if (lowerBasename.startsWith(query)) return BASENAME_PREFIX - lowerBasename.length;
  const basenameIndex = lowerBasename.indexOf(query);
  if (basenameIndex !== -1) return BASENAME_CONTAINS - basenameIndex - lowerBasename.length;
  if (lowerPath.startsWith(query)) return PATH_PREFIX - lowerPath.length / 100;
  const pathIndex = lowerPath.indexOf(query);
  if (pathIndex !== -1) return PATH_CONTAINS - pathIndex / 10 - lowerPath.length / 100;
  const subsequence = scoreSubsequence(lowerPath, query);
  return subsequence === null ? null : SUBSEQUENCE + subsequence - lowerPath.length / 100;
}

export function buildPrecomputedFileSearchIndex(
  paths: readonly string[],
  truncated: boolean
): PrecomputedFileSearchIndex {
  const entries: PreparedFileSearchEntry[] = new Array(paths.length);
  for (let index = 0; index < paths.length; index += 1) {
    const pathValue = paths[index]!;
    const lowerPath = pathValue.toLowerCase();
    entries[index] = {
      path: pathValue,
      lowerPath,
      lowerBasename: basenameOf(lowerPath),
      depth: countPathDepth(pathValue),
    };
  }
  const shallowEntries = [...entries].sort((left, right) => {
    const depth = left.depth - right.depth;
    return depth === 0 ? left.path.localeCompare(right.path) : depth;
  });
  return {
    paths,
    truncated,
    entries,
    shallowOrder: shallowEntries.map((entry) => entry.path),
  };
}

function isBetterCandidate(
  candidate: { readonly path: string; readonly score: number },
  incumbent: { readonly path: string; readonly score: number }
): boolean {
  if (candidate.score !== incumbent.score) return candidate.score > incumbent.score;
  return candidate.path.localeCompare(incumbent.path) < 0;
}

export function searchPrecomputedFilePaths(
  index: PrecomputedFileSearchIndex,
  query: string,
  limit: number
): string[] {
  if (limit <= 0) return [];
  const normalized = query.trim().replace(/^@+/u, '').toLowerCase();
  if (!normalized) {
    return index.shallowOrder.slice(0, limit);
  }
  // Bounded top-K selection using a min-heap of size `limit`: avoids sorting all
  // tens of thousands of low-scoring subsequence matches on large monorepos.
  const heap: Array<{ readonly path: string; readonly score: number }> = [];
  const heapLess = (
    left: { readonly path: string; readonly score: number },
    right: { readonly path: string; readonly score: number }
  ): boolean => !isBetterCandidate(left, right); // worst item sits at heap[0]

  const siftUp = (pos: number) => {
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (heapLess(heap[pos]!, heap[parent]!)) {
        const tmp = heap[pos]!;
        heap[pos] = heap[parent]!;
        heap[parent] = tmp;
        pos = parent;
      } else {
        break;
      }
    }
  };
  const siftDown = (pos: number) => {
    const length = heap.length;
    while (true) {
      const left = pos * 2 + 1;
      const right = left + 1;
      let smallest = pos;
      if (left < length && heapLess(heap[left]!, heap[smallest]!)) smallest = left;
      if (right < length && heapLess(heap[right]!, heap[smallest]!)) smallest = right;
      if (smallest === pos) break;
      const tmp = heap[pos]!;
      heap[pos] = heap[smallest]!;
      heap[smallest] = tmp;
      pos = smallest;
    }
  };

  for (let i = 0; i < index.entries.length; i += 1) {
    const entry = index.entries[i]!;
    const score = scorePreparedFilePath(entry, normalized);
    if (score === null) continue;
    const candidate = { path: entry.path, score };
    if (heap.length < limit) {
      heap.push(candidate);
      siftUp(heap.length - 1);
    } else if (isBetterCandidate(candidate, heap[0]!)) {
      heap[0] = candidate;
      siftDown(0);
    }
  }
  heap.sort((left, right) =>
    right.score === left.score ? left.path.localeCompare(right.path) : right.score - left.score
  );
  return heap.map((entry) => entry.path);
}

export function scoreLocalProjectFilePath(pathValue: string, query: string): number | null {
  const lowerPath = pathValue.toLowerCase();
  const basename = basenameOf(lowerPath);
  if (basename === query) return BASENAME_EXACT;
  if (basename.startsWith(query)) return BASENAME_PREFIX - basename.length;
  const basenameIndex = basename.indexOf(query);
  if (basenameIndex !== -1) return BASENAME_CONTAINS - basenameIndex - basename.length;
  if (lowerPath.startsWith(query)) return PATH_PREFIX - lowerPath.length / 100;
  const pathIndex = lowerPath.indexOf(query);
  if (pathIndex !== -1) return PATH_CONTAINS - pathIndex / 10 - lowerPath.length / 100;
  const subsequence = scoreSubsequence(lowerPath, query);
  return subsequence === null ? null : SUBSEQUENCE + subsequence - lowerPath.length / 100;
}

/**
 * The best `limit` paths for `query`. An empty query returns the shallowest
 * paths, which is what a menu shows before anything is typed.
 */
export function searchLocalProjectFilePaths(
  paths: readonly string[],
  query: string,
  limit: number
): string[] {
  return searchPrecomputedFilePaths(buildPrecomputedFileSearchIndex(paths, false), query, limit);
}
