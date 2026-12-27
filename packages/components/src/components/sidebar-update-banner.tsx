import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Download } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { Button } from '@lody/ui/button';
import { Progress } from '@lody/ui/progress';
import { Tooltip } from '@lody/ui/tooltip';
import { colors as uiColors, shadow as uiShadow } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, text } from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { button } from '@lody/ui/button/button.tokens.stylex';
import { useElectronUpdater } from '@/hooks/use-electron-updater-state';
import {
  pickLocalizedReleaseNotes,
  resolveSidebarUpdateSurface,
  type UpdateBannerState,
} from '@/lib/electron-update-banner';
import { getChangelogUrl } from '@/lib/lody-urls';
import { openExternalUrl } from '@/lib/native-browser';
import { toast } from '@/lib/toast';
import { cn } from '@lody/views/lib/cn';
import { sidebarSurface } from './sidebar-surface';
import { UpdateChangelogDialog } from './update-changelog-dialog';
import { themeColors } from '../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeSpace,
} from '../style/theme-scale.stylex';

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';
const DISMISSED_UPDATER_VERSION_KEY = 'lody:dismissedUpdaterVersion';

const styles = stylex.create({
  progress: { height: 'calc(var(--spacing) * 1)', flex: '1 1 0%' },
  actionSpacing: {
    [button.paddingXSmall]: 'calc(var(--spacing) * 2.5)',
    maxWidth: '100%',
  },
  actionLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  pendingSpinnerSpacing: { marginRight: 'calc(var(--spacing) * 1.5)', flexShrink: 0 },
  banner: {
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: uiColors.separator,
    // A frosted panel: opaque where the platform cannot blur, translucent where
    // it can.
    backgroundColor: {
      default: 'hsl(var(--background) / 0.96)',
      '@supports (backdrop-filter: blur(8px))': 'hsl(var(--background) / 0.88)',
    },
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2.5],
    boxShadow: uiShadow.popover,
    backdropFilter: 'blur(8px)',
  },
  title: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.semibold,
    color: themeColors.foreground,
  },
  description: {
    marginTop: themeSpace[1],
    fontSize: themeFontSize.xs,
    lineHeight: 1.55,
    color: themeColors.mutedForeground,
  },
  progressRow: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    marginTop: themeSpace[2],
  },
  percent: {
    fontSize: text.captionSize,
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.mutedForeground,
  },
  footer: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    marginTop: themeSpace[2],
  },
  changelog: {
    display: 'inline-flex',
    alignItems: 'center',
    maxWidth: '100%',
    padding: 0,
    borderWidth: 0,
    borderRadius: themeRadius.sm,
    backgroundColor: 'transparent',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontWeight: themeFontWeight.medium,
    color: themeColors.primary,
    textAlign: 'left',
    overflowWrap: 'break-word',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${uiColors.accent}`,
    },
    textUnderlineOffset: '2px',
    textDecorationLine: { default: 'none', ':hover': 'underline' },
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: themeSpace[1.5],
    marginLeft: 'auto',
    maxWidth: '100%',
  },
  /**
   * Tactile blue download trigger replacing Help once a desktop update is
   * downloaded. Explicit light/dark blue keeps the button unmistakable across
   * themes whose `--primary` is peach, green, or lavender.
   * Hover is qualified with `:not(:active):not(:disabled)` (and `:not(:focus-visible)`
   * on `boxShadow`) because a media-scoped `:hover` rule outranks unscoped
   * pseudo-classes in StyleX output.
   */
  updateReadyButton: {
    cornerShape: corner.round,
    userSelect: 'none',
    color: { default: 'hsl(0 0% 100%)', ':hover': 'hsl(0 0% 100%)' },
    backgroundColor: {
      default: 'hsl(215 92% 53%)',
      [DARK_SCOPE]: 'hsl(213 90% 55%)',
      '@media (hover: hover)': {
        ':hover:not(:active):not(:disabled)': {
          default: 'hsl(216 93% 49%)',
          [DARK_SCOPE]: 'hsl(212 95% 60%)',
        },
      },
      ':active': {
        default: 'hsl(217 90% 44%)',
        [DARK_SCOPE]: 'hsl(215 88% 49%)',
      },
      ':disabled': {
        default: 'hsl(215 92% 53%)',
        [DARK_SCOPE]: 'hsl(213 90% 55%)',
      },
    },
    backgroundImage: {
      default:
        'linear-gradient(180deg, hsl(208 100% 78% / 0.22) 0%, hsl(215 92% 53% / 0) 52%, hsl(224 90% 26% / 0.12) 100%)',
      [DARK_SCOPE]:
        'linear-gradient(180deg, hsl(206 100% 82% / 0.18) 0%, hsl(213 90% 55% / 0) 52%, hsl(224 92% 18% / 0.16) 100%)',
      ':active': 'none',
    },
    boxShadow: {
      default:
        'inset 0 1px 0 hsl(0 0% 100% / 0.34), inset 0 0 0 0.5px hsl(219 85% 38% / 0.38), 0 1px 2px hsl(218 85% 30% / 0.20), 0 2px 6px -1px hsl(215 95% 50% / 0.26)',
      [DARK_SCOPE]:
        'inset 0 1px 0 hsl(0 0% 100% / 0.30), inset 0 0 0 0.5px hsl(210 100% 78% / 0.26), 0 1px 2px hsl(0 0% 0% / 0.44), 0 2px 6px -1px hsl(213 94% 56% / 0.30)',
      '@media (hover: hover)': {
        ':hover:not(:active):not(:disabled):not(:focus-visible)': {
          default:
            'inset 0 1px 0 hsl(0 0% 100% / 0.42), inset 0 0 0 0.5px hsl(219 85% 34% / 0.44), 0 1px 2px hsl(218 85% 28% / 0.24), 0 3px 8px -1px hsl(215 96% 50% / 0.34)',
          [DARK_SCOPE]:
            'inset 0 1px 0 hsl(0 0% 100% / 0.38), inset 0 0 0 0.5px hsl(210 100% 82% / 0.34), 0 1px 3px hsl(0 0% 0% / 0.48), 0 3px 9px -1px hsl(213 96% 60% / 0.40)',
        },
      },
      ':active':
        'inset 0 1px 2px hsl(222 85% 20% / 0.38), inset 0 0 0 0.5px hsl(220 85% 34% / 0.46)',
      ':focus-visible': `0 0 0 ${focus.ringWidth} hsl(214 94% 58% / 0.85), inset 0 1px 0 hsl(0 0% 100% / 0.34), inset 0 0 0 0.5px hsl(219 85% 38% / 0.38)`,
    },
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': 0.85 },
    transform: { default: 'none', ':active': 'translateY(1px)' },
    outlineStyle: { default: 'none', '@media (forced-colors: active)': 'solid' },
    outlineWidth: { default: null, '@media (forced-colors: active)': '2px' },
    outlineColor: { default: null, '@media (forced-colors: active)': 'transparent' },
    outlineOffset: { default: null, '@media (forced-colors: active)': '2px' },
    transitionProperty: 'background-color, box-shadow, transform, opacity',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  updateReadyGlyph: {
    display: 'flex',
    width: themeSpace[4],
    height: themeSpace[4],
    alignItems: 'center',
    justifyContent: 'center',
    filter: 'drop-shadow(0 0.5px 0.5px hsl(220 90% 20% / 0.30))',
  },
  glyphFull: { width: '100%', height: '100%' },
});

export type SidebarUpdateBannerProps = UpdateBannerState & {
  isRestarting: boolean;
  onViewChangelog: () => void;
  onRestart: () => void;
  onLater: () => void;
};

/**
 * Floating sidebar notice for a desktop update that is downloading or ready to
 * install. `View changelog` opens the in-app changelog dialog; it must never
 * leave the app on its own.
 */
export function SidebarUpdateBanner(props: SidebarUpdateBannerProps) {
  const { t } = useTranslation();
  const isDownloading = props.stage === 'downloading';

  return (
    <div {...stylex.props(styles.banner)}>
      <div role="status" aria-live="polite">
        <div {...stylex.props(styles.title)}>
          {isDownloading
            ? t('sidebar.updateDownloading.title', 'Downloading update')
            : t('sidebar.updateReady.title', 'Update ready')}
        </div>
        <div {...stylex.props(styles.description)}>
          {isDownloading
            ? t(
                'sidebar.updateDownloading.description',
                'Version {{version}} is downloading in the background.',
                { version: props.version }
              )
            : t('sidebar.updateReady.description', 'Restart to update to {{version}}.', {
                version: props.version,
              })}
        </div>
      </div>
      {props.stage === 'downloading' && props.percent != null ? (
        <div {...stylex.props(styles.progressRow)}>
          <Progress value={props.percent} xstyle={styles.progress} />
          <span {...stylex.props(styles.percent)}>
            {t('sidebar.updateDownloading.percent', '{{percent}}%', { percent: props.percent })}
          </span>
        </div>
      ) : null}
      <div {...stylex.props(styles.footer)}>
        <button type="button" onClick={props.onViewChangelog} {...stylex.props(styles.changelog)}>
          {t('sidebar.updateReady.changelog', 'View changelog')}
        </button>
        <div {...stylex.props(styles.actions)}>
          <Button
            type="button"
            variant="ghost"
            size="small"
            height="calc(var(--spacing) * 7)"
            xstyle={styles.actionSpacing}
            onClick={props.onLater}
          >
            <span {...stylex.props(styles.actionLabel)}>
              {t('sidebar.updateReady.later', 'Later')}
            </span>
          </Button>
          {isDownloading ? null : (
            <Button
              type="button"
              size="small"
              height="calc(var(--spacing) * 7)"
              xstyle={styles.actionSpacing}
              disabled={props.isRestarting}
              aria-busy={props.isRestarting || undefined}
              onClick={props.onRestart}
            >
              {props.isRestarting ? (
                <Spinner
                  diameter="calc(var(--spacing) * 3.5)"
                  label={null}
                  className={stylex.props(styles.pendingSpinnerSpacing).className}
                />
              ) : null}
              <span {...stylex.props(styles.actionLabel)}>
                {t('sidebar.updateReady.restart', 'Update & Restart')}
              </span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Persistent desktop sidebar footer button shown once an update has finished
 * downloading, even after the floating banner is dismissed.
 */
export function SidebarUpdateReadyButton({
  onRestart,
  isRestarting = false,
}: {
  onRestart: () => void;
  isRestarting?: boolean;
}) {
  const { t } = useTranslation();
  const label = t('sidebar.updateReady.restartAndUpdate', 'Restart & Update');

  return (
    <Tooltip.Provider delay={150}>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <button
              type="button"
              aria-label={label}
              aria-busy={isRestarting || undefined}
              disabled={isRestarting}
              data-sidebar-update-ready=""
              onClick={onRestart}
              className={cn(
                stylex.props(sidebarSurface.iconButton, styles.updateReadyButton).className
              )}
            >
              <span {...stylex.props(styles.updateReadyGlyph)}>
                {isRestarting ? (
                  <Spinner diameter={16} label={null} />
                ) : (
                  <Download
                    {...stylex.props(styles.glyphFull)}
                    strokeWidth={1.85}
                    aria-hidden="true"
                  />
                )}
              </span>
            </button>
          }
        />
        <Tooltip.Content side="top" sideOffset={6}>
          {label}
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

export type SidebarDesktopUpdateElements = {
  bottomFloatingBanner: ReactNode;
  footerAction: ReactNode;
  changelogDialog: ReactNode;
};

/**
 * Owns the desktop sidebar's update UI lifecycle: banner dismissal persistence,
 * persistent footer button readiness, localized changelog dialog binding, and
 * restart error toasts over the shared `useElectronUpdater` room.
 */
export function useSidebarDesktopUpdate(): SidebarDesktopUpdateElements {
  const { t, i18n } = useTranslation();
  const { state: updaterState, isInstalling, quitAndInstall } = useElectronUpdater();
  const [dismissedUpdaterVersion, setDismissedUpdaterVersion] = useState<string | null>(() => {
    try {
      return localStorage.getItem(DISMISSED_UPDATER_VERSION_KEY);
    } catch {
      return null;
    }
  });
  // Dismissing a download only hides the banner for that download; the
  // `downloaded` banner (the one that can actually restart) comes back on its
  // own, so this stays in memory instead of the persisted dismissal key.
  const [dismissedDownloadingVersion, setDismissedDownloadingVersion] = useState<string | null>(
    null
  );
  // Keyed to the version rather than a boolean so a dialog that unmounts when
  // an update resets cannot reopen unexpectedly on a later release.
  const [changelogVersion, setChangelogVersion] = useState<string | null>(null);

  const surface = useMemo(
    () =>
      resolveSidebarUpdateSurface(updaterState, {
        downloadingVersion: dismissedDownloadingVersion,
        downloadedVersion: dismissedUpdaterVersion,
      }),
    [dismissedDownloadingVersion, dismissedUpdaterVersion, updaterState]
  );

  // The changelog follows the language the UI actually rendered in, which is
  // i18next's resolved language rather than the stored preference.
  const resolvedLanguage = i18n.resolvedLanguage;
  const releaseNotes = useMemo(
    () => pickLocalizedReleaseNotes(updaterState, resolvedLanguage),
    [updaterState, resolvedLanguage]
  );

  const handleDismiss = useCallback(() => {
    if (surface.status === 'inactive') return;
    if (surface.status === 'downloading') {
      setDismissedDownloadingVersion(surface.version);
      return;
    }
    setDismissedUpdaterVersion(surface.version);
    try {
      localStorage.setItem(DISMISSED_UPDATER_VERSION_KEY, surface.version);
    } catch {
      // Ignore storage errors
    }
  }, [surface]);

  const handleOpenChangelogSite = useCallback(() => {
    void openExternalUrl(getChangelogUrl(resolvedLanguage));
  }, [resolvedLanguage]);

  const handleViewChangelog = useCallback(() => {
    if (surface.status === 'inactive') return;
    setChangelogVersion(surface.version);
  }, [surface]);

  const handleRestart = useCallback(() => {
    void quitAndInstall().then((result) => {
      if (!result.ok) {
        toast.error(
          result.error ??
            t('sidebar.updateReady.installFailed', 'Failed to restart and install update.')
        );
      }
    });
  }, [quitAndInstall, t]);

  const bottomFloatingBanner = useMemo(() => {
    if (surface.status === 'inactive' || !surface.bannerVisible) return null;
    const commonProps = {
      isRestarting: isInstalling,
      onViewChangelog: handleViewChangelog,
      onRestart: handleRestart,
      onLater: handleDismiss,
    };
    if (surface.status === 'downloading') {
      return (
        <SidebarUpdateBanner
          stage="downloading"
          version={surface.version}
          percent={surface.percent}
          {...commonProps}
        />
      );
    }
    return <SidebarUpdateBanner stage="downloaded" version={surface.version} {...commonProps} />;
  }, [handleDismiss, handleRestart, handleViewChangelog, isInstalling, surface]);

  const footerAction = useMemo(() => {
    if (surface.status !== 'downloaded') return null;
    return <SidebarUpdateReadyButton onRestart={handleRestart} isRestarting={isInstalling} />;
  }, [handleRestart, isInstalling, surface.status]);

  const changelogDialog = useMemo(() => {
    if (surface.status === 'inactive') return null;
    return (
      <UpdateChangelogDialog
        open={changelogVersion !== null && changelogVersion === surface.version}
        onOpenChange={(open) => setChangelogVersion(open ? surface.version : null)}
        version={surface.version}
        releaseDate={updaterState?.releaseDate}
        notes={releaseNotes}
        onOpenChangelogSite={handleOpenChangelogSite}
      />
    );
  }, [changelogVersion, handleOpenChangelogSite, releaseNotes, surface, updaterState?.releaseDate]);

  return { bottomFloatingBanner, footerAction, changelogDialog };
}
