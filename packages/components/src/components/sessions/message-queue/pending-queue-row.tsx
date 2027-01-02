import * as stylex from '@stylexjs/stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { useEffect, useState } from 'react';
import { CircleAlert, File as FileIcon, Pencil, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SessionSendProgressRing } from '@/components/sidebar-row-shared';
import type { SessionAttachmentDraft } from '@/lib/session-attachment-draft';
import type { PendingSessionSend } from '@/lib/session-pending-sends';
import { deriveSessionSendProgress, isSavedQueueEdit } from '@/lib/session-send-status';
import { QUEUE_LINE, queuePreviewStyle, queueSurface } from './surface';
import { IconAction, TextAction, queueRowStyles } from './message-queue-row';
import { themeColors } from '../../../style/theme-colors.stylex';
import { themeSpace } from '../../../style/theme-scale.stylex';

const MAX_INLINE_ATTACHMENTS = 3;
/**
 * A retry whose cause persists fails again within milliseconds. The row keeps
 * its loading state at least this long so the click visibly registers.
 */
const RETRY_FEEDBACK_MS = 600;

const styles = stylex.create({
  thumbnail: {
    display: 'flex',
    width: '18px',
    height: '18px',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderRadius: '0.25rem',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.4)',
    backgroundColor: 'hsl(var(--background) / 0.6)',
  },
  thumbnailImage: { width: '100%', height: '100%', objectFit: 'cover' },
  thumbnailIcon: {
    width: themeSpace[2.5],
    height: themeSpace[2.5],
    color: themeColors.mutedForeground,
  },
  divider: {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'hsl(var(--border) / 0.3)',
  },
  text: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
  },
  textInstant: { color: 'hsl(var(--foreground) / 0.8)' },
  textUploading: { color: 'hsl(var(--foreground) / 0.55)' },
  actions: { display: 'flex', flexShrink: 0, alignItems: 'center' },
  alertIcon: {
    width: themeSpace[3],
    height: themeSpace[3],
    color: themeColors.destructive,
  },
  status: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1],
    fontSize: text.captionSize,
    color: themeColors.mutedForeground,
    fontVariantNumeric: 'tabular-nums',
  },
});

function LocalThumbnail({ attachment }: { attachment: SessionAttachmentDraft }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (attachment.kind !== 'image' || !attachment.source) return undefined;
    const next = URL.createObjectURL(attachment.source);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [attachment.kind, attachment.source]);
  return (
    <span {...stylex.props(styles.thumbnail)} title={attachment.name}>
      {url ? (
        <img src={url} alt={attachment.name} {...stylex.props(styles.thumbnailImage)} />
      ) : (
        <FileIcon {...stylex.props(styles.thumbnailIcon)} aria-hidden="true" />
      )}
    </span>
  );
}

function queuedText(record: PendingSessionSend): string {
  const task = (record.queue as { task?: unknown } | undefined)?.task;
  if (typeof task === 'string' && task.trim()) return task;
  return (
    record.entry.items?.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n') ??
    ''
  );
}

/**
 * Local rows cannot be reordered or used to steer. An unconfirmed legacy
 * edit can return to the composer, but has no safe automatic or retry action.
 */
export function PendingQueueRow({
  record,
  index,
  touch,
  busy,
  onRetry,
  onEdit,
  onCancel,
}: {
  record: PendingSessionSend;
  index: number;
  touch?: boolean;
  busy: boolean;
  onRetry: () => void;
  onEdit?: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const status = deriveSessionSendProgress(record);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!retrying) return undefined;
    const timer = setTimeout(() => setRetrying(false), RETRY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [retrying]);
  const retained = isSavedQueueEdit(record);
  const failed = retained || (status.state === 'failed' && !retrying);
  // Nothing to upload: it reads as queued, not as sending.
  const attachments = record.attachments;
  const instant = !failed && !retrying && attachments.length === 0;
  const inline = attachments.slice(0, MAX_INLINE_ATTACHMENTS);
  const overflow = attachments.length - inline.length;
  const showProgress = status.state === 'sending' && status.totalBytes > 0;
  const statusLabel = showProgress
    ? t('sessions.attachmentUploading', { progress: status.progress })
    : t('sessions.sendStatus.sendingWithoutSize');

  const rowProps = stylex.props(queueSurface.row);

  return (
    <div
      {...rowProps}
      data-pending-queue-row={record.id}
      data-pending-queue-state={retained ? 'unknown' : status.state}
    >
      {touch ? null : (
        <div
          aria-hidden="true"
          {...stylex.props(
            queueRowStyles.leadingBox,
            queueRowStyles.leadingHeight(QUEUE_LINE),
            queueRowStyles.leadingIndex,
            queueRowStyles.leadingIndexMuted
          )}
        >
          {index + 1}
        </div>
      )}
      <div {...stylex.props(queueRowStyles.rowBody)}>
        {inline.length > 0 ? (
          <div {...stylex.props(queueRowStyles.rowImages)}>
            {inline.map((attachment) => (
              <LocalThumbnail key={attachment.id} attachment={attachment} />
            ))}
            {overflow > 0 ? (
              <span {...stylex.props(queueRowStyles.rowOverflow)}>+{overflow}</span>
            ) : null}
          </div>
        ) : null}
        <div {...stylex.props(styles.text)}>
          {/* Muted until it is a real queue item, like an unsent conversation's title. */}
          <div
            {...stylex.props(queueSurface.text, !instant && queueSurface.preparingText)}
            style={queuePreviewStyle(false)}
          >
            {queuedText(record)}
          </div>
          {/* The sender must see what failed and what to do before continuing. */}
          {failed ? (
            <div role="alert" {...stylex.props(queueSurface.failureReason)}>
              {retained ? t('sessions.inputOutcomeUnknown') : record.error}
            </div>
          ) : null}
        </div>
      </div>
      <div {...stylex.props(queueSurface.actions, styles.actions)}>
        {failed ? (
          <>
            {!retained && (
              <>
                <CircleAlert
                  {...stylex.props(styles.alertIcon)}
                  strokeWidth={2.25}
                  aria-label={t('sessions.pendingMessageUploadFailed')}
                />
                <TextAction
                  text={t('sessions.retryPendingSend')}
                  ariaLabel={t('sessions.retryPendingSend')}
                  onClick={() => {
                    if (busy) return;
                    setRetrying(true);
                    onRetry();
                  }}
                />
              </>
            )}
            {onEdit ? (
              <IconAction
                roomy={touch}
                icon={Pencil}
                label={t('sessions.editPendingSend')}
                disabled={busy}
                onClick={onEdit}
              />
            ) : null}
          </>
        ) : instant ? null : (
          <span role="status" {...stylex.props(styles.status)}>
            <SessionSendProgressRing progress={showProgress ? status.progress : undefined} />
            {statusLabel}
          </span>
        )}
        <IconAction
          roomy={touch}
          icon={X}
          label={t(retained ? 'sessions.messageQueue.discardEdit' : 'sessions.cancelPendingSend')}
          destructive
          disabled={busy}
          onClick={onCancel}
        />
      </div>
    </div>
  );
}
