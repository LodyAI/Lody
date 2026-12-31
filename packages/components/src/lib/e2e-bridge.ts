import { useEffect } from 'react';
import { useStore } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import {
  E2E_SCRIPTED_BOT_AGENT_ID_PREFIX,
  WORKSPACE_BOT_VERSION,
  LEGACY_SESSION_HISTORY_BACKEND,
  ROOST_SESSION_HISTORY_BACKEND,
  createSpecialistBotId,
  derivePrimaryBotId,
  getMachineFlockLocalProjects,
  getSessionRoomId,
  machineOwnsAgentConfig,
  verifyWorkspaceBotOwnership,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentType,
  type BotCollabRequestDoc,
  type BotId,
  type BotVisibility,
  type BotWorkItemDoc,
  type LocalProjectId,
  type MachineId,
  type MemoryBinding,
  type SessionId,
  type WorkspaceBot,
} from '@lody/shared';
import {
  cmdCreateAgentConfigAtom,
  deleteAgentConfigAtom,
  getAllAgentConfigAtom,
} from '@/atoms/agents';
import { sessionMetaCacheAtom, setDocMetaByRoomIdAtom } from '@/atoms/doc-meta';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineFlockRowsByWorkspaceAtom } from '@/atoms/machine-flock';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { roostHistoryFeatureEnabledAtom } from '@/atoms/settings';
import { settingsDialogOpenAtom, userAtom } from '@/atoms';
import { createBotSession } from '@/components/bot/bot-session-lifecycle';
import { createBotMemoryRepo } from '@/hooks/use-memory-catalog';
import { prepareAndWriteLocalProject } from '@/lib/local-project-import';
import { getElectronIpcBridgeOverride } from '@/lib/electron-ipc-client';
import { createSessionSubmission } from '@/lib/session-submission';
import { peekWorkspaceCatalog } from '@/lib/workspace-catalog-room';
import {
  writeWorkspaceBot,
  writeWorkspaceBotCollabRequest,
  writeWorkspaceBotWorkItem,
} from '@/lib/workspace-catalog-write';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type SeedCustomAgentInput = {
  id?: string;
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  prompt?: string;
  description?: string;
  machineId?: string;
};

export type SeedBotInput = {
  id?: string;
  kind?: 'primary' | 'specialist';
  name: string;
  agentConfigId?: string;
  machineId?: string;
  ownerUserId?: string;
  soul?: string;
  memory?: MemoryBinding | null;
  skipMemory?: boolean;
  description?: string;
  visibility?: BotVisibility;
  createSession?: boolean;
  activeSessionId?: string;
};

export type SeedBotResult = {
  id: string;
  kind: 'primary' | 'specialist';
  name: string;
  ownerUserId: string;
  activeSessionId: string;
  machineId: string;
  agentConfigId: string | null;
  visibility: BotVisibility;
};

export type SeedBotWorkItemInput = Omit<BotWorkItemDoc, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type SeedBotCollabRequestInput = DistributiveOmit<
  BotCollabRequestDoc,
  'v' | 'createdAt' | 'updatedAt'
> & {
  v?: 1;
  createdAt?: number;
  updatedAt?: number;
};

export type E2eBridgeBotSummary = {
  id: string;
  kind: 'primary' | 'specialist';
  name: string;
  ownerUserId: string;
  activeSessionId: string;
  visibility: BotVisibility;
  machineId: string;
  memory: MemoryBinding | null;
};

export type E2eBridgeState = {
  workspaceId: string | null;
  machineId: string | null;
  userId: string | null;
  runtimeReady: boolean;
  pathname: string;
  agentConfigs: Array<{ id: string; name: string; machineId: string; cliType: string }>;
  localProjects: Array<{ id: string; name: string; rootPath: string; machineId: string }>;
  bots: E2eBridgeBotSummary[];
};

