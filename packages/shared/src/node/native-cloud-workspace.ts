import { existsSync } from 'node:fs';
import { createLodyWorkspaceRoutes, type RepoClient } from '@loro-dev/loro-repo-client';
import { LORO_STREAMS_BUCKET_ID } from '../loro-streams-routing';
import {
  MIGRATIONS_ROOM,
  nativeRoomEncryption,
  setNativeNamespaceCloudSynced,
  setNativeNamespaceEncryption,
  setNativeNamespaceRemote,
} from './native-repo';
import { nativeLiveRooms } from './native-encrypted-workspace';
import { recordNativeNamespace } from './native-diagnostics';

/**
 * Connects one plaintext (non-encrypted) cloud workspace's native namespace to
 * its Loro Streams bucket (specs/native-engine-cloud-e2ee.md, phase 2). No
 * keyring or crypto is installed; the remote is configured only after the first
 * valid Streams token is issued.
 */

export interface NativeCloudStreamsToken {
  readonly token: string;
  /** Seconds until the token expires. */
  readonly expiresIn: number;
  readonly gatewayBaseUrl: string;
  readonly bucketId?: string;
}

export interface NativeCloudWorkspaceOptions {
  readonly client: RepoClient;
  /** Engine namespace: the workspace id. */
  readonly workspaceId: string;
  /** This process's Streams token source. Called for first configuration and every refresh. */
  readonly streamsToken: (rejectedToken?: string) => Promise<NativeCloudStreamsToken>;
  /** This process's own machine, whose Machine Flock stays live like the workspace's. */
  readonly machineId?: string;
  /** Runs `retry` after `delayMs` and returns its cancellation; a timer by default. */
  readonly scheduleRetry?: (retry: () => void, delayMs: number) => () => void;
  /** An attempt to configure the cloud remote failed; it is retried on the backoff. */
  readonly onRemoteConfigureFailure?: (error: unknown) => void;
  /**
   * `false` makes live rooms read over SSE (`LODY_LORO_STREAMS_WS_ENABLED` off);
   * otherwise the engine keeps its WebSocket default (falling back to SSE on failure).
   */
  readonly webSocket?: boolean;
}

/** The remote every plaintext cloud workspace's native namespace uses. */
export const NATIVE_CLOUD_REMOTE_ID = 'cloud-streams';

/** Plaintext snapshot policy: matches legacy 5 s debounce, zstd-compressed snapshots. */
export const NATIVE_CLOUD_SNAPSHOT_POLICY = {
  quietMs: 5_000,
  minUpdateBytes: 0,
  maxUpdateBytes: 4 * 1024 * 1024,
} as const;

const REMOTE_RETRY_FIRST_MS = 1_000;
const REMOTE_RETRY_MAX_MS = 30_000;
const timerRetry = (retry: () => void, delayMs: number) => {
  const timer = setTimeout(retry, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

const CLOUD_TOKEN_PRIORITY = 200;

/**
 * Kept in the engine's local migrations room (never synced) from the first
 * attach until the cloud remote is configured: until then the engine has no
 * remote to count this namespace's local writes against.
 */
const REMOTE_UNCONFIGURED_KEY = ['remote-unconfigured', NATIVE_CLOUD_REMOTE_ID];

async function cloudRemoteStatuses(client: RepoClient, workspaceId: string) {
  return client
    .getRemoteStatus(workspaceId, NATIVE_CLOUD_REMOTE_ID)
    .catch(() => [] as Awaited<ReturnType<RepoClient['getRemoteStatus']>>);
}

/**
 * Rows of a plaintext cloud workspace this installation's engine has not
 * uploaded yet. A namespace attached before its cloud remote was ever
 * configured (a first native start offline) counts one so switch-off writes its
 * local edits back to the legacy replica.
 */
export async function nativeCloudPendingUpload(
  dataDir: string,
  workspaceId: string,
  connect: () => Promise<{ client: RepoClient }>
): Promise<number> {
  if (!existsSync(dataDir)) return 0;
  const { client } = await connect();
  const statuses = await cloudRemoteStatuses(client, workspaceId);
  if (statuses.length === 0) {
    await client.createRoom(workspaceId, MIGRATIONS_ROOM, 'plaintext').catch(() => {});
    const marker = await client
      .flockGet(workspaceId, MIGRATIONS_ROOM, REMOTE_UNCONFIGURED_KEY)
      .catch(() => ({ found: false }));
    return marker.found ? 1 : 0;
  }
  return statuses.reduce((total, status) => total + status.pendingOutbox, 0);
}

export interface NativeCloudWorkspace {
  /** Re-runs remote configuration and policy install (e.g. after network or auth recovery). */
  refresh(): Promise<void>;
  /** Stops serving tokens and reinstalling on reconnect. */
  close(): void;
}

type TokenSource = NativeCloudWorkspaceOptions['streamsToken'];
const tokenSlots = new WeakMap<RepoClient, Map<string, { source?: TokenSource }>>();
async function serveCloudTokens(client: RepoClient, workspaceId: string, source: TokenSource) {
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
    remoteIds: [NATIVE_CLOUD_REMOTE_ID],
    priority: CLOUD_TOKEN_PRIORITY,
    getToken: async ({ rejectedToken }) => {
      if (!slot.source) throw new Error('native_cloud_token_unavailable');
      const grant = await slot.source(rejectedToken ?? undefined);
      return { token: grant.token, expiresInMs: grant.expiresIn * 1000 };
    },
  });
  return slot;
}

