import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePlatformCapability } from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { writeLastLocalWorkspace } from '@/lib/app-composition';
import { CompactRow } from './compact-layout';

type RustEngineView = Awaited<
  ReturnType<NonNullable<ReturnType<typeof getIpcServices>>['app']['getAppServerCutoverSwitch']>
>;

/**
 * Desktop only: runs Lody on the Rust `lody-app-server`, with the local agent daemon
 * inside it. Main reports the setting available only on Nightly/Canary builds for
 * platforms that ship the binary; it reads the stored choice at startup, so a change
 * applies after a restart, and an environment variable, when set, decides instead.
 */
export function RustEngineSettingRow() {
  const { t } = useTranslation();
  const cloudAccount = usePlatformCapability('cloudAccount');
  const [view, setView] = useState<RustEngineView | null>(null);

  useEffect(() => {
    let active = true;
    void getIpcServices()
      ?.app.getAppServerCutoverSwitch()
      .then((next) => {
        if (active) setView(next);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!view?.settingAvailable) return null;
  const locked = view.nextSource === 'environment';
  const label = t('settings.rustEngine.label', 'Use Rust engine (experimental)');
  const status = locked
    ? t(
        'settings.rustEngine.environment',
        'Set by the LODY_DESKTOP_APP_SERVER environment variable.'
      )
    : view.restartRequired
      ? t('settings.rustEngine.restartPending', 'Restart Lody to apply this change.')
      : t('settings.rustEngine.restartNote', 'Changes apply after Lody restarts.');
  const helper = `${t(
    'settings.rustEngine.helper',
    'Runs the local agent, sessions, chats, Today, sync, and encryption on the experimental Rust engine. It keeps its own copy of your data: cloud workspaces download again, local-only workspaces do not carry over, and encrypted workspaces open after pairing this computer again or restoring from recovery. Changes that have not been uploaded stay with the engine that made them.'
  )} ${status}`;

  return (
    <CompactRow label={label} helper={helper} disabled={locked}>
      {view.restartRequired ? (
        <Button
          variant="secondary"
          size="small"
          onClick={() => void getIpcServices()?.app.relaunchForAppServerCutover()}
        >
          {t('settings.rustEngine.restart', 'Restart now')}
        </Button>
      ) : null}
      <Switch
        checked={view.nextEnabled}
        disabled={locked}
        aria-label={label}
        onCheckedChange={(enabled) => {
          if (enabled && cloudAccount) {
            writeLastLocalWorkspace(null);
          }
          void getIpcServices()?.app.setAppServerCutoverEnabled(enabled).then(setView);
        }}
      />
    </CompactRow>
  );
}
