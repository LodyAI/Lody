import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { Button } from '@lody/ui/button';
import { Skeleton } from '@lody/ui/skeleton';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { text } from '@lody/ui/tokens/scales.stylex';
import { themeSpace } from '../../style/theme-scale.stylex';

const styles = stylex.create({
  column: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[6],
    paddingBlock: themeSpace[2],
  },
  turn: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[3],
  },
  bubble: { alignSelf: 'flex-end' },
  lines: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[2],
  },
  failed: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: themeSpace[3],
    paddingBlock: themeSpace[6],
    textAlign: 'center',
  },
  failedTitle: { margin: 0, color: colors.label },
  failedDetail: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: 1.5,
  },
});

/** Alternating user bubble / reply lines, sized like a real exchange. */
const SKELETON_TURNS = [
  { bubble: '40%', lines: ['92%', '80%', '60%'] },
  { bubble: '33%', lines: ['100%', '83%', '67%', '50%'] },
  { bubble: '50%', lines: ['92%', '75%'] },
] as const;

/**
 * Stands in for a conversation that has messages but nothing cached locally
 * yet. Shape, not text: it reads as "content is on its way" without a status
 * message competing with the header.
 */
export function ConversationSkeleton() {
  const { t } = useTranslation();
  return (
    <ConversationColumn
      className={stylex.props(styles.column).className}
      role="status"
      aria-label={t('sessions.contentSync.loadingConversation', 'Loading conversation')}
      data-conversation-skeleton=""
    >
      {SKELETON_TURNS.map((turn, index) => (
        // eslint-disable-next-line react/no-array-index-key
        <div key={index} {...stylex.props(styles.turn)}>
          <Skeleton
            shape="block"
            width={turn.bubble}
            height={36}
            className={stylex.props(styles.bubble).className}
          />
          <div {...stylex.props(styles.lines)}>
            {turn.lines.map((width, line) => (
              // eslint-disable-next-line react/no-array-index-key
              <Skeleton key={line} width={width} height={14} />
            ))}
          </div>
        </div>
      ))}
    </ConversationColumn>
  );
}

/**
 * Replaces the skeleton when a conversation that is not cached locally could not
 * be loaded. Sync keeps retrying on its own; Retry only skips the wait.
 */
export function ConversationLoadFailed({ onRetry }: { onRetry: () => Promise<void> }) {
  const { t } = useTranslation();
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    setRetrying(true);
    void onRetry()
      // Another failure leaves this message in place.
      .catch(() => {})
      .finally(() => setRetrying(false));
  };
  return (
    <ConversationColumn
      className={stylex.props(styles.failed).className}
      role="alert"
      data-conversation-load-failed=""
    >
      <p {...stylex.props(styles.failedTitle)}>{t('sessions.contentSync.loadFailed')}</p>
      <p {...stylex.props(styles.failedDetail)}>{t('sessions.contentSync.loadFailedDetail')}</p>
      <Button variant="secondary" size="small" onClick={retry} disabled={retrying}>
        {t('common.retry')}
      </Button>
    </ConversationColumn>
  );
}
