import { useState, useCallback, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Avatar } from '@lody/ui/avatar';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { Textarea } from '@lody/ui/textarea';
import { withClassName } from '../lib/stylex';

export type DiffCommentSide = 'additions' | 'deletions';

export type CommentUserView = {
  id: string;
  name?: string | null;
  image?: string | null;
};

export type CommentAnchorView = {
  path: string;
  lineNumber: number;
  side?: DiffCommentSide;
  endLineNumber?: number;
};

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    overflow: 'hidden',
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    borderRadius: radius.large,
    cornerShape: corner.shape,
    color: colors.label,
  },
  header: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  author: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.9em',
    fontWeight: 500,
  },
  destination: {
    flexShrink: 0,
    marginInlineStart: 'auto',
    fontSize: '0.8em',
    color: colors.tertiaryLabel,
  },
  field: { display: 'flex', flexDirection: 'column' },
  footer: { display: 'flex', alignItems: 'center', gap: space[1.5] },
  hint: {
    display: { default: 'block', '@media (max-width: 640px)': 'none' },
    fontSize: '0.75em',
    color: colors.tertiaryLabel,
  },
  pushEnd: { marginInlineStart: 'auto' },
});

export interface SessionCommentDraftProps<TAnchor = CommentAnchorView> {
  anchor: TAnchor;
  currentUser?: CommentUserView | null;
  prLinked?: boolean;
  onSubmitToGitHub?: (input: { anchor: TAnchor; body: string }) => void | Promise<void>;
  onCancel?: () => void;
  className?: string;
  renderAvatar?: (user: CommentUserView) => ReactNode;
}

export function SessionCommentDraft<TAnchor = CommentAnchorView>({
  anchor,
  currentUser,
  prLinked = false,
  onSubmitToGitHub,
  onCancel,
  className,
  renderAvatar,
}: SessionCommentDraftProps<TAnchor>) {
  const { t } = useTranslation();
  const [body, setBody] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = useCallback(async () => {
    const trimmed = body.trim();
    if (!trimmed || isSubmitting) return;
    if (!prLinked || !onSubmitToGitHub) return;

    setIsSubmitting(true);
    try {
      await onSubmitToGitHub({ anchor, body: trimmed });
      setBody('');
      onCancel?.();
    } catch {
      // Parent handles error feedback.
    } finally {
      setIsSubmitting(false);
    }
  }, [anchor, body, isSubmitting, onCancel, onSubmitToGitHub, prLinked]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void handleSubmit();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel?.();
      }
    },
    [handleSubmit, onCancel]
  );

  return (
    <div {...withClassName(stylex.props(styles.card), className)}>
      <div {...stylex.props(styles.header)}>
        {currentUser ? (
          renderAvatar ? (
            renderAvatar(currentUser)
          ) : (
            <Avatar.Root size="small">
              {currentUser.image ? (
                <Avatar.Image src={currentUser.image} alt={currentUser.name ?? ''} />
              ) : null}
              <Avatar.Fallback>
                {(currentUser.name ?? 'U').slice(0, 1).toUpperCase()}
              </Avatar.Fallback>
            </Avatar.Root>
          )
        ) : null}
        <span {...stylex.props(styles.author)}>
          {currentUser?.name ?? t('comments.anonymous', 'Anonymous')}
        </span>
        <span {...stylex.props(styles.destination)}>
          {t('comments.githubOnly', 'Posts to GitHub')}
        </span>
      </div>

      <div {...stylex.props(styles.field)}>
        <Textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('comments.placeholder', 'Leave a comment... (Markdown supported)')}
          rows={3}
          resize="none"
          disabled={isSubmitting}
          autoFocus
        />
      </div>

      <div {...stylex.props(styles.footer)}>
        <span {...stylex.props(styles.hint)}>Ctrl+Enter</span>
        <span {...stylex.props(styles.pushEnd)} />
        <Button
          type="button"
          size="small"
          variant="ghost"
          disabled={isSubmitting}
          onClick={onCancel}
        >
          {t('comments.cancel', 'Cancel')}
        </Button>
        <Button
          type="button"
          size="small"
          variant="primary"
          disabled={!body.trim() || isSubmitting || !prLinked || !onSubmitToGitHub}
          onClick={() => void handleSubmit()}
        >
          {t('comments.comment', 'Comment')}
        </Button>
      </div>
    </div>
  );
}
