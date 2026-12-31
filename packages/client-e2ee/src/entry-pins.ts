import { Effect, Result } from 'effect';
import {
  PersonalHostError,
  verifyPersonalOffer,
  type PersonalPairingOffer,
} from '@lody/e2ee-client';

/** One exact installation of this device, by its public identifiers in lowercase hex. */
export type PinnedIdentity = {
  readonly device: string;
  readonly deviceId: string;
  readonly installationId: string;
};
export type PersonalAccessLossCode = 'e2ee_device_revoked' | 'e2ee_member_removed';
type Pin = {
  version: 1;
  accountId: string;
  offer: PersonalPairingOffer;
  phase: 'pending' | 'ready' | 'cancelled';
  /** A team-member join's identity offer; absent for a personal device pairing. */
  kind?: 'member';
  /**
   * A confirmed access loss of the identity this workspace had here. `erase` names the exact
   * installations whose protection key is still to be deleted; it is written in the
   * transaction that stops routing and cleared only after deletion, so a restart resumes it.
   */
  lost?: { code: PersonalAccessLossCode; installationId?: string; erase: PinnedIdentity[] };
};
const sameIdentity = (a: PinnedIdentity, b: PinnedIdentity) =>
  a.device === b.device && a.deviceId === b.deviceId && a.installationId === b.installationId;
export const samePersonalOffer = (a: PersonalPairingOffer, b: PersonalPairingOffer) =>
  (
    [
      'version',
      'workspaceId',
      'genesisHash',
      'genesisRecordHex',
      'endorser',
      'membershipId',
      'pairingSessionId',
    ] as const
  ).every((field) => a[field] === b[field]);
