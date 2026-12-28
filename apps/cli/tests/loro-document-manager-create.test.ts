import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
  type LocalLoroDataPlaneServerMessage,
} from '@lody/shared/local-loro-data-plane';
import { LocalLoroDataPlaneServerLegacy } from '@lody/shared/local-loro-data-plane-server';
import {
  SessionStatusFactory,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { InMemoryRemoteCursorStore, type RemoteCursorStore } from '@loro-dev/streams-crdt';
import { RepoSyncError, RepoTransportError, type RepoSyncReport } from 'loro-repo';

import { Cause, Effect, Layer } from 'effect';
import {
  makeLoroStreamsTokenProvider,
  makeLoroStreamsTokenWebPorts,
  LoroStreamsTokenPorts,
  type LodyPresenceInstanceId,
} from '@lody/shared';
import { makeApplicationRuntime } from '@lody/shared/node/application-runtime';
import {
  PresenceHost,
  PresenceReleaseFailed,
  PresenceTransport,
  WorkspacePresenceOwnersLive,
} from '../src/lib/loro/workspace-presence';
import {
  bindWorkspacePresenceApplicationLegacy,
  recoverCliPresenceApplicationShutdown,
  WorkspacePresenceLegacyFailure,
  createCliPresenceRuntimeLegacy,
} from '../src/lib/loro/presence-legacy';
// Fails exactly one presence close, as a timed-out SDK release would.
let failNextPresenceClose: Error | undefined;
const testPresenceLayer = WorkspacePresenceOwnersLive.pipe(
  Layer.provide(
    Layer.merge(
      Layer.succeed(PresenceHost, {
        instanceId: () => '01020304-1111-4222-8333-010203040506' as LodyPresenceInstanceId,
        serverOffsetMs: () => 0,
        report: () => {},
      }),
      Layer.succeed(PresenceTransport, {
        isReleaseFailure: () => false,
        create: () =>
          Effect.succeed({
            stats: {
              status: 'joined',
              pendingLocalCount: 0,
              physicalEntries: 0,
              queuedBytes: 0,
              releasePending: 0,
            },
            join: ({ onStatusChange }) =>
              Effect.sync(() => {
                onStatusChange('joined');
                return { syncBarrier: () => Effect.void };
              }),
            close: Effect.suspend(() => {
              const failure = failNextPresenceClose;
              failNextPresenceClose = undefined;
              return failure ? Effect.die(failure) : Effect.void;
            }),
            rejoin: Effect.void,
            retryRelease: Effect.void,
          }),
      })
    )
  )
);
let presenceApplication: ReturnType<typeof makeApplicationRuntime>;
beforeEach(() => {
  const app = makeApplicationRuntime(testPresenceLayer, {
    recover: recoverCliPresenceApplicationShutdown,
    project: (cause) => new WorkspacePresenceLegacyFailure(cause),
  });
  presenceApplication = app;
  bindWorkspacePresenceApplicationLegacy(app);
});
afterEach(() => presenceApplication.closeLegacy());

import type { Logger } from '../src/utils/logger';
import * as logging from '../src/utils/logger';
import { useTestDataDirectory } from './temporary-installation';
import { CliMachineMonitorRuntime } from '../src/lib/loro/machine-monitor';
import { CliPromptSuggestions } from '../src/lib/loro/prompt-suggestions';

// The production interceptors install once for the whole module lifetime. Keep
// these underlying delegates stable across tests, regardless of which test first
// attaches Streams, and restore the real globals only when the suite finishes.
const originalConsoleError = console.error;
const originalFetch = globalThis.fetch;
let diagnosticConsoleSink: typeof console.error | undefined;
let diagnosticFetch: typeof fetch | undefined;
beforeAll(() => {
  console.error = (...args: unknown[]) =>
    (diagnosticConsoleSink ?? originalConsoleError).apply(console, args);
  globalThis.fetch = (input, init) => (diagnosticFetch ?? originalFetch)(input, init);
});
afterAll(() => {
  console.error = originalConsoleError;
  globalThis.fetch = originalFetch;
});

const mocks = vi.hoisted(() => ({
  repoCreate: vi.fn(),
  repoAddTransport: vi.fn(async () => {}),
  repoRemoveTransport: vi.fn(async () => {}),
  repoTransportRooms: vi.fn(() => []),
  transportClose: vi.fn(async () => {}),
  streamsGetToken: vi.fn(async () => 'streams-jwt'),
  sqliteClose: vi.fn(),
  transportStatus: 'connected',
  transportOptions: [] as unknown[],
  cliHttpFetch: vi.fn(),
  installCliHttpGlobalDispatcher: vi.fn(),
  streamsGatewayBaseUrl: 'https://streams.example.test',
}));

vi.mock('loro-repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('loro-repo')>();
  return {
    ...actual,
    LoroRepo: {
      create: mocks.repoCreate,
    },
    RepoDocHandle: class RepoDocHandle {},
    RepoWatchHandle: class RepoWatchHandle {},
    TransportSubscription: class TransportSubscription {},
  };
});

vi.mock('loro-repo/transport/streams', () => {
  class MockStreamsTransportAdapter {
    constructor(options: unknown) {
      mocks.transportOptions.push(options);
    }

    joinFlockDocRoom = vi.fn();
    syncFlockDoc = vi.fn();
    connect = vi.fn(async () => {});
    close = mocks.transportClose;
    isConnected = vi.fn(() => mocks.transportStatus === 'connected');
    getStatus = vi.fn(() => mocks.transportStatus);
    onStatusChange = vi.fn(() => () => {});
  }

  return {
    StreamsTransportAdapter: MockStreamsTransportAdapter,
    // Real replica-bound persistence is covered with a real SqliteRepoStore in
    // tests/cli-streams-replica-checkpoints.test.ts.
    createRepoStreamsPersistence: (_repo: unknown, options: object) => ({
      mode: 'replica-bound',
      ...options,
    }),
  };
});

vi.mock('loro-repo/storage/sqlite', () => ({
  SqliteRepoStore: class SqliteRepoStore {
    storage = {};
    cursorStore = new InMemoryRemoteCursorStore();
    createProcessDocumentCursorStore = () => this.cursorStore;
    close = mocks.sqliteClose;
  },
}));

vi.mock('../src/utils/const', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/const')>();
  return {
    ...actual,
    LODY_AUTH_URL: 'https://convex.example.test',
    LODY_AUTH_SITE_URL: undefined,
  };
});

vi.mock('@/utils/http-transport', () => ({
  getCliHttpFetch: vi.fn(() => mocks.cliHttpFetch),
  installCliHttpGlobalDispatcher: mocks.installCliHttpGlobalDispatcher,
}));

import { LoroDocumentManager } from '../src/lib/loro/doc';
import { withWorkspaceManager } from '../src/lib/command-runtime';
import { createCliSqliteRepoStore } from '../src/lib/loro/sqlite-repo-store';
import * as timeoutUtils from '../src/lib/loro/timeout-utils';

const testStreamsTokens = {
  createTokenProvider: () =>
    makeLoroStreamsTokenProvider({
      endpoint: 'https://synthetic.invalid/token',
      workspaceId: 'workspace-test',
    }).pipe(
      Effect.provideService(
        LoroStreamsTokenPorts,
        makeLoroStreamsTokenWebPorts({
          credential: Effect.succeed('synthetic-credential'),
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                token: await mocks.streamsGetToken(),
                expiresIn: 900,
                gatewayBaseUrl: mocks.streamsGatewayBaseUrl,
              })
            ),
        })
      )
    ),
  createTokenProviderLegacy: () => ({
    getToken: mocks.streamsGetToken,
    getGatewayBaseUrl: () => mocks.streamsGatewayBaseUrl,
    getShardHostSuffix: () => undefined,
    invalidate: () => {},
    close: async () => {},
    retryCleanup: async () => {},
    createAuthCallback: () => async () => 'streams-jwt',
  }),
};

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

