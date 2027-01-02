import * as stylex from '@stylexjs/stylex';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text as type } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../style/theme-colors.stylex';
import {
  buildRecoveryExportJson,
  formatRecoveryItemsAsText,
  type StableMergedSourceError,
  type StableRecoverySource,
  type StableRecoverySyncState,
  type StableUnsyncedItem,
  type StableUnsyncedScanResult,
} from '../lib/stable-unsynced-recovery';

export interface StableUnsyncedRecoveryBannerProps {
  readonly result: StableUnsyncedScanResult;
  readonly onDismiss: () => void;
  readonly onCopy?: (text: string) => Promise<void> | void;
  readonly onExport?: (filename: string, content: string) => void;
}

const styles = stylex.create({
  bannerDock: {
    pointerEvents: 'none',
    position: 'fixed',
    insetInline: space[4],
    bottom: space[4],
    zIndex: 49,
    display: 'flex',
    justifyContent: 'center',
  },
  banner: {
    pointerEvents: 'auto',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    width: '100%',
    maxWidth: 640,
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: themeColors.border,
    backgroundColor: themeColors.card,
    color: themeColors.cardForeground,
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.14)',
  },
  bannerTitle: {
    margin: 0,
    fontSize: type.subheadlineSize,
    fontWeight: 500,
    color: themeColors.foreground,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  bannerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },
  dialogBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    maxHeight: '60vh',
    overflowY: 'auto',
    minWidth: 0,
  },
  errorList: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  errorRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[1],
    paddingInline: space[2],
    borderRadius: radius.small,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: themeColors.border,
    backgroundColor: themeColors.muted,
    fontSize: type.captionSize,
    color: themeColors.foreground,
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: themeColors.border,
    backgroundColor: themeColors.card,
    overflow: 'hidden',
  },
  itemRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    padding: space[3],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: themeColors.border,
  },
  itemRowLast: {
    borderBottomWidth: 0,
  },
  itemHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  itemMeta: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flexWrap: 'wrap',
  },
  sessionName: {
    fontSize: type.subheadlineSize,
    fontWeight: 500,
    color: themeColors.foreground,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: 260,
  },
  timestamp: {
    fontSize: type.captionSize,
    color: colors.secondaryLabel,
    whiteSpace: 'nowrap',
  },
  bodyWell: {
    margin: 0,
    paddingBlock: space[2],
    paddingInline: space[2],
    borderRadius: radius.small,
    backgroundColor: themeColors.muted,
    color: themeColors.foreground,
    fontSize: type.subheadlineSize,
    lineHeight: 1.45,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  footerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
});

function sourceLabelKey(source: StableRecoverySource): string {
  return `desktop.stableUnsynced.source.${source}`;
}

function stateLabelKey(state: StableRecoverySyncState): string {
  return `desktop.stableUnsynced.state.${state}`;
}

function stateBadgeTone(state: StableRecoverySyncState): 'warning' | 'neutral' {
  return state === 'uncertain_execution' || state === 'may_auto_send' || state === 'unknown'
    ? 'warning'
    : 'neutral';
}

function errorLabelKey(code: string): string {
  switch (code) {
    case 'corrupt':
    case 'in_use':
    case 'unreadable':
    case 'unavailable':
    case 'symlink_rejected':
    case 'encryption_pin_corrupt':
      return `desktop.stableUnsynced.error.${code}`;
    default:
      return 'desktop.stableUnsynced.error.unreadable';
  }
}

function defaultCopy(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return Promise.resolve();
}

