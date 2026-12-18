import { useId, type CSSProperties } from 'react';
import { ArrowUp, SquareDashedMousePointer, X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { popup } from '@lody/ui/popup/popup.tokens.stylex';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, text } from '@lody/ui/tokens/scales.stylex';
import { cn } from '@lody/views/lib/cn';
import { themeSpace } from '../../style/theme-scale.stylex';

export type VisualAnnotationDraftComposerProps = {
  targetLabel: string;
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  submitting?: boolean;
  autoFocus?: boolean;
  className?: string;
  style?: CSSProperties;
};

export function VisualAnnotationDraftComposer({
  targetLabel,
  value,
  onChange,
  onCancel,
  onSubmit,
  submitting = false,
  autoFocus = false,
  className,
  style,
}: VisualAnnotationDraftComposerProps) {
  const { t } = useTranslation();
  const targetId = useId();
  const commentLabel = t('sessions.preview.annotation.addComment', 'Add comment');
  const sendLabel = t('sessions.preview.annotation.send', 'Send');

  return (
    <div
      data-lody-visual-comment-draft="true"
      className={cn(stylex.props(styles.root).className, className)}
      style={style}
    >
      <div {...stylex.props(styles.header)}>
        <SquareDashedMousePointer size={14} aria-hidden />
        <span id={targetId} title={targetLabel} {...stylex.props(styles.target)}>
          {targetLabel}
        </span>
        <Button
          type="button"
          variant="ghost"
          icon
          size="mini"
          aria-label={t('common.cancel', 'Cancel')}
          onClick={onCancel}
        >
          <X size={14} aria-hidden />
        </Button>
      </div>
      <div {...stylex.props(styles.composer)}>
        <Textarea
          appearance="bare"
          aria-label={commentLabel}
          aria-describedby={targetId}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={commentLabel}
          xstyle={styles.textarea}
          resize="none"
          rows={2}
          autoFocus={autoFocus}
        />
        <Button
          type="button"
          shape="pill"
          xstyle={styles.send}
          variant="solid"
          size="small"
          icon
          aria-label={sendLabel}
          title={sendLabel}
          disabled={!value.trim() || submitting}
          onClick={onSubmit}
        >
          {submitting ? <Spinner size="small" /> : <ArrowUp size={16} aria-hidden />}
        </Button>
      </div>
    </div>
  );
}

const styles = stylex.create({
  root: {
    pointerEvents: 'auto',
    display: 'flex',
    flexDirection: 'column',
    width: 280,
    maxWidth: 'calc(100% - 24px)',
    maxHeight: 'calc(100% - 24px)',
    overflowY: 'auto',
    borderRadius: popup.radius,
    cornerShape: corner.shape,
    backgroundColor: popup.background,
    paddingBlock: themeSpace[2.5],
    paddingInlineStart: themeSpace[3.5],
    paddingInlineEnd: themeSpace[2.5],
    color: popup.label,
    boxShadow: {
      default: popup.shadow,
      ':focus-within': `0 0 0 ${field.ringWidth} ${field.ring}, ${popup.shadow}`,
    },
  },
  header: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1.5],
    color: colors.secondaryLabel,
  },
  target: {
    flex: '1 1 0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--lody-font-ligatures, contextual)',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  composer: {
    marginTop: themeSpace[1.5],
    display: 'flex',
    minHeight: 28,
    maxHeight: `calc(${text.bodyLeading} * 5 + 8px)`,
    gap: themeSpace[2],
  },
  send: { alignSelf: 'flex-end' },
  textarea: {
    // The native two-row textarea still scrolls on browsers without field-sizing.
    fieldSizing: 'content',
    minHeight: `calc(${text.bodyLeading} + 8px)`,
    paddingBlock: themeSpace[1],
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 400,
  },
});
