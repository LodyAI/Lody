import type { RepoClient, RoomKey } from '@loro-dev/loro-repo-client';
import type { ExternalFlockDocFeed, ExternalFlockDocsAdapter } from 'loro-repo';
import {
  nativeLocalImportOptions,
  nativeRoomEncryption,
  observeFlock,
  observeFlockRegisters,
  syncNativeColdRooms,
  withNativeWriter,
} from './native-repo';
import { registersToBundle, type FlockExportBundle } from '../native-flock-bundle';

/** Type-only loro-repo use keeps its WASM out of the Electron main bundle. */
const CAPABILITY = 'loro-external-flock-docs-v1' as const;

/** Commits replica payloads: UTF-8 export bundles or complete Flock files. */
export async function commitFlockPayloads(
  client: RepoClient,
  namespace: string,
  flockDocId: string,
  payloads: readonly Uint8Array[]
) {
  const room = { kind: 'flock' as const, id: flockDocId };
  const local = nativeLocalImportOptions(client, namespace);
  for (const payload of payloads)
    await withNativeWriter(client, namespace, () =>
      client.importRoomState(namespace, room, {
        ...(payload[0] === 0x7b ? { updates: [payload] } : { snapshot: payload }),
        ...local,
      })
    );
}

/** Register view of one named Flock document (creates the room if needed). */
export async function observeNativeFlockDoc(
  client: RepoClient,
  namespace: string,
  flockDocId: string,
  listener: Parameters<typeof observeFlockRegisters>[3]
) {
  const room = { kind: 'flock' as const, id: flockDocId };
  await client.createRoom(namespace, room, nativeRoomEncryption(client, namespace));
  await syncNativeColdRooms(client, namespace, [room], { once: true });
  return observeFlockRegisters(client, namespace, room, listener);
}

/**
 * Key-state view of one named Flock room for a reader that keeps no replica (a
 * Code Collab file index): the room is pulled once, bounded, then observed.
 */
export async function observeNativeFlockRows(
  client: RepoClient,
  namespace: string,
  flockDocId: string,
  listener: Parameters<typeof observeFlock>[4]
) {
  const room = { kind: 'flock' as const, id: flockDocId };
  await client.createRoom(namespace, room, nativeRoomEncryption(client, namespace));
  await syncNativeColdRooms(client, namespace, [room], { once: true });
  return observeFlock(client, namespace, room, [], listener);
}

/**
 * Owner of selected named Flock documents for a LoroRepo in this process. Each
 * open replica has one register observation on the shared connection; a
 * reload after reconnect delivers the whole room again, which merges by clock.
 * `fileToBundle` converts a raw room file (the caller's Flock WASM).
 */
export function createNativeFlockDocs(
  client: RepoClient,
  namespace: string,
  owns: (flockDocId: string) => boolean,
  fileToBundle: (file: Uint8Array) => FlockExportBundle,
  /** Local retention of a room (Code Collab file index); set once per room per process. */
  retentionMs?: (flockDocId: string) => number | undefined
): ExternalFlockDocsAdapter {
  const retained = new Set<string>();
  const retain = async (flockDocId: string) => {
    const ttlMs = retentionMs?.(flockDocId);
    if (ttlMs === undefined || retained.has(flockDocId)) return;
    // The commit already succeeded; a failed expiry is set on the next commit instead.
    const set = await setNativeRoomExpiry(
      client,
      namespace,
      { kind: 'flock', id: flockDocId },
      ttlMs
    ).catch(() => false);
    if (set) retained.add(flockDocId);
  };
  return {
    capability: CAPABILITY,
    owns,
    async open(flockDocId, onChange): Promise<ExternalFlockDocFeed> {
      let snapshot: Uint8Array | undefined;
      const observation = await observeNativeFlockDoc(client, namespace, flockDocId, (event) => {
        if (event.kind === 'snapshot') {
          if (snapshot === undefined) snapshot = event.file;
          else onChange(fileToBundle(event.file));
        } else if (event.kind === 'changes' && event.registers.length) {
          onChange(registersToBundle(event.registers));
        }
      });
      try {
        await observation.ready;
      } catch (error) {
        await observation.release().catch(() => {});
        throw error;
      }
      return { snapshot, close: () => observation.release() };
    },
    commit: async (flockDocId, payloads) => {
      await commitFlockPayloads(client, namespace, flockDocId, payloads);
      await retain(flockDocId);
    },
  };
}

type ExpiringClient = RepoClient & {
  setRoomExpiry?: (namespace: string, room: RoomKey, ttlMs: number | null) => Promise<unknown>;
};
/**
 * The engine's room expiry (`room_expiry`): the room is deleted locally `ttlMs`
 * after its last change and stops syncing; its stream keeps the same TTL. An
 * engine without the request keeps the room, as before; false then.
 */
export async function setNativeRoomExpiry(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  ttlMs: number
) {
  const expiring = client as ExpiringClient;
  if (typeof expiring.setRoomExpiry !== 'function') return false;
  let supported = expirySupport.get(client);
  if (!supported) {
    supported = client.engineInfo().then((info) => info.capabilities.includes('room_expiry'));
    expirySupport.set(client, supported);
    supported.catch(() => expirySupport.delete(client));
  }
  if (!(await supported)) return false;
  await expiring.setRoomExpiry(namespace, room, ttlMs);
  return true;
}
const expirySupport = new WeakMap<RepoClient, Promise<boolean>>();
