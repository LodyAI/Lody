import { Effect } from 'effect';
import type {
  AccountPairingAdmissionRecord,
  AccountPairingRequestRecord,
  AccountPairingStore,
  AccountPairingTerminal,
} from './account-pairing';

/**
 * Browser pieces for the shared account pairing workflow: an IndexedDB
 * `AccountPairingStore` and single-tab ownership. Neither stores a secret or a private
 * key, and neither decides identity protection.
 */

const DATABASE_VERSION = 1;
const STORES = ['terminal', 'requests', 'joined', 'approved', 'admissions'] as const;
type StoreName = (typeof STORES)[number];
/** The one current layout: created on upgrade and checked in full on every open. */
const LAYOUT: Record<
  StoreName,
  {
    keyPath: string | string[];
    autoIncrement: boolean;
    indexes: Record<string, { keyPath: string; unique: boolean }>;
  }
> = {
  terminal: { keyPath: 'lookupId', autoIncrement: false, indexes: {} },
  requests: {
    keyPath: 'seq',
    autoIncrement: true,
    indexes: { lookupId: { keyPath: 'lookupId', unique: true } },
  },
  joined: { keyPath: ['lookupId', 'workspaceId'], autoIncrement: false, indexes: {} },
  approved: { keyPath: 'lookupId', autoIncrement: false, indexes: {} },
  admissions: {
    keyPath: ['workspaceId', 'signingKey'],
    autoIncrement: false,
    indexes: { lookupId: { keyPath: 'lookupId', unique: false } },
  },
};
const sameKeyPath = (actual: string | string[] | null, expected: string | string[]) =>
  JSON.stringify(actual) === JSON.stringify(expected);
/** True only when every store, key, auto-increment flag and index matches exactly. */
function matchesLayout(db: IDBDatabase): boolean {
  if (db.objectStoreNames.length !== STORES.length) return false;
  if (STORES.some((store) => !db.objectStoreNames.contains(store))) return false;
  const tx = db.transaction(STORES, 'readonly');
  try {
    return STORES.every((name) => {
      const store = tx.objectStore(name);
      const expected = LAYOUT[name];
      const indexes = Object.entries(expected.indexes);
      return (
        sameKeyPath(store.keyPath, expected.keyPath) &&
        store.autoIncrement === expected.autoIncrement &&
        store.indexNames.length === indexes.length &&
        indexes.every(([indexName, spec]) => {
          if (!store.indexNames.contains(indexName)) return false;
          const index = store.index(indexName);
          return (
            sameKeyPath(index.keyPath, spec.keyPath) &&
            index.unique === spec.unique &&
            !index.multiEntry
          );
        })
      );
    });
  } finally {
    tx.abort();
  }
}

const fail = <Code extends string>(code: Code) =>
  Object.assign(new Error(`e2ee_${code}`), { code });
const copy = (value: Uint8Array) => new Uint8Array(value);

/** One account's pairing state in its own IndexedDB database. Every mutation
 * resolves only after its transaction completes; an abort or quota error fails it
 * and advances nothing. */
