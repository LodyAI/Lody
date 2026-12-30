import Database from 'better-sqlite3';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalCloudPort } from '@lody/platform';
import {
  getLoroSessionHistoryStreamId,
  createLoroStreamUrl,
  type SessionHistory,
  getCodeCollabFileIndexFlockDocId,
  getMachineFlockDocId,
  getScheduleRegistryFlockDocId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  LORO_STREAMS_BUCKET_ID,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { Identity } from '@loro-dev/roost';
import { RoostNativeClient } from '@loro-dev/roost-node';
import { loadRoostOwnerLegacy } from '../src/session/roost-writer-identity';
import { encodeRoostContentText } from '../src/session/roost-history-port';
import { nativeRoostOwnerFromLegacySeed } from '@lody/shared/node/native-roost-client';
import { RepoRoostNativeClient } from '../src/session/roost-native-repo-adapter';
import { defaultRoostDatabasePath } from '../src/session/roost-node-session';
import { createHistoryWriter } from '@lody/shared/history-writer';
import { getTodayDocId, openTodayOutline, type TodayDate } from '@lody/shared';
import {
  attachNativeEncryptedWorkspace,
  NATIVE_CONTENT_REMOTE_ID,
  nativeLocalIdentities,
} from '@lody/shared/node/native-encrypted-workspace';
import {
  attachNativeCloudWorkspace,
  NATIVE_CLOUD_REMOTE_ID,
  nativeCloudPendingUpload,
} from '@lody/shared/node/native-cloud-workspace';
import { createNativeWorkspaceMeta } from '@lody/shared/node/native-workspace-meta';
import { LoroRepo, type JsonObject } from 'loro-repo';
import { LoroDoc } from 'loro-crdt';
import {
  connectNativeRepo,
  existingNativeRepoConnection,
  importLegacyRoom,
  isLegacyRoomPublished,
  nativeRepoDataDir,
  type NativeRoostRepoClient,
} from '@lody/shared/node/native-repo';
import {
  applyNativeEngineSwitch,
  NATIVE_ENGINE_SOURCE_ENV,
  nativeEngineSwitchPath,
} from '@lody/shared/node/native-engine-switch';
import { META_ROOM, metaOps, type RepoClient } from '@loro-dev/loro-repo-client';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import {
  commitDocUpdates,
  createDocRoom,
  createNativeRemoteHistoryPort,
} from '@lody/shared/node/native-docs';
import { createRemoteHistoryCommands } from '@lody/shared/session-data';
import { connectEngine, ensureEngineHost } from '@loro-dev/loro-repo-client/node';
import { Flock } from '@loro-dev/flock-wasm';
import { commitFlockPayloads } from '@lody/shared/node/native-flock-docs';
import {
  nativeShortcutHandoffDir,
  readNativeShortcutHandoff,
  recordNativeShortcutRoom,
} from '@lody/shared/node/native-shortcut-handoff';
import { bindTestPresenceApplication } from './presence-application-fixture';
import {
  applyLocalPlatformEnv,
  ensureImplicitLocalWorkspace,
  loadOrCreateLocalIdentity,
} from '../src/lib/cli-platform';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import { createCloudStreamsTokenPort } from '../src/lib/cloud-cli-port';
import {
  LegacyConfirmationUnavailableError,
  NativeMigrationDeferredError,
} from '@lody/shared/native-legacy-backlog';
import {
  cliLegacyConfirmedVersions,
  createCliSqliteRepoStore,
  type CliSqliteRepoStore,
} from '../src/lib/loro/sqlite-repo-store';
import {
  openNativeWorkspaceMeta,
  usesNativeWorkspaceMeta,
  writeBackNativeWorkspaceMeta,
} from '../src/lib/loro/native-workspace-meta';
import { listAliveRoomIds } from '../src/lib/loro/repo-existence';
import { handoffRustLocalWorkspace, rustNamespaceFile } from '../src/lib/loro/rust-local-handoff';
import { mergeRustSnapshot } from '../src/lib/loro/rust-local-handoff-host';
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
  /** Stops a host and returns once its process has exited, so nothing writes into a removed directory. */
  const stopHost = async (pid: number) => {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    while (alive()) await new Promise((resolve) => setImmediate(resolve));
  };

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
    for (const platform of ['local', 'cloud'] as const) {
      const dataDir = nativeRepoDataDir(platform);
      await existingNativeRepoConnection(dataDir)
        ?.then((connection) => connection.close())
        .catch(() => {});
      const pid = await fs
        .readFile(path.join(dataDir, 'engine.json'), 'utf8')
        .then((raw) => (JSON.parse(raw) as { pid: number }).pid)
        .catch(() => undefined);
      if (pid) await stopHost(pid);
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

  /**
   * A fresh start with the environment variables set to `enabled`: the switch
   * is resolved as desktop main resolves it at startup.
   */
  const startWithSwitch = (enabled: boolean) => {
    delete process.env[NATIVE_ENGINE_SOURCE_ENV];
    for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE'])
      process.env[name] = enabled ? '1' : '0';
    const switchPath = nativeEngineSwitchPath('local');
    expect(applyNativeEngineSwitch(process.env, switchPath)).toMatchObject({
      workspaceMeta: enabled,
      source: 'environment',
    });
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

  it('merges an unmarked Rust project, Session Meta and Loro history without replacing Node changes', async () => {
    const addon = await import('@loro-dev/loro-repo-engine');
    const { identity, workspace } = await setupWorkspace();
    const workspaceId = workspace.id as WorkspaceId;
    const owner = { workspaceId, machineId: 'local-machine', userId: identity.userId };
    const dataDir = path.join(tempDir, '.lody-oss', 'loro');
    const session = getSessionRoomId('handoff-session' as SessionId);
    const projects = getMachineFlockDocId(workspaceId, owner.machineId as MachineId);
    const project = { kind: 'flock' as const, id: projects };
    const host = await ensureEngineHost({ addon, dataDir, takeover: false });
    try {
      const { client } = host;
      await client.createRoom(workspaceId, META_ROOM, 'plaintext');
      await client.flockBatch(
        workspaceId,
        META_ROOM,
        metaOps.upsertDoc(session, { title: 'Rust' }, [])
      );
      // A project Flock need not have a registration in Meta.
      await client.createRoom(workspaceId, project, 'plaintext');
      await client.flockBatch(workspaceId, project, [
        { op: 'put', key: ['localProject', 'rust'], value: { name: 'Rust project' } },
      ]);
      await createDocRoom(client, workspaceId, session);
      const doc = new LoroDoc();
      createHistoryWriter(doc).append({
        id: 'first',
        role: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: 'first message' }],
        fileDiff: [],
      } as SessionHistory);
      await commitDocUpdates(client, workspaceId, session, [doc.export({ mode: 'update' })]);
    } finally {
      await host.close();
    }
    const source = rustNamespaceFile(dataDir, workspaceId);
    const original = await fs.readFile(source);
    const merge = (input: unknown) => mergeRustSnapshot(input, addon);
    const target = getLoroRepoSqliteDbPath(workspaceId);
    expect(await handoffRustLocalWorkspace({ ...owner, machineId: 'other' }, merge)).toBe(false);
    const folders = path.join(path.dirname(dataDir), 'local-workspaces.json');
    await fs.writeFile(folders, JSON.stringify({ version: 1, workspaces: [{ workspaceId }] }));
    expect(await handoffRustLocalWorkspace(owner, merge)).toBe(false);
    await fs.rm(folders);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });

    // Simulate a crash after durable room saves but before the progress receipt.
    await expect(
      handoffRustLocalWorkspace(owner, async (input) => {
        await merge(input);
        throw new Error('interrupted handoff');
      })
    ).rejects.toThrow('interrupted handoff');
    const node = await open(workspace, identity.userId);
    try {
      await node.manager.repo.upsertDocMeta(session, { subtitle: 'Node' });
      await node.manager.repo.persistMetaNow();
      const { flock } = await node.manager.repo.openFlockDoc(projects);
      flock.put(['localProject', 'node'], { name: 'Node project' });
      await node.manager.repo.persistFlockDocNow(projects, flock);
    } finally {
      await node.close();
    }
    expect(await handoffRustLocalWorkspace(owner, merge)).toBe(true);
    expect(await handoffRustLocalWorkspace(owner, merge)).toBe(false);
    const reopened = await open(workspace, identity.userId);
    try {
      const { repo } = reopened.manager;
      expect((await repo.getDocMeta(session))?.meta).toMatchObject({
        title: 'Rust',
        subtitle: 'Node',
      });
      const { flock } = await repo.openFlockDoc(projects);
      expect(flock.get(['localProject', 'rust'])).toEqual({ name: 'Rust project' });
      expect(flock.get(['localProject', 'node'])).toEqual({ name: 'Node project' });
      const doc = await repo.openDetachedDoc(session);
      expect(doc.getList('history').toJSON()).toMatchObject([{ id: 'first' }]);
    } finally {
      await reopened.close();
    }
    expect(await fs.readFile(source)).toEqual(original);
    await expect(fs.stat(nativeRepoDataDir())).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(markerPath(workspaceId))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('isolates a corrupt Rust doc without publishing it, blocking healthy sessions, or advancing the receipt', async () => {
    const addon = await import('@loro-dev/loro-repo-engine');
    const { identity, workspace } = await setupWorkspace();
    const workspaceId = workspace.id as WorkspaceId;
    const owner = { workspaceId, machineId: 'local-machine', userId: identity.userId };
    const dataDir = path.join(tempDir, '.lody-oss', 'loro');
    const healthySession = getSessionRoomId('healthy-session' as SessionId);
    const corruptSession = getSessionRoomId('corrupt-session' as SessionId);
    const projects = getMachineFlockDocId(workspaceId, owner.machineId as MachineId);
    const host = await ensureEngineHost({ addon, dataDir, takeover: false });
    try {
      const { client } = host;
      await client.createRoom(workspaceId, META_ROOM, 'plaintext');
      await client.flockBatch(workspaceId, META_ROOM, [
        ...metaOps.upsertDoc(healthySession, { title: 'Healthy' }, []),
        ...metaOps.upsertDoc(corruptSession, { title: 'Corrupt' }, []),
      ]);
      await client.createRoom(workspaceId, { kind: 'flock', id: projects }, 'plaintext');
      await client.flockBatch(workspaceId, { kind: 'flock', id: projects }, [
        { op: 'put', key: ['localProject', 'rust'], value: { name: 'Rust project' } },
      ]);
      for (const [docId, text] of [
        [healthySession, 'healthy message'],
        [corruptSession, 'corrupt message'],
      ] as const) {
        await createDocRoom(client, workspaceId, docId);
        const doc = new LoroDoc();
        try {
          createHistoryWriter(doc).append({
            id: `${docId}-turn`,
            role: 'user',
            timestamp: '2026-01-01T00:00:00Z',
            items: [{ type: 'text', text }],
            fileDiff: [],
          } as SessionHistory);
          await commitDocUpdates(client, workspaceId, docId, [doc.export({ mode: 'update' })]);
        } finally {
          doc.free();
        }
      }
    } finally {
      await host.close();
    }

    // Corrupt only the bad session's stored payload in the Rust namespace SQLite file.
    const source = rustNamespaceFile(dataDir, workspaceId);
    const sourceDb = new Database(source);
    try {
      const junk = new Uint8Array([0xff, 0x00, 0xde, 0xad]);
      const updatedSnapshots = sourceDb
        .prepare('UPDATE v2_room_snapshots SET snapshot = ? WHERE room_kind = 1 AND room_id = ?')
        .run(junk, corruptSession).changes;
      const updatedOplog = sourceDb
        .prepare('UPDATE v2_room_oplog SET payload = ? WHERE room_kind = 1 AND room_id = ?')
        .run(junk, corruptSession).changes;
      expect(updatedSnapshots + updatedOplog).toBeGreaterThan(0);
    } finally {
      sourceDb.close();
    }
    const original = await fs.readFile(source);
    const receiptPath = path.join(
      path.dirname(getLoroRepoSqliteDbPath(workspaceId)),
      'rust-local-handoff.json'
    );
    const merge = (input: unknown) => mergeRustSnapshot(input, addon);

    const countFlockUpdates = () => {
      const db = new Database(getLoroRepoSqliteDbPath(workspaceId), { readonly: true });
      try {
        return (
          db
            .prepare('SELECT COUNT(*) AS n FROM flock_doc_updates WHERE flock_doc_id = ?')
            .get(projects) as { n: number }
        ).n;
      } finally {
        db.close();
      }
    };

    await expect(handoffRustLocalWorkspace(owner, merge)).rejects.toThrow(/corrupt-session/);
    await expect(fs.stat(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const updatesAfterFirst = countFlockUpdates();

    const reopened = await open(workspace, identity.userId);
    try {
      const { repo } = reopened.manager;
      expect((await repo.getDocMeta(healthySession))?.meta).toMatchObject({ title: 'Healthy' });
      expect(await repo.getDocMeta(corruptSession)).toBeUndefined();
      const { flock } = await repo.openFlockDoc(projects);
      expect(flock.get(['localProject', 'rust'])).toEqual({ name: 'Rust project' });
      const doc = await repo.openDetachedDoc(healthySession);
      try {
        expect(doc.getList('history').toJSON()).toMatchObject([{ id: `${healthySession}-turn` }]);
      } finally {
        doc.free();
      }
    } finally {
      await reopened.close();
    }

    // Because the receipt was not advanced, retrying still observes and reports the failure,
    // without appending duplicate updates for an already merged healthy Flock doc.
    await expect(handoffRustLocalWorkspace(owner, merge)).rejects.toThrow(/corrupt-session/);
    await expect(fs.stat(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(countFlockUpdates()).toBe(updatesAfterFirst);
    expect(await fs.readFile(source)).toEqual(original);

    // Subsequent Rust writes and tombstones still merge cleanly, and a further retry stays flat.
    const updateHost = await ensureEngineHost({ addon, dataDir, takeover: false });
    try {
      await updateHost.client.flockBatch(workspaceId, { kind: 'flock', id: projects }, [
        { op: 'put', key: ['localProject', 'rust-2'], value: { name: 'Rust project 2' } },
        { op: 'delete', key: ['localProject', 'rust'] },
      ]);
    } finally {
      await updateHost.close();
    }
    await expect(handoffRustLocalWorkspace(owner, merge)).rejects.toThrow(/corrupt-session/);
    const updatesAfterChange = countFlockUpdates();
    await expect(handoffRustLocalWorkspace(owner, merge)).rejects.toThrow(/corrupt-session/);
    expect(countFlockUpdates()).toBeLessThanOrEqual(updatesAfterChange);

    const reopenedAfterUpdate = await open(workspace, identity.userId);
    try {
      const { flock } = await reopenedAfterUpdate.manager.repo.openFlockDoc(projects);
      expect(flock.get(['localProject', 'rust'])).toBeUndefined();
      expect(flock.get(['localProject', 'rust-2'])).toEqual({ name: 'Rust project 2' });
    } finally {
      await reopenedAfterUpdate.close();
    }
  });

  it('isolates an invalid Rust Roost stream without publishing it or blocking healthy sessions', async () => {
    const addon = await import('@loro-dev/loro-repo-engine');
    const { identity, workspace } = await setupWorkspace();
    const workspaceId = workspace.id as WorkspaceId;
    const owner = { workspaceId, machineId: 'local-machine', userId: identity.userId };
    const dataDir = path.join(tempDir, '.lody-oss', 'loro');
    const goodId = 'roost-good' as SessionId;
    const badId = 'roost-bad' as SessionId;
    const goodRoom = getSessionRoomId(goodId);
    const badRoom = getSessionRoomId(badId);
    const goodStream = getLoroSessionHistoryStreamId(workspaceId, goodId);
    const invalidStream = `${getLoroSessionHistoryStreamId(workspaceId, badId)}:generation:1`;
    const projects = getMachineFlockDocId(workspaceId, owner.machineId as MachineId);
    const seed = new Uint8Array(32).fill(0x73);
    const host = await ensureEngineHost({ addon, dataDir, takeover: false });
    try {
      const { client } = host;
      await client.createRoom(workspaceId, META_ROOM, 'plaintext');
      await client.flockBatch(workspaceId, META_ROOM, [
        ...metaOps.upsertDoc(goodRoom, { title: 'Roost Good', historyBackend: 'roost' }, []),
        ...metaOps.upsertDoc(badRoom, { title: 'Roost Bad', historyBackend: 'roost' }, []),
      ]);
      await client.createRoom(workspaceId, { kind: 'flock', id: projects }, 'plaintext');
      await client.flockBatch(workspaceId, { kind: 'flock', id: projects }, [
        { op: 'put', key: ['localProject', 'rust'], value: { name: 'Rust project' } },
      ]);
      const rust = new RepoRoostNativeClient(
        client,
        workspaceId,
        nativeRoostOwnerFromLegacySeed(seed)
      );
      try {
        const good = rust.stream(goodStream);
        const turn = await good.create([], encodeRoostContentText('healthy roost turn'));
        await good.seal(turn.updates[0]!.turnId, 1n);
        const bad = rust.stream(invalidStream);
        const badTurn = await bad.create([], encodeRoostContentText('invalid roost turn'));
        await bad.seal(badTurn.updates[0]!.turnId, 1n);
      } finally {
        await rust.closeAsync();
      }
    } finally {
      await host.close();
    }

    const receiptPath = path.join(
      path.dirname(getLoroRepoSqliteDbPath(workspaceId)),
      'rust-local-handoff.json'
    );
    const merge = (input: unknown) => mergeRustSnapshot(input, addon);

    await expect(handoffRustLocalWorkspace(owner, merge)).rejects.toThrow(/roost-bad/);
    await expect(fs.stat(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });

    const reopened = await open(workspace, identity.userId);
    try {
      const { repo } = reopened.manager;
      expect((await repo.getDocMeta(goodRoom))?.meta).toMatchObject({
        title: 'Roost Good',
        historyBackend: 'roost',
      });
      expect(await repo.getDocMeta(badRoom)).toBeUndefined();
    } finally {
      await reopened.close();
    }

    const roostDbPath = defaultRoostDatabasePath();
    const roostOwner = await loadRoostOwnerLegacy(roostDbPath);
    const legacyRoost = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: roostOwner.ownerId,
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    try {
      await legacyRoost.ready;
      const page = await legacyRoost.stream(goodStream).turnHeadersAfter(null, 10n);
      expect(page.some((item) => item.kind === 'found')).toBe(true);
    } finally {
      await legacyRoost.close();
    }
  });

  it('preserves compacted Node edits, consumed queue inputs, and receipts during Rust replay', async () => {
    const addon = await import('@loro-dev/loro-repo-engine');
    const { identity, workspace } = await setupWorkspace();
    const workspaceId = workspace.id as WorkspaceId;
    const owner = { workspaceId, machineId: 'local-machine', userId: identity.userId };
    const dataDir = path.join(tempDir, '.lody-oss', 'loro');
    const session = getSessionRoomId('replay-session' as SessionId);
    const projects = getMachineFlockDocId(workspaceId, owner.machineId as MachineId);
    const projectRoom = { kind: 'flock' as const, id: projects };
    const merge = (input: unknown) => mergeRustSnapshot(input, addon);

    // Seed Rust with a session containing a history turn and a queued human input.
    const host1 = await ensureEngineHost({ addon, dataDir, takeover: false });
    try {
      const { client } = host1;
      await client.createRoom(workspaceId, META_ROOM, 'plaintext');
      await client.flockBatch(
        workspaceId,
        META_ROOM,
        metaOps.upsertDoc(session, { title: 'Rust' }, [])
      );
      await client.createRoom(workspaceId, projectRoom, 'plaintext');
      await client.flockBatch(workspaceId, projectRoom, [
        { op: 'put', key: ['localProject', 'rust'], value: { name: 'Rust project' } },
      ]);
      await createDocRoom(client, workspaceId, session);
      const doc = new LoroDoc();
      try {
        createHistoryWriter(doc).append({
          id: 'rust-turn-1',
          role: 'user',
          timestamp: '2026-01-01T00:00:00Z',
          items: [{ type: 'text', text: 'first message' }],
          fileDiff: [],
        } as SessionHistory);
        const mq = doc.getList('mq');
        mq.insert(0, {
          $cid: 'q-consumed',
          userTurnId: 'rust-turn-1',
          userId: identity.userId,
          text: 'already consumed',
        });
        doc.commit();
        await commitDocUpdates(client, workspaceId, session, [doc.export({ mode: 'update' })]);
      } finally {
        doc.free();
      }
    } finally {
      await host1.close();
    }

    // Interrupted first handoff: writes durable Node state without advancing the receipt.
    await expect(
      handoffRustLocalWorkspace(owner, async (input) => {
        await merge(input);
        throw new Error('interrupted handoff');
      })
    ).rejects.toThrow('interrupted handoff');

    // Node consumes the queued item, records a receipt, appends a reply, and updates Meta/Flock.
    const node = await open(workspace, identity.userId);
    try {
      const { repo } = node.manager;
      const { doc } = await repo.openPersistedDoc(session);
      doc.getList('mq').delete(0, 1);
      doc.getMap('humanInputReceipts').set('q-consumed', { userId: identity.userId });
      createHistoryWriter(doc).append({
        id: 'node-reply-1',
        role: 'assistant',
        userTurnId: 'rust-turn-1',
        timestamp: '2026-01-01T00:00:01Z',
        items: [{ type: 'text', text: 'handled' }],
        fileDiff: [],
      } as SessionHistory);
      doc.commit();
      await repo.persistDocNow(session, doc);
      await repo.upsertDocMeta(session, { subtitle: 'Node' });
      await repo.persistMetaNow();
      const { flock } = await repo.openFlockDoc(projects);
      flock.put(['localProject', 'node'], { name: 'Node project' });
      await repo.persistFlockDocNow(projects, flock);
    } finally {
      await node.close();
    }

    // Compact Node's state into the snapshot tables so snapshot-overwrite bugs fail loudly.
    const store = await createCliSqliteRepoStore(workspaceId);
    try {
      const doc = await store.storageAdapter.loadDoc(session);
      if (!doc) throw new Error('Expected persisted session doc');
      try {
        await store.storageAdapter.save({
          type: 'doc-snapshot',
          docId: session,
          snapshot: doc.export({ mode: 'snapshot' }),
        });
      } finally {
        doc.free();
      }
      const meta = await store.storageAdapter.loadMeta();
      if (!meta) throw new Error('Expected persisted Meta flock');
      await store.storageAdapter.save({ type: 'meta-snapshot', snapshot: meta.exportFile() });
      const flock = await store.storageAdapter.loadFlockDoc?.(projects);
      if (!flock) throw new Error('Expected persisted project flock');
      await store.storageAdapter.save({
        type: 'flock-doc-snapshot',
        flockDocId: projects,
        snapshot: flock.exportFile(),
      });
    } finally {
      store.sqliteStore.close();
    }

    // Advance Rust concurrently with a second turn so the merge must run against Node's snapshot.
    const host2 = await ensureEngineHost({ addon, dataDir, takeover: false });
    try {
      const { client } = host2;
      const exported = await client.exportLoroRaw(workspaceId, { kind: 'loro_doc', id: session });
      const doc = new LoroDoc();
      try {
        doc.import(exported.bytes);
        const before = doc.oplogVersion();
        createHistoryWriter(doc).append({
          id: 'rust-turn-2',
          role: 'user',
          timestamp: '2026-01-01T00:00:02Z',
          items: [{ type: 'text', text: 'second message' }],
          fileDiff: [],
        } as SessionHistory);
        doc.commit();
        await commitDocUpdates(client, workspaceId, session, [
          doc.export({ mode: 'update', from: before }),
        ]);
      } finally {
        doc.free();
      }
    } finally {
      await host2.close();
    }

    expect(await handoffRustLocalWorkspace(owner, merge)).toBe(true);
    expect(await handoffRustLocalWorkspace(owner, merge)).toBe(false);

    const reopened = await open(workspace, identity.userId);
    try {
      const { repo } = reopened.manager;
      expect((await repo.getDocMeta(session))?.meta).toMatchObject({
        title: 'Rust',
        subtitle: 'Node',
      });
      const { flock } = await repo.openFlockDoc(projects);
      expect(flock.get(['localProject', 'rust'])).toEqual({ name: 'Rust project' });
      expect(flock.get(['localProject', 'node'])).toEqual({ name: 'Node project' });
      const doc = await repo.openDetachedDoc(session);
      try {
        expect(doc.getList('mq').toJSON()).toEqual([]);
        expect(doc.getMap('humanInputReceipts').get('q-consumed')).toEqual({
          userId: identity.userId,
        });
        const historyIds = (doc.getList('history').toJSON() as Array<{ id: string }>).map(
          (entry) => entry.id
        );
        expect(historyIds).toHaveLength(3);
        expect(historyIds[0]).toBe('rust-turn-1');
        expect(new Set(historyIds)).toEqual(
          new Set(['rust-turn-1', 'node-reply-1', 'rust-turn-2'])
        );
      } finally {
        doc.free();
      }
    } finally {
      await reopened.close();
    }
  });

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

  it.each([false, true])(
    'opens the legacy cloud replica across restarts with unusable native storage (encrypted=%s)',
    async (encrypted) => {
      process.env.LODY_PLATFORM = 'cloud';
      startWithSwitch(false);
      const ws = 'ws-direct-rollback' as WorkspaceId;
      const session = getSessionRoomId('rollback' as SessionId);
      const dir = encrypted
        ? path.join(tempDir, 'encrypted')
        : path.dirname(getLoroRepoSqliteDbPath(ws));
      const marker = path.join(dir, 'native-meta-published');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(marker, ws);
      // A file where the host needs a directory makes native startup impossible.
      const dataDir = nativeRepoDataDir('cloud');
      await fs.mkdir(path.dirname(dataDir), { recursive: true });
      await fs.writeFile(dataDir, 'preserve');

      for (const first of [true, false]) {
        const manager = await LoroDocumentManager.create(ws, 'user', logger(), {
          attachRemoteOnCreate: false,
          ...(encrypted
            ? {
                encryptedWorkspace: {
                  repositoryDirectory: dir,
                  bucketId: () => 'encrypted',
                  close: async () => {},
                } as never,
              }
            : {}),
        });
        try {
          expect(manager.repo.metadataMode).toBe('legacy');
          expect(manager.hasNativeRoostHistory()).toBe(false);
          if (first) {
            await manager.repo.upsertDocMeta(session, { title: 'legacy edit' });
            await manager.repo.persistMetaNow();
          } else {
            expect((await manager.repo.getDocMeta(session))?.meta.title).toBe('legacy edit');
          }
          expect(await fs.readFile(marker, 'utf8')).toBe(ws);
          expect(await fs.readFile(dataDir, 'utf8')).toBe('preserve');
        } finally {
          await manager.cleanUp({ fast: false, preserveSessionStatus: true });
        }
      }
    }
  );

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
      getCodeCollabFileIndexFlockDocId(wsId, 'collab-session' as SessionId),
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
    const todayPage = getTodayDocId(identity.userId, '2026-12-05' as TodayDate);
    const todayLines = async (manager: LoroDocumentManager) =>
      openTodayOutline((await manager.repo.openPersistedDoc(todayPage)).doc)
        .getAllNodes()
        .map((node) => node.text);
    const addTodayLine = async (manager: LoroDocumentManager, line: string) => {
      const { doc } = await manager.repo.openPersistedDoc(todayPage);
      const outline = openTodayOutline(doc);
      const last = outline.getAllNodes().at(-1);
      if (!last) outline.insertFirst(line);
      else {
        outline.split(last.id, last.text.length);
        outline.getText(outline.getAllNodes().at(-1)!.id)!.insert(0, line);
        doc.commit();
      }
      await manager.repo.persistDocNow(todayPage, doc);
    };
    await addTodayLine(legacy.manager, 'legacy-line');
    await legacy.manager.repo.deleteDoc(getSessionRoomId(removed));
    await legacy.close();

    startWithSwitch(true);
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
      expect(await todayLines(daemon.manager)).toEqual(['legacy-line']);
      await addTodayLine(daemon.manager, 'native-line');
      const fileIndexId = ownedIds.at(-1)!;
      expect(await daemon.manager.repo.getDocMeta(fileIndexId)).toBeUndefined();
      const registered = (await daemon.manager.repo.listFlockDoc()).find(
        (row) => row.flockDocId === fileIndexId
      );
      expect(registered?.expiresAtMs).toBeGreaterThan(Date.now());
      const created = (await daemon.manager.repo.openFlockDoc(newMachineId)).flock;
      created.put(['machine'], 'new');
      await daemon.manager.repo.persistFlockDocNow(newMachineId, created);
    } finally {
      await daemon.close();
    }
    const shortcutLedger = {
      kind: 'flock' as const,
      id: `shortcut-local:${encodeURIComponent(wsId)}:${encodeURIComponent(identity.userId)}`,
    };
    const shortcutBody = { kind: 'loro_doc' as const, id: `${wsId}:shortcut:sc-1` };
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
      const ledgerRows = new Flock('desktop');
      ledgerRows.put(['shortcut', 'sc-1'], 'unpublished');
      await connection.client.createRoom(wsId, shortcutLedger, 'plaintext');
      await commitFlockPayloads(connection.client, wsId, shortcutLedger.id, [
        new TextEncoder().encode(JSON.stringify(ledgerRows.exportJson())),
      ]);
      const body = new LoroDoc();
      body.getMap('revisions').set('rev-1', { parents: [] });
      body.commit();
      await createDocRoom(connection.client, wsId, shortcutBody.id);
      await commitDocUpdates(connection.client, wsId, shortcutBody.id, [
        body.export({ mode: 'update' }),
      ]);
      for (const room of [shortcutLedger, shortcutBody])
        await recordNativeShortcutRoom(connection.client, wsId, room);
    } finally {
      await restarted.close();
    }

    startWithSwitch(false);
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
      expect(await todayLines(legacyAgain.manager)).toEqual(['legacy-line', 'native-line']);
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
      const handoff = await readNativeShortcutHandoff(
        nativeShortcutHandoffDir('local'),
        wsId,
        identity.userId
      );
      const ledgerFile = handoff?.flocks.find((room) => room.id === shortcutLedger.id)?.file;
      expect(ledgerFile && Flock.fromFile(ledgerFile).get(['shortcut', 'sc-1'])).toBe(
        'unpublished'
      );
      expect(handoff?.docs.map((doc) => doc.id)).toEqual([shortcutBody.id]);
      expect(await legacyAgain.manager.repo.getDocMeta(shortcutBody.id)).toBeUndefined();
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

    startWithSwitch(true);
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

    startWithSwitch(true);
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

  it('an encrypted workspace upgrade keeps local sessions, uploads what the legacy client never sent, and recovers every write on explicit write-back', async () => {
    process.env.LODY_PLATFORM = 'cloud';
    const ws = 'ws-e2ee-upgrade';
    const bucketId = 'lody-e2ee-upgrade';
    const sessionDoc = getSessionRoomId('legacy-session' as SessionId);
    const dataDir = nativeRepoDataDir('cloud');
    const streamsDir = await fs.mkdtemp(path.join(tempDir, 'streams-'));
    const streams = await startDevServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(streamsDir, 'riverrun.sqlite'),
      protocol: 'http1',
    });
    await fetch(`${streams.baseUrl}/ds/${bucketId}`, { method: 'PUT' });
    const storeDir = await fs.mkdtemp(path.join(tempDir, 'replica-'));
    /** Each phase opens the replica as its process would; destroying a repo closes its store. */
    const openStore = () => createCliSqliteRepoStore(ws as WorkspaceId, undefined, storeDir);
    const legacyRepo = (store: CliSqliteRepoStore) =>
      LoroRepo.create<JsonObject>({
        storageAdapter: store.storageAdapter,
        metaDebounceCommitMs: 0,
      });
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
    const turnsOf = (history: unknown) =>
      ((history ?? []) as { id: string }[]).map((turn) => turn.id);
    const turns = async (repo: LoroRepo<JsonObject>) =>
      turnsOf((await repo.openDetachedDoc(sessionDoc)).getList('history').toJSON());
    const genesis = new Uint8Array(32).fill(0x42);
    const seeds = { daemon: new Uint8Array(32).fill(0x11), other: new Uint8Array(32).fill(0x22) };
    const publicKey = (seed: Uint8Array) =>
      new Uint8Array(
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
    const network = { online: false };
    const attach = (client: RepoClient, deviceDir: string, writer: string, seed: Uint8Array) => {
      let wipe = false;
      return attachNativeEncryptedWorkspace({
        client,
        workspaceId: ws,
        genesisHash: Buffer.from(genesis).toString('hex'),
        writer,
        contentToken: async () => {
          if (!network.online) throw new Error('synthetic_offline');
          return { token: 'token', bucketId, gatewayBaseUrl: streams.baseUrl, expiresIn: 480 };
        },
        syncKeyring: async () => {
          await client.keyringConfigure(ws, genesis);
          await client.keyringAdmit(ws, [publicKey(seeds.daemon), publicKey(seeds.other)]);
          await client.keyringInstallEpoch(ws, 0, new Uint8Array(32).fill(0x07));
          await client.keyringSetSigner(ws, writer, seed);
          await client.keyringSetSealEpoch(ws, 0);
          return { mayWrite: true };
        },
        pendingWipe: {
          read: async () => wipe,
          write: async () => void (wipe = true),
          clear: async () => void (wipe = false),
        },
        identities: nativeLocalIdentities(deviceDir, ws),
        scheduleRetry: () => () => {},
      });
    };
    const launcher = () => ({ command: process.execPath, args: [hostScript] });

    try {
      const released = await legacyRepo(await openStore());
      await released.upsertDocMeta(sessionDoc, { title: 'legacy' });
      await appendTurn(released, 'legacy-turn');
      await released.flush();
      await released.destroy();

      for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE'])
        process.env[name] = '1';
      const { client } = await connectNativeRepo({ launcher, dataDir });
      let daemon: Awaited<ReturnType<typeof attach>> | undefined;
      const nativeStore = await openStore();
      const native = await openNativeWorkspaceMeta(
        ws,
        nativeStore.storageAdapter,
        nativeStore.dbPath,
        logger(),
        {
          attachNativeEngine: async () => {
            daemon = await attach(client, dataDir, 'machine-daemon', seeds.daemon);
          },
          confirmed: cliLegacyConfirmedVersions(nativeStore, () => bucketId),
        }
      );
      const onNative = await LoroRepo.createWithExternalMetadata<JsonObject>(
        {
          storageAdapter: nativeStore.storageAdapter,
          externalFlockDocs: native.flockDocs,
          externalDocs: native.docs,
        },
        native.meta
      );
      try {
        expect((await onNative.getDocMeta(sessionDoc))?.meta.title).toBe('legacy');
        expect(await turns(onNative)).toEqual(['legacy-turn']);
        await appendTurn(onNative, 'native-turn');

        network.online = true;
        await daemon!.refresh();
        await vi.waitFor(
          async () =>
            expect(
              (await client.getRemoteStatus(ws, NATIVE_CONTENT_REMOTE_ID)).reduce(
                (total, status) => total + status.pendingOutbox,
                0
              )
            ).toBe(0),
          { timeout: 30_000, interval: 200 }
        );
        const otherDir = await fs.mkdtemp(path.join(tempDir, 'other-device-'));
        const other = await connectNativeRepo({ launcher, dataDir: otherDir });
        const otherHandle = await attach(other.client, otherDir, 'device-other', seeds.other);
        try {
          const room = { kind: 'loro_doc' as const, id: sessionDoc };
          await other.client.createRoom(ws, META_ROOM, 'encrypted');
          await other.client.createRoom(ws, room, 'encrypted');
          await other.client.syncRooms(ws, [META_ROOM, room], NATIVE_CONTENT_REMOTE_ID);
          const otherMeta = createNativeWorkspaceMeta(other.client, ws, (r) => new Error(r));
          try {
            expect((await otherMeta.readDoc(sessionDoc))?.meta).toMatchObject({ title: 'legacy' });
          } finally {
            await otherMeta.close();
          }
          const body = (await other.client.readDoc(ws, room)).value as { history?: unknown };
          expect(turnsOf(body.history)).toEqual(['legacy-turn', 'native-turn']);
        } finally {
          otherHandle.close();
          await other.close();
          const pid = JSON.parse(await fs.readFile(path.join(otherDir, 'engine.json'), 'utf8'))
            .pid as number;
          await stopHost(pid);
        }
      } finally {
        await onNative.destroy();
        await native.meta.close();
        daemon?.close();
      }

      for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE'])
        process.env[name] = '0';
      expect(usesNativeWorkspaceMeta(true)).toBe(false);
      const backStore = await openStore();
      const back = await legacyRepo(backStore);
      try {
        await writeBackNativeWorkspaceMeta(
          ws,
          back,
          backStore.storageAdapter,
          backStore.dbPath,
          logger(),
          true
        );
        expect((await back.getDocMeta(sessionDoc))?.meta.title).toBe('legacy');
        expect(await turns(back)).toEqual(['legacy-turn', 'native-turn']);
      } finally {
        await back.destroy();
      }
    } finally {
      await streams.close();
    }
  }, 90_000);

  it('a turn a desktop wrote on a first native start offline is recoverable by explicit write-back before it ever uploaded', async () => {
    process.env.LODY_PLATFORM = 'cloud';
    const ws = 'ws-e2ee-first-offline';
    const sessionDoc = getSessionRoomId('first-offline' as SessionId);
    const dataDir = nativeRepoDataDir('cloud');
    const storeDir = await fs.mkdtemp(path.join(tempDir, 'replica-'));
    const openStore = () => createCliSqliteRepoStore(ws as WorkspaceId, undefined, storeDir);
    const turn = (id: string) =>
      ({
        id,
        role: 'user',
        timestamp: '2026-01-01T00:00:00Z',
        items: [{ type: 'text', text: id }],
        fileDiff: [],
      }) as SessionHistory;
    const turnsIn = async (repo: LoroRepo<JsonObject>) =>
      (
        (await repo.openDetachedDoc(sessionDoc)).getList('history').toJSON() as { id: string }[]
      ).map((each) => each.id);

    const released = await LoroRepo.create<JsonObject>({
      storageAdapter: (await openStore()).storageAdapter,
      metaDebounceCommitMs: 0,
    });
    await released.upsertDocMeta(sessionDoc, { title: 'known' });
    const { doc: legacyDoc } = await released.openPersistedDoc(sessionDoc);
    createHistoryWriter(legacyDoc).append(turn('legacy-turn'));
    await released.persistDocNow(sessionDoc, legacyDoc);
    await released.flush();
    await released.destroy();

    for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE']) process.env[name] = '1';
    const { client } = await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
      dataDir,
    });
    const seed = new Uint8Array(32).fill(0x33);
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
    let wipe = false;
    const desktop = await attachNativeEncryptedWorkspace({
      client,
      workspaceId: ws,
      genesisHash: '42'.repeat(32),
      writer: 'personal:desktop',
      contentToken: async () => {
        throw new Error('synthetic_offline');
      },
      syncKeyring: async () => {
        await client.keyringConfigure(ws, new Uint8Array(32).fill(0x42));
        await client.keyringAdmit(ws, [signer]);
        await client.keyringInstallEpoch(ws, 0, new Uint8Array(32).fill(0x07));
        await client.keyringSetSigner(ws, 'personal:desktop', seed);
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
    try {
      const nativeDoc = new LoroDoc();
      nativeDoc.import(legacyDoc.export({ mode: 'snapshot' }));
      createHistoryWriter(nativeDoc).append(turn('offline-turn'));
      await createDocRoom(client, ws, sessionDoc);
      await commitDocUpdates(client, ws, sessionDoc, [nativeDoc.export({ mode: 'update' })]);
    } finally {
      desktop.close();
    }

    for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE']) process.env[name] = '0';
    const backStore = await openStore();
    const back = await LoroRepo.create<JsonObject>({
      storageAdapter: backStore.storageAdapter,
      metaDebounceCommitMs: 0,
    });
    try {
      await writeBackNativeWorkspaceMeta(
        ws,
        back,
        backStore.storageAdapter,
        backStore.dbPath,
        logger(),
        true
      );
      expect(await turnsIn(back)).toEqual(['legacy-turn', 'offline-turn']);
    } finally {
      await back.destroy();
    }
  }, 60_000);

  it('with keys unavailable a first migration waits for a later start, and a migrated workspace still opens on the engine', async () => {
    process.env.LODY_PLATFORM = 'cloud';
    for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE']) process.env[name] = '1';
    const ws = 'ws-e2ee-keys-later';
    const sessionDoc = getSessionRoomId('keys-later' as SessionId);
    const dataDir = nativeRepoDataDir('cloud');
    const storeDir = await fs.mkdtemp(path.join(tempDir, 'replica-'));
    const openStore = () => createCliSqliteRepoStore(ws as WorkspaceId, undefined, storeDir);
    const released = await LoroRepo.create<JsonObject>({
      storageAdapter: (await openStore()).storageAdapter,
      metaDebounceCommitMs: 0,
    });
    await released.upsertDocMeta(sessionDoc, { title: 'still listed' });
    await released.flush();
    await released.destroy();

    const { client } = await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
      dataDir,
    });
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
    const start = async (keysAvailable: boolean) => {
      const store = await openStore();
      let handle: { close(): void } | undefined;
      let wipe = false;
      const native = await openNativeWorkspaceMeta(
        ws,
        store.storageAdapter,
        store.dbPath,
        logger(),
        {
          attachNativeEngine: async () => {
            handle = await attachNativeEncryptedWorkspace({
              client,
              workspaceId: ws,
              genesisHash: '42'.repeat(32),
              writer: 'machine-daemon',
              contentToken: async () => {
                throw new Error('synthetic_offline');
              },
              syncKeyring: async () => {
                if (!keysAvailable) throw new Error('e2ee_account_unavailable');
                await client.keyringConfigure(ws, new Uint8Array(32).fill(0x42));
                await client.keyringAdmit(ws, [signer]);
                await client.keyringInstallEpoch(ws, 0, new Uint8Array(32).fill(0x07));
                await client.keyringSetSigner(ws, 'machine-daemon', seed);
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
          confirmed: cliLegacyConfirmedVersions(store, () => 'lody-e2ee-test'),
        }
      ).catch((error: unknown) => {
        handle?.close();
        throw error;
      });
      const repo = await LoroRepo.createWithExternalMetadata<JsonObject>(
        {
          storageAdapter: store.storageAdapter,
          externalFlockDocs: native.flockDocs,
          externalDocs: native.docs,
        },
        native.meta
      );
      try {
        return (await repo.getDocMeta(sessionDoc))?.meta.title;
      } finally {
        await repo.destroy();
        await native.meta.close();
        handle?.close();
      }
    };
    await expect(start(false)).rejects.toThrow(NativeMigrationDeferredError);
    expect(await isLegacyRoomPublished(client, ws, META_ROOM, 'cli-sqlite')).toBe(false);
    expect(await start(true)).toBe('still listed');
    expect(await start(false)).toBe('still listed');
  }, 60_000);

  it('an encrypted upgrade queues only what the legacy remote never confirmed', async () => {
    process.env.LODY_PLATFORM = 'cloud';
    for (const name of ['LODY_NATIVE_WORKSPACE_META', 'LODY_NATIVE_E2EE']) process.env[name] = '1';
    const bucketId = 'lody-e2ee-test';
    const sessionDoc = getSessionRoomId('confirmed-session' as SessionId);
    const dataDir = nativeRepoDataDir('cloud');
    /** `live`: the content bucket the daemon knows at each lookup (none before its first token). */
    const pendingFor = async (
      ws: string,
      confirmed: boolean,
      live: () => string | undefined = () => bucketId
    ) => {
      const storeDir = await fs.mkdtemp(path.join(tempDir, 'replica-'));
      const open = () => createCliSqliteRepoStore(ws as WorkspaceId, undefined, storeDir);
      const released = await LoroRepo.create<JsonObject>({
        storageAdapter: (await open()).storageAdapter,
        metaDebounceCommitMs: 0,
      });
      await released.upsertDocMeta(sessionDoc, { title: 'synced' });
      const { doc } = await released.openPersistedDoc(sessionDoc);
      doc.getMap('session').set('note', 'synced');
      await released.persistDocNow(sessionDoc, doc);
      await released.flush();
      const docVersion = Object.fromEntries(doc.oplogVersion().toJSON());
      await released.destroy();

      const store = await open();
      if (confirmed) {
        const gateway = 'https://gateway.example';
        await store.sharedDocumentRemoteCursorStore.save({
          streamUrl: createLoroStreamUrl({
            bucketId,
            baseUrl: gateway,
            streamId: `${ws}:s:confirmed-session`,
          }),
          nextOffset: '1',
          serverLowerBoundVersion: docVersion,
          updatedAtMs: 1,
        });
        const meta = await store.storageAdapter.loadMetaReplica!();
        await meta.checkpointStore.save({
          streamUrl: createLoroStreamUrl({ bucketId, baseUrl: gateway, streamId: `${ws}:meta` }),
          nextOffset: '1',
          serverLowerBoundVersion: meta.flock.version() as unknown as Record<string, number>,
          updatedAtMs: 1,
        });
      }

      const { client } = await connectNativeRepo({
        launcher: () => ({ command: process.execPath, args: [hostScript] }),
        dataDir,
      });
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
      let handle: { close(): void } | undefined;
      const native = await openNativeWorkspaceMeta(
        ws,
        store.storageAdapter,
        store.dbPath,
        logger(),
        {
          attachNativeEngine: async () => {
            let wipe = false;
            handle = await attachNativeEncryptedWorkspace({
              client,
              workspaceId: ws,
              genesisHash: '42'.repeat(32),
              writer: 'machine-daemon',
              contentToken: async () => ({
                token: 'token',
                bucketId,
                gatewayBaseUrl: 'http://127.0.0.1:9',
                expiresIn: 480,
              }),
              syncKeyring: async () => {
                await client.keyringConfigure(ws, new Uint8Array(32).fill(0x42));
                await client.keyringAdmit(ws, [signer]);
                await client.keyringInstallEpoch(ws, 0, new Uint8Array(32).fill(0x07));
                await client.keyringSetSigner(ws, 'machine-daemon', seed);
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
          confirmed: cliLegacyConfirmedVersions(store, live),
        }
      );
      const repo = await LoroRepo.createWithExternalMetadata<JsonObject>(
        {
          storageAdapter: store.storageAdapter,
          externalFlockDocs: native.flockDocs,
          externalDocs: native.docs,
        },
        native.meta
      );
      try {
        expect((await repo.getDocMeta(sessionDoc))?.meta.title).toBe('synced');
        await repo.openDetachedDoc(sessionDoc);
        return (await client.getRemoteStatus(ws, NATIVE_CONTENT_REMOTE_ID)).reduce(
          (total, status) => total + status.pendingOutbox,
          0
        );
      } finally {
        await repo.destroy();
        await native.meta.close();
        handle?.close();
      }
    };
    expect(await pendingFor('ws-e2ee-confirmed', true)).toBe(0);
    expect(await pendingFor('ws-e2ee-unconfirmed', false)).toBeGreaterThan(0);

    expect(await pendingFor('ws-e2ee-bucket-later', true, () => undefined)).toBe(0);
    let attached = false;
    let known: string | undefined;
    const ws = 'ws-e2ee-never-synced';
    const store = await createCliSqliteRepoStore(
      ws as WorkspaceId,
      undefined,
      await fs.mkdtemp(path.join(tempDir, 'deferred-'))
    );
    await expect(
      openNativeWorkspaceMeta(ws, store.storageAdapter, store.dbPath, logger(), {
        attachNativeEngine: async () => void (attached = true),
        confirmed: cliLegacyConfirmedVersions(store, () => known),
      })
    ).rejects.toThrow(LegacyConfirmationUnavailableError);
    expect(attached).toBe(false);
    known = bucketId;
    expect(await pendingFor(ws, false, () => known)).toBeGreaterThan(0);
  }, 60_000);

  it('plaintext cloud workspace: switch semantics, unconfirmed migration, and explicit write-back', async () => {
    delete process.env.LODY_PLATFORM;
    delete process.env.LODY_NATIVE_E2EE;
    process.env.LODY_NATIVE_WORKSPACE_META = '0';
    const ws = 'ws-cloud-plaintext-daemon' as WorkspaceId;
    expect(usesNativeWorkspaceMeta(false)).toBe(false);
    expect(usesNativeWorkspaceMeta(true)).toBe(false);

    // LODY_NATIVE_WORKSPACE_META=1 enables plaintext cloud without enabling E2EE
    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    expect(usesNativeWorkspaceMeta(false)).toBe(true);
    expect(usesNativeWorkspaceMeta(true)).toBe(false);

    await connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
      dataDir: nativeRepoDataDir('cloud'),
    });

    const server = await startDevServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(tempDir, 'cloud-riverrun.sqlite'),
      protocol: 'http1',
    });
    try {
      const storeDir = await fs.mkdtemp(path.join(tempDir, 'cloud-plain-'));
      const store = await createCliSqliteRepoStore(ws, undefined, storeDir);
      const sessionDoc = getSessionRoomId('cloud-s1' as SessionId);
      const legacyRepo = await LoroRepo.create<JsonObject>({
        storageAdapter: store.storageAdapter,
        metaDebounceCommitMs: 0,
        metaPersistDebounceMs: 0,
      });
      await legacyRepo.upsertDocMeta(sessionDoc, { title: 'Offline Before Native' });
      await legacyRepo.persistMetaNow();
      const handle = await legacyRepo.openPersistedDoc(sessionDoc);
      handle.doc.getMap('session').set('title', 'Offline Before Native');
      handle.doc.commit();
      await legacyRepo.flush();
      await legacyRepo.destroy();

      const nativeStore = await createCliSqliteRepoStore(ws, undefined, storeDir);
      let cloudHandle: Awaited<ReturnType<typeof attachNativeCloudWorkspace>> | undefined;
      let attachedClient: RepoClient | undefined;
      const native = await openNativeWorkspaceMeta(
        ws,
        nativeStore.storageAdapter,
        nativeStore.dbPath,
        logger(),
        {
          kind: 'cloud',
          attachNativeEngine: async (client) => {
            attachedClient = client;
            cloudHandle = await attachNativeCloudWorkspace({
              client,
              workspaceId: ws,
              streamsToken: async () => ({
                token: 'plaintext-token',
                expiresIn: 300,
                gatewayBaseUrl: `http://127.0.0.1:${server.port}`,
              }),
            });
          },
          confirmed: cliLegacyConfirmedVersions(nativeStore, () => 'lody'),
        }
      );
      const nativeRepo = await LoroRepo.createWithExternalMetadata<JsonObject>(
        {
          storageAdapter: nativeStore.storageAdapter,
          externalFlockDocs: native.flockDocs,
          externalDocs: native.docs,
        },
        native.meta
      );
      try {
        expect((await nativeRepo.getDocMeta(sessionDoc))?.meta.title).toBe('Offline Before Native');
        await nativeRepo.upsertDocMeta(sessionDoc, { title: 'Written In Native' });
        const docHandle = await nativeRepo.openPersistedDoc(sessionDoc);
        docHandle.doc.getMap('session').set('note', 'native-only-edit');
        docHandle.doc.commit();
        await nativeRepo.flush();
        await attachedClient!.syncNamespace(ws, NATIVE_CLOUD_REMOTE_ID);
      } finally {
        await nativeRepo.destroy();
        await native.meta.close();
        cloudHandle?.close();
      }

      process.env.LODY_NATIVE_WORKSPACE_META = '0';
      expect(usesNativeWorkspaceMeta(false)).toBe(false);
      const backStore = await createCliSqliteRepoStore(ws, undefined, storeDir);
      const backRepo = await LoroRepo.create<JsonObject>({
        storageAdapter: backStore.storageAdapter,
        metaDebounceCommitMs: 0,
        metaPersistDebounceMs: 0,
      });
      try {
        await writeBackNativeWorkspaceMeta(
          ws,
          backRepo,
          backStore.storageAdapter,
          backStore.dbPath,
          logger(),
          false
        );
        expect((await backRepo.getDocMeta(sessionDoc))?.meta.title).toBe('Written In Native');
        const restored = await backStore.storageAdapter.loadDoc(sessionDoc);
        expect(restored?.toJSON()).toMatchObject({
          session: { title: 'Offline Before Native', note: 'native-only-edit' },
        });
      } finally {
        await backRepo.destroy();
      }
    } finally {
      await server.close();
    }
  }, 60_000);

  it('migrates legacy Roost streams on openNativeWorkspaceMeta, writes them back on writeBackNativeWorkspaceMeta, and fails closed on transient nativeSupportsRoost IPC errors before writing/clearing markers', async () => {
    const { workspace } = await setupWorkspace();
    const ws = workspace.id as WorkspaceId;
    const sessionId = 'session-roost-meta-roundtrip' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(ws, sessionId);
    const roostDbPath = defaultRoostDatabasePath();
    const seed = new Uint8Array(32).fill(0x55);
    await loadRoostOwnerLegacy(roostDbPath, seed);

    // 1. Seed a legacy Roost stream before enabling native mode.
    const legacyRoost = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacyRoost.ready;
    let legacyTurnId!: Uint8Array;
    try {
      const created = await legacyRoost
        .stream(streamId)
        .create([], JSON.stringify({ phase: 'legacy-before-native' }));
      legacyTurnId = created.updates[0]!.turnId;
      await legacyRoost.stream(streamId).seal(legacyTurnId, 1n);
    } finally {
      await legacyRoost.close();
    }

    // Pre-open the process-wide native repo connection with a controllable real test host fixture.
    const dataDir = nativeRepoDataDir('local');
    let hostBlocked = false;
    const sharedConn = await connectNativeRepo({
      dataDir,
      launcher: () =>
        hostBlocked
          ? { command: process.execPath, args: ['-e', 'process.exit(1)'] }
          : { command: process.execPath, args: [hostScript] },
    });

    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    const store = await createCliSqliteRepoStore(ws);
    const opened = await openNativeWorkspaceMeta(ws, store.storageAdapter, store.dbPath, logger());
    expect(opened.roost).toBeDefined();
    expect(await fs.readFile(markerPath(ws), 'utf8')).toBe(ws);

    // Verify legacy Roost turn migrated into the native engine and write a second turn natively.
    const nativeAdapter = new RepoRoostNativeClient(
      opened.roost!.client,
      ws,
      nativeRoostOwnerFromLegacySeed(seed)
    );
    let nativeTurnId!: Uint8Array;
    try {
      expect((await nativeAdapter.stream(streamId).readTurnHeader(legacyTurnId)).kind).toBe(
        'found'
      );
      const createdNative = await nativeAdapter
        .stream(streamId)
        .create([], JSON.stringify({ phase: 'written-in-native' }));
      nativeTurnId = createdNative.updates[0]!.turnId;
      await nativeAdapter.stream(streamId).seal(nativeTurnId, 1n);
    } finally {
      await nativeAdapter.closeAsync();
      await opened.meta.close();
    }

    // 2. Transient IPC failure during writeBackNativeWorkspaceMeta (real host killed while blocked):
    //    writeBackNativeWorkspaceMeta MUST reject BEFORE clearing migration markers or deleting
    //    native-meta-published!
    const pid = (
      JSON.parse(await fs.readFile(path.join(dataDir, 'engine.json'), 'utf8')) as { pid: number }
    ).pid;
    hostBlocked = true;
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(sharedConn.client.connectionState).not.toBe('connected'), {
      timeout: 15_000,
    });

    process.env.LODY_NATIVE_WORKSPACE_META = '0';
    const failedBackStore = await createCliSqliteRepoStore(ws);
    const failedBackRepo = await LoroRepo.create<JsonObject>({
      storageAdapter: failedBackStore.storageAdapter,
      metaDebounceCommitMs: 0,
      metaPersistDebounceMs: 0,
    });
    try {
      await expect(
        writeBackNativeWorkspaceMeta(
          ws,
          failedBackRepo,
          failedBackStore.storageAdapter,
          failedBackStore.dbPath,
          logger(),
          false
        )
      ).rejects.toThrow();
    } finally {
      await failedBackRepo.destroy();
    }
    expect(await fs.readFile(markerPath(ws), 'utf8')).toBe(ws);

    // 3. Unblock real host, verify migration markers were NOT cleared by the failed write-back,
    //    then re-run writeBackNativeWorkspaceMeta -> writes nativeTurnId back to legacy SQLite
    //    and clears native-meta-published cleanly!
    hostBlocked = false;
    const recoveredConn = await connectNativeRepo({
      dataDir,
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });
    await vi.waitFor(() => expect(recoveredConn.client.connectionState).toBe('connected'), {
      timeout: 30_000,
    });
    expect(
      await isLegacyRoomPublished(
        recoveredConn.client,
        ws,
        { kind: 'roost_stream', id: streamId },
        'cli-sqlite'
      )
    ).toBe(true);

    const backStore = await createCliSqliteRepoStore(ws);
    const backRepo = await LoroRepo.create<JsonObject>({
      storageAdapter: backStore.storageAdapter,
      metaDebounceCommitMs: 0,
      metaPersistDebounceMs: 0,
    });
    try {
      await writeBackNativeWorkspaceMeta(
        ws,
        backRepo,
        backStore.storageAdapter,
        backStore.dbPath,
        logger(),
        false
      );
    } finally {
      await backRepo.destroy();
    }
    await expect(fs.stat(markerPath(ws))).rejects.toMatchObject({ code: 'ENOENT' });

    const verifyLegacy = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seed).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await verifyLegacy.ready;
    try {
      expect((await verifyLegacy.stream(streamId).readTurnHeader(legacyTurnId)).kind).toBe('found');
      expect((await verifyLegacy.stream(streamId).readTurnHeader(nativeTurnId)).kind).toBe('found');
    } finally {
      await verifyLegacy.close();
    }
  }, 60_000);

  it('preserves enqueueOutbox on plaintext cloud --offline migration so offline legacy Roost turns upload once online', async () => {
    const { workspace } = await setupWorkspace();
    const ws = workspace.id as WorkspaceId;
    const sessionId = 'session-roost-offline-cloud-mig' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(ws, sessionId);
    const roostDbPath = defaultRoostDatabasePath();
    const seedA = new Uint8Array(32).fill(0x58);
    const seedB = new Uint8Array(32).fill(0x59);
    await loadRoostOwnerLegacy(roostDbPath, seedA);

    // 1. Seed a legacy Roost turn while offline before enabling native mode.
    const legacyRoost = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seedA).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacyRoost.ready;
    let offlineTurnId!: Uint8Array;
    try {
      const created = await legacyRoost
        .stream(streamId)
        .create([], JSON.stringify({ phase: 'legacy-offline-cloud-turn' }));
      offlineTurnId = created.updates[0]!.turnId;
      await legacyRoost.stream(streamId).seal(offlineTurnId, 1n);
    } finally {
      await legacyRoost.close();
    }

    // 2. Start plaintext cloud workspace in `--offline` mode via `openNativeWorkspaceMeta`
    //    with `remote.kind === 'cloud'` and NO `attachNativeEngine` (0 network calls!).
    const dataDir = nativeRepoDataDir('local');
    await connectNativeRepo({
      dataDir,
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });
    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    const store = await createCliSqliteRepoStore(ws);
    const opened = await openNativeWorkspaceMeta(ws, store.storageAdapter, store.dbPath, logger(), {
      kind: 'cloud',
      confirmed: cliLegacyConfirmedVersions(store, () => LORO_STREAMS_BUCKET_ID),
    });
    expect(opened.roost).toBeDefined();

    // 3. Later come online against a real sqlite-riverrun server: the offline-migrated legacy turn
    //    MUST already be queued in `lrepo_roost_imported` and upload automatically to Peer B!
    const riverrunDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-offline-cloud-mig-rr-'));
    const server = await startDevServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(riverrunDir, 'riverrun.sqlite'),
      protocol: 'http1',
    });
    const peerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-offline-cloud-mig-peer-'));
    const peerConn = await connectNativeRepo({
      dataDir: peerDir,
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });
    try {
      const putRes = await fetch(`${server.baseUrl}/ds/${LORO_STREAMS_BUCKET_ID}`, {
        method: 'PUT',
      });
      expect(putRes.ok || putRes.status === 409).toBe(true);
      const tokenSource = async () => ({
        token: 'tok-offline-recover',
        expiresIn: 300,
        gatewayBaseUrl: server.baseUrl,
        bucketId: LORO_STREAMS_BUCKET_ID,
      });
      const cloudA = await attachNativeCloudWorkspace({
        client: opened.roost!.client,
        workspaceId: ws,
        streamsToken: tokenSource,
        webSocket: false,
      });
      const cloudB = await attachNativeCloudWorkspace({
        client: peerConn.client,
        workspaceId: ws,
        streamsToken: tokenSource,
        webSocket: false,
      });
      const adapterA = new RepoRoostNativeClient(
        opened.roost!.client,
        ws,
        nativeRoostOwnerFromLegacySeed(seedA),
        {
          expectsCloudSync: true,
        }
      );
      const adapterB = new RepoRoostNativeClient(
        peerConn.client as NativeRoostRepoClient,
        ws,
        nativeRoostOwnerFromLegacySeed(seedB),
        { expectsCloudSync: true }
      );
      try {
        expect(await adapterA.syncStream(streamId, { timeoutMs: 15_000 })).toBe(true);
        expect(await adapterB.syncStream(streamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(
          true
        );
        const readTurn = await adapterB.stream(streamId).readTurn(offlineTurnId);
        expect(readTurn.kind).toBe('found');
        if (readTurn.kind === 'found') {
          expect(readTurn.turn.contentJson).toContain('legacy-offline-cloud-turn');
        }
      } finally {
        await adapterA.closeAsync();
        await adapterB.closeAsync();
        cloudA.close();
        cloudB.close();
      }
    } finally {
      const peerPid = await fs
        .readFile(path.join(peerDir, 'engine.json'), 'utf8')
        .then((raw) => (JSON.parse(raw) as { pid: number }).pid)
        .catch(() => undefined);
      await peerConn.close().catch(() => undefined);
      if (peerPid) await stopHost(peerPid);
      await server.close();
      await opened.meta.close();
      await fs.rm(riverrunDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await fs.rm(peerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 60_000);

  it('migrates offline plaintext cloud Roost via LoroDocumentManager.create (streamsTokens=undefined) and lazily attaches native cloud on deferred attachRemoteStreamsTransport', async () => {
    const prevPlatform = process.env.LODY_PLATFORM;
    const prevWs = process.env.LODY_LORO_STREAMS_WS_ENABLED;
    const prevHttp = process.env.LODY_HTTP_TRANSPORT;
    process.env.LODY_PLATFORM = 'cloud';
    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    process.env.LODY_LORO_STREAMS_WS_ENABLED = '0';
    process.env.LODY_HTTP_TRANSPORT = 'default';

    const ws = 'ws-cloud-offline-then-deferred' as WorkspaceId;
    const sessionId = 'session-cloud-offline-deferred' as SessionId;
    const streamId = getLoroSessionHistoryStreamId(ws, sessionId);
    const roostDbPath = defaultRoostDatabasePath();
    const seedA = new Uint8Array(32).fill(0x5a);
    const seedB = new Uint8Array(32).fill(0x5b);
    await loadRoostOwnerLegacy(roostDbPath, seedA);

    const legacyRoost = new RoostNativeClient({
      dbPath: roostDbPath,
      owner: Identity.fromLegacySeed(seedA).owner(),
      allowedOwners: 'any',
      maxQueuedRequests: 32,
      maxQueuedBytes: 40 * 1024 * 1024,
    });
    await legacyRoost.ready;
    let offlineTurnId!: Uint8Array;
    try {
      const created = await legacyRoost
        .stream(streamId)
        .create([], JSON.stringify({ phase: 'cli-offline-command-runtime-turn' }));
      offlineTurnId = created.updates[0]!.turnId;
      await legacyRoost.stream(streamId).seal(offlineTurnId, 1n);
    } finally {
      await legacyRoost.close();
    }

    const cloudDataDir = nativeRepoDataDir('cloud');
    const sharedCloudConn = await connectNativeRepo({
      dataDir: cloudDataDir,
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });

    const riverrunDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-cloud-deferred-rr-'));
    const server = await startDevServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(riverrunDir, 'riverrun.sqlite'),
      protocol: 'http1',
    });
    const tokenServer = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/loro-streams/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: 'tok-deferred-cloud',
            expiresIn: 600,
            gatewayBaseUrl: server.baseUrl,
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    const tokenBaseUrl = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}`;

    const peerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-cloud-deferred-peer-'));
    const peerConn = await connectNativeRepo({
      dataDir: peerDir,
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
    });

    try {
      const putRes = await fetch(`${server.baseUrl}/ds/${LORO_STREAMS_BUCKET_ID}`, {
        method: 'PUT',
      });
      expect(putRes.ok || putRes.status === 409).toBe(true);

      // 1. Exact `command-runtime.ts --offline` call shape: LODY_PLATFORM=cloud, offline=true,
      //    streamsTokens=undefined! Must migrate with `isCloudSynced: true`, `enqueueOutbox: true`,
      //    and set REMOTE_UNCONFIGURED_KEY with ZERO network calls.
      const offlineMgr = await LoroDocumentManager.create(ws, 'user-cloud-offline', logger(), {
        offline: true,
        attachRemoteOnCreate: false,
        streamsTokens: undefined,
      });
      try {
        expect(offlineMgr.hasNativeRoostHistory()).toBe(true);
        const pendingWhileOffline = await nativeCloudPendingUpload(
          cloudDataDir,
          ws,
          async () => sharedCloudConn
        );
        expect(pendingWhileOffline).toBeGreaterThan(0);
      } finally {
        await offlineMgr.cleanUp({ fast: true, preserveSessionStatus: true });
      }

      // 2. Now open online with `attachRemoteOnCreate: false` + deferred
      //    `attachRemoteStreamsTransport()`: native cloud workspace MUST attach lazily,
      //    clear REMOTE_UNCONFIGURED_KEY, and upload the offline-migrated legacy turn!
      const streamsTokens = createCloudStreamsTokenPort({
        token: 'cli-auth-tok',
        authBaseUrl: tokenBaseUrl,
        authSiteUrl: tokenBaseUrl,
        logger: logger(),
      });
      const deferredMgr = await LoroDocumentManager.create(ws, 'user-cloud-offline', logger(), {
        offline: false,
        attachRemoteOnCreate: false,
        streamsTokens,
      });
      try {
        await deferredMgr.attachRemoteStreamsTransport();
        const adapterA = new RepoRoostNativeClient(
          sharedCloudConn.client as NativeRoostRepoClient,
          ws,
          nativeRoostOwnerFromLegacySeed(seedA),
          { expectsCloudSync: true }
        );
        const cloudB = await attachNativeCloudWorkspace({
          client: peerConn.client,
          workspaceId: ws,
          streamsToken: async () => ({
            token: 'tok-peer-b',
            expiresIn: 300,
            gatewayBaseUrl: server.baseUrl,
            bucketId: LORO_STREAMS_BUCKET_ID,
          }),
          webSocket: false,
        });
        const adapterB = new RepoRoostNativeClient(
          peerConn.client as NativeRoostRepoClient,
          ws,
          nativeRoostOwnerFromLegacySeed(seedB),
          { expectsCloudSync: true }
        );
        try {
          expect(await adapterA.syncStream(streamId, { timeoutMs: 15_000 })).toBe(true);
          expect(await adapterB.syncStream(streamId, { pullOnly: true, timeoutMs: 15_000 })).toBe(
            true
          );
          const readTurn = await adapterB.stream(streamId).readTurn(offlineTurnId);
          expect(readTurn.kind).toBe('found');
          if (readTurn.kind === 'found') {
            expect(readTurn.turn.contentJson).toContain('cli-offline-command-runtime-turn');
          }
          expect(
            await nativeCloudPendingUpload(cloudDataDir, ws, async () => sharedCloudConn)
          ).toBe(0);
        } finally {
          await adapterA.closeAsync();
          await adapterB.closeAsync();
          cloudB.close();
        }
      } finally {
        await deferredMgr.cleanUp({ fast: true, preserveSessionStatus: true });
      }
    } finally {
      const stopPid = async (pid: number | undefined) => {
        if (!pid) return;
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          return;
        }
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      const cloudPid = await fs
        .readFile(path.join(cloudDataDir, 'engine.json'), 'utf8')
        .then((raw) => (JSON.parse(raw) as { pid: number }).pid)
        .catch(() => undefined);
      await sharedCloudConn.close().catch(() => undefined);
      await stopPid(cloudPid);
      const peerPid = await fs
        .readFile(path.join(peerDir, 'engine.json'), 'utf8')
        .then((raw) => (JSON.parse(raw) as { pid: number }).pid)
        .catch(() => undefined);
      await peerConn.close().catch(() => undefined);
      await stopPid(peerPid);
      await new Promise<void>((resolve) => {
        tokenServer.close(() => resolve());
        tokenServer.closeAllConnections();
      });
      await server.close();
      await fs.rm(riverrunDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await fs.rm(peerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      if (prevPlatform === undefined) delete process.env.LODY_PLATFORM;
      else process.env.LODY_PLATFORM = prevPlatform;
      if (prevWs === undefined) delete process.env.LODY_LORO_STREAMS_WS_ENABLED;
      else process.env.LODY_LORO_STREAMS_WS_ENABLED = prevWs;
      if (prevHttp === undefined) delete process.env.LODY_HTTP_TRANSPORT;
      else process.env.LODY_HTTP_TRANSPORT = prevHttp;
    }
  }, 60_000);
});
