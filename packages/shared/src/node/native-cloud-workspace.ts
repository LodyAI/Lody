import { existsSync } from 'node:fs';
import { createLodyWorkspaceRoutes, type RepoClient } from '@loro-dev/loro-repo-client';
import { LORO_STREAMS_BUCKET_ID } from '../loro-streams-routing';
import {
  NATIVE_LOCAL_ONLY_DOC_PREFIXES,
  NATIVE_LOCAL_ONLY_FLOCK_PREFIXES,
} from '../native-workspace-meta-ipc';
import {
  MIGRATIONS_ROOM,
  nativeRoomEncryption,
  nativeSupportsRoost,
  setNativeNamespaceCloudSynced,
  setNativeNamespaceEncryption,
  setNativeNamespaceRemote,
  withNativeRoostRoute,
} from './native-repo';
import { nativeLiveRooms } from './native-encrypted-workspace';
import { recordNativeNamespace } from './native-diagnostics';

export interface NativeCloudStreamsToken {
  readonly token: string;
  readonly expiresIn: number;
  readonly gatewayBaseUrl: string;
  readonly bucketId?: string;
}

export interface NativeCloudWorkspaceOptions {
  readonly client: RepoClient;
  readonly workspaceId: string;
  readonly streamsToken: (rejectedToken?: string) => Promise<NativeCloudStreamsToken>;
  readonly machineId?: string;
  readonly scheduleRetry?: (retry: () => void, delayMs: number) => () => void;
  readonly onRemoteConfigureFailure?: (error: unknown) => void;
  readonly webSocket?: boolean;
}

export const NATIVE_CLOUD_REMOTE_ID = 'cloud-streams';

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
const REMOTE_UNCONFIGURED_KEY = ['remote-unconfigured', NATIVE_CLOUD_REMOTE_ID];

async function cloudRemoteStatuses(client: RepoClient, workspaceId: string) {
  return client
    .getRemoteStatus(workspaceId, NATIVE_CLOUD_REMOTE_ID)
    .catch(() => [] as Awaited<ReturnType<RepoClient['getRemoteStatus']>>);
}

/**
 * Records that a plaintext cloud namespace has local/migrated state before any
 * `cloud-streams` remote is configured (e.g. `--offline` startup), so
 * {@link nativeCloudPendingUpload} preserves backlog visibility until a remote attaches.
 */
export async function markNativeCloudRemoteUnconfigured(
  client: RepoClient,
  workspaceId: string
): Promise<void> {
  if ((await cloudRemoteStatuses(client, workspaceId)).length === 0) {
    await client.createRoom(workspaceId, MIGRATIONS_ROOM, 'plaintext');
    await client.flockBatch(workspaceId, MIGRATIONS_ROOM, [
      { op: 'put', key: REMOTE_UNCONFIGURED_KEY, value: true },
    ]);
  }
}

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
  refresh(): Promise<void>;
  close(): void;
}

type TokenSource = NativeCloudWorkspaceOptions['streamsToken'];
const tokenSlots = new WeakMap<
  RepoClient,
  Map<string, { readonly slot: { source?: TokenSource }; readonly ready: Promise<void> }>
>();
async function serveCloudTokens(
  client: RepoClient,
  workspaceId: string,
  source: TokenSource,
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
        remoteIds: [NATIVE_CLOUD_REMOTE_ID],
        priority: CLOUD_TOKEN_PRIORITY,
        getToken: async ({ rejectedToken }) => {
          if (!slot.source) throw new Error('native_cloud_token_unavailable');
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

export async function attachNativeCloudWorkspace(
  options: NativeCloudWorkspaceOptions
): Promise<NativeCloudWorkspace> {
  const { client, workspaceId } = options;
  setNativeNamespaceEncryption(client, workspaceId, 'plaintext');
  setNativeNamespaceCloudSynced(client, workspaceId, true);
  await markNativeCloudRemoteUnconfigured(client, workspaceId);

  let serial: Promise<unknown> = Promise.resolve();
  let closed = false;
  let slot: { source?: TokenSource } | undefined;
  let interest: Promise<{ release(): Promise<void> } | undefined> | undefined;
  let remoteConfigured = false;
  let configuredRoostRoute: boolean | undefined;
  let roostCapabilityChecked = false;
  let retryDelay = REMOTE_RETRY_FIRST_MS;
  let cancelRetry: (() => void) | undefined;
  const scheduleRetry = options.scheduleRetry ?? timerRetry;

  const holdLiveRooms = async () => {
    const rooms = nativeLiveRooms(workspaceId, options.machineId);
    for (const room of rooms)
      await client.createRoom(workspaceId, room, nativeRoomEncryption(client, workspaceId));
    return client.holdRoomInterest(workspaceId, rooms);
  };

  const configureCloudRemote = async (includeRoost: boolean) => {
    const grant = await options.streamsToken();
    if (closed) return;
    await client.configureRemote(workspaceId, {
      remote_id: NATIVE_CLOUD_REMOTE_ID,
      base_url: grant.gatewayBaseUrl,
      bucket: grant.bucketId ?? LORO_STREAMS_BUCKET_ID,
      encrypted: false,
      snapshot_zstd: true,
      routes: withNativeRoostRoute(
        workspaceId,
        createLodyWorkspaceRoutes(workspaceId, {
          excludePrefixes: ['session-comment-', ...NATIVE_LOCAL_ONLY_DOC_PREFIXES],
          excludeFlockPrefixes: ['lody-migrations', ...NATIVE_LOCAL_ONLY_FLOCK_PREFIXES],
        }),
        includeRoost
      ),
    });
    if (closed) return;
    remoteConfigured = true;
    configuredRoostRoute = includeRoost;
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
    if (!closed) {
      const boundSlot = await serveCloudTokens(
        client,
        workspaceId,
        options.streamsToken,
        () => closed,
        (bound) => {
          slot = bound;
        }
      );
      if (!boundSlot) return;
      slot = boundSlot;
    }
    const includeRoost = await nativeSupportsRoost(client);
    roostCapabilityChecked = true;
    if (!closed && (!remoteConfigured || configuredRoostRoute !== includeRoost))
      await configureCloudRemote(includeRoost).catch((error: unknown) =>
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
    if (closed || (remoteConfigured && roostCapabilityChecked) || cancelRetry) return;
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
    remoteConfigured = false;
    configuredRoostRoute = undefined;
    roostCapabilityChecked = false;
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
    if (closed) return;
    if (state !== 'connected') {
      roostCapabilityChecked = false;
      return;
    }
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
