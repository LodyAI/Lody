import { useCallback, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { MachineId } from '@lody/shared';
import { settingsSelectedMachineIdAtom } from '@/atoms/settings';

/**
 * A machine requested through settings navigation wins over the user's manual
 * selection — but only once: a manual override made under that request holds
 * until a NEW request arrives. The override is remembered together with the
 * request it was made under, so this resolves at render time with no effect.
 */
export function resolveSelectedMachineId({
  requested,
  override,
  available,
  fallback,
}: {
  requested: MachineId | null;
  override: { request: MachineId | null; machineId: MachineId | null } | null;
  available: (machineId: MachineId) => boolean;
  fallback: MachineId | null;
}): MachineId | null {
  const effective = override && override.request === requested ? override.machineId : requested;
  if (effective && available(effective)) return effective;
  return fallback;
}

export function useRequestedMachineSelection({
  available,
  fallback,
}: {
  available: (machineId: MachineId) => boolean;
  fallback: MachineId | null;
}): [MachineId | null, (machineId: MachineId | null) => void] {
  const requested = useAtomValue(settingsSelectedMachineIdAtom);
  const [override, setOverride] = useState<{
    request: MachineId | null;
    machineId: MachineId | null;
  } | null>(null);
  const selected = resolveSelectedMachineId({ requested, override, available, fallback });
  const select = useCallback(
    (machineId: MachineId | null) => setOverride({ request: requested, machineId }),
    [requested]
  );
  return [selected, select];
}
