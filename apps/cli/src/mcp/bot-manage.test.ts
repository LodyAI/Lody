import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_BOT_VERSION,
  derivePrimaryBotId,
  getMachineFlockDocId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  readWorkspaceBotFromFlock,
  writeAgentConfigToFlock,
  writeWorkspaceBotToFlock,
  type AgentConfigId,
  type AgentConfigMeta,
  type BotId,
  type MachineId,
  type McpServerId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import {
  archiveSpecialistBot,
  createSpecialistBot,
  resetSpecialistBot,
  updateSpecialistBot,
} from '@/bot/bot-lifecycle';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import { LoroDocumentManager } from '@/lib/loro/doc';
import {
  createLocalSessionCommandEnvironment,
  runWithSessionCommandEnvironment,
  type DaemonWorkspace,
} from '@/lib/session-command-environment';
import { MemoryRepoService } from '@/memory';
import { loadEnv } from '@/utils/const';
import type { Logger } from '@/utils/logger';
import { bindTestPresenceApplication } from '../../tests/presence-application-fixture';
import { BotManageToolInputSchema } from './bot-manage';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  success: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

describe('BotManageToolInputSchema', () => {
  it('enforces cross-field action constraints and runConfig option key allowlist', () => {
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'create',
        name: 'Discord Ops',
        instructions: 'Handle Discord questions.',
        runConfig: { modelId: 'gpt-5', configOptionValues: { thought_level: 'high' } },
      }).success
    ).toBe(true);

    // Disallowed runConfig option keys (permission / secret controls)
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'create',
        name: 'Bad Options',
        runConfig: { configOptionValues: { mode: 'bypassPermissions' } },
      }).success
    ).toBe(false);
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'create',
        name: 'Empty RunConfig',
        runConfig: {},
      }).success
    ).toBe(false);

    // Conflicting create fields and null values
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'create',
        name: 'Both Soul And Instructions',
        soul: '# Custom',
        instructions: 'Also instructions',
      }).success
    ).toBe(false);
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'create',
        name: 'Storage And Memory',
        storageKind: 'local',
        memoryId: 'mem-1',
      }).success
    ).toBe(false);
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'create',
        name: 'Null Clear On Create',
        runConfig: null,
      }).success
    ).toBe(false);

    // Update constraints
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'update',
        botId: 'bot:specialist:u1:1',
        soul: '# Soul',
        memoryId: null,
      }).success
    ).toBe(false);
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'update',
        botId: 'bot:specialist:u1:1',
      }).success
    ).toBe(false);
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'update',
        botId: 'bot:specialist:u1:1',
        machineId: 'm1',
      }).success
    ).toBe(false);

    // Reset and archive forbid payload fields
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'reset',
        botId: 'bot:specialist:u1:1',
        name: 'Renamed',
      }).success
    ).toBe(false);
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'archive',
        botId: 'bot:specialist:u1:1',
        visibility: 'private',
      }).success
    ).toBe(false);
    expect(
      BotManageToolInputSchema.safeParse({
        action: 'archive',
        botId: 'bot:specialist:u1:1',
      }).success
    ).toBe(true);
  });
});

