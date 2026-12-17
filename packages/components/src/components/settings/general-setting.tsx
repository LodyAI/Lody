import { useId, useMemo, useState, useEffect, useCallback, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  GetNotificationPermissionStatusResult,
  OpenSystemNotificationSettingsResult,
} from '@lody/shared';
import { ChevronRight, Trash2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { Spinner } from '@lody/ui/spinner';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { Select } from '@lody/ui/select';
import { toast } from '@/lib/toast';
import {
  electronSessionCompletionNotificationsEnabledAtom,
  electronSuppressMobilePushWhenFocusedAtom,
  mobileKeyboardActionAtom,
  prRemoteImagesEnabledAtom,
  queuedMessageBehaviorAtom,
  sessionSidebarCodeChangesOnlyAtom,
  steerForceInterruptAtom,
  userAtom,
} from '@/atoms';
import { useAtom, useAtomValue } from 'jotai';
import { usePlatformCapability } from '@lody/platform/react';
import { CompactRow, CompactSection } from './compact-layout';
import { settingContainerClass } from '.';
import { DesktopAppearanceSettings } from './appearance-setting';
import { ConversationSearchSettingRow } from './conversation-search-setting-row';
import { NativeEngineSettingRow } from './native-engine-setting-row';
import {
  getPushPermissionState,
  getPushSubscriptionOptedIn,
  initPush,
} from '@/lib/push-notifications';
import { isNativeAppShell } from '@/lib/native-platform';
import { usePostHog } from '@/lib/posthog-context';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { ClearCacheConfirmDialog, useClearCache } from './clear-cache';
import { useIsMobile } from '@/hooks/use-mobile';
import { isMobileKeyboardAction } from '@/lib/mobile-keyboard-action';
import { MobileGeneralSettings } from '@/components/mobile/mobile-general-settings';
import { PathLaunchersSettings } from './path-launchers-setting';
import { QueuedMessageBehaviorControl } from './queued-message-behavior-control';
import { CliDaemonSetting } from './cli-daemon-setting';
import { GitCommitIdentitySection } from './git-commit-identity-setting';
import { SettingsSubpageRow } from './settings-subpage-row';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { useElectronAutoLaunch } from '@/hooks/use-electron-auto-launch';

const styles = stylex.create({
  /** A row a deep link can land on, clear of the sticky header above it. */
  anchor: { scrollMarginTop: '96px' },
  /** A select takes a fixed column on a wide panel and the row on a narrow one. */
  select: { width: { default: '100%', '@media (min-width: 640px)': '220px' } },
  helperLines: { display: 'flex', flexDirection: 'column', gap: '2px' },
  error: { color: colors.destructive },
  /** Holds a switch's place while its state loads, so the row does not jump. */
  switchSlot: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '20px',
  },
  icon: { width: '14px', height: '14px', flexShrink: 0 },
  advancedToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    alignSelf: 'flex-start',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 500,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
  },
  advancedChevron: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    transitionProperty: 'transform',
    transitionDuration: '120ms',
  },
  advancedChevronOpen: { transform: 'rotate(90deg)' },
});

type ElectronPlatform = 'darwin' | 'win32' | 'linux' | 'unknown';

type ElectronNotificationPermissionStatusResult = GetNotificationPermissionStatusResult;

function normalizeElectronPlatform(platform: string | undefined): ElectronPlatform {
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') {
    return platform;
  }
  return 'unknown';
}

function getDesktopNotificationHintKey(platform: ElectronPlatform): string {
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

/**
 * Fetches a boolean "enabled" Electron setting from the main process on mount and
 * feeds it into local state. No-op outside Electron or before the preload bridge
 * exposes the getter. Shared by the prevent-sleep and run-local-agent toggles.
 */
function useElectronEnabledSetting(
  isElectron: boolean,
  apiMethod: 'getPreventSleepEnabled' | 'getCliAutoStartEnabled',
  setEnabled: (enabled: boolean) => void
) {
  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }
    const services = getIpcServices();
    if (!isElectron || !services) {
      return undefined;
    }
    const getter =
      apiMethod === 'getPreventSleepEnabled'
        ? services.app.getPreventSleepEnabled.bind(services.app)
        : services.cli.getAutoStartEnabled.bind(services.cli);

    let active = true;
    void getter().then((result) => {
      if (active && typeof result?.enabled === 'boolean') {
        setEnabled(result.enabled);
      }
    });
    return () => {
      active = false;
    };
  }, [isElectron, apiMethod, setEnabled]);
}