function defaultExport(filename: string, content: string): void {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') return;
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function formatTime(ms: number | undefined, locale: string, fallback: string): string {
  if (ms === undefined || !Number.isFinite(ms)) return fallback;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

function bannerTitle(
  t: (key: string, opts?: Record<string, unknown>) => string,
  result: StableUnsyncedScanResult
): string {
  const count = result.items.length;
  const hasErrors = result.sourceErrors.length > 0;
  if (count > 0 && hasErrors) {
    return t('desktop.stableUnsynced.banner.titleFoundAndErrors', { count });
  }
  if (count > 0) {
    return t('desktop.stableUnsynced.banner.titleFound', { count });
  }
  return t('desktop.stableUnsynced.banner.titleErrors');
}

export function StableUnsyncedRecoveryBanner({
  result,
  onDismiss,
  onCopy,
  onExport,
}: StableUnsyncedRecoveryBannerProps) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const exportFilename = useMemo(() => {
    const safeWs = result.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return `lody-unsynced-recovery-${safeWs}.json`;
  }, [result.workspaceId]);

  if (!result.shouldShow || result.skippedEncrypted) {
    return null;
  }

  const copyText = onCopy ?? defaultCopy;
  const handleCopyItem = async (item: StableUnsyncedItem, key: string) => {
    await copyText(formatRecoveryItemsAsText([item]));
    setCopiedId(key);
    window.setTimeout(() => {
      setCopiedId((current) => (current === key ? null : current));
    }, 1500);
  };

  const handleCopyAll = async () => {
    await copyText(formatRecoveryItemsAsText(result.items));
    setCopiedId('__all__');
    window.setTimeout(() => {
      setCopiedId((current) => (current === '__all__' ? null : current));
    }, 1500);
  };

  const handleExport = () => {
    (onExport ?? defaultExport)(exportFilename, buildRecoveryExportJson(result));
  };

  return (
    <>
      <div {...stylex.props(styles.bannerDock)}>
        <div
          role="status"
          aria-live="polite"
          data-testid="stable-unsynced-banner"
          className="app-region-no-drag"
          {...stylex.props(styles.banner)}
        >
          <p {...stylex.props(styles.bannerTitle)}>{bannerTitle(t, result)}</p>
          <div {...stylex.props(styles.bannerActions)}>
            <Button
              variant="secondary"
              size="small"
              data-testid="stable-unsynced-view"
              onClick={() => setOpen(true)}
            >
              {t('desktop.stableUnsynced.action.view')}
            </Button>
            <Button
              variant="ghost"
              size="small"
              data-testid="stable-unsynced-dismiss"
              onClick={onDismiss}
            >
              {t('desktop.stableUnsynced.action.dismiss')}
            </Button>
          </div>
        </div>
      </div>

      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Content
          width={680}
          data-testid="stable-unsynced-dialog"
          className="app-region-no-drag"
        >
          <Dialog.Header>
            <Dialog.Title>{t('desktop.stableUnsynced.dialog.title')}</Dialog.Title>
          </Dialog.Header>

          <div {...stylex.props(styles.dialogBody)}>
            {result.sourceErrors.length > 0 ? (
              <div {...stylex.props(styles.errorList)}>
                {result.sourceErrors.map((err: StableMergedSourceError) => (
                  <div
                    key={`${err.source}:${err.code}`}
                    data-testid={`stable-unsynced-error-${err.source}`}
                    {...stylex.props(styles.errorRow)}
                  >
                    <Badge tone="danger">{t(sourceLabelKey(err.source))}</Badge>
                    <span>{t(errorLabelKey(err.code))}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {result.items.length > 0 ? (
              <div {...stylex.props(styles.card)}>
                {result.items.map((item, index) => {
                  const key = `${item.source}:${item.sessionId}:${item.entryId}`;
                  const isLast = index === result.items.length - 1;
                  return (
                    <div
                      key={key}
                      data-testid="stable-unsynced-item"
                      data-sync-state={item.syncState}
                      data-source={item.source}
                      {...stylex.props(styles.itemRow, isLast && styles.itemRowLast)}
                    >
                      <div {...stylex.props(styles.itemHeader)}>
                        <div {...stylex.props(styles.itemMeta)}>
                          <span {...stylex.props(styles.sessionName)}>
                            {item.sessionTitle ?? item.sessionId}
                          </span>
                          <Badge tone="neutral">{t(sourceLabelKey(item.source))}</Badge>
                          <Badge tone={stateBadgeTone(item.syncState)}>
                            {t(stateLabelKey(item.syncState))}
                          </Badge>
                          <span {...stylex.props(styles.timestamp)}>
                            {formatTime(
                              item.timestampMs,
                              i18n.language || 'en',
                              t('desktop.stableUnsynced.unknownTime')
                            )}
                          </span>
                        </div>
                        <Button
                          variant="ghost"
                          size="small"
                          onClick={() => void handleCopyItem(item, key)}
                        >
                          {copiedId === key
                            ? t('desktop.stableUnsynced.action.copied')
                            : t('desktop.stableUnsynced.action.copy')}
                        </Button>
                      </div>
                      <pre data-text-selectable {...stylex.props(styles.bodyWell)}>
                        {item.text}
                      </pre>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>

          <Dialog.Footer>
            <div {...stylex.props(styles.footer)}>
              <Button variant="ghost" size="small" onClick={onDismiss}>
                {t('desktop.stableUnsynced.action.dismiss')}
              </Button>
              <div {...stylex.props(styles.footerRight)}>
                {result.items.length > 0 ? (
                  <>
                    <Button
                      variant="secondary"
                      size="small"
                      data-testid="stable-unsynced-copy-all"
                      onClick={() => void handleCopyAll()}
                    >
                      {copiedId === '__all__'
                        ? t('desktop.stableUnsynced.action.copied')
                        : t('desktop.stableUnsynced.action.copyAll')}
                    </Button>
                    <Button
                      variant="primary"
                      size="small"
                      data-testid="stable-unsynced-export"
                      onClick={handleExport}
                    >
                      {t('desktop.stableUnsynced.action.export')}
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog.Root>
    </>
  );
}
