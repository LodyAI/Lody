import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  createLodyWorkspaceRoutes,
  META_ROOM,
  RepoRpcError,
  type RepoClient,
  type RoomKey,
} from '@loro-dev/loro-repo-client';
import { encryptedWorkspaceNamespace } from '../workspace-streams-content';
import { forgetDeclaredDocRooms } from './native-docs';
import {
  clearNativeColdSynced,
  clearNativeNamespaceReceiveHalted,
  MIGRATIONS_ROOM,
  nativeRoomEncryption,
  nativeSupportsRoost,
  notifyNativeNamespaceWipe,
  setNativeNamespaceCloudSynced,
  setNativeNamespaceEncryption,
  setNativeNamespaceReceiveHalted,
  setNativeNamespaceRemote,
  setNativeNamespaceWriter,
  setNativeWriterState,
  withNativeRoostRoute,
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
  readonly syncKeyring: () => Promise<{
    readonly mayWrite: boolean;
    readonly graceRemainingMs?: number;
    readonly graceDeadlineMs?: number;
    readonly sealingHeld?: boolean;
    readonly missingEpochs?: readonly number[];
    readonly sealEpoch?: number;
  }>;
  /**
   * Called when `syncKeyring()` transitions into or out of sealing held due to
   * a missing current key (for example, once the fifteen-minute observation budget expires).
   */
  readonly onSealingHeldChange?: (
    held: boolean,
    report: { readonly missingEpochs?: readonly number[]; readonly sealEpoch?: number }
  ) => void;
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
  /**
   * Offline mode: install local keyring and writer binding so local writes and
   * migrations work, without registering token providers, configuring the
   * content remote, holding live rooms, subscribing to remote status, or
   * scheduling remote retries.
   */
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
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
 * Removes the namespace now, or finishes in the background: as soon as the
 * connection is back when the host is unreachable (removal while it is down), and
 * on a backoff when it cannot release the namespace yet (`NAMESPACE_DROP_BUSY`,
 * a sync on a stalled network), which no reconnect would ever follow. The marker
 * is durable first, so a process exit meanwhile leaves it to the next start's sweep.
 */
export async function wipeNativeNamespace(
  options: Pick<
    NativeEncryptedWorkspaceOptions,
    'client' | 'workspaceId' | 'pendingWipe' | 'identities' | 'scheduleRetry'
  >
) {
  await options.pendingWipe.write();
  try {
    await finishNativeWipe(options);
  } catch (error) {
    finishNativeWipeLater(options, error);
    throw error;
  }
}

const isNamespaceDropBusy = (error: unknown) =>
  error instanceof RepoRpcError && /NAMESPACE_DROP_BUSY/.test(`${error.message} ${error.detail}`);

/** Each namespace has at most one background finisher per client; this hands it a failure. */
const laterWipes = new WeakMap<RepoClient, Map<string, (error: unknown) => void>>();

function finishNativeWipeLater(options: Parameters<typeof wipeNativeNamespace>[0], error: unknown) {
  const { client, workspaceId } = options;
  let byNamespace = laterWipes.get(client);
  if (!byNamespace) laterWipes.set(client, (byNamespace = new Map()));
  const running = byNamespace.get(workspaceId);
  if (running) return running(error);

  let delay = REMOTE_RETRY_FIRST_MS;
  let cancel: (() => void) | undefined;
  let attempting = false;
  let done = false;
  const stop = () => {
    done = true;
    cancel?.();
    off();
    byNamespace.delete(workspaceId);
  };
  const failed = (cause: unknown) => {
    if (done || cancel || !isNamespaceDropBusy(cause)) return;
    cancel = (options.scheduleRetry ?? timerRetry)(() => {
      cancel = undefined;
      void attempt();
    }, delay);
    delay = Math.min(delay * 2, REMOTE_RETRY_MAX_MS);
  };
  const attempt = async () => {
    if (done || attempting) return;
    if (client.connectionState === 'closed') return stop();
    attempting = true;
    cancel?.();
    cancel = undefined;
    try {
      await finishNativeWipe(options, { onlyIfPending: true });
      stop();
    } catch (cause) {
      failed(cause);
    } finally {
      attempting = false;
    }
  };
  const off = client.onConnectionStateChange((state) => {
    if (state === 'connected') void attempt();
    else if (state === 'closed') stop();
  });
  byNamespace.set(workspaceId, failed);
  failed(error);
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
  /** Idempotent serialized halt/resume for upgrade-required stops. */
  setHalted(halted: boolean): Promise<void>;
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
const tokenSlots = new WeakMap<
  RepoClient,
  Map<string, { readonly slot: { source?: TokenSource }; readonly ready: Promise<void> }>
>();
async function serveTokens(
  client: RepoClient,
  workspaceId: string,
  source: TokenSource,
  mayWrite: boolean,
  isAborted: () => boolean,
  onSlotBound: (slot: { source?: TokenSource }) => void
): Promise<{ source?: TokenSource } | undefined> {
  let slots = tokenSlots.get(client);
  if (!slots) tokenSlots.set(client, (slots = new Map()));
  for (;;) {
    if (isAborted()) return undefined;
    const known = slots.get(workspaceId);
    if (known) {
      known.slot.source = source;
      onSlotBound(known.slot);
      try {
        await known.ready;
      } catch {
        if (known.slot.source === source) known.slot.source = undefined;
        if (isAborted()) return undefined;
        continue;
      }
      if (isAborted()) {
        if (known.slot.source === source) known.slot.source = undefined;
        return undefined;
      }
      return known.slot;
    }
    const slot: { source?: TokenSource } = { source };
    onSlotBound(slot);
    const ready = client
      .registerAuthProvider({
        domains: [workspaceId],
        remoteIds: [NATIVE_CONTENT_REMOTE_ID],
        priority: mayWrite ? WRITER_TOKEN_PRIORITY : READER_TOKEN_PRIORITY,
        getToken: async ({ rejectedToken }) => {
          if (!slot.source) throw new Error('native_content_token_unavailable');
          const grant = await slot.source(rejectedToken ?? undefined);
          return { token: grant.token, expiresInMs: grant.expiresIn * 1000 };
        },
      })
      .catch((error) => {
        if (slots.get(workspaceId)?.slot === slot) slots.delete(workspaceId);
        throw error;
      });
    slots.set(workspaceId, { slot, ready });
    try {
      await ready;
    } catch (error) {
      if (slot.source === source) slot.source = undefined;
      if (isAborted()) return undefined;
      throw error;
    }
    if (isAborted()) {
      if (slot.source === source) slot.source = undefined;
      return undefined;
    }
    return slot;
  }
}

/**
 * Finishes an interrupted wipe: also for a removed workspace that never attaches
 * again. Every step is idempotent; only a completed drop clears the marker.
 * `dropNamespace` also drops the namespace's keyring, writer bindings and keyring
 * participants, and any connection may send it; `keyringClear` is refused to a
 * connection that never configured the namespace while another process still
 * holds it, so it is not part of the wipe. The remote goes first: removing it after
 * the drop would reopen an empty namespace.
 *
 * Attempts on one connection run one after another, so an attach that finishes a
 * pending wipe first waits out an attempt already under way. `onlyIfPending`
 * (background retries) does nothing once the marker is cleared: the namespace may
 * hold a new pairing's data by then.
 */
export function finishNativeWipe(
  options: Pick<
    NativeEncryptedWorkspaceOptions,
    'client' | 'workspaceId' | 'pendingWipe' | 'identities'
  >,
  { onlyIfPending = false } = {}
): Promise<void> {
  const { client, workspaceId } = options;
  let byNamespace = wipeQueues.get(client);
  if (!byNamespace) wipeQueues.set(client, (byNamespace = new Map()));
  const attempt = (byNamespace.get(workspaceId) ?? Promise.resolve()).then(async () => {
    if (onlyIfPending && !(await options.pendingWipe.read())) return;
    await dropPendingNamespace(options);
  });
  byNamespace.set(
    workspaceId,
    attempt.catch(() => {})
  );
  return attempt;
}

const wipeQueues = new WeakMap<RepoClient, Map<string, Promise<void>>>();

async function dropPendingNamespace(options: Parameters<typeof finishNativeWipe>[0]) {
  const { client, workspaceId } = options;
  await notifyNativeNamespaceWipe(client, workspaceId);
  setNativeNamespaceRemote(client, workspaceId, undefined);
  setNativeNamespaceCloudSynced(client, workspaceId, false);
  await client.removeRemote(workspaceId, NATIVE_CONTENT_REMOTE_ID).catch(() => {});
  await client.dropNamespace(workspaceId);
  clearNativeNamespaceReceiveHalted(client, workspaceId);
  forgetDeclaredDocRooms(client, workspaceId);
  await options.identities.clear();
  await options.pendingWipe.clear();
}

const isProtectionBlockedRpcError = (cause: unknown): boolean =>
  Boolean(
    cause &&
    typeof cause === 'object' &&
    (cause as { name?: unknown }).name === 'RepoRpcError' &&
    (cause as { code?: unknown }).code === 'protection_blocked'
  );

const ignoreProtectionBlockedRpcError = (cause: unknown): void => {
  if (isProtectionBlockedRpcError(cause)) return;
  throw cause;
};

async function retireNativeWriter(
  client: RepoClient,
  workspaceId: string,
  writer: string
): Promise<void> {
  setNativeWriterState(client, workspaceId, 'retired');
  await client.keyringHoldSealing(workspaceId, writer).catch(ignoreProtectionBlockedRpcError);
  await client.keyringRemoveSigner(workspaceId, writer).catch(ignoreProtectionBlockedRpcError);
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
  try {
    if (options.reason === 'device_revoked') {
      const retired = (
        handle
          ? handle.retireWriter()
          : (async () => {
              const { client } = await options.connect();
              await retireNativeWriter(client, workspaceId, options.writer);
            })()
      ).then(
        () => undefined,
        (cause: unknown) => cause ?? new Error('native_retire_failed')
      );
      const wipe = await identities.decideRevocation(options.writer, options.stillCurrent);
      const failure = await retired;
      if (!wipe) {
        if (failure) throw failure;
        return;
      }
    }
    if (handle) return await handle.wipe();
    const pendingWipe = nativePendingWipeMarker(options.dataDir, workspaceId);
    await pendingWipe.write();
    const { client } = await options.connect();
    await wipeNativeNamespace({ client, workspaceId, pendingWipe, identities });
  } finally {
    handle?.close();
  }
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
  const owner = Symbol('native-encrypted-workspace');
  const abortedHandle = (clearCloudSynced = false): NativeEncryptedWorkspace => {
    if (clearCloudSynced) setNativeNamespaceCloudSynced(client, workspaceId, false, owner);
    return {
      refresh: () => Promise.resolve(),
      setHalted: () => Promise.resolve(),
      haltSealing: () => Promise.resolve(),
      wipe: () => wipeNativeNamespace(options),
      retireWriter: () => retireNativeWriter(client, workspaceId, options.writer),
      decideRevocation: (stillCurrent) =>
        options.identities.decideRevocation(options.writer, stillCurrent),
      close: () => {},
    };
  };
  if (options.signal?.aborted) return abortedHandle();
  const hasPendingWipe = await options.pendingWipe.read();
  if (options.signal?.aborted) return abortedHandle();
  if (hasPendingWipe) await finishNativeWipe(options);
  if (options.signal?.aborted) return abortedHandle();
  try {
    setNativeNamespaceEncryption(client, workspaceId, 'encrypted');
    setNativeNamespaceCloudSynced(client, workspaceId, true, owner);
    await setNativeNamespaceReceiveHalted(client, workspaceId, Boolean(options.isHalted?.()));
    if (options.signal?.aborted) return abortedHandle(true);
    setNativeNamespaceWriter(client, workspaceId, options.writer);
    await options.identities.record(options.writer);
    if (options.signal?.aborted) return abortedHandle(true);
    setNativeWriterState(client, workspaceId, 'pending');
    if ((await contentRemoteStatuses(client, workspaceId)).length === 0) {
      if (options.signal?.aborted) return abortedHandle(true);
      await client.createRoom(workspaceId, MIGRATIONS_ROOM, 'plaintext');
      if (options.signal?.aborted) return abortedHandle(true);
      await client.flockBatch(workspaceId, MIGRATIONS_ROOM, [
        { op: 'put', key: REMOTE_UNCONFIGURED_KEY, value: true },
      ]);
    }
  } catch (error) {
    setNativeNamespaceCloudSynced(client, workspaceId, false, owner);
    throw error;
  }
  if (options.signal?.aborted) return abortedHandle(true);

  let serial: Promise<unknown> = Promise.resolve();
  let closed = false;
  let halted = false;
  let everInstalled = false;
  let syncEpoch = 0;
  type LiveRoomHandle = { release(): Promise<{ status: string } | void> };
  let liveRoomEpoch = 0;
  let slot: { source?: TokenSource } | undefined;
  const activeLiveRooms = new Map<string, LiveRoomHandle>();
  const liveRoomKey = (room: RoomKey) => `${room.kind}\0${room.id}`;
  let pendingWatch: { unsubscribe(): Promise<void> } | undefined;
  let offState: (() => void) | undefined;
  const isEffectivelyHalted = () => halted || (options.isHalted?.() ?? false);
  const releaseLiveRoomsBestEffort = async () => {
    liveRoomEpoch += 1;
    const handles = [...activeLiveRooms.values()];
    activeLiveRooms.clear();
    const results = await Promise.allSettled(handles.map((handle) => handle.release()));
    for (const res of results) {
      if (res.status === 'rejected') {
        console.warn('[native-e2ee] failed to release live room handle', res.reason);
      }
    }
  };
  const pauseSync = (preservePending: boolean) => {
    clearGraceTimer();
    cancelRetry?.();
    cancelRetry = undefined;
    if (slot?.source === options.contentToken) slot.source = undefined;
    setNativeNamespaceRemote(client, workspaceId, undefined, owner);
    remoteConfigured = false;
    configuredRoostRoute = undefined;
    roostCapabilityChecked = false;
    keyringInstalled = false;
    if (!preservePending) setNativeWriterState(client, workspaceId, 'read-only');
  };
  const holdSealingOnEngine = () =>
    client.keyringHoldSealing(workspaceId, options.writer).catch((cause: unknown) => {
      console.warn('[native-e2ee] keyringHoldSealing failed', cause);
    });
  const holdReceivingOnEngine = () =>
    client.keyringHoldReceiving(workspaceId, options.writer).catch((cause: unknown) => {
      console.warn('[native-e2ee] keyringHoldReceiving failed', cause);
    });
  const applyHalt = async (preservePending: boolean, haltReceive: boolean) => {
    pauseSync(preservePending);
    await Promise.allSettled([
      holdSealingOnEngine(),
      haltReceive ? holdReceivingOnEngine() : Promise.resolve(),
      haltReceive ? setNativeNamespaceReceiveHalted(client, workspaceId, true) : Promise.resolve(),
      releaseLiveRoomsBestEffort(),
    ]);
  };
  const holdLiveRooms = async (myLiveEpoch: number) => {
    const rooms = nativeLiveRooms(workspaceId, options.machineId);
    let incomplete = false;
    for (const room of rooms) {
      if (closed || isEffectivelyHalted() || myLiveEpoch !== liveRoomEpoch) return;
      const key = liveRoomKey(room);
      if (activeLiveRooms.has(key)) continue;
      try {
        await client.createRoom(workspaceId, room, nativeRoomEncryption(client, workspaceId));
      } catch {
        incomplete = true;
        continue;
      }
      if (closed || isEffectivelyHalted() || myLiveEpoch !== liveRoomEpoch) return;
      if (activeLiveRooms.has(key)) continue;
      const opening = client.beginFlockChangesSubscription(
        workspaceId,
        room,
        [],
        (update) => {
          if (update.kind !== 'gap') return;
          const currentHandle = activeLiveRooms.get(key);
          if (currentHandle !== opening.handle) return;
          activeLiveRooms.delete(key);
          void currentHandle.release().catch(() => {});
          if (!closed && !isEffectivelyHalted() && remoteConfigured) {
            void holdLiveRooms(liveRoomEpoch).catch(() => {});
          }
        },
        { snapshot: false }
      );
      if (closed || isEffectivelyHalted() || myLiveEpoch !== liveRoomEpoch) {
        void opening.handle.release().catch(() => {});
        return;
      }
      activeLiveRooms.set(key, opening.handle);
      try {
        await opening.ready;
      } catch {
        if (activeLiveRooms.get(key) === opening.handle) {
          activeLiveRooms.delete(key);
          void opening.handle.release().catch(() => {});
        }
        incomplete = true;
      }
    }
    if (incomplete && !closed && !isEffectivelyHalted()) armRetry(true);
  };
  const install = async () => {
    const myEpoch = syncEpoch;
    if (closed) return;
    if (isEffectivelyHalted()) {
      await applyHalt(false, true);
      return;
    }
    keyringInstalled = false;
    let report: Awaited<ReturnType<NativeEncryptedWorkspaceOptions['syncKeyring']>>;
    try {
      report = await options.syncKeyring();
    } catch (error) {
      if (closed) return;
      const haltedNow = isEffectivelyHalted();
      await applyHalt(!haltedNow && !everInstalled, haltedNow);
      throw error;
    }
    const { mayWrite, graceRemainingMs, graceDeadlineMs, missingEpochs, sealingHeld } = report;
    if (closed) return;
    if (isEffectivelyHalted() || myEpoch !== syncEpoch) {
      await applyHalt(false, isEffectivelyHalted());
      return;
    }
    const resolvedGraceRemainingMs =
      graceDeadlineMs !== undefined ? Math.max(0, graceDeadlineMs - Date.now()) : graceRemainingMs;
    const graceExpired =
      mayWrite &&
      resolvedGraceRemainingMs !== undefined &&
      (!Number.isFinite(resolvedGraceRemainingMs) || resolvedGraceRemainingMs <= 0);
    const effectiveMayWrite = mayWrite && !graceExpired;
    const sealingReport = {
      ...(missingEpochs ? { missingEpochs } : {}),
      ...(report.sealEpoch !== undefined ? { sealEpoch: report.sealEpoch } : {}),
    };
    if (effectiveMayWrite && resolvedGraceRemainingMs !== undefined) {
      armGraceTimer(resolvedGraceRemainingMs, sealingReport);
    } else {
      clearGraceTimer();
    }
    if (graceExpired) {
      await holdSealingOnEngine();
      if (closed) return;
      if (isEffectivelyHalted() || myEpoch !== syncEpoch) {
        await applyHalt(false, isEffectivelyHalted());
        return;
      }
    }
    const heldDueToMissingKey =
      !effectiveMayWrite &&
      (graceExpired ||
        sealingHeld === true ||
        (sealingHeld === undefined && (missingEpochs?.length ?? 0) > 0));
    notifySealingHeld(heldDueToMissingKey, sealingReport);
    everInstalled = true;
    keyringInstalled = true;
    clearNativeColdSynced(client, workspaceId);
    await client.keyringReleaseReceiving(workspaceId, options.writer);
    if (closed) return;
    if (isEffectivelyHalted() || myEpoch !== syncEpoch) {
      await applyHalt(false, isEffectivelyHalted());
      return;
    }
    await setNativeNamespaceReceiveHalted(client, workspaceId, false);
    if (closed) return;
    setNativeWriterState(client, workspaceId, effectiveMayWrite ? 'bound' : 'read-only');
    await client.setSnapshotPolicy(workspaceId, {
      ...NATIVE_ENCRYPTED_SNAPSHOT_POLICY,
      enabled: effectiveMayWrite,
    });
    if (closed) return;
    if (options.offline) {
      recordNativeNamespace(workspaceId, 'none');
      setNativeNamespaceRemote(client, workspaceId, undefined, owner);
      return;
    }
    if (options.webSocket === false) {
      await client.setLiveTransport(workspaceId, { mode: 'sse' });
      if (closed) return;
    }
    recordNativeNamespace(workspaceId, options.webSocket === false ? 'sse' : 'engine-default');
    if (closed) return;
    if (isEffectivelyHalted() || myEpoch !== syncEpoch) {
      await applyHalt(false, isEffectivelyHalted());
      return;
    }
    const boundSlot = await serveTokens(
      client,
      workspaceId,
      options.contentToken,
      effectiveMayWrite,
      () => closed || isEffectivelyHalted() || myEpoch !== syncEpoch,
      (bound) => {
        slot = bound;
      }
    );
    if (!boundSlot) {
      if (!closed && (isEffectivelyHalted() || myEpoch !== syncEpoch)) {
        await applyHalt(false, isEffectivelyHalted());
      }
      return;
    }
    slot = boundSlot;
    const includeRoost = await nativeSupportsRoost(client);
    if (closed) return;
    roostCapabilityChecked = true;
    if (
      !closed &&
      !isEffectivelyHalted() &&
      myEpoch === syncEpoch &&
      (!remoteConfigured || configuredRoostRoute !== includeRoost)
    )
      await configureContentRemote(myEpoch, includeRoost).catch((error: unknown) =>
        options.onRemoteConfigureFailure?.(error)
      );
    if (closed) return;
    if (isEffectivelyHalted() || myEpoch !== syncEpoch) {
      await applyHalt(false, isEffectivelyHalted());
      return;
    }
    if (remoteConfigured) {
      const myLiveEpoch = liveRoomEpoch;
      await holdLiveRooms(myLiveEpoch).catch(() => {});
      if (!closed && (isEffectivelyHalted() || myEpoch !== syncEpoch)) {
        await applyHalt(false, isEffectivelyHalted());
        return;
      }
    }
  };
  const stopServing = () => {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener('abort', onAbort);
    syncEpoch += 1;
    roostCapabilityChecked = false;
    clearGraceTimer();
    cancelRetry?.();
    cancelRetry = undefined;
    offState?.();
    offState = undefined;
    void pendingWatch?.unsubscribe().catch(() => {});
    if (slot?.source === options.contentToken) slot.source = undefined;
    setNativeNamespaceRemote(client, workspaceId, undefined, owner);
    setNativeNamespaceCloudSynced(client, workspaceId, false, owner);
    void releaseLiveRoomsBestEffort();
  };
  const onAbort = () => stopServing();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) stopServing();
  const run = <A>(work: () => Promise<A>): Promise<A> => {
    const next = serial.then(work, work);
    serial = next.catch(() => {});
    return next;
  };

  let remoteConfigured = false;
  let configuredRoostRoute: boolean | undefined;
  let roostCapabilityChecked = false;
  let keyringInstalled = false;
  let retryDelay = REMOTE_RETRY_FIRST_MS;
  let cancelRetry: (() => void) | undefined;
  let cancelGraceTimer: (() => void) | undefined;
  let lastSealingHeld = false;
  let lastGraceReport:
    | { readonly missingEpochs?: readonly number[]; readonly sealEpoch?: number }
    | undefined;
  const notifySealingHeld = (
    held: boolean,
    report?: { readonly missingEpochs?: readonly number[]; readonly sealEpoch?: number }
  ) => {
    if (held === lastSealingHeld) return;
    lastSealingHeld = held;
    try {
      options.onSealingHeldChange?.(held, {
        ...(report?.missingEpochs ? { missingEpochs: report.missingEpochs } : {}),
        ...(report?.sealEpoch !== undefined ? { sealEpoch: report.sealEpoch } : {}),
      });
    } catch {
      /* Observational only: never abort keyring installation. */
    }
  };
  const clearGraceTimer = () => {
    cancelGraceTimer?.();
    cancelGraceTimer = undefined;
    lastGraceReport = undefined;
  };
  const enforceGraceExpiry = () => {
    cancelGraceTimer = undefined;
    if (closed || isEffectivelyHalted()) return;
    const graceReport = lastGraceReport;
    lastGraceReport = undefined;
    // Invalidate any in-flight install that started before the budget expired so
    // it cannot restore `'bound'` or apply a stale pre-expiry keyring report.
    syncEpoch += 1;
    setNativeWriterState(client, workspaceId, 'read-only');
    void holdSealingOnEngine();
    notifySealingHeld(true, graceReport);
    void reinstall().catch((error: unknown) => options.onInstallFailure?.(error));
  };
  const armGraceTimer = (
    delayMs: number,
    report?: { readonly missingEpochs?: readonly number[]; readonly sealEpoch?: number }
  ) => {
    clearGraceTimer();
    if (closed || isEffectivelyHalted()) return;
    if (!Number.isFinite(delayMs)) return;
    lastGraceReport = report;
    if (delayMs <= 0) {
      enforceGraceExpiry();
      return;
    }
    const boundedDelay = Math.max(1, Math.min(Math.ceil(delayMs), 2_147_483_647));
    cancelGraceTimer = timerRetry(enforceGraceExpiry, boundedDelay);
  };
  const scheduleRetry = options.scheduleRetry ?? timerRetry;
  const armRetry = (force = false) => {
    if (
      closed ||
      isEffectivelyHalted() ||
      (!force &&
        (options.offline
          ? keyringInstalled
          : remoteConfigured && keyringInstalled && roostCapabilityChecked)) ||
      cancelRetry
    )
      return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, REMOTE_RETRY_MAX_MS);
    cancelRetry = scheduleRetry(() => {
      cancelRetry = undefined;
      void reinstall().catch((error: unknown) => options.onInstallFailure?.(error));
    }, delay);
  };
  const reinstall = () => run(install).finally(armRetry);
  const configureContentRemote = async (myEpoch: number, includeRoost: boolean) => {
    const grant = await options.contentToken();
    if (closed || isEffectivelyHalted() || myEpoch !== syncEpoch) return;
    await client.configureRemote(workspaceId, {
      remote_id: NATIVE_CONTENT_REMOTE_ID,
      base_url: grant.gatewayBaseUrl,
      bucket: grant.bucketId,
      encrypted: true,
      snapshot_zstd: true,
      aadDomain: encryptedWorkspaceNamespace(options.genesisHash),
      routes: [
        // The desktop and CLI share this remote. Neither may upload private
        // sessions through the generic workspace keyring, in either attach order.
        { kind: 'loro_doc', stripPrefix: 'session-ps1_', skip: true },
        { kind: 'roost_stream', stripPrefix: `${workspaceId}:sh:ps1_`, skip: true },
        ...withNativeRoostRoute(
          workspaceId,
          createLodyWorkspaceRoutes(workspaceId, {
            excludePrefixes: ['session-comment-', ...NATIVE_LOCAL_ONLY_DOC_PREFIXES],
            excludeFlockPrefixes: ['lody-migrations', ...NATIVE_LOCAL_ONLY_FLOCK_PREFIXES],
          }),
          includeRoost
        ),
      ],
    });
    if (closed || isEffectivelyHalted() || myEpoch !== syncEpoch) return;
    remoteConfigured = true;
    configuredRoostRoute = includeRoost;
    await client.flockBatch(workspaceId, MIGRATIONS_ROOM, [
      { op: 'delete', key: REMOTE_UNCONFIGURED_KEY },
    ]);
    if (!closed && !isEffectivelyHalted() && myEpoch === syncEpoch)
      setNativeNamespaceRemote(client, workspaceId, NATIVE_CONTENT_REMOTE_ID, owner);
  };

  const setHalted = (nextHalted: boolean): Promise<void> => {
    if (closed) return Promise.resolve();
    if (nextHalted) {
      halted = true;
      syncEpoch += 1;
      pauseSync(false);
      const immediateHold = holdReceivingOnEngine();
      return run(async () => {
        await immediateHold;
        if (closed) return;
        if (isEffectivelyHalted()) await applyHalt(false, true);
      });
    }
    halted = false;
    syncEpoch += 1;
    cancelRetry?.();
    cancelRetry = undefined;
    retryDelay = REMOTE_RETRY_FIRST_MS;
    return reinstall();
  };

  const handle: NativeEncryptedWorkspace = {
    refresh: () => setHalted(false),
    setHalted,
    haltSealing: () => setHalted(true),
    wipe: () => {
      stopServing();
      return run(async () => {
        await releaseLiveRoomsBestEffort();
        await wipeNativeNamespace(options);
      });
    },
    retireWriter: () => run(() => retireNativeWriter(client, workspaceId, options.writer)),
    decideRevocation: (stillCurrent) =>
      options.identities.decideRevocation(options.writer, stillCurrent),
    close: stopServing,
  };

  await run(install).catch((error: unknown) => options.onInstallFailure?.(error));
  if (closed) return handle;
  armRetry();

  pendingWatch =
    !options.offline && options.onOpenPending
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
    return handle;
  }

  offState = client.onConnectionStateChange((state) => {
    if (closed) return;
    if (state !== 'connected') {
      roostCapabilityChecked = false;
      setNativeWriterState(client, workspaceId, 'pending');
      return;
    }
    void reinstall().catch((error: unknown) => options.onInstallFailure?.(error));
  });
  if (closed) {
    offState();
    offState = undefined;
  }

  return handle;
}
