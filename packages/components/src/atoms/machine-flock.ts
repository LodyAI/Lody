import { atom } from 'jotai';
import {
  applyMachineFlockRowEvents,
  assessAcpCapabilityOverwrite,
  getAcpCapabilityDegradationReason,
  type AcpCapabilityCacheEntry,
  type MachineFlockEvent,
  type MachineFlockRow,
  type MachineFlockRowId,
  type MachineFlockRowMap,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';

type MachineFlockRowsByWorkspace = Record<string, Record<string, MachineFlockRowMap>>;

const EMPTY_MACHINE_FLOCK_ROWS = Object.freeze({}) as MachineFlockRowMap;

export const machineFlockRowsByWorkspaceAtom = atom<MachineFlockRowsByWorkspace>({});

function machineFlockRowsEmpty(rows: MachineFlockRowMap): boolean {
  return Object.keys(rows).length === 0;
}

const isAcpCapabilityRow = (
  row: MachineFlockRow | undefined
): row is MachineFlockRow & { key: readonly ['acpCapability', unknown]; value: AcpCapabilityCacheEntry } =>
  row?.key[0] === 'acpCapability';

const readRowFetchedAt = (row: MachineFlockRow | undefined): number | undefined => {
  const fetchedAt = (row?.value as { fetchedAt?: unknown } | undefined)?.fetchedAt;
  return typeof fetchedAt === 'number' ? fetchedAt : undefined;
};

/**
 * Chooses whether an incoming `acpCapability` row may replace an in-memory one.
 * Same-source relative degradation never hides a healthy catalog; cross-source
 * rows compete by freshness instead of letting the old source stay
 * authoritative; within the same source the fresher fetchedAt wins.
 */
export function shouldPreferIncomingAcpCapabilityRow(
  currentRow: MachineFlockRow,
  incomingRow: MachineFlockRow
): boolean {
  if (!isAcpCapabilityRow(currentRow) || !isAcpCapabilityRow(incomingRow)) return true;
  const currentDegraded =
    getAcpCapabilityDegradationReason(currentRow.value) !== undefined;
  const incomingDegraded =
    getAcpCapabilityDegradationReason(incomingRow.value) !== undefined;
  const sameSource =
    currentRow.value.cliType === incomingRow.value.cliType &&
    currentRow.value.agentType === incomingRow.value.agentType &&
    currentRow.value.sourceVersion === incomingRow.value.sourceVersion;
  if (sameSource) {
    const overwrite = assessAcpCapabilityOverwrite({
      existing: currentRow.value,
      incoming: incomingRow.value,
    });
    if (!overwrite.accepted) return false;
    if (!currentDegraded && incomingDegraded) return false;
    if (currentDegraded && !incomingDegraded) return true;
  }
  const currentFetchedAt = readRowFetchedAt(currentRow);
  const incomingFetchedAt = readRowFetchedAt(incomingRow);
  if (
    typeof currentFetchedAt === 'number' &&
    typeof incomingFetchedAt === 'number' &&
    currentFetchedAt > incomingFetchedAt
  ) {
    return false;
  }
  return true;
}

/**
 * Merges incoming snapshot rows without letting an older replica or a degraded
 * capability overwrite a healthier in-memory `acpCapability` entry. `preserveAbsent`
 * keeps current-family rows omitted from a partial merge; replace mode drops them
 * so explicit deletions are honored.
 */
function mergeMachineFlockRowsPreservingCapabilities(
  currentRows: MachineFlockRowMap,
  incomingRows: MachineFlockRowMap,
  preserveAbsent: boolean
): MachineFlockRowMap {
  let merged: MachineFlockRowMap | null = preserveAbsent
    ? { ...currentRows, ...incomingRows }
    : null;
  for (const [key, incomingRow] of Object.entries(incomingRows)) {
    const rowKey = key as MachineFlockRowId;
    const currentRow = currentRows[rowKey];
    if (
      currentRow &&
      currentRow.key[0] === 'acpCapability' &&
      incomingRow.key[0] === 'acpCapability' &&
      !shouldPreferIncomingAcpCapabilityRow(currentRow, incomingRow)
    ) {
      merged ??= { ...incomingRows };
      merged[rowKey] = currentRow;
    }
  }
  return merged ?? incomingRows;
}

export const setMachineFlockRowsForMachineAtom = atom(
  null,
  (
    _get,
    set,
    update: {
      workspaceId: WorkspaceId | string;
      machineId: MachineId | string;
      rows: MachineFlockRowMap;
      mode?: 'replace' | 'merge';
      preserveExistingOnEmpty?: boolean;
    }
  ) => {
    set(machineFlockRowsByWorkspaceAtom, (previous) => {
      const workspaceKey = String(update.workspaceId);
      const machineKey = String(update.machineId);
      const workspaceRows = previous[workspaceKey] ?? {};
      const currentRows = workspaceRows[machineKey];
      const nextRows = currentRows
        ? mergeMachineFlockRowsPreservingCapabilities(
            currentRows,
            update.rows,
            update.mode === 'merge'
          )
        : update.rows;
      if (
        update.preserveExistingOnEmpty &&
        machineFlockRowsEmpty(update.rows) &&
        currentRows &&
        !machineFlockRowsEmpty(currentRows)
      ) {
        return previous;
      }
      // Hook bootstrap and explicit resync snapshots are guarded by the Flock
      // version before they reach the atom. Incremental event application
      // returns the previous map by identity when it is a no-op, so a whole-map
      // deep comparison here only repeats expensive renderer-main-thread work.
      if (currentRows === nextRows) {
        return previous;
      }
      return {
        ...previous,
        [workspaceKey]: {
          ...workspaceRows,
          [machineKey]: nextRows,
        },
      };
    });
  }
);

export const applyMachineFlockRowEventsForMachineAtom = atom(
  null,
  (
    get,
    set,
    update: {
      workspaceId: WorkspaceId | string;
      machineId: MachineId | string;
      events: readonly MachineFlockEvent[];
    }
  ) => {
    const workspaceKey = String(update.workspaceId);
    const machineKey = String(update.machineId);
    const workspaceRows = get(machineFlockRowsByWorkspaceAtom)[workspaceKey] ?? {};
    const currentRows = workspaceRows[machineKey] ?? EMPTY_MACHINE_FLOCK_ROWS;
    const nextRows = applyMachineFlockRowEvents(currentRows, update.events);
    set(setMachineFlockRowsForMachineAtom, {
      workspaceId: workspaceKey,
      machineId: machineKey,
      rows: nextRows,
    });
  }
);