/**
 * Attaches a plaintext cloud workspace's namespace to its Loro Streams remote.
 * Registers plaintext encryption first so any conflict with an encrypted
 * workspace fails closed. Opening never waits on the network: if token
 * acquisition fails, the remote is retried with exponential backoff up to 30 s.
 */
export async function attachNativeCloudWorkspace(
  options: NativeCloudWorkspaceOptions
): Promise<NativeCloudWorkspace> {
  const { client, workspaceId } = options;
  setNativeNamespaceEncryption(client, workspaceId, 'plaintext');
  setNativeNamespaceCloudSynced(client, workspaceId, true);
  if ((await cloudRemoteStatuses(client, workspaceId)).length === 0) {
    await client.createRoom(workspaceId, MIGRATIONS_ROOM, 'plaintext');
    await client.flockBatch(workspaceId, MIGRATIONS_ROOM, [
      { op: 'put', key: REMOTE_UNCONFIGURED_KEY, value: true },
    ]);
  }

  let serial: Promise<unknown> = Promise.resolve();
  let closed = false;
  let slot: { source?: TokenSource } | undefined;
  let interest: Promise<{ release(): Promise<void> } | undefined> | undefined;
  let remoteConfigured = false;
  let retryDelay = REMOTE_RETRY_FIRST_MS;
  let cancelRetry: (() => void) | undefined;
  const scheduleRetry = options.scheduleRetry ?? timerRetry;

  const holdLiveRooms = async () => {
    const rooms = nativeLiveRooms(workspaceId, options.machineId);
    for (const room of rooms)
      await client.createRoom(workspaceId, room, nativeRoomEncryption(client, workspaceId));
    return client.holdRoomInterest(workspaceId, rooms);
  };

  const configureCloudRemote = async () => {
    const grant = await options.streamsToken();
    await client.configureRemote(workspaceId, {
      remote_id: NATIVE_CLOUD_REMOTE_ID,
      base_url: grant.gatewayBaseUrl,
      bucket: grant.bucketId ?? LORO_STREAMS_BUCKET_ID,
      encrypted: false,
      snapshot_zstd: true,
      routes: createLodyWorkspaceRoutes(workspaceId, {
        excludePrefixes: ['session-comment-'],
        excludeFlockPrefixes: ['lody-migrations'],
      }),
    });
    remoteConfigured = true;
    await client.flockBatch(workspaceId, MIGRATIONS_ROOM, [
      { op: 'delete', key: REMOTE_UNCONFIGURED_KEY },
    ]);
    if (!closed) setNativeNamespaceRemote(client, workspaceId, NATIVE_CLOUD_REMOTE_ID);
  };

  const install = async () => {
    await client.setSnapshotPolicy(workspaceId, {
      ...NATIVE_CLOUD_SNAPSHOT_POLICY,
      enabled: true,
    });
    if (options.webSocket === false) await client.setLiveTransport(workspaceId, { mode: 'sse' });
    recordNativeNamespace(workspaceId, options.webSocket === false ? 'sse' : 'engine-default');
    if (!closed) slot ??= await serveCloudTokens(client, workspaceId, options.streamsToken);
    if (!closed && !remoteConfigured)
      await configureCloudRemote().catch((error: unknown) =>
        options.onRemoteConfigureFailure?.(error)
      );
    if (!closed && remoteConfigured)
      interest ??= holdLiveRooms().catch(() => {
        interest = undefined;
        return undefined;
      });
  };

  const run = <A>(work: () => Promise<A>): Promise<A> => {
    const next = serial.then(work, work);
    serial = next.catch(() => {});
    return next;
  };

  const armRetry = () => {
    if (closed || remoteConfigured || cancelRetry) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, REMOTE_RETRY_MAX_MS);
    cancelRetry = scheduleRetry(() => {
      cancelRetry = undefined;
      void reinstall().catch((error: unknown) => options.onRemoteConfigureFailure?.(error));
    }, delay);
  };

  const reinstall = () => run(install).finally(armRetry);

  const stopServing = () => {
    closed = true;
    cancelRetry?.();
    cancelRetry = undefined;
    offState();
    if (slot?.source === options.streamsToken) slot.source = undefined;
    setNativeNamespaceRemote(client, workspaceId, undefined);
    setNativeNamespaceCloudSynced(client, workspaceId, false);
    void interest?.then((held) => held?.release()).catch(() => {});
    interest = undefined;
  };

  await run(install).catch((error: unknown) => options.onRemoteConfigureFailure?.(error));
  armRetry();

  const offState = client.onConnectionStateChange((state) => {
    if (closed || state !== 'connected') return;
    void reinstall().catch((error: unknown) => options.onRemoteConfigureFailure?.(error));
  });

  return {
    refresh: () => {
      if (closed) return Promise.resolve();
      cancelRetry?.();
      cancelRetry = undefined;
      retryDelay = REMOTE_RETRY_FIRST_MS;
      return reinstall();
    },
    close: stopServing,
  };
}
