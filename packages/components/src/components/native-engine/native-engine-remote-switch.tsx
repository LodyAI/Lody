import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { usePlatform, usePlatformCapability, usePlatformSession } from '@lody/platform/react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';

/**
 * Cloud desktop only: hands the remote native engine switch to main, which caches
 * it for offline starts. When the remote switch turns a running native engine
 * off, the next start takes the safe write-back path; this asks for that restart.
 */
export function NativeEngineRemoteSwitch() {
  const supported = usePlatformCapability('cloudSync');
  return supported ? <RemoteSwitchReporter /> : null;
}

function RemoteSwitchReporter() {
  const { t } = useTranslation();
  const session = usePlatformSession();
  const remote = usePlatform().cloudApi?.useOptionalAuthenticatedQuery?.(
    cloudOperations.nativeEngine.getSwitch,
    session.status === 'authenticated' ? {} : 'skip'
  );
  const disabled = remote?.data?.disabled;

  useEffect(() => {
    if (disabled === undefined) return undefined;
    let active = true;
    void getIpcServices()
      ?.app.reportNativeEngineRemote(disabled)
      .then((view) => {
        if (!active || !view.enabled || !view.restartRequired || view.nextSource !== 'remote')
          return;
        toast.warning(
          t(
            'nativeEngine.remoteDisabled.title',
            'Restart Lody to finish turning off the native engine'
          ),
          {
            id: 'native-engine-remote-disabled',
            duration: 0,
            description: t(
              'nativeEngine.remoteDisabled.description',
              'Lody turned off the experimental native engine. Your data is kept and moves back on restart.'
            ),
            action: {
              label: t('settings.nativeEngine.restart', 'Restart now'),
              onClick: () => void getIpcServices()?.app.relaunchForNativeEngine(),
            },
          }
        );
      });
    return () => {
      active = false;
    };
  }, [disabled, t]);

  return null;
}
