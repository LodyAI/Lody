import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { usePostHog } from '@/lib/posthog-context';
import { getIpcServices, type IpcServices } from '@/lib/electron-ipc-client';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { useLodyQueryClient } from '@/lib/query-client';
import {
  electronAutoLaunchQueryOptions,
  electronIpcQueryKeys,
  type ElectronAutoLaunchSnapshot,
} from '@/queries/settings';

type PendingAutoLaunchOperation = 'enabled' | 'hide-window' | null;
type AutoLaunchStatus = Awaited<ReturnType<IpcServices['app']['getAutoLaunchStatus']>>;

const DEFAULT_AUTO_LAUNCH: ElectronAutoLaunchSnapshot = {
  supported: false,
  enabled: false,
  hideWindowOnAutoLaunch: false,
};

export function useElectronAutoLaunch(isElectron: boolean) {
  const { t } = useTranslation();
  const postHog = usePostHog();
  const queryClient = useLodyQueryClient();
  const query = useQuery(electronAutoLaunchQueryOptions(isElectron), queryClient);
  const [pendingOperation, setPendingOperation] = useState<PendingAutoLaunchOperation>(null);

  const snapshot = isElectron && query.data ? query.data : DEFAULT_AUTO_LAUNCH;
  const reading = isElectron && query.isLoading;

  const updateStateFromResult = useCallback(
    (result: AutoLaunchStatus) => {
      queryClient.setQueryData<ElectronAutoLaunchSnapshot>(electronIpcQueryKeys.autoLaunch, {
        supported: Boolean(result.supported),
        enabled: Boolean(result.enabled),
        hideWindowOnAutoLaunch: Boolean(result.hideWindowOnAutoLaunch),
      });
    },
    [queryClient]
  );

  const updateEnabled = useCallback(
    async (checked: boolean) => {
      const services = getIpcServices();
      if (!isElectron || !services) return;

      setPendingOperation('enabled');
      await queryClient.cancelQueries({ queryKey: electronIpcQueryKeys.autoLaunch, exact: true });
      queryClient.setQueryData<ElectronAutoLaunchSnapshot>(
        electronIpcQueryKeys.autoLaunch,
        (prev) => ({
          ...(prev ?? DEFAULT_AUTO_LAUNCH),
          enabled: checked,
        })
      );
      try {
        const result = await services.app.setAutoLaunchEnabled(checked);
        updateStateFromResult(result);
        if (result.ok) {
          capturePostHogEvent(postHog, 'settings/changed', {
            key: 'launch_at_login',
            value: checked,
          });
        } else {
          toast.error(
            t('settings.general.autoLaunch.toggleFailed', 'Failed to update auto launch')
          );
        }
      } catch {
        queryClient.setQueryData<ElectronAutoLaunchSnapshot>(
          electronIpcQueryKeys.autoLaunch,
          (prev) => (prev ? { ...prev, enabled: !checked } : prev)
        );
        void queryClient.invalidateQueries({
          queryKey: electronIpcQueryKeys.autoLaunch,
          exact: true,
        });
        toast.error(t('settings.general.autoLaunch.toggleFailed', 'Failed to update auto launch'));
      } finally {
        setPendingOperation(null);
      }
    },
    [isElectron, postHog, queryClient, t, updateStateFromResult]
  );

  const updateHideWindow = useCallback(
    async (checked: boolean) => {
      const services = getIpcServices();
      if (!isElectron || !services) return;

      setPendingOperation('hide-window');
      await queryClient.cancelQueries({ queryKey: electronIpcQueryKeys.autoLaunch, exact: true });
      queryClient.setQueryData<ElectronAutoLaunchSnapshot>(
        electronIpcQueryKeys.autoLaunch,
        (prev) => ({
          ...(prev ?? DEFAULT_AUTO_LAUNCH),
          hideWindowOnAutoLaunch: checked,
        })
      );
      try {
        const result = await services.app.setAutoLaunchHideWindow(checked);
        updateStateFromResult(result);
        if (result.ok) {
          capturePostHogEvent(postHog, 'settings/changed', {
            key: 'launch_at_login_hidden',
            value: checked,
          });
        } else {
          toast.error(
            t(
              'settings.general.autoLaunch.hideWindowToggleFailed',
              'Failed to update hidden auto-launch'
            )
          );
        }
      } catch {
        queryClient.setQueryData<ElectronAutoLaunchSnapshot>(
          electronIpcQueryKeys.autoLaunch,
          (prev) => (prev ? { ...prev, hideWindowOnAutoLaunch: !checked } : prev)
        );
        void queryClient.invalidateQueries({
          queryKey: electronIpcQueryKeys.autoLaunch,
          exact: true,
        });
        toast.error(
          t(
            'settings.general.autoLaunch.hideWindowToggleFailed',
            'Failed to update hidden auto-launch'
          )
        );
      } finally {
        setPendingOperation(null);
      }
    },
    [isElectron, postHog, queryClient, t, updateStateFromResult]
  );

  const loading = reading || pendingOperation !== null;
  return {
    supported: snapshot.supported,
    enabled: snapshot.enabled,
    hideWindowOnAutoLaunch: snapshot.hideWindowOnAutoLaunch,
    loading,
    enabledLoading: reading || pendingOperation === 'enabled',
    hideWindowLoading: reading || pendingOperation === 'hide-window',
    updateEnabled,
    updateHideWindow,
  };
}
