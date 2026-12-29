import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, HardDrive } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import type { ElectronStorageGuardState } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { AlertDialog } from '@/ui/dialog';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';
import { formatFileSize } from '@/lib/session-file-presentation';

const styles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: '20px',
    paddingBlockStart: '20px',
    paddingBlockEnd: '22px',
    paddingInline: space[6],
  },
  header: {
    gap: space[2],
  },
  description: {
    fontSize: text.subheadlineSize,
    lineHeight: 1.55,
  },
  secondaryNote: {
    marginBlockStart: '2px',
  },
  diskMetric: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    paddingBlock: '12px',
    paddingInline: '14px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3.5%)`,
  },
  diskHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    flexWrap: 'wrap',
  },
  diskLead: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  diskIcon: {
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  spaceNumbers: {
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: '4px',
    fontVariantNumeric: 'tabular-nums',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    whiteSpace: 'nowrap',
  },
  spaceFree: {
    fontWeight: 500,
    color: colors.label,
  },
  spaceNeeded: {
    fontWeight: 400,
    color: colors.tertiaryLabel,
  },
  barTrack: {
    width: '100%',
    height: '5px',
    overflow: 'hidden',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 9%)`,
  },
  barFill: {
    height: '100%',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.destructive,
    transitionProperty: 'width',
    transitionDuration: {
      default: duration.regular,
      '@media (prefers-reduced-motion: reduce)': '0ms',
    },
    transitionTimingFunction: ease.standard,
  },
  statusCallout: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.destructive} 7%)`,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.destructive,
  },
  statusIcon: {
    flexShrink: 0,
    marginTop: '1px',
  },
  footer: {
    alignItems: {
      default: 'center',
      '@media (max-width: 480px)': 'stretch',
    },
    marginBlockStart: space[1],
  },
  ignoreButton: {
    marginInlineEnd: {
      default: 'auto',
      '@media (max-width: 480px)': 0,
    },
    // Align the ghost button label optically with the modal's left text column
    // while keeping its full horizontal padding hit target on hover.
    marginInlineStart: {
      default: `calc(-1 * ${space[3]})`,
      '@media (max-width: 480px)': 0,
    },
  },
});

