import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtom } from 'jotai';
import { CheckCircle2, AlertCircle, ArrowUpRight, Download, RotateCcw } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import type { ElectronUpdaterPhase } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { BetaFeaturesSection } from './beta-features-setting';
import { ExperimentalFeatureRows } from './experimental-features-setting';
import { CompactLinkRow, CompactRow, CompactSection } from './compact-layout';
import { settingContainerClass } from '.';
import { useElectronUpdater } from '@/hooks/use-electron-updater-state';
import { OpenSourceAttributionsDialog } from './open-source-attributions-dialog';
import { JoinCommunityDialog } from './join-community-dialog';
import { UsageSharingRow } from './usage-sharing-row';
import { SyncDiagnosticsRow } from './sync-diagnostics-row';
import { openExternalUrl } from '@/lib/native-browser';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { getDownloadPageUrl, getNightlyDownloadPageUrl, getWebsiteUrl } from '@/lib/lody-urls';
import { developerModeEnabledAtom } from '@/atoms/settings';
import { desktopOnboardingDraftAtom, desktopOnboardingPhaseAtom } from '@/atoms/onboarding';
import { clearDesktopOnboardingFlowId } from '@/components/onboarding/onboarding-analytics';
import { useIsMobile } from '@/hooks/use-mobile';
import { MobileAboutSettings } from '@/components/mobile/mobile-about-settings';
import { collectClientBuildInfo } from '@/lib/client-build-info';
import { formatRuntimeDiagnostics, resolveAboutDisplayVersion } from './about-version';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

const styles = stylex.create({
  /** A fact the build states: read, not set, so it is quiet and fixed-width. */
  value: { fontSize: uiText.footnoteSize, fontFamily: MONO, color: colors.secondaryLabel },
  /** The build's facts on one line, set apart by middle dots. */
  facts: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: space[1.5],
    rowGap: '2px',
  },
  status: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    fontSize: uiText.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  statusError: { color: colors.destructive },
  statusIcon: { width: '14px', height: '14px', flexShrink: 0 },
  statusIconSuccess: { color: colors.success },
  icon: { width: '14px', height: '14px', flexShrink: 0 },
  /** Where a channel's link leads, in the ink of a hint. */
  linkMark: { width: '14px', height: '14px', flexShrink: 0, color: colors.tertiaryLabel },
  endpoints: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: '2px',
    textAlign: 'end',
  },
  endpoint: { fontSize: uiText.footnoteSize, fontFamily: MONO, color: colors.secondaryLabel },
});

type AppIpc = NonNullable<ReturnType<typeof getIpcServices>>['app'];
type DevbarConfig = Awaited<ReturnType<AppIpc['getDevbarConfig']>>;

function formatBuildDate(isoDate: string): string {
  if (isoDate === 'development') {
    return isoDate;
  }
  try {
    return new Date(isoDate).toLocaleString();
  } catch {
    return isoDate;
  }
}

function UpdateStatusText({
  phase,
  percent,
  t,
}: {
  phase: ElectronUpdaterPhase;
  percent?: number;
  t: (key: string, options?: Record<string, unknown>) => string;
}) {
  if (phase === 'up_to_date') {
    return (
      <span {...stylex.props(styles.status)}>
        <CheckCircle2 {...stylex.props(styles.statusIcon, styles.statusIconSuccess)} />
        {t('settings.about.upToDate')}
      </span>
    );
  }

  if (phase === 'error') {
    return (
      <span {...stylex.props(styles.status, styles.statusError)}>
        <AlertCircle {...stylex.props(styles.statusIcon)} />
        {t('settings.about.updateError')}
      </span>
    );
  }

  if (phase === 'downloading') {
    const p = percent != null ? Math.round(percent) : 0;
    return (
      <span {...stylex.props(styles.status)}>
        <Spinner size="small" />
        {t('settings.about.downloading', { percent: String(p) })}
      </span>
    );
  }

  if (phase === 'disabled') {
    return <span {...stylex.props(styles.status)}>{t('settings.about.updaterDisabled')}</span>;
  }

  return null;
}

