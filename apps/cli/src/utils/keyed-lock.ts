/**
 * Serializes asynchronous tasks sharing the same key while allowing distinct keys
 * to run concurrently. Removes the queue entry once the tail settles.
 */
export function withKeyedLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(task);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  locks.set(key, tail);
  void tail.finally(() => {
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  });
  return run;
}
