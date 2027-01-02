import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS,
  PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS,
  type LocalSessionControlRequest,
  type LocalSessionControlResponse,
} from '@lody/shared';
import {
  LOCAL_SESSION_CONTROL_STREAM_MEDIA_TYPE,
  writeLocalDaemonRunFile,
} from '@lody/shared/node/local-ipc';
import {
  dispatchLocalControl,
  resolveCliLocalControlTimeoutMs,
  sendDesktopSessionControl,
  ensureDaemonReachable,
  listAliveRoomIds,
  listAliveSessionMetas,
  listWorkspaceCandidates,
  resolveWorkspaceOrThrow,
  selectWorkspaceSummary,
  checkEncryptedCommandAccess,
  describeEncryptedCommandFailure,
  withMachineRpcClient,
} from './command-runtime';
import { runWithDaemonWorkspace } from './session-command-environment';
import type { LoroStreamsMachineRpcClient } from '@lody/loro-streams-rpc';
import { makeWorkspaceCommandManagers } from './workspace-command-manager';
import { Effect } from 'effect';
import { getMachineRoomId, type MachineId, type WorkspaceId } from '@lody/shared';
import * as workspaceApi from './workspace';
import * as streamsAccess from './loro/streams-access';
import {
  makeLocalWorkspaceCatalog,
  type LocalWorkspaceCatalogSnapshot,
} from './local-workspace-catalog';
import { fileLocksLegacy } from '@/utils/file-lock';

const createControlRequest = (): LocalSessionControlRequest => ({
  type: 'session/create',
  sessionId: 'session-1',
  machineId: 'machine-1',
  workspaceId: 'workspace-1',
  acpSessionConfig: {
    prompt: 'hello',
    cliType: 'builtin',
    agentType: 'codex',
  },
  userId: 'user-1',
  userName: 'User One',
  userEmail: 'user@example.com',
});

const tempDirs: string[] = [];
const servers: http.Server[] = [];

const commandScope = {
  userId: 'synthetic-user',
  token: 'synthetic-token',
  machineId: 'synthetic-machine',
  authBaseUrl: 'https://synthetic.invalid',
};
const makeCommandManager = () => ({
  live: true,
  writes: [] as string[],
  async cleanUp() {
    this.live = false;
  },
  write(value: string) {
    if (!this.live) throw new Error('Manager closed');
    this.writes.push(value);
  },
});

describe('workspace command manager sharing', () => {
  it.each([
    { userId: 'other-user' },
    { token: 'other-token' },
    { machineId: 'other-machine' },
    { authBaseUrl: 'https://other.invalid' },
    { authSiteUrl: 'https://other-site.invalid' },
  ])('does not share an active manager across authorization scopes: %j', async (changed) => {
    const withManager = makeWorkspaceCommandManagers<ReturnType<typeof makeCommandManager>>();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const manager = makeCommandManager();
    const first = withManager(
      'workspace',
      commandScope,
      async () => manager,
      async () => {
        entered.resolve();
        await finish.promise;
      },
      () => {}
    );
    try {
      await entered.promise;
      await expect(
        withManager(
          'workspace',
          { ...commandScope, ...changed },
          async () => {
            throw new Error('Must not create another owner');
          },
          async () => {
            throw new Error('Must not use another identity');
          },
          () => {}
        )
      ).rejects.toThrow('same authorization scope');
      expect(manager.live).toBe(true);
    } finally {
      finish.resolve();
      await first;
    }
  });
});

function makeTempDir(): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-command-runtime-test-'));
  tempDirs.push(tempDir);
  return tempDir;
}

