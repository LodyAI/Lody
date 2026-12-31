import { lazy, Suspense, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { FORKED_CONVERSATION_MIME_TYPE } from '@lody/shared';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { ChatLandingFileDraftItem } from '@/hooks/use-chat-landing-file-draft';
import { formatCompactNumber } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { FileSheet } from '@/components/ai-gui/session-file-sheet';
import type { SessionFilePreviewStatus } from '@/components/ai-gui/session-file-preview-dialog';
import { themeFontWeight } from '../../style/theme-scale.stylex';

const LazyPreviewDialog = lazy(async () => {
  const module = await import('@/components/ai-gui/session-file-preview-dialog');
  return { default: module.SessionFilePreviewDialog };
});

/* The tray, type and paper of the composer's file cards, so a fork sits among other
   attachments as one of them; only the drawing on its sheet differs. It is a little wider, to keep the token count whole. */
const styles = stylex.create({
  root: {
    position: 'relative',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    minWidth: '176px',
    maxWidth: 'min(300px, 100%)',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    paddingInlineEnd: space[1.5],
  },
  open: {
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    minWidth: 0,
    columnGap: '10px',
    borderRadius: 'inherit',
    paddingBlock: space[2],
    paddingInlineStart: space[2],
    paddingInlineEnd: space[1],
    textAlign: 'start',
    outlineOffset: '-2px',
  },
  removeGlyph: { width: '12px', height: '12px' },
  body: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: '2px' },
  title: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: themeFontWeight.medium,
    color: colors.label,
  },
  helper: { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading },
  caption: { fontSize: text.captionSize, lineHeight: text.captionLeading },
  detail: { fontVariantNumeric: 'tabular-nums', color: colors.secondaryLabel },
});

/**
 * The conversation a new Session is about to fork. While it is attached the
 * composer is in the fork state; removing it is the only way out of that state.
 */
export function ForkedConversationCard({
  item,
  onRemove,
}: {
  item: ChatLandingFileDraftItem & {
    forkedConversation: NonNullable<ChatLandingFileDraftItem['forkedConversation']>;
  };
  onRemove?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [preview, setPreview] = useState<SessionFilePreviewStatus | null>(null);
  const { title, estimatedTokens, overBudget, sizeBytes, readText } = item.forkedConversation;

  const openPreview = () => {
    setPreview({ kind: 'loading' });
    void readText().then(
      (content) =>
        setPreview((current) => current && { kind: 'loaded', text: content, truncated: false }),
      () =>
        setPreview(
          (current) =>
            current && {
              kind: 'error',
              message: t('sessions.filePreviewFailed', 'Could not load preview'),
            }
        )
    );
  };

  return (
    <div {...stylex.props(styles.root)} data-testid="forked-conversation-card">
      <button
        type="button"
        title={title}
        onClick={openPreview}
        {...stylex.props(stylex.defaultMarker(), styles.open)}
      >
        <FileSheet kind="fork" live />
        <span {...stylex.props(styles.body)}>
          <span {...stylex.props(styles.title, styles.helper)}>{title}</span>
          <span {...stylex.props(styles.detail, styles.caption)}>
            {t('sessions.forkAsText.cardLabel', 'Fork this conversation')}
            {' · '}
            {t('sessions.shareImage.estimatedTokens', '~{{value}} tokens', {
              value: formatCompactNumber(
                estimatedTokens,
                toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language)
              ),
            })}
          </span>
          {overBudget ? (
            <span {...stylex.props(styles.detail, styles.caption)}>
              {t(
                'sessions.forkAsText.overBudget',
                'Long history: it may not fit the model’s context.'
              )}
            </span>
          ) : null}
        </span>
      </button>
      {onRemove ? (
        <Button
          type="button"
          variant="ghost"
          size="mini"
          icon
          onClick={() => onRemove(item.id)}
          aria-label={t('sessions.forkAsText.remove', 'Don’t fork this conversation')}
        >
          <X {...stylex.props(styles.removeGlyph)} />
        </Button>
      ) : null}
      {preview ? (
        <Suspense fallback={null}>
          <LazyPreviewDialog
            open
            onOpenChange={(open) => {
              if (!open) setPreview(null);
            }}
            file={{
              type: 'file',
              fileId: item.id,
              fileName: item.name,
              mimeType: FORKED_CONVERSATION_MIME_TYPE,
              sizeBytes,
              sha256: '',
              textPreview: true,
              transport: 'local',
              uploadedAt: 0,
            }}
            status={preview}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