export function makeIndexedDbAccountPairingStore(options: {
  accountId: string;
  indexedDB?: IDBFactory;
}): AccountPairingStore & { close(): void } {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const databaseName = `lody-e2ee-account-pairing:${options.accountId}`;
  let connection: Promise<IDBDatabase> | undefined;
  let closed = false;
  const open = () =>
    (connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(databaseName, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of STORES) {
          const spec = LAYOUT[name];
          const store = db.createObjectStore(name, {
            keyPath: spec.keyPath,
            autoIncrement: spec.autoIncrement,
          });
          for (const [indexName, index] of Object.entries(spec.indexes))
            store.createIndex(indexName, index.keyPath, { unique: index.unique });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // A current-only layout: any other store, key, flag or index is a different
        // database. It is refused as corrupt and never repaired or used.
        let valid = false;
        try {
          valid = matchesLayout(db);
        } catch {
          valid = false;
        }
        if (!valid) {
          db.close();
          reject(fail('corrupt'));
          return;
        }
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? fail('storage'));
      request.onblocked = () => reject(fail('storage'));
    }));
  /** Runs synchronous request callbacks in one transaction; the result is read
   * only after the transaction completes. */
  const transact = <A>(
    stores: readonly StoreName[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => () => A
  ): Effect.Effect<A, unknown> =>
    Effect.tryPromise({
      try: async () => {
        if (closed) throw fail('closed');
        const db = await open();
        return await new Promise<A>((resolve, reject) => {
          const tx = db.transaction(stores, mode);
          let result: () => A;
          try {
            result = work(tx);
          } catch (error) {
            tx.abort();
            reject(error);
            return;
          }
          tx.oncomplete = () => {
            try {
              resolve(result());
            } catch (error) {
              reject(error);
            }
          };
          tx.onerror = () => reject(tx.error ?? fail('storage'));
          tx.onabort = () => reject(tx.error ?? fail('storage'));
        });
      },
      catch: (error) => error,
    });
  const read = <T>(request: IDBRequest<T>) => {
    let value: T | undefined;
    request.onsuccess = () => (value = request.result);
    return () => value as T;
  };
  return {
    terminal: (lookupId) =>
      transact(['terminal'], 'readonly', (tx) => {
        const row = read(tx.objectStore('terminal').get(lookupId));
        return () => (row() as { state: AccountPairingTerminal } | undefined)?.state ?? null;
      }),
    settle: (lookupId, role, state, at) =>
      transact(['terminal'], 'readwrite', (tx) => {
        const store = tx.objectStore('terminal');
        const existing = store.get(lookupId);
        existing.onsuccess = () => {
          // First terminal state wins; it is never replaced.
          if (!existing.result) store.add({ lookupId, role, state, at });
        };
        return () => undefined;
      }),
    isUpgradeHalted: (lookupId) =>
      transact(['terminal'], 'readonly', (tx) => {
        const row = read(tx.objectStore('terminal').get(`upgrade:${lookupId}`));
        return () => Boolean(row());
      }),
    recordUpgradeHalt: (lookupId, at) =>
      transact(['terminal'], 'readwrite', (tx) => {
        const store = tx.objectStore('terminal');
        const key = `upgrade:${lookupId}`;
        const existing = store.get(key);
        existing.onsuccess = () => {
          if (!existing.result)
            store.add({ lookupId: key, role: 'requester', state: 'upgrade', at });
        };
        return () => undefined;
      }),
    recordUpgradeHaltWithEntries: (lookupId, at, entries) =>
      transact(['terminal', 'joined'], 'readwrite', (tx) => {
        const terminalStore = tx.objectStore('terminal');
        const key = `upgrade:${lookupId}`;
        const existing = terminalStore.get(key);
        existing.onsuccess = () => {
          if (!existing.result)
            terminalStore.add({ lookupId: key, role: 'requester', state: 'upgrade', at });
        };
        const joinedStore = tx.objectStore('joined');
        for (const entry of entries) {
          joinedStore.put({ lookupId: entry.lookupId, workspaceId: entry.workspaceId });
        }
        return () => undefined;
      }),
    latestRequest: () =>
      transact(['requests'], 'readonly', (tx) => {
        const cursor = tx.objectStore('requests').openCursor(null, 'prev');
        let value: AccountPairingRequestRecord | null = null;
        cursor.onsuccess = () => {
          const row = cursor.result?.value as
            | (AccountPairingRequestRecord & { seq: number })
            | undefined;
          if (row)
            value = {
              lookupId: row.lookupId,
              request: copy(row.request),
              requestTag: row.requestTag,
              direction: row.direction,
              expiresAt: row.expiresAt,
            };
        };
        return () => value;
      }),
    hasRequest: (lookupId) =>
      transact(['requests'], 'readonly', (tx) => {
        const count = read(tx.objectStore('requests').index('lookupId').count(lookupId));
        return () => count() > 0;
      }),
    insertRequest: (record) =>
      transact(['requests'], 'readwrite', (tx) => {
        // The unique index refuses a second request under the same lookup ID.
        tx.objectStore('requests').add({ ...record, request: copy(record.request) });
        return () => undefined;
      }),
    joined: (lookupId) =>
      transact(['joined'], 'readonly', (tx) => {
        const rows = read(
          tx.objectStore('joined').getAll(IDBKeyRange.bound([lookupId, ''], [lookupId, '￿']))
        );
        return () => new Set((rows() as { workspaceId: string }[]).map((row) => row.workspaceId));
      }),
    addJoined: (lookupId, workspaceId) =>
      transact(['joined'], 'readwrite', (tx) => {
        tx.objectStore('joined').put({ lookupId, workspaceId });
        return () => undefined;
      }),
    addJoinedBatch: (entries) =>
      entries.length === 0
        ? Effect.void
        : transact(['joined'], 'readwrite', (tx) => {
            const objectStore = tx.objectStore('joined');
            for (const { lookupId, workspaceId } of entries) {
              objectStore.put({ lookupId, workspaceId });
            }
            return () => undefined;
          }),
    approvedRequest: (lookupId) =>
      transact(['approved'], 'readonly', (tx) => {
        const row = read(tx.objectStore('approved').get(lookupId));
        return () => {
          const value = row() as { request: Uint8Array; requestTag: string } | undefined;
          return value ? { request: copy(value.request), requestTag: value.requestTag } : null;
        };
      }),
    putApprovedRequest: (lookupId, request, requestTag) =>
      transact(['approved'], 'readwrite', (tx) => {
        const store = tx.objectStore('approved');
        const existing = store.get(lookupId);
        existing.onsuccess = () => {
          if (!existing.result) store.add({ lookupId, request: copy(request), requestTag });
        };
        return () => undefined;
      }),
    admission: (workspaceId, signingKey) =>
      transact(['admissions'], 'readonly', (tx) => {
        const row = read(tx.objectStore('admissions').get([workspaceId, signingKey]));
        return () => {
          const value = row() as AccountPairingAdmissionRecord | undefined;
          return value
            ? {
                ...value,
                record: copy(value.record),
              }
            : null;
        };
      }),
    insertAdmission: (record) =>
      transact(['admissions'], 'readwrite', (tx) => {
        tx.objectStore('admissions').add({
          ...record,
          record: copy(record.record),
        });
        return () => undefined;
      }),
    deleteAdmission: (workspaceId, signingKey, requestId) =>
      transact(['admissions'], 'readwrite', (tx) => {
        const store = tx.objectStore('admissions');
        const existing = store.get([workspaceId, signingKey]);
        existing.onsuccess = () => {
          const row = existing.result as AccountPairingAdmissionRecord | undefined;
          if (row?.requestId === requestId) store.delete([workspaceId, signingKey]);
        };
        return () => undefined;
      }),
    admissionCount: (lookupId) =>
      transact(['admissions'], 'readonly', (tx) => {
        const count = read(tx.objectStore('admissions').index('lookupId').count(lookupId));
        return () => count();
      }),
    close: () => {
      closed = true;
      void connection?.then((db) => db.close());
    },
  };
}

