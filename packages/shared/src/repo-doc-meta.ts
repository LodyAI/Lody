export const isLoroRepoDocDeleted = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as {
    exists?: unknown;
    e?: unknown;
    deleted?: unknown;
  };

  if (typeof candidate.exists === 'boolean') {
    return !candidate.exists;
  }

  if (typeof candidate.e === 'boolean') {
    return !candidate.e;
  }

  if (typeof candidate.deleted === 'boolean') {
    return candidate.deleted;
  }

  return false;
};

/**
 * True when a `LoroRepo.getDocMeta(docId)` return value represents an existing,
 * non-deleted document record. Handles both `undefined` (real `LoroRepo`) and
 * `null` so callers never mistake an absent doc for a live one.
 */
export const isAliveDocMetaRecord = <T extends object>(
  record: T | null | undefined
): record is T => record != null && !isLoroRepoDocDeleted(record);
