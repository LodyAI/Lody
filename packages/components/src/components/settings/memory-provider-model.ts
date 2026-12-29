import { useEffect, useRef, useState } from 'react';
import {
  isLocalOnlyMemoryProvider,
  isMemoryIdentityMissing,
  type AgentRole,
  type MachineId,
  type MemoryAgent,
  type MemoryAssociation,
  type MemoryProviderDescriptor,
  type MemoryProviderResponse,
} from '@lody/shared';
import { useMemoryProvider } from '@/hooks/use-memory-provider';
import {
  resolveConnectedMemoryAgents,
  type MemoryAgentConfigSummary,
  type MemoryConnectedAgent,
} from '@/lib/memory-agent-rows';

/** Failed replies in a row before an installable provider offers repair. */
export const MEMORY_PROVIDER_UNREADABLE_AFTER = 2;

/**
 * Single lifecycle stage shared by every memory provider.
 * The configuration dialog renders every provider through this one union
 * instead of branching on provider IDs.
 */
export type MemoryProviderStage =
  | { readonly kind: 'local_only' }
  | { readonly kind: 'outdated' }
  | { readonly kind: 'offline' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'install'; readonly reason?: 'missing' | 'unreadable' }
  | { readonly kind: 'sign_in' }
  | { readonly kind: 'not_running' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready' };

export type ResolveMemoryProviderStageInput = {
  readonly provider: MemoryProviderDescriptor;
  readonly online: boolean;
  readonly supported: boolean;
  readonly accountSupported: boolean;
  readonly isLocalMachine: boolean;
  readonly result?: MemoryProviderResponse;
  readonly failures: number;
  readonly signInPending: boolean;
};

/** Resolves any memory provider's current UI stage through one uniform contract. */
export function resolveMemoryProviderStage({
  provider,
  online,
  supported,
  accountSupported,
  isLocalMachine,
  result,
  failures,
  signInPending,
}: ResolveMemoryProviderStageInput): MemoryProviderStage {
  const localOnly = isLocalOnlyMemoryProvider(provider.id);
  if (localOnly && !isLocalMachine) return { kind: 'local_only' };
  if (localOnly && !accountSupported) return { kind: 'outdated' };
  if (!online) return { kind: 'offline' };
  if (!supported) return { kind: 'unsupported' };
  if (result?.status === 'ready') return { kind: 'ready' };
  if (result?.status === 'not_installed') {
    return { kind: 'install', reason: provider.installs ? 'missing' : undefined };
  }
  if (signInPending && provider.signsIn) return { kind: 'sign_in' };
  if (!result) return { kind: 'loading' };
  if (result.status === 'not_running') {
    return provider.signsIn ? { kind: 'sign_in' } : { kind: 'not_running' };
  }
  if (provider.installs && failures >= MEMORY_PROVIDER_UNREADABLE_AFTER) {
    return { kind: 'install', reason: 'unreadable' };
  }
  return { kind: 'error' };
}

/**
 * Unified runtime controller for one memory provider on one machine.
 * Both the main list and the configuration dialog consume this single interface.
 */
export type MemoryProviderController = {
  readonly provider: MemoryProviderDescriptor;
  readonly state: ReturnType<typeof useMemoryProvider>;
  readonly stage: MemoryProviderStage;
  readonly ready: boolean;
  readonly agents: readonly MemoryAgent[];
  readonly account?: string;
  readonly uninstallable: boolean;
  readonly justInstalled: boolean;
  readonly signInPending: boolean;
  readonly markInstalled: () => void;
  readonly clearInstalled: () => void;
  readonly setSignInPending: (pending: boolean) => void;
};

export function useMemoryProviderController({
  machineId,
  provider,
  online,
  supported,
  accountSupported,
  uninstallSupported,
  isLocalMachine,
  refreshToken,
}: {
  machineId: MachineId;
  provider: MemoryProviderDescriptor;
  online: boolean;
  supported: boolean;
  accountSupported: boolean;
  uninstallSupported: boolean;
  isLocalMachine: boolean;
  refreshToken: number;
}): MemoryProviderController {
  const localOnly = isLocalOnlyMemoryProvider(provider.id);
  const personalBlocked = localOnly && !isLocalMachine;
  const outdatedBlocked = localOnly && !accountSupported;
  const enabled = online && supported && !personalBlocked && !outdatedBlocked;
  const state = useMemoryProvider(machineId, provider.id, enabled, refreshToken);
  const [justInstalled, setJustInstalled] = useState(false);
  const [signInPending, setSignInPending] = useState(false);
  const [failures, setFailures] = useState(0);
  const latest = state.result;
  useEffect(() => {
    setFailures((count) => (latest?.status === 'error' ? count + 1 : 0));
  }, [latest]);
  const lastAgents = useRef<{ machineId: MachineId; agents: readonly MemoryAgent[] }>({
    machineId,
    agents: [],
  });
  if (lastAgents.current.machineId !== machineId) {
    lastAgents.current = { machineId, agents: [] };
  }
  if (latest?.status === 'ready') {
    lastAgents.current = { machineId, agents: latest.agents ?? [] };
  } else if (latest?.status === 'not_installed' || latest?.status === 'not_running') {
    lastAgents.current = { machineId, agents: [] };
  }
  const agents =
    latest?.status === 'ready'
      ? (latest.agents ?? [])
      : latest?.status === 'error'
        ? lastAgents.current.agents
        : [];
  const stage = resolveMemoryProviderStage({
    provider,
    online,
    supported,
    accountSupported,
    isLocalMachine,
    result: latest,
    failures,
    signInPending,
  });
  const ready = stage.kind === 'ready';
  const uninstallable =
    uninstallSupported && provider.installs && (stage.kind === 'ready' || stage.kind === 'sign_in');
  return {
    provider,
    state,
    stage,
    ready,
    agents,
    account: latest?.account,
    uninstallable,
    justInstalled,
    signInPending,
    markInstalled: () => setJustInstalled(true),
    clearInstalled: () => setJustInstalled(false),
    setSignInPending,
  };
}

/**
 * One configured item on the Memory settings page, regardless of whether the
 * backing provider divides memory per Agent Role or globally across agents.
 */
export type MemoryListItem =
  | {
      readonly kind: 'role';
      readonly key: string;
      readonly provider: MemoryProviderDescriptor;
      readonly association: MemoryAssociation;
      readonly name: string;
      readonly description?: string;
      readonly missing: boolean;
      readonly assignedRoles: readonly AgentRole[];
    }
  | {
      readonly kind: 'global';
      readonly key: string;
      readonly provider: MemoryProviderDescriptor;
      readonly name: string;
      readonly account?: string;
      readonly connectedAgents: readonly MemoryConnectedAgent[];
      readonly ready: boolean;
      readonly stage: MemoryProviderStage;
    };

/** Resolves displayed name/description from a live ready inventory with saved fallback. */
export function resolveDisplayedMemory(
  entry: MemoryAssociation,
  inventory?: MemoryProviderResponse
): { name: string; description?: string } {
  const identity =
    inventory?.status === 'ready'
      ? inventory.memories.find((memory) => memory.id === entry.memoryId)
      : undefined;
  return {
    name: identity?.name || entry.name,
    description: identity ? identity.description : entry.description,
  };
}

/** Synthesizes a fallback descriptor so saved records for unknown providers remain manageable. */
export function fallbackMemoryProvider(providerId: string): MemoryProviderDescriptor {
  return {
    id: providerId,
    name: providerId,
    scope: 'role',
    createFields: [],
    connectsAgents: false,
    signsIn: false,
    installs: false,
    confirmsEveryChange: false,
  };
}

/**
 * Builds the unified configured-memory list for a machine:
 * - Each `global` provider with at least one connected Agent Provider yields one Global item.
 * - Each saved `role`-scoped association yields one Role-scoped item.
 */
export function buildMemoryListItems({
  controllers,
  associations,
  agentConfigs,
  getAssignedRoles,
}: {
  controllers: readonly MemoryProviderController[];
  associations: readonly MemoryAssociation[];
  agentConfigs: readonly MemoryAgentConfigSummary[];
  getAssignedRoles: (entry: MemoryAssociation) => readonly AgentRole[];
}): MemoryListItem[] {
  const byId = new Map(controllers.map((controller) => [controller.provider.id, controller]));
  const items: MemoryListItem[] = [];
  for (const controller of controllers) {
    if (controller.provider.scope !== 'global') continue;
    const connectedAgents = resolveConnectedMemoryAgents(agentConfigs, controller.agents);
    if (connectedAgents.length === 0) continue;
    items.push({
      kind: 'global',
      key: `${controller.provider.id}:global`,
      provider: controller.provider,
      name: controller.provider.name,
      account: controller.account,
      connectedAgents,
      ready: controller.ready,
      stage: controller.stage,
    });
  }
  for (const association of associations) {
    const controller = byId.get(association.providerId);
    const provider = controller?.provider ?? fallbackMemoryProvider(association.providerId);
    const inventory = controller?.state.result;
    const shown = resolveDisplayedMemory(association, inventory);
    items.push({
      kind: 'role',
      key: `${association.providerId}:${association.memoryId}`,
      provider,
      association,
      name: shown.name,
      description: shown.description,
      missing: isMemoryIdentityMissing(association, inventory),
      assignedRoles: getAssignedRoles(association),
    });
  }
  return items;
}

/** Filters unified memory list items across name, provider name, descriptions, IDs and agents. */
export function filterMemoryListItems(
  items: readonly MemoryListItem[],
  query: string
): MemoryListItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter((item) => {
    const fields =
      item.kind === 'role'
        ? [item.name, item.provider.name, item.association.memoryId, item.description ?? '']
        : [
            item.name,
            item.account ?? '',
            ...item.connectedAgents.map((agent) => agent.displayName),
          ];
    return fields.some((value) => value.toLowerCase().includes(needle));
  });
}
