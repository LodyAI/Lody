import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyLocalPlatformEnv,
  ensureImplicitLocalWorkspace,
  getCliPlatformKind,
  loadOrCreateLocalIdentity,
  LOCAL_WORKSPACE_SLUG,
} from '@/lib/cli-platform';
import {
  makeLocalWorkspaceCatalog,
  type LocalCatalogWorkspace,
  type LocalWorkspaceCatalogService,
  type LocalWorkspaceCatalogSnapshot,
  type CacheRemoteWorkspacesInput,
} from '@/lib/local-workspace-catalog';
import { getLogger } from '@/utils/logger';

const logger = getLogger('test');

function makeCatalogStub(initial?: Partial<LocalWorkspaceCatalogSnapshot>): {
  catalog: LocalWorkspaceCatalogService;
  writes: CacheRemoteWorkspacesInput[];
} {
  let snapshot: LocalWorkspaceCatalogSnapshot = {
    version: 1,
    identity: null,
    machine: null,
    workspaces: [],
    sessions: [],
    ...initial,
  };
  const writes: CacheRemoteWorkspacesInput[] = [];
  const catalog: LocalWorkspaceCatalogService = {
    read: () => Effect.succeed(snapshot),
    listActiveWorkspaces: () =>
      Effect.succeed(snapshot.workspaces.filter((workspace) => workspace.state === 'active')),
    cacheRemoteWorkspaces: (input) =>
      Effect.sync(() => {
        writes.push(input);
        const held = input.heldWorkspaceIds ?? new Set<string>();
        const remoteIds = new Set(input.workspaces.map((workspace) => workspace.id));
        const active = input.workspaces
          .filter((workspace) => !held.has(workspace.id))
          .map((workspace) => ({
            workspaceId: workspace.id,
            name: workspace.name,
            slug: workspace.slug,
            role: workspace.role,
            state: 'active' as const,
            cachedAt: 0,
          }));
        const kept = snapshot.workspaces.filter((workspace) => held.has(workspace.workspaceId));
        const remoteMissing = snapshot.workspaces
          .filter((w) => !remoteIds.has(w.workspaceId) && !held.has(w.workspaceId))
          .map((w) => ({
            ...w,
            state: 'remote_missing' as const,
            remoteMissingAt: w.remoteMissingAt ?? 0,
          }));
        snapshot = {
          ...snapshot,
          identity: input.identity,
          machine: input.machine,
          workspaces: [...active, ...kept, ...remoteMissing],
        };
      }),
    recordWorkspaceAccessSnapshot: () => Effect.void,
    recordMemberAccessSnapshot: () => Effect.void,
    upsertSession: () => Effect.void,
  };
  return { catalog, writes };
}

describe('getCliPlatformKind / applyLocalPlatformEnv', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('defaults to local and honors LODY_PLATFORM=cloud', () => {
    delete process.env.LODY_PLATFORM;
    expect(getCliPlatformKind()).toBe('local');
    process.env.LODY_PLATFORM = 'cloud';
    expect(getCliPlatformKind()).toBe('cloud');
  });

  it('applyLocalPlatformEnv blanks every cloud endpoint', () => {
    process.env.LODY_AUTH_URL = 'https://convex.example';
    process.env.LODY_AUTH_SITE_URL = 'https://site.example';
    process.env.LODY_SERVER_URL = 'https://server.example';
    applyLocalPlatformEnv();
    expect(process.env.LODY_AUTH_URL).toBeUndefined();
    expect(process.env.LODY_AUTH_SITE_URL).toBeUndefined();
    expect(process.env.LODY_SERVER_URL).toBeUndefined();
  });
});

describe('loadOrCreateLocalIdentity', () => {
  let tempDir: string;
  let identityPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-local-identity-'));
    identityPath = path.join(tempDir, '.lody', 'local-identity.json');
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('creates a persisted local: identity once and reuses it', async () => {
    const first = await loadOrCreateLocalIdentity(logger, { filePath: identityPath });
    expect(first.userId.startsWith('local:')).toBe(true);
    const second = await loadOrCreateLocalIdentity(logger, { filePath: identityPath });
    expect(second.userId).toBe(first.userId);
    const raw = JSON.parse(await fs.readFile(identityPath, 'utf-8'));
    expect(raw.userId).toBe(first.userId);
  });

  it('regenerates a malformed identity file', async () => {
    await fs.mkdir(path.dirname(identityPath), { recursive: true });
    await fs.writeFile(identityPath, JSON.stringify({ userId: 'cloud-user' }));
    const identity = await loadOrCreateLocalIdentity(logger, { filePath: identityPath });
    expect(identity.userId.startsWith('local:')).toBe(true);
  });
});

