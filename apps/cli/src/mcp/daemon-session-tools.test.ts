import { loadEnv } from '@/utils/const';
import * as cloudCliPort from '@/lib/cloud-cli-port';
import { ConvexHttpClient } from 'convex/browser';
import { getFunctionName } from 'convex/server';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Effect } from 'effect';
import { LoroRepo } from 'loro-repo';
import { LoroDoc } from 'loro-crdt';
import { createHistoryWriter } from '@lody/shared/history-writer';
import { createCliSqliteRepoStore } from '@/lib/loro/sqlite-repo-store';
import { SESSION_LIST_REFRESH_LIMIT } from '@/session/session-execution';
import { makePromiseRepoNetwork } from '@/lib/loro/promise-repo-network.test-support';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOT_CARD_DISMISSED_ACTION_ID,
  getSessionRoomId,
  parseLocalSessionControlRequest,
  getMachineFlockDocId,
  getMachineRoomId,
  getMachineFlockAgentConfigs,
  machineFlockKeys,
  writeAgentConfigToFlock,
  writeMachineFlockRowToFlock,
  getBotRequestsFlockDocId,
  getBotStateFlockDocId,
  getWorkspaceFlockDocId,
  getProjectMcpKey,
  workspaceFlockKeys,
  listWorkspaceAgentRoles,
  readBotRequestsForBotFromFlock,
  readBotWorkItemsFromBotFlock,
  readWorkspaceBotFromFlock,
  readWorkspaceFlockRowsFromFlock,
  readMachineFlockRowsFromFlock,
  SessionStatusFactory,
  WORKSPACE_BOT_VERSION,
  derivePrimaryBotId,
  writeWorkspaceAgentRoleToFlock,
  writeWorkspaceBotToFlock,
  writeWorkspaceMcpServerToFlock,
  type AgentConfigId,
  type AgentRoleId,
  type BotId,
  type LocalProjectId,
  type MachineId,
  type McpServerId,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { bindTestPresenceApplication } from '../../tests/presence-application-fixture';
import { resolveWorkspaceOrThrow, withWorkspaceManager } from '@/lib/command-runtime';
import * as workspaceApi from '@/lib/workspace';
import * as commandRuntime from '@/lib/command-runtime';
import * as sessionCommands from '@/commands/session';
import { createResourceDiscovery } from '@/lib/resource-discovery-runtime';
import { waitForMcpCatalogBaseline } from '@/lib/workspace-mcp-store';
import { loadSessionMcpCatalog } from '@/agent/session-mcp-resolver';
import { LodyOperationStore, getLodyOperationStorePath } from '@/orchestration/operation-store';
import { resolveBotPromptReplyHeader } from '@/bot/bot-reply-context';
import { createSessionBackend } from '@/session/session-backend';
import { BotTriggerService } from '@/automations/connectors/service';
import { InMemoryConnectorSecretStore } from '@/automations/connectors/secret-store';
import { createDefaultConnectorRegistry } from '@/automations/connectors/registry';
import { LocalControlHandler } from '@/lib/local-control-handler';
import { LoroDocumentManager, SessionDocument, TRANSIENT_DOC_ROOM_RETAIN_MS } from '@/lib/loro/doc';
import { FlockSyncTimeoutError } from '@/lib/loro/timeout-utils';
import {
  createLocalSessionCommandEnvironment,
  runWithDaemonWorkspace,
  runWithSessionCommandEnvironment,
  type DaemonWorkspace,
  type DaemonWorkspaceAccess,
  type SessionCommandHost,
} from '@/lib/session-command-environment';
import { createLogger, type Logger } from '@/utils/logger';
import {
  MEMORY_DELETE_TOOL_NAME,
  MEMORY_LIST_TOOL_NAME,
  MEMORY_MOVE_TOOL_NAME,
  MEMORY_READ_TOOL_NAME,
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_WRITE_TOOL_NAME,
} from '@/bot/bot-tools-policy';
import { MemoryRepoService } from '@/memory';
import { executeDaemonSessionTool } from './daemon-session-tools';
import { buildLodyMcpServer, runWithMcpSessionContext } from './lody-mcp-server';

function testSignal() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const workspaceId = 'synthetic-cloud-workspace' as WorkspaceId;
const machineId = 'synthetic-daemon-machine' as MachineId;
const ownerUserId = 'synthetic-owner';

