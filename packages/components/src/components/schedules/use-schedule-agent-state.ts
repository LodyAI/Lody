import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  getAcpCapabilityCacheKey,
  normalizeLegacyScheduleAgent,
  type AgentConfigId,
  type AgentConfigMeta,
  type AgentRoleId,
  type MachineId,
  type MachineViewMeta,
  type ScheduleDocument,
  type WorkspaceId,
} from '@lody/shared';
import type { AgentRunRef } from '@/components/shared/agent-run-ref';
import type { DesktopRunConfigMenuProps } from '@/components/sessions/desktop-run-config-menu';
import {
  useAgentRoleAvailability,
  useWorkspaceAgentRoles,
} from '@/hooks/use-workspace-agent-roles';
import { useComposerAgentRoleEditor } from '@/hooks/use-composer-agent-role-editor';
import { readChatLandingDefaults } from '@/lib/chat-landing-defaults';
import {
  buildCloudMachineDisplayInfo,
  canMachineRunSchedules,
  canUserRunScheduleOnMachine,
} from '@/lib/cloud-machines';
import {
  buildComposerAgentRoleItems,
  isComposerAgentRoleApplied,
  resolveBoundAgentRoleItem,
} from '@/lib/composer-agent-roles';
import {
  applyScheduleAgentEdit,
  buildScheduleAgentRunRefFromRole,
  pickScheduleAgent,
  reconcileScheduleAgentRunRef,
  seedScheduleAgentRunRef,
  stripScheduleAgentRole,
} from './schedule-agent-defaults';

type CloudMachinesById = NonNullable<
  Parameters<typeof canUserRunScheduleOnMachine>[0]['cloudMachinesById']
>;

/**
 * Owns the Schedule editor's machine, Agent, and Agent Role state machine.
 *
 * Centralizes:
 * - Single-source owned-machine filtering and derived `machineOptions`
 * - Offline-tolerant Role availability (no presence heartbeat churn)
 * - Consistent active-Role matching (`isComposerAgentRoleApplied`) so live
 *   permission pinning and edit-time detach always agree
 * - Multi-machine Role re-binding when switching machines
 * - Revision-aware inline Role create/edit via `useComposerAgentRoleEditor`
 * - Save-time option reconciliation paired with Role detach (`prepareAgentForSave`)
 */
