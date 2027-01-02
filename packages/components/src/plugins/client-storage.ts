import { pluginStorageKey, storedJson } from '@lody/shared/plugins/storage';
import type { PluginStorage } from '@lody/plugin-sdk';

const dbPool = new Map<string, Promise<IDBDatabase>>();

function isInvalidStateError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'InvalidStateError'
  );
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          onAbort();
          return;
        }
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function openNamespaceDb(namespace: string, signal: AbortSignal): Promise<IDBDatabase> {
  signal.throwIfAborted();
  let openPromise = dbPool.get(namespace);
  if (!openPromise) {
    const created = new Promise<IDBDatabase>((resolve, reject) => {
      let r: IDBOpenDBRequest;
      try {
        r = indexedDB.open('lody-plugin-storage:' + namespace, 1);
      } catch (error) {
        reject(error);
        return;
      }
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains('kv')) {
          r.result.createObjectStore('kv');
        }
      };
      r.onerror = () => {
        if (dbPool.get(namespace) === created) dbPool.delete(namespace);
        reject(r.error ?? Error('Plugin storage unavailable'));
      };
      r.onblocked = () => {
        if (dbPool.get(namespace) === created) dbPool.delete(namespace);
        reject(Error('Plugin storage blocked'));
      };
      r.onsuccess = () => {
        const db = r.result;
        db.onversionchange = () => {
          if (dbPool.get(namespace) === created) dbPool.delete(namespace);
          db.close();
        };
        db.onclose = () => {
          if (dbPool.get(namespace) === created) dbPool.delete(namespace);
        };
        resolve(db);
      };
    });
    created.catch(() => {
      if (dbPool.get(namespace) === created) dbPool.delete(namespace);
    });
    dbPool.set(namespace, created);
    openPromise = created;
  }
  return raceAbort(openPromise, signal);
}

export async function closeClientPluginStorage(namespace?: string): Promise<void> {
  if (namespace !== undefined) {
    const pending = dbPool.get(namespace);
    if (!pending) return;
    dbPool.delete(namespace);
    try {
      const db = await pending;
      db.close();
    } catch {}
    return;
  }
  const entries = [...dbPool.values()];
  dbPool.clear();
  await Promise.all(
    entries.map(async (pending) => {
      try {
        const db = await pending;
        db.close();
      } catch {}
    })
  );
}

export function clientStorage(
  namespace: string,
  plugin: string,
  signal: AbortSignal
): PluginStorage {
  async function transaction<T>(
    key: string,
    mode: 'readonly' | 'readwrite',
    work: (old: string | undefined, store: IDBObjectStore, id: string[]) => T
  ): Promise<T> {
    const id = [plugin, pluginStorageKey.parse(key)];
    let db = await openNamespaceDb(namespace, signal);
    signal.throwIfAborted();
    let tx: IDBTransaction;
    try {
      tx = db.transaction('kv', mode);
    } catch (error) {
      if (!isInvalidStateError(error)) throw error;
      dbPool.delete(namespace);
      db = await openNamespaceDb(namespace, signal);
      signal.throwIfAborted();
      tx = db.transaction('kv', mode);
    }
    return await new Promise<T>((resolve, reject) => {
      const s = tx.objectStore('kv'),
        r = s.get(id);
      let result: T;
      const abort = () => {
        try {
          tx.abort();
        } catch {}
      };
      signal.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => {
        signal.removeEventListener('abort', abort);
        resolve(result);
      };
      tx.onabort = () => {
        signal.removeEventListener('abort', abort);
        reject(
          signal.aborted
            ? (signal.reason ?? Error('Plugin storage aborted'))
            : (tx.error ?? Error('Plugin storage aborted'))
        );
      };
      tx.onerror = () => {
        signal.removeEventListener('abort', abort);
        reject(tx.error ?? r.error ?? Error('Plugin storage failed'));
      };
      r.onsuccess = () => {
        try {
          result = work(r.result, s, id);
        } catch (e) {
          abort();
          reject(e);
        }
      };
    });
  }
  return {
    get: (key) => transaction(key, 'readonly', (v) => (v === undefined ? undefined : JSON.parse(v))),
    set: (key, value) =>
      transaction(key, 'readwrite', (_, s, id) => {
        s.put(storedJson(value), id);
      }),
    delete: (key) =>
      transaction(key, 'readwrite', (_, s, id) => {
        s.delete(id);
      }),
    update: (key, expected, value) =>
      transaction(key, 'readwrite', (old, s, id) => {
        if (old !== (expected === undefined ? undefined : storedJson(expected))) return false;
        if (value === undefined) s.delete(id);
        else s.put(storedJson(value), id);
        return true;
      }),
  };
}