/** One compatibility predicate for read admission and the transaction's CAS recheck. */
export function assertPersonalEntryOffer(old: Pin | null, offer: PersonalPairingOffer): void {
  if (
    old &&
    (old.offer.genesisHash !== offer.genesisHash ||
      old.offer.genesisRecordHex !== offer.genesisRecordHex ||
      ((old.phase === 'pending' || old.phase === 'ready') && !samePersonalOffer(old.offer, offer)))
  )
    throw new PersonalHostError({ code: 'conflict' });
}
const failure = () => new PersonalHostError({ code: 'storage' });
const parseLost = (raw: unknown): NonNullable<Pin['lost']> => {
  const { code, installationId, erase } = (raw ?? {}) as {
    code?: unknown;
    installationId?: unknown;
    erase?: unknown;
  };
  if (installationId !== undefined && typeof installationId !== 'string') throw failure();
  if ((code !== 'e2ee_device_revoked' && code !== 'e2ee_member_removed') || !Array.isArray(erase))
    throw failure();
  return {
    code,
    ...(installationId === undefined ? {} : { installationId }),
    erase: erase.map((row: Partial<Record<keyof PinnedIdentity, unknown>> | null) => {
      const { device, deviceId, installationId } = row ?? {};
      if (
        typeof device !== 'string' ||
        typeof deviceId !== 'string' ||
        typeof installationId !== 'string'
      )
        throw failure();
      return { device, deviceId, installationId };
    }),
  };
};
const parse = (raw: unknown, accountId: string, workspaceId: string): Pin | null => {
  if (raw === undefined) return null;
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('version' in raw) ||
    raw.version !== 1 ||
    !('accountId' in raw) ||
    raw.accountId !== accountId ||
    !('offer' in raw) ||
    !('phase' in raw) ||
    !['pending', 'ready', 'cancelled'].includes(String(raw.phase)) ||
    ('kind' in raw && raw.kind !== 'member')
  )
    throw failure();
  const candidate = raw.offer as PersonalPairingOffer;
  const valid = verifyPersonalOffer(candidate);
  if (Result.isFailure(valid) || candidate.workspaceId !== workspaceId) throw failure();
  return {
    version: 1,
    accountId,
    offer: { ...candidate },
    phase: raw.phase as Pin['phase'],
    ...('kind' in raw ? { kind: 'member' as const } : {}),
    ...('lost' in raw ? { lost: parseLost(raw.lost) } : {}),
  };
};
interface CachedIdbHandle {
  readonly withDatabase: <A>(
    work: (db: IDBDatabase) => Promise<A>
  ) => Effect.Effect<A, PersonalHostError>;
  readonly close: () => void;
}
function makeCachedIdbHandle(databaseName: string): CachedIdbHandle {
  let cachedDb: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase> | null = null;
  let cachedFactory: IDBFactory | null = null;
  let epoch = 0;

  const close = () => {
    epoch++;
    opening = null;
    const db = cachedDb;
    cachedDb = null;
    if (db) {
      try {
        db.close();
      } catch {}
    }
  };

  const openDatabase = (): Promise<IDBDatabase> => {
    const factory = indexedDB;
    if (cachedFactory !== factory) {
      close();
      cachedFactory = factory;
    }
    if (cachedDb) return Promise.resolve(cachedDb);
    if (opening) return opening;
    const startEpoch = epoch;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      let finished = false;
      const request = factory.open(databaseName, 1);
      request.onupgradeneeded = (event) => {
        if (event.oldVersion !== 0) {
          request.transaction?.abort();
          return;
        }
        request.result.createObjectStore('pins');
      };
      request.onerror = request.onblocked = () => {
        finished = true;
        if (opening === pending) opening = null;
        reject(failure());
      };
      request.onsuccess = () => {
        const value = request.result;
        if (opening === pending) opening = null;
        if (finished) {
          value.close();
          return;
        }
        finished = true;
        if (
          epoch !== startEpoch ||
          cachedFactory !== factory ||
          value.objectStoreNames.length !== 1 ||
          !value.objectStoreNames.contains('pins')
        ) {
          value.close();
          reject(failure());
          return;
        }
        value.onversionchange = () => {
          if (cachedDb === value) cachedDb = null;
          value.close();
        };
        value.onclose = () => {
          if (cachedDb === value) cachedDb = null;
        };
        cachedDb = value;
        resolve(value);
      };
    });
    opening = pending;
    return pending;
  };

  const withDatabase = <A>(work: (db: IDBDatabase) => Promise<A>) =>
    Effect.tryPromise({
      try: async () => {
        const db = await openDatabase();
        try {
          return await work(db);
        } catch (cause) {
          if (cause instanceof PersonalHostError) throw cause;
          if (
            cause instanceof DOMException &&
            cause.name === 'InvalidStateError' &&
            cachedDb === db
          ) {
            cachedDb = null;
            const reopened = await openDatabase();
            return await work(reopened);
          }
          throw cause;
        }
      },
      catch: (cause) => (cause instanceof PersonalHostError ? cause : failure()),
    });

  return { withDatabase, close };
}
/** Public desktop pins only; neither this routing index nor its phase grants approval. */
export function personalEntryPins(databaseName: string) {
  const { withDatabase, close } = makeCachedIdbHandle(databaseName);

  const transact = <A>(
    accountId: string,
    workspaceId: string,
    write: boolean,
    work: (old: Pin | null) => { result: A; next?: Pin }
  ) =>
    withDatabase(
      (db) =>
        new Promise<A>((resolve, reject) => {
          const tx = db.transaction('pins', write ? 'readwrite' : 'readonly'),
            store = tx.objectStore('pins'),
            key = JSON.stringify([accountId, workspaceId]);
          let result: A,
            complete = false,
            error: unknown;
          const abort = (cause: unknown) => {
            error = cause;
            tx.abort();
          };
          tx.onabort = () => reject(error ?? failure());
          tx.oncomplete = () => (complete ? resolve(result) : reject(failure()));
          const read = store.get(key);
          read.onsuccess = () => {
            try {
              const next = work(parse(read.result, accountId, workspaceId));
              result = next.result;
              if (!next.next) {
                complete = true;
                return;
              }
              const put = store.put(next.next, key);
              put.onsuccess = () => {
                const back = store.get(key);
                back.onsuccess = () => {
                  try {
                    const saved = parse(back.result, accountId, workspaceId);
                    if (JSON.stringify(saved) !== JSON.stringify(next.next)) throw failure();
                    complete = true;
                  } catch (cause) {
                    abort(cause);
                  }
                };
              };
            } catch (cause) {
              abort(cause);
            }
          };
        })
    );
  const listAccountPins = (accountId: string) =>
    withDatabase(
      (db) =>
        new Promise<{
          readonly ready: Pin[];
          /** Workspaces with a lost identity whose protection key is still to be deleted. */
          readonly erasing: string[];
          readonly corruptWorkspaceIds: ReadonlySet<string>;
        }>((resolve, reject) => {
          const tx = db.transaction('pins', 'readonly'),
            store = tx.objectStore('pins'),
            ready: Pin[] = [],
            erasing: string[] = [],
            corruptWorkspaceIds = new Set<string>();
          const cursor = store.openCursor();
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) return;
            let key: unknown;
            try {
              key = JSON.parse(String(row.key));
            } catch {
              key = null;
            }
            if (
              Array.isArray(key) &&
              key.length === 2 &&
              key[0] === accountId &&
              typeof key[1] === 'string'
            ) {
              try {
                const pin = parse(row.value, accountId, key[1]);
                if (pin?.phase === 'ready') ready.push(pin);
                if (pin?.lost?.erase.length) erasing.push(key[1]);
              } catch {
                corruptWorkspaceIds.add(key[1]);
              }
            }
            row.continue();
          };
          tx.oncomplete = () => resolve({ ready, erasing, corruptWorkspaceIds });
          tx.onabort = tx.onerror = () => reject(failure());
        })
    );
  return {
    read: (accountId: string, workspaceId: string) =>
      transact(accountId, workspaceId, false, (old) => ({ result: old })),
    /**
     * Every `ready` pin of this account, for an approving device that has not opened
     * all of its workspaces in this process. A malformed pin is skipped here; reading
     * that workspace still refuses it.
     */
    listReady: (accountId: string) => Effect.map(listAccountPins(accountId), ({ ready }) => ready),
    listAccountPins,
    close,
    /** A new member request can replace only the installation whose membership ended.
     * Older pins kept just the confirmed code after erasure, until the next ready pin. */
    confirmsMemberRemoval: (
      accountId: string,
      next: PersonalPairingOffer,
      installationId: string
    ) =>
      transact(accountId, next.workspaceId, false, (pin) => ({
        result:
          pin?.phase === 'pending' &&
          pin.kind === 'member' &&
          samePersonalOffer(pin.offer, next) &&
          pin.lost?.code === 'e2ee_member_removed' &&
          (pin.lost.installationId !== undefined
            ? pin.lost.installationId === installationId
            : pin.lost.erase.length === 0 ||
              pin.lost.erase.some((row) => row.installationId === installationId)),
      })),
    prepare: (accountId: string, offer: PersonalPairingOffer, kind?: 'member') =>
      transact(accountId, offer.workspaceId, true, (old) => {
        if (Result.isFailure(verifyPersonalOffer(offer)))
          throw new PersonalHostError({ code: 'invalid-input' });
        assertPersonalEntryOffer(old, offer);
        // The same identity offer is never both a pairing and a member join.
        if (old && (old.phase === 'pending' || old.phase === 'ready') && old.kind !== kind)
          throw new PersonalHostError({ code: 'conflict' });
        if (old?.phase === 'ready') return { result: undefined };
        const next: Pin = {
          version: 1,
          accountId,
          offer: { ...offer },
          phase: 'pending',
          ...(kind ? { kind } : {}),
          ...(old?.lost ? { lost: old.lost } : {}),
        };
        return { result: undefined, next };
      }),
    finish: (accountId: string, offer: PersonalPairingOffer, phase: 'ready' | 'cancelled') =>
      transact(accountId, offer.workspaceId, true, (old) => {
        if (!old || !samePersonalOffer(old.offer, offer))
          throw new PersonalHostError({ code: 'conflict' });
        const { lost, ...pin } = old;
        // A new admitted identity supersedes the loss; an unfinished deletion stays listed.
        const keep = lost && (phase === 'cancelled' || lost.erase.length > 0);
        return { result: undefined, next: { ...pin, phase, ...(keep ? { lost } : {}) } };
      }),
    /**
     * Confirmed access loss: stop routing exactly this ready offer, keeping the offer and so
     * its genesis. One transaction, unlike read-then-`finish`: a pin another tab has moved on
     * (pending again, or another offer) is never overwritten. `lost` also records which
     * installation's protection key must be deleted; an earlier loss may already have
     * cancelled the pin without naming it.
     */
    retire: (
      accountId: string,
      offer: PersonalPairingOffer,
      allowPending = false,
      lost?: { readonly code: PersonalAccessLossCode; readonly identity: PinnedIdentity }
    ) =>
      transact(accountId, offer.workspaceId, true, (old) => {
        if (
          !old ||
          !samePersonalOffer(old.offer, offer) ||
          (old.phase === 'pending' && !allowPending) ||
          (old.phase === 'cancelled' && !lost)
        )
          return { result: undefined };
        const { lost: earlier, ...pin } = old;
        const erase = earlier?.erase ?? [];
        const recorded = lost
          ? {
              code: lost.code,
              installationId: lost.identity.installationId,
              erase: erase.some((row) => sameIdentity(row, lost.identity))
                ? erase
                : [...erase, { ...lost.identity }],
            }
          : earlier;
        return {
          result: undefined,
          next: { ...pin, phase: 'cancelled' as const, ...(recorded ? { lost: recorded } : {}) },
        };
      }),
    /** The protection key of exactly this lost installation is gone. */
    erased: (accountId: string, workspaceId: string, identity: PinnedIdentity) =>
      transact(accountId, workspaceId, true, (old) => {
        if (!old?.lost) return { result: undefined };
        const { lost, ...pin } = old;
        const erase = lost.erase.filter((row) => !sameIdentity(row, identity));
        const keep = pin.phase !== 'ready' || erase.length > 0;
        return {
          result: undefined,
          next: { ...pin, ...(keep ? { lost: { ...lost, erase } } : {}) },
        };
      }),
  };
}
export type PersonalEntryPins = ReturnType<typeof personalEntryPins>;
