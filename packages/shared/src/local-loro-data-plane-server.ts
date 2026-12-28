import { Cause, Effect, Exit } from 'effect';
import { makeLocalLoroWriterOwner } from './local-loro-writer';
import { exportLocalFlock } from './local-loro-writer/sdk';
import {
  getProcessLocalLoroWriterLegacy,
  LocalLoroWriterLegacyFailure,
  type LocalLoroWriterLegacy,
} from './local-loro-writer/legacy';
import { LoroDoc, VersionVector } from 'loro-crdt';
import type { TransportRoomStatus } from 'loro-repo';
import {
  base64ToBytes,
  buildDocUpdateChunkPayloads,
  buildFlockDirtyKeyBundle,
  bytesToBase64,
  chunkFlockBundle,
  computeDataPlanePayloadBudget,
  createDocUpdateTransferId,
  decodeFlockVersion,
  DocUpdateChunkAssembler,
  encodeFlockKey,
  encodeFlockVersion,
  extractFlockBundleEntryClocks,
  extractFlockBundleVersion,
  formatFlockClock,
  isEmptyFlockBundle,
  LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
  LOCAL_LORO_DATA_PLANE_MAX_PAYLOAD_BYTES,
  LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  measureDataPlaneFrameBytes,
  measureDataPlaneJsonBytes,
  mergeFlockVersions,
  roomKey,
  type FlockEntryInfoLike,
  type FlockKeyPart,
  type FlockSubscribeBatchLike,
  type FlockVersionVector,
  type LocalLoroDataPlaneClientMessage,
  type LocalLoroDataPlaneRoom,
  type LocalLoroDataPlaneServerMessage,
  type LocalLoroJoinMessage,
  type LocalLoroUpdateMessage,
} from './local-loro-data-plane';

export type LocalLoroFlockLike = {
  exportJson(from: FlockVersionVector): unknown | Promise<unknown>;
  importJson(bundle: unknown): void | Promise<void>;
  /** Exclusive/visible flock version vector — the incremental-export baseline. */
  version(): FlockVersionVector;
  getEntry?: (key: FlockKeyPart[]) => FlockEntryInfoLike | undefined;
  commit?: () => void;
  subscribe(listener: (batch: FlockSubscribeBatchLike) => void): () => void;
};

/**
 * One connected transport link (a socket), as seen by the server engine. A
 * single connection can multiplex many peers: the Electron relay funnels every
 * renderer window through one daemon socket, so per-peer sync state is keyed by
 * peerId, never by connection id. The connection id only scopes teardown when
 * the socket itself dies.
 *
 * Flow control mirrors `net.Socket.write`: `send` always accepts the message;
 * returning `false` asks the engine to pause this connection's writer until
 * `onDrain` fires. A connection without `onDrain` (in-memory harnesses) never
 * exerts backpressure — a `false` return is ignored. This is what keeps a slow
 * consumer SLOW instead of DEAD: the engine stops exporting for it (deltas
 * coalesce against the per-peer frontier) rather than buffering unboundedly or
 * destroying the socket.
 */
export type LocalLoroDataPlaneServerConnection = {
  id: string;
  send: (message: LocalLoroDataPlaneServerMessage) => boolean | void;
  onDrain?: (listener: () => void) => () => void;
};

/**
 * Presence source for the local plane. Presence is one-way here (CLI →
 * renderer): the server pushes a snapshot to every connected client on change,
 * so local-first renderers get machine/session liveness without connecting to
 * the cloud presence stream. Snapshots are taken at WRITE time (latest-wins),
 * so a burst of presence changes against a slow connection collapses to one frame.
 *
 * INVARIANT: this plane carries LOCAL-ORIGIN presence only — the entries the
 * serving CLI process itself authors, never the remote peers its workspace-wide
 * presence replica also holds. The renderer merges by origin and treats this
 * snapshot as authoritative (`mergePresenceSnapshots`), so the obligation is in
 * both method names; the rationale is in `specs/local-first-two-plane.md`.
 */
export type LocalLoroPresenceSource = {
  encodeLocalOrigin: () => Uint8Array;
  subscribeLocalOrigin: (listener: () => void) => () => void;
};

/**
 * Device-resource source for the local plane. `encodeAll` is right here, and
 * the presence invariant above does not apply: the renderer routes device
 * resources per target machine rather than merging planes by origin, and this
 * channel is bidirectional (the renderer publishes observer leases through it),
 * so the whole store is genuinely shared state. Remote machines are addressed
 * through the cloud machine-monitor channel instead, never through this one.
 */
export type LocalLoroMachineMonitorSource = {
  encodeAll: () => Uint8Array;
  subscribe: (listener: () => void) => () => void;
  apply: (update: Uint8Array) => void;
};

export type LocalLoroDocRoomJoinHandler = (docId: string) => void | Promise<void>;
export type LocalLoroFlockRoomHandler = (flockDocId: string) => void | Promise<void>;
export type LocalLoroMetaFlockUpdateHandler = () => void | Promise<void>;

export type LocalLoroDataPlaneServerOptions = {
  workspaceId: string;
  resolveDoc: (docId: string) => Promise<LoroDoc>;
  resolveFlockDoc: (flockDocId: string) => Promise<LocalLoroFlockLike>;
  // The `meta` room is loro-repo's internal metaFlock (doc registry + per-doc
  // metadata), NOT a named flock doc — resolving it via `resolveFlockDoc('meta')`
  // would open a detached user flock, so renderer `upsertDocMeta` writes would
  // never reach the CLI's real metaFlock (and its doc-metadata live monitor /
  // dispatch watcher). When provided, the meta room is resolved through this
  // instead. Falls back to `resolveFlockDoc('meta')` when omitted (test harness).
  resolveMetaFlock?: () => Promise<LocalLoroFlockLike>;
  presenceSource?: LocalLoroPresenceSource | null;
  machineMonitorSource?: LocalLoroMachineMonitorSource | null;
  promptSuggestionSource?: Pick<LocalLoroMachineMonitorSource, 'encodeAll' | 'subscribe'> | null;
  // Sender-side frame discipline (R4): a sync payload above this is never
  // written as one frame. Flock payloads are chunked entry-wise; doc payloads
  // are sliced into `doc-update-chunk` frames the peer reassembles before one
  // import. Only a single flock ENTRY above the budget is terminal.
  maxPayloadBytes?: number;
  maxFrameBytes?: number;
  onDocRoomJoin?: LocalLoroDocRoomJoinHandler;
  onDocRoomLeave?: LocalLoroDocRoomJoinHandler;
  onFlockRoomJoin?: LocalLoroFlockRoomHandler;
  onFlockRoomLeave?: LocalLoroFlockRoomHandler;
  onMetaFlockUpdate?: LocalLoroMetaFlockUpdateHandler;
  onFlockRoomUpdate?: LocalLoroFlockRoomHandler;
  onError?: (error: unknown, context: string) => void;
  // Share one scheduler across workspace engines so no workspace's bulk export
  // can monopolize another workspace's local control path.
  writerLegacy?: LocalLoroWriterLegacy;
};

type DocSubscriber = {
  peerId: string;
  connection: LocalLoroDataPlaneServerConnection;
  // The newest join requestId from this peer. A queued join-reply task whose
  // requestId no longer matches is superseded (the client only accepts the
  // reply matching its latest pending join); building it anyway would advance
  // `lastSentVV` for a reply the client discards, silently losing the catch-up.
  latestJoinRequestId: string;
  // Server's version vector the peer is known to have. Down-sync deltas are
  // exported from here AT WRITE TIME (not at change time), so however long a
  // slow connection stays blocked, it costs one coalesced delta — never a
  // queue of stale frames. Advanced to the doc's version captured before each
  // export, and set to the peer's `haveVersion` when the peer sends an update
  // (so a peer's own ops are never echoed back to it).
  lastSentVV: VersionVector;
};

