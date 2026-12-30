import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  getMachineFlockDocId,
  getMachineRoomId,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { getLoroRepoStorageBaseDir } from '@lody/shared/node/installation-profile';
import { getLocalWorkspaceCatalogPath } from '@lody/shared/node/local-workspace-catalog';
import { TerminationFailed } from '@lody/shared/node/process';
import { getLocalIdentityPath, LOCAL_WORKSPACE_SLUG } from '@/lib/cli-platform';
import type { Logger } from '@/utils/logger';
import {
  handoffRustLocalWorkspace,
  ownsRustLocalWorkspace,
  rustNamespaceFile,
  RustLocalHandoffTimeoutError,
  type RustLocalHandoffMergeContext,
} from './rust-local-handoff';
import { importRustLocalWorkspace } from './native-workspace-meta';

const ENV_KEYS = [
  'LODY_DATA_DIR',
  'LODY_PLATFORM',
  'LODY_NATIVE_WORKSPACE_META',
  'LODY_NATIVE_E2EE',
  'LODY_ROOST_DB_PATH',
] as const;

const WORKSPACE_ID = 'lw_0123456789abcdef0123456789abcdef' as WorkspaceId;
const USER_ID = 'local:fedcba9876543210fedcba9876543210';
const MACHINE_ID = 'local-machine' as MachineId;
const OWNER = { workspaceId: WORKSPACE_ID, userId: USER_ID, machineId: MACHINE_ID };

function makeLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const noop = () => {};
  const logger: Logger = {
    info: noop,
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    error: noop,
    success: noop,
    debug: noop,
    trace: noop,
    setLevel: noop,
    setDebug: noop,
    child: () => logger,
    close: async () => {},
  };
  return { logger, warnings };
}

function createNamespaceDb(
  file: string,
  options: {
    epoch?: number;
    tx?: number;
    includeMachineRoom?: boolean;
    encryptedRoom?: boolean;
    nullEncryptionRoom?: boolean;
  } = {}
): void {
  const db = new Database(file);
  try {
    db.exec(`
      CREATE TABLE v2_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE v2_rooms (
        room_kind INTEGER NOT NULL,
        room_id TEXT NOT NULL,
        head_tx_id INTEGER NOT NULL DEFAULT 0,
        encryption INTEGER
      );
    `);
    const putMeta = db.prepare('INSERT INTO v2_meta (k, v) VALUES (?, ?)');
    putMeta.run('schema_version', 1);
    putMeta.run('db_epoch', options.epoch ?? 1);
    putMeta.run('tx_id', options.tx ?? 5);
    const putRoom = db.prepare(
      'INSERT INTO v2_rooms (room_kind, room_id, head_tx_id, encryption) VALUES (?, ?, ?, ?)'
    );
    if (options.includeMachineRoom !== false) {
      putRoom.run(1, getMachineRoomId(MACHINE_ID), options.tx ?? 5, 0);
      putRoom.run(2, getMachineFlockDocId(WORKSPACE_ID, MACHINE_ID), options.tx ?? 5, 0);
    }
    if (options.encryptedRoom) putRoom.run(1, 'session-encrypted', options.tx ?? 5, 1);
    if (options.nullEncryptionRoom) putRoom.run(1, 'session-unknown', options.tx ?? 5, null);
  } finally {
    db.close();
  }
}

async function writeOwnerFiles(
  overrides: { catalog?: unknown; workspaceRow?: Record<string, unknown> } = {}
): Promise<void> {
  await writeFile(
    getLocalIdentityPath(),
    JSON.stringify({ userId: USER_ID, createdAt: '2026-01-01T00:00:00Z' })
  );
  await writeFile(
    getLocalWorkspaceCatalogPath('local'),
    JSON.stringify(
      overrides.catalog ?? {
        version: 1,
        identity: { userId: USER_ID },
        machine: { machineId: MACHINE_ID, machineName: 'host' },
        workspaces: [
          {
            workspaceId: WORKSPACE_ID,
            name: 'Lody',
            slug: LOCAL_WORKSPACE_SLUG,
            role: 'owner',
            state: 'active',
            cachedAt: 1,
            machine: { machineId: MACHINE_ID, cachedAt: 1 },
            ...overrides.workspaceRow,
          },
        ],
        sessions: [],
      }
    )
  );
}

