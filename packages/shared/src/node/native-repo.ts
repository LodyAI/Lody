import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PROTOCOL_VERSION,
  connectEngine,
  connectSocketTransport,
  engineIsOlder,
  engineSatisfies,
  readEngineEndpoint,
  type EngineNotServingError,
} from '@loro-dev/loro-repo-client/node';
import { ENGINE_CAPABILITIES, RepoRpcError } from '@loro-dev/loro-repo-client';
import type {
  FlockChangesUpdate,
  FlockKey,
  FlockRegisterEntry,
  FlockStateEntry,
  LoroPathChange,
  LoroPathChanges,
  LoroUpdates,
  EncryptionPolicy,
  RepoClient,
  RoomKey,
  StreamRouteRule,
  TxId,
} from '@loro-dev/loro-repo-client';
import { getLodyDataDir } from './installation-profile';
import { recordNativeEvent } from './native-diagnostics';
import { withLoopbackNoProxy } from '../proxy-env';
import type { PlatformKind } from '../platform-kind';

/**
 * One engine directory per installation and platform; namespaces are workspace
 * ids. The local (OSS) and cloud installations keep separate data directories,
 * so each has its own engine.
 */
export const nativeRepoDataDir = (platform: PlatformKind = 'local') =>
  join(getLodyDataDir(platform), 'native-repo', 'v1');

/**
 * Room encryption of each native namespace this process opened. An encrypted
 * workspace's namespace is registered before any of its rooms is created;
 * encryption is fixed when a room is created, and an encrypted remote refuses a
 * plaintext room, so a missing registration fails closed instead of uploading.
 */
const namespaceEncryption = new WeakMap<RepoClient, Map<string, EncryptionPolicy>>();
export function setNativeNamespaceEncryption(
  client: RepoClient,
  namespace: string,
  encryption: EncryptionPolicy
) {
  let byNamespace = namespaceEncryption.get(client);
  if (!byNamespace) namespaceEncryption.set(client, (byNamespace = new Map()));
  const known = byNamespace.get(namespace);
  if (known && known !== encryption)
    throw new Error(`native_namespace_encryption_conflict: ${namespace}`);
  byNamespace.set(namespace, encryption);
}
/** The encryption new rooms of `namespace` are created with (plaintext unless registered). */
export const nativeRoomEncryption = (client: RepoClient, namespace: string): EncryptionPolicy =>
  namespaceEncryption.get(client)?.get(namespace) ?? 'plaintext';

export const nativeMetaWriteBackMarker = (repoDir: string) =>
  join(repoDir, 'native-meta-published');