type FlockSubscriber = {
  peerId: string;
  connection: LocalLoroDataPlaneServerConnection;
  latestJoinRequestId: string;
  lastSentVersion: FlockVersionVector;
  pendingDirtyKeys: Map<string, FlockKeyPart[]>;
  needsFullDeltaExport: boolean;
  uploadedClocks: Map<string, string>;
};

type DocRoomEntry = {
  scope: 'doc';
  room: LocalLoroDataPlaneRoom;
  doc: LoroDoc;
  unsubscribe: () => void;
  subscribers: Map<string, DocSubscriber>;
  // Per-peer reassembly of chunked doc-update uploads. Entries are dropped
  // when the peer leaves/disconnects, when a plain `doc-update` supersedes a
  // partial transfer, and with the room itself.
  uploadAssemblers: Map<string, DocUpdateChunkAssembler>;
};

type FlockRoomEntry = {
  scope: 'flock';
  room: LocalLoroDataPlaneRoom;
  flock: LocalLoroFlockLike;
  unsubscribe: () => void;
  changeSeq: number;
  subscribers: Map<string, FlockSubscriber>;
};

type RoomEntry = DocRoomEntry | FlockRoomEntry;

// Writer work items. Sync payloads are deliberately NOT materialized here:
// a task names (room, peer) and the export happens when the connection is
// writable, against the frontier as it is THEN. That single property is the
// engine's flow control — outbound memory is bounded by one in-flight frame
// per connection, and bursts coalesce for free.
type WriterTask =
  | { kind: 'message'; message: LocalLoroDataPlaneServerMessage }
  | { kind: 'join-reply'; roomKey: string; peerId: string; requestId: string }
  | { kind: 'sync'; roomKey: string; peerId: string }
  | { kind: 'presence' }
  | { kind: 'machine-monitor' }
  | { kind: 'prompt-suggestions' };

/**
 * Transport-agnostic server half of the local Loro data plane. It holds one
 * entry per room (shared across all peers), subscribes to the underlying CRDT
 * once, and syncs each subscribed PEER incrementally from its own frontier
 * (per-peer `lastSentVV` / `lastSentVersion`), so sibling windows multiplexed
 * over the same relay socket sync independently and a sender's own ops are
 * never echoed.
 *
 * Scheduling is PULL-based: CRDT subscriptions only mark (room, peer) dirty;
 * a per-connection writer exports and frames deltas when the connection can
 * accept them (`send` → boolean + `onDrain`, mirroring `net.Socket.write`).
 * There is no eager per-change export, no broadcast chain, and no
 * slow-consumer disconnect: backpressure propagates to the export step itself.
 * The engine performs no I/O — the CLI socket server (and the in-memory test
 * harness) drive it via `handleMessage`.
 */
/** @deprecated Room resolution/join/leave/import remains Promise orchestration.
 * All outbound work consumes the one native LocalLoroWriter via its Legacy facade. */
export class LocalLoroDataPlaneServerLegacy {
  private readonly rooms = new Map<string, RoomEntry>();
  // `null` resolves mean the build was superseded by an invalidation; retry.
  private readonly resolveInFlight = new Map<string, Promise<RoomEntry | null>>();
  // Per room key, bumped by `invalidateDocRoom`, so a room build already in
  // flight can discover that the doc it resolved has since been evicted.
  private readonly roomGenerations = new Map<string, number>();
  // Every connected client receives workspace presence pushes.
  private readonly presenceReceivers = new Map<string, LocalLoroDataPlaneServerConnection>();
  private readonly machineMonitorReceivers = new Map<string, LocalLoroDataPlaneServerConnection>();
  private readonly writerOwner = makeLocalLoroWriterOwner();
  private readonly disconnectedIds = new Set<string>();
  private presenceUnsubscribe: (() => void) | null = null;
  private readonly promptSuggestionReceivers = new Map<
    string,
    LocalLoroDataPlaneServerConnection
  >();
  private promptSuggestionUnsubscribe: (() => void) | null = null;
  private machineMonitorUnsubscribe: (() => void) | null = null;
  private docRoomJoinHandler: LocalLoroDocRoomJoinHandler | null = null;
  private docRoomLeaveHandler: LocalLoroDocRoomJoinHandler | null = null;
  private flockRoomJoinHandler: LocalLoroFlockRoomHandler | null = null;
  private flockRoomLeaveHandler: LocalLoroFlockRoomHandler | null = null;
  private metaFlockUpdateHandler: LocalLoroMetaFlockUpdateHandler | null = null;
  private flockRoomUpdateHandler: LocalLoroFlockRoomHandler | null = null;
  private readonly writerLegacy: LocalLoroWriterLegacy;
  private disposed = false;
  private disposeReceipt: Promise<void> | null = null;
  private disposeFailure: Cause.Cause<unknown> | null = null;

  constructor(private readonly options: LocalLoroDataPlaneServerOptions) {
    this.writerLegacy = options.writerLegacy ?? getProcessLocalLoroWriterLegacy();
    this.docRoomJoinHandler = options.onDocRoomJoin ?? null;
    this.docRoomLeaveHandler = options.onDocRoomLeave ?? null;
    this.flockRoomJoinHandler = options.onFlockRoomJoin ?? null;
    this.flockRoomLeaveHandler = options.onFlockRoomLeave ?? null;
    this.metaFlockUpdateHandler = options.onMetaFlockUpdate ?? null;
    this.flockRoomUpdateHandler = options.onFlockRoomUpdate ?? null;
    if (options.presenceSource) {
      this.presenceUnsubscribe = options.presenceSource.subscribeLocalOrigin(() =>
        this.broadcastPresence()
      );
    }
    if (options.promptSuggestionSource) {
      this.promptSuggestionUnsubscribe = options.promptSuggestionSource.subscribe(() => {
        for (const connection of this.promptSuggestionReceivers.values()) {
          this.offer(connection, { kind: 'prompt-suggestions' });
        }
      });
    }
    if (options.machineMonitorSource) {
      this.machineMonitorUnsubscribe = options.machineMonitorSource.subscribe(() =>
        this.broadcastMachineMonitor()
      );
    }
  }

  setDocRoomJoinHandler(handler: LocalLoroDocRoomJoinHandler | null): void {
    this.docRoomJoinHandler = handler;
  }

  setDocRoomLeaveHandler(handler: LocalLoroDocRoomJoinHandler | null): void {
    this.docRoomLeaveHandler = handler;
  }

  setFlockRoomJoinHandler(handler: LocalLoroFlockRoomHandler | null): void {
    this.flockRoomJoinHandler = handler;
  }

  setFlockRoomLeaveHandler(handler: LocalLoroFlockRoomHandler | null): void {
    this.flockRoomLeaveHandler = handler;
  }

  setMetaFlockUpdateHandler(handler: LocalLoroMetaFlockUpdateHandler | null): void {
    this.metaFlockUpdateHandler = handler;
  }

  setFlockRoomUpdateHandler(handler: LocalLoroFlockRoomHandler | null): void {
    this.flockRoomUpdateHandler = handler;
  }

  publishRoomStatus(room: LocalLoroDataPlaneRoom, status: TransportRoomStatus): void {
    const entry = this.rooms.get(roomKey(room));
    if (!entry) {
      return;
    }
    for (const subscriber of entry.subscribers.values()) {
      this.enqueueMessage(subscriber.connection, {
        type: 'room-status',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId: this.options.workspaceId,
        peerId: subscriber.peerId,
        room,
        status,
      });
    }
  }