function DefaultLinkHandlerSetting() {
  const { t } = useTranslation();
  const [isDefault, setIsDefault] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [app] = useState(() => getIpcServices()?.app);
  useEffect(() => {
    if (!app) return undefined;
    let disposed = false;
    const refresh = () =>
      void app
        .getDefaultLinkHandler()
        .then((state) => {
          if (!disposed) setIsDefault(state.isDefault);
        })
        .catch(() => {
          if (!disposed) setIsDefault(false);
        });
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      window.removeEventListener('focus', refresh);
    };
  }, [app]);
  if (!app) return null;
  return (
    <CompactRow
      searchId="about-default-link-handler"
      label={t('deepLink.defaultHandler', 'Open Lody links with this app')}
      helper={message ?? undefined}
      info={t(
        'deepLink.defaultHandlerHelp',
        'Choose which installed version opens links from other apps.'
      )}
    >
      <Button
        size="small"
        variant="secondary"
        disabled={pending || isDefault === true}
        onClick={() => {
          setPending(true);
          void app
            .setDefaultLinkHandler()
            .then((state) => {
              setIsDefault(state.isDefault);
              setMessage(
                state.isDefault
                  ? null
                  : t(
                      'deepLink.defaultHandlerPending',
                      'If prompted, confirm your choice in system settings.'
                    )
              );
            })
            .catch(() =>
              setMessage(
                t(
                  'deepLink.defaultHandlerFailed',
                  'Unable to change the default app. Choose it in system settings.'
                )
              )
            )
            .finally(() => setPending(false));
        }}
      >
        {isDefault
          ? t('deepLink.defaultHandlerActive', 'Default app')
          : t('deepLink.makeDefault', 'Set as default')}
      </Button>
    </CompactRow>
  );
}

