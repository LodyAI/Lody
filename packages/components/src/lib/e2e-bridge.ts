import { useEffect } from 'react';
import { useStore } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import {
  getMachineFlockLocalProjects,
  machineOwnsAgentConfig,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentType,
  type LocalProjectId,
  type MachineId,
} from '@lody/shared';
import {
  cmdCreateAgentConfigAtom,
  deleteAgentConfigAtom,
  getAllAgentConfigAtom,
} from '@/atoms/agents';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { machineFlockRowsByWorkspaceAtom } from '@/atoms/machine-flock';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { settingsDialogOpenAtom } from '@/atoms';
import { prepareAndWriteLocalProject } from '@/lib/local-project-import';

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

export type E2eBridgeState = {
  workspaceId: string | null;
  machineId: string | null;
  runtimeReady: boolean;
  pathname: string;
  agentConfigs: Array<{ id: string; name: string; machineId: string; cliType: string }>;
  localProjects: Array<{ id: string; name: string; rootPath: string; machineId: string }>;
};

export type LodyE2eBridge = {
  getState: () => E2eBridgeState;
  isAgentStoreReady: () => Promise<boolean>;
  seedCustomAgent: (
    input: SeedCustomAgentInput
  ) => Promise<{ id: string; machineId: string; name: string }>;
  deleteAgentConfig: (id: string) => Promise<void>;
  addLocalProject: (
    rootPath: string
  ) => Promise<{ localProjectId: string; name: string; rootPath: string; machineId: string }>;
  openRemoteText: (
    sessionId: string,
    path: string
  ) => ReturnType<WorkspaceRuntime['requestCodeCollabOpenText']>;
  navigate: (to: string) => Promise<void>;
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

    const bridge: LodyE2eBridge = {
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
        return {
          workspaceId: runtime ? String(runtime.workspaceId) : null,
          machineId: machineId ? String(machineId) : null,
          runtimeReady: Boolean(runtime && machineId && machineOwnsAgentConfig(machineMeta)),
          pathname: window.location.hash || window.location.pathname,
          agentConfigs: configs.map((c) => ({
            id: c.id,
            name: c.name,
            machineId: c.machineId,
            cliType: c.cliType,
          })),
          localProjects,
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
        const id = (input.id ?? `e2e-${crypto.randomUUID()}`) as AgentConfigId;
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

      async navigate(to) {
        await navigate({ to: to as never });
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