  /**
   * Drop the cached room for `docId` because its underlying LoroDoc instance is
   * no longer the repo's.
   *
   * A doc room resolves its `LoroDoc` ONCE (`buildDocRoom`) and holds it for as
   * long as the room has subscribers. `repo.unloadDoc(docId)` evicts that
   * instance from the repo's cache, so the next `openPersistedDoc` returns a
   * DIFFERENT object — and the room keeps importing/exporting against the
   * orphan: renderer uploads vanish, CLI writes stop being pushed, and nothing
   * errors (the room stays `joined`, and relay pings never touch this path).
   * Re-joining does not repair it either, because `ensureRoom` returns the
   * cached entry.
   *
   * The caller must invoke this AFTER the unload completes, so a racing join
   * cannot re-open the doc into the repo cache just before it is evicted.
   * Updates that land in the window are not lost: peers reconcile against the
   * server version on (re)join and re-upload whatever the server is missing.
   */
  invalidateDocRoom(docId: string): void {
    const room: LocalLoroDataPlaneRoom = { scope: 'doc', docId };
    const key = roomKey(room);
    // Bump FIRST and unconditionally, ahead of the `this.rooms` lookup: a room
    // build racing this eviction has not installed its entry yet, so the lookup
    // would miss it and return having published nothing. The generation is what
    // lets that build discard itself instead of installing a room bound to the
    // instance the repo just dropped.
    this.roomGenerations.set(key, (this.roomGenerations.get(key) ?? 0) + 1);
    const entry = this.rooms.get(key);
    if (!entry || entry.scope !== 'doc') {
      return;
    }
    // Queued sync work names (room, peer) and is materialized at write time, so
    // a task left over from the old room would export against the REBUILT one
    // and could emit an `update` ahead of its `joined` reply, breaking the FIFO
    // ordering `enqueueJoinReply` relies on.
    this.dropQueuedRoomWork(key);
    // Publish before dropping the entry: `publishRoomStatus` reads the room's
    // subscribers, and outbound recovery depends entirely on the peer rejoining
    // — once the entry is gone there is no subscriber left to mark dirty, so a
    // renderer that is only READING the session would stay stale forever.
    //
    // `disconnected` and not `reconnecting`: only `disconnected`/`error` are
    // terminal in `createRoomSyncTracker.needsReconnect()`, and that predicate
    // is what `roomSyncRegistry.anyNeedsReconnect()` — hence the renderer's
    // local reconnect loop — gates on. A `reconnecting` status reads as
    // "already recovering" and the loop would never fire. `disconnected` is
    // also the honest description: the server dropped this room and the peer
    // must re-join to get another one.
    this.publishRoomStatus(room, 'disconnected');
    entry.unsubscribe();
    entry.subscribers.clear();
    entry.uploadAssemblers.clear();
    this.rooms.delete(key);
  }

  /** Forget queued writer work naming a room that no longer exists. */
  private dropQueuedRoomWork(key: string): void {
    this.writerLegacy.writer.dropRoom(this.writerOwner, key);
  }

  private get maxPayloadBytes(): number {
    return this.options.maxPayloadBytes ?? LOCAL_LORO_DATA_PLANE_MAX_PAYLOAD_BYTES;
  }

  private get maxFrameBytes(): number {
    return this.options.maxFrameBytes ?? LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES;
  }

  async handleMessage(
    connection: LocalLoroDataPlaneServerConnection,
    message: Exclude<LocalLoroDataPlaneClientMessage, { type: 'ping' }>
  ): Promise<void> {
    if (this.disposed || this.disconnectedIds.has(connection.id)) {
      return;
    }
    if (!this.writerOwner.active) {
      this.sendError(connection, {
        code: 'workspace_runtime_unavailable',
        peerId: message.peerId,
        requestId: message.type === 'join' ? message.requestId : undefined,
      });
      return;
    }
    if (message.workspaceId !== this.options.workspaceId) {
      this.sendError(connection, {
        code: 'workspace_mismatch',
        peerId: message.peerId,
        requestId: message.type === 'join' ? message.requestId : undefined,
      });
      return;
    }
    try {
      // Any message from a connection registers it as a presence receiver and
      // gets the current presence snapshot (presence is workspace-level, not
      // per-room).
      this.registerPresenceReceiver(connection);
      if (
        this.options.promptSuggestionSource &&
        !this.promptSuggestionReceivers.has(connection.id)
      ) {
        this.promptSuggestionReceivers.set(connection.id, connection);
        this.offer(connection, { kind: 'prompt-suggestions' });
      }
      switch (message.type) {
        case 'join':
          await this.handleJoin(connection, message);
          return;
        case 'update':
          await this.handleUpdate(connection, message);
          return;
        case 'leave':
          this.unsubscribePeer(message.peerId, roomKey(message.room));
          return;
        case 'detach':
          this.detachPeer(message.peerId);
          return;
        case 'subscribe':
          if (this.options.presenceSource) {
            this.enqueuePresence(connection);
          }
          if (this.options.promptSuggestionSource) {
            this.offer(connection, { kind: 'prompt-suggestions' });
          }
          return;
        case 'machine-monitor':
          this.registerMachineMonitorReceiver(connection);
          this.options.machineMonitorSource?.apply(base64ToBytes(message.dataBase64));
          return;
      }
    } catch (error) {
      this.options.onError?.(error, `handleMessage:${message.type}`);
      this.sendError(connection, {
        code: 'data_plane_error',
        message: errorMessage(error),
        peerId: message.peerId,
        requestId: message.type === 'join' ? message.requestId : undefined,
        room: 'room' in message ? message.room : undefined,
      });
    }
  }

  private registerPresenceReceiver(connection: LocalLoroDataPlaneServerConnection): void {
    if (!this.options.presenceSource || this.presenceReceivers.has(connection.id)) {
      return;
    }
    this.presenceReceivers.set(connection.id, connection);
    this.enqueuePresence(connection);
  }

  private broadcastPresence(): void {
    if (this.disposed) {
      return;
    }
    for (const connection of this.presenceReceivers.values()) {
      this.enqueuePresence(connection);
    }
  }

  private registerMachineMonitorReceiver(connection: LocalLoroDataPlaneServerConnection): void {
    if (!this.options.machineMonitorSource || this.machineMonitorReceivers.has(connection.id)) {
      return;
    }
    this.machineMonitorReceivers.set(connection.id, connection);
    this.enqueueMachineMonitor(connection);
  }

  private broadcastMachineMonitor(): void {
    if (this.disposed) return;
    for (const connection of this.machineMonitorReceivers.values()) {
      this.enqueueMachineMonitor(connection);
    }
  }