describe('daemon-hosted Session tools in the cloud composition', () => {
  let tempDir: string;
  let originalEnv: NodeJS.ProcessEnv;
  let logger: Logger;
  let presenceApplication: ReturnType<typeof bindTestPresenceApplication>;
  let manager: LoroDocumentManager;
  let sessionId: SessionId;
  let daemon: DaemonWorkspace;

  beforeEach(async () => {
    vi.spyOn(cloudCliPort, 'canReadSessionForCliRequester').mockResolvedValue(true);
    logger = createLogger({ level: 'silent' });
    presenceApplication = bindTestPresenceApplication(logger);
    originalEnv = { ...process.env };
    process.env.LODY_PLATFORM = 'cloud';
    process.env.LODY_AUTH_URL = 'https://daemon-fixture.convex.cloud';
    delete process.env.LODY_NATIVE_WORKSPACE_META;
    loadEnv();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-daemon-tools-'));
    process.env.LODY_DATA_DIR = path.join(tempDir, '.lody');
    manager = await LoroDocumentManager.create(workspaceId, ownerUserId, logger, {
      keepWorkspaceCatalogJoined: true,
    });
    await manager.registerMachine(machineId, {
      id: machineId,
      name: 'Daemon',
      ownerUserId,
    });
    sessionId = await manager.createSession(machineId, 'custom', 'claude');
    await manager.repo.flush();
    daemon = {
      workspaceId,
      userId: ownerUserId,
      machineId,
      manager,
      // A collaborator drives this Session on the owner's shared machine.
      readInvocation: (id) => ({
        type: 'session/active-invocation-context',
        active: true,
        sessionId: id,
        requesterUserId: 'synthetic-collaborator',
        sourceTurnId: 'synthetic-turn',
        inputConfig: { cliType: 'custom', agentType: 'claude' },
      }),
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await manager.cleanUp({ fast: true });
    await presenceApplication.closeLegacy();
    await logger.close();
    process.env = originalEnv;
    loadEnv();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const context = () => ({
    machineId,
    workspaceId,
    sessionId,
    localControlSocketPath: undefined,
    workdir: tempDir,
  });

  const createAuth = () => ({
    token: 'synthetic-token',
    userId: ownerUserId,
    userName: 'Owner',
    userEmail: 'owner@example.test',
    machineId,
    machineName: 'Daemon',
  });

  function admitSharedMachineManagement() {
    // Keep ordinary cloud admission in the production path; only the service I/O is synthetic.
    vi.spyOn(ConvexHttpClient.prototype, 'query').mockImplementation(async (reference, args) => {
      if (getFunctionName(reference) !== 'machines:canDelegateMachineUseFromCliToken')
        throw new Error('Unexpected cloud request in the management fixture');
      const allowed =
        args?.cliToken === 'synthetic-token' &&
        args.workspaceId === workspaceId &&
        args.machineId === machineId &&
        [ownerUserId, 'synthetic-collaborator'].includes(args.requesterUserId);
      return allowed ? { allowed: true } : { allowed: false, reason: 'not_visible' };
    });
  }

  function createEnvironment(overrides: Partial<SessionCommandHost> = {}) {
    return createLocalSessionCommandEnvironment({
      manager,
      workspaceId,
      machineId,
      machineName: 'Daemon',
      userId: ownerUserId,
      host: {
        readInvocation: (invocationSessionId) => ({
          type: 'session/active-invocation-context',
          active: true,
          sessionId: invocationSessionId,
          requesterUserId: ownerUserId,
          sourceTurnId: 'synthetic-turn',
          inputConfig: { cliType: 'custom', agentType: 'claude' },
        }),
        readLiveStatus: async () => {
          throw new Error('No live-status query');
        },
        readActiveTurnId: () => undefined,
        steerSession: async () => {
          throw new Error('No steer');
        },
        cancelSession: async () => {
          throw new Error('No cancellation');
        },
        dispatchSession: async () => {},
        withdrawQueuedInput: async () => {
          throw new Error('Unexpected withdrawal');
        },
        ...overrides,
      },
    });
  }

  async function settleCatalogWait<T>(
    run: () => Promise<T>,
    duringWait?: () => Promise<void>
  ): Promise<T> {
    let started = testSignal();
    let waiterTimeout = 0;
    const ready = manager.catalogBaselineReady.bind(manager);
    const observer = vi.spyOn(manager, 'catalogBaselineReady').mockImplementation((id, timeout) => {
      const result = ready(id, timeout);
      if (timeout > 0) {
        waiterTimeout = timeout;
        started.resolve();
      }
      return result;
    });
    const outcome = run().then(
      (value) => () => value,
      (error: unknown) => () => {
        throw error;
      }
    );
    try {
      let onWait = duringWait;
      while (await Promise.race([started.promise.then(() => true), outcome.then(() => false)])) {
        started = testSignal();
        // Each batch item starts its own waiter, potentially after real storage I/O.
        // Advance that waiter's deadline only after it starts.
        await onWait?.();
        onWait = undefined;
        await vi.advanceTimersByTimeAsync(duringWait ? 0 : waiterTimeout);
      }
      return (await outcome)();
    } finally {
      observer.mockRestore();
    }
  }

  async function persistRemoteCatalogReceipt() {
    const docId = getWorkspaceFlockDocId(workspaceId);
    const { flock } = await manager.repo.openFlockDoc(docId);
    await manager.repo.persistFlockDocNow(docId, flock);
    // Inject at the real SDK cursor persistence boundary; the real Streams
    // composition test separately verifies only remote receipt creates this.
    await manager.repo.getReplicaCheckpointStore({ kind: 'flock', flockDocId: docId, flock }).save({
      streamUrl: 'https://streams.synthetic.invalid/catalog',
      nextOffset: '42',
      serverLowerBoundVersion: {},
      updatedAtMs: 1,
    });
  }

  async function seedRoles() {
    const agentConfigId = await manager.createAgentConfig('custom', 'claude', machineId, 'Agent');
    const handle = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    for (const userId of [ownerUserId, 'synthetic-collaborator']) {
      writeWorkspaceAgentRoleToFlock(handle.flock, {
        v: 1,
        id: userId as AgentRoleId,
        ownerUserId: userId,
        visibility: 'private',
        name: userId,
        promptPrefix: 'Review carefully.',
        machineId,
        agentConfigId,
        runConfig: {},
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      });
    }
    await manager.repo.flush();
    return agentConfigId;
  }

  it('authors concurrent creates and loads startup MCP from the live daemon catalog during sync failure', async () => {
    const agentConfigId = await seedRoles();
    const agentConfig = await manager.getAgentConfigById(agentConfigId);
    if (!agentConfig) throw new Error('Missing seeded Agent config');
    const id = 'synthetic-mcp' as McpServerId;
    const handle = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const entry = {
      id,
      name: 'Synthetic MCP',
      transport: 'stdio' as const,
      connection: { transport: 'stdio' as const, command: 'synthetic-command' },
      enabledByDefault: true,
      createdAt: 1,
      updatedAt: 1,
    };
    writeWorkspaceMcpServerToFlock(handle.flock, entry);
    await manager.repo.flush();
    await waitForMcpCatalogBaseline(manager, workspaceId);
    vi.spyOn(manager, 'syncFlockDocOrThrow').mockRejectedValue(new Error('ECONNRESET'));
    const resolve = (dispatchConfig = {}) =>
      runWithDaemonWorkspace(daemon, () =>
        sessionCommands.resolveEffectiveSessionCreateDispatchConfig({
          manager,
          workspaceId,
          agentConfig,
          dispatchConfig,
        })
      );
    const configs = await Promise.all(Array.from({ length: 4 }, () => resolve()));
    expect(configs.map((config) => config.mcpServerIds)).toEqual([[id], [id], [id], [id]]);
    const select = await loadSessionMcpCatalog({
      repo: manager.repo,
      waitForCatalogBaseline: () => waitForMcpCatalogBaseline(manager, workspaceId),
      workspaceId,
      sessionId,
      selectedIds: [id],
      logger,
    });
    expect(select(undefined)).toMatchObject({
      servers: [{ name: 'Synthetic MCP', command: 'synthetic-command' }],
      problems: [],
    });
    writeWorkspaceMcpServerToFlock(handle.flock, {
      ...entry,
      enabledByDefault: false,
      updatedAt: 2,
    });
    expect((await resolve()).mcpServerIds).toEqual([]);
    expect((await resolve(configs[0])).mcpServerIds).toEqual([id]);
  });

  it.each([
    ['lody_session_create', false],
    ['lody_session_create', false],
    ['lody_session_create', true],
    ['lody_session_create', true],
  ] as const)(
    'accepts %s from persisted defaults before any Streams baseline (configured=%s)',
    async (tool, configured) => {
      const agentConfigId = await seedRoles();
      const id = 'persisted-default-mcp' as McpServerId;
      if (configured) {
        const handle = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
        writeWorkspaceMcpServerToFlock(handle.flock, {
          id,
          name: 'Persisted default MCP',
          transport: 'stdio',
          connection: { transport: 'stdio', command: 'synthetic-command' },
          enabledByDefault: true,
          createdAt: 1,
          updatedAt: 1,
        });
      }
      await persistRemoteCatalogReceipt();
      await manager.repo.flush();
      await manager.cleanUp({ fast: true });
      manager = await LoroDocumentManager.create(workspaceId, ownerUserId, logger, {
        keepWorkspaceCatalogJoined: true,
        streamsTokens: {} as never,
      });
      daemon.manager = manager;
      vi.useFakeTimers();
      expect(manager.hasPersistedWorkspaceCatalog()).toBe(true);
      expect(await manager.catalogBaselineReady(getWorkspaceFlockDocId(workspaceId), 0)).toBe(
        false
      );
      const agentConfig = await manager.getAgentConfigById(agentConfigId);
      if (!agentConfig) throw new Error('Missing persisted Agent config');
      const selected = await settleCatalogWait(() =>
        runWithDaemonWorkspace(daemon, () =>
          sessionCommands.resolveEffectiveSessionCreateDispatchConfig({
            manager,
            workspaceId,
            agentConfig,
            dispatchConfig: {},
          })
        )
      );
      expect(selected.mcpServerIds).toEqual(configured ? [id] : []);
      const project = { kind: 'github' as const, repoFullName: 'synthetic/repo', branch: 'main' };
      const projectKey = getProjectMcpKey(project);
      if (!projectKey) throw new Error('Expected a project key');
      const defaults = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      defaults.flock.set(workspaceFlockKeys.projectMcpDefault(projectKey), { ids: [] });
      defaults.flock.commit();
      const projectDefault = await settleCatalogWait(() =>
        runWithDaemonWorkspace(daemon, () =>
          sessionCommands.resolveEffectiveSessionCreateDispatchConfig({
            manager,
            workspaceId,
            agentConfig,
            project,
            dispatchConfig: {},
          })
        )
      );
      expect(projectDefault.mcpServerIds).toEqual([]);
      const frozen = await runWithDaemonWorkspace(daemon, () =>
        sessionCommands.resolveEffectiveSessionCreateDispatchConfig({
          manager,
          workspaceId,
          agentConfig,
          project,
          dispatchConfig: selected,
        })
      );
      expect(frozen.mcpServerIds).toEqual(configured ? [id] : []);

      const explicit = await runWithDaemonWorkspace(daemon, () =>
        sessionCommands.resolveEffectiveSessionCreateDispatchConfig({
          manager,
          workspaceId,
          agentConfig,
          dispatchConfig: { mcpServerIds: [] },
        })
      );
      expect(explicit.mcpServerIds).toEqual([]);
      const environment = createEnvironment();
      vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
      const item = { prompt: 'Review synthetic code.', machineId, agentConfigId };
      const create = () =>
        runWithSessionCommandEnvironment(environment, () =>
          executeDaemonSessionTool(
            context(),
            tool,
            tool === 'lody_session_create'
              ? { operationId: 'cold-defaults', ...item }
              : { operationId: 'cold-defaults', items: [item, item] }
          )
        );
      const recovered = await settleCatalogWait(create);
      expect(JSON.parse(recovered.content[0]?.text ?? '{}')).toMatchObject({
        id: 'cold-defaults',
        state: 'active',
        items: Array.from({ length: tool === 'lody_session_create' ? 1 : 2 }, () => ({
          status: 'active',
          inputDurable: true,
        })),
      });
      expect(await manager.catalogBaselineReady(getWorkspaceFlockDocId(workspaceId), 0)).toBe(
        false
      );
    }
  );

  it.each(['lody_session_create', 'lody_session_create'] as const)(
    'rejects %s with no remote history before acceptance and recovers the same request after catch-up',
    async (tool) => {
      const agentConfigId = await manager.createAgentConfig('custom', 'claude', machineId, 'Agent');
      await manager.repo.flush();
      await manager.cleanUp({ fast: true });
      manager = await LoroDocumentManager.create(workspaceId, ownerUserId, logger, {
        keepWorkspaceCatalogJoined: true,
        streamsTokens: {} as never,
      });
      daemon.manager = manager;
      const environment = createEnvironment();
      vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
      vi.useFakeTimers();
      const item = { prompt: 'Review synthetic code.', machineId, agentConfigId };
      const create = (explicit = false) =>
        runWithSessionCommandEnvironment(environment, () =>
          executeDaemonSessionTool(
            context(),
            tool,
            tool === 'lody_session_create'
              ? {
                  operationId: explicit ? 'explicit-none' : 'fresh-defaults',
                  ...item,
                  ...(explicit ? { mcpServerIds: [] } : {}),
                }
              : {
                  operationId: explicit ? 'explicit-none' : 'fresh-defaults',
                  items: [item, item].map((entry) => ({
                    ...entry,
                    ...(explicit ? { mcpServerIds: [] } : {}),
                  })),
                }
          )
        );
      expect(manager.hasPersistedWorkspaceCatalog()).toBe(false);
      const failed = await settleCatalogWait(create);
      expect(JSON.parse(failed.content[0]?.text ?? '{}')).toMatchObject({
        ok: false,
        error: { code: 'SYNC_UNAVAILABLE', retryable: true },
      });
      const operations = await runWithSessionCommandEnvironment(environment, () =>
        executeDaemonSessionTool(context(), 'lody_operation', { action: 'list' })
      );
      expect(JSON.parse(operations.content[0]?.text ?? '{}')).toMatchObject({ items: [] });
      const localAgent = await manager.getAgentConfigById(agentConfigId);
      if (!localAgent) throw new Error('Missing Agent');
      // Schedule's daemon IPC entry has a reader owner but no Session ALS.
      await expect(
        settleCatalogWait(() =>
          sessionCommands.resolveEffectiveSessionCreateDispatchConfig({
            manager,
            workspaceId,
            agentConfig: localAgent,
            dispatchConfig: {},
          })
        )
      ).rejects.toMatchObject({ _tag: 'WorkspaceSyncUnavailableError' });
      // Schedule create/edit use this same validation before repository.save.
      await expect(
        settleCatalogWait(() =>
          runWithSessionCommandEnvironment(environment, () =>
            sessionCommands.validateSessionCreateOptions({
              manager,
              auth: environment.auth,
              workspace: { id: workspaceId, name: 'Synthetic' },
              options: {
                machine: machineId,
                agentConfig: agentConfigId,
                currentSessionId: sessionId,
              },
              skipMachineAvailabilityCheck: true,
            })
          )
        )
      ).rejects.toMatchObject({ _tag: 'WorkspaceSyncUnavailableError' });

      // Locally authored rows cannot turn unknown remote defaults into known absence.
      await seedRoles();
      expect(manager.hasPersistedWorkspaceCatalog()).toBe(false);
      const stillUnknown = await settleCatalogWait(create);
      expect(JSON.parse(stillUnknown.content[0]?.text ?? '{}')).toMatchObject({
        error: { code: 'SYNC_UNAVAILABLE', retryable: true },
      });
      expect(JSON.parse((await create(true)).content[0]?.text ?? '{}')).toMatchObject({
        id: 'explicit-none',
        state: 'active',
      });
      const host = await LoroRepo.create({});
      try {
        const docId = getWorkspaceFlockDocId(workspaceId);
        const remote = await host.openFlockDoc(docId);
        const id = 'remote-default-mcp' as McpServerId;
        writeWorkspaceMcpServerToFlock(remote.flock, {
          id,
          name: 'Remote default',
          transport: 'stdio',
          connection: { transport: 'stdio', command: 'synthetic-command' },
          enabledByDefault: true,
          createdAt: 1,
          updatedAt: 1,
        });
        const network = makePromiseRepoNetwork();
        await host.addTransport('streams', network.transport());
        const room = await host.joinFlockDocRoom(docId);
        const recovered = await settleCatalogWait(create, async () => {
          await vi.advanceTimersByTimeAsync(200);
          await manager.repo.addTransport('streams', network.transport());
        });
        expect(await manager.catalogBaselineReady(docId, 0)).toBe(true);
        expect(JSON.parse(recovered.content[0]?.text ?? '{}')).toMatchObject({
          id: 'fresh-defaults',
          state: 'active',
          items: Array.from({ length: tool === 'lody_session_create' ? 1 : 2 }, () => ({
            inputDurable: true,
          })),
        });
        const agentConfig = await manager.getAgentConfigById(agentConfigId);
        if (!agentConfig) throw new Error('Missing Agent');
        const selected = await runWithDaemonWorkspace(daemon, () =>
          sessionCommands.resolveEffectiveSessionCreateDispatchConfig({
            manager,
            workspaceId,
            agentConfig,
            dispatchConfig: {},
          })
        );
        expect(selected.mcpServerIds).toEqual([id]);
        const operationStore = new LodyOperationStore(
          getLodyOperationStorePath(machineId),
          undefined,
          { maintenance: false }
        );
        try {
          expect(
            operationStore.get(sessionId, 'fresh-defaults').frozenContinuationConfig
              .targetDispatchConfigs
          ).toEqual(
            Array.from({ length: tool === 'lody_session_create' ? 1 : 2 }, () =>
              expect.objectContaining({ mcpServerIds: [id] })
            )
          );
        } finally {
          operationStore.close();
        }

        room.unsubscribe();
      } finally {
        await host.destroy();
      }
    }
  );

  it.each(['metadata', 'flock'] as const)(
    'reads daemon catalogs for the active user when %s synchronization fails',
    async (failure) => {
      const agentConfigId = await seedRoles();
      vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
      vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
        id: workspaceId,
        name: 'Synthetic',
        slug: 'synthetic',
        role: 'owner',
      });
      vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockImplementation(async (args) => ({
        ...(args.delegatedRequester?.userId === 'synthetic-collaborator'
          ? { allowed: true as const }
          : { allowed: false as const, reason: 'not_visible' as const }),
      }));
      vi.spyOn(manager, 'syncMetaOrThrow').mockImplementation(async () => {
        if (failure === 'metadata')
          throw new Error(
            'Workspace metadata sync failed (resource.discovery): Repository adapter operation failed'
          );
      });
      vi.spyOn(manager, 'syncFlockDocOrThrow').mockRejectedValue(
        new Error('Flock sync unavailable')
      );
      for (const [name, args, expected] of [
        [
          'lody_catalog',
          { action: 'agent_roles' },
          { items: [{ id: 'synthetic-collaborator', machineId }] },
        ],
        [
          'lody_catalog',
          { action: 'agent_roles', arguments: { id: 'synthetic-collaborator' } },
          { item: { promptPrefix: 'Review carefully.' } },
        ],
        ['lody_catalog', { action: 'agent_configs' }, { items: [{ id: agentConfigId }] }],
      ] as const) {
        const result = await runWithDaemonWorkspace(daemon, () =>
          executeDaemonSessionTool(context(), name, args)
        );
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject(expected);
      }
    }
  );

  function stubCreateOptionsReaders(
    access: { allowed: true } | { allowed: false; reason: 'not_visible' } = { allowed: true }
  ) {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
      id: workspaceId,
      name: 'Synthetic',
      slug: 'synthetic',
      role: 'owner',
    });
    vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue(access);
  }

  async function seedCreateOptionsCatalog(projectId: LocalProjectId) {
    const agentConfigId = await manager.createAgentConfig('custom', 'claude', machineId, 'Agent');
    const handle = await manager.repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId));
    writeMachineFlockRowToFlock(handle.flock, {
      key: machineFlockKeys.localProject(projectId),
      value: {
        id: projectId,
        name: 'Synthetic project',
        rootPath: tempDir,
        createdAtMs: 1,
      },
    });
    await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), {
      agentConfigId,
      project: { kind: 'local', localProjectId: projectId },
    } satisfies Partial<SessionMeta>);
    await manager.repo.flush();
    return agentConfigId;
  }

  const readCreateOptions = (args: Record<string, unknown> = {}) =>
    runWithDaemonWorkspace(daemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_create_options', args)
    );

  function rejectStreamsSync() {
    const metaSync = vi
      .spyOn(manager, 'syncMetaOrThrow')
      .mockRejectedValue(new Error('ECONNRESET'));
    const flockSync = vi
      .spyOn(manager, 'syncFlockDocOrThrow')
      .mockRejectedValue(new FlockSyncTimeoutError('Synthetic Streams timeout'));
    return { metaSync, flockSync };
  }

  it('returns local create options without starting Streams sync', async () => {
    const projectId = 'synthetic-project' as LocalProjectId;
    const agentConfigId = await seedCreateOptionsCatalog(projectId);
    const agentRoleId = 'synthetic-role' as AgentRoleId;
    await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), { agentRoleId });
    await manager.repo.flush();
    stubCreateOptionsReaders();
    const { metaSync, flockSync } = rejectStreamsSync();

    const result = await readCreateOptions();

    expect(metaSync).not.toHaveBeenCalled();
    expect(flockSync).not.toHaveBeenCalled();
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({
      ok: true,
      defaultAgentConfigId: agentConfigId,
      agentConfigs: [{ id: agentConfigId }],
      localProjects: [{ id: projectId, name: 'Synthetic project' }],
      current: {
        agentRoleId,
        workContext: {
          kind: 'local',
          projectId,
          localProjectName: 'Synthetic project',
        },
      },
    });
  });

  it('returns retryable SYNC_UNAVAILABLE when the unready local replica cannot validate create options', async () => {
    stubCreateOptionsReaders();
    vi.spyOn(manager, 'catalogBaselineReady').mockResolvedValue(false);
    const { metaSync, flockSync } = rejectStreamsSync();

    const missingCatalog = JSON.parse((await readCreateOptions()).content[0]?.text ?? '{}');
    expect(metaSync).not.toHaveBeenCalled();
    expect(flockSync).not.toHaveBeenCalled();
    expect(missingCatalog).toMatchObject({
      ok: false,
      error: { code: 'SYNC_UNAVAILABLE', retryable: true },
    });

    const agentConfigId = await manager.createAgentConfig('custom', 'claude', machineId, 'Agent');
    await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), {
      agentConfigId,
      project: { kind: 'local', localProjectId: 'missing-project' as LocalProjectId },
    } satisfies Partial<SessionMeta>);
    await manager.repo.flush();
    const missingProject = JSON.parse((await readCreateOptions()).content[0]?.text ?? '{}');
    expect(missingProject).toMatchObject({
      ok: false,
      error: { code: 'SYNC_UNAVAILABLE', retryable: true },
    });
    expect(missingProject.error.message).toContain('missing-project');
  });

  it('returns an empty agent catalog once the daemon baseline is ready', async () => {
    stubCreateOptionsReaders();
    vi.spyOn(manager, 'catalogBaselineReady').mockResolvedValue(true);
    const { metaSync, flockSync } = rejectStreamsSync();

    const result = await readCreateOptions();

    expect(metaSync).not.toHaveBeenCalled();
    expect(flockSync).not.toHaveBeenCalled();
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    const options = JSON.parse(result.content[0]?.text ?? '{}');
    expect(options).toMatchObject({
      ok: true,
      agentConfigs: [],
      localProjects: [],
      current: { workContext: { kind: 'chat' } },
    });
    expect(options.current).not.toHaveProperty('agentRoleId');
  });

  it('keeps an unauthorized machine denied without starting create-option sync', async () => {
    await seedCreateOptionsCatalog('synthetic-project' as LocalProjectId);
    stubCreateOptionsReaders({ allowed: false, reason: 'not_visible' });
    const { metaSync, flockSync } = rejectStreamsSync();

    const result = await readCreateOptions();

    expect(metaSync).not.toHaveBeenCalled();
    expect(flockSync).not.toHaveBeenCalled();
    expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL_ERROR', retryable: false },
    });
  });

  it('lists and reads session status from the daemon replica without starting Streams sync', async () => {
    stubCreateOptionsReaders();
    const rpc = vi
      .spyOn(commandRuntime, 'withMachineRpcClient')
      .mockRejectedValue(new Error('No loopback'));
    const details: boolean[] = [];
    daemon.host = createEnvironment({
      readLiveStatus: async (id, includeActivity) => {
        details.push(includeActivity);
        return {
          type: 'session/live-status_response',
          success: true,
          machineId,
          sessionId: id,
          state: 'running',
          observedAtMs: Date.now(),
        };
      },
    }).host;
    const { metaSync, flockSync } = rejectStreamsSync();

    const listed = await runWithDaemonWorkspace(daemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_list', {})
    );
    const status = await runWithDaemonWorkspace(daemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_status_many', { sessionIds: [sessionId] })
    );

    expect(metaSync).not.toHaveBeenCalled();
    expect(flockSync).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(details).toEqual([false, true]);
    expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
    expect(JSON.parse(listed.content[0]?.text ?? '{}')).toMatchObject({
      items: [expect.objectContaining({ id: sessionId, executionState: 'busy' })],
    });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(JSON.parse(status.content[0]?.text ?? '{}')).toMatchObject({
      items: [{ sessionId, ok: true }],
    });
  });

  it('links, lists and unlinks pull requests of the calling Session only, as agent records', async () => {
    const call = (args: unknown) =>
      runWithDaemonWorkspace(daemon, () =>
        executeDaemonSessionTool(context(), 'lody_session_manage', args)
      );
    const decode = (result: { content: Array<{ text?: string }> }) =>
      JSON.parse(result.content[0]?.text ?? '{}');
    const readLinks = async () =>
      Object.entries(
        ((await manager.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta ?? {}) as Record<
          string,
          unknown
        >
      ).filter(([key]) => key.startsWith('prLink:'));
    const url = 'https://github.com/owner/repo/pull/7';

    const linked = await call({ action: 'pr_link', arguments: { url } });
    expect(linked.isError, JSON.stringify(linked)).not.toBe(true);
    expect(decode(linked)).toEqual({ linked: true, sessionId, url });
    expect(await readLinks()).toEqual([
      [`prLink:${url}`, expect.objectContaining({ k: 'l', o: 'a' })],
    ]);
    expect(decode(await call({ action: 'pr_list' })).items).toEqual([
      expect.objectContaining({ kind: 'pending', url }),
    ]);

    // The target is always the calling Session: no argument can name another one.
    await expect(
      call({ action: 'pr_link', arguments: { url, sessionId: 'another-session' } })
    ).rejects.toThrow();
    const unsupported = await call({
      action: 'pr_link',
      arguments: { url: 'https://example.test/owner/repo/merge_requests/1' },
    });
    expect(unsupported.isError).toBe(true);
    expect(decode(unsupported)).toEqual({ linked: false, reason: 'unsupported' });

    const unlinked = await call({ action: 'pr_unlink', arguments: { url } });
    expect(decode(unlinked)).toEqual({ linked: false, unlinked: true, sessionId, url });
    expect(await readLinks()).toEqual([
      [`prLink:${url}`, expect.objectContaining({ k: 'u', o: 'a' })],
    ]);
    expect(decode(await call({ action: 'pr_list' })).items).toEqual([]);
  });

  it('never runs a Session share over daemon IPC; it stays in the MCP process', async () => {
    await expect(
      runWithDaemonWorkspace(daemon, () =>
        executeDaemonSessionTool(context(), 'lody_session_manage', {
          action: 'share',
          arguments: { requestId: 'share-1', purpose: 'Show the result' },
        })
      )
    ).rejects.toThrow('Unsupported daemon Session tool call: lody_session_manage');
  });

  it('does not report an older failure after the newest user Turn succeeds', async () => {
    stubCreateOptionsReaders();
    const doc = await manager.getOrCreateSessionDoc(sessionId);
    const backend = await createSessionBackend(doc, await doc.getMetaState());
    await backend.appendHistoryTurn({
      id: 'failed-user',
      role: 'user',
      status: 'failed',
      timestamp: '2026-11-03T20:15:00.000Z',
      items: [{ type: 'text', text: 'run the delegated work' }],
      fileDiff: [],
    } as never);
    await backend.appendHistoryTurn({
      id: 'failed-notice',
      role: 'system',
      timestamp: '2026-11-03T20:15:01.000Z',
      items: [
        {
          type: 'system_notice',
          name: 'chat_failed',
          meta: {
            reason: 'acp_upstream_api_error',
            message: "You've hit your 5-hour limit · resets 6am (UTC)",
          },
        },
      ],
      fileDiff: [],
    } as never);
    await backend.appendHistoryTurn({
      id: 'recovered-user',
      role: 'user',
      status: 'handled',
      timestamp: '2026-11-03T21:00:00.000Z',
      items: [{ type: 'text', text: 'retry after the quota reset' }],
      fileDiff: [],
    } as never);

    const status = await runWithDaemonWorkspace(daemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_status_many', { sessionIds: [sessionId] })
    );
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    const item = JSON.parse(status.content[0]?.text ?? '{}').items[0];
    expect(item).toMatchObject({ ok: true, sessionId });
    expect(item.value).not.toHaveProperty('lastTurnFailure');
  });

  it('keeps bound owner history and archive usable without cloud configuration while other identities stay denied', async () => {
    delete process.env.LODY_AUTH_URL;
    delete process.env.LODY_AUTH_SITE_URL;
    delete process.env.LODY_SERVER_URL;
    loadEnv();
    vi.mocked(cloudCliPort.canReadSessionForCliRequester).mockRestore();
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(workspaceApi, 'listWorkspacesForToken').mockRejectedValue(
      new Error('Discovery is down')
    );
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    daemon.readInvocation = (id) => ({
      type: 'session/active-invocation-context',
      active: true,
      sessionId: id,
      requesterUserId: ownerUserId,
      sourceTurnId: 'owner-turn',
      inputConfig: { cliType: 'custom', agentType: 'claude' },
    });
    daemon.readAccess = () => ({
      status: 'authorized',
      workspace: { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'owner' },
    });
    const backend = await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId));
    await backend.appendHistoryTurn({
      id: 'owner-local-context',
      role: 'user',
      timestamp: '2026-11-10T00:00:00Z',
      items: [{ type: 'text', text: 'owner local history' }],
      fileDiff: [],
    } as never);
    const call = (name: string, args: Record<string, unknown>) =>
      runWithDaemonWorkspace(daemon, () => executeDaemonSessionTool(context(), name, args));
    const read = await call('lody_session_history', { sessionId });
    expect(read.isError, JSON.stringify(read)).not.toBe(true);
    expect(read.content[0]?.text).toContain('owner local history');
    const authorized = daemon.readAccess;
    daemon.readAccess = () => ({ status: 'revoked' });
    const revoked = await call('lody_session_manage', {
      action: 'archive',
      arguments: { sessionId },
    });
    expect(revoked.isError).toBe(true);
    expect((await manager.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta.isArchived).toBe(
      false
    );
    daemon.readAccess = authorized;
    const archived = await call('lody_session_manage', {
      action: 'archive',
      arguments: { sessionId },
    });
    expect(archived.isError, JSON.stringify(archived)).not.toBe(true);
    expect((await manager.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta.isArchived).toBe(
      true
    );
    // Neither a different driving human nor a different target machine inherits native ownership.
    const ownerInvocation = daemon.readInvocation;
    daemon.readInvocation = (id) => ({
      ...ownerInvocation(id),
      requesterUserId: 'synthetic-collaborator',
    });
    const sharedReader = await call('lody_session_history', { sessionId });
    expect(sharedReader.isError).toBe(true);
    expect(sharedReader.content[0]?.text).toContain('SESSION_HISTORY_DENIED');
    expect(sharedReader.content[0]?.text).not.toContain('owner local history');
    daemon.readInvocation = ownerInvocation;
    const foreign = await manager.createSession(machineId, 'custom', 'claude');
    await manager.repo.upsertDocMeta(getSessionRoomId(foreign), { machineId: 'foreign-machine' });
    const remote = await call('lody_session_history', { sessionId: foreign });
    expect(remote.isError).toBe(true);
    expect(remote.content[0]?.text).toContain('SESSION_HISTORY_DENIED');
    expect(remote.content[0]?.text).not.toContain('owner local history');
  });

  it('reads the first history page when an agent runtime that forces every field fills cursor with null or blank text', async () => {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    const workspace = { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'member' };
    const backend = await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId));
    await backend.appendHistoryTurn({
      id: 'first-page-context',
      role: 'user',
      timestamp: '2026-11-10T00:00:00Z',
      items: [{ type: 'text', text: 'first page context' }],
      fileDiff: [],
    } as never);
    const call = async (args: Record<string, unknown>) => {
      const result = await runWithDaemonWorkspace(
        { ...daemon, readAccess: () => ({ status: 'authorized', workspace }) },
        () => executeDaemonSessionTool(context(), 'lody_session_history', { sessionId, ...args })
      );
      return { isError: result.isError === true, text: result.content[0]?.text ?? '' };
    };

    const omitted = await call({});
    expect(omitted.isError, omitted.text).toBe(false);
    expect(omitted.text).toContain('first page context');
    for (const direction of ['backward', 'forward'] as const) {
      for (const cursor of [null, '', '   ']) {
        const read = await call({ direction, cursor });
        expect(read.isError, `${direction} ${JSON.stringify(cursor)}: ${read.text}`).toBe(false);
        expect(JSON.parse(read.text).items).toEqual(JSON.parse(omitted.text).items);
      }
    }
    const placeholder = await call({ cursor: 'none' });
    expect(placeholder.isError).toBe(true);
    expect(placeholder.text).toContain('CURSOR_INVALID');
  });

  it('reports the latest failed turn and marks its history entry', async () => {
    stubCreateOptionsReaders();
    const doc = await manager.getOrCreateSessionDoc(sessionId);
    const backend = await createSessionBackend(doc, await doc.getMetaState());
    await backend.appendHistoryTurn({
      id: 'failed-user',
      role: 'user',
      status: 'failed',
      timestamp: '2026-11-03T20:15:00.000Z',
      items: [{ type: 'text', text: 'run the delegated work' }],
      fileDiff: [],
    } as never);
    await backend.appendHistoryTurn({
      id: 'failed-notice',
      role: 'system',
      timestamp: '2026-11-03T20:15:01.000Z',
      items: [
        {
          type: 'system_notice',
          name: 'chat_failed',
          meta: {
            reason: 'acp_upstream_api_error',
            message: "You've hit your 5-hour limit · resets 6am (UTC)",
          },
        },
      ],
      fileDiff: [],
    } as never);

    const status = await runWithDaemonWorkspace(daemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_status_many', { sessionIds: [sessionId] })
    );
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(JSON.parse(status.content[0]?.text ?? '{}')).toMatchObject({
      items: [
        {
          ok: true,
          sessionId,
          value: {
            lastTurnFailure: {
              reason: 'usage_limit',
              detail: "You've hit your 5-hour limit · resets 6am (UTC)",
              at: '2026-11-03T20:15:01.000Z',
              resetAt: '2026-11-04T06:00:00.000Z',
              turnId: 'failed-user',
            },
          },
        },
      ],
    });

    const history = await runWithDaemonWorkspace(daemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_history', { sessionId })
    );
    expect(history.isError, JSON.stringify(history)).not.toBe(true);
    expect(JSON.parse(history.content[0]?.text ?? '{}').items).toContainEqual(
      expect.objectContaining({
        id: 'failed-user',
        isError: true,
        errorReason: 'usage_limit',
      })
    );
  });

  it.each(['synthetic', 'local'])(
    'reads individual grants as the active human in a cloud workspace named %s, never as the daemon owner',
    async (slug) => {
      stubCreateOptionsReaders();
      vi.mocked(commandRuntime.resolveWorkspaceOrThrow).mockResolvedValue({
        id: workspaceId,
        name: 'Synthetic',
        slug,
        role: 'owner',
      });
      const backend = await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId));
      await backend.appendHistoryTurn({
        id: 'private-context',
        role: 'user',
        timestamp: '2026-11-10T00:00:00.000Z',
        items: [{ type: 'text', text: 'individual context' }],
        fileDiff: [],
      } as never);
      let recipient = 'synthetic-collaborator';
      vi.mocked(cloudCliPort.canReadSessionForCliRequester).mockImplementation(
        async (input) =>
          input.requester.userId === recipient &&
          input.machineId === machineId &&
          input.rootSessionId === sessionId
      );
      const read = () =>
        runWithDaemonWorkspace(daemon, () =>
          executeDaemonSessionTool(context(), 'lody_session_history', { sessionId })
        );
      const granted = await read();
      expect(granted.isError, JSON.stringify(granted)).not.toBe(true);
      expect(JSON.parse(granted.content[0]?.text ?? '{}').items).toContainEqual(
        expect.objectContaining({ id: 'private-context' })
      );
      recipient = ownerUserId;
      const denied = await read();
      expect(denied.isError).toBe(true);
      expect(denied.content[0]?.text).toContain('SESSION_HISTORY_DENIED');
      expect(denied.content[0]?.text).not.toContain('individual context');
      daemon.readInvocation = (id) => ({
        type: 'session/active-invocation-context',
        active: true,
        sessionId: id,
        requesterUserId: ownerUserId,
        sourceTurnId: 'owner-turn',
        inputConfig: {},
      });
      expect((await read()).isError).not.toBe(true);
    }
  );

  async function createRemoteSession() {
    const otherMachineId = 'synthetic-other-machine' as MachineId;
    await manager.registerMachine(otherMachineId, {
      id: otherMachineId,
      name: 'Other',
      ownerUserId,
    });
    const remoteSessionId = await manager.createSession(otherMachineId, 'custom', 'claude');
    await manager.repo.flush();
    return remoteSessionId;
  }

  /** Gate only the transport. Promise Repo still owns real room leases and documents. */
  async function holdRemoteRooms(...ids: SessionId[]) {
    const remote = new Set(ids.map(getSessionRoomId));
    const transport = makePromiseRepoNetwork().transport();
    const join = transport.joinDocRoom;
    const rooms: Array<{
      id: string;
      released: boolean;
      firstSync: ReturnType<typeof testSignal>;
    }> = [];
    transport.joinDocRoom = (id, ...args) => {
      const sub = join(id, ...args);
      if (!remote.has(id)) return sub;
      const room = { id, released: false, firstSync: testSignal() };
      rooms.push(room);
      return {
        ...sub,
        firstSyncedWithRemote: room.firstSync.promise,
        unsubscribe() {
          room.released = true;
          sub.unsubscribe();
        },
      };
    };
    await manager.repo.addTransport('streams', transport);
    return rooms;
  }

  const callTool = (name: string, args: Record<string, unknown>) =>
    runWithDaemonWorkspace(daemon, () => executeDaemonSessionTool(context(), name, args));

  it('resumes each page exactly once when activity timestamps round to the same millisecond', async () => {
    stubCreateOptionsReaders();
    const source = (await manager.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta;
    if (!source) throw new Error('Missing source session');
    const ids = ['case-A', 'case_a', 'case-b'] as SessionId[];
    for (const [i, id] of ids.entries()) {
      await manager.repo.upsertDocMeta(getSessionRoomId(id), {
        ...source,
        id,
        isArchived: true,
        lastMessageAt: 1_000.9 - i / 3,
      });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (const _ of ids) {
      const page = await callTool('lody_session_list', { archive: 'archived', limit: 1, cursor });
      expect(page.isError, JSON.stringify(page)).not.toBe(true);
      const result = JSON.parse(page.content[0]?.text ?? '{}');
      expect(result.items).toHaveLength(1);
      seen.push(result.items[0].id);
      cursor = result.nextCursor;
    }
    expect(seen).toEqual(ids.toSorted((a, b) => b.localeCompare(a)));
    expect(cursor).toBeUndefined();
  });

  it('lists changes to archived history and queues without a metadata signal or a live owner', async () => {
    stubCreateOptionsReaders();
    vi.spyOn(commandRuntime, 'withMachineRpcClient').mockRejectedValue(new Error('Unavailable'));
    const docId = getSessionRoomId(sessionId);
    await manager.repo.upsertDocMeta(docId, { isArchived: true, historyBackend: 'loro' });
    await manager.repo.flush();
    const sibling = await createCliSqliteRepoStore(workspaceId);
    const doc = new LoroDoc();
    const history = createHistoryWriter(doc);
    const timestamp = '2026-11-01T00:00:00.000Z';
    const save = () =>
      sibling.storageAdapter.save({
        type: 'doc-snapshot',
        docId,
        snapshot: doc.export({ mode: 'snapshot' }),
      });
    const busy = async () => {
      const page = await callTool('lody_session_list', { archive: 'any', executionState: 'busy' });
      expect(page.isError, JSON.stringify(page)).not.toBe(true);
      return JSON.parse(page.content[0]?.text ?? '{}').items.map((item: { id: string }) => item.id);
    };
    try {
      const row = { timestamp, items: [], fileDiff: [] };
      history.append({ ...row, id: 'started', role: 'assistant', finished: false });
      for (const id of ['a', 'b', 'c'])
        history.append({ ...row, id, role: 'user', status: 'handled' });
      await save();
      expect(await busy()).toEqual([sessionId]);
      expect(await busy()).toEqual([sessionId]);
      expect(manager.peekSessionDoc(sessionId)).toBeUndefined();

      // A newer completed assistant overrides the older unfinished one.
      history.append({ ...row, id: 'complete', role: 'assistant', finished: true });
      await save();
      expect(await busy()).toEqual([]);

      // An earlier explicit sync can leave a bare Repo handle. The sibling
      // appends after the snapshot without changing that snapshot's digest.
      await manager.repo.openPersistedDoc(docId);
      const from = doc.version();
      history.append({ ...row, id: 'resumed', role: 'assistant', finished: false });
      await sibling.storageAdapter.save({
        type: 'doc-update',
        docId,
        update: doc.export({ mode: 'update', from }),
      });
      expect(await busy()).toEqual([sessionId]);
      expect(manager.peekSessionDoc(sessionId)).toBeUndefined();

      await manager.releaseTransientDoc(docId);
      const live = await manager.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(live, { historyBackend: 'loro' });
      await backend.appendHistoryTurn({ ...row, id: 'done', role: 'assistant', finished: true });
      const lastAccess = manager.cachedSessionDocLastAccessMs(sessionId)!;
      vi.useFakeTimers({ toFake: ['Date'], now: lastAccess + 60_000 });
      expect(await busy()).toEqual([]);
      await live.pushMessageQueue({
        task: 'queued',
        userId: ownerUserId,
        userTurnId: 'queue-only',
        timestamp,
        project: undefined,
        operationId: undefined,
        isEditing: undefined,
        editingStartedAt: undefined,
        e2eeIntent: undefined,
      });
      expect(await busy()).toEqual([sessionId]);
      expect(manager.peekSessionDoc(sessionId)).toBe(live);
      expect(manager.cachedSessionDocLastAccessMs(sessionId)).toBe(lastAccess);
    } finally {
      vi.useRealTimers();
      doc.free();
      sibling.sqliteStore.close();
    }
  });

  it('bounds overlapping list refreshes while a known-id read can still join and all rooms drain', async () => {
    stubCreateOptionsReaders();
    vi.spyOn(commandRuntime, 'withMachineRpcClient').mockRejectedValue(new Error('Unavailable'));
    const ids = [await createRemoteSession()];
    while (ids.length < SESSION_LIST_REFRESH_LIMIT * 3)
      ids.push(
        await manager.createSession('synthetic-other-machine' as MachineId, 'custom', 'claude')
      );
    await manager.repo.flush();
    const rooms = await holdRemoteRooms(...ids);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const scan = () => callTool('lody_session_list', { archive: 'any', executionState: 'busy' });
    const pages = await Promise.all([scan(), scan(), scan()]);
    for (const page of pages) expect(page.isError, JSON.stringify(page)).not.toBe(true);
    const joined = new Set(rooms.map((room) => room.id));
    expect(joined.size).toBe(SESSION_LIST_REFRESH_LIMIT);
    expect(rooms).toHaveLength(joined.size);
    const other = ids.find((id) => !joined.has(getSessionRoomId(id)));
    if (!other) throw new Error('Missing unscanned remote Session');
    const history = callTool('lody_session_history', { sessionId: other });
    await vi.waitFor(() => expect(rooms.at(-1)?.id).toBe(getSessionRoomId(other)));
    // The direct history request now owns its wait. A following scan must
    // still finish from the same replica before the network is released.
    expect((await scan()).isError).not.toBe(true);
    expect(rooms).toHaveLength(SESSION_LIST_REFRESH_LIMIT + 1);
    expect(rooms.some((room) => room.released)).toBe(false);
    for (const room of rooms) room.firstSync.resolve();
    expect((await history).isError).not.toBe(true);
    await vi.waitFor(() => expect(rooms.every((room) => room.released)).toBe(true));
    expect(manager.getConnectedRoomCount()).toBe(0);
  });

  it("reads another Machine's Sessions without keeping their rooms joined", async () => {
    // #2194: these reads joined other Machines' Session rooms for the life of
    // the daemon, so a room that never synced kept retrying forever.
    stubCreateOptionsReaders();
    const remoteSessionId = await createRemoteSession();
    const rooms = await holdRemoteRooms(remoteSessionId);
    const cachedBefore = manager.getConnectedRoomCount();

    // Status does not wait for the room, but keeps it while its first sync runs.
    const status = await callTool('lody_session_status_many', { sessionIds: [remoteSessionId] });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(JSON.parse(status.content[0]?.text ?? '{}')).toMatchObject({
      items: [{ sessionId: remoteSessionId, ok: true }],
    });
    expect(rooms.map((room) => room.released)).toEqual([false]);
    rooms[0]!.firstSync.resolve();
    await vi.waitFor(() => expect(rooms[0]!.released).toBe(true));

    // History waits briefly for a synced room and releases it after the read.
    const historyCall = callTool('lody_session_history', { sessionId: remoteSessionId });
    await vi.waitFor(() => expect(rooms).toHaveLength(2));
    rooms[1]!.firstSync.resolve();
    const history = await historyCall;
    expect(history.isError, JSON.stringify(history)).not.toBe(true);
    await vi.waitFor(() => expect(rooms[1]!.released).toBe(true));

    const listed = await callTool('lody_session_list', {});
    expect(JSON.parse(listed.content[0]?.text ?? '{}')).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: remoteSessionId })]),
    });
    rooms[2]!.firstSync.resolve();
    await vi.waitFor(() => expect(rooms[2]!.released).toBe(true));
    // A list must not arm local writers or keep idle execution wrappers either.
    expect(manager.getConnectedRoomCount()).toBe(cachedBefore);
  });

  it('answers history from the replica when a remote first sync stalls, then releases the room', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    stubCreateOptionsReaders();
    const remoteSessionId = await createRemoteSession();
    const rooms = await holdRemoteRooms(remoteSessionId);

    const historyCall = callTool('lody_session_history', { sessionId: remoteSessionId });
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(8_000);
    const history = await historyCall;
    // A stalled first sync is not a failed read.
    expect(history.isError, JSON.stringify(history)).not.toBe(true);
    expect(rooms[0]!.released).toBe(false);

    // While that room is still retained, later reads answer without waiting again.
    let settled = false;
    const retained = callTool('lody_session_history', { sessionId: remoteSessionId }).then(
      (result) => {
        settled = true;
        return result;
      }
    );
    await vi.waitFor(() => expect(settled).toBe(true));
    expect((await retained).isError).not.toBe(true);

    await vi.advanceTimersByTimeAsync(TRANSIENT_DOC_ROOM_RETAIN_MS);
    await vi.waitFor(() => expect(rooms[0]!.released).toBe(true));
    // The next read joins again, so a recovered room can still reach the replica.
    const again = callTool('lody_session_history', { sessionId: remoteSessionId });
    await vi.waitFor(() => expect(rooms).toHaveLength(2));
    rooms[1]!.firstSync.resolve();
    expect((await again).isError).not.toBe(true);
    await vi.waitFor(() => expect(rooms[1]?.released).toBe(true));
  });

  it('keeps a completed remote history read when its temporary wrapper cleanup fails', async () => {
    stubCreateOptionsReaders();
    const remoteSessionId = await createRemoteSession();
    const rooms = await holdRemoteRooms(remoteSessionId);
    const destroy = SessionDocument.prototype.destroy;
    vi.spyOn(SessionDocument.prototype, 'destroy').mockImplementationOnce(
      async function (this: SessionDocument, options) {
        await destroy.call(this, options);
        throw new Error('Synthetic wrapper cleanup failure');
      }
    );

    const historyCall = callTool('lody_session_history', { sessionId: remoteSessionId });
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    rooms[0]!.firstSync.resolve();
    const history = await historyCall;
    expect(history.isError, JSON.stringify(history)).not.toBe(true);
    await vi.waitFor(() => expect(rooms[0]!.released).toBe(true));
    // The failure is not cached: the next read succeeds normally.
    const again = callTool('lody_session_history', { sessionId: remoteSessionId });
    await vi.waitFor(() => expect(rooms).toHaveLength(2));
    rooms[1]!.firstSync.resolve();
    expect((await again).isError).not.toBe(true);
  });

  it('isolates one unreadable Session from list and status siblings', async () => {
    stubCreateOptionsReaders();
    const remoteSessionId = await createRemoteSession();
    // A live holder rules out the detached SQLite path for both observations.
    await manager.getOrCreateSessionDoc(remoteSessionId);
    const original = new Error('Synthetic Session doc read failure');
    const readTransiently = manager.readSessionDocTransiently.bind(manager);
    let failing = true;
    vi.spyOn(manager, 'readSessionDocTransiently').mockImplementation(async (id, read, options) => {
      if (failing && id === remoteSessionId) throw original;
      return await readTransiently(id, read, options);
    });

    const listed = await callTool('lody_session_list', {});
    expect(listed.isError, JSON.stringify(listed)).not.toBe(true);
    expect(JSON.parse(listed.content[0]?.text ?? '{}')).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: sessionId }),
        expect.objectContaining({ id: remoteSessionId, executionState: 'idle' }),
      ]),
    });
    const status = await callTool('lody_session_status_many', {
      sessionIds: [sessionId, remoteSessionId],
    });
    expect(status.isError, JSON.stringify(status)).not.toBe(true);
    expect(JSON.parse(status.content[0]?.text ?? '{}')).toMatchObject({
      items: [
        { sessionId, ok: true },
        {
          sessionId: remoteSessionId,
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: expect.stringContaining(original.message) },
        },
      ],
    });

    // The failure is not cached once the doc is readable again.
    failing = false;
    const recovered = await callTool('lody_session_status_many', { sessionIds: [remoteSessionId] });
    expect(JSON.parse(recovered.content[0]?.text ?? '{}')).toMatchObject({
      items: [{ sessionId: remoteSessionId, ok: true }],
    });
  });

  it('reports unknown, not offline, for a remote Machine when presence cannot prove absence', async () => {
    stubCreateOptionsReaders();
    const remoteSessionId = await createRemoteSession();
    const otherMachineId = 'synthetic-other-machine' as MachineId;
    // The incident shape: presence room not joined, Machine RPC unanswered.
    vi.spyOn(commandRuntime, 'withMachineRpcClient').mockRejectedValue(
      new Error('timeout: Machine status request timed out')
    );
    const presence = vi.spyOn(manager, 'getMachinePresenceView');
    const statusOf = async () => {
      const result = await callTool('lody_session_status_many', { sessionIds: [remoteSessionId] });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return JSON.parse(result.content[0]?.text ?? '{}').items[0].value;
    };

    presence.mockResolvedValue({ online: new Set(), synced: false });
    expect(await statusOf()).toMatchObject({
      machine: { state: 'unknown' },
      actions: { chat: 'allowed' },
    });

    // A fresh heartbeat proves online even while the room recycles its live read.
    presence.mockResolvedValue({ online: new Set([otherMachineId]), synced: false });
    expect(await statusOf()).toMatchObject({
      machine: { state: 'online' },
      actions: { chat: 'allowed' },
    });

    // Only a joined room lacking the heartbeat blocks chat.
    presence.mockResolvedValue({ online: new Set(), synced: true });
    expect(await statusOf()).toMatchObject({
      machine: { state: 'offline' },
      actions: { chat: 'temporarily_blocked', reason: { code: 'MACHINE_OFFLINE' } },
    });
  });

  it('returns a late room lease after a nonblocking list and live takeover', async () => {
    stubCreateOptionsReaders();
    const remoteSessionId = await createRemoteSession();
    const rooms = await holdRemoteRooms(remoteSessionId);
    const joined = testSignal();
    const gate = testSignal();
    const join = manager.repo.joinDocRoom.bind(manager.repo);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const joins = vi.spyOn(manager.repo, 'joinDocRoom').mockImplementationOnce(async (...args) => {
      const room = await join(...args);
      joined.resolve();
      await gate.promise;
      return room;
    });

    // Hold the SDK lease itself. The scan and live takeover must still return.
    const listed = await callTool('lody_session_list', {});
    expect(listed.isError).not.toBe(true);
    await joined.promise;
    // An overdue join still holds its slot until the SDK returns its lease.
    await vi.advanceTimersByTimeAsync(TRANSIENT_DOC_ROOM_RETAIN_MS + 1);
    expect((await callTool('lody_session_list', {})).isError).not.toBe(true);
    expect(joins).toHaveBeenCalledTimes(1);
    const live = await manager.getOrCreateSessionDoc(remoteSessionId);
    expect(rooms).toHaveLength(1);
    gate.resolve();
    await manager.cleanSessionDoc(remoteSessionId, { preserveStatus: true });
    await vi.waitFor(() => expect(rooms[0]?.released).toBe(true));
    expect(live.isDestroyed).toBe(true);
  });

  it('wakes sleeping Cloud Machines across create/chat while keeping discovery and status non-waking', async () => {
    stubCreateOptionsReaders();
    await seedCreateOptionsCatalog('proj-local' as LocalProjectId);
    await persistRemoteCatalogReceipt();
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();

    const cloudMachineId = 'cloud-machine-1' as MachineId;
    const personalMachineId = 'personal-offline-1' as MachineId;
    await manager.repo.upsertDocMeta(getMachineRoomId(cloudMachineId), {
      id: cloudMachineId,
      name: 'Cloud Worker',
      ownerUserId,
      hostType: 'cloud',
    });
    await manager.repo.upsertDocMeta(getMachineRoomId(personalMachineId), {
      id: personalMachineId,
      name: 'Personal Offline',
      ownerUserId,
      hostType: 'user',
    });
    const cloudAgentId = await manager.createAgentConfig(
      'custom',
      'claude',
      cloudMachineId,
      'Cloud Agent'
    );
    const personalAgentId = await manager.createAgentConfig(
      'custom',
      'claude',
      personalMachineId,
      'Personal Agent'
    );
    const cloudSessionId = await manager.createSession(cloudMachineId, 'custom', 'claude');
    const personalSessionId = await manager.createSession(personalMachineId, 'custom', 'claude');
    await manager.repo.flush();

    vi.spyOn(manager, 'getMachinePresenceView').mockResolvedValue({
      online: new Set([machineId]),
      synced: true,
    });
    vi.spyOn(ConvexHttpClient.prototype, 'query').mockImplementation(async (ref) => {
      if (getFunctionName(ref) === 'machines:canDelegateMachineUseFromCliToken') {
        return { allowed: true };
      }
      throw new Error(`Unexpected query: ${getFunctionName(ref)}`);
    });
    const wakeMutations: Array<{ name: string; args: Record<string, unknown> }> = [];
    vi.spyOn(ConvexHttpClient.prototype, 'mutation').mockImplementation(async (ref, args) => {
      const name = getFunctionName(ref);
      wakeMutations.push({ name, args: args as Record<string, unknown> });
      if (name === 'cloudMachines:ensureAwakeForCli') {
        return {
          kind: 'cloud_machine',
          wakeable: true,
          wakeScheduled: true,
          lifecycleState: 'ready',
          powerState: 'asleep',
        };
      }
      throw new Error(`Unexpected mutation: ${name}`);
    });

    const optionsRes = await callTool('lody_session_create_options', {});
    expect(optionsRes.isError, JSON.stringify(optionsRes)).not.toBe(true);
    const optionsBody = JSON.parse(optionsRes.content[0]?.text ?? '{}');
    expect(optionsBody.machines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: machineId, online: true, onlineStatus: 'online' }),
        expect.objectContaining({ id: cloudMachineId, online: false, onlineStatus: 'offline' }),
      ])
    );
    expect(optionsBody.machines.map((m: { id: string }) => m.id)).not.toContain(personalMachineId);

    const catalogRes = await callTool('lody_catalog', { action: 'machines' });
    expect(catalogRes.isError, JSON.stringify(catalogRes)).not.toBe(true);
    const catalogBody = JSON.parse(catalogRes.content[0]?.text ?? '{}');
    expect(catalogBody.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: cloudMachineId,
          onlineStatus: 'offline',
          availability: { state: 'available', reason: 'cloud_machine_auto_wake' },
        }),
        expect.objectContaining({
          id: personalMachineId,
          onlineStatus: 'offline',
          availability: { state: 'unavailable', reason: 'machine_offline' },
        }),
      ])
    );

    const statusRes = await callTool('lody_session_status_many', {
      sessionIds: [cloudSessionId, personalSessionId],
    });
    expect(statusRes.isError, JSON.stringify(statusRes)).not.toBe(true);
    const statusBody = JSON.parse(statusRes.content[0]?.text ?? '{}');
    expect(statusBody.items).toEqual([
      expect.objectContaining({
        sessionId: cloudSessionId,
        ok: true,
        value: expect.objectContaining({
          machine: { state: 'offline' },
          actions: { chat: 'allowed' },
        }),
      }),
      expect.objectContaining({
        sessionId: personalSessionId,
        ok: true,
        value: expect.objectContaining({
          machine: { state: 'offline' },
          actions: {
            chat: 'temporarily_blocked',
            reason: expect.objectContaining({ code: 'MACHINE_OFFLINE' }),
          },
        }),
      }),
    ]);
    expect(wakeMutations).toHaveLength(0);

    const capturedCreateOpts: sessionCommands.CreateOptions[] = [];
    vi.spyOn(sessionCommands, 'createSessionResult').mockImplementation(
      async (_a, _w, _m, _p, opts) => {
        capturedCreateOpts.push(opts);
        return {
          sessionId: opts.sessionId!,
          workspaceId,
          machineId: (opts.machine ?? cloudMachineId) as MachineId,
          userTurnId: opts.userTurnId!,
          agentConfigId: opts.agentConfig ?? cloudAgentId,
        } as never;
      }
    );

    const singleCreateRes = await callTool('lody_session_create', {
      operationId: 'op-cloud-single-create',
      machineId: cloudMachineId,
      agentConfigId: cloudAgentId,
      mcpServerIds: [],
      prompt: 'Run on sleeping cloud machine',
    });
    expect(singleCreateRes.isError, JSON.stringify(singleCreateRes)).not.toBe(true);
    expect(JSON.parse(singleCreateRes.content[0]?.text ?? '{}')).toMatchObject({
      state: 'active',
      items: [expect.objectContaining({ status: 'active', inputDurable: true })],
    });
    expect(capturedCreateOpts[0]?.cloudMachineWakeSatisfied).toBe(true);
    expect(wakeMutations).toEqual([
      {
        name: 'cloudMachines:ensureAwakeForCli',
        args: {
          cliToken: 'synthetic-token',
          workspaceId,
          lodyMachineId: cloudMachineId,
          requesterUserId: 'synthetic-collaborator',
          callerObservedOffline: true,
        },
      },
    ]);

    wakeMutations.length = 0;
    capturedCreateOpts.length = 0;
    const batchCreateRes = await callTool('lody_session_create', {
      operationId: 'op-cloud-batch-create',
      items: [
        {
          label: 'cloud-1',
          machineId: cloudMachineId,
          agentConfigId: cloudAgentId,
          mcpServerIds: [],
          prompt: 'Item 1',
        },
        {
          label: 'cloud-2',
          machineId: cloudMachineId,
          agentConfigId: cloudAgentId,
          mcpServerIds: [],
          prompt: 'Item 2',
        },
        {
          label: 'cloud-3',
          machineId: cloudMachineId,
          agentConfigId: cloudAgentId,
          mcpServerIds: [],
          prompt: 'Item 3',
        },
        {
          label: 'personal-offline',
          machineId: personalMachineId,
          agentConfigId: personalAgentId,
          mcpServerIds: [],
          prompt: 'Item 4',
        },
      ],
    });
    expect(batchCreateRes.isError, JSON.stringify(batchCreateRes)).not.toBe(true);
    const batchCreateBody = JSON.parse(batchCreateRes.content[0]?.text ?? '{}');
    expect(batchCreateBody.items).toEqual([
      expect.objectContaining({ label: 'cloud-1', status: 'active', inputDurable: true }),
      expect.objectContaining({ label: 'cloud-2', status: 'active', inputDurable: true }),
      expect.objectContaining({ label: 'cloud-3', status: 'active', inputDurable: true }),
      expect.objectContaining({
        label: 'personal-offline',
        status: 'failed',
        error: expect.objectContaining({ code: 'MACHINE_OFFLINE' }),
      }),
    ]);
    expect(wakeMutations).toHaveLength(1);
    expect(capturedCreateOpts).toHaveLength(3);
    expect(capturedCreateOpts.every((o) => o.cloudMachineWakeSatisfied === true)).toBe(true);

    await (
      await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId))
    ).appendHistoryTurn({
      id: 'synthetic-turn',
      role: 'user',
      timestamp: '2026-11-28T02:00:00.000Z',
      items: [{ type: 'text', text: 'Drive delegated work' }],
      fileDiff: [],
      finished: true,
    });

    vi.spyOn(sessionCommands, 'sendSessionChatResult').mockImplementation(
      async (_a, _w, _m, sid, _p, _cfg, _out, _req, orch) =>
        ({
          sessionId: sid,
          workspaceId,
          machineId: cloudMachineId,
          userTurnId: orch?.userTurnId ?? 'turn-1',
          delivery: 'queued',
        }) as never
    );

    wakeMutations.length = 0;
    const singleChatRes = await callTool('lody_session_chat', {
      operationId: 'op-cloud-single-chat',
      sessionId: cloudSessionId,
      prompt: 'Wake and chat',
    });
    expect(singleChatRes.isError, JSON.stringify(singleChatRes)).not.toBe(true);
    expect(JSON.parse(singleChatRes.content[0]?.text ?? '{}')).toMatchObject({
      state: 'active',
      items: [expect.objectContaining({ status: 'active', inputDurable: true })],
    });
    expect(wakeMutations).toHaveLength(1);

    wakeMutations.length = 0;
    const batchChatRes = await callTool('lody_session_chat', {
      operationId: 'op-cloud-batch-chat',
      items: [
        { label: 'chat-cloud-1', sessionId: cloudSessionId, prompt: 'First' },
        { label: 'chat-cloud-2', sessionId: cloudSessionId, prompt: 'Second' },
        { label: 'chat-personal', sessionId: personalSessionId, prompt: 'Offline' },
      ],
    });
    expect(batchChatRes.isError, JSON.stringify(batchChatRes)).not.toBe(true);
    expect(JSON.parse(batchChatRes.content[0]?.text ?? '{}').items).toEqual([
      expect.objectContaining({ label: 'chat-cloud-1', status: 'active', inputDurable: true }),
      expect.objectContaining({ label: 'chat-cloud-2', status: 'active', inputDurable: true }),
      expect.objectContaining({
        label: 'chat-personal',
        status: 'failed',
        error: expect.objectContaining({ code: 'MACHINE_OFFLINE' }),
      }),
    ]);
    expect(wakeMutations).toHaveLength(1);

    const deniedProjectId = '11111111-1111-4111-8111-111111111111' as LocalProjectId;
    const allowedProjectId = '22222222-2222-4222-8222-222222222222' as LocalProjectId;
    const cloudFlockHandle = await manager.repo.openFlockDoc(
      getMachineFlockDocId(workspaceId, cloudMachineId)
    );
    writeMachineFlockRowToFlock(cloudFlockHandle.flock, {
      key: machineFlockKeys.localProject(deniedProjectId),
      value: {
        id: deniedProjectId,
        name: 'Denied Cloud Project',
        rootPath: tempDir,
        createdAtMs: 1,
      },
    });
    writeMachineFlockRowToFlock(cloudFlockHandle.flock, {
      key: machineFlockKeys.localProject(allowedProjectId),
      value: {
        id: allowedProjectId,
        name: 'Allowed Cloud Project',
        rootPath: tempDir,
        createdAtMs: 2,
      },
    });
    await manager.repo.flush();

    vi.spyOn(ConvexHttpClient.prototype, 'mutation').mockImplementation(async (ref, args) => {
      const name = getFunctionName(ref);
      wakeMutations.push({ name, args: args as Record<string, unknown> });
      if (name === 'cloudMachines:ensureAwakeForCli') {
        if ((args as { localProjectId?: string }).localProjectId === deniedProjectId) {
          throw new Error('not_authorized: project not shared');
        }
        return {
          kind: 'cloud_machine',
          wakeable: true,
          wakeScheduled: true,
          lifecycleState: 'ready',
          powerState: 'asleep',
        };
      }
      throw new Error(`Unexpected mutation: ${name}`);
    });

    wakeMutations.length = 0;
    const singleCreateDeniedRes = await callTool('lody_session_create', {
      operationId: 'op-cloud-single-create-denied-project',
      machineId: cloudMachineId,
      agentConfigId: cloudAgentId,
      mcpServerIds: [],
      workContext: { kind: 'local', projectId: deniedProjectId },
      prompt: 'Denied project wake',
    });
    expect(singleCreateDeniedRes.isError).toBe(true);
    expect(JSON.parse(singleCreateDeniedRes.content[0]?.text ?? '{}')).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'COMMAND_REJECTED',
        retryable: false,
        message: expect.stringContaining('not_authorized'),
      }),
    });

    const singleCreateOfflineRes = await callTool('lody_session_create', {
      operationId: 'op-personal-single-create-offline',
      machineId: personalMachineId,
      agentConfigId: personalAgentId,
      mcpServerIds: [],
      prompt: 'Offline personal machine',
    });
    expect(singleCreateOfflineRes.isError).toBe(true);
    expect(JSON.parse(singleCreateOfflineRes.content[0]?.text ?? '{}')).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'MACHINE_OFFLINE',
        retryable: true,
      }),
    });

    wakeMutations.length = 0;
    capturedCreateOpts.length = 0;
    const batchIsolatedMemoRes = await callTool('lody_session_create', {
      operationId: 'op-cloud-batch-create-isolated-memo',
      items: [
        {
          label: 'denied-proj',
          machineId: cloudMachineId,
          agentConfigId: cloudAgentId,
          mcpServerIds: [],
          workContext: { kind: 'local', projectId: deniedProjectId },
          prompt: 'Denied project item',
        },
        {
          label: 'allowed-proj-1',
          machineId: cloudMachineId,
          agentConfigId: cloudAgentId,
          mcpServerIds: [],
          workContext: { kind: 'local', projectId: allowedProjectId },
          prompt: 'Allowed item 1',
        },
        {
          label: 'allowed-proj-2',
          machineId: cloudMachineId,
          agentConfigId: cloudAgentId,
          mcpServerIds: [],
          workContext: { kind: 'local', projectId: allowedProjectId },
          prompt: 'Allowed item 2',
        },
      ],
    });
    expect(batchIsolatedMemoRes.isError, JSON.stringify(batchIsolatedMemoRes)).not.toBe(true);
    expect(JSON.parse(batchIsolatedMemoRes.content[0]?.text ?? '{}').items).toEqual([
      expect.objectContaining({
        label: 'denied-proj',
        status: 'failed',
        error: expect.objectContaining({
          code: 'INVALID_ITEM',
          retryable: false,
          message: expect.stringContaining('not_authorized'),
        }),
      }),
      expect.objectContaining({ label: 'allowed-proj-1', status: 'active', inputDurable: true }),
      expect.objectContaining({ label: 'allowed-proj-2', status: 'active', inputDurable: true }),
    ]);
    expect(wakeMutations).toHaveLength(2);
    expect(capturedCreateOpts).toHaveLength(2);
  });

  it('keeps standalone discovery sync failures explicit and offline reads available', async () => {
    await seedRoles();
    vi.spyOn(manager, 'syncMetaOrThrow').mockRejectedValue(new Error('Metadata unavailable'));
    const args = { manager, auth: createAuth(), workspaceId };
    await expect(createResourceDiscovery(args)).rejects.toThrow('Use --offline');
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'syncFlockDocOrThrow').mockRejectedValue(new Error('Flock unavailable'));
    await expect((await createResourceDiscovery(args)).list('agent_role')).rejects.toThrow(
      'Flock unavailable'
    );
    // With no machine access, the readable Role still remains listed as unavailable.
    vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({
      allowed: false,
      reason: 'not_visible',
    });
    const offline = await createResourceDiscovery({ ...args, offline: true });
    expect((await offline.list('agent_role')).items).toMatchObject([{ id: ownerUserId }]);
  });

  it('reads the local daemon catalog without forcing synchronization', async () => {
    await seedRoles();
    vi.spyOn(manager, 'syncMetaOrThrow').mockRejectedValue(new Error('Metadata unavailable'));
    vi.spyOn(manager, 'syncFlockDocOrThrow').mockRejectedValue(new Error('Flock unavailable'));
    const environment = createEnvironment({
      readInvocation: daemon.readInvocation,
      dispatchSession: async () => {
        throw new Error('Unexpected dispatch');
      },
    });
    await runWithSessionCommandEnvironment(environment, async () => {
      const discovery = await createResourceDiscovery({
        manager,
        workspaceId,
        auth: environment.auth,
      });
      expect((await discovery.list('agent_role')).items).toMatchObject([
        { id: ownerUserId, machineId },
      ]);
    });
  });

  it('routes standalone CLI archive completion only to the owning daemon', async () => {
    const { AuthClient } = await import('@/lib/auth');
    const { MessageHandler } = await import('@/lib/message-handler');
    const { repo } = manager;
    const room = getSessionRoomId(await manager.createSession(machineId, 'custom', 'claude'));
    const status = SessionStatusFactory.idle();
    await repo.upsertDocMeta(room, { openedBySessionId: sessionId, status });
    const handler = Object.assign(Object.create(MessageHandler.prototype), {
      ...daemon,
      logger,
      workspaceDocument: manager,
      getAutomationSessionAuthority: () => ({ hasArchiveWork: () => false }),
    });
    vi.spyOn(commandRuntime, 'syncCommandTime').mockResolvedValue();
    vi.spyOn(commandRuntime, 'listWorkspaceCandidates').mockResolvedValue([
      { id: workspaceId, name: 'ws', slug: null, role: 'owner' },
    ]);
    vi.spyOn(commandRuntime, 'withWorkspaceManager').mockImplementation((_a, _w, _n, run) =>
      run(manager)
    );
    vi.spyOn(workspaceApi, 'canRequestMachineForCliToken').mockResolvedValue({ allowed: true });
    const ipc = vi.spyOn(commandRuntime, 'dispatchLocalControl');
    ipc.mockRejectedValueOnce(new Error('offline')).mockImplementation(async (request) => {
      const msg = parseLocalSessionControlRequest(JSON.stringify(request));
      vi.spyOn(repo, 'flush').mockRejectedValueOnce(new Error('settlement flush failed'));
      await handler.handleMessage(msg, { source: 'local' });
      return [];
    });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    const auth = vi.spyOn(AuthClient.prototype, 'getAuthInfo');
    const user = { id: ownerUserId, email: 'u@example.org' };
    const exit = process.exitCode;
    try {
      for (const id of [machineId, 'remote', machineId]) {
        expect((await repo.getDocMeta(room))?.meta.settledAt).toBeUndefined();
        handler.machineId = id;
        const machine = { machineId: id, machineName: 'test' };
        auth.mockReturnValue({ token: 't', user, machine });
        await sessionCommands.sessionCommand.parseAsync(['archive', sessionId], { from: 'user' });
        expect(process.exitCode).toBe(0);
        expect(ipc.mock.lastCall?.[1]?.timeoutMs).toBe(1500);
      }
      expect((await repo.getDocMeta(room))?.meta).toMatchObject({
        isArchived: false,
        settledAt: expect.any(Number),
      });
    } finally {
      process.exitCode = exit;
    }
  });

  it.each(['local', 'cloud'] as const)(
    'archives only contained Tabs through the %s daemon MCP entrypoint',
    async (composition) => {
      const root = {
        ...(await manager.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta,
        id: sessionId,
        isArchived: false,
        status: SessionStatusFactory.running(),
      } as SessionMeta;
      const tab = { ...root, id: 'archive-tab' as SessionId, parentSessionId: sessionId };
      const opened = {
        ...root,
        id: 'archive-opened' as SessionId,
        openedBySessionId: sessionId,
      };
      const openedByTab = {
        ...opened,
        id: 'archive-opened-by-tab' as SessionId,
        status: SessionStatusFactory.idle(),
        openedBySessionId: tab.id,
        openedByRootSessionId: sessionId,
      };
      const independentTab = {
        ...root,
        id: 'archive-independent-tab' as SessionId,
        parentSessionId: openedByTab.id,
      };
      const leaf = {
        ...openedByTab,
        id: 'leaf' as SessionId,
        openedBySessionId: independentTab.id,
      };
      const independentSessions = [opened, openedByTab, independentTab, leaf];
      const sessions = [root, tab, ...independentSessions];
      for (const session of sessions)
        await manager.repo.upsertDocMeta(getSessionRoomId(session.id), session);

      const environment = createEnvironment({
        dispatchSession: async () => {
          throw new Error('Archive must not dispatch a Session');
        },
      });
      daemon.host = environment.host;
      if (composition === 'cloud') {
        admitSharedMachineManagement();
        vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
        vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
          id: workspaceId,
          name: 'Synthetic',
          slug: 'synthetic',
          role: 'owner',
        });
      }
      const sync = vi.spyOn(manager, 'syncMetaOrThrow');
      sync.mockRejectedValueOnce(new Error('Synthetic metadata unavailable'));
      vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
      const archive = () => {
        const execute = () =>
          executeDaemonSessionTool(context(), 'lody_session_manage', {
            action: 'archive',
            arguments: { sessionId },
          });
        return composition === 'local'
          ? runWithSessionCommandEnvironment(environment, execute)
          : runWithDaemonWorkspace(daemon, execute);
      };

      expect((await archive()).isError).toBe(true);
      for (const session of sessions)
        expect((await manager.repo.getDocMeta(getSessionRoomId(session.id)))?.meta).toEqual(
          session
        );

      sync.mockResolvedValue();
      expect((await archive()).isError).not.toBe(true);
      for (const session of [openedByTab, leaf])
        expect((await manager.repo.getDocMeta(getSessionRoomId(session.id)))?.meta).toEqual(
          session
        );
      independentTab.status = SessionStatusFactory.idle();
      await manager.repo.upsertDocMeta(getSessionRoomId(independentTab.id), independentTab);
      // A Tab retiring during the goal read protects its entire branch until retry.
      const owner = await manager.getOrCreateSessionDoc(independentTab.id, { skipAutoRead: true });
      const backend = await createSessionBackend(owner);
      const readGoal = backend.readLatestGoal.bind(backend);
      vi.spyOn(backend, 'readLatestGoal').mockImplementationOnce(async () => {
        const goal = await readGoal();
        await manager.cleanSessionDoc(independentTab.id);
        return goal;
      });
      const rooms = await holdRemoteRooms(openedByTab.id, leaf.id);
      expect((await archive()).isError).not.toBe(true);
      for (const session of [openedByTab, leaf])
        expect((await manager.repo.getDocMeta(getSessionRoomId(session.id)))?.meta).toEqual(
          session
        );
      // Independent work keeps its resources. A retry preserves its completion time.
      let firstStamp: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await archive();
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.parse(result.content[0]?.text ?? '{}')).toEqual({
          ok: true,
          sessionId,
          archivedChildSessionIds: [tab.id],
        });
        const stamp = (await manager.repo.getDocMeta(getSessionRoomId(openedByTab.id)))?.meta
          .settledAt;
        expect(stamp).toEqual(expect.any(Number));
        if (!attempt) firstStamp = stamp;
        else expect(stamp).toBe(firstStamp);
      }
      expect(rooms).toEqual([]);
      for (const session of [root, tab])
        expect((await manager.repo.getDocMeta(getSessionRoomId(session.id)))?.meta).toMatchObject({
          isArchived: true,
          status: SessionStatusFactory.idle(),
        });
      for (const session of independentSessions)
        expect((await manager.repo.getDocMeta(getSessionRoomId(session.id)))?.meta).toEqual(
          session === openedByTab || session === leaf
            ? { ...session, settledAt: firstStamp }
            : session
        );
    }
  );

  it.each(['local', 'cloud'] as const)(
    'isolates batch archive failures and preserves ordered outcomes in %s',
    async (composition) => {
      const first = await manager.createSession(machineId, 'custom', 'claude');
      const second = await manager.createSession(machineId, 'custom', 'claude');
      const root = (await manager.repo.getDocMeta(getSessionRoomId(first)))?.meta as SessionMeta;
      const tab = { ...root, id: 'batch-tab' as SessionId, parentSessionId: first };
      const opened = { ...root, id: 'batch-opened' as SessionId, openedBySessionId: first };
      for (const session of [tab, opened])
        await manager.repo.upsertDocMeta(getSessionRoomId(session.id), session);
      vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
      vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
      if (composition === 'cloud') {
        admitSharedMachineManagement();
        vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
        vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
          id: workspaceId,
          name: 'Synthetic',
          slug: 'synthetic',
          role: 'owner',
        });
      }
      const run = (args: unknown) => {
        const execute = () =>
          executeDaemonSessionTool(context(), 'lody_session_manage', {
            action: 'archive',
            arguments: args,
          });
        return composition === 'local'
          ? runWithSessionCommandEnvironment(createEnvironment(), execute)
          : runWithDaemonWorkspace(daemon, execute);
      };
      // Invalid batches must fail before archiving any target.
      for (const args of [
        {},
        { sessionIds: [] },
        { sessionId: first, sessionIds: [second] },
        { sessionIds: [first, ` ${first} `] },
        { sessionIds: [first, '  '] },
        { sessionIds: [first, ...Array.from({ length: 20 }, (_, i) => `extra-${i}`)] },
      ]) {
        await expect(run(args)).rejects.toThrow();
        expect((await manager.repo.getDocMeta(getSessionRoomId(first)))?.meta?.isArchived).not.toBe(
          true
        );
      }
      vi.mocked(manager.syncMetaOrThrow).mockRejectedValueOnce(new Error('Synthetic sync failure'));
      const partial = await run({ sessionIds: [first, second] });
      expect(JSON.parse(partial.content[0]?.text ?? '{}')).toMatchObject({
        items: [
          { ok: false, sessionId: first },
          { ok: true, sessionId: second },
        ],
      });
      expect((await manager.repo.getDocMeta(getSessionRoomId(first)))?.meta?.isArchived).not.toBe(
        true
      );
      expect((await manager.repo.getDocMeta(getSessionRoomId(second)))?.meta?.isArchived).toBe(
        true
      );
      const foreignSession = `lody://session/${opened.id}?workspace=another-workspace`;
      const sessionIds = [first, 'missing-batch-session', foreignSession, second];
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await run({ sessionIds });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({
          items: [
            { ok: true, sessionId: first, archivedChildSessionIds: [tab.id] },
            {
              ok: false,
              sessionId: 'missing-batch-session',
              error: { message: expect.any(String) },
            },
            { ok: false, sessionId: foreignSession, error: { message: expect.any(String) } },
            { ok: true, sessionId: second, archivedChildSessionIds: [] },
          ],
        });
      }
      for (const id of [first, second, tab.id])
        expect((await manager.repo.getDocMeta(getSessionRoomId(id)))?.meta).toMatchObject({
          isArchived: true,
          status: SessionStatusFactory.idle(),
        });
      expect((await manager.repo.getDocMeta(getSessionRoomId(opened.id)))?.meta).toEqual(opened);
    }
  );

  it('serves bound Session tools from the daemon access verdict while workspace discovery is down', async () => {
    admitSharedMachineManagement();
    const list = vi
      .spyOn(workspaceApi, 'listWorkspacesForToken')
      .mockRejectedValue(new Error('Synthetic workspace discovery outage'));
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    const authorized: DaemonWorkspaceAccess = {
      status: 'authorized',
      workspace: { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'member' },
    };
    let access: DaemonWorkspaceAccess = authorized;
    const call = (name: string, args: Record<string, unknown>) =>
      runWithDaemonWorkspace({ ...daemon, readAccess: () => access }, () =>
        executeDaemonSessionTool(context(), name, args)
      );
    const text = (result: Awaited<ReturnType<typeof call>>) => result.content[0]?.text ?? '';

    const listed = await call('lody_session_list', {});
    expect(listed.isError, text(listed)).not.toBe(true);
    expect(JSON.parse(text(listed))).toMatchObject({
      items: [expect.objectContaining({ id: sessionId })],
    });

    // A confirmed revocation denies; it never falls back to cache or discovery.
    access = { status: 'revoked' };
    const denied = await call('lody_session_manage', {
      action: 'archive',
      arguments: { sessionId },
    });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('Workspace access was revoked');
    expect((await manager.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta).toMatchObject({
      isArchived: false,
    });

    // Restored access is used by the next call without restarting the daemon.
    access = authorized;
    const archived = await call('lody_session_manage', {
      action: 'archive',
      arguments: { sessionId },
    });
    expect(archived.isError, text(archived)).not.toBe(true);
    expect(list).not.toHaveBeenCalled();

    // Without a verdict the command still discovers, and keeps that failure visible.
    access = { status: 'unknown' };
    const undiscovered = await call('lody_session_list', {});
    expect(undiscovered.isError).toBe(true);
    expect(text(undiscovered)).toContain('Synthetic workspace discovery outage');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('resolves short Session ids, reports ambiguous prefixes and filters by pull request', async () => {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    const workspace = { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'member' };
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await runWithDaemonWorkspace(
        { ...daemon, readAccess: () => ({ status: 'authorized', workspace }) },
        () => executeDaemonSessionTool(context(), name, args)
      );
      return { isError: result.isError === true, text: result.content[0]?.text ?? '' };
    };
    const base = (await manager.repo.getDocMeta(getSessionRoomId(sessionId)))!.meta as SessionMeta;
    const seed = async (id: string, extra: Partial<SessionMeta>) => {
      await manager.repo.upsertDocMeta(getSessionRoomId(id as SessionId), {
        ...base,
        id: id as SessionId,
        ...extra,
      });
    };
    await seed('prefixunique-1111', {
      title: 'Fix sharing',
      branchName: 'fix/sharing',
      pullRequests: [{ url: 'https://github.com/LodyAI/Lody/pull/4094', status: 'open' }],
    });
    await seed('prefixdup-aaaa', { title: 'First' });
    await seed('prefixdup-bbbb', { title: 'Second' });

    const status = await call('lody_session_status_many', {
      sessionIds: ['prefixuniq', 'prefixdup'],
    });
    expect(status.isError, status.text).toBe(false);
    expect(JSON.parse(status.text).items).toEqual([
      expect.objectContaining({ ok: true, sessionId: 'prefixunique-1111' }),
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'SESSION_ID_AMBIGUOUS' }),
      }),
    ]);
    expect(JSON.stringify(JSON.parse(status.text).items[1])).toContain('prefixdup-bbbb');

    const history = await call('lody_session_history', { sessionId: 'prefixdup' });
    expect(history.isError).toBe(true);
    expect(history.text).toContain('SESSION_ID_AMBIGUOUS');

    for (const pullRequest of [
      { number: 4094 },
      { url: 'https://github.com/lodyai/lody/pull/4094/' },
    ]) {
      const listed = await call('lody_session_list', { pullRequest });
      expect(listed.isError, listed.text).toBe(false);
      expect(JSON.parse(listed.text).items).toEqual([
        expect.objectContaining({ id: 'prefixunique-1111', branch: 'fix/sharing' }),
      ]);
    }
    const none = await call('lody_session_list', { pullRequest: { number: 409 } });
    expect(JSON.parse(none.text).items).toEqual([]);
  });

  it('lists queued inputs and leaves them untouched when the target daemon cannot withdraw', async () => {
    admitSharedMachineManagement();
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    const targetAccess = vi
      .spyOn(sessionCommands, 'validateSessionChatTarget')
      .mockImplementation(async (args) => {
        if (args.delegatedRequester?.userId !== 'synthetic-collaborator')
          throw new Error('Withdraw must check the invoking user');
        return {} as never;
      });
    const workspace = { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'member' };
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await runWithDaemonWorkspace(
        { ...daemon, readAccess: () => ({ status: 'authorized', workspace }) },
        () => executeDaemonSessionTool(context(), name, args)
      );
      return { isError: result.isError === true, text: result.content[0]?.text ?? '' };
    };
    const targetId = await manager.createSession(machineId, 'custom', 'claude');
    const doc = await manager.getOrCreateSessionDoc(targetId);
    const backend = await createSessionBackend(doc, await doc.getMetaState());
    await backend.appendHistoryTurn({
      id: 'queued-1',
      role: 'user',
      status: 'pending',
      author: { v: 1, kind: 'agent', sessionId, turnId: 'synthetic-turn', name: 'Codex' },
      timestamp: '2026-11-03T01:00:00.000Z',
      items: [{ type: 'text', text: 'Also run the edge-case suite before reporting.' }],
      fileDiff: [],
    } as never);

    const listed = await call('lody_session_queue', { action: 'list', sessionId: targetId });
    expect(listed.isError, listed.text).toBe(false);
    expect(JSON.parse(listed.text).items).toEqual([
      expect.objectContaining({
        userTurnId: 'queued-1',
        own: true,
        sender: { kind: 'agent', sessionId },
        preview: 'Also run the edge-case suite before reporting.',
      }),
    ]);

    // The daemon fixture advertises no withdrawal capability, like an older release.
    const withdrawn = await call('lody_session_queue', {
      action: 'withdraw',
      sessionId: targetId,
      userTurnId: 'queued-1',
    });
    expect(JSON.parse(withdrawn.text)).toMatchObject({ outcome: 'error' });
    const read = await backend.history.readTurn('queued-1');
    expect(read.state === 'ready' ? read.turn.status : undefined).toBe(
      JSON.parse(listed.text).items[0].status
    );

    // A capable remote daemon is asked as the invoking Turn's user, never the owner.
    await manager.repo.upsertDocMeta(getMachineRoomId(machineId), {
      protocolCapabilities: { sessionInputWithdraw: 1 },
    } as never);
    const asked: Array<Record<string, unknown>> = [];
    vi.spyOn(commandRuntime, 'withMachineRpcClient').mockImplementation(async (_args, run) =>
      run({
        requestSessionWithdrawInput: async (request: Record<string, unknown>) => {
          asked.push(request);
          return {
            type: 'session/withdraw-input_response',
            sessionId: targetId,
            userTurnId: 'queued-1',
            outcome: 'withdrawn',
          };
        },
      } as never)
    );
    const remote = await call('lody_session_queue', {
      action: 'withdraw',
      sessionId: targetId,
      userTurnId: 'queued-1',
    });
    expect(JSON.parse(remote.text)).toMatchObject({ outcome: 'withdrawn' });
    expect(asked).toEqual([expect.objectContaining({ userId: 'synthetic-collaborator' })]);

    // A user without access to the target is refused before anything is sent.
    targetAccess.mockRejectedValue(new Error('Machine access denied for target'));
    const denied = await call('lody_session_queue', {
      action: 'withdraw',
      sessionId: targetId,
      userTurnId: 'queued-1',
    });
    expect(denied.isError).toBe(true);
    expect(asked).toHaveLength(1);

    // An unauthorized collaborator is denied on both queue listing and cancellation.
    const callAsIntruder = async (name: string, args: Record<string, unknown>) => {
      const result = await runWithDaemonWorkspace(
        {
          ...daemon,
          readAccess: () => ({ status: 'authorized', workspace }),
          readInvocation: (id) => ({
            type: 'session/active-invocation-context',
            active: true,
            sessionId: id,
            requesterUserId: 'intruder-user',
            sourceTurnId: 'intruder-turn',
            inputConfig: { cliType: 'custom', agentType: 'claude' },
          }),
        },
        () => executeDaemonSessionTool(context(), name, args)
      );
      return { isError: result.isError === true, text: result.content[0]?.text ?? '' };
    };

    const deniedList = await callAsIntruder('lody_session_queue', {
      action: 'list',
      sessionId: targetId,
    });
    expect(deniedList.isError).toBe(true);
    expect(deniedList.text).toContain('SESSION_MANAGEMENT_DENIED');

    const deniedCancel = await callAsIntruder('lody_session_cancel', {
      sessionId: targetId,
    });
    expect(deniedCancel.isError).toBe(true);
    expect(deniedCancel.text).toContain('SESSION_MANAGEMENT_DENIED');
  });

  it('binds daemon workspace resolution to the daemon identity and workspace', async () => {
    const list = vi.spyOn(workspaceApi, 'listWorkspacesForToken');
    const workspace = { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'member' };
    let access: DaemonWorkspaceAccess = { status: 'authorized', workspace };
    const auth = createAuth();
    await runWithDaemonWorkspace({ ...daemon, readAccess: () => access }, async () => {
      await expect(resolveWorkspaceOrThrow(auth)).resolves.toEqual(workspace);
      await expect(resolveWorkspaceOrThrow(auth, 'synthetic')).resolves.toEqual(workspace);
      // An explicit other workspace is refused, never replaced by the current one.
      await expect(resolveWorkspaceOrThrow(auth, 'other-workspace')).rejects.toThrow(
        'Daemon command workspace mismatch'
      );
      for (const other of [{ userId: 'other-user' }, { machineId: 'other-machine' as MachineId }])
        await expect(resolveWorkspaceOrThrow({ ...auth, ...other }, workspaceId)).rejects.toThrow(
          'restart the daemon'
        );
      access = { status: 'authorized', workspace: { ...workspace, id: 'other-workspace' } };
      await expect(resolveWorkspaceOrThrow(auth, workspaceId)).rejects.toThrow(
        'Daemon command workspace mismatch'
      );
      access = { status: 'unauthorized' };
      await expect(resolveWorkspaceOrThrow(auth, workspaceId)).rejects.toThrow(
        'CLI token is invalid or expired'
      );
    });
    expect(list).not.toHaveBeenCalled();
  });

  it('executes a Session tool for another requester against the daemon replica', async () => {
    const result = await runWithDaemonWorkspace(daemon, () =>
      executeDaemonSessionTool(context(), 'lody_operation', { action: 'list' })
    );
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({ items: [] });
  });

  it('returns syncing uncertainty for a detached cold catalog and reads normally after its baseline', async () => {
    await manager.cleanUp({ fast: true });
    manager = await LoroDocumentManager.create(workspaceId, ownerUserId, logger, {
      keepWorkspaceCatalogJoined: true,
      streamsTokens: {
        createTokenProvider: () => Effect.die(new Error('No real cloud token in this fixture')),
        createTokenProviderLegacy: () => {
          throw new Error('No real cloud token in this fixture');
        },
      },
    });
    daemon = { ...daemon, manager };
    const remoteMachineId = 'cold-machine' as MachineId;
    const id = getMachineFlockDocId(workspaceId, remoteMachineId);
    await manager.repo.upsertDocMeta(getMachineRoomId(remoteMachineId), {
      id: remoteMachineId,
      name: 'Remote',
      ownerUserId,
    });
    const roleDoc = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    writeWorkspaceAgentRoleToFlock(roleDoc.flock, {
      v: 1,
      id: 'cold-role' as AgentRoleId,
      name: 'Cold',
      ownerUserId: 'synthetic-collaborator',
      visibility: 'private',
      machineId: remoteMachineId,
      agentConfigId: 'cold-config' as AgentConfigId,
      runConfig: { modelId: 'remote-model' },
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const host = await LoroRepo.create({});
    const network = makePromiseRepoNetwork();
    let unsubscribe: (() => void) | undefined;
    try {
      const remote = await host.openFlockDoc(id);
      writeAgentConfigToFlock(remote.flock, {
        id: 'cold-config' as AgentConfigId,
        machineId: remoteMachineId,
        name: 'Remote',
        description: '',
        cliType: 'custom',
        agentType: 'claude',
        env: {},
      });
      await host.addTransport('streams', network.transport());
      await host.joinMetaRoom();
      await host.joinFlockDocRoom(id);
      vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
      const args = {
        manager,
        auth: createAuth(),
        workspaceId,
        delegatedRequester: { userId: 'synthetic-collaborator' },
        initialCatalogWaitMs: 0,
      };
      const discovery = await runWithDaemonWorkspace(daemon, () => createResourceDiscovery(args));
      const roleList = await discovery.list('agent_role');
      expect(roleList).toMatchObject({
        // Detached workspace flock has neither a baseline nor a persisted remote checkpoint yet.
        sync: { state: 'syncing', reason: 'catalog_syncing', listComplete: false },
        items: [{ availability: { state: 'unknown', reason: 'catalog_syncing' } }],
      });
      expect(roleList.sync).not.toHaveProperty('retryable');
      await expect(discovery.get('agent_config', 'cold-config')).rejects.toThrow('CATALOG_SYNCING');
      const local = await manager.repo.openFlockDoc(id);
      const received = testSignal();
      unsubscribe = local.flock.subscribe(() => {
        if (
          getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock(local.flock))[
            'cold-config' as AgentConfigId
          ]
        )
          received.resolve();
      });
      await manager.repo.addTransport('streams', network.transport());
      await received.promise;
      // A new request reads the same Promise replica; no forced catch-up is needed.
      vi.spyOn(manager, 'syncMetaOrThrow').mockRejectedValue(new Error('No request sync'));
      vi.spyOn(manager, 'syncFlockDocOrThrow').mockRejectedValue(new Error('No request sync'));
      const ready = await runWithDaemonWorkspace(daemon, () => createResourceDiscovery(args));
      expect(await ready.get('agent_config', 'cold-config')).toMatchObject({
        item: { id: 'cold-config', name: 'Remote' },
      });
    } finally {
      unsubscribe?.();
      await host.destroy();
    }
  });

  it('validates Role creation against a cold remote config before publishing the review card', async () => {
    const network = makePromiseRepoNetwork();
    const host = await LoroRepo.create({});
    try {
      const remoteMachineId = 'remote-role-target' as MachineId;
      const id = getMachineFlockDocId(workspaceId, remoteMachineId);
      const room = await host.openFlockDoc(id);
      writeAgentConfigToFlock(room.flock, {
        id: 'remote-role-config' as AgentConfigId,
        machineId: remoteMachineId,
        name: 'Remote',
        description: '',
        cliType: 'custom',
        agentType: 'claude',
        env: {},
      });
      await host.addTransport('memory', network.transport());
      await host.joinMetaRoom();
      await host.joinFlockDocRoom(id);
      await manager.repo.addTransport('memory', network.transport());
      await manager.repo.upsertDocMeta(getMachineRoomId(remoteMachineId), {
        id: remoteMachineId,
        name: 'Remote',
        ownerUserId,
      });
      const session = await manager.getOrCreateSessionDoc(sessionId, { historyBackend: 'loro' });
      vi.spyOn(session, 'waitUntilSynced').mockResolvedValue(true);
      vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
      vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
        id: workspaceId,
        name: 'Synthetic',
        slug: 'synthetic',
        role: 'owner',
      });
      vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
      const result = await runWithDaemonWorkspace(daemon, () =>
        executeDaemonSessionTool(context(), 'lody_agent_role', {
          action: 'create',
          arguments: {
            requestId: 'cold-target',
            name: 'Remote Role',
            machineId: remoteMachineId,
            agentConfigId: 'remote-role-config',
          },
        })
      );
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({ pending: true });
      const originalSync = manager.syncFlockDocOrThrow.bind(manager);
      const originalFailure = new Error('Synthetic remote catalog outage');
      vi.spyOn(manager, 'syncFlockDocOrThrow').mockImplementation((docId, options) =>
        docId === id ? Promise.reject(originalFailure) : originalSync(docId, options)
      );
      const retry = await runWithDaemonWorkspace(daemon, () =>
        executeDaemonSessionTool(context(), 'lody_agent_role', {
          action: 'create',
          arguments: {
            requestId: 'cold-retry',
            name: 'Retry Role',
            machineId: remoteMachineId,
            agentConfigId: 'remote-role-config',
          },
        })
      );
      expect(retry.isError).toBe(true);
      expect(JSON.parse(retry.content[0]?.text ?? '{}')).toMatchObject({
        ok: false,
        error: { code: 'SYNC_UNAVAILABLE', retryable: true },
      });
    } finally {
      await host.destroy();
    }
  });

  it.each([
    ['create', 'metadata'],
    ['create', 'workspace'],
    ['create', 'target'],
    ['update', 'metadata'],
    ['update', 'workspace'],
  ] as const)(
    'keeps failed %s %s validation retryable without publishing a proposal',
    async (action, failure) => {
      const configId = await seedRoles();
      const session = await manager.getOrCreateSessionDoc(sessionId, { historyBackend: 'loro' });
      const backend = await createSessionBackend(session);
      vi.spyOn(session, 'waitUntilSynced').mockResolvedValue(true);
      vi.spyOn(manager, 'syncDocOrThrow').mockResolvedValue();
      vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
      vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
        id: workspaceId,
        name: 'Synthetic',
        slug: 'synthetic',
        role: 'owner',
      });
      vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
      let unavailable = true;
      const original = new Error('Synthetic synchronization outage');
      vi.spyOn(manager, 'syncMetaOrThrow').mockImplementation(async () => {
        if (unavailable && failure === 'metadata') throw original;
      });
      vi.spyOn(manager, 'syncFlockDocOrThrow').mockImplementation(async (id) => {
        if (
          unavailable &&
          id ===
            (failure === 'target'
              ? getMachineFlockDocId(workspaceId, machineId)
              : getWorkspaceFlockDocId(workspaceId))
        )
          throw original;
      });
      const requestId = `${action}-${failure}`;
      const args =
        action === 'create'
          ? { requestId, name: 'New role', machineId, agentConfigId: configId }
          : { requestId, roleId: 'synthetic-collaborator', patch: { description: 'Updated' } };
      const propose = () =>
        runWithDaemonWorkspace(daemon, () =>
          executeDaemonSessionTool(context(), 'lody_agent_role', { action, arguments: args })
        );
      const failed = await propose();
      expect(failed.isError).toBe(true);
      expect(JSON.parse(failed.content[0]?.text ?? '{}')).toMatchObject({
        error: { code: 'SYNC_UNAVAILABLE', retryable: true },
      });
      expect(await backend.readTurn(`agent-role-proposal-${requestId}`)).toMatchObject({
        state: 'missing',
      });
      unavailable = false;
      expect(JSON.parse((await propose()).content[0]?.text ?? '{}')).toMatchObject({
        pending: true,
      });
      expect(await backend.readTurn(`agent-role-proposal-${requestId}`)).toMatchObject({
        state: 'ready',
      });
    }
  );

  it('hydrates a cold headless daemon and receives later Role changes without a discovery sync', async () => {
    const docId = getWorkspaceFlockDocId(workspaceId);
    const network = makePromiseRepoNetwork();
    const host = await LoroRepo.create({});
    const remote = await host.openFlockDoc(docId);
    const remoteFlock = remote.flock;
    const local = await manager.repo.openFlockDoc(docId);
    const received = testSignal();
    const updated = testSignal();
    const reattached = testSignal();
    const detach = local.flock.subscribe(() => {
      const role = listWorkspaceAgentRoles(readWorkspaceFlockRowsFromFlock(local.flock)).find(
        (row) => row.id === 'remote-role'
      );
      if (role?.revision === 1) received.resolve();
      if (role?.revision === 2) updated.resolve();
      if (role?.revision === 3) reattached.resolve();
    });
    const detachCallbacks = [detach];
    try {
      writeWorkspaceAgentRoleToFlock(remoteFlock, {
        v: 1,
        id: 'remote-role' as AgentRoleId,
        ownerUserId: 'synthetic-collaborator',
        visibility: 'private',
        name: 'Remote Role',
        machineId,
        agentConfigId: 'remote-config' as AgentConfigId,
        runConfig: {},
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      });
      await host.addTransport('memory', network.transport());
      await host.joinMetaRoom();
      await host.joinFlockDocRoom(docId);
      await manager.repo.addTransport('memory', network.transport());
      await received.promise;
      const remoteMachineId = 'remote-machine' as MachineId;
      const machineDocId = getMachineFlockDocId(workspaceId, remoteMachineId);
      const machineRoom = await host.openFlockDoc(machineDocId);
      const remoteConfig = {
        id: 'remote-agent' as AgentConfigId,
        machineId: remoteMachineId,
        name: 'Remote Agent',
        description: '',
        cliType: 'custom' as const,
        agentType: 'claude' as const,
        env: {},
      };
      writeAgentConfigToFlock(machineRoom.flock, remoteConfig);
      await host.joinFlockDocRoom(machineDocId);
      await manager.repo.upsertDocMeta(getMachineRoomId(remoteMachineId), {
        id: remoteMachineId,
        name: 'Remote Machine',
        ownerUserId,
      });
      const localMachine = await manager.repo.openFlockDoc(machineDocId);
      const configReceived = testSignal();
      const configUpdated = testSignal();
      const detachMachine = localMachine.flock.subscribe(() => {
        const config = getMachineFlockAgentConfigs(
          readMachineFlockRowsFromFlock(localMachine.flock)
        )[remoteConfig.id];
        if (config?.name === 'Remote Agent') configReceived.resolve();
        if (config?.name === 'Updated Agent') configUpdated.resolve();
      });
      detachCallbacks.push(detachMachine);
      vi.spyOn(manager, 'syncMetaOrThrow').mockRejectedValue(new Error('No request sync'));
      vi.spyOn(manager, 'syncFlockDocOrThrow').mockRejectedValue(new Error('No request sync'));
      vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
      vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
        id: workspaceId,
        name: 'Synthetic',
        slug: 'synthetic',
        role: 'owner',
      });
      vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockResolvedValue({ allowed: true });
      const list = () =>
        runWithDaemonWorkspace(daemon, () =>
          executeDaemonSessionTool(context(), 'lody_catalog', { action: 'agent_roles' })
        );
      expect(JSON.parse((await list()).content[0]?.text ?? '{}').items).toMatchObject([
        { id: 'remote-role', revision: 1 },
      ]);
      const configs = () =>
        runWithDaemonWorkspace(daemon, () =>
          executeDaemonSessionTool(context(), 'lody_catalog', {
            action: 'agent_configs',
            arguments: {
              machineId: remoteMachineId,
            },
          })
        );
      // A first read admits background reader interest; it never waits for catch-up.
      await configs();
      await configReceived.promise;
      expect(JSON.parse((await configs()).content[0]?.text ?? '{}').items).toMatchObject([
        { id: remoteConfig.id, name: 'Remote Agent' },
      ]);
      writeAgentConfigToFlock(machineRoom.flock, {
        ...remoteConfig,
        name: 'Updated Agent',
      });
      await configUpdated.promise;
      expect(JSON.parse((await configs()).content[0]?.text ?? '{}').items).toMatchObject([
        { id: remoteConfig.id, name: 'Updated Agent' },
      ]);
      const role = listWorkspaceAgentRoles(readWorkspaceFlockRowsFromFlock(remoteFlock))[0];
      if (!role) throw new Error('Missing Role');
      writeWorkspaceAgentRoleToFlock(remoteFlock, {
        ...role,
        revision: 2,
        name: 'Updated Role',
        updatedAt: 2,
      });
      await updated.promise;
      expect(JSON.parse((await list()).content[0]?.text ?? '{}').items).toMatchObject([
        { id: 'remote-role', name: 'Updated Role', revision: 2 },
      ]);
      await manager.repo.removeTransport('memory');
      writeWorkspaceAgentRoleToFlock(remoteFlock, {
        ...role,
        revision: 3,
        name: 'Reattached Role',
        updatedAt: 3,
      });
      // Cached results stay useful while detached; reattachment refreshes the same replica.
      expect(JSON.parse((await list()).content[0]?.text ?? '{}').items).toMatchObject([
        { id: 'remote-role', revision: 2 },
      ]);
      await manager.repo.addTransport('memory', network.transport());
      await reattached.promise;
      expect(JSON.parse((await list()).content[0]?.text ?? '{}').items).toMatchObject([
        { id: 'remote-role', name: 'Reattached Role', revision: 3 },
      ]);
    } finally {
      for (const unsubscribe of detachCallbacks) unsubscribe();
      await host.destroy();
    }
  });

  it('routes an MCP process Session tool to the daemon instead of executing it locally', async () => {
    const handled: string[] = [];
    const control = new LocalControlHandler({
      machineId,
      logger,
      dispatchSession: async () => {
        throw new Error('Unexpected session control');
      },
      dispatchProject: async () => {
        throw new Error('Unexpected project control');
      },
      dispatchMachineRpc: async (request) => {
        if (request.method !== 'session/call-tool') throw new Error('Unexpected RPC');
        handled.push(request.params.name);
        return {
          ok: true,
          result: await runWithDaemonWorkspace(daemon, () =>
            executeDaemonSessionTool(
              { ...context(), sessionId: request.params.sessionId },
              request.params.name,
              request.params.arguments
            )
          ),
        };
      },
    });
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\lody-daemon-tools-${process.pid}`
        : path.join(tempDir, 'control.sock');
    const socketServer = http.createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const result = await control.handle({
          path: request.url ?? '',
          rawBody: Buffer.concat(chunks).toString('utf8'),
          requestId: 1,
        });
        response
          .writeHead(result.status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(result.payload));
      })();
    });
    await new Promise<void>((resolve, reject) => {
      socketServer.once('error', reject);
      socketServer.listen(socketPath, resolve);
    });
    const mcpServer = buildLodyMcpServer();
    const client = new Client({ name: 'daemon-tools-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await mcpServer.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await runWithMcpSessionContext(
        { ...context(), localControlSocketPath: socketPath },
        () => client.callTool({ name: 'lody_operation', arguments: { action: 'list' } })
      );
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(handled).toEqual(['lody_operation']);
    } finally {
      await client.close();
      await mcpServer.close();
      await new Promise<void>((resolve, reject) =>
        socketServer.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('lends the daemon replica to nested commands and refuses another workspace', async () => {
    const auth = {
      token: 'synthetic-token',
      userId: ownerUserId,
      userName: 'Owner',
      userEmail: 'owner@example.test',
      machineId,
      machineName: 'Daemon',
    };
    const workspace = { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'owner' };
    await runWithDaemonWorkspace(daemon, async () => {
      expect(await withWorkspaceManager(auth, workspace, 'test', async (owner) => owner)).toBe(
        manager
      );
      await expect(
        withWorkspaceManager(auth, { ...workspace, id: 'other-workspace' }, 'test', async () => 1)
      ).rejects.toThrow('Daemon command workspace mismatch');
      await expect(
        withWorkspaceManager({ ...auth, userId: 'other-user' }, workspace, 'test', async () => 1)
      ).rejects.toThrow('restart the daemon');
      await expect(
        withWorkspaceManager(auth, workspace, 'test', async () => {
          throw new Error('Synthetic command failure');
        })
      ).rejects.toThrow('Synthetic command failure');
    });
    // The borrowing command never cleans up the daemon's replica.
    expect((await manager.repo.getDocMeta(getSessionRoomId(sessionId)))?.meta).toMatchObject({
      machineId,
    });
  });

  it('delivers same-machine Cloud MCP session_chat locally without Streams sync while keeping remote, collaborator, and revoked guards strict', async () => {
    const workspace = {
      id: workspaceId,
      name: 'Synthetic',
      slug: 'synthetic',
      role: 'owner' as const,
    };
    const requesterDoc = await manager.getOrCreateSessionDoc(sessionId, { historyBackend: 'loro' });
    await requesterDoc.sessionData.commands.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: 'synthetic-turn',
        role: 'user',
        timestamp: '2026-11-21T06:00:00.000Z',
        userId: ownerUserId,
        author: { v: 1, kind: 'human', userId: ownerUserId },
        items: [{ type: 'text', text: 'delegate work' }],
        fileDiff: [],
        status: 'processing',
      },
    });
    const targetAgentConfigId = await manager.createAgentConfig(
      'builtin',
      'codex',
      machineId,
      'Local Codex'
    );
    const machineFlock = await manager.repo.openFlockDoc(
      getMachineFlockDocId(workspaceId, machineId)
    );
    writeMachineFlockRowToFlock(machineFlock.flock, {
      key: machineFlockKeys.acpCapability(targetAgentConfigId),
      value: {
        cliType: 'builtin',
        agentType: 'codex',
        modes: [{ id: 'agent-auto-review', name: 'Auto' }],
        models: [{ modelId: 'gpt-5', name: 'GPT-5' }],
        fetchedAt: 1,
      },
    });
    const targetSessionId = '33333333-3333-4333-8333-333333333333' as SessionId;
    await manager.repo.upsertDocMeta(getSessionRoomId(targetSessionId), {
      id: targetSessionId,
      workspaceId,
      machineId,
      userId: ownerUserId,
      agentConfigId: targetAgentConfigId,
      cliType: 'builtin',
      agentType: 'codex',
      title: 'Local Target',
      createdAt: 1,
      updatedAt: 1,
    });
    const seededTargetDoc = await manager.getOrCreateSessionDoc(targetSessionId, {
      historyBackend: 'loro',
    });
    const seededTargetBackend = await createSessionBackend(seededTargetDoc);
    await seededTargetBackend.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: 'prior-target-turn',
        role: 'user',
        timestamp: '2026-11-21T05:59:00.000Z',
        userId: ownerUserId,
        author: { v: 1, kind: 'human', userId: ownerUserId },
        items: [{ type: 'text', text: 'earlier work' }],
        fileDiff: [],
        status: 'handled',
        inputConfig: {
          cliType: 'builtin',
          agentType: 'codex',
          modelId: 'gpt-5',
          mcpServerIds: ['inherited-mcp'],
        },
      },
    });
    const remoteMachineId = 'remote-chat-machine' as MachineId;
    const remoteTargetId = '44444444-4444-4444-8444-444444444444' as SessionId;
    await manager.repo.upsertDocMeta(getSessionRoomId(remoteTargetId), {
      id: remoteTargetId,
      workspaceId,
      machineId: remoteMachineId,
      userId: ownerUserId,
      cliType: 'builtin',
      agentType: 'codex',
      title: 'Remote Target',
      createdAt: 1,
      updatedAt: 1,
    });

    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(manager, 'syncMetaOrThrow').mockRejectedValue(
      new Error('ECONNRESET: Streams offline')
    );
    vi.spyOn(manager, 'syncDocOrThrow').mockRejectedValue(new Error('ECONNRESET: Streams offline'));
    vi.spyOn(manager, 'syncFlockDocOrThrow').mockRejectedValue(
      new Error('ECONNRESET: Streams offline')
    );
    const dispatched: Array<{
      sessionId: SessionId;
      inputId?: string;
      modelId?: string;
      mcpServerIds?: string[];
    }> = [];
    let accessVerdict:
      | { status: 'authorized'; workspace: typeof workspace }
      | { status: 'revoked' } = { status: 'authorized', workspace };
    let drivingUserId = ownerUserId;
    const cloudDaemon = {
      ...daemon,
      readInvocation: (id: SessionId) => ({
        ...daemon.readInvocation(id),
        requesterUserId: drivingUserId,
      }),
      readAccess: () => accessVerdict,
      host: {
        readActiveTurnId: () => undefined,
        steerSession: async () => {
          throw new Error('Unexpected steer');
        },
        dispatchSession: async (
          targetId: SessionId,
          input?: {
            inputId: string;
            userId: string;
            config?: { modelId?: string; mcpServerIds?: string[] };
          }
        ) => {
          dispatched.push({
            sessionId: targetId,
            inputId: input?.inputId,
            modelId: input?.config?.modelId,
            mcpServerIds: input?.config?.mcpServerIds,
          });
        },
      },
    };

    const sent = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_chat', {
        operationId: 'local-cloud-chat-1',
        sessionId: targetSessionId,
        prompt: 'run local work',
      })
    );
    expect(sent.isError, JSON.stringify(sent)).not.toBe(true);
    const parsedSent = JSON.parse(sent.content[0]?.text ?? '{}');
    expect(parsedSent).toMatchObject({
      id: 'local-cloud-chat-1',
      state: 'active',
      items: [{ status: 'active', inputDurable: true, target: { sessionId: targetSessionId } }],
    });
    expect(dispatched).toEqual([
      {
        sessionId: targetSessionId,
        inputId: parsedSent.items[0].target.userTurnId,
        modelId: 'gpt-5',
        mcpServerIds: ['inherited-mcp'],
      },
    ]);
    const targetDoc = await manager.getOrCreateSessionDoc(targetSessionId);
    const targetMeta = await targetDoc.getMetaState();
    expect(targetMeta?.latestUserMsgId).toBe(parsedSent.items[0].target.userTurnId);

    const retried = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_chat', {
        operationId: 'local-cloud-chat-1',
        sessionId: targetSessionId,
        prompt: 'run local work',
      })
    );
    expect(retried.isError, JSON.stringify(retried)).not.toBe(true);
    expect(JSON.parse(retried.content[0]?.text ?? '{}')).toMatchObject({
      id: 'local-cloud-chat-1',
      state: 'active',
    });

    const created = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_create', {
        operationId: 'local-cloud-create-1',
        prompt: 'start local child',
        agentConfigId: targetAgentConfigId,
        modelId: 'gpt-5',
        useCurrentSessionAsParent: true,
      })
    );
    expect(created.isError, JSON.stringify(created)).not.toBe(true);
    const parsedCreated = JSON.parse(created.content[0]?.text ?? '{}');
    expect(parsedCreated).toMatchObject({
      id: 'local-cloud-create-1',
      state: 'active',
      items: [{ status: 'active', inputDurable: true }],
    });
    expect(dispatched.at(-1)).toMatchObject({
      sessionId: parsedCreated.items[0].target.sessionId,
      inputId: parsedCreated.items[0].target.userTurnId,
      modelId: 'gpt-5',
    });

    const missingConfigResult = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_create', {
        operationId: 'local-cloud-create-missing-config',
        prompt: 'start with unseen config',
        agentConfigId: 'unseen-remote-agent-config',
        useCurrentSessionAsParent: true,
      })
    );
    expect(missingConfigResult.isError).toBe(true);
    expect(JSON.parse(missingConfigResult.content[0]?.text ?? '{}')).toMatchObject({
      ok: false,
      error: { code: 'SYNC_UNAVAILABLE', retryable: true },
    });

    const missingModelResult = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_create', {
        operationId: 'local-cloud-create-missing-model',
        prompt: 'start with unseen model',
        agentConfigId: targetAgentConfigId,
        modelId: 'unseen-model-next',
        useCurrentSessionAsParent: true,
      })
    );
    expect(missingModelResult.isError).toBe(true);
    expect(JSON.parse(missingModelResult.content[0]?.text ?? '{}')).toMatchObject({
      ok: false,
      error: { code: 'COMMAND_REJECTED', retryable: false },
    });

    const unprobedAgentConfigId = await manager.createAgentConfig(
      'builtin',
      'codex',
      machineId,
      'Unprobed Codex'
    );
    const unprobedModelResult = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_create', {
        operationId: 'local-cloud-create-unprobed-model',
        prompt: 'start with unprobed model',
        agentConfigId: unprobedAgentConfigId,
        modelId: 'unseen-model-next',
        useCurrentSessionAsParent: true,
      })
    );
    expect(unprobedModelResult.isError).toBe(true);
    expect(JSON.parse(unprobedModelResult.content[0]?.text ?? '{}')).toMatchObject({
      ok: false,
      error: { code: 'SYNC_UNAVAILABLE', retryable: true },
    });

    const remoteResult = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_chat', {
        operationId: 'remote-cloud-chat-1',
        sessionId: remoteTargetId,
        prompt: 'run remote work',
        mcpServerIds: [],
      })
    );
    expect(remoteResult.isError).toBe(true);
    expect(JSON.parse(remoteResult.content[0]?.text ?? '{}')).toMatchObject({
      ok: false,
      error: { code: 'SYNC_UNAVAILABLE', retryable: true },
    });

    drivingUserId = 'collaborator-user-id';
    const collaboratorResult = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_chat', {
        operationId: 'collaborator-cloud-chat-1',
        sessionId: targetSessionId,
        prompt: 'collaborator chat',
        mcpServerIds: [],
      })
    );
    expect(collaboratorResult.isError).toBe(true);
    expect(JSON.parse(collaboratorResult.content[0]?.text ?? '{}')).toMatchObject({
      ok: false,
      error: { code: 'SYNC_UNAVAILABLE', retryable: true },
    });

    drivingUserId = ownerUserId;
    accessVerdict = { status: 'revoked' };
    const revokedResult = await runWithDaemonWorkspace(cloudDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_chat', {
        operationId: 'revoked-cloud-chat-1',
        sessionId: targetSessionId,
        prompt: 'should fail',
        mcpServerIds: [],
      })
    );
    expect(revokedResult.isError).toBe(true);
  });

  it('rejects calls outside the daemon workspace scope', async () => {
    await expect(
      executeDaemonSessionTool(context(), 'lody_operation', { action: 'list' })
    ).rejects.toThrow('Session tool scope mismatch');
    await expect(
      runWithDaemonWorkspace(daemon, () =>
        executeDaemonSessionTool(
          { ...context(), workspaceId: 'other-workspace' },
          'lody_operation',
          { action: 'list' }
        )
      )
    ).rejects.toThrow('Session tool scope mismatch');
    await expect(
      runWithDaemonWorkspace(daemon, () =>
        executeDaemonSessionTool(
          { ...context(), sessionId: 'missing-session' as SessionId },
          'lody_operation',
          { action: 'list' }
        )
      )
    ).rejects.toThrow('Requester Session does not belong to this machine');
    // A process outliving its Turn cannot keep using the Session's tools.
    await expect(
      runWithDaemonWorkspace(
        {
          ...daemon,
          readInvocation: (id) => ({
            type: 'session/active-invocation-context',
            sessionId: id,
            active: false,
          }),
        },
        () => executeDaemonSessionTool(context(), 'lody_operation', { action: 'list' })
      )
    ).rejects.toThrow('Session tool requires an active Turn');
  });

  type BotToolsOption = NonNullable<Parameters<typeof buildLodyMcpServer>[0]>['botTools'];

  const listToolsFor = async (botTools?: BotToolsOption): Promise<string[]> => {
    const server = buildLodyMcpServer(botTools ? { botTools } : undefined);
    const client = new Client({ name: `mcp-test-${botTools ?? 'none'}`, version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
      await server.close();
    }
  };

  const call = (
    tool: string,
    args: Record<string, unknown>,
    targetDaemon: DaemonWorkspace = daemon,
    targetSessionId: SessionId = sessionId
  ) =>
    runWithDaemonWorkspace(targetDaemon, () =>
      executeDaemonSessionTool({ ...context(), sessionId: targetSessionId }, tool, args)
    );

  const parseToolJson = (result: Awaited<ReturnType<typeof call>>) =>
    JSON.parse((result.content[0] as { text?: string } | undefined)?.text ?? '{}');

  const makeBot = (
    overrides: Partial<WorkspaceBot> & Pick<WorkspaceBot, 'id' | 'name' | 'activeSessionId'>
  ): WorkspaceBot => ({
    v: WORKSPACE_BOT_VERSION,
    ownerUserId,
    kind: 'specialist',
    visibility: 'private',
    machineId,
    isArchived: false,
    createdAt: Date.parse('2026-12-01T00:00:00.000Z'),
    updatedAt: Date.parse('2026-12-01T00:00:00.000Z'),
    revision: 1,
    ...overrides,
  });

  const stubOwnerAccess = (sourceTurnId: string, cliType: 'builtin' | 'custom' = 'builtin') => {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
      id: workspaceId,
      name: 'Synthetic',
      slug: 'synthetic',
      role: 'owner',
    });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    daemon.readInvocation = (id) => ({
      type: 'session/active-invocation-context',
      active: true,
      sessionId: id,
      requesterUserId: ownerUserId,
      sourceTurnId,
      inputConfig: { cliType, agentType: 'claude' },
    });
    daemon.readAccess = () => ({
      status: 'authorized',
      workspace: { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'owner' },
    });
  };

  describe('Bot MCP tools, threading, cards, and work items', () => {
    const enableCoordinator = async () => {
      await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), { bot: { version: 1 } });
      const baseReadInvocation = daemon.readInvocation;
      daemon.readInvocation = (id) => ({
        ...baseReadInvocation(id),
        requesterUserId: ownerUserId,
      });
      const sessionDoc = await manager.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(sessionDoc);
      const withTurn = (turnId: string): DaemonWorkspace => ({
        ...daemon,
        readActiveAssistantTurnId: () => turnId,
      });
      return { sessionDoc, backend, withTurn };
    };

    const appendPlainUserTurn = (
      backend: Awaited<ReturnType<typeof createSessionBackend>>,
      id: string,
      text: string,
      timestampMs: number
    ) =>
      backend.appendHistoryTurn({
        id,
        role: 'user',
        timestamp: new Date(timestampMs).toISOString(),
        inputConfig: {
          prompt: text,
          inputBlocks: [{ type: 'text', text }],
          cliType: 'builtin',
          agentType: 'claude',
        },
        items: [{ type: 'text', text }],
      });

    it('exposes Bot MCP tools strictly according to session exposure level', async () => {
      const cases: Array<{
        exposure?: BotToolsOption;
        include: string[];
        exclude: string[];
      }> = [
        {
          exposure: undefined,
          include: [],
          exclude: [
            'lody_bot_send_message',
            'lody_bot_set_status',
            'lody_bot_react',
            'lody_bot_work_item',
            'lody_bot_trigger',
            'lody_bot_connector',
            'lody_bot_manage',
            'lody_bot_request',
          ],
        },
        {
          exposure: 'owner_primary',
          include: [
            'lody_bot_send_message',
            'lody_bot_set_status',
            'lody_bot_react',
            'lody_bot_work_item',
            'lody_bot_trigger',
            'lody_bot_connector',
            'lody_bot_manage',
            'lody_bot_request',
          ],
          exclude: [],
        },
        {
          exposure: 'owner_specialist',
          include: [
            'lody_bot_send_message',
            'lody_bot_set_status',
            'lody_bot_react',
            'lody_bot_work_item',
            'lody_bot_trigger',
            'lody_bot_connector',
            'lody_bot_manage',
          ],
          exclude: ['lody_bot_request'],
        },
        {
          exposure: 'member',
          include: [
            'lody_bot_send_message',
            'lody_bot_set_status',
            'lody_bot_react',
            'lody_bot_work_item',
          ],
          exclude: [
            'lody_bot_trigger',
            'lody_bot_connector',
            'lody_bot_manage',
            'lody_bot_request',
          ],
        },
        {
          exposure: 'trigger',
          include: ['lody_bot_send_message', 'lody_bot_work_item'],
          exclude: [
            'lody_bot_set_status',
            'lody_bot_react',
            'lody_bot_trigger',
            'lody_bot_connector',
            'lody_bot_manage',
            'lody_bot_request',
          ],
        },
        {
          exposure: 'channel',
          include: ['lody_bot_send_message', 'lody_bot_work_item', 'lody_session_create'],
          exclude: [
            'lody_bot_set_status',
            'lody_bot_react',
            'lody_bot_trigger',
            'lody_bot_connector',
            'lody_bot_manage',
            'lody_bot_request',
          ],
        },
      ];
      for (const entry of cases) {
        const tools = await listToolsFor(entry.exposure);
        for (const name of entry.include) expect(tools).toContain(name);
        for (const name of entry.exclude) expect(tools).not.toContain(name);
      }
      expect((await listToolsFor('collab_request')).sort()).toEqual([
        'lody_catalog',
        'lody_help',
        'lody_session_history',
        'lody_session_list',
        'lody_session_status_many',
        'lody_today',
      ]);
    });

    it('enforces the IPC gate and publishes bubbles, live status, and default reaction only inside an open coordinator turn', async () => {
      await expect(
        call('lody_bot_send_message', { markdown: 'Should not publish' })
      ).rejects.toThrow(
        'Tool "lody_bot_send_message" is not permitted in this session context (none)'
      );

      const { backend, withTurn } = await enableCoordinator();
      const withoutTurn = await call('lody_bot_send_message', {
        markdown: 'Before assistant opens',
      });
      expect(withoutTurn.isError).toBe(true);
      expect(JSON.stringify(withoutTurn.content)).toContain('No open assistant turn');

      await backend.openAssistantTurn({
        turnId: 'coord-turn-1',
        userTurnId: 'synthetic-turn',
        timestamp: new Date(1_700_000_000_000).toISOString(),
      });
      const coordDaemon = withTurn('coord-turn-1');

      expect(
        (await call('lody_bot_set_status', { status: '正在查找合适的 Role…' }, coordDaemon)).isError
      ).not.toBe(true);
      expect(
        (
          await call(
            'lody_bot_send_message',
            { markdown: '我先查看一下可用的 Role，马上把任务派出去。' },
            coordDaemon
          )
        ).isError
      ).not.toBe(true);
      expect(
        (await call('lody_bot_set_status', { status: '正在创建子会话…' }, coordDaemon)).isError
      ).not.toBe(true);
      expect(
        (
          await call(
            'lody_bot_send_message',
            { markdown: '已交给 **天才程序员** 处理。' },
            coordDaemon
          )
        ).isError
      ).not.toBe(true);

      const storedTurn = await backend.readTurn('coord-turn-1');
      if (storedTurn.state !== 'ready') throw new Error('Expected ready turn');
      expect(storedTurn.turn.items).toEqual([
        {
          type: 'bot_message',
          id: expect.any(String),
          body: '我先查看一下可用的 Role，马上把任务派出去。',
          createdAt: expect.any(Number),
        },
        {
          type: 'bot_status',
          status: '正在创建子会话…',
          updatedAt: expect.any(Number),
        },
        {
          type: 'bot_message',
          id: expect.any(String),
          body: '已交给 **天才程序员** 处理。',
          createdAt: expect.any(Number),
        },
      ]);

      await call('lody_bot_set_status', { status: '' }, coordDaemon);
      expect((await call('lody_bot_react', {}, coordDaemon)).isError).not.toBe(true);
      const afterClear = await backend.readTurn('coord-turn-1');
      if (afterClear.state !== 'ready') throw new Error('Expected ready turn');
      expect(afterClear.turn.items).toHaveLength(3);
      expect(afterClear.turn.items?.at(-1)).toEqual({
        type: 'bot_reaction',
        emoji: '🫡',
        createdAt: expect.any(Number),
      });
    });

    it('resolves reply headers, inherits or switches thread roots, and normalizes action cards', async () => {
      const { backend, withTurn } = await enableCoordinator();
      await backend.appendHistoryTurn({
        id: 'assistant:user-open-turn',
        userTurnId: 'user-open-turn',
        role: 'assistant',
        timestamp: '2026-11-20T00:01:00.000Z',
        finished: true,
        items: [
          {
            type: 'bot_message',
            id: 'bubble-ask',
            body: '需要你决定：[迁移任务](lody://session/child-e2ee-share) 的旧链接保留多久？',
            linkedSessionIds: ['child-e2ee-share' as SessionId],
          },
          {
            type: 'bot_message',
            id: 'bubble-other',
            body: '另一项[分页测试](lody://session/child-pagination)也在跑。',
          },
        ],
      });
      await backend.appendHistoryTurn({
        id: 'user-reply-turn',
        role: 'user',
        timestamp: '2026-11-20T00:02:00.000Z',
        threadRoots: 'bubble:assistant:user-open-turn:bubble-ask',
        inputConfig: {
          prompt: '保留 7 天即可',
          inputBlocks: [{ type: 'text', text: '保留 7 天即可' }],
          cliType: 'builtin',
          agentType: 'claude',
          replyTo: {
            target: {
              kind: 'bot_bubble',
              turnId: 'assistant:user-open-turn',
              bubbleId: 'bubble-ask',
            },
            threadRootId: 'bubble:assistant:user-open-turn:bubble-ask',
            author: 'bot',
            previewText: '需要你决定：迁移任务 的旧链接保留多久？',
          },
        },
        items: [{ type: 'text', text: '保留 7 天即可' }],
      });

      const replyHeader = await resolveBotPromptReplyHeader({
        history: backend.history,
        workspaceId,
        userTurnId: 'user-reply-turn',
      });
      expect(replyHeader).toContain(
        '<reply_context thread_id="bubble:assistant:user-open-turn:bubble-ask"'
      );
      expect(replyHeader).toContain('replied_author="bot"');
      expect(replyHeader).toContain('related_sessions="lody://session/child-e2ee-share?workspace=');
      expect(replyHeader).toContain('旧链接保留多久？');

      await backend.openAssistantTurn({
        turnId: 'assistant:user-reply-turn',
        userTurnId: 'user-reply-turn',
        timestamp: '2026-11-20T00:02:01.000Z',
      });
      const replyDaemon = withTurn('assistant:user-reply-turn');

      expect(
        (
          await call(
            'lody_bot_send_message',
            { markdown: '好，这就转告 [迁移任务](lody://session/child-e2ee-share) 按 7 天实现。' },
            replyDaemon
          )
        ).isError
      ).not.toBe(true);
      expect(
        (
          await call(
            'lody_bot_send_message',
            {
              markdown: '顺便汇报：分页测试已经全绿了。',
              threadId: 'bubble:assistant:user-open-turn:bubble-other',
              card: {
                title: '分页后续操作',
                actions: [
                  {
                    label: '让分页会话直接提 PR',
                    tone: 'primary',
                    intent: {
                      kind: 'session_dispatch',
                      sessionId: 'lody://session/child-pagination?workspace=ws',
                      prompt: '请提交分支并创建 PR',
                      mode: 'send',
                    },
                  },
                  {
                    id: 'custom-followup',
                    label: '再补一组压测',
                    intent: {
                      kind: 'bot_prompt',
                      prompt: '顺便派一个压测 Role 验证分页性能',
                      mode: 'send',
                    },
                  },
                ],
              },
            },
            replyDaemon
          )
        ).isError
      ).not.toBe(true);

      const storedReplyTurn = await backend.readTurn('assistant:user-reply-turn');
      if (storedReplyTurn.state !== 'ready') throw new Error('Expected ready reply turn');
      expect(storedReplyTurn.turn.threadRoots).toBe(
        'bubble:assistant:user-open-turn:bubble-ask\nbubble:assistant:user-open-turn:bubble-other'
      );
      expect(storedReplyTurn.turn.items).toEqual([
        {
          type: 'bot_message',
          id: expect.any(String),
          body: '好，这就转告 [迁移任务](lody://session/child-e2ee-share) 按 7 天实现。',
          replyTo: {
            target: { kind: 'user_turn', turnId: 'user-reply-turn' },
            threadRootId: 'bubble:assistant:user-open-turn:bubble-ask',
            author: 'user',
            previewText: '保留 7 天即可',
          },
          linkedSessionIds: ['child-e2ee-share'],
          createdAt: expect.any(Number),
        },
        {
          type: 'bot_message',
          id: expect.any(String),
          body: '顺便汇报：分页测试已经全绿了。',
          replyTo: {
            target: {
              kind: 'bot_bubble',
              turnId: 'assistant:user-open-turn',
              bubbleId: 'bubble-other',
            },
            threadRootId: 'bubble:assistant:user-open-turn:bubble-other',
            author: 'bot',
            previewText: '另一项分页测试也在跑。',
          },
          linkedSessionIds: ['child-pagination'],
          card: {
            title: '分页后续操作',
            actions: [
              {
                id: 'card-act-1',
                label: '让分页会话直接提 PR',
                tone: 'primary',
                source: 'agent',
                intent: {
                  kind: 'session_dispatch',
                  sessionId: 'child-pagination',
                  prompt: '请提交分支并创建 PR',
                  mode: 'send',
                },
              },
              {
                id: 'custom-followup',
                label: '再补一组压测',
                source: 'agent',
                intent: {
                  kind: 'bot_prompt',
                  prompt: '顺便派一个压测 Role 验证分页性能',
                  mode: 'send',
                },
              },
            ],
          },
          createdAt: expect.any(Number),
        },
      ]);
    });

    it('injects implicit related_card_context for standalone cards until dismissed', async () => {
      const { backend, withTurn } = await enableCoordinator();
      await backend.openAssistantTurn({
        turnId: 'assistant:user-card-turn',
        userTurnId: 'user-card-turn',
        timestamp: new Date(1_700_000_005_000).toISOString(),
      });
      const standaloneCardResult = await call(
        'lody_bot_send_message',
        {
          card: {
            kind: 'next_step',
            title: '排查已完成，下一步如何推进？',
            summary: '根因已由 [审核员](lody://session/child-audit?workspace=ws) 独立复现确认。',
            actions: [
              {
                label: '让天才程序员修复并创建 PR',
                description: '继续复用排查会话完成修复、回归测试与 PR 创建。',
                tone: 'primary',
                intent: {
                  kind: 'session_dispatch',
                  sessionId: 'lody://session/child-ios-fix?workspace=ws',
                  prompt: '请修复该配置同步缺陷并创建 PR',
                  mode: 'send',
                },
              },
            ],
          },
        },
        withTurn('assistant:user-card-turn')
      );
      expect(standaloneCardResult.isError).not.toBe(true);
      expect(parseToolJson(standaloneCardResult)).toMatchObject({
        ok: true,
        hasCard: true,
        actionCount: 1,
      });

      const stored = await backend.readTurn('assistant:user-card-turn');
      if (stored.state !== 'ready') throw new Error('Expected ready turn');
      expect(stored.turn.items?.[0]).toMatchObject({
        type: 'bot_message',
        body: '',
        linkedSessionIds: ['child-audit', 'child-ios-fix'],
        card: {
          kind: 'next_step',
          title: '排查已完成，下一步如何推进？',
          actions: [{ id: 'card-act-1', source: 'agent', intent: { sessionId: 'child-ios-fix' } }],
        },
      });

      await appendPlainUserTurn(
        backend,
        'user-plain-followup',
        '排查结果我看过了，先别急着提 PR，让它补一个真机模拟器验证再说',
        1_700_000_006_000
      );
      const implicitCardHeader = await resolveBotPromptReplyHeader({
        history: backend.history,
        workspaceId,
        userTurnId: 'user-plain-followup',
        isCoordinator: true,
      });
      expect(implicitCardHeader).toContain('<related_card_context');
      expect(implicitCardHeader).toContain('排查已完成，下一步如何推进？');
      expect(implicitCardHeader).toContain('child-ios-fix');

      const cardItem = stored.turn.items?.[0] as { id: string };
      const dismissRes = await backend.applyHistoryAction({
        kind: 'bot-action-resolved',
        turnId: 'assistant:user-card-turn',
        bubbleId: cardItem.id,
        actionId: BOT_CARD_DISMISSED_ACTION_ID,
        resolution: { status: 'dismissed', resolvedAt: 1_700_000_007_000 },
      });
      expect(dismissRes.matched).toBe(true);

      await appendPlainUserTurn(
        backend,
        'user-after-card-dismiss',
        '另外帮忙开一个新任务整理发布说明',
        1_700_000_008_000
      );
      expect(
        await resolveBotPromptReplyHeader({
          history: backend.history,
          workspaceId,
          userTurnId: 'user-after-card-dismiss',
          isCoordinator: true,
        })
      ).toBeUndefined();
    });

    it('groups owned sessions into work items, rejects foreign sessions, and invalidates stale card snapshots', async () => {
      const { sessionDoc, backend, withTurn } = await enableCoordinator();
      const implSessionId = 'child-impl-group' as SessionId;
      const reviewSessionId = 'child-review-group' as SessionId;
      const foreignSessionId = 'child-foreign-group' as SessionId;
      for (const meta of [
        {
          id: implSessionId,
          userId: ownerUserId,
          openedBySessionId: sessionId,
          createdAt: '2026-11-20T00:05:00.000Z',
          latestUserMsgId: 'u-impl-init',
        },
        {
          id: reviewSessionId,
          userId: ownerUserId,
          openedBySessionId: sessionId,
          createdAt: '2026-11-20T00:05:10.000Z',
          latestUserMsgId: 'u-review-init',
        },
        {
          id: foreignSessionId,
          userId: 'other-user',
          createdAt: '2026-11-20T00:05:20.000Z',
        },
      ]) {
        await manager.repo.upsertDocMeta(getSessionRoomId(meta.id), {
          machineId,
          cliType: 'builtin',
          agentType: 'claude',
          ...meta,
        });
      }

      const rejectedForeign = await call('lody_bot_work_item', {
        workItemId: implSessionId,
        members: [{ sessionId: foreignSessionId, role: 'review' }],
      });
      expect(rejectedForeign.isError).toBe(true);
      expect(JSON.stringify(rejectedForeign.content)).toContain(
        'Cannot group a conversation owned by another user: child-foreign-group'
      );

      const groupResult = await call('lody_bot_work_item', {
        workItemId: `lody://session/${implSessionId}?workspace=${workspaceId}`,
        title: 'ACP submodule token refresh',
        mode: 'direct',
        members: [
          {
            sessionId: `lody://session/${implSessionId}?workspace=${workspaceId}`,
            role: 'implement',
          },
          { sessionId: reviewSessionId, role: 'review' },
        ],
        externalRefs: [
          { kind: 'linear_issue', label: 'ENG-204', uri: 'https://linear.app/lody/issue/ENG-204' },
        ],
      });
      expect(groupResult.isError, JSON.stringify(groupResult.content)).not.toBe(true);
      expect((await sessionDoc.getDocState())?.workItems?.[implSessionId]).toMatchObject({
        id: implSessionId,
        title: 'ACP submodule token refresh',
        mode: 'direct',
        externalRefs: [
          { kind: 'linear_issue', label: 'ENG-204', uri: 'https://linear.app/lody/issue/ENG-204' },
        ],
      });

      const proposedRes = await call('lody_bot_work_item', {
        workItemId: 'wi-proposed-card',
        title: 'Confirm cache migration plan',
        stage: 'proposed',
        summary: 'Migrate local cache index before enabling multi-window sync.',
        pendingAction: 'Confirm whether to run automatic migration on startup.',
      });
      expect(proposedRes.isError, JSON.stringify(proposedRes.content)).not.toBe(true);
      expect((await sessionDoc.getDocState())?.workItems?.['wi-proposed-card']).toMatchObject({
        id: 'wi-proposed-card',
        stage: 'proposed',
        pendingAction: 'Confirm whether to run automatic migration on startup.',
      });

      const startedRes = await call('lody_bot_work_item', {
        workItemId: 'wi-proposed-card',
        stage: 'working',
        progressNote: 'Dispatched implementation worker for cache index migration.',
      });
      expect(startedRes.isError, JSON.stringify(startedRes.content)).not.toBe(true);
      const startedItem = (await sessionDoc.getDocState())?.workItems?.['wi-proposed-card'];
      expect(startedItem).toMatchObject({
        id: 'wi-proposed-card',
        stage: 'working',
        progressNote: 'Dispatched implementation worker for cache index migration.',
      });
      expect(startedItem?.pendingAction).toBeUndefined();
      expect((await manager.repo.getDocMeta(getSessionRoomId(implSessionId)))?.meta).toMatchObject({
        workItemId: implSessionId,
        workItemRole: 'implement',
      });
      expect(
        (await manager.repo.getDocMeta(getSessionRoomId(reviewSessionId)))?.meta
      ).toMatchObject({ workItemId: implSessionId, workItemRole: 'review' });

      await backend.openAssistantTurn({
        turnId: 'assistant:user-grouped-turn',
        userTurnId: 'user-grouped-turn',
        timestamp: new Date(1_700_000_009_000).toISOString(),
      });
      const groupedCardResult = await call(
        'lody_bot_send_message',
        {
          card: {
            kind: 'next_step',
            title: '实现与独立审查均已完成',
            workItemId: implSessionId,
            actions: [
              {
                label: '让实现会话提交跨仓 PR',
                tone: 'primary',
                intent: {
                  kind: 'session_dispatch',
                  sessionId: implSessionId,
                  prompt: '请提交 PR',
                  mode: 'send',
                },
              },
            ],
          },
        },
        withTurn('assistant:user-grouped-turn')
      );
      expect(groupedCardResult.isError, JSON.stringify(groupedCardResult.content)).not.toBe(true);
      const turnWithGroupedCard = await backend.readTurn('assistant:user-grouped-turn');
      if (turnWithGroupedCard.state !== 'ready') throw new Error('Expected ready turn');
      expect(turnWithGroupedCard.turn.items?.at(-1)).toMatchObject({
        type: 'bot_message',
        card: {
          title: '实现与独立审查均已完成',
          workItemId: implSessionId,
          snapshotTurnBySession: {
            [implSessionId]: 'u-impl-init',
            [reviewSessionId]: 'u-review-init',
          },
        },
      });

      await appendPlainUserTurn(
        backend,
        'user-followup-grouped-fresh',
        '先跑一遍兼容性检查再提 PR',
        1_700_000_010_000
      );
      const readLatestUserMsgId = async (sid: SessionId) =>
        ((await manager.repo.getDocMeta(getSessionRoomId(sid)))?.meta as SessionMeta | undefined)
          ?.latestUserMsgId;
      expect(
        await resolveBotPromptReplyHeader({
          history: backend.history,
          workspaceId,
          userTurnId: 'user-followup-grouped-fresh',
          isCoordinator: true,
          readSessionLatestUserMsgId: readLatestUserMsgId,
        })
      ).toContain('实现与独立审查均已完成');

      await manager.repo.upsertDocMeta(getSessionRoomId(reviewSessionId), {
        latestUserMsgId: 'u-review-direct-2',
      });
      expect(
        await resolveBotPromptReplyHeader({
          history: backend.history,
          workspaceId,
          userTurnId: 'user-followup-grouped-fresh',
          isCoordinator: true,
          readSessionLatestUserMsgId: readLatestUserMsgId,
        })
      ).toBeUndefined();
    });

    it('guides connector setup end-to-end via lody_bot_connector across inspect, present_setup_step, and locked update_channel_policy', async () => {
      const { backend, withTurn } = await enableCoordinator();
      const noop = () => {};
      const testLogger = {
        debug: noop,
        trace: noop,
        info: noop,
        warn: noop,
        error: noop,
        success: noop,
        setLevel: noop,
        setDebug: noop,
        child: () => testLogger,
        close: async () => {},
      };

      const registry = createDefaultConnectorRegistry();
      const triggerService = new BotTriggerService({
        workspaceId,
        machineId,
        userId: ownerUserId,
        manager,
        logger: testLogger,
        location: { kind: 'memory' },
        registry,
        secretStore: new InMemoryConnectorSecretStore(),
        credentialProviders: [
          {
            authKind: 'github',
            resolve: async () => ({ source: 'gh', token: 'gho_test_token' }),
            invalidate: () => {},
          },
        ],
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/users/@me')) {
            return new Response(
              JSON.stringify({ id: '123456789012345678', username: 'LodyDiscord' }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify([]), { status: 200 });
        },
      });

      try {
        await backend.openAssistantTurn({
          turnId: 'assistant:connector-setup-turn',
          userTurnId: 'user-connector-setup-turn',
          timestamp: new Date(1_700_000_020_000).toISOString(),
        });
        const connDaemon: DaemonWorkspace = {
          ...withTurn('assistant:connector-setup-turn'),
          botTriggers: triggerService,
        };

        // 1. Seed a real disabled Discord connection via BotTriggerService (verifies credentials via fetchImpl without opening WS).
        const upsertRes = await triggerService.handleAction(sessionId, {
          kind: 'connection_upsert',
          payload: {
            title: 'Discord · Lody',
            enabled: false,
            config: {
              pluginId: 'discord',
              settings: { applicationId: '123456789012345678', enableMessageContentIntent: false },
              channel: {
                enableDm: true,
                enableGroupAt: true,
                replyToMessage: true,
                accessPolicy: 'owner_only',
                groupSessionScope: 'per_thread',
                allowedGroupIds: [],
              },
            },
            secrets: { botToken: 'dc_secret_never_leak' },
          },
        });
        expect(upsertRes.ok).toBe(true);
        const connectionId = upsertRes.connectionId!;

        // 2. Scoped inspect returns filtered Discord connection without leaking secrets.
        const inspectDiscord = await call(
          'lody_bot_connector',
          { action: 'inspect', pluginId: 'discord' },
          connDaemon
        );
        expect(inspectDiscord.isError, JSON.stringify(inspectDiscord.content)).not.toBe(true);
        const inspectPayload = JSON.parse((inspectDiscord.content[0] as { text: string }).text) as {
          ok: boolean;
          plugins: Array<{ pluginId: string }>;
          connections: Array<{ id: string; pluginId: string }>;
        };
        expect(inspectPayload.ok).toBe(true);
        expect(inspectPayload.plugins.map((c) => c.pluginId)).toEqual(['discord']);
        expect(inspectPayload.connections.map((c) => c.id)).toEqual([connectionId]);
        expect(JSON.stringify(inspectPayload)).not.toContain('dc_secret_never_leak');

        // 3. present_setup_step renders and persists the GenUI card into the open assistant turn (both channel and trigger plugins).
        const presentDiscord = await call(
          'lody_bot_connector',
          {
            action: 'present_setup_step',
            pluginId: 'discord',
            stepId: 'policy',
            connectionId,
            markdown: 'Confirm your Discord channel policy below:',
          },
          connDaemon
        );
        expect(presentDiscord.isError, JSON.stringify(presentDiscord.content)).not.toBe(true);
        expect(JSON.parse((presentDiscord.content[0] as { text: string }).text)).toMatchObject({
          ok: true,
          pluginKind: 'channel',
          pluginId: 'discord',
          stepId: 'policy',
          connectionId,
        });

        const presentGithub = await call(
          'lody_bot_connector',
          { action: 'present_setup_step', pluginId: 'github', stepId: 'trigger' },
          connDaemon
        );
        expect(presentGithub.isError, JSON.stringify(presentGithub.content)).not.toBe(true);
        expect(JSON.parse((presentGithub.content[0] as { text: string }).text)).toMatchObject({
          ok: true,
          pluginKind: 'trigger',
          pluginId: 'github',
          stepId: 'trigger',
          authStatus: 'local_cli',
        });

        const storedTurn = await backend.readTurn('assistant:connector-setup-turn');
        if (storedTurn.state !== 'ready') throw new Error('Expected ready turn');
        expect(storedTurn.turn.items).toHaveLength(2);
        const firstBody = (storedTurn.turn.items?.[0] as { body?: string })?.body ?? '';
        expect(firstBody).toContain('```genui\nconst CTX = ');
        expect(firstBody).not.toContain('dc_secret_never_leak');

        // 4. present_setup_step fails closed on unknown or mismatched connectionId.
        const badConnPresent = await call(
          'lody_bot_connector',
          {
            action: 'present_setup_step',
            pluginId: 'feishu',
            stepId: 'policy',
            connectionId,
          },
          connDaemon
        );
        expect(badConnPresent.isError).toBe(true);
        expect(JSON.stringify(badConnPresent.content)).toContain('belongs to plugin');

        // 5. update_channel_policy updates only channel policy (deduplicating allowedGroupIds) and preserves settings + secrets.
        const updateRes = await call(
          'lody_bot_connector',
          {
            action: 'update_channel_policy',
            pluginId: 'discord',
            connectionId,
            channel: {
              enableDm: false,
              groupSessionScope: 'per_user',
              allowedGroupIds: ['ch_a', 'ch_a', 'ch_b'],
            },
          },
          connDaemon
        );
        expect(updateRes.isError, JSON.stringify(updateRes.content)).not.toBe(true);
        expect(JSON.parse((updateRes.content[0] as { text: string }).text)).toMatchObject({
          ok: true,
          connectionId,
          pluginId: 'discord',
          channel: {
            enableDm: false,
            enableGroupAt: true,
            replyToMessage: true,
            groupSessionScope: 'per_user',
            allowedGroupIds: ['ch_a', 'ch_b'],
          },
        });

        // Settings stayed intact after policy-only update.
        const afterStatus = await triggerService.handleAction(sessionId, { kind: 'status' });
        const updatedConn = afterStatus.connections?.find((c) => c.id === connectionId);
        expect(updatedConn?.config.settings).toEqual({
          applicationId: '123456789012345678',
          enableMessageContentIntent: false,
        });
        expect(updatedConn?.enabled).toBe(false);

        // 6. Fail-closed validation: empty channel patch, mismatched pluginId, and non-owner requester are rejected.
        await expect(
          call(
            'lody_bot_connector',
            { action: 'update_channel_policy', connectionId, channel: {} },
            connDaemon
          )
        ).rejects.toThrow(/at least one channel setting/);

        const mismatchUpdate = await call(
          'lody_bot_connector',
          {
            action: 'update_channel_policy',
            pluginId: 'feishu',
            connectionId,
            channel: { enableDm: true },
          },
          connDaemon
        );
        expect(mismatchUpdate.isError).toBe(true);
        expect(JSON.stringify(mismatchUpdate.content)).toContain('belongs to plugin');

        const nonOwnerDaemon: DaemonWorkspace = {
          ...connDaemon,
          readInvocation: (id) => ({
            ...connDaemon.readInvocation(id),
            requesterUserId: 'non-owner-user',
          }),
        };
        await expect(
          call('lody_bot_connector', { action: 'inspect', pluginId: 'discord' }, nonOwnerDaemon)
        ).rejects.toThrow(/not permitted in this session context/);

        // 7. Targeting another owned Specialist Bot via botId routes connector inspection & setup card to that Bot,
        //    while archived, foreign-owned, and remote-machine Bots fail closed.
        const specialistBotId = `bot:specialist:${ownerUserId}:discord-ops` as BotId;
        const specialistSessionId = 'sess-specialist-connector-target' as SessionId;
        const archivedBotId = `bot:specialist:${ownerUserId}:archived-ops` as BotId;
        const remoteBotId = `bot:specialist:${ownerUserId}:remote-ops` as BotId;
        const foreignBotId = 'bot:specialist:other-user:foreign-ops' as BotId;
        const workspaceFlock = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
        for (const botRow of [
          {
            v: WORKSPACE_BOT_VERSION,
            id: specialistBotId,
            kind: 'specialist' as const,
            ownerUserId,
            visibility: 'workspace' as const,
            name: 'Discord Ops',
            machineId,
            activeSessionId: specialistSessionId,
            createdAt: 1,
            updatedAt: 1,
            revision: 1,
          },
          {
            v: WORKSPACE_BOT_VERSION,
            id: archivedBotId,
            kind: 'specialist' as const,
            ownerUserId,
            visibility: 'private' as const,
            name: 'Archived Ops',
            machineId,
            activeSessionId: 'sess-archived-target' as SessionId,
            isArchived: true,
            createdAt: 1,
            updatedAt: 1,
            revision: 1,
          },
          {
            v: WORKSPACE_BOT_VERSION,
            id: remoteBotId,
            kind: 'specialist' as const,
            ownerUserId,
            visibility: 'private' as const,
            name: 'Remote Ops',
            machineId: 'machine-other' as MachineId,
            activeSessionId: 'sess-remote-target' as SessionId,
            createdAt: 1,
            updatedAt: 1,
            revision: 1,
          },
          {
            v: WORKSPACE_BOT_VERSION,
            id: foreignBotId,
            kind: 'specialist' as const,
            ownerUserId: 'other-user',
            visibility: 'workspace' as const,
            name: 'Foreign Ops',
            machineId,
            activeSessionId: 'sess-foreign-target' as SessionId,
            createdAt: 1,
            updatedAt: 1,
            revision: 1,
          },
        ]) {
          writeWorkspaceBotToFlock(workspaceFlock.flock, botRow);
        }
        await manager.repo.upsertDocMeta(getSessionRoomId(specialistSessionId), {
          id: specialistSessionId,
          machineId,
          userId: ownerUserId,
          status: { type: 'idle' },
          isArchived: false,
          createdAt: '2026-12-06T00:00:00.000Z',
          bot: { version: 1, botId: specialistBotId },
        });

        const inspectTarget = await call(
          'lody_bot_connector',
          { action: 'inspect', botId: specialistBotId, pluginId: 'discord' },
          connDaemon
        );
        expect(inspectTarget.isError, JSON.stringify(inspectTarget.content)).not.toBe(true);
        expect(JSON.parse((inspectTarget.content[0] as { text: string }).text)).toMatchObject({
          ok: true,
          botId: specialistBotId,
          botName: 'Discord Ops',
          connections: [],
        });

        const presentTarget = await call(
          'lody_bot_connector',
          {
            action: 'present_setup_step',
            botId: specialistBotId,
            pluginId: 'discord',
            stepId: 'portal',
          },
          connDaemon
        );
        expect(presentTarget.isError, JSON.stringify(presentTarget.content)).not.toBe(true);
        expect(JSON.parse((presentTarget.content[0] as { text: string }).text)).toMatchObject({
          ok: true,
          botId: specialistBotId,
          botName: 'Discord Ops',
          pluginId: 'discord',
          stepId: 'portal',
        });

        for (const badBotId of [archivedBotId, remoteBotId, foreignBotId]) {
          const rejected = await call(
            'lody_bot_connector',
            { action: 'inspect', botId: badBotId, pluginId: 'discord' },
            connDaemon
          );
          expect(rejected.isError).toBe(true);
        }

        // 8. Teammate turns inside a shared Team Bot's single thread stay blocked from lody_bot_manage
        // while storing shared WorkItems in the Bot's state Flock.
        const specialistRow = readWorkspaceBotFromFlock(workspaceFlock.flock, specialistBotId)!;
        writeWorkspaceBotToFlock(workspaceFlock.flock, {
          ...specialistRow,
          visibility: 'workspace',
          revision: specialistRow.revision + 1,
        });
        const sharedThreadId = specialistRow.activeSessionId;
        await expect(
          call(
            'lody_bot_manage',
            { action: 'create', name: 'Blocked' },
            nonOwnerDaemon,
            sharedThreadId
          )
        ).rejects.toThrow(
          'Tool "lody_bot_manage" is not permitted in this session context (member)'
        );
        const teammateChildId = 'sess-shared-team-child' as SessionId;
        const unrelatedForeignId = 'sess-unrelated-foreign' as SessionId;
        await manager.repo.upsertDocMeta(getSessionRoomId(teammateChildId), {
          id: teammateChildId,
          machineId,
          userId: 'third-teammate',
          openedBySessionId: sharedThreadId,
          openedByBotId: specialistBotId,
          status: { type: 'idle' },
          isArchived: false,
          createdAt: '2026-12-06T00:01:00.000Z',
        });
        await manager.repo.upsertDocMeta(getSessionRoomId(unrelatedForeignId), {
          id: unrelatedForeignId,
          machineId,
          userId: 'third-teammate',
          status: { type: 'idle' },
          isArchived: false,
          createdAt: '2026-12-06T00:02:00.000Z',
        });
        const teammateWorkItemRes = await call(
          'lody_bot_work_item',
          {
            workItemId: 'wi-shared-team',
            title: 'Shared release follow-up',
            stage: 'working',
            members: [{ sessionId: teammateChildId, role: 'verify' }],
          },
          nonOwnerDaemon,
          sharedThreadId
        );
        expect(teammateWorkItemRes.isError, JSON.stringify(teammateWorkItemRes.content)).not.toBe(
          true
        );
        const rejectedForeignOnShared = await call(
          'lody_bot_work_item',
          {
            workItemId: 'wi-shared-team',
            members: [{ sessionId: unrelatedForeignId, role: 'hijack' }],
          },
          nonOwnerDaemon,
          sharedThreadId
        );
        expect(rejectedForeignOnShared.isError).toBe(true);
        const botStateFlock = await manager.repo.openFlockDoc(
          getBotStateFlockDocId(workspaceId, specialistBotId)
        );
        expect(readBotWorkItemsFromBotFlock(botStateFlock.flock)['wi-shared-team']).toMatchObject({
          id: 'wi-shared-team',
          title: 'Shared release follow-up',
          stage: 'working',
        });
      } finally {
        await triggerService.dispose();
      }
    });
  });

  it('resolves driving and earlier Turn mention spans, Role/Machine names, short prefixes, and safe Did-you-mean hints', async () => {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
      id: workspaceId,
      name: 'Synthetic',
      slug: 'synthetic',
      role: 'member',
    });
    for (const m of ['syncMetaOrThrow', 'syncFlockDocOrThrow', 'syncDocOrThrow'] as const)
      vi.spyOn(manager, m).mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);

    const rem = '9a8b7c6d-2222-4333-8444-555566667777' as MachineId;
    const den = 'deadbeef-9999-4999-8999-999999999999' as MachineId;
    await manager.repo.upsertDocMeta(getMachineRoomId(rem), {
      id: rem,
      name: 'Linux Studio',
      ownerUserId,
    });
    await manager.repo.upsertDocMeta(getMachineRoomId(den), {
      id: den,
      name: 'Secret Server',
      ownerUserId: 'other',
    });
    await persistRemoteCatalogReceipt();
    const allow = async (a?: { machineId?: string }) =>
      a?.machineId !== den
        ? ({ allowed: true } as const)
        : ({ allowed: false, reason: 'not_visible' } as const);
    vi.spyOn(sessionCommands, 'readSessionMachineAccess').mockImplementation(allow);
    vi.spyOn(cloudCliPort, 'canReadSessionForCliRequester').mockImplementation(
      async (r) => r.machineId !== den && r.localProjectId !== 'unshared-local-proj'
    );
    vi.spyOn(ConvexHttpClient.prototype, 'query').mockImplementation(async (ref, args) => {
      if (getFunctionName(ref) !== 'machines:canDelegateMachineUseFromCliToken')
        throw new Error(`Unexpected: ${getFunctionName(ref)}`);
      return allow(args);
    });

    const cfgD = await manager.createAgentConfig('builtin', 'codex', machineId, 'Daemon');
    const cfgL = await manager.createAgentConfig('builtin', 'codex', rem, 'Linux');
    const cap = {
      cliType: 'builtin' as const,
      agentType: 'codex' as const,
      fetchedAt: 1,
      modes: [{ id: 'code', name: 'Code' }],
      models: [{ modelId: 'gpt-5', name: 'GPT-5' }],
    };
    for (const [m, c] of [
      [machineId, cfgD],
      [rem, cfgL],
    ] as const)
      writeMachineFlockRowToFlock(
        (await manager.repo.openFlockDoc(getMachineFlockDocId(workspaceId, m))).flock,
        { key: machineFlockKeys.acpCapability(c), value: cap }
      );

    const multiRoleId = '88442211-aaaa-4bbb-8ccc-112233445566' as AgentRoleId;
    const privateOtherRoleId = '88442211-aaaa-4bbb-8ccc-112233445567' as AgentRoleId;
    const wsFlock = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const rc = { modeId: 'code', modelId: 'gpt-5' };
    const rb = {
      v: 1 as const,
      machineId,
      agentConfigId: cfgD,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    writeWorkspaceAgentRoleToFlock(wsFlock.flock, {
      ...rb,
      id: multiRoleId,
      ownerUserId: 'synthetic-collaborator',
      visibility: 'workspace',
      name: 'Code Reviewer',
      runConfig: rc,
      additionalTargets: [
        { machineId: rem, agentConfigId: cfgL, runConfig: rc, alias: 'Reviewer-Linux' },
      ],
    });
    writeWorkspaceAgentRoleToFlock(wsFlock.flock, {
      ...rb,
      id: privateOtherRoleId,
      ownerUserId: 'other',
      visibility: 'private',
      name: 'Hidden Private Role',
      runConfig: {},
    });

    const chosenId = '480dd67d-1111-4111-8111-111111111111' as SessionId;
    const earlierId = '66554433-3333-4333-8333-333333333333' as SessionId;
    const seed = async (
      id: string,
      title: string,
      userId: string,
      host: MachineId,
      proj?: string
    ) => {
      const sid = id as SessionId;
      const project = proj
        ? { kind: 'local' as const, localProjectId: proj as LocalProjectId }
        : undefined;
      await manager.repo.upsertDocMeta(getSessionRoomId(sid), {
        id: sid,
        userId,
        machineId: host,
        cliType: 'builtin',
        agentType: 'codex',
        title,
        ...(project ? { project } : {}),
        status: SessionStatusFactory.idle(),
        createdAt: 10,
      });
      await (
        await createSessionBackend(await manager.getOrCreateSessionDoc(sid))
      ).appendHistoryTurn({
        id: `s-${sid}`,
        role: 'assistant',
        timestamp: '2026-11-28T00:00:00.000Z',
        items: [{ type: 'text', text: sid }],
        fileDiff: [],
        finished: true,
      });
    };
    await seed(chosenId, 'Design Sync', 'synthetic-collaborator', machineId);
    await seed(
      '77777777-2222-4222-8222-222222222222',
      'Design Sync',
      'synthetic-collaborator',
      machineId
    );
    await seed(earlierId, 'Earlier Spec', 'synthetic-collaborator', machineId);
    await seed('480dd67d-1111-4111-8111-111111111119', 'Confidential Chat', 'other', den);
    await seed(
      'shpriv77-aaaa-4111-8111-111111111111',
      'Unshared Proj Alpha',
      ownerUserId,
      machineId,
      'unshared-local-proj'
    );

    const caller = await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId));
    const earlierLink = `[@Earlier Spec](lody://session/${earlierId}?workspace=${workspaceId})`;
    const chosenLink = `[@Design Sync](lody://session/${chosenId}?workspace=${workspaceId})`;
    const rolePrompt = `[Agent Role: Code Reviewer (agentRoleId: ${multiRoleId}, agentRoleMachineId: ${machineId})]`;
    const drivingText = `Read ${chosenLink} and run ${rolePrompt}`;
    const sp = (
      s: number,
      n: number,
      kind: 'session' | 'agent_role',
      label: string,
      target: string
    ) => ({ start: s, end: s + n, kind, label, target });
    const turn = (id: string, ts: string, text: string, spans: any[]) =>
      caller.appendHistoryTurn({
        id,
        role: 'user',
        timestamp: ts,
        items: [{ type: 'text', text, spans }],
        fileDiff: [],
        finished: true,
      });
    await turn('earlier-turn', '2026-11-28T01:00:00.000Z', `Check ${earlierLink}`, [
      sp(6, earlierLink.length, 'session', 'Earlier-Spec', earlierId),
    ]);
    await turn('synthetic-turn', '2026-11-28T02:00:00.000Z', drivingText, [
      sp(5, chosenLink.length, 'session', 'Design-Sync', chosenId),
      sp(
        5 + chosenLink.length + 9,
        rolePrompt.length,
        'agent_role',
        'Code-Reviewer-Daemon',
        `${multiRoleId}@${machineId}`
      ),
    ]);
    await manager.repo.flush();

    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await runWithDaemonWorkspace(daemon, () =>
        executeDaemonSessionTool(context(), name, args)
      );
      const text = res.content[0]?.text ?? '';
      let body: Record<string, any> = {};
      try {
        body = JSON.parse(text);
      } catch {}
      return { isError: Boolean(res.isError), text, body };
    };
    const ok = async (name: string, args: Record<string, unknown>) =>
      expect((await call(name, args)).isError).toBe(false);

    for (const [sel, id] of [
      ['@Design-Sync', chosenId],
      ['@Earlier-Spec', earlierId],
      [chosenLink, chosenId],
    ] as const)
      expect((await call('lody_session_history', { sessionId: sel })).body.sessionId).toBe(id);

    for (const sel of ['480dd67d-1111-4111-8111-11111111111b', 'shpriv77']) {
      const miss = await call('lody_session_history', { sessionId: sel });
      expect(miss.body.error.code).toBe('SESSION_NOT_FOUND');
      expect(miss.body.error.message).not.toMatch(/Confidential Chat|Unshared Proj Alpha/);
    }

    const created: Array<{ machine?: string; agentConfig?: string; roleId?: string }> = [];
    const done = Promise.resolve({ assistantTurnId: 'a-1', text: 'ok' });
    vi.spyOn(sessionCommands, 'createSessionResult').mockImplementation(
      async (_a, _w, _m, _p, o) => {
        created.push({ machine: o.machine, agentConfig: o.agentConfig, roleId: o.agentRoleId });
        return {
          sessionId: (o.sessionId ?? 'c-1') as SessionId,
          workspaceId,
          machineId: (o.machine ?? machineId) as MachineId,
          agentConfigId: o.agentConfig ?? cfgD,
          userTurnId: o.userTurnId ?? 'u-1',
          completionPromise: done,
        } as never;
      }
    );

    const mk = (operationId: string, agentRoleId: string, agentRoleMachineId?: string) =>
      ok('lody_session_create', {
        operationId,
        prompt: operationId,
        agentRoleId,
        ...(agentRoleMachineId ? { agentRoleMachineId } : {}),
      });
    await mk('op-1', '@Code-Reviewer-Daemon');
    await mk('op-2', '@Reviewer-Linux');
    await mk('op-2', multiRoleId, rem);
    await mk('op-3', '88442211', 'Linux Studio');
    expect(created).toEqual([
      { machine: machineId, agentConfig: cfgD, roleId: multiRoleId },
      { machine: rem, agentConfig: cfgL, roleId: multiRoleId },
      { machine: rem, agentConfig: cfgL, roleId: multiRoleId },
    ]);

    const typo = await call('lody_session_create', {
      operationId: 'op-4',
      prompt: 'F',
      agentRoleId: '88442211-aaaa-4bbb-8ccc-11223344556f',
    });
    expect(typo.body.error.code).toBe('AGENT_ROLE_NOT_FOUND');
    expect(typo.body.error.message).toContain('"shortId":"88442211"');
    expect(typo.body.error.message).not.toContain('Hidden Private Role');

    const cat = (action: string, a: Record<string, unknown>) =>
      call('lody_catalog', { action, arguments: a });
    expect(
      (await call('lody_session_create_options', { machineId: '9a8b7c6d' })).body.machines
    ).toEqual([expect.objectContaining({ id: rem, name: 'Linux Studio' })]);
    expect((await cat('agent_roles', { id: '@Reviewer-Linux' })).body.item).toMatchObject({
      id: multiRoleId,
    });
    expect((await cat('agent_configs', { machineId: 'Linux Studio' })).body.items[0]?.id).toBe(
      cfgL
    );
    expect((await cat('agent_roles', { id: '@Hidden-Private-Role' })).text).not.toContain(
      privateOtherRoleId
    );

    const cancelled: string[] = [];
    vi.spyOn(sessionCommands, 'cancelSessionTurn').mockImplementation(
      async (a) => (
        cancelled.push(a.sessionId),
        { ok: true, sessionId: a.sessionId, alreadyStopped: true } as never
      )
    );
    let reads = 0;
    const stopDaemon: DaemonWorkspace = {
      ...daemon,
      readInvocation: (id) =>
        ++reads === 1
          ? daemon.readInvocation(id)
          : { type: 'session/active-invocation-context', sessionId: id, active: false },
    };
    await runWithDaemonWorkspace(stopDaemon, () =>
      executeDaemonSessionTool(context(), 'lody_session_cancel', { sessionId: '@Design-Sync' })
    );
    expect(cancelled).toEqual([chosenId]);

    const keepMcpId = 'keep-mcp-aaaa-bbbb-cccc-ddddeeeeffff' as McpServerId;
    writeWorkspaceMcpServerToFlock(wsFlock.flock, {
      id: keepMcpId,
      name: 'Keep MCP',
      transport: 'stdio',
      connection: { transport: 'stdio', command: 'echo' },
      enabledByDefault: false,
      createdAt: 1,
      updatedAt: 1,
    });
    vi.spyOn(sessionCommands, 'validateSessionChatTarget').mockResolvedValue(
      (await manager.repo.getDocMeta(getSessionRoomId(chosenId)))!.meta as SessionMeta
    );
    vi.spyOn(sessionCommands, 'sendSessionChatResult').mockImplementation(
      async (_a, _w, _m, sid, _p, _d, _o, _x, so) =>
        ({
          sessionId: sid,
          workspaceId,
          machineId,
          userTurnId: so?.userTurnId ?? 'cu-1',
          completionPromise: done,
        }) as never
    );
    await ok('lody_session_chat', {
      operationId: 'op-mcp',
      sessionId: '@Design-Sync',
      prompt: 'Hi',
      mcpServerIds: ['Keep MCP'],
    });
    await ok('lody_session_chat', {
      operationId: 'op-mcp',
      sessionId: chosenId,
      prompt: 'Hi',
      mcpServerIds: [keepMcpId],
    });

    const roleProjId = 'roleproj-1111-4222-8333-444455556666' as LocalProjectId;
    writeMachineFlockRowToFlock(
      (await manager.repo.openFlockDoc(getMachineFlockDocId(workspaceId, machineId))).flock,
      {
        key: machineFlockKeys.localProject(roleProjId),
        value: { id: roleProjId, name: 'Role Proj', rootPath: tempDir, createdAtMs: 1 },
      }
    );
    const projBase = {
      operationId: 'op-proj',
      prompt: 'P',
      agentRoleId: multiRoleId,
      agentRoleMachineId: machineId,
      mcpServerIds: [],
    };
    await ok('lody_session_create', {
      ...projBase,
      workContext: { kind: 'local', projectId: 'Role Proj' },
    });
    await ok('lody_session_create', {
      ...projBase,
      workContext: { kind: 'local', projectId: roleProjId },
    });

    vi.spyOn(manager, 'catalogBaselineReady').mockResolvedValue(false);
    expect(
      (
        await call('lody_session_chat', {
          operationId: 'cold-mcp-name',
          sessionId: chosenId,
          prompt: 'Run',
          mcpServerIds: ['Cold Named MCP'],
        })
      ).body
    ).toMatchObject({ ok: false, error: { code: 'SYNC_UNAVAILABLE', retryable: true } });
    const store = new LodyOperationStore(getLodyOperationStorePath(machineId));
    try {
      expect(() => store.get(sessionId, 'cold-mcp-name')).toThrow('Operation not found');
    } finally {
      store.close();
    }
  });

  it('surfaces unread completed operations on status/tool replies and auto-acknowledges on full read', async () => {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
      id: workspaceId,
      name: 'Synthetic',
      slug: 'synthetic',
      role: 'owner',
    });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    daemon.readInvocation = (id) => ({
      type: 'session/active-invocation-context',
      active: true,
      sessionId: id,
      requesterUserId: ownerUserId,
      sourceTurnId: 'owner-turn',
      inputConfig: { cliType: 'custom', agentType: 'claude' },
    });
    daemon.readAccess = () => ({
      status: 'authorized',
      workspace: { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'owner' },
    });

    const targetId = '11111111-2222-4333-8444-555555555555' as SessionId;
    const targetDoc = await manager.getOrCreateSessionDoc(targetId);
    await manager.repo.upsertDocMeta(getSessionRoomId(targetId), {
      id: targetId,
      machineId,
      userId: ownerUserId,
      title: 'Reviewer',
      isArchived: false,
      createdAt: 1,
      updatedAt: 1,
    } as SessionMeta);
    const targetBackend = await createSessionBackend(targetDoc);
    await targetBackend.appendHistoryTurn({
      id: 'assistant:t-review-1',
      role: 'assistant',
      timestamp: '2026-12-04T05:47:05.000Z',
      endedAt: Date.parse('2026-12-04T05:52:10.000Z'),
      items: [{ type: 'text', text: 'All checks passed.' }],
      fileDiff: [],
    } as never);

    const store = new LodyOperationStore(getLodyOperationStorePath(machineId));
    try {
      const seedFinishedOp = (operationId: string, assistantTurnId: string) => {
        const items = [
          {
            status: 'succeeded' as const,
            target: { sessionId: targetId, userTurnId: `u-${operationId}` },
            assistantTurnId,
            output: { text: 'All checks passed.' },
          },
        ];
        store.accept({
          operationId,
          kind: 'session_chat',
          workspaceId,
          ownerMachineId: machineId,
          requesterSessionId: sessionId,
          requesterUserId: ownerUserId,
          initiatorChainDepth: 0,
          canonicalCommand: { operationId, sessionId: targetId },
          createdAt: '2026-12-04T05:47:00.000Z',
          deadlineAt: '2026-12-05T00:00:00.000Z',
          items,
          frozenContinuationConfig: { sourceTurnId: 'owner-turn', inputConfig: {} },
        });
        store.finish(sessionId, operationId, { type: 'result', value: { items } });
      };

      seedFinishedOp('op-review-1', 'assistant:t-review-1');

      const call = (name: string, args: Record<string, unknown>) =>
        runWithDaemonWorkspace(daemon, () => executeDaemonSessionTool(context(), name, args));

      const status = await call('lody_session_status_many', { sessionIds: [targetId] });
      expect(status.isError).not.toBe(true);
      const statusBody = JSON.parse(status.content[0]?.text ?? '{}');
      expect(statusBody.items[0]?.value?.unreadCompletedOperations).toEqual([
        expect.objectContaining({
          operationId: 'op-review-1',
          status: 'succeeded',
          assistantTurnId: 'assistant:t-review-1',
        }),
      ]);
      expect(status.content[1]?.text).toContain(
        '[Lody Inbox] 1 completed operation unread: op-review-1'
      );

      // Reading the assistant turn in full auto-acknowledges op-review-1.
      const history = await call('lody_session_history', { sessionId: targetId });
      expect(history.isError).not.toBe(true);
      expect(history.content).toHaveLength(1);
      const historyBody = JSON.parse(history.content[0]?.text ?? '{}');
      expect(historyBody.items[0]).toMatchObject({
        id: 'assistant:t-review-1',
        completedAt: '2026-12-04T05:52:10.000Z',
      });

      const statusAfterHistory = await call('lody_session_status_many', {
        sessionIds: [targetId],
      });
      expect(statusAfterHistory.content).toHaveLength(1);
      expect(
        JSON.parse(statusAfterHistory.content[0]?.text ?? '{}').items[0]?.value
          ?.unreadCompletedOperations
      ).toBeUndefined();

      // Reading a finished Operation via lody_operation(get) also auto-acknowledges it
      // while keeping the Operation snapshot readable afterwards.
      seedFinishedOp('op-review-2', 'assistant:t-review-2');
      const opGet = await call('lody_operation', {
        action: 'get',
        arguments: { operationId: 'op-review-2' },
      });
      expect(opGet.isError).not.toBe(true);
      expect(opGet.content).toHaveLength(1);
      expect(JSON.parse(opGet.content[0]?.text ?? '{}')).toMatchObject({
        id: 'op-review-2',
        state: 'finished',
      });
      const opGetAgain = await call('lody_operation', {
        action: 'get',
        arguments: { operationId: 'op-review-2' },
      });
      expect(opGetAgain.content).toHaveLength(1);
      expect(JSON.parse(opGetAgain.content[0]?.text ?? '{}').state).toBe('finished');
    } finally {
      store.close();
    }
  });

  it('routes lody_today, lody_today_edit, and lody_catalog(members) through the daemon with requester identity', async () => {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
      id: workspaceId,
      name: 'Synthetic',
      slug: 'synthetic',
      role: 'member',
    });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'syncDocOrThrow').mockResolvedValue();
    daemon.readAccess = () => ({
      status: 'authorized',
      workspace: { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'member' },
    });

    const call = (name: string, args: Record<string, unknown>) =>
      runWithDaemonWorkspace(daemon, () => executeDaemonSessionTool(context(), name, args));

    // Default member resolves to the active Turn's requesterUserId ('synthetic-collaborator'), not daemon owner.
    const added = await call('lody_today_edit', {
      action: 'add',
      arguments: {
        date: '2026-12-07',
        text: 'Check release pipeline',
        todo: true,
      },
    });
    expect(added.isError).not.toBe(true);
    const addedBody = JSON.parse(added.content[0]?.text ?? '{}');
    expect(addedBody.userId).toBe('synthetic-collaborator');
    expect(addedBody.createdLinks).toHaveLength(1);
    const nodeLink = addedBody.createdLinks[0] as string;
    expect(nodeLink).toContain('lody://today/synthetic-collaborator/2026-12-07');

    // Reading back returns the created todo node and canonical link.
    const read = await call('lody_today', {
      action: 'read',
      arguments: { date: '2026-12-07' },
    });
    expect(read.isError).not.toBe(true);
    const readBody = JSON.parse(read.content[0]?.text ?? '{}');
    expect(readBody.userId).toBe('synthetic-collaborator');
    expect(readBody.exists).toBe(true);
    expect(readBody.nodes[0]).toMatchObject({
      text: 'Check release pipeline',
      todo: 'open',
      link: nodeLink,
    });

    // All-member read/write (Decision 2B): collaborator can also write/read owner's Today page.
    const ownerAdd = await call('lody_today_edit', {
      action: 'add',
      arguments: {
        date: '2026-12-07',
        member: ownerUserId,
        text: 'Owner note from collaborator',
      },
    });
    expect(ownerAdd.isError).not.toBe(true);
    expect(JSON.parse(ownerAdd.content[0]?.text ?? '{}').userId).toBe(ownerUserId);

    // lody_catalog(members) surfaces both members discovered from workspace metas.
    const members = await call('lody_catalog', {
      action: 'members',
      arguments: {},
    });
    expect(members.isError).not.toBe(true);
    const membersBody = JSON.parse(members.content[0]?.text ?? '{}');
    const memberIds = (membersBody.members as Array<{ userId: string }>).map((m) => m.userId);
    expect(memberIds).toEqual(expect.arrayContaining([ownerUserId, 'synthetic-collaborator']));
  });

  it('supports set_parent, settle, standalone fire-and-forget creates, parentConversation filters, and quiet agent unread', async () => {
    vi.spyOn(commandRuntime, 'getAuthContextOrThrow').mockImplementation(createAuth);
    vi.spyOn(commandRuntime, 'resolveWorkspaceOrThrow').mockResolvedValue({
      id: workspaceId,
      name: 'Synthetic',
      slug: 'synthetic',
      role: 'owner',
    });
    vi.spyOn(manager, 'syncMetaOrThrow').mockResolvedValue();
    vi.spyOn(manager, 'waitUntilMetaSynced').mockResolvedValue(true);
    const settledActiveTurns: SessionId[] = [];
    daemon.host = {
      readActiveTurnId: (id) => (id === childId ? 'active-child-turn' : undefined),
      markTurnSettleOnCompletion: (id) => {
        settledActiveTurns.push(id);
      },
      steerSession: async () => ({ delivered: false, reason: 'no_active_turn' }) as never,
      dispatchSession: async () => {},
    };
    daemon.readInvocation = (id) => ({
      type: 'session/active-invocation-context',
      active: true,
      sessionId: id,
      requesterUserId: ownerUserId,
      sourceTurnId: 'owner-turn',
      inputConfig: { cliType: 'custom', agentType: 'claude' },
    });
    daemon.readAccess = () => ({
      status: 'authorized',
      workspace: { id: workspaceId, name: 'Synthetic', slug: 'synthetic', role: 'owner' },
    });

    const childId = '22222222-1111-4333-8444-555555555551' as SessionId;
    const standaloneExistingId = '22222222-1111-4333-8444-555555555552' as SessionId;
    const tabId = '22222222-1111-4333-8444-555555555553' as SessionId;
    for (const meta of [
      {
        id: childId,
        machineId,
        userId: ownerUserId,
        title: 'Child Work',
        openedBySessionId: sessionId,
        isArchived: false,
        lastMessageAt: 5000,
        snoozedUntil: 999_999_999_999,
        createdAt: '2026-12-04T00:00:00.000Z',
      },
      {
        id: standaloneExistingId,
        machineId,
        userId: ownerUserId,
        title: 'Independent Thread',
        isArchived: false,
        lastMessageAt: 4000,
        createdAt: '2026-12-04T00:00:00.000Z',
      },
      {
        id: tabId,
        machineId,
        userId: ownerUserId,
        title: 'Shared Tab',
        parentSessionId: sessionId,
        isArchived: false,
        createdAt: '2026-12-04T00:00:00.000Z',
      },
    ] as SessionMeta[]) {
      await manager.repo.upsertDocMeta(getSessionRoomId(meta.id), meta as never);
    }

    const call = (name: string, args: Record<string, unknown>) =>
      runWithDaemonWorkspace(daemon, () => executeDaemonSessionTool(context(), name, args));

    // 1. Detach child to standalone (parentConversationId: null) while preserving openedBySessionId.
    const detachRes = await call('lody_session_manage', {
      action: 'set_parent',
      arguments: { sessionId: childId, parentConversationId: null },
    });
    expect(detachRes.isError).not.toBe(true);
    expect(JSON.parse(detachRes.content[0]?.text ?? '{}')).toEqual({
      ok: true,
      sessionId: childId,
      parentConversationId: null,
    });
    const detachedMeta = (await manager.repo.getDocMeta(getSessionRoomId(childId)))
      ?.meta as SessionMeta;
    expect(detachedMeta.parentConversationId).toBeNull();
    expect(detachedMeta.openedBySessionId).toBe(sessionId);

    // 2. Attach standalone conversation under current session.
    const attachRes = await call('lody_session_manage', {
      action: 'set_parent',
      arguments: { sessionId: standaloneExistingId, parentConversationId: 'current' },
    });
    expect(attachRes.isError).not.toBe(true);
    expect(JSON.parse(attachRes.content[0]?.text ?? '{}')).toEqual({
      ok: true,
      sessionId: standaloneExistingId,
      parentConversationId: sessionId,
    });

    // 3. Reject cycle (attaching current under its own child), reparenting/settling a shared Tab,
    //    and escaping or attaching under a collaborationStopped tree.
    const cycleRes = await call('lody_session_manage', {
      action: 'set_parent',
      arguments: { sessionId: 'current', parentConversationId: standaloneExistingId },
    });
    expect(cycleRes.isError).toBe(true);
    const tabRes = await call('lody_session_manage', {
      action: 'set_parent',
      arguments: { sessionId: tabId, parentConversationId: null },
    });
    expect(tabRes.isError).toBe(true);
    const settleTabRes = await call('lody_session_manage', {
      action: 'settle',
      arguments: { sessionId: tabId },
    });
    expect(settleTabRes.isError).toBe(true);

    const stoppedRootId = '22222222-1111-4333-8444-555555555554' as SessionId;
    const stoppedInheritedChildId = '22222222-1111-4333-8444-555555555555' as SessionId;
    const openedFromTabId = '22222222-1111-4333-8444-555555555556' as SessionId;
    for (const meta of [
      {
        id: stoppedRootId,
        machineId,
        userId: ownerUserId,
        title: 'Stopped Root',
        collaborationStopped: true,
        isArchived: false,
        createdAt: '2026-12-04T00:00:00.000Z',
      },
      {
        id: stoppedInheritedChildId,
        machineId,
        userId: ownerUserId,
        title: 'Stopped Child',
        openedBySessionId: stoppedRootId,
        isArchived: false,
        createdAt: '2026-12-04T00:00:00.000Z',
      },
      {
        id: openedFromTabId,
        machineId,
        userId: ownerUserId,
        title: 'Opened From Tab',
        openedBySessionId: tabId,
        isArchived: false,
        createdAt: '2026-12-04T00:00:00.000Z',
      },
    ] as SessionMeta[]) {
      await manager.repo.upsertDocMeta(getSessionRoomId(meta.id), meta as never);
    }
    const escapeStoppedRes = await call('lody_session_manage', {
      action: 'set_parent',
      arguments: { sessionId: stoppedInheritedChildId, parentConversationId: null },
    });
    expect(escapeStoppedRes.isError).toBe(true);
    expect(escapeStoppedRes.content[0]?.text).toContain('COLLABORATION_STOPPED');
    const attachToStoppedRes = await call('lody_session_manage', {
      action: 'set_parent',
      arguments: { sessionId: childId, parentConversationId: stoppedRootId },
    });
    expect(attachToStoppedRes.isError).toBe(true);
    expect(attachToStoppedRes.content[0]?.text).toContain('COLLABORATION_STOPPED');

    // 4. Filter lody_session_list by mutable parentConversation ("current", "none", and short prefix,
    //    resolving Tab-opened sub-conversations to their root).
    const childrenList = JSON.parse(
      (await call('lody_session_list', { parentConversation: 'current' })).content[0]?.text ?? '{}'
    );
    expect(childrenList.items.map((item: { id: string }) => item.id).sort()).toEqual(
      [openedFromTabId, standaloneExistingId].sort()
    );
    const childrenByPrefix = JSON.parse(
      (await call('lody_session_list', { parentConversation: sessionId.slice(0, 8) })).content[0]
        ?.text ?? '{}'
    );
    expect(childrenByPrefix.items.map((item: { id: string }) => item.id).sort()).toEqual(
      [openedFromTabId, standaloneExistingId].sort()
    );
    const standaloneList = JSON.parse(
      (await call('lody_session_list', { parentConversation: 'none' })).content[0]?.text ?? '{}'
    );
    expect(standaloneList.items.map((item: { id: string }) => item.id)).toContain(childId);
    expect(standaloneList.items.map((item: { id: string }) => item.id)).not.toContain(
      standaloneExistingId
    );

    // 5. Settle marks settledAt, clears snoozedUntil, rejects duplicate aliases in batch, and arms active-turn completion.
    const settleRes = await call('lody_session_manage', {
      action: 'settle',
      arguments: { sessionIds: [childId, standaloneExistingId] },
    });
    expect(settleRes.isError).not.toBe(true);
    const settleBody = JSON.parse(settleRes.content[0]?.text ?? '{}');
    expect(settleBody.items).toHaveLength(2);
    expect(settleBody.items.every((item: { ok: boolean }) => item.ok)).toBe(true);
    const settledChildMeta = (await manager.repo.getDocMeta(getSessionRoomId(childId)))
      ?.meta as SessionMeta;
    expect(settledChildMeta.settledAt).toBeGreaterThanOrEqual(5000);
    expect(settledChildMeta.snoozedUntil).toBeUndefined();
    expect(settledActiveTurns).toEqual([childId, standaloneExistingId]);

    const parentHistory = await (
      await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId))
    ).readHistory();
    const parentSettledNotices = parentHistory.filter(
      (entry) =>
        entry.role === 'system' &&
        entry.items?.some(
          (item) => item.type === 'system_notice' && item.name === 'session_settled'
        )
    );
    expect(parentSettledNotices).toHaveLength(1);
    expect(parentSettledNotices[0]?.items?.[0]).toMatchObject({
      type: 'system_notice',
      name: 'session_settled',
      meta: {
        targets: [
          {
            sessionId: childId,
            title: 'Child Work',
            settledAt: settledChildMeta.settledAt,
            deferred: true,
          },
          {
            sessionId: standaloneExistingId,
            title: 'Independent Thread',
          },
        ],
      },
    });
    const childHistory = await (
      await createSessionBackend(await manager.getOrCreateSessionDoc(childId))
    ).readHistory();
    const childSettledNotice = childHistory.find(
      (entry) =>
        entry.role === 'system' &&
        entry.items?.some(
          (item) => item.type === 'system_notice' && item.name === 'session_settled'
        )
    );
    expect(childSettledNotice?.items?.[0]).toMatchObject({
      type: 'system_notice',
      name: 'session_settled',
      meta: {
        targets: [{ sessionId: childId, title: 'Child Work', deferred: true }],
        sourceSession: { sessionId },
      },
    });
    expect(settledChildMeta.lastMessageAt).toBe(5000);

    const dupSettleRes = await call('lody_session_manage', {
      action: 'settle',
      arguments: { sessionIds: ['current', sessionId] },
    });
    const dupSettleBody = JSON.parse(dupSettleRes.content[0]?.text ?? '{}');
    expect(dupSettleBody.items[0]).toMatchObject({ ok: true, sessionId });
    expect(dupSettleBody.items[1]).toMatchObject({
      ok: false,
      error: { code: 'DUPLICATE_SESSION' },
    });

    const coalescedParentNotices = (
      await (
        await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId))
      ).readHistory()
    ).filter(
      (entry) =>
        entry.role === 'system' &&
        entry.items?.some(
          (item) => item.type === 'system_notice' && item.name === 'session_settled'
        )
    );
    expect(coalescedParentNotices).toHaveLength(1);
    const mergedNoticeItem = coalescedParentNotices[0]?.items?.[0] as {
      meta?: { targets?: Array<{ sessionId: string; deferred?: boolean }> };
    };
    expect(mergedNoticeItem.meta?.targets?.map((t) => t.sessionId)).toEqual([
      childId,
      standaloneExistingId,
      sessionId,
    ]);
    expect(
      mergedNoticeItem.meta?.targets?.find((t) => t.sessionId === sessionId)?.deferred
    ).toBeUndefined();

    // 6. Standalone lody_session_create finishes immediately, persists terminal items_json, and skips Inbox wake.
    vi.spyOn(sessionCommands, 'validateSessionCreateOptions').mockResolvedValue({
      mcpServerIds: [],
    } as never);
    let capturedCreateOptions: sessionCommands.CreateOptions | undefined;
    vi.spyOn(sessionCommands, 'createSessionResult').mockImplementation(
      async (_a, _w, _m, _p, opts) => {
        capturedCreateOptions = opts;
        return {
          sessionId: opts.sessionId!,
          workspaceId,
          machineId,
          userTurnId: opts.userTurnId!,
          agentConfigId: 'agent-1',
          parentConversationId:
            opts.conversationPlacement?.kind === 'standalone'
              ? null
              : opts.conversationPlacement?.parentConversationId,
          openedBySessionId: sessionId,
        };
      }
    );
    const standaloneCreateRes = await call('lody_session_create', {
      operationId: 'op-standalone-1',
      prompt: 'Kick off standalone project',
      standalone: true,
    });
    expect(standaloneCreateRes.isError).not.toBe(true);
    expect(standaloneCreateRes.content).toHaveLength(1);
    const standaloneBody = JSON.parse(standaloneCreateRes.content[0]?.text ?? '{}');
    expect(standaloneBody.state).toBe('finished');
    expect(standaloneBody.completion).toMatchObject({
      type: 'result',
      value: {
        items: [
          expect.objectContaining({
            status: 'succeeded',
            standalone: true,
          }),
        ],
      },
    });
    expect(capturedCreateOptions?.conversationPlacement).toEqual({ kind: 'standalone' });

    // Verify stored items_json is terminal (preventing Coordinator progress polling) and no Inbox wake exists.
    const store = new LodyOperationStore(getLodyOperationStorePath(machineId));
    try {
      const storedOp = store.get(sessionId, 'op-standalone-1');
      expect(storedOp.items).toEqual([
        expect.objectContaining({ status: 'succeeded', standalone: true }),
      ]);
      expect(
        store.inbox.unreadCompleted({ workspaceId, sessionId, userId: ownerUserId }, 50).total
      ).toBe(0);
    } finally {
      store.close();
    }
  });

  it('automatically forwards current user-turn images and files from a coordinator to single and batch child create/chat operations unless explicitly excluded', async () => {
    const existingChildA = 'coord-attach-child-a' as SessionId;
    const existingChildB = 'coord-attach-child-b' as SessionId;
    const userTurnId = 'u-coord-with-media';
    stubOwnerAccess(userTurnId, 'custom');

    await manager.repo.upsertDocMeta(getMachineRoomId(machineId), {
      id: machineId,
      name: 'Coord Machine',
      userId: ownerUserId,
      ownerUserId,
      protocolCapabilities: {
        sessionInputAttachments: 1,
      },
      createdAt: '2026-12-07T00:00:00.000Z',
    } as never);
    for (const meta of [
      {
        id: sessionId,
        machineId,
        userId: ownerUserId,
        title: '塞尔达',
        bot: { version: 1 },
        isArchived: false,
        createdAt: '2026-12-07T00:00:00.000Z',
      },
      {
        id: existingChildA,
        machineId,
        userId: ownerUserId,
        title: 'Child A',
        openedBySessionId: sessionId,
        isArchived: false,
        createdAt: '2026-12-07T00:00:00.000Z',
      },
      {
        id: existingChildB,
        machineId,
        userId: ownerUserId,
        title: 'Child B',
        openedBySessionId: sessionId,
        isArchived: false,
        createdAt: '2026-12-07T00:00:00.000Z',
      },
    ] as SessionMeta[]) {
      await manager.repo.upsertDocMeta(getSessionRoomId(meta.id), meta as never);
    }

    const userImage = {
      type: 'image' as const,
      imageId: 'img-user-auto-1',
      mimeType: 'image/png',
      fileName: 'bug.png',
      sizeBytes: 3072,
      width: 800,
      height: 600,
      transport: 'r2' as const,
    };
    const userFile = {
      type: 'file' as const,
      fileId: 'file-user-auto-1',
      fileName: 'trace.log',
      mimeType: 'text/plain',
      sizeBytes: 512,
      sha256: 'a'.repeat(64),
      textPreview: true,
      transport: 'r2' as const,
      uploadedAt: 1000,
    };
    const coordDoc = await manager.getOrCreateSessionDoc(sessionId);
    const coordBackend = await createSessionBackend(coordDoc);
    await coordBackend.appendHistoryTurn({
      id: userTurnId,
      role: 'user',
      timestamp: '2026-12-07T00:00:01.000Z',
      items: [{ type: 'text', text: '看看这张截图和日志' }, userImage, userFile],
    });

    vi.spyOn(sessionCommands, 'validateSessionCreateOptions').mockResolvedValue({
      mcpServerIds: [],
    } as never);
    vi.spyOn(sessionCommands, 'validateSessionChatTarget').mockImplementation(
      async (_auth, _ws, _mgr, sid) =>
        ({
          sessionId: sid,
          machineId,
          title: String(sid),
        }) as never
    );

    const createdCalls: Array<{
      prompt: string;
      inputAttachments: sessionCommands.CreateOptions['inputAttachments'];
    }> = [];
    vi.spyOn(sessionCommands, 'createSessionResult').mockImplementation(
      async (_a, _w, _m, prompt, opts) => {
        createdCalls.push({ prompt, inputAttachments: opts.inputAttachments });
        return {
          sessionId: opts.sessionId!,
          workspaceId,
          machineId,
          userTurnId: opts.userTurnId!,
          agentConfigId: 'agent-1',
          openedBySessionId: sessionId,
        };
      }
    );

    const chatCalls: Array<{
      sessionId: SessionId;
      attachments: unknown;
    }> = [];
    vi.spyOn(sessionCommands, 'sendSessionChatResult').mockImplementation(
      async (_a, _w, _m, targetSid, _prompt, _cfg, _u, _ru, _opts, _req, input) => {
        chatCalls.push({ sessionId: targetSid, attachments: input?.attachments });
        return {
          sessionId: targetSid,
          userTurnId: _opts?.userTurnId ?? 'turn-1',
          delivery: 'queued',
        } as never;
      }
    );

    const expectedInherited = [
      { ...userImage, storageSessionId: sessionId },
      { ...userFile, storageSessionId: sessionId },
    ];

    const singleCreateRes = await call('lody_session_create', {
      operationId: 'op-auto-create-1',
      prompt: 'Investigate screenshot and log',
      useCurrentSessionAsParent: false,
    });
    expect(singleCreateRes.isError, JSON.stringify(singleCreateRes.content)).not.toBe(true);
    expect(createdCalls[0]?.inputAttachments).toEqual(expectedInherited);

    const optOutCreateRes = await call('lody_session_create', {
      operationId: 'op-auto-create-optout',
      prompt: 'Unrelated task without attachments',
      attachments: [],
      useCurrentSessionAsParent: false,
    });
    expect(optOutCreateRes.isError, JSON.stringify(optOutCreateRes.content)).not.toBe(true);
    expect(createdCalls[1]?.inputAttachments).toBeUndefined();

    const batchCreateRes = await call('lody_session_create', {
      operationId: 'op-auto-create-batch',
      defaults: { useCurrentSessionAsParent: false },
      items: [
        { label: 'Frontend', prompt: 'Inspect UI screenshot' },
        { label: 'Backend', prompt: 'Inspect trace log' },
      ],
    });
    expect(batchCreateRes.isError, JSON.stringify(batchCreateRes.content)).not.toBe(true);
    expect(createdCalls[2]?.inputAttachments).toEqual(expectedInherited);
    expect(createdCalls[3]?.inputAttachments).toEqual(expectedInherited);

    const singleChatRes = await call('lody_session_chat', {
      operationId: 'op-auto-chat-1',
      sessionId: existingChildA,
      prompt: 'Forwarding user screenshot',
    });
    expect(singleChatRes.isError, JSON.stringify(singleChatRes.content)).not.toBe(true);
    expect(chatCalls[0]).toEqual({
      sessionId: existingChildA,
      attachments: expectedInherited,
    });

    const batchChatRes = await call('lody_session_chat', {
      operationId: 'op-auto-chat-batch',
      items: [
        { sessionId: existingChildA, prompt: 'Check screenshot A' },
        { sessionId: existingChildB, prompt: 'Check log B' },
      ],
    });
    expect(batchChatRes.isError, JSON.stringify(batchChatRes.content)).not.toBe(true);
    expect(chatCalls.slice(1)).toEqual([
      { sessionId: existingChildA, attachments: expectedInherited },
      { sessionId: existingChildB, attachments: expectedInherited },
    ]);

    const ordinarySessionId = 'ordinary-no-auto-attach' as SessionId;
    await manager.repo.upsertDocMeta(getSessionRoomId(ordinarySessionId), {
      id: ordinarySessionId,
      machineId,
      userId: ownerUserId,
      title: 'Ordinary Session',
      isArchived: false,
      createdAt: '2026-12-07T00:00:00.000Z',
    } as never);
    const ordinaryDoc = await manager.getOrCreateSessionDoc(ordinarySessionId);
    const ordinaryBackend = await createSessionBackend(ordinaryDoc);
    await ordinaryBackend.appendHistoryTurn({
      id: userTurnId,
      role: 'user',
      timestamp: '2026-12-07T00:00:01.000Z',
      items: [{ type: 'text', text: '普通会话的截图' }, userImage, userFile],
    });
    const ordinaryCreateRes = await call(
      'lody_session_create',
      {
        operationId: 'op-ordinary-create',
        prompt: 'Ordinary create without attachments',
        useCurrentSessionAsParent: false,
      },
      daemon,
      ordinarySessionId
    );
    expect(ordinaryCreateRes.isError, JSON.stringify(ordinaryCreateRes.content)).not.toBe(true);
    expect(createdCalls[4]?.inputAttachments).toBeUndefined();
  });

  it('scopes lody_catalog(action="bots") to the requester, hides shared sessionIds, and restricts lody_bot_request to owner Primary Bots', async () => {
    stubOwnerAccess('turn-bots-catalog');

    const primarySessionId = 'bot-primary-catalog-1' as SessionId;
    const releaseSessionId = 'bot-spec-release-1' as SessionId;
    const archivedSessionId = 'bot-spec-archived-1' as SessionId;
    const otherUserSessionId = 'bot-other-user-1' as SessionId;
    const primaryBotId = derivePrimaryBotId(workspaceId, ownerUserId);
    const colleaguePrimaryId = derivePrimaryBotId(workspaceId, 'user-b');

    const workspaceFlockHandle = await manager.repo.openFlockDoc(
      getWorkspaceFlockDocId(workspaceId)
    );
    await manager.repo.upsertDocMeta(getSessionRoomId(primarySessionId), {
      id: primarySessionId,
      machineId,
      userId: ownerUserId,
      title: 'Alice Bot',
      bot: { version: 1, botId: primaryBotId },
    } as never);
    for (const bot of [
      makeBot({
        id: primaryBotId,
        kind: 'primary',
        visibility: 'workspace',
        name: 'Alice Bot',
        activeSessionId: primarySessionId,
      }),
      makeBot({
        id: 'bot:specialist:synthetic-owner:rel' as BotId,
        visibility: 'workspace',
        name: 'Release Bot',
        description: 'Own version releases and changelogs',
        activeSessionId: releaseSessionId,
        createdAt: Date.parse('2026-12-02T00:00:00.000Z'),
      }),
      makeBot({
        id: 'bot:specialist:synthetic-owner:old' as BotId,
        name: 'Retired Bot',
        activeSessionId: archivedSessionId,
        isArchived: true,
        createdAt: Date.parse('2026-12-04T00:00:00.000Z'),
      }),
      makeBot({
        id: 'bot:specialist:user-b:1' as BotId,
        ownerUserId: 'user-b',
        visibility: 'workspace',
        name: 'Teammate Bot',
        activeSessionId: otherUserSessionId,
        createdAt: Date.parse('2026-12-05T00:00:00.000Z'),
      }),
      makeBot({
        id: colleaguePrimaryId,
        ownerUserId: 'user-b',
        kind: 'primary',
        visibility: 'workspace',
        name: 'Bob Bot',
        activeSessionId: 'sess-other-primary' as SessionId,
        createdAt: Date.parse('2026-12-06T00:00:00.000Z'),
      }),
    ]) {
      writeWorkspaceBotToFlock(workspaceFlockHandle.flock, bot);
    }

    const callBots = async (args: Record<string, unknown>) => {
      const res = await call(
        'lody_catalog',
        { action: 'bots', arguments: args },
        daemon,
        primarySessionId
      );
      expect(res.isError, JSON.stringify(res.content)).not.toBe(true);
      return parseToolJson(res);
    };

    const allParsed = await callBots({});
    expect(allParsed.total).toBe(2);
    expect(allParsed.items.map((item: { sessionId: string }) => item.sessionId)).toEqual([
      primarySessionId,
      releaseSessionId,
    ]);
    expect(allParsed.items[0]).toMatchObject({
      botId: primaryBotId,
      botKind: 'primary',
      isCurrent: true,
    });
    expect(allParsed.items[1]).toMatchObject({
      botId: 'bot:specialist:synthetic-owner:rel',
      botKind: 'specialist',
      name: 'Release Bot',
      visibility: 'workspace',
      isCurrent: false,
    });
    expect(
      (await callBots({ kind: 'specialist' })).items.map(
        (item: { sessionId: string }) => item.sessionId
      )
    ).toEqual([releaseSessionId]);

    const sharedParsed = await callBots({ scope: 'shared' });
    const sharedSpecialist = sharedParsed.items.find(
      (item: { botId: string }) => item.botId === 'bot:specialist:user-b:1'
    );
    const colleaguePrimary = sharedParsed.items.find(
      (item: { botId: string }) => item.botId === colleaguePrimaryId
    );
    expect(sharedSpecialist).toMatchObject({
      ownerUserId: 'user-b',
      isOwner: false,
      canDirectChat: true,
      requiresApproval: false,
    });
    expect(colleaguePrimary).toMatchObject({
      botKind: 'primary',
      ownerUserId: 'user-b',
      isOwner: false,
      canDirectChat: false,
      requiresApproval: true,
    });
    expect(sharedSpecialist.sessionId).toBe(otherUserSessionId);
    expect(colleaguePrimary.sessionId).toBeUndefined();

    // Single-row botId lookup returns full owner config for owner and exposes only shared thread sessionId (not private config) to teammates.
    const ownById = await callBots({ botId: 'bot:specialist:synthetic-owner:rel' });
    expect(ownById.total).toBe(1);
    expect(ownById.items[0]).toMatchObject({
      botId: 'bot:specialist:synthetic-owner:rel',
      isOwner: true,
      sessionId: releaseSessionId,
    });
    const sharedById = await callBots({ botId: 'bot:specialist:user-b:1' });
    expect(sharedById.total).toBe(1);
    expect(sharedById.items[0]).toMatchObject({
      botId: 'bot:specialist:user-b:1',
      isOwner: false,
      canDirectChat: true,
      sessionId: otherUserSessionId,
    });
    expect(sharedById.items[0].memory).toBeUndefined();
    expect(sharedById.items[0].mcpServerIds).toBeUndefined();

    const daemonWithNames: DaemonWorkspace = {
      ...daemon,
      resolveUserDisplayName: async (userId) =>
        userId === ownerUserId ? 'Alice' : userId === 'user-b' ? 'Bob' : undefined,
    };

    const sendReqRes = await call(
      'lody_bot_request',
      {
        action: 'send',
        targetBotId: colleaguePrimaryId,
        prompt: 'Can you confirm the release date?',
      },
      daemonWithNames,
      primarySessionId
    );
    expect(sendReqRes.isError, JSON.stringify(sendReqRes.content)).not.toBe(true);
    const sendReqParsed = parseToolJson(sendReqRes);
    expect(sendReqParsed).toMatchObject({
      ok: true,
      status: 'pending',
      targetBotId: colleaguePrimaryId,
      toOwnerUserId: 'user-b',
      toOwnerName: 'Bob',
    });
    const requestsFlockHandle = await daemon.manager.repo.openFlockDoc(
      getBotRequestsFlockDocId(workspaceId)
    );
    expect(
      readBotRequestsForBotFromFlock(requestsFlockHandle.flock, colleaguePrimaryId)[
        sendReqParsed.requestId
      ]?.wakeOnSettle
    ).toBe(true);

    const statusReqRes = await call(
      'lody_bot_request',
      { action: 'status', requestId: sendReqParsed.requestId },
      daemonWithNames,
      primarySessionId
    );
    expect(statusReqRes.isError).not.toBe(true);
    expect(parseToolJson(statusReqRes).request).toMatchObject({
      requestId: sendReqParsed.requestId,
      status: 'pending',
      fromUserName: 'Alice',
      toOwnerName: 'Bob',
      prompt: 'Can you confirm the release date?',
    });

    const ordinarySessionId = 'sess-ordinary-interactive' as SessionId;
    const triggerSessionId = 'sess-trigger-bg' as SessionId;
    await manager.repo.upsertDocMeta(getSessionRoomId(ordinarySessionId), {
      id: ordinarySessionId,
      machineId,
      userId: ownerUserId,
      status: { type: 'idle' },
      isArchived: false,
      createdAt: '2026-12-06T00:00:00.000Z',
    });
    await manager.repo.upsertDocMeta(getSessionRoomId(triggerSessionId), {
      id: triggerSessionId,
      machineId,
      userId: ownerUserId,
      status: { type: 'idle' },
      isArchived: false,
      createdAt: '2026-12-06T00:00:00.000Z',
      bot: { version: 1, contextKind: 'trigger', contextKey: 'trigger:t1' },
    });
    await expect(
      call(
        'lody_bot_request',
        { action: 'send', targetBotId: colleaguePrimaryId, prompt: 'From ordinary session' },
        daemonWithNames,
        ordinarySessionId
      )
    ).rejects.toThrow('Tool "lody_bot_request" is not permitted in this session context (none)');
    await expect(
      call(
        'lody_bot_request',
        { action: 'send', targetBotId: colleaguePrimaryId, prompt: 'From trigger context' },
        daemonWithNames,
        triggerSessionId
      )
    ).rejects.toThrow('Tool "lody_bot_request" is not permitted in this session context (trigger)');
  });

  describe('Lody Memory MCP tools', () => {
    const ALL_MEMORY_TOOLS = [
      MEMORY_LIST_TOOL_NAME,
      MEMORY_READ_TOOL_NAME,
      MEMORY_SEARCH_TOOL_NAME,
      MEMORY_WRITE_TOOL_NAME,
      MEMORY_MOVE_TOOL_NAME,
      MEMORY_DELETE_TOOL_NAME,
    ] as const;

    const listToolsWithOptions = async (options?: Parameters<typeof buildLodyMcpServer>[0]) => {
      const server = buildLodyMcpServer(options);
      const client = new Client({ name: 'mcp-memory-test', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        return (await client.listTools()).tools;
      } finally {
        await client.close();
        await server.close();
      }
    };

    const READ_ONLY_MEMORY_TOOLS = [
      MEMORY_LIST_TOOL_NAME,
      MEMORY_READ_TOOL_NAME,
      MEMORY_SEARCH_TOOL_NAME,
    ] as const;
    const WRITE_MEMORY_TOOLS = [
      MEMORY_WRITE_TOOL_NAME,
      MEMORY_MOVE_TOOL_NAME,
      MEMORY_DELETE_TOOL_NAME,
    ] as const;
    const seedBotMemorySession = async (
      targetSessionId: SessionId,
      botMemory?: { providerId: string; memoryId: string }
    ) => {
      const botId = `bot:specialist:${ownerUserId}:${targetSessionId}` as BotId;
      const flockHandle = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      writeWorkspaceBotToFlock(
        flockHandle.flock,
        makeBot({
          id: botId,
          ownerUserId,
          visibility: 'workspace',
          name: 'Memory Test Bot',
          activeSessionId: targetSessionId,
          ...(botMemory ? { memory: botMemory } : {}),
        })
      );
      await manager.repo.upsertDocMeta(getSessionRoomId(targetSessionId), {
        id: targetSessionId,
        machineId,
        userId: ownerUserId,
        status: { type: 'idle' },
        isArchived: false,
        createdAt: '2026-12-06T00:00:00.000Z',
        bot: { version: 1, botId },
      });
    };
    const createMemoryRepoService = () =>
      new MemoryRepoService({
        repo: manager.repo,
        workspaceId,
        machineId,
        userId: ownerUserId,
        cloudMemory: null,
        logger,
      });

    const withMemoryDaemon = (
      memoryRepos: MemoryRepoService,
      requesterUserId: string,
      binding?: { providerId: string; memoryId: string }
    ): DaemonWorkspace => ({
      ...daemon,
      memoryRepos,
      readSessionMemoryBinding: () => binding,
      readInvocation: (id) => ({
        type: 'session/active-invocation-context',
        active: true,
        sessionId: id,
        requesterUserId,
        sourceTurnId: 'synthetic-memory-turn',
        inputConfig: { cliType: 'custom', agentType: 'claude' },
      }),
    });

    it('exposes all 6 lody_memory_* tools to Bot sessions, read-only subset to collab_request, and none to ordinary sessions', async () => {
      const enabledTools = await listToolsWithOptions({
        botTools: 'owner_primary',
        memoryTools: true,
      });
      const enabledNames = enabledTools.map((tool) => tool.name);
      for (const name of ALL_MEMORY_TOOLS) {
        expect(enabledNames).toContain(name);
        const tool = enabledTools.find((entry) => entry.name === name);
        const properties = (tool?.inputSchema.properties ?? {}) as Record<string, unknown>;
        expect(properties).not.toHaveProperty('memory');
        expect(properties).not.toHaveProperty('repo');
        expect(properties).not.toHaveProperty('memoryId');
      }
      for (const name of READ_ONLY_MEMORY_TOOLS) {
        expect(enabledTools.find((entry) => entry.name === name)?.annotations?.readOnlyHint).toBe(
          true
        );
      }

      const disabledNames = (
        await listToolsWithOptions({ botTools: 'owner_primary', memoryTools: false })
      ).map((tool) => tool.name);
      const ordinaryNames = (
        await listToolsWithOptions({ botTools: 'none', memoryTools: true })
      ).map((tool) => tool.name);
      const collabNames = (
        await listToolsWithOptions({ botTools: 'collab_request', memoryTools: true })
      ).map((tool) => tool.name);
      for (const name of ALL_MEMORY_TOOLS) {
        expect(disabledNames).not.toContain(name);
        expect(ordinaryNames).not.toContain(name);
      }
      for (const name of READ_ONLY_MEMORY_TOOLS) {
        expect(collabNames).toContain(name);
      }
      for (const name of WRITE_MEMORY_TOOLS) {
        expect(collabNames).not.toContain(name);
      }
      expect(collabNames.sort()).toEqual([
        'lody_catalog',
        'lody_help',
        'lody_memory_list',
        'lody_memory_read',
        'lody_memory_search',
        'lody_session_history',
        'lody_session_list',
        'lody_session_status_many',
        'lody_today',
      ]);
    });

    it('mentions Lody Memory in server instructions for Bot sessions only (read-only for collab_request)', async () => {
      const readInstructions = async (options?: Parameters<typeof buildLodyMcpServer>[0]) => {
        const server = buildLodyMcpServer(options);
        const client = new Client({ name: 'mcp-memory-instructions-test', version: '1' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        try {
          await server.connect(serverTransport);
          await client.connect(clientTransport);
          return client.getInstructions() ?? '';
        } finally {
          await client.close();
          await server.close();
        }
      };

      const defaultInstructions = await readInstructions();
      const ordinaryInstructions = await readInstructions({ memoryTools: true });
      const enabledInstructions = await readInstructions({
        botTools: 'owner_primary',
        memoryTools: true,
      });
      const disabledInstructions = await readInstructions({
        botTools: 'owner_primary',
        memoryTools: false,
      });
      const collabInstructions = await readInstructions({
        botTools: 'collab_request',
        memoryTools: true,
      });

      expect(enabledInstructions).toContain('Read, search, and update');
      expect(collabInstructions).toContain('Read and search');
      expect(collabInstructions).not.toContain('and update');
      expect(defaultInstructions).not.toContain('Lody Memory');
      expect(ordinaryInstructions).toBe(defaultInstructions);
      expect(disabledInstructions).toBe(defaultInstructions);
    });

    it('allows read-only lody_memory_* and rejects writes in collab_request, and rejects ordinary sessions', async () => {
      const memoryRepos = createMemoryRepoService();
      const created = await memoryRepos.handleRpc(
        {
          action: 'createRepo',
          workspaceId,
          id: 'collab-check',
          name: 'Collab Check',
          visibility: 'workspace',
          storageKind: 'local',
        },
        ownerUserId
      );
      expect(created.ok).toBe(true);

      const collabSessionId = 'sess-memory-collab' as SessionId;
      await manager.repo.upsertDocMeta(getSessionRoomId(collabSessionId), {
        id: collabSessionId,
        machineId,
        userId: ownerUserId,
        status: { type: 'idle' },
        isArchived: false,
        createdAt: '2026-12-06T00:00:00.000Z',
        bot: { version: 1, contextKind: 'collab_request', contextKey: 'collab:memory-1' },
      });
      const boundDaemon = withMemoryDaemon(memoryRepos, ownerUserId, {
        providerId: 'lody-memory',
        memoryId: 'collab-check',
      });

      await expect(call(MEMORY_READ_TOOL_NAME, { path: 'MEMORY.md' }, boundDaemon)).rejects.toThrow(
        'Tool "lody_memory_read" is not permitted in this session context (none)'
      );

      const collabRead = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'MEMORY.md' },
        boundDaemon,
        collabSessionId
      );
      expect(collabRead.isError).not.toBe(true);
      await expect(
        call(
          MEMORY_WRITE_TOOL_NAME,
          { path: 'notes.md', content: 'blocked', expectedRevision: 0 },
          boundDaemon,
          collabSessionId
        )
      ).rejects.toThrow(
        'Tool "lody_memory_write" is not permitted in an isolated collaboration request context'
      );
      await expect(
        call(
          MEMORY_MOVE_TOOL_NAME,
          { fromPath: 'MEMORY.md', toPath: 'other.md', expectedRevision: 1 },
          boundDaemon,
          collabSessionId
        )
      ).rejects.toThrow(
        'Tool "lody_memory_move" is not permitted in an isolated collaboration request context'
      );
      await expect(
        call(
          MEMORY_DELETE_TOOL_NAME,
          { path: 'notes.md', expectedRevision: 1 },
          boundDaemon,
          collabSessionId
        )
      ).rejects.toThrow(
        'Tool "lody_memory_delete" is not permitted in an isolated collaboration request context'
      );
    });

    it('returns an error when no Lody Memory repository is bound to the session', async () => {
      const botSessionId = 'sess-memory-unbound' as SessionId;
      await seedBotMemorySession(botSessionId);
      const memoryRepos = createMemoryRepoService();
      const unbound = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'MEMORY.md' },
        withMemoryDaemon(memoryRepos, ownerUserId, undefined),
        botSessionId
      );
      expect(unbound.isError).toBe(true);
      expect(parseToolJson(unbound)).toMatchObject({
        ok: false,
        error: {
          code: 'not_found',
          message: 'No Lody Memory repository is bound to this session',
        },
      });

      const external = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'MEMORY.md' },
        withMemoryDaemon(memoryRepos, ownerUserId, {
          providerId: 'nowledge-mem',
          memoryId: 'external-id',
        }),
        botSessionId
      );
      expect(external.isError).toBe(true);
      expect(parseToolJson(external)).toMatchObject({
        ok: false,
        error: {
          code: 'not_found',
          message: 'No Lody Memory repository is bound to this session',
        },
      });
    });

    it('executes full CRUD and enforces private vs workspace visibility against a real MemoryRepoService', async () => {
      const botSessionId = 'sess-memory-crud' as SessionId;
      await seedBotMemorySession(botSessionId);
      const memoryRepos = createMemoryRepoService();
      const privateCreated = await memoryRepos.handleRpc(
        {
          action: 'createRepo',
          workspaceId,
          id: 'owner-private',
          name: 'Owner Private',
          visibility: 'private',
          storageKind: 'local',
        },
        ownerUserId
      );
      expect(privateCreated.ok).toBe(true);

      const privateBinding = { providerId: 'lody-memory', memoryId: 'owner-private' };
      const ownerDaemon = withMemoryDaemon(memoryRepos, ownerUserId, privateBinding);

      const writeRes = await call(
        MEMORY_WRITE_TOOL_NAME,
        { path: 'notes/plan.md', content: 'Lody memory alpha token', expectedRevision: 0 },
        ownerDaemon,
        botSessionId
      );
      expect(writeRes.isError).not.toBe(true);
      expect(parseToolJson(writeRes)).toMatchObject({
        memoryId: 'owner-private',
        result: { path: 'notes/plan.md', changed: true },
      });

      const readRes = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'notes/plan.md' },
        ownerDaemon,
        botSessionId
      );
      expect(readRes.isError).not.toBe(true);
      expect(parseToolJson(readRes)).toMatchObject({
        memoryId: 'owner-private',
        file: { path: 'notes/plan.md', content: 'Lody memory alpha token' },
      });

      const searchRes = await call(
        MEMORY_SEARCH_TOOL_NAME,
        { query: 'alpha token', prefix: 'notes', limit: 10 },
        ownerDaemon,
        botSessionId
      );
      expect(searchRes.isError).not.toBe(true);
      expect(parseToolJson(searchRes)).toMatchObject({
        memoryId: 'owner-private',
        hits: expect.arrayContaining([expect.objectContaining({ path: 'notes/plan.md' })]),
      });

      const listRes = await call(
        MEMORY_LIST_TOOL_NAME,
        { prefix: 'notes' },
        ownerDaemon,
        botSessionId
      );
      expect(listRes.isError).not.toBe(true);
      expect(parseToolJson(listRes)).toMatchObject({
        memoryId: 'owner-private',
        entries: expect.arrayContaining([expect.objectContaining({ path: 'notes/plan.md' })]),
      });

      const memberPrivateDaemon = withMemoryDaemon(memoryRepos, 'synthetic-member', privateBinding);
      const memberPrivateRead = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'notes/plan.md' },
        memberPrivateDaemon,
        botSessionId
      );
      expect(memberPrivateRead.isError).toBe(true);
      expect(parseToolJson(memberPrivateRead)).toMatchObject({
        ok: false,
        error: { code: 'access_denied' },
      });

      const memberPrivateWrite = await call(
        MEMORY_WRITE_TOOL_NAME,
        { path: 'notes/denied.md', content: 'nope', expectedRevision: 0 },
        memberPrivateDaemon,
        botSessionId
      );
      expect(memberPrivateWrite.isError).toBe(true);
      expect(parseToolJson(memberPrivateWrite)).toMatchObject({
        ok: false,
        error: { code: 'access_denied' },
      });

      const moveRes = await call(
        MEMORY_MOVE_TOOL_NAME,
        {
          fromPath: 'notes/plan.md',
          toPath: 'notes/archive.md',
          expectedRevision: parseToolJson(readRes).file.revision,
        },
        ownerDaemon,
        botSessionId
      );
      expect(moveRes.isError).not.toBe(true);
      expect(parseToolJson(moveRes)).toMatchObject({
        memoryId: 'owner-private',
        result: { path: 'notes/archive.md' },
      });

      const deleteRes = await call(
        MEMORY_DELETE_TOOL_NAME,
        { path: 'notes/archive.md', expectedRevision: parseToolJson(moveRes).result.revision },
        ownerDaemon,
        botSessionId
      );
      expect(deleteRes.isError).not.toBe(true);
      expect(parseToolJson(deleteRes)).toEqual({
        memoryId: 'owner-private',
        deleted: true,
      });

      const afterDelete = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'notes/archive.md' },
        ownerDaemon,
        botSessionId
      );
      expect(afterDelete.isError).toBe(true);
      expect(parseToolJson(afterDelete)).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });

      const sharedCreated = await memoryRepos.handleRpc(
        {
          action: 'createRepo',
          workspaceId,
          id: 'team-shared',
          name: 'Team Shared',
          visibility: 'workspace',
          storageKind: 'local',
        },
        ownerUserId
      );
      expect(sharedCreated.ok).toBe(true);

      const memberSharedDaemon = withMemoryDaemon(memoryRepos, 'synthetic-member', {
        providerId: 'lody-memory',
        memoryId: 'team-shared',
      });
      const sharedWrite = await call(
        MEMORY_WRITE_TOOL_NAME,
        { path: 'shared.md', content: 'team note', expectedRevision: 0 },
        memberSharedDaemon,
        botSessionId
      );
      expect(sharedWrite.isError).not.toBe(true);
      const sharedRead = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'shared.md' },
        memberSharedDaemon,
        botSessionId
      );
      expect(sharedRead.isError).not.toBe(true);
      expect(parseToolJson(sharedRead)).toMatchObject({
        memoryId: 'team-shared',
        file: { path: 'shared.md', content: 'team note' },
      });
    });

    it('rejects blind and stale Bot edits without losing a concurrent memory update', async () => {
      const session = 'sess-memory-revisions' as SessionId;
      await seedBotMemorySession(session);
      const repos = createMemoryRepoService();
      const memoryId = 'shared-notes';
      const created = await repos.handleRpc(
        {
          action: 'createRepo',
          workspaceId,
          id: memoryId,
          name: 'Notes',
          visibility: 'workspace',
          storageKind: 'local',
        },
        ownerUserId
      );
      expect(created.ok).toBe(true);
      const bound = withMemoryDaemon(repos, ownerUserId, { providerId: 'lody-memory', memoryId });
      const invoke = (tool: string, args: Record<string, unknown>) =>
        call(tool, args, bound, session);
      const path = 'goal.md';
      const initial = await invoke(MEMORY_WRITE_TOOL_NAME, {
        path,
        content: 'Open PR',
        expectedRevision: 0,
      });
      const revision = parseToolJson(initial).result.revision;
      const current = await repos.writeFile(
        memoryId,
        'synthetic-member',
        path,
        'Open PR, do not merge',
        { expectedRevision: revision }
      );
      const move = { fromPath: path, toPath: 'other.md' };
      const write = { path, content: 'Stale text' };
      for (const [tool, args] of [
        [MEMORY_WRITE_TOOL_NAME, write],
        [MEMORY_MOVE_TOOL_NAME, move],
        [MEMORY_DELETE_TOOL_NAME, { path }],
      ] as const) {
        await expect(invoke(tool, args)).rejects.toThrow('expectedRevision');
        await expect(invoke(tool, { ...args, expectedRevision: -1 })).rejects.toThrow(
          'expectedRevision'
        );
        const stale = await invoke(tool, { ...args, expectedRevision: revision });
        expect(parseToolJson(stale)).toMatchObject({
          ok: false,
          error: { code: 'conflict', currentRevision: current.revision },
        });
      }
      await expect(invoke(MEMORY_MOVE_TOOL_NAME, { ...move, expectedRevision: 0 })).rejects.toThrow(
        'expectedRevision'
      );
      await expect(invoke(MEMORY_DELETE_TOOL_NAME, { path, expectedRevision: 0 })).rejects.toThrow(
        'expectedRevision'
      );
      await expect(
        invoke(MEMORY_WRITE_TOOL_NAME, { ...write, mode: 'create', expectedRevision: 0 })
      ).rejects.toThrow('mode');
      const collision = await invoke(MEMORY_WRITE_TOOL_NAME, { ...write, expectedRevision: 0 });
      expect(parseToolJson(collision)).toMatchObject({
        ok: false,
        error: { code: 'conflict', currentRevision: current.revision },
      });
      await invoke(MEMORY_WRITE_TOOL_NAME, {
        path: move.toPath,
        content: 'Keep me',
        expectedRevision: 0,
      });
      const rename = { ...move, expectedRevision: current.revision };
      await expect(invoke(MEMORY_MOVE_TOOL_NAME, { ...rename, overwrite: true })).rejects.toThrow(
        'overwrite'
      );
      expect(parseToolJson(await invoke(MEMORY_MOVE_TOOL_NAME, rename))).toMatchObject({
        ok: false,
        error: { code: 'already_exists' },
      });
      expect((await repos.readFile(memoryId, ownerUserId, move.toPath)).content).toBe('Keep me');
      const latest = parseToolJson(await invoke(MEMORY_READ_TOOL_NAME, { path })).file;
      expect(latest.content).toBe('Open PR, do not merge');
      await invoke(MEMORY_WRITE_TOOL_NAME, {
        path,
        mode: 'append',
        content: ' until approved',
        expectedRevision: latest.revision,
      });
      expect((await repos.readFile(memoryId, ownerUserId, path)).content).toBe(
        'Open PR, do not merge until approved'
      );
    });

    it('falls back to verifiedBot.memory when the live session binding is unset, including read-only collab_request', async () => {
      const memoryRepos = createMemoryRepoService();
      const created = await memoryRepos.handleRpc(
        {
          action: 'createRepo',
          workspaceId,
          id: 'bot-fallback-mem',
          name: 'Bot Fallback Memory',
          visibility: 'private',
          storageKind: 'local',
        },
        ownerUserId
      );
      expect(created.ok).toBe(true);
      await memoryRepos.writeFile('bot-fallback-mem', ownerUserId, 'notes.md', 'bot default note');

      const botId = derivePrimaryBotId(workspaceId, ownerUserId);
      const botSessionId = 'sess-bot-memory-fallback' as SessionId;
      const flockHandle = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      writeWorkspaceBotToFlock(flockHandle.flock, {
        v: WORKSPACE_BOT_VERSION,
        id: botId,
        kind: 'primary',
        ownerUserId,
        visibility: 'workspace',
        name: 'Primary Bot',
        machineId,
        activeSessionId: botSessionId,
        memory: { providerId: 'lody-memory', memoryId: 'bot-fallback-mem' },
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
      });
      await manager.repo.upsertDocMeta(getSessionRoomId(botSessionId), {
        id: botSessionId,
        machineId,
        userId: ownerUserId,
        status: { type: 'idle' },
        isArchived: false,
        createdAt: '2026-12-06T00:00:00.000Z',
        bot: { version: 1, botId },
      });

      const readResult = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'notes.md' },
        withMemoryDaemon(memoryRepos, ownerUserId, undefined),
        botSessionId
      );
      expect(readResult.isError).not.toBe(true);
      expect(parseToolJson(readResult)).toMatchObject({
        memoryId: 'bot-fallback-mem',
        file: { path: 'notes.md', content: 'bot default note' },
      });

      const collabSessionId = 'sess-bot-memory-fallback-collab' as SessionId;
      await manager.repo.upsertDocMeta(getSessionRoomId(collabSessionId), {
        id: collabSessionId,
        machineId,
        userId: ownerUserId,
        status: { type: 'idle' },
        isArchived: false,
        createdAt: '2026-12-06T00:00:00.000Z',
        bot: { version: 1, botId, contextKind: 'collab_request', contextKey: 'collab:fallback-1' },
      });
      const collabFallbackRead = await call(
        MEMORY_READ_TOOL_NAME,
        { path: 'notes.md' },
        withMemoryDaemon(memoryRepos, ownerUserId, undefined),
        collabSessionId
      );
      expect(collabFallbackRead.isError).not.toBe(true);
      expect(parseToolJson(collabFallbackRead)).toMatchObject({
        memoryId: 'bot-fallback-mem',
        file: { path: 'notes.md', content: 'bot default note' },
      });
    });
  });
});
