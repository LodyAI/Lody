import { Effect } from 'effect';
import { z } from 'zod';
import type { PrivateState, PrivateKeyPorts } from '@lody/e2ee-client';

const original = z.strictObject({
  version: z.string().regex(/^[0-9a-f]{32}$/),
  sender: z.string().regex(/^[0-9a-f]{64}$/),
  frameHex: z
    .string()
    .min(2786)
    .max(2850)
    .regex(/^[0-9a-f]+$/),
});
const id = z.string().regex(/^[a-f0-9]{32}$/);
const device = z.string().regex(/^[a-f0-9]{64}$/);
export const sharingState = z.strictObject({
  policy: z.strictObject({
    revision: z.number().int().positive(),
    request: id,
    previous: id,
    audience: z.array(z.union([id, z.literal('workspace')])).max(128),
    cuts: z.array(id).min(1).max(128),
    sender: device,
    signature: z.string().regex(/^[0-9a-f]{192}$/),
  }),
  grant: z
    .strictObject({
      sender: device,
      frames: z
        .array(
          z
            .string()
            .min(256)
            .max(4096)
            .regex(/^(?:[0-9a-f]{2})+$/)
        )
        .min(1)
        .max(128),
    })
    .nullable(),
});
const failed = () => new Error('e2ee_private_key_storage');

/** A separate database per installation, outside replaceable document caches.
 * First ciphertext wins across workers. Each operation owns its connection
 * until transaction settlement, including interrupted writers. */
export function privateKeyStore(
  name: string
): Pick<PrivateKeyPorts, 'readLocal' | 'retain' | 'localState' | 'retainedSessions'> {
  const transact = <A>(
    slot: string | IDBKeyRange,
    schema: z.ZodType<A>,
    proposed?: A,
    replace?: (old: A, next: A) => boolean
  ) =>
    Effect.uninterruptible(
      Effect.tryPromise({
        try: () =>
          new Promise<A | null>((resolve, reject) => {
            const opening = indexedDB.open(name, 1);
            let abandoned = false;
            opening.onupgradeneeded = () => opening.result.createObjectStore('originals');
            opening.onerror = opening.onblocked = () => {
              abandoned = true;
              reject(failed());
            };
            opening.onsuccess = () => {
              const db = opening.result;
              try {
                if (abandoned || db.objectStoreNames.length !== 1) throw failed();
                const tx = db.transaction('originals', proposed ? 'readwrite' : 'readonly');
                const store = tx.objectStore('originals');
                let result: A | null = null;
                tx.onabort = () => reject(failed());
                tx.oncomplete = () => resolve(result);
                const request = typeof slot === 'string' ? store.get(slot) : store.getAllKeys(slot);
                request.onsuccess = () => {
                  try {
                    if (request.result !== undefined) result = schema.parse(request.result);
                    if (
                      typeof slot === 'string' &&
                      proposed &&
                      (!result || replace?.(result, proposed))
                    ) {
                      result = schema.parse(proposed);
                      store.put(result, slot);
                    }
                  } catch {
                    tx.abort();
                  }
                };
              } catch {
                reject(failed());
              } finally {
                db.close();
              }
            };
          }),
        catch: failed,
      })
    );
  return {
    retainedSessions: () =>
      transact(IDBKeyRange.bound('policy:ps1_', 'policy:ps1_\uffff'), z.array(z.string())).pipe(
        Effect.map((keys) => (keys ?? []).map((key) => key.slice('policy:'.length)))
      ),
    localState: (session, next) =>
      transact<PrivateState>('policy:' + session, sharingState, next, (old, value) => {
        if (
          old.policy.revision === value.policy.revision &&
          old.policy.signature !== value.policy.signature
        )
          throw failed();
        return (
          value.policy.revision > old.policy.revision ||
          (value.policy.signature === old.policy.signature && !!value.grant)
        );
      }),
    readLocal: (slot) => transact(slot, original),
    retain: (slot, row) =>
      transact(slot, original, { ...row }).pipe(
        Effect.flatMap((winner) => (winner ? Effect.succeed(winner) : Effect.fail(failed())))
      ),
  };
}
