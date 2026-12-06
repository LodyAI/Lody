import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  createLodyWorkspaceRoutes,
  META_ROOM,
  type RepoClient,
  type RoomKey,
} from '@loro-dev/loro-repo-client';
import { encryptedWorkspaceNamespace } from '../workspace-streams-content';
import { forgetDeclaredDocRooms } from './native-docs';
import {
  MIGRATIONS_ROOM,
  nativeRoomEncryption,
  setNativeNamespaceEncryption,
  setNativeNamespaceReceiveHalted,
  setNativeNamespaceRemote,
  setNativeNamespaceWriter,
  setNativeWriterState,
} from './native-repo';
import { fileLocksLegacy } from './file-lock';
import {
  NATIVE_LOCAL_ONLY_DOC_PREFIXES,
  NATIVE_LOCAL_ONLY_FLOCK_PREFIXES,
  nativeFlockDocIds,
} from '../native-workspace-meta-ipc';
import { getMachineFlockDocId } from '../machine-flock';
import type { MachineId, WorkspaceId } from '../ids';
import { recordNativeNamespace } from './native-diagnostics';

/**
 * Connects one encrypted workspace's native namespace to its encrypted content
 * bucket, with content keys held by the engine's own keyring
 * (specs/native-engine-cloud-e2ee.md, phase 1). The caller (Electron main or the
 * daemon) attaches only after authenticated mode classification and content-open
 * admission; nothing here decides authority.
 */

export interface NativeContentToken {
  readonly token: string;
  readonly bucketId: string;
  readonly gatewayBaseUrl: string;
  readonly expiresIn: number;
}

export interface NativePendingWipe {
  read(): Promise<boolean>;
  write(): Promise<void>;
  clear(): Promise<void>;
}

export interface NativeEncryptedWorkspaceOptions {
  readonly client: RepoClient;
  readonly workspaceId: string;
  readonly genesisHash: string;
  readonly writer: string;
  readonly contentToken: (rejectedToken?: string) => Promise<NativeContentToken>;
  readonly syncKeyring: () => Promise<{ readonly mayWrite: boolean }>;
  readonly pendingWipe: NativePendingWipe;
  readonly identities: NativeLocalIdentities;
  /**
   * The engine holds a room it cannot open yet: an unknown key or a writer the
   * installed ledger does not admit (a rotation or admission the Streams data
   * reached first). The caller runs its spaced ledger and key catch-up, after
   * which the notification table reinstalls; forged frames never trigger it.
   */
  readonly onOpenPending?: () => void;
  /** This process's own machine, whose Machine Flock stays live like the workspace's. */
  readonly machineId?: string;
  /** Runs `retry` after `delayMs` and returns its cancellation; a timer by default. */
  readonly scheduleRetry?: (retry: () => void, delayMs: number) => () => void;
  /** An attempt to configure the content remote failed; it is retried on the backoff. */
  readonly onRemoteConfigureFailure?: (error: unknown) => void;
  /**
   * Installing keys failed (the account not open yet, a failed key round). The
   * attachment stays: the writer waits as after a host restart, and the install
   * is retried on the same backoff and on every refresh.
   */
  readonly onInstallFailure?: (error: unknown) => void;
  /**
   * `false` makes live rooms read over SSE (`LODY_LORO_STREAMS_WS_ENABLED` off, see
   * `isNativeLoroStreamsWebSocketEnabled`); otherwise the engine keeps its WebSocket default.
   */
  readonly webSocket?: boolean;
  readonly isHalted?: () => boolean;
  readonly onHandleCreated?: (handle: NativeEncryptedWorkspace) => void;
}

export function nativeLiveRooms(workspaceId: string, machineId?: string): RoomKey[] {
  const flocks = nativeFlockDocIds(workspaceId);
  if (machineId)
    flocks.push(getMachineFlockDocId(workspaceId as WorkspaceId, machineId as MachineId));
  return [META_ROOM, ...flocks.map((id) => ({ kind: 'flock' as const, id }))];
}

const OPEN_PENDING_KINDS: ReadonlySet<string> = new Set([
  'unknown_key',
  'unauthorized',
  'missing_provider',
]);

