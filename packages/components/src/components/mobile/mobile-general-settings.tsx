import { useMemo, useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useAtom, useAtomValue } from 'jotai';
import { Spinner } from '@lody/ui/spinner';
import { Switch } from '@lody/ui/switch';
import {
  botModeFeatureEnabledAtom,
  hiddenSidebarNavItemsAtom,
  iosLiveActivitiesEnabledAtom,
  mobileKeyboardActionAtom,
  prLinkOpenDestinationAtom,
  queuedMessageBehaviorAtom,
  sessionSidebarCodeChangesOnlyAtom,
  setSidebarNavItemVisibility,
  steerForceInterruptAtom,
  type CustomizableSidebarNavItem,
  type PrLinkOpenDestination,
} from '@/atoms';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import {
  MobileSettingsRow,
  MobileSettingsRowGroup,
  MobileSettingsSection,
} from '@/components/mobile/mobile-settings-row';
import {
  MobileInlinePickerCoordinator,
  MobileInlinePickerRowSlot,
  type MobileInlinePickerOption,
} from '@/components/mobile/mobile-inline-picker';
import { MobileSettingsFoldPanels } from './mobile-settings-fold-panels';
import { MobileSettingsPickerTrigger } from '@/components/mobile/mobile-settings-picker-trigger';
import { useNotificationSettings } from '@/components/settings/use-notification-settings';
import { isNativeAppShell, isNativeIOSAppShell } from '@/lib/native-platform';
import { ClearCacheConfirmDialog, useClearCache } from '@/components/settings/clear-cache';
import { useIsMobile } from '@/hooks/use-mobile';
import { isMobileKeyboardAction } from '@/lib/mobile-keyboard-action';
import { QueuedMessageBehaviorControl } from '@/components/settings/queued-message-behavior-control';
import { MobileGitCommitIdentitySection } from '@/components/settings/git-commit-identity-setting';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { useElectronAutoLaunch } from '@/hooks/use-electron-auto-launch';
// The theme tokens are imported by path, not by the `@/` alias: the StyleX
// compiler links a theme file on its own and does not follow bundler aliases.
import { themeColors } from '../../style/theme-colors.stylex';
import { themeFontWeight, themeSpace } from '../../style/theme-scale.stylex';
import { MobileAppearanceSettings } from './mobile-appearance-settings';
import { mobileSurface } from './surface';

