import type { ScheduleRegistryRow, ScheduleRuntimeRow } from '@lody/shared';

export function matchingScheduleRuntime(
  row: ScheduleRegistryRow,
  runtimes: readonly ScheduleRuntimeRow[]
): ScheduleRuntimeRow | undefined {
  return runtimes.find(
    (runtime) =>
      runtime.scheduleId === row.scheduleId &&
      runtime.machineId === row.machineId &&
      runtime.activationId === row.activationId &&
      runtime.observedDefinitionFingerprint === row.definitionFingerprint
  );
}

/** `matchingScheduleRuntime` for many rows: one pass over the runtimes. */
export function indexScheduleRuntimes(runtimes: readonly ScheduleRuntimeRow[]) {
  const key = (id: string, machine: string, activation: string, fingerprint: string) =>
    `${id}\u0000${machine}\u0000${activation}\u0000${fingerprint}`;
  const byKey = new Map<string, ScheduleRuntimeRow>();
  for (const runtime of runtimes) {
    const k = key(
      runtime.scheduleId,
      runtime.machineId,
      runtime.activationId,
      runtime.observedDefinitionFingerprint
    );
    if (!byKey.has(k)) byKey.set(k, runtime);
  }
  return (row: ScheduleRegistryRow) =>
    byKey.get(key(row.scheduleId, row.machineId, row.activationId, row.definitionFingerprint));
}
