type Grant = (lock: { name: string; mode: 'exclusive' } | null) => unknown;

/** Exclusive Web Locks in memory, so the custody writer runs the same on every Node
 * version (Node 22 has no `navigator.locks`) without depending on scheduler timing. */
export function memoryLocks() {
  const tails = new Map<string, Promise<unknown>>();
  const held = new Set<string>();
  return {
    request: (name: string, options: { ifAvailable?: boolean } | Grant, maybe?: Grant) => {
      const grant = (typeof options === 'function' ? options : maybe)!;
      const ifAvailable = typeof options === 'object' && options.ifAvailable === true;
      if (ifAvailable && held.has(name)) return Promise.resolve(grant(null));
      const run = async () => {
        held.add(name);
        try {
          return await grant({ name, mode: 'exclusive' });
        } finally {
          held.delete(name);
        }
      };
      const result = (tails.get(name) ?? Promise.resolve()).then(run, run);
      tails.set(
        name,
        result.catch(() => undefined)
      );
      return result;
    },
    query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
  };
}