function DevbarSettingsControls() {
  const { t } = useTranslation();
  const [config, setConfig] = useState<DevbarConfig | null>(null);
  const [warmup, setWarmup] = useState<{ enabled: boolean } | null>(null);
  const [supported, setSupported] = useState(true);
  const [pending, setPending] = useState(false);
  const [warmupPending, setWarmupPending] = useState(false);
  const [restartPending, setRestartPending] = useState(false);
  const [restartFailed, setRestartFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [, setOnboardingPhase] = useAtom(desktopOnboardingPhaseAtom);
  const [, setOnboardingDraft] = useAtom(desktopOnboardingDraftAtom);

  useEffect(() => {
    const app = getIpcServices()?.app;
    if (!app) {
      setSupported(false);
      return undefined;
    }
    let disposed = false;
    void Promise.all([app.getDevbarConfig(), app.getWindowWarmup()])
      .then(([next, nextWarmup]) => {
        if (disposed) return;
        setConfig(next);
        setWarmup(nextWarmup);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, []);

  const update = useCallback(async (enabled: boolean) => {
    const app = getIpcServices()?.app;
    if (!app) return;
    setPending(true);
    setFailed(false);
    try {
      const result = await app.setDevbarControl({ enabled });
      if (!result.ok) {
        setFailed(true);
        setPending(false);
        return;
      }
      setConfig(result.config);
      // The main process now reloads this window through the CSP-matched renderer
      // entry. Keep the control busy so it cannot dispatch a conflicting toggle.
    } catch {
      setFailed(true);
      setPending(false);
    }
  }, []);

  const updateWarmup = useCallback(async (enabled: boolean) => {
    const app = getIpcServices()?.app;
    if (!app) return;
    setWarmupPending(true);
    try {
      // Unlike the Devbar toggle this never reloads the window, so the pending
      // state settles with the IPC call itself.
      const result = await app.setWindowWarmup(enabled);
      if (result.ok) setWarmup({ enabled: result.enabled });
    } finally {
      setWarmupPending(false);
    }
  }, []);

  const restartOnboarding = useCallback(async () => {
    const app = getIpcServices()?.app;
    if (!app) return;
    setRestartPending(true);
    setRestartFailed(false);
    setOnboardingPhase(null);
    setOnboardingDraft({ provider: null, project: null });
    clearDesktopOnboardingFlowId();
    try {
      const result = await app.restartOnboarding();
      if (!result.ok) {
        setRestartFailed(true);
        setRestartPending(false);
      }
    } catch {
      setRestartFailed(true);
      setRestartPending(false);
    }
  }, [setOnboardingDraft, setOnboardingPhase]);

  if (!supported) return null;

  return (
    <>
      <CompactRow
        label={t('settings.about.devbar', 'Lody Devbar')}
        info={t(
          'settings.about.devbarHelper',
          'Starts local performance diagnostics for this Lody session.'
        )}
      >
        <Button
          variant="secondary"
          size="small"
          disabled={!config || pending}
          onClick={() => void update(!config?.enabled)}
        >
          {pending && <Spinner size="small" />}
          {config?.enabled
            ? t('settings.about.devbarStop', 'Stop Devbar')
            : t('settings.about.devbarStart', 'Open Devbar')}
        </Button>
      </CompactRow>
      <CompactRow
        label={t('settings.about.devbarWarmup', 'Auxiliary window warmup')}
        info={t(
          'settings.about.devbarWarmupHelper',
          'Developer-only experiment: keep one hidden renderer ready for auxiliary windows.'
        )}
      >
        <Switch
          checked={warmup?.enabled ?? false}
          disabled={!warmup || pending || warmupPending}
          onCheckedChange={(checked) => void updateWarmup(checked)}
          aria-label={t('settings.about.devbarWarmup', 'Auxiliary window warmup')}
        />
      </CompactRow>
      <CompactRow label={t('settings.about.restartOnboarding', 'Restart onboarding')}>
        <Button
          variant="secondary"
          size="small"
          disabled={restartPending}
          onClick={() => void restartOnboarding()}
        >
          {restartPending ? <Spinner size="small" /> : <RotateCcw {...stylex.props(styles.icon)} />}
          {t('settings.about.restartOnboardingAction', 'Restart')}
        </Button>
      </CompactRow>
      {restartFailed && (
        <CompactRow label={t('settings.about.restartOnboarding', 'Restart onboarding')}>
          <span {...stylex.props(styles.status, styles.statusError)}>
            <AlertCircle {...stylex.props(styles.statusIcon)} />
            {t('settings.about.restartOnboardingError', 'Onboarding could not be restarted.')}
          </span>
        </CompactRow>
      )}
      {config?.enabled && config.devframe && (
        <CompactRow
          label={t('settings.about.devbarAgentConnect', 'Agent connection')}
          info={t(
            'settings.about.devbarAgentConnectHelper',
            'Run `devframe connect` to proxy this Hub to coding agents over stdio MCP, or use the endpoints on this row directly.'
          )}
        >
          <div {...stylex.props(styles.endpoints)}>
            <code {...stylex.props(styles.endpoint)}>{config.devframe.uiUrl}</code>
            {config.devframe.mcpUrl && (
              <code {...stylex.props(styles.endpoint)}>{config.devframe.mcpUrl}</code>
            )}
          </div>
        </CompactRow>
      )}
      {failed && (
        <CompactRow label={t('settings.about.devbar', 'Lody Devbar')}>
          <span {...stylex.props(styles.status, styles.statusError)}>
            <AlertCircle {...stylex.props(styles.statusIcon)} />
            {t('settings.about.devbarError', 'Devbar could not be started.')}
          </span>
        </CompactRow>
      )}
    </>
  );
}

export function AboutSettingsComponent() {
  const { t, i18n } = useTranslation();
  const {
    state: updaterState,
    isInstalling,
    checkForUpdates,
    quitAndInstall,
  } = useElectronUpdater();
  const [developerModeRevealed, setDeveloperModeRevealed] = useState(false);
  const [communityOpen, setCommunityOpen] = useState(false);
  const isMobile = useIsMobile();

  const handleOpenDownloadPage = useCallback(() => {
    const url = getDownloadPageUrl(i18n.resolvedLanguage);
    void openExternalUrl(url);
  }, [i18n.resolvedLanguage]);

  const handleOpenWebsite = useCallback(() => {
    const url = getWebsiteUrl(i18n.resolvedLanguage);
    void openExternalUrl(url);
  }, [i18n.resolvedLanguage]);

  const handleCheckForUpdates = useCallback(() => {
    void checkForUpdates();
  }, [checkForUpdates]);

  const handleQuitAndInstall = useCallback(() => {
    void quitAndInstall();
  }, [quitAndInstall]);

  const buildInfo = collectClientBuildInfo();
  const buildDate = buildInfo.buildDate ?? 'development';
  const gitCommit = buildInfo.build ?? 'unknown';
  const ossGitCommit = buildInfo.ossCommit ?? null;
  const releaseChannel = buildInfo.releaseChannel ?? null;

  const phase = updaterState?.phase;
  const isChecking = phase === 'checking';
  const isDownloaded = phase === 'downloaded';
  const showStatus =
    phase === 'up_to_date' || phase === 'error' || phase === 'downloading' || phase === 'disabled';
  const displayVersion = resolveAboutDisplayVersion({
    updaterVersion: updaterState?.currentVersion,
    appVersion: buildInfo.appVersion,
  });

  if (isMobile) return <MobileAboutSettings />;

  const buildFacts: ReactNode[] = [
    ...(releaseChannel !== null ? [t(`settings.about.channel.${releaseChannel}`)] : []),
    t('settings.about.builtAt', 'Built {{date}}', { date: formatBuildDate(buildDate) }),
    <span key="commit" {...stylex.props(styles.value)} title={gitCommit}>
      {gitCommit.slice(0, 8)}
    </span>,
    ...(ossGitCommit !== null
      ? [
          <span key="oss" title={ossGitCommit}>
            {t('settings.about.ossCommitShort', 'Open source')}{' '}
            <span {...stylex.props(styles.value)}>{ossGitCommit.slice(0, 8)}</span>
          </span>,
        ]
      : []),
  ];

  return (
    <div className={settingContainerClass}>
      {/* What is running is one fact: the version, and the build it came
        from as its detail; the update check acts on exactly that. */}
      <CompactSection>
        <DefaultLinkHandlerSetting />
        <CompactRow
          searchId="about-updates"
          label={
            displayVersion
              ? t('settings.about.versionLine', 'Lody {{version}}', { version: displayVersion })
              : 'Lody'
          }
          helper={
            <span {...stylex.props(styles.facts)}>
              {buildFacts.map((fact, index) => (
                <Fragment key={index}>
                  {index > 0 ? <span aria-hidden="true">·</span> : null}
                  {fact}
                </Fragment>
              ))}
            </span>
          }
        >
          {updaterState && phase !== 'disabled' ? (
            <>
              {showStatus && (
                <UpdateStatusText phase={phase} percent={updaterState.percent} t={t} />
              )}
              {isDownloaded && updaterState.error && (
                <span
                  {...stylex.props(styles.status, styles.statusError)}
                  title={updaterState.error}
                >
                  <AlertCircle {...stylex.props(styles.statusIcon)} />
                  {t('settings.about.updateError')}
                </span>
              )}
              {isDownloaded ? (
                <>
                  <Button
                    variant="secondary"
                    size="small"
                    onClick={() => {
                      void handleCheckForUpdates();
                    }}
                    disabled={isChecking || isInstalling}
                  >
                    {t('settings.about.checkForUpdates')}
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      void handleQuitAndInstall();
                    }}
                    disabled={isInstalling}
                  >
                    {isInstalling ? (
                      <Spinner size="small" />
                    ) : (
                      <Download {...stylex.props(styles.icon)} />
                    )}
                    {t('settings.about.updateAndRestart')}
                  </Button>
                </>
              ) : (
                <Button
                  variant="secondary"
                  size="small"
                  onClick={() => {
                    void handleCheckForUpdates();
                  }}
                  disabled={isChecking || phase === 'downloading'}
                >
                  {isChecking && <Spinner size="small" />}
                  {t('settings.about.checkForUpdates')}
                </Button>
              )}
            </>
          ) : null}
        </CompactRow>
      </CompactSection>

      {/* Each row is its own link: the name, and a quiet mark for where it
        leads (↗ out of Lody, › into a dialog). A button beside the name would
        only say the name again. Downloads has two destinations, so its row
        names the two channels, in the same quiet ink. */}
      <CompactSection>
        <CompactLinkRow
          searchId="about-community"
          label={t('settings.about.community', 'Community')}
          to="open"
          onClick={() => setCommunityOpen(true)}
        />
        <CompactRow
          searchId="about-download-apps"
          label={t('settings.about.downloadApps', 'Download apps')}
        >
          <Button variant="ghost" size="small" onClick={handleOpenDownloadPage}>
            {t('settings.about.downloadStable', 'Stable')}
            <ArrowUpRight {...stylex.props(styles.linkMark)} aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="small"
            onClick={() => void openExternalUrl(getNightlyDownloadPageUrl(i18n.resolvedLanguage))}
          >
            {t('settings.about.downloadNightlyShort', 'Nightly')}
            <ArrowUpRight {...stylex.props(styles.linkMark)} aria-hidden="true" />
          </Button>
        </CompactRow>
        <CompactLinkRow
          label={t('settings.about.website', 'Website')}
          onClick={handleOpenWebsite}
        />
        <OpenSourceAttributionsDialog
          trigger={
            <CompactLinkRow
              searchId="about-open-source-licenses"
              label={t('settings.about.openSourceAttributions', 'Open Source Licenses')}
              to="open"
            />
          }
          onTriggerDoubleClick={() => setDeveloperModeRevealed(true)}
        />
        <UsageSharingRow />
        <SyncDiagnosticsRow />
      </CompactSection>
      <EarlyAccessSection
        developerModeRevealed={developerModeRevealed}
        onDeveloperModeOff={() => setDeveloperModeRevealed(false)}
      />
      <BetaFeaturesSection />
      <JoinCommunityDialog open={communityOpen} onOpenChange={setCommunityOpen} />
    </div>
  );
}

/**
 * Early access: the experimental features switch everyone can see, then
 * developer mode once revealed (double-click Open Source Licenses) or on, with
 * its local controls.
 */
export function EarlyAccessSection({
  developerModeRevealed = false,
  onDeveloperModeOff,
}: {
  developerModeRevealed?: boolean;
  onDeveloperModeOff?: () => void;
}) {
  const { t } = useTranslation();
  const [developerModeEnabled, setDeveloperModeEnabled] = useAtom(developerModeEnabledAtom);
  const showDeveloperModeSwitch = developerModeEnabled || developerModeRevealed;
  const runtimeDiagnostics = formatRuntimeDiagnostics();
  return (
    <CompactSection title={t('settings.about.earlyAccess', 'Early access')}>
      <ExperimentalFeatureRows />
      {showDeveloperModeSwitch && (
        <CompactRow
          searchId="about-developer-mode"
          label={t('settings.about.developerMode', 'Developer mode')}
          info={t(
            'settings.about.developerModeHelper',
            'Shows local diagnostic controls in settings.'
          )}
        >
          <Switch
            checked={developerModeEnabled}
            onCheckedChange={(checked) => {
              setDeveloperModeEnabled(checked);
              if (!checked) {
                onDeveloperModeOff?.();
                void getIpcServices()?.app.setDevbarControl({ enabled: false });
                void getIpcServices()?.app.setWindowWarmup(false);
              }
            }}
            aria-label={t('settings.about.developerMode', 'Developer mode')}
          />
        </CompactRow>
      )}
      {developerModeEnabled && runtimeDiagnostics && (
        <CompactRow label={t('settings.about.runtimeDiagnostics', 'Runtime')}>
          <span data-text-selectable {...stylex.props(styles.value)}>
            {runtimeDiagnostics}
          </span>
        </CompactRow>
      )}
      {developerModeEnabled && <DevbarSettingsControls />}
    </CompactSection>
  );
}