export type LodyE2eBridge = {
  /** Calls a host channel the way the page does, including the direct app-server route. */
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  getState: () => E2eBridgeState;
  isAgentStoreReady: () => Promise<boolean>;
  seedCustomAgent: (
    input: SeedCustomAgentInput
  ) => Promise<{ id: string; machineId: string; name: string }>;
  deleteAgentConfig: (id: string) => Promise<void>;
  seedBot: (input: SeedBotInput) => Promise<SeedBotResult>;
  seedBotWorkItem: (
    botId: string,
    workItem: SeedBotWorkItemInput
  ) => Promise<{ id: string; botId: string }>;
  seedBotCollabRequest: (
    request: SeedBotCollabRequestInput
  ) => Promise<{ id: string; toBotId: string }>;
  addLocalProject: (
    rootPath: string
  ) => Promise<{ localProjectId: string; name: string; rootPath: string; machineId: string }>;
  openRemoteText: (
    sessionId: string,
    path: string
  ) => ReturnType<WorkspaceRuntime['requestCodeCollabOpenText']>;
  navigate: (to: string, params?: Record<string, string>) => Promise<void>;
  closeOverlays: () => void;
  resetForWarmReuse: (options?: { deleteAgentIds?: string[] }) => Promise<void>;
};

declare global {
  interface Window {
    __LODY_E2E_BRIDGE__?: LodyE2eBridge;
  }
}

/**
 * Unpackaged `LODY_E2E=1` renderer test seam. Exercises the real production
 * Jotai + CLI writer + Loro Flock paths so scenarios can seed providers/projects
 * in milliseconds without clicking through Settings UI unless they test Settings.
 */