describe('rust-local-handoff', () => {
  let savedEnv: Record<string, string | undefined>;
  let rootDir: string;
  let dataDir: string;
  let roostPath: string;
  let sourceFile: string;
  let repoBase: string;
  let repoDbPath: string;

  beforeEach(async () => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    rootDir = await mkdtemp(path.join(tmpdir(), 'lody-handoff-unit-'));
    dataDir = path.join(rootDir, 'data');
    roostPath = path.join(dataDir, 'roost-history.sqlite3');
    process.env.LODY_DATA_DIR = dataDir;
    process.env.LODY_PLATFORM = 'local';
    delete process.env.LODY_NATIVE_WORKSPACE_META;
    delete process.env.LODY_NATIVE_E2EE;
    process.env.LODY_ROOST_DB_PATH = roostPath;

    await mkdir(path.join(dataDir, 'loro', 'namespaces'), { recursive: true });
    await writeOwnerFiles();
    sourceFile = rustNamespaceFile(path.join(dataDir, 'loro'), WORKSPACE_ID);
    repoBase = getLoroRepoStorageBaseDir(WORKSPACE_ID, 'local');
    repoDbPath = path.join(repoBase, 'repo.sqlite3');
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      const prev = savedEnv[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    await rm(rootDir, { recursive: true, force: true });
  });

  async function persistLegacyRepo(): Promise<void> {
    await mkdir(repoBase, { recursive: true });
    await writeFile(repoDbPath, 'legacy-repo-bytes');
  }

  it('enforces owner, user, machine, platform, and default local workspace scoping', async () => {
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(true);

    process.env.LODY_NATIVE_E2EE = '1';
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(true);
    delete process.env.LODY_NATIVE_E2EE;

    process.env.LODY_PLATFORM = 'cloud';
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    process.env.LODY_PLATFORM = 'local';

    process.env.LODY_NATIVE_WORKSPACE_META = '1';
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    delete process.env.LODY_NATIVE_WORKSPACE_META;

    expect(
      await ownsRustLocalWorkspace({ ...OWNER, userId: 'local:00000000000000000000000000000000' })
    ).toBe(false);
    expect(await ownsRustLocalWorkspace({ ...OWNER, userId: 'user_cloud_123' })).toBe(false);
    expect(await ownsRustLocalWorkspace({ ...OWNER, machineId: 'other-machine' })).toBe(false);
    expect(await ownsRustLocalWorkspace({ ...OWNER, machineId: ' local-machine ' })).toBe(false);
    expect(await ownsRustLocalWorkspace({ ...OWNER, workspaceId: 'ws_cloud' })).toBe(false);

    const verifiedAt = '2026-01-01T00:00:00.000Z';
    await writeOwnerFiles({
      workspaceRow: { accessSnapshot: { ownerUserId: USER_ID, verifiedAt } },
    });
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(true);

    for (const workspaceRow of [
      { accessSnapshot: { ownerUserId: 'local:someone-else', verifiedAt } },
      { slug: 'custom' },
      { state: 'remote_missing' },
      { remoteMissingAt: 1 },
      { accessSnapshot: { ownerUserId: USER_ID } },
      { memberAccessSnapshots: [] },
      { role: 'member' },
      { contentMode: 'e2ee' },
      { genesisHash: 'a'.repeat(64) },
      { machine: { machineId: 'other', cachedAt: 1 } },
    ]) {
      await writeOwnerFiles({ workspaceRow });
      expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    }

    // Two active unmoved default candidates are ambiguous; a moved prior default is allowed.
    const otherDefaultId = 'lw_11111111111111111111111111111111';
    const twoDefaultsCatalog = {
      version: 1,
      identity: { userId: USER_ID },
      machine: { machineId: MACHINE_ID },
      workspaces: [
        { workspaceId: WORKSPACE_ID, slug: LOCAL_WORKSPACE_SLUG, role: 'owner', state: 'active' },
        { workspaceId: otherDefaultId, slug: LOCAL_WORKSPACE_SLUG, role: 'owner', state: 'active' },
      ],
    };
    await writeOwnerFiles({ catalog: twoDefaultsCatalog });
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);

    const movesDir = path.join(dataDir, 'workspace-moves');
    await mkdir(movesDir, { recursive: true });
    await writeFile(
      path.join(movesDir, `${otherDefaultId}.json`),
      JSON.stringify({ state: 'moved' })
    );
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(true);
    await writeFile(
      path.join(movesDir, `${otherDefaultId}.json`),
      JSON.stringify({ state: 'copying' })
    );
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await writeFile(path.join(movesDir, `${otherDefaultId}.json`), '{corrupt');
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await rm(path.join(movesDir, `${otherDefaultId}.json`));

    // Current workspace moved or with corrupt move file is rejected; .e2ee-invalid alone is allowed.
    await writeOwnerFiles();
    await writeFile(
      path.join(movesDir, `${WORKSPACE_ID}.json`),
      JSON.stringify({ state: 'moved' })
    );
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await writeFile(path.join(movesDir, `${WORKSPACE_ID}.json`), '{corrupt');
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await rm(path.join(movesDir, `${WORKSPACE_ID}.json`));

    const invalidMarker = `${getLocalWorkspaceCatalogPath('local')}.e2ee-invalid`;
    await writeFile(invalidMarker, '{}');
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(true);
    const binding = path.join(dataDir, 'e2ee', 'account', WORKSPACE_ID, 'binding.json');
    await mkdir(path.dirname(binding), { recursive: true });
    await writeFile(binding, '{}');
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await rm(binding);
    await rm(invalidMarker);

    await writeOwnerFiles({
      catalog: {
        version: 1,
        identity: { userId: USER_ID },
        machine: { machineId: MACHINE_ID },
        workspaces: [
          { workspaceId: WORKSPACE_ID, slug: LOCAL_WORKSPACE_SLUG, role: 'owner', state: 'active' },
          { workspaceId: WORKSPACE_ID, slug: 'dup', role: 'owner', state: 'active' },
        ],
      },
    });
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
  });

  it('fails closed without throwing on corrupt or symlinked owner, registry, and encrypted catalog files', async () => {
    const registryPath = path.join(dataDir, 'local-workspaces.json');
    const encryptedCatalogPath = `${getLocalWorkspaceCatalogPath('local')}.e2ee`;

    await writeFile(registryPath, '{not-json');
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await writeFile(
      registryPath,
      JSON.stringify({ version: 1, workspaces: [{ workspaceId: WORKSPACE_ID, closed: true }] })
    );
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await rm(registryPath);

    await writeFile(
      encryptedCatalogPath,
      JSON.stringify({ version: 1, workspaces: [{ workspaceId: WORKSPACE_ID }] })
    );
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await writeFile(encryptedCatalogPath, '{corrupt');
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
    await rm(encryptedCatalogPath);

    const realIdentity = path.join(rootDir, 'real-identity.json');
    await writeFile(realIdentity, JSON.stringify({ userId: USER_ID }));
    await rm(getLocalIdentityPath());
    await symlink(realIdentity, getLocalIdentityPath());
    expect(await ownsRustLocalWorkspace(OWNER)).toBe(false);
  });

  it('blocks encrypted rooms, missing machine rooms, native-published repos, and symlinked sidecars', async () => {
    let called = false;
    const merge = async () => {
      called = true;
    };

    createNamespaceDb(sourceFile, { encryptedRoom: true });
    await expect(handoffRustLocalWorkspace(OWNER, merge)).rejects.toThrow('encrypted rooms');
    expect(called).toBe(false);

    await rm(sourceFile);
    createNamespaceDb(sourceFile, { nullEncryptionRoom: true });
    await expect(handoffRustLocalWorkspace(OWNER, merge)).rejects.toThrow('encrypted rooms');
    expect(called).toBe(false);

    await rm(sourceFile);
    createNamespaceDb(sourceFile, { includeMachineRoom: false });
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(false);
    expect(called).toBe(false);

    await rm(sourceFile);
    createNamespaceDb(sourceFile);
    await mkdir(repoBase, { recursive: true });
    await writeFile(path.join(repoBase, 'native-meta-published'), WORKSPACE_ID);
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(false);
    expect(called).toBe(false);
    await rm(path.join(repoBase, 'native-meta-published'));

    const targetWal = path.join(rootDir, 'fake-wal');
    await writeFile(targetWal, 'wal');
    await symlink(targetWal, `${sourceFile}-wal`);
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(false);
    expect(called).toBe(false);
  });

  it('invalidates receipts when missing, corrupt, legacy, or when source/repo/roost/epoch/tx changes', async () => {
    createNamespaceDb(sourceFile, { epoch: 2, tx: 5 });
    const seenSince: number[] = [];
    const merge = async (snapshot: { since: number }) => {
      seenSince.push(snapshot.since);
      await persistLegacyRepo();
    };

    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(false);
    expect(seenSince).toEqual([0]);

    const marker = path.join(repoBase, 'rust-local-handoff.json');
    await writeFile(marker, '{corrupt');
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0]);

    const currentReceipt = JSON.parse(await readFile(marker, 'utf8')) as Record<string, unknown>;
    delete currentReceipt.sourceFile;
    await writeFile(marker, JSON.stringify(currentReceipt));
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0, 0]);

    const db = new Database(sourceFile);
    db.prepare("UPDATE v2_meta SET v = ? WHERE k = 'tx_id'").run(9);
    db.close();
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0, 0, 5]);

    const replacement = path.join(rootDir, 'replacement.sqlite3');
    createNamespaceDb(replacement, { epoch: 2, tx: 9 });
    await rm(sourceFile);
    await writeFile(sourceFile, await readFile(replacement));
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0, 0, 5, 0]);

    await writeFile(roostPath, 'roost-bytes');
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0, 0, 5, 0, 0]);

    await rm(repoDbPath);
    await persistLegacyRepo();
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0, 0, 5, 0, 0, 0]);

    const epochDb = new Database(sourceFile);
    epochDb.prepare("UPDATE v2_meta SET v = ? WHERE k = 'db_epoch'").run(3);
    epochDb.prepare("UPDATE v2_meta SET v = ? WHERE k = 'tx_id'").run(11);
    epochDb.close();
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0, 0, 5, 0, 0, 0, 0]);

    const rollbackDb = new Database(sourceFile);
    rollbackDb.prepare("UPDATE v2_meta SET v = ? WHERE k = 'tx_id'").run(4);
    rollbackDb.close();
    expect(await handoffRustLocalWorkspace(OWNER, merge)).toBe(true);
    expect(seenSince).toEqual([0, 0, 0, 5, 0, 0, 0, 0, 0]);
  });

  it('cleans up the snapshot in finally, preserves committed WAL frames, and skips receipt on source swap or failure', async () => {
    createNamespaceDb(sourceFile, { epoch: 1, tx: 2 });
    const walDb = new Database(sourceFile);
    walDb.pragma('journal_mode = WAL');
    walDb.prepare("UPDATE v2_meta SET v = ? WHERE k = 'tx_id'").run(7);
    walDb.close();
    const originalBytes = await readFile(sourceFile);
    let snapshotDir = '';
    let backedUpTx: number | undefined;
    let observedContext: RustLocalHandoffMergeContext | undefined;

    expect(
      await handoffRustLocalWorkspace(
        OWNER,
        async (snapshot, context) => {
          snapshotDir = snapshot.directory;
          observedContext = context;
          expect(await readFile(sourceFile)).toEqual(originalBytes);
          const snapDb = new Database(rustNamespaceFile(snapshot.directory, WORKSPACE_ID), {
            readonly: true,
            fileMustExist: true,
          });
          try {
            backedUpTx = (
              snapDb.prepare("SELECT v FROM v2_meta WHERE k = 'tx_id'").get() as { v: number }
            ).v;
          } finally {
            snapDb.close();
          }
          await persistLegacyRepo();
          const next = path.join(rootDir, 'next.sqlite3');
          createNamespaceDb(next, { epoch: 1, tx: 7 });
          await rm(sourceFile);
          await writeFile(sourceFile, await readFile(next));
        },
        { timeoutMs: 10_000 }
      )
    ).toBe(true);

    expect(backedUpTx).toBe(7);
    expect(observedContext?.remainingMs).toBeGreaterThan(0);
    expect(observedContext?.remainingMs).toBeLessThanOrEqual(10_000);
    await expect(lstat(snapshotDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(path.join(repoBase, 'rust-local-handoff.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const releaseError = new TerminationFailed({
      target: 'process group 123',
      reason: 'still-alive',
      message: 'still alive',
    });
    await expect(
      handoffRustLocalWorkspace(OWNER, async (snapshot) => {
        snapshotDir = snapshot.directory;
        throw releaseError;
      })
    ).rejects.toBe(releaseError);
    await expect(lstat(snapshotDir)).rejects.toMatchObject({ code: 'ENOENT' });

    await rm(repoDbPath, { force: true });
    await expect(
      handoffRustLocalWorkspace(OWNER, async (snapshot) => {
        snapshotDir = snapshot.directory;
      })
    ).rejects.toThrow('did not persist the legacy repo');
    await expect(lstat(snapshotDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('enforces abort signal and deadline timeout without calling merge', async () => {
    createNamespaceDb(sourceFile, { epoch: 1, tx: 5 });
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    await expect(
      handoffRustLocalWorkspace(
        OWNER,
        async () => {
          throw new Error('should not run');
        },
        { signal: controller.signal }
      )
    ).rejects.toThrow('cancelled');

    let tick = 0;
    await expect(
      handoffRustLocalWorkspace(
        OWNER,
        async () => {
          throw new Error('should not run');
        },
        {
          timeoutMs: 100,
          now: () => {
            tick += 60;
            return tick;
          },
        }
      )
    ).rejects.toBeInstanceOf(RustLocalHandoffTimeoutError);
  });

  it('importRustLocalWorkspace warns and continues on recoverable errors without writing a receipt', async () => {
    createNamespaceDb(sourceFile, { encryptedRoom: true });
    const { logger, warnings } = makeLogger();
    await expect(importRustLocalWorkspace(OWNER, logger)).resolves.toBeUndefined();
    expect(warnings.some((line) => line.includes('encrypted rooms'))).toBe(true);
    await expect(stat(path.join(repoBase, 'rust-local-handoff.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await rm(sourceFile);
    await writeFile(sourceFile, 'not-a-sqlite-database');
    const corrupt = makeLogger();
    await expect(importRustLocalWorkspace(OWNER, corrupt.logger)).resolves.toBeUndefined();
    expect(corrupt.warnings.length).toBeGreaterThan(0);
  });
});
