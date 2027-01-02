import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TonboHoldManager } from '../src/lib/tonbo-hold';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type LocalProjectId,
  type MachineLegacyMetaFields,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import * as machineLifecycle from '../src/lib/machine-lifecycle';
import type { MachineProcessLifecycleAction } from '../src/lib/machine-lifecycle';
import { bindMachineAgentStore } from '../src/lib/machine-agent-rows';
import { MachineAgentStore } from '../src/lib/machine-agent-store';
import { MessageHandler } from '../src/lib/message-handler';
import { getHostMachineProtocolCapabilities } from '../src/agent/managed-agent-runtime';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import type { SessionManager } from '../src/session/session-manager';
import type { Logger } from '../src/utils/logger';
import { createTestCloudPort } from './test-cloud-port';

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

describe('MessageHandler machine registration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('preserves synced name without rewriting legacy bulky machine metadata on registration', async () => {
    const logger = createSilentLogger();
    const machineId = 'machine-1' as MachineId;
    const localProjectId = 'local-project-1' as LocalProjectId;
    const queuedDeleteSessionId = 'session-to-delete-1' as SessionId;

    const existingMachineMeta: MachineMeta & MachineLegacyMetaFields = {
      id: machineId,
      name: 'existing-machine-name',
      ownerUserId: 'user-1',
      cliVersion: '0.0.1',
      os: 'darwin',
      sessions: [],
      localProjects: {
        [localProjectId]: {
          id: localProjectId,
          name: 'sample-project',
          rootPath: '/tmp/sample-project',
          createdAtMs: 1,
          lastOpenedAtMs: 2,
        },
      },
      needToArchiveSessions: {},
      needToDeleteSessions: { [queuedDeleteSessionId]: true },
      raceLimits: {},
      lastSeen: 123,
    };

    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      restoreMachineDocument: vi.fn(async () => {}),
      watchMachineDocumentExistence: vi.fn(() => {}),
      registerMachine: vi.fn(async () => {}),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => ({ meta: existingMachineMeta })),
      },
    };

    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      getSession: vi.fn(),
      finishSession: vi.fn(),
      cleanUp: vi.fn(async () => {}),
      setSessionError: vi.fn(),
      terminateSession: vi.fn(),
      hasSession: vi.fn(),
      initialize: vi.fn(),
      createSession: vi.fn(),
      releaseGitHubRepoOwner: vi.fn(),
    };
    const registerMachineAccess = vi.fn(async () => {});

    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 'token',
        workspaceId: 'workspace-1' as WorkspaceId,
        userId: 'user-1',
        machineId,
        machineName: 'new-machine-name',
        cliVersion: '1.2.3',
        cloudPort: createTestCloudPort({
          access: { registerMachineAccess },
        }),
      }
    );

    await handler.registerMachine();

    const [registeredMachineId, registeredMeta] = workspaceDocument.registerMachine.mock
      .calls[0] as [MachineId, MachineMeta & MachineLegacyMetaFields];

    expect(registeredMachineId).toBe(machineId);
    expect(registeredMeta.localProjects).toBeUndefined();
    expect(registeredMeta.needToArchiveSessions).toBeUndefined();
    expect(registeredMeta.needToDeleteSessions).toBeUndefined();
    expect(registeredMeta.name).toBe('existing-machine-name');
    expect(registeredMeta.cliVersion).toBe('1.2.3');
    expect(registerMachineAccess).not.toHaveBeenCalled();

    await handler.activateRemoteServices();
    expect(registerMachineAccess).toHaveBeenCalledTimes(1);
    expect(registerMachineAccess).toHaveBeenCalledWith({
      workspaceId: 'workspace-1',
      machineId,
    });

    await handler.cleanup();
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'writes machine rpc version and workspace capabilities (encrypted=%s, owns its Agents=%s)',
    async (encryptedWorkspace, ownsAgents) => {
      const logger = createSilentLogger();
      const machineId = 'machine-rpc' as MachineId;
      let storedMeta: MachineMeta | undefined;
      const workspaceDocument = {
        sessions: new Map<SessionId, unknown>(),
        restoreMachineDocument: vi.fn(async () => {}),
        watchMachineDocumentExistence: vi.fn(() => {}),
        registerMachine: async (_id: MachineId, meta: MachineMeta) => {
          storedMeta = structuredClone(meta);
        },
        repo: {
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
          getDocMeta: async () => (storedMeta ? { meta: storedMeta } : undefined),
        },
      };

      if (ownsAgents)
        bindMachineAgentStore(
          workspaceDocument.repo,
          new MachineAgentStore({
            file: path.join(tmpdir(), 'lody-registration-test-absent', 'agents.json'),
            machineId,
            now: () => 1,
            importsSharedAgents: !encryptedWorkspace,
          })
        );

      const sessionManager = {
        on: vi.fn(),
        setRequestPermissionHandler: vi.fn(),
        getSession: vi.fn(),
        finishSession: vi.fn(),
        cleanUp: vi.fn(async () => {}),
        setSessionError: vi.fn(),
        terminateSession: vi.fn(),
        hasSession: vi.fn(),
        initialize: vi.fn(),
        createSession: vi.fn(),
        releaseGitHubRepoOwner: vi.fn(),
      };

      const handler = new MessageHandler(
        sessionManager as unknown as SessionManager,
        workspaceDocument as unknown as LoroDocumentManager,
        logger,
        {
          token: 'token',
          workspaceId: 'workspace-1' as WorkspaceId,
          userId: 'user-1',
          machineId,
          machineName: 'machine-name',
          cliVersion: '1.2.3',
          encryptedWorkspace,
          cloudPort: createTestCloudPort(),
        }
      );

      (handler as unknown as { machineRpcServer: { stop: () => void } | null }).machineRpcServer = {
        stop: () => {},
      };

      await handler.registerMachine();

      const registeredMeta = (await workspaceDocument.repo.getDocMeta())!.meta;

      expect(registeredMeta.rpcVersion).toBe('1');
      expect(registeredMeta.name).toBe('machine-name');
      await expect(
        handler.handleEncryptedAcpInteraction(
          {
            workspaceId: 'workspace-1',
            machineId,
            method: 'machine/acp-interaction',
            params: { action: 'poll', interactionRequestId: 'a'.repeat(32) },
          },
          {
            requestId: 'b'.repeat(32),
            requesterDevice: 'c'.repeat(64),
            expiresAt: Date.now() + 60_000,
            signal: new AbortController().signal,
          }
        )
      ).rejects.toThrow('e2ee_feature_unavailable');
      expect(registeredMeta.protocolCapabilities?.e2eeAcpInteraction).toBe(
        encryptedWorkspace ? 2 : undefined
      );
      // Exhaustive on purpose: registration is where a capability key and its
      // version reach every client, so adding one must be acknowledged here.
      const hostCapabilities = getHostMachineProtocolCapabilities();
      expect(registeredMeta.protocolCapabilities).toEqual({
        multiRepoProject: 1,
        machineDiskStatus: 1,
        managedDaemonUpdates: 1,
        managedRuntimeUpdates: 1,
        machineIdentityRestore: 1,
        projectFileRoots: 1,
        projectRepositoryMembers: 1,
        projectFolderSelection: 1,
        operationInbox: 2,
        sessionCancelPolicy: 1,
        providerRateLimitsRefresh: 1,
        codeCollabAllChangesScope: 1,
        codeCollabDiffBlobs: 1,
        codeCollabOnDemandQueries: 1,
        magpieImport: 1,
        magpieCodexSkills: 1,
        dshProviderIsolation: 1,
        terminalNotifications: 1,
        memoryProviders: 5,
        gitHostControl: 4,
        sessionHistory: 5,
        sessionHistoryIncremental: 2,
        sessionHistoryInspection: 2,
        sessionHistorySubscription: 1,
        sessionHistoryPatches: 1,
        sessionInputAcceptance: 1,
        localAttachmentDownload: 1,
        sessionInputDispatch: 1,
        mcpToolDiscovery: 1,
        mcpLocalAuthentication: 2,
        codexAuthProfiles: 1,
        agentAccountProfiles: 1,
        sessionInputWithdraw: encryptedWorkspace ? 2 : 1,
        ...(hostCapabilities.builtinPi ? { builtinPi: 1 } : {}),
        ...(hostCapabilities.piExtensions ? { piExtensions: 1 } : {}),
        acpAuthenticationInteractions: 2,
        acpAuthenticationMethodSelection: 1,
        ...(ownsAgents ? { machineAgentConfig: 1 } : {}),
        ...(encryptedWorkspace
          ? {
              e2eeAcpInteraction: 2,
              e2eeSessionFork: 1,
              e2eeSessionEditAndResend: 1,
              e2eeRemoteControl: 1,
              e2eePrivateSessions: 1,
              e2eeRoostStreams: 1,
            }
          : {}),
        previewControl: 2,
        previewStopProcess: 1,
        androidEmulator: 1,
        androidEmulatorQuality: 1,
        androidEmulatorShutdown: 1,
        iosSimulator: 1,
        iosSimulatorControls: 2,
        iosSimulatorExterior: 1,
        iosSimulatorShutdown: 1,
        localProjectRemoval: 1,
        localProjectCreateDirectory: 1,
        localProjectBranchListing: 1,
        localProjectHistoryProvider: 1,
        localFileResources: 1,
        fileDownload: 1,
        markdownFileLinks: 1,
        providerSetup: 1,
        acpProtocolAuthentication: 2,
        acpCapabilityRefreshCache: 1,
        acpModelOptionsRead: 1,
        antigravitySkipPermissions: 1,
        subagentCancellation: 1,
        subagentEvents: 1,
        schedules: 5,
        managedCloudSchedules: 1,
        sessionAutomations: 1,
        preparedSessionInput: 1,
        messageQuotes: 1,
        inlineAttachments: 1,
        sessionInputAttachments: 1,
        sessionCollaborationControl: 1,
        sessionDirectoryListing: 1,
        bugReportClientLog: 1,
        sessionLiveActivity: 1,
        sessionLiveActiveTurn: 1,
        pendingInteractions: 2,
        botSessions: 1,
        botTriggersControl: 1,
        botRequestsControl: 1,
        sessionTitleRegeneration: 1,
        sessionAgentSwitch: 1,
        sessionForkNewSession: 1,
        localProjectFileSearch: 1,
        localProjectSkillsFingerprint: 2,
        rpcSecretV2: 1,
      });

      await handler.cleanup();
    }
  );

  it('retries transient backend access registration failures and stops retrying when paused or cleaned up', async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const registerMachineAccess = vi.fn(async () => {
        attempt += 1;
        if (attempt < 3) {
          throw new Error(`registration unavailable #${attempt}`);
        }
      });
      const machineId = 'machine-retry' as MachineId;
      const workspaceDocument = {
        sessions: new Map<SessionId, unknown>(),
        restoreMachineDocument: vi.fn(async () => {}),
        watchMachineDocumentExistence: vi.fn(() => {}),
        registerMachine: vi.fn(async () => {}),
        repo: {
          watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
          getDocMeta: vi.fn(async () => ({ meta: { id: machineId } })),
        },
      };
      const sessionManager = {
        on: vi.fn(),
        setRequestPermissionHandler: vi.fn(),
        getSession: vi.fn(),
        finishSession: vi.fn(),
        cleanUp: vi.fn(async () => {}),
        setSessionError: vi.fn(),
        terminateSession: vi.fn(),
        hasSession: vi.fn(),
        initialize: vi.fn(),
        createSession: vi.fn(),
        releaseGitHubRepoOwner: vi.fn(),
      };
      const handler = new MessageHandler(
        sessionManager as unknown as SessionManager,
        workspaceDocument as unknown as LoroDocumentManager,
        createSilentLogger(),
        {
          token: 'token',
          workspaceId: 'workspace-1' as WorkspaceId,
          userId: 'user-1',
          machineId,
          machineName: 'machine-name',
          cliVersion: '1.2.3',
          cloudPort: createTestCloudPort({
            access: { registerMachineAccess },
          }),
        }
      );

      await expect(handler.registerMachine()).resolves.toBeUndefined();
      expect(registerMachineAccess).not.toHaveBeenCalled();

      // First failure schedules a 2s backoff retry without rejecting activateRemoteServices.
      await expect(handler.activateRemoteServices()).resolves.toBeUndefined();
      expect(attempt).toBe(1);

      // Pausing cancels the pending retry (e.g. remote bridge detached or revoked).
      handler.pauseMachineAccessRegistration();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(attempt).toBe(1);

      // Re-activating resumes registration immediately, fails once more, then succeeds after backoff.
      await expect(handler.activateRemoteServices()).resolves.toBeUndefined();
      expect(attempt).toBe(2);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(attempt).toBe(3);

      // Once registered within TTL, further time progression or reconnect does not re-register.
      await vi.advanceTimersByTimeAsync(60_000);
      await handler.ensureMachineRegistered();
      expect(attempt).toBe(3);

      await handler.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes hostType from LODY_MACHINE_HOST_TYPE on registerMachine and ensureMachineRegistered', async () => {
    const logger = createSilentLogger();
    const machineId = 'machine-cloud' as MachineId;
    let storedMeta: MachineMeta | undefined;
    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      restoreMachineDocument: vi.fn(async () => {}),
      watchMachineDocumentExistence: vi.fn(() => {}),
      registerMachine: vi.fn(async (_id: MachineId, meta: MachineMeta) => {
        storedMeta = structuredClone(meta);
      }),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => (storedMeta ? { meta: storedMeta } : undefined)),
      },
    };
    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      getSession: vi.fn(),
      finishSession: vi.fn(),
      cleanUp: vi.fn(async () => {}),
      setSessionError: vi.fn(),
      terminateSession: vi.fn(),
      hasSession: vi.fn(),
      initialize: vi.fn(),
      createSession: vi.fn(),
      releaseGitHubRepoOwner: vi.fn(),
    };
    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 'token',
        workspaceId: 'workspace-1' as WorkspaceId,
        userId: 'user-1',
        machineId,
        machineName: 'cloud-box',
        cliVersion: '1.2.3',
        cloudPort: createTestCloudPort(),
      }
    );

    vi.stubEnv('LODY_MACHINE_HOST_TYPE', 'cloud');
    await handler.registerMachine();
    expect(storedMeta?.hostType).toBe('cloud');

    storedMeta = undefined;
    await handler.ensureMachineRegistered();
    expect(storedMeta?.hostType).toBe('cloud');

    vi.stubEnv('LODY_MACHINE_HOST_TYPE', 'other-host');
    storedMeta = undefined;
    await handler.ensureMachineRegistered();
    expect(storedMeta?.hostType).toBe('user');

    await handler.cleanup();
  });

  it('acquires and releases TonboHoldManager across MessageHandler RPC calls and shutdown', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lody-mh-tonbo-hold-'));
    const socketPath = path.join(dir, 'hold.sock');
    const methods: string[] = [];
    const server = http.createServer((req, res) => {
      req.resume();
      methods.push(req.method ?? '');
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    const logger = createSilentLogger();
    const tonboHold = new TonboHoldManager({
      env: { LODY_TONBO_HOLD_SOCKET: socketPath },
      logger,
    });

    const workspaceDocument = {
      sessions: new Map<SessionId, unknown>(),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => undefined),
      },
    };
    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      getSession: vi.fn(),
      finishSession: vi.fn(),
      cleanUp: vi.fn(async () => {}),
      setSessionError: vi.fn(),
      terminateSession: vi.fn(),
      hasSession: vi.fn(),
      initialize: vi.fn(),
      createSession: vi.fn(),
      releaseGitHubRepoOwner: vi.fn(),
    };
    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 'token',
        workspaceId: 'workspace-1' as WorkspaceId,
        userId: 'user-1',
        machineId: 'machine-tonbo' as MachineId,
        machineName: 'tonbo-box',
        cliVersion: '1.2.3',
        tonboHold,
        cloudPort: createTestCloudPort(),
      }
    );

    try {
      await handler.handleLocalMachineRpc({
        method: 'machine/status',
        workspaceId: 'workspace-1' as WorkspaceId,
        machineId: 'machine-tonbo' as MachineId,
        params: {},
      });
      await tonboHold.flush();
      expect(methods).toEqual(['PUT']);

      await handler.cleanup();
      await tonboHold.stop();
      expect(methods).toEqual(['PUT', 'DELETE']);
    } finally {
      await tonboHold.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MessageHandler canceled managed update', () => {
  it('releases only the abandoned operation so later owner actions can be accepted', async () => {
    const dataDirectory = mkdtempSync(path.join(tmpdir(), 'lody-managed-lifecycle-test-'));
    vi.stubEnv('LODY_DATA_DIR', dataDirectory);
    const verification = vi
      .spyOn(machineLifecycle, 'verifyMachineLifecycleRequest')
      .mockResolvedValue({
        ok: true,
        executionToken: 'execution-fixture',
        executionExpiresAtMs: 1_750_000_000_000,
      });
    const logger = createSilentLogger();
    const workspaceDocument = {
      sessions: new Map(),
      repo: {
        watch: vi.fn(() => ({ unsubscribe: vi.fn() })),
        getDocMeta: vi.fn(async () => undefined),
      },
    };
    const sessionManager = {
      on: vi.fn(),
      setRequestPermissionHandler: vi.fn(),
      getSession: vi.fn(),
      finishSession: vi.fn(),
      cleanUp: vi.fn(async () => {}),
      setSessionError: vi.fn(),
      terminateSession: vi.fn(),
      hasSession: vi.fn(),
      initialize: vi.fn(),
      createSession: vi.fn(),
      releaseGitHubRepoOwner: vi.fn(),
    };
    const actions: MachineProcessLifecycleAction[] = [];
    const handler = new MessageHandler(
      sessionManager as unknown as SessionManager,
      workspaceDocument as unknown as LoroDocumentManager,
      logger,
      {
        token: 'synthetic-token',
        workspaceId: 'synthetic-workspace' as WorkspaceId,
        userId: 'synthetic-owner',
        machineId: 'synthetic-machine' as MachineId,
        machineName: 'Synthetic machine',
        cliVersion: '1.2.3',
        cloudPort: createTestCloudPort(),
        machineLifecycleCapability: {
          launchMode: 'daemon',
          canRemoteRestart: true,
          canRemoteUpgrade: true,
        },
        prepareManagedUpgrade: async () => '1.2.4',
        onProcessLifecycleAction: (action) => {
          actions.push(action);
        },
      }
    );
    const lifecycle = handler as unknown as {
      prepareMachineUpgrade(args: {
        requesterUserId: string;
        requestToken: string;
        requestId: string;
        targetVersion: string;
      }): Promise<{ accepted?: boolean; disposition?: string }>;
      triggerPendingProcessLifecycleAction(requestId: string): void;
    };
    const request = (requestId: string) =>
      lifecycle.prepareMachineUpgrade({
        requesterUserId: 'synthetic-owner',
        requestToken: 'signed-fixture',
        requestId,
        targetVersion: '1.2.4',
      });
    try {
      expect((await request('first')).accepted).toBe(true);
      lifecycle.triggerPendingProcessLifecycleAction('first');
      const first = actions[0];
      if (first?.action !== 'upgrade') throw new Error('Expected the first managed update');
      expect((await request('second')).disposition).toBe('already_pending');
      // The process owner invokes this for expiry, authority refusal or a canceled switch.
      first.onAbandoned?.();
      expect((await request('second')).accepted).toBe(true);
      lifecycle.triggerPendingProcessLifecycleAction('second');
      first.onAbandoned?.(); // A delayed old cancellation must not release the new fence.
      expect((await request('third')).disposition).toBe('already_pending');
      const second = actions[1];
      if (second?.action !== 'upgrade') throw new Error('Expected the second managed update');
      second.onAbandoned?.();
      expect((await request('third')).accepted).toBe(true);
      lifecycle.triggerPendingProcessLifecycleAction('first'); // A late ACK cannot replay it.
      expect(actions.map((action) => action.requestId)).toEqual(['first', 'second']);
    } finally {
      verification.mockRestore();
      await handler.cleanup();
      vi.unstubAllEnvs();
      rmSync(dataDirectory, { recursive: true, force: true });
    }
  });
});
