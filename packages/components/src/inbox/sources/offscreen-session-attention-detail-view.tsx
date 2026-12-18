import * as stylex from '@stylexjs/stylex';
import type { SessionMeta } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import { LiveChildAttentionCard } from '@/components/bot/bot-child-attention-cards';

const NARROW = '@media (max-width: 599px), (max-height: 479px)';

const styles = stylex.create({
  wrapper: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    paddingBlock: space[4],
    paddingInline: { default: space[6], [NARROW]: space[3] },
  },
  statusState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    paddingBlock: space[8],
    paddingInline: { default: space[6], [NARROW]: space[4] },
    textAlign: 'center',
  },
  statusText: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
    maxWidth: 400,
  },
});

/**
 * Lazy on-demand detail view for a session waiting on a tool permission,
 * structured question, or direct user reply so it can be unblocked in place
 * inside the Global Inbox without leaving the current page.
 */
export function OffscreenSessionAttentionDetailView({
  session,
  taskNumber = null,
  onOpenSession,
}: {
  session: SessionMeta;
  taskNumber?: number | null;
  onOpenSession: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div {...stylex.props(styles.wrapper)}>
      <LiveChildAttentionCard
        session={session}
        taskNumber={taskNumber}
        embedded
        maxQuestionChars={null}
        loadingFallback={
          <div {...stylex.props(styles.statusState)}>
            <Spinner size="small" label={t('common.loading', 'Loading...')} />
            <span {...stylex.props(styles.statusText)}>{t('common.loading', 'Loading...')}</span>
          </div>
        }
        emptyFallback={
          <div {...stylex.props(styles.statusState)}>
            <span {...stylex.props(styles.statusText)}>
              {t('inbox.detail.resolved', 'Already handled or no longer waiting for you.')}
            </span>
            <Button size="small" variant="secondary" onClick={onOpenSession}>
              {t('inbox.openConversation', 'Open conversation')}
            </Button>
          </div>
        }
      />
    </div>
  );
}
