import { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import type { MachineId } from '@lody/shared';
import { getIpcServices, onIpcEvent, sendIpc } from '@/lib/electron-ipc-client';
import {
  enableLocalAgentAndWaitForReady,
  type EnableLocalAgentResult,
  type LocalAgentControlPort,
} from '@/lib/local-agent-enable';
import { toast } from '@/lib/toast';
import { localAgentEnabledAtom } from '@/atoms/local-probe';
import { useOpenSettings } from './use-open-settings';

const PROGRESS_TOAST_ID = 'local-agent-enable';

function createElectronLocalAgentControlPort(): LocalAgentControlPort | null {
  const services = getIpcServices();
  if (!services) return null;
  return {
    setEnabled: (enabled) => services.cli.setAutoStartEnabled(enabled),
    getState: () => services.cli.getState(),
    subscribe: (listener) => {
      const unsubscribe = onIpcEvent('cli.state', listener);
      sendIpc('cli.subscribe', null);
      return unsubscribe;
    },
    setTimer: (callback, delayMs) => {
      const handle = window.setTimeout(callback, delayMs);
      return () => window.clearTimeout(handle);
    },
  };
}

export type EnableLocalAgent = {
  /** True while the local agent is being turned on and the retry has not finished. */
  starting: boolean;
  /**
   * Turns **Run local agent** on, waits for it to report ready, then runs
   * `retry` once with the local machine id. Failures are reported in a toast
   * that links to the setting.
   */
  enableThenRetry: (retry: (machineId: MachineId) => Promise<void>) => Promise<boolean>;
  /** Reports a failed action and offers to turn the local agent on and retry it. */
  offer: (args: { title: string; retry: (machineId: MachineId) => Promise<void> }) => void;
  openSetting: () => void;
};

export function useEnableLocalAgent(
  createPort: () => LocalAgentControlPort | null = createElectronLocalAgentControlPort
): EnableLocalAgent {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const [starting, setStarting] = useState(false);

  const openSetting = useCallback(() => openSettings('preferences'), [openSettings]);

  const failureMessage = useCallback(
    (result: Extract<EnableLocalAgentResult, { ok: false }>) => {
      if (result.reason === 'toggle_failed') {
        return t('localAgent.enable.toggleFailed', "Couldn't turn on the local agent.");
      }
      if (result.reason === 'timeout') {
        return t('localAgent.enable.timeout', "The local agent didn't start in time.");
      }
      return t('localAgent.enable.failed', "The local agent couldn't start.");
    },
    [t]
  );

  const enableThenRetry = useCallback(
    async (retry: (machineId: MachineId) => Promise<void>) => {
      const port = createPort();
      if (!port) return false;
      setStarting(true);
      toast(t('localAgent.enable.starting', 'Starting the local agent…'), {
        id: PROGRESS_TOAST_ID,
        duration: 0,
      });
      try {
        const result = await enableLocalAgentAndWaitForReady(port);
        if (!result.ok) {
          toast.error(failureMessage(result), {
            id: PROGRESS_TOAST_ID,
            duration: 0,
            description: result.message,
            action: {
              label: t('localAgent.enable.openSettings', 'Open settings'),
              onClick: openSetting,
            },
          });
          return false;
        }
        toast.dismiss(PROGRESS_TOAST_ID);
        await retry(result.machineId);
        return true;
      } finally {
        setStarting(false);
      }
    },
    [createPort, failureMessage, openSetting, t]
  );

  const offer = useCallback(
    ({ title, retry }: { title: string; retry: (machineId: MachineId) => Promise<void> }) => {
      toast.error(title, {
        id: PROGRESS_TOAST_ID,
        duration: 0,
        description: (
          <>
            {t(
              'localAgent.disabled.description',
              'Run local agent is off, so this computer cannot run agents or open its folders.'
            )}{' '}
            <Button
              type="button"
              variant="link"
              size="small"
              onClick={() => {
                toast.dismiss(PROGRESS_TOAST_ID);
                openSetting();
              }}
            >
              {t('localAgent.enable.openSettings', 'Open settings')}
            </Button>
          </>
        ),
        action: {
          label: t('localAgent.enable.action', 'Turn on local agent'),
          onClick: () => {
            void enableThenRetry(retry).catch((error: unknown) => {
              toast.error(error instanceof Error ? error.message : String(error), {
                id: PROGRESS_TOAST_ID,
              });
            });
          },
        },
      });
    },
    [enableThenRetry, openSetting, t]
  );

  return { starting, enableThenRetry, offer, openSetting };
}

/**
 * This computer's machine id while the desktop's **Run local agent** is off, so
 * machine lists can offer to turn it on. Null when the agent is on (even if it is
 * starting or unhealthy), outside the desktop, or before the first read. Display only.
 */
export function useLocalAgentOffMachineId(): MachineId | null {
  const localAgentEnabled = useAtomValue(localAgentEnabledAtom);
  const [machineId, setMachineId] = useState<MachineId | null>(null);
  useEffect(() => {
    setMachineId(null);
    const services = localAgentEnabled === false ? getIpcServices() : null;
    if (!services) return undefined;
    let cancelled = false;
    void services.cli
      .getDisabledLocalMachineId()
      .then((id) => {
        if (!cancelled) setMachineId(id ? (id as MachineId) : null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [localAgentEnabled]);
  return machineId;
}
