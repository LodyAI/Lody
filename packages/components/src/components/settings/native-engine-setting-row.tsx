import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePlatformCapability } from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import type { NativeEngineSwitchView } from '@lody/shared/electron-ipc';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { CompactRow } from './compact-layout';
import { isNativeEngineSettingVisible } from './native-engine-setting-visibility';

/**
 * Desktop only: the experimental native engine. Desktop main reads the stored
 * choice at startup, so a change applies after a restart; a remote "disabled"
 * (cloud builds) or an environment variable, when set, decides instead.
 */
export function NativeEngineSettingRow() {
  const { t } = useTranslation();
  const cloud = usePlatformCapability('cloudSync');
  const [view, setView] = useState<NativeEngineSwitchView | null>(null);

  useEffect(() => {
    let active = true;
    void getIpcServices()
      ?.app.getNativeEngineSwitch()
      .then((next) => {
        if (active) setView(next);
      });
    return () => {
      active = false;
    };
  }, []);

  if (
    !view ||
    !isNativeEngineSettingVisible({
      desktop: true,
      engaged: view.enabled || view.setting === true,
    })
  )
    return null;
  const remoteOff = view.remoteDisabled === true;
  const locked = remoteOff || view.source === 'environment';
  const checked = remoteOff ? false : locked ? view.enabled : (view.setting ?? false);
  const label = t('settings.nativeEngine.label', 'Experimental: native engine');
  const scope = cloud
    ? t(
        'settings.nativeEngine.helperCloud',
        'Encrypted workspaces sync through the native engine on this computer.'
      )
    : t(
        'settings.nativeEngine.helperLocal',
        'Workspace data on this computer is stored by the native engine.'
      );
  const status = remoteOff
    ? t('settings.nativeEngine.remote', 'Turned off by Lody for now.')
    : locked
      ? t('settings.nativeEngine.environment', 'Set by an environment variable.')
      : view.restartRequired
        ? t('settings.nativeEngine.restartPending', 'Restart Lody to apply this change.')
        : t('settings.nativeEngine.restartNote', 'Changes apply after Lody restarts.');

  return (
    <CompactRow label={label} helper={`${scope} ${status}`} disabled={locked}>
      {view.restartRequired ? (
        <Button
          variant="secondary"
          size="small"
          onClick={() => void getIpcServices()?.app.relaunchForNativeEngine()}
        >
          {t('settings.nativeEngine.restart', 'Restart now')}
        </Button>
      ) : null}
      <Switch
        checked={checked}
        disabled={locked}
        aria-label={label}
        onCheckedChange={(enabled) => {
          void getIpcServices()?.app.setNativeEngineEnabled(enabled).then(setView);
        }}
      />
    </CompactRow>
  );
}