  /**
   * Tear the engine down (workspace runtime stopping): releases the presence
   * subscription AND every room's CRDT subscription, so a stale engine can never
   * keep pushing from a destroyed repo.
   */
  disposeLegacy(): Promise<void> {
    this.writerLegacy.writer.revoke(this.writerOwner);
    this.disposed = true;
    return (this.disposeReceipt ??= Promise.resolve()
      .then(async () => {
        let failure: Cause.Cause<unknown> = Cause.empty;
        const release = (cleanup: () => void) => {
          try {
            cleanup();
          } catch (error) {
            failure = Cause.combine(failure, Cause.die(error));
          }
        };
        release(() => {
          this.presenceUnsubscribe?.();
          this.presenceUnsubscribe = null;
        });
        release(() => {
          this.machineMonitorUnsubscribe?.();
          this.machineMonitorUnsubscribe = null;
        });
        release(() => {
          this.promptSuggestionUnsubscribe?.();
          this.promptSuggestionUnsubscribe = null;
        });
        this.promptSuggestionReceivers.clear();
        this.presenceReceivers.clear();
        this.machineMonitorReceivers.clear();
        for (const [key, entry] of this.rooms)
          release(() => {
            entry.unsubscribe();
            entry.subscribers.clear();
            this.rooms.delete(key);
            this.notifyDocRoomLeave(entry.room);
            this.notifyFlockRoomLeave(entry.room);
          });
        this.roomGenerations.clear();
        const writer = await this.writerLegacy.executeEffect(
          this.writerLegacy.writer.closeOwner(this.writerOwner).pipe(Effect.exit)
        );
        if (Exit.isFailure(writer)) failure = Cause.combine(failure, writer.cause);
        if (failure.reasons.length > 0) {
          this.disposeFailure ??= failure;
          throw new LocalLoroWriterLegacyFailure(this.disposeFailure);
        }
        this.disposeFailure = null;
      })
      .finally(() => {
        this.disposeReceipt = null;
      }));
  }

  /** Synchronous revocation precedes the awaited physical-writer release. */
  handleDisconnectLegacy(connectionId: string): Promise<void> {
    this.disconnectedIds.add(connectionId);
    this.promptSuggestionReceivers.delete(connectionId);
    this.presenceReceivers.delete(connectionId);
    this.machineMonitorReceivers.delete(connectionId);
    let failure: Cause.Cause<unknown> = Cause.empty;
    for (const key of [...this.rooms.keys()]) {
      const entry = this.rooms.get(key);
      if (!entry) continue;
      for (const [peerId, subscriber] of [...entry.subscribers]) {
        if (subscriber.connection.id === connectionId) {
          entry.subscribers.delete(peerId);
          if (entry.scope === 'doc') entry.uploadAssemblers.delete(peerId);
        }
      }
      try {
        this.releaseRoomIfEmptyLegacy(key, entry);
      } catch (error) {
        failure = Cause.combine(failure, Cause.die(error));
      }
    }
    return this.writerLegacy.executeEffect(
      this.writerLegacy.writer.disconnect(connectionId).pipe(
        Effect.exit,
        Effect.flatMap((exit) => {
          const combined = Exit.isFailure(exit) ? Cause.combine(failure, exit.cause) : failure;
          return combined.reasons.length > 0 ? Effect.failCause(combined) : Effect.void;
        })
      )
    );
  }

  /** Drop every subscription held by one peer (adapter close / dead window). */
  private detachPeer(peerId: string): void {
    for (const key of [...this.rooms.keys()]) {
      this.unsubscribePeer(peerId, key);
    }
  }

  private async handleJoin(
    connection: LocalLoroDataPlaneServerConnection,
    message: LocalLoroJoinMessage
  ): Promise<void> {
    const key = roomKey(message.room);
    for (;;) {
      const entry = await this.ensureRoom(message.room);
      if (this.disposed || this.disconnectedIds.has(connection.id)) {
        this.releaseRoomIfEmptyLegacy(key, entry);
        return;
      }
      // The liveness check and the registration below MUST stay in one
      // synchronous block. `ensureRoom`'s generation check only covers the
      // window before the entry is installed, and every `await` after it —
      // including returning from a helper — reopens the window. Registering on
      // an invalidated entry is worse than the bug this class fixes:
      // `buildJoinReplyFrames` would find no room and emit nothing, parking the
      // client on `connecting` forever, which is not terminal and so never
      // wakes the renderer's reconnect loop.
      if (this.rooms.get(key) !== entry) {
        continue;
      }
      // Register inbound (serialized with leave/detach on this connection), then
      // let the writer build the catch-up reply when the connection is writable.
      // The reply task is FIFO-ordered before any sync task this registration can
      // produce, so `joined` always precedes the room's `update` frames.
      if (entry.scope === 'doc') {
        entry.subscribers.set(message.peerId, {
          peerId: message.peerId,
          connection,
          latestJoinRequestId: message.requestId,
          lastSentVV: decodeVersion(message.haveVersion),
        });
      } else {
        entry.subscribers.set(message.peerId, {
          peerId: message.peerId,
          connection,
          latestJoinRequestId: message.requestId,
          lastSentVersion: decodeFlockVersion(message.haveVersion),
          pendingDirtyKeys: new Map(),
          needsFullDeltaExport: false,
          uploadedClocks: new Map(),
        });
      }
      this.enqueueJoinReply(connection, key, message.peerId, message.requestId);
      if (message.room.scope === 'doc') {
        this.notifyDocRoomJoin(message.room.docId);
      } else if (message.room.scope === 'flock-doc') {
        this.notifyFlockRoomJoin(message.room.flockDocId);
      }
      return;
    }
  }

  private notifyDocRoomJoin(docId: string): void {
    if (!this.docRoomJoinHandler) {
      return;
    }
    void Promise.resolve(this.docRoomJoinHandler(docId)).catch((error) => {
      this.options.onError?.(error, 'onDocRoomJoin');
    });
  }

  private notifyFlockRoomJoin(flockDocId: string): void {
    if (!this.flockRoomJoinHandler) {
      return;
    }
    void Promise.resolve(this.flockRoomJoinHandler(flockDocId)).catch((error) => {
      this.options.onError?.(error, 'onFlockRoomJoin');
    });
  }

  private notifyMetaFlockUpdate(): void {
    if (!this.metaFlockUpdateHandler) {
      return;
    }
    try {
      void Promise.resolve(this.metaFlockUpdateHandler()).catch((error) => {
        this.options.onError?.(error, 'onMetaFlockUpdate');
      });
    } catch (error) {
      this.options.onError?.(error, 'onMetaFlockUpdate');
    }
  }

  private notifyFlockRoomUpdate(flockDocId: string): void {
    if (!this.flockRoomUpdateHandler) {
      return;
    }
    try {
      void Promise.resolve(this.flockRoomUpdateHandler(flockDocId)).catch((error) => {
        this.options.onError?.(error, 'onFlockRoomUpdate');
      });
    } catch (error) {
      this.options.onError?.(error, 'onFlockRoomUpdate');
    }
  }

  private notifyDocRoomLeave(room: LocalLoroDataPlaneRoom): void {
    if (room.scope !== 'doc' || !this.docRoomLeaveHandler) {
      return;
    }
    void Promise.resolve(this.docRoomLeaveHandler(room.docId)).catch((error) => {
      this.options.onError?.(error, 'onDocRoomLeave');
    });
  }

  private notifyFlockRoomLeave(room: LocalLoroDataPlaneRoom): void {
    if (room.scope !== 'flock-doc' || !this.flockRoomLeaveHandler) {
      return;
    }
    void Promise.resolve(this.flockRoomLeaveHandler(room.flockDocId)).catch((error) => {
      this.options.onError?.(error, 'onFlockRoomLeave');
    });
  }