/** Which tab owns this account's pairing. One request belongs to one tab: its
 * secret lives only in that tab's memory. A closed tab releases its Web Lock.
 * Release first closes the entry, then waits for operations already running here,
 * so check, sign and journal never interleave between two tabs. */
export function makeAccountPairingTabOwnership(options: { name: string; locks?: LockManager }) {
  const locks = options.locks ?? globalThis.navigator?.locks;
  /** Ends the held lock's callback; set before a claim reports ownership. */
  let unlock: (() => void) | undefined;
  /** The Web Lock request; settles once the lock is given back or was unavailable. */
  let settled: Promise<unknown> | undefined;
  /** A claim whose lock callback has not run yet. */
  let claiming: Promise<boolean> | undefined;
  /** One shared handover; concurrent releases await the same promise. */
  let closing: Promise<void> | undefined;
  let running = 0;
  const idle: (() => void)[] = [];
  const claim = (): Promise<boolean> => {
    if (closing) return Promise.resolve(false);
    if (unlock) return Promise.resolve(true);
    claiming ??= new Promise<boolean>((resolve) => {
      settled = locks.request(options.name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return undefined;
        }
        // Retain the release function before anyone can observe ownership.
        const held = new Promise<void>((done) => (unlock = done));
        resolve(true);
        return held;
      });
      // A refused or failed request still settles the claim.
      settled.catch(() => resolve(false));
    }).finally(() => {
      claiming = undefined;
    });
    return claiming;
  };
  return {
    /** Runs `work` only while this tab owns the pairing; `false` means another tab
     * owns it, or this tab is handing it over. Missing Web Locks fails with
     * `unsupported` without entering the operation. */
    run: <A, E>(
      work: Effect.Effect<A, E>
    ): Effect.Effect<
      { owned: true; value: A } | { owned: false },
      E | (Error & { code: 'unsupported' })
    > => {
      if (typeof locks?.request !== 'function') return Effect.fail(fail('unsupported'));
      // Claiming and counting is one uninterruptible acquire: an interrupted caller
      // still waits for its claim to settle, and the matching release always runs,
      // so a claim can never leave the running count raised.
      return Effect.acquireUseRelease(
        Effect.promise(async () => {
          const owned = await claim();
          // A handover that started while claiming wins: take nothing new.
          if (!owned || closing) return false;
          running++;
          return true;
        }),
        (owned): Effect.Effect<{ owned: true; value: A } | { owned: false }, E> =>
          owned
            ? Effect.map(work, (value) => ({ owned: true as const, value }))
            : Effect.succeed({ owned: false as const }),
        (owned) =>
          Effect.sync(() => {
            if (!owned) return;
            running--;
            if (running === 0) for (const wake of idle.splice(0)) wake();
          })
      );
    },
    /** Gives the pairing up so another tab can take it: refuses new work, settles a
     * claim still waiting for its lock, drains running work, then gives the lock
     * back. Concurrent calls share one handover. */
    release: () =>
      Effect.promise(
        () =>
          (closing ??= (async () => {
            try {
              await claiming;
              if (running > 0) await new Promise<void>((resolve) => idle.push(resolve));
              const done = unlock;
              unlock = undefined;
              done?.();
              await settled?.catch(() => undefined);
            } finally {
              closing = undefined;
            }
          })())
      ),
  };
}

/** Every method runs only in the owning tab; elsewhere it refuses with
 * `pairing-elsewhere`, which the UI shows as "already running in another tab". */
export function withAccountPairingTabOwnership<
  T extends Record<string, (...args: never[]) => Effect.Effect<unknown, unknown>>,
>(pairing: T, ownership: ReturnType<typeof makeAccountPairingTabOwnership>): T {
  const wrapped: Record<string, unknown> = {};
  for (const [key, method] of Object.entries(pairing))
    wrapped[key] = (...args: never[]) =>
      Effect.flatMap(ownership.run(method(...args)), (result) =>
        result.owned ? Effect.succeed(result.value) : Effect.fail(fail('pairing-elsewhere'))
      );
  return wrapped as T;
}
