import {
  isScheduleDocumentCommittedError,
  isScheduleWriteStaleError,
} from '@lody/shared/schedule-repository';

type PendingScheduleWrite = { run: () => Promise<unknown>; replaying?: Promise<unknown> };

const pendingScheduleWrites = new Map<string, PendingScheduleWrite>();

/**
 * An interrupted schedule write can leave the document ahead of the registry
 * row; replaying the failed write's original identity finishes it. Only post-commit
 * failures are stored; concurrent attempts share one replay, and the stored write
 * is dropped only once it is confirmed stale.
 */
export async function withPendingScheduleWrite<T>(
  key: string,
  run: () => Promise<T>
): Promise<T> {
  const entry = pendingScheduleWrites.get(key);
  if (entry !== undefined) {
    entry.replaying ??= entry.run().finally(() => {
      if (pendingScheduleWrites.get(key) === entry) entry.replaying = undefined;
    });
    try {
      await entry.replaying;
    } catch (error) {
      if (isScheduleWriteStaleError(error)) pendingScheduleWrites.delete(key);
      throw error;
    }
    pendingScheduleWrites.delete(key);
  }
  try {
    return await run();
  } catch (error) {
    if (isScheduleDocumentCommittedError(error)) pendingScheduleWrites.set(key, { run });
    throw error;
  }
}