/**
 * 通用设置页面组件
 * 包含通知、输入和桌面客户端设置，支持移动端响应式布局
 */
export function GeneralSettingsComponent() {
  const { t } = useTranslation();
  const preferenceId = useId();
  const codeChangesLabelId = `${preferenceId}-code-changes-label`;
  const codeChangesHelperId = `${preferenceId}-code-changes-helper`;
  const steerForceInterruptLabelId = `${preferenceId}-steer-force-interrupt-label`;
  const steerForceInterruptHelperId = `${preferenceId}-steer-force-interrupt-helper`;
  const prImagesLabelId = `${preferenceId}-pr-images-label`;
  const prImagesHelperId = `${preferenceId}-pr-images-helper`;
  const notificationLabelId = `${preferenceId}-notification-label`;
  const notificationHelperId = `${preferenceId}-notification-helper`;
  const postHog = usePostHog();
  const user = useAtomValue(userAtom);
  const [electronCompletionNotificationsEnabled, setElectronCompletionNotificationsEnabled] =
    useAtom(electronSessionCompletionNotificationsEnabledAtom);
  const [suppressMobilePushWhenFocused, setSuppressMobilePushWhenFocused] = useAtom(
    electronSuppressMobilePushWhenFocusedAtom
  );
  const mobilePushAvailable = usePlatformCapability('notifications');
  const [mobileKeyboardAction, setMobileKeyboardAction] = useAtom(mobileKeyboardActionAtom);
  const [sessionSidebarCodeChangesOnly, setSessionSidebarCodeChangesOnly] = useAtom(
    sessionSidebarCodeChangesOnlyAtom
  );
  const [queuedMessageBehavior, setQueuedMessageBehavior] = useAtom(queuedMessageBehaviorAtom);
  const [steerForceInterrupt, setSteerForceInterrupt] = useAtom(steerForceInterruptAtom);
  const [prImagesEnabled, setPrImagesEnabled] = useAtom(prRemoteImagesEnabledAtom);
  const [preventSleepEnabled, setPreventSleepEnabled] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [cliAutoStartEnabled, setCliAutoStartEnabled] = useState(true);
  const [cliAutoStartLoading, setCliAutoStartLoading] = useState(false);
  const clearCache = useClearCache();
  const isMobile = useIsMobile();
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const autoLaunch = useElectronAutoLaunch(isElectron && !isMobile);
  const isNative = !isElectron && isNativeAppShell();
  const showMobileInputSettings = isMobile || isNative;
  const selectedMobileKeyboardAction = isMobileKeyboardAction(mobileKeyboardAction)
    ? mobileKeyboardAction
    : 'send';
  // `Select.Value` reads the label of the current value from `items`, not from
  // the rows, so the list is stated once and drives both.
  const mobileKeyboardActionOptions = useMemo(
    () => [
      { value: 'send', label: t('settings.input.mobileKeyboardAction.send') },
      { value: 'newline', label: t('settings.input.mobileKeyboardAction.newline') },
    ],
    [t]
  );
  const electronPlatform = useMemo(() => {
    if (!isElectron || typeof window === 'undefined') {
      return 'unknown';
    }
    return normalizeElectronPlatform(window.__LODY_PLATFORM__?.os);
  }, [isElectron]);
  const [notificationSupported, setNotificationSupported] = useState(isNative);
  const [permissionStatus, setPermissionStatus] = useState<NotificationPermission>('default');
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [pushClientReady, setPushReady] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const isSwitchDisabled = isElectron
    ? !notificationSupported || isProcessing
    : !notificationSupported || !pushClientReady || isProcessing;

  const readElectronNotificationPermission =
    useCallback(async (): Promise<ElectronNotificationPermissionStatusResult> => {
      if (typeof window === 'undefined') {
        return {
          supported: false,
          permission: 'default',
          source: 'renderer',
          error: 'Window is not available',
        };
      }

      const rendererSupported = 'Notification' in window && typeof Notification === 'function';
      const rendererPermission: NotificationPermission = rendererSupported
        ? Notification.permission
        : 'default';

      const services = getIpcServices();
      const reader = services
        ? services.notifications.getPermissionStatus.bind(services.notifications)
        : undefined;
      if (reader) {
        try {
          const result = await reader();
          if (
            result &&
            typeof result === 'object' &&
            typeof result.supported === 'boolean' &&
            (result.permission === 'granted' ||
              result.permission === 'denied' ||
              result.permission === 'default')
          ) {
            if (
              result.supported &&
              result.source === 'renderer' &&
              result.permission === 'default'
            ) {
              return {
                ...result,
                supported: rendererSupported,
                permission: rendererPermission,
              };
            }
            return result;
          }
        } catch (error) {
          return {
            supported: false,
            permission: 'default',
            source: 'renderer',
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      return {
        supported: rendererSupported,
        permission: rendererPermission,
        source: 'renderer',
      };
    }, []);

  const readPushSubscriptionEnabled = useCallback(async (): Promise<boolean | undefined> => {
    if (typeof window === 'undefined' || isElectron) {
      return undefined;
    }

    const pushClient = await initPush().catch(() => null);
    if (!pushClient) {
      return undefined;
    }
    return getPushSubscriptionOptedIn(pushClient);
  }, [isElectron]);

  const syncNotificationPermission = useCallback(async () => {
    if (typeof window === 'undefined') {
      return;
    }

    if (isElectron) {
      const result = await readElectronNotificationPermission();
      setNotificationSupported(result.supported);
      setPermissionStatus(result.permission);
      setNotificationsEnabled(
        result.supported &&
          result.permission === 'granted' &&
          electronCompletionNotificationsEnabled
      );
      return;
    }

    if (isNative) {
      // notificationSupported is seeded from isNative, so it is already true here.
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
    setNotificationSupported(supported);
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

    const webPushSubscriptionEnabled = await readPushSubscriptionEnabled();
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
    setNotificationsEnabled((previous) => previous);
  }, [
    electronCompletionNotificationsEnabled,
    isElectron,
    isNative,
    pushClientReady,
    readElectronNotificationPermission,
    readPushSubscriptionEnabled,
  ]);

  useEffect(() => {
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
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [syncNotificationPermission]);

  useEffect(() => {
    if (!isElectron) {
      return undefined;
    }
    void syncNotificationPermission();
    return undefined;
  }, [electronCompletionNotificationsEnabled, isElectron, syncNotificationPermission]);

  useEffect(() => {
    if (isElectron || !pushClientReady) {
      return undefined;
    }
    void syncNotificationPermission();
    return undefined;
  }, [isElectron, pushClientReady, syncNotificationPermission]);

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

  useElectronEnabledSetting(isElectron, 'getPreventSleepEnabled', setPreventSleepEnabled);
  useElectronEnabledSetting(isElectron, 'getCliAutoStartEnabled', setCliAutoStartEnabled);

  const desktopHint = useMemo(() => {
    return t(getDesktopNotificationHintKey(electronPlatform));
  }, [electronPlatform, t]);

  // The switch already says whether notifications are on. The helper speaks
  // only when something stops them from working, and says what to do about it.
  const notificationProblem = useMemo((): ReactNode => {
    if (!notificationSupported) {
      return (
        <span {...stylex.props(styles.error)}>
          {isElectron
            ? t('settings.notifications.unsupportedDesktop')
            : t('settings.notifications.unsupported')}
        </span>
      );
    }
    if (permissionStatus === 'denied') {
      const status = t(
        isElectron
          ? 'settings.notifications.permissionDeniedStatusDesktop'
          : isNative
            ? 'settings.notifications.permissionDeniedStatusNative'
            : 'settings.notifications.permissionDeniedStatus'
      );
      if (!isElectron) return status;
      return (
        <span {...stylex.props(styles.helperLines)}>
          <span>{status}</span>
          <span>{desktopHint}</span>
        </span>
      );
    }
    if (!isElectron && !pushClientReady && !isProcessing) {
      return t('settings.notifications.reason.notReady');
    }
    return undefined;
  }, [
    desktopHint,
    isElectron,
    isNative,
    isProcessing,
    notificationSupported,
    pushClientReady,
    permissionStatus,
    t,
  ]);

  const openSystemNotificationSettings =
    useCallback(async (): Promise<OpenSystemNotificationSettingsResult> => {
      if (typeof window === 'undefined') {
        return { opened: false, platform: 'unknown', error: 'Window is not available' };
      }

      const services = getIpcServices();
      const opener = services
        ? services.notifications.openSystemSettings.bind(services.notifications)
        : undefined;
      if (!opener) {
        return {
          opened: false,
          platform: window.__LODY_PLATFORM__?.os ?? 'unknown',
          error: 'openSystemNotificationSettings is not available',
        };
      }

      try {
        return await opener();
      } catch (error) {
        return {
          opened: false,
          platform: window.__LODY_PLATFORM__?.os ?? 'unknown',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }, []);

  const handleToggleNotifications = async (checked: boolean) => {
    if (!notificationSupported) {
      return;
    }

    const previousValue = notificationsEnabled;
    const previousElectronEnabled = electronCompletionNotificationsEnabled;
    setIsProcessing(true);

    try {
      if (isElectron) {
        if (!checked) {
          setElectronCompletionNotificationsEnabled(false);
          setNotificationsEnabled(false);
          return;
        }

        const initialPermission = await readElectronNotificationPermission();
        setNotificationSupported(initialPermission.supported);
        setPermissionStatus(initialPermission.permission);
        if (!initialPermission.supported) {
          setElectronCompletionNotificationsEnabled(false);
          setNotificationsEnabled(false);
          toast.error(t('settings.notifications.unsupportedDesktop'));
          return;
        }

        let currentPermission = initialPermission.permission;
        if (
          currentPermission !== 'granted' &&
          typeof Notification === 'function' &&
          typeof Notification.requestPermission === 'function'
        ) {
          try {
            currentPermission = await Notification.requestPermission();
            setPermissionStatus(currentPermission);
          } catch {
            currentPermission = initialPermission.permission;
          }
        }

        if (currentPermission !== 'granted') {
          setElectronCompletionNotificationsEnabled(false);
          setNotificationsEnabled(false);
          const openResult = await openSystemNotificationSettings();
          toast.error(t('settings.notifications.permissionDenied'), {
            description: openResult.opened
              ? t('settings.notifications.permissionDeniedDescriptionDesktopOpened', {
                  hint: desktopHint,
                })
              : t('settings.notifications.permissionDeniedDescriptionDesktop', {
                  hint: desktopHint,
                }),
          });
          return;
        }

        setElectronCompletionNotificationsEnabled(true);
        setNotificationsEnabled(true);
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
          source: 'settings',
        });

        const result = (await pushClient.Notifications.requestPermission()) ? 'granted' : 'denied';
        setPermissionStatus(result);

        if (result !== 'granted') {
          // push/permission_denied (spec §8f.3, P1, tier A).
          capturePostHogEvent(postHog, 'push/permission_denied', {
            surface: pushSurface,
            source: 'settings',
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
          source: 'settings',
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
            source: 'settings',
          });
          capturePostHogEvent(postHog, 'push/token_registered', {
            surface: pushSurface,
            source: 'settings',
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
      if (isElectron) {
        setElectronCompletionNotificationsEnabled(previousElectronEnabled);
        void syncNotificationPermission();
      } else if (isNative) {
        void syncNotificationPermission();
      } else if (typeof window !== 'undefined' && notificationSupported) {
        setPermissionStatus(Notification.permission);
      }
      setNotificationsEnabled(previousValue);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleToggleCliAutoStart = async (checked: boolean) => {
    if (!isElectron || !getIpcServices()) {
      return;
    }

    const previous = cliAutoStartEnabled;
    setCliAutoStartEnabled(checked);
    setCliAutoStartLoading(true);
    try {
      const result = await getIpcServices()!.cli.setAutoStartEnabled(checked);
      if (result?.ok && typeof result.enabled === 'boolean') {
        setCliAutoStartEnabled(result.enabled);
      } else {
        setCliAutoStartEnabled(previous);
        toast.error(
          t('settings.general.cliAutoStart.toggleFailed', 'Failed to update local agent setting')
        );
      }
    } catch {
      setCliAutoStartEnabled(previous);
      toast.error(
        t('settings.general.cliAutoStart.toggleFailed', 'Failed to update local agent setting')
      );
    } finally {
      setCliAutoStartLoading(false);
    }
  };

  if (isMobile) return <MobileGeneralSettings />;

  return (
    <>
      <div className={settingContainerClass}>
        {showMobileInputSettings ? (
          <CompactSection title={t('settings.input.title')}>
            <CompactRow label={t('settings.input.mobileKeyboardAction.label')}>
              <Select.Root
                items={mobileKeyboardActionOptions}
                value={selectedMobileKeyboardAction}
                onValueChange={(value) => {
                  if (isMobileKeyboardAction(value)) {
                    setMobileKeyboardAction(value);
                  }
                }}
              >
                <div {...stylex.props(styles.select)}>
                  <Select.Trigger>
                    <Select.Value />
                  </Select.Trigger>
                </div>
                <Select.Content>
                  {mobileKeyboardActionOptions.map((option) => (
                    <Select.Item key={option.value} value={option.value}>
                      {option.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            </CompactRow>
          </CompactSection>
        ) : null}

        <DesktopAppearanceSettings part="basic" />

        {/* Settings are grouped by what they are about, so no group is one row
          and no row needs a sentence to say where it applies. */}
        <CompactSection title={t('settings.general.sections.conversations', 'Conversations')}>
          <CompactRow
            label={t(
              'settings.general.sessions.queuedMessageBehavior.label',
              'Queued message behavior'
            )}
            info={t(
              'settings.general.sessions.queuedMessageBehavior.helper',
              'For messages you send while the agent is working.'
            )}
          >
            <QueuedMessageBehaviorControl
              value={queuedMessageBehavior}
              onChange={setQueuedMessageBehavior}
            />
          </CompactRow>
          {queuedMessageBehavior === 'guide' ? (
            <CompactRow
              labelId={steerForceInterruptLabelId}
              helperId={steerForceInterruptHelperId}
              label={t(
                'settings.general.sessions.queuedMessageBehavior.forceInterrupt.label',
                "Force interrupt and send when steering isn't supported"
              )}
              helper={t(
                'settings.general.sessions.queuedMessageBehavior.forceInterrupt.helper',
                'For protocols that do not support mid-run steering, cancel the active turn and send your message instead of waiting for it to finish.'
              )}
            >
              <Switch
                id="steer-force-interrupt-toggle"
                aria-labelledby={steerForceInterruptLabelId}
                aria-describedby={steerForceInterruptHelperId}
                checked={steerForceInterrupt}
                onCheckedChange={setSteerForceInterrupt}
              />
            </CompactRow>
          ) : null}
          <ConversationSearchSettingRow />
          <CompactRow
            labelId={notificationLabelId}
            helperId={notificationHelperId}
            label={
              isElectron
                ? t('settings.notifications.enableToggleDesktop')
                : t('settings.notifications.enableToggle')
            }
            helper={notificationProblem}
            alignTop={notificationProblem != null}
          >
            {isProcessing ? (
              <span {...stylex.props(styles.switchSlot)}>
                <Spinner size="small" label={t('common.loading', 'Loading...')} />
              </span>
            ) : (
              <Switch
                id="notification-toggle"
                aria-labelledby={notificationLabelId}
                aria-describedby={notificationProblem != null ? notificationHelperId : undefined}
                checked={notificationsEnabled}
                disabled={isSwitchDisabled}
                onCheckedChange={(checked) => {
                  void handleToggleNotifications(checked);
                }}
              />
            )}
          </CompactRow>
          {isElectron && mobilePushAvailable && (
            <CompactRow
              label={t(
                'settings.general.suppressMobilePushWhenFocused.label',
                'Pause phone notifications while using this computer'
              )}
              info={t(
                'settings.general.suppressMobilePushWhenFocused.helper',
                'While Lody is focused on this computer, finished tasks skip your phone. Permission requests and questions still notify.'
              )}
            >
              <Switch
                id="suppress-mobile-push-when-focused-toggle"
                checked={suppressMobilePushWhenFocused}
                onCheckedChange={setSuppressMobilePushWhenFocused}
              />
            </CompactRow>
          )}
          <SettingsSubpageRow tabId="keyboard-shortcuts" />
        </CompactSection>
        {isElectron && (
          <CompactSection title={t('settings.general.sections.thisComputer', 'This computer')}>
            <div id="cli-auto-start" {...stylex.props(styles.anchor)}>
              <CompactRow
                label={t('settings.general.cliAutoStart.label', 'Run local agent')}
                info={t(
                  'settings.general.cliAutoStart.helper',
                  'Turn off to use Lody only to control agents on other machines.'
                )}
              >
                {cliAutoStartLoading ? (
                  <span {...stylex.props(styles.switchSlot)}>
                    <Spinner size="small" label={t('common.loading', 'Loading...')} />
                  </span>
                ) : (
                  <Switch
                    id="cli-auto-start-toggle"
                    checked={cliAutoStartEnabled}
                    onCheckedChange={(checked) => {
                      void handleToggleCliAutoStart(checked);
                    }}
                  />
                )}
              </CompactRow>
            </div>
            <AutoLaunchSettingRows autoLaunch={autoLaunch} />
            <div id="path-launchers" {...stylex.props(styles.anchor)}>
              <PathLaunchersSettings isElectron={isElectron} platform={electronPlatform} inline />
            </div>
          </CompactSection>
        )}

        <button
          type="button"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
          {...stylex.props(styles.advancedToggle)}
        >
          <ChevronRight
            aria-hidden="true"
            {...stylex.props(styles.advancedChevron, advancedOpen && styles.advancedChevronOpen)}
          />
          {t('settings.general.sections.advanced', 'Advanced')}
        </button>
        {advancedOpen ? (
          <>
            <DesktopAppearanceSettings part="display" />
            <CompactSection title={t('settings.general.sections.other', 'Other')}>
              <CompactRow
                labelId={codeChangesLabelId}
                helperId={codeChangesHelperId}
                label={t(
                  'settings.general.sessions.codeOnlyLineChanges.label',
                  'Show code-only line changes'
                )}
                helper={t(
                  'settings.general.sessions.codeOnlyLineChanges.helper',
                  'Sidebar line counts skip docs, tests, and dev config.'
                )}
              >
                <Switch
                  id="session-sidebar-code-changes-only-toggle"
                  aria-labelledby={codeChangesLabelId}
                  aria-describedby={codeChangesHelperId}
                  checked={sessionSidebarCodeChangesOnly}
                  onCheckedChange={setSessionSidebarCodeChangesOnly}
                />
              </CompactRow>
              {isElectron ? (
                <>
                  <div id="prevent-sleep" {...stylex.props(styles.anchor)}>
                    <CompactRow label={t('settings.general.preventSleep.label', 'Prevent sleep')}>
                      <Switch
                        id="prevent-sleep-toggle"
                        checked={preventSleepEnabled}
                        onCheckedChange={(checked) => {
                          void (async () => {
                            setPreventSleepEnabled(checked);
                            const result =
                              await getIpcServices()?.app.setPreventSleepEnabled(checked);
                            if (typeof result?.enabled === 'boolean') {
                              setPreventSleepEnabled(result.enabled);
                            }
                          })();
                        }}
                      />
                    </CompactRow>
                  </div>
                  <CompactRow
                    labelId={prImagesLabelId}
                    helperId={prImagesHelperId}
                    label={t('settings.general.prImages.label', 'Automatically load PR images')}
                    helper={t(
                      'settings.general.prImages.helper',
                      'When off, load images individually. Image websites can see your IP address.'
                    )}
                  >
                    <Switch
                      aria-labelledby={prImagesLabelId}
                      aria-describedby={prImagesHelperId}
                      checked={prImagesEnabled === true}
                      onCheckedChange={setPrImagesEnabled}
                    />
                  </CompactRow>
                  <CliDaemonSetting />
                  <NativeEngineSettingRow />
                </>
              ) : null}
              <CompactRow
                label={t('settings.cache.clearCache.label')}
                info={t('settings.cache.clearCache.description')}
              >
                <Button
                  variant="secondary"
                  size="small"
                  onClick={() => clearCache.setDialogOpen(true)}
                >
                  <Trash2 {...stylex.props(styles.icon)} />
                  {t('settings.cache.clearCache.button')}
                </Button>
              </CompactRow>
            </CompactSection>
            <GitCommitIdentitySection />
          </>
        ) : null}
      </div>
      <ClearCacheConfirmDialog
        open={clearCache.dialogOpen}
        onOpenChange={clearCache.setDialogOpen}
        isClearing={clearCache.isClearing}
        onConfirm={() => void clearCache.confirmClear()}
      />
    </>
  );
}

type AutoLaunchState = Pick<
  ReturnType<typeof useElectronAutoLaunch>,
  | 'supported'
  | 'enabled'
  | 'hideWindowOnAutoLaunch'
  | 'loading'
  | 'enabledLoading'
  | 'hideWindowLoading'
  | 'updateEnabled'
  | 'updateHideWindow'
>;

/**
 * Launch at startup, and the one setting that only means something once it
 * is on. A switch that cannot be used here says why under its name, and the
 * name steps back with it, so an off switch and an unavailable one never look
 * alike. The operating system decides whether Lody can register as a login
 * item (the main process supports macOS and Windows), and hiding the window
 * only applies to a launch at startup.
 */
export function AutoLaunchSettingRows({ autoLaunch }: { autoLaunch: AutoLaunchState }) {
  const { t } = useTranslation();
  // Still reading the state is not "unavailable": say nothing until it is known.
  const unsupported = !autoLaunch.supported && !autoLaunch.enabledLoading;
  const needsLaunch = autoLaunch.supported && !autoLaunch.enabled;
  const unsupportedReason = t(
    'settings.general.autoLaunch.unsupported',
    'Available on macOS and Windows only.'
  );
  return (
    <>
      <CompactRow
        label={t('settings.general.autoLaunch.label', 'Launch at startup')}
        helper={unsupported ? unsupportedReason : undefined}
        disabled={unsupported}
      >
        {autoLaunch.enabledLoading ? (
          <span {...stylex.props(styles.switchSlot)}>
            <Spinner size="small" label={t('common.loading', 'Loading...')} />
          </span>
        ) : (
          <Switch
            id="auto-launch-toggle"
            checked={autoLaunch.enabled}
            disabled={!autoLaunch.supported || autoLaunch.loading}
            onCheckedChange={(checked) => {
              void autoLaunch.updateEnabled(checked);
            }}
          />
        )}
      </CompactRow>
      <CompactRow
        label={t('settings.general.autoLaunch.hideWindowLabel', 'Hide window on auto-launch')}
        helper={
          unsupported
            ? unsupportedReason
            : needsLaunch
              ? t(
                  'settings.general.autoLaunch.hideWindowNeedsLaunch',
                  'Applies once Launch at startup is on.'
                )
              : undefined
        }
        disabled={unsupported || needsLaunch}
      >
        {autoLaunch.hideWindowLoading ? (
          <span {...stylex.props(styles.switchSlot)}>
            <Spinner size="small" label={t('common.loading', 'Loading...')} />
          </span>
        ) : (
          <Switch
            id="auto-launch-hide-window-toggle"
            checked={autoLaunch.hideWindowOnAutoLaunch}
            disabled={!autoLaunch.enabled || autoLaunch.loading}
            onCheckedChange={(checked) => {
              void autoLaunch.updateHideWindow(checked);
            }}
          />
        )}
      </CompactRow>
    </>
  );
}
