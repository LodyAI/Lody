import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Toast } from '@lody/ui';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useRequestedDeviceName } from '@/components/e2ee/e2ee-device-note';
import { toastManager } from '@/lib/toast';
import { useNameList } from './use-name-list';
import { useOpenSettings } from './use-open-settings';

/** Long enough to read two names and still take it back. */
const SHOWN_MS = 10_000;

/** Says that a device was let in, with the way to its workspace's device list. */
export function useDeviceLetInToast(
  manager: ReturnType<typeof Toast.createManager> = toastManager
) {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const active = useAtomValue(activeWorkspaceRuntimeAtom);
  const listed = useNameList();
  const requestedName = useRequestedDeviceName();
  return (deviceName: string, workspaces: readonly { workspaceId: string; name: string }[]) => {
    // Remove opens only the current workspace’s devices. Name it even if it was last.
    const current = workspaces.find((item) => item.workspaceId === active?.workspaceId);
    const title = t('e2ee.letIn.done', {
      name: requestedName(deviceName),
      workspaces:
        workspaces.length > 2
          ? `${(current ?? workspaces[0]!).name} (${t('sidebar.filter.tooltipMore', { count: workspaces.length - 1 })})`
          : listed(workspaces),
    });
    manager.add({
      // The same news again updates the toast that is still there.
      id: title,
      title,
      type: 'success',
      timeout: SHOWN_MS,
      actionProps: current && {
        children: t('common.remove'),
        onClick: () => openSettings('encryption', { encryptionSection: 'devices' }),
      },
    });
  };
}
