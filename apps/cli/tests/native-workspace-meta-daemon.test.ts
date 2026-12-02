import { createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalCloudPort } from '@lody/platform';
import {
  type SessionHistory,
  getMachineFlockDocId,
  getScheduleRegistryFlockDocId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { createHistoryWriter } from '@lody/shared/history-writer';
import {
  attachNativeEncryptedWorkspace,
  nativeLocalIdentities,
} from '@lody/shared/node/native-encrypted-workspace';
import { LoroRepo, type JsonObject } from 'loro-repo';
import { SqliteRepoStore } from 'loro-repo/storage/sqlite';
import {
  connectNativeRepo,
  importLegacyRoom,
  isLegacyRoomPublished,
  nativeRepoDataDir,
} from '@lody/shared/node/native-repo';
import { META_ROOM } from '@loro-dev/loro-repo-client';
import { createNativeRemoteHistoryPort } from '@lody/shared/node/native-docs';
import { createRemoteHistoryCommands } from '@lody/shared/session-data';
import { connectEngine } from '@loro-dev/loro-repo-client/node';
import { bindTestPresenceApplication } from './presence-application-fixture';
import {
  applyLocalPlatformEnv,
  ensureImplicitLocalWorkspace,
  loadOrCreateLocalIdentity,
} from '../src/lib/cli-platform';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import {
  openNativeWorkspaceMeta,
  usesNativeWorkspaceMetaFor,
  writeBackNativeWorkspaceMeta,
} from '../src/lib/loro/native-workspace-meta';
import { listAliveRoomIds } from '../src/lib/loro/repo-existence';
import { getLoroRepoSqliteDbPath } from '../src/lib/loro/sqlite-repo-store';
import { makeLocalWorkspaceCatalog } from '../src/lib/local-workspace-catalog';
import { daemonBundleWorkspace } from '../src/lib/workspace-bundle/daemon';
import { runWorkspaceExport, runWorkspaceImport } from '../src/lib/workspace-bundle/service';
import { openTestRepo } from '../src/lib/workspace-bundle/test-support';
import type { Logger } from '../src/utils/logger';

const logger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => logger(),
  close: async () => {},
});

/**
 * The test pre-opens the process-wide connection with the shared host fixture;
 * the daemon composition then reuses it exactly as it reuses its own.
 */
const hostScript = fileURLToPath(
  new URL('../../../packages/shared/tests/fixtures/native-repo-host.mjs', import.meta.url)
);

