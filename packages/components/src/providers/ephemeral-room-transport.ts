import { rendererStreamsHost } from '../lib/streams-host';
import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import {
  EphemeralStoreAdaptor,
  EphemeralStreamCrdt,
  type EphemeralStreamSubscription,
} from '@loro-dev/streams-crdt/loro';
import type { EphemeralStore } from 'loro-crdt';
import {
  LORO_STREAMS_BUCKET_ID,
  LORO_STREAMS_PRESENCE_SHARD_IDS,
  createLoroStreamUrl,
  loroStreamsWebSocketOptions,
  type LoroStreamsWebSocketOptions,
  getLoroMetaStreamId,
  getLoroStreamsPresenceBaseUrl,
  pickLoroStreamsPresenceShardId,
  type LoroStreamsPresenceShardId,
  type WorkspaceId,
} from '@lody/shared';
import type { RoomSyncState } from '@/lib/room-sync-state';

export type EphemeralRoomAuthCallback = (context?: {
  reason: string;
}) => Promise<string | undefined>;

export type EphemeralRoomStoreEvent = {
  readonly by: 'local' | 'import' | 'timeout';
  readonly added: readonly string[];
  readonly updated: readonly string[];
  readonly removed: readonly string[];
};

export type EphemeralRoomStoreLike = {
  getAllStates(): Record<string, unknown>;
  subscribe(listener: (event?: EphemeralRoomStoreEvent) => void): () => void;
  destroy(): void;
};

export type EphemeralRoomTransportLike = {
  join(
    options: Parameters<EphemeralStreamCrdt['join']>[0]
  ): ReturnType<EphemeralStreamCrdt['join']>;
  close(): Promise<void>;
};

/**
 * Combined status emitted by `EphemeralStreamCrdt` subscriptions. Mapped onto
 * {@link RoomSyncState} so ephemeral rooms can live in the same room-sync
 * registry as durable rooms ('joined' means bootstrap applied, hence 'synced').
 */
export const EPHEMERAL_STATUS_TO_SYNC_STATE: Record<string, RoomSyncState> = {
  connecting: 'connecting',
  joined: 'synced',
  reconnecting: 'reconnecting',
  disconnected: 'disconnected',
  error: 'error',
};

// A first join that never completes surfaces no terminal status: the library
// retries the SSE connect forever while the room reports 'connecting', so the
// workspace reconnect loop (which only reacts to 'error'/'disconnected') never
// intervenes and the room is silently dead for the whole page lifetime. The
// watchdog bounds that silence: a room that hasn't reached 'synced' by the
// deadline is restarted on a freshly drawn presence shard, so a stalled host
// or an exhausted per-host connection budget gets a new draw instead of a
// permanent empty presence set.
const EPHEMERAL_JOIN_WATCHDOG_BASE_MS = 20_000;
const EPHEMERAL_JOIN_WATCHDOG_MAX_MS = 120_000;

const noopEphemeralAuth: EphemeralRoomAuthCallback = async () => undefined;

export type EphemeralRoomTransportMode = 'streams' | 'app-server';

export type EphemeralRoomStartArgs =
  | {
      mode: 'app-server';
    }
  | {
      mode?: 'streams';
      /** Workspace-authorized bucket; ordinary callers retain the default. */
      bucketId?: string;
      baseUrl: string;
      webSocketEnabled?: boolean;
      webSocketAuth?: LoroStreamsWebSocketOptions['auth'];
      auth: EphemeralRoomAuthCallback;
      /** Hosted shard topology (bare host suffix) injected at runtime; absent for unsharded gateways. */
      shardHostSuffix?: string;
    };

export type EphemeralRoomBaseOptions = {
  workspaceId: WorkspaceId;
  authPoolKey?: string;
  /**
   * Transport backend for this room. Defaults to `'streams'` (direct Loro Streams).
   * `'app-server'` delegates URLs, sharding, auth, and reconnect to `lody-app-server`,
   * skipping random shard selection and the join watchdog timer.
   */
  mode?: EphemeralRoomTransportMode;
  /**
   * Presence subdomain shard for this tab. Defaults to a random shard so multiple
   * tabs spread across hosts and don't exhaust the browser's per-host connection
   * limit. Pass a fixed id in tests for deterministic URLs.
   */
  presenceShardId?: LoroStreamsPresenceShardId;
  onWarning?: (message: string, context?: Record<string, unknown>) => void;
};

/**
 * Shared lifecycle for a Loro Streams ephemeral room: generation-gated
 * connect/reconnect, status → {@link RoomSyncState} mapping, and bounded
 * teardown. Presence and machine-monitor transports extend this and supply
 * only their per-room specifics (stream-url tag, store, snapshot delivery).
 *
 * The ephemeral read loop terminates on non-retriable errors (e.g. 401 after a
 * long sleep) instead of retrying, so 'error'/'disconnected' here mean "dead
 * until externally restarted" — the workspace reconnect loop watches
 * {@link getSyncState}/{@link needsReconnect} and restarts the transport.
 */
