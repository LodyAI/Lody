import { sessionDocSchema } from '@lody/shared/session-doc-schemas';
import { bindTestPresenceApplication } from './presence-application-fixture';
import { updateTestHistory } from './history-port-fixture';
/**
 * End-to-end coverage of the CLI seam that pairs a repo doc eviction with the
 * local data plane's room invalidation:
 *
 *   LoroDocumentManager.cleanSessionDoc (session GC)
 *     -> SessionDocument.destroy
 *       -> LoroDocumentManager.unloadDocRoom
 *         -> repo.unloadDoc(docId)            (evicts the LoroDoc instance)
 *         -> LocalLoroDataPlaneServerLegacy.invalidateDocRoom(docId)
 *
 * `repo.unloadDoc` hands the NEXT `openPersistedDoc` a different `LoroDoc`, but
 * a data-plane doc room resolves its instance ONCE and keeps it while a peer
 * stays subscribed. Without the invalidation the room keeps importing renderer
 * uploads into the orphaned instance: no error, no status change, and the
 * renderer's user turn never reaches the CLI.
 *
 * Everything here is REAL — a real `LoroDocumentManager` over a real `LoroRepo`
 * with SQLite storage in a temp dir, and the manager's own
 * `LocalLoroDataPlaneServerLegacy`. Only the socket is faked: the renderer peer is an
 * in-memory connection driven straight through `engine.handleMessage`, exactly
 * as `local-loro-data-plane-server.ts` drives it for a real net socket.
 *
 * Companion coverage that this test deliberately does NOT duplicate:
 *  - `packages/shared/tests/local-loro-transport-bug-repro.test.ts` (F9): the
 *    engine's invalidation semantics against a fake `resolveDoc`.
 *  - `packages/components/tests/local-data-plane-room-invalidation-reconnect.test.ts`:
 *    that the published terminal status actually makes the renderer's reconnect
 *    loop fire.
 *  - The local writer boundary guard protects the single unload entry;
 *    `unloadDocRoom` stays the only `repo.unloadDoc` call site.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LoroDoc, VersionVector } from 'loro-crdt';
import { Mirror } from 'loro-mirror';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalCloudPort } from '@lody/platform';
import {
  base64ToBytes,
  bytesToBase64,
  getSessionRoomId,
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  type LocalLoroDataPlaneRoom,
  type LocalLoroDataPlaneServerLegacy,
  type LocalLoroDataPlaneServerMessage,
  type Role,
  type SessionDoc,
  type SessionHistoryInput,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';

import {
  applyLocalPlatformEnv,
  ensureImplicitLocalWorkspace,
  loadOrCreateLocalIdentity,
} from '../src/lib/cli-platform';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import { loroWasmMemoryRecovery } from '../src/lib/loro/wasm-memory-recovery';
import { daemonBundleWorkspace } from '../src/lib/workspace-bundle/daemon';
import { runWorkspaceExport, runWorkspaceImport } from '../src/lib/workspace-bundle/service';
import { combineGCSessionSources, SessionGCManager } from '../src/lib/session-gc-manager';
import { makeLocalWorkspaceCatalog } from '../src/lib/local-workspace-catalog';
import type { Logger } from '../src/utils/logger';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

const historyEntry = (id: string, role: Role, text: string): SessionHistoryInput => ({
  id,
  // Fixed timestamp: nothing here depends on the wall clock.
  timestamp: new Date(0).toISOString(),
  role,
  fileDiff: [],
  items: [{ type: 'text', text }],
});

const createDeferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/**
 * The server half of one local data-plane socket. `send` is the only thing the
 * engine sees, so every assertion below is made on the frames a real renderer
 * would have received.
 */
class FakeRendererConnection {
  readonly id = 'dp:loro-doc-unload-integration';
  readonly frames: LocalLoroDataPlaneServerMessage[] = [];
  private readonly waiters = new Set<() => void>();

  readonly send = (message: LocalLoroDataPlaneServerMessage): void => {
    this.frames.push(message);
    for (const waiter of [...this.waiters]) {
      waiter();
    }
  };

  /**
   * Resolve with the first frame at or after `from` that matches. Frames
   * already received satisfy it immediately, so a caller can register the wait
   * after triggering the work without racing the writer.
   */
  waitFor(
    predicate: (message: LocalLoroDataPlaneServerMessage) => boolean,
    from = 0
  ): Promise<LocalLoroDataPlaneServerMessage> {
    const match = (): LocalLoroDataPlaneServerMessage | undefined =>
      this.frames.slice(from).find(predicate);
    const existing = match();
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise<LocalLoroDataPlaneServerMessage>((resolve) => {
      const check = (): void => {
        const found = match();
        if (!found) {
          return;
        }
        this.waiters.delete(check);
        resolve(found);
      };
      this.waiters.add(check);
    });
  }
}

/**
 * A renderer window, reduced to what the protocol actually requires: its own
 * `LoroDoc`, a `Mirror` over the shared session schema (how the renderer
 * direct-authors user turns), and hand-built protocol v7 frames.
 */
class FakeRendererPeer {
  readonly peerId = 'renderer:loro-doc-unload-integration';
  readonly doc = new LoroDoc();
  private mirror: Mirror<typeof sessionDocSchema> | null = null;
  private serverVersion: string | undefined;
  private joinCount = 0;