const createMetaSubscription = (
  overrides: Partial<{
    unsubscribe: ReturnType<typeof vi.fn>;
    firstSyncedWithRemote: Promise<void>;
    waitUntilSynced: ReturnType<typeof vi.fn>;
    status: string;
    onStatusChange: ReturnType<typeof vi.fn>;
  }> = {}
) => {
  const status = overrides.status ?? 'joined';
  const sub = {
    unsubscribe: overrides.unsubscribe ?? vi.fn(),
    firstSyncedWithRemote: overrides.firstSyncedWithRemote ?? Promise.resolve(),
    waitUntilSynced: overrides.waitUntilSynced ?? vi.fn(async () => {}),
    status,
    onStatusChange:
      overrides.onStatusChange ??
      vi.fn((listener: (status: string) => void) => {
        listener(status);
        return vi.fn();
      }),
    // Production reads room state through the per-transport 'streams' binding,
    // never the classic surface — a fake without this would exercise a path
    // the code no longer takes.
    subscription: (transportId: string) => ({
      transportId,
      get status() {
        return sub.status;
      },
      firstSyncedWithRemote: sub.firstSyncedWithRemote,
      waitUntilSynced: sub.waitUntilSynced,
      rejoin: vi.fn(async () => {}),
      onStatusChange: sub.onStatusChange,
    }),
    subscriptions: () => [],
    transportIds: () => ['streams'],
  };
  return sub;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const originalSyncTimeoutEnv = process.env.LODY_LORO_SYNC_META_TIMEOUT_MS;
const originalReconnectDelayEnv = process.env.LODY_LORO_AUTO_RECONNECT_DELAY_MS;
const originalReconnectMaxDelayEnv = process.env.LODY_LORO_AUTO_RECONNECT_MAX_DELAY_MS;
const originalReconnectIntervalEnv = process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS;
let tempHomeDir: string | undefined;

describe('LoroDocumentManager.create degraded startup behavior', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Native presence has the controlled service above. These independent optional
    // SDK channels are outside manager-startup tests and must not start real HTTP.
    vi.spyOn(CliMachineMonitorRuntime.prototype, 'attachStreams').mockImplementation(() => {});
    vi.spyOn(CliPromptSuggestions.prototype, 'attachStreams').mockImplementation(() => {});
    mocks.transportOptions.length = 0;
    mocks.transportStatus = 'connected';
    tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-loro-doc-manager-home-'));
    useTestDataDirectory(tempHomeDir);
    vi.stubEnv('LODY_NATIVE_WORKSPACE_META', undefined);
    delete process.env.LODY_LORO_SYNC_META_TIMEOUT_MS;
    delete process.env.LODY_LORO_AUTO_RECONNECT_DELAY_MS;
    delete process.env.LODY_LORO_AUTO_RECONNECT_MAX_DELAY_MS;
    delete process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (tempHomeDir) {
      await fs.rm(tempHomeDir, { recursive: true, force: true });
      tempHomeDir = undefined;
    }
  });

  afterAll(() => {
    if (originalSyncTimeoutEnv === undefined) {
      delete process.env.LODY_LORO_SYNC_META_TIMEOUT_MS;
    } else {
      process.env.LODY_LORO_SYNC_META_TIMEOUT_MS = originalSyncTimeoutEnv;
    }

    if (originalReconnectDelayEnv === undefined) {
      delete process.env.LODY_LORO_AUTO_RECONNECT_DELAY_MS;
    } else {
      process.env.LODY_LORO_AUTO_RECONNECT_DELAY_MS = originalReconnectDelayEnv;
    }

    if (originalReconnectMaxDelayEnv === undefined) {
      delete process.env.LODY_LORO_AUTO_RECONNECT_MAX_DELAY_MS;
    } else {
      process.env.LODY_LORO_AUTO_RECONNECT_MAX_DELAY_MS = originalReconnectMaxDelayEnv;
    }

    if (originalReconnectIntervalEnv === undefined) {
      delete process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS;
    } else {
      process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = originalReconnectIntervalEnv;
    }
  });

  it('overlapping workspace commands share a real presence owner and keep the survivor writable', async () => {
    let destroyed = false;
    mocks.repoCreate.mockImplementation(async () => ({
      joinMetaRoom: async () => createMetaSubscription(),
      destroy: async () => {
        destroyed = true;
      },
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    }));
    mocks.cliHttpFetch.mockImplementation(async () =>
      Response.json({
        token: 'synthetic-streams-token',
        expiresIn: 900,
        gatewayBaseUrl: mocks.streamsGatewayBaseUrl,
      })
    );
    const monitorAttach = vi
      .spyOn(CliMachineMonitorRuntime.prototype, 'attachStreams')
      .mockResolvedValue(undefined);
    const auth = {
      token: 'synthetic-command-token',
      userId: 'user-1',
      userName: 'Synthetic User',
      userEmail: 'synthetic@example.test',
      machineId: 'synthetic-machine' as MachineId,
      machineName: 'Synthetic Machine',
    };
    const workspace = {
      id: 'workspace-command-overlap',
      slug: 'synthetic',
      name: 'Synthetic',
      role: 'owner',
    };
    const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const finish = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const managers: LoroDocumentManager[] = [];
    const run = (index: number) =>
      withWorkspaceManager(auth, workspace, 'synthetic-command', async (manager) => {
        managers[index] = manager;
        entered[index]?.resolve();
        await finish[index]?.promise;
        manager.publishSessionPresence(
          `synthetic-session-${index}` as SessionId,
          auth.machineId,
          SessionStatusFactory.running()
        );
        return 'accepted';
      });
    const first = run(0);
    let second: Promise<string> | undefined;
    try {
      await Promise.race([first, entered[0]!.promise]);
      second = run(1);
      // The old helper rejects at the second presence acquisition; no sleeps
      // or timeout are needed to distinguish that failure from successful entry.
      await Promise.race([second, entered[1]!.promise]);
      expect(managers[1]).toBe(managers[0]);
      finish[0]?.resolve();
      expect(await first).toBe('accepted');
      expect(destroyed).toBe(false);
      const manager = managers[1];
      if (!manager) throw new Error('Missing surviving manager');
      expect(
        Object.values(manager.getPresenceStates() ?? {}).some(
          (state) => state.kind === 'session' && state.sessionId === 'synthetic-session-0'
        )
      ).toBe(true);
      finish[1]?.resolve();
      expect(await second).toBe('accepted');
      expect(destroyed).toBe(true);
    } finally {
      for (const gate of finish) gate.resolve();
      await Promise.allSettled(second ? [first, second] : [first]);
      monitorAttach.mockRestore();
      mocks.repoCreate.mockReset();
      mocks.cliHttpFetch.mockReset();
    }
  });

  it.each(['transport', 'repo', 'presence', 'data-plane'] as const)(
    'allows the next command after %s cleanup fails',
    async (failedPhase) => {
      const failure = new Error(`Synthetic ${failedPhase} cleanup failure`);
      const managers: LoroDocumentManager[] = [];
      const repos: { destroyed: boolean }[] = [];
      mocks.repoCreate.mockImplementation(async () => {
        const state = { destroyed: false };
        const first = repos.length === 0;
        repos.push(state);
        return {
          joinMetaRoom: async () => createMetaSubscription(),
          addTransport: mocks.repoAddTransport,
          removeTransport: async () => {
            if (first && failedPhase === 'transport') throw failure;
          },
          transportRooms: mocks.repoTransportRooms,
          destroy: async () => {
            if (first && failedPhase === 'repo') throw failure;
            state.destroyed = true;
          },
        };
      });
      mocks.cliHttpFetch.mockImplementation(async () =>
        Response.json({
          token: 'synthetic-streams-token',
          expiresIn: 900,
          gatewayBaseUrl: mocks.streamsGatewayBaseUrl,
        })
      );
      const monitorAttach = vi
        .spyOn(CliMachineMonitorRuntime.prototype, 'attachStreams')
        .mockResolvedValue(undefined);
      const auth = {
        token: 'synthetic-cleanup-token',
        userId: 'user-1',
        userName: 'Synthetic User',
        userEmail: 'synthetic@example.test',
        machineId: 'synthetic-machine' as MachineId,
        machineName: 'Synthetic Machine',
      };
      const workspace = {
        id: `workspace-cleanup-${failedPhase}`,
        slug: 'synthetic',
        name: 'Synthetic',
        role: 'owner',
      };
      const run = () =>
        withWorkspaceManager(auth, workspace, 'synthetic-cleanup', async (manager) => {
          if (failedPhase === 'presence' && managers.length === 0) failNextPresenceClose = failure;
          if (failedPhase === 'data-plane' && managers.length === 0) {
            // Fails before presence would stop; the owner must not be left live.
            const server = Reflect.get(manager, 'localLoroDataPlaneServer') as {
              disposeLegacy: () => Promise<void>;
            };
            server.disposeLegacy = async () => {
              throw failure;
            };
          }
          managers.push(manager);
          manager.publishSessionPresence(
            'synthetic-next-session' as SessionId,
            auth.machineId,
            SessionStatusFactory.running()
          );
          expect(
            Object.values(manager.getPresenceStates() ?? {}).some(
              (state) => state.kind === 'session' && state.sessionId === 'synthetic-next-session'
            )
          ).toBe(true);
          return 'accepted';
        });
      try {
        expect(await run()).toBe('accepted');
        // A failed presence release used to retain the owner and refuse this command.
        expect(await run()).toBe('accepted');
        expect(managers[1]).not.toBe(managers[0]);
        expect(repos[1]?.destroyed).toBe(true);
      } finally {
        failNextPresenceClose = undefined;
        monitorAttach.mockRestore();
        mocks.repoCreate.mockReset();
        mocks.cliHttpFetch.mockReset();
      }
    }
  );

  it('does not build a remote transport when repo creation fails', async () => {
    mocks.repoCreate.mockRejectedValueOnce(new Error('repo create failed'));

    await expect(
      LoroDocumentManager.create('workspace-1' as WorkspaceId, 'user-1', createSilentLogger(), {
        attachRemoteOnCreate: true,
        streamsTokens: testStreamsTokens,
      })
    ).rejects.toThrow('repo create failed');

    // The remote transport is attached only after the local repo exists.
    expect(mocks.transportOptions).toHaveLength(0);
    expect(mocks.transportClose).toHaveBeenCalledTimes(0);
    expect(mocks.sqliteClose).toHaveBeenCalledTimes(1);
  });

  it('fails create and destroys the repo when joining the meta room fails', async () => {
    const repoDestroy = vi.fn(async () => {});
    const joinMetaRoom = vi.fn(async () => {
      throw new Error('join meta failed');
    });

    mocks.repoCreate.mockResolvedValueOnce({
      joinMetaRoom,
      destroy: repoDestroy,
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    });

    await expect(
      LoroDocumentManager.create('workspace-2' as WorkspaceId, 'user-1', createSilentLogger(), {
        attachRemoteOnCreate: true,
        streamsTokens: testStreamsTokens,
      })
    ).rejects.toThrow('join meta failed');

    expect(joinMetaRoom).toHaveBeenCalledTimes(1);
    expect(repoDestroy).toHaveBeenCalledTimes(1);
    expect(mocks.transportOptions).toHaveLength(0);
  });

  it('fails create when the streams token cannot be fetched with attachRemoteOnCreate', async () => {
    const repoDestroy = vi.fn(async () => {});
    const repo = {
      destroy: repoDestroy,
      joinMetaRoom: vi.fn(async () => createMetaSubscription()),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    };
    mocks.streamsGetToken.mockRejectedValueOnce(new Error('network down'));
    mocks.repoCreate.mockResolvedValueOnce(repo);

    // One-shot callers need durable cloud sync; a silent local-only fallback
    // would strand their writes, so create must surface the failure.
    await expect(
      LoroDocumentManager.create(
        'workspace-local-only' as WorkspaceId,
        'user-1',
        createSilentLogger(),
        { attachRemoteOnCreate: true, streamsTokens: testStreamsTokens }
      )
    ).rejects.toThrow('network down');

    expect(mocks.transportOptions).toHaveLength(0);
    expect(repoDestroy).toHaveBeenCalledTimes(1);
  });

  it('continues in degraded mode when meta room sync times out', async () => {
    process.env.LODY_LORO_SYNC_META_TIMEOUT_MS = '1';
    const deadlineStarted = Promise.withResolvers<void>();
    const deadline = Promise.withResolvers<never>();
    const withTimeout = timeoutUtils.withTimeout;
    vi.spyOn(timeoutUtils, 'withTimeout').mockImplementation((promise, timeoutMs, message) => {
      if (timeoutMs !== 1 || !String(message).includes('phase=initial'))
        return withTimeout(promise, timeoutMs, message);
      deadlineStarted.resolve();
      return Promise.race([promise, deadline.promise]);
    });

    const unsubscribe = vi.fn();
    const repoDestroy = vi.fn(async () => {});
    let resolveMetaSync: (() => void) | undefined;
    const firstSyncedWithRemote = new Promise<void>((resolve) => {
      resolveMetaSync = resolve;
    });

    mocks.repoCreate.mockResolvedValueOnce({
      joinMetaRoom: async () => createMetaSubscription({ unsubscribe, firstSyncedWithRemote }),
      destroy: repoDestroy,
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    });

    const opening = LoroDocumentManager.create(
      'workspace-3' as WorkspaceId,
      'user-1',
      createSilentLogger(),
      { attachRemoteOnCreate: true, streamsTokens: testStreamsTokens }
    );

    await deadlineStarted.promise;
    deadline.reject(new Error('Synthetic meta-sync deadline'));
    const manager = await opening;

    try {
      // Initial sync timed out — create returns a usable manager in degraded mode.
      expect(manager.hasCompletedInitialMetaSync()).toBe(false);
      expect(repoDestroy).toHaveBeenCalledTimes(0);
      expect(mocks.repoAddTransport).toHaveBeenCalledTimes(1);
      expect(mocks.repoAddTransport).toHaveBeenCalledWith('streams', expect.anything(), {
        ephemeral: true,
      });
      expect(mocks.transportOptions).toHaveLength(1);

      // Once the meta room syncs, an explicit wait succeeds and flips the flag.
      resolveMetaSync?.();
      await expect(
        manager.waitUntilMetaSynced({ timeoutMs: 100, reason: 'test-recovery' })
      ).resolves.toBe(true);
      expect(manager.hasCompletedInitialMetaSync()).toBe(true);
      expect(unsubscribe).toHaveBeenCalledTimes(0);
    } finally {
      await manager.cleanUp({ fast: true });
    }
  });

  it('creates minimal encrypted presence locally and joins its remote room without other side channels', async () => {
    const repo = {
      joinMetaRoom: async () => createMetaSubscription(),
      destroy: async () => {},
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    };
    mocks.repoCreate.mockResolvedValueOnce(repo);
    const manager = await LoroDocumentManager.create(
      'workspace-minimal' as WorkspaceId,
      'user-1',
      createSilentLogger(),
      {
        streamsTokens: testStreamsTokens,
        encryptedWorkspace: {
          repositoryDirectory: path.join(tempHomeDir!, 'encrypted-repo'),
          content: {
            mode: 'protected',
            namespace: 'synthetic',
            resolve: () => {
              throw new Error('unused');
            },
            snapshotUpload: { canUpload: () => false },
          },
          bucketId: () => 'protected-bucket',
          refresh: async () => {},
          close: async () => {},
        },
      }
    );
    try {
      // No remote room proves no absence, even though local entries are already authored.
      expect(await manager.getMachinePresenceView({ timeoutMs: 1 })).toEqual({
        online: new Set(),
        synced: false,
      });
      manager.publishSessionPresence(
        '01020304-1111-4222-8333-010203040507' as SessionId,
        '01020304-1111-4222-8333-010203040508' as MachineId,
        {
          type: 'initializing',
          stage: 'acp',
          detail: 'private path',
        }
      );
      expect(Object.values(manager.getPresenceStates() ?? {})).toEqual([
        {
          kind: 'session',
          sessionId: '01020304-1111-4222-8333-010203040507',
          machineId: '01020304-1111-4222-8333-010203040508',
          instanceId: '01020304-1111-4222-8333-010203040506',
          updatedAt: expect.any(Number),
          status: { type: 'initializing', stage: 'acp' },
        },
      ]);
      await manager.attachRemoteStreamsTransport();
      // The real owner has joined; absent remote machine heartbeats now form a known empty set.
      expect(await manager.getMachinePresenceView({ timeoutMs: 100 })).toEqual({
        online: new Set(),
        synced: true,
      });
      expect(repo.addTransport).toHaveBeenCalledWith('streams', expect.anything(), {
        ephemeral: true,
      });
    } finally {
      await manager.cleanUp({ fast: true });
    }
  });

  it('configures zstd snapshot codec on the streams transport adapter', async () => {
    mocks.repoCreate.mockResolvedValueOnce({
      joinMetaRoom: vi.fn(async () => createMetaSubscription()),
      destroy: vi.fn(async () => {}),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    });

    const manager = await LoroDocumentManager.create(
      'workspace-4' as WorkspaceId,
      'user-1',
      createSilentLogger(),
      { attachRemoteOnCreate: true, streamsTokens: testStreamsTokens }
    );

    expect(mocks.transportOptions).toHaveLength(1);
    expect(mocks.transportOptions[0]).toMatchObject({
      baseUrl: mocks.streamsGatewayBaseUrl,
      snapshotCodec: {
        compress: expect.any(Function),
        decompress: expect.any(Function),
      },
    });
    // The adapter may wrap the command store to report cursor misses.
    // A save without persisted document data must still stay private.
    const { persistence } = mocks.transportOptions[0] as {
      persistence: { documentRemoteCursorStore: RemoteCursorStore };
    };
    const shared = manager['sqliteRepoStore']!.sharedDocumentRemoteCursorStore;
    const streamUrl = mocks.streamsGatewayBaseUrl + '/ds/lody/session';
    const original = {
      streamUrl,
      nextOffset: '00000000000000000001',
      serverLowerBoundVersion: { '1': 1 },
      updatedAtMs: 1,
    };
    const next = { ...original, nextOffset: '00000000000000000002' };
    await shared.save(original);
    await persistence.documentRemoteCursorStore.save(next);
    expect(await persistence.documentRemoteCursorStore.load(streamUrl)).toEqual(next);
    expect(await shared.load(streamUrl)).toEqual(original);

    await manager.cleanUp({ fast: true });
  });

  it('keeps process-wide Streams diagnostics out of workspace loggers and follows the root sink', async () => {
    const records: Array<{ sink: string; level: string; message: unknown }> = [];
    const captureLogger = (sink: string): Logger => ({
      ...createSilentLogger(),
      debug: (message) => records.push({ sink, level: 'debug', message }),
      child: () => captureLogger(sink),
    });
    let root = captureLogger('process-before');
    const rootGetter = vi.spyOn(logging, 'getLogger').mockImplementation(() => root);
    // Keep independent live rooms from issuing requests into the diagnostic fetch fixture.
    const suggestionsAttach = vi
      .spyOn(CliPromptSuggestions.prototype, 'attachStreams')
      .mockResolvedValue(undefined);
    const monitorAttach = vi
      .spyOn(CliMachineMonitorRuntime.prototype, 'attachStreams')
      .mockResolvedValue(undefined);
    const managers: LoroDocumentManager[] = [];
    const consoleOutput: unknown[][] = [];
    diagnosticConsoleSink = (...args) => consoleOutput.push(args);
    const response = new Response('missing', { status: 404 });
    const fetchInputs: Array<[Parameters<typeof fetch>[0], RequestInit | undefined]> = [];
    diagnosticFetch = async (input, init) => {
      fetchInputs.push([input, init]);
      return response;
    };
    let installedConsole: typeof console.error | undefined;
    let installedFetch: typeof fetch | undefined;

    try {
      for (const workspaceId of ['workspace-a', 'workspace-b']) {
        mocks.repoCreate.mockResolvedValueOnce({
          joinMetaRoom: vi.fn(async () => createMetaSubscription()),
          destroy: vi.fn(async () => {}),
          addTransport: mocks.repoAddTransport,
          removeTransport: mocks.repoRemoveTransport,
          transportRooms: mocks.repoTransportRooms,
        });
        managers.push(
          await LoroDocumentManager.create(
            workspaceId as WorkspaceId,
            'user-1',
            captureLogger(workspaceId),
            { attachRemoteOnCreate: true, streamsTokens: testStreamsTokens }
          )
        );
        installedConsole ??= console.error;
        installedFetch ??= globalThis.fetch;
        expect(console.error).toBe(installedConsole);
        expect(globalThis.fetch).toBe(installedFetch);
        // Both records concern A, including the one emitted after B attaches.
        console.error('[streams-crdt] local append failed', {
          streamUrl: 'https://streams.example.test/ds/workspace-a%3As%3Asession-1',
        });
      }

      root = captureLogger('process-after');
      console.error('[loro-repo] synthetic failure', 'detail');
      const url = new URL(
        'https://synthetic-user:synthetic-password@streams.example.test/ds/workspace-a?token=synthetic-secret'
      );
      const init = { method: 'POST' };
      expect(await fetch(url, init)).toBe(response);
      expect(fetchInputs).toEqual([[url, init]]);
      expect(await response.text()).toBe('missing');

      expect(
        records.filter(
          ({ message }) => typeof message === 'string' && message.startsWith('[loro-streams-diag]')
        )
      ).toEqual([
        ...['process-before', 'process-before'].map((sink) => ({
          sink,
          level: 'debug',
          message:
            '[loro-streams-diag] [streams-crdt] local append failed {"streamUrl":"https://streams.example.test/ds/workspace-a%3As%3Asession-1"}',
        })),
        {
          sink: 'process-after',
          level: 'debug',
          message: '[loro-streams-diag] [loro-repo] synthetic failure detail',
        },
        {
          sink: 'process-after',
          level: 'debug',
          message:
            '[loro-streams-diag] HTTP 404 from Streams API: POST https://streams.example.test/ds/workspace-a?token=REDACTED',
        },
      ]);

      const count = records.length;
      expect(await fetch('https://other.example.test/missing')).toBe(response);
      const success = new Response('ok');
      diagnosticFetch = async () => success;
      expect(await fetch(url)).toBe(success);
      const failure = new Error('synthetic fetch failure');
      diagnosticFetch = async () => {
        throw failure;
      };
      await expect(fetch(url)).rejects.toBe(failure);
      expect(records).toHaveLength(count);
      const unrelated = { message: 'ordinary error' };
      console.error('other library', unrelated);
      expect(consoleOutput).toEqual([['other library', unrelated]]);
    } finally {
      for (const manager of managers) await manager.cleanUp({ fast: true });
      diagnosticConsoleSink = undefined;
      diagnosticFetch = undefined;
      monitorAttach.mockRestore();
      suggestionsAttach.mockRestore();
      rootGetter.mockRestore();
    }
  });

  it('marks initial meta sync as ready when startup sync succeeds', async () => {
    const waitUntilSynced = vi.fn(async () => {});
    const syncedListener = vi.fn();

    mocks.repoCreate.mockResolvedValueOnce({
      joinMetaRoom: vi.fn(async () => createMetaSubscription({ waitUntilSynced })),
      destroy: vi.fn(async () => {}),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    });

    const manager = await LoroDocumentManager.create(
      'workspace-5' as WorkspaceId,
      'user-1',
      createSilentLogger(),
      { attachRemoteOnCreate: true, streamsTokens: testStreamsTokens }
    );

    expect(manager.hasCompletedInitialMetaSync()).toBe(true);
    await expect(manager.waitForInitialMetaSync({ timeoutMs: 1 })).resolves.toBe(true);

    manager.onMetaRoomSynced(syncedListener);
    await Promise.resolve();
    await Promise.resolve();

    // Create's attach path confirmed pending writes exactly once; the listener
    // attached afterwards must not fire retroactively.
    expect(waitUntilSynced).toHaveBeenCalledTimes(1);
    expect(syncedListener).not.toHaveBeenCalled();

    await manager.cleanUp({ fast: true });
  });

  it('starts local-first without attaching Streams by default', async () => {
    const repoDestroy = vi.fn(async () => {});
    mocks.repoCreate.mockResolvedValueOnce({
      joinMetaRoom: vi.fn(async () => createMetaSubscription()),
      destroy: repoDestroy,
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    });

    const manager = await LoroDocumentManager.create(
      'workspace-local-first' as WorkspaceId,
      'user-1',
      createSilentLogger()
    );

    expect(mocks.streamsGetToken).not.toHaveBeenCalled();
    expect(mocks.transportOptions).toHaveLength(0);
    // Local-first create registers no transport: rooms stay pending/detached
    // until the remote bridge attaches Streams.
    expect(mocks.repoAddTransport).not.toHaveBeenCalled();

    await manager.cleanUp({ fast: true });
    expect(repoDestroy).toHaveBeenCalledTimes(1);
  });

  it('sweeps rooms via repo.reconnect on the healthy watchdog tick', async () => {
    // The healthy-path watchdog now runs a pure room sweep (repo.reconnect with
    // resetBackoff:false) instead of early-returning, so a doc/flock room stuck
    // in 'error' behind a healthy transport+meta is rejoined without a daemon
    // restart. See connection-recovery.ts sweepRooms + connection-recovery.test.ts.
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '10';
    const joinMetaRoom = vi.fn(async () => createMetaSubscription());
    const repoReconnect = vi.fn(async () => {});

    mocks.repoCreate.mockResolvedValueOnce({
      joinMetaRoom,
      reconnect: repoReconnect,
      destroy: vi.fn(async () => {}),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    });

    const manager = await LoroDocumentManager.create(
      'workspace-7' as WorkspaceId,
      'user-1',
      createSilentLogger()
    );

    await Promise.resolve();
    repoReconnect.mockClear();
    joinMetaRoom.mockClear();

    await vi.advanceTimersByTimeAsync(35);

    expect(repoReconnect).toHaveBeenCalled();
    expect(repoReconnect).toHaveBeenCalledWith({ resetBackoff: false, timeout: 10_000 });
    // A healthy sweep must skip the meta-ready ceremony so it never re-fires
    // meta-synced listeners (provider registration / Code Collab reconcile).
    expect(joinMetaRoom).not.toHaveBeenCalled();

    await manager.cleanUp({ fast: true });
  });

  it('closes sibling documents and stores after a document fails, and retries remain possible', async () => {
    const events: string[] = [];
    const repo = {
      destroy: async () => {
        events.push('repo');
      },
    } as unknown as LoroDocumentManager['repo'];
    const manager = new LoroDocumentManager({
      repo,
      workspaceId: 'cleanup-failure' as WorkspaceId,
      userId: 'user-1',
      metaSub: createMetaSubscription(),
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
    });
    const failed = 'unsaved-session' as SessionId;
    manager.sessions.set(failed, {
      destroy: async () => {
        events.push('failed');
        throw new Error('disk full');
      },
    } as never);
    manager.sessions.set(
      'sibling' as SessionId,
      {
        destroy: async () => {
          events.push('sibling');
        },
      } as never
    );
    manager.machine = {
      destroy: async () => {
        events.push('machine');
        throw Object.assign(new Error('private detail TOKEN=synthetic-secret'), { code: 'EACCES' });
      },
    } as never;
    Object.assign(manager, {
      encryptedWorkspace: {
        close: async () => {
          events.push('encrypted');
        },
      },
    });
    const failure = await manager.cleanUp({ fast: true }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors[0].message).toContain(failed);
    expect((failure as Error).message).toContain('Session unsaved-session: disk is full');
    expect((failure as Error).message).toContain('Machine document: permission denied');
    expect((failure as Error).message).toContain('persistence unconfirmed');
    expect((failure as Error).message).not.toContain('synthetic-secret');
    expect(events).toEqual(['failed', 'sibling', 'machine', 'repo', 'encrypted']);
    await manager.cleanUp({ fast: true });
    expect(manager.getConnectedRoomCount()).toBe(0);
  });

  it('cleans up the local workspace independently of Roost streams sync drain', async () => {
    const syncDrain = Promise.withResolvers<void>();
    const stages: string[] = [];
    const manager = new LoroDocumentManager({
      repo: {
        destroy: async () => {
          stages.push('repo');
        },
      } as unknown as LoroDocumentManager['repo'],
      workspaceId: 'cleanup-roost' as WorkspaceId,
      userId: 'user-1',
      metaSub: createMetaSubscription(),
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
    });
    Object.assign(manager, {
      roostCloudHistory: {
        sync: { close: () => syncDrain.promise },
        unsubscribe: () => stages.push('unsubscribe'),
        unsubscribeOnline: () => stages.push('unsubscribeOnline'),
      },
      localLoroDataPlaneServer: {
        disposeLegacy: async () => {
          stages.push('data plane');
        },
      },
      presenceRuntime: {
        stop: async () => {
          stages.push('presence');
        },
      },
    });
    vi.useFakeTimers();
    const cleanup = manager.cleanUp({ fast: true }).then(() => stages.push('complete'));
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(stages).toEqual([
        'unsubscribe',
        'unsubscribeOnline',
        'data plane',
        'presence',
        'repo',
        'complete',
      ]);
    } finally {
      syncDrain.resolve();
      await cleanup;
      vi.useRealTimers();
    }
  });

  it('surfaces fast-settling and previously latched encrypted Roost drain failures from cleanUp', async () => {
    const makeEncryptedManager = () =>
      new LoroDocumentManager({
        repo: { destroy: async () => {} } as unknown as LoroDocumentManager['repo'],
        workspaceId: 'cleanup-encrypted-roost' as WorkspaceId,
        userId: 'user-1',
        metaSub: createMetaSubscription(),
        logger: createSilentLogger(),
        initialTransportStatus: 'connected',
        initialMetaSyncPromise: Promise.resolve(true),
        initialMetaSyncCompleted: true,
        encryptedWorkspace: {
          bucketId: () => 'lody-ec',
          close: async () => {},
        } as never,
      });

    const fastFailManager = makeEncryptedManager();
    const releaseCatalog = Promise.withResolvers<void>();
    Object.assign(fastFailManager, {
      catalogSync: {
        close: async () => {
          await releaseCatalog.promise;
        },
      },
      roostCloudHistory: {
        sync: {
          close: async () => {
            throw new Error('fast-roost-drain-failure');
          },
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    const fastCleanup = fastFailManager.cleanUp();
    await Promise.resolve();
    await Promise.resolve();
    releaseCatalog.resolve();
    await expect(fastCleanup).rejects.toThrow(/Roost cloud history drain/);

    const priorFailManager = makeEncryptedManager();
    Object.assign(priorFailManager, {
      roostCloudHistory: {
        sync: {
          pendingWork: () => [],
          close: async () => {
            throw new Error('prior-pause-drain-failure');
          },
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    await (
      priorFailManager as unknown as { pauseRoostCloudHistory: () => Promise<void> }
    ).pauseRoostCloudHistory();
    await expect(priorFailManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
  });

  it('reports the presence release timeout retained inside the Effect cause', async () => {
    const manager = new LoroDocumentManager({
      repo: { destroy: async () => {} } as unknown as LoroDocumentManager['repo'],
      workspaceId: 'cleanup-presence' as WorkspaceId,
      userId: 'user-1',
      metaSub: createMetaSubscription(),
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
    });
    const presenceFailure = new WorkspacePresenceLegacyFailure(
      Cause.fail(
        new PresenceReleaseFailed({
          cause: Cause.fail(new Cause.TimeoutError()),
          owner: {} as never,
          generation: 1,
        })
      )
    );
    Object.assign(manager, {
      catalogSync: {
        close: async () => {
          throw new Error('unclassified failure with TOKEN=synthetic-secret');
        },
      },
      presenceRuntime: {
        stop: async () => {
          throw presenceFailure;
        },
      },
    });

    const failure = await manager.cleanUp({ fast: true }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as Error).message).toContain(
      'Catalog subscriptions: underlying reason unavailable'
    );
    expect((failure as Error).message).toContain('Presence release: timed out');
    expect((failure as Error).message).not.toContain('synthetic-secret');
    expect((failure as AggregateError).errors[1].cause).toBe(presenceFailure);
  });

  it('settles a queued manual reconnect when cleanup runs first', async () => {
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';

    let resolveMetaSync: (() => void) | undefined;
    const firstSyncedWithRemote = new Promise<void>((resolve) => {
      resolveMetaSync = resolve;
    });
    const metaSub = createMetaSubscription({
      firstSyncedWithRemote,
      status: 'joined',
      onStatusChange: vi.fn(() => vi.fn()),
    });
    const repo = {
      destroy: vi.fn(async () => {}),
      joinMetaRoom: vi.fn(async () => metaSub),
      reconnect: vi.fn(async () => {}),
    } as unknown as LoroDocumentManager['repo'];
    const manager = new LoroDocumentManager({
      repo,
      workspaceId: 'workspace-8' as WorkspaceId,
      userId: 'user-1',
      metaSub,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(false),
      initialMetaSyncCompleted: false,
    });

    await Promise.resolve();
    const reconnectPromise = manager.reconnectTransport();
    const cleanupPromise = manager.cleanUp({ fast: true });
    const reconnectResult = await Promise.race([
      reconnectPromise.then(() => 'settled'),
      new Promise<'timed-out'>((resolve) => {
        setTimeout(() => resolve('timed-out'), 100);
      }),
    ]);

    resolveMetaSync?.();
    await cleanupPromise;
    await reconnectPromise;
    expect(reconnectResult).toBe('settled');
  });

  it('does not confirm a remote document sync when Streams is not attached', async () => {
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
    const metaSub = createMetaSubscription();
    const sync = vi.fn(async () => {});
    const repo = {
      destroy: vi.fn(async () => {}),
      joinMetaRoom: vi.fn(async () => metaSub),
      reconnect: vi.fn(async () => {}),
      sync,
    } as unknown as LoroDocumentManager['repo'];
    const manager = new LoroDocumentManager({
      repo,
      workspaceId: 'workspace-remote-doc-sync' as WorkspaceId,
      userId: 'user-1',
      metaSub,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
    });

    await expect(manager.syncRemoteDocOrThrow('session-session-1')).rejects.toThrow(
      'Remote Streams transport is not attached'
    );
    expect(sync).not.toHaveBeenCalled();
    await manager.cleanUp({ fast: true });
  });

  it('rejects a remote document confirmation when Streams detaches during sync', async () => {
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
    const metaSub = createMetaSubscription();
    let releaseSync!: () => void;
    let markSyncStarted!: () => void;
    const syncStarted = new Promise<void>((resolve) => {
      markSyncStarted = resolve;
    });
    const syncRelease = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const repo = {
      destroy: vi.fn(async () => {}),
      joinMetaRoom: vi.fn(async () => metaSub),
      reconnect: vi.fn(async () => {}),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: vi.fn(() => []),
      sync: vi.fn(async () => {
        markSyncStarted();
        await syncRelease;
      }),
    } as unknown as LoroDocumentManager['repo'];
    const manager = new LoroDocumentManager({
      repo,
      workspaceId: 'workspace-remote-doc-sync-race' as WorkspaceId,
      userId: 'user-1',
      metaSub,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
      remoteStreamsAttached: true,
    });

    const confirmation = manager.syncRemoteDocOrThrow('session-session-1');
    await syncStarted;
    await manager.detachRemoteStreamsTransport();
    releaseSync();

    await expect(confirmation).rejects.toThrow(
      'Remote Streams transport changed during document sync'
    );
    await manager.cleanUp({ fast: true });
  });

  it('shares one Flock document sync between concurrent callers and starts a fresh one after', async () => {
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
    const metaSub = createMetaSubscription();
    let releaseSync!: () => void;
    let markSyncStarted!: () => void;
    const syncStarted = new Promise<void>((resolve) => {
      markSyncStarted = resolve;
    });
    const syncRelease = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const sync = vi.fn(async () => {
      markSyncStarted();
      await syncRelease;
      return { ok: true, outcome: 'no-route', transports: [] } satisfies RepoSyncReport;
    });
    const repo = {
      destroy: vi.fn(async () => {}),
      joinMetaRoom: vi.fn(async () => metaSub),
      reconnect: vi.fn(async () => {}),
      sync,
    } as unknown as LoroDocumentManager['repo'];
    const manager = new LoroDocumentManager({
      repo,
      workspaceId: 'workspace-flock-sync-coalesce' as WorkspaceId,
      userId: 'user-1',
      metaSub,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
    });

    const docId = 'workspace-flock-sync-coalesce:wf:workspace';
    const first = manager.syncFlockDocOrThrow(docId, { reason: 'a' });
    await syncStarted;
    const joined = manager.syncFlockDocOrThrow(docId, { reason: 'b' });
    // A different document is never folded into the in-flight attempt.
    const other = manager.syncFlockDocOrThrow(`${docId}-other`, { reason: 'c' });
    expect(sync).toHaveBeenCalledTimes(2);

    releaseSync();
    await Promise.all([first, joined, other]);

    // The entry is dropped once it settles, so a later caller syncs for real.
    await manager.syncFlockDocOrThrow(docId, { reason: 'd' });
    expect(sync).toHaveBeenCalledTimes(3);
    await manager.cleanUp({ fast: true });
  });

  it.each([false, true])(
    'allows ordinary no-route reads but confirms strict reads only without cloud sync (cloud=%s)',
    async (cloudEnabled) => {
      process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
      const { LoroRepo } = await vi.importActual<typeof import('loro-repo')>('loro-repo');
      const repo = await LoroRepo.create({});
      const manager = new LoroDocumentManager({
        repo,
        workspaceId: 'workspace-flock-no-route' as WorkspaceId,
        userId: 'user-1',
        metaSub: null,
        logger: createSilentLogger(),
        initialTransportStatus: 'connected',
        streamsTokens: cloudEnabled ? testStreamsTokens : null,
      });

      try {
        const docId = 'workspace-flock-no-route:wf:machine';
        expect(await repo.sync({ scope: 'doc', flockDocIds: [docId] })).toEqual({
          ok: true,
          outcome: 'no-route',
          transports: [],
        });
        await expect(manager.syncMetaOrThrow()).resolves.toBeUndefined();
        const metaConfirmation = manager.syncMetaOrThrow({ requireRemoteConfirmation: true });
        if (cloudEnabled) {
          await expect(metaConfirmation).rejects.toMatchObject({
            cause: { message: 'No remote Streams route confirmed metadata synchronization' },
          });
        } else {
          await expect(metaConfirmation).resolves.toBeUndefined();
        }
        await expect(manager.syncFlockDocOrThrow(docId)).resolves.toBeUndefined();
        const confirmation = manager.syncFlockDocOrThrow(docId, {
          requireRemoteConfirmation: true,
        });
        if (cloudEnabled) {
          await expect(confirmation).rejects.toMatchObject({
            cause: expect.objectContaining({
              _tag: 'FlockSyncUnavailableError',
              reason: 'no-route',
            }),
          });
        } else {
          await expect(confirmation).resolves.toBeUndefined();
        }
      } finally {
        await manager.cleanUp({ fast: true });
      }
    }
  );

  it('allows ordinary partial reports but preserves permanent failure for strict reads', async () => {
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
    const { LoroRepo } = await vi.importActual<typeof import('loro-repo')>('loro-repo');
    const { StreamsTransportAdapter } = await vi.importActual<
      typeof import('loro-repo/transport/streams')
    >('loro-repo/transport/streams');
    const repo = await LoroRepo.create({});
    const failure = new RepoTransportError('Synthetic rejected credentials', {
      code: 'unauthorized',
      phase: 'sync',
      retryable: false,
    });
    for (const transportId of ['streams', 'secondary']) {
      const adapter = new StreamsTransportAdapter({
        bucketId: 'test-bucket',
        auth: async () => 'test-token',
        persistence: { mode: 'ephemeral' },
      });
      vi.spyOn(adapter, 'syncFlockDoc').mockResolvedValue(
        transportId === 'streams' ? { ok: false, error: failure } : { ok: true }
      );
      await repo.addTransport(transportId, adapter);
    }
    const manager = new LoroDocumentManager({
      repo,
      workspaceId: 'workspace-flock-partial' as WorkspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
    });

    try {
      await expect(
        manager.syncFlockDocOrThrow('workspace-flock-partial:wf:machine')
      ).resolves.toBeUndefined();
      const error = await manager
        .syncFlockDocOrThrow('workspace-flock-partial:wf:machine', {
          requireRemoteConfirmation: true,
        })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      const cause = error instanceof Error ? error.cause : undefined;
      expect(cause).toBeInstanceOf(RepoSyncError);
      if (!(cause instanceof RepoSyncError)) throw new Error('Missing typed sync report');
      expect(cause.report.outcome).toBe('partial');
      expect(
        cause.report.transports.find((transport) => transport.transportId === 'streams')
      ).toMatchObject({ ok: false, failures: [{ error: failure }] });
    } finally {
      await manager.cleanUp({ fast: true });
    }
  });

  it('awaits Roost drain before closing Streams tokens on detach, fails sync while paused, and respects bounded drain on reattach', async () => {
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
    const workspaceId = 'workspace-roost-reattach' as WorkspaceId;
    const sessionId = 'unfinished-roost-session' as SessionId;
    const removedId = 'removed-roost-session' as SessionId;
    const events: string[] = [];
    const closeGate = Promise.withResolvers<void>();
    const manager = new LoroDocumentManager({
      repo: {
        destroy: async () => {},
        addTransport: mocks.repoAddTransport,
        removeTransport: mocks.repoRemoveTransport,
        transportRooms: mocks.repoTransportRooms,
      } as unknown as LoroDocumentManager['repo'],
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
      presenceRuntime: await createCliPresenceRuntimeLegacy(workspaceId),
      streamsTokens: testStreamsTokens,
      sqliteRepoStore: await createCliSqliteRepoStore(workspaceId),
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
    });
    Object.assign(manager, {
      remoteStreamsTokens: {
        legacy: {
          close: async () => {
            events.push('tokens-closed');
          },
        },
      },
      roostCloudHistoryMachineId: 'synthetic-machine',
      roostCloudHistory: {
        sync: {
          pendingWork: () => new Map([[sessionId, false]]),
          close: async () => {
            await closeGate.promise;
            events.push('roost-closed');
          },
        },
        pending: new Map(),
        unsubscribe: () => {},
        createSync: () => ({
          enqueue: () => {},
          remove: () => {},
          close: async () => {},
        }),
      },
    });
    try {
      const detaching = manager.detachRemoteStreamsTransport();
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toEqual([]);
      const syncWhilePaused = await (
        manager as unknown as {
          syncRoostCloudHistory: (id: SessionId) => Promise<boolean>;
        }
      ).syncRoostCloudHistory(sessionId);
      expect(syncWhilePaused).toBe(false);
      closeGate.resolve();
      await detaching;
      expect(events).toEqual(['roost-closed', 'tokens-closed']);
    } finally {
      closeGate.resolve();
      await manager.cleanUp({ fast: true });
    }

    const upload = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const pending: { id: SessionId; removed: boolean }[] = [];
    const boundedManager = new LoroDocumentManager({
      repo: {
        destroy: async () => {},
        addTransport: mocks.repoAddTransport,
        removeTransport: mocks.repoRemoveTransport,
        transportRooms: mocks.repoTransportRooms,
      } as unknown as LoroDocumentManager['repo'],
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
      presenceRuntime: await createCliPresenceRuntimeLegacy(workspaceId),
      streamsTokens: testStreamsTokens,
      sqliteRepoStore: await createCliSqliteRepoStore(workspaceId),
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
    });
    Object.assign(boundedManager, {
      roostCloudHistoryDrainBudgetMs: 0,
      roostCloudHistoryMachineId: 'synthetic-machine',
      roostCloudHistory: {
        sync: {
          pendingWork: () =>
            new Map([
              [sessionId, false],
              [removedId, true],
            ]),
          close: () => upload.promise,
        },
        pending: new Map(),
        unsubscribe: () => {},
        createSync: () => ({
          enqueue: (id: SessionId) => pending.push({ id, removed: false }),
          remove: (id: SessionId) => {
            pending.push({ id, removed: true });
            resumed.resolve();
          },
          close: async () => {},
        }),
      },
    });
    try {
      await boundedManager.detachRemoteStreamsTransport();
      await boundedManager.attachRemoteStreamsTransport();
      expect(pending).toEqual([]);
      upload.resolve();
      await resumed.promise;
      expect(pending).toEqual([
        { id: sessionId, removed: false },
        { id: removedId, removed: true },
      ]);
    } finally {
      upload.resolve();
      await boundedManager.cleanUp({ fast: true });
    }
  });

  it('routes idle historical Roost sessions to local-only backlog probes on startup and cold meta bootstrap while waking active turns', async () => {
    const workspaceId = 'workspace-roost-demand' as WorkspaceId;
    const machineId = 'machine-roost-demand';
    const idleHistId = 'hist-idle-roost' as SessionId;
    const activeStartId = 'active-start-roost' as SessionId;
    const coldMetaIdleId = 'cold-meta-idle-roost' as SessionId;
    const liveTurnId = 'live-turn-roost' as SessionId;
    let observerCallback: ((event: unknown) => void) | undefined;

    const probed: SessionId[] = [];
    const woken: SessionId[] = [];
    const enqueued: SessionId[] = [];
    const { RoostStreamsSyncLegacy } = await import('../src/session/roost-streams-sync');
    const probeSpy = vi
      .spyOn(RoostStreamsSyncLegacy.prototype, 'enqueueIfPendingLocal')
      .mockImplementation((id) => {
        probed.push(id);
      });
    const wakeSpy = vi.spyOn(RoostStreamsSyncLegacy.prototype, 'wake').mockImplementation((id) => {
      woken.push(id);
    });
    const enqueueSpy = vi
      .spyOn(RoostStreamsSyncLegacy.prototype, 'enqueue')
      .mockImplementation((id) => {
        enqueued.push(id);
      });

    const removed: SessionId[] = [];
    const removeSpy = vi
      .spyOn(RoostStreamsSyncLegacy.prototype, 'remove')
      .mockImplementation((id) => {
        removed.push(id);
      });
    const retiredMissingId = 'sess-retired-missing' as SessionId;
    const restoredId = 'sess-restored' as SessionId;
    const restoredDocs = new Map<
      string,
      { docId: string; deleted: boolean; meta: Record<string, unknown> }
    >([
      [
        `session-${restoredId}`,
        {
          docId: `session-${restoredId}`,
          deleted: false,
          meta: {
            machineId,
            historyBackend: 'roost',
            latestUserMsgId: 'u-old',
            lastHandledUserMsgId: 'u-old',
          },
        },
      ],
    ]);

    const manager = new LoroDocumentManager({
      repo: {
        destroy: async () => {},
        getDocMeta: async () => undefined,
        listDocSync: (query?: { prefix?: string }) => {
          const hit = query?.prefix ? restoredDocs.get(query.prefix) : undefined;
          return hit ? [hit] : [];
        },
        observeDocs: (cb: (event: unknown) => void) => {
          observerCallback = cb;
          return {
            snapshot: [
              {
                docId: `session-${idleHistId}`,
                deleted: false,
                meta: {
                  machineId,
                  historyBackend: 'roost',
                  latestUserMsgId: 'u-1',
                  lastHandledUserMsgId: 'u-1',
                },
              },
              {
                docId: `session-${retiredMissingId}`,
                deleted: false,
                meta: {
                  machineId,
                  historyBackend: 'roost',
                  processingUserMsgId: 'u-missing',
                  lastMissingHistoryUserMsgId: 'u-missing',
                  missingHistoryUserMsgIds: { 'u-missing': true },
                },
              },
              {
                docId: `session-${activeStartId}`,
                deleted: false,
                meta: {
                  machineId,
                  historyBackend: 'roost',
                  latestUserMsgId: 'u-2',
                  lastHandledUserMsgId: 'u-1',
                },
              },
            ],
            unsubscribe: () => {},
          };
        },
      } as unknown as LoroDocumentManager['repo'],
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
      streamsTokens: testStreamsTokens,
    });
    Object.assign(manager, {
      remoteStreamsConfig: {
        streamsBaseUrl: 'https://streams.invalid',
        shardHostSuffix: undefined,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok'),
      },
    });
    try {
      manager.enableRoostCloudHistory(machineId);
      expect(probed).toEqual([idleHistId, retiredMissingId]);
      expect(woken).toEqual([activeStartId]);
      expect(enqueued).toEqual([]);

      observerCallback?.({
        kind: 'doc-metadata',
        docId: `session-${coldMetaIdleId}`,
        patch: {
          machineId,
          historyBackend: 'roost',
          latestUserMsgId: 'u-99',
          lastHandledUserMsgId: 'u-99',
        },
      });
      expect(probed).toEqual([idleHistId, retiredMissingId, coldMetaIdleId]);
      expect(woken).toEqual([activeStartId]);
      expect(enqueued).toEqual([]);

      observerCallback?.({
        kind: 'doc-metadata',
        docId: `session-${liveTurnId}`,
        patch: {
          machineId,
          historyBackend: 'roost',
          latestUserMsgId: 'u-live-1',
        },
      });
      expect(woken).toEqual([activeStartId, liveTurnId]);
      expect(enqueued).toEqual([]);

      observerCallback?.({
        kind: 'doc-existence-changed',
        docId: `session-${restoredId}`,
        from: 'deleted',
        to: 'active',
      });
      expect(probed).toContain(restoredId);
      observerCallback?.({
        kind: 'doc-metadata',
        docId: `session-${restoredId}`,
        patch: {
          latestUserMsgId: 'u-restored-new',
        },
      });
      expect(woken).toContain(restoredId);
      observerCallback?.({
        kind: 'doc-existence-changed',
        docId: `session-${restoredId}`,
        from: 'active',
        to: 'deleted',
      });
      expect(removed).toEqual([restoredId]);

      const pausedState = (
        manager as unknown as {
          roostCloudHistory?: {
            sync?: RoostStreamsSyncLegacy;
            pending: Map<SessionId, 'probe' | 'enqueue' | 'remove'>;
          };
        }
      ).roostCloudHistory;
      const savedSync = pausedState?.sync;
      if (pausedState) pausedState.sync = undefined;
      pausedState?.pending.set(restoredId, 'remove');
      observerCallback?.({
        kind: 'doc-existence-changed',
        docId: `session-${restoredId}`,
        from: 'deleted',
        to: 'active',
      });
      expect(pausedState?.pending.get(restoredId)).toBe('probe');
      if (pausedState) pausedState.sync = savedSync;
    } finally {
      probeSpy.mockRestore();
      wakeSpy.mockRestore();
      enqueueSpy.mockRestore();
      removeSpy.mockRestore();
      await manager.cleanUp({ fast: true });
    }
  });

  it('rejects strict coalesced waiters but preserves ordinary reads when Streams is replaced', async () => {
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const report = {
      ok: true,
      outcome: 'synced',
      transports: [{ transportId: 'streams', ok: true, failures: [] }],
    } satisfies RepoSyncReport;
    const repo = {
      destroy: vi.fn(async () => {}),
      reconnect: vi.fn(async () => {}),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
      sync: vi.fn(async () => {
        started.resolve();
        await release.promise;
        return report;
      }),
    } as unknown as LoroDocumentManager['repo'];
    const manager = new LoroDocumentManager({
      repo,
      workspaceId: 'workspace-flock-replaced' as WorkspaceId,
      presenceRuntime: await createCliPresenceRuntimeLegacy(
        'workspace-flock-replaced' as WorkspaceId
      ),
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
      streamsTokens: testStreamsTokens,
      sqliteRepoStore: await createCliSqliteRepoStore('workspace-flock-replaced' as WorkspaceId),
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
    });

    try {
      const docId = 'workspace-flock-replaced:wf:machine';
      const first = expect(
        manager.syncFlockDocOrThrow(docId, { requireRemoteConfirmation: true })
      ).rejects.toMatchObject({
        cause: { _tag: 'FlockSyncUnavailableError', reason: 'transport-changed' },
      });
      await started.promise;
      await manager.detachRemoteStreamsTransport();
      await manager.attachRemoteStreamsTransport();
      const lateWaiter = expect(
        manager.syncFlockDocOrThrow(docId, { requireRemoteConfirmation: true })
      ).rejects.toMatchObject({
        cause: { _tag: 'FlockSyncUnavailableError', reason: 'transport-changed' },
      });
      const ordinary = expect(manager.syncFlockDocOrThrow(docId)).resolves.toBeUndefined();
      release.resolve();
      await Promise.all([first, lateWaiter, ordinary]);
      await expect(
        manager.syncFlockDocOrThrow(docId, { requireRemoteConfirmation: true })
      ).resolves.toBeUndefined();
    } finally {
      release.resolve();
      await manager.cleanUp({ fast: true });
    }
  });

  it.each([
    { strictFirst: true, outcome: 'no-route' },
    { strictFirst: false, outcome: 'no-route' },
    { strictFirst: true, outcome: 'partial' },
    { strictFirst: false, outcome: 'partial' },
  ] as const)(
    'keeps coalesced confirmation policy per caller ($outcome, strictFirst=$strictFirst)',
    async ({ strictFirst, outcome }) => {
      process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<RepoSyncReport>();
      const sync = vi.fn(() => {
        started.resolve();
        return release.promise;
      });
      const repo = {
        destroy: vi.fn(async () => {}),
        reconnect: vi.fn(async () => {}),
        sync,
      } as unknown as LoroDocumentManager['repo'];
      const manager = new LoroDocumentManager({
        repo,
        workspaceId: 'workspace-flock-mixed' as WorkspaceId,
        userId: 'user-1',
        metaSub: null,
        logger: createSilentLogger(),
        initialTransportStatus: 'connected',
        streamsTokens: testStreamsTokens,
      });
      const report: RepoSyncReport =
        outcome === 'no-route'
          ? { ok: true, outcome, transports: [] }
          : {
              ok: false,
              outcome,
              transports: [
                { transportId: 'secondary', ok: true, failures: [] },
                {
                  transportId: 'streams',
                  ok: false,
                  failures: [{ kind: 'flock-doc', error: new Error('Synthetic unknown failure') }],
                },
              ],
            };
      const read = (strict: boolean) => {
        const result = manager.syncFlockDocOrThrow('workspace-flock-mixed:wf:machine', {
          requireRemoteConfirmation: strict,
        });
        return strict
          ? expect(result).rejects.toMatchObject({
              cause:
                outcome === 'no-route'
                  ? { _tag: 'FlockSyncUnavailableError', reason: 'no-route' }
                  : { name: 'RepoSyncError', report },
            })
          : expect(result).resolves.toBeUndefined();
      };
      try {
        const first = read(strictFirst);
        await started.promise;
        const second = read(!strictFirst);
        release.resolve(report);
        await Promise.all([first, second]);
        expect(sync).toHaveBeenCalledTimes(1);
      } finally {
        release.resolve(report);
        await manager.cleanUp({ fast: true });
      }
    }
  );

  it('bridges local data-plane Flock room joins to repo Flock room joins', async () => {
    const workspaceId = 'workspace-flock-bridge' as WorkspaceId;
    const flockDocId = `${workspaceId}:fis:session-1`;
    const metaSub = createMetaSubscription();
    const remoteFlockUnsubscribe = vi.fn();
    const remoteFlockSub = {
      unsubscribe: remoteFlockUnsubscribe,
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: vi.fn(async () => {}),
      status: 'joined',
      onStatusChange: vi.fn((listener: (status: string) => void) => {
        listener('joined');
        return vi.fn();
      }),
      subscription: (transportId: string) => ({
        transportId,
        status: 'joined',
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced: vi.fn(async () => {}),
        rejoin: vi.fn(async () => {}),
        onStatusChange: vi.fn((listener: (status: string) => void) => {
          listener('joined');
          return vi.fn();
        }),
      }),
      subscriptions: () => [],
      transportIds: () => ['streams'],
    };
    const repo = {
      destroy: vi.fn(async () => {}),
      reconnect: vi.fn(async () => {}),
      joinMetaRoom: vi.fn(async () => metaSub),
      joinFlockDocRoom: vi.fn(async () => remoteFlockSub),
    } as unknown as LoroDocumentManager['repo'];
    const localFlock = {
      exportJson: vi.fn(async () => ({ version: 0, entries: {} })),
      importJson: vi.fn(async () => {}),
      version: vi.fn(() => ({})),
      commit: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
    };
    const localServer = new LocalLoroDataPlaneServerLegacy({
      workspaceId,
      resolveDoc: async () => {
        throw new Error('unused');
      },
      resolveFlockDoc: async () => localFlock,
    });
    const manager = new LoroDocumentManager({
      repo,
      workspaceId,
      userId: 'user-1',
      metaSub,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
      localLoroDataPlaneServer: localServer,
    });
    const received: LocalLoroDataPlaneServerMessage[] = [];
    const connection = {
      id: 'conn-flock-bridge',
      send: (message: LocalLoroDataPlaneServerMessage) => {
        received.push(message);
      },
    };
    const room = { scope: 'flock-doc' as const, flockDocId };

    await localServer.handleMessage(connection, {
      type: 'join',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      requestId: 'join-flock',
      workspaceId,
      peerId: 'peer-1',
      room,
    });
    await settle();
    await settle();

    expect(repo.joinFlockDocRoom).toHaveBeenCalledWith(flockDocId);
    // Cloud hydrate is a background data relay only: the CLI's cloud room
    // status must NOT be pushed to the renderer as local room health
    // (specs/local-first-two-plane.md — offline cloud failures must not poison
    // the renderer's local reconnect loop).
    expect(received.filter((message) => message.type === 'room-status')).toEqual([]);

    await localServer.handleMessage(connection, {
      type: 'leave',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId: 'peer-1',
      room,
    });
    await settle();

    expect(remoteFlockUnsubscribe).toHaveBeenCalledTimes(1);
    await manager.cleanUp({ fast: true });
  });

  it('triggers outbound meta cloud sync when LocalLoroDataPlaneServer writes flock-json to meta', async () => {
    const workspaceId = 'workspace-dp-meta-sync' as WorkspaceId;
    const metaSub = createMetaSubscription();
    const sync = vi.fn(async () => ({
      ok: true,
      transports: [{ transportId: 'streams', ok: true }],
    }));
    const metaListeners = new Set<(batch: { source?: string }) => void>();
    const metaStore = new Map<string, unknown>();
    const metaFlock = {
      exportJson: vi.fn(async () => ({
        version: 1,
        entries: Object.fromEntries(
          [...metaStore.entries()].map(([k, d]) => [k, { d, c: '1,0,meta-peer' }])
        ),
      })),
      importJson: vi.fn(async (bundle: unknown) => {
        const entries = (bundle as { entries?: Record<string, { d?: unknown }> })?.entries ?? {};
        let changed = false;
        for (const [k, record] of Object.entries(entries)) {
          if (metaStore.get(k) !== record.d) {
            metaStore.set(k, record.d);
            changed = true;
          }
        }
        if (changed) {
          for (const listener of metaListeners) listener({ source: 'import_json' });
        }
      }),
      version: vi.fn(() => ({})),
      commit: vi.fn(),
      subscribe: vi.fn((listener: (batch: { source?: string }) => void) => {
        metaListeners.add(listener);
        return () => metaListeners.delete(listener);
      }),
    };
    const repo = {
      destroy: vi.fn(async () => {}),
      reconnect: vi.fn(async () => {}),
      joinMetaRoom: vi.fn(async () => metaSub),
      sync,
      destroyed: false,
    } as unknown as LoroDocumentManager['repo'];
    const localServer = new LocalLoroDataPlaneServerLegacy({
      workspaceId,
      resolveDoc: async () => {
        throw new Error('unused');
      },
      resolveFlockDoc: async () => {
        throw new Error('unused');
      },
      resolveMetaFlock: async () => metaFlock,
    });
    const manager = new LoroDocumentManager({
      repo,
      workspaceId,
      userId: 'user-1',
      metaSub,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
      remoteStreamsAttached: true,
      localLoroDataPlaneServer: localServer,
    });
    const connection = {
      id: 'conn-meta-sync',
      send: () => true,
    };
    const room = { scope: 'meta' as const };
    await localServer.handleMessage(connection, {
      type: 'join',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      requestId: 'join-meta',
      workspaceId,
      peerId: 'dp-client',
      room,
    });
    await settle();

    const bundle = {
      version: 1,
      entries: {
        [JSON.stringify(['e', 'session-via-dp'])]: { d: true, c: '10,0,dp-client' },
      },
    };
    await localServer.handleMessage(connection, {
      type: 'update',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId: 'dp-client',
      room,
      haveVersion: { 'dp-client': { physicalTime: 10, logicalCounter: 0 } },
      payload: { kind: 'flock-json', bundle },
    });
    await vi.waitFor(() => {
      expect(sync).toHaveBeenCalledWith({ scope: 'meta' });
    });
    expect(sync).toHaveBeenCalledTimes(1);

    // Repeating an identical bundle does not trigger extra cloud syncs.
    await localServer.handleMessage(connection, {
      type: 'update',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId: 'dp-client',
      room,
      haveVersion: { 'dp-client': { physicalTime: 10, logicalCounter: 0 } },
      payload: { kind: 'flock-json', bundle },
    });
    await settle();
    expect(sync).toHaveBeenCalledTimes(1);

    await manager.cleanUp({ fast: true });
  });

  it('parks dirty meta state without spinning after sync failure and retries on streams-online', async () => {
    const workspaceId = 'workspace-dp-meta-retry' as WorkspaceId;
    type TestMetaStatus = 'connecting' | 'joined' | 'disconnected' | 'error';
    let metaStatus: TestMetaStatus = 'joined';
    const statusListeners: Array<(status: TestMetaStatus) => void> = [];
    const setMetaStatus = (next: TestMetaStatus) => {
      metaStatus = next;
      for (const listener of statusListeners) listener(metaStatus);
    };
    const metaSub = {
      unsubscribe: vi.fn(),
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced: vi.fn(async () => {}),
      get status() {
        return metaStatus;
      },
      onStatusChange: vi.fn((listener: (status: TestMetaStatus) => void) => {
        statusListeners.push(listener);
        listener(metaStatus);
        return vi.fn();
      }),
      subscription: (transportId: string) => ({
        transportId,
        get status() {
          return metaStatus;
        },
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced: vi.fn(async () => {}),
        rejoin: vi.fn(async () => {}),
        onStatusChange: vi.fn((listener: (status: TestMetaStatus) => void) => {
          statusListeners.push(listener);
          listener(metaStatus);
          return vi.fn();
        }),
      }),
      subscriptions: () => [],
      transportIds: () => ['streams'],
    } as unknown as NonNullable<ConstructorParameters<typeof LoroDocumentManager>[0]['metaSub']>;

    const sync = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        transports: [{ transportId: 'streams', ok: false }],
      })
      .mockResolvedValueOnce({
        ok: true,
        transports: [{ transportId: 'streams', ok: true }],
      });

    const metaListeners = new Set<(batch: { source?: string }) => void>();
    const metaStore = new Map<string, unknown>();
    const metaFlock = {
      exportJson: vi.fn(async () => ({ version: 1, entries: {} })),
      importJson: vi.fn(async (bundle: unknown) => {
        const entries = (bundle as { entries?: Record<string, { d?: unknown }> })?.entries ?? {};
        for (const [k, record] of Object.entries(entries)) {
          metaStore.set(k, record.d);
        }
        for (const listener of metaListeners) listener({ source: 'import_json' });
      }),
      version: vi.fn(() => ({})),
      commit: vi.fn(),
      subscribe: vi.fn((listener: (batch: { source?: string }) => void) => {
        metaListeners.add(listener);
        return () => metaListeners.delete(listener);
      }),
    };
    const repo = {
      destroy: vi.fn(async () => {}),
      reconnect: vi.fn(async () => {}),
      joinMetaRoom: vi.fn(async () => metaSub),
      sync,
      destroyed: false,
    } as unknown as LoroDocumentManager['repo'];
    const localServer = new LocalLoroDataPlaneServerLegacy({
      workspaceId,
      resolveDoc: async () => {
        throw new Error('unused');
      },
      resolveFlockDoc: async () => {
        throw new Error('unused');
      },
      resolveMetaFlock: async () => metaFlock,
    });
    const manager = new LoroDocumentManager({
      repo,
      workspaceId,
      userId: 'user-1',
      metaSub,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      initialMetaSyncPromise: Promise.resolve(true),
      initialMetaSyncCompleted: true,
      remoteStreamsAttached: true,
      localLoroDataPlaneServer: localServer,
    });
    const connection = { id: 'conn-meta-retry', send: () => true };
    const room = { scope: 'meta' as const };
    await localServer.handleMessage(connection, {
      type: 'join',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      requestId: 'join-meta',
      workspaceId,
      peerId: 'dp-client',
      room,
    });
    await settle();

    await localServer.handleMessage(connection, {
      type: 'update',
      protocolVersion: LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
      workspaceId,
      peerId: 'dp-client',
      room,
      haveVersion: { 'dp-client': { physicalTime: 10, logicalCounter: 0 } },
      payload: {
        kind: 'flock-json',
        bundle: {
          version: 1,
          entries: {
            [JSON.stringify(['e', 'session-retry'])]: { d: true, c: '10,0,dp-client' },
          },
        },
      },
    });
    await settle();
    await settle();

    expect(sync).toHaveBeenCalledTimes(1);

    setMetaStatus('disconnected');
    setMetaStatus('joined');
    await vi.waitFor(() => {
      expect(sync).toHaveBeenCalledTimes(2);
    });
    await settle();
    expect(sync).toHaveBeenCalledTimes(2);

    await manager.cleanUp({ fast: true });
  });

  it('reconnects and notifies listeners after meta room disconnects', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    process.env.LODY_LORO_AUTO_RECONNECT_DELAY_MS = '1';
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';

    type TestMetaStatus = 'connecting' | 'joined' | 'disconnected' | 'error';
    let metaStatus: TestMetaStatus = 'joined';
    const statusListeners: Array<(status: TestMetaStatus) => void> = [];
    const waitUntilSynced = vi.fn(async () => {});
    const repoReconnect = vi.fn(async () => {
      metaStatus = 'joined';
      for (const listener of statusListeners) {
        listener(metaStatus);
      }
    });

    const metaSub = {
      unsubscribe: vi.fn(),
      firstSyncedWithRemote: Promise.resolve(),
      waitUntilSynced,
      get status() {
        return metaStatus;
      },
      onStatusChange: vi.fn((listener: (status: TestMetaStatus) => void) => {
        statusListeners.push(listener);
        listener(metaStatus);
        return vi.fn();
      }),
      // Recovery reads the per-transport binding, so the fake must expose the
      // same live status through it (these tests drive `metaStatus` directly).
      subscription: (transportId: string) => ({
        transportId,
        get status() {
          return metaStatus;
        },
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced,
        rejoin: vi.fn(async () => {}),
        onStatusChange: vi.fn((listener: (status: TestMetaStatus) => void) => {
          statusListeners.push(listener);
          listener(metaStatus);
          return vi.fn();
        }),
      }),
      subscriptions: () => [],
      transportIds: () => ['streams'],
    };

    mocks.repoCreate.mockResolvedValueOnce({
      joinMetaRoom: vi.fn(async () => metaSub),
      reconnect: repoReconnect,
      destroy: vi.fn(async () => {}),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
    });

    const manager = await LoroDocumentManager.create(
      'workspace-8' as WorkspaceId,
      'user-1',
      createSilentLogger()
    );

    let resolveInitialSync: (reason: string) => void = () => {};
    const initialSyncObserved = new Promise<string>((resolve) => {
      resolveInitialSync = resolve;
    });
    const detachInitialSyncListener = manager.onMetaRoomSynced(resolveInitialSync);
    await vi.advanceTimersByTimeAsync(1);
    await expect(initialSyncObserved).resolves.toBe('meta-room-joined');
    detachInitialSyncListener();
    waitUntilSynced.mockClear();

    let resolveSyncedListener: (reason: string) => void = () => {};
    const syncedListenerCalled = new Promise<string>((resolve) => {
      resolveSyncedListener = resolve;
    });
    const syncedListener = vi.fn((reason: string) => {
      resolveSyncedListener(reason);
    });
    manager.onMetaRoomSynced(syncedListener);

    metaStatus = 'disconnected';
    for (const listener of statusListeners) {
      listener(metaStatus);
    }

    await vi.waitFor(() => expect(syncedListener).toHaveBeenCalledWith('meta-room-joined'));
    await expect(syncedListenerCalled).resolves.toBe('meta-room-joined');

    expect(repoReconnect).toHaveBeenCalledTimes(1);
    expect(repoReconnect).toHaveBeenCalledWith({ resetBackoff: false, timeout: 10_000 });
    expect(waitUntilSynced).toHaveBeenCalledTimes(1);
    expect(syncedListener).toHaveBeenCalledWith('meta-room-joined');

    await manager.cleanUp({ fast: true });
  });

  it('backs off automatic reconnects while the meta room remains disconnected', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    process.env.LODY_LORO_AUTO_RECONNECT_DELAY_MS = '100';
    process.env.LODY_LORO_AUTO_RECONNECT_MAX_DELAY_MS = '1000';
    process.env.LODY_LORO_AUTO_RECONNECT_INTERVAL_MS = '0';
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);

    try {
      type TestMetaStatus = 'joined' | 'disconnected';
      let metaStatus: TestMetaStatus = 'joined';
      const statusListeners: Array<(status: TestMetaStatus) => void> = [];
      const repoReconnect = vi.fn(async () => {});
      const metaSub = {
        unsubscribe: vi.fn(),
        firstSyncedWithRemote: Promise.resolve(),
        waitUntilSynced: vi.fn(async () => {}),
        get status() {
          return metaStatus;
        },
        onStatusChange: vi.fn((listener: (status: TestMetaStatus) => void) => {
          statusListeners.push(listener);
          listener(metaStatus);
          return vi.fn();
        }),
        subscription: (transportId: string) => ({
          transportId,
          get status() {
            return metaStatus;
          },
          firstSyncedWithRemote: Promise.resolve(),
          waitUntilSynced: vi.fn(async () => {}),
          rejoin: vi.fn(async () => {}),
          onStatusChange: vi.fn((listener: (status: TestMetaStatus) => void) => {
            statusListeners.push(listener);
            listener(metaStatus);
            return vi.fn();
          }),
        }),
        subscriptions: () => [],
        transportIds: () => ['streams'],
      };

      mocks.repoCreate.mockResolvedValueOnce({
        joinMetaRoom: vi.fn(async () => metaSub),
        reconnect: repoReconnect,
        destroy: vi.fn(async () => {}),
        addTransport: mocks.repoAddTransport,
        removeTransport: mocks.repoRemoveTransport,
      });

      const manager = await LoroDocumentManager.create(
        'workspace-9' as WorkspaceId,
        'user-1',
        createSilentLogger()
      );

      await Promise.resolve();
      await Promise.resolve();
      repoReconnect.mockClear();

      metaStatus = 'disconnected';
      for (const listener of statusListeners) {
        listener(metaStatus);
      }

      await vi.advanceTimersByTimeAsync(99);
      expect(repoReconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(repoReconnect).toHaveBeenCalledTimes(1);
      expect(repoReconnect).toHaveBeenLastCalledWith({ resetBackoff: false, timeout: 10_000 });

      await vi.advanceTimersByTimeAsync(199);
      expect(repoReconnect).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(repoReconnect).toHaveBeenCalledTimes(2);
      expect(repoReconnect).toHaveBeenLastCalledWith({ resetBackoff: false, timeout: 10_000 });

      await manager.cleanUp({ fast: true });
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('starts, purges, pauses before token close, resumes, and skips RoostRemoteReadSync on encrypted workspaces', async () => {
    const workspaceId = 'workspace-roost-remote-lifecycle' as WorkspaceId;
    const machineId = 'machine-local' as MachineId;
    const remoteSessionId = 'sess-remote-1' as SessionId;
    let observerCallback: ((event: Record<string, unknown>) => void) | undefined;
    const repo = {
      destroy: vi.fn(async () => {}),
      addTransport: mocks.repoAddTransport,
      removeTransport: mocks.repoRemoveTransport,
      transportRooms: mocks.repoTransportRooms,
      observeDocs: vi.fn((cb: (event: Record<string, unknown>) => void) => {
        observerCallback = cb;
        return { snapshot: [], unsubscribe: vi.fn() };
      }),
      listDocSync: vi.fn(() => []),
      getDocMeta: vi.fn(async () => undefined),
    } as unknown as LoroDocumentManager['repo'];

    const manager = new LoroDocumentManager({
      repo,
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
      presenceRuntime: await createCliPresenceRuntimeLegacy(workspaceId),
      streamsTokens: testStreamsTokens,
      sqliteRepoStore: await createCliSqliteRepoStore(workspaceId),
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
    });
    const events: string[] = [];
    Object.assign(manager, {
      remoteStreamsConfig: {
        streamsBaseUrl: 'https://streams.invalid',
        shardHostSuffix: undefined,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-lifecycle'),
      },
      remoteStreamsTokens: {
        legacy: {
          close: async () => {
            events.push('tokens-closed');
          },
        },
      },
    });
    try {
      manager.enableRoostCloudHistory(machineId);
      const remoteSync = manager.getRoostRemoteReadSync();
      expect(remoteSync).toBeDefined();
      const purgeSpy = vi.spyOn(remoteSync!, 'purgeSession');
      const closeRemoteSync = remoteSync!.close.bind(remoteSync!);
      const closeSpy = vi.spyOn(remoteSync!, 'close').mockImplementation(async () => {
        await closeRemoteSync();
        events.push('remote-read-closed');
      });

      const observedChanges: unknown[] = [];
      const unsubscribeRemote = manager.subscribeRoostRemoteRead(remoteSessionId, (change) => {
        observedChanges.push(change);
      });

      // Local-owned metadata churn and unchanged remote machineId patches must NOT over-trigger purgeSession.
      observerCallback?.({
        kind: 'doc-metadata',
        docId: 'session-sess-local-1',
        patch: { machineId, historyBackend: 'roost' },
      });
      expect(purgeSpy).toHaveBeenCalledTimes(1);
      observerCallback?.({
        kind: 'doc-metadata',
        docId: 'session-sess-local-1',
        patch: { latestUserMsgId: 'u-1', processingUserMsgId: 'u-1' },
      });
      expect(purgeSpy).toHaveBeenCalledTimes(1);

      observerCallback?.({
        kind: 'doc-metadata',
        docId: `session-${remoteSessionId}`,
        patch: { machineId: 'machine-remote-a', historyBackend: 'roost' },
      });
      expect(purgeSpy).toHaveBeenCalledTimes(1);
      observerCallback?.({
        kind: 'doc-metadata',
        docId: `session-${remoteSessionId}`,
        patch: { machineId: 'machine-remote-a', latestUserMsgId: 'u-remote-1' },
      });
      expect(purgeSpy).toHaveBeenCalledTimes(1);

      // Actual remote ownership change and deletion trigger purgeSession.
      observerCallback?.({
        kind: 'doc-metadata',
        docId: `session-${remoteSessionId}`,
        patch: { machineId: 'machine-remote-b' },
      });
      expect(purgeSpy).toHaveBeenCalledTimes(2);
      expect(purgeSpy).toHaveBeenLastCalledWith(remoteSessionId);

      observerCallback?.({
        kind: 'doc-existence-changed',
        docId: `session-${remoteSessionId}`,
        from: 'active',
        to: 'deleted',
      });
      expect(purgeSpy).toHaveBeenCalledTimes(3);
      expect(purgeSpy).toHaveBeenLastCalledWith(remoteSessionId);

      await manager.detachRemoteStreamsTransport();
      expect(manager.getRoostRemoteReadSync()).toBeUndefined();
      expect(events).toEqual(['remote-read-closed', 'tokens-closed']);

      // Deletion arriving while paused is queued and replayed on resume, and active
      // subscribeRoostRemoteRead listeners automatically re-attach to the new instance.
      const queuedPurgeSession = 'sess-remote-queued-purge' as SessionId;
      observerCallback?.({
        kind: 'doc-existence-changed',
        docId: `session-${queuedPurgeSession}`,
        from: 'active',
        to: 'deleted',
      });

      const resumedPurged: SessionId[] = [];
      const resumedSubscribed: SessionId[] = [];
      const resumedFakeRemoteSync = {
        purgeSession: (id: SessionId) => {
          resumedPurged.push(id);
        },
        subscribe: (id: SessionId, _listener: unknown) => {
          resumedSubscribed.push(id);
          return () => {};
        },
        close: async () => {},
      };
      const roostState = (
        manager as unknown as {
          roostCloudHistory?: { createRemoteReadSync?: () => unknown };
          remoteStreamsAttached: boolean;
          startRoostCloudHistory: () => void;
        }
      ).roostCloudHistory!;
      roostState.createRemoteReadSync = () => resumedFakeRemoteSync;
      Object.assign(manager, {
        remoteStreamsAttached: true,
        remoteStreamsConfig: {
          streamsBaseUrl: 'https://streams.invalid',
          shardHostSuffix: undefined,
          webSocketEnabled: false,
          auth: () => Effect.succeed('tok-lifecycle-resumed'),
        },
      });
      (manager as unknown as { startRoostCloudHistory: () => void }).startRoostCloudHistory();

      expect(manager.getRoostRemoteReadSync()).toBe(resumedFakeRemoteSync);
      expect(resumedPurged).toEqual([queuedPurgeSession]);
      expect(resumedSubscribed).toEqual([remoteSessionId]);
      expect(observedChanges).toEqual([{ kind: 'structure' }]);

      unsubscribeRemote();
      closeSpy.mockRestore();
      purgeSpy.mockRestore();
    } finally {
      await manager.cleanUp({ fast: true });
    }

    // Encrypted workspaces never start plaintext RoostRemoteReadSync.
    const encryptedManager = new LoroDocumentManager({
      repo,
      workspaceId: 'workspace-roost-remote-e2ee' as WorkspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
      presenceRuntime: await createCliPresenceRuntimeLegacy(
        'workspace-roost-remote-e2ee' as WorkspaceId
      ),
      streamsTokens: testStreamsTokens,
      encryptedWorkspace: {
        close: async () => {},
      } as never,
      sqliteRepoStore: await createCliSqliteRepoStore('workspace-roost-remote-e2ee' as WorkspaceId),
      documentRemoteCursorStore: new InMemoryRemoteCursorStore(),
    });
    try {
      encryptedManager.enableRoostCloudHistory(machineId);
      expect(encryptedManager.getRoostRemoteReadSync()).toBeUndefined();
    } finally {
      await encryptedManager.cleanUp({ fast: true });
    }
  });

  it('resumes encrypted Roost after transient rooms pause errors while keeping unconfirmed handle fences latched across cleanUp retries and deferring encryptedWorkspace.close()', async () => {
    const { RoostSyncDrainIncompleteError } = await import('../src/session/roost-streams-sync');
    const makeManager = (overrides?: {
      onClose?: () => Promise<void>;
      onStopRpc?: () => Promise<void>;
      remoteStreamsAttached?: boolean;
      drainBudgetMs?: number;
    }) => {
      const manager = new LoroDocumentManager({
        repo: { destroy: async () => {} } as unknown as LoroDocumentManager['repo'],
        workspaceId: 'ws-e2ee-roost-fence' as WorkspaceId,
        userId: 'user-1',
        metaSub: createMetaSubscription(),
        logger: createSilentLogger(),
        initialTransportStatus: 'connected',
        initialMetaSyncPromise: Promise.resolve(true),
        initialMetaSyncCompleted: true,
        remoteStreamsAttached: overrides?.remoteStreamsAttached ?? true,
        encryptedWorkspace: {
          bucketId: () => 'lody-ec',
          repositoryDirectory: '/tmp/synthetic-e2ee-repo',
          resolveRoostProvider: () => ({}) as never,
          close: async () => {
            await overrides?.onClose?.();
          },
          stopRpc: async () => {
            await overrides?.onStopRpc?.();
          },
        } as never,
      });
      if (overrides?.drainBudgetMs !== undefined) {
        Object.assign(manager, { roostCloudHistoryDrainBudgetMs: overrides.drainBudgetMs });
      }
      return manager;
    };

    let transientWorkspaceClosed = 0;
    let transientResumed = 0;
    const transientManager = makeManager({
      onClose: async () => {
        transientWorkspaceClosed += 1;
      },
    });
    Object.assign(transientManager, {
      roostCloudHistoryMachineId: 'machine-1',
      remoteStreamsConfig: {
        streamsBaseUrl: 'https://streams.invalid',
        bucketId: 'lody-ec',
        shardHostSuffix: undefined,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-1'),
      },
      roostCloudHistory: {
        sync: {
          pendingWork: () => new Map(),
          close: async () => {
            throw new RoostSyncDrainIncompleteError(['rooms']);
          },
        },
        createSync: () => {
          transientResumed += 1;
          return {
            pendingWork: () => new Map(),
            close: async () => {},
          };
        },
        createRemoteReadSync: () => ({
          close: async () => {},
        }),
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    await (
      transientManager as unknown as { pauseRoostCloudHistory: () => Promise<void> }
    ).pauseRoostCloudHistory();
    await Promise.resolve();
    await Promise.resolve();
    expect(transientResumed).toBe(1);
    await transientManager.cleanUp();
    expect(transientWorkspaceClosed).toBe(1);

    let handleFailWorkspaceClosed = 0;
    let handleFailStopRpc = 0;
    let handleFailResumed = 0;
    const handleFailManager = makeManager({
      onClose: async () => {
        handleFailWorkspaceClosed += 1;
      },
      onStopRpc: async () => {
        handleFailStopRpc += 1;
      },
    });
    Object.assign(handleFailManager, {
      roostCloudHistoryMachineId: 'machine-1',
      remoteStreamsConfig: {
        streamsBaseUrl: 'https://streams.invalid',
        bucketId: 'lody-ec',
        shardHostSuffix: undefined,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-2'),
      },
      roostCloudHistory: {
        sync: {
          pendingWork: () => new Map(),
          close: async () => {
            throw new RoostSyncDrainIncompleteError(['lease-release']);
          },
        },
        createSync: () => {
          handleFailResumed += 1;
          return { close: async () => {} };
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    await (
      handleFailManager as unknown as { pauseRoostCloudHistory: () => Promise<void> }
    ).pauseRoostCloudHistory();
    await Promise.resolve();
    await Promise.resolve();
    expect(handleFailResumed).toBe(0);
    await expect(handleFailManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(handleFailStopRpc).toBe(1);
    expect(handleFailWorkspaceClosed).toBe(0);
    await expect(handleFailManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(handleFailWorkspaceClosed).toBe(0);

    let auxReportClosed = 0;
    const auxReportManager = makeManager({
      onClose: async () => {
        auxReportClosed += 1;
      },
    });
    Object.assign(auxReportManager, {
      remoteStreamsConfig: {
        streamsBaseUrl: 'https://streams.invalid',
        bucketId: 'lody-ec',
        shardHostSuffix: undefined,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-aux'),
      },
    });
    const directConfig = await auxReportManager.resolveEncryptedRoostDirectWriteConfig();
    directConfig.reportDrainFailure?.(new RoostSyncDrainIncompleteError(['lease-release']));
    await expect(auxReportManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(auxReportClosed).toBe(0);
    await expect(auxReportManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(auxReportClosed).toBe(0);

    const unsettledGate = Promise.withResolvers<void>();
    let unsettledClosed = 0;
    let unsettledStopRpc = 0;
    const unsettledOkManager = makeManager({
      drainBudgetMs: 0,
      onClose: async () => {
        unsettledClosed += 1;
      },
      onStopRpc: async () => {
        unsettledStopRpc += 1;
      },
    });
    Object.assign(unsettledOkManager, {
      roostCloudHistory: {
        sync: { close: () => unsettledGate.promise },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    await expect(unsettledOkManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(unsettledStopRpc).toBe(1);
    expect(unsettledClosed).toBe(0);
    await expect(unsettledOkManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(unsettledClosed).toBe(0);
    unsettledGate.resolve();
    await vi.waitFor(() => {
      expect(unsettledClosed).toBe(1);
    });
    await unsettledOkManager.cleanUp();
    expect(unsettledClosed).toBe(2);

    const unsettledFailGate = Promise.withResolvers<void>();
    let unsettledFailClosed = 0;
    const unsettledFailManager = makeManager({
      drainBudgetMs: 0,
      onClose: async () => {
        unsettledFailClosed += 1;
      },
    });
    Object.assign(unsettledFailManager, {
      roostCloudHistory: {
        sync: { close: () => unsettledFailGate.promise },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    await expect(unsettledFailManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(unsettledFailClosed).toBe(0);
    unsettledFailGate.reject(new RoostSyncDrainIncompleteError(['lease-release']));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(unsettledFailClosed).toBe(0);
    await expect(unsettledFailManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(unsettledFailClosed).toBe(0);

    let sessionFailClosed = 0;
    let sessionFailStopRpc = 0;
    const sessionFailManager = makeManager({
      onClose: async () => {
        sessionFailClosed += 1;
      },
      onStopRpc: async () => {
        sessionFailStopRpc += 1;
      },
    });
    let failBackendDestroy = true;
    let activeRoostBackend: { kind: 'roost' } | null = { kind: 'roost' };
    (
      sessionFailManager as unknown as {
        sessions: Map<
          SessionId,
          {
            historyBackend: string;
            getSessionBackend: () => { kind: 'roost' } | null;
            destroy: () => Promise<void>;
          }
        >;
      }
    ).sessions.set('sess-roost-fail' as SessionId, {
      historyBackend: 'roost',
      getSessionBackend: () => activeRoostBackend,
      destroy: async () => {
        if (failBackendDestroy) {
          throw new Error('roost owner lease failed');
        }
        activeRoostBackend = null;
      },
    });
    await expect(sessionFailManager.cleanUp()).rejects.toThrow(/Session sess-roost-fail/);
    expect(sessionFailStopRpc).toBe(1);
    expect(sessionFailClosed).toBe(0);
    failBackendDestroy = false;
    await expect(sessionFailManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
    expect(sessionFailClosed).toBe(0);

    let postDisposeFailClosed = 0;
    const postDisposeManager = makeManager({
      onClose: async () => {
        postDisposeFailClosed += 1;
      },
    });
    let postDisposeBackend: { kind: 'roost' } | null = { kind: 'roost' };
    (
      postDisposeManager as unknown as {
        sessions: Map<
          SessionId,
          {
            historyBackend: string;
            getSessionBackend: () => { kind: 'roost' } | null;
            destroy: () => Promise<void>;
          }
        >;
      }
    ).sessions.set('sess-roost-unload-busy' as SessionId, {
      historyBackend: 'roost',
      getSessionBackend: () => postDisposeBackend,
      destroy: async () => {
        postDisposeBackend = null;
        throw new Error('ResourceBusyError: Loro room still held');
      },
    });
    await expect(postDisposeManager.cleanUp()).rejects.toThrow(/Session sess-roost-unload-busy/);
    expect(postDisposeFailClosed).toBe(1);

    let transientReadClosed = 0;
    const transientReadGate = Promise.withResolvers<void>();
    const transientReadManager = makeManager({
      onClose: async () => {
        transientReadClosed += 1;
      },
    });
    Object.assign(transientReadManager, { roostCloudHistoryDrainBudgetMs: 15 });
    const trackedOp = (
      transientReadManager as unknown as {
        trackTransientSessionOp: <T>(op: () => Promise<T>) => Promise<T>;
      }
    ).trackTransientSessionOp(async () => {
      await transientReadGate.promise;
    });
    await expect(transientReadManager.cleanUp()).rejects.toThrow(/Transient session reads/);
    expect(transientReadClosed).toBe(0);
    await expect(
      transientReadManager.getOrCreateSessionDoc('sess-after-cleanup' as SessionId)
    ).rejects.toThrow(/closing/i);
    await expect(
      transientReadManager.getSessionHistorySnapshot('sess-after-cleanup' as SessionId)
    ).rejects.toThrow(/closing/i);
    transientReadGate.resolve();
    await trackedOp;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(transientReadClosed).toBe(1);

    let recoverableClosed = 0;
    const releaseSettledGate = Promise.withResolvers<boolean>();
    const recoverableManager = makeManager({
      drainBudgetMs: 100,
      onClose: async () => {
        recoverableClosed += 1;
      },
    });
    Object.assign(recoverableManager, {
      roostCloudHistory: {
        sync: {
          close: () =>
            Promise.reject(
              new RoostSyncDrainIncompleteError(['lease-release'], undefined, {
                releaseSettled: releaseSettledGate.promise,
              })
            ),
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    let boundedFailureSettled = false;
    let postCleanupPhasesRan = false;
    const removalDrain = recoverableManager.drainForEncryptedRemoval(async () => {
      try {
        await recoverableManager.cleanUp();
      } catch (cause) {
        boundedFailureSettled = true;
        expect(recoverableManager.canDrainDeferredEncryptedCleanup(cause)).toBe(true);
        // A concurrent caller (e.g. LodyFleet shutdown / reconciliation) never hangs on cleanUp().
        await expect(recoverableManager.cleanUp()).rejects.toThrow(/Roost cloud history drain/);
        await recoverableManager.waitForDeferredEncryptedCleanup(cause);
        await recoverableManager.cleanUp();
        postCleanupPhasesRan = true;
        return;
      }
      postCleanupPhasesRan = true;
    });
    await vi.waitFor(() => {
      expect(boundedFailureSettled).toBe(true);
    });
    expect(recoverableClosed).toBe(0);
    expect(postCleanupPhasesRan).toBe(false);
    releaseSettledGate.resolve(true);
    await removalDrain;
    expect(recoverableClosed).toBeGreaterThanOrEqual(1);
    expect(postCleanupPhasesRan).toBe(true);

    // Direct drainForEncryptedRemoval(() => cleanUp()) (command-runtime / standalone Lody)
    // still drains to completion via drainForEncryptedRemoval's deferred catch path.
    let directClosed = 0;
    const directGate = Promise.withResolvers<boolean>();
    const directManager = makeManager({
      drainBudgetMs: 100,
      onClose: async () => {
        directClosed += 1;
      },
    });
    Object.assign(directManager, {
      roostCloudHistory: {
        sync: {
          close: () =>
            Promise.reject(
              new RoostSyncDrainIncompleteError(['lease-release'], undefined, {
                releaseSettled: directGate.promise,
              })
            ),
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    const directDrain = directManager.drainForEncryptedRemoval(() => directManager.cleanUp());
    await vi.waitFor(() => {
      expect(directManager.canDrainDeferredEncryptedCleanup).toBeTypeOf('function');
      expect(
        (directManager as unknown as { deferredEncryptedRoostDrain?: unknown })
          .deferredEncryptedRoostDrain
      ).toBeDefined();
    });
    expect(directClosed).toBe(0);
    directGate.resolve(true);
    await directDrain;
    expect(directClosed).toBe(1);

    let racingClosed = 0;
    const racingGate = Promise.withResolvers<boolean>();
    const racingManager = makeManager({
      drainBudgetMs: 100,
      onClose: async () => {
        racingClosed += 1;
      },
    });
    Object.assign(racingManager, {
      roostCloudHistory: {
        sync: {
          close: () =>
            Promise.reject(
              new RoostSyncDrainIncompleteError(['lease-release'], undefined, {
                releaseSettled: racingGate.promise,
              })
            ),
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    const priorStopFailure = await racingManager.cleanUp().catch((error) => error);
    expect(priorStopFailure).toMatchObject({
      message: expect.stringContaining('Roost cloud history drain'),
    });
    const interveningRetryFailure = await racingManager.cleanUp().catch((error) => error);
    expect(interveningRetryFailure).toMatchObject({
      message: expect.stringContaining('Roost cloud history drain'),
    });
    expect(racingClosed).toBe(0);
    let retriedAfterDeferred = false;
    const racingDrain = racingManager.drainForEncryptedRemoval(async () => {
      try {
        throw new AggregateError(
          [new AggregateError([priorStopFailure], 'Session manager')],
          'Message handler'
        );
      } catch (cause) {
        expect(racingManager.canDrainDeferredEncryptedCleanup(cause)).toBe(true);
        await racingManager.waitForDeferredEncryptedCleanup(cause);
        await racingManager.cleanUp();
        retriedAfterDeferred = true;
      }
    });
    racingGate.resolve(true);
    await racingDrain;
    expect(racingClosed).toBeGreaterThanOrEqual(1);
    expect(retriedAfterDeferred).toBe(true);

    let nonRoostClosed = 0;
    const nonRoostManager = makeManager({
      drainBudgetMs: 100,
      onClose: async () => {
        nonRoostClosed += 1;
      },
    });
    Object.assign(nonRoostManager, {
      machine: {
        destroy: async () => {
          throw new Error('machine-doc-busy');
        },
      },
    });
    await expect(
      nonRoostManager.drainForEncryptedRemoval(() => nonRoostManager.cleanUp())
    ).rejects.toThrow(/Machine document/);
    expect(nonRoostClosed).toBe(1);

    const externalFailureGate = Promise.withResolvers<boolean>();
    const externalFailureManager = makeManager({
      drainBudgetMs: 100,
      onClose: async () => {},
    });
    Object.assign(externalFailureManager, {
      roostCloudHistory: {
        sync: {
          close: () =>
            Promise.reject(
              new RoostSyncDrainIncompleteError(['lease-release'], undefined, {
                releaseSettled: externalFailureGate.promise,
              })
            ),
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    const externalStopError = new Error('encrypted-plugin-dispose-failed');
    externalFailureGate.resolve(true);
    await expect(
      externalFailureManager.drainForEncryptedRemoval(async () => {
        try {
          await externalFailureManager.cleanUp();
        } finally {
          throw externalStopError;
        }
      })
    ).rejects.toBe(externalStopError);

    const { createSessionBackend, disposeSessionBackend } =
      await import('../src/session/session-backend');
    await expect(
      createSessionBackend({
        sessionId: 'sess-destroyed-backend' as SessionId,
        isDestroyed: true,
      } as never)
    ).rejects.toThrow(/destroyed/i);

    let disposeCalls = 0;
    const factoryGate = Promise.withResolvers<void>();
    const racingDoc = {
      sessionId: 'sess-destroy-race' as SessionId,
      isDestroyed: false,
      historyBackendFactory: async () => {
        await factoryGate.promise;
        return {
          kind: 'roost' as const,
          dispose: async () => {
            disposeCalls += 1;
          },
        };
      },
    };
    const createPromise = createSessionBackend(racingDoc as never, { historyBackend: 'roost' });
    await Promise.resolve();
    racingDoc.isDestroyed = true;
    const disposePromise = disposeSessionBackend(racingDoc as never);
    factoryGate.resolve();
    await expect(createPromise).rejects.toThrow(/destroyed/i);
    await disposePromise;
    expect(disposeCalls).toBe(1);

    let alreadySettledClosed = 0;
    const alreadySettledManager = makeManager({
      drainBudgetMs: 100,
      onClose: async () => {
        alreadySettledClosed += 1;
      },
    });
    Object.assign(alreadySettledManager, {
      roostCloudHistory: {
        sync: {
          close: () =>
            Promise.reject(
              new RoostSyncDrainIncompleteError(['lease-release'], undefined, {
                releaseSettled: Promise.resolve(true),
              })
            ),
        },
        pending: new Map(),
        unsubscribe: () => {},
      },
    });
    await alreadySettledManager.cleanUp();
    expect(alreadySettledClosed).toBe(1);

    let resumedSyncCount = 0;
    const pauseRecoveryManager = makeManager({
      drainBudgetMs: 100,
      onClose: async () => {},
    });
    Object.assign(pauseRecoveryManager, {
      roostCloudHistoryMachineId: 'machine-pause-recovery',
      remoteStreamsConfig: {
        streamsBaseUrl: 'https://streams.invalid',
        bucketId: 'lody-ec',
        shardHostSuffix: undefined,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-pause-recovery'),
      },
      roostCloudHistory: {
        sync: {
          pendingWork: () => new Map(),
          close: () =>
            Promise.reject(
              new RoostSyncDrainIncompleteError(['lease-release'], undefined, {
                releaseSettled: Promise.resolve(true),
              })
            ),
        },
        pending: new Map(),
        unsubscribe: () => {},
        createSync: () => {
          resumedSyncCount += 1;
          return {
            enqueue: () => {},
            remove: () => {},
            close: async () => {},
          };
        },
      },
    });
    try {
      await (
        pauseRecoveryManager as unknown as { pauseRoostCloudHistory: () => Promise<void> }
      ).pauseRoostCloudHistory();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(resumedSyncCount).toBe(1);
    } finally {
      await pauseRecoveryManager.cleanUp({ fast: true });
    }
  });

  it('wakes encrypted Roost sync and remote-read sync on subscribeEpochReady and unsubscribes on cleanUp', async () => {
    const workspaceId = 'ws-e2ee-epoch-wake' as WorkspaceId;
    const machineId = 'machine-epoch-wake' as MachineId;
    const epochListeners = new Set<() => void>();
    let unsubscribed = false;

    const { RoostStreamsSyncLegacy } = await import('../src/session/roost-streams-sync');
    const { RoostRemoteReadSyncLegacy } = await import('../src/session/roost-remote-read-sync');
    const syncNudgeSpy = vi
      .spyOn(RoostStreamsSyncLegacy.prototype, 'nudgeOnline')
      .mockImplementation(() => {});
    const remoteNudgeSpy = vi
      .spyOn(RoostRemoteReadSyncLegacy.prototype, 'nudgeOnline')
      .mockImplementation(() => {});
    const syncCloseSpy = vi
      .spyOn(RoostStreamsSyncLegacy.prototype, 'close')
      .mockResolvedValue(undefined);
    const remoteCloseSpy = vi
      .spyOn(RoostRemoteReadSyncLegacy.prototype, 'close')
      .mockResolvedValue(undefined);

    const manager = new LoroDocumentManager({
      repo: {
        destroy: async () => {},
        observeDocs: () => ({ snapshot: [], unsubscribe: () => {} }),
        listDocSync: () => [],
      } as unknown as LoroDocumentManager['repo'],
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: true,
      streamsTokens: testStreamsTokens,
      encryptedWorkspace: {
        bucketId: () => 'lody-ec',
        repositoryDirectory: '/tmp/synthetic-epoch-wake',
        resolveRoostProvider: () =>
          ({
            maxSealOverheadBytes: 4096,
            seal: async () => ({ sealed: new Uint8Array(), header: new Uint8Array() }),
            open: async () => new Uint8Array(),
          }) as never,
        subscribeEpochReady: (listener: () => void) => {
          epochListeners.add(listener);
          return () => {
            unsubscribed = true;
            epochListeners.delete(listener);
          };
        },
        close: async () => {},
      } as never,
    });
    Object.assign(manager, {
      remoteStreamsConfig: {
        streamsBaseUrl: 'https://streams.invalid',
        bucketId: 'lody-ec',
        shardHostSuffix: undefined,
        webSocketEnabled: false,
        auth: () => Effect.succeed('tok-epoch-wake'),
      },
    });
    try {
      manager.enableRoostCloudHistory(machineId);
      expect(epochListeners.size).toBe(1);
      for (const listener of [...epochListeners]) listener();
      expect(syncNudgeSpy).toHaveBeenCalledTimes(1);
      expect(remoteNudgeSpy).toHaveBeenCalledTimes(1);

      await manager.cleanUp({ fast: true });
      expect(unsubscribed).toBe(true);
      expect(epochListeners.size).toBe(0);
    } finally {
      syncNudgeSpy.mockRestore();
      remoteNudgeSpy.mockRestore();
      syncCloseSpy.mockRestore();
      remoteCloseSpy.mockRestore();
    }
  });

  it('starts isolated command-read RoostRemoteReadSync without RoostStreamsSync and removes ephemeral files on cleanUp', async () => {
    const workspaceId = 'ws-e2ee-command-remote-read' as WorkspaceId;
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-e2ee-cmd-read-'));
    const roostDir = path.join(repoDir, 'roost');
    await fs.mkdir(roostDir, { recursive: true });
    const daemonHistoryPath = path.join(roostDir, 'history.sqlite3');
    const daemonRemoteReadPath = path.join(roostDir, 'remote-read.sqlite3');
    await fs.writeFile(daemonHistoryPath, 'daemon-history-sentinel');
    await fs.writeFile(daemonRemoteReadPath, 'daemon-remote-read-sentinel');

    const epochListeners = new Set<() => void>();
    const { RoostStreamsSyncLegacy } = await import('../src/session/roost-streams-sync');
    const { RoostRemoteReadSyncLegacy } = await import('../src/session/roost-remote-read-sync');
    const syncEnqueueSpy = vi
      .spyOn(RoostStreamsSyncLegacy.prototype, 'enqueue')
      .mockImplementation(() => {});
    const remoteNudgeSpy = vi
      .spyOn(RoostRemoteReadSyncLegacy.prototype, 'nudgeOnline')
      .mockImplementation(() => {});
    const remoteCloseSpy = vi
      .spyOn(RoostRemoteReadSyncLegacy.prototype, 'close')
      .mockResolvedValue(undefined);

    const manager = new LoroDocumentManager({
      repo: {
        destroy: async () => {},
        observeDocs: () => ({ snapshot: [], unsubscribe: () => {} }),
        listDocSync: () => [],
      } as unknown as LoroDocumentManager['repo'],
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      initialTransportStatus: 'connected',
      remoteStreamsAttached: false,
      streamsTokens: testStreamsTokens,
      encryptedWorkspace: {
        bucketId: () => 'lody-ec',
        repositoryDirectory: repoDir,
        resolveRoostProvider: () =>
          ({
            maxSealOverheadBytes: 4096,
            seal: async () => ({ sealed: new Uint8Array(), header: new Uint8Array() }),
            open: async () => new Uint8Array(),
          }) as never,
        subscribeEpochReady: (listener: () => void) => {
          epochListeners.add(listener);
          return () => {
            epochListeners.delete(listener);
          };
        },
        close: async () => {},
      } as never,
    });
    const attachSpy = vi
      .spyOn(manager, 'attachRemoteStreamsTransport')
      .mockImplementation(async () => {
        Object.assign(manager, {
          remoteStreamsAttached: true,
          remoteStreamsConfig: {
            streamsBaseUrl: 'https://streams.invalid',
            bucketId: 'lody-ec',
            shardHostSuffix: undefined,
            webSocketEnabled: false,
            auth: () => Effect.succeed('tok-cmd-read'),
          },
        });
        (manager as unknown as { startRoostCloudHistory: () => void }).startRoostCloudHistory();
      });

    try {
      manager.enableEncryptedCommandRoostRemoteRead();
      expect(manager.getRoostRemoteReadSync()).toBeUndefined();

      const ensured = await manager.ensureRoostRemoteReadSync();
      expect(attachSpy).toHaveBeenCalledTimes(1);
      expect(ensured).toBeDefined();
      expect(manager.getRoostRemoteReadSync()).toBe(ensured);
      expect(
        (manager as unknown as { roostCloudHistory?: { sync?: unknown } }).roostCloudHistory?.sync
      ).toBeUndefined();
      expect(syncEnqueueSpy).not.toHaveBeenCalled();

      const cmdReadDbPath = (
        manager as unknown as { encryptedCommandRoostRemoteReadDbPath?: string }
      ).encryptedCommandRoostRemoteReadDbPath;
      expect(cmdReadDbPath).toMatch(/command-read-[0-9a-f-]+\.sqlite3$/);
      await fs.writeFile(cmdReadDbPath!, 'ephemeral-main');
      await fs.writeFile(`${cmdReadDbPath!}-wal`, 'ephemeral-wal');
      await fs.writeFile(`${cmdReadDbPath!}.identity.sqlite3`, 'ephemeral-id');

      for (const listener of [...epochListeners]) listener();
      expect(remoteNudgeSpy).toHaveBeenCalledTimes(1);

      await manager.cleanUp({ fast: true });
      expect(epochListeners.size).toBe(0);
      const remaining = (await fs.readdir(roostDir)).sort();
      expect(remaining).toEqual(['history.sqlite3', 'remote-read.sqlite3']);
    } finally {
      attachSpy.mockRestore();
      syncEnqueueSpy.mockRestore();
      remoteNudgeSpy.mockRestore();
      remoteCloseSpy.mockRestore();
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it('bounds non-encrypted transient read drain in cleanUp() and skips read() after cleanup abort', async () => {
    const workspaceId = 'ws-non-enc-cleanup-bound' as WorkspaceId;
    let destroyCalled = false;
    const manager = new LoroDocumentManager({
      repo: {
        destroy: async () => {
          destroyCalled = true;
        },
        observeDocs: () => ({ snapshot: [], unsubscribe: () => {} }),
        listDocSync: () => [],
      } as unknown as LoroDocumentManager['repo'],
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
    });
    Object.assign(manager, { roostCloudHistoryDrainBudgetMs: 25 });

    // 1. Stalled transient read on a non-encrypted workspace must not hang cleanUp({ fast: true })
    const stalledGate = Promise.withResolvers<void>();
    const stalledOp = (
      manager as unknown as {
        trackTransientSessionOp: <T>(op: () => Promise<T>) => Promise<T>;
      }
    ).trackTransientSessionOp(async () => {
      await stalledGate.promise;
    });
    const startedAt = Date.now();
    await manager.cleanUp({ fast: true });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(destroyCalled).toBe(true);
    stalledGate.resolve();
    await stalledOp;

    // 2. readSessionDocTransiently must not invoke caller read() when cleanUp() aborts remote sync wait
    const { LoroDoc } = await import('loro-crdt');
    const sessionId = 'sess-transient-abort' as SessionId;
    const syncEntered = Promise.withResolvers<void>();
    let roomUnsubscribed = false;
    let readCallbackCalled = false;
    const neverSyncs = new Promise<void>(() => {});
    const manager2 = new LoroDocumentManager({
      repo: {
        destroy: async () => {},
        observeDocs: () => ({ snapshot: [], unsubscribe: () => {} }),
        listDocSync: () => [],
        getDocMeta: async () => ({ meta: { id: sessionId, historyBackend: 'loro' } }),
        openPersistedDoc: async () => ({
          doc: new LoroDoc(),
          subscribe: () => () => {},
          onChange: () => () => {},
        }),
        joinDocRoom: async () => {
          syncEntered.resolve();
          return {
            unsubscribe: () => {
              roomUnsubscribed = true;
            },
            subscription: () => ({
              status: 'connecting',
              firstSyncedWithRemote: neverSyncs,
              onStatusChange: () => () => {},
              waitUntilSynced: () => neverSyncs,
            }),
          };
        },
        unloadDoc: async () => {},
      } as unknown as LoroDocumentManager['repo'],
      workspaceId,
      userId: 'user-1',
      metaSub: null,
      logger: createSilentLogger(),
      remoteStreamsAttached: true,
    });
    Object.assign(manager2, { roostCloudHistoryDrainBudgetMs: 25 });

    const transientPromise = manager2.readSessionDocTransiently(
      sessionId,
      async () => {
        readCallbackCalled = true;
        return 'should-not-run';
      },
      { remoteSyncTimeoutMs: 5_000 }
    );
    await syncEntered.promise;
    await manager2.cleanUp({ fast: true });
    await expect(transientPromise).rejects.toThrow(/closing/i);
    expect(readCallbackCalled).toBe(false);
    expect(roomUnsubscribed).toBe(true);
  });

  it('lets a history read wait on a room a non-waiting status read retained, until one wait expires', async () => {
    vi.useFakeTimers();
    try {
      const { LoroDoc } = await import('loro-crdt');
      const sessionId = 'sess-transient-retained' as SessionId;
      const doc = new LoroDoc();
      const firstSync = Promise.withResolvers<void>();
      let joins = 0;
      const manager = new LoroDocumentManager({
        repo: {
          destroy: async () => {},
          observeDocs: () => ({ snapshot: [], unsubscribe: () => {} }),
          listDocSync: () => [],
          getDocMeta: async () => ({ meta: { id: sessionId, historyBackend: 'loro' } }),
          openPersistedDoc: async () => ({
            doc,
            subscribe: () => () => {},
            onChange: () => () => {},
          }),
          joinDocRoom: async () => {
            joins += 1;
            return {
              unsubscribe: () => {},
              subscription: () => ({
                status: 'connecting',
                firstSyncedWithRemote: firstSync.promise,
                onStatusChange: () => () => {},
                waitUntilSynced: () => firstSync.promise,
              }),
            };
          },
          unloadDoc: async () => {},
        } as unknown as LoroDocumentManager['repo'],
        workspaceId: 'ws-transient-retained' as WorkspaceId,
        userId: 'user-1',
        metaSub: null,
        logger: createSilentLogger(),
        remoteStreamsAttached: true,
      });
      const readSynced = async () => doc.getMap('remote').get('turns') ?? 'empty';

      // Status does not wait; it leaves the room retained for its first sync.
      expect(
        await manager.readSessionDocTransiently(sessionId, readSynced, { remoteSyncTimeoutMs: 0 })
      ).toBe('empty');
      expect(joins).toBe(1);

      // History arrives while that first sync is still pending: it must wait for it.
      const history = manager.readSessionDocTransiently(sessionId, readSynced, {
        remoteSyncTimeoutMs: 8_000,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      doc.getMap('remote').set('turns', 'synced');
      firstSync.resolve();
      expect(await history).toBe('synced');
      await manager.cleanUp({ fast: true });

      // A first sync that one read already waited out does not delay the next read.
      const stuckDoc = new LoroDoc();
      const stuck = new LoroDocumentManager({
        repo: {
          destroy: async () => {},
          observeDocs: () => ({ snapshot: [], unsubscribe: () => {} }),
          listDocSync: () => [],
          getDocMeta: async () => ({ meta: { id: sessionId, historyBackend: 'loro' } }),
          openPersistedDoc: async () => ({
            doc: stuckDoc,
            subscribe: () => () => {},
            onChange: () => () => {},
          }),
          joinDocRoom: async () => ({
            unsubscribe: () => {},
            subscription: () => ({
              status: 'connecting',
              firstSyncedWithRemote: new Promise<void>(() => {}),
              onStatusChange: () => () => {},
              waitUntilSynced: () => new Promise<void>(() => {}),
            }),
          }),
          unloadDoc: async () => {},
        } as unknown as LoroDocumentManager['repo'],
        workspaceId: 'ws-transient-stuck' as WorkspaceId,
        userId: 'user-1',
        metaSub: null,
        logger: createSilentLogger(),
        remoteStreamsAttached: true,
      });
      const read = async () => 'read';
      const waited = stuck.readSessionDocTransiently(sessionId, read, {
        remoteSyncTimeoutMs: 8_000,
      });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await waited).toBe('read');
      let settled = false;
      const next = stuck
        .readSessionDocTransiently(sessionId, read, { remoteSyncTimeoutMs: 8_000 })
        .then((value) => {
          settled = true;
          return value;
        });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect(await next).toBe('read');
      await stuck.cleanUp({ fast: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
