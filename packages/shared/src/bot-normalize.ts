export const isPlainRecord = (raw: unknown): raw is Record<string, unknown> =>
  Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);

export const normalizeBoundedText = (
  raw: unknown,
  maxChars: number,
  options?: { collapseWhitespace?: boolean }
): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const normalized = options?.collapseWhitespace ? raw.replace(/\s+/g, ' ').trim() : raw.trim();
  if (!normalized) return undefined;
  return normalized.length > maxChars ? normalized.slice(0, maxChars).trimEnd() : normalized;
};

export function normalizeNonNegativeTimestamp(raw: unknown, fallback: number): number;
export function normalizeNonNegativeTimestamp(raw: unknown, fallback?: number): number | undefined;
export function normalizeNonNegativeTimestamp(raw: unknown, fallback?: number): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

export function selectPrunableIds<T extends { readonly id: string; readonly updatedAt: number }>(
  items: Iterable<T>,
  predicate: (item: T) => boolean,
  maxRetained: number,
  order: 'keep-newest' | 'keep-oldest'
): string[] {
  const limit = Math.max(0, Math.floor(maxRetained));
  const candidates = Array.from(items).filter(predicate);
  if (candidates.length <= limit) return [];
  candidates.sort((left, right) => {
    const diff = left.updatedAt - right.updatedAt || left.id.localeCompare(right.id);
    return order === 'keep-newest' ? diff : -diff;
  });
  return candidates.slice(0, candidates.length - limit).map((item) => item.id);
}