  constructor(
    private readonly engine: LocalLoroDataPlaneServerLegacy,
    private readonly connection: FakeRendererConnection,
    private readonly workspaceId: WorkspaceId,
    private readonly room: LocalLoroDataPlaneRoom
  ) {}

  /** Join the room and apply the server's catch-up. Resolves on the `joined` reply. */
  async joinAndSync(): Promise<void> {
    this.joinCount += 1;
    const requestId = `join:${this.peerId}:${this.joinCount}`;
    const from = this.connection.frames.length;
    await this.engine.handleMessage(this.connection, {
      type: 'join',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      requestId,
      workspaceId: this.workspaceId,
      peerId: this.peerId,
      room: this.room,
      haveVersion: this.encodedVersion(),
    });
    const frame = await this.connection.waitFor(
      (message) => message.type === 'joined' && message.requestId === requestId,
      from
    );
    if (frame.type !== 'joined') {
      throw new Error(`Expected a joined frame, received ${frame.type}`);
    }
    this.serverVersion = frame.serverVersion;
    const payload = frame.payload;
    if (payload && payload.kind === 'doc-update') {
      this.doc.import(base64ToBytes(payload.dataBase64));
    }
    if (!this.mirror) {
      this.mirror = new Mirror({ doc: this.doc, schema: sessionDocSchema });
    }
  }

  /** Author a history entry locally, the way the renderer authors a user turn. */
  appendHistory(entry: SessionHistoryInput): void {
    const mirror = this.mirror;
    if (!mirror) {
      throw new Error('The peer must join before it can author history');
    }
    mirror.setState((previous) => {
      const history = (previous.history ?? []) as unknown as SessionHistoryInput[];
      const next: SessionHistoryInput[] = [...history, entry];
      return { ...previous, history: next } as unknown as SessionDoc;
    });
  }

  /**
   * Upload everything the server is missing. `handleMessage` resolves only
   * after the engine has imported the update, so awaiting it is the completion
   * signal — no draining, no polling.
   */
  async pushUpdate(): Promise<void> {
    const from = this.serverVersion
      ? VersionVector.decode(base64ToBytes(this.serverVersion))
      : new VersionVector(null);
    const delta = this.doc.export({ mode: 'update', from });
    expect(delta.length).toBeGreaterThan(0);
    await this.engine.handleMessage(this.connection, {
      type: 'update',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: this.workspaceId,
      peerId: this.peerId,
      room: this.room,
      haveVersion: this.encodedVersion(),
      payload: { kind: 'doc-update', dataBase64: bytesToBase64(delta) },
    });
  }

  async leave(): Promise<void> {
    await this.engine.handleMessage(this.connection, {
      type: 'leave',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId: this.workspaceId,
      peerId: this.peerId,
      room: this.room,
    });
  }

  private encodedVersion(): string {
    return bytesToBase64(this.doc.oplogVersion().encode());
  }
}

type Harness = {
  manager: LoroDocumentManager;
  connection: FakeRendererConnection;
  peer: FakeRendererPeer;
  sessionId: SessionId;
  docId: string;
  cliEntryId: string;
  dispose: () => Promise<void>;
};