  private async handleUpdate(
    connection: LocalLoroDataPlaneServerConnection,
    message: LocalLoroUpdateMessage
  ): Promise<void> {
    const key = roomKey(message.room);
    let entry = await this.ensureRoom(message.room);
    if (this.disposed || this.disconnectedIds.has(connection.id)) {
      this.releaseRoomIfEmptyLegacy(key, entry);
      return;
    }
    // Same one-synchronous-block requirement as `handleJoin`: an invalidation
    // landing after the entry was installed but before this resumes would make
    // the import below write into the doc the repo already evicted, on an entry
    // that is no longer subscribed — dead in both directions, silently.
    while (this.rooms.get(key) !== entry) {
      entry = await this.ensureRoom(message.room);
    }
    if (entry.scope === 'doc') {
      if (message.payload.kind === 'flock-json') {
        this.sendError(connection, {
          code: 'payload_kind_mismatch',
          message: 'expected doc-update',
          peerId: message.peerId,
          room: message.room,
        });
        return;
      }
      let dataBase64: string | null;
      if (message.payload.kind === 'doc-update') {
        // A plain update supersedes any stale partial chunk transfer from this
        // peer (e.g. a re-flush after a mid-transfer send failure).
        entry.uploadAssemblers.delete(message.peerId);
        dataBase64 = message.payload.dataBase64;
      } else {
        let assembler = entry.uploadAssemblers.get(message.peerId);
        if (!assembler) {
          assembler = new DocUpdateChunkAssembler();
          entry.uploadAssemblers.set(message.peerId, assembler);
        }
        dataBase64 = assembler.push(message.payload);
        if (dataBase64 === null) {
          return;
        }
        entry.uploadAssemblers.delete(message.peerId);
      }
      // Mark the sending peer as already holding everything up to its reported
      // version BEFORE the import-triggered subscription fires, so the change we
      // just received is never echoed straight back to it — while every OTHER
      // peer (including siblings on the same relay socket) still gets its delta.
      const subscriber = entry.subscribers.get(message.peerId);
      if (subscriber) {
        subscriber.lastSentVV = decodeVersion(message.haveVersion);
      }
      entry.doc.import(base64ToBytes(dataBase64));
      // The doc.subscribe handler marks the other subscribers dirty; their
      // writers export the delta when writable.
      return;
    }
    if (message.payload.kind !== 'flock-json') {
      this.sendError(connection, {
        code: 'payload_kind_mismatch',
        message: 'expected flock-json',
        peerId: message.peerId,
        room: message.room,
      });
      return;
    }
    const subscriber = entry.subscribers.get(message.peerId);
    const hasPointLookup = typeof entry.flock.getEntry === 'function';
    if (subscriber) {
      if (message.haveVersion) {
        subscriber.lastSentVersion = mergeFlockVersions(
          subscriber.lastSentVersion,
          decodeFlockVersion(message.haveVersion)
        );
      } else if (!hasPointLookup) {
        const bundleVersion = extractFlockBundleVersion(message.payload.bundle);
        if (bundleVersion) {
          subscriber.lastSentVersion = mergeFlockVersions(
            subscriber.lastSentVersion,
            bundleVersion
          );
        }
      }
    }
    const uploadedClocks =
      subscriber && hasPointLookup ? extractFlockBundleEntryClocks(message.payload.bundle) : null;
    if (subscriber && uploadedClocks) {
      for (const [encodedKey, clockStr] of uploadedClocks) {
        subscriber.uploadedClocks.set(encodedKey, clockStr);
      }
    }
    const beforeSeq = entry.changeSeq;
    try {
      await entry.flock.importJson(message.payload.bundle);
      entry.flock.commit?.();
    } finally {
      if (subscriber && uploadedClocks) {
        for (const [encodedKey, clockStr] of uploadedClocks) {
          if (subscriber.uploadedClocks.get(encodedKey) === clockStr) {
            subscriber.uploadedClocks.delete(encodedKey);
          }
        }
      }
    }
    if (entry.changeSeq !== beforeSeq) {
      if (entry.room.scope === 'meta') {
        this.notifyMetaFlockUpdate();
      } else if (entry.room.scope === 'flock-doc') {
        this.notifyFlockRoomUpdate(entry.room.flockDocId);
      }
    }
  }

  private async ensureRoom(room: LocalLoroDataPlaneRoom): Promise<RoomEntry> {
    const key = roomKey(room);
    // Loops only when an invalidation lands while this call was resolving, and
    // every retry needs its own invalidation — so it cannot spin.
    for (;;) {
      const existing = this.rooms.get(key);
      if (existing) {
        return existing;
      }
      const inFlight = this.resolveInFlight.get(key);
      if (inFlight) {
        const shared = await inFlight;
        if (shared) {
          return shared;
        }
        continue;
      }
      // Captured BEFORE resolving. `resolveDoc` reads the repo's instance
      // cache, so a build that started before `invalidateDocRoom` bumped this
      // counter can be holding the very instance the repo then evicted.
      // Installing it would recreate the orphaned room that invalidation exists
      // to prevent — and silently, because that invalidation found no entry in
      // `this.rooms` and so published no status to trigger a rejoin.
      const generation = this.roomGenerations.get(key) ?? 0;
      const build = (async (): Promise<RoomEntry | null> => {
        const entry =
          room.scope === 'doc'
            ? await this.buildDocRoom(room, room.docId)
            : await this.buildFlockRoom(room, await this.resolveFlockForRoom(room));
        if (this.disposed) {
          entry.unsubscribe();
          throw new Error('data_plane_engine_disposed');
        }
        if ((this.roomGenerations.get(key) ?? 0) !== generation) {
          entry.unsubscribe();
          return null;
        }
        this.rooms.set(key, entry);
        return entry;
      })().finally(() => this.resolveInFlight.delete(key));
      this.resolveInFlight.set(key, build);
      const resolved = await build;
      if (resolved) {
        return resolved;
      }
    }
  }

  private async buildDocRoom(room: LocalLoroDataPlaneRoom, docId: string): Promise<DocRoomEntry> {
    const doc = await this.options.resolveDoc(docId);
    const entry: DocRoomEntry = {
      scope: 'doc',
      room,
      doc,
      unsubscribe: () => {},
      subscribers: new Map(),
      uploadAssemblers: new Map(),
    };
    entry.unsubscribe = doc.subscribe(() => this.markRoomDirty(entry));
    return entry;
  }

  private resolveFlockForRoom(room: LocalLoroDataPlaneRoom): Promise<LocalLoroFlockLike> {
    if (room.scope === 'flock-doc') {
      return this.options.resolveFlockDoc(room.flockDocId);
    }
    // scope === 'meta'
    return this.options.resolveMetaFlock
      ? this.options.resolveMetaFlock()
      : this.options.resolveFlockDoc('meta');
  }

  private async buildFlockRoom(
    room: LocalLoroDataPlaneRoom,
    flock: LocalLoroFlockLike
  ): Promise<FlockRoomEntry> {
    const entry: FlockRoomEntry = {
      scope: 'flock',
      room,
      flock,
      unsubscribe: () => {},
      changeSeq: 0,
      subscribers: new Map(),
    };
    entry.unsubscribe = flock.subscribe((batch: FlockSubscribeBatchLike) => {
      entry.changeSeq += 1;
      this.markFlockRoomDirty(entry, batch);
    });
    return entry;
  }