const styles = stylex.create({
  queuedBehavior: { width: '100%', height: themeSpace[9] },
  /** A row's helper copy: one line per reason. */
  helper: { display: 'flex', flexDirection: 'column', gap: themeSpace[1] },
  /** The line that says a thing cannot be done. */
  helperError: { color: themeColors.destructive },
  /** The box a spinner sits in, so the row does not resize while it works. */
  spinnerBox: {
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[9],
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** A row's own label, in the row's weight. */
  rowLabel: {
    fontSize: '0.95rem',
    fontWeight: themeFontWeight.medium,
    lineHeight: 1.375,
  },
});

export function MobileGeneralSettings() {
  const { t } = useTranslation();
  const [mobileKeyboardAction, setMobileKeyboardAction] = useAtom(mobileKeyboardActionAtom);
  const [iosLiveActivitiesEnabled, setIosLiveActivitiesEnabled] = useAtom(
    iosLiveActivitiesEnabledAtom
  );
  const [sessionSidebarCodeChangesOnly, setSessionSidebarCodeChangesOnly] = useAtom(
    sessionSidebarCodeChangesOnlyAtom
  );
  const [queuedMessageBehavior, setQueuedMessageBehavior] = useAtom(queuedMessageBehaviorAtom);
  const [steerForceInterrupt, setSteerForceInterrupt] = useAtom(steerForceInterruptAtom);
  const [prLinkOpenDestination, setPrLinkOpenDestination] = useAtom(prLinkOpenDestinationAtom);
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const schedulesAllowed = useWorkspaceFeature('schedules');
  const [hiddenSidebarNavItems, setHiddenSidebarNavItems] = useAtom(hiddenSidebarNavItemsAtom);
  const hiddenSidebarNavSet = useMemo(
    () => new Set(hiddenSidebarNavItems),
    [hiddenSidebarNavItems]
  );
  const toggleSidebarNavItem = (item: CustomizableSidebarNavItem, visible: boolean) => {
    setHiddenSidebarNavItems(setSidebarNavItemVisibility(hiddenSidebarNavItems, item, visible));
  };
  const [preventSleepEnabled, setPreventSleepEnabled] = useState(true);
  const clearCache = useClearCache();
  const isMobile = useIsMobile();
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const autoLaunch = useElectronAutoLaunch(isElectron);
  const isNative = !isElectron && isNativeAppShell();
  const isNativeIOS = !isElectron && isNativeIOSAppShell();
  const showMobileInputSettings = isMobile || isNative;
  const selectedMobileKeyboardAction = isMobileKeyboardAction(mobileKeyboardAction)
    ? mobileKeyboardAction
    : 'send';
  const {
    notificationSupported,
    permissionStatus,
    permissionUnavailable,
    notificationsEnabled,
    pushClientReady,
    isProcessing,
    isSwitchDisabled,
    desktopHint,
    handleToggleNotifications,
  } = useNotificationSettings('mobile_settings');

  useEffect(() => {
    const services = getIpcServices();
    const getPreventSleepEnabled = services
      ? services.app.getPreventSleepEnabled.bind(services.app)
      : undefined;
    if (!isElectron || typeof window === 'undefined' || !getPreventSleepEnabled) {
      return undefined;
    }

    let active = true;
    void getPreventSleepEnabled().then((result) => {
      if (active && typeof result?.enabled === 'boolean') {
        setPreventSleepEnabled(result.enabled);
      }
    });
    return () => {
      active = false;
    };
  }, [isElectron]);

  const permissionLabel = useMemo(() => {
    if (isElectron && !notificationsEnabled && permissionStatus !== 'denied') {
      return t('settings.notifications.disabledDesktop');
    }
    switch (permissionStatus) {
      case 'granted':
        return t('settings.notifications.permissionGranted');
      case 'denied':
        return t(
          isElectron
            ? 'settings.notifications.permissionDeniedStatusDesktop'
            : isNative
              ? 'settings.notifications.permissionDeniedStatusNative'
              : 'settings.notifications.permissionDeniedStatus'
        );
      default:
        return t('settings.notifications.permissionDefault');
    }
  }, [isElectron, isNative, notificationsEnabled, permissionStatus, t]);

  const disableReason = useMemo(() => {
    if (!notificationSupported) {
      return t('settings.notifications.reason.notSupported');
    }
    if (!isElectron && !pushClientReady) {
      return t('settings.notifications.reason.notReady');
    }
    return undefined;
  }, [isElectron, notificationSupported, pushClientReady, t]);

  const keyboardActionOptions: MobileInlinePickerOption<'send' | 'newline'>[] = [
    {
      value: 'send',
      label: t('settings.input.mobileKeyboardAction.send'),
      searchText: String(t('settings.input.mobileKeyboardAction.send')),
    },
    {
      value: 'newline',
      label: t('settings.input.mobileKeyboardAction.newline'),
      searchText: String(t('settings.input.mobileKeyboardAction.newline')),
    },
  ];
  const selectedKeyboardActionLabel =
    selectedMobileKeyboardAction === 'send'
      ? t('settings.input.mobileKeyboardAction.send')
      : t('settings.input.mobileKeyboardAction.newline');
  const prLinkDestinationOptions: MobileInlinePickerOption<PrLinkOpenDestination>[] = [
    {
      value: 'built-in',
      label: t('settings.general.prLinkDestination.builtIn', 'PR panel'),
      searchText: String(t('settings.general.prLinkDestination.builtIn', 'PR panel')),
    },
    {
      value: 'browser',
      label: t('settings.general.prLinkDestination.browser', 'Default browser'),
      searchText: String(t('settings.general.prLinkDestination.browser', 'Default browser')),
    },
  ];
  const selectedPrLinkDestinationLabel =
    prLinkOpenDestination === 'browser'
      ? t('settings.general.prLinkDestination.browser', 'Default browser')
      : t('settings.general.prLinkDestination.builtIn', 'PR panel');

  return (
    <>
      <MobileSettingsFoldPanels
        upper={
          <>
            <MobileInlinePickerCoordinator>
              <MobileAppearanceSettings part="basic" />
              {/* Notifications surface above the keyboard-action row because
            users come here far more often to fix "I'm not getting
            notifications" than to flip the return-key behavior. */}
              <MobileSettingsSection>
                <MobileSettingsRow
                  label={
                    isElectron
                      ? t('settings.notifications.enableToggleDesktop')
                      : t('settings.notifications.enableToggle')
                  }
                  helper={
                    <div {...stylex.props(styles.helper)}>
                      <span>{permissionLabel}</span>
                      {disableReason && !isProcessing ? <span>{disableReason}</span> : null}
                      {isElectron && (permissionStatus === 'denied' || permissionUnavailable) ? (
                        <span>{desktopHint}</span>
                      ) : null}
                      {!notificationSupported ? (
                        <span {...stylex.props(styles.helperError)}>
                          {isElectron
                            ? t('settings.notifications.unsupportedDesktop')
                            : t('settings.notifications.unsupported')}
                        </span>
                      ) : null}
                    </div>
                  }
                >
                  {isProcessing ? (
                    <span {...stylex.props(styles.spinnerBox)}>
                      <Spinner size="small" label={t('common.loading', 'Loading...')} />
                    </span>
                  ) : (
                    <Switch
                      id="notification-toggle"
                      checked={notificationsEnabled}
                      disabled={isSwitchDisabled}
                      onCheckedChange={(checked) => {
                        void handleToggleNotifications(checked);
                      }}
                    />
                  )}
                </MobileSettingsRow>
              </MobileSettingsSection>

              {isNativeIOS ? (
                <MobileSettingsSection title={t('settings.liveActivities.title', 'Dynamic Island')}>
                  <MobileSettingsRow
                    searchId="pref-ios-live-activities"
                    label={t('settings.liveActivities.enableToggle', 'Enable Dynamic Island')}
                    helper={t(
                      'settings.liveActivities.description',
                      'Show running conversations and permission requests in Live Activities.'
                    )}
                  >
                    <Switch
                      id="ios-live-activities-toggle"
                      checked={iosLiveActivitiesEnabled}
                      onCheckedChange={setIosLiveActivitiesEnabled}
                    />
                  </MobileSettingsRow>
                </MobileSettingsSection>
              ) : null}

              {showMobileInputSettings ? (
                <MobileSettingsSection title={t('settings.input.title')}>
                  <MobileInlinePickerRowSlot>
                    <MobileSettingsRow
                      searchId="pref-mobile-keyboard-action"
                      label={t('settings.input.mobileKeyboardAction.label')}
                    >
                      <MobileSettingsPickerTrigger
                        id="settings-keyboard-action"
                        ariaLabel={String(t('settings.input.mobileKeyboardAction.label'))}
                        value={selectedMobileKeyboardAction}
                        options={keyboardActionOptions}
                        onChange={(value) => {
                          if (isMobileKeyboardAction(value)) {
                            setMobileKeyboardAction(value);
                          }
                        }}
                        triggerLabel={selectedKeyboardActionLabel}
                      />
                    </MobileSettingsRow>
                  </MobileInlinePickerRowSlot>
                </MobileSettingsSection>
              ) : null}
            </MobileInlinePickerCoordinator>
          </>
        }
        lower={
          <>
            <MobileSettingsSection title={t('settings.general.sessions.title', 'Sessions')}>
              <MobileSettingsRowGroup>
                <MobileSettingsRow
                  label={t(
                    'settings.general.sessions.queuedMessageBehavior.label',
                    'Queued message behavior'
                  )}
                  helper={t(
                    'settings.general.sessions.queuedMessageBehavior.helper',
                    'Choose whether messages sent while the agent is working wait in the queue or steer the active response.'
                  )}
                  stack
                >
                  <QueuedMessageBehaviorControl
                    value={queuedMessageBehavior}
                    onChange={setQueuedMessageBehavior}
                    xstyle={styles.queuedBehavior}
                  />
                </MobileSettingsRow>
                {queuedMessageBehavior === 'guide' ? (
                  <MobileSettingsRow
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
                      aria-label={t(
                        'settings.general.sessions.queuedMessageBehavior.forceInterrupt.label',
                        "Force interrupt and send when steering isn't supported"
                      )}
                      checked={steerForceInterrupt}
                      onCheckedChange={setSteerForceInterrupt}
                    />
                  </MobileSettingsRow>
                ) : null}
                <MobileInlinePickerCoordinator>
                  <MobileInlinePickerRowSlot>
                    <MobileSettingsRow
                      label={t('settings.general.prLinkDestination.label', 'Pull request links')}
                      helper={t(
                        'settings.general.prLinkDestination.helper',
                        'Where pull request links open by default.'
                      )}
                    >
                      <MobileSettingsPickerTrigger
                        id="settings-pr-link-destination"
                        ariaLabel={String(
                          t('settings.general.prLinkDestination.label', 'Pull request links')
                        )}
                        value={prLinkOpenDestination}
                        options={prLinkDestinationOptions}
                        onChange={(value) => {
                          if (value === 'built-in' || value === 'browser') {
                            setPrLinkOpenDestination(value);
                          }
                        }}
                        triggerLabel={selectedPrLinkDestinationLabel}
                      />
                    </MobileSettingsRow>
                  </MobileInlinePickerRowSlot>
                </MobileInlinePickerCoordinator>
                <MobileSettingsRow
                  label={t(
                    'settings.general.sessions.codeOnlyLineChanges.label',
                    'Show code-only line changes'
                  )}
                >
                  <Switch
                    id="session-sidebar-code-changes-only-toggle"
                    checked={sessionSidebarCodeChangesOnly}
                    onCheckedChange={setSessionSidebarCodeChangesOnly}
                  />
                </MobileSettingsRow>
                <MobileSettingsRow
                  label={
                    <p {...stylex.props(styles.rowLabel)}>{t('settings.cache.clearCache.label')}</p>
                  }
                  helper={t('settings.cache.clearCache.description')}
                  onClick={() => clearCache.setDialogOpen(true)}
                  trailing={
                    <ChevronRight {...stylex.props(mobileSurface.chevron)} aria-hidden="true" />
                  }
                />
              </MobileSettingsRowGroup>
            </MobileSettingsSection>

            <MobileSettingsSection title={t('settings.general.sections.sidebar', 'Sidebar')}>
              <MobileSettingsRowGroup>
                {botModeEnabled ? (
                  <MobileSettingsRow label={t('bot.nav', 'Bot')}>
                    <Switch
                      id="mobile-sidebar-nav-bot-toggle"
                      aria-label={t('bot.nav', 'Bot')}
                      checked={!hiddenSidebarNavSet.has('bot')}
                      onCheckedChange={(checked) => toggleSidebarNavItem('bot', checked)}
                    />
                  </MobileSettingsRow>
                ) : null}
                {!isMobile ? (
                  <MobileSettingsRow label={t('today.nav', 'Today')}>
                    <Switch
                      id="mobile-sidebar-nav-today-toggle"
                      aria-label={t('today.nav', 'Today')}
                      checked={!hiddenSidebarNavSet.has('today')}
                      onCheckedChange={(checked) => toggleSidebarNavItem('today', checked)}
                    />
                  </MobileSettingsRow>
                ) : null}
                <MobileSettingsRow label={t('prs.nav', 'Pull Requests')}>
                  <Switch
                    id="mobile-sidebar-nav-prs-toggle"
                    aria-label={t('prs.nav', 'Pull Requests')}
                    checked={!hiddenSidebarNavSet.has('prs')}
                    onCheckedChange={(checked) => toggleSidebarNavItem('prs', checked)}
                  />
                </MobileSettingsRow>
                {schedulesAllowed ? (
                  <MobileSettingsRow label={t('schedules.title', 'Schedules')}>
                    <Switch
                      id="mobile-sidebar-nav-schedules-toggle"
                      aria-label={t('schedules.title', 'Schedules')}
                      checked={!hiddenSidebarNavSet.has('schedules')}
                      onCheckedChange={(checked) => toggleSidebarNavItem('schedules', checked)}
                    />
                  </MobileSettingsRow>
                ) : null}
              </MobileSettingsRowGroup>
            </MobileSettingsSection>

            <MobileGitCommitIdentitySection />

            {isElectron && (
              <MobileSettingsSection title={t('settings.general.autoLaunch.title', 'Startup')}>
                <MobileSettingsRowGroup>
                  <MobileSettingsRow
                    label={t('settings.general.autoLaunch.label', 'Launch at startup')}
                  >
                    {autoLaunch.enabledLoading ? (
                      <span {...stylex.props(styles.spinnerBox)}>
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
                  </MobileSettingsRow>
                  <MobileSettingsRow
                    label={t(
                      'settings.general.autoLaunch.hideWindowLabel',
                      'Hide window on auto-launch'
                    )}
                    helper={t(
                      'settings.general.autoLaunch.hideWindowHelper',
                      'Keep the main window hidden when Lody starts automatically after sign-in'
                    )}
                  >
                    {autoLaunch.hideWindowLoading ? (
                      <span {...stylex.props(styles.spinnerBox)}>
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
                  </MobileSettingsRow>
                  <MobileSettingsRow
                    label={t('settings.general.preventSleep.label', 'Prevent sleep')}
                  >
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
                  </MobileSettingsRow>
                </MobileSettingsRowGroup>
              </MobileSettingsSection>
            )}
            <MobileAppearanceSettings part="display" />
          </>
        }
      />
      <ClearCacheConfirmDialog
        open={clearCache.dialogOpen}
        onOpenChange={clearCache.setDialogOpen}
        isClearing={clearCache.isClearing}
        onConfirm={() => void clearCache.confirmClear()}
      />
    </>
  );
}
