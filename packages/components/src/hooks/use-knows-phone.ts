import { useAtomValue } from 'jotai';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { namesPhone } from '@/lib/names-phone';
import { useE2eeDeviceNotes } from './use-e2ee-device-notes';
import { useE2eeManagementState } from './use-e2ee-management-state';

/** Whether a phone of this account already opens the workspace on screen, by the notes its
 * devices keep about themselves. `undefined` until its ledger is read; false while not
 * `active` and where no encrypted workspace is open. */
export function useKnowsPhone(
  runtime: Pick<E2eeWorkspaceRuntime, 'managementState'> | undefined,
  accountId: string,
  active: boolean
): boolean | undefined {
  const workspace = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId =
    active && workspace?.contentMode === 'e2ee' ? workspace.workspaceId : undefined;
  const notes = useE2eeDeviceNotes(workspaceId);
  const ledger = useE2eeManagementState(
    workspaceId ? runtime : undefined,
    accountId,
    workspaceId ?? ''
  );
  if (ledger === undefined) return undefined;
  const me = ledger?.devices.find((device) => device.self)?.cryptoUserId;
  return Boolean(
    me &&
    ledger?.devices.some(
      ({ cryptoUserId, deviceId }) =>
        cryptoUserId === me && deviceId && namesPhone(notes.get(deviceId)?.label ?? '')
    )
  );
}