describe('ensureImplicitLocalWorkspace', () => {
  const identity = { userId: 'local:abc', createdAt: '2026-08-01T00:00:00.000Z' };
  const machineId = 'machine-1';
  const machineName = 'test-host';
  const originalLocksDir = process.env.LODY_LOCKS_DIR;
  let dataDir: string;

  const row = (id: string, patch: Partial<LocalCatalogWorkspace> = {}): LocalCatalogWorkspace => ({
    workspaceId: id,
    name: id,
    slug: 'local',
    role: 'owner',
    state: 'active',
    cachedAt: 1,
    ...patch,
  });

  const setupFiles = async (files: Record<string, string | undefined>) => {
    for (const [rel, body] of Object.entries(files)) {
      if (body === undefined) continue;
      const target = path.join(dataDir, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, body);
    }
  };

  const ensure = (catalog: LocalWorkspaceCatalogService) =>
    ensureImplicitLocalWorkspace({ catalog, identity, machineId, machineName, logger, dataDir });

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-cli-platform-'));
    process.env.LODY_LOCKS_DIR = path.join(dataDir, 'locks');
  });

  afterEach(async () => {
    if (originalLocksDir === undefined) delete process.env.LODY_LOCKS_DIR;
    else process.env.LODY_LOCKS_DIR = originalLocksDir;
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it('provisions a single lw_ workspace on first run and reuses it idempotently', async () => {
    const { catalog, writes } = makeCatalogStub();
    const first = await ensure(catalog);
    const second = await ensure(catalog);
    expect(first.id.startsWith('lw_')).toBe(true);
    expect(first.slug).toBe(LOCAL_WORKSPACE_SLUG);
    expect(first.role).toBe('owner');
    expect(second.id).toBe(first.id);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.identity.userId).toBe(identity.userId);
  });

  it.each([
    {
      name: 'folder listed first by slug',
      rows: [row('lw_folder', { slug: 'lw_folder' }), row('lw_default')],
      files: {},
      expected: 'lw_default',
    },
    {
      name: 'registry folder with local slug',
      rows: [row('lw_folder'), row('lw_default')],
      files: {
        'local-workspaces.json': JSON.stringify({
          version: 1,
          workspaces: [{ workspaceId: 'lw_folder' }],
        }),
      },
      expected: 'lw_default',
    },
    {
      name: 'skips moved and keeps copying',
      rows: [row('lw_moved'), row('lw_copying')],
      files: {
        'workspace-moves/lw_moved.json': JSON.stringify({ state: 'moved' }),
        'workspace-moves/lw_copying.json': JSON.stringify({ state: 'copying' }),
      },
      expected: 'lw_copying',
    },
    {
      name: 'skips e2ee, genesis, member, foreign machine/owner, remoteMissingAt',
      rows: [
        row('lw_e2ee', { contentMode: 'e2ee' }),
        row('lw_gen', { genesisHash: 'a'.repeat(64) }),
        row('lw_mem', { role: 'member' }),
        row('lw_m2', { machine: { machineId: 'm2', cachedAt: 1 } }),
        row('lw_u2', {
          accessSnapshot: { ownerUserId: 'local:other', verifiedAt: '2026-08-01T00:00:00.000Z' },
        }),
        row('lw_rm', { remoteMissingAt: 99 }),
        row('lw_valid'),
      ],
      files: {},
      expected: 'lw_valid',
    },
    {
      name: 'preserves unambiguous null-slug legacy row',
      rows: [row('lw_legacy', { slug: null })],
      files: {},
      expected: 'lw_legacy',
    },
  ])('selects expected row without writing: $name', async ({ rows, files, expected }) => {
    await setupFiles(files);
    const { catalog, writes } = makeCatalogStub({
      identity: { userId: identity.userId },
      machine: { machineId, machineName },
      workspaces: rows,
    });
    expect((await ensure(catalog)).id).toBe(expected);
    expect(writes).toHaveLength(0);
  });

  it.each([
    {
      name: 'sole folder workspace is preserved and default is created separately',
      owner: identity.userId,
      catalogMachine: machineId,
      rows: [row('lw_folder', { slug: 'lw_folder' })],
      files: {
        'local-workspaces.json': JSON.stringify({
          version: 1,
          workspaces: [{ workspaceId: 'lw_folder' }],
        }),
      },
      holdAll: true,
      priorState: 'active' as const,
    },
    {
      name: 'sole moved workspace is preserved and replaced',
      owner: identity.userId,
      catalogMachine: machineId,
      rows: [row('lw_moved')],
      files: { 'workspace-moves/lw_moved.json': JSON.stringify({ state: 'moved' }) },
      holdAll: true,
      priorState: 'active' as const,
    },
    {
      name: 'different identity rows are ignored and never kept active',
      owner: 'cloud-user',
      catalogMachine: machineId,
      rows: [row('org_cloud_1', { slug: 'cloud' }), row('lw_stale')],
      files: {},
      holdAll: false,
      priorState: 'remote_missing' as const,
    },
    {
      name: 'different machine rows are ignored and never kept active',
      owner: identity.userId,
      catalogMachine: 'machine-other',
      rows: [row('lw_foreign')],
      files: {},
      holdAll: false,
      priorState: 'remote_missing' as const,
    },
  ])('provisions a new default workspace: $name', async (tc) => {
    await setupFiles(tc.files);
    const { catalog, writes } = makeCatalogStub({
      identity: { userId: tc.owner },
      machine: { machineId: tc.catalogMachine, machineName },
      workspaces: tc.rows,
    });
    const workspace = await ensure(catalog);
    expect(tc.rows.map((r) => r.workspaceId)).not.toContain(workspace.id);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.heldWorkspaceIds).toEqual(
      tc.holdAll ? new Set(tc.rows.map((r) => r.workspaceId)) : undefined
    );
    const after = await Effect.runPromise(catalog.read());
    for (const old of tc.rows) {
      expect(after.workspaces.find((w) => w.workspaceId === old.workspaceId)?.state).toBe(
        tc.priorState
      );
    }
  });

  it.each([
    { name: 'multiple default rows', rows: [row('lw_1'), row('lw_2')], files: {} },
    {
      name: 'multiple null-slug legacy rows',
      rows: [row('lw_1', { slug: null }), row('lw_2', { slug: null })],
      files: {},
    },
    {
      name: 'corrupt folder registry',
      rows: [row('lw_1')],
      files: { 'local-workspaces.json': '{' },
    },
    {
      name: 'corrupt move marker',
      rows: [row('lw_1')],
      files: { 'workspace-moves/lw_1.json': '{' },
    },
  ])('fails closed without writing: $name', async ({ rows, files }) => {
    await setupFiles(files);
    const { catalog, writes } = makeCatalogStub({
      identity: { userId: identity.userId },
      machine: { machineId, machineName },
      workspaces: rows,
    });
    await expect(ensure(catalog)).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });

  it('preserves folders, moved rows, and remote_missing rows on disk via real catalog', async () => {
    const catalogPath = path.join(dataDir, 'workspace-catalog.json');
    await setupFiles({
      'local-workspaces.json': JSON.stringify({
        version: 1,
        workspaces: [{ workspaceId: 'lw_folder' }],
      }),
      'workspace-moves/lw_moved.json': JSON.stringify({ state: 'moved' }),
      'workspace-catalog.json': JSON.stringify({
        version: 1,
        identity: { userId: identity.userId },
        machine: { machineId, machineName },
        workspaces: [
          row('lw_folder', { slug: 'lw_folder', cachedAt: 10 }),
          row('lw_moved', { cachedAt: 20 }),
          row('lw_old_missing', { state: 'remote_missing', cachedAt: 30, remoteMissingAt: 40 }),
        ],
        sessions: [],
      }),
    });
    const catalog = makeLocalWorkspaceCatalog({
      filePath: catalogPath,
      lockName: `cli-platform-test-${path.basename(dataDir)}`,
    });
    const workspace = await ensure(catalog);
    expect(['lw_folder', 'lw_moved', 'lw_old_missing']).not.toContain(workspace.id);
    const saved = JSON.parse(
      await fs.readFile(catalogPath, 'utf-8')
    ) as LocalWorkspaceCatalogSnapshot;
    const byId = new Map(saved.workspaces.map((entry) => [entry.workspaceId, entry]));
    expect(byId.get(workspace.id)?.state).toBe('active');
    expect(byId.get('lw_folder')).toMatchObject({ state: 'active', cachedAt: 10 });
    expect(byId.get('lw_moved')).toMatchObject({ state: 'active', cachedAt: 20 });
    expect(byId.get('lw_old_missing')).toMatchObject({
      state: 'remote_missing',
      cachedAt: 30,
      remoteMissingAt: 40,
    });
  });
});