describe('Specialist Bot lifecycle', () => {
  const workspaceId = 'ws-bot-lifecycle' as WorkspaceId;
  const machineId = 'machine-bot-lifecycle' as MachineId;
  const ownerUserId = 'user-owner';
  const primaryBotId = derivePrimaryBotId(workspaceId, ownerUserId);
  const primarySessionId = 'sess-primary-caller' as SessionId;
  const sorbetConfig: AgentConfigMeta = {
    id: 'agent-sorbet' as AgentConfigId,
    machineId,
    name: 'Lody Agent',
    description: '',
    cliType: 'builtin',
    agentType: 'sorbet',
    env: {},
  };
  const retiredClaudeConfig: AgentConfigMeta = {
    id: 'agent-claude' as AgentConfigId,
    machineId,
    name: 'Claude Code',
    description: '',
    cliType: 'builtin',
    agentType: 'claude',
    env: {},
  };

  let tempDir: string;
  let originalEnv: NodeJS.ProcessEnv;
  let presenceApplication: ReturnType<typeof bindTestPresenceApplication>;
  let manager: LoroDocumentManager;
  let memoryRepos: MemoryRepoService;
  let daemon: DaemonWorkspace;

  beforeEach(async () => {
    originalEnv = { ...process.env };
    presenceApplication = bindTestPresenceApplication(createSilentLogger());
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-bot-lifecycle-'));
    process.env.LODY_DATA_DIR = path.join(tempDir, '.lody');
    delete process.env.LODY_NATIVE_WORKSPACE_META;
    loadEnv();
    manager = await LoroDocumentManager.create(workspaceId, ownerUserId, createSilentLogger(), {
      keepWorkspaceCatalogJoined: true,
    });
    memoryRepos = new MemoryRepoService({
      repo: manager.repo,
      workspaceId,
      machineId,
      userId: ownerUserId,
      cloudMemory: null,
      logger: createSilentLogger(),
    });
    const machineFlock = await manager.repo.openFlockDoc(
      getMachineFlockDocId(workspaceId, machineId)
    );
    writeAgentConfigToFlock(machineFlock.flock, sorbetConfig);
    writeAgentConfigToFlock(machineFlock.flock, retiredClaudeConfig);

    const workspaceFlock = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    writeWorkspaceBotToFlock(workspaceFlock.flock, {
      v: WORKSPACE_BOT_VERSION,
      id: primaryBotId,
      kind: 'primary',
      ownerUserId,
      visibility: 'workspace',
      name: 'Zelda',
      machineId,
      agentConfigId: sorbetConfig.id,
      activeSessionId: primarySessionId,
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
    });

    daemon = {
      workspaceId,
      userId: ownerUserId,
      machineId,
      manager,
      memoryRepos,
      readInvocation: () => ({
        type: 'session/active-invocation-context',
        active: true,
        sessionId: primarySessionId,
        requesterUserId: ownerUserId,
      }),
    };
  });

  afterEach(async () => {
    await manager?.cleanUp({ fast: true });
    await presenceApplication?.closeLegacy();
    process.env = originalEnv;
    loadEnv();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const withLocalEnv = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithSessionCommandEnvironment(
      createLocalSessionCommandEnvironment({
        workspaceId,
        machineId,
        manager,
        userId: ownerUserId,
      }),
      fn
    );

  it('creates and updates Specialist Bots with SOUL.md persistence and title sync', async () => {
    await withLocalEnv(async () => {
      const { bot: created } = await createSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        name: 'Discord Ops',
        description: 'Dedicated Discord specialist',
        instructions: 'Answer Discord questions concisely.',
        visibility: 'private',
        machineId,
        agentConfig: sorbetConfig,
        mcpServerIds: ['mcp-linear' as McpServerId],
        skillNames: ['discord-triage', 'discord-triage'],
        runConfig: { modelId: 'gpt-5', configOptionValues: { thought_level: 'high' } },
      });

      expect(created.kind).toBe('specialist');
      expect(created.id.startsWith(`bot:specialist:${ownerUserId}:`)).toBe(true);
      expect(created.skillNames).toEqual(['discord-triage']);
      expect(created.memory?.providerId).toBe('lody-memory');
      const memoryId = created.memory!.memoryId;

      const initialSoul = await memoryRepos.readFile(memoryId, ownerUserId, 'SOUL.md');
      expect(initialSoul.content).toContain('# Discord Ops');
      expect(initialSoul.content).toContain('Answer Discord questions concisely.');

      const createdMeta = (await manager.repo.getDocMeta(getSessionRoomId(created.activeSessionId)))
        ?.meta as SessionMeta | undefined;
      expect(createdMeta).toMatchObject({
        id: created.activeSessionId,
        title: 'Discord Ops',
        cliType: 'builtin',
        agentType: 'sorbet',
        agentConfigId: sorbetConfig.id,
        isArchived: false,
        bot: { version: 1, botId: created.id },
      });

      const { bot: updated, soulUpdated } = await updateSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        botId: created.id,
        name: 'Discord Concierge',
        description: '',
        visibility: 'workspace',
        soul: '# Discord Concierge\n\nCustom soul.\n',
        mcpServerIds: [],
        skillNames: null,
        runConfig: null,
      });

      expect(soulUpdated).toBe(true);
      expect(updated).toMatchObject({
        id: created.id,
        name: 'Discord Concierge',
        visibility: 'workspace',
        mcpServerIds: [],
        revision: 2,
      });
      expect(updated.description).toBeUndefined();
      expect(updated.skillNames).toBeUndefined();
      expect(updated.runConfig).toBeUndefined();

      const updatedSoul = await memoryRepos.readFile(memoryId, ownerUserId, 'SOUL.md');
      expect(updatedSoul.content).toBe('# Discord Concierge\n\nCustom soul.\n');
      const updatedMeta = (await manager.repo.getDocMeta(getSessionRoomId(created.activeSessionId)))
        ?.meta as SessionMeta | undefined;
      expect(updatedMeta?.title).toBe('Discord Concierge');

      // Unbinding memory then setting soul auto-provisions a fresh Lody Memory repo.
      await updateSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        botId: created.id,
        memoryId: null,
      });
      const reprovisioned = await updateSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        botId: created.id,
        soul: '# Fresh Provisioned Soul\n',
      });
      expect(reprovisioned.soulUpdated).toBe(true);
      expect(reprovisioned.bot.memory?.providerId).toBe('lody-memory');
      expect(
        (await memoryRepos.readFile(reprovisioned.bot.memory!.memoryId, ownerUserId, 'SOUL.md'))
          .content
      ).toBe('# Fresh Provisioned Soul\n');

      // Writing soul fails closed when the Bot is bound to an external non-Lody memory provider.
      const workspaceFlock = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      writeWorkspaceBotToFlock(workspaceFlock.flock, {
        ...reprovisioned.bot,
        memory: { providerId: 'external-provider', memoryId: 'ext-mem-1' },
        revision: reprovisioned.bot.revision + 1,
      });
      await expect(
        updateSpecialistBot({
          daemon,
          workspaceId,
          requesterUserId: ownerUserId,
          botId: created.id,
          soul: '# Should fail on external memory',
        })
      ).rejects.toThrow(/external non-Lody memory provider/);
    });
  });

  it('rotates sessions cleanly on reset (dropping retired non-Sorbet agentConfigId) and enforces archive/security boundaries', async () => {
    await withLocalEnv(async () => {
      const { bot: created } = await createSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        name: 'Triage Bot',
        visibility: 'private',
        machineId,
        agentConfig: sorbetConfig,
      });

      // Simulate a legacy row carrying a retired non-Sorbet agentConfigId: reset must re-resolve to Sorbet.
      const workspaceFlock = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      writeWorkspaceBotToFlock(workspaceFlock.flock, {
        ...created,
        agentConfigId: retiredClaudeConfig.id,
        revision: created.revision + 1,
      });

      // Self-reset and Primary Bot mutations are rejected.
      await expect(
        resetSpecialistBot({
          daemon,
          workspaceId,
          requesterUserId: ownerUserId,
          callerSessionId: created.activeSessionId,
          botId: created.id,
        })
      ).rejects.toThrow(/currently active Bot/);
      await expect(
        archiveSpecialistBot({
          daemon,
          workspaceId,
          requesterUserId: ownerUserId,
          callerSessionId: primarySessionId,
          botId: primaryBotId,
        })
      ).rejects.toThrow(/Only Specialist Bots/);
      await expect(
        updateSpecialistBot({
          daemon,
          workspaceId,
          requesterUserId: 'other-user',
          botId: created.id,
          name: 'Hijacked',
        })
      ).rejects.toThrow(/not found or not managed/);

      const reset = await resetSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        callerSessionId: primarySessionId,
        botId: created.id,
      });
      expect(reset.previousSessionId).toBe(created.activeSessionId);
      expect(reset.sessionId).not.toBe(created.activeSessionId);
      expect(reset.bot.agentConfigId).toBe(sorbetConfig.id);
      const oldMeta = (await manager.repo.getDocMeta(getSessionRoomId(created.activeSessionId)))
        ?.meta as SessionMeta | undefined;
      expect(oldMeta?.isArchived).toBe(true);
      const newMeta = (await manager.repo.getDocMeta(getSessionRoomId(reset.sessionId)))?.meta as
        | SessionMeta
        | undefined;
      expect(newMeta?.lastReadAt).toBeGreaterThan(0);
      expect(newMeta?.agentConfigId).toBe(sorbetConfig.id);

      // Self-archive rejected; archive from Primary Bot succeeds and is idempotent.
      await expect(
        archiveSpecialistBot({
          daemon,
          workspaceId,
          requesterUserId: ownerUserId,
          callerSessionId: reset.sessionId,
          botId: created.id,
        })
      ).rejects.toThrow(/currently active Bot/);

      const archived = await archiveSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        callerSessionId: primarySessionId,
        botId: created.id,
      });
      expect(archived).toMatchObject({
        botId: created.id,
        alreadyArchived: false,
        archivedSessionId: reset.sessionId,
      });
      expect(readWorkspaceBotFromFlock(workspaceFlock.flock, created.id)?.isArchived).toBe(true);
      expect(
        ((await manager.repo.getDocMeta(getSessionRoomId(reset.sessionId)))?.meta as SessionMeta)
          ?.isArchived
      ).toBe(true);

      const archivedAgain = await archiveSpecialistBot({
        daemon,
        workspaceId,
        requesterUserId: ownerUserId,
        callerSessionId: primarySessionId,
        botId: created.id,
      });
      expect(archivedAgain).toEqual({ botId: created.id, alreadyArchived: true });
    });
  });

  it('rolls back orphan session doc if Workspace Flock write fails on create', async () => {
    await withLocalEnv(async () => {
      const failingRepo = new Proxy(manager.repo, {
        get(target, prop, receiver) {
          if (prop === 'openFlockDoc') {
            return async (docId: string) => {
              const handle = await target.openFlockDoc(docId);
              return {
                ...handle,
                flock: new Proxy(handle.flock, {
                  get(flockTarget, flockProp, flockReceiver) {
                    if (flockProp === 'set') {
                      return (key: readonly unknown[], value: unknown) => {
                        if (key[0] === 'bot') {
                          throw new Error('simulated flock write failure');
                        }
                        return flockTarget.set(key as never, value as never);
                      };
                    }
                    const member = Reflect.get(flockTarget, flockProp, flockReceiver);
                    return typeof member === 'function' ? member.bind(flockTarget) : member;
                  },
                }),
              };
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const failingManager = new Proxy(manager, {
        get(target, prop, receiver) {
          if (prop === 'repo') return failingRepo;
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const failingDaemon: DaemonWorkspace = { ...daemon, manager: failingManager };

      await expect(
        createSpecialistBot({
          daemon: failingDaemon,
          workspaceId,
          requesterUserId: ownerUserId,
          name: 'Orphan Check',
          visibility: 'private',
          machineId,
          agentConfig: sorbetConfig,
        })
      ).rejects.toThrow(/simulated flock write failure/);

      const workspaceFlock = await manager.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
      const allSessionDocs = await listAliveSessionMetas(manager);
      expect(allSessionDocs).toHaveLength(1);
      expect(allSessionDocs[0]!.meta.isArchived).toBe(true);
      expect(
        readWorkspaceBotFromFlock(
          workspaceFlock.flock,
          (allSessionDocs[0]!.meta.bot?.botId ?? '') as BotId
        )
      ).toBeUndefined();
    });
  });
});
