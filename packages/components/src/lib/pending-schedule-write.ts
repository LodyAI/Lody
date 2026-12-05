import { isScheduleDocumentCommittedError } from '@lody/shared/schedule-repository';

const pendingScheduleWrites = new Map<string, () => Promise<unknown>>();

/**
 * An interrupted schedule write can leave the document ahead of the registry
 * row; replaying the failed write's original identity finishes it. Only post-commit
 * failures are stored, replayed first on the next attempt for the key.
 */
export async function withPendingScheduleWrite<T>(
  key: string,
  run: () => Promise<T>
): Promise<T> {
  const pending = pendingScheduleWrites.get(key);
  if (pending !== undefined) {
    try {
      await pending();
    } catch (error) {
      if (!isScheduleDocumentCommittedError(error)) pendingScheduleWrites.delete(key);
      throw error;
    }
    pendingScheduleWrites.delete(key);
  }
  try {
    return await run();
  } catch (error) {
    if (isScheduleDocumentCommittedError(error)) pendingScheduleWrites.set(key, run);
    throw error;
  }
}