export function useScheduleAgentState({
  document,
  agents,
  machines,
  userId,
  workspaceId,
  isE2eeWorkspace,
  cloudMachinesById,
  realOnlineMachineIds,
  wakingCloudMachineIds,
  disabled,
  onMachineChange,
}: {
  document?: ScheduleDocument;
  agents: AgentConfigMeta[];
  machines: Map<MachineId, MachineViewMeta>;
  userId?: string;
  workspaceId?: WorkspaceId;
  isE2eeWorkspace: boolean;
  cloudMachinesById: CloudMachinesById;
  realOnlineMachineIds: ReadonlySet<MachineId>;
  wakingCloudMachineIds: ReadonlySet<MachineId>;
  disabled?: boolean;
  /** Called when the user switches to a different machine (e.g. to clear a local project). */
  onMachineChange?: () => void;
}) {
  const [agent, setAgent] = useState<AgentRunRef | null>(
    document
      ? {
          ...document.definition.agent,
          agentConfigId: document.definition.agent.agentConfigId as AgentConfigId,
        }
      : null
  );
  const [pickedMachineId, setPickedMachineId] = useState<MachineId | null>(null);
  const selected = agents.find((config) => config.id === agent?.agentConfigId);

  const ownedMachines = useMemo(
    () =>
      new Map(
        [...machines].filter(
          ([, entry]) =>
            canUserRunScheduleOnMachine({
              machine: entry,
              userId,
              cloudMachinesById,
              isE2eeWorkspace,
            }) &&
            canMachineRunSchedules({
              machine: entry,
              workspaceId,
              cloudMachinesById,
            })
        )
      ),
    [cloudMachinesById, isE2eeWorkspace, machines, userId, workspaceId]
  );

  const machineOptions = useMemo(
    () =>
      [...ownedMachines.values()]
        .filter((entry) => agents.some((config) => config.machineId === entry.id))
        .map((entry) => {
          const cloudMachine = cloudMachinesById.get(entry.id);
          return {
            value: entry.id as MachineId,
            label: entry.name,
            cloud: cloudMachine
              ? buildCloudMachineDisplayInfo({
                  cloudMachine,
                  isRealOnline: realOnlineMachineIds.has(entry.id),
                  isWaking: wakingCloudMachineIds.has(entry.id),
                })
              : null,
          };
        }),
    [agents, cloudMachinesById, ownedMachines, realOnlineMachineIds, wakingCloudMachineIds]
  );

  const machineId =
    (selected?.machineId as MachineId | undefined) ??
    pickedMachineId ??
    (machineOptions.length === 1 ? machineOptions[0]!.value : null);
  const machine = machineId ? machines.get(machineId) : undefined;

  const machineAgents = useMemo(
    () =>
      agents
        .filter((config) => config.machineId === machineId)
        .sort((left, right) => left.name.localeCompare(right.name)),
    [agents, machineId]
  );

  const { roles: workspaceAgentRoles, synced: agentRolesSynced } = useWorkspaceAgentRoles();
  const { resolve: resolveAgentRoleAvailability } = useAgentRoleAvailability(workspaceAgentRoles, {
    ignoreOfflineMachines: true,
  });

  const composerAgentRoleItems = useMemo(
    () =>
      buildComposerAgentRoleItems({
        roles: workspaceAgentRoles,
        machineId,
        agentConfigs: machineAgents,
        resolveAvailability: resolveAgentRoleAvailability,
      }),
    [machineAgents, machineId, resolveAgentRoleAvailability, workspaceAgentRoles]
  );

  const selectedRoleItem = useMemo(() => {
    if (!agent?.agentRole || !machineId) return null;
    const item = composerAgentRoleItems.find((entry) => entry.role.id === agent.agentRole?.id);
    if (!item || item.role.agentConfigId !== agent.agentConfigId) return null;
    const normalizedOptionValues = normalizeLegacyScheduleAgent(
      agent,
      machine?.acpCapabilities?.[getAcpCapabilityCacheKey(agent.agentConfigId)]?.configOptions
    ).configOptionValues;
    return isComposerAgentRoleApplied(item.role, {
      agentSelection: { agentId: agent.agentConfigId, machineId },
      modeId: agent.modeId ?? null,
      modelId: agent.modelId ?? null,
      configOptionValues: normalizedOptionValues ?? {},
    })
      ? item
      : null;
  }, [agent, composerAgentRoleItems, machine?.acpCapabilities, machineId]);

  const missingSavedRoleName = useMemo(() => {
    if (!agent?.agentRole || !agentRolesSynced) return null;
    const existsOnMachine = composerAgentRoleItems.some(
      (entry) => entry.role.id === agent.agentRole?.id
    );
    return existsOnMachine ? null : (agent.agentRole.snapshot?.name ?? agent.agentRole.id);
  }, [agent?.agentRole, agentRolesSynced, composerAgentRoleItems]);

  const selectRole = useCallback(
    (roleId: AgentRoleId | null) => {
      if (roleId === null) {
        setAgent((prev) => (prev ? stripScheduleAgentRole(prev) : prev));
        return;
      }
      const item = composerAgentRoleItems.find((entry) => entry.role.id === roleId);
      if (!item || item.availability.kind !== 'available' || !item.agentConfig) return;
      setAgent(buildScheduleAgentRunRefFromRole(item.role, item.agentConfig, machine));
    },
    [composerAgentRoleItems, machine]
  );

  const getCreateSeed = useCallback(
    () => ({
      machineId,
      agentConfigId: agent?.agentConfigId ?? null,
      modeId: agent?.modeId ?? null,
      modelId: agent?.modelId ?? null,
      configOptionValues: agent?.configOptionValues,
    }),
    [agent?.agentConfigId, agent?.configOptionValues, agent?.modeId, agent?.modelId, machineId]
  );

  const roleEditor = useComposerAgentRoleEditor({
    roles: workspaceAgentRoles,
    items: composerAgentRoleItems,
    activeRoleId: (agent?.agentRole?.id as AgentRoleId | undefined) ?? null,
    reselectOnEdit: true,
    getCreateSeed,
    onSelect: selectRole,
  });

  const chooseMachine = (next: MachineId) => {
    if (next === machineId) return;
    setPickedMachineId(next);
    onMachineChange?.();
    const nextMachine = machines.get(next);
    if (nextMachine && agent?.agentRole) {
      const boundItem = resolveBoundAgentRoleItem({
        roleId: agent.agentRole.id as AgentRoleId,
        machineId: next,
        roles: workspaceAgentRoles,
        agentConfigs: agents,
        resolveAvailability: resolveAgentRoleAvailability,
      });
      if (boundItem?.agentConfig && boundItem.availability.kind === 'available') {
        setAgent(
          buildScheduleAgentRunRefFromRole(boundItem.role, boundItem.agentConfig, nextMachine)
        );
        return;
      }
    }
    if (nextMachine) {
      const config = pickScheduleAgent({
        landing: { agentId: agent?.agentConfigId, machineId: nextMachine.id },
        agents,
        machines: new Map([[nextMachine.id, nextMachine]]),
      });
      setAgent(config ? seedScheduleAgentRunRef(config, nextMachine) : null);
    } else {
      setAgent(null);
    }
  };

  // A new schedule opens as the chat landing last left things: its machine and
  // Agent with that Agent's remembered model, options and permission. Seeded
  // once, after the catalogs arrive (they can load after the editor mounts).
  const [seeded, setSeeded] = useState(!!document);
  useEffect(() => {
    if (seeded || agent || !userId || ownedMachines.size === 0 || agents.length === 0) return;
    setSeeded(true);
    const config = pickScheduleAgent({
      landing: readChatLandingDefaults(workspaceId),
      agents,
      machines: ownedMachines,
    });
    if (config) setAgent(seedScheduleAgentRunRef(config, machines.get(config.machineId)));
  }, [agent, agents, machines, ownedMachines, seeded, userId, workspaceId]);

  const adoptExistingSessionAgent = useCallback((agentConfigId: AgentConfigId) => {
    setAgent({ agentConfigId });
  }, []);

  const prepareAgentForSave = useCallback((): AgentRunRef | null => {
    if (!agent) return null;
    const reconciled = reconcileScheduleAgentRunRef(agent, selected, machine);
    if (reconciled === agent) return reconciled;
    const normalizedOptionValues = normalizeLegacyScheduleAgent(
      reconciled,
      machine?.acpCapabilities?.[getAcpCapabilityCacheKey(reconciled.agentConfigId)]?.configOptions
    ).configOptionValues;
    return applyScheduleAgentEdit(
      reconciled,
      selectedRoleItem?.role ?? null,
      machine?.id,
      normalizedOptionValues
    );
  }, [agent, machine, selected, selectedRoleItem?.role]);

  const agentRoles: DesktopRunConfigMenuProps['agentRoles'] = machine
    ? {
        items: composerAgentRoleItems,
        selectedRoleId: selectedRoleItem?.role.id ?? null,
        onSelect: selectRole,
        onCreate: disabled ? undefined : roleEditor.openCreate,
        onEdit: disabled ? undefined : roleEditor.openEdit,
        machine,
      }
    : undefined;

  return {
    agent,
    setAgent,
    selected,
    machineId,
    machine,
    machineOptions,
    machineAgents,
    missingSavedRoleName,
    chooseMachine,
    adoptExistingSessionAgent,
    prepareAgentForSave,
    agentRoles,
    roleEditorDialogProps: roleEditor.dialogProps,
  };
}
