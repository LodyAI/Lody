import {
  isScheduleDocumentCommittedError,
  isScheduleWriteStaleError,
} from '@lody/shared/schedule-repository';

type PendingScheduleWrite = { run: () => Promise<unknown>; replaying?: Promise<unknown> };

const pendingScheduleWrites = new Map<string, PendingScheduleWrite>();
const instanceTags = new WeakMap<object, string>();
let nextInstanceTag = 0;

/**
 * Replays a failed schedule write's original identity after an interrupted
 * publish; only post-commit failures are stored, concurrent attempts share
 * one replay, and entries belong to the runtime instance that stored them.
 */
export async function withPendingScheduleWrite<T>(
  key: string,
  run: () => Promise<T>,
  scope?: object
): Promise<T> {
  let tag = '';
  if (scope !== undefined) {
    let existing = instanceTags.get(scope);
    if (existing === undefined) {
      existing = `${++nextInstanceTag}`;
      instanceTags.set(scope, existing);
    }
    tag = existing;
  }
  const entryKey = tag === '' ? key : `${key}\u0000${tag}\u0000`;
  for (const storedKey of [...pendingScheduleWrites.keys()]) {
    if (
      storedKey !== entryKey &&
      (storedKey === key || storedKey.startsWith(`${key}\u0000`))
    )
      pendingScheduleWrites.delete(storedKey);
  }
  const entry = pendingScheduleWrites.get(entryKey);
  if (entry !== undefined) {
    entry.replaying ??= entry.run().finally(() => {
      if (pendingScheduleWrites.get(entryKey) === entry) entry.replaying = undefined;
    });
    try {
      await entry.replaying;
      pendingScheduleWrites.delete(entryKey);
    } catch (error) {
      // An expired one-time send is superseded by the caller's fresh write.
      if (error instanceof Error && error.message === 'SCHEDULE_TIME_PASSED') {
        pendingScheduleWrites.delete(entryKey);
      } else {
        if (isScheduleWriteStaleError(error)) pendingScheduleWrites.delete(entryKey);
        throw error;
      }
    }
  }
  try {
    const result = await run();
    pendingScheduleWrites.delete(entryKey);
    return result;
  } catch (error) {
    if (isScheduleDocumentCommittedError(error)) pendingScheduleWrites.set(entryKey, { run });
    throw error;
  }
}