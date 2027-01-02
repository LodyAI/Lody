import { useMemo } from 'react';
import {
  lodyQueries,
  useLodyQuery,
  type MachineRef,
  type MachineSummary,
  type WorkspaceRef,
} from '@lody/plugin-sdk/client';
import { isBuiltinClientDigest } from './manifest-text';

export interface MachineInstallationSet {
  readonly installed: ReadonlySet<string>;
  readonly enabled: ReadonlyMap<string, MachineRef>;
}

/**
 * Extracts daemon-side installations of a built-in extension from workspace
 * `lodyQueries.plugins` rows, filtering out compiled workspace client entries
 * (`isBuiltinClientDigest`) so they are never mistaken for machine halves.
 */
export function pluginMachineInstallations(
  pluginId: string,
  items: ReadonlyArray<{
    pluginId: string;
    enabled: boolean;
    clientDigest?: string;
    machine?: MachineRef;
  }>
): MachineInstallationSet {
  const installed = new Set<string>();
  const enabled = new Map<string, MachineRef>();
  for (const item of items) {
    if (
      item.pluginId !== pluginId ||
      !item.machine ||
      isBuiltinClientDigest(item.clientDigest)
    ) {
      continue;
    }
    installed.add(item.machine.machineId);
    if (item.enabled) enabled.set(item.machine.machineId, item.machine);
  }
  return { installed, enabled };
}

export function selectPluginMachineRow(
  rows: readonly MachineSummary[],
  installations: MachineInstallationSet,
  chosenMachineId?: string | null
): MachineSummary | null {
  return (
    (chosenMachineId
      ? rows.find((row) => row.machine.machineId === chosenMachineId)
      : undefined) ??
    rows.find((row) => row.presence === 'online' && installations.enabled.has(row.machine.machineId)) ??
    rows.find(
      (row) => row.presence === 'online' && installations.installed.has(row.machine.machineId)
    ) ??
    rows.find((row) => row.presence === 'online') ??
    rows[0] ??
    null
  );
}

/**
 * Resolves the target machine for a workspace built-in extension screen,
 * settings page, or sidebar item.
 */
export function usePluginTargetMachine(
  workspace: WorkspaceRef,
  pluginId: string,
  chosenMachineId?: string | null
) {
  const machines = useLodyQuery(workspace, lodyQueries.machines);
  const installed = useLodyQuery(workspace, lodyQueries.plugins);

  const rows = machines.status === 'ready' ? machines.data.items : [];
  const installations = useMemo<MachineInstallationSet>(
    () =>
      installed.status === 'ready'
        ? pluginMachineInstallations(pluginId, installed.data.items)
        : { installed: new Set<string>(), enabled: new Map<string, MachineRef>() },
    [installed, pluginId]
  );

  const targetRow = useMemo(
    () => selectPluginMachineRow(rows, installations, chosenMachineId),
    [chosenMachineId, installations, rows]
  );

  const onlineEnabledMachine = useMemo(
    () =>
      rows.find(
        (row) => row.presence === 'online' && installations.enabled.has(row.machine.machineId)
      )?.machine ?? null,
    [installations.enabled, rows]
  );

  return {
    loading: machines.status === 'loading',
    rows,
    installations,
    targetRow,
    onlineEnabledMachine,
  };
}