export const NATIVE_CONTENT_REMOTE_ID = 'e2ee-content';

export const NATIVE_ENCRYPTED_SNAPSHOT_POLICY = {
  quietMs: 30_000,
  minUpdateBytes: 1024 * 1024,
  maxUpdateBytes: 4 * 1024 * 1024,
} as const;

/**
 * An unconfigured remote (no content token yet: offline, or a refused grant) is
 * retried on this backoff while attached, doubling up to 30 seconds. Nothing
 * else signals that the network is back, and until the remote is configured
 * nothing uploads or pulls, so a longer wait would hold every offline write
 * for minutes after reconnecting. Each attempt is one token request.
 */
const REMOTE_RETRY_FIRST_MS = 1_000;
const REMOTE_RETRY_MAX_MS = 30_000;
const timerRetry = (retry: () => void, delayMs: number) => {
  const timer = setTimeout(retry, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** A device that may write ranks above read-only ones, so appends never use a read-only token. */
const WRITER_TOKEN_PRIORITY = 200;
const READER_TOKEN_PRIORITY = 100;

const identityGeneration = new WeakMap<RepoClient, Map<string, number>>();
const identityInFlightHalt = new WeakMap<RepoClient, Map<string, Promise<void>>>();
const identityKey = (workspaceId: string, writer: string) => `${workspaceId}\0${writer}`;
const currentIdentityGeneration = (client: RepoClient, workspaceId: string, writer: string) =>
  identityGeneration.get(client)?.get(identityKey(workspaceId, writer)) ?? 0;
const bumpIdentityGeneration = (client: RepoClient, workspaceId: string, writer: string) => {
  let byKey = identityGeneration.get(client);
  if (!byKey) identityGeneration.set(client, (byKey = new Map()));
  const key = identityKey(workspaceId, writer);
  const next = (byKey.get(key) ?? 0) + 1;
  byKey.set(key, next);
  return next;
};
const trackIdentityInFlightHalt = (
  client: RepoClient,
  workspaceId: string,
  writer: string,
  work: Promise<void>
) => {
  let byKey = identityInFlightHalt.get(client);
  if (!byKey) identityInFlightHalt.set(client, (byKey = new Map()));
  const key = identityKey(workspaceId, writer);
  const tracked = work.finally(() => {
    if (byKey?.get(key) === tracked) byKey.delete(key);
  });
  byKey.set(key, tracked);
  return tracked;
};
const awaitIdentityInFlightHalt = async (
  client: RepoClient,
  workspaceId: string,
  writer: string
) => {
  const inflight = identityInFlightHalt.get(client)?.get(identityKey(workspaceId, writer));
  if (inflight) await inflight.catch(() => {});
};

/**
 * The pending-wipe marker of one workspace, in the engine's data directory. It is
 * machine-wide, beside the namespace it guards: whichever process connects next
 * finishes the wipe, and erasing a member's identity directory cannot lose it.
 */
export function nativePendingWipeMarker(dataDir: string, workspaceId: string): NativePendingWipe {
  const file = join(dataDir, 'pending-wipes', `${Buffer.from(workspaceId).toString('hex')}.json`);
  return {
    read: () =>
      readFile(file).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        }
      ),
    async write() {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.pending`;
      const handle = await open(temporary, 'w', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ workspaceId }));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file);
    },
    clear: () =>
      unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      }),
  };
}

/**
 * The identities of this installation that use one workspace's namespace: each
 * attaching process records its writer (`personal:<key>` or `machine:<key>`), in
 * the engine's data directory beside the namespace. Entries are only candidates:
 * whether one is still a current device is decided against a verified ledger.
 */
export interface NativeLocalIdentities {
  record(writer: string): Promise<void>;
  /** The recorded writers. */
  list(): Promise<string[]>;
  /**
   * Device revocation, decided under a machine-wide lock: forgets `writer` and
   * returns true (wipe) unless another recorded identity is current. `stillCurrent`
   * answers from the caller's verified ledger. The lock serializes two processes'
   * revocations, so the later one sees the earlier one's entry gone and wipes.
   */
  decideRevocation(
    writer: string,
    stillCurrent: (writers: readonly string[]) => Promise<boolean>
  ): Promise<boolean>;
  /** Forgets every identity (the namespace was dropped). */
  clear(): Promise<void>;
}

/** The signing public key a native writer name carries (`<kind>:<hex key>`). */
export const nativeWriterSigningKey = (writer: string) => writer.slice(writer.indexOf(':') + 1);

export function nativeLocalIdentities(dataDir: string, workspaceId: string): NativeLocalIdentities {
  const root = join(dataDir, 'identities');
  const dir = join(root, Buffer.from(workspaceId).toString('hex'));
  const file = (writer: string) => join(dir, `${Buffer.from(writer).toString('hex')}.json`);
  const forget = (writer: string) =>
    unlink(file(writer)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  const list = async () => {
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    return names
      .filter((name) => name.endsWith('.json'))
      .map((name) => Buffer.from(name.slice(0, -'.json'.length), 'hex').toString())
      .filter(Boolean);
  };
  return {
    async record(writer) {
      if ((await list()).includes(writer)) return;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temporary = `${file(writer)}.${process.pid}.pending`;
      const handle = await open(temporary, 'w', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ writer }));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, file(writer));
    },
    list,
    decideRevocation: (writer, stillCurrent) =>
      fileLocksLegacy.withLock(
        `native-revocation-${Buffer.from(workspaceId).toString('hex')}`,
        async () => {
          const others = (await list()).filter((other) => other !== writer);
          const keep = others.length > 0 && (await stillCurrent(others));
          await forget(writer);
          return !keep;
        },
        { locksDir: join(root, 'locks') }
      ),
    clear: () => rm(dir, { recursive: true, force: true }),
  };
}

/**
 * Removes the namespace now, or, when the host is unreachable (removal while it is
 * down), as soon as the connection is back. The marker is durable first, so a
 * process exit meanwhile leaves it to the next start's sweep.
 */
export async function wipeNativeNamespace(
  options: Pick<
    NativeEncryptedWorkspaceOptions,
    'client' | 'workspaceId' | 'pendingWipe' | 'identities'
  >
) {
  await options.pendingWipe.write();
  try {
    await finishNativeWipe(options);
  } catch (error) {
    let finishing = false;
    const off = options.client.onConnectionStateChange((state) => {
      if (state !== 'connected' || finishing) return;
      finishing = true;
      finishNativeWipe(options).then(off, () => {
        finishing = false;
      });
    });
    throw error;
  }
}

/**
 * Finishes every pending wipe recorded in `dataDir` (a removal while the host was
 * down or the drop failed): the first connection after it finishes the drop.
 */
export async function finishPendingNativeWipes(client: RepoClient, dataDir: string) {
  const names = await readdir(join(dataDir, 'pending-wipes')).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const workspaceId = Buffer.from(name.slice(0, -'.json'.length), 'hex').toString();
    if (!workspaceId) continue;
    const pendingWipe = nativePendingWipeMarker(dataDir, workspaceId);
    const identities = nativeLocalIdentities(dataDir, workspaceId);
    await finishNativeWipe({ client, workspaceId, pendingWipe, identities }).catch(() => {});
  }
}

/**
 * Kept in the engine's local migrations room (never synced) from the first
 * attach until the content remote is configured: until then the engine has no
 * remote to count this namespace's local writes against.
 */
const REMOTE_UNCONFIGURED_KEY = ['remote-unconfigured', NATIVE_CONTENT_REMOTE_ID];

async function contentRemoteStatuses(client: RepoClient, workspaceId: string) {
  return client
    .getRemoteStatus(workspaceId, NATIVE_CONTENT_REMOTE_ID)
    .catch(() => [] as Awaited<ReturnType<RepoClient['getRemoteStatus']>>);
}

/**
 * Rows of an encrypted workspace this installation's engine has not uploaded yet.
 * While any remain, turning the native switch off does not take effect for that
 * workspace: the legacy path never reads the namespace, so the rows would never
 * upload. A namespace attached before its content remote was ever configured
 * (a first native start offline) counts one: its writes cannot be counted yet,
 * and none of them has been uploaded. Nothing is started when the engine was
 * never used here.
 */
export async function nativeEncryptedPendingUpload(
  dataDir: string,
  workspaceId: string,
  connect: () => Promise<{ client: RepoClient }>
): Promise<number> {
  if (!existsSync(dataDir)) return 0;
  const { client } = await connect();
  const statuses = await contentRemoteStatuses(client, workspaceId);
  if (statuses.length === 0) {
    await client.createRoom(workspaceId, MIGRATIONS_ROOM, 'plaintext').catch(() => {});
    const marker = await client
      .flockGet(workspaceId, MIGRATIONS_ROOM, REMOTE_UNCONFIGURED_KEY)
      .catch(() => ({ found: false }));
    return marker.found ? 1 : 0;
  }
  return statuses.reduce((total, status) => total + status.pendingOutbox, 0);
}

export interface NativeEncryptedWorkspace {
  /**
   * Re-installs keys and policy after any trigger of the notification table: a
   * new epoch, a ledger advance, a lost permission. Serialized; idempotent.
   */
  refresh(): Promise<void>;
  haltSealing(): Promise<void>;
  /**
   * Removes this workspace's content from the device after credential-confirmed
   * member removal: writes the pending-wipe marker, clears the keyring,
   * removes the remote and drops the namespace. Only a successful drop clears the
   * marker; with the host unreachable it finishes once the connection is back.
   */
  wipe(): Promise<void>;
  /**
   * This process's device was revoked while the member stays: only its writer
   * leaves the keyring (its rows wait unsealed). Another device of the member on
   * this installation keeps using the namespace, so nothing is dropped.
   */
  retireWriter(): Promise<void>;
  /**
   * After this device's recorded revocation: whether the namespace must be wiped
   * because no other identity of this installation is current. Owner decision A
   * (2026-11-22); see {@link NativeLocalIdentities.decideRevocation}.
   */
  decideRevocation(
    stillCurrent: (writers: readonly string[]) => Promise<boolean>
  ): Promise<boolean>;
  /** Stops reinstalling on reconnect. Keys stay: another process may share the namespace. */
  close(): void;
}

type TokenSource = NativeEncryptedWorkspaceOptions['contentToken'];
/**
 * The client replays a registration after every reconnect and cannot remove one,
 * so each namespace registers once per client and serves the current attachment's
 * tokens. A closed attachment (account switch, wipe) serves none.
 */
const tokenSlots = new WeakMap<RepoClient, Map<string, { source?: TokenSource }>>();
async function serveTokens(
  client: RepoClient,
  workspaceId: string,
  source: TokenSource,
  mayWrite: boolean
) {
  let slots = tokenSlots.get(client);
  if (!slots) tokenSlots.set(client, (slots = new Map()));
  const known = slots.get(workspaceId);
  if (known) {
    known.source = source;
    return known;
  }
  const slot: { source?: TokenSource } = { source };
  slots.set(workspaceId, slot);
  await client.registerAuthProvider({
    domains: [workspaceId],
    remoteIds: [NATIVE_CONTENT_REMOTE_ID],
    priority: mayWrite ? WRITER_TOKEN_PRIORITY : READER_TOKEN_PRIORITY,
    getToken: async ({ rejectedToken }) => {
      if (!slot.source) throw new Error('native_content_token_unavailable');
      const grant = await slot.source(rejectedToken ?? undefined);
      return { token: grant.token, expiresInMs: grant.expiresIn * 1000 };
    },
  });
  return slot;
}

/**
 * Finishes an interrupted wipe: also for a removed workspace that never attaches
 * again. Every step is idempotent; only a completed drop clears the marker.
 * `dropNamespace` also drops the namespace's keyring, writer bindings and keyring
 * participants, and any connection may send it; `keyringClear` is refused to a
 * connection that never configured the namespace while another process still
 * holds it, so it is not part of the wipe. The remote goes first: removing it after
 * the drop would reopen an empty namespace.
 */
export async function finishNativeWipe(
  options: Pick<
    NativeEncryptedWorkspaceOptions,
    'client' | 'workspaceId' | 'pendingWipe' | 'identities'
  >
) {
  const { client, workspaceId } = options;
  await client.removeRemote(workspaceId, NATIVE_CONTENT_REMOTE_ID).catch(() => {});
  await client.dropNamespace(workspaceId);
  forgetDeclaredDocRooms(client, workspaceId);
  await options.identities.clear();
  await options.pendingWipe.clear();
}

/**
 * Removes one local identity from the namespace after its durable removal receipt.
 * Member removal drops the namespace. Device revocation retires the identity's
 * writer, and drops the namespace only when no other identity of this installation
 * is current (owner decision A, 2026-11-22). The pending-wipe marker is written
 * before the host is reached, so a drop the host cannot take now finishes on the
 * next connection.
 */
export async function removeNativeLocalIdentity(options: {
  readonly workspaceId: string;
  readonly reason: 'member_removed' | 'device_revoked';
  /** This process's attachment, when it has one. */
  readonly handle?: NativeEncryptedWorkspace;
  readonly dataDir: string;
  readonly writer: string;
  /** Whether any of `writers` is a current device in the caller's verified ledger. */
  readonly stillCurrent: (writers: readonly string[]) => Promise<boolean>;
  readonly connect: () => Promise<{ client: RepoClient }>;
}) {
  const { handle, workspaceId } = options;
  const identities = nativeLocalIdentities(options.dataDir, workspaceId);
  if (options.reason === 'device_revoked') {
    const retired = handle?.retireWriter().then(
      () => undefined,
      (cause: unknown) => cause ?? new Error('native_retire_failed')
    );
    const wipe = await identities.decideRevocation(options.writer, options.stillCurrent);
    const failure = await retired;
    if (!wipe) {
      handle?.close();
      if (failure) throw failure;
      return;
    }
  }
  if (handle) return handle.wipe();
  const pendingWipe = nativePendingWipeMarker(options.dataDir, workspaceId);
  await pendingWipe.write();
  const { client } = await options.connect();
  await wipeNativeNamespace({ client, workspaceId, pendingWipe, identities });
}

/**
 * Attaches the namespace. A pending wipe is finished first, before any other
 * request for the namespace: the caller passed content-open admission again (a
 * new pairing), so the workspace then opens from a fresh, empty namespace.
 */
export async function attachNativeEncryptedWorkspace(
  options: NativeEncryptedWorkspaceOptions
): Promise<NativeEncryptedWorkspace> {
  const { client, workspaceId } = options;
  if (await options.pendingWipe.read()) await finishNativeWipe(options);
  setNativeNamespaceEncryption(client, workspaceId, 'encrypted');
  setNativeNamespaceWriter(client, workspaceId, options.writer);
  await options.identities.record(options.writer);
  setNativeWriterState(client, workspaceId, 'pending');
  if ((await contentRemoteStatuses(client, workspaceId)).length === 0) {
    await client.createRoom(workspaceId, MIGRATIONS_ROOM, 'plaintext');
    await client.flockBatch(workspaceId, MIGRATIONS_ROOM, [
      { op: 'put', key: REMOTE_UNCONFIGURED_KEY, value: true },
    ]);
  }

  let serial: Promise<unknown> = Promise.resolve();
  let closed = false;
  let halted = false;
  let everInstalled = false;
  let syncEpoch = 0;
  let myIdentityGen = bumpIdentityGeneration(client, workspaceId, options.writer);
  type LiveRoomHandle = { release(): Promise<{ status: string } | void> };
  type LiveRoomEntry = {
    readonly handle: LiveRoomHandle;
    readonly connGen: number;
  };
  let connectionGen = 0;
  let liveRoomEpoch = 0;
  let slot: { source?: TokenSource } | undefined;
  const activeLiveRooms = new Map<string, LiveRoomEntry>();
  const pendingLiveRoomReleases = new Set<LiveRoomEntry>();
  const liveRoomKey = (room: RoomKey) => `${room.kind}\0${room.id}`;
  let pendingWatch: { unsubscribe(): Promise<void> } | undefined;
  let offState: (() => void) | undefined;
  const isCurrentIdentityGen = () =>
    myIdentityGen === currentIdentityGeneration(client, workspaceId, options.writer);
  const isEffectivelyHalted = () => halted || (options.isHalted?.() ?? false);
  const releaseSingleLiveRoom = async (entry: LiveRoomEntry) => {
    try {
      const result = await entry.handle.release();
      if (
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status !== 'acknowledged' &&
        !(result.status === 'disconnected' && entry.connGen !== connectionGen) &&
        client.connectionState === 'connected'
      ) {
        throw new Error('native_repo_release_unconfirmed');
      }
      pendingLiveRoomReleases.delete(entry);
    } catch (error) {
      if (client.connectionState !== 'connected' || entry.connGen !== connectionGen) {
        pendingLiveRoomReleases.delete(entry);
      } else {
        throw error;
      }
    }
  };
  const drainInterestReleases = async () => {
    liveRoomEpoch += 1;
    for (const [key, entry] of [...activeLiveRooms]) {
      activeLiveRooms.delete(key);
      pendingLiveRoomReleases.add(entry);
    }
    const results = await Promise.allSettled(
      [...pendingLiveRoomReleases].map((entry) => releaseSingleLiveRoom(entry))
    );
    for (const res of results) {
      if (res.status === 'rejected') throw res.reason;
    }
  };
  const pauseRemoteAndSealing = async (pauseOptions: {
    preservePending: boolean;
    haltReceive: boolean;
  }) => {
    cancelRetry?.();
    cancelRetry = undefined;
    if (!isCurrentIdentityGen()) return;
    const work = (async () => {
      if (slot?.source === options.contentToken) slot.source = undefined;
      setNativeNamespaceRemote(client, workspaceId, undefined);
      remoteConfigured = false;
      keyringInstalled = false;
      if (!pauseOptions.preservePending) {
        setNativeWriterState(client, workspaceId, 'read-only');
      }
      const sealPromise = client.keyringHoldSealing(workspaceId, options.writer);
      const receivePromise = pauseOptions.haltReceive
        ? setNativeNamespaceReceiveHalted(client, workspaceId, true)
        : Promise.resolve();
      const interestPromise = drainInterestReleases();
      const [receiveRes, sealRes, interestRes] = await Promise.allSettled([
        receivePromise,
        sealPromise,
        interestPromise,
      ]);
      if (sealRes.status === 'rejected') throw sealRes.reason;
      if (receiveRes.status === 'rejected') throw receiveRes.reason;
      if (interestRes.status === 'rejected') throw interestRes.reason;
    })();
    await trackIdentityInFlightHalt(client, workspaceId, options.writer, work);
  };
  const holdLiveRooms = async (myLiveEpoch: number) => {
    const rooms = nativeLiveRooms(workspaceId, options.machineId);
    for (const room of rooms) {
      if (closed || isEffectivelyHalted() || myLiveEpoch !== liveRoomEpoch) return;
      const key = liveRoomKey(room);
      if (activeLiveRooms.has(key)) continue;
      await client.createRoom(workspaceId, room, nativeRoomEncryption(client, workspaceId));
      if (closed || isEffectivelyHalted() || myLiveEpoch !== liveRoomEpoch) return;
      if (activeLiveRooms.has(key)) continue;
      const connGen = connectionGen;
      const opening = client.beginFlockChangesSubscription(
        workspaceId,
        room,
        [],
        (update) => {
          if (update.kind !== 'gap') return;
          const currentEntry = activeLiveRooms.get(key);
          if (currentEntry?.handle !== opening.handle) return;
          activeLiveRooms.delete(key);
          pendingLiveRoomReleases.add(currentEntry);
          void releaseSingleLiveRoom(currentEntry).catch(() => {});
          if (!closed && !isEffectivelyHalted() && remoteConfigured) {
            void holdLiveRooms(liveRoomEpoch).catch(() => {});
          }
        },
        { snapshot: false }
      );
      const entry: LiveRoomEntry = { handle: opening.handle, connGen };
      if (closed || isEffectivelyHalted() || myLiveEpoch !== liveRoomEpoch) {
        pendingLiveRoomReleases.add(entry);
        void releaseSingleLiveRoom(entry).catch(() => {});
        return;
      }
      activeLiveRooms.set(key, entry);
      try {
        await opening.ready;
      } catch {
        if (activeLiveRooms.get(key) === entry) {
          activeLiveRooms.delete(key);
          pendingLiveRoomReleases.add(entry);
          void releaseSingleLiveRoom(entry).catch(() => {});
        }
      }
    }
  };
  const install = async () => {
    const myEpoch = syncEpoch;
    await awaitIdentityInFlightHalt(client, workspaceId, options.writer);
    if (closed || isEffectivelyHalted()) {
      if (isEffectivelyHalted()) {
        await pauseRemoteAndSealing({ preservePending: false, haltReceive: true }).catch(() => {});
      }
      return;
    }
    myIdentityGen = bumpIdentityGeneration(client, workspaceId, options.writer);
    keyringInstalled = false;
    let mayWrite: boolean;
    try {
      ({ mayWrite } = await options.syncKeyring());
    } catch (error) {
      const haltedNow = isEffectivelyHalted();
      await pauseRemoteAndSealing({
        preservePending: !haltedNow && !everInstalled,
        haltReceive: haltedNow,
      }).catch(() => {});
      throw error;
    }
    if (closed || isEffectivelyHalted() || myEpoch !== syncEpoch) {
      await pauseRemoteAndSealing({
        preservePending: false,
        haltReceive: isEffectivelyHalted(),
      }).catch(() => {});
      return;
    }
    everInstalled = true;
    keyringInstalled = true;
    await setNativeNamespaceReceiveHalted(client, workspaceId, false);
    setNativeWriterState(client, workspaceId, mayWrite ? 'bound' : 'read-only');
    await client.setSnapshotPolicy(workspaceId, {
      ...NATIVE_ENCRYPTED_SNAPSHOT_POLICY,
      enabled: mayWrite,
    });
    if (options.webSocket === false) await client.setLiveTransport(workspaceId, { mode: 'sse' });
    recordNativeNamespace(workspaceId, options.webSocket === false ? 'sse' : 'engine-default');
    if (closed || isEffectivelyHalted() || myEpoch !== syncEpoch) {
      await pauseRemoteAndSealing({
        preservePending: false,
        haltReceive: isEffectivelyHalted(),
      }).catch(() => {});
      return;
    }
    slot = await serveTokens(client, workspaceId, options.contentToken, mayWrite);
    if (!closed && !isEffectivelyHalted() && myEpoch === syncEpoch && !remoteConfigured)
      await configureContentRemote(myEpoch).catch((error: unknown) =>
        options.onRemoteConfigureFailure?.(error)
      );
    if (closed || isEffectivelyHalted() || myEpoch !== syncEpoch) {
      await pauseRemoteAndSealing({
        preservePending: false,
        haltReceive: isEffectivelyHalted(),
      }).catch(() => {});
      return;
    }
    if (remoteConfigured) {
      const myLiveEpoch = liveRoomEpoch;
      void holdLiveRooms(myLiveEpoch).catch(() => {});
    }
  };
  const stopServing = () => {
    closed = true;
    syncEpoch += 1;
    cancelRetry?.();
    cancelRetry = undefined;
    offState?.();
    void pendingWatch?.unsubscribe().catch(() => {});
    if (isCurrentIdentityGen()) {
      if (slot?.source === options.contentToken) slot.source = undefined;
      setNativeNamespaceRemote(client, workspaceId, undefined);
    }
    void drainInterestReleases().catch(() => {});
  };
  const run = <A>(work: () => Promise<A>): Promise<A> => {
    const next = serial.then(work, work);
    serial = next.catch(() => {});
    return next;
  };

  let remoteConfigured = false;
  let keyringInstalled = false;
  let retryDelay = REMOTE_RETRY_FIRST_MS;
  let cancelRetry: (() => void) | undefined;
  const scheduleRetry = options.scheduleRetry ?? timerRetry;
  const armRetry = () => {
    if (closed || halted || (remoteConfigured && keyringInstalled) || cancelRetry) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, REMOTE_RETRY_MAX_MS);
    cancelRetry = scheduleRetry(() => {
      cancelRetry = undefined;
      void reinstall().catch((error: unknown) => options.onInstallFailure?.(error));
    }, delay);
  };
  const reinstall = () => run(install).finally(armRetry);
  const configureContentRemote = async (myEpoch: number) => {
    const grant = await options.contentToken();
    if (closed || isEffectivelyHalted() || myEpoch !== syncEpoch) return;
    await client.configureRemote(workspaceId, {
      remote_id: NATIVE_CONTENT_REMOTE_ID,
      base_url: grant.gatewayBaseUrl,
      bucket: grant.bucketId,
      encrypted: true,
      snapshot_zstd: true,
      aadDomain: encryptedWorkspaceNamespace(options.genesisHash),
      routes: createLodyWorkspaceRoutes(workspaceId, {
        excludePrefixes: ['session-comment-', ...NATIVE_LOCAL_ONLY_DOC_PREFIXES],
        excludeFlockPrefixes: ['lody-migrations', ...NATIVE_LOCAL_ONLY_FLOCK_PREFIXES],
      }),
    });
    if (closed || isEffectivelyHalted() || myEpoch !== syncEpoch) return;
    remoteConfigured = true;
    await client.flockBatch(workspaceId, MIGRATIONS_ROOM, [
      { op: 'delete', key: REMOTE_UNCONFIGURED_KEY },
    ]);
    if (!closed && !isEffectivelyHalted() && myEpoch === syncEpoch)
      setNativeNamespaceRemote(client, workspaceId, NATIVE_CONTENT_REMOTE_ID);
  };

  const handle: NativeEncryptedWorkspace = {
    refresh: () => {
      if (closed) return Promise.resolve();
      halted = false;
      syncEpoch += 1;
      cancelRetry?.();
      cancelRetry = undefined;
      retryDelay = REMOTE_RETRY_FIRST_MS;
      return reinstall();
    },
    haltSealing: async () => {
      halted = true;
      syncEpoch += 1;
      await pauseRemoteAndSealing({ preservePending: false, haltReceive: true });
      void run(async () => {
        if (isEffectivelyHalted() && isCurrentIdentityGen())
          await pauseRemoteAndSealing({ preservePending: false, haltReceive: true });
      }).catch(() => {});
    },
    wipe: () =>
      run(async () => {
        stopServing();
        await wipeNativeNamespace(options);
      }),
    retireWriter: () =>
      run(async () => {
        setNativeWriterState(client, workspaceId, 'retired');
        await client.keyringHoldSealing(workspaceId, options.writer);
        await client.keyringRemoveSigner(workspaceId, options.writer);
      }),
    decideRevocation: (stillCurrent) =>
      options.identities.decideRevocation(options.writer, stillCurrent),
    close: stopServing,
  };
  options.onHandleCreated?.(handle);

  await run(install).catch((error: unknown) => options.onInstallFailure?.(error));
  armRetry();

  pendingWatch = options.onOpenPending
    ? await client
        .subscribeRemoteStatus(
          workspaceId,
          (statuses) => {
            if (closed) return;
            const pending = statuses.some((status) =>
              status.blockedRooms.some(
                (room) => room.direction === 'open' && OPEN_PENDING_KINDS.has(room.kind)
              )
            );
            if (pending) options.onOpenPending?.();
          },
          NATIVE_CONTENT_REMOTE_ID
        )
        .catch(() => undefined)
    : undefined;
  if (closed) {
    void pendingWatch?.unsubscribe().catch(() => {});
  }

  offState = client.onConnectionStateChange((state) => {
    if (closed) return;
    if (state !== 'connected') {
      connectionGen += 1;
      setNativeWriterState(client, workspaceId, 'pending');
      return;
    }
    void reinstall().catch((error: unknown) => options.onInstallFailure?.(error));
  });
  if (closed) {
    offState();
  }

  return handle;
}
