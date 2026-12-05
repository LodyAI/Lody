import {
  isScheduleDocumentCommittedError,
  isScheduleWriteStaleError,
} from '@lody/shared/schedule-repository';

type PendingScheduleWrite = { run: () => Promise<unknown>; replaying?: Promise<unknown> };

const pendingScheduleWrites = new Map<string, PendingScheduleWrite>();

/**
 * Replays a failed schedule write's original identity after an interrupted
 * publish; only post-commit failures are stored and concurrent attempts
 * share one replay.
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
      pendingScheduleWrites.delete(key);
    } catch (error) {
      // An expired one-time send is superseded by the caller's fresh write.
      if (error instanceof Error && error.message === 'SCHEDULE_TIME_PASSED') {
        pendingScheduleWrites.delete(key);
      } else {
        if (isScheduleWriteStaleError(error)) pendingScheduleWrites.delete(key);
        throw error;
      }
    }
  }
  try {
    return await run();
  } catch (error) {
    if (isScheduleDocumentCommittedError(error)) pendingScheduleWrites.set(key, { run });
    throw error;
  }
}