const pendingScheduleWrites = new Map<string, () => Promise<unknown>>();

/**
 * A schedule write commits the document first and publishes the registry row
 * after, so an interrupted write can leave the document ahead of the row. A
 * later write with a fresh operation identity cannot finish that publish, but
 * replaying the failed write's original identity can. This replays any stored
 * failed write for the key first, then runs the caller's write, and stores the
 * caller's write for the next attempt when it fails.
 */
export async function withPendingScheduleWrite<T>(
  key: string,
  run: () => Promise<T>
): Promise<T> {
  const pending = pendingScheduleWrites.get(key);
  if (pending !== undefined) {
    pendingScheduleWrites.delete(key);
    try {
      await pending();
    } catch {
      // The stored write can no longer complete; the caller's write decides.
    }
  }
  try {
    const result = await run();
    pendingScheduleWrites.delete(key);
    return result;
  } catch (error) {
    pendingScheduleWrites.set(key, run);
    throw error;
  }
}