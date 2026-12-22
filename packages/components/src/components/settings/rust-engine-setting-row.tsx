import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { CompactRow } from './compact-layout';

type RustEngineView = Awaited<
  ReturnType<NonNullable<ReturnType<typeof getIpcServices>>['app']['getAppServerCutoverSwitch']>
>;

/** One switch moves the whole engine, so it always turns on every cutover module. */
const ALL_CUTOVER_MODULES = {
  workspaceMeta: true,
  roostSessions: true,
  todayBridge: true,
  e2eeRuntime: true,
};

/**
 * Desktop only: runs Lody on the Rust `lody-app-server`, with the local agent daemon
 * inside it. Main reports the setting available only on Nightly/Canary builds for
 * platforms that ship the binary; it reads the stored choice at startup, so a change
 * applies after a restart, and an environment variable, when set, decides instead.
 */
export function RustEngineSettingRow() {
  const { t } = useTranslation();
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
    'Runs the local agent and encrypted (E2EE) workspace keys on the experimental Rust engine, while the session list, chat content, and Today still use the current implementation. Plaintext cloud workspaces carry over automatically; local-only workspaces do not. Existing encrypted workspaces open after pairing this computer again or restoring from recovery; member management is not available in this mode yet.'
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
          void getIpcServices()
            ?.app.setAppServerCutoverEnabled({ enabled, modules: ALL_CUTOVER_MODULES })
            .then(setView);
        }}
      />
    </CompactRow>
  );
}