function makeSocketPath(tempDir: string, name: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\lody-command-runtime-test-${process.pid}-${randomUUID()}-${name}`;
  }
  return path.join(tempDir, `${name}.sock`);
}

function listenSocket(socketPath: string, handler: http.RequestListener): Promise<void> {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function makeDaemonOptions(handlers: {
  healthz?: http.RequestListener;
  control?: http.RequestListener;
}) {
  const tempDir = makeTempDir();
  const probeSocketPath = makeSocketPath(tempDir, 'probe');
  const controlSocketPath = makeSocketPath(tempDir, 'control');
  const runFilePath = path.join(tempDir, 'run', 'daemon.json');

  await listenSocket(
    probeSocketPath,
    handlers.healthz ??
      ((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            machineId: 'machine-1',
            pid: process.pid,
            cliVersion: '0.0.0',
            homeDir: os.tmpdir(),
          })
        );
      })
  );
  await listenSocket(
    controlSocketPath,
    handlers.control ??
      ((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, responses: [] }));
      })
  );
  writeLocalDaemonRunFile(
    {
      pid: process.pid,
      socketPath: probeSocketPath,
      controlSocketPath,
      version: '0.0.0-test',
      startedAt: '2026-07-03T00:00:00.000Z',
    },
    runFilePath
  );
  return { runFilePath };
}

function missingRunFileOptions() {
  return {
    runFilePath: path.join(
      os.tmpdir(),
      `lody-command-runtime-test-${process.pid}-${randomUUID()}`,
      'daemon.json'
    ),
  };
}

describe('command runtime helpers', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          })
      )
    );
    for (const tempDir of tempDirs.splice(0)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prefers stable workspace ids and slugs over names', () => {
    const workspaces = [
      { id: 'ws-1', slug: 'alpha', name: 'beta', role: 'owner' },
      { id: 'ws-2', slug: 'beta', name: 'ws-1', role: 'member' },
    ];

    expect(selectWorkspaceSummary(workspaces, 'ws-1')).toEqual(workspaces[0]);
    expect(selectWorkspaceSummary(workspaces, 'beta')).toEqual(workspaces[1]);
  });

  it('resolves standalone workspaces online, or only from this login cache with --offline', async () => {
    const auth = {
      token: 'synthetic-token',
      userId: 'user-1',
      userName: 'User',
      userEmail: 'user@example.test',
      machineId: 'machine-1' as MachineId,
      machineName: 'host',
    };
    const online = [
      { id: 'ws-1', slug: 'alpha', name: 'Shared Team', role: 'owner' },
      { id: 'ws-2', slug: 'beta', name: 'Shared Team', role: 'member' },
    ];
    vi.stubEnv('LODY_WORKSPACE_ID', '');
    const list = vi.spyOn(workspaceApi, 'listWorkspacesForToken').mockResolvedValue(online);
    onTestFinished(() => {
      list.mockRestore();
      vi.unstubAllEnvs();
    });
    await expect(resolveWorkspaceOrThrow(auth, 'beta')).resolves.toEqual(online[1]);
    await expect(resolveWorkspaceOrThrow(auth, 'Shared Team')).rejects.toThrow('ambiguous');
    await expect(resolveWorkspaceOrThrow(auth, 'missing')).rejects.toThrow(
      'Workspace not found: missing'
    );
    expect(list).toHaveBeenCalledTimes(3);
    list.mockRejectedValueOnce(new Error('Synthetic discovery outage'));
    // A discovery failure is never reported as an empty workspace list.
    await expect(resolveWorkspaceOrThrow(auth, 'beta')).rejects.toThrow(
      'Synthetic discovery outage'
    );
    list.mockClear();

    const cached = (snapshot: Partial<LocalWorkspaceCatalogSnapshot>) => ({
      read: () =>
        Effect.succeed({
          version: 1 as const,
          identity: { userId: 'user-1' },
          machine: { machineId: 'machine-1' },
          sessions: [],
          workspaces: [
            {
              workspaceId: 'ws-1',
              name: 'Alpha',
              slug: 'alpha',
              role: 'member',
              contentMode: 'e2ee' as const,
              genesisHash: 'ab'.repeat(32),
              state: 'active' as const,
              cachedAt: 1,
            },
            {
              workspaceId: 'ws-2',
              name: 'Removed',
              slug: 'removed',
              role: 'owner',
              state: 'remote_missing' as const,
              cachedAt: 1,
            },
          ],
          ...snapshot,
        }),
    });
    await expect(
      resolveWorkspaceOrThrow(auth, undefined, { offline: true, catalog: cached({}) })
    ).resolves.toEqual({
      id: 'ws-1',
      name: 'Alpha',
      slug: 'alpha',
      role: 'member',
      contentMode: 'e2ee',
      genesisHash: 'ab'.repeat(32),
    });
    // A workspace the cloud no longer lists is not usable offline.
    await expect(
      resolveWorkspaceOrThrow(auth, 'removed', { offline: true, catalog: cached({}) })
    ).rejects.toThrow('Workspace not found: removed');
    // Another login's cache grants nothing to this one.
    await expect(
      resolveWorkspaceOrThrow(auth, 'alpha', {
        offline: true,
        catalog: cached({ identity: { userId: 'user-2' } }),
      })
    ).rejects.toThrow('No workspaces are cached locally for the current CLI login');
    expect(list).not.toHaveBeenCalled();
  });

  it('never resolves an offline selection from a partial cache, but serves explicit ordinary workspaces', async () => {
    vi.stubEnv('LODY_WORKSPACE_ID', '');
    onTestFinished(() => vi.unstubAllEnvs());
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-offline-catalog-'));
    tempDirs.push(directory);
    const filePath = path.join(directory, 'workspace-catalog.json');
    const catalog = makeLocalWorkspaceCatalog({
      filePath,
      lockName: `offline-${path.basename(directory)}`,
      cacheTtlMs: 0,
    });
    const ordinary = { id: 'ws-plain', name: 'Plain', slug: 'plain', role: 'owner' };
    const encrypted = {
      id: 'ws-e2ee',
      name: 'Sealed',
      slug: 'sealed',
      role: 'member',
      contentMode: 'e2ee',
      genesisHash: 'ab'.repeat(32),
    };
    await fileLocksLegacy.runPromise(
      catalog.cacheRemoteWorkspaces({
        identity: { userId: 'user-1' },
        machine: { machineId: 'machine-1', machineName: 'host' },
        workspaces: [ordinary, encrypted],
      })
    );
    const auth = {
      token: 'synthetic-token',
      userId: 'user-1',
      userName: 'User',
      userEmail: 'user@example.test',
      machineId: 'machine-1' as MachineId,
      machineName: 'host',
    };
    const offline = { offline: true, catalog };
    await expect(resolveWorkspaceOrThrow(auth, undefined, offline)).rejects.toThrow(
      'Multiple workspaces are available'
    );
    fs.writeFileSync(`${filePath}.e2ee`, '{synthetic damaged encrypted cache');
    offline.catalog = makeLocalWorkspaceCatalog({ filePath, cacheTtlMs: 0 });

    // The unreadable encrypted half must not shrink the choice to the plain workspace.
    for (const selector of [undefined, 'sealed', 'Plain'])
      await expect(resolveWorkspaceOrThrow(auth, selector, offline)).rejects.toThrow(
        'Encrypted workspace cache is unavailable'
      );
    await expect(listWorkspaceCandidates(auth, offline)).rejects.toThrow(
      'Encrypted workspace cache is unavailable'
    );
    // An explicit plaintext workspace remains readable offline.
    await expect(resolveWorkspaceOrThrow(auth, 'plain', offline)).resolves.toEqual(ordinary);
  });

  it('reports a retryable busy daemon when the probe returns a transient status', async () => {
    const options = await makeDaemonOptions({
      healthz: (_req, res) => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
      },
    });

    const error = await ensureDaemonReachable(options).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'DAEMON_BUSY', retryable: true });
  });

  it('enumerates metadata-free documents from the existence index and excludes tombstones', async () => {
    const scan = vi.fn(async () => [
      { key: ['e', 'task-1'], value: true },
      { key: ['e', 'task-2'], value: false },
      { key: ['e', 'session-1'], value: true },
      { key: ['m', 'task-legacy', 'title'], value: 'legacy' },
    ]);
    const manager = {
      repo: {
        getMeta: () => ({ scan }),
      },
    } as any;

    await expect(
      listAliveRoomIds(manager, (roomId) => roomId.startsWith('task-'))
    ).resolves.toEqual(['task-1']);
    expect(scan).toHaveBeenCalledWith({ prefix: ['e'], includeRaw: false });
  });

  it('derives Session identity from the room key and excludes legacy comment rooms', async () => {
    const scan = vi.fn(async () => [
      { key: ['e', 'session-real'], value: true },
      { key: ['e', 'session-comment-old'], value: true },
    ]);
    const manager = {
      repo: {
        getMeta: () => ({ scan }),
        getDocMeta: vi.fn(async (roomId: string) => ({
          meta: roomId === 'session-real' ? { latestUserMsgId: 'turn-1' } : { id: 'wrong' },
          exists: true,
        })),
      },
    } as any;

    await expect(listAliveSessionMetas(manager)).resolves.toEqual([
      {
        roomId: 'session-real',
        meta: { id: 'real', latestUserMsgId: 'turn-1' },
      },
    ]);
  });
});

describe('encrypted one-shot commands', () => {
  const manager = (allowed: boolean) => {
    const asked: unknown[][] = [];
    return {
      asked,
      value: {
        authorizeEncryptedMachine: async (...args: unknown[]) => {
          asked.push(args);
          return allowed;
        },
      } as never,
    };
  };

  it('decides machine access from the local replica', async () => {
    const allowed = manager(true);
    await expect(
      checkEncryptedCommandAccess(allowed.value, 'account', {
        machineId: 'machine',
        requesterUserId: 'account',
        localProjectId: 'project',
      })
    ).resolves.toEqual({ allowed: true });
    expect(allowed.asked).toEqual([['machine', 'project']]);
    await expect(
      checkEncryptedCommandAccess(manager(false).value, 'account', {
        machineId: 'machine',
        requesterUserId: 'account',
        localProjectId: 'project',
      })
    ).resolves.toEqual({ allowed: false, reason: 'project_not_shared' });
  });

  it('refuses another requester without reading the ledger', async () => {
    const other = manager(true);
    await expect(
      checkEncryptedCommandAccess(other.value, 'account', {
        machineId: 'machine',
        requesterUserId: 'someone-else',
      })
    ).resolves.toEqual({ allowed: false, reason: 'requester_not_member' });
    expect(other.asked).toEqual([]);
  });

  it('binds desktop controls to the daemon account and remote owner before minting', async () => {
    const rpc = await import('@lody/loro-streams-rpc');
    const cloud = await import('./cloud-cli-port');
    const proofs: unknown[] = [];
    const dispatcher = vi
      .spyOn(rpc.LoroStreamsRpcResponseDispatcher.prototype, 'start')
      .mockResolvedValue(undefined);
    const mint = vi
      .spyOn(cloud, 'mintCliSessionHistoryReadProof')
      .mockImplementation(async (proof) => {
        proofs.push(proof);
        throw new Error('synthetic proof refusal');
      });
    onTestFinished(() => {
      dispatcher.mockRestore();
      mint.mockRestore();
    });
    const auth = {
      userId: 'owner',
      machineId: 'here' as MachineId,
      token: 'synthetic',
      userName: '',
      userEmail: '',
      machineName: '',
    };
    const machine = { ownerUserId: 'owner', protocolCapabilities: { verifiedSessionControl: 1 } };
    const session = { userId: 'owner', machineId: 'there' };
    const manager = {
      isEncryptedWorkspace: () => false,
      repo: {
        getDocMeta: async (id: string) => ({
          meta: id === getMachineRoomId('there') ? machine : session,
        }),
      },
    } as never;
    const target = { workspaceId: 'ws', machineId: 'there' };
    const cancel = {
      ...target,
      method: 'session/cancel' as const,
      params: { sessionId: 's', turnId: 't' },
    };
    const steer = {
      ...target,
      method: 'session/steer' as const,
      params: {
        sessionId: 's',
        expectedTurnId: 't',
        userTurnId: 'u',
        userId: 'other',
        timestamp: '2026-12-01T00:00:00Z',
        inputConfig: { prompt: 'hello' },
      },
    };
    const send = (request: typeof cancel | typeof steer) =>
      sendDesktopSessionControl(auth, manager, request);
    expect(await send(steer)).toMatchObject({ ok: false });
    session.userId = 'other';
    expect(await send(cancel)).toMatchObject({ ok: false });
    session.userId = 'owner';
    machine.ownerUserId = 'other';
    await expect(send(cancel)).rejects.toThrow('session_control_denied');
    machine.ownerUserId = 'owner';
    machine.protocolCapabilities.verifiedSessionControl = 0;
    await expect(send(cancel)).rejects.toThrow('session_control_denied');
    expect(proofs).toEqual([]);
    machine.protocolCapabilities.verifiedSessionControl = 1;
    steer.params.userId = 'owner';
    for (const request of [cancel, steer]) {
      expect(await send(request)).toMatchObject({
        ok: true,
        result:
          request.method === 'session/cancel'
            ? { success: false }
            : { applied: false, disposition: 'error' },
      });
      expect(proofs.pop()).toMatchObject({
        ...target,
        sourceMachineId: 'here',
        sessionOwnerUserId: 'owner',
        sessionId: 's',
        rootSessionId: 's',
        edit: true,
        requestId: expect.any(String),
        intentDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
  });

  it('sends Machine RPC of an encrypted daemon workspace only as signed features its target reads', async () => {
    const sent: unknown[] = [];
    const capabilities: Record<string, Record<string, number>> = {
      [getMachineRoomId('machine-new')]: { e2eeRemoteControl: 1 },
      [getMachineRoomId('machine-old')]: {},
    };
    let reply = true;
    const manager = {
      isEncryptedWorkspace: () => true,
      repo: {
        getDocMeta: async (roomId: string) => ({
          meta: { protocolCapabilities: capabilities[roomId] },
        }),
      },
      requestEncryptedFeature: async (request: unknown) => {
        sent.push(request);
        return reply
          ? {
              ok: true as const,
              result: {
                type: 'session/cancel_response' as const,
                sessionId: 'session-1',
                success: true,
              },
            }
          : null;
      },
    } as never;
    const daemon = {
      workspaceId: 'workspace-1' as WorkspaceId,
      userId: 'account',
      machineId: 'machine-self' as MachineId,
      manager,
      readInvocation: () => ({ found: false }) as never,
    };
    const call = <T>(machineId: string, fn: (client: LoroStreamsMachineRpcClient) => Promise<T>) =>
      runWithDaemonWorkspace(daemon, () =>
        withMachineRpcClient(
          {
            auth: {} as never,
            workspaceId: 'workspace-1' as WorkspaceId,
            machineId: machineId as MachineId,
          },
          fn
        )
      );
    const cancel = (client: LoroStreamsMachineRpcClient) =>
      client.requestSessionCancel({ sessionId: 'session-1', turnId: 'turn-1', timeoutMs: 5_000 });
    await expect(call('machine-new', cancel)).resolves.toMatchObject({ success: true });
    expect(sent).toEqual([
      {
        workspaceId: 'workspace-1',
        machineId: 'machine-new',
        method: 'session/cancel',
        params: { sessionId: 'session-1', turnId: 'turn-1' },
        timeoutMs: 5_000,
      },
    ]);
    await expect(call('machine-old', cancel)).resolves.toMatchObject({ success: false });
    await expect(
      call('machine-new', (client) =>
        client.requestSessionDispatchTurn({
          sessionId: 'session-1',
          userTurnId: 'user-1',
          userId: 'account',
          timestamp: '2026-11-13T00:00:00.000Z',
          inputConfig: { prompt: 'SYNTHETIC' } as never,
          timeoutMs: 5_000,
        })
      )
    ).rejects.toThrow('e2ee_rpc_unavailable');
    expect(sent).toHaveLength(1);
    reply = false;
    await expect(call('machine-new', cancel)).resolves.toMatchObject({ success: false });
    expect(sent).toHaveLength(2);
  });

  it('explains a machine with no local ledger for the workspace', () => {
    const failure = describeEncryptedCommandFailure(
      'workspace',
      new Error('e2ee_pairing_required')
    );
    expect(failure.message).toContain('Pair this machine');
    const other = new Error('e2ee_binding_conflict');
    expect(describeEncryptedCommandFailure('workspace', other)).toBe(other);
  });

  it('reuses the local daemon /machine-rpc-proxy for withMachineRpcClient and falls back when identity mismatches', async () => {
    const http = await import('node:http');
    const { createLocalSessionControlRequestHandler } = await import('./local-session-control');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-rpc-proxy-'));
    tempDirs.push(dir);
    const socketPath = path.join(dir, 'control.sock');
    const received: unknown[] = [];

    const server = http.createServer(
      createLocalSessionControlRequestHandler({
        machineId: 'machine-self' as MachineId,
        logger: {
          trace: () => {},
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
        } as never,
        dispatchSession: async () => [],
        dispatchProject: async () => ({ ok: false, type: 'local-project/add', error: 'unused' }),
        dispatchMachineRpcProxy: async (message) => {
          received.push(message);
          if (message.requesterUserId !== 'user-1') {
            return {
              ok: false,
              code: 'daemon_identity_mismatch',
              error: 'Daemon identity mismatch',
            };
          }
          return {
            ok: true,
            result: {
              type: 'session/cancel_response',
              sessionId: 'session-1',
              success: true,
            },
          };
        },
      })
    );
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const response = await withMachineRpcClient(
        {
          auth: {
            token: 'synthetic-token',
            userId: 'user-1',
            userName: 'User',
            userEmail: 'user@example.test',
            machineId: 'machine-self' as MachineId,
            machineName: 'host',
          },
          workspaceId: 'workspace-1' as WorkspaceId,
          machineId: 'machine-remote' as MachineId,
          localIpcOptions: { socketPath },
        },
        (client) =>
          client.requestSessionCancel({
            sessionId: 'session-1',
            turnId: 'turn-1',
            timeoutMs: 5_000,
          })
      );
      expect(response).toMatchObject({ sessionId: 'session-1', success: true });
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        requesterUserId: 'user-1',
        requesterMachineId: 'machine-self',
        deadlineAtMs: expect.any(Number),
        request: {
          workspaceId: 'workspace-1',
          machineId: 'machine-remote',
          method: 'session/cancel',
        },
      });

      const mismatched = await withMachineRpcClient(
        {
          auth: {
            token: 'synthetic-token',
            userId: 'user-other',
            userName: 'Other',
            userEmail: 'other@example.test',
            machineId: 'machine-self' as MachineId,
            machineName: 'host',
          },
          workspaceId: 'workspace-1' as WorkspaceId,
          machineId: 'machine-remote' as MachineId,
          localIpcOptions: { socketPath },
        },
        (client) =>
          client.requestSessionCancel({
            sessionId: 'session-1',
            turnId: 'turn-1',
            timeoutMs: 5_000,
          })
      );
      expect(mismatched).toMatchObject({
        sessionId: 'session-1',
        success: false,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const oldDaemonSocket = path.join(dir, 'old-daemon.sock');
    const oldDaemon = http.createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
    await new Promise<void>((resolve) => oldDaemon.listen(oldDaemonSocket, resolve));
    try {
      const fallbackResult = await withMachineRpcClient(
        {
          auth: {
            token: 'synthetic-token',
            userId: 'user-1',
            userName: 'User',
            userEmail: 'user@example.test',
            machineId: 'machine-self' as MachineId,
            machineName: 'host',
          },
          workspaceId: 'workspace-1' as WorkspaceId,
          machineId: 'machine-remote' as MachineId,
          localIpcOptions: { socketPath: oldDaemonSocket },
        },
        (client) =>
          client.requestSessionCancel({
            sessionId: 'session-1',
            turnId: 'turn-1',
            timeoutMs: 5_000,
          })
      );
      expect(fallbackResult).toMatchObject({
        sessionId: 'session-1',
        success: false,
      });
      expect(fallbackResult?.error).not.toBe('not_found');
    } finally {
      await new Promise<void>((resolve) => oldDaemon.close(() => resolve()));
    }

    const crashSocket = path.join(dir, 'crash-daemon.sock');
    const crashDaemon = http.createServer((req) => {
      req.socket.destroy();
    });
    await new Promise<void>((resolve) => crashDaemon.listen(crashSocket, resolve));
    try {
      const crashedResult = await withMachineRpcClient(
        {
          auth: {
            token: 'synthetic-token',
            userId: 'user-1',
            userName: 'User',
            userEmail: 'user@example.test',
            machineId: 'machine-self' as MachineId,
            machineName: 'host',
          },
          workspaceId: 'workspace-1' as WorkspaceId,
          machineId: 'machine-remote' as MachineId,
          localIpcOptions: { socketPath: crashSocket },
        },
        (client) =>
          client.requestSessionCancel({
            sessionId: 'session-1',
            turnId: 'turn-1',
            timeoutMs: 5_000,
          })
      );
      expect(crashedResult).toBeNull();
    } finally {
      await new Promise<void>((resolve) => crashDaemon.close(() => resolve()));
    }
  });

  it('falls back to direct Streams only for session/live-status on old-proxy HTTP 400 invalid_request', async () => {
    const rpc = await import('@lody/loro-streams-rpc');
    let statusCode = 400;
    let body: Record<string, unknown> = { ok: false, error: 'invalid_request' };
    const dispatcherStart = vi
      .spyOn(rpc.LoroStreamsRpcResponseDispatcher.prototype, 'start')
      .mockResolvedValue(undefined);
    const directSpy = vi
      .spyOn(streamsAccess, 'prepareCliStreamsGatewayBaseUrl')
      .mockRejectedValue(new Error('direct_streams_reached'));
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-old-proxy-'));
    const socketPath = makeSocketPath(tempDir, 'old-proxy-400');
    const server = http.createServer((_req, res) => {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    onTestFinished(async () => {
      dispatcherStart.mockRestore();
      directSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
    const baseArgs = {
      auth: {
        token: 'synthetic-token',
        userId: 'user-1',
        userName: 'User',
        userEmail: 'user@example.test',
        machineId: 'machine-self' as MachineId,
        machineName: 'host',
      },
      workspaceId: 'workspace-1' as WorkspaceId,
      machineId: 'machine-remote' as MachineId,
      localIpcOptions: { socketPath },
    };

    const liveFallback = await withMachineRpcClient(baseArgs, (client) =>
      client.requestSessionLiveStatus({
        sessionId: 'session-1',
        includeActiveTurnId: true,
        timeoutMs: 5_000,
      })
    );
    expect(liveFallback).toMatchObject({ sessionId: 'session-1', success: false });
    expect(liveFallback?.error).toMatch(
      /^request_failed: (?:direct_streams_reached|Cloud machine RPC requires LODY_AUTH_URL)$/
    );
    expect(dispatcherStart).toHaveBeenCalledTimes(1);

    dispatcherStart.mockClear();
    const cancelNoReplay = await withMachineRpcClient(baseArgs, (client) =>
      client.requestSessionCancel({ sessionId: 'session-1', turnId: 'turn-1', timeoutMs: 5_000 })
    );
    expect(cancelNoReplay).toBeNull();
    expect(dispatcherStart).not.toHaveBeenCalled();

    statusCode = 200;
    body = { ok: false, code: 'invalid_request', error: 'remote_rejected' };
    const remoteRejected = await withMachineRpcClient(baseArgs, (client) =>
      client.requestSessionLiveStatus({
        sessionId: 'session-1',
        includeActiveTurnId: true,
        timeoutMs: 5_000,
      })
    );
    expect(remoteRejected).toMatchObject({ sessionId: 'session-1', success: false });
    expect(remoteRejected?.error).toContain('remote_rejected');
    expect(dispatcherStart).not.toHaveBeenCalled();
  });
});

describe('CLI local control timeout budgets and progress streaming', () => {
  it('uses the full capability refresh backstop instead of 30s unless overridden by env', () => {
    const refreshRequest: LocalSessionControlRequest = {
      type: 'machine/acp-capabilities-refresh',
      machineId: 'machine-1' as MachineId,
      workspaceId: 'workspace-1' as WorkspaceId,
      configId: 'config-1' as never,
    };
    const rateLimitsRequest: LocalSessionControlRequest = {
      type: 'machine/provider-rate-limits-refresh',
      machineId: 'machine-1' as MachineId,
      workspaceId: 'workspace-1' as WorkspaceId,
      configId: 'config-1' as never,
    };

    expect(resolveCliLocalControlTimeoutMs(refreshRequest, {})).toBe(
      ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS
    );
    expect(resolveCliLocalControlTimeoutMs(refreshRequest, {})).toBeGreaterThan(30_000);
    expect(resolveCliLocalControlTimeoutMs(rateLimitsRequest, {})).toBe(
      PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS
    );
    expect(resolveCliLocalControlTimeoutMs(createControlRequest(), {})).toBe(30_000);
    expect(
      resolveCliLocalControlTimeoutMs(refreshRequest, {
        LODY_SESSION_LOCAL_CONTROL_TIMEOUT_MS: '45000',
      })
    ).toBe(45_000);
  });

  it('streams binary progress frames via onResponse before resolving capability refresh', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-cli-stream-'));
    tempDirs.push(dir);
    const socketPath = path.join(dir, 'control.sock');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': `${LOCAL_SESSION_CONTROL_STREAM_MEDIA_TYPE}; charset=utf-8`,
      });
      res.write(
        `${JSON.stringify({
          kind: 'response',
          response: {
            type: 'machine/acp-binary-progress',
            machineId: 'machine-1',
            agentType: 'deepseek',
            configId: 'config-1',
            status: 'downloading',
            version: '0.3.0-rc.4',
          },
        })}\n`
      );
      res.write(
        `${JSON.stringify({
          kind: 'response',
          response: {
            type: 'machine/acp-capabilities-refresh_response',
            machineId: 'machine-1',
            configId: 'config-1',
            cliType: 'builtin',
            agentType: 'deepseek',
            success: true,
            models: [{ modelId: 'deepseek-chat', name: 'DeepSeek Chat' }],
          },
        })}\n`
      );
      res.end(`${JSON.stringify({ kind: 'complete' })}\n`);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const streamed: LocalSessionControlResponse[] = [];
    const responses = await dispatchLocalControl(
      {
        type: 'machine/acp-capabilities-refresh',
        machineId: 'machine-1' as MachineId,
        workspaceId: 'workspace-1' as WorkspaceId,
        configId: 'config-1' as never,
      },
      {
        socketPath,
        token: '',
        onResponse: (item) => streamed.push(item),
      }
    );

    expect(streamed.map((item) => item.type)).toEqual([
      'machine/acp-binary-progress',
      'machine/acp-capabilities-refresh_response',
    ]);
    expect(responses).toEqual(streamed);
  });
});