export abstract class EphemeralRoomTransport<
  TStore extends EphemeralRoomStoreLike,
  TOptions extends EphemeralRoomBaseOptions,
> {
  protected store: TStore | null = null;
  protected transport: EphemeralRoomTransportLike | null = null;
  private subscription: EphemeralStreamSubscription | null = null;
  private detachStoreListener: (() => void) | null = null;
  protected generation = 0;
  protected streamUrl: string | null = null;
  // Mutable: the join watchdog re-draws the shard on restart so a retry never
  // re-queues on the same stalled host. A fixed options.presenceShardId
  // (tests) is never re-drawn.
  protected presenceShardId: LoroStreamsPresenceShardId;
  private syncState: RoomSyncState = 'idle';
  private readonly syncStateListeners = new Set<(state: RoomSyncState) => void>();
  private isAppServerMode: boolean;
  private joinWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private joinWatchdogAttempt = 0;
  private lastStartArgs: EphemeralRoomStartArgs | null = null;

  constructor(protected readonly options: TOptions) {
    this.isAppServerMode = options.mode === 'app-server';
    this.presenceShardId = this.isAppServerMode
      ? (options.presenceShardId ?? LORO_STREAMS_PRESENCE_SHARD_IDS[0])
      : (options.presenceShardId ?? pickLoroStreamsPresenceShardId());
  }

  getSyncState(): RoomSyncState {
    return this.syncState;
  }

  subscribeSyncState(listener: (state: RoomSyncState) => void): () => void {
    this.syncStateListeners.add(listener);
    listener(this.syncState);
    return () => {
      this.syncStateListeners.delete(listener);
    };
  }

  needsReconnect(): boolean {
    return this.syncState === 'error' || this.syncState === 'disconnected';
  }

  abstract shouldRestartOnExternalWake(nowMs?: number): boolean;

  start(args: EphemeralRoomStartArgs): void {
    void this.teardownResources(`failed to close previous ${this.roomLabel}`);
    this.lastStartArgs = args;
    const generation = (this.generation += 1);
    const store = this.createStore();
    let streamUrl: string | null = null;
    let transport: EphemeralRoomTransportLike;
    if (args.mode === 'app-server') {
      this.isAppServerMode = true;
      transport = this.createTransport({
        streamUrl: '',
        auth: noopEphemeralAuth,
        store,
      });
    } else {
      this.isAppServerMode = false;
      const durableStreamUrl = createLoroStreamUrl({
        bucketId: args.bucketId ?? LORO_STREAMS_BUCKET_ID,
        streamId: getLoroMetaStreamId(this.options.workspaceId),
        baseUrl: getLoroStreamsPresenceBaseUrl(
          args.baseUrl,
          this.presenceShardId,
          args.shardHostSuffix
        ),
      });
      streamUrl = this.tagStreamUrl(durableStreamUrl);
      transport = this.createTransport({
        streamUrl,
        auth: args.auth,
        store,
        ...loroStreamsWebSocketOptions(
          args.webSocketEnabled === true,
          args.baseUrl,
          this.options.authPoolKey ?? this.options.workspaceId,
          args.webSocketAuth
        ),
      });
    }
    this.store = store;
    this.transport = transport;
    this.streamUrl = streamUrl;
    this.detachStoreListener = store.subscribe((event) => this.onStoreChange(store, event));
    this.setSyncState('connecting');
    this.onRoomStarted(store);

    void Promise.resolve()
      .then(async () => {
        if (args.mode !== 'app-server') {
          await args.auth({ reason: 'request' });
        }
        if (generation !== this.generation) return undefined;
        return transport.join({
          onStatusChange: (status) => {
            if (generation !== this.generation) return;
            this.setSyncState(EPHEMERAL_STATUS_TO_SYNC_STATE[status] ?? 'connecting');
            if (status === 'joined') this.onJoined(store);
          },
        });
      })
      .then((result) => {
        if (!result) return;
        if (generation !== this.generation) {
          if (result.ok) result.value.unsubscribe();
          return;
        }
        if (result.ok) {
          this.subscription = result.value;
          return;
        }
        this.setSyncState('error');
        this.warn(`failed to join ${this.roomLabel}`, { error: result.error });
      })
      .catch((error: unknown) => {
        if (generation !== this.generation) return;
        this.setSyncState('error');
        this.warn(`failed to start ${this.roomLabel}`, { error });
      });
  }

  async stop(): Promise<void> {
    this.generation += 1;
    this.lastStartArgs = null;
    this.setSyncState('idle');
    this.onBeforeStop();
    await this.teardownResources(`failed to close ${this.roomLabel}`);
  }

  protected setSyncState(next: RoomSyncState): void {
    if (this.syncState === next) return;
    this.syncState = next;
    if (next === 'synced') {
      this.joinWatchdogAttempt = 0;
      this.clearJoinWatchdog();
    } else if (next === 'connecting' || next === 'reconnecting') {
      // States the library can sit in forever without ever reporting a
      // terminal status; bound them with the join watchdog.
      this.scheduleJoinWatchdog();
    } else {
      // 'error'/'disconnected'/'idle': the workspace reconnect loop (or stop)
      // owns recovery from terminal states.
      this.clearJoinWatchdog();
    }
    for (const listener of Array.from(this.syncStateListeners)) {
      listener(next);
    }
  }

  private scheduleJoinWatchdog(): void {
    if (this.isAppServerMode || this.joinWatchdogTimer !== null || this.lastStartArgs === null) {
      return;
    }
    const generation = this.generation;
    const delayMs = Math.min(
      EPHEMERAL_JOIN_WATCHDOG_BASE_MS * 2 ** Math.min(this.joinWatchdogAttempt, 3),
      EPHEMERAL_JOIN_WATCHDOG_MAX_MS
    );
    this.joinWatchdogTimer = setTimeout(() => {
      this.joinWatchdogTimer = null;
      if (generation !== this.generation) return;
      const state = this.syncState;
      if (state !== 'connecting' && state !== 'reconnecting') return;
      const args = this.lastStartArgs;
      if (!args) return;
      this.joinWatchdogAttempt += 1;
      if (this.options.presenceShardId == null) {
        this.presenceShardId = pickLoroStreamsPresenceShardId();
      }
      this.warn(`restarting stalled ${this.roomLabel}`, {
        syncState: state,
        attempt: this.joinWatchdogAttempt,
        presenceShardId: this.presenceShardId,
      });
      this.start(args);
    }, delayMs);
  }

  private clearJoinWatchdog(): void {
    if (this.joinWatchdogTimer === null) return;
    clearTimeout(this.joinWatchdogTimer);
    this.joinWatchdogTimer = null;
  }

  protected async teardownResources(closeErrorMessage: string): Promise<void> {
    this.onBeforeTeardown();
    this.detachStoreListener?.();
    this.detachStoreListener = null;
    this.subscription?.unsubscribe();
    this.subscription = null;
    const store = this.store;
    const transport = this.transport;
    this.store = null;
    this.transport = null;
    this.streamUrl = null;
    if (transport) {
      try {
        await transport.close();
      } catch (error) {
        this.warn(closeErrorMessage, { error });
      }
    }
    store?.destroy();
  }

  protected warn(message: string, context?: Record<string, unknown>): void {
    this.options.onWarning?.(`${this.warnPrefix}: ${message}`, context);
  }

  protected createTransport(args: {
    streamUrl: string;
    auth: EphemeralRoomAuthCallback;
    store: TStore;
    webSocket?: LoroStreamsWebSocketOptions;
  }): EphemeralRoomTransportLike {
    return new EphemeralStreamCrdt({
      ...(args.webSocket ? { webSocket: args.webSocket } : {}),
      streamUrl: args.streamUrl,
      fetch: createStreamsAttribution(rendererStreamsHost(), {
        target: args.streamUrl,
        wsTarget: args.webSocket?.url,
      }).fetch,
      auth: args.auth,
      adaptor: EphemeralStoreAdaptor(args.store as unknown as EphemeralStore),
    });
  }

  /** Log prefix for {@link warn} (kept per-subclass to preserve existing log lines). */
  protected abstract readonly warnPrefix: string;
  /** Human label for this room, used in join/close warning messages. */
  protected abstract readonly roomLabel: string;
  /** Build the room's ephemeral store (subclass owns the TTL and test injection). */
  protected abstract createStore(): TStore;
  /** Tag the durable meta stream URL with the room's ephemeral channel. */
  protected abstract tagStreamUrl(durableStreamUrl: string): string;
  /** React to a store mutation (deliver a fresh snapshot to consumers). */
  protected abstract onStoreChange(store: TStore, event?: EphemeralRoomStoreEvent): void;
  /** Extra setup once the store+transport are wired and sync state is 'connecting'. */
  protected onRoomStarted(_store: TStore): void {}
  /** Runs when the room reaches 'joined'; defaults to delivering a snapshot. */
  protected onJoined(store: TStore): void {
    this.onStoreChange(store);
  }
  /** Synchronous extras before store/transport are torn down (this.store still set). */
  protected onBeforeTeardown(): void {}
  /** Synchronous extras at the start of {@link stop}, before teardown. */
  protected onBeforeStop(): void {}
}