export function E2eBridgeMount() {
  const store = useStore();
  const navigate = useNavigate();

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      window.__LODY_ELECTRON__ !== true ||
      window.__LODY_E2E__ !== true
    ) {
      return undefined;
    }

    const resolveMachineId = (explicit?: string): MachineId => {
      if (explicit) return explicit as MachineId;
      const local = store.get(localMachineIdAtom);
      if (local) return local;
      const runtime = store.get(activeWorkspaceRuntimeAtom);
      if (runtime) {
        const byMachine = store.get(machineFlockRowsByWorkspaceAtom)[String(runtime.workspaceId)];
        const first = Object.keys(byMachine ?? {})[0];
        if (first) return first as MachineId;
      }
      throw new Error('E2E bridge: local machineId is not ready yet');
    };

    const resolveLocalAccountId = (runtime: WorkspaceRuntime | null): string | null => {
      const userId = store.get(userAtom)?.id ?? null;
      if (runtime?.contentMode !== 'e2ee') return userId;
      if (userId && runtime.accountId !== userId) return null;
      return runtime.accountId ?? null;
    };

    const bridge: LodyE2eBridge = {
      async invoke(channel, ...args) {
        const ipc = getElectronIpcBridgeOverride() ?? window.ipc;
        if (!ipc) throw new Error('E2E bridge: host IPC is not available');
        return await ipc.invoke(channel, ...args);
      },

      getState() {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        const machineId = store.get(localMachineIdAtom);
        const machineMeta = machineId ? store.get(getMachineMetaByIdAtomFamily(machineId)) : null;
        const configs = store.get(getAllAgentConfigAtom);
        const localProjects: E2eBridgeState['localProjects'] = [];
        if (runtime) {
          const rowsByMachine =
            store.get(machineFlockRowsByWorkspaceAtom)[String(runtime.workspaceId)] ?? {};
          for (const [mId, rows] of Object.entries(rowsByMachine)) {
            for (const project of Object.values(getMachineFlockLocalProjects(rows))) {
              localProjects.push({
                id: project.id,
                name: project.name,
                rootPath: project.rootPath,
                machineId: mId,
              });
            }
          }
        }
        const bots: E2eBridgeBotSummary[] = (peekWorkspaceCatalog(runtime)?.bots ?? []).map(
          (bot) => ({
            id: bot.id,
            kind: bot.kind,
            name: bot.name,
            ownerUserId: bot.ownerUserId,
            activeSessionId: bot.activeSessionId,
            visibility: bot.visibility,
            machineId: bot.machineId,
            memory: bot.memory ?? null,
          })
        );
        return {
          workspaceId: runtime ? String(runtime.workspaceId) : null,
          machineId: machineId ? String(machineId) : null,
          userId: resolveLocalAccountId(runtime),
          runtimeReady: Boolean(runtime && machineId && machineOwnsAgentConfig(machineMeta)),
          pathname: window.location.hash || window.location.pathname,
          agentConfigs: configs.map((c) => ({
            id: c.id,
            name: c.name,
            machineId: c.machineId,
            cliType: c.cliType,
          })),
          localProjects,
          bots,
        };
      },

      async isAgentStoreReady() {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        const machineId = store.get(localMachineIdAtom);
        if (!runtime || !machineId) return false;
        const outcome = await runtime.requestMachineAgentConfig(machineId, { action: 'list' });
        return outcome.ok;
      },

      async seedCustomAgent(input) {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        if (!runtime) throw new Error('E2E bridge: workspace runtime is not ready');
        const machineId = resolveMachineId(input.machineId);
        const id = (input.id ??
          `${E2E_SCRIPTED_BOT_AGENT_ID_PREFIX}${crypto.randomUUID()}`) as AgentConfigId;
        const config: AgentConfigMeta = {
          id,
          machineId,
          name: input.name,
          description: input.description,
          cliType: 'custom',
          agentType: `custom-${id}` as AgentType,
          customAcp: {
            command: input.command,
            args: input.args ?? [],
          },
          env: input.env ?? {},
          prompt: input.prompt ?? '',
        };
        await store.set(cmdCreateAgentConfigAtom, config);
        return { id, machineId, name: config.name };
      },

      async deleteAgentConfig(id) {
        await store.set(deleteAgentConfigAtom, id as AgentConfigId);
      },

      async seedBot(input) {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        if (!runtime) throw new Error('E2E bridge: workspace runtime is not ready');
        const localUserId = resolveLocalAccountId(runtime);
        const ownerUserId = input.ownerUserId?.trim() || localUserId;
        if (!ownerUserId) throw new Error('E2E bridge: local account id is not ready yet');
        const machineId = resolveMachineId(input.machineId);
        const kind = input.kind ?? 'primary';
        const name = input.name.trim();
        if (!name) throw new Error('E2E bridge: Bot name must be non-empty');
        const visibility: BotVisibility =
          input.visibility ?? (kind === 'specialist' ? 'private' : 'workspace');
        const id = (input.id?.trim() ||
          (kind === 'primary'
            ? derivePrimaryBotId(String(runtime.workspaceId), ownerUserId)
            : createSpecialistBotId(ownerUserId, crypto.randomUUID()))) as BotId;
        const requestedAgentConfigId = input.agentConfigId?.trim();
        const shouldCreateSession =
          input.createSession !== undefined ? input.createSession : ownerUserId === localUserId;
        let activeSessionId: SessionId;
        if (shouldCreateSession) {
          if (!requestedAgentConfigId) {
            throw new Error('E2E bridge: agentConfigId is required when creating a Bot session');
          }
          const agentConfig = store
            .get(getAllAgentConfigAtom)
            .find((cfg) => cfg.id === requestedAgentConfigId);
          if (!agentConfig) {
            throw new Error(`E2E bridge: agentConfig not found (${requestedAgentConfigId})`);
          }
          const submission = createSessionSubmission({
            runtime,
            defaultHistoryBackend: store.get(roostHistoryFeatureEnabledAtom)
              ? ROOST_SESSION_HISTORY_BACKEND
              : LEGACY_SESSION_HISTORY_BACKEND,
            assertSessionCreateAllowed: () => {},
            recordWorkspaceActivity: () => {},
            publishSessionMeta: (roomId, meta) => store.set(setDocMetaByRoomIdAtom, roomId, meta),
            readSessionMeta: (sessionId) =>
              store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)],
            onRpcDelivered: () => {},
            recordChat: () => {},
          });
          const created = await createBotSession(submission.createSession, {
            userId: ownerUserId,
            machineId,
            botId: id,
            title: name,
            agentConfig,
            fallbackAgentConfigId: requestedAgentConfigId as AgentConfigId,
          });
          activeSessionId = created.sessionId;
        } else {
          activeSessionId = (input.activeSessionId?.trim() ||
            `e2e-bot-session-${crypto.randomUUID()}`) as SessionId;
        }
        let memory: MemoryBinding | undefined;
        if (input.memory) {
          memory = input.memory;
        } else if (input.memory !== null && !input.skipMemory && runtime.workspaceId) {
          try {
            const createdMemory = await createBotMemoryRepo({
              runtime,
              workspaceId: runtime.workspaceId,
              machineId,
              name,
              ...(input.soul !== undefined ? { soul: input.soul } : {}),
              ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
            });
            memory = createdMemory.binding;
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`E2E bridge: failed to create Bot memory repository: ${detail}`);
          }
        }
        const now = Date.now();
        const bot: WorkspaceBot = {
          v: WORKSPACE_BOT_VERSION,
          id,
          kind,
          ownerUserId,
          visibility,
          name,
          ...(input.description?.trim() ? { description: input.description.trim() } : {}),
          activeSessionId,
          machineId,
          ...(requestedAgentConfigId
            ? { agentConfigId: requestedAgentConfigId as AgentConfigId }
            : {}),
          ...(memory ? { memory } : {}),
          createdAt: now,
          updatedAt: now,
          revision: 1,
        };
        if (!verifyWorkspaceBotOwnership(bot, String(runtime.workspaceId))) {
          throw new Error(`E2E bridge: Bot id ${id} does not match kind/owner/workspace`);
        }
        await writeWorkspaceBot(runtime, bot);
        return {
          id: bot.id,
          kind: bot.kind,
          name: bot.name,
          ownerUserId: bot.ownerUserId,
          activeSessionId: bot.activeSessionId,
          machineId: bot.machineId,
          agentConfigId: bot.agentConfigId ?? null,
          visibility: bot.visibility,
        };
      },

      async seedBotWorkItem(botId, workItem) {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        if (!runtime) throw new Error('E2E bridge: workspace runtime is not ready');
        const now = Date.now();
        const doc: BotWorkItemDoc = {
          ...workItem,
          id: workItem.id?.trim() || `wi-e2e-${crypto.randomUUID()}`,
          createdAt: workItem.createdAt ?? now,
          updatedAt: workItem.updatedAt ?? now,
        };
        await writeWorkspaceBotWorkItem(runtime, botId as BotId, doc);
        return { id: doc.id, botId };
      },

      async seedBotCollabRequest(request) {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        if (!runtime) throw new Error('E2E bridge: workspace runtime is not ready');
        const now = Date.now();
        const doc = {
          ...request,
          v: 1 as const,
          createdAt: request.createdAt ?? now,
          updatedAt: request.updatedAt ?? now,
        } as BotCollabRequestDoc;
        await writeWorkspaceBotCollabRequest(runtime, doc);
        return { id: doc.id, toBotId: doc.toBotId };
      },

      async addLocalProject(rootPath) {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        if (!runtime) throw new Error('E2E bridge: workspace runtime is not ready');
        const machineId = resolveMachineId();
        const result = await prepareAndWriteLocalProject({
          runtime,
          machineId,
          rootPath,
          timeoutMessage: 'E2E bridge: local project preparation timed out',
        });
        return {
          localProjectId: result.localProjectId as LocalProjectId,
          name: result.name,
          rootPath: result.rootPath,
          machineId,
        };
      },

      async openRemoteText(sessionId, path) {
        const runtime = store.get(activeWorkspaceRuntimeAtom);
        const machineId = store.get(localMachineIdAtom);
        if (!runtime?.protectedRpcAvailable || !machineId)
          throw new Error('Encrypted RPC unavailable');
        runtime.setLocalMachineId(null);
        try {
          return await runtime.requestCodeCollabOpenText(
            machineId,
            { sessionId, rootId: 'main', path },
            { ownerSessionId: sessionId, timeoutMs: 15000 }
          );
        } finally {
          runtime.setLocalMachineId(machineId);
        }
      },

      async navigate(to, params) {
        await navigate({ to: to as never, ...(params ? { params: params as never } : {}) });
      },

      closeOverlays() {
        store.set(settingsDialogOpenAtom, false);
      },

      async resetForWarmReuse(options) {
        store.set(settingsDialogOpenAtom, false);
        for (const id of options?.deleteAgentIds ?? []) {
          await store.set(deleteAgentConfigAtom, id as AgentConfigId).catch(() => undefined);
        }
        await navigate({ to: '/' as never });
      },
    };

    window.__LODY_E2E_BRIDGE__ = bridge;
    return () => {
      if (window.__LODY_E2E_BRIDGE__ === bridge) {
        delete window.__LODY_E2E_BRIDGE__;
      }
    };
  }, [navigate, store]);

  return null;
}
