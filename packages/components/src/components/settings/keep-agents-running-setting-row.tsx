import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@lody/ui/spinner';
import { Switch } from '@lody/ui/switch';
import { useElectronCliDaemon } from '@/hooks/use-electron-cli-daemon';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';
import { CompactRow } from './compact-layout';

/**
 * Desktop only: run local agents in the standalone daemon, so quitting,
 * restarting or updating the app does not stop them.
 */
export function KeepAgentsRunningSettingRow() {
  const { t } = useTranslation();
  const { state } = useElectronCliDaemon();
  const [view, setView] = useState<{ supported: boolean; enabled: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    void getIpcServices()
      ?.cli.getKeepAgentsRunning()
      .then((next) => {
        if (active) setView(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  if (!view?.supported) return null;

  const save = async (enabled: boolean) => {
    const previous = view;
    setView({ ...view, enabled });
    setSaving(true);
    const result = await getIpcServices()
      ?.cli.setKeepAgentsRunning(enabled)
      .catch(() => undefined);
    setView({ ...previous, enabled: result?.enabled ?? previous.enabled });
    setSaving(false);
    if (!result?.ok) {
      toast.error(
        t('settings.general.keepAgentsRunning.toggleFailed', 'Failed to update background agents'),
        { description: result?.error }
      );
    }
  };

  const label = t('settings.general.keepAgentsRunning.label', 'Keep agents running after quitting');
  // The app falls back to its own process when the daemon cannot start.
  const daemonUnavailable = view.enabled && !saving && state?.runtimeOwnership === 'owned';

  return (
    <div id="keep-agents-running">
      <CompactRow
        label={label}
        disabled={state?.localAgentEnabled === false}
        info={t(
          'settings.general.keepAgentsRunning.info',
          'Agents run in a separate background process. Quitting, restarting or updating Lody does not stop them. Changing this setting restarts the local agent.'
        )}
        helper={
          daemonUnavailable
            ? t(
                'settings.general.keepAgentsRunning.unavailable',
                'The background process could not start. Agents stop when Lody quits. Restart the daemon to try again.'
              )
            : undefined
        }
      >
        {saving ? <Spinner size="small" label={t('common.loading', 'Loading...')} /> : null}
        <Switch
          id="keep-agents-running-toggle"
          aria-label={label}
          checked={view.enabled}
          disabled={saving || state?.localAgentEnabled === false}
          onCheckedChange={(enabled) => void save(enabled)}
        />
      </CompactRow>
    </div>
  );
}