function useElectronStorageGuardState(): ElectronStorageGuardState | null {
  const [state, setState] = useState<ElectronStorageGuardState | null>(null);

  useEffect(() => {
    const services = getIpcServices();
    if (!services) return undefined;
    let active = true;
    let receivedPush = false;
    const unsubscribe = onIpcEvent('storageGuard.state', (next) => {
      receivedPush = true;
      if (active) setState(next);
    });
    void services.storageGuard
      .getState()
      .then((next) => {
        if (active && !receivedPush) setState(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return state;
}

/**
 * Stops the desktop once the main process confirms the disk holding Lody data is
 * full (`services/storage-guard.ts`). Escape does not close it; the user frees
 * space and relaunches, quits, or explicitly ignores it for a while. Background
 * agents keep running until a relaunch or quit.
 */
export function StorageFullGuard() {
  const state = useElectronStorageGuardState();
  if (state?.blocked !== true) return null;
  return <StorageFullDialogView state={state} />;
}

export function StorageFullDialogView({ state }: { state: ElectronStorageGuardState }) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<'relaunch' | 'quit' | 'ignore' | null>(null);
  const [stillLow, setStillLow] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const spaceInfo = state.volume
    ? {
        free: formatFileSize(state.volume.freeBytes),
        needed: formatFileSize(state.volume.resumeFreeBytes),
        hasFreeSpace: state.volume.freeBytes > 0,
        percent:
          state.volume.resumeFreeBytes > 0
            ? Math.max(
                0,
                Math.min(
                  100,
                  Math.round((state.volume.freeBytes / state.volume.resumeFreeBytes) * 100)
                )
              )
            : 0,
      }
    : null;
  const statusMessage = checkFailed
    ? t('storageGuard.checkFailed')
    : stillLow && spaceInfo !== null
      ? t('storageGuard.stillLow', { free: spaceInfo.free, needed: spaceInfo.needed })
      : null;
  const barFillProps = stylex.props(styles.barFill);

  const relaunch = () => {
    const services = getIpcServices();
    if (!services) return;
    setPending('relaunch');
    setCheckFailed(false);
    void services.storageGuard
      .relaunchIfSpaceFreed()
      .then((outcome) => {
        setStillLow(outcome === 'still_low');
        setCheckFailed(outcome === 'check_failed');
      })
      .catch(() => setCheckFailed(true))
      .finally(() => setPending(null));
  };

  const ignore = () => {
    const services = getIpcServices();
    if (!services) return;
    setPending('ignore');
    void services.storageGuard
      .ignore()
      .catch(() => undefined)
      .finally(() => setPending(null));
  };

  const quit = () => {
    const services = getIpcServices();
    if (!services) return;
    setPending('quit');
    void services.storageGuard
      .quit()
      .catch(() => undefined)
      .finally(() => setPending(null));
  };

  return (
    <AlertDialog.Root open>
      <AlertDialog.Content padding="none" gap="none">
        <div {...stylex.props(styles.body)}>
          <AlertDialog.Header xstyle={styles.header}>
            <AlertDialog.Title>{t('storageGuard.title')}</AlertDialog.Title>
            <AlertDialog.Description xstyle={styles.description}>
              {spaceInfo !== null
                ? t('storageGuard.description', { free: spaceInfo.free, needed: spaceInfo.needed })
                : t('storageGuard.descriptionUnknownSpace')}
            </AlertDialog.Description>
            <AlertDialog.Description xstyle={[styles.description, styles.secondaryNote]}>
              {t('storageGuard.agentsKeepRunning')}
            </AlertDialog.Description>
          </AlertDialog.Header>

          {spaceInfo !== null ? (
            <div {...stylex.props(styles.diskMetric)}>
              <div {...stylex.props(styles.diskHeader)}>
                <span {...stylex.props(styles.diskLead)}>
                  <HardDrive
                    size={14}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    {...stylex.props(styles.diskIcon)}
                  />
                  <span>{t('storageGuard.availableSpace')}</span>
                </span>
                <span {...stylex.props(styles.spaceNumbers)}>
                  <span {...stylex.props(styles.spaceFree)}>{spaceInfo.free}</span>
                  <span {...stylex.props(styles.spaceNeeded)}>
                    {'/ '}
                    {t('storageGuard.spaceNeeded', { needed: spaceInfo.needed })}
                  </span>
                </span>
              </div>
              <div
                role="progressbar"
                aria-valuenow={spaceInfo.percent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={t('storageGuard.availableSpace')}
                {...stylex.props(styles.barTrack)}
              >
                <div
                  className={barFillProps.className}
                  style={{
                    ...barFillProps.style,
                    width: `${spaceInfo.percent}%`,
                    minWidth: spaceInfo.hasFreeSpace ? '4px' : undefined,
                  }}
                />
              </div>
            </div>
          ) : null}

          {statusMessage !== null ? (
            <div role="status" {...stylex.props(styles.statusCallout)}>
              <AlertTriangle
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                {...stylex.props(styles.statusIcon)}
              />
              <span>{statusMessage}</span>
            </div>
          ) : null}

          <AlertDialog.Footer xstyle={styles.footer}>
            <Button
              variant="ghost"
              xstyle={styles.ignoreButton}
              disabled={pending !== null}
              onClick={ignore}
            >
              {t('storageGuard.ignore')}
            </Button>
            <Button variant="secondary" disabled={pending !== null} onClick={quit}>
              {t('storageGuard.quit')}
            </Button>
            <Button disabled={pending !== null} onClick={relaunch}>
              {pending === 'relaunch' ? (
                <>
                  <Spinner size="small" />
                  {t('storageGuard.checking')}
                </>
              ) : (
                t('storageGuard.relaunch')
              )}
            </Button>
          </AlertDialog.Footer>
        </div>
      </AlertDialog.Content>
    </AlertDialog.Root>
  );
}