  private markFlockRoomDirty(entry: FlockRoomEntry, batch: FlockSubscribeBatchLike): void {
    if (this.disposed) {
      return;
    }
    const key = roomKey(entry.room);
    const getEntry = entry.flock.getEntry;
    if (typeof getEntry === 'function' && Array.isArray(batch?.events)) {
      const changedKeys = new Map<string, FlockKeyPart[]>();
      let hasAllKeys = true;
      for (const event of batch.events) {
        if (Array.isArray(event?.key)) {
          changedKeys.set(encodeFlockKey(event.key), event.key);
        } else {
          hasAllKeys = false;
          break;
        }
      }
      if (hasAllKeys) {
        if (changedKeys.size === 0) {
          this.releaseRoomIfEmptyLegacy(key, entry);
          return;
        }
        for (const subscriber of entry.subscribers.values()) {
          let addedAny = false;
          for (const [encodedKey, keyParts] of changedKeys) {
            if (subscriber.uploadedClocks.size > 0) {
              const uploadedClock = subscriber.uploadedClocks.get(encodedKey);
              if (uploadedClock !== undefined) {
                const current = getEntry.call(entry.flock, keyParts);
                if (current?.clock && formatFlockClock(current.clock) === uploadedClock) {
                  subscriber.pendingDirtyKeys.delete(encodedKey);
                  continue;
                }
              }
            }
            subscriber.pendingDirtyKeys.set(encodedKey, keyParts);
            addedAny = true;
          }
          if (addedAny || subscriber.needsFullDeltaExport) {
            this.enqueueSync(subscriber.connection, key, subscriber.peerId);
          }
        }
        this.releaseRoomIfEmptyLegacy(key, entry);
        return;
      }
    }
    for (const subscriber of entry.subscribers.values()) {
      subscriber.needsFullDeltaExport = true;
      this.enqueueSync(subscriber.connection, key, subscriber.peerId);
    }
    this.releaseRoomIfEmptyLegacy(key, entry);
  }

  /**
   * A room changed: mark every subscriber dirty. No export happens here — the
   * per-connection writer exports from each peer's frontier when that
   * connection is writable, so a burst of N changes costs each peer ONE delta.
   */
  private markRoomDirty(entry: RoomEntry): void {
    if (this.disposed) {
      return;
    }
    const key = roomKey(entry.room);
    for (const subscriber of entry.subscribers.values()) {
      this.enqueueSync(subscriber.connection, key, subscriber.peerId);
    }
    this.releaseRoomIfEmptyLegacy(key, entry);
  }

  // Native writer admission; room resolution/import/lifecycle above remains Legacy.
  private offer(connection: LocalLoroDataPlaneServerConnection, task: WriterTask): void {
    if (this.disposed || this.disconnectedIds.has(connection.id)) return;
    const room =
      task.kind === 'sync' || task.kind === 'join-reply' ? this.rooms.get(task.roomKey) : null;
    const subscriber =
      room && (task.kind === 'sync' || task.kind === 'join-reply')
        ? room.subscribers.get(task.peerId)
        : null;
    this.writerLegacy.writer.offer(connection, {
      owner: this.writerOwner,
      key:
        task.kind === 'sync'
          ? `sync:${task.roomKey}\n${task.peerId}`
          : task.kind === 'presence' ||
              task.kind === 'machine-monitor' ||
              task.kind === 'prompt-suggestions'
            ? task.kind
            : undefined,
      roomKey: task.kind === 'sync' || task.kind === 'join-reply' ? task.roomKey : undefined,
      valid: () =>
        !this.disposed &&
        !this.disconnectedIds.has(connection.id) &&
        (!room ||
          ((task.kind === 'sync' || task.kind === 'join-reply') &&
            this.rooms.get(task.roomKey) === room &&
            room.subscribers.get(task.peerId) === subscriber &&
            (task.kind !== 'join-reply' || subscriber?.latestJoinRequestId === task.requestId))),
      build: this.buildFrames(connection, task),
      onCause: (cause) =>
        this.options.onError?.(new LocalLoroWriterLegacyFailure(cause), `writer:${task.kind}`),
    });
  }

  private enqueueMessage(
    connection: LocalLoroDataPlaneServerConnection,
    message: LocalLoroDataPlaneServerMessage
  ): void {
    this.offer(connection, { kind: 'message', message });
  }
  private enqueueJoinReply(
    connection: LocalLoroDataPlaneServerConnection,
    key: string,
    peerId: string,
    requestId: string
  ): void {
    this.offer(connection, { kind: 'join-reply', roomKey: key, peerId, requestId });
  }
  private enqueueSync(
    connection: LocalLoroDataPlaneServerConnection,
    key: string,
    peerId: string
  ): void {
    this.offer(connection, { kind: 'sync', roomKey: key, peerId });
  }
  private enqueuePresence(connection: LocalLoroDataPlaneServerConnection): void {
    this.offer(connection, { kind: 'presence' });
  }
  private enqueueMachineMonitor(connection: LocalLoroDataPlaneServerConnection): void {
    this.offer(connection, { kind: 'machine-monitor' });
  }

  /**
   * Materialize one writer task into frames. This is the ONLY place sync
   * payloads are exported, so exports always run against the peer's live
   * frontier — everything that changed while the task waited is one delta.
   */
  private buildFrames(
    connection: LocalLoroDataPlaneServerConnection,
    task: WriterTask
  ): Effect.Effect<LocalLoroDataPlaneServerMessage[], unknown> {
    const self = this;
    return Effect.gen(function* () {
      switch (task.kind) {
        case 'message':
          return [task.message];
        case 'presence': {
          const source = self.options.presenceSource;
          if (!source) {
            return [];
          }
          const encoded = source.encodeLocalOrigin();
          if (encoded.length === 0) {
            return [];
          }
          return [
            {
              type: 'presence',
              protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
              workspaceId: self.options.workspaceId,
              dataBase64: bytesToBase64(encoded),
            },
          ];
        }
        case 'prompt-suggestions':
        case 'machine-monitor': {
          const source =
            task.kind === 'prompt-suggestions'
              ? self.options.promptSuggestionSource
              : self.options.machineMonitorSource;
          if (!source) return [];
          const encoded = source.encodeAll();
          if (encoded.length === 0) return [];
          return [
            {
              type: task.kind,
              protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
              workspaceId: self.options.workspaceId,
              dataBase64: bytesToBase64(encoded),
            },
          ];
        }
        case 'join-reply':
          return yield* self.buildJoinReplyFrames(connection, task);
        case 'sync':
          return yield* self.buildSyncFrames(connection, task.roomKey, task.peerId, null);
      }
      const exhaustive: never = task;
      throw new Error(`Unsupported local data-plane writer task: ${String(exhaustive)}`);
    });
  }

