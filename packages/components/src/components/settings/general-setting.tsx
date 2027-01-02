import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState, useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Trash2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { Select } from '@lody/ui/select';
import { toast } from '@/lib/toast';
import {
  botModeFeatureEnabledAtom,
  electronSuppressMobilePushWhenFocusedAtom,
  hiddenSidebarNavItemsAtom,
  localFileLinkModifierActionAtom,
  mobileKeyboardActionAtom,
  prLinkOpenDestinationAtom,
  prRemoteImagesEnabledAtom,
  queuedMessageBehaviorAtom,
  sessionSidebarCodeChangesOnlyAtom,
  setSidebarNavItemVisibility,
  steerForceInterruptAtom,
  type CustomizableSidebarNavItem,
  type PrLinkOpenDestination,
} from '@/atoms';
import { useAtom, useAtomValue } from 'jotai';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { usePlatformCapability } from '@lody/platform/react';
import { CompactRow, CompactSection } from './compact-layout';
import { settingsMaterial as material } from './material.stylex';
import { settingContainerClass } from '.';
import { DesktopAppearanceSettings } from './appearance-setting';
import { ConversationSearchSettingRow } from './conversation-search-setting-row';
import { NativeEngineSettingRow } from './native-engine-setting-row';
import { useNotificationSettings } from '@/components/settings/use-notification-settings';
import { isNativeAppShell } from '@/lib/native-platform';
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
import { useLodyQueryClient } from '@/lib/query-client';
import {
  electronCliAutoStartQueryOptions,
  electronIpcQueryKeys,
  electronPreventSleepQueryOptions,
} from '@/queries/settings';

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
    gap: space[1],
    alignSelf: 'flex-start',
    margin: 0,
    marginInlineStart: `calc(-1 * ${space[1.5]})`,
    paddingBlock: space[1],
    paddingInline: space[1.5],
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 4%)`,
    },
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 500,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    cursor: 'pointer',
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    scrollMarginTop: space[4],
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  advancedChevron: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
    transitionProperty: 'transform',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  advancedChevronOpen: { transform: 'rotate(90deg)' },
  advancedContent: {
    display: 'flex',
    flexDirection: 'column',
    gap: material.pageGap,
    minWidth: 0,
  },
});

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  let parent = element.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const { overflowY } = window.getComputedStyle(parent);
    if (
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      parent.scrollHeight > parent.clientHeight
    ) {
      return parent;
    }
    parent = parent.parentElement;
  }
  return null;
}

function scrollAdvancedIntoView(toggleEl: HTMLElement, contentEl: HTMLElement) {
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const behavior: ScrollBehavior = reducedMotion ? 'auto' : 'smooth';
  const scroller = findScrollContainer(toggleEl);
  if (scroller) {
    const scrollerRect = scroller.getBoundingClientRect();
    const toggleRect = toggleEl.getBoundingClientRect();
    const contentRect = contentEl.getBoundingClientRect();
    const topMargin = 16;
    const bottomMargin = 24;
    const maxScrollTop = Math.max(
      0,
      scroller.scrollTop + (toggleRect.top - scrollerRect.top) - topMargin
    );
    const overflowBottom = contentRect.bottom - (scrollerRect.bottom - bottomMargin);
    if (overflowBottom > 0) {
      const nextScrollTop = Math.min(scroller.scrollTop + overflowBottom, maxScrollTop);
      if (nextScrollTop > scroller.scrollTop) {
        if (typeof scroller.scrollTo === 'function') {
          scroller.scrollTo({ top: nextScrollTop, behavior });
        } else {
          scroller.scrollTop = nextScrollTop;
        }
      }
    }
    return;
  }
  if (typeof toggleEl.scrollIntoView === 'function') {
    toggleEl.scrollIntoView({ behavior, block: 'start' });
  }
}

/**
 * 通用设置页面组件
 * 包含通知、输入和桌面客户端设置，支持移动端响应式布局
 */
export function GeneralSettingsComponent() {
  return useIsMobile() ? <MobileGeneralSettings /> : <DesktopGeneralSettings />;
}

function DesktopGeneralSettings() {
  const { t } = useTranslation();
  const preferenceId = useId();
  const codeChangesLabelId = `${preferenceId}-code-changes-label`;
  const codeChangesHelperId = `${preferenceId}-code-changes-helper`;
  const steerForceInterruptLabelId = `${preferenceId}-steer-force-interrupt-label`;
  const steerForceInterruptHelperId = `${preferenceId}-steer-force-interrupt-helper`;
  const prImagesLabelId = `${preferenceId}-pr-images-label`;
  const prImagesHelperId = `${preferenceId}-pr-images-helper`;
  const localFileLinkModifierLabelId = `${preferenceId}-local-file-link-modifier-label`;
  const notificationLabelId = `${preferenceId}-notification-label`;
  const notificationHelperId = `${preferenceId}-notification-helper`;
  const sidebarBotLabelId = `${preferenceId}-sidebar-bot-label`;
  const sidebarTodayLabelId = `${preferenceId}-sidebar-today-label`;
  const sidebarPrsLabelId = `${preferenceId}-sidebar-prs-label`;
  const sidebarSchedulesLabelId = `${preferenceId}-sidebar-schedules-label`;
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
  const [prLinkOpenDestination, setPrLinkOpenDestination] = useAtom(prLinkOpenDestinationAtom);
  const [localFileLinkModifierAction, setLocalFileLinkModifierAction] = useAtom(
    localFileLinkModifierActionAtom
  );
  const [prImagesEnabled, setPrImagesEnabled] = useAtom(prRemoteImagesEnabledAtom);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedToggleRef = useRef<HTMLButtonElement>(null);
  const advancedContentRef = useRef<HTMLDivElement>(null);
  const [cliAutoStartLoading, setCliAutoStartLoading] = useState(false);
  const clearCache = useClearCache();
  const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const electronPlatform = isElectron ? window.__LODY_PLATFORM__?.os : 'unknown';
  const queryClient = useLodyQueryClient();
  const preventSleepQuery = useQuery(electronPreventSleepQueryOptions(isElectron), queryClient);
  const cliAutoStartQuery = useQuery(electronCliAutoStartQueryOptions(isElectron), queryClient);
  const preventSleepEnabled = preventSleepQuery.data ?? true;
  const cliAutoStartEnabled = cliAutoStartQuery.data ?? true;
  const autoLaunch = useElectronAutoLaunch(isElectron);
  const isNative = !isElectron && isNativeAppShell();
  const showMobileInputSettings = isNative;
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
  const prLinkDestinationOptions = useMemo(
    () => [
      {
        value: 'built-in' satisfies PrLinkOpenDestination,
        label: t('settings.general.prLinkDestination.builtIn', 'PR panel'),
      },
      {
        value: 'browser' satisfies PrLinkOpenDestination,
        label: t('settings.general.prLinkDestination.browser', 'Default browser'),
      },
    ],
    [t]
  );
  const localFileLinkModifierOptions = useMemo(
    () => [
      {
        value: 'default-app' as const,
        label: t('settings.general.localFileLinkModifier.defaultApp', 'System default app'),
      },
      {
        value: 'editor' as const,
        label: t('settings.general.localFileLinkModifier.editor', 'Selected editor'),
      },
      {
        value: 'built-in' as const,
        label: t('settings.general.localFileLinkModifier.builtIn', 'Built-in preview'),
      },
    ],
    [t]
  );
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
  } = useNotificationSettings('settings');

  useEffect(() => {
    if (!advancedOpen || typeof window === 'undefined') {
      return undefined;
    }
    const frameId = window.requestAnimationFrame(() => {
      const toggleEl = advancedToggleRef.current;
      const contentEl = advancedContentRef.current;
      if (toggleEl && contentEl) {
        scrollAdvancedIntoView(toggleEl, contentEl);
      }
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [advancedOpen]);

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
    if (permissionUnavailable) return desktopHint;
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
    permissionUnavailable,
    t,
  ]);

  const handleToggleCliAutoStart = async (checked: boolean) => {
    const services = getIpcServices();
    if (!isElectron || !services) {
      return;
    }

    setCliAutoStartLoading(true);
    await queryClient.cancelQueries({ queryKey: electronIpcQueryKeys.cliAutoStart, exact: true });
    queryClient.setQueryData<boolean>(electronIpcQueryKeys.cliAutoStart, checked);
    try {
      const result = await services.cli.setAutoStartEnabled(checked);
      if (result?.ok && typeof result.enabled === 'boolean') {
        queryClient.setQueryData<boolean>(electronIpcQueryKeys.cliAutoStart, result.enabled);
      } else {
        queryClient.setQueryData<boolean>(electronIpcQueryKeys.cliAutoStart, !checked);
        void queryClient.invalidateQueries({
          queryKey: electronIpcQueryKeys.cliAutoStart,
          exact: true,
        });
        toast.error(
          t('settings.general.cliAutoStart.toggleFailed', 'Failed to update local agent setting')
        );
      }
    } catch {
      queryClient.setQueryData<boolean>(electronIpcQueryKeys.cliAutoStart, !checked);
      void queryClient.invalidateQueries({
        queryKey: electronIpcQueryKeys.cliAutoStart,
        exact: true,
      });
      toast.error(
        t('settings.general.cliAutoStart.toggleFailed', 'Failed to update local agent setting')
      );
    } finally {
      setCliAutoStartLoading(false);
    }
  };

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
          <CompactRow
            label={t('settings.general.prLinkDestination.label', 'Pull request links')}
            info={t(
              'settings.general.prLinkDestination.helper',
              'Where pull request links open by default.'
            )}
          >
            <Select.Root
              items={prLinkDestinationOptions}
              value={prLinkOpenDestination}
              onValueChange={(value) => {
                if (value === 'built-in' || value === 'browser') {
                  setPrLinkOpenDestination(value);
                }
              }}
            >
              <div {...stylex.props(styles.select)}>
                <Select.Trigger>
                  <Select.Value />
                </Select.Trigger>
              </div>
              <Select.Content>
                {prLinkDestinationOptions.map((option) => (
                  <Select.Item key={option.value} value={option.value}>
                    {option.label}
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </CompactRow>
          {isElectron ? (
            <CompactRow
              labelId={localFileLinkModifierLabelId}
              label={
                electronPlatform === 'darwin'
                  ? t(
                      'settings.general.localFileLinkModifier.labelMac',
                      'Local file links (⌘+Click)'
                    )
                  : t(
                      'settings.general.localFileLinkModifier.labelOther',
                      'Local file links (Ctrl+Click)'
                    )
              }
              info={
                electronPlatform === 'darwin'
                  ? t(
                      'settings.general.localFileLinkModifier.helperMac',
                      'Action when you ⌘+Click a local file link on this computer. Plain click opens the built-in preview.'
                    )
                  : t(
                      'settings.general.localFileLinkModifier.helperOther',
                      'Action when you Ctrl+Click a local file link on this computer. Plain click opens the built-in preview.'
                    )
              }
            >
              <Select.Root
                items={localFileLinkModifierOptions}
                value={localFileLinkModifierAction}
                onValueChange={(value) => {
                  if (value === 'default-app' || value === 'editor' || value === 'built-in') {
                    try {
                      setLocalFileLinkModifierAction(value);
                    } catch {
                      toast.error(t('harness.defaults.saveFailed', 'Could not save this setting.'));
                    }
                  }
                }}
              >
                <div {...stylex.props(styles.select)}>
                  <Select.Trigger
                    id="local-file-link-modifier-action-select"
                    aria-labelledby={localFileLinkModifierLabelId}
                  >
                    <Select.Value />
                  </Select.Trigger>
                </div>
                <Select.Content>
                  {localFileLinkModifierOptions.map((option) => (
                    <Select.Item key={option.value} value={option.value}>
                      {option.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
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

        <CompactSection
          title={t('settings.general.sections.sidebar', 'Sidebar')}
          description={t(
            'settings.general.sidebar.description',
            'Choose which navigation items appear in the sidebar.'
          )}
        >
          {botModeEnabled ? (
            <CompactRow labelId={sidebarBotLabelId} label={t('bot.nav', 'Bot')}>
              <Switch
                id="sidebar-nav-bot-toggle"
                aria-labelledby={sidebarBotLabelId}
                checked={!hiddenSidebarNavSet.has('bot')}
                onCheckedChange={(checked) => toggleSidebarNavItem('bot', checked)}
              />
            </CompactRow>
          ) : null}
          <CompactRow labelId={sidebarTodayLabelId} label={t('today.nav', 'Today')}>
            <Switch
              id="sidebar-nav-today-toggle"
              aria-labelledby={sidebarTodayLabelId}
              checked={!hiddenSidebarNavSet.has('today')}
              onCheckedChange={(checked) => toggleSidebarNavItem('today', checked)}
            />
          </CompactRow>
          <CompactRow labelId={sidebarPrsLabelId} label={t('prs.nav', 'Pull Requests')}>
            <Switch
              id="sidebar-nav-prs-toggle"
              aria-labelledby={sidebarPrsLabelId}
              checked={!hiddenSidebarNavSet.has('prs')}
              onCheckedChange={(checked) => toggleSidebarNavItem('prs', checked)}
            />
          </CompactRow>
          {schedulesAllowed ? (
            <CompactRow labelId={sidebarSchedulesLabelId} label={t('schedules.title', 'Schedules')}>
              <Switch
                id="sidebar-nav-schedules-toggle"
                aria-labelledby={sidebarSchedulesLabelId}
                checked={!hiddenSidebarNavSet.has('schedules')}
                onCheckedChange={(checked) => toggleSidebarNavItem('schedules', checked)}
              />
            </CompactRow>
          ) : null}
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
          ref={advancedToggleRef}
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
          <div ref={advancedContentRef} {...stylex.props(styles.advancedContent)}>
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
                            const services = getIpcServices();
                            if (!services) return;
                            await queryClient.cancelQueries({
                              queryKey: electronIpcQueryKeys.preventSleep,
                              exact: true,
                            });
                            queryClient.setQueryData<boolean>(
                              electronIpcQueryKeys.preventSleep,
                              checked
                            );
                            try {
                              const result = await services.app.setPreventSleepEnabled(checked);
                              if (typeof result?.enabled === 'boolean') {
                                queryClient.setQueryData<boolean>(
                                  electronIpcQueryKeys.preventSleep,
                                  result.enabled
                                );
                              } else {
                                void queryClient.invalidateQueries({
                                  queryKey: electronIpcQueryKeys.preventSleep,
                                  exact: true,
                                });
                              }
                            } catch {
                              queryClient.setQueryData<boolean>(
                                electronIpcQueryKeys.preventSleep,
                                !checked
                              );
                              void queryClient.invalidateQueries({
                                queryKey: electronIpcQueryKeys.preventSleep,
                                exact: true,
                              });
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
          </div>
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