describe('native Workspace Meta in the CLI daemon', () => {
  let tempDir: string;
  let originalEnv: NodeJS.ProcessEnv;
  let presence: ReturnType<typeof bindTestPresenceApplication>;
  beforeEach(async () => {
    presence = bindTestPresenceApplication(logger());
    originalEnv = { ...process.env };
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-native-meta-daemon-'));
    delete process.env.LODY_NATIVE_WORKSPACE_META;
    process.env.LODY_PLATFORM = 'local';
    process.env.LODY_DATA_DIR = path.join(tempDir, '.lody-oss');
    applyLocalPlatformEnv();
  });
  afterEach(async () => {
    await presence.closeLegacy();
    const engine = path.join(nativeRepoDataDir(), 'engine.json');
    const pid = await fs
      .readFile(engine, 'utf8')
      .then((raw) => (JSON.parse(raw) as { pid: number }).pid)
      .catch(() => undefined);
    if (pid) {
      process.kill(pid, 'SIGTERM');
      while (
        (() => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        })()
      )
        await new Promise((resolve) => setImmediate(resolve));
    }
    process.env = originalEnv;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const open = async (workspace: { id: string }, userId: string) => {
    const workspaceId = workspace.id as WorkspaceId;
    const cloudPort = createLocalCloudPort({
      identity: { userId },
      workspaces: [workspace as never],
    });
    const manager = await LoroDocumentManager.create(workspaceId, userId, logger(), {
      streamsTokens: cloudPort.streamsTokens,
      cloudBilling: cloudPort.billing,
    }).catch(async (error: unknown) => {
      await cloudPort.dispose();
      throw error;
    });
    return {
      manager,
      close: async () => {
        await manager.cleanUp({ fast: false, preserveSessionStatus: true });
        await cloudPort.dispose();
      },
    };
  };

  const setupWorkspace = async () => {
    const identity = await loadOrCreateLocalIdentity(logger());
    const workspace = await ensureImplicitLocalWorkspace({
      catalog: makeLocalWorkspaceCatalog({
        filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
        lockName: `native-meta-${process.pid}`,
        cacheTtlMs: Number.POSITIVE_INFINITY,
      }),
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger: logger(),
    });
    return { identity, workspace };
  };

  const markerPath = (workspaceId: string) =>
    path.join(
      path.dirname(getLoroRepoSqliteDbPath(workspaceId as WorkspaceId)),
      'native-meta-published'
    );

  it('serves a never-enabled installation in legacy mode without touching engine storage', async () => {
    const { identity, workspace } = await setupWorkspace();
    // This switch belongs to a later batch and must not affect the local engine.
    process.env.LODY_NATIVE_E2EE = '1';
    const daemon = await open(workspace, identity.userId);
    try {
      expect(daemon.manager.repo.metadataMode).toBe('legacy');
      const id = await daemon.manager.createSession('local-machine', 'builtin', 'claude');
      await daemon.manager.repo.upsertDocMeta(getSessionRoomId(id), { title: 'legacy' });
      expect((await daemon.manager.repo.getDocMeta(getSessionRoomId(id)))?.meta.title).toBe(
        'legacy'
      );
      await expect(fs.stat(nativeRepoDataDir())).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(markerPath(workspace.id))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await daemon.close();
    }
  });

  it('retains a durable write-back marker and refuses a stale legacy repo if native data is missing', async () => {
    const { identity, workspace } = await setupWorkspace();
    const marker = markerPath(workspace.id);
    await fs.mkdir(path.dirname(marker), { recursive: true });
    await fs.writeFile(marker, workspace.id);
    for (let start = 0; start < 2; start++) {
      await expect(open(workspace, identity.userId)).rejects.toThrow(
        /native_meta_write_back_data_unavailable/
      );
      expect(await fs.readFile(marker, 'utf8')).toBe(workspace.id);
      await expect(fs.stat(nativeRepoDataDir())).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('migrates legacy Meta, writes it back once, and imports subsequent legacy edits', async () => {
    const { identity, workspace } = await setupWorkspace();
    const legacy = await open(workspace, identity.userId);
    const kept = await legacy.manager.createSession('local-machine', 'builtin', 'claude');
    const removed = await legacy.manager.createSession('local-machine', 'builtin', 'claude');
    await legacy.manager.repo.upsertDocMeta(getSessionRoomId(kept), { title: 'kept' });
    const wsId = workspace.id as WorkspaceId;
    const ownedIds = [
      getWorkspaceFlockDocId(wsId),
      getMachineFlockDocId(wsId, 'local-machine' as MachineId),
      getScheduleRegistryFlockDocId(wsId),
    ];
    const rows = async (manager: LoroDocumentManager, key: string[]) =>
      Promise.all(ownedIds.map(async (id) => (await manager.repo.openFlockDoc(id)).flock.get(key)));
    const putRow = async (manager: LoroDocumentManager, key: string[], value: unknown) => {
      for (const id of ownedIds) {
        const flock = (await manager.repo.openFlockDoc(id)).flock;
        flock.put(key, value as never);
        await manager.repo.persistFlockDocNow(id, flock);
      }
    };
    const everywhere = (value: unknown) => ownedIds.map(() => value);
    const newMachineId = getMachineFlockDocId(wsId, 'native-machine' as MachineId);
    await putRow(legacy.manager, ['mcpServer', 'legacy'], { name: 'legacy' });
    const sessionDoc = getSessionRoomId(kept);
    const turns = async (manager: LoroDocumentManager) =>
      (await manager.repo.openPersistedDoc(sessionDoc)).doc
        .getList('history')
        .toJSON()
        .map((turn: { id: string }) => turn.id);
    const appendTurn = async (manager: LoroDocumentManager, id: string) => {
      const { doc } = await manager.repo.openPersistedDoc(sessionDoc);
      createHistoryWriter(doc).append({
        id,
        role: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: id }],
        fileDiff: [],
      } as SessionHistory);
      await manager.repo.persistDocNow(sessionDoc, doc);
    };
    await appendTurn(legacy.manager, 'legacy-turn');
    await legacy.manager.repo.deleteDoc(getSessionRoomId(removed));
    await legacy.close();

    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    const connection = await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });
    const daemon = await open(workspace, identity.userId);
    try {
      expect(daemon.manager.repo.metadataMode).toBe('external');
      expect(await daemon.manager.waitUntilMetaSynced({ reason: 'native-startup' })).toBe(true);
      expect((await daemon.manager.repo.getDocMeta(getSessionRoomId(kept)))?.meta).toMatchObject({
        title: 'kept',
      });
      expect((await daemon.manager.repo.getDocMeta(getSessionRoomId(removed)))?.deleted).toBe(true);
      expect(await listAliveRoomIds(daemon.manager, (id) => id.startsWith('session-'))).toEqual([
        getSessionRoomId(kept),
      ]);

      await daemon.manager.repo.upsertDocMeta(getSessionRoomId(kept), { title: 'renamed' });
      expect(await rows(daemon.manager, ['mcpServer', 'legacy'])).toEqual(
        everywhere({ name: 'legacy' })
      );
      await putRow(daemon.manager, ['mcpServer', 'native'], { name: 'native' });
      expect(await turns(daemon.manager)).toEqual(['legacy-turn']);
      await appendTurn(daemon.manager, 'native-turn');
      const created = (await daemon.manager.repo.openFlockDoc(newMachineId)).flock;
      created.put(['machine'], 'new');
      await daemon.manager.repo.persistFlockDocNow(newMachineId, created);
    } finally {
      await daemon.close();
    }
    const restarted = await open(workspace, identity.userId);
    const patchedDoc = getSessionRoomId('patched-only' as SessionId);
    let nativeOnly: string;
    try {
      expect((await restarted.manager.repo.getDocMeta(getSessionRoomId(kept)))?.meta.title).toBe(
        'renamed'
      );
      nativeOnly = await restarted.manager.createSession('local-machine', 'builtin', 'claude');
      await restarted.manager.repo.upsertDocMeta(patchedDoc, { title: 'patched' });
      await createRemoteHistoryCommands(
        createNativeRemoteHistoryPort(connection.client, wsId, patchedDoc)
      ).appendTurn({
        id: 'patched-turn',
        role: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: 'patched' }],
        fileDiff: [],
      } as SessionHistory);
      await importLegacyRoom(connection.client, wsId, META_ROOM, 'renderer:window', async () => ({
        version: 0,
        entries: {},
      }));
    } finally {
      await restarted.close();
    }

    delete process.env.LODY_NATIVE_WORKSPACE_META;
    const marker = markerPath(workspace.id);
    expect(await fs.readFile(marker, 'utf8')).toBe(workspace.id);
    const legacyAgain = await open(workspace, identity.userId);
    try {
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(legacyAgain.manager.repo.metadataMode).toBe('legacy');
      expect((await legacyAgain.manager.repo.getDocMeta(getSessionRoomId(kept)))?.meta.title).toBe(
        'renamed'
      );
      expect(
        (await legacyAgain.manager.repo.getDocMeta(getSessionRoomId(nativeOnly)))?.deleted
      ).toBe(false);
      expect(await rows(legacyAgain.manager, ['mcpServer', 'native'])).toEqual(
        everywhere({ name: 'native' })
      );
      expect(
        (await legacyAgain.manager.repo.openFlockDoc(newMachineId)).flock.get(['machine'])
      ).toBe('new');
      await legacyAgain.manager.repo.upsertDocMeta(getSessionRoomId(kept), { title: 'offline' });
      await putRow(legacyAgain.manager, ['mcpServer', 'offline'], { name: 'offline' });
      expect(await turns(legacyAgain.manager)).toEqual(['legacy-turn', 'native-turn']);
      expect(
        (await legacyAgain.manager.repo.openPersistedDoc(patchedDoc)).doc
          .getList('history')
          .toJSON()
          .map((turn: { id: string }) => turn.id)
      ).toEqual(['patched-turn']);
      const checked = await connectNativeRepo({
        launcher: () => ({ command: process.execPath, args: [hostScript] }),
      });
      try {
        expect(
          await isLegacyRoomPublished(checked.client, wsId, META_ROOM, 'renderer:window')
        ).toBe(false);
      } finally {
        await checked.close();
      }
      await appendTurn(legacyAgain.manager, 'offline-turn');
    } finally {
      await legacyAgain.close();
    }

    const nextLegacyStart = await open(workspace, identity.userId);
    try {
      expect(nextLegacyStart.manager.repo.metadataMode).toBe('legacy');
      expect(
        (await nextLegacyStart.manager.repo.getDocMeta(getSessionRoomId(kept)))?.meta.title
      ).toBe('offline');
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await nextLegacyStart.close();
    }

    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    const nativeAgain = await open(workspace, identity.userId);
    try {
      expect((await nativeAgain.manager.repo.getDocMeta(getSessionRoomId(kept)))?.meta.title).toBe(
        'offline'
      );
      expect(await turns(nativeAgain.manager)).toEqual([
        'legacy-turn',
        'native-turn',
        'offline-turn',
      ]);
      expect(await rows(nativeAgain.manager, ['mcpServer', 'offline'])).toEqual(
        everywhere({ name: 'offline' })
      );
    } finally {
      await nativeAgain.close();
      await connection.close();
    }
  });

  it("commits the daemon's reply after a renderer's follow-up turn it reacts to", async () => {
    const identity = await loadOrCreateLocalIdentity(logger());
    const workspace = await ensureImplicitLocalWorkspace({
      catalog: makeLocalWorkspaceCatalog({
        filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
        lockName: `native-meta-reply-${process.pid}`,
        cacheTtlMs: Number.POSITIVE_INFINITY,
      }),
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger: logger(),
    });
    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    const connection = await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });
    const renderer = await connectEngine(nativeRepoDataDir(), { queueWhileReconnecting: false });
    const daemon = await open(workspace, identity.userId);
    try {
      const sessionId = await daemon.manager.createSession('local-machine', 'builtin', 'claude');
      const roomId = getSessionRoomId(sessionId);
      const sessionDoc = await daemon.manager.getOrCreateSessionDoc(sessionId);
      const port = createNativeRemoteHistoryPort(renderer, workspace.id, roomId);
      const userTurn = (id: string) =>
        ({
          id,
          role: 'user',
          timestamp: '2026-01-01T00:00:00Z',
          status: 'pending',
          userId: identity.userId,
          items: [{ type: 'text', text: id }],
          fileDiff: [],
        }) as never;
      const reply = async (userTurnId: string) => {
        while (sessionDoc.sessionData.history.readDirectory(0, 99).at(-1)?.turnId !== userTurnId)
          await new Promise((resolve) => setImmediate(resolve));
        await sessionDoc.sessionData.commands.appendTurn({
          id: `assistant:${userTurnId}`,
          role: 'assistant',
          userTurnId,
          timestamp: '2026-01-01T00:00:01Z',
          finished: true,
          items: [{ type: 'text', text: `reply to ${userTurnId}` }],
          fileDiff: [],
        } as never);
        await daemon.manager.repo.flush();
      };
      for (const id of ['first', 'follow-up']) {
        await createRemoteHistoryCommands(port).appendTurn(userTurn(id));
        await reply(id);
      }
      const stored = (await port.readPath(['history'])) as { id: string }[];
      expect(stored.map((turn) => turn.id)).toEqual([
        'first',
        'assistant:first',
        'follow-up',
        'assistant:follow-up',
      ]);
    } finally {
      await daemon.close();
      await renderer.close();
      await connection.close();
    }
  });

  it('exports a native workspace bundle that imports back with the same content', async () => {
    const identity = await loadOrCreateLocalIdentity(logger());
    const workspace = await ensureImplicitLocalWorkspace({
      catalog: makeLocalWorkspaceCatalog({
        filePath: path.join(tempDir, '.lody-oss', 'workspace-catalog.json'),
        lockName: `native-meta-${process.pid}`,
        cacheTtlMs: Number.POSITIVE_INFINITY,
      }),
      identity,
      machineId: 'local-machine',
      machineName: 'local-host',
      logger: logger(),
    });
    const wsId = workspace.id as WorkspaceId;
    const flockId = getWorkspaceFlockDocId(wsId);
    const actor = { userId: identity.userId, machineId: 'local-machine', lodyVersion: 'test' };
    const turnIds = async (repo: LoroDocumentManager['repo'], docId: string) =>
      (await repo.openDetachedDoc(docId))
        .getList('history')
        .toJSON()
        .map((turn: { id: string }) => turn.id);

    startWithSetting(true);
    await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });
    const daemon = await open(workspace, identity.userId);
    const bundleDir = await fs.mkdtemp(path.join(tempDir, 'bundle-'));
    const nativeBundle = path.join(bundleDir, 'native.lodybundle');
    const sessionDoc = getSessionRoomId(
      await daemon.manager.createSession('local-machine', 'builtin', 'claude')
    );
    const copy = await openTestRepo(await fs.mkdtemp(path.join(tempDir, 'copy-')));
    try {
      expect(daemon.manager.repo.metadataMode).toBe('external');
      await daemon.manager.repo.upsertDocMeta(sessionDoc, { title: 'exported' });
      const { doc } = await daemon.manager.repo.openPersistedDoc(sessionDoc);
      createHistoryWriter(doc).append({
        id: 'native-turn',
        role: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: 'native-turn' }],
        fileDiff: [],
      } as SessionHistory);
      await daemon.manager.repo.persistDocNow(sessionDoc, doc);
      const flock = (await daemon.manager.repo.openFlockDoc(flockId)).flock;
      flock.put(['mcpServer', 'native'], { name: 'native' });
      await daemon.manager.repo.persistFlockDocNow(flockId, flock);

      await runWorkspaceExport({
        workspace: daemonBundleWorkspace(workspace.id, daemon.manager, { sync: false }),
        role: 'owner',
        actor,
        out: nativeBundle,
      });

      // Imported into an empty replica of the same workspace, the bundle reads the same.
      await runWorkspaceImport({
        workspace: { id: workspace.id, repo: copy.repo },
        role: 'owner',
        actor,
        file: nativeBundle,
        journalDir: bundleDir,
      });
      expect((await copy.repo.getDocMeta(sessionDoc))?.meta.title).toBe('exported');
      expect(await turnIds(copy.repo, sessionDoc)).toEqual(['native-turn']);
      expect((await copy.repo.openDetachedFlockDoc(flockId)).get(['mcpServer', 'native'])).toEqual({
        name: 'native',
      });

      // A bundle carrying a Meta change imports into the native workspace.
      await copy.repo.upsertDocMeta(sessionDoc, { title: 'imported' });
      await copy.repo.flush();
      const back = path.join(bundleDir, 'back.lodybundle');
      await runWorkspaceExport({
        workspace: { id: workspace.id, repo: copy.repo },
        role: 'owner',
        actor,
        out: back,
      });
      await runWorkspaceImport({
        workspace: daemonBundleWorkspace(workspace.id, daemon.manager, { sync: false }),
        role: 'owner',
        actor,
        file: back,
        journalDir: bundleDir,
      });
      expect((await daemon.manager.repo.getDocMeta(sessionDoc))?.meta.title).toBe('imported');
      expect(await turnIds(daemon.manager.repo, sessionDoc)).toEqual(['native-turn']);
    } finally {
      await copy.close();
      await daemon.close();
    }
  });

  it('an encrypted workspace keeps its legacy replica on the native engine and writes the backlog back when switched off', async () => {
    process.env.LODY_PLATFORM = 'cloud';
    const ws = 'ws-e2ee-upgrade';
    const sessionDoc = getSessionRoomId('legacy-session' as SessionId);
    const dataDir = nativeRepoDataDir('cloud');
    const storeDir = await fs.mkdtemp(path.join(tempDir, 'replica-'));
    const dbPath = path.join(storeDir, 'repo.sqlite3');
    /** Each phase opens the replica as its process would; destroying a repo closes its store. */
    const openStore = () => new SqliteRepoStore({ path: dbPath });
    const appendTurn = async (repo: LoroRepo<JsonObject>, id: string) => {
      const { doc } = await repo.openPersistedDoc(sessionDoc);
      createHistoryWriter(doc).append({
        id,
        role: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: id }],
        fileDiff: [],
      } as SessionHistory);
      await repo.persistDocNow(sessionDoc, doc);
    };
    const turns = async (repo: LoroRepo<JsonObject>) =>
      (await repo.openDetachedDoc(sessionDoc))
        .getList('history')
        .toJSON()
        .map((turn: { id: string }) => turn.id);
    const legacyRepo = (store: SqliteRepoStore) =>
      LoroRepo.create<JsonObject>({ storageAdapter: store.storage, metaDebounceCommitMs: 0 });

    // The released version left a session in this machine's replica (it never
    // reached the content bucket: the remote here is unreachable throughout).
    const released = await legacyRepo(openStore());
    await released.upsertDocMeta(sessionDoc, { title: 'legacy' });
    await appendTurn(released, 'legacy-turn');
    await released.flush();
    await released.destroy();

    for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE']) process.env[name] = '1';
    const { client } = await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
      dataDir,
    });
    const genesis = new Uint8Array(32).fill(0x42);
    const seed = new Uint8Array(32).fill(0x11);
    const signer = new Uint8Array(
      createPublicKey(
        createPrivateKey({
          key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
          format: 'der',
          type: 'pkcs8',
        })
      )
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
    );
    let attached: { close(): void } | undefined;
    const encrypted = {
      attachNativeEngine: async () => {
        let wipe = false;
        attached = await attachNativeEncryptedWorkspace({
          client,
          workspaceId: ws,
          genesisHash: Buffer.from(genesis).toString('hex'),
          writer: 'machine-test',
          contentToken: async () => ({
            token: 'token',
            bucketId: 'lody-e2ee-test',
            gatewayBaseUrl: 'http://127.0.0.1:9',
            expiresIn: 480,
          }),
          syncKeyring: async () => {
            await client.keyringConfigure(ws, genesis);
            await client.keyringAdmit(ws, [signer]);
            await client.keyringInstallEpoch(ws, 0, new Uint8Array(32).fill(0x07));
            await client.keyringSetSigner(ws, 'machine-test', seed);
            await client.keyringSetSealEpoch(ws, 0);
            return { mayWrite: true };
          },
          pendingWipe: {
            read: async () => wipe,
            write: async () => void (wipe = true),
            clear: async () => void (wipe = false),
          },
          identities: nativeLocalIdentities(dataDir, ws),
          scheduleRetry: () => () => {},
        });
      },
    };

    // Native on: the session is listed and readable, and a new turn is written.
    const nativeStore = openStore();
    const native = await openNativeWorkspaceMeta(
      ws,
      nativeStore.storage,
      dbPath,
      logger(),
      encrypted
    );
    const onNative = await LoroRepo.createWithExternalMetadata<JsonObject>(
      {
        storageAdapter: nativeStore.storage,
        externalFlockDocs: native.flockDocs,
        externalDocs: native.docs,
      },
      native.meta
    );
    try {
      expect((await onNative.getDocMeta(sessionDoc))?.meta.title).toBe('legacy');
      expect(await turns(onNative)).toEqual(['legacy-turn']);
      await appendTurn(onNative, 'native-turn');
    } finally {
      await onNative.destroy();
      await native.meta.close();
      attached?.close();
    }

    // Switched off with that turn never uploaded: the workspace runs legacy and the
    // replica holds every write.
    for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE']) process.env[name] = '0';
    expect(await usesNativeWorkspaceMetaFor(ws, true, logger())).toBe(false);
    const backStore = openStore();
    const back = await legacyRepo(backStore);
    try {
      await writeBackNativeWorkspaceMeta(ws, back, backStore.storage, dbPath, logger(), true);
      expect((await back.getDocMeta(sessionDoc))?.meta.title).toBe('legacy');
      expect(await turns(back)).toEqual(['legacy-turn', 'native-turn']);
    } finally {
      await back.destroy();
    }
  });
});