describe('session GC unloads the repo doc and invalidates its local data-plane room', () => {
  let tempDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  let presenceApplication: ReturnType<typeof bindTestPresenceApplication>;

  beforeEach(async () => {
    presenceApplication = bindTestPresenceApplication(createSilentLogger());
    originalEnv = { ...process.env };
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-doc-unload-dp-'));
    process.env.LODY_PLATFORM = 'local';
    process.env.LODY_DATA_DIR = path.join(tempDir, '.lody-oss');
    delete process.env.LODY_NATIVE_WORKSPACE_META;
  });

  afterEach(async () => {
    await presenceApplication.closeLegacy();
    process.env = originalEnv;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /**
   * Real manager, real repo, real data-plane engine; one session doc with one
   * CLI-authored history entry and a renderer peer subscribed to its room.
   */
  const createHarness = async (): Promise<Harness> => {
    applyLocalPlatformEnv();
    const logger = createSilentLogger();
    const identity = await loadOrCreateLocalIdentity(logger);
    const catalog = makeLocalWorkspaceCatalog({
      filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
      lockName: `doc-unload-dp-${process.pid}`,
      cacheTtlMs: Number.POSITIVE_INFINITY,
    });
    const workspace = await ensureImplicitLocalWorkspace({
      catalog,
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger,
    });
    const cloudPort = createLocalCloudPort({
      identity: { userId: identity.userId },
      workspaces: [workspace],
    });
    const workspaceId = workspace.id as WorkspaceId;
    const manager = await LoroDocumentManager.create(workspaceId, identity.userId, logger, {
      streamsTokens: cloudPort.streamsTokens,
      cloudBilling: cloudPort.billing,
    });
    const dispose = async (): Promise<void> => {
      await manager.cleanUp({ fast: true, preserveSessionStatus: true });
      await cloudPort.dispose();
    };

    try {
      const engine = manager.getLocalLoroDataPlaneServer();
      if (!engine) {
        throw new Error('LoroDocumentManager.create did not build a local data-plane engine');
      }

      const sessionId = await manager.createSession('local-machine', 'builtin', 'claude');
      const sessionDoc = await manager.getOrCreateSessionDoc(sessionId);
      // The offline room settles immediately because no transport is attached.
      await sessionDoc.waitForRemoteSync();
      const cliEntryId = 'cli-authored-turn';
      await updateTestHistory(sessionDoc, (history) => [
        ...history,
        historyEntry(cliEntryId, 'assistant', 'agent reply written by the CLI'),
      ]);

      const docId = getSessionRoomId(sessionId);
      const room: LocalLoroDataPlaneRoom = { scope: 'doc', docId };
      const connection = new FakeRendererConnection();
      const peer = new FakeRendererPeer(engine, connection, workspaceId, room);
      await peer.joinAndSync();

      // The peer really is synced with the CLI's doc before anything is evicted.
      const joinedHistory = peer.doc.toJSON() as { history?: Array<{ id?: unknown }> };
      expect((joinedHistory.history ?? []).map((entry) => entry.id)).toEqual([cliEntryId]);

      return { manager, connection, peer, sessionId, docId, cliEntryId, dispose };
    } catch (error) {
      await dispose();
      throw error;
    }
  };

  it('idle GC unloads Session docs that only a reader cached, by their last hand-out', async () => {
    applyLocalPlatformEnv();
    const logger = createSilentLogger();
    const identity = await loadOrCreateLocalIdentity(logger);
    const catalog = makeLocalWorkspaceCatalog({
      filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
      lockName: `doc-cached-gc-${process.pid}`,
      cacheTtlMs: Number.POSITIVE_INFINITY,
    });
    const workspace = await ensureImplicitLocalWorkspace({
      catalog,
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger,
    });
    const cloudPort = createLocalCloudPort({
      identity: { userId: identity.userId },
      workspaces: [workspace],
    });
    const manager = await LoroDocumentManager.create(workspace.id, identity.userId, logger, {
      streamsTokens: cloudPort.streamsTokens,
      cloudBilling: cloudPort.billing,
    });
    // Only Date is faked: the repo's SQLite and room I/O still need real timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const minute = 60_000;
      const start = Date.now();
      const stale = await manager.createSession('local-machine', 'builtin', 'claude');
      const reread = await manager.createSession('local-machine', 'builtin', 'claude');
      // Readers such as same-machine MCP tools adopt docs that no turn ever tracks.
      await manager.getOrCreateSessionDoc(stale);
      await manager.getOrCreateSessionDoc(reread);
      const unloadDoc = vi.spyOn(manager.repo, 'unloadDoc');
      const noWork = async () => false;
      const gc = new SessionGCManager(
        {
          idleTimeoutMs: 20 * minute,
          sweepIntervalMs: minute,
          nativeBackgroundMaxIdleMs: 24 * 60 * minute,
          enabled: true,
          memoryThresholdBytes: 1024 ** 3,
          maxEvictionsPerCall: 3,
          pressureRecheckAttempts: 0,
          pressureRecheckDelayMs: 0,
          wasmPressureHeapBytes: 3 * 1024 ** 3,
          wasmPressureIdleTimeoutMs: 2 * minute,
        },
        {
          ...combineGCSessionSources(
            { sessionIds: () => [], has: () => false, lastActivityMs: () => undefined },
            {
              sessionIds: () => manager.cachedSessionDocIds(),
              lastActivityMs: (sessionId) => manager.cachedSessionDocLastAccessMs(sessionId),
            }
          ),
          getNativeWork: () => null,
          hasActiveTurn: () => false,
          hasActiveGoal: noWork,
          hasPendingUpdates: () => false,
          hasPendingUserWork: noWork,
          isArchiveInFlight: () => false,
          cleanSession: (sessionId) => manager.cleanSessionDoc(sessionId, { preserveStatus: true }),
          memoryPressure: {
            getLatest: async () => ({ availableMemoryBytes: 64 * 1024 ** 3 }),
            refresh: async () => ({ availableMemoryBytes: 64 * 1024 ** 3 }),
          },
          logger,
        }
      );

      vi.setSystemTime(start + 15 * minute);
      await manager.getOrCreateSessionDoc(reread);
      // Observing a cached doc, as GC's own eligibility checks do, is not an access.
      expect(manager.peekSessionDoc(stale)).toBeDefined();
      expect(manager.cachedSessionDocLastAccessMs(stale)).toBe(start);

      vi.setSystemTime(start + 21 * minute);
      await gc.sweep();

      expect(unloadDoc).toHaveBeenCalledWith(getSessionRoomId(stale));
      expect(unloadDoc).not.toHaveBeenCalledWith(getSessionRoomId(reread));
      expect(manager.cachedSessionDocIds()).toEqual([reread]);

      vi.setSystemTime(start + 36 * minute);
      await gc.sweep();
      expect(manager.cachedSessionDocIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await manager.cleanUp({ fast: true, preserveSessionStatus: true });
      await cloudPort.dispose();
    }
  });

  it('bounds and releases renderer-only cloud reconciles without SessionDocuments', async () => {
    applyLocalPlatformEnv();
    const logger = createSilentLogger();
    const identity = await loadOrCreateLocalIdentity(logger);
    const catalog = makeLocalWorkspaceCatalog({
      filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
      lockName: `doc-local-only-${process.pid}`,
      cacheTtlMs: Number.POSITIVE_INFINITY,
    });
    const workspace = await ensureImplicitLocalWorkspace({
      catalog,
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger,
    });
    const cloudPort = createLocalCloudPort({
      identity: { userId: identity.userId },
      workspaces: [workspace],
    });
    const manager = await LoroDocumentManager.create(workspace.id, identity.userId, logger, {
      streamsTokens: cloudPort.streamsTokens,
      cloudBilling: cloudPort.billing,
    });

    try {
      const engine = manager.getLocalLoroDataPlaneServer();
      if (!engine) throw new Error('Expected a local data-plane engine');
      const joinDocRoom = vi.spyOn(manager.repo, 'joinDocRoom');
      const unloadDoc = vi.spyOn(manager.repo, 'unloadDoc');
      const connection = new FakeRendererConnection();
      const docIds = Array.from({ length: 6 }, (_, index) =>
        getSessionRoomId(`renderer-only-session-${index}` as SessionId)
      );
      const peers = docIds.map(
        (docId) =>
          new FakeRendererPeer(engine, connection, workspace.id, {
            scope: 'doc',
            docId,
          })
      );

      await Promise.all(peers.map((peer) => peer.joinAndSync()));
      await vi.waitFor(() => expect(joinDocRoom).toHaveBeenCalledTimes(4));

      expect(manager.getConnectedRoomCount()).toBe(0);

      await peers[0]!.leave();
      await vi.waitFor(() => expect(joinDocRoom).toHaveBeenCalledTimes(5));

      await Promise.all(peers.map((peer) => peer.leave()));
      await vi.waitFor(() => {
        for (const docId of docIds) {
          expect(unloadDoc).toHaveBeenCalledWith(docId);
        }
      });
      expect(manager.getConnectedRoomCount()).toBe(0);
    } finally {
      await manager.cleanUp({ fast: true, preserveSessionStatus: true });
      await cloudPort.dispose();
    }
  });

  it('serializes renderer-only unload with snapshot reads and SessionDocument takeover', async () => {
    applyLocalPlatformEnv();
    const logger = createSilentLogger();
    const identity = await loadOrCreateLocalIdentity(logger);
    const catalog = makeLocalWorkspaceCatalog({
      filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
      lockName: `doc-local-takeover-${process.pid}`,
      cacheTtlMs: Number.POSITIVE_INFINITY,
    });
    const workspace = await ensureImplicitLocalWorkspace({
      catalog,
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger,
    });
    const cloudPort = createLocalCloudPort({
      identity: { userId: identity.userId },
      workspaces: [workspace],
    });
    const manager = await LoroDocumentManager.create(workspace.id, identity.userId, logger, {
      streamsTokens: cloudPort.streamsTokens,
      cloudBilling: cloudPort.billing,
    });
    const unloadGates = new Map<
      string,
      { started: ReturnType<typeof createDeferred>; release: ReturnType<typeof createDeferred> }
    >();

    try {
      const engine = manager.getLocalLoroDataPlaneServer();
      if (!engine) throw new Error('Expected a local data-plane engine');
      const connection = new FakeRendererConnection();
      const originalUnloadDoc = manager.repo.unloadDoc.bind(manager.repo);
      vi.spyOn(manager.repo, 'unloadDoc').mockImplementation(async (unloadDocId) => {
        const gate = unloadGates.get(unloadDocId);
        gate?.started.resolve();
        await gate?.release.promise;
        await originalUnloadDoc(unloadDocId);
      });
      const beginBlockedRendererLeave = async (sessionId: SessionId) => {
        const docId = getSessionRoomId(sessionId);
        const gate = { started: createDeferred(), release: createDeferred() };
        unloadGates.set(docId, gate);
        const peer = new FakeRendererPeer(engine, connection, workspace.id, {
          scope: 'doc',
          docId,
        });
        await peer.joinAndSync();
        await peer.leave();
        await gate.started.promise;
        return gate;
      };

      const snapshotSessionId = 'renderer-only-snapshot' as SessionId;
      const snapshotGate = await beginBlockedRendererLeave(snapshotSessionId);
      let snapshotResolved = false;
      const snapshot = manager.getSessionHistorySnapshot(snapshotSessionId).then((history) => {
        snapshotResolved = true;
        return history;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(snapshotResolved).toBe(false);
      snapshotGate.release.resolve();
      await expect(snapshot).resolves.toEqual([]);

      const sessionId = 'renderer-only-takeover' as SessionId;
      const takeoverGate = await beginBlockedRendererLeave(sessionId);
      let takeoverResolved = false;
      const takeover = manager.getOrCreateSessionDoc(sessionId).then((sessionDoc) => {
        takeoverResolved = true;
        return sessionDoc;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(takeoverResolved).toBe(false);

      takeoverGate.release.resolve();
      const sessionDoc = await takeover;
      expect(sessionDoc.isDestroyed).toBe(false);
      expect(manager.getConnectedRoomCount()).toBe(1);
    } finally {
      for (const gate of unloadGates.values()) {
        gate.release.resolve();
      }
      await manager.cleanUp({ fast: true, preserveSessionStatus: true });
      await cloudPort.dispose();
    }
  });

  it.each([false, true])(
    'reopens a partially destroyed doc, persistent failure=%s',
    async (persistent) => {
      const harness = await createHarness();
      const manager = harness.manager;
      const previous = await manager.getOrCreateSessionDoc(harness.sessionId);
      const unload = manager.repo.unloadDoc.bind(manager.repo);
      let failing = true;
      const injected = vi.spyOn(manager.repo, 'unloadDoc').mockImplementation(async (id) => {
        if (failing) throw new Error('synthetic unload failure');
        await unload(id);
      });
      try {
        await expect(manager.cleanSessionDoc(harness.sessionId)).rejects.toThrow(
          'synthetic unload failure'
        );
        expect(previous.isDestroyed).toBe(true);
        expect(previous.getSessionBackend()).toBeUndefined();
        failing = persistent;
        const [replacement, concurrent] = await Promise.all([
          manager.getOrCreateSessionDoc(harness.sessionId),
          manager.getOrCreateSessionDoc(harness.sessionId),
        ]);
        expect(replacement).not.toBe(previous);
        expect(concurrent).toBe(replacement);
        expect(replacement.isDestroyed).toBe(false);
        const changed = createDeferred();
        const unsubscribe = replacement.subscribeControl(() => changed.resolve());
        await replacement.pushMessageQueue({
          userTurnId: 'recovered-turn',
          task: 'hello',
          project: undefined,
          userId: 'test-user',
          timestamp: new Date(0).toISOString(),
          acpSessionConfig: {
            prompt: 'hello',
            inputBlocks: [{ type: 'text', text: 'hello' }],
            cliType: 'builtin',
            agentType: 'codex',
          },
        });
        await changed.promise;
        expect((await replacement.getMessageQueue())[0]?.userTurnId).toBe('recovered-turn');
        unsubscribe();
        expect(
          (await manager.getSessionHistorySnapshot(harness.sessionId)).map((entry) => entry.id)
        ).toContain(harness.cliEntryId);
      } finally {
        failing = false;
        injected.mockRestore();
        await harness.dispose();
      }
    }
  );

  it('lets a renderer update authored after session GC reach the CLI', async () => {
    const harness = await createHarness();
    try {
      // Session GC: destroys the SessionDocument, which unloads the doc from the
      // repo and invalidates the data-plane room bound to the evicted instance.
      await harness.manager.cleanSessionDoc(harness.sessionId);

      const rendererEntryId = 'renderer-authored-turn';
      harness.peer.appendHistory(
        historyEntry(rendererEntryId, 'user', 'user turn sent after the session was collected')
      );
      await harness.peer.pushUpdate();

      const history = await harness.manager.getSessionHistorySnapshot(harness.sessionId);
      const ids = history.map((entry) => entry.id);
      // Before the fix this is missing: the upload landed in the LoroDoc the
      // repo had already evicted, so the CLI never saw the turn.
      expect(ids).toContain(rendererEntryId);
      // ...and the pre-eviction CLI history is still there, so the read really
      // is of the same document rather than a fresh empty one.
      expect(ids).toContain(harness.cliEntryId);

      const rendererEntry = history.find((entry) => entry.id === rendererEntryId);
      expect(rendererEntry?.role).toBe('user');
      const items = rendererEntry?.items ?? [];
      expect(items[0]?.text).toBe('user turn sent after the session was collected');
    } finally {
      await harness.dispose();
    }
  });

  it('tells the subscribed peer to rejoin with a terminal room status', async () => {
    const harness = await createHarness();
    try {
      const from = harness.connection.frames.length;
      await harness.manager.cleanSessionDoc(harness.sessionId);

      // Rejoin, exactly as the renderer's local reconnect loop would. Its
      // `joined` reply is queued behind the invalidation's frames on the SAME
      // per-connection writer, and the writer drains FIFO — so once it lands,
      // every frame the invalidation produced has already been written. That
      // ordering is the completion signal; nothing here waits on a clock.
      await harness.peer.joinAndSync();

      const roomStatuses = harness.connection.frames
        .slice(from)
        .flatMap((message) =>
          message.type === 'room-status' &&
          message.room.scope === 'doc' &&
          message.room.docId === harness.docId
            ? [message.status]
            : []
        );
      expect(roomStatuses.length).toBeGreaterThan(0);
      // Only 'disconnected'/'error' are terminal for the renderer's reconnect
      // predicate; 'reconnecting' reads as "already recovering" and the local
      // reconnect loop would never fire, leaving the room silently orphaned.
      expect(
        roomStatuses.filter((status) => status === 'disconnected' || status === 'error')
      ).toEqual(roomStatuses);
    } finally {
      await harness.dispose();
    }
  });

  it('does not let a hung cloud joinDocRoom block local getOrCreateSessionDoc or leak a late room lease, and keeps re-joined renderer rooms loaded across queued leave', async () => {
    applyLocalPlatformEnv();
    const logger = createSilentLogger();
    const identity = await loadOrCreateLocalIdentity(logger);
    const catalog = makeLocalWorkspaceCatalog({
      filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
      lockName: `doc-hung-bridge-${process.pid}`,
      cacheTtlMs: Number.POSITIVE_INFINITY,
    });
    const workspace = await ensureImplicitLocalWorkspace({
      catalog,
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger,
    });
    const cloudPort = createLocalCloudPort({
      identity: { userId: identity.userId },
      workspaces: [workspace],
    });
    const workspaceId = workspace.id as WorkspaceId;
    const manager = await LoroDocumentManager.create(workspaceId, identity.userId, logger, {
      streamsTokens: cloudPort.streamsTokens,
      cloudBilling: cloudPort.billing,
    });

    const hungSessionId = 'local-session-cloud-hung' as SessionId;
    const hungDocId = getSessionRoomId(hungSessionId);
    const hungJoinEntered = createDeferred();
    const hungJoin = createDeferred();
    let lateCloudUnsubscribed = false;

    const slotGates = new Map<
      string,
      { entered: ReturnType<typeof createDeferred>; release: ReturnType<typeof createDeferred> }
    >();
    const realJoinDocRoom = manager.repo.joinDocRoom.bind(manager.repo);
    const joinSpy = vi
      .spyOn(manager.repo, 'joinDocRoom')
      .mockImplementation(async (docId, params) => {
        if (docId === hungDocId) {
          hungJoinEntered.resolve();
          await hungJoin.promise;
          return {
            status: 'joined',
            firstSyncedWithRemote: Promise.resolve(),
            onStatusChange: () => () => {},
            unsubscribe: () => {
              lateCloudUnsubscribed = true;
            },
            waitUntilSynced: async () => {},
            waitFor: async () => ({ status: 'complete' as const }),
            rejoin: async () => {},
            subscription: () => ({
              transportId: 'cloud',
              status: 'joined',
              firstSyncedWithRemote: Promise.resolve(),
              onStatusChange: () => () => {},
              waitUntilSynced: async () => {},
              waitFor: async () => ({ status: 'complete' as const }),
              rejoin: async () => {},
            }),
          } as unknown as Awaited<ReturnType<typeof realJoinDocRoom>>;
        }
        const slot = slotGates.get(docId);
        if (slot) {
          slot.entered.resolve();
          await slot.release.promise;
        }
        return await realJoinDocRoom(docId, params);
      });

    try {
      const rendererConn = new FakeRendererConnection();
      const engine = manager.getLocalLoroDataPlaneServer();
      if (!engine) throw new Error('Expected a local data-plane engine');

      const hungPeer = new FakeRendererPeer(engine, rendererConn, workspaceId, {
        scope: 'doc',
        docId: hungDocId,
      });

      // 1. Renderer hydration is waiting on the cloud. Both observation paths
      // must finish independently and leave the renderer on the same replica.
      await hungPeer.joinAndSync();
      await hungJoinEntered.promise;
      const rendererDoc = (await manager.repo.openPersistedDoc(hungDocId)).doc;
      for (const options of [
        { mode: 'local' },
        { mode: 'remote', syncTimeoutMs: 8_000 },
      ] as const) {
        const queue = await manager.readSessionDocTransiently(
          hungSessionId,
          (doc) => doc.getMessageQueue(),
          options
        );
        expect(queue).toEqual([]);
      }
      expect(manager.peekSessionDoc(hungSessionId)).toBeUndefined();
      expect((await manager.repo.openPersistedDoc(hungDocId)).doc).toBe(rendererDoc);

      // 2. Local CLI dispatch calls getOrCreateSessionDoc(hungSessionId) while
      // the cloud joinDocRoom is still hung: it MUST cancel the bridge and
      // acquire ownership without waiting for hungJoin to settle!
      joinSpy.mockImplementation(async (docId, params) => {
        const slot = slotGates.get(docId);
        if (slot) {
          slot.entered.resolve();
          await slot.release.promise;
        }
        return await realJoinDocRoom(docId, params);
      });
      let localActivated = false;
      const activating = manager.getOrCreateSessionDoc(hungSessionId).then((doc) => {
        localActivated = true;
        return doc;
      });
      // Deterministic SQLite turn on the same repo (no wall-clock sleep): if
      // activating is not blocked on hungJoin, it finishes alongside control.
      await manager.getOrCreateSessionDoc('control-session-1' as SessionId);
      await manager.getOrCreateSessionDoc('control-session-2' as SessionId);
      expect(localActivated).toBe(true);
      await activating;

      // Resolving the hung cloud join later must immediately unsubscribe the stale lease.
      hungJoin.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(lateCloudUnsubscribed).toBe(true);

      // 3. Occupy all 4 hydrate-queue slots so a renderer leave is queued, then
      // have the renderer re-join while pendingSessionDocs is active (and later
      // rejects) so localRendererDocRooms holds the doc without a bridge entry.
      const slotPeers: FakeRendererPeer[] = [];
      for (let i = 0; i < 4; i += 1) {
        const slotDocId = getSessionRoomId(`hydrate-slot-${i}` as SessionId);
        const gate = { entered: createDeferred(), release: createDeferred() };
        slotGates.set(slotDocId, gate);
        const slotPeer = new FakeRendererPeer(engine, rendererConn, workspaceId, {
          scope: 'doc',
          docId: slotDocId,
        });
        slotPeers.push(slotPeer);
        await slotPeer.joinAndSync();
        await gate.entered.promise;
      }

      const rejoinSessionId = 'rejoin-during-queued-leave' as SessionId;
      const rejoinDocId = getSessionRoomId(rejoinSessionId);
      const rejoinPeer = new FakeRendererPeer(engine, rendererConn, workspaceId, {
        scope: 'doc',
        docId: rejoinDocId,
      });
      await rejoinPeer.joinAndSync();
      await rejoinPeer.leave();

      // Park a transient getOrCreateSessionDoc failure so pendingSessionDocs
      // contains rejoinSessionId while rejoinPeer re-joins (skipping bridge
      // creation) and then clears without activating sessions.
      const realOpen = manager.repo.openPersistedDoc.bind(manager.repo);
      const failOpenGate = { entered: createDeferred(), reject: createDeferred() };
      let failOpenOnce = false;
      const openSpy = vi.spyOn(manager.repo, 'openPersistedDoc').mockImplementation(async (id) => {
        if (id === rejoinDocId && failOpenOnce) {
          failOpenOnce = false;
          failOpenGate.entered.resolve();
          await failOpenGate.reject.promise;
          throw new Error('synthetic open failure');
        }
        return await realOpen(id);
      });
      failOpenOnce = true;
      const failingActivation = manager.getOrCreateSessionDoc(rejoinSessionId);
      await failOpenGate.entered.promise;
      await rejoinPeer.joinAndSync();
      failOpenGate.reject.resolve();
      await expect(failingActivation).rejects.toThrow('synthetic open failure');
      openSpy.mockRestore();

      const unloadSpy = vi.spyOn(manager.repo, 'unloadDoc');
      for (const gate of slotGates.values()) gate.release.resolve();
      await Promise.all(slotPeers.map((peer) => peer.leave()));
      // Enqueue and await a sentinel leave to deterministically drain the queue.
      const sentinelSessionId = 'hydrate-drain-sentinel' as SessionId;
      const sentinelDocId = getSessionRoomId(sentinelSessionId);
      const sentinelUnloaded = createDeferred();
      unloadSpy.mockImplementation(async (id) => {
        if (id === sentinelDocId) sentinelUnloaded.resolve();
      });
      const sentinelPeer = new FakeRendererPeer(engine, rendererConn, workspaceId, {
        scope: 'doc',
        docId: sentinelDocId,
      });
      await sentinelPeer.joinAndSync();
      await sentinelPeer.leave();
      await sentinelUnloaded.promise;

      expect(unloadSpy).not.toHaveBeenCalledWith(rejoinDocId);
    } finally {
      hungJoin.resolve();
      for (const gate of slotGates.values()) gate.release.resolve();
      joinSpy.mockRestore();
      await manager.cleanUp({ fast: true, preserveSessionStatus: true });
      await cloudPort.dispose();
    }
  });

  it('syncDocOrThrow(retainLoadedDocs:false) and releaseTransientDoc evict unowned docs while preserving active sessions, renderers, and leases', async () => {
    const harness = await createHarness();
    const { manager, peer, docId } = harness;
    const engine = manager.getLocalLoroDataPlaneServer();
    if (!engine) throw new Error('Expected a local data-plane engine');

    try {
      const idleSessionId = await manager.createSession('local-machine', 'builtin', 'claude');
      const idleSessionDoc = await manager.getOrCreateSessionDoc(idleSessionId);
      await idleSessionDoc.waitForRemoteSync();
      await updateTestHistory(idleSessionDoc, (history) => [
        ...history,
        historyEntry('idle-turn-1', 'assistant', 'persisted before transient sweep'),
      ]);
      await manager.cleanSessionDoc(idleSessionId);

      const idleDocId = getSessionRoomId(idleSessionId);
      const beforeSyncHandle = await manager.repo.openPersistedDoc(idleDocId);
      await manager.syncDocOrThrow(idleDocId, {
        reason: 'test:bulk-sweep',
        retainLoadedDocs: false,
      });

      const afterSyncHandle = await manager.repo.openPersistedDoc(idleDocId);
      expect(afterSyncHandle.doc).not.toBe(beforeSyncHandle.doc);
      const persistedHistory = (
        afterSyncHandle.doc.toJSON() as { history?: Array<{ id?: unknown }> }
      ).history;
      expect((persistedHistory ?? []).map((entry) => entry.id)).toEqual(['idle-turn-1']);

      await manager.releaseTransientDoc(idleDocId);
      const afterReleaseHandle = await manager.repo.openPersistedDoc(idleDocId);
      expect(afterReleaseHandle.doc).not.toBe(afterSyncHandle.doc);

      const activeBefore = (await manager.repo.openPersistedDoc(docId)).doc;
      await manager.syncDocOrThrow(docId, {
        reason: 'test:bulk-sweep-active',
        retainLoadedDocs: false,
      });
      await manager.releaseTransientDoc(docId);
      expect((await manager.repo.openPersistedDoc(docId)).doc).toBe(activeBefore);

      peer.appendHistory(historyEntry('renderer-after-sweep', 'user', 'still wired to CLI'));
      await peer.pushUpdate();
      const activeHistory = await manager.getSessionHistorySnapshot(harness.sessionId);
      expect(activeHistory.map((entry) => entry.id)).toContain('renderer-after-sweep');

      const racingSessionId = await manager.createSession('local-machine', 'builtin', 'claude');
      const racingSessionDoc = await manager.getOrCreateSessionDoc(racingSessionId);
      await racingSessionDoc.waitForRemoteSync();
      await manager.cleanSessionDoc(racingSessionId);
      const racingDocId = getSessionRoomId(racingSessionId);

      const realSync = manager.repo.sync.bind(manager.repo);
      const syncEntered = createDeferred();
      const syncGate = createDeferred();
      const syncSpy = vi.spyOn(manager.repo, 'sync').mockImplementation(async (options) => {
        if (options?.docIds?.includes(racingDocId)) {
          syncEntered.resolve();
          await syncGate.promise;
        }
        return await realSync(options);
      });

      const racingPeer = new FakeRendererPeer(engine, harness.connection, manager.workspaceId, {
        scope: 'doc',
        docId: racingDocId,
      });
      try {
        const inFlight = manager.syncDocOrThrow(racingDocId, {
          reason: 'test:racing-renderer',
          retainLoadedDocs: false,
        });
        await syncEntered.promise;
        await racingPeer.joinAndSync();
        const docDuringJoin = (await manager.repo.openPersistedDoc(racingDocId)).doc;
        syncGate.resolve();
        await inFlight;

        expect((await manager.repo.openPersistedDoc(racingDocId)).doc).toBe(docDuringJoin);
        racingPeer.appendHistory(historyEntry('racing-user-turn', 'user', 'lands after sync'));
        await racingPeer.pushUpdate();
        const racingHistory = (docDuringJoin.toJSON() as { history?: Array<{ id?: unknown }> })
          .history;
        expect((racingHistory ?? []).map((entry) => entry.id)).toContain('racing-user-turn');
      } finally {
        syncGate.resolve();
        syncSpy.mockRestore();
        await racingPeer.leave();
      }

      const lease = await manager.repo.acquireDoc(idleDocId);
      try {
        await expect(manager.releaseTransientDoc(idleDocId)).resolves.toBeUndefined();
        expect((await manager.repo.openPersistedDoc(idleDocId)).doc).toBe(lease.doc);
      } finally {
        lease.release();
      }
      await manager.releaseTransientDoc(idleDocId);
      expect((await manager.repo.openPersistedDoc(idleDocId)).doc).not.toBe(lease.doc);

      const bundlePath = path.join(tempDir, 'daemon-roundtrip.lodybundle');
      const idleBeforeExport = (await manager.repo.openPersistedDoc(idleDocId)).doc;
      const exported = await runWorkspaceExport({
        workspace: daemonBundleWorkspace(manager.workspaceId, manager, { sync: true }),
        role: 'owner',
        actor: { userId: 'local:test', machineId: 'local-machine', lodyVersion: 'test' },
        out: bundlePath,
      });
      expect(exported.rooms).toBeGreaterThanOrEqual(2);
      expect((await manager.repo.openPersistedDoc(idleDocId)).doc).not.toBe(idleBeforeExport);
      expect((await manager.repo.openPersistedDoc(docId)).doc).toBe(activeBefore);

      const importDir = path.join(tempDir, 'import-journals');
      const imported = await runWorkspaceImport({
        workspace: daemonBundleWorkspace(manager.workspaceId, manager, { sync: false }),
        role: 'owner',
        actor: { userId: 'local:test', machineId: 'local-machine', lodyVersion: 'test' },
        file: bundlePath,
        journalDir: importDir,
      });
      expect(imported.result).toBeDefined();
      expect((await manager.repo.openPersistedDoc(docId)).doc).toBe(activeBefore);
    } finally {
      await harness.dispose();
    }
  });

  it('syncDocOrThrow and syncFlockDocOrThrow report global-budget MemoryLimitExceeded errors', async () => {
    const harness = await createHarness();
    const { manager, docId } = harness;
    const evicted = createDeferred();
    const unregisterEvictor = loroWasmMemoryRecovery.registerEvictor(async () => {
      evicted.resolve();
      return 0;
    });
    const reportSpy = vi.spyOn(loroWasmMemoryRecovery, 'reportIfMemoryLimit');
    const syncSpy = vi
      .spyOn(manager.repo, 'sync')
      .mockRejectedValue(
        new Error('MemoryLimitExceeded:kind=global_budget:live=536870912:limit=536870912')
      );

    try {
      await expect(
        manager.syncDocOrThrow(docId, { reason: 'test:oom-doc', retainLoadedDocs: false })
      ).rejects.toThrow(/MemoryLimitExceeded/);
      await evicted.promise;
      expect(reportSpy).toHaveBeenCalledTimes(1);
      expect(reportSpy.mock.results[0]?.value).toBe(true);

      await expect(
        manager.syncFlockDocOrThrow(`${manager.workspaceId}:wf:workspace`, {
          reason: 'test:oom-flock',
          retainLoadedDocs: false,
        })
      ).rejects.toThrow(/MemoryLimitExceeded/);
      expect(reportSpy).toHaveBeenCalledTimes(2);
      expect(reportSpy.mock.results[1]?.value).toBe(true);
    } finally {
      syncSpy.mockRestore();
      reportSpy.mockRestore();
      unregisterEvictor();
      await harness.dispose();
    }
  });
});