  private buildJoinReplyFrames(
    connection: LocalLoroDataPlaneServerConnection,
    task: { roomKey: string; peerId: string; requestId: string }
  ): Effect.Effect<LocalLoroDataPlaneServerMessage[], unknown> {
    const self = this;
    return Effect.gen(function* () {
      const entry = self.rooms.get(task.roomKey);
      if (!entry) {
        return [];
      }
      const subscriber = entry.subscribers.get(task.peerId);
      // Left/detached while queued, or superseded by a rejoin on another
      // connection — the newer connection's own join-reply answers it.
      if (!subscriber || subscriber.connection.id !== connection.id) {
        return [];
      }
      // Superseded by a newer join on the SAME connection (e.g. a visibility-wake
      // force reconnect racing the relay's own rejoin). The client only accepts
      // the reply matching its latest pending requestId, so building this one
      // would advance the send frontier for a discarded reply.
      if (subscriber.latestJoinRequestId !== task.requestId) {
        return [];
      }
      return yield* self
        .buildSyncFrames(connection, task.roomKey, task.peerId, task.requestId)
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.sync((): LocalLoroDataPlaneServerMessage[] => {
                  const failure = new LocalLoroWriterLegacyFailure(cause);
                  self.options.onError?.(failure, 'writer:join-reply');
                  if (
                    self.disposed ||
                    self.disconnectedIds.has(connection.id) ||
                    self.rooms.get(task.roomKey) !== entry ||
                    entry.subscribers.get(task.peerId) !== subscriber ||
                    subscriber.connection.id !== connection.id ||
                    subscriber.latestJoinRequestId !== task.requestId
                  ) {
                    return [];
                  }
                  return [
                    {
                      type: 'error',
                      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                      workspaceId: self.options.workspaceId,
                      code: 'data_plane_error',
                      message: failure.message,
                      peerId: task.peerId,
                      requestId: task.requestId,
                      room: entry.room,
                    },
                  ];
                })
          )
        );
    });
  }

  /**
   * Export the peer's delta and frame it. With `joinRequestId` set the first
   * frame is the `joined` reply (carrying the catch-up payload when non-empty);
   * chunked flock catch-ups continue as ordinary `update` frames behind it.
   */
  private buildSyncFrames(
    connection: LocalLoroDataPlaneServerConnection,
    key: string,
    peerId: string,
    joinRequestId: string | null
  ): Effect.Effect<LocalLoroDataPlaneServerMessage[], unknown> {
    const self = this;
    return Effect.gen(function* () {
      const entry = self.rooms.get(key);
      if (!entry) {
        return [];
      }
      const subscriber = entry.subscribers.get(peerId);
      if (!subscriber || subscriber.connection.id !== connection.id) {
        return [];
      }
      if (entry.scope === 'doc') {
        const docSubscriber = subscriber as DocSubscriber;
        // Capture BEFORE export: ops landing in between are re-sent next pass
        // (idempotent) instead of silently skipped.
        const serverVV = entry.doc.oplogVersion();
        const delta = entry.doc.export({ mode: 'update', from: docSubscriber.lastSentVV });
        const serverVersion = bytesToBase64(serverVV.encode());
        const dataBase64 = delta.length > 0 ? bytesToBase64(delta) : null;
        docSubscriber.lastSentVV = serverVV;
        const primaryEnvelope =
          joinRequestId !== null
            ? {
                type: 'joined' as const,
                protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                workspaceId: self.options.workspaceId,
                peerId,
                requestId: joinRequestId,
                room: entry.room,
                serverVersion,
              }
            : {
                type: 'update' as const,
                protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                workspaceId: self.options.workspaceId,
                peerId,
                room: entry.room,
                serverVersion,
              };
        const singleFrameBudget = computeDataPlanePayloadBudget({
          maxPayloadBytes: self.maxPayloadBytes,
          maxFrameBytes: self.maxFrameBytes,
          envelope: primaryEnvelope,
        });
        if (dataBase64 && dataBase64.length > singleFrameBudget) {
          // A Loro update blob is causally dependent, so it cannot be split into
          // independently importable pieces — but it CAN be sliced at the
          // transport layer: the peer reassembles `doc-update-chunk` frames (in
          // order on this connection) back into the full payload before one
          // import. A big session doc's first catch-up export is a realistic
          // oversize; this replaces the former terminal `payload_too_large`
          // room failure. On join the `joined` reply goes first (no payload) so
          // the client reconciles its up-sync against `serverVersion` while the
          // chunked catch-up streams in behind it.
          if (
            joinRequestId !== null &&
            measureDataPlaneFrameBytes(primaryEnvelope) > self.maxFrameBytes
          ) {
            entry.subscribers.delete(peerId);
            self.releaseRoomIfEmptyLegacy(key, entry);
            return [self.payloadTooLargeError(peerId, entry.room, joinRequestId)];
          }
          const chunkEnvelope = {
            type: 'update' as const,
            protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION as 7,
            workspaceId: self.options.workspaceId,
            peerId,
            room: entry.room,
            serverVersion,
          };
          const chunkBudget = computeDataPlanePayloadBudget({
            maxPayloadBytes: self.maxPayloadBytes,
            maxFrameBytes: self.maxFrameBytes,
            envelope: chunkEnvelope,
          });
          if (chunkBudget <= 0) {
            entry.subscribers.delete(peerId);
            self.releaseRoomIfEmptyLegacy(key, entry);
            return [self.payloadTooLargeError(peerId, entry.room, joinRequestId ?? undefined)];
          }
          const chunkPayloads = buildDocUpdateChunkPayloads(
            dataBase64,
            chunkBudget,
            createDocUpdateTransferId()
          );
          const frames: LocalLoroDataPlaneServerMessage[] = [];
          if (joinRequestId !== null) {
            frames.push({
              type: 'joined',
              protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
              workspaceId: self.options.workspaceId,
              peerId,
              requestId: joinRequestId,
              room: entry.room,
              serverVersion,
            });
          }
          const lastChunkIndex = chunkPayloads.length - 1;
          for (const [index, payload] of chunkPayloads.entries()) {
            frames.push({
              type: 'update',
              protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
              workspaceId: self.options.workspaceId,
              peerId,
              room: entry.room,
              ...(index === lastChunkIndex ? { serverVersion } : {}),
              payload,
            });
          }
          return frames;
        }
        if (joinRequestId !== null) {
          if (measureDataPlaneFrameBytes(primaryEnvelope) > self.maxFrameBytes) {
            entry.subscribers.delete(peerId);
            self.releaseRoomIfEmptyLegacy(key, entry);
            return [self.payloadTooLargeError(peerId, entry.room, joinRequestId)];
          }
          return [
            {
              type: 'joined',
              protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
              workspaceId: self.options.workspaceId,
              peerId,
              requestId: joinRequestId,
              room: entry.room,
              serverVersion,
              ...(dataBase64 ? { payload: { kind: 'doc-update', dataBase64 } } : {}),
            },
          ];
        }
        if (!dataBase64) {
          return [];
        }
        return [
          {
            type: 'update',
            protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            workspaceId: self.options.workspaceId,
            peerId,
            room: entry.room,
            serverVersion,
            payload: { kind: 'doc-update', dataBase64 },
          },
        ];
      }
      const flockSubscriber = subscriber as FlockSubscriber;
      if (
        joinRequestId === null &&
        !flockSubscriber.needsFullDeltaExport &&
        typeof entry.flock.getEntry === 'function'
      ) {
        if (flockSubscriber.pendingDirtyKeys.size === 0) {
          return [];
        }
        const dirtyKeys = flockSubscriber.pendingDirtyKeys;
        flockSubscriber.pendingDirtyKeys = new Map();
        let bundle: unknown;
        try {
          bundle = buildFlockDirtyKeyBundle(entry.flock, dirtyKeys);
        } catch (error) {
          flockSubscriber.needsFullDeltaExport = true;
          return yield* Effect.fail(error);
        }
        if (isEmptyFlockBundle(bundle)) {
          return [];
        }
        const updateEnvelope = {
          type: 'update' as const,
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION as 7,
          workspaceId: self.options.workspaceId,
          peerId,
          room: entry.room,
        };
        const payloadBudget = computeDataPlanePayloadBudget({
          maxPayloadBytes: self.maxPayloadBytes,
          maxFrameBytes: self.maxFrameBytes,
          envelope: updateEnvelope,
        });
        const chunks = chunkFlockBundle(bundle, payloadBudget);
        if (!chunks) {
          entry.subscribers.delete(peerId);
          self.releaseRoomIfEmptyLegacy(key, entry);
          return [self.payloadTooLargeError(peerId, entry.room)];
        }
        return chunks.map((chunk) => ({
          ...updateEnvelope,
          payload: { kind: 'flock-json', bundle: chunk },
        }));
      }

      const hadFullFlag = flockSubscriber.needsFullDeltaExport;
      flockSubscriber.needsFullDeltaExport = false;
      flockSubscriber.pendingDirtyKeys = new Map();
      const have = entry.flock.version();
      const bundle = yield* exportLocalFlock(entry.flock, flockSubscriber.lastSentVersion).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (hadFullFlag) {
              flockSubscriber.needsFullDeltaExport = true;
            }
          })
        )
      );

      // exportJson may yield. A newer join can replace this subscriber while the
      // export is running, including on the same connection. Do not send the old
      // reply or advance a frontier for a response the client will discard.
      const currentEntry = self.rooms.get(key);
      const currentSubscriber =
        currentEntry?.scope === 'flock'
          ? (currentEntry.subscribers.get(peerId) as FlockSubscriber | undefined)
          : undefined;
      if (
        self.disposed ||
        self.disconnectedIds.has(connection.id) ||
        currentEntry !== entry ||
        currentSubscriber !== flockSubscriber ||
        currentSubscriber.connection.id !== connection.id ||
        (joinRequestId !== null && currentSubscriber.latestJoinRequestId !== joinRequestId)
      ) {
        return [];
      }

      flockSubscriber.lastSentVersion = mergeFlockVersions(flockSubscriber.lastSentVersion, have);
      // Report the server's TRUE frontier, like the doc branch does with
      // `oplogVersion()`. `lastSentVersion` is per-peer down-sync bookkeeping
      // seeded from the peer's own `haveVersion`; echoing it back would claim the
      // server holds everything the client holds, poisoning the client's up-sync
      // baseline (`exportJson(from = serverVersion)` would then skip client-ahead
      // entries forever, e.g. after a dropped upload frame).
      const serverVersion = encodeFlockVersion(have);
      if (joinRequestId !== null) {
        const joinedEnvelope = {
          type: 'joined' as const,
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION as 7,
          workspaceId: self.options.workspaceId,
          peerId,
          requestId: joinRequestId,
          room: entry.room,
          serverVersion,
        };
        if (measureDataPlaneFrameBytes(joinedEnvelope) > self.maxFrameBytes) {
          entry.subscribers.delete(peerId);
          self.releaseRoomIfEmptyLegacy(key, entry);
          return [self.payloadTooLargeError(peerId, entry.room, joinRequestId)];
        }
        if (isEmptyFlockBundle(bundle)) {
          return [joinedEnvelope];
        }
        const joinedPayloadBudget = computeDataPlanePayloadBudget({
          maxPayloadBytes: self.maxPayloadBytes,
          maxFrameBytes: self.maxFrameBytes,
          envelope: joinedEnvelope,
        });
        if (
          joinedPayloadBudget > 0 &&
          measureDataPlaneJsonBytes(bundle) <= joinedPayloadBudget
        ) {
          return [
            {
              ...joinedEnvelope,
              payload: { kind: 'flock-json', bundle },
            },
          ];
        }
        // Multi-chunk catch-up (or a single bundle that only fits once separated
        // from a large `serverVersion`): send `joined` first without a payload
        // (advertising `catchUpChunks`) so the reply frame stays small and cannot
        // overflow the relay cap, then stream chunked `update` frames tagged with
        // `requestId` behind it without repeating `serverVersion` on every chunk.
        const updateEnvelope = {
          type: 'update' as const,
          protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION as 7,
          workspaceId: self.options.workspaceId,
          peerId,
          requestId: joinRequestId,
          room: entry.room,
        };
        const updatePayloadBudget = computeDataPlanePayloadBudget({
          maxPayloadBytes: self.maxPayloadBytes,
          maxFrameBytes: self.maxFrameBytes,
          envelope: updateEnvelope,
        });
        const chunks = chunkFlockBundle(bundle, updatePayloadBudget);
        if (!chunks) {
          // A single flock ENTRY above the frame budget — pathological (chunking
          // already replaced every realistic oversize). Terminal, like docs.
          entry.subscribers.delete(peerId);
          self.releaseRoomIfEmptyLegacy(key, entry);
          return [self.payloadTooLargeError(peerId, entry.room, joinRequestId)];
        }
        const joinedWithCatchUp = {
          ...joinedEnvelope,
          catchUpChunks: chunks.length,
        };
        if (measureDataPlaneFrameBytes(joinedWithCatchUp) > self.maxFrameBytes) {
          entry.subscribers.delete(peerId);
          self.releaseRoomIfEmptyLegacy(key, entry);
          return [self.payloadTooLargeError(peerId, entry.room, joinRequestId)];
        }
        const frames: LocalLoroDataPlaneServerMessage[] = [joinedWithCatchUp];
        for (const chunk of chunks) {
          frames.push({
            ...updateEnvelope,
            payload: { kind: 'flock-json', bundle: chunk },
          });
        }
        return frames;
      }

      if (isEmptyFlockBundle(bundle)) {
        return [];
      }
      const updateEnvelopeWithVersion = {
        type: 'update' as const,
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId: self.options.workspaceId,
        peerId,
        room: entry.room,
        serverVersion,
      };
      const payloadBudget = computeDataPlanePayloadBudget({
        maxPayloadBytes: self.maxPayloadBytes,
        maxFrameBytes: self.maxFrameBytes,
        envelope: updateEnvelopeWithVersion,
      });
      const chunks = chunkFlockBundle(bundle, payloadBudget);
      if (!chunks) {
        entry.subscribers.delete(peerId);
        self.releaseRoomIfEmptyLegacy(key, entry);
        return [self.payloadTooLargeError(peerId, entry.room)];
      }
      return chunks.map((chunk, index) => ({
        type: 'update',
        protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        workspaceId: self.options.workspaceId,
        peerId,
        room: entry.room,
        ...(index === 0 ? { serverVersion } : {}),
        payload: { kind: 'flock-json', bundle: chunk },
      }));
    });
  }

  private payloadTooLargeError(
    peerId: string,
    room: LocalLoroDataPlaneRoom,
    requestId?: string
  ): LocalLoroDataPlaneServerMessage {
    return {
      type: 'error',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: this.options.workspaceId,
      code: LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE,
      message: 'sync payload exceeds the local data-plane frame budget',
      peerId,
      room,
      ...(requestId ? { requestId } : {}),
      terminal: true,
    };
  }

  private unsubscribePeer(peerId: string, key: string): void {
    const entry = this.rooms.get(key);
    if (!entry) {
      return;
    }
    entry.subscribers.delete(peerId);
    if (entry.scope === 'doc') {
      entry.uploadAssemblers.delete(peerId);
    }
    this.releaseRoomIfEmptyLegacy(key, entry);
  }

  private releaseRoomIfEmptyLegacy(key: string, entry: RoomEntry): void {
    if (entry.subscribers.size > 0 || this.rooms.get(key) !== entry) {
      return;
    }
    entry.unsubscribe();
    this.rooms.delete(key);
    this.notifyDocRoomLeave(entry.room);
    this.notifyFlockRoomLeave(entry.room);
  }

  private sendError(
    connection: LocalLoroDataPlaneServerConnection,
    error: {
      code: string;
      message?: string;
      peerId?: string;
      requestId?: string;
      room?: LocalLoroDataPlaneRoom;
      terminal?: boolean;
    }
  ): void {
    this.enqueueMessage(connection, {
      type: 'error',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: this.options.workspaceId,
      code: error.code,
      ...(error.message ? { message: error.message } : {}),
      ...(error.peerId ? { peerId: error.peerId } : {}),
      ...(error.requestId ? { requestId: error.requestId } : {}),
      ...(error.room ? { room: error.room } : {}),
      ...(error.terminal ? { terminal: true } : {}),
    });
  }
}

function decodeVersion(encoded: string | undefined): VersionVector {
  if (!encoded) {
    return new VersionVector(null);
  }
  return VersionVector.decode(base64ToBytes(encoded));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