export async function readNativeMetaWriteBackMarker(repoDir: string): Promise<string | null> {
  try {
    return await readFile(nativeMetaWriteBackMarker(repoDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * This process's keyring writer for each encrypted namespace (K1: the engine seals
 * a writer's rows only for the connection that installed its seed). Daemon and
 * desktop share a namespace with distinct writers, so every local write names it.
 */
const namespaceWriter = new WeakMap<RepoClient, Map<string, string>>();
export function setNativeNamespaceWriter(client: RepoClient, namespace: string, writer: string) {
  let byNamespace = namespaceWriter.get(client);
  if (!byNamespace) namespaceWriter.set(client, (byNamespace = new Map()));
  byNamespace.set(namespace, writer);
}
/**
 * Whether this process's writer is bound on the current connection. The engine
 * refuses a local write to an encrypted room that names a writer whose seed this
 * connection has not installed (`WRITER_NOT_BOUND`). That is the case after a
 * reconnect or a host restart, until the attachment's install reinstalls the seed.
 * `read-only` (Guest, recovery, no sealable epoch) and `retired` (revoked) have no
 * seed to wait for.
 */
type WriterState = 'pending' | 'bound' | 'read-only' | 'retired';
const writerStates = new WeakMap<
  RepoClient,
  Map<string, { state: WriterState; changed: Promise<void>; wake: () => void }>
>();
const writerEntry = (client: RepoClient, namespace: string) => {
  let byNamespace = writerStates.get(client);
  if (!byNamespace) writerStates.set(client, (byNamespace = new Map()));
  let entry = byNamespace.get(namespace);
  if (!entry) {
    let wake!: () => void;
    const changed = new Promise<void>((resolve) => (wake = resolve));
    entry = { state: 'pending', changed, wake };
    byNamespace.set(namespace, entry);
  }
  return entry;
};
/** This process's writer state for `namespace` on `client` (`pending` until its keys install). */
export const nativeWriterState = (client: RepoClient, namespace: string): WriterState =>
  writerEntry(client, namespace).state;

export function setNativeWriterState(client: RepoClient, namespace: string, state: WriterState) {
  const entry = writerEntry(client, namespace);
  if (entry.state === state) return;
  entry.state = state;
  const wake = entry.wake;
  entry.changed = new Promise<void>((resolve) => (entry.wake = resolve));
  wake();
}

/** A write waits this long for its writer's reinstall; the host restart and install fit easily. */
export const NATIVE_WRITER_WAIT_MS = 30_000;
const isWriterNotBound = (error: unknown) =>
  error instanceof RepoRpcError && /WRITER_NOT_BOUND/.test(`${error.message} ${error.detail}`);

/**
 * Runs a local write that names this process's writer once that writer is bound,
 * and runs it again if the engine still refuses it as unbound (the connection
 * dropped in between). Bounded: past the wait, the last refusal is thrown. A
 * namespace without a writer (plaintext) writes at once.
 */
export async function withNativeWriter<A>(
  client: RepoClient,
  namespace: string,
  write: () => Promise<A>,
  waitMsOrOptions: number | { waitMs?: number; signal?: AbortSignal } = NATIVE_WRITER_WAIT_MS
): Promise<A> {
  const waitMs =
    typeof waitMsOrOptions === 'number'
      ? waitMsOrOptions
      : (waitMsOrOptions.waitMs ?? NATIVE_WRITER_WAIT_MS);
  const signal = typeof waitMsOrOptions === 'number' ? undefined : waitMsOrOptions.signal;
  const abortError = () => signal?.reason ?? new Error('native_writer_aborted');
  if (signal?.aborted) throw abortError();
  if (!namespaceWriter.get(client)?.get(namespace)) return write();
  const deadline = Date.now() + waitMs;
  const untilChanged = async (entry: ReturnType<typeof writerEntry>) => {
    if (signal?.aborted) throw abortError();
    const left = deadline - Date.now();
    if (left <= 0) return false;
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => done(() => reject(abortError()));
      const timer = setTimeout(() => done(() => resolve(false)), left);
      signal?.addEventListener('abort', onAbort, { once: true });
      void entry.changed.then(() => done(() => resolve(true)));
    });
  };
  for (;;) {
    if (signal?.aborted) throw abortError();
    const entry = writerEntry(client, namespace);
    if (entry.state === 'pending') {
      if (await untilChanged(entry)) continue;
      if (signal?.aborted) throw abortError();
      return write();
    }
    try {
      return await write();
    } catch (error) {
      if (signal?.aborted) throw abortError();
      if (!isWriterNotBound(error) || entry.state !== 'bound') throw error;
      if (writerEntry(client, namespace).state === 'bound')
        setNativeWriterState(client, namespace, 'pending');
      if (!(await untilChanged(writerEntry(client, namespace)))) throw error;
    }
  }
}

/** Write options for a local edit: this process's writer, when the namespace has one. */
export const nativeWriteOptions = (client: RepoClient, namespace: string) => {
  const writer = namespaceWriter.get(client)?.get(namespace);
  return writer ? { writer } : {};
};
const namespaceCloudSynced = new WeakMap<RepoClient, Set<string>>();
const namespaceCloudSyncedOwner = new WeakMap<RepoClient, Map<string, symbol>>();
export function setNativeNamespaceCloudSynced(
  client: RepoClient,
  namespace: string,
  synced: boolean,
  owner?: symbol
) {
  let byNamespace = namespaceCloudSynced.get(client);
  if (!byNamespace) namespaceCloudSynced.set(client, (byNamespace = new Set()));
  let owners = namespaceCloudSyncedOwner.get(client);
  if (!owners) namespaceCloudSyncedOwner.set(client, (owners = new Map()));
  if (synced) {
    byNamespace.add(namespace);
    if (owner) owners.set(namespace, owner);
    else owners.delete(namespace);
    return;
  }
  if (owner !== undefined && owners.get(namespace) !== owner) return;
  byNamespace.delete(namespace);
  owners.delete(namespace);
}

/**
 * Whether `namespace` is backed by a cloud or E2EE remote (even if currently
 * offline, halted, or before its remote has finished configuring).
 */
export function isNativeNamespaceCloudSynced(client: RepoClient, namespace: string): boolean {
  return (
    namespaceCloudSynced.get(client)?.has(namespace) === true ||
    namespaceRemote.get(client)?.has(namespace) === true ||
    nativeRoomEncryption(client, namespace) === 'encrypted'
  );
}

export const nativeLocalImportOptions = (client: RepoClient, namespace: string) => {
  const writer = namespaceWriter.get(client)?.get(namespace);
  if (writer) return { enqueueOutbox: true, writer };
  if (
    namespaceCloudSynced.get(client)?.has(namespace) ||
    namespaceRemote.get(client)?.has(namespace)
  )
    return { enqueueOutbox: true };
  return {};
};

/**
 * The remote each namespace replicates from in this process, once configured (the
 * encrypted content remote). A plaintext namespace has none, and its reads are local.
 */
const namespaceRemote = new WeakMap<RepoClient, Map<string, string>>();
const namespaceReceiveHalted = new WeakMap<RepoClient, Map<string, boolean>>();
const namespaceReceiveHaltListeners = new WeakMap<
  RepoClient,
  Map<string, Set<(halted: boolean) => void | Promise<void>>>
>();
export function isNativeNamespaceReceiveHalted(client: RepoClient, namespace: string): boolean {
  return namespaceReceiveHalted.get(client)?.get(namespace) === true;
}
export function clearNativeNamespaceReceiveHalted(client: RepoClient, namespace: string): void {
  namespaceReceiveHalted.get(client)?.delete(namespace);
}
export async function setNativeNamespaceReceiveHalted(
  client: RepoClient,
  namespace: string,
  halted: boolean
): Promise<void> {
  let byNamespace = namespaceReceiveHalted.get(client);
  if (!byNamespace) namespaceReceiveHalted.set(client, (byNamespace = new Map()));
  const wasHalted = byNamespace.get(namespace) === true;
  if (halted) {
    byNamespace.set(namespace, true);
    const listeners = namespaceReceiveHaltListeners.get(client)?.get(namespace);
    if (listeners) {
      await Promise.allSettled(
        [...listeners].map((listener) => Promise.resolve().then(() => listener(true)))
      );
    }
  } else {
    byNamespace.delete(namespace);
    if (wasHalted) {
      const listeners = namespaceReceiveHaltListeners.get(client)?.get(namespace);
      if (listeners) {
        await Promise.allSettled(
          [...listeners].map((listener) => Promise.resolve().then(() => listener(false)))
        );
      }
    }
  }
}
export function onNativeNamespaceReceiveHalt(
  client: RepoClient,
  namespace: string,
  listener: (halted: boolean) => void | Promise<void>
): () => void {
  let byNamespace = namespaceReceiveHaltListeners.get(client);
  if (!byNamespace) namespaceReceiveHaltListeners.set(client, (byNamespace = new Map()));
  let listeners = byNamespace.get(namespace);
  if (!listeners) byNamespace.set(namespace, (listeners = new Set()));
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const namespaceWipeListeners = new WeakMap<
  RepoClient,
  Map<string, Set<() => void | Promise<void>>>
>();
/** Registers a teardown callback invoked before a namespace is dropped by an E2EE wipe. */
export function onNativeNamespaceWipe(
  client: RepoClient,
  namespace: string,
  listener: () => void | Promise<void>
): () => void {
  let byNamespace = namespaceWipeListeners.get(client);
  if (!byNamespace) namespaceWipeListeners.set(client, (byNamespace = new Map()));
  let listeners = byNamespace.get(namespace);
  if (!listeners) byNamespace.set(namespace, (listeners = new Set()));
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export async function notifyNativeNamespaceWipe(
  client: RepoClient,
  namespace: string
): Promise<void> {
  const listeners = namespaceWipeListeners.get(client)?.get(namespace);
  if (!listeners || listeners.size === 0) return;
  await Promise.allSettled(
    [...listeners].map((listener) => Promise.resolve().then(() => listener()))
  );
}
const coldSynced = new WeakMap<RepoClient, Set<string>>();
const coldSyncGeneration = new WeakMap<RepoClient, Map<string, number>>();
const namespaceRemoteOwner = new WeakMap<RepoClient, Map<string, symbol>>();
const coldSyncGen = (client: RepoClient, namespace: string) =>
  coldSyncGeneration.get(client)?.get(namespace) ?? 0;
/** Clears cached cold-pull completion for `namespace` so subsequent reads re-pull. */
export function clearNativeColdSynced(client: RepoClient, namespace: string): void {
  let gens = coldSyncGeneration.get(client);
  if (!gens) coldSyncGeneration.set(client, (gens = new Map()));
  gens.set(namespace, (gens.get(namespace) ?? 0) + 1);
  const synced = coldSynced.get(client);
  if (!synced) return;
  const prefix = `${namespace}\0`;
  for (const key of synced) if (key.startsWith(prefix)) synced.delete(key);
}
export function setNativeNamespaceRemote(
  client: RepoClient,
  namespace: string,
  remoteId: string | undefined,
  owner?: symbol
) {
  let byNamespace = namespaceRemote.get(client);
  if (!byNamespace) namespaceRemote.set(client, (byNamespace = new Map()));
  let owners = namespaceRemoteOwner.get(client);
  if (!owners) namespaceRemoteOwner.set(client, (owners = new Map()));
  if (remoteId) {
    byNamespace.set(namespace, remoteId);
    if (owner) owners.set(namespace, owner);
    else owners.delete(namespace);
  } else {
    if (owner !== undefined && owners.get(namespace) !== owner) return;
    byNamespace.delete(namespace);
    owners.delete(namespace);
  }
  clearNativeColdSynced(client, namespace);
}

export const nativeNamespaceRemote = (client: RepoClient, namespace: string): string | undefined =>
  namespaceRemote.get(client)?.get(namespace);

/** A cold read waits this long for its pull; an offline or slow remote then reads local state. */
export const NATIVE_COLD_SYNC_MS = 5_000;

type ColdSyncBatch = {
  readonly rooms: Map<string, RoomKey>;
  readonly done: Promise<boolean>;
  readonly resolve: (pulled: boolean) => void;
};
const coldSyncBatches = new WeakMap<RepoClient, Map<string, ColdSyncBatch>>();

function enqueueColdPull(
  client: RepoClient,
  namespace: string,
  remoteId: string,
  rooms: readonly RoomKey[]
): Promise<boolean> {
  let byTarget = coldSyncBatches.get(client);
  if (!byTarget) coldSyncBatches.set(client, (byTarget = new Map()));
  const batchKey = `${namespace}\0${remoteId}`;
  let batch = byTarget.get(batchKey);
  if (!batch) {
    let resolve!: (pulled: boolean) => void;
    const done = new Promise<boolean>((res) => (resolve = res));
    const roomMap = new Map<string, RoomKey>();
    batch = { rooms: roomMap, done, resolve };
    byTarget.set(batchKey, batch);
    const current = batch;
    queueMicrotask(() => {
      if (byTarget?.get(batchKey) === current) byTarget.delete(batchKey);
      if (
        isNativeNamespaceReceiveHalted(client, namespace) ||
        namespaceRemote.get(client)?.get(namespace) !== remoteId
      ) {
        current.resolve(false);
        return;
      }
      client.syncRooms(namespace, [...current.rooms.values()], remoteId, { pullOnly: true }).then(
        (report) => current.resolve(report.blockedRooms === 0),
        () => current.resolve(false)
      );
    });
  }
  for (const room of rooms) batch.rooms.set(`${room.kind}\0${room.id}`, room);
  return batch.done;
}

/**
 * Pulls `rooms` from the namespace's remote (`pullOnly`, coalesced per microtask)
 * before a cold read. Bounded; `once` skips rooms already pulled.
 */
export async function syncNativeColdRooms(
  client: RepoClient,
  namespace: string,
  rooms: readonly RoomKey[],
  options: { once?: boolean; timeoutMs?: number } = {}
): Promise<void> {
  if (isNativeNamespaceReceiveHalted(client, namespace)) return;
  const remoteId = namespaceRemote.get(client)?.get(namespace);
  if (!remoteId) return;
  let synced = coldSynced.get(client);
  if (!synced) coldSynced.set(client, (synced = new Set()));
  const key = (room: RoomKey) => `${namespace}\0${room.kind}\0${room.id}`;
  const pending = options.once ? rooms.filter((room) => !synced.has(key(room))) : rooms;
  if (!pending.length) return;
  const gen = coldSyncGen(client, namespace);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pulled = await Promise.race([
    enqueueColdPull(client, namespace, remoteId, pending),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), options.timeoutMs ?? NATIVE_COLD_SYNC_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  if (
    pulled &&
    coldSyncGen(client, namespace) === gen &&
    !isNativeNamespaceReceiveHalted(client, namespace) &&
    namespaceRemote.get(client)?.get(namespace) === remoteId
  )
    for (const room of pending) synced.add(key(room));
}

/**
 * Pulls `rooms` from the namespace's remote and reports whether the pull
 * completed: false without a configured remote, on a failure or timeout, or
 * with a room blocked. A stream the remote does not hold completes empty.
 */
export async function pullNativeRooms(
  client: RepoClient,
  namespace: string,
  rooms: readonly RoomKey[],
  timeoutMs = NATIVE_COLD_SYNC_MS
): Promise<boolean> {
  if (isNativeNamespaceReceiveHalted(client, namespace)) return false;
  const remoteId = namespaceRemote.get(client)?.get(namespace);
  if (!remoteId) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ok = await Promise.race([
    client.syncRooms(namespace, rooms, remoteId, { pullOnly: true }).then(
      (report) => report.blockedRooms === 0,
      () => false
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
  return ok && !isNativeNamespaceReceiveHalted(client, namespace);
}

/** Whether the namespace's remote is configured and replicating (not paused or refused). */
export async function nativeRemoteReady(client: RepoClient, namespace: string) {
  const remoteId = namespaceRemote.get(client)?.get(namespace);
  if (!remoteId) return false;
  const statuses = await client.getRemoteStatus(namespace, remoteId).catch(() => []);
  return statuses.some((status) => ['current', 'idle', 'catching_up'].includes(status.health));
}

/** Explicit opt-in. Both daemon and desktop read the same variable. */
export const isNativeWorkspaceMetaEnabled = (env: NodeJS.ProcessEnv = process.env) =>
  env.LODY_NATIVE_WORKSPACE_META === '1';

export { isNativeEncryptedWorkspaceEnabled } from './installation-profile';

/** How this process starts the separate host when none is running. */
export interface NativeRepoHostLauncher {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  /**
   * The engine package's `spawnDetachedHost`, for a process whose own bundle
   * does not ship the engine (desktop main loads it from the embedded CLI).
   * Without it, this process imports the engine package itself.
   */
  readonly spawn?: (command: string, args: string[], env: Record<string, string>) => number;
}

const RECONNECT_MAX_DELAY_MS = 2_000;
/** How long a host this process launched may take to publish `engine.json`. */
const START_WAIT_MS = 10_000;
/** A takeover waits for the older host to drain its requests in flight (up to 10 s). */
const TAKEOVER_WAIT_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The running host serves less than this build's engine: an earlier Lody started it. */
class OutdatedHostError extends Error {
  constructor(build: string | undefined) {
    super(
      `native_repo_host_outdated: build ${build ?? '(unknown)'} lacks this build's capabilities`
    );
  }
}

/** Capabilities this build requires from a running native engine host. */
export const REQUIRED_NATIVE_ENGINE_CAPABILITIES: readonly string[] = [
  ...new Set([
    ...ENGINE_CAPABILITIES,
    'route_tail',
    'room_expiry',
    'sync_rooms_pull_only',
    'keyring_hold_receiving',
    'text_index',
  ]),
];

/** Whether the serving host speaks an earlier protocol, which this client cannot attach to. */
async function speaksEarlierProtocol(dataDir: string): Promise<boolean> {
  const raw = await readFile(join(dataDir, 'engine.json'), 'utf8').catch(() => '{}');
  try {
    const protocol = (JSON.parse(raw) as { protocol_version?: unknown }).protocol_version;
    return typeof protocol === 'number' && protocol < PROTOCOL_VERSION;
  } catch {
    return false;
  }
}

async function openTransport(dataDir: string) {
  const endpoint = await readEngineEndpoint(dataDir).catch(async (error: unknown) => {
    if (await speaksEarlierProtocol(dataDir)) throw new OutdatedHostError(undefined);
    throw error;
  });
  if (!engineSatisfies(endpoint, REQUIRED_NATIVE_ENGINE_CAPABILITIES))
    throw new OutdatedHostError(endpoint.build);
  return connectSocketTransport(endpoint.socket);
}

const ENGINE_PACKAGE = '@loro-dev/loro-repo-engine';

/** This process's own engine package: the CLI and tests ship it beside this module. */
async function engineSpawn(): Promise<NonNullable<NativeRepoHostLauncher['spawn']>> {
  const engine = (await import(
    /* @vite-ignore */ ENGINE_PACKAGE
  )) as typeof import('@loro-dev/loro-repo-engine');
  return (command, args, env) => engine.spawnDetachedHost(command, args, { env });
}

/**
 * The host outlives whoever launched it, so it must not keep that process's
 * descriptors or handles: a pipe it held would keep the launcher's own parent
 * waiting for end-of-file (a test runner waiting for Electron to close). The
 * engine's `spawnDetachedHost` gives it only stdio on the null device, on every
 * platform. The host owns its own lifetime (files.lock + idle exit); this
 * process never stops it.
 */
export type NativeRepoHostLauncherResolver = () =>
  | NativeRepoHostLauncher
  | Promise<NativeRepoHostLauncher>;

async function launchHost(dataDir: string, resolveLauncher: NativeRepoHostLauncherResolver) {
  const launcher = await resolveLauncher();
  const spawn = launcher.spawn ?? (await engineSpawn());
  const normalizedEnv = withLoopbackNoProxy(launcher.env ?? process.env);
  const env = Object.fromEntries(
    Object.entries(normalizedEnv).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  );
  recordNativeEvent('hostLaunch');
  spawn(launcher.command, [...launcher.args, dataDir], env);
}

/**
 * `files.lock` is held without `engine.json`: the holder is starting or
 * stopping. The engine bounds both phases and reports `stalled` past its limit.
 */
const notServing = (error: unknown): error is EngineNotServingError =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'ENGINE_STARTING' || error.code === 'ENGINE_STOPPING');

/**
 * Connects to the serving host. A holder of `files.lock` that is still starting
 * or stopping is waited for, never joined by a second launch. One past the
 * engine's limit is recorded and thrown: a dedicated host exits on a stall and
 * releases the lock, so the caller's next attempt launches. With no holder (or
 * only a dead host's `engine.json`) this launches once and waits for that host
 * to publish; for an earlier build's host, for this build's host to take it over.
 */
async function connectOrLaunch(
  dataDir: string,
  launcher: NativeRepoHostLauncherResolver,
  wait: (ms: number) => Promise<void>
) {
  let deadline: number | undefined;
  for (let delay = 25; ; delay = Math.min(delay * 2, 500)) {
    try {
      return await openTransport(dataDir);
    } catch (error) {
      if (String(error).includes('ENGINE_PROTOCOL_MISMATCH')) throw error;
      if (notServing(error)) {
        if (error.stalled) {
          recordNativeEvent('hostStall');
          throw error;
        }
      } else if (deadline === undefined) {
        const takeover = error instanceof OutdatedHostError;
        await launchHost(dataDir, launcher);
        deadline = Date.now() + (takeover ? TAKEOVER_WAIT_MS : START_WAIT_MS);
      } else if (Date.now() > deadline) throw error;
      await wait(delay);
    }
  }
}

/**
 * The process-wide connection. Every observation and command shares it. A lost
 * host is relaunched by whichever process reconnects first; reconnection never
 * gives up while the connection is open, so callers see only connected and
 * reconnecting states.
 */
export interface NativeRepoConnection {
  readonly client: RepoClient;
  readonly dataDir: string;
  close(): Promise<void>;
}

const connections = new Map<string, Promise<NativeRepoConnection>>();

/** This process's connection to `dataDir`'s host, if it already opened one. */
export const existingNativeRepoConnection = (dataDir: string) => connections.get(dataDir);

export function connectNativeRepo(options: {
  /** Resolved only when a host must be started. */
  launcher: NativeRepoHostLauncherResolver;
  dataDir?: string;
  /** Pauses between attempts while a host starts; tests pass an explicit signal. */
  wait?: (ms: number) => Promise<void>;
}): Promise<NativeRepoConnection> {
  const wait = options.wait ?? sleep;
  const dataDir = options.dataDir ?? nativeRepoDataDir();
  const existing = connections.get(dataDir);
  if (existing) return existing;
  const opening = (async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    let closed = false;
    const reconnect = async () => {
      for (let delay = 25; ; delay = Math.min(delay * 2, RECONNECT_MAX_DELAY_MS)) {
        try {
          return await connectOrLaunch(dataDir, options.launcher, wait);
        } catch (error) {
          if (closed || String(error).includes('ENGINE_PROTOCOL_MISMATCH')) throw error;
          await sleep(delay);
        }
      }
    };
    const clientOptions = { reconnect, queueWhileReconnecting: false };
    const existingEndpoint = await readEngineEndpoint(dataDir).catch(() => undefined);
    let client: RepoClient;
    if (
      existingEndpoint &&
      engineSatisfies(existingEndpoint, REQUIRED_NATIVE_ENGINE_CAPABILITIES) &&
      !engineIsOlder(existingEndpoint)
    ) {
      client = await connectEngine(dataDir, clientOptions).catch(async () => {
        await connectOrLaunch(dataDir, options.launcher, wait).then((transport) =>
          transport.close()
        );
        return connectEngine(dataDir, { ...clientOptions, waitForEndpointMs: START_WAIT_MS });
      });
    } else {
      await connectOrLaunch(dataDir, options.launcher, wait).then((transport) => transport.close());
      const running = await readEngineEndpoint(dataDir).catch(() => undefined);
      if (running && engineIsOlder(running)) {
        recordNativeEvent('hostTakeover');
        await launchHost(dataDir, options.launcher);
      }
      client = await connectEngine(dataDir, clientOptions).catch(async () => {
        await connectOrLaunch(dataDir, options.launcher, wait).then((transport) =>
          transport.close()
        );
        return connectEngine(dataDir, { ...clientOptions, waitForEndpointMs: START_WAIT_MS });
      });
    }
    let lost = false;
    client.onConnectionStateChange((state) => {
      if (state === 'reconnecting' && !lost) recordNativeEvent('hostDisconnect');
      if (state === 'connected' && lost) recordNativeEvent('hostReconnect');
      lost = state !== 'connected';
    });
    const connection: NativeRepoConnection = {
      client,
      dataDir,
      async close() {
        closed = true;
        if (connections.get(dataDir) === opening) connections.delete(dataDir);
        await client.close();
      },
    };
    return connection;
  })();
  connections.set(dataDir, opening);
  opening.catch(() => {
    if (connections.get(dataDir) === opening) connections.delete(dataDir);
  });
  return opening;
}

export type FlockObservationEvent =
  | { kind: 'snapshot' | 'changes'; entries: FlockStateEntry[]; txId: number }
  | { kind: 'invalidated' };

/** Register mode: a complete Flock file, then changes with their clocks. */
export type FlockRegisterObservationEvent =
  | { kind: 'snapshot'; file: Uint8Array; txId: number }
  | { kind: 'changes'; registers: FlockRegisterEntry[]; txId: number }
  | { kind: 'invalidated' };

export interface FlockObservation {
  /** Resolves after the first snapshot was delivered. */
  readonly ready: Promise<void>;
  /** Waits until this observation has delivered `txId` from a local commit. */
  whenVisible(txId: number): Promise<void>;
  /** Stops callbacks at once, then confirms the engine-side release. */
  release(): Promise<void>;
}

const PAGE_BUDGET = { maxRows: 4096, maxBytes: 1024 * 1024 };
type Update = { kind: 'snapshot' | 'changes' | 'gap' };
type Opening = {
  handle: { release(): Promise<{ status: string }>; whenVisible(txId: number): Promise<void> };
  ready: Promise<unknown>;
};
type Loader<U> = (
  update: U,
  isCurrent: () => boolean
) => { buffer(update: U): void; run(): Promise<boolean> };

/**
 * The single observation lifecycle. The engine subscription starts at the head
 * without a snapshot, so no frame grows with the room; the loader then reads
 * initial state and merges changes that raced it. The view receives one
 * `snapshot`, followed by changes. Disconnect or a gap emits `invalidated`; the
 * SDK resubscribes after reconnect (and a gap is resubscribed here), and both
 * reload. Domains own no retry, release or reconnect state.
 */
function observe<U extends Update>(
  client: RepoClient,
  namespace: string,
  subscribe: (onUpdate: (update: U) => void) => Opening,
  load: Loader<U>,
  onChanges: (update: U) => void,
  onInvalidated: () => void
): FlockObservation {
  let active = true;
  let current: Opening | undefined;
  let loading: ReturnType<Loader<U>> | undefined;
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});
  const isHalted = () => isNativeNamespaceReceiveHalted(client, namespace);
  const stopState = client.onConnectionStateChange((state) => {
    if (active && state !== 'connected') onInvalidated();
  });
  const begin = () => {
    if (!active || isHalted()) return;
    const opening: Opening = subscribe((update) => {
      if (!active || current !== opening || isHalted()) return;
      if (update.kind === 'gap') {
        onInvalidated();
        void opening.handle.release().catch(() => {});
        begin();
      } else if (update.kind === 'snapshot') {
        const isCurrent = () => active && current === opening && loading === pending && !isHalted();
        const pending = load(update, isCurrent);
        loading = pending;
        void (async () => {
          if (client.connectionState !== 'connected') await client.whenConnected();
          if (!isCurrent()) return;
          if (await pending.run()) {
            if (loading === pending) loading = undefined;
            resolveReady();
          }
        })().catch((error: unknown) => {
          if (!isCurrent()) return;
          rejectReady(error);
          onInvalidated();
        });
      } else if (loading) {
        loading.buffer(update);
      } else {
        onChanges(update);
      }
    });
    current = opening;
    opening.ready.catch((error: unknown) => {
      if (current === opening) rejectReady(error);
    });
  };
  const releaseCurrent = async () => {
    const handle = current;
    current = undefined;
    if (handle) await handle.handle.release().catch(() => {});
  };
  const stopHalt = onNativeNamespaceReceiveHalt(client, namespace, async (halted) => {
    if (!active) return;
    if (halted) {
      loading = undefined;
      await releaseCurrent();
    } else if (!current) {
      begin();
    }
  });
  if (isHalted()) resolveReady();
  else begin();
  return {
    ready,
    whenVisible: (txId) => {
      if (!current) return Promise.reject(new Error('observation released'));
      return current.handle.whenVisible(txId);
    },
    async release() {
      active = false;
      stopState();
      stopHalt();
      await releaseCurrent();
    },
  };
}

/**
 * Key-state view. Initial state is read in bounded pages, each a fresh query
 * at its own head; a change buffered during the load is kept only if it is
 * newer than the page that returned its key.
 */
export function observeFlock(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  prefix: FlockKey,
  listener: (event: FlockObservationEvent) => void
): FlockObservation {
  return observe<FlockChangesUpdate>(
    client,
    namespace,
    (onUpdate) =>
      client.beginFlockChangesSubscription(namespace, room, prefix, onUpdate, { snapshot: false }),
    (_update, isCurrent) => {
      const buffered: { entries: FlockStateEntry[]; txId: number }[] = [];
      return {
        buffer: (update) => buffered.push({ entries: update.entries, txId: update.roomTxId }),
        async run() {
          const pageHead = new Map<string, number>();
          const rows: FlockStateEntry[] = [];
          let start: FlockKey | undefined;
          let head = 0;
          for (;;) {
            const page = await client.flockScanPage(
              namespace,
              room,
              { prefix, ...(start ? { start: { bound: 'exclusive', key: start } } : {}) },
              PAGE_BUDGET
            );
            if (!isCurrent()) return false;
            for (const entry of page.entries) {
              pageHead.set(JSON.stringify(entry.key), page.roomTxId);
              rows.push(entry);
            }
            head = Math.max(head, page.roomTxId);
            if (page.eof) break;
            const last = page.entries.at(-1);
            if (!last) throw new Error('native_repo_page_without_progress');
            start = last.key;
          }
          const byKey = new Map(rows.map((row) => [JSON.stringify(row.key), row]));
          for (const change of buffered) {
            head = Math.max(head, change.txId);
            for (const entry of change.entries) {
              const key = JSON.stringify(entry.key);
              const seen = pageHead.get(key);
              if (seen === undefined || change.txId > seen) byKey.set(key, entry);
            }
          }
          listener({ kind: 'snapshot', entries: [...byKey.values()], txId: head });
          return true;
        },
      };
    },
    (update) => listener({ kind: 'changes', entries: update.entries, txId: update.txId }),
    () => listener({ kind: 'invalidated' })
  );
}

/**
 * Register view for an in-memory Flock replica. Initial state is the room's
 * complete raw export; changes carry clocks, so buffered and repeated changes
 * merge in any order.
 */
export function observeFlockRegisters(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  listener: (event: FlockRegisterObservationEvent) => void
): FlockObservation {
  return observe<FlockChangesUpdate>(
    client,
    namespace,
    (onUpdate) =>
      client.beginFlockChangesSubscription(namespace, room, [], onUpdate, {
        snapshot: false,
        registers: true,
      }),
    (_update, isCurrent) => {
      const buffered: FlockChangesUpdate[] = [];
      return {
        buffer: (update) => buffered.push(update),
        async run() {
          const { bytes, roomTxId } = await client.exportFlockRaw(namespace, room);
          if (!isCurrent()) return false;
          listener({ kind: 'snapshot', file: bytes, txId: roomTxId });
          const registers = buffered.flatMap((update) => update.registers ?? []);
          if (registers.length) listener({ kind: 'changes', registers, txId: roomTxId });
          return true;
        },
      };
    },
    (update) => listener({ kind: 'changes', registers: update.registers ?? [], txId: update.txId }),
    () => listener({ kind: 'invalidated' })
  );
}

/**
 * Loro document mode: the room's raw snapshot (with `since`, only the ops past
 * that version: `delta`), then binary updates.
 */
export type LoroDocObservationEvent =
  | { kind: 'snapshot'; file: Uint8Array; delta: boolean; txId: number }
  | { kind: 'changes'; updates: Uint8Array[]; txId: number }
  | { kind: 'invalidated' };

/**
 * Update view for an in-memory Loro replica. Initial state is the room's raw
 * export, or the ops past `since` for a replica that kept an earlier state;
 * buffered or repeated updates import in any order.
 */
export function observeLoroDoc(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  listener: (event: LoroDocObservationEvent) => void,
  since?: Readonly<Record<string, number>>
): FlockObservation {
  return observe<LoroUpdates>(
    client,
    namespace,
    (onUpdate) => client.beginLoroUpdatesSubscription(namespace, room, onUpdate),
    (_update, isCurrent) => {
      const buffered: Uint8Array[] = [];
      return {
        buffer: (update) => buffered.push(...update.updates),
        async run() {
          const { bytes, roomTxId } = since
            ? await client.exportLoroSince(namespace, room, since)
            : await client.exportLoroRaw(namespace, room);
          if (!isCurrent()) return false;
          listener({ kind: 'snapshot', file: bytes, delta: since !== undefined, txId: roomTxId });
          if (buffered.length) listener({ kind: 'changes', updates: buffered, txId: roomTxId });
          return true;
        },
      };
    },
    (update) => listener({ kind: 'changes', updates: update.updates, txId: update.txId }),
    () => listener({ kind: 'invalidated' })
  );
}

/** Changed-path mode: `reset` when (re)established at the head, then path changes. */
export type LoroPathObservationEvent =
  | { kind: 'reset'; txId: number }
  | { kind: 'changes'; changes: LoroPathChange[]; txId: number }
  | { kind: 'invalidated' };

/**
 * Changed-path view of a Loro document that is read on demand rather than
 * replicated: no initial state is loaded; a reader re-reads what it holds on
 * each `reset`. Path changes carry no contents.
 */
export function observeLoroPaths(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  listener: (event: LoroPathObservationEvent) => void
): FlockObservation {
  return observe<LoroPathChanges>(
    client,
    namespace,
    (onUpdate) => client.beginLoroPathsSubscription(namespace, room, onUpdate),
    (update, isCurrent) => {
      const buffered: LoroPathChange[] = [];
      return {
        buffer: (next) => buffered.push(...next.changes),
        async run() {
          if (!isCurrent()) return false;
          listener({ kind: 'reset', txId: update.roomTxId });
          if (buffered.length)
            listener({ kind: 'changes', changes: buffered, txId: update.roomTxId });
          return true;
        },
      };
    },
    (update) => listener({ kind: 'changes', changes: update.changes, txId: update.txId }),
    () => listener({ kind: 'invalidated' })
  );
}

/** A legacy Flock replica's complete JSON export, tombstones and clocks included. */
export interface LegacyFlockBundle {
  readonly version: number;
  readonly entries: Readonly<Record<string, { readonly c: string; readonly d?: unknown }>>;
}

export const MIGRATIONS_ROOM: RoomKey = { kind: 'flock', id: 'lody-migrations' };

const PAGE = { maxRows: 4096, maxBytes: 1024 * 1024 };
const READ_CHUNK = 1024;

/** Canonical JSON for value comparison; object key order is not significant. */
const canonical = (value: unknown): string =>
  value !== null && typeof value === 'object'
    ? Array.isArray(value)
      ? `[${value.map(canonical).join(',')}]`
      : `{${Object.keys(value)
          .sort()
          .map(
            (key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`
          )
          .join(',')}}`
    : typeof value === 'bigint'
      ? value.toString()
      : JSON.stringify(value);
const stateOf = (entry: { deleted: boolean; value: unknown } | undefined) =>
  entry ? (entry.deleted ? 'deleted' : `=${canonical(entry.value)}`) : 'missing';
const legacyStateOf = (record: { d?: unknown }) =>
  'd' in record && record.d !== undefined ? `=${canonical(record.d)}` : 'deleted';

async function readStates(client: RepoClient, namespace: string, room: RoomKey, keys: string[]) {
  const states = new Map<string, string>();
  for (let i = 0; i < keys.length; i += READ_CHUNK) {
    const chunk = keys.slice(i, i + READ_CHUNK);
    const read = await client.flockReadMany(
      namespace,
      room,
      chunk.map((key) => ({ kind: 'key' as const, key: JSON.parse(key) as FlockKey })),
      PAGE
    );
    chunk.forEach((key, index) => states.set(key, stateOf(read.results[index]?.[0])));
  }
  return states;
}

/**
 * Legacy registers the native room does not cover, using bounded reads only.
 * A key whose native state equals the legacy state is covered. For any other
 * key, the legacy record is imported again: under LWW, an older record cannot
 * change a key that holds a newer register, so a changed key proves the first
 * import did not keep that register.
 */
export async function findUncoveredRegisters(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  bundle: LegacyFlockBundle
): Promise<string[]> {
  const native = new Map<string, string>();
  let start: FlockKey | undefined;
  for (;;) {
    const page = await client.flockScanPage(
      namespace,
      room,
      start ? { start: { bound: 'exclusive', key: start } } : {},
      PAGE
    );
    for (const entry of page.entries) native.set(JSON.stringify(entry.key), stateOf(entry));
    if (page.eof) break;
    const last = page.entries.at(-1);
    if (!last) throw new Error('native_repo_page_without_progress');
    start = last.key;
  }
  const differing = Object.entries(bundle.entries)
    .map(([key, record]) => [JSON.stringify(JSON.parse(key)), record] as const)
    .filter(([key, record]) => native.get(key) !== legacyStateOf(record));
  if (differing.length === 0) return [];
  const keys = differing.map(([key]) => key);
  const before = await readStates(client, namespace, room, keys);
  await client.importRoomState(namespace, room, {
    updates: [
      new TextEncoder().encode(
        JSON.stringify({ version: bundle.version, entries: Object.fromEntries(differing) })
      ),
    ],
    enqueueOutbox: false,
  });
  const after = await readStates(client, namespace, room, keys);
  return keys.filter((key) => before.get(key) !== after.get(key));
}

export type LegacyRoomImport = 'imported' | 'already-published';

/**
 * Freeze → import → verify → publish one legacy replica of a room. The caller
 * freezes the source: no legacy writer for that replica runs in native mode,
 * so the bundle is final. Import is an LWW merge that keeps tombstones, clocks
 * and unknown fields, so a retry after any failure is safe. The marker is
 * written only after coverage is proven; until then the source keeps being
 * offered. This is the room-level step a workspace import reuses.
 */
export async function importLegacyRoom(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  source: string,
  load: () => Promise<LegacyFlockBundle | undefined>,
  /**
   * What the replica holds beyond what its remote confirmed. It is queued for
   * upload under this process's writer, as the legacy client would have sent it
   * next; the rest imports as synced.
   */
  unsynced?: () => Promise<LegacyFlockBundle | undefined>
): Promise<LegacyRoomImport> {
  const marker = [room.kind, room.id, source];
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  if ((await client.flockGet(namespace, MIGRATIONS_ROOM, marker)).found) return 'already-published';
  await client.createRoom(namespace, room, nativeRoomEncryption(client, namespace));
  const pending = await unsynced?.();
  if (pending && Object.keys(pending.entries).length > 0)
    await withNativeWriter(client, namespace, () =>
      client.importRoomState(namespace, room, {
        updates: [new TextEncoder().encode(JSON.stringify(pending))],
        ...nativeLocalImportOptions(client, namespace),
      })
    );
  const bundle = await load();
  const entries = bundle ? Object.keys(bundle.entries).length : 0;
  if (bundle && entries > 0) {
    await client.importRoomState(namespace, room, {
      updates: [new TextEncoder().encode(JSON.stringify(bundle))],
      enqueueOutbox: false,
    });
    const missing = await findUncoveredRegisters(client, namespace, room, bundle);
    if (missing.length > 0)
      throw new Error(`native_room_migration_incomplete: ${missing.length} registers`);
  }
  await client.flockBatch(namespace, MIGRATIONS_ROOM, [
    { op: 'put', key: marker, value: { publishedAt: Date.now(), entries } },
  ]);
  return 'imported';
}

/**
 * A replica's legacy backlog progress: items replayed or refused for good, kept
 * in the migrations room so that a write-back (`clearMigrationMarkers`) resets it
 * and enabling the engine again replays what the replica holds by then.
 */
export async function readLegacyBacklogProgress(
  client: RepoClient,
  namespace: string,
  source: string
): Promise<Set<string>> {
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  const settled = new Set<string>();
  let start: (string | number)[] | undefined;
  for (;;) {
    const page = await client.flockScanPage(
      namespace,
      MIGRATIONS_ROOM,
      {
        prefix: ['backlog', source],
        ...(start ? { start: { bound: 'exclusive', key: start } } : {}),
      },
      PAGE_BUDGET
    );
    for (const entry of page.entries)
      if (!entry.deleted && typeof entry.key[2] === 'string') settled.add(entry.key[2]);
    if (page.eof) return settled;
    const last = page.entries.at(-1);
    if (!last) throw new Error('native_repo_page_without_progress');
    start = last.key as (string | number)[];
  }
}

/**
 * Forgets a replica's backlog progress, so its next replay reads all of it
 * again: the replica was written on the legacy path after its last complete
 * replay. Replaying is safe to repeat (turns already present are skipped; Meta
 * and Flock merge).
 */
export async function resetLegacyBacklogProgress(
  client: RepoClient,
  namespace: string,
  source: string
) {
  const settled = await readLegacyBacklogProgress(client, namespace, source);
  if (settled.size === 0) return;
  await client.flockBatch(
    namespace,
    MIGRATIONS_ROOM,
    [...settled].map((key) => ({ op: 'delete' as const, key: ['backlog', source, key] }))
  );
}

export async function settleLegacyBacklogItem(
  client: RepoClient,
  namespace: string,
  source: string,
  key: string,
  outcome: 'written' | 'refused' | 'skipped'
) {
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  await client.flockBatch(namespace, MIGRATIONS_ROOM, [
    { op: 'put', key: ['backlog', source, key], value: { outcome, at: Date.now() } },
  ]);
}

/** Whether a source's replica of a room was already migrated. */
export async function isLegacyRoomPublished(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  source: string
) {
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  return (await client.flockGet(namespace, MIGRATIONS_ROOM, [room.kind, room.id, source])).found;
}

/**
 * Returns every source of every room and document to legacy ownership after a
 * write-back: enabling the native mode again re-imports each replica, CLI and
 * renderers alike, including edits made while the mode was off.
 */
export async function clearMigrationMarkers(client: RepoClient, namespace: string) {
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  let start: (string | number)[] | undefined;
  for (;;) {
    const page = await client.flockScanPage(
      namespace,
      MIGRATIONS_ROOM,
      start ? { start: { bound: 'exclusive', key: start } } : {},
      PAGE_BUDGET
    );
    const live = page.entries.filter((entry) => !entry.deleted);
    if (live.length > 0)
      await client.flockBatch(
        namespace,
        MIGRATIONS_ROOM,
        live.map((entry) => ({ op: 'delete' as const, key: entry.key as (string | number)[] }))
      );
    if (page.eof) return;
    const last = page.entries.at(-1);
    if (!last) throw new Error('native_repo_page_without_progress');
    start = last.key as (string | number)[];
  }
}

/**
 * Returns a source to legacy ownership: its marker is removed, so enabling the
 * native mode again re-imports that replica (an LWW merge of its newer edits).
 */
export async function unpublishLegacyRoom(
  client: RepoClient,
  namespace: string,
  room: RoomKey,
  source: string
) {
  await client.flockBatch(namespace, MIGRATIONS_ROOM, [
    { op: 'delete', key: [room.kind, room.id, source] },
  ]);
}

export type NativeRoostPathSegment = string | number;
export interface NativeRoostParentRef {
  readonly id: string;
  readonly hashHex: string;
}
export interface NativeRoostIndexKey {
  readonly table: string;
  readonly key: Uint8Array;
}
export interface NativeRoostIndexEntry {
  readonly table: string;
  readonly key: Uint8Array;
  readonly value: Uint8Array | null;
}
export interface NativeRoostIndexPut {
  readonly table: string;
  readonly key: Uint8Array;
  readonly value: Uint8Array;
  readonly onceKey?: Uint8Array;
  readonly emitEvent?: boolean;
}
export interface NativeRoostFieldSelector {
  readonly path: readonly NativeRoostPathSegment[];
  readonly json_path?: readonly NativeRoostPathSegment[];
  readonly info?: boolean;
}
export interface NativeRoostCommitMetadata {
  readonly scope: Uint8Array;
  readonly value: Uint8Array;
}
export interface NativeRoostDerivedIndexes {
  readonly through: string;
  readonly puts: readonly NativeRoostIndexPut[];
}
export type NativeRoostBatchWriteOp =
  | {
      readonly op: 'set';
      readonly path: readonly NativeRoostPathSegment[];
      readonly valueJson: string;
    }
  | { readonly op: 'remove'; readonly path: readonly NativeRoostPathSegment[] }
  | {
      readonly op: 'append_text';
      readonly path: readonly NativeRoostPathSegment[];
      readonly text: string;
    }
  | {
      readonly op: 'splice_text';
      readonly path: readonly NativeRoostPathSegment[];
      readonly index: number;
      readonly delete: number;
      readonly text: string;
    }
  | {
      readonly op: 'splice_array';
      readonly path: readonly NativeRoostPathSegment[];
      readonly index: number;
      readonly delete: number;
      readonly valuesJson: string;
    };
export type NativeRoostBatchWrite =
  | {
      readonly kind: 'create';
      readonly parents?: readonly NativeRoostParentRef[];
      readonly contentJson: string;
    }
  | {
      readonly kind: 'create_once';
      readonly key: Uint8Array;
      readonly parents?: readonly NativeRoostParentRef[];
      readonly contentJson: string;
    }
  | {
      readonly kind: 'edit';
      readonly turnIdHex: string;
      readonly expectedNextSeq: number;
      readonly ops: readonly NativeRoostBatchWriteOp[];
    }
  | {
      readonly kind: 'edit_once';
      readonly key: Uint8Array;
      readonly expectedNextSeq: number;
      readonly ops: readonly NativeRoostBatchWriteOp[];
    }
  | { readonly kind: 'seal'; readonly turnIdHex: string; readonly expectedNextSeq: number }
  | { readonly kind: 'seal_once'; readonly key: Uint8Array; readonly expectedNextSeq: number };
export interface NativeRoostWriteBatchOptions {
  readonly indexPuts?: readonly NativeRoostIndexPut[];
  readonly expectedEventCursor?: string;
  readonly expectedIndexes?: readonly NativeRoostIndexEntry[];
  readonly receiptChecks?: readonly NativeRoostIndexEntry[];
  readonly commitMetadata?: NativeRoostCommitMetadata;
  readonly derivedIndexes?: NativeRoostDerivedIndexes;
  readonly exclusive?: boolean;
  readonly writer?: string;
}
export interface NativeRoostWriteBatchResult {
  readonly txId: TxId;
  readonly updates: Array<{ readonly turnIdHex: string; readonly seq: number }>;
  readonly before: string;
  readonly through: string;
  readonly metadataAttached: boolean;
  readonly derivedIndexesApplied: boolean;
  readonly replayed: boolean[];
  readonly onceResults?: ReadonlyArray<{ readonly turnIdHex: string; readonly created: boolean }>;
}
export type NativeRoostV04Query =
  | {
      readonly kind: 'headers';
      readonly limit: number;
      readonly before?: string;
      readonly after?: string;
    }
  | { readonly kind: 'header'; readonly turn_id: string }
  | {
      readonly kind: 'value';
      readonly turn_id: string;
      readonly path: readonly NativeRoostPathSegment[];
      readonly raw_json?: boolean;
    }
  | {
      readonly kind: 'text';
      readonly turn_id: string;
      readonly path: readonly NativeRoostPathSegment[];
      readonly start: number;
      readonly end: number;
      readonly raw_json?: boolean;
    }
  | { readonly kind: 'changes' }
  | { readonly kind: 'events'; readonly after: string; readonly limit: number }
  | { readonly kind: 'turns'; readonly turn_ids: readonly string[] }
  | {
      readonly kind: 'export_updates';
      readonly turn_id: string;
      readonly from: string;
      readonly limit: number;
    }
  | {
      readonly kind: 'index_read';
      readonly keys: readonly { readonly table: string; readonly key_b64: string }[];
    }
  | {
      readonly kind: 'index_scan';
      readonly table: string;
      readonly start_b64?: string;
      readonly end_b64?: string;
      readonly reverse?: boolean;
      readonly limit: number;
    }
  | {
      readonly kind: 'fields';
      readonly turn_id: string;
      readonly selectors: readonly NativeRoostFieldSelector[];
    }
  | {
      readonly kind: 'create_fields';
      readonly turn_id: string;
      readonly selectors: readonly NativeRoostFieldSelector[];
      readonly omit_digest_keys?: readonly string[];
    }
  | { readonly kind: 'commit_metadata'; readonly scope_b64: string; readonly cursor: string }
  | {
      readonly kind: 'commit_metadata_after';
      readonly scope_b64: string;
      readonly after: string;
      readonly limit: number;
    };

/**
 * Public ID of the writer whose turns a call may extend. An object, not bare bytes, so that a stored
 * wire v1 seed cannot be passed by mistake: every frame publishes its owner.
 */
export type NativeRoostOwner = { readonly ownerId: Uint8Array };

export type NativeRoostRepoClient = RepoClient & {
  roostRead(
    namespace: string,
    room: RoomKey,
    query: NativeRoostV04Query
  ): Promise<{ txId: TxId; roomTxId: TxId; value: unknown }>;
  roostWriteBatch(
    namespace: string,
    room: RoomKey,
    owner: NativeRoostOwner,
    writes: readonly NativeRoostBatchWrite[],
    options?: NativeRoostWriteBatchOptions
  ): Promise<NativeRoostWriteBatchResult>;
  roostCompareAndWriteIndex(
    namespace: string,
    room: RoomKey,
    expected: readonly NativeRoostIndexEntry[],
    changes: readonly NativeRoostIndexEntry[],
    options?: { readonly eventKeys?: readonly NativeRoostIndexKey[] }
  ): Promise<{ txId: TxId; committed: boolean }>;
  roostAnnotateCommit(
    namespace: string,
    room: RoomKey,
    scope: Uint8Array,
    through: string,
    before: string,
    value: Uint8Array,
    options?: { readonly ifAbsent?: boolean }
  ): Promise<{ txId: TxId; before: string; value: Uint8Array }>;
};

export function isNativeRoostRepoClient(client: RepoClient): client is NativeRoostRepoClient {
  const candidate = client as Partial<NativeRoostRepoClient>;
  return (
    typeof candidate.roostRead === 'function' &&
    typeof candidate.roostSubscribe === 'function' &&
    typeof candidate.roostWriteBatch === 'function' &&
    typeof candidate.roostCompareAndWriteIndex === 'function' &&
    typeof candidate.roostAnnotateCommit === 'function'
  );
}

const isUnsupportedRpcError = (error: unknown): boolean => {
  if (error instanceof RepoRpcError) {
    return error.code === 'unsupported' || error.code === 'not_supported';
  }
  if (error instanceof Error && error.name === 'RepoRpcError') {
    const code = (error as Error & { code?: unknown }).code;
    return code === 'unsupported' || code === 'not_supported';
  }
  return false;
};

const roostSupport = new WeakMap<RepoClient, Promise<boolean>>();
const roostSupportWatchers = new WeakSet<RepoClient>();
export function nativeSupportsRoost(client: RepoClient): Promise<boolean> {
  if (!isNativeRoostRepoClient(client)) return Promise.resolve(false);
  if (!roostSupportWatchers.has(client) && typeof client.onConnectionStateChange === 'function') {
    roostSupportWatchers.add(client);
    client.onConnectionStateChange((state) => {
      if (state !== 'connected') roostSupport.delete(client);
    });
  }
  let supported = roostSupport.get(client);
  if (!supported) {
    const check = client.engineInfo().then(
      (info) => info.capabilities.includes('roost_v04') && info.capabilities.includes('roost_sync'),
      (error: unknown) => {
        if (isUnsupportedRpcError(error)) return false;
        throw error;
      }
    );
    roostSupport.set(client, check);
    check.catch(() => {
      if (roostSupport.get(client) === check) roostSupport.delete(client);
    });
    supported = check;
  }
  return supported;
}

export function withNativeRoostRoute(
  workspaceId: string,
  routes: readonly StreamRouteRule[],
  includeRoost: boolean
): StreamRouteRule[] {
  const withoutRoost = routes.filter((rule) => rule.kind !== 'roost_stream');
  if (!includeRoost) return withoutRoost;
  return [
    ...withoutRoost,
    {
      kind: 'roost_stream',
      stripPrefix: `${workspaceId}:sh:`,
      streamId: `${workspaceId}:sh:{rest}`,
      rejectRestContains: ':',
    } as StreamRouteRule,
  ];
}

/** Records a native `roost_stream` room in `MIGRATIONS_ROOM` so write-back discovers it. */
export async function recordNativeRoostStream(
  client: RepoClient,
  namespace: string,
  streamId: string,
  source = 'native',
  options?: { readonly shouldAbort?: () => boolean }
): Promise<void> {
  if (options?.shouldAbort?.()) return;
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  if (options?.shouldAbort?.()) return;
  await client.flockBatch(namespace, MIGRATIONS_ROOM, [
    { op: 'put', key: ['roost_stream', streamId, source], value: { recordedAt: Date.now() } },
  ]);
}

/** Removes all discovery/migration markers for a purged `roost_stream` room. */
export async function forgetNativeRoostStream(
  client: RepoClient,
  namespace: string,
  streamId: string,
  options?: { readonly shouldAbort?: () => boolean }
): Promise<void> {
  if (options?.shouldAbort?.()) return;
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  let start: (string | number)[] | undefined;
  for (;;) {
    if (options?.shouldAbort?.()) return;
    const page = await client.flockScanPage(
      namespace,
      MIGRATIONS_ROOM,
      {
        prefix: ['roost_stream', streamId],
        ...(start ? { start: { bound: 'exclusive', key: start } } : {}),
      },
      PAGE_BUDGET
    );
    if (options?.shouldAbort?.()) return;
    const live = page.entries.filter((entry) => !entry.deleted);
    if (live.length > 0) {
      await client.flockBatch(
        namespace,
        MIGRATIONS_ROOM,
        live.map((entry) => ({ op: 'delete' as const, key: entry.key as (string | number)[] }))
      );
    }
    if (page.eof) return;
    const last = page.entries.at(-1);
    if (!last) throw new Error('native_repo_page_without_progress');
    start = last.key as (string | number)[];
  }
}

/** Lists all `roost_stream` ids known in `MIGRATIONS_ROOM` (migrated or created natively). */
export async function listNativeRoostStreamIds(
  client: RepoClient,
  namespace: string
): Promise<string[]> {
  await client.createRoom(namespace, MIGRATIONS_ROOM, 'plaintext');
  const ids = new Set<string>();
  let start: (string | number)[] | undefined;
  for (;;) {
    const page = await client.flockScanPage(
      namespace,
      MIGRATIONS_ROOM,
      {
        prefix: ['roost_stream'],
        ...(start ? { start: { bound: 'exclusive', key: start } } : {}),
      },
      PAGE_BUDGET
    );
    for (const entry of page.entries) {
      if (!entry.deleted && typeof entry.key[1] === 'string') ids.add(entry.key[1]);
    }
    if (page.eof) return [...ids];
    const last = page.entries.at(-1);
    if (!last) throw new Error('native_repo_page_without_progress');
    start = last.key as (string | number)[];
  }
}
