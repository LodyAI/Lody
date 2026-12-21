import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtom, useAtomValue } from 'jotai';
import type { GetNotificationPermissionStatusResult } from '@lody/shared/electron-ipc';
import { electronSessionCompletionNotificationsEnabledAtom, userAtom } from '@/atoms';
import { isElectronRenderer, isMacOSElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { isNativeAppShell } from '@/lib/native-platform';
import { usePostHog } from '@/lib/posthog-context';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { toast } from '@/lib/toast';
import {
  getPushPermissionState,
  getPushSubscriptionOptedIn,
  initPush,
} from '@/lib/push-notifications';

type DesktopStatus = GetNotificationPermissionStatusResult;

function desktopHintKey(platform: string | undefined) {
  switch (platform) {
    case 'darwin':
      return 'settings.notifications.desktopHint.darwin';
    case 'win32':
      return 'settings.notifications.desktopHint.win32';
    case 'linux':
      return 'settings.notifications.desktopHint.linux';
    default:
      return 'settings.notifications.desktopHint.unknown';
  }
}

async function readDesktopPermission(): Promise<DesktopStatus> {
  const status = await getIpcServices()
    ?.notifications.getPermissionStatus()
    .catch(() => undefined);
  if (status?.source === 'system' || status?.supported === false) return status;
  // The Chromium page can have permission while the app is blocked. Never use
  // its answer to recover from a missing or older macOS permission bridge.
  if (isMacOSElectronRenderer()) {
    return { supported: true, permission: 'default', source: 'system', error: 'unavailable' };
  }
  const supported = typeof Notification === 'function';
  return {
    supported,
    permission: supported ? Notification.permission : 'default',
    source: 'renderer',
  };
}

export function useNotificationSettings(source: 'settings' | 'mobile_settings') {
  const { t } = useTranslation();
  const isElectron = isElectronRenderer();
  const isNative = !isElectron && isNativeAppShell();
  const postHog = usePostHog();
  const user = useAtomValue(userAtom);
  const [desktopEnabled, setDesktopEnabled] = useAtom(
    electronSessionCompletionNotificationsEnabledAtom
  );
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus>();
  const desktopRead = useRef(0);
  const mounted = useRef(false);
  const enableOnGrant = useRef(false);
  const [pushSupported, setPushSupported] = useState(isNative);
  const [pushPermission, setPermissionStatus] = useState<NotificationPermission>('default');
  const [pushEnabled, setNotificationsEnabled] = useState(false);
  const [pushClientReady, setPushReady] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const notificationSupported = isElectron ? desktopStatus?.supported !== false : pushSupported;
  const busy = isProcessing || (isElectron && !desktopStatus);
  const permissionStatus = isElectron ? (desktopStatus?.permission ?? 'default') : pushPermission;
  const desktopHint = isElectron
    ? t(desktopHintKey(window.__LODY_PLATFORM__?.os), { appName: desktopStatus?.appName ?? 'Lody' })
    : '';

  const syncNotificationPermission = useCallback(async () => {
    if (typeof window === 'undefined') return;
    if (isElectron) {
      const read = ++desktopRead.current;
      const status = await readDesktopPermission();
      if (read !== desktopRead.current) return;
      setDesktopStatus(status);
      if (enableOnGrant.current && status.permission === 'granted') {
        enableOnGrant.current = false;
        setDesktopEnabled(true);
      }
      return;
    }

    if (isNative) {
      try {
        const pushClient = await initPush();
        const supported = Boolean(pushClient);
        setPushReady(supported);

        if (!pushClient) {
          setPermissionStatus('default');
          setNotificationsEnabled(false);
          return;
        }

        const currentPermission = await getPushPermissionState(pushClient);
        setPermissionStatus(currentPermission);
        if (currentPermission !== 'granted') {
          setNotificationsEnabled(false);
          return;
        }

        const pushSubscriptionEnabled = await getPushSubscriptionOptedIn(pushClient);
        setNotificationsEnabled(pushSubscriptionEnabled ?? false);
      } catch (error) {
        console.error('Failed to sync native notification permission', error);
        setPushReady(false);
        setPermissionStatus('default');
        setNotificationsEnabled(false);
      }
      return;
    }

    const supported = 'Notification' in window && typeof Notification === 'function';
    setPushSupported(supported);
    if (!supported) {
      setPermissionStatus('default');
      setNotificationsEnabled(false);
      return;
    }

    const currentPermission = Notification.permission;
    setPermissionStatus(currentPermission);
    if (currentPermission !== 'granted') {
      setNotificationsEnabled(false);
      return;
    }

    const pushClient = await initPush().catch(() => null);
    const webPushSubscriptionEnabled = pushClient
      ? await getPushSubscriptionOptedIn(pushClient)
      : undefined;
    if (typeof webPushSubscriptionEnabled === 'boolean') {
      setNotificationsEnabled(webPushSubscriptionEnabled);
      return;
    }

    if (!pushClientReady) {
      // Web push status is managed by Push subscription state, not browser permission only.
      setNotificationsEnabled(false);
      return;
    }

    // Keep the previous state if SDK state is temporarily unavailable.
  }, [isElectron, isNative, pushClientReady, setDesktopEnabled]);

  useEffect(() => {
    mounted.current = true;
    void syncNotificationPermission();

    if (typeof window === 'undefined') {
      return undefined;
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void syncNotificationPermission();
      }
    };

    const handleWindowFocus = () => {
      void syncNotificationPermission();
    };

    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      mounted.current = false;
      desktopRead.current++;
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [syncNotificationPermission]);

  useEffect(() => {
    if (typeof window === 'undefined' || window.__LODY_ELECTRON__ === true) {
      return undefined;
    }

    let active = true;
    void initPush()
      .then((pushClient) => {
        if (!active || !pushClient?.Notifications) {
          return;
        }
        setPushReady(true);
      })
      .catch((error: unknown) => {
        if (!active) {
          return;
        }
        setPushReady(false);
        console.error('Push init failed', error);
      });

    return () => {
      active = false;
    };
  }, [isElectron]);

  async function toggleDesktop(checked: boolean) {
    // Invalidate focus reads started before this click or during the system prompt.
    desktopRead.current++;
    enableOnGrant.current = false;
    if (!checked) {
      setDesktopEnabled(false);
      return;
    }

    const initial = await readDesktopPermission();
    if (!mounted.current) return;
    const service = getIpcServices()?.notifications;
    let status = initial;
    const askSystem =
      initial.source === 'system' && initial.permission === 'default' && !initial.error;
    if (initial.supported && askSystem && service) {
      status = await service.requestPermission();
    } else if (
      initial.supported &&
      initial.source === 'renderer' &&
      initial.permission !== 'granted' &&
      typeof Notification.requestPermission === 'function'
    ) {
      status = {
        ...initial,
        permission: await Notification.requestPermission().catch(() => initial.permission),
      };
    }

    if (!mounted.current) return;
    desktopRead.current++;
    setDesktopStatus(status);
    if (!status.supported) {
      toast.error(t('settings.notifications.unsupportedDesktop'));
      return;
    }
    if (status.permission === 'granted') {
      setDesktopEnabled(true);
      return;
    }
    // Respect a fresh refusal. The next explicit attempt opens the correct
    // app's settings because macOS won't present the same prompt twice.
    if (askSystem) return;
    enableOnGrant.current = true;
    const opened = await service?.openSystemSettings().catch(() => undefined);
    if (!opened?.opened) {
      toast.error(t('settings.notifications.desktopSettingsUnavailable', { hint: desktopHint }));
    }
  }

  const handleToggleNotifications = async (checked: boolean) => {
    if (!notificationSupported || busy) return;
    setIsProcessing(true);
    try {
      if (isElectron) {
        await toggleDesktop(checked);
        return;
      }

      if (!pushClientReady) {
        toast.error(t('settings.notifications.notReady'));
        return;
      }

      const pushClient = await initPush();
      if (!pushClient?.Notifications) {
        toast.error(t('settings.notifications.notReady'));
        return;
      }

      if (checked) {
        const pushSurface = isNative ? 'native' : 'web';
        // push/permission_prompt_shown (spec §8f.3, P0, tier A): the Push
        // OS permission prompt is about to be requested from settings.
        capturePostHogEvent(postHog, 'push/permission_prompt_shown', {
          surface: pushSurface,
          source,
        });

        const result = (await pushClient.Notifications.requestPermission()) ? 'granted' : 'denied';
        setPermissionStatus(result);

        if (result !== 'granted') {
          // push/permission_denied (spec §8f.3, P1, tier A).
          capturePostHogEvent(postHog, 'push/permission_denied', {
            surface: pushSurface,
            source,
          });
          toast.error(t('settings.notifications.permissionDenied'), {
            description: t('settings.notifications.permissionDeniedDescription'),
          });
          setNotificationsEnabled(false);
          return;
        }

        // push/permission_granted (spec §8f.3, P1, tier A).
        capturePostHogEvent(postHog, 'push/permission_granted', {
          surface: pushSurface,
          source,
        });

        if (user) {
          await pushClient.User.PushSubscription.optIn();
          await pushClient.login(user?.id);
          const registered = await getPushSubscriptionOptedIn(pushClient);
          setNotificationsEnabled(registered);
          if (!registered) throw new Error('Push registration was not confirmed');
          // push/subscribed + push/token_registered (spec §8f.3, P0/P0): the
          // backend confirmed this installation for the current login.
          // Never include the token in analytics.
          capturePostHogEvent(postHog, 'push/subscribed', {
            surface: pushSurface,
            source,
          });
          capturePostHogEvent(postHog, 'push/token_registered', {
            surface: pushSurface,
            source,
          });
        }
      } else {
        await pushClient.User.PushSubscription.optOut();
        setNotificationsEnabled(false);
      }
    } catch (error) {
      console.error('Failed to toggle notifications', error);
      toast.error(t('settings.notifications.error'), {
        description: t('settings.notifications.errorDescription'),
      });
      if (isElectron || isNative) {
        void syncNotificationPermission();
      } else if (notificationSupported) {
        setPermissionStatus(Notification.permission);
      }
      setNotificationsEnabled(pushEnabled);
    } finally {
      setIsProcessing(false);
    }
  };

  return {
    notificationSupported,
    permissionStatus,
    permissionUnavailable: isElectron && !!desktopStatus?.error,
    notificationsEnabled: isElectron
      ? notificationSupported && permissionStatus === 'granted' && desktopEnabled
      : pushEnabled,
    pushClientReady,
    isProcessing: busy,
    isSwitchDisabled: !notificationSupported || busy || (!isElectron && !pushClientReady),
    desktopHint,
    handleToggleNotifications,
  };
